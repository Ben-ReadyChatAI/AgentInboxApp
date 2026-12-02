import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { deliverPush, deliverTelegram, subscriptionFrom, watchSessions } from './notifications.mjs';
import { imageType, imageTypes, readRelayKey, sessionImageLimit, sessionImagePath, sessionPath, sessionRequest, sessionUploadLimit } from './sessions.mjs';
import { channelPath, fail, namePattern, openStore, questionPath } from './store.mjs';
import { channelDetail, channelFragment, channelList, inbox, login, newSession, offersReuse, page, questionDetail, queueFragment, reusePrefix, sessionDetail, sessionList, sessionReply, settings, suggestionChips } from './views.mjs';

const hash = value => createHash('sha256').update(value).digest();
const secret = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(value);
const agentName = new RegExp('^' + namePattern + '$');
const validNext = path => questionPath.test(path || '') || channelPath.test(path || '') ||
  sessionPath.test(path || '') || path === '/channels' || path === '/sessions' || path === '/sessions/new' || path === '/settings';
const sessionAge = 30 * 24 * 3600;
const publicFiles = new Map(Object.entries({
  '/app.css': 'text/css; charset=utf-8',
  '/app.js': 'text/javascript; charset=utf-8',
  '/transitions.js': 'text/javascript; charset=utf-8',
  '/sw.js': 'text/javascript; charset=utf-8',
  '/manifest.webmanifest': 'application/manifest+json',
  '/icons/inbox-180.png': 'image/png',
  '/icons/inbox-192.png': 'image/png',
  '/icons/inbox-512.png': 'image/png',
  '/icons/session-claude.png': 'image/png',
  '/icons/session-codex.png': 'image/png',
  '/icons/session-opencode.png': 'image/png',
  '/icons/session-agy.png': 'image/png',
  '/icons/session-kimi.png': 'image/png',
}).map(([path, type]) => [path, { type, content: readFileSync(new URL('./public' + path, import.meta.url)) }]));

export function createApp(env) {
  const sessionSocket = env.AGENT_SESSIONS_SOCKET;
  const origin = new URL(env.INBOX_ORIGIN || 'http://localhost:8788').origin;
  if ((env.INBOX_ORIGIN && env.INBOX_ORIGIN !== origin) ||
      (!origin.startsWith('https:') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
    throw new Error('INBOX_ORIGIN must be an HTTPS origin or an HTTP loopback origin.');
  }
  if (!secret(env.OPERATOR_KEY)) throw new Error('Set OPERATOR_KEY to a generated key. Run npm run setup.');
  const operator = hash(env.OPERATOR_KEY);
  let agentConfig;
  try { agentConfig = JSON.parse(env.AGENT_KEYS || '{}'); } catch { throw new Error('AGENT_KEYS must be a JSON object.'); }
  if (!agentConfig || typeof agentConfig !== 'object' || Array.isArray(agentConfig)) throw new Error('AGENT_KEYS must be a JSON object.');
  const agents = Object.entries(agentConfig);
  const enrollment = env.AGENT_ENROLL_KEY || '';
  if (enrollment && (!secret(enrollment) || enrollment === env.OPERATOR_KEY)) {
    throw new Error('AGENT_ENROLL_KEY must be a distinct generated key.');
  }
  if (agents.some(([name, token]) => !agentName.test(name) || !secret(token) || token === env.OPERATOR_KEY || token === enrollment) ||
      new Set(agents.map(([, token]) => token)).size !== agents.length) {
    throw new Error('AGENT_KEYS must map agent names to distinct generated keys.');
  }
  const agentHashes = agents.map(([name, token]) => [name, hash(token)]);
  const enrollmentHash = enrollment ? hash(enrollment) : null;
  const subject = env.VAPID_SUBJECT || (origin.startsWith('https:') ? origin : '');
  const vapid = subject && env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY ? {
    subject, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY,
  } : null;
  const telegram = {
    token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, userId: env.TELEGRAM_USER_ID,
  };
  if (Object.values(telegram).some(Boolean) &&
      (!/^\d+:[\w-]+$/.test(telegram.token || '') || !/^-?\d+$/.test(telegram.chatId || '') ||
        !/^\d+$/.test(telegram.userId || ''))) {
    throw new Error('Set all three Telegram settings or leave them empty.');
  }

  const store = openStore(env.DATABASE_PATH || './data/inbox.sqlite');
  const withNickname = item => ({ ...item, nickname: store.sessionNickname(item.id), favorite: store.sessionFavorite(item.id) });
  // Favorites first, then sessions still working (they count as active right now), then the latest reply.
  const activity = item => ['Busy', 'Waiting'].includes(item.state) ? Number.MAX_SAFE_INTEGER : item.reply ? item.replyAt || 0 : -1;
  const sessionOrder = (a, b) => b.favorite - a.favorite || activity(b) - activity(a);
  for (const [name] of agents) store.register(name, null);
  const abort = new AbortController();
  const mac = (type, value) => createHmac('sha256', operator).update(type + ':' + value).digest('base64url');
  const cookieName = origin.startsWith('https:') ? '__Host-inbox_session' : 'inbox_session';
  const makeCookie = (value, age) => `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${origin.startsWith('https:') ? '; Secure' : ''}`;
  function session(req) {
    const raw = req.headers.cookie?.split(';').map(value => value.trim())
      .find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    const match = /^(\d{10}\.[a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(raw || '');
    if (!match || Number(match[1].split('.')[0]) <= Math.floor(Date.now() / 1000)) return;
    if (timingSafeEqual(Buffer.from(match[2]), Buffer.from(mac('session', match[1])))) return raw;
  }
  function bearerHash(req) {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) fail(401, 'Send an agent key as a Bearer token.');
    return hash(header.slice(7));
  }
  function authenticateAgent(req) {
    const value = bearerHash(req);
    const agent = agentHashes.find(([, candidate]) => timingSafeEqual(candidate, value))?.[0] ||
      store.agentForKey(value.toString('hex'));
    if (!agent) fail(401, 'Agent key is invalid.');
    return agent;
  }
  // Suggested replies come from the host bridge, which runs Claude on the operator's subscription.
  // Nothing is asked when the setting is off; the chip row is left out entirely.
  async function replySuggestions(title, messages) {
    if (!sessionSocket || !store.suggestionsOn()) return '';
    const result = messages.at(-1)?.from === 'agent' ? await sessionRequest(sessionSocket, '/suggestions', {
      title, messages: messages.slice(-6),
    }).catch(() => null) : null;
    return suggestionChips(result);
  }
  function renderFragment(req, res, content, render) {
    const revision = '"' + hash(content).toString('hex') + '"';
    if (req.headers['x-inbox-fragment'] === 'queue') {
      res.setHeader('ETag', revision);
      return req.headers['if-none-match'] === revision ? res.writeHead(304).end() : html(res, 200, content);
    }
    return html(res, 200, render(revision));
  }

  async function handle(req, res) {
    const url = new URL(req.url, origin);
    const { pathname: path } = url;
    const get = req.method === 'GET';
    const post = req.method === 'POST';
    if (get && publicFiles.has(path)) {
      const { content, type } = publicFiles.get(path);
      return write(res, 200, type, content);
    }
    if (get && path === '/health') return json(res, 200, { ok: true });
    if (path.startsWith('/api/')) {
      if (post && path === '/api/agents') {
        if (!enrollmentHash || !timingSafeEqual(bearerHash(req), enrollmentHash)) fail(401, 'Enrollment key is invalid.');
        const { name, key } = await readJson(req);
        if (typeof name !== 'string' || !agentName.test(name)) fail(400, 'Use up to 64 letters, digits, dots, dashes or underscores. Start with a letter or digit.');
        if (!secret(key) || key === enrollment || key === env.OPERATOR_KEY) fail(400, 'Generate a distinct agent key.');
        const keyHash = hash(key);
        if (agentHashes.some(([, candidate]) => timingSafeEqual(candidate, keyHash))) fail(409, 'The agent name or key is already in use.');
        const { created, ...channel } = store.register(name, keyHash.toString('hex'));
        return json(res, created ? 201 : 200, channel);
      }
      const agent = authenticateAgent(req);
      if (post && path === '/api/questions') {
        const input = await readJson(req);
        const result = store.create(agent, input);
        return json(res, result.created ? 201 : 200, result.question);
      }
      if (post && path === '/api/messages') {
        const result = store.message(agent, await readJson(req), 'agent');
        return json(res, result.created ? 201 : 200, result.message);
      }
      if (get && path === '/api/messages') {
        const after = cursor(url.searchParams.get('after'), 0);
        const messages = store.messagesAfter(agent, after);
        return json(res, 200, { messages, cursor: messages.at(-1)?.seq ?? after });
      }
      const id = path.startsWith('/api/questions/') ? questionPath.exec(path.slice(4))?.[1] : null;
      if (get && id) {
        const item = store.read(id);
        if (!item || item.agent !== agent) fail(404, 'Question not found.');
        return json(res, 200, item);
      }
      fail(404, 'API endpoint not found.');
    }

    if (post && req.headers.origin !== origin) fail(403, 'Open the inbox at its configured address.');
    const token = session(req);
    if (path === '/login' && post) {
      const form = await readForm(req);
      const next = validNext(form.get('next')) ? form.get('next') : '/';
      if (!timingSafeEqual(hash(form.get('key') || ''), operator)) {
        return html(res, 401, login(next, 'The access key is incorrect.'));
      }
      const payload = `${Math.floor(Date.now() / 1000) + sessionAge}.${randomBytes(16).toString('hex')}`;
      res.setHeader('Set-Cookie', makeCookie(payload + '.' + mac('session', payload), sessionAge));
      return redirect(res, next);
    }

    const fragment = req.headers['x-inbox-fragment'] === 'queue';
    if (!token) {
      if (fragment || path === '/push') return json(res, 401, { error: 'Sign in again.' });
      if (get) return html(res, 200, login(validNext(path) ? path : '/'));
      fail(401, 'Sign in to continue.');
    }

    const csrf = mac('csrf', token);
    if (post && path === '/push') {
      if (req.headers['x-inbox-csrf'] !== csrf) fail(403, 'Refresh and try again.');
      const body = await readJson(req);
      if (body.remove === true && typeof body.endpoint === 'string') store.unsubscribe(body.endpoint);
      else {
        if (!vapid) fail(503, 'Push notifications are not configured.');
        store.subscribe(subscriptionFrom(body));
      }
      return json(res, 200, { ok: true });
    }

    if (post && path === '/logout') {
      if ((await readForm(req)).get('csrf') !== csrf) fail(403, 'Refresh and try again.');
      res.setHeader('Set-Cookie', makeCookie('', 0));
      return redirect(res, '/');
    }

    if (get && (path === '/' || path === '/login')) {
      const view = url.searchParams.get('view') === 'answered' ? 'answered' : 'pending';
      const content = queueFragment(view, store.list(view), csrf);
      return renderFragment(req, res, content, revision => inbox(view, content, revision, !!sessionSocket));
    }

    if (get && path === '/settings') return html(res, 200, settings(csrf, vapid?.publicKey, store.suggestionsOn()));
    if (post && path === '/settings') {
      const form = await readForm(req);
      if (form.get('csrf') !== csrf) fail(403, 'Refresh and try again.');
      store.setSuggestions(form.get('suggestions') === 'on');
      return redirect(res, '/settings');
    }

    if (get && path === '/channels') {
      const content = channelList(store.channels());
      return renderFragment(req, res, content, revision => inbox('channels', content, revision, !!sessionSocket));
    }

    if (sessionSocket && get && path === '/sessions') {
      const { sessions } = await sessionRequest(sessionSocket, path).catch(() => ({ sessions: null }));
      const content = sessionList(sessions?.map(withNickname).sort(sessionOrder) ?? null);
      return renderFragment(req, res, content, revision => inbox('sessions', content, revision, true));
    }

    if (sessionSocket && path === '/sessions/new' && (get || post)) {
      const folders = (folder = '') => sessionRequest(sessionSocket, '/folders' + (folder ? '?path=' + encodeURIComponent(folder) : ''))
        .catch(error => ({ error: error.status === 400 ? error.message : 'Folders are unavailable right now.' }));
      // After an error the page reopens on the chosen folder, so the choice is kept wherever it came from.
      const render = async (status, { folder, ...options }) => {
        const recent = await folders();
        const browse = folder ? await folders(folder) : undefined;
        return html(res, status, newSession(csrf, {
          recent: recent.recent, home: recent.home, browse: browse?.error ? undefined : browse,
          ...options, error: options.error || recent.error || browse?.error,
        }));
      };
      if (get) return render(200, { folder: url.searchParams.get('path') || '' });
      const form = await readForm(req);
      if (form.get('csrf') !== csrf) fail(403, 'Refresh and try again.');
      const folder = form.get('folder') || '';
      const draft = form.get('text') || '';
      const agent = form.get('agent') || 'claude';
      try {
        // Starting waits for Claude Code to report the session and for the session list to show it.
        const { id } = await sessionRequest(sessionSocket, '/start', { folder, text: draft, agent }, undefined, { timeout: 60_000 });
        return redirect(res, id ? '/sessions/' + id : '/sessions');
      } catch (error) {
        const known = error.status && error.status < 500;
        return render(known ? error.status : 503, {
          folder, selected: folder, draft, agent,
          error: known ? error.message : 'Claude Code did not confirm the new session. Check the session list before trying again.',
        });
      }
    }

    const picture = sessionSocket && get && sessionImagePath.test(path);
    if (picture) {
      const bytes = await sessionRequest(sessionSocket, path, undefined, undefined, { bytes: true }).catch(error => {
        fail(error.status === 404 ? 404 : 503, error.status === 404 ? 'Image not found.' : 'The session connection is unavailable.');
      });
      const type = imageTypes[imageType(bytes)];
      if (!type) fail(502, 'The session sent something other than an image.');
      return res.writeHead(200, {
        'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'", 'Content-Length': bytes.length,
      }).end(bytes);
    }

    if (sessionSocket && sessionPath.test(path) && (get || post)) {
      let form;
      if (post) {
        // Only session posts carry photos; every other form keeps the small limit.
        form = await readForm(req, sessionUploadLimit);
        if (form.get('csrf') !== csrf) fail(403, 'Refresh and try again.');
      }
      const receiptId = url.searchParams.get('receipt');
      const query = receiptId && /^[a-f0-9-]{36}$/.test(receiptId) ? '?receipt=' + receiptId : '';
      const { session, receipt } = await sessionRequest(sessionSocket, path + query).catch(error => {
        if (error.status === 404) fail(404, 'This session is no longer open.');
        fail(503, 'The session connection is unavailable.');
      });
      const item = withNickname(session);
      const content = sessionReply(item);
      if (get) {
        const chips = item.canSend ? await replySuggestions(item.nickname || item.title, item.state === 'Busy' ? [] :
          (item.conversation || []).map(message => ({ from: message.state ? 'operator' : 'agent', text: message.text }))) : '';
        return renderFragment(req, res, content + chips, revision =>
          sessionDetail(item, content, revision, csrf, randomUUID(), {
            receipt: item.conversation?.some(message => message.id === receiptId) ? undefined : receipt, suggestions: chips,
          }));
      }

      if (form.has('favorite')) {
        store.favoriteSession(item.id, form.get('favorite') === '1');
        return redirect(res, path);
      }

      if (form.has('end')) {
        try {
          await sessionRequest(sessionSocket, path + '/end', {}, undefined, { timeout: 25_000 });
        } catch (error) {
          const endError = error.status && error.status < 500 ? error.message : 'The session did not confirm it ended. Check the session list.';
          return html(res, error.status || 503, sessionDetail(item, content, '', csrf, randomUUID(), { endError }));
        }
        return redirect(res, '/sessions');
      }

      if (form.has('nickname')) {
        const nicknameDraft = form.get('nickname');
        try {
          store.renameSession(item.id, nicknameDraft);
        } catch (error) {
          if (error.status !== 400) throw error;
          return html(res, 400, sessionDetail(item, content, '', csrf, randomUUID(), {
            renameError: error.message, nicknameDraft,
          }));
        }
        return redirect(res, path);
      }

      const id = form.get('id');
      const draft = form.get('text') ?? '';
      try {
        const images = sessionImages(form.getAll('image'));
        await sessionRequest(sessionSocket, path, { id, text: draft, images }, readRelayKey(dirname(sessionSocket)));
      } catch (error) {
        const message = error.status && error.status < 500 ? error.message :
          'The send could not be confirmed. Check the session before retrying.';
        return html(res, error.status || 503, sessionDetail(item, content, '', csrf, id, { error: message, draft }));
      }
      return redirect(res, path + '?receipt=' + encodeURIComponent(id));
    }

    const name = channelPath.exec(path)?.[1];
    if (name && (get || post)) {
      if (!store.agent(name)) fail(404, 'Channel not found.');
      const before = cursor(url.searchParams.get('before'), Number.MAX_SAFE_INTEGER);
      const history = store.messagesBefore(name, before);
      const content = channelFragment(name, history);
      if (get) {
        const before = url.searchParams.has('before');
        const chips = before ? '' : await replySuggestions(name, history.messages.map(message => ({
          from: message.sender === 'operator' ? 'operator' : 'agent', text: message.text,
        })));
        return renderFragment(req, res, content + chips, revision =>
          channelDetail(name, content, revision, csrf, randomUUID(), { before, suggestions: chips }));
      }
      const form = await readForm(req);
      if (form.get('csrf') !== csrf) fail(403, 'Refresh and try again.');
      try {
        store.message(name, { id: form.get('id'), text: form.get('text') }, 'operator');
      } catch (error) {
        if (error.status !== 400 && error.status !== 409) throw error;
        return html(res, error.status, channelDetail(name, content, '', csrf, randomUUID(), {
          error: error.message, draft: form.get('text'),
        }));
      }
      return redirect(res, path + '#latest');
    }

    const id = questionPath.exec(path)?.[1];
    if (id && (get || post)) {
      const item = store.read(id);
      if (!item) fail(404, 'Question not found.');
      if (get) return html(res, 200, questionDetail(item, csrf));
      const form = await readForm(req);
      if (form.get('csrf') !== csrf) fail(403, 'Refresh and try again.');
      if (form.has('dismiss')) {
        try {
          store.dismiss(id);
        } catch (error) {
          if (error.status !== 409) throw error;
          return html(res, 409, questionDetail(store.read(id), csrf, error.message));
        }
        return redirect(res, '/');
      }
      try {
        store.answer(id, reuseAnswer(item, form), 'web');
      } catch (error) {
        if (error.status !== 400 && error.status !== 409) throw error;
        return html(res, error.status, questionDetail(store.read(id), csrf, error.message, form.get('answer'), form.has('reuse')));
      }
      return redirect(res, '/');
    }
    fail(404, 'Page not found.');
  }

  // Photo uploads from a phone on a slow uplink need longer than a text post; headers still arrive within 10 seconds.
  const server = createServer({ requestTimeout: 60_000, headersTimeout: 10_000 }, (req, res) => {
    if (origin.startsWith('https:')) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    handle(req, res).catch(error => {
      if (!error.status) console.error('Request failed:', error.code || error.message);
      const message = error.status ? error.message : 'Something went wrong. Please try again.';
      const status = error.status || 500;
      // The rest of an oversized body is unread, so the connection cannot carry another request.
      if (status === 413) res.setHeader('Connection', 'close');
      if (req.url?.startsWith('/api/') || req.url === '/push') return json(res, status, { error: message });
      html(res, status, page('Agent Inbox', `<main><h1>${status}</h1><p>${message}</p><p><a href="/">Open inbox</a></p></main>`));
    });
  });

  const workers = [];
  return {
    server, store,
    startNotifications() {
      if (vapid) workers.push(deliverPush(store, vapid, abort.signal));
      if (vapid && sessionSocket) workers.push(watchSessions(store, () => sessionRequest(sessionSocket, '/sessions'), abort.signal));
      if (telegram.token) workers.push(deliverTelegram(store, telegram, origin, abort.signal));
      for (const worker of workers) worker.catch(error => {
        if (error.name !== 'AbortError') console.error('Notification worker stopped:', error.code || error.message);
      });
    },
    async close() {
      abort.abort();
      await Promise.allSettled(workers);
      await new Promise(resolve => server.close(resolve));
      store.close();
    },
  };
}

function write(res, status, type, content) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    // blob: is only for previews of photos the operator picked on this device.
    'Content-Security-Policy': "default-src 'self'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    // Same-origin form posts need an Origin header for CSRF validation.
    'Referrer-Policy': 'same-origin',
  });
  res.end(content);
}

const html = (res, status, body) => write(res, status, 'text/html; charset=utf-8', body);
const json = (res, status, body) => write(res, status, 'application/json; charset=utf-8', JSON.stringify(body));
const redirect = (res, path) => res.writeHead(303, { Location: path, 'Cache-Control': 'no-store' }).end();

async function readBody(req, type, limit = 32_768) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== type) fail(415, 'Unsupported request format.');
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      req.resume();
      fail(413, 'Request is too large.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(req) {
  const body = await readBody(req, 'application/json');
  let input;
  try { input = JSON.parse(body); } catch { fail(400, 'Send valid JSON.'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, 'Send a JSON object.');
  return input;
}

async function readForm(req, limit) {
  return new URLSearchParams(await readBody(req, 'application/x-www-form-urlencoded', limit));
}

// The compose form sends each downscaled photo as a data URL; the bridge checks the bytes again.
function sessionImages(values) {
  if (values.length > sessionImageLimit) fail(400, `Attach up to ${sessionImageLimit} images.`);
  return values.map(value => {
    const bytes = Buffer.from(/^data:image\/[\w.+-]+;base64,([A-Za-z0-9+/]*={0,2})$/.exec(value)?.[1] ?? '', 'base64');
    if (!imageType(bytes)) fail(400, 'Attach JPEG, PNG, WebP or GIF images.');
    return bytes.toString('base64');
  });
}

// The ticked reuse box adds the prefix unless the operator already typed it. store.answer() still checks the length.
function reuseAnswer(item, form) {
  const answer = form.get('answer')?.trim();
  if (!form.has('reuse') || !offersReuse(item) || !answer || /^reuse:/i.test(answer)) return form.get('answer');
  return reusePrefix + answer;
}

function cursor(value, fallback) {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) fail(400, 'Use an integer cursor.');
  return Number(value);
}

if (import.meta.main) {
  process.umask(0o077);
  const app = createApp(process.env);
  const port = Number(process.env.PORT || 8788);
  app.server.listen(port, process.env.BIND_ADDRESS || '127.0.0.1', () => {
    console.log('Agent Inbox listening on port ' + port + '.');
    app.startNotifications();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close().catch(error => {
    console.error(error);
    process.exitCode = 1;
  }));
}

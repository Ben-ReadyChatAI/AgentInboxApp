import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  authorizedRelay, imageType, imageTypes, messageId, readRelayKey, readSessionMessage, sessionEndPath, sessionImagePath, sessionPath, sessionUploadLimit,
} from './sessions.mjs';
import { localSessions } from './session-providers.mjs';
import { localSummaryModel, sessionSummaries } from './session-summaries.mjs';
import { claudeSuggester, readSuggestionRequest, replySuggestions } from './session-suggestions.mjs';

const labels = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', agy: 'Antigravity', kimi: 'Kimi' };
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

function sessionView({ id, title, project, repo, state, startedAt, reply, replyAt, finishedAt, deliver, end, method }) {
  return {
    id, title, project, repo, state, startedAt, reply, replyAt, finishedAt,
    provider: labels[id.split(':')[0]], canSend: !!deliver, canEnd: !!end, method,
  };
}

async function readStartRequest(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 20_000) fail(413, 'Message is too large.');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks)); } catch { fail(400, 'Invalid start request.'); }
  const text = typeof data?.text === 'string' ? data.text.trim() : '';
  if (!text || text.length > 4000 || text.includes('\0')) fail(400, 'Enter a first message between 1 and 4000 characters.');
  if (typeof data.folder !== 'string' || !data.folder || data.folder.length > 4096 || data.folder.includes('\0')) fail(400, 'Choose a folder.');
  const agent = data.agent ?? 'claude';
  if (!['claude', 'codex', 'kimi'].includes(agent)) fail(400, 'Choose Claude Code, Codex or Kimi.');
  return { folder: data.folder, text, agent };
}

// Absolute paths to image files, bare or in Markdown, in an agent's reply text.
const imagePaths = /(?<![\w.\/~-])\/(?:[\w.@+~,=-]+\/)*[\w.@+~,=-]+\.(?:png|jpe?g|gif|webp)(?!\.?[\w\/-])/gi;
const servedImage = /\.(?:png|jpe?g|gif|webp)$/i;
const imageLimit = 15 * 1024 * 1024;

// Only a regular image file passes: no FIFOs, devices, directories, oversized or mislabelled files.
// Listing reads the first bytes; serving reads the whole file. The reference changes with the file,
// so a cached copy never outlives an overwritten screenshot.
function openImage(path, whole = false) {
  let fd;
  try {
    const real = realpathSync(path);
    if (!servedImage.test(real)) return;
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > imageLimit) return;
    const bytes = Buffer.alloc(whole ? info.size : Math.min(info.size, 12));
    const data = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0));
    if (!imageType(data)) return;
    return { data, ref: createHash('sha256').update(`${path}\0${info.mtimeMs}\0${info.size}`).digest('base64url') };
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

const imagesAt = paths => paths.flatMap(path => {
  const ref = openImage(path)?.ref;
  return ref ? [{ path, ref }] : [];
});

function replyRank({ reply, replyAt }) {
  if (!reply) return -1;
  return Number.isFinite(replyAt) && replyAt > 0 ? replyAt : 0;
}

export function createSessionHost({ providers, journal = ':memory:', relayKey, summarize, uploads, suggest }) {
  if (uploads) mkdirSync(uploads, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(journal);
  db.exec(`CREATE TABLE IF NOT EXISTS sends (
    id TEXT PRIMARY KEY, session TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL,
    body TEXT, sent_at INTEGER, images TEXT
  )`);
  const columns = db.prepare('PRAGMA table_info(sends)').all().map(column => column.name);
  if (!columns.includes('body')) db.exec('ALTER TABLE sends ADD COLUMN body TEXT');
  if (!columns.includes('sent_at')) db.exec('ALTER TABLE sends ADD COLUMN sent_at INTEGER');
  if (!columns.includes('images')) db.exec('ALTER TABLE sends ADD COLUMN images TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS recent_sends ON sends(session, sent_at DESC) WHERE body IS NOT NULL');
  const find = db.prepare('SELECT session, digest, state FROM sends WHERE id = ?');
  const reserve = db.prepare("INSERT INTO sends (id, session, digest, state, body, sent_at, images) VALUES (?, ?, ?, 'uncertain', ?, ?, ?)");
  const accept = db.prepare("UPDATE sends SET state = 'accepted' WHERE id = ?");
  const forget = db.prepare('DELETE FROM sends WHERE id = ?');
  const recent = db.prepare(`SELECT id, body AS text, sent_at AS at, state, images FROM sends
    WHERE session = ? AND body IS NOT NULL ORDER BY sent_at DESC, rowid DESC LIMIT 6`);
  const trim = db.prepare(`UPDATE sends SET body = NULL WHERE id IN (
    SELECT id FROM sends WHERE session = ? AND body IS NOT NULL ORDER BY sent_at DESC, rowid DESC LIMIT -1 OFFSET 6
  )`);
  const summaries = sessionSummaries(db, summarize);
  const suggestions = replySuggestions(db, suggest);

  // Images appear only for paths in this session's own replies and the operator's uploads to it.
  function conversationOf(sid, session) {
    const replies = session.replyHistory?.length ? session.replyHistory : session.reply ? [session] : [];
    return [
      ...recent.all(sid).reverse().map(({ images, ...message }) => ({
        ...message, images: imagesAt(images ? JSON.parse(images).map(name => join(uploads, name)) : []),
      })),
      ...replies.toReversed().map(({ reply, replyAt }) => ({
        id: createHash('sha256').update(reply + '\0' + replyAt).digest('base64url'), text: reply, at: replyAt,
        images: imagesAt([...new Set(reply.match(imagePaths))].slice(0, 8)),
      })),
    ].sort((a, b) => (a.at || 0) - (b.at || 0));
  }

  const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
    const json = (status, body) => res.writeHead(status, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    }).end(JSON.stringify(body));
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const sid = sessionPath.exec(path)?.[1];
      if (req.method === 'GET' && path === '/sessions') {
        const sessions = (await providers.list()).toSorted((a, b) => replyRank(b) - replyRank(a));
        return json(200, { sessions: sessions.map(sessionView) });
      }
      const picture = req.method === 'GET' && sessionImagePath.exec(path);
      if (picture) {
        const session = await providers.get(picture[1]);
        const found = session && conversationOf(picture[1], session).flatMap(message => message.images)
          .find(image => image.ref === picture[2]);
        const image = found && openImage(found.path, true);
        // A file swapped since the listing has a different reference and is refused.
        if (image?.ref !== picture[2]) fail(404, 'Image not found.');
        return res.writeHead(200, {
          'Content-Type': imageTypes[imageType(image.data)], 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
        }).end(image.data);
      }
      // The inbox asks only while a chat is open and its Suggested replies setting is on.
      if (req.method === 'POST' && path === '/suggestions') {
        return json(200, suggestions.read(await readSuggestionRequest(req)));
      }
      if (req.method === 'GET' && path === '/folders') {
        if (!providers.folders) fail(404, 'Session route not found.');
        try { return json(200, providers.folders(url.searchParams.get('path') || '')); }
        catch (error) { fail(error.rejected ? 400 : 503, error.rejected ? error.message : 'Folders are unavailable.'); }
      }
      if (req.method === 'POST' && path === '/start') {
        if (!providers.start) fail(404, 'Session route not found.');
        const request = await readStartRequest(req);
        try { return json(201, { id: await providers.start(request) }); }
        catch (error) { fail(error.rejected ? 409 : 503, error.rejected ? error.message : 'Claude Code did not confirm the new session.'); }
      }
      const ending = req.method === 'POST' && sessionEndPath.exec(path)?.[1];
      if (ending) {
        const session = await providers.get(ending, { fresh: true });
        if (!session?.end) fail(409, 'This session cannot be ended from the inbox.');
        try { await session.end(); }
        catch (error) { fail(error.rejected ? 409 : 503, error.rejected ? error.message : 'The session did not confirm it ended.'); }
        // The operator lands on the session list next, which must not show the ended session.
        providers.forget?.(ending);
        return json(200, { ended: true });
      }
      if (!sid || !['GET', 'POST'].includes(req.method)) fail(404, 'Session route not found.');
      if (req.method === 'GET') {
        const session = await providers.get(sid);
        if (!session) fail(404, 'This session is no longer open.');
        const id = url.searchParams.get('receipt');
        const receipt = messageId.test(id || '') ? find.get(id) : null;
        return json(200, {
          session: {
            ...sessionView(session), ...summaries.read(session), request: session.request, topic: session.topic,
            conversation: conversationOf(sid, session),
          },
          receipt: receipt?.session === sid ? receipt.state : undefined,
        });
      }

      const { id, text, images } = await readSessionMessage(req, sessionUploadLimit);
      // Image hashes join the digest, so a retry only deduplicates when it carries the same pictures.
      const digest = images.reduce((hash, image) => hash.update('\0' + createHash('sha256').update(image).digest('hex')),
        createHash('sha256').update(text)).digest('hex');
      const session = await providers.get(sid, { fresh: true });
      if (session?.method === 'hook' && !authorizedRelay(req, relayKey)) fail(403, 'Inbox relay authorization failed.');
      const previous = find.get(id);
      if (previous) {
        if (sid !== previous.session || digest !== previous.digest) fail(409, 'This message ID is already in use.');
        return json(200, { receipt: previous.state });
      }
      if (!session?.deliver) fail(409, 'This session cannot receive messages right now.');
      if (images.length && !uploads) fail(409, 'This session bridge cannot receive images.');
      // The bridge names every file itself; nothing from the request reaches the path.
      const names = images.map((image, n) => `${id}-${n + 1}.${imageType(image)}`);
      const files = names.map(name => join(uploads, name));
      const discard = () => { for (const file of files) rmSync(file, { force: true }); };
      discard();
      images.forEach((image, n) => writeFileSync(files[n], image, { mode: 0o600, flag: 'wx' }));
      reserve.run(id, sid, digest, text, Date.now(), names.length ? JSON.stringify(names) : null);
      let receipt = 'uncertain';
      try {
        await session.deliver(text, id, files);
        accept.run(id);
        receipt = 'accepted';
      } catch (error) {
        if (error?.rejected) {
          forget.run(id);
          discard();
          fail(409, error.message);
        }
      }
      trim.run(sid);
      return json(receipt === 'accepted' ? 201 : 202, { receipt });
    } catch (error) {
      // The rest of an oversized body is unread, so the connection cannot carry another request.
      if (error.status === 413) res.setHeader('Connection', 'close');
      json(error.status || 503, { error: error.status ? error.message : 'The session connection is unavailable.' });
    }
  });
  server.once('close', () => {
    summaries.close();
    suggestions.close();
    db.close();
  });
  return server;
}

if (import.meta.main) {
  process.umask(0o077);
  const root = process.env.AGENT_SESSIONS_DIR || join(homedir(), '.local/state/agent-inbox-sessions');
  const socket = process.env.AGENT_SESSIONS_SOCKET || join(root, 'bridge.sock');
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const bridge = createSessionHost({
    providers: localSessions({ root }), journal: join(root, 'delivery.sqlite'), relayKey: readRelayKey(root), uploads: join(root, 'uploads'),
    summarize: localSummaryModel(process.env.AGENT_SESSIONS_SUMMARY_MODEL),
    suggest: claudeSuggester(),
  });
  bridge.listen(socket, () => {
    chmodSync(socket, 0o600);
    console.log('Agent Inbox session bridge listening on its private Unix socket.');
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => bridge.close());
}

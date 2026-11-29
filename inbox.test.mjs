import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { createApp } from './server.mjs';
import { deliverPush, telegramReply, watchSessions } from './notifications.mjs';
import { dismissal, openStore } from './store.mjs';

const run = promisify(execFile);
const operator = 'a'.repeat(64);
const writer = 'b'.repeat(64);
const reviewer = 'c'.repeat(64);
const input = (question, fields = {}) => ({ id: randomUUID(), run_id: 'run-1', question, ...fields });

test('two CLI agents get their own replies, ownership survives restart, retries are idempotent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-inbox-'));
  const origin = 'https://inbox.example.test';
  const env = {
    INBOX_ORIGIN: origin, OPERATOR_KEY: operator,
    AGENT_KEYS: JSON.stringify({ writer, reviewer }), DATABASE_PATH: join(dir, 'test.sqlite'),
  };
  let app;
  async function start() {
    app = createApp(env);
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + app.server.address().port;
  }
  try {
    let url = await start();
    const first = input('Publish <our draft>?', { choices: ['Yes', 'No'] });
    const second = input('Which logs should I collect?', { run_id: 'run-2' });
    const cli = (key, ...args) => run(process.execPath, ['agent.mjs', ...args], {
      env: { ...process.env, AGENT_INBOX_URL: url, AGENT_INBOX_KEY: key }, timeout: 8000,
    }).then(result => JSON.parse(result.stdout));
    const api = (path, key, body) => fetch(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const ask = (key, item) => cli(key, 'ask', item.id, item.run_id, item.question, ...(item.choices || []));
    const submitted = await Promise.all([ask(writer, first), ask(reviewer, second)]);
    assert.deepEqual(submitted.map(item => item.status), ['pending', 'pending']);
    assert.equal((await api('/api/questions', writer, first)).status, 200);
    assert.equal((await api('/api/questions', writer, { ...first, question: 'A different question' })).status, 409);
    assert.equal((await api('/api/questions', reviewer, first)).status, 409);
    assert.equal((await api('/api/questions/' + first.id, reviewer)).status, 404);
    assert.equal((await api('/api/questions/' + first.id, operator)).status, 401);

    await app.close();
    url = await start();
    assert.equal((await (await api('/api/questions/' + second.id, reviewer)).json()).status, 'pending');
    const response = await fetch(url + '/login', {
      method: 'POST', redirect: 'manual', headers: { Origin: origin },
      body: new URLSearchParams({ key: operator, next: '/questions/' + first.id }),
    });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/questions/' + first.id);
    assert.match(response.headers.get('set-cookie'), /HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const pending = await fetch(url + '/', { headers: { Cookie: cookie } });
    assert.equal(pending.headers.get('referrer-policy'), 'same-origin');
    assert.match(await pending.text(), /Publish &lt;our draft&gt;\?/);
    const fragment = await fetch(url + '/', { headers: { Cookie: cookie, 'X-Inbox-Fragment': 'queue' } });
    assert.equal((await fetch(url + '/', {
      headers: { Cookie: cookie, 'X-Inbox-Fragment': 'queue', 'If-None-Match': fragment.headers.get('etag') },
    })).status, 304);
    const responder = async (item, answer, options = {}) => {
      const path = '/questions/' + item.id;
      const detail = await (await fetch(url + path, { headers: { Cookie: cookie } })).text();
      const csrf = /name="csrf" value="([^"]+)"/.exec(detail)?.[1];
      return fetch(url + path, {
        method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: options.origin || origin },
        body: new URLSearchParams({ csrf: options.csrf || csrf, answer }),
      });
    };

    const waiting = cli(writer, 'wait', first.id);
    const alsoWaiting = cli(reviewer, 'wait', second.id);
    assert.equal((await responder(first, 'Not a choice')).status, 400);
    assert.equal((await responder(first, 'Yes', { origin: 'https://another.example' })).status, 403);
    assert.equal((await responder(first, 'Yes', { csrf: 'invalid-token' })).status, 403);
    const submittedAnswer = await responder(first, 'Yes');
    assert.equal(submittedAnswer.status, 303);
    const nextPage = submittedAnswer.headers.get('location');
    const returnPage = await (await fetch(new URL(nextPage, url), { headers: { Cookie: cookie } })).text();

    const chat = { chatId: '-55', userId: '10' };
    const reply = {
      chat: { id: -55 }, from: { id: 10 }, text: 'The router logs.',
      reply_to_message: { from: { id: 99 }, text: '#inbox_' + second.id + '\nreviewer' },
    };
    assert.equal(telegramReply(app.store, { ...reply, from: { id: 11 } }, chat, 99), undefined);
    assert.equal(telegramReply(app.store, { ...reply, reply_to_message: undefined }, chat, 99), undefined);
    assert.equal(app.store.read(second.id).status, 'pending');
    assert.equal(telegramReply(app.store, reply, chat, 99), 'Answer saved.');
    assert.equal(telegramReply(app.store, reply, chat, 99), 'This question already has an answer.');

    const answers = await Promise.all([waiting, alsoWaiting]);
    assert.equal(nextPage, '/');
    assert.match(returnPage, /Which logs should I collect\?/);
    assert.doesNotMatch(returnPage, /Publish &lt;our draft&gt;\?/);
    assert.deepEqual(answers.map(({ id, agent, run_id, answer, answered_via }) => ({ id, agent, run_id, answer, answered_via })), [
      { id: first.id, agent: 'writer', run_id: first.run_id, answer: 'Yes', answered_via: 'web' },
      { id: second.id, agent: 'reviewer', run_id: second.run_id, answer: 'The router logs.', answered_via: 'telegram' },
    ]);
    const replay = await ask(writer, first);
    assert.equal(replay.answer, 'Yes');
    assert.match(await (await fetch(url + '/', { headers: { Cookie: cookie } })).text(), /There are no pending questions/);
  } finally {
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dismissing answers a stale question with a best-judgement instruction the agent can detect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-dismiss-'));
  const origin = 'https://inbox.example.test';
  const app = createApp({
    INBOX_ORIGIN: origin, OPERATOR_KEY: operator, AGENT_KEYS: JSON.stringify({ writer }), DATABASE_PATH: join(dir, 'test.sqlite'),
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.server.address().port;
  try {
    const api = (path, body) => fetch(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + writer, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const stale = input('Apply to the <old> job?', { choices: ['Apply', 'Skip'] });
    const written = input('What should the cover letter say?');
    const answered = input('Which logs?');
    for (const item of [stale, written, answered]) assert.equal((await api('/api/questions', item)).status, 201);
    const login = await fetch(url + '/login', {
      method: 'POST', redirect: 'manual', headers: { Origin: origin }, body: new URLSearchParams({ key: operator }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const listing = await (await fetch(url + '/', { headers: { Cookie: cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(listing)?.[1];
    assert.match(listing, new RegExp(`<form class="dismiss" method="post" action="/questions/${stale.id}">`));
    assert.match(await (await fetch(url + '/questions/' + written.id, { headers: { Cookie: cookie } })).text(), /name="dismiss"/);
    const post = (item, fields, headers = {}) => fetch(url + '/questions/' + item.id, {
      method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: origin, ...headers }, body: new URLSearchParams(fields),
    });

    assert.equal((await post(stale, { csrf: 'invalid-token', dismiss: '1' })).status, 403);
    assert.equal((await post(stale, { csrf, dismiss: '1' }, { Cookie: '' })).status, 401);
    assert.equal(app.store.read(stale.id).status, 'pending');
    for (const item of [stale, written]) {
      const response = await post(item, { csrf, dismiss: '1' });
      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/');
    }
    const seen = await (await api('/api/questions/' + stale.id)).json();
    assert.deepEqual([seen.status, seen.answered_via, seen.answer], ['answered', 'dismissed', dismissal]);
    assert.equal(app.store.read(written.id).answered_via, 'dismissed');

    const pending = await (await fetch(url + '/', { headers: { Cookie: cookie } })).text();
    assert.doesNotMatch(pending, /old&gt; job/);
    assert.doesNotMatch(pending, /cover letter/);
    assert.match(pending, /Which logs\?/);
    const later = await post(stale, { csrf, answer: 'Apply' });
    assert.equal(later.status, 409);
    assert.match(await later.text(), /This question already has an answer/);
    const reply = {
      chat: { id: -55 }, from: { id: 10 }, text: 'Write it formally.',
      reply_to_message: { from: { id: 99 }, text: '#inbox_' + written.id + '\nwriter' },
    };
    assert.equal(telegramReply(app.store, reply, { chatId: '-55', userId: '10' }, 99), 'This question already has an answer.');
    assert.equal(app.store.read(written.id).answer, dismissal);

    app.store.answer(answered.id, 'The router logs.', 'web');
    assert.equal((await post(answered, { csrf, dismiss: '1' })).status, 409);
    assert.equal(app.store.read(answered.id).answer, 'The router logs.');
    assert.throws(() => app.store.dismiss(randomUUID()), { status: 404 });

    const settingsPage = await fetch(url + '/settings', { headers: { Cookie: cookie } });
    assert.match(await settingsPage.text(), /<form method="post" action="\/logout"/);
    assert.match(await (await fetch(url + '/settings')).text(), /name="next" value="\/settings"/);
    assert.doesNotMatch(listing, /action="\/logout"/);

    const history = await (await fetch(url + '/?view=answered', { headers: { Cookie: cookie } })).text();
    assert.equal(history.match(/ · Dismissed<\/span>/g).length, 2);
    assert.doesNotMatch(history, /name="dismiss"/);
    const detail = await (await fetch(url + '/questions/' + stale.id, { headers: { Cookie: cookie } })).text();
    assert.match(detail, /<h2>Dismissed<\/h2>/);
    assert.doesNotMatch(detail, /name="dismiss"/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('push jobs route to the exact question or agent channel without message text', async () => {
  const store = openStore(':memory:');
  const controller = new AbortController();
  const device = { endpoint: 'https://fcm.googleapis.com/fcm/send/device', keys: { p256dh: 'x'.repeat(87), auth: 'y'.repeat(22) } };
  try {
    store.subscribe(device);
    const first = input('Sensitive question');
    const canceled = input('Already answered');
    store.create('writer', first);
    store.create('writer', canceled);
    store.answer(canceled.id, 'Done', 'web');
    const dropped = input('No longer needed');
    store.create('writer', dropped);
    store.dismiss(dropped.id);
    store.message('writer', { id: randomUUID(), text: 'Sensitive message' }, 'agent');
    store.message('writer', { id: randomUUID(), text: 'Operator reply' }, 'operator');
    assert.equal(store.deliveries().length, 2);
    const deliveries = [];
    await assert.rejects(deliverPush(store, {}, controller.signal, async (...args) => {
      deliveries.push(args);
      controller.abort();
    }), { name: 'AbortError' });
    assert.deepEqual(deliveries.map(([subscription, payload]) => [subscription, JSON.parse(payload)]), [
      [device, { path: '/questions/' + first.id }],
      [device, { path: '/channels/writer' }],
    ]);
    assert.equal(store.deliveries().length, 0);
    store.create('writer', input('Another question'));
    store.unsubscribe(device.endpoint);
    assert.equal(store.deliveries().length, 0);
  } finally {
    store.close();
  }
});

test('session pushes name the session when a turn finishes or needs input, and stay quiet otherwise', async () => {
  const store = openStore(':memory:');
  const controller = new AbortController();
  const device = { endpoint: 'https://fcm.googleapis.com/fcm/send/device', keys: { p256dh: 'x'.repeat(87), auth: 'y'.repeat(22) } };
  const row = (id, state, finishedAt, provider = 'Claude Code') => ({ id, state, finishedAt, provider, title: 'Title of ' + id,
    reply: id === 'claude:a' ? '**Done.** All 14 tests pass and the `inbox` is deployed. ' + 'More detail. '.repeat(20) : '' });
  const steps = [
    // First sight: nothing, even for a finished turn or a waiting session.
    [row('claude:a', 'Busy', null), row('claude:b', 'Idle', 100), row('codex:c', 'Waiting', 5, 'Codex'),
      row('opencode:d', 'Busy', undefined, 'OpenCode'), row('claude:w', 'Busy', 7), row('claude:old', 'Busy', undefined)],
    [row('claude:a', 'Idle', 200), row('claude:b', 'Idle', 100), row('codex:c', 'Idle', 5, 'Codex'),
      row('opencode:d', 'Idle', undefined, 'OpenCode'), row('claude:w', 'Waiting', 7), row('claude:old', 'Busy', 50)],
    // The bridge state dips to Idle mid-turn but finishedAt holds, an older marker reappears, a session vanishes.
    [row('claude:b', 'Busy', 90), row('codex:c', 'Busy', 5, 'Codex'), row('claude:w', 'Idle', 7), row('claude:old', 'Idle', 50)],
    [row('claude:b', 'Idle', 100), row('codex:c', 'Idle', 5, 'Codex'), row('claude:w', 'Busy', 7)],
    new Error('bridge restarted'),
    [row('claude:a', 'Idle', 300), row('claude:w', 'Waiting', 7)],
  ];
  try {
    store.subscribe(device);
    store.renameSession('claude:a', 'Inbox pushes');
    await assert.rejects(watchSessions(store, async () => {
      const step = steps.shift();
      if (!steps.length) controller.abort();
      if (step instanceof Error) throw step;
      return { sessions: step };
    }, controller.signal, 0), { name: 'AbortError' });
    const said = 'Done. All 14 tests pass and the inbox is deployed. ' + 'More detail. '.repeat(20);
    const latest = said.slice(0, 179).trimEnd() + '…';
    assert.deepEqual(store.deliveries().map(job => [job.target, job.title, job.body]).sort(), [
      ['/sessions/claude:a', 'Claude Code · Inbox pushes', latest],
      ['/sessions/claude:w', 'Claude Code · Title of claude:w needs your input', 'Needs your input.'],
      ['/sessions/opencode:d', 'OpenCode · Title of opencode:d', 'Finished its latest task.'],
    ]);
    const sent = [];
    const delivery = new AbortController();
    await assert.rejects(deliverPush(store, {}, delivery.signal, async (subscription, payload) => {
      sent.push(JSON.parse(payload));
      if (sent.length === 3) delivery.abort();
    }), { name: 'AbortError' });
    assert.deepEqual(sent.find(payload => payload.path === '/sessions/claude:a'),
      { path: '/sessions/claude:a', title: 'Claude Code · Inbox pushes', body: latest });
    assert.equal(store.deliveries().length, 0);
  } finally {
    store.close();
  }
});

test('an existing database gains push text without losing queued jobs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-inbox-migrate-'));
  const path = join(dir, 'old.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE subscriptions (endpoint TEXT PRIMARY KEY, subscription TEXT NOT NULL);
    CREATE TABLE push_jobs (id TEXT NOT NULL, target TEXT NOT NULL,
      endpoint TEXT NOT NULL REFERENCES subscriptions(endpoint) ON DELETE CASCADE,
      next_try INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (id, target, endpoint));
    INSERT INTO subscriptions VALUES ('e', '{}');
    INSERT INTO push_jobs (id, target, endpoint) VALUES ('q', '/channels/writer', 'e');`);
  old.close();
  for (let open = 0; open < 2; open++) {
    const store = openStore(path);
    try {
      if (!open) store.notify('/sessions/claude:a', 'Done');
      assert.deepEqual(store.deliveries().map(job => [job.target, job.body]).sort(),
        [['/channels/writer', null], ['/sessions/claude:a', 'Done']]);
    } finally {
      store.close();
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

test('a service worker notification click opens the matching question', async () => {
  const handlers = new Map();
  let notification;
  let opened;
  const self = {
    addEventListener: (name, fn) => handlers.set(name, fn),
    registration: { showNotification: async (title, options) => { notification = { title, ...options }; } },
    clients: { matchAll: async () => [], openWindow: async url => { opened = url; } },
    location: { origin: 'https://inbox.example.test' },
  };
  runInNewContext(readFileSync(new URL('./public/sw.js', import.meta.url), 'utf8'), { self, URL });
  const id = randomUUID();
  await new Promise(resolve => handlers.get('push')({ data: { json: () => ({ path: '/questions/' + id }) }, waitUntil: resolve }));
  assert.equal(notification.data.path, '/questions/' + id);
  await new Promise(resolve => handlers.get('notificationclick')({
    notification: { ...notification, close() {} }, waitUntil: resolve,
  }));
  assert.equal(opened, self.location.origin + '/questions/' + id);
  assert.equal(notification.body, 'An agent is waiting for your answer.');

  const session = '/sessions/claude:' + id;
  const body = 'All 14 tests pass and the inbox is deployed.';
  await new Promise(resolve => handlers.get('push')({ data: { json: () => ({ path: session, title: 'Claude Code · Inbox pushes', body }) }, waitUntil: resolve }));
  assert.deepEqual([notification.title, notification.body, notification.tag, notification.renotify], ['Claude Code · Inbox pushes', body, session, true]);
  await new Promise(resolve => handlers.get('notificationclick')({
    notification: { ...notification, close() {} }, waitUntil: resolve,
  }));
  assert.equal(opened, self.location.origin + session);
  await new Promise(resolve => handlers.get('push')({ data: { json: () => ({ path: '/sessions/../settings' }) }, waitUntil: resolve }));
  assert.deepEqual([notification.data.path, notification.renotify], ['/', false]);
});

test('registered CLI agents independently send, read, and resume their conversation after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-channel-'));
  const enrollment = 'd'.repeat(64);
  const origin = 'https://inbox.example.test';
  const env = {
    INBOX_ORIGIN: origin, OPERATOR_KEY: operator, AGENT_ENROLL_KEY: enrollment,
    DATABASE_PATH: join(dir, 'test.sqlite'),
  };
  let app;
  async function start() {
    app = createApp(env);
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + app.server.address().port;
  }
  try {
    let url = await start();
    const config = join(dir, 'credentials');
    mkdirSync(config, { mode: 0o700 });
    writeFileSync(join(config, '_enrollment.json'), JSON.stringify({ url, key: enrollment }), { mode: 0o600 });
    const cli = (agent, ...args) => run(process.execPath, ['agent.mjs', ...args], {
      env: {
        ...process.env, AGENT_INBOX_URL: url, AGENT_INBOX_AGENT: agent, AGENT_INBOX_CONFIG_DIR: config,
        AGENT_INBOX_ENROLL_KEY: agent === 'codex' ? enrollment : '', AGENT_INBOX_KEY: '',
      }, timeout: 8000,
    }).then(result => JSON.parse(result.stdout));
    await Promise.all([cli('claude', 'register', 'claude'), cli('codex', 'register', 'codex')]);
    await assert.rejects(run(process.execPath, ['agent.mjs', 'register', 'other'], {
      env: { ...process.env, AGENT_INBOX_URL: 'https://different.example.test', AGENT_INBOX_CONFIG_DIR: config, AGENT_INBOX_ENROLL_KEY: '' },
      timeout: 8000,
    }), /private enrollment key is linked to a different inbox/);
    assert.equal(statSync(join(config, 'claude.json')).mode & 0o777, 0o600);
    assert.equal((await cli('claude', 'register', 'claude')).name, 'claude');
    const badRegistration = await fetch(url + '/api/agents', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + enrollment, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'claude', key: 'e'.repeat(64) }),
    });
    assert.equal(badRegistration.status, 409);
    const headers = { 'Content-Type': 'application/json' };
    assert.equal((await fetch(url + '/api/messages', { headers: { ...headers, Authorization: 'Bearer ' + enrollment } })).status, 401);
    const id = randomUUID();
    const first = await cli('claude', 'send', '--id', id, 'From <Claude>');
    await cli('claude', 'send', '--id', id, 'From <Claude>');
    assert.equal((await cli('codex', 'send', 'From Codex')).agent, 'codex');

    const login = await fetch(url + '/login', {
      method: 'POST', redirect: 'manual', headers: { Origin: origin },
      body: new URLSearchParams({ key: operator }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const listing = await (await fetch(url + '/channels', { headers: { Cookie: cookie } })).text();
    assert.match(listing, /From &lt;Claude&gt;/);
    assert.match(listing, /From Codex/);
    const page = await (await fetch(url + '/channels/claude', { headers: { Cookie: cookie } })).text();
    assert.match(page, /From &lt;Claude&gt;/);
    assert.doesNotMatch(page, /From Codex/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1];
    const replyId = /name="id" value="([^"]+)"/.exec(page)?.[1];
    const waiting = cli('claude', 'wait-message', String(first.seq));
    const answer = await fetch(url + '/channels/claude', {
      method: 'POST', redirect: 'manual', headers: { Origin: origin, Cookie: cookie },
      body: new URLSearchParams({ csrf, id: replyId, text: 'Continue the task.' }),
    });
    assert.equal(answer.status, 303);
    assert.deepEqual((await waiting).messages.map(item => item.text), ['Continue the task.']);
    assert.deepEqual((await cli('codex', 'read')).messages.map(item => item.text), ['From Codex']);
    await app.close();
    app = createApp({ ...env, AGENT_ENROLL_KEY: '' });
    const savedClaude = JSON.parse(readFileSync(join(config, 'claude.json'), 'utf8'));
    const previousPort = Number(new URL(url).port);
    await new Promise(resolve => app.server.listen(previousPort, '127.0.0.1', resolve));
    assert.deepEqual((await cli('claude', 'read')).messages.map(item => item.text), ['From <Claude>', 'Continue the task.']);
    assert.equal(app.store.agentForKey((await import('node:crypto')).createHash('sha256').update(savedClaude.key).digest('hex')), 'claude');
  } finally {
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a reuse checkbox, ticked by default, adds the prefix to written answers whose prompt asks for it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-reuse-'));
  const origin = 'https://inbox.example.test';
  const app = createApp({ INBOX_ORIGIN: origin, OPERATOR_KEY: operator, AGENT_KEYS: JSON.stringify({ writer }), DATABASE_PATH: join(dir, 'test.sqlite') });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.server.address().port;
  try {
    const login = await fetch(url + '/login', {
      method: 'POST', redirect: 'manual', headers: { Origin: origin }, body: new URLSearchParams({ key: operator }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const ask = (question, fields) => app.store.create('writer', input(question, fields)).question;
    const detail = async item => (await fetch(url + '/questions/' + item.id, { headers: { Cookie: cookie } })).text();
    const reply = async (item, fields) => {
      const csrf = /name="csrf" value="([^"]+)"/.exec(await detail(item))[1];
      return fetch(url + '/questions/' + item.id, {
        method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: origin },
        body: new URLSearchParams({ csrf, ...fields }),
      });
    };
    const first = 'Where are you based?\n\nReply for this application. Start with “Reuse:” to also save this answer for the same question on other applications.';
    const second = 'Notice period?\n\nReply with rough notes and JobMatchAI will write the answer. Exact: keeps your wording. Reuse: remembers it for this question across jobs.';
    const checkbox = /<input id="reuse" type="checkbox" name="reuse" switch( checked)?>/;

    const ticked = ask(first);
    const page = await detail(ticked);
    assert.equal(checkbox.exec(page)?.[1], ' checked');
    assert.match(page, /<label for="reuse">Reuse this answer on other applications<\/label>/);
    assert.match(page, /maxlength="1993"/);
    assert.equal((await reply(ticked, { answer: '  ', reuse: 'on' })).status, 400);
    assert.equal((await reply(ticked, { answer: 'x'.repeat(1994), reuse: 'on' })).status, 400);
    assert.equal((await reply(ticked, { answer: ' Chicago, Illinois ', reuse: 'on' })).status, 303);
    assert.equal(app.store.read(ticked.id).answer, 'Reuse: Chicago, Illinois');

    const unticked = ask(second);
    assert.equal(checkbox.exec(await detail(unticked))?.[1], ' checked');
    const failed = await reply(unticked, { answer: ' ' });
    assert.equal(failed.status, 400);
    assert.equal(checkbox.exec(await failed.text())?.[1], undefined);
    assert.equal((await reply(unticked, { answer: 'Two weeks' })).status, 303);
    assert.equal(app.store.read(unticked.id).answer, 'Two weeks');

    const prefixed = ask(first);
    assert.equal((await reply(prefixed, { answer: 'reuse: Remote', reuse: 'on' })).status, 303);
    assert.equal(app.store.read(prefixed.id).answer, 'reuse: Remote');

    const plain = ask('Which logs should I collect?');
    const plainPage = await detail(plain);
    assert.doesNotMatch(plainPage, /name="reuse"/);
    assert.match(plainPage, /maxlength="2000"/);
    assert.equal((await reply(plain, { answer: 'All of them', reuse: 'on' })).status, 303);
    assert.equal(app.store.read(plain.id).answer, 'All of them');
    const choice = ask(second, { choices: ['Yes', 'No'] });
    assert.doesNotMatch(await detail(choice), /name="reuse"/);
    assert.equal((await reply(choice, { answer: 'Yes', reuse: 'on' })).status, 303);
    assert.equal(app.store.read(choice.id).answer, 'Yes');
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

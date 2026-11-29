import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createApp } from './server.mjs';
import { createSessionHost } from './session-host.mjs';
import { localSessions } from './session-providers.mjs';
import { sessionRequest } from './sessions.mjs';
import { openStore } from './store.mjs';
import openCode from './opencode-sessions.mjs';

const operator = 'o'.repeat(64);
const origin = 'https://inbox.example.test';

test('Session summaries run on demand and reuse a persisted result across polling and restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-summary-'));
  const socket = join(root, 'bridge.sock');
  const journal = join(root, 'journal.sqlite');
  const path = '/sessions/codex:summary';
  const item = {
    id: 'codex:summary', title: 'Repair checkout tests', topic: 'Find why the integration test fails intermittently.',
    reply: 'The integration test now passes.', earlierReplies: ['The test had a race after checkout.'], finishedAt: 1795615260000,
  };
  const providers = { list: async () => [item], get: async () => item };
  const output = 'The session fixed a checkout race, and the integration test is now passing.';
  const prompts = [];
  let done;
  const summarize = source => {
    prompts.push(source);
    return new Promise(resolve => { done = resolve; });
  };
  const start = async () => {
    const host = createSessionHost({ providers, journal, summarize });
    host.listen(socket);
    await once(host, 'listening');
    return host;
  };
  let host = await start();
  try {
    assert.equal((await sessionRequest(socket, '/sessions')).sessions[0].finishedAt, item.finishedAt);
    assert.equal(prompts.length, 0);
    const first = await sessionRequest(socket, path);
    assert.equal(first.session.summaryStatus, 'preparing');
    assert.equal(first.session.reply, item.reply);
    assert.equal(first.session.earlierReplies, undefined);
    await sessionRequest(socket, path);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].latestAgentUpdate, item.reply);
    assert.deepEqual(prompts[0].earlierAgentUpdates, item.earlierReplies);
    done(output);
    assert.equal((await sessionRequest(socket, path)).session.summary, output);
    await new Promise(resolve => host.close(resolve));
    host = await start();
    assert.equal((await sessionRequest(socket, path)).session.summary, output);
    assert.equal(prompts.length, 1);

    item.reply = 'The full suite is running.';
    assert.equal((await sessionRequest(socket, path)).session.summary, output);
    assert.equal(prompts.length, 1, 'A changed reply must wait through the refresh interval.');
    const cache = new DatabaseSync(journal);
    cache.exec('UPDATE session_summaries SET attempted_at = 0');
    cache.close();
    assert.equal((await sessionRequest(socket, path)).session.summaryStatus, 'preparing');
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].latestAgentUpdate, item.reply);
    done('The focused test passed, and the full suite is running.');
    assert.match((await sessionRequest(socket, path)).session.summary, /full suite is running/);
  } finally {
    await new Promise(resolve => host.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity uses the live conversation lock and reads the user request and visible reply', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-agy-'));
  const id = randomUUID();
  const stale = randomUUID();
  const repo = join(root, 'example-repo');
  const log = join(root, 'brain', id, '.system_generated', 'logs');
  const presence = join(root, 'presence');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(log, { recursive: true });
  mkdirSync(presence);
  const lock = join(presence, id + '.lock');
  writeFileSync(join(presence, stale + '.lock'), '');
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id, title, preview, workspace_uris, status, parent_conversation_id, killed
  )`);
  const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const conversation of [id, stale]) {
    insert.run(conversation, 'Debug build', 'Old preview', JSON.stringify([pathToFileURL(repo).href]), 'CASCADE_RUN_STATUS_RUNNING', '', 0);
  }
  db.close();
  writeFileSync(join(log, 'transcript.jsonl'), [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Find the failing test.' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'The build passed.', created_at: '2026-11-25T12:00:00Z' },
    { source: 'MODEL', type: 'GENERIC', content: 'Private tool event', created_at: '2026-11-25T12:01:00Z' },
  ].map(entry => JSON.stringify(entry)).join('\n'));
  const child = spawn('python3', ['-c', `
import fcntl, sys, time
with open('/proc/self/comm', 'w') as name: name.write('agy')
with open(sys.argv[1], 'a') as locked, open(sys.argv[2]) as unlocked:
    fcntl.flock(locked, fcntl.LOCK_EX)
    print('ready', flush=True)
    time.sleep(15)
`, lock, join(presence, stale + '.lock')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  const socket = join(root, 'bridge.sock');
  const providers = localSessions({ root, agyHome: root, claudeHome: root, codexHome: root, codexSocketDir: root });
  const host = createSessionHost({ providers });
  try {
    assert.equal((await once(lines, 'line'))[0], 'ready');
    host.listen(socket);
    await once(host, 'listening');
    const { sessions } = await sessionRequest(socket, '/sessions');
    assert.deepEqual(sessions.map(session => session.id), ['agy:' + id]);
    const { session } = await sessionRequest(socket, '/sessions/agy:' + id);
    assert.equal(session.provider, 'Antigravity');
    assert.equal(session.canSend, false);
    assert.equal(session.title, 'Debug build');
    assert.equal(session.repo, 'example-repo');
    assert.equal(session.state, 'Busy');
    assert.equal(session.topic, 'Old preview');
    assert.equal(session.request, 'Find the failing test.');
    assert.equal(session.reply, 'The build passed.');
    assert.equal(session.replyAt, Date.parse('2026-11-25T12:00:00Z'));
    assert.ok(Number.isFinite(session.startedAt) && Math.abs(Date.now() - session.startedAt) < 30_000);
    await assert.rejects(sessionRequest(socket, '/sessions/agy:' + id, { id: randomUUID(), text: 'Fixture no-op' }), { status: 409 });
    const exit = once(child, 'exit');
    child.kill();
    await exit;
    assert.equal(await providers.get('agy:' + id, { fresh: true }), undefined);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    await new Promise(resolve => host.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('Sessions shows the recent conversation, saves nicknames, and routes and deduplicates sends', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-sessions-'));
  const socket = join(root, 'bridge.sock');
  const database = join(root, 'inbox.sqlite');
  const journal = join(root, 'test.sqlite');
  const legacy = new DatabaseSync(journal);
  legacy.exec('CREATE TABLE sends (id TEXT PRIMARY KEY, session TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL)');
  legacy.close();
  const relayKey = 'a'.repeat(64);
  writeFileSync(join(root, '.operator-relay-key'), relayKey, { mode: 0o600 });
  const calls = [];
  const items = ['codex', 'claude', 'opencode'].map((provider, index) => ({
    id: provider + ':test',
    title: provider + ' session',
    project: 'local-fixture',
    repo: 'fixture-repo',
    startedAt: Date.parse('2026-11-24T12:00:00Z'),
    summary: index === 0 ? 'Build changes reviewed <locally>.' : undefined,
    topic: 'Check the build and keep the existing behavior.',
    request: 'Yes.',
    state: index === 1 ? 'Idle' : 'Busy',
    reply: [
      '### Last message', '', '- **Changed** `app.css`.', '- [Guide](https://example.test/guide)', '',
      '```sh', 'npm test', '```', '', '<img src=x onerror=alert(1)>',
      '![Remote image](https://example.test/image.png)', '[Unsafe link](javascript:alert%281%29)', '',
      '| Check | Result |', '| --- | ---: |', '| Tests | 7 |',
    ].join('\n'),
    replyAt: [2000, 1000, 3000][index],
    method: provider === 'claude' ? 'hook' : 'queue',
    async deliver(text, key) {
      calls.push([provider, text, key]);
      if (provider === 'claude') throw new Error('Lost delivery receipt');
    },
  }));
  const sessions = [
    { ...items[0], id: 'codex:empty', reply: '', replyAt: 4000, summary: '', topic: '', request: '' },
    { ...items[0], id: 'codex:undated', replyAt: undefined, summary: '', topic: '', request: '' },
    ...items,
  ];
  const host = createSessionHost({
    providers: { list: async () => sessions, get: async id => sessions.find(entry => entry.id === id) },
    journal,
    relayKey,
  });
  const app = createApp({ OPERATOR_KEY: operator, DATABASE_PATH: database, INBOX_ORIGIN: origin, AGENT_SESSIONS_SOCKET: socket });
  try {
    host.listen(socket);
    await once(host, 'listening');
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const anonymous = await (await fetch(base + '/sessions')).text();
    assert.match(anonymous, /Operator access key/);
    assert.doesNotMatch(anonymous, /Last message/);
    const login = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual', headers: { Origin: origin },
      body: new URLSearchParams({ key: operator, next: '/sessions' }),
    });
    assert.equal(login.headers.get('location'), '/sessions');
    const Cookie = login.headers.get('set-cookie').split(';')[0];
    const listing = await (await fetch(base + '/sessions', { headers: { Cookie } })).text();
    assert.match(listing, /Codex/);
    assert.match(listing, /Claude Code/);
    assert.match(listing, /OpenCode/);
    for (const item of items) {
      const provider = item.id.split(':')[0];
      const row = listing.split(`href="/sessions/${item.id}">`)[1]?.split('</a>')[0];
      const icon = `/icons/session-${provider}.png`;
      assert.ok(row?.includes(`src="${icon}" alt=""`));
      assert.equal(row.includes('class="session-indicator is-busy"'), item.state === 'Busy');
      assert.ok(row.includes(item.state));
      const asset = await fetch(base + icon);
      assert.equal(asset.status, 200);
      assert.equal(asset.headers.get('content-type'), 'image/png');
    }
    assert.deepEqual(Array.from(listing.matchAll(/href="\/sessions\/([a-z]+:\w+)"/g), match => match[1]), [
      'opencode:test', 'codex:test', 'codex:undated', 'codex:empty', 'claude:test',
    ], 'Sessions still working count as active now and sit above idle ones');
    assert.match(listing, />Last message Changed app\.css\. Guide npm test /);
    assert.match(listing, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(listing, /<img src=x/);
    const empty = await (await fetch(base + '/sessions/codex:empty', { headers: { Cookie } })).text();
    assert.match(empty, /<h2 id="session-conversation">Recent conversation<\/h2>[\s\S]*<p class="empty">No visible reply yet\./);
    assert.match(empty, /Summary and session details[\s\S]*<\/summary>\s*<div data-session-details>\s*<p>No summary yet\.<\/p>/);
    const undated = await (await fetch(base + '/sessions/codex:undated', { headers: { Cookie } })).text();
    assert.match(undated, /<div data-session-details>\s*<p>No summary yet\.<\/p>/);

    items[1].replyAt = 5000;
    items[1].state = 'Busy';
    const refreshed = await fetch(base + '/sessions', { headers: { Cookie, 'X-Inbox-Fragment': 'queue' } });
    assert.equal(refreshed.status, 200);
    assert.equal(/href="\/sessions\/([a-z]+:\w+)"/.exec(await refreshed.text())?.[1], 'claude:test');

    items[1].state = 'Idle';
    const csrfToken = /name="csrf" value="([^"]+)"/.exec(await (await fetch(base + '/sessions/claude:test', { headers: { Cookie } })).text())[1];
    const star = on => fetch(base + '/sessions/claude:test', {
      method: 'POST', redirect: 'manual', headers: { Cookie, Origin: origin },
      body: new URLSearchParams({ csrf: csrfToken, favorite: on ? '1' : '0' }),
    });
    assert.equal((await star(true)).status, 303);
    const starred = await (await fetch(base + '/sessions', { headers: { Cookie } })).text();
    assert.equal(/href="\/sessions\/([a-z]+:\w+)"/.exec(starred)?.[1], 'claude:test', 'A favorite comes first even when idle');
    assert.match(starred, /<h2>Favorites<\/h2>/);
    assert.match(await (await fetch(base + '/sessions/claude:test', { headers: { Cookie } })).text(), /name="favorite" value="0"/);
    assert.equal((await fetch(base + '/sessions/claude:test', {
      method: 'POST', redirect: 'manual', headers: { Cookie, Origin: origin }, body: new URLSearchParams({ csrf: 'bad', favorite: '1' }),
    })).status, 403);
    assert.equal((await star(false)).status, 303);
    assert.doesNotMatch(await (await fetch(base + '/sessions', { headers: { Cookie } })).text(), /<h2>Favorites<\/h2>/);

    for (const item of items) {
      const path = '/sessions/' + item.id;
      const page = await (await fetch(base + path, { headers: { Cookie } })).text();
      assert.ok(page.includes(`src="/icons/session-${item.id.split(':')[0]}.png" alt=""`));
      assert.equal(page.includes('class="session-indicator is-busy"'), item.state === 'Busy');
      assert.match(page, /<dt>Repository<\/dt>[\s\S]*Latest reply/);
      assert.match(page, /<dt>Repository<\/dt>\s*<dd>fixture-repo<\/dd>/);
      assert.match(page, /<dt>Session age<\/dt>\s*<dd><time datetime="2026-11-24T12:00:00.000Z"/);
      assert.match(page, /<dt>Last reply<\/dt>\s*<dd><time datetime=/);
      if (item.summary) assert.match(page, /<div data-session-details>\s*<p>Build changes reviewed &lt;locally&gt;\.[\s\S]*Latest reply/);
      else assert.match(page, /<div data-session-details>\s*<p>No summary yet\.<\/p>/);
      assert.doesNotMatch(page, /Check the build and keep the existing behavior\./);
      assert.match(page, /<h3>Last message<\/h3>/);
      assert.match(page, /<li><strong>Changed<\/strong> <code>app\.css<\/code>\.<\/li>/);
      assert.match(page, /<a href="https:\/\/example\.test\/guide" target="_blank" rel="noopener noreferrer">Guide<\/a>/);
      assert.match(page, /<pre><code class="language-sh">npm test\n<\/code><\/pre>/);
      assert.match(page, /&lt;img src=x onerror=alert\(1\)&gt;/);
      assert.match(page, /Remote image/);
      assert.match(page, /<th class="align-right">Result<\/th>/);
      assert.doesNotMatch(page, /<img\b(?! class="session-icon")|href="javascript:/i);
      const csrf = /name="csrf" value="([^"]+)"/.exec(page)[1];
      const nickname = item.id.split(':')[0] + ' <build>';
      const escapedNickname = nickname.replace('<build>', '&lt;build&gt;');
      const rename = (value, headers = { Cookie, Origin: origin }, token = csrf) => fetch(base + path, {
        method: 'POST', redirect: 'manual', headers,
        body: new URLSearchParams({ csrf: token, nickname: value }),
      });
      assert.match(page, /<summary id="rename-session"[^>]*>[\s\S]*?Rename<\/span><\/summary>/);
      assert.equal((await rename(nickname, { Origin: origin })).status, 401);
      assert.equal((await rename(nickname, { Cookie, Origin: 'https://other.example.test' })).status, 403);
      assert.equal((await rename(nickname, { Cookie, Origin: origin }, 'invalid')).status, 403);
      const tooLong = await rename('x'.repeat(81));
      assert.equal(tooLong.status, 400);
      assert.match(await tooLong.text(), /aria-invalid="true"/);
      const renamed = await rename(' ' + nickname + ' ');
      assert.equal(renamed.status, 303);
      assert.equal(renamed.headers.get('location'), path);
      const detail = await (await fetch(base + path, { headers: { Cookie } })).text();
      assert.ok(detail.includes(`<h1 class="channel-title">${escapedNickname}</h1>`));
      const roster = await (await fetch(base + '/sessions', { headers: { Cookie } })).text();
      assert.ok(roster.includes(`<span class="row-question preview">${escapedNickname}</span>`));
      const saved = openStore(database);
      try { assert.equal(saved.sessionNickname(item.id), nickname); } finally { saved.close(); }
      const id = /name="id" value="([^"]+)"/.exec(detail)[1];
      const text = 'Continue the isolated test.';
      if (item.method === 'hook') {
        await assert.rejects(sessionRequest(socket, path, { id, text }), { status: 403 });
        await assert.rejects(sessionRequest(socket, path, { id, text }, 'b'.repeat(64)), { status: 403 });
      }
      const post = (token, body = text) => fetch(base + path, {
        method: 'POST', redirect: 'manual', headers: { Cookie, Origin: origin },
        body: new URLSearchParams({ csrf: token, id, text: body }),
      });
      assert.equal((await post('invalid')).status, 403);
      const result = await post(csrf);
      assert.equal(result.status, 303);
      assert.equal(result.headers.get('location'), path + '?receipt=' + id);
      assert.equal((await post(csrf)).status, 303);
      assert.equal((await post(csrf, 'Changed content')).status, 409);
      const receipt = await (await fetch(base + result.headers.get('location'), { headers: { Cookie } })).text();
      assert.match(receipt, item.method === 'hook' ? /Delivery could not be confirmed/ : /Submitted/);
      assert.equal(receipt.match(/Continue the isolated test\./g)?.length, 1, 'A retried send appears once in the thread');
      assert.ok(receipt.includes(`<h1 class="channel-title">${escapedNickname}</h1>`));
      assert.equal((await rename('')).status, 303);
      const restored = await (await fetch(base + path, { headers: { Cookie } })).text();
      assert.ok(restored.includes(`<h1 class="channel-title">${item.title}</h1>`));
      assert.match(restored, /<strong>You<\/strong>[\s\S]*Continue the isolated test\./);
      item.replyHistory = [{ reply: 'Follow-up tests passed.', replyAt: Date.now() + 1000 }, item];
      const fragment = await (await fetch(base + path, { headers: { Cookie, 'X-Inbox-Fragment': 'queue' } })).text();
      assert.match(fragment, /Last message[\s\S]*Continue the isolated test\.[\s\S]*Follow-up tests passed\./);
    }
    assert.deepEqual(calls.map(call => call[0]), ['codex', 'claude', 'opencode']);
  } finally {
    await app.close();
    await new Promise(resolve => host.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenCode reads visible text with its timestamp and only submits to the session still selected', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-opencode-'));
  const previous = process.env.AGENT_SESSIONS_DIR;
  process.env.AGENT_SESSIONS_DIR = root;
  let cleanup;
  const sent = [];
  const route = { current: { name: 'session', params: { sessionID: 'ses_example' } } };
  try {
    await openCode.tui({
      route,
      lifecycle: { onDispose(fn) { cleanup = fn; } },
      state: {
        path: { directory: '/tmp/project' },
        session: {
          get: id => ({ id, title: 'Test session', directory: '/tmp/project', time: { created: 500 } }),
          messages: () => [
            { role: 'assistant', id: 'visible', time: { created: 1000, completed: 3000 } },
            { role: 'assistant', id: 'tool', time: { created: 4000 } },
            { role: 'user', id: 'user' }, { role: 'assistant', id: 'summary', summary: true },
          ],
          status: () => ({ type: 'busy' }),
          permission: () => [],
          question: () => [],
        },
        part: id => ({
          visible: [
            { type: 'reasoning', text: 'Private reasoning' },
            { type: 'text', text: 'Visible answer', time: { start: 1500, end: 2000 } },
            { type: 'text', synthetic: true, text: 'Synthetic text', time: { end: 2600 } },
          ],
          tool: [{ type: 'tool', time: { start: 4000, end: 5000 } }],
          user: [{ type: 'text', text: 'Check the build.' }],
          summary: [{ type: 'text', text: 'Build context from an earlier turn.' }],
        })[id],
      },
      client: { session: { async promptAsync(value) { sent.push(value); } } },
    });
    const socket = join(root, readdirSync(root)[0]);
    const { sessions } = await sessionRequest(socket, '/sessions');
    assert.deepEqual(sessions, [{
      id: 'ses_example', title: 'Test session', project: 'project', state: 'busy', reply: 'Visible answer', replyAt: 2000, earlierReplies: [],
      replyHistory: [{ reply: 'Visible answer', replyAt: 2000 }],
      cwd: '/tmp/project', startedAt: 500, request: 'Check the build.', topic: 'Check the build.', summary: 'Build context from an earlier turn.',
    }]);
    await sessionRequest(socket, '/sessions/opencode:ses_example', { id: randomUUID(), text: 'Test input' });
    route.current.params.sessionID = 'ses_other';
    await assert.rejects(sessionRequest(socket, '/sessions/opencode:ses_example', { id: randomUUID(), text: 'Stale' }), { status: 409 });
    assert.deepEqual(sent, [{ sessionID: 'ses_example', directory: '/tmp/project', parts: [{ type: 'text', text: 'Test input' }] }]);
  } finally {
    await cleanup?.();
    if (previous === undefined) delete process.env.AGENT_SESSIONS_DIR;
    else process.env.AGENT_SESSIONS_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex shows visible context, opens a known session during a slow refresh, and refreshes an idle snapshot first', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-codex-context-'));
  const sessions = join(root, 'sessions');
  const repo = join(root, 'fixture-repo');
  const cwd = join(repo, 'src');
  mkdirSync(sessions);
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(cwd);
  const path = join(sessions, 'rollout.jsonl');
  const item = (role, text) => ({
    timestamp: '2026-11-25T14:00:00Z', type: 'response_item',
    payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
  });
  writeFileSync(path, [
    item('user', '# AGENTS.md instructions\nPrivate runtime setup'),
    item('user', 'Review test failures.\n<environment_context>Private metadata</environment_context>'),
    item('assistant', 'The tests pass.'),
    { timestamp: '2026-11-25T14:01:00Z', type: 'event_msg', payload: { type: 'task_complete' } },
    { timestamp: '2026-11-25T14:02:00Z', type: 'event_msg', payload: { type: 'task_started' } },
    { timestamp: '2026-11-25T14:03:00Z', type: 'event_msg', payload: { type: 'turn_aborted' } },
    item('user', '<environment_context>Private update</environment_context>'),
  ].map(entry => JSON.stringify(entry)).join('\n'));
  const id = randomUUID();
  const createdAt = 1795615200;
  const responses = {
    initialize: { codexHome: root },
    'thread/loaded/list': { data: [id] },
    'thread/read': { thread: { id, cwd, path, createdAt, source: 'cli', name: 'Test failures' } },
  };
  const server = createServer();
  const mock = new WebSocketServer({ server });
  const blocked = Promise.withResolvers();
  let release = Promise.withResolvers();
  let pauseDiscovery = false;
  mock.on('connection', client => client.on('message', async raw => {
    const { id, method } = JSON.parse(raw);
    if (pauseDiscovery && method === 'thread/loaded/list') {
      blocked.resolve();
      await release.promise;
    }
    if (id !== undefined) client.send(JSON.stringify({ id, result: responses[method] }));
  }));
  try {
    server.listen(join(root, 'a'.repeat(64)));
    await once(server, 'listening');
    const adapter = localSessions({ root, agyHome: root, codexHome: root, claudeHome: root, codexSocketDir: root });
    const session = await adapter.get('codex:' + id);
    assert.equal(session.request, 'Review test failures.');
    assert.equal(session.topic, 'Review test failures.');
    assert.equal(session.reply, 'The tests pass.');
    assert.equal(session.replyAt, Date.parse('2026-11-25T14:00:00Z'));
    assert.equal(session.finishedAt, Date.parse('2026-11-25T14:01:00Z'), 'An aborted turn is not a finished one.');
    assert.equal(session.repo, 'fixture-repo');
    assert.equal(session.startedAt, createdAt * 1000);

    pauseDiscovery = true;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(2000);
    let opened;
    const lookup = adapter.get('codex:' + id).then(row => { opened = row; });
    const deadline = setTimeout(() => blocked.reject(new Error('Provider refresh did not start.')), 2500);
    await blocked.promise.finally(() => clearTimeout(deadline));
    const replyWhileBlocked = opened?.reply;
    release.resolve();
    await lookup;
    assert.equal(replyWhileBlocked, session.reply, 'The session opens while provider discovery is still blocked.');

    pauseDiscovery = false;
    await adapter.get('codex:missing'); // Waits for the refresh still in flight.
    appendFileSync(path, '\n' + JSON.stringify(item('assistant', 'The fix is deployed.')));
    t.mock.timers.tick(11_000);
    assert.equal((await adapter.get('codex:' + id)).reply, 'The fix is deployed.', 'An idle snapshot is refreshed before it is served.');

    pauseDiscovery = true;
    release = Promise.withResolvers();
    t.mock.timers.tick(11_000);
    assert.equal((await adapter.get('codex:' + id)).reply, 'The fix is deployed.', 'A stalled refresh falls back to the last snapshot.');
  } finally {
    release.resolve();
    await new Promise(resolve => mock.close(resolve));
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude reads its terminal title and context, and resolves its peer socket', async () => {
  const root = mkdtempSync(join(tmpdir(), 'Inbox-Claude-'));
  const id = randomUUID();
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createHash } from 'node:crypto';
    import { createServer } from 'node:net';
    import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    process.title = 'claude';
    const [dir, sessionId] = process.argv.slice(1);
    const sessions = join(dir, 'sessions');
    const socket = join(dir, process.pid + '.sock');
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const key = 'ab'.repeat(16);
    mkdirSync(sessions);
    mkdirSync(join(dir, '.git'));
    const project = join(dir, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, sessionId + '.jsonl'), [
      { type: 'user', isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation. Summary: Reviewed the first build.' } },
      { type: 'assistant', timestamp: '2026-11-25T14:00:00.000Z', message: { content: [{ type: 'text', text: 'Visible reply' }] } },
      { type: 'system', subtype: 'turn_duration', timestamp: '2026-11-25T14:01:00.000Z' },
      { type: 'assistant', timestamp: '2026-11-25T14:05:00.000Z', message: { content: [{ type: 'tool_use' }] } },
      { type: 'system', subtype: 'turn_duration', isSidechain: true, timestamp: '2026-11-25T14:06:00.000Z' },
      { type: 'user', timestamp: '2026-11-25T14:10:00.000Z' },
      { type: 'last-prompt', lastPrompt: 'Review the fixture build output.' },
      { type: 'ai-title', aiTitle: 'Review fixture build' },
    ].map(entry => JSON.stringify(entry)).join('\\n'));
    const server = createServer(client => {
      let input = '';
      client.on('data', data => { input += data; });
      client.on('end', () => {
        const [auth, message] = input.trim().split('\\n').map(JSON.parse);
        console.log(JSON.stringify({ authenticated: auth.token === key, message }));
      });
    });
    server.listen(socket, () => {
      chmodSync(socket, 0o600);
      const digest = createHash('sha256').update(socket).digest('hex');
      writeFileSync(join(sessions, process.pid + '.' + digest + '.key'), JSON.stringify({ peerToken: key, procStart }), { mode: 0o600 });
      writeFileSync(join(sessions, process.pid + '.json'), JSON.stringify({
        pid: process.pid, procStart, sessionId, cwd: dir, entrypoint: 'cli',
        kind: 'interactive', peerProtocol: 1, messagingSocketPath: socket,
        name: 'A derived fallback', nameSource: 'derived', startedAt: 1795615200000,
      }));
      console.log('ready');
    });
  `, root, id], { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  try {
    assert.equal((await once(lines, 'line'))[0], 'ready');
    const adapter = localSessions({ root, agyHome: root, claudeHome: root, codexHome: root, codexSocketDir: root });
    const item = await adapter.get('claude:' + id);
    assert.ok(item?.deliver);
    assert.equal(item.title, 'Review fixture build');
    assert.equal(item.request, 'Review the fixture build output.');
    assert.equal(item.summary, 'Reviewed the first build.');
    assert.equal(item.repo, root.split('/').at(-1));
    assert.equal(item.startedAt, 1795615200000);
    assert.equal(item.reply, 'Visible reply');
    assert.equal(item.replyAt, Date.parse('2026-11-25T14:00:00.000Z'));
    assert.equal(item.finishedAt, Date.parse('2026-11-25T14:01:00.000Z'));
    const reply = once(lines, 'line');
    await item.deliver('A message from the phone.', randomUUID());
    const { authenticated, message } = JSON.parse((await reply)[0]);
    assert.equal(authenticated, true);
    assert.equal(message.message.content, 'A message from the phone.');
    assert.equal(message.priority, 'next');
  } finally {
    lines.close();
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

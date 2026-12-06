import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createApp } from './server.mjs';
import { createSessionHost } from './session-host.mjs';
import { localSessions } from './session-providers.mjs';
import { operatorPrompt, sessionRequest } from './sessions.mjs';
import { openStore } from './store.mjs';
import openCode from './opencode-sessions.mjs';

const operator = 'o'.repeat(64);
const origin = 'https://inbox.example.test';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60)]);
const dataUrl = (bytes, type = 'image/jpeg') => `data:${type};base64,${bytes.toString('base64')}`;

test('Session images are validated, stored privately, delivered, deduplicated and served only from the conversation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-images-'));
  const socket = join(root, 'bridge.sock');
  const uploads = join(root, 'uploads');
  const files = join(root, 'agent-output');
  mkdirSync(files);
  const at = name => join(files, name);
  writeFileSync(at('shot.png'), png);
  writeFileSync(at('fake.png'), 'not an image');
  writeFileSync(at('secret.txt'), 'private');
  symlinkSync(at('secret.txt'), at('link.png'));
  symlinkSync(at('shot.png'), at('alias.png'));
  mkdirSync(at('folder.png'));
  assert.equal(spawnSync('mkfifo', [at('pipe.png')]).status, 0);
  const calls = [];
  let reject = false;
  const session = {
    id: 'codex:pics', title: 'Screenshots', state: 'Idle', method: 'queue',
    reply: [
      `Saved the screenshot to ${at('shot.png')}.`, '', `![Plot](${at('shot.png')})`, '',
      `Also \`${at('fake.png')}\`, ${at('link.png')}, ${at('pipe.png')}, ${at('folder.png')}, ${at('alias.png')},`,
      `${at('missing.png')} and https://example.test${at('remote.png')}.`,
    ].join('\n'),
    replyAt: Date.now() - 60_000,
    async deliver(text, id, paths) {
      if (reject) throw Object.assign(new Error('This Codex session is no longer accepting messages.'), { rejected: true });
      calls.push({ text, id, paths, bytes: paths.map(path => readFileSync(path)) });
    },
  };
  const other = { ...session, id: 'codex:other', reply: 'Nothing to show.' };
  const sessions = [session, other];
  const host = createSessionHost({
    providers: { list: async () => sessions, get: async id => sessions.find(entry => entry.id === id) }, uploads,
  });
  const app = createApp({ OPERATOR_KEY: operator, DATABASE_PATH: join(root, 'inbox.sqlite'), INBOX_ORIGIN: origin, AGENT_SESSIONS_SOCKET: socket });
  try {
    host.listen(socket);
    await once(host, 'listening');
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const path = '/sessions/codex:pics';
    const login = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual', headers: { Origin: origin }, body: new URLSearchParams({ key: operator, next: path }),
    });
    const Cookie = login.headers.get('set-cookie').split(';')[0];
    const open = async (href = path) => (await fetch(base + href, { headers: { Cookie } })).text();
    let page = await open();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)[1];
    const freshId = html => /name="id" value="([^"]+)"/.exec(html)[1];
    const send = (id, text, images, token = csrf) => {
      const body = new URLSearchParams({ csrf: token, id, text });
      for (const image of images) body.append('image', image);
      return fetch(base + path, { method: 'POST', redirect: 'manual', headers: { Cookie, Origin: origin }, body });
    };
    assert.match(page, /data-attach hidden/);
    assert.match(page, /<input type="file" accept="image\/\*" multiple/);

    // Reply images: only the real image files named in this session's reply get a reference.
    const shown = [...page.matchAll(/<img src="(\/sessions\/codex:pics\/images\/[\w-]{43})" alt="([^"]+)"/g)];
    assert.deepEqual(shown.map(match => match[2]), ['shot.png', 'alias.png']);
    assert.match(page, /loading="lazy" decoding="async"/);
    assert.doesNotMatch(page, /<img[^>]+example\.test/);
    const shotUrl = shown[0][1];
    const served = await fetch(base + shotUrl, { headers: { Cookie } });
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.match(served.headers.get('cache-control'), /^private/);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), png);
    const anonymous = await fetch(base + shotUrl);
    assert.match(anonymous.headers.get('content-type'), /^text\/html/, 'Signed-out requests get the sign-in page');
    assert.equal((await fetch(base + shotUrl.replace('codex:pics', 'codex:other'), { headers: { Cookie } })).status, 404,
      'A reference from one session does not open in a session that never mentioned the file');
    await assert.rejects(sessionRequest(socket, shotUrl.replace(/[\w-]{43}$/, 'A'.repeat(43)), undefined, undefined, { bytes: true }), { status: 404 });

    // Uploads: CSRF, type and size are checked before anything is stored or delivered.
    let id = freshId(page);
    assert.equal((await send(id, 'Look.', [dataUrl(png, 'image/png')], 'invalid')).status, 403);
    const svg = dataUrl(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/svg+xml');
    for (const images of [[svg], [dataUrl(Buffer.from('junk bytes'), 'image/png')], ['not a data url'], Array(5).fill(dataUrl(png))]) {
      const refused = await send(id, 'Look.', images);
      assert.equal(refused.status, 400);
      assert.match(await refused.text(), /Attach (JPEG, PNG, WebP or GIF images|up to 4 images)\./);
    }
    await assert.rejects(sessionRequest(socket, path, { id, text: 'Look.', images: [Buffer.from('<svg/>').toString('base64')] }), { status: 400 });
    const oversized = await send(id, 'Look.', [dataUrl(Buffer.alloc(9.5 * 1024 * 1024))]);
    assert.equal(oversized.status, 413);
    await assert.rejects(sessionRequest(socket, path, { id, text: '', images: ['A'.repeat(12.5 * 1024 * 1024)] }), { status: 413 });
    assert.equal((await send(id, '', [])).status, 400, 'An empty message without images is still refused');
    assert.equal(calls.length, 0);
    assert.deepEqual(readdirSync(uploads), []);

    // A valid send stores bridge-named private files and hands their paths to the provider.
    const sent = await send(id, 'Look at these.', [dataUrl(png, 'image/png'), dataUrl(jpeg)]);
    assert.equal(sent.status, 303);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].text, 'Look at these.');
    assert.deepEqual(calls[0].paths, [join(uploads, id + '-1.png'), join(uploads, id + '-2.jpg')]);
    assert.deepEqual(calls[0].bytes, [png, jpeg]);
    for (const file of calls[0].paths) assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal((await send(id, 'Look at these.', [dataUrl(png, 'image/png'), dataUrl(jpeg)])).status, 303);
    assert.equal(calls.length, 1, 'A retried send with the same images is deduplicated');
    for (const images of [[dataUrl(png, 'image/png')], [dataUrl(jpeg), dataUrl(png, 'image/png')], []]) {
      assert.equal((await send(id, 'Look at these.', images)).status, 409, 'The same ID with different images is refused');
    }

    // The You bubble shows thumbnails served from the session's own uploads.
    page = await open(path + '?receipt=' + id);
    const thumbs = [...page.matchAll(/<img src="([^"]+)" alt="Photo you sent" width="96" height="96" loading="lazy" decoding="async">/g)];
    assert.equal(thumbs.length, 2);
    assert.match(page, /Look at these\./);
    const thumb = await fetch(base + thumbs[1][1], { headers: { Cookie } });
    assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await thumb.arrayBuffer()), jpeg);

    // An image alone is a valid message.
    id = freshId(page);
    assert.equal((await send(id, '', [dataUrl(png, 'image/png')])).status, 303);
    assert.equal(calls[1].text, '');
    assert.deepEqual(calls[1].paths, [join(uploads, id + '-1.png')]);
    page = await open();
    assert.equal(page.match(/alt="Photo you sent"/g).length, 3);

    // A rejected delivery removes its files, so nothing is left without a message.
    id = freshId(page);
    reject = true;
    assert.equal((await send(id, 'Too late.', [dataUrl(png, 'image/png')])).status, 409);
    reject = false;
    assert.ok(!readdirSync(uploads).some(name => name.startsWith(id)));

    // A file swapped for a symlink after it was listed is refused.
    rmSync(at('shot.png'));
    symlinkSync(at('secret.txt'), at('shot.png'));
    assert.equal((await fetch(base + shotUrl, { headers: { Cookie } })).status, 404);
    assert.doesNotMatch(await open(), /alt="shot\.png"/);
  } finally {
    await app.close();
    await new Promise(resolve => host.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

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
  const providers = localSessions({ root, agyHome: root, claudeHome: root, codexHome: root, codexSocketDir: root, kimiHome: root });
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
      assert.doesNotMatch(page.slice(page.indexOf('data-session-reply'), page.indexOf('</article>')), /<img\b/i);
      assert.doesNotMatch(page, /href="javascript:/i);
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
    'thread/read': { thread: { id, cwd, path, createdAt, source: 'cli', name: 'Test failures', canAcceptDirectInput: true } },
    'thread/queue/add': { queuedSubmission: { id: 'queued' } },
  };
  const queued = [];
  const server = createServer();
  const mock = new WebSocketServer({ server });
  const blocked = Promise.withResolvers();
  let release = Promise.withResolvers();
  let pauseDiscovery = false;
  mock.on('connection', client => client.on('message', async raw => {
    const { id, method, params } = JSON.parse(raw);
    if (method === 'thread/queue/add') queued.push(params.input);
    if (pauseDiscovery && method === 'thread/loaded/list') {
      blocked.resolve();
      await release.promise;
    }
    if (id !== undefined) client.send(JSON.stringify({ id, result: responses[method] }));
  }));
  try {
    server.listen(join(root, 'a'.repeat(64)));
    await once(server, 'listening');
    const adapter = localSessions({ root, agyHome: root, codexHome: root, claudeHome: root, codexSocketDir: root, kimiHome: root });
    const session = await adapter.get('codex:' + id);
    assert.equal(session.request, 'Review test failures.');
    assert.equal(session.topic, 'Review test failures.');
    assert.equal(session.reply, 'The tests pass.');
    assert.equal(session.replyAt, Date.parse('2026-11-25T14:00:00Z'));
    assert.equal(session.finishedAt, Date.parse('2026-11-25T14:01:00Z'), 'An aborted turn is not a finished one.');
    assert.equal(session.requestAt, Date.parse('2026-11-25T14:00:00Z'), 'The latest real request is dated; setup and context entries are not requests.');
    assert.equal(session.repo, 'fixture-repo');
    assert.equal(session.startedAt, createdAt * 1000);
    await session.deliver('See the screenshot.', randomUUID(), ['/state/uploads/a-1.png']);
    await session.deliver('', randomUUID(), ['/state/uploads/b-1.jpg', '/state/uploads/b-2.png']);
    assert.deepEqual(queued, [
      [{ type: 'text', text: 'See the screenshot.', text_elements: [] }, { type: 'localImage', path: '/state/uploads/a-1.png' }],
      [{ type: 'localImage', path: '/state/uploads/b-1.jpg' }, { type: 'localImage', path: '/state/uploads/b-2.png' }],
    ], 'Codex receives native image inputs');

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
      { type: 'user', timestamp: '2026-11-25T13:59:00.000Z', message: { content: 'Check the fixture build.' } },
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
    const adapter = localSessions({ root, agyHome: root, claudeHome: root, codexHome: root, codexSocketDir: root, kimiHome: root });
    const item = await adapter.get('claude:' + id);
    assert.ok(item?.deliver);
    assert.equal(item.end, null, 'A terminal session is ended in its terminal');
    assert.equal(item.title, 'Review fixture build');
    assert.equal(item.request, 'Review the fixture build output.');
    assert.equal(item.summary, 'Reviewed the first build.');
    assert.equal(item.repo, root.split('/').at(-1));
    assert.equal(item.startedAt, 1795615200000);
    assert.equal(item.reply, 'Visible reply');
    assert.equal(item.replyAt, Date.parse('2026-11-25T14:00:00.000Z'));
    assert.equal(item.finishedAt, Date.parse('2026-11-25T14:01:00.000Z'));
    assert.equal(item.requestAt, Date.parse('2026-11-25T13:59:00.000Z'), 'A last-prompt entry has no time, so the dated user entry is used.');
    const reply = once(lines, 'line');
    await item.deliver('A message from the phone.', randomUUID());
    const { authenticated, message } = JSON.parse((await reply)[0]);
    assert.equal(authenticated, true);
    assert.equal(message.message.content, 'A message from the phone.');
    assert.equal(message.priority, 'next');
    const withImage = once(lines, 'line');
    await item.deliver('What is wrong here?', randomUUID(), ['/state/uploads/c-1.jpg']);
    assert.equal(JSON.parse((await withImage)[0]).message.message.content,
      'What is wrong here?\n[Image attached by the operator: /state/uploads/c-1.jpg — open it to view it]');
    assert.throws(() => item.deliver('x'.repeat(3990), randomUUID(), ['/state/uploads/d-1.jpg']), { rejected: true },
      'Text and image lines must fit the 4000 characters the running relays accept');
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

test('Starting a session uses a folder inside home, lists the background session, and stops it by its short ID', { timeout: 20000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-start-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-outside-')));
  const claudeHome = join(home, '.claude');
  const at = name => join(home, name);
  for (const dir of ['work/api', 'work/.cache', 'old', 'fresh', 'untrusted', '.claude/sessions']) mkdirSync(at(dir), { recursive: true });
  writeFileSync(at('work/notes.txt'), '');
  symlinkSync(at('work'), at('alias'));
  symlinkSync(outside, at('escape'));
  const transcripts = path => join(claudeHome, 'projects', path.replace(/[^a-zA-Z0-9]/g, '-'));
  const used = [[at('old'), 1000], [at('alias'), 2000], [at('work'), 3000], [at('fresh'), 4000], [outside, 5000], [at('gone'), 6000]];
  for (const [path, seconds] of used) {
    mkdirSync(transcripts(path), { recursive: true });
    utimesSync(transcripts(path), seconds, seconds);
  }
  const claudeConfig = at('claude.json');
  writeFileSync(claudeConfig, JSON.stringify({
    projects: Object.fromEntries([...used.map(([path]) => path), at('untrusted')].map(path => [path, {}])),
  }));
  const log = join(outside, 'calls.log');
  const sessionId = randomUUID();
  const short = sessionId.slice(0, 8);
  const claudeBin = join(outside, 'claude');
  writeFileSync(claudeBin, `#!/bin/sh
printf '%s|' "$(pwd -P)" "$@" >> '${log}'; echo >> '${log}'
case "$1" in
  --bg) if [ "$(pwd -P)" = '${at('untrusted')}' ]; then echo 'Workspace not trusted. Run claude there once.' >&2; exit 1; fi
        echo 'Starting background service…'; echo 'backgrounded · ${short} · demo' ;;
  stop) echo "stopped $2" ;;
esac
`, { mode: 0o755 });
  // A background session runs the versioned binary, so its process name is a version number.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    process.title = '2.1.334';
    const [file, sessionId, cwd] = process.argv.slice(1);
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    writeFileSync(file.replace('PID', process.pid), JSON.stringify({
      pid: process.pid, procStart, sessionId, cwd, entrypoint: 'cli', kind: 'bg', status: 'busy', startedAt: Date.now(),
    }));
    console.log('ready');
    setInterval(() => {}, 1000);
  `, join(claudeHome, 'sessions', 'PID.json'), sessionId, at('work')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  try {
    assert.equal((await once(lines, 'line'))[0], 'ready');
    const adapter = localSessions({
      root: home, home, claudeHome, claudeConfig, claudeBin, agyHome: home, codexHome: home, codexSocketDir: home, kimiHome: home });
    const { recent, home: shownHome } = adapter.folders();
    assert.equal(shownHome, home);
    assert.deepEqual(recent.map(folder => folder.path), [at('fresh'), at('work'), at('old')],
      'Newest first; an alias counts once; folders outside home, missing or never used are left out');
    assert.equal(recent[1].usedAt, 3_000_000);
    assert.deepEqual(adapter.folders(home), { path: home, parent: null, folders: ['alias', 'fresh', 'old', 'untrusted', 'work'] },
      'Browsing hides files, hidden folders and links that lead outside home');
    assert.deepEqual(adapter.folders(at('alias')), { path: at('work'), parent: home, folders: ['api'] });
    for (const path of [outside, at('escape'), at('gone'), 'work', at('work/notes.txt')]) {
      assert.throws(() => adapter.folders(path), { rejected: true, message: /inside your home folder/ }, path);
    }

    assert.equal(await adapter.start({ folder: at('alias'), text: '--help me fix the build' }), 'claude:' + sessionId);
    assert.equal(JSON.parse(readFileSync(join(home, 'started-sessions.json'), 'utf8'))['claude:' + sessionId].cwd, at('work'),
      'The inbox records the session it started, with its real folder');
    await assert.rejects(adapter.start({ folder: at('untrusted'), text: 'Hi' }), { rejected: true, message: /not been trusted/ });
    await assert.rejects(adapter.start({ folder: outside, text: 'Hi' }), { rejected: true, message: /inside your home folder/ });
    const item = await adapter.get('claude:' + sessionId, { fresh: true });
    assert.equal(item.state, 'Busy');
    assert.ok(item.end, 'A background session can be ended');
    await item.end();
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(calls.slice(0, 2), [`${at('work')}|--bg|--|--help me fix the build|`, `${at('untrusted')}|--bg|--|Hi|`],
      'The message follows --, so text that looks like an option stays the prompt');
    assert.match(calls[2], new RegExp(`\\|stop\\|${short}\\|$`));
    assert.equal(calls.length, 3, 'A folder outside home never reaches Claude Code');
  } finally {
    lines.close();
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('The inbox starts a session in a chosen folder and ends a background session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-new-session-'));
  const socket = join(root, 'bridge.sock');
  const started = [];
  const ended = [];
  const session = id => ({ id, title: id, project: 'work', state: 'Idle', method: 'queue', reply: 'Ready.', replyAt: Date.now(), async deliver() {} });
  const sessions = [{ ...session('claude:bg'), async end() { ended.push('claude:bg'); } }, session('claude:terminal')];
  const refuse = message => Object.assign(new Error(message), { rejected: true });
  const host = createSessionHost({
    providers: {
      list: async () => sessions,
      get: async id => sessions.find(entry => entry.id === id),
      folders: path => {
        if (!path) {
          return { home: '/home/op', recent: [
            { path: '/home/op/work', usedAt: Date.now() - 3_600_000 }, { path: '/home/op/site', usedAt: Date.now() - 172_800_000 },
          ] };
        }
        if (path === '/home/op/work') return { path, parent: '/home/op', folders: ['api', 'web <b>'] };
        throw refuse('Choose a folder inside your home folder.');
      },
      async start(request) {
        started.push(request);
        if (request.folder === '/home/op/site') throw refuse('Claude Code has not been trusted in this folder yet.');
        return 'claude:bg';
      },
    },
  });
  const app = createApp({ OPERATOR_KEY: operator, DATABASE_PATH: join(root, 'inbox.sqlite'), INBOX_ORIGIN: origin, AGENT_SESSIONS_SOCKET: socket });
  try {
    host.listen(socket);
    await once(host, 'listening');
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const login = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual', headers: { Origin: origin }, body: new URLSearchParams({ key: operator, next: '/sessions/new' }),
    });
    assert.equal(login.headers.get('location'), '/sessions/new');
    const Cookie = login.headers.get('set-cookie').split(';')[0];
    const get = async path => (await fetch(base + path, { headers: { Cookie } })).text();

    assert.match(await get('/sessions'), /href="\/sessions\/new"/);
    const form = await get('/sessions/new');
    assert.match(form, /value="\/home\/op\/work" required checked/, 'The most recent folder is chosen by default');
    assert.match(form, /~\/work · <time/);
    assert.match(form, /href="\/sessions\/new\?path=%2Fhome%2Fop"/);
    const browse = await get('/sessions/new?path=%2Fhome%2Fop%2Fwork');
    assert.match(browse, /value="\/home\/op\/work" required checked/);
    assert.match(browse, /href="\/sessions\/new\?path=%2Fhome%2Fop%2Fwork%2Fapi"/);
    assert.match(browse, /web &lt;b&gt;/);
    assert.match(browse, /Up to op/);
    assert.match(await get('/sessions/new?path=%2Fetc'), /Choose a folder inside your home folder\./);

    const csrf = /name="csrf" value="([^"]+)"/.exec(form)[1];
    const post = (path, body) => fetch(base + path, {
      method: 'POST', redirect: 'manual', headers: { Cookie, Origin: origin }, body: new URLSearchParams(body),
    });
    assert.equal((await post('/sessions/new', { csrf: 'bad', folder: '/home/op/work', text: 'Go' })).status, 403);
    const ok = await post('/sessions/new', { csrf, folder: '/home/op/work', text: '  Fix the build  ' });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get('location'), '/sessions/claude:bg');
    const untrusted = await post('/sessions/new', { csrf, folder: '/home/op/site', text: 'Keep <this> draft' });
    assert.equal(untrusted.status, 409);
    const retry = await untrusted.text();
    assert.match(retry, /has not been trusted in this folder yet/);
    assert.match(retry, /Keep &lt;this&gt; draft<\/textarea>/, 'The draft survives an error');
    assert.match(retry, /value="\/home\/op\/site" required checked/);
    assert.equal((await post('/sessions/new', { csrf, folder: '/home/op/work', text: '   ' })).status, 400);
    assert.match(form, /name="agent" value="claude" required checked/, 'Claude Code is the default agent');
    assert.equal((await post('/sessions/new', { csrf, folder: '/home/op/work', text: 'Go', agent: 'codex' })).status, 303);
    const unknown = await post('/sessions/new', { csrf, folder: '/home/op/work', text: 'Go', agent: 'agy' });
    assert.equal(unknown.status, 400);
    assert.match(await unknown.text(), /Choose Claude Code, Codex or Kimi\./);
    assert.deepEqual(started, [
      { folder: '/home/op/work', text: 'Fix the build', agent: 'claude' }, { folder: '/home/op/site', text: 'Keep <this> draft', agent: 'claude' },
      { folder: '/home/op/work', text: 'Go', agent: 'codex' },
    ]);

    assert.match(await get('/sessions/claude:bg'), /name="end" value="1"/);
    assert.doesNotMatch(await get('/sessions/claude:terminal'), /name="end"/);
    // The End button shares the options form with the nickname field, so ending must win over renaming.
    const stopped = await post('/sessions/claude:bg', { csrf, nickname: '', end: '1' });
    assert.equal(stopped.status, 303);
    assert.equal(stopped.headers.get('location'), '/sessions');
    assert.deepEqual(ended, ['claude:bg']);
    const refused = await post('/sessions/claude:terminal', { csrf, nickname: '', end: '1' });
    assert.equal(refused.status, 409);
    assert.match(await refused.text(), /cannot be ended from the inbox/);
  } finally {
    await app.close();
    await new Promise(resolve => host.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex starts a named conversation in the daemon with its defaults and ends only the ones the inbox started', { timeout: 15000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-codex-start-')));
  const codexHome = join(home, '.codex');
  const sockets = join(home, 'sockets');
  mkdirSync(join(home, 'work'));
  mkdirSync(codexHome);
  mkdirSync(sockets);
  symlinkSync(join(home, 'work'), join(home, 'alias'));
  const started = randomUUID();
  const terminal = randomUUID();
  const calls = [];
  const thread = (id, extra) => ({ id, cwd: join(home, 'work'), createdAt: 1795615200, source: 'vscode', canAcceptDirectInput: true, ...extra });
  const threads = { [terminal]: thread(terminal, { source: 'cli', name: 'Terminal work' }) };
  const serve = async (name, profile) => {
    const server = createServer();
    const mock = new WebSocketServer({ server });
    mock.on('connection', client => client.on('message', async raw => {
      const { id, method, params } = JSON.parse(raw);
      if (method !== 'initialize' && method !== 'initialized') calls.push([name, method, params]);
      // The real daemon can take a few seconds to archive a conversation that is still working.
      if (method === 'thread/archive') await sleep(2500);
      if (method === 'thread/start') threads[started] = thread(started, { threadSource: params.threadSource, name: null });
      if (method === 'thread/archive') delete threads[params.threadId];
      const result = {
        initialize: { codexHome: profile },
        'thread/start': { thread: threads[started] },
        'thread/loaded/list': { data: Object.keys(threads) },
        'thread/read': { thread: threads[params?.threadId] },
      }[method] ?? {};
      if (id !== undefined) client.send(JSON.stringify({ id, result }));
    }));
    server.listen(join(sockets, name.repeat(64)));
    await once(server, 'listening');
    return () => Promise.all([new Promise(resolve => mock.close(resolve)), new Promise(resolve => server.close(resolve))]);
  };
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-codex-other-')));
  const closers = [await serve('a', other), await serve('b', codexHome)];
  try {
    const adapter = localSessions({ root: home, home, codexHome, codexSocketDir: sockets, claudeHome: home, agyHome: home, kimiHome: home });
    assert.equal((await adapter.list()).length, 1, 'The phone has the session list open before it starts one');
    calls.length = 0;
    const id = await adapter.start({ agent: 'codex', folder: join(home, 'alias'), text: 'Fix the flaky test\nThen report back.' });
    assert.equal(id, 'codex:' + started);
    assert.ok(await adapter.get(id), 'The new session opens straight away, not 404, even though the list was just read');
    assert.ok(JSON.parse(readFileSync(join(home, 'started-sessions.json'), 'utf8'))[id].started, 'The inbox records the conversation it started');
    assert.deepEqual(calls.map(([name, method]) => name + ' ' + method).filter(call => !/loaded\/list|thread\/read/.test(call)),
      ['b thread/start', 'b thread/name/set', 'b turn/start'],
      'A daemon for another Codex profile is skipped');
    assert.deepEqual(calls[0][2], { cwd: join(home, 'work'), threadSource: 'agent-inbox' }, 'No model or settings override: Codex uses its defaults');
    assert.deepEqual(calls[1][2], { threadId: started, name: 'Fix the flaky test' });
    assert.deepEqual(calls[2][2], { threadId: started, input: [{ type: 'text', text: 'Fix the flaky test\nThen report back.', text_elements: [] }] });

    const mine = await adapter.get(id, { fresh: true });
    assert.ok(mine.deliver && mine.end, 'An inbox conversation can be messaged and ended');
    assert.equal((await adapter.get('codex:' + terminal, { fresh: true })).end, null, 'A terminal Codex session cannot be ended from the inbox');
    assert.ok((await adapter.list()).some(row => row.id === id), 'The phone has the list open');
    calls.length = 0;
    await mine.end();
    assert.deepEqual(calls.map(([name, method, params]) => [name, method, params]), [['b', 'thread/archive', { threadId: started }]]);
    assert.ok((await adapter.list()).some(row => row.id === id), 'The list still holds its recent snapshot');
    adapter.forget(id);
    assert.ok(!(await adapter.list()).some(row => row.id === id), 'After forget, the next list is read fresh');
    await assert.rejects(adapter.start({ agent: 'codex', folder: other, text: 'Hi' }), { rejected: true, message: /inside your home folder/ });
  } finally {
    await Promise.all(closers.map(close => close()));
  }
  const empty = localSessions({ root: home, home, codexHome, codexSocketDir: sockets, claudeHome: home, agyHome: home, kimiHome: home });
  await assert.rejects(empty.start({ agent: 'codex', folder: join(home, 'work'), text: 'Hi' }), { rejected: true, message: /Codex is not running/ });
  rmSync(home, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

test('Kimi runs one turn at a time on sessions the inbox started and lists other recent sessions read only', { timeout: 20000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-kimi-')));
  const kimiHome = join(home, '.kimi-code');
  const work = join(home, 'work');
  const log = join(home, 'kimi-calls.log');
  for (const dir of [work, join(kimiHome, 'locks', 'sessions')]) mkdirSync(dir, { recursive: true });
  const index = join(kimiHome, 'session_index.jsonl');
  // Sessions made on the computer: one recent, one two days old, one archived.
  const computer = (name, updatedAt, archived = false) => {
    const sessionId = 'session_' + randomUUID();
    const sessionDir = join(kimiHome, 'sessions', 'wd_work', sessionId);
    mkdirSync(join(sessionDir, 'agents', 'main'), { recursive: true });
    writeFileSync(join(sessionDir, 'state.json'), JSON.stringify({ id: sessionId, cwd: work, archived, title: name, createdAt: updatedAt, updatedAt }));
    writeFileSync(join(sessionDir, 'agents', 'main', 'wire.jsonl'), '');
    utimesSync(join(sessionDir, 'state.json'), updatedAt / 1000, updatedAt / 1000);
    appendFileSync(index, JSON.stringify({ sessionId, sessionDir, workDir: work }) + '\n');
    return 'kimi:' + sessionId.slice(8);
  };
  const recent = computer('Recent computer work', Date.now() - 3_600_000);
  const old = computer('Old computer work', Date.now() - 2 * 86_400_000);
  const archived = computer('Archived work', Date.now() - 60_000, true);
  // Stands in for the Kimi CLI: writes what Kimi writes and holds the session lock while it works.
  const kimiBin = join(home, 'kimi');
  writeFileSync(kimiBin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
process.title = 'kimi-code';
const home = ${JSON.stringify(kimiHome)}, args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), args }) + '\\n');
const prompt = args.find(arg => arg.startsWith('--prompt=')).slice(9);
const id = args.includes('-r') ? args[args.indexOf('-r') + 1] : 'session_' + crypto.randomUUID();
const dir = path.join(home, 'sessions', 'wd_work', id), wire = path.join(dir, 'agents', 'main', 'wire.jsonl');
const lock = path.join(home, 'locks', 'sessions', id + '.lock');
const add = entry => fs.appendFileSync(wire, JSON.stringify({ ...entry, time: Date.now() }) + '\\n');
fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
if (!args.includes('-r')) {
  fs.mkdirSync(path.dirname(wire), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ id, cwd: process.cwd(), archived: false, createdAt: Date.now(), updatedAt: Date.now() }));
  fs.appendFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({ sessionId: id, sessionDir: dir, workDir: process.cwd() }) + '\\n');
}
add({ type: 'turn.prompt', input: [{ type: 'text', text: prompt }], origin: { kind: 'user' } });
setTimeout(() => {
  add({ type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'think', think: 'private' } } });
  add({ type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'text', text: 'Done: ' + prompt.split('\\n')[0] } } });
  add({ type: 'turn.ended', reason: 'completed' });
  fs.rmSync(lock);
}, prompt.startsWith('slow') ? 3000 : 100);
`, { mode: 0o755 });
  const runtime = process.env.XDG_RUNTIME_DIR;
  delete process.env.XDG_RUNTIME_DIR; // Run turns as plain child processes instead of systemd services.
  const adapter = localSessions({ root: home, home, kimiHome, kimiBin, claudeHome: home, codexHome: home, codexSocketDir: home, agyHome: home });
  const settled = async (id, check) => {
    for (let attempt = 0; attempt < 80; attempt++) {
      const row = await adapter.get(id, { fresh: true });
      if (check(row)) return row;
      await sleep(100);
    }
    assert.fail('Kimi did not settle for ' + id);
  };
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  try {
    const id = await adapter.start({ agent: 'kimi', folder: work, text: '--fix the build\nthen report' });
    assert.match(id, /^kimi:[0-9a-f-]{36}$/);
    assert.deepEqual(calls()[0], { cwd: work, args: ['--prompt=--fix the build\nthen report', '--output-format', 'stream-json'] },
      'The prompt is one --prompt= argument, so text that looks like an option stays the prompt');
    const done = await settled(id, row => row?.reply);
    assert.equal(done.title, '--fix the build');
    assert.equal(done.reply, 'Done: --fix the build', 'Thinking is not shown as a reply');
    assert.equal(done.state, 'Idle');
    assert.ok(done.deliver && done.end, 'A session the inbox started takes messages and can be ended');

    const listed = await adapter.list();
    const computerRow = listed.find(row => row.id === recent);
    assert.equal(computerRow?.title, 'Recent computer work');
    assert.equal(computerRow.deliver, null, 'A session from the computer is read only');
    assert.equal(computerRow.end, null);
    assert.ok(!listed.some(row => [old, archived].includes(row.id)), 'Old and archived sessions are left out');

    await done.deliver('slow down', randomUUID(), ['/state/uploads/k-1.png']);
    const busy = await settled(id, row => row?.state === 'Busy');
    assert.deepEqual(calls()[1].args, ['-r', 'session_' + id.slice(5),
      '--prompt=slow down\n[Image attached by the operator: /state/uploads/k-1.png — open it to view it]', '--output-format', 'stream-json']);
    await assert.rejects(busy.deliver('Another', randomUUID()), { rejected: true, message: /still working on the last message/ });
    const pid = JSON.parse(readFileSync(join(kimiHome, 'locks', 'sessions', 'session_' + id.slice(5) + '.lock'), 'utf8')).pid;
    await busy.end();
    await settled(id, row => row === undefined);
    for (let attempt = 0; attempt < 50 && existsSync('/proc/' + pid); attempt++) await sleep(100);
    assert.ok(!existsSync('/proc/' + pid), 'Ending stops the turn the inbox was running');
    assert.equal(calls().length, 2, 'The refused message never reached Kimi');
  } finally {
    if (runtime !== undefined) process.env.XDG_RUNTIME_DIR = runtime;
    rmSync(home, { recursive: true, force: true });
  }
});

test('Sessions started from the phone stay listed after their agent stops them, and the next message resumes them', { timeout: 15000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-stopped-')));
  const work = join(home, 'work');
  const sockets = join(home, 'sockets');
  mkdirSync(work);
  mkdirSync(sockets);
  const claudeId = randomUUID();
  const codexId = randomUUID();
  const endedId = randomUUID();
  writeFileSync(join(home, 'started-sessions.json'), JSON.stringify({
    ['claude:' + claudeId]: { started: 1795615200000, cwd: work },
    ['codex:' + codexId]: { started: 1795615200000, cwd: work },
    ['claude:' + endedId]: { started: 1795615200000, cwd: work, ended: 1795615300000 },
  }));
  const log = join(home, 'claude-calls.log');
  const claudeBin = join(home, 'claude');
  writeFileSync(claudeBin, `#!/bin/sh\nprintf '%s|' "$(pwd -P)" "$@" >> '${log}'; echo >> '${log}'\necho 'backgrounded · ${claudeId.slice(0, 8)}'\n`, { mode: 0o755 });
  const calls = [];
  const server = createServer();
  const mock = new WebSocketServer({ server });
  mock.on('connection', client => client.on('message', raw => {
    const { id, method, params } = JSON.parse(raw);
    if (!['initialize', 'initialized', 'thread/loaded/list', 'thread/read'].includes(method)) calls.push([method, params]);
    const result = {
      initialize: { codexHome: home },
      'thread/loaded/list': { data: [] },
      // A daemon restart unloaded the conversation; Codex still has it on disk.
      'thread/read': { thread: { id: codexId, cwd: work, createdAt: 1795615200, source: 'vscode', threadSource: 'agent-inbox', status: { type: 'notLoaded' }, name: 'Earlier work' } },
    }[method] ?? {};
    if (id !== undefined) client.send(JSON.stringify({ id, result }));
  }));
  server.listen(join(sockets, 'c'.repeat(64)));
  await once(server, 'listening');
  try {
    const adapter = localSessions({ root: home, home, claudeHome: home, claudeBin, codexHome: home, codexSocketDir: sockets, agyHome: home, kimiHome: home });
    const listed = await adapter.list();
    assert.deepEqual(listed.map(row => [row.id, row.state]).sort(), [['claude:' + claudeId, 'Stopped'], ['codex:' + codexId, 'Stopped']].sort(),
      'Both stopped sessions stay listed; an ended one does not');
    const claude = listed.find(row => row.id.startsWith('claude:'));
    const codex = listed.find(row => row.id.startsWith('codex:'));
    assert.equal(codex.title, 'Earlier work');
    assert.ok(claude.deliver && claude.end && codex.deliver && codex.end);

    await claude.deliver('Carry on', randomUUID(), ['/state/uploads/s-1.png']);
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
      `${work}|--bg|--resume|${claudeId}|--|${operatorPrompt}Carry on\n[Image attached by the operator: /state/uploads/s-1.png — open it to view it]|`,
    ].join('\n').split('\n'), 'Claude Code resumes the same session, in its folder, with the message');
    const key = randomUUID();
    await codex.deliver('Carry on', key);
    assert.deepEqual(calls, [
      ['thread/resume', { threadId: codexId }],
      ['turn/start', { threadId: codexId, clientUserMessageId: 'agent-inbox:' + key, input: [{ type: 'text', text: 'Carry on', text_elements: [] }] }],
    ], 'Codex loads the conversation again, then starts the turn');

    await claude.end();
    await codex.end();
    assert.deepEqual(calls.at(-1), ['thread/archive', { threadId: codexId }]);
    adapter.forget('claude:' + claudeId);
    adapter.forget('codex:' + codexId);
    assert.deepEqual(await adapter.list(), [], 'Ended sessions leave the list');
  } finally {
    await new Promise(resolve => mock.close(resolve));
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  }
});

test('After End, a list refresh that began earlier cannot bring the ended session back', { timeout: 10000 }, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-end-race-')));
  const id = randomUUID();
  const threads = new Set([id]);
  let gate = null;
  let asked = null;
  const server = createServer();
  const mock = new WebSocketServer({ server });
  mock.on('connection', client => client.on('message', async raw => {
    const { id: call, method, params } = JSON.parse(raw);
    if (method === 'thread/archive') threads.delete(params.threadId);
    // The list is taken when the request arrives, so a held reply is a stale one.
    const loaded = [...threads];
    if (method === 'thread/loaded/list' && gate) {
      asked.resolve();
      await gate.promise;
    }
    const result = {
      initialize: { codexHome: home },
      'thread/loaded/list': { data: loaded },
      'thread/read': { thread: { id, cwd: home, createdAt: 1795615200, source: 'vscode', threadSource: 'agent-inbox', canAcceptDirectInput: true } },
    }[method] ?? {};
    if (call !== undefined) client.send(JSON.stringify({ id: call, result }));
  }));
  server.listen(join(home, 'd'.repeat(64)));
  await once(server, 'listening');
  try {
    const adapter = localSessions({ root: home, home, codexHome: home, codexSocketDir: home, claudeHome: home, agyHome: home, kimiHome: home });
    const [row] = await adapter.list();
    assert.equal(row.id, 'codex:' + id);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(2000);
    gate = Promise.withResolvers();
    asked = Promise.withResolvers();
    await adapter.list(); // Serves the snapshot and starts a refresh, which the daemon holds.
    await asked.promise;
    await row.end();
    adapter.forget(row.id);
    const after = adapter.list();
    gate.resolve();
    assert.deepEqual(await after, [], 'The refresh from before End is discarded');
  } finally {
    gate?.resolve();
    await new Promise(resolve => mock.close(resolve));
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  }
});

test('A Claude Code session that moved into a worktree still shows its replies', { timeout: 10000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-worktree-')));
  const project = join(root, 'repo');
  const worktree = join(project, '.claude', 'worktrees', 'fix-alarms');
  mkdirSync(worktree, { recursive: true });
  mkdirSync(join(root, 'sessions'));
  const sessionId = randomUUID();
  // Claude Code keeps writing the transcript under the folder the session started in.
  const transcripts = join(root, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(transcripts, { recursive: true });
  writeFileSync(join(transcripts, sessionId + '.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: '2026-12-06T06:17:01.000Z', message: { content: [{ type: 'text', text: 'Of the four bugs, one is real.' }] },
  }) + '\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    process.title = 'claude';
    const [file, sessionId, cwd] = process.argv.slice(1);
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    writeFileSync(file.replace('PID', process.pid), JSON.stringify({ pid: process.pid, procStart, sessionId, cwd, entrypoint: 'cli', kind: 'bg', status: 'idle', startedAt: Date.now() }));
    console.log('ready');
    setInterval(() => {}, 1000);
  `, join(root, 'sessions', 'PID.json'), sessionId, worktree], { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  try {
    assert.equal((await once(lines, 'line'))[0], 'ready');
    const adapter = localSessions({ root, claudeHome: root, agyHome: root, codexHome: root, codexSocketDir: root, kimiHome: root });
    const item = await adapter.get('claude:' + sessionId);
    assert.equal(item?.reply, 'Of the four bugs, one is real.', 'The reply is found under the folder the session started in');
    assert.equal(item.project, 'fix-alarms');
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

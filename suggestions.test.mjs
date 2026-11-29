import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from './server.mjs';
import { createSessionHost } from './session-host.mjs';
import { claudeArgs, claudeSuggester, parseSuggestions, suggestionSource } from './session-suggestions.mjs';
import { sessionRequest } from './sessions.mjs';

const operator = 's'.repeat(64);
const origin = 'https://inbox.example.test';
const agent = 'g'.repeat(64);
const ask = text => ({ title: 'Login fix', messages: [{ from: 'operator', text: 'Fix the login test.' }, { from: 'agent', text }] });

test('Model output is cleaned to at most 3 short, distinct plain-text replies, and junk is rejected', () => {
  for (const junk of ['', 'Sure! Here are some replies.', '{"replies": "Yes"}', '{"suggestions": ["Yes"]}', '[1, 2]', '{not json}', undefined, 42]) {
    assert.deepEqual(parseSuggestions(junk), [], String(junk));
  }
  assert.deepEqual(parseSuggestions('```json\n{"replies": ["  Open   the PR ", "open the pr", 7, null, "", "x' + 'y'.repeat(95) + '", "Bad\\u0007bell", "Run the suite", "Ship it", "One too many"]}\n```'),
    ['Open the PR', 'Run the suite', 'Ship it']);
});

test('The context sent is small and nothing is suggested when the operator spoke last', () => {
  assert.equal(suggestionSource({ title: 'Chat', messages: [] }), null);
  assert.equal(suggestionSource({ title: 'Chat', messages: [{ from: 'agent', text: 'Done.' }, { from: 'operator', text: 'Thanks' }] }), null);
  const long = 'z'.repeat(20_000);
  const messages = [
    ...Array.from({ length: 6 }, (_, i) => ({ from: i % 2 ? 'agent' : 'operator', text: long })),
    { from: 'operator', text: 'Previous operator message ' + long }, { from: 'agent', text: 'Latest start ' + long + ' latest end' },
  ];
  const source = suggestionSource({ title: 't'.repeat(500), messages });
  assert.ok(JSON.stringify(source).length < 6144, 'At most about 6 KB of context');
  assert.match(source.operatorPreviousMessage, /^Previous operator message/);
  assert.match(source.latestAgentReply, /^Latest start[\s\S]*latest end$/);
  assert.equal(source.earlierMessages.length, 2, 'The previous operator message is not repeated');
});

test('The bridge caches per context, runs at most 2 at a time and never retries a context', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-suggest-'));
  const socket = join(root, 'bridge.sock');
  const journal = join(root, 'journal.sqlite');
  const calls = [];
  const suggest = source => new Promise((resolve, reject) => calls.push({ source, resolve, reject }));
  const providers = { list: async () => [], get: async () => null };
  const start = async () => {
    const host = createSessionHost({ providers, journal, suggest });
    host.listen(socket);
    await once(host, 'listening');
    return host;
  };
  let host = await start();
  const read = body => sessionRequest(socket, '/suggestions', body);
  try {
    const first = ask('Fixed it. Open a PR?');
    assert.deepEqual(await read(first), { status: 'preparing' });
    assert.deepEqual(await read(first), { status: 'preparing' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].source.latestAgentReply, 'Fixed it. Open a PR?');
    calls[0].resolve('{"replies":["Open the PR","Run the full suite first"]}');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await read(first), { suggestions: ['Open the PR', 'Run the full suite first'] });
    await new Promise(resolve => host.close(resolve));
    host = await start();
    assert.deepEqual((await read(first)).suggestions, ['Open the PR', 'Run the full suite first']);
    assert.equal(calls.length, 1, 'A cached context never runs again, even after a restart');

    assert.deepEqual(await read({ ...first, messages: [...first.messages, { from: 'operator', text: 'Open it.' }] }), { suggestions: [] });
    await Promise.all(['A?', 'B?', 'C?'].map(text => read(ask(text))));
    assert.equal(calls.length, 3, 'Only two new contexts start at once');
    calls[1].reject(new Error('timeout'));
    calls[2].resolve('no json at all');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await read(ask('A?')), { suggestions: [] });
    assert.deepEqual(await read(ask('B?')), { suggestions: [] });
    assert.deepEqual(await read(ask('C?')), { status: 'preparing' });
    assert.equal(calls.length, 4, 'A failed context is not retried; a waiting one starts when a slot frees');
    await assert.rejects(sessionRequest(socket, '/suggestions', { title: 'x', messages: [{ from: 'system', text: 'x' }] }), { status: 400 });
  } finally {
    await new Promise(resolve => host.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('The Claude runner uses the subscription in an empty folder with a stripped environment, and fails closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-fake-claude-'));
  const record = join(root, 'record.json');
  const fake = join(root, 'claude');
  writeFileSync(fake, `#!${process.execPath}
const { readdirSync, writeFileSync } = require('node:fs');
let input = '';
process.stdin.on('data', chunk => { input += chunk; }).on('end', () => {
  writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), files: readdirSync('.'), input }));
  const source = JSON.parse(input).chat === 'metered' ? 'ANTHROPIC_API_KEY' : 'none';
  console.log(JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: source }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '{"replies":["Yes"]}' }));
});
`);
  chmodSync(fake, 0o700);
  try {
    const run = claudeSuggester(fake, { ...process.env, ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_AUTH_TOKEN: 'x', CLAUDE_CODE_USE_BEDROCK: '1' });
    const signal = new AbortController().signal;
    assert.equal(await run({ chat: 'ok' }, signal), '{"replies":["Yes"]}');
    const seen = JSON.parse(readFileSync(record, 'utf8'));
    assert.deepEqual(seen.argv, claudeArgs);
    for (const flag of ['--model', '--no-session-persistence', '--strict-mcp-config', '--safe-mode', '--disable-slash-commands']) {
      assert.ok(seen.argv.includes(flag), flag);
    }
    assert.equal(seen.argv[seen.argv.indexOf('--model') + 1], 'sonnet');
    assert.equal(seen.argv[seen.argv.indexOf('--tools') + 1], '');
    assert.deepEqual(Object.keys(seen.env).filter(key => /ANTHROPIC|CLAUDE/.test(key)), []);
    assert.match(seen.cwd, /inbox-suggest-/);
    assert.deepEqual(seen.files, []);
    assert.equal(JSON.parse(seen.input).chat, 'ok');
    await assert.rejects(run({ chat: 'metered' }, signal), /Unexpected Claude auth/);
    rmSync(record);
    await assert.rejects(run({ chat: 'ok' }, signal), /API key billing/);
    assert.throws(() => readFileSync(record), 'After an API key run, the runner never starts Claude again');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Suggested replies show as escaped chips, follow the setting, and the setting needs CSRF', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-suggest-app-'));
  const socket = join(root, 'bridge.sock');
  const calls = [];
  const suggest = async source => {
    calls.push(source);
    return JSON.stringify({ replies: ['Open the <b>PR</b>', 'Run "all" tests'] });
  };
  const session = {
    id: 'codex:chips', title: 'Login fix', state: 'Idle', reply: 'Fixed it. Open a PR?', replyAt: 2000, startedAt: 1000,
    method: 'queue', deliver: async () => {},
  };
  const host = createSessionHost({ providers: { list: async () => [session], get: async () => session }, suggest });
  const app = createApp({
    OPERATOR_KEY: operator, DATABASE_PATH: join(root, 'inbox.sqlite'), INBOX_ORIGIN: origin,
    AGENT_SESSIONS_SOCKET: socket, AGENT_KEYS: JSON.stringify({ builder: agent }),
  });
  try {
    host.listen(socket);
    await once(host, 'listening');
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const login = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual', headers: { Origin: origin }, body: new URLSearchParams({ key: operator, next: '/settings' }),
    });
    const Cookie = login.headers.get('set-cookie').split(';')[0];
    const page = path => fetch(base + path, { headers: { Cookie } }).then(response => response.text());
    const settingsPage = await page('/settings');
    assert.match(settingsPage, /<input id="suggestions" type="checkbox" name="suggestions" value="on" switch checked/);
    assert.match(settingsPage, /Uses Claude Sonnet on your subscription/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(settingsPage)[1];
    const save = (body, headers = { Cookie, Origin: origin }) => fetch(base + '/settings', {
      method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(body),
    });

    const first = await page('/sessions/codex:chips');
    assert.match(first, /<div class="suggestions" data-suggestions role="group" aria-label="Suggested replies"><p class="meta">Thinking of replies…<\/p><\/div>\s*<form class="compose glass"/);
    await new Promise(resolve => setImmediate(resolve));
    const fragment = await fetch(base + '/sessions/codex:chips', { headers: { Cookie, 'X-Inbox-Fragment': 'queue' } }).then(r => r.text());
    assert.ok(fragment.includes('<button type="button" class="suggestion">Open the &lt;b&gt;PR&lt;/b&gt;</button><button type="button" class="suggestion">Run &quot;all&quot; tests</button>'));
    assert.doesNotMatch(fragment, /<b>PR/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].latestAgentReply, 'Fixed it. Open a PR?');

    await fetch(base + '/api/messages', {
      method: 'POST', headers: { Authorization: 'Bearer ' + agent, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: crypto.randomUUID(), text: 'Deploy staging now?' }),
    });
    assert.match(await page('/channels/builder'), /Thinking of replies…<\/p><\/div>\s*<form class="compose glass"/);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].latestAgentReply, 'Deploy staging now?');

    assert.equal((await save({ csrf: 'wrong' })).status, 403);
    assert.equal((await save({ suggestions: 'on' })).status, 403);
    assert.equal((await save({ csrf }, { Origin: origin })).status, 401);
    assert.equal((await save({ csrf }, { Cookie, Origin: 'https://other.example.test' })).status, 403);
    assert.match(await page('/settings'), /switch checked/, 'Rejected posts leave the setting on');
    const off = await save({ csrf });
    assert.equal(off.status, 303);
    assert.equal(off.headers.get('location'), '/settings');
    assert.doesNotMatch(await page('/settings'), /switch checked/);

    session.reply = 'A new reply that would need fresh suggestions?';
    const quiet = await page('/sessions/codex:chips');
    assert.doesNotMatch(quiet, /data-suggestions/);
    assert.doesNotMatch(await page('/channels/builder'), /data-suggestions/);
    assert.equal(calls.length, 2, 'With the setting off, no suggestions are generated');

    assert.equal((await save({ csrf, suggestions: 'on' })).status, 303);
    session.state = 'Busy';
    assert.match(await page('/sessions/codex:chips'), /<div class="suggestions" data-suggestions[^>]*><\/div>/);
    assert.equal(calls.length, 2, 'A busy session is still working, so nothing is suggested');
  } finally {
    await app.close();
    await new Promise(resolve => host.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

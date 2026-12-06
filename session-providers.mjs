import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { claudeProcess, claudeRelaySocket, operatorPrompt, processStart, readRelayKey, sessionIdPattern, sessionRequest, writeClaudeMessage } from './sessions.mjs';

const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const uid = () => process.getuid();
const entries = dir => { try { return readdirSync(dir); } catch { return []; } };
const ownedSocket = path => {
  try { const info = statSync(path); return info.uid === uid() && info.isSocket(); }
  catch { return false; }
};
const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const titleOf = (name, cwd) => text(name, 150) || basename(cwd || '') || 'Untitled session';
const stateOf = state => ({ active: 'Busy', busy: 'Busy', idle: 'Idle', waiting: 'Waiting', shell: 'Shell mode' })[state] || 'Open';
const rejected = message => Object.assign(new Error(message), { rejected: true });
const replyHistoryLimit = 6;
// shortcut: Claude Code and OpenCode get image paths as text, since native image input over their relays is unverified.
// The relays already running cap text at 4000 characters, so the lines must fit inside it.
function withImagePaths(text, images = []) {
  const value = [text, ...images.map(path => `[Image attached by the operator: ${path} — open it to view it]`)].filter(Boolean).join('\n');
  if (value.length > 4000) throw rejected('Shorten the message to send it with these images.');
  return value;
}

function repoOf(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return '';
  try {
    for (let dir = realpathSync(cwd); dir !== dirname(dir); dir = dirname(dir)) {
      if (existsSync(join(dir, '.git'))) return basename(dir);
    }
  } catch { /* The working folder can disappear while the session is open. */ }
  return '';
}

function contextText(value) {
  const clean = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return clean.length > 420 ? clean.slice(0, 419).trimEnd() + '…' : clean;
}

function requestText(value) {
  if (typeof value !== 'string') return '';
  const prefix = 'Another Claude session sent a message:\n' + operatorPrompt;
  if (value.startsWith(prefix)) value = value.slice(prefix.length).split('\n\nThis came from another Claude session')[0];
  const prompt = value.replace(/<(environment_context|system-reminder)>[\s\S]*?<\/\1>/g, '').trim();
  if (/^(?:# AGENTS\.md instructions|<(?:turn_aborted|local-command|command-name|task-notification)\b)/.test(prompt)) return '';
  return contextText(prompt);
}

const messageText = (contents, kind = 'text') => Array.isArray(contents)
  ? contents.filter(part => part?.type === kind).map(part => part.text).join('\n')
  : contents;

function rememberReply(replies, value, timestamp) {
  if (replies.length >= replyHistoryLimit) return;
  const reply = text(value, 6000);
  if (reply && !replies.some(entry => entry.reply === reply)) {
    replies.push({ reply, replyAt: typeof timestamp === 'string' ? Date.parse(timestamp) : Number.isFinite(timestamp) ? timestamp : undefined });
  }
}

function recentReplies(replies) {
  return { reply: '', ...replies[0], earlierReplies: replies.slice(1, 3).map(entry => entry.reply), replyHistory: replies };
}

function* transcriptEntries(root, file, fromStart = false) {
  let fd;
  let lines;
  try {
    const base = realpathSync(root) + sep;
    const path = realpathSync(file);
    if (!path.startsWith(base)) return;
    fd = openSync(path, 'r');
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== uid()) return;
    // shortcut: Keep reads bounded. A very large recent tool event can hide an older reply.
    const length = Math.min(info.size, fromStart ? 256_000 : 2_000_000);
    const bytes = Buffer.alloc(length);
    const start = fromStart ? 0 : info.size - length;
    const count = readSync(fd, bytes, 0, length, start);
    lines = bytes.subarray(0, count).toString('utf8').split('\n');
    if (start) lines.shift();
  } catch { /* The provider can rotate a transcript while it is being read. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  if (!lines) return;
  if (!fromStart) lines.reverse();
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry && typeof entry === 'object') yield entry;
  }
}

function codexRequest(entry) {
  const item = entry.payload;
  if (entry.type === 'event_msg' && item?.type === 'user_message') return requestText(item.message);
  if (entry.type === 'response_item' && item?.type === 'message' && item.role === 'user') {
    return requestText(messageText(item.content, 'input_text'));
  }
  return '';
}

function codexContext(root, path, preview) {
  const replies = [];
  let request = '';
  let requestAt;
  let summary = '';
  let finishedAt;
  for (const entry of transcriptEntries(root, path)) {
    const item = entry.payload;
    if (!item) continue;
    if (entry.type === 'compacted') summary ||= contextText(item.message);
    if (entry.type === 'event_msg') {
      if (item.type === 'agent_message') rememberReply(replies, item.message, entry.timestamp);
      // An interrupted turn ends with turn_aborted instead, so it never counts as finished.
      if (item.type === 'task_complete') finishedAt ??= Date.parse(entry.timestamp);
    }
    if (entry.type === 'response_item' && item.type === 'message') {
      if (item.role === 'assistant') rememberReply(replies, messageText(item.content, 'output_text'), entry.timestamp);
    }
    const asked = codexRequest(entry);
    request ||= asked;
    if (asked) requestAt ??= Date.parse(entry.timestamp);
    if (replies.length === replyHistoryLimit && request && summary && finishedAt) break;
  }
  let topic = requestText(preview);
  if (!topic && !summary) {
    for (const entry of transcriptEntries(root, path, true)) {
      topic = codexRequest(entry);
      if (topic) break;
    }
  }
  return { ...recentReplies(replies), request, requestAt, summary, topic, finishedAt: finishedAt || null };
}

function claudeRequest(entry) {
  if (entry.type === 'user' && !entry.isSidechain && !entry.isMeta && !entry.isCompactSummary) {
    return requestText(messageText(entry.message?.content));
  }
  return '';
}

// Claude Code keeps a session's transcript under the folder it started in. A session that moved into a
// worktree (<project>/.claude/worktrees/<name>) reports the worktree as its folder, so look upward too.
function claudeTranscript(root, record) {
  const at = dir => join(root, dir.replace(/[^a-zA-Z0-9]/g, '-'), record.sessionId + '.jsonl');
  for (let dir = record.cwd; dir !== dirname(dir); dir = dirname(dir)) if (existsSync(at(dir))) return at(dir);
  return at(record.cwd);
}

function claudeContext(root, record) {
  const file = claudeTranscript(root, record);
  const replies = [];
  let request = '';
  let requestAt;
  let summary = '';
  let savedTitle = '';
  let generatedTitle = '';
  let finishedAt;
  for (const entry of transcriptEntries(root, file)) {
    if (entry.isSidechain) continue;
    // One turn_duration per finished turn. end_turn repeats per content block, and an interrupt writes neither.
    if (entry.type === 'system' && entry.subtype === 'turn_duration') finishedAt ??= Date.parse(entry.timestamp);
    if (entry.type === 'custom-title') savedTitle ||= text(entry.customTitle, 200);
    if (entry.type === 'ai-title') generatedTitle ||= text(entry.aiTitle, 200);
    if (entry.type === 'summary') summary ||= contextText(entry.summary);
    if (entry.type === 'last-prompt') request ||= requestText(entry.lastPrompt);
    if (entry.type === 'user' && !summary && entry.isCompactSummary) {
      const content = messageText(entry.message?.content);
      if (typeof content === 'string') {
        summary = contextText(content.replace(/^This session is being continued from a previous conversation[\s\S]*?\bSummary:\s*/, ''));
      }
    }
    const asked = claudeRequest(entry);
    request ||= asked;
    // A last-prompt entry carries no time, so only a real user entry dates the request.
    if (asked) requestAt ??= Date.parse(entry.timestamp);
    if (entry.type === 'assistant') rememberReply(replies, messageText(entry.message?.content), entry.timestamp);
    if (replies.length === replyHistoryLimit && request && summary && savedTitle && generatedTitle && finishedAt) break;
  }
  const explicitTitle = record.nameSource === 'user' ? record.name : '';
  const nativeTitle = explicitTitle || savedTitle ||
    (record.nameSource === 'derived' ? generatedTitle : record.name) || record.name || generatedTitle;
  let topic = '';
  if (!summary) {
    for (const entry of transcriptEntries(root, file, true)) {
      topic = claudeRequest(entry);
      if (topic) break;
    }
  }
  return {
    title: text(nativeTitle, 200) || titleOf('', record.cwd), ...recentReplies(replies), request, requestAt, summary, topic,
    finishedAt: finishedAt || null,
  };
}

async function withCodex(socket, codexHome, work, wait = 1600) {
  const ws = new WebSocket('ws+unix://' + socket + ':/', { handshakeTimeout: 850, maxPayload: 1_000_000 });
  const pending = new Map();
  let sequence = 0;
  const disconnect = () => {
    for (const callback of pending.values()) callback(new Error('Codex connection closed.'));
  };
  ws.on('close', disconnect);
  ws.on('error', disconnect);
  ws.on('message', raw => {
    let response;
    try { response = JSON.parse(raw); } catch { return; }
    const callback = pending.get(response.id);
    if (!callback) return;
    if (response.error) callback(rejected('Codex rejected the request. Refresh the session and try again.'));
    else callback(null, response.result);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => finish(new Error('Codex did not confirm the request.')), wait);
    const finish = (error, value) => {
      clearTimeout(timeout);
      pending.delete(id);
      if (error) reject(error);
      else resolve(value);
    };
    pending.set(id, finish);
    ws.send(JSON.stringify({ id, method, params }), error => { if (error) finish(error); });
  });
  try {
    await once(ws, 'open');
    const hello = await rpc('initialize', { clientInfo: { name: 'agent_inbox', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    if (realpathSync(hello.codexHome) !== realpathSync(codexHome)) throw new Error('Codex profile mismatch.');
    ws.send(JSON.stringify({ method: 'initialized', params: {} }));
    return await work(rpc);
  } finally {
    disconnect();
    ws.terminate();
  }
}

const inboxThreadSource = 'agent-inbox';
const codexSockets = dir => entries(dir).filter(name => /^[a-f0-9]{64}$/.test(name)).map(name => join(dir, name)).filter(ownedSocket);

// A new conversation lives in the Codex app-server daemon, so it keeps running after this connection
// closes, and it uses Codex's own default model and settings.
async function startCodex(codexHome, dir, home, folder, prompt) {
  const cwd = workFolder(home, folder);
  if (!cwd) throw rejected('Choose a folder inside your home folder.');
  for (const socket of codexSockets(dir)) {
    let thread;
    try {
      ({ thread } = await withCodex(socket, codexHome, send => send('thread/start', { cwd, threadSource: inboxThreadSource }), 30_000));
    } catch { continue; } // Not an app-server socket, or another Codex profile.
    if (!uuid.test(thread?.id || '')) throw new Error('Codex did not report the new conversation.');
    await withCodex(socket, codexHome, async send => {
      await send('thread/name/set', { threadId: thread.id, name: prompt.split('\n')[0].slice(0, 80) });
      await send('turn/start', { threadId: thread.id, input: [{ type: 'text', text: prompt, text_elements: [] }] });
    }, 30_000);
    return 'codex:' + thread.id;
  }
  throw rejected('Codex is not running on the computer. Open Codex there once, then try again.');
}

function isCodexConversation(thread) {
  return uuid.test(thread?.id || '') && ['cli', 'vscode'].includes(thread.source) &&
    !thread.ephemeral && !thread.parentThreadId && !thread.attachedToThreadId && !thread.agentRole;
}

async function loadCodex(codexHome, discovery, dir, root) {
  const sockets = codexSockets(dir);
  const sessionsRoot = join(codexHome, 'sessions');
  const started = startedRegistry(root);
  const sources = sockets.map(socket => withCodex(socket, codexHome, async rpc => {
    let cursor;
    const ids = [];
    do {
      const page = await rpc('thread/loaded/list', { cursor, limit: 100 });
      ids.push(...page.data);
      cursor = page.nextCursor || undefined;
    } while (cursor && ids.length < 500);
    const stoppedIds = ownedStopped(root, 'codex', new Set(ids.map(id => 'codex:' + id))).map(([id]) => id.slice(6)).filter(id => uuid.test(id));
    const result = await Promise.allSettled([...ids, ...stoppedIds].map(async id => {
      const { thread } = await rpc('thread/read', { threadId: id, includeTurns: false });
      if (!isCodexConversation(thread)) return null;
      const stopped = thread.status?.type === 'notLoaded';
      if (stopped && thread.threadSource !== inboxThreadSource) return null;
      const end = () => withCodex(socket, codexHome, send => send('thread/archive', { threadId: thread.id }), 15_000)
        .then(() => started.update('codex:' + thread.id, { ended: Date.now() }));
      if (stopped) {
        return {
          id: 'codex:' + thread.id, title: titleOf(thread.name, thread.cwd), project: basename(thread.cwd || ''),
          repo: repoOf(thread.cwd), startedAt: thread.createdAt * 1000, state: 'Stopped', stopped: true,
          ...codexContext(sessionsRoot, thread.path, thread.preview), method: 'queue', end,
          deliver: (content, key, images = []) => withCodex(socket, codexHome, async send => {
            await send('thread/resume', { threadId: thread.id });
            await send('turn/start', {
              threadId: thread.id, clientUserMessageId: 'agent-inbox:' + key,
              input: [...content ? [{ type: 'text', text: content, text_elements: [] }] : [], ...images.map(path => ({ type: 'localImage', path }))],
            });
          }, 30_000),
        };
      }
      return {
        id: 'codex:' + thread.id,
        title: titleOf(thread.name, thread.cwd),
        project: basename(thread.cwd || ''),
        repo: repoOf(thread.cwd),
        startedAt: thread.createdAt * 1000,
        state: thread.status?.activeFlags?.some(flag => ['waitingOnApproval', 'waitingOnUserInput'].includes(flag)) ?
          'Waiting' : stateOf(thread.status?.type),
        ...codexContext(sessionsRoot, thread.path, thread.preview),
        method: 'queue',
        deliver: thread.canAcceptDirectInput ? (content, key, images = []) => withCodex(socket, codexHome, async send => {
          const { thread: current } = await send('thread/read', { threadId: thread.id, includeTurns: false });
          if (!isCodexConversation(current) || !current.canAcceptDirectInput) throw rejected('This Codex session is no longer accepting messages.');
          const result = await send('thread/queue/add', {
            threadId: current.id, clientUserMessageId: 'agent-inbox:' + key,
            // localImage is part of the app-server UserInput schema (codex app-server generate-ts, 0.172.0).
            input: [
              ...content ? [{ type: 'text', text: content, text_elements: [] }] : [],
              ...images.map(path => ({ type: 'localImage', path })),
            ],
          });
          if (!result?.queuedSubmission?.id) throw new Error('No queue receipt');
        }) : null,
        // Only conversations the inbox started can be ended from it. Archiving keeps them restorable in Codex,
        // and can take a few seconds for a conversation that is still working.
        end: thread.threadSource === inboxThreadSource ? end : null,
      };
    }));
    return result.flatMap(value => value.status === 'fulfilled' && value.value ? [value.value] : []);
  }));

  const direct = new Map();
  const candidates = await Promise.allSettled(sources);
  const rows = candidates.flatMap(source => source.status === 'fulfilled' ? source.value : []);
  // A thread loaded in any daemon wins over a stopped copy of it read from another.
  for (const row of rows.filter(row => !row.stopped)) {
    if (direct.has(row.id)) direct.get(row.id).deliver = null;
    else direct.set(row.id, row);
  }
  for (const row of rows.filter(row => row.stopped)) if (!direct.has(row.id)) direct.set(row.id, row);
  if (discovery) {
    let db;
    try {
      const { stdout } = await run('python3', [discovery], {
        env: { ...process.env, CODEX_HOME: codexHome }, timeout: 1000, maxBuffer: 500_000,
      });
      db = new DatabaseSync(join(codexHome, 'state_5.sqlite'), { readOnly: true });
      const threadFor = db.prepare('SELECT rollout_path, created_at FROM threads WHERE id = ?');
      for (const row of JSON.parse(stdout).sessions) {
        if (!uuid.test(row.id) || !['cli', 'vscode'].includes(row.source) || direct.has('codex:' + row.id)) continue;
        const thread = threadFor.get(row.id);
        direct.set('codex:' + row.id, {
          id: 'codex:' + row.id,
          title: titleOf(row.name, row.cwd), project: basename(row.cwd || ''), state: 'Open',
          repo: repoOf(row.cwd), startedAt: thread?.created_at * 1000,
          ...codexContext(sessionsRoot, thread?.rollout_path), method: 'queue',
        });
      }
    } catch { /* Managed sessions remain usable without the older discovery helper. */ }
    finally { db?.close(); }
  }
  return [...direct.values()];
}

function claudeToken(sessions, record) {
  try {
    const socket = record.messagingSocketPath;
    if (!socket || basename(socket) !== record.pid + '.sock' || !ownedSocket(socket) ||
        processStart(record.pid, claudeProcess) !== String(record.procStart)) return '';
    const digest = createHash('sha256').update(realpathSync(socket)).digest('hex');
    const keyFile = join(sessions, record.pid + '.' + digest + '.key');
    const stat = statSync(keyFile);
    if (!stat.isFile() || stat.uid !== uid() || (stat.mode & 0o077) || stat.size > 8192) return '';
    const { peerToken, procStart } = JSON.parse(readFileSync(keyFile, 'utf8'));
    return String(procStart) === String(record.procStart) && /^[a-f0-9]{32}$/.test(peerToken) ? peerToken : '';
  } catch { return ''; }
}

function sendClaude(sessions, record, content, key) {
  const current = JSON.parse(readFileSync(join(sessions, record.pid + '.json'), 'utf8'));
  if (current.sessionId !== record.sessionId || current.procStart !== record.procStart || current.peerProtocol !== 1) {
    throw rejected('This Claude Code session is no longer open.');
  }
  const token = claudeToken(sessions, current);
  if (!token) throw rejected('This Claude Code session is no longer accepting messages.');
  return writeClaudeMessage(current.messagingSocketPath, token, content, key);
}

// A folder the operator may start a session in: an existing directory inside the home folder.
function workFolder(home, path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return '';
  try {
    const base = realpathSync(home);
    const real = realpathSync(path);
    if (real !== base && !real.startsWith(base + sep)) return '';
    return statSync(real).isDirectory() ? real : '';
  } catch { return ''; }
}

// Folders where Claude Code sessions ran before, newest first. A project's transcript folder
// changes when a session starts in it, so its modification time is when one last started.
function recentFolders(home, claudeHome, claudeConfig, limit = 12) {
  let projects = {};
  try { projects = JSON.parse(readFileSync(claudeConfig, 'utf8')).projects || {}; } catch { /* No history yet. */ }
  const used = Object.keys(projects).flatMap(path => {
    try {
      const usedAt = statSync(join(claudeHome, 'projects', path.replace(/[^a-zA-Z0-9]/g, '-'))).mtimeMs;
      const real = workFolder(home, path);
      return real ? [{ path: real, usedAt }] : [];
    } catch { return []; }
  }).sort((a, b) => b.usedAt - a.usedAt);
  const seen = new Set();
  return used.filter(folder => !seen.has(folder.path) && seen.add(folder.path)).slice(0, limit);
}

function browseFolder(home, path) {
  const real = workFolder(home, path || home);
  if (!real) throw rejected('Choose a folder inside your home folder.');
  // Hidden folders and links that lead outside home are left out.
  const folders = entries(real).filter(name => !name.startsWith('.') && workFolder(home, join(real, name)))
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })).slice(0, 300);
  return { path: real, parent: real === realpathSync(home) ? null : dirname(real), folders };
}

// The Claude Code daemon that hosts background sessions joins the cgroup of whoever starts it.
// A scope of its own keeps those sessions alive when this bridge service restarts.
function claudeCommand(claudeBin, args, options) {
  const scoped = existsSync('/usr/bin/systemd-run') && process.env.XDG_RUNTIME_DIR;
  return scoped ? run('/usr/bin/systemd-run', ['--user', '--scope', '--collect', '--quiet', '--', claudeBin, ...args], options) :
    run(claudeBin, args, options);
}

async function startClaude(claudeBin, home, folder, prompt) {
  const cwd = workFolder(home, folder);
  if (!cwd) throw rejected('Choose a folder inside your home folder.');
  let stdout;
  try {
    ({ stdout } = await claudeCommand(claudeBin, ['--bg', '--', prompt], { cwd, timeout: 45_000, maxBuffer: 100_000 }));
  } catch (error) {
    const said = `${error.stderr || ''}\n${error.stdout || ''}`;
    if (/not trusted/i.test(said)) {
      throw rejected('Claude Code has not been trusted in this folder yet. Open Claude Code there once on the computer, accept the trust prompt, then try again.');
    }
    throw rejected('Claude Code could not start a session here. ' + text(said.trim().split('\n')[0], 200));
  }
  const short = /backgrounded\s+·\s+([0-9a-f]{8})\b/.exec(stdout)?.[1];
  if (!short) throw new Error('Claude Code did not report the new session.');
  return short;
}

async function resumeClaude(claudeBin, sessionId, cwd, prompt) {
  try {
    await claudeCommand(claudeBin, ['--bg', '--resume', sessionId, '--', operatorPrompt + prompt], { cwd, timeout: 45_000, maxBuffer: 100_000 });
  } catch (error) {
    const said = `${error.stderr || ''}\n${error.stdout || ''}`.trim().split('\n')[0];
    throw rejected('Claude Code could not resume this session. ' + text(said, 200));
  }
}

async function stopClaude(claudeBin, sessionId) {
  // `claude stop` takes the short id `claude --bg` prints: the first eight characters of the session ID.
  try { await run(claudeBin, ['stop', sessionId.slice(0, 8)], { timeout: 20_000, maxBuffer: 100_000 }); }
  catch { throw rejected('Claude Code could not stop this session. It may have ended already.'); }
}

function loadClaude(claudeHome, root, claudeBin) {
  const sessions = join(claudeHome, 'sessions');
  const projects = join(claudeHome, 'projects');
  const key = readRelayKey(root);
  const started = startedRegistry(root);
  const live = entries(sessions).filter(name => /^\d+\.json$/.test(name)).flatMap(name => {
    try {
      const record = JSON.parse(readFileSync(join(sessions, name), 'utf8'));
      const live = processStart(record.pid, claudeProcess);
      if (!live || live !== String(record.procStart) || name !== record.pid + '.json' ||
          !uuid.test(record.sessionId || '') || record.entrypoint !== 'cli' || !['interactive', 'bg'].includes(record.kind)) return [];
      const relay = key && claudeRelaySocket(root, record.pid, live, record.sessionId);
      const connected = relay && ownedSocket(relay);
      return [{
        id: 'claude:' + record.sessionId,
        project: basename(record.cwd || ''),
        repo: repoOf(record.cwd),
        startedAt: record.startedAt,
        state: stateOf(record.status),
        ...claudeContext(projects, record),
        method: connected ? 'hook' : 'peer',
        deliver: connected ? async (text, id, images) => sessionRequest(relay, '/sessions/claude:' + record.sessionId,
          { text: withImagePaths(text, images), id }, key)
          .catch(error => { throw error.status === 409 ? rejected(error.message) : error; }) :
          record.peerProtocol === 1 && claudeToken(sessions, record) ?
            (text, id, images) => sendClaude(sessions, record, withImagePaths(text, images), id) : null,
        // Only background sessions can be stopped cleanly. A terminal session is ended in its terminal.
        end: record.kind === 'bg' ? () => stopClaude(claudeBin, record.sessionId)
          .then(() => started.update('claude:' + record.sessionId, { ended: Date.now() })) : null,
      }];
    } catch { return []; }
  });
  const stopped = ownedStopped(root, 'claude', new Set(live.map(row => row.id))).flatMap(([id, entry]) => {
    const sessionId = id.slice(7);
    if (!uuid.test(sessionId)) return [];
    return [{
      id, project: basename(entry.cwd), repo: repoOf(entry.cwd), startedAt: entry.started, state: 'Stopped',
      ...claudeContext(projects, { cwd: entry.cwd, sessionId }), method: 'queue',
      deliver: (content, messageKey, images) => resumeClaude(claudeBin, sessionId, entry.cwd, withImagePaths(content, images)),
      end: async () => started.update(id, { ended: Date.now() }),
    }];
  });
  return [...live, ...stopped];
}

async function loadOpenCode(root) {
  const sockets = entries(root).filter(name => {
    const match = /^opencode-(\d+)-[a-f0-9]{8}\.sock$/.exec(name);
    return match && processStart(match[1], 'opencode');
  }).map(name => join(root, name)).filter(ownedSocket);
  const found = await Promise.allSettled(sockets.map(async socket => {
    const result = await sessionRequest(socket, '/sessions');
    return result.sessions.filter(row => sessionIdPattern.test('opencode:' + row.id)).map(row => ({
      id: 'opencode:' + row.id,
      title: titleOf(row.title, row.project),
      project: text(row.project, 150),
      repo: repoOf(row.cwd),
      startedAt: row.startedAt,
      state: stateOf(row.state),
      reply: text(row.reply, 6000),
      replyAt: row.replyAt,
      earlierReplies: Array.isArray(row.earlierReplies) ? row.earlierReplies.slice(0, 2).map(reply => text(reply, 950)) : [],
      replyHistory: Array.isArray(row.replyHistory) ? row.replyHistory.slice(0, replyHistoryLimit)
        .map(entry => ({ reply: text(entry?.reply, 6000), replyAt: entry?.replyAt })).filter(entry => entry.reply) : undefined,
      request: requestText(row.request), summary: contextText(row.summary), topic: requestText(row.topic),
      method: 'queue',
      deliver: async (content, id, images) => sessionRequest(socket, '/sessions/opencode:' + row.id, { text: withImagePaths(content, images), id })
        .catch(error => { throw error.status === 409 ? rejected(error.message) : error; }),
    }));
  }));
  return found.flatMap(result => result.status === 'fulfilled' ? result.value : []);
}

function agyConversations(pid, presence) {
  const proc = '/proc/' + pid;
  const owner = new RegExp(`^lock:\\s+\\d+:\\s+FLOCK\\s+ADVISORY\\s+WRITE\\s+${pid}\\s`, 'm');
  return entries(join(proc, 'fd')).flatMap(fd => {
    try {
      const file = readlinkSync(join(proc, 'fd', fd));
      const id = basename(file, '.lock');
      if (dirname(file) !== presence || !file.endsWith('.lock') || !uuid.test(id)) return [];
      return owner.test(readFileSync(join(proc, 'fdinfo', fd), 'utf8')) ? [id] : [];
    } catch { return []; }
  });
}

function agyWorkspace(uris, pid) {
  try { return fileURLToPath(JSON.parse(uris)[0]); } catch { /* The saved workspace can be unavailable. */ }
  try { return readlinkSync('/proc/' + pid + '/cwd'); } catch { return ''; }
}

function agyContext(home, id) {
  const replies = [];
  let request = '';
  const file = join(home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  for (const entry of transcriptEntries(home, file)) {
    if (entry.source === 'USER_EXPLICIT' && entry.type === 'USER_INPUT') request ||= requestText(entry.content);
    if (entry.source === 'MODEL' && entry.type === 'PLANNER_RESPONSE' && entry.status === 'DONE') {
      rememberReply(replies, entry.content, entry.created_at);
    }
    if (replies.length === replyHistoryLimit && request) break;
  }
  return { ...recentReplies(replies), request };
}

async function loadAgy(home) {
  let db;
  try {
    const presence = realpathSync(join(home, 'presence'));
    const { stdout } = await run('ps', ['-C', 'agy', '-o', 'pid=,lstart='], {
      env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 1000, maxBuffer: 32_768,
    });
    db = new DatabaseSync(join(home, 'conversation_summaries.db'), { readOnly: true });
    const read = db.prepare(`SELECT title, preview, workspace_uris, status, parent_conversation_id, killed
      FROM conversation_summaries WHERE conversation_id = ?`);
    const found = new Map();
    for (const line of stdout.trim().split('\n')) {
      const [pid, ...time] = line.trim().split(/\s+/);
      if (!/^\d+$/.test(pid) || !processStart(pid, 'agy')) continue;
      for (const id of agyConversations(pid, presence)) {
        const row = read.get(id);
        if (!row || row.parent_conversation_id || row.killed || found.has(id)) continue;
        const cwd = agyWorkspace(row.workspace_uris, pid);
        const nativeState = row.status?.replace('CASCADE_RUN_STATUS_', '').toLowerCase();
        const state = nativeState === 'running' ? 'Busy' : stateOf(nativeState);
        found.set(id, {
          id: 'agy:' + id, title: titleOf(row.title, cwd), project: basename(cwd), repo: repoOf(cwd),
          state, startedAt: Date.parse(time.join(' ') + ' UTC'), topic: requestText(row.preview),
          ...agyContext(home, id),
        });
      }
    }
    return [...found.values()];
  } catch { return []; }
  finally { db?.close(); }
}

// Kimi: an open Kimi window takes no outside input, so the inbox runs one `kimi --prompt` turn at a
// time on sessions it started itself. Other recent Kimi sessions are listed read only, since the inbox
// cannot tell whether a Kimi window on the computer has them open.
const kimiMark = 'agent-inbox-kimi-';
const kimiLaunched = new Set();
const kimiKey = id => id.replace(/^session_/, '');

// Sessions the inbox started, and those the operator ended, beside the bridge's other state.
function registryFile(root, name) {
  const file = join(root, name);
  const read = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
  return {
    read,
    update(key, change) {
      const value = read();
      value[key] = { ...value[key], ...change };
      writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 });
      renameSync(file + '.tmp', file);
    },
  };
}

const kimiRegistry = root => registryFile(root, 'kimi-sessions.json');
// Claude Code and Codex sessions started from the phone, keyed by inbox ID, with their folder. They stay
// listed after their agent stops them (Claude Code retires idle background sessions after an hour; a
// Codex daemon restart unloads every thread), and the next message resumes them.
const startedRegistry = root => registryFile(root, 'started-sessions.json');
const ownedStopped = (root, provider, live) => Object.entries(startedRegistry(root).read())
  .filter(([id, entry]) => id.startsWith(provider + ':') && entry.started && !entry.ended && typeof entry.cwd === 'string' && !live.has(id));

function kimiIndex(home) {
  const found = new Map();
  let lines = [];
  try { lines = readFileSync(join(home, 'session_index.jsonl'), 'utf8').split('\n'); } catch { /* Kimi is not installed. */ }
  for (const line of lines) {
    try {
      const { sessionId, sessionDir, workDir } = JSON.parse(line);
      if (uuid.test(kimiKey(sessionId || '')) && typeof sessionDir === 'string') found.set(sessionId, { sessionDir, workDir });
    } catch { /* A line can be partly written. */ }
  }
  return found;
}

// '' when nothing works on the session, 'inbox' for a turn the inbox started, 'other' for anything else.
function kimiRunner(home, id) {
  try {
    const { pid } = JSON.parse(readFileSync(join(home, 'locks', 'sessions', id + '.lock'), 'utf8'));
    if (!Number.isInteger(pid) || !processStart(pid, 'kimi-code')) return ''; // Kimi leaves locks behind when it exits.
    return kimiLaunched.has(pid) || readFileSync(`/proc/${pid}/cgroup`, 'utf8').includes('/' + kimiMark) ? 'inbox' : 'other';
  } catch { return ''; }
}

// Each turn runs as a transient service of its own: it survives a bridge restart, and its cgroup name
// marks it as the inbox's. Kimi's prompt mode approves every action itself and never asks questions.
async function launchKimi(kimiBin, cwd, args) {
  if (existsSync('/usr/bin/systemd-run') && process.env.XDG_RUNTIME_DIR) {
    await run('/usr/bin/systemd-run', ['--user', '--collect', '--quiet', '--unit=' + kimiMark + randomUUID(),
      '--working-directory=' + cwd, '--property=StandardOutput=null', '--', kimiBin, ...args], { timeout: 15_000 });
    return;
  }
  const child = spawn(kimiBin, args, { cwd, detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  kimiLaunched.add(child.pid);
  child.unref();
}

const kimiRequest = entry => entry.type === 'turn.prompt' && entry.origin?.kind === 'user' ? requestText(messageText(entry.input)) : '';

function kimiContext(root, file) {
  const replies = [];
  let request = '';
  let requestAt;
  let finishedAt;
  for (const entry of transcriptEntries(root, file)) {
    if (entry.type === 'turn.ended') finishedAt ??= entry.time;
    const part = entry.type === 'context.append_loop_event' && entry.event?.type === 'content.part' && entry.event.part;
    if (part?.type === 'text') rememberReply(replies, part.text, entry.time);
    const asked = kimiRequest(entry);
    request ||= asked;
    if (asked) requestAt ??= entry.time;
    if (replies.length === replyHistoryLimit && request && finishedAt) break;
  }
  return { ...recentReplies(replies), request, requestAt, finishedAt: finishedAt || null };
}

function loadKimi(home, root, kimiBin) {
  const registry = kimiRegistry(root);
  const owned = registry.read();
  const recent = Date.now() - 86_400_000;
  let sessions;
  try { sessions = realpathSync(join(home, 'sessions')); } catch { return []; }
  return [...kimiIndex(home)].flatMap(([id, { sessionDir }]) => {
    const key = kimiKey(id);
    const mine = !!owned[key]?.started;
    if (owned[key]?.ended) return [];
    try {
      const statePath = realpathSync(join(sessionDir, 'state.json'));
      if (!statePath.startsWith(sessions + sep) || (!mine && statSync(statePath).mtimeMs < recent)) return [];
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      if (state.archived || !(mine || state.updatedAt > recent) || typeof state.cwd !== 'string') return [];
      const wire = join(sessionDir, 'agents', 'main', 'wire.jsonl');
      let topic = '';
      let firstLine = '';
      if (!state.title) {
        for (const entry of transcriptEntries(sessions, wire, true)) {
          topic = kimiRequest(entry);
          if (topic) {
            firstLine = String(messageText(entry.input) || '').trim().split('\n')[0].slice(0, 80);
            break;
          }
        }
      }
      const turn = async message => {
        if (kimiRunner(home, id)) throw rejected('Kimi is still working on the last message. Send this when it finishes.');
        return launchKimi(kimiBin, state.cwd, ['-r', id, '--prompt=' + message, '--output-format', 'stream-json']);
      };
      return [{
        id: 'kimi:' + key, title: titleOf(text(state.title, 200) || firstLine, state.cwd),
        project: basename(state.cwd), repo: repoOf(state.cwd), startedAt: state.createdAt,
        state: kimiRunner(home, id) ? 'Busy' : 'Idle', ...kimiContext(sessions, wire), topic, method: 'queue',
        deliver: mine ? (content, messageKey, images) => turn(withImagePaths(content, images)) : null,
        end: mine ? async () => {
          // Ending stops a turn the inbox is running and hides the session; it stays in Kimi for `kimi -r`.
          if (kimiRunner(home, id) === 'inbox') {
            try { process.kill(JSON.parse(readFileSync(join(home, 'locks', 'sessions', id + '.lock'), 'utf8')).pid, 'SIGTERM'); }
            catch { /* The turn finished meanwhile. */ }
          }
          registry.update(key, { ended: Date.now() });
        } : null,
      }];
    } catch { return []; }
  });
}

async function startKimi(kimiBin, kimiHome, home, root, folder, prompt) {
  const cwd = workFolder(home, folder);
  if (!cwd) throw rejected('Choose a folder inside your home folder.');
  const before = new Set(kimiIndex(kimiHome).keys());
  await launchKimi(kimiBin, cwd, ['--prompt=' + prompt, '--output-format', 'stream-json']);
  // Kimi records a new session in its index within about a second of starting.
  for (let attempt = 0; attempt < 40; attempt++) {
    const id = [...kimiIndex(kimiHome)].find(([sessionId, row]) => !before.has(sessionId) && row.workDir === cwd)?.[0];
    if (id) {
      kimiRegistry(root).update(kimiKey(id), { started: Date.now() });
      return 'kimi:' + kimiKey(id);
    }
    await sleep(500);
  }
  throw new Error('Kimi did not report the new session.');
}

function sessionSource(load) {
  let snapshot;
  let refreshedAt = 0;
  let pending;
  let started = 0;
  let applied = 0;

  async function read() {
    const found = new Map();
    for (const row of await load()) {
      if (found.has(row.id)) found.get(row.id).deliver = null;
      else found.set(row.id, row);
    }
    return found;
  }

  // Reads finish out of order, so only a read that started later than the current snapshot replaces it.
  function refresh() {
    const sequence = ++started;
    return read().then(rows => {
      if (sequence > applied) {
        applied = sequence;
        snapshot = rows;
        refreshedAt = Date.now();
      }
      return rows;
    });
  }

  function cached(id) {
    // A session missing from the snapshot may have just started, so it gets a read of its own: a read
    // already in flight may have begun before the session existed.
    if (id && snapshot && !snapshot.has(id)) return refresh();
    if (snapshot && Date.now() - refreshedAt < 1800) return snapshot;
    // Let cached responses go out before provider discovery reads local transcripts.
    if (!pending) {
      const next = setImmediate().then(refresh).finally(() => { if (pending === next) pending = undefined; });
      pending = next;
    }
    if (!snapshot) return pending;
    pending.catch(() => {});
    // Nobody has polled for a while, so wait briefly for current rows instead of serving old ones.
    if (Date.now() - refreshedAt > 10_000) return Promise.race([pending, sleep(1000, snapshot, { ref: false })]).catch(() => snapshot);
    return snapshot;
  }

  // After an End the next caller waits for a fresh read: the snapshot goes, and a read already in flight
  // (which may still list the ended session) is neither applied nor handed out.
  return { read, refresh, cached, reset: () => { snapshot = undefined; pending = undefined; applied = started; } };
}

export function localSessions({
  root, codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'),
  claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  agyHome = join(homedir(), '.gemini', 'antigravity-cli'),
  discovery = process.env.AGENT_SESSIONS_CODEX_DISCOVERY,
  codexSocketDir = '/tmp/codex-daemon-' + uid(),
  home = homedir(),
  claudeConfig = process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json'),
  claudeBin = process.env.AGENT_SESSIONS_CLAUDE || join(homedir(), '.local/bin/claude'),
  kimiHome = join(homedir(), '.kimi-code'),
  kimiBin = process.env.AGENT_SESSIONS_KIMI || join(homedir(), '.kimi-code/bin/kimi'),
} = {}) {
  const sources = new Map([
    ['codex', sessionSource(() => loadCodex(codexHome, discovery, codexSocketDir, root))],
    ['claude', sessionSource(() => loadClaude(claudeHome, root, claudeBin))],
    ['opencode', sessionSource(() => loadOpenCode(root))],
    ['agy', sessionSource(() => loadAgy(agyHome))],
    ['kimi', sessionSource(() => loadKimi(kimiHome, root, kimiBin))],
  ]);
  return {
    list: async () => {
      const groups = await Promise.all(Array.from(sources.values(), source => source.cached()));
      return groups.flatMap(group => Array.from(group.values()));
    },
    async get(id, { fresh = false } = {}) {
      const source = sources.get(id.split(':')[0]);
      if (source) return (await (fresh ? source.read() : source.cached(id))).get(id);
    },
    forget: id => sources.get(id.split(':')[0])?.reset(),
    folders: path => path ? browseFolder(home, path) : { recent: recentFolders(home, claudeHome, claudeConfig), home: realpathSync(home) },
    // Returns the new session's ID, or null when the agent started it but the list does not show it yet.
    async start({ folder, text: prompt, agent = 'claude' }) {
      const prefix = agent === 'codex' ? await startCodex(codexHome, codexSocketDir, home, folder, prompt) :
        agent === 'kimi' ? await startKimi(kimiBin, kimiHome, home, root, folder, prompt) :
        'claude:' + await startClaude(claudeBin, home, folder, prompt);
      // The phone opens the session next, so it must be in the list first or that page reports it gone.
      for (let attempt = 0; attempt < 40; attempt++) {
        const found = [...(await sources.get(agent).refresh()).keys()].find(id => id.startsWith(prefix));
        if (found) {
          if (agent !== 'kimi') startedRegistry(root).update(found, { started: Date.now(), cwd: workFolder(home, folder) });
          return found;
        }
        await sleep(250);
      }
      return null;
    },
  };
}

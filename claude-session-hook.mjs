import { chmodSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { authorizedRelay, claudeProcess, claudeRelaySocket, messageId, operatorPrompt, processStart, readRelayKey, readSessionMessage, writeClaudeMessage } from './sessions.mjs';

const root = process.env.AGENT_SESSIONS_DIR || join(homedir(), '.local/state/agent-inbox-sessions');
const key = readRelayKey(root);
const peer = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
const token = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
if (!key || !peer || !/^[0-9a-f]{32}$/.test(token || '')) process.exit(0);

const { session_id: id, hook_event_name: event } = JSON.parse(readFileSync(0, 'utf8'));
const pid = /^(\d+)\.sock$/.exec(basename(peer))?.[1];
const start = pid && processStart(pid, claudeProcess);
const directory = statSync(root);
if (event !== 'SessionStart' || !messageId.test(id || '') || !start ||
    directory.uid !== process.getuid() || (directory.mode & 0o077)) process.exit(0);

const profile = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const recordPath = join(profile, 'sessions', pid + '.json');
const current = () => {
  try {
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    return processStart(pid, claudeProcess) === start && record.sessionId === id &&
      String(record.procStart) === start && record.messagingSocketPath === peer;
  } catch { return false; }
};

const socket = claudeRelaySocket(root, pid, start, id);
const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
  const json = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  if (req.method !== 'POST' || req.url !== '/sessions/claude:' + id) return json(404, { error: 'No matching Claude session.' });
  if (!authorizedRelay(req, key)) return json(403, { error: 'Inbox relay authorization failed.' });
  try {
    const message = await readSessionMessage(req);
    if (!current()) return json(409, { error: 'This Claude Code session is no longer open.' });
    await writeClaudeMessage(peer, token, operatorPrompt + message.text, message.id);
    return json(202, { submitted: true });
  } catch (error) {
    return json(error.status || 503, { error: error.status ? error.message : 'Claude Code did not confirm submission.' });
  }
});
server.on('error', error => {
  if (error.code !== 'EADDRINUSE') throw error;
  process.exit(0);
});
server.listen(socket, () => chmodSync(socket, 0o600));
const timer = setInterval(() => { if (!current()) server.close(); }, 3000);
server.once('close', () => clearInterval(timer));
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());

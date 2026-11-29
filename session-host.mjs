import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { authorizedRelay, messageId, readRelayKey, readSessionMessage, sessionPath } from './sessions.mjs';
import { localSessions } from './session-providers.mjs';
import { localSummaryModel, sessionSummaries } from './session-summaries.mjs';
import { claudeSuggester, readSuggestionRequest, replySuggestions } from './session-suggestions.mjs';

const labels = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', agy: 'Antigravity' };
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

function sessionView({ id, title, project, repo, state, startedAt, reply, replyAt, deliver, method }) {
  return {
    id, title, project, repo, state, startedAt, reply, replyAt,
    provider: labels[id.split(':')[0]], canSend: !!deliver, method,
  };
}

function replyRank({ reply, replyAt }) {
  if (!reply) return -1;
  return Number.isFinite(replyAt) && replyAt > 0 ? replyAt : 0;
}

export function createSessionHost({ providers, journal = ':memory:', relayKey, summarize, suggest }) {
  const db = new DatabaseSync(journal);
  db.exec(`CREATE TABLE IF NOT EXISTS sends (
    id TEXT PRIMARY KEY, session TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL,
    body TEXT, sent_at INTEGER
  )`);
  const columns = db.prepare('PRAGMA table_info(sends)').all().map(column => column.name);
  if (!columns.includes('body')) db.exec('ALTER TABLE sends ADD COLUMN body TEXT');
  if (!columns.includes('sent_at')) db.exec('ALTER TABLE sends ADD COLUMN sent_at INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS recent_sends ON sends(session, sent_at DESC) WHERE body IS NOT NULL');
  const find = db.prepare('SELECT session, digest, state FROM sends WHERE id = ?');
  const reserve = db.prepare("INSERT INTO sends (id, session, digest, state, body, sent_at) VALUES (?, ?, ?, 'uncertain', ?, ?)");
  const accept = db.prepare("UPDATE sends SET state = 'accepted' WHERE id = ?");
  const forget = db.prepare('DELETE FROM sends WHERE id = ?');
  const recent = db.prepare(`SELECT id, body AS text, sent_at AS at, state FROM sends
    WHERE session = ? AND body IS NOT NULL ORDER BY sent_at DESC, rowid DESC LIMIT 6`);
  const trim = db.prepare(`UPDATE sends SET body = NULL WHERE id IN (
    SELECT id FROM sends WHERE session = ? AND body IS NOT NULL ORDER BY sent_at DESC, rowid DESC LIMIT -1 OFFSET 6
  )`);
  const summaries = sessionSummaries(db, summarize);
  const suggestions = replySuggestions(db, suggest);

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
      // The inbox asks only while a chat is open and its Suggested replies setting is on.
      if (req.method === 'POST' && path === '/suggestions') {
        return json(200, suggestions.read(await readSuggestionRequest(req)));
      }
      if (!sid || !['GET', 'POST'].includes(req.method)) fail(404, 'Session route not found.');
      if (req.method === 'GET') {
        const session = await providers.get(sid);
        if (!session) fail(404, 'This session is no longer open.');
        const id = url.searchParams.get('receipt');
        const receipt = messageId.test(id || '') ? find.get(id) : null;
        const replies = session.replyHistory?.length ? session.replyHistory : session.reply ? [session] : [];
        const conversation = [
          ...recent.all(sid).reverse(),
          ...replies.toReversed().map(({ reply, replyAt }) => ({
            id: createHash('sha256').update(reply + '\0' + replyAt).digest('base64url'), text: reply, at: replyAt,
          })),
        ].sort((a, b) => (a.at || 0) - (b.at || 0));
        return json(200, {
          session: { ...sessionView(session), ...summaries.read(session), request: session.request, topic: session.topic, conversation },
          receipt: receipt?.session === sid ? receipt.state : undefined,
        });
      }

      const { id, text } = await readSessionMessage(req);
      const digest = createHash('sha256').update(text).digest('hex');
      const session = await providers.get(sid, { fresh: true });
      if (session?.method === 'hook' && !authorizedRelay(req, relayKey)) fail(403, 'Inbox relay authorization failed.');
      const previous = find.get(id);
      if (previous) {
        if (sid !== previous.session || digest !== previous.digest) fail(409, 'This message ID is already in use.');
        return json(200, { receipt: previous.state });
      }
      if (!session?.deliver) fail(409, 'This session cannot receive messages right now.');
      reserve.run(id, sid, digest, text, Date.now());
      let receipt = 'uncertain';
      try {
        await session.deliver(text, id);
        accept.run(id);
        receipt = 'accepted';
      } catch (error) {
        if (error?.rejected) {
          forget.run(id);
          fail(409, error.message);
        }
      }
      trim.run(sid);
      return json(receipt === 'accepted' ? 201 : 202, { receipt });
    } catch (error) {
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
    providers: localSessions({ root }), journal: join(root, 'delivery.sqlite'), relayKey: readRelayKey(root),
    summarize: localSummaryModel(process.env.AGENT_SESSIONS_SUMMARY_MODEL),
    suggest: claudeSuggester(),
  });
  bridge.listen(socket, () => {
    chmodSync(socket, 0o600);
    console.log('Agent Inbox session bridge listening on its private Unix socket.');
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => bridge.close());
}

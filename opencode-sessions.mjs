import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

export default {
  id: 'agent-inbox-sessions',
  async tui(api) {
    const root = process.env.AGENT_SESSIONS_DIR || join(homedir(), '.local/state/agent-inbox-sessions');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const directory = statSync(root);
    if (directory.uid !== process.getuid() || (directory.mode & 0o077)) {
      throw new Error('Agent Inbox needs a private session socket directory.');
    }
    const socket = join(root, 'opencode-' + process.pid + '-' + randomBytes(4).toString('hex') + '.sock');

    function current() {
      if (api.route.current.name !== 'session') return undefined;
      const id = api.route.current.params.sessionID;
      const session = api.state.session.get(id);
      if (!session || session.parentID) return undefined;
      const activity = { reply: '', earlierReplies: [], replyHistory: [] };
      const messages = api.state.session.messages(id);
      const visibleParts = message => api.state.part(message.id).filter(part => part.type === 'text' && !part.ignored && !part.synthetic);
      for (const message of [...messages].reverse()) {
        const field = message.role === 'user' ? 'request' : message.summary ? 'summary' : 'reply';
        if (activity[field] && (field !== 'reply' || activity.replyHistory.length === 6)) continue;
        const parts = visibleParts(message);
        const content = parts.map(part => part.text).join('\n').trim();
        if (!content) continue;
        if (field === 'reply') {
          const reply = content.slice(0, 6000);
          if (activity.replyHistory.some(entry => entry.reply === reply)) continue;
          const time = parts.findLast(part => part.text?.trim())?.time;
          const replyAt = time?.end ?? time?.start ?? message.time?.completed ?? message.time?.created;
          activity.replyHistory.push({ reply, replyAt });
          if (!activity.reply) Object.assign(activity, { reply, replyAt });
          else if (activity.earlierReplies.length < 2) activity.earlierReplies.push(reply.slice(0, 950));
        } else activity[field] = content.slice(0, 600);
        if (activity.replyHistory.length === 6 && activity.request && activity.summary) break;
      }
      const waiting = api.state.session.permission(id).length || api.state.session.question(id).length;
      const cwd = session.directory || api.state.path.directory;
      const first = messages.find(message => message.role === 'user');
      const topic = first && visibleParts(first).map(part => part.text).join('\n').trim().slice(0, 600);
      return {
        id, title: session.title, project: basename(cwd), cwd, startedAt: session.time?.created, topic,
        state: waiting ? 'waiting' : api.state.session.status(id)?.type || 'idle', ...activity,
      };
    }

    const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
      const json = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      try {
        const session = current();
        if (req.method === 'GET' && req.url === '/sessions') return json(200, { sessions: session ? [session] : [] });
        if (req.method !== 'POST' || !session || req.url !== '/sessions/opencode:' + session.id) {
          return json(409, { error: 'That OpenCode session is no longer selected in its terminal.' });
        }
        let raw = '';
        for await (const chunk of req) {
          raw += chunk.toString();
          if (raw.length > 25_000) return json(413, { error: 'Message is too large.' });
        }
        const { text } = JSON.parse(raw);
        if (typeof text !== 'string' || !text.trim() || text.length > 4000 || text.includes('\0')) {
          return json(400, { error: 'Enter a message between 1 and 4000 characters.' });
        }
        if (current()?.id !== session.id) return json(409, { error: 'That OpenCode session is no longer selected.' });
        await api.client.session.promptAsync({
          sessionID: session.id,
          directory: api.state.path.directory,
          parts: [{ type: 'text', text }],
        }, { throwOnError: true, signal: AbortSignal.timeout(2400) });
        return json(201, { accepted: true });
      } catch {
        return json(503, { error: 'OpenCode did not confirm the message.' });
      }
    });
    api.lifecycle.onDispose(() => new Promise(resolve => server.close(resolve)));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, () => { chmodSync(socket, 0o600); resolve(); });
    });
  },
};

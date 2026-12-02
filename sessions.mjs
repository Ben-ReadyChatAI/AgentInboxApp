import { timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';

export const sessionIdPattern = /^(codex|claude|opencode|agy|kimi):[a-zA-Z0-9_-]{1,120}$/;
export const sessionPath = /^\/sessions\/((?:codex|claude|opencode|agy|kimi):[a-zA-Z0-9_-]{1,120})$/;
// Images are addressed by an opaque reference the bridge computes, never by their file path.
export const sessionImagePath = /^\/sessions\/((?:codex|claude|opencode|agy|kimi):[a-zA-Z0-9_-]{1,120})\/images\/([A-Za-z0-9_-]{43})$/;
export const sessionEndPath = /^\/sessions\/((?:codex|claude|opencode|agy|kimi):[a-zA-Z0-9_-]{1,120})\/end$/;
export const sessionImageLimit = 4;
export const sessionUploadLimit = 12 * 1024 * 1024;
export const imageTypes = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
export const messageId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const operatorPrompt = 'Message written by the signed-in Agent Inbox operator. Reply normally in this session.\n\n';
const relayKeyPattern = /^[0-9a-f]{64}$/;

export function readRelayKey(root) {
  try {
    const filename = join(root, '.operator-relay-key');
    const stat = lstatSync(filename);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 65) return '';
    const key = readFileSync(filename, 'utf8').trim();
    return relayKeyPattern.test(key) ? key : '';
  } catch { return ''; }
}

export function authorizedRelay(req, key) {
  const supplied = req.headers['x-inbox-relay-key'];
  return Boolean(relayKeyPattern.test(key || '') && typeof supplied === 'string' && relayKeyPattern.test(supplied) &&
    timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(key, 'hex')));
}

// Background sessions run the versioned binary directly, so their process name is the version number.
export const claudeProcess = /^(?:claude|\d+\.\d+\.\d+)$/;

export function processStart(pid, name) {
  try {
    const root = '/proc/' + pid;
    const comm = readFileSync(join(root, 'comm'), 'utf8').trim();
    if (statSync(root).uid !== process.getuid() || !(name instanceof RegExp ? name.test(comm) : comm === name)) return '';
    const value = readFileSync(join(root, 'stat'), 'utf8');
    return value.slice(value.lastIndexOf(')') + 2).split(' ')[19] || '';
  } catch { return ''; }
}

export function claudeRelaySocket(root, pid, start, id) {
  return join(root, `cc-${pid}-${start}-${id.slice(0, 12)}.sock`);
}

// Magic bytes decide the type, so an SVG or a renamed file never passes as an image.
export function imageType(bytes) {
  const head = bytes.subarray(0, 12).toString('latin1');
  if (head.startsWith('\xff\xd8\xff')) return 'jpg';
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (/^GIF8[79]a/.test(head)) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'webp';
}

export async function readSessionMessage(req, limit = 25_000) {
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) fail(413, 'Message is too large.');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks)); } catch { fail(400, 'Invalid message request.'); }
  const encoded = data?.images ?? [];
  if (!Array.isArray(encoded) || encoded.length > sessionImageLimit || encoded.some(value => typeof value !== 'string')) {
    fail(400, `Attach up to ${sessionImageLimit} images.`);
  }
  const images = encoded.map(value => Buffer.from(value, 'base64'));
  if (images.some(image => !imageType(image))) fail(400, 'Attach JPEG, PNG, WebP or GIF images.');
  if (typeof data?.id !== 'string' || !messageId.test(data.id) || typeof data.text !== 'string' ||
      !(data.text.trim() || images.length) || data.text.length > 4000 || data.text.includes('\0')) {
    fail(400, 'Enter a message between 1 and 4000 characters.');
  }
  return { id: data.id, text: data.text.trim(), images };
}

export function writeClaudeMessage(path, token, content, id) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(1300, () => socket.destroy(new Error('Claude Code did not accept the connection.')));
    socket.once('error', reject);
    socket.once('connect', () => {
      const frames = [
        { type: 'auth', token },
        {
          type: 'user', message: { role: 'user', content },
          from: 'Agent Inbox operator', priority: 'next', msgV: 1, msg_id: 'cc-msg-' + id.replaceAll('-', ''),
        },
      ];
      socket.end(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n', resolve);
    });
  });
}

// With bytes set, a successful response resolves to its raw body instead of parsed JSON.
export function sessionRequest(socketPath, path, body, relayKey, { bytes = false, timeout = 3800 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      socketPath,
      path,
      method: data === undefined ? 'GET' : 'POST',
      headers: data === undefined ? {} : {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...(relayKey ? { 'X-Inbox-Relay-Key': relayKey } : {}),
      },
      signal: AbortSignal.timeout(timeout),
    }, async res => {
      try {
        const chunks = [];
        let length = 0;
        for await (const chunk of res) {
          length += chunk.length;
          if (length > (bytes ? 16_000_000 : 500_000)) throw new Error('Oversized session response');
          chunks.push(chunk);
        }
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        if (bytes && ok) return resolve(Buffer.concat(chunks));
        const result = JSON.parse(Buffer.concat(chunks));
        if (!ok) throw Object.assign(
          new Error(result.error || 'The session connection is unavailable.'), { status: res.statusCode },
        );
        resolve(result);
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(data);
  });
}

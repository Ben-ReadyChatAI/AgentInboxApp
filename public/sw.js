self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

const question = /^\/questions\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const channel = /^\/channels\/[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const session = /^\/sessions\/(?:codex|claude|opencode|agy):[a-zA-Z0-9_-]{1,120}$/;
const safePath = path => typeof path === 'string' && [question, channel, session].some(pattern => pattern.test(path)) ? path : '/';

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data?.json() || {}; } catch { /* An empty payload can still open the inbox. */ }
  const path = safePath(data.path);
  const title = typeof data.title === 'string' && data.title ? data.title.slice(0, 80) : 'Agent Inbox';
  event.waitUntil(self.registration.showNotification(title, {
    // Questions and messages stay generic on the lock screen; session pushes name the session on purpose.
    body: typeof data.body === 'string' && data.body ? data.body.slice(0, 300) :
      question.test(path) ? 'An agent is waiting for your answer.' : 'You have a new agent message.',
    icon: '/icons/inbox-192.png',
    tag: path,
    renotify: session.test(path),
    data: { path },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const destination = new URL(safePath(event.notification.data?.path), self.location.origin);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find(client => client.url === destination.href);
    if (open) await open.focus();
    else await self.clients.openWindow(destination.href);
  })());
});

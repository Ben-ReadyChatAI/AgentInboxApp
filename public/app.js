// iOS Safari only shows :active press states on pages that listen for touches.
document.addEventListener('touchstart', () => {}, { passive: true });

const installButton = document.querySelector('#install-app');
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
if (standalone) document.querySelector('#install-help')?.setAttribute('hidden', '');
if (installButton && !standalone) {
  let prompt;
  if (typeof navigator.install === 'function') installButton.hidden = false;
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    prompt = event;
    installButton.hidden = false;
  });
  installButton.addEventListener('click', async () => {
    installButton.disabled = true;
    try {
      if (typeof navigator.install === 'function') await navigator.install();
      else if (prompt) {
        const event = prompt;
        prompt = undefined;
        await event.prompt();
        await event.userChoice;
      }
    } catch {
      document.querySelector('#install-help').open = true;
    } finally {
      installButton.disabled = false;
      installButton.hidden = !prompt && typeof navigator.install !== 'function';
    }
  });
  window.addEventListener('appinstalled', () => { installButton.hidden = true; });
}

const queue = document.querySelector('[data-queue]');
if (queue) {
  const status = document.querySelector('#queue-status');
  const chat = queue.hasAttribute('data-chat');
  const replyScroll = () => queue.querySelector('[data-session-reply]');
  const latestMessage = reply => reply.querySelector('.thread > :last-child');
  const showLatest = reply => { reply.scrollTop = latestMessage(reply)?.offsetTop ?? 0; };
  if (chat) queue.scrollTop = queue.scrollHeight;
  if (replyScroll()) showLatest(replyScroll());
  let swipe;
  const holdingFocus = () => {
    if (swipe) return true;
    const focused = document.activeElement;
    const reply = replyScroll();
    return reply ? reply.contains(focused) && reply !== focused : queue.contains(focused) && queue !== focused;
  };
  function updateSession(next, reply) {
    const incoming = next.querySelector('[data-session-reply]');
    if (incoming && reply.innerHTML !== incoming.innerHTML) {
      const latest = latestMessage(reply);
      const previousTop = reply.scrollTop;
      const atLatest = reply.scrollHeight - previousTop - reply.clientHeight < 40 ||
        (latest && latest.offsetTop <= previousTop + 1);
      const changed = latest?.dataset.message !== latestMessage(incoming)?.dataset.message;
      reply.replaceChildren(...incoming.childNodes);
      if (atLatest && changed) showLatest(reply);
      else reply.scrollTop = previousTop;
    }
    for (const selector of ['[data-session-status]', '[data-session-details]']) {
      const current = queue.querySelector(selector);
      const updated = next.querySelector(selector);
      if (updated && current.innerHTML !== updated.innerHTML) current.replaceChildren(...updated.childNodes);
    }
  }
  // Other tabs keep a fresh copy of Sessions, so the tab opens instantly and the bridge stays warm.
  const sessionsTab = document.querySelector('.tabs a[href="/sessions"]');
  let preload;
  async function preloadSessions() {
    if (document.hidden || !sessionsTab || location.pathname === '/sessions') return;
    try {
      const response = await fetch('/sessions', {
        headers: { 'X-Inbox-Fragment': 'queue', 'If-None-Match': preload?.revision ?? '' },
        signal: AbortSignal.timeout?.(4500),
      });
      if (response.status === 200) {
        preload = { html: await response.text(), revision: response.headers.get('ETag') };
        // Fetch the provider logos now, so the instant switch does not show them popping in.
        for (const [, src] of preload.html.matchAll(/src="(\/icons\/session-[a-z]+\.png)"/g)) new Image().src = src;
      } else if (response.status !== 304) preload = undefined;
    } catch { preload = undefined; }
  }
  let timer;
  let busy = false;
  async function refresh() {
    if (busy) return;
    busy = true;
    clearTimeout(timer);
    const preloading = preloadSessions();
    if (!document.hidden && !holdingFocus()) {
      try {
        const url = location.href;
        const response = await fetch(url, {
          headers: { 'X-Inbox-Fragment': 'queue', 'If-None-Match': queue.dataset.revision },
          signal: AbortSignal.timeout?.(4500),
        });
        if (response.status === 200) {
          const next = new DOMParser().parseFromString(await response.text(), 'text/html');
          // A tab switch during the request makes this response belong to the previous tab.
          if (url === location.href && !holdingFocus()) {
            const reply = replyScroll();
            if (reply) updateSession(next, reply);
            else {
              const pinned = chat && queue.scrollHeight - queue.scrollTop - queue.clientHeight < 40;
              queue.replaceChildren(...next.body.childNodes);
              markDismissals();
              if (pinned) queue.scrollTop = queue.scrollHeight;
            }
            queue.dataset.revision = response.headers.get('ETag');
          }
        } else if (response.status !== 304) throw new Error(response.status);
        status.hidden = true;
      } catch (error) {
        status.hidden = false;
        status.textContent = error.message === '401' ? 'Sign in again to see new questions.' : 'Inbox could not refresh. Retrying…';
      }
    }
    await preloading;
    busy = false;
    timer = setTimeout(refresh, 5000);
  }
  timer = setTimeout(refresh, 5000);
  preloadSessions();
  // Hidden pages skip polls, so catch up the moment the page is shown again.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });

  // Swiping a pending row left dismisses it after an undo window. Keyed by form action so the
  // state survives the polled refresh replacing the rows. A null timer means the POST was sent.
  const dismissals = new Map();
  const rowFor = action => queue.querySelector(`.dismiss[action="${action}"]`)?.parentElement;
  let swiped = false;
  function markDismissals() {
    for (const [action, timer] of dismissals) {
      const row = rowFor(action);
      if (!row) continue;
      row.hidden = timer === null;
      row.classList.toggle('is-dismissing', !!timer);
      row.querySelector('.dismiss button').textContent = timer ? 'Undo' : 'Dismiss';
    }
  }
  async function sendDismissal(action, keepalive = false) {
    const form = rowFor(action)?.querySelector('.dismiss');
    dismissals.set(action, null);
    markDismissals();
    if (!form) return;
    const body = new URLSearchParams(new FormData(form));
    body.set('dismiss', '1');
    try {
      const response = await fetch(action, { method: 'POST', body, keepalive });
      if (!response.ok) throw new Error(response.status);
    } catch {
      dismissals.delete(action);
      const row = rowFor(action);
      if (row) row.hidden = false;
      status.hidden = false;
      status.textContent = 'The question could not be dismissed. Try again.';
    }
  }
  function restore(action) {
    clearTimeout(dismissals.get(action));
    dismissals.delete(action);
    const row = rowFor(action);
    row?.classList.remove('is-dismissing');
    if (row) row.querySelector('.dismiss button').textContent = 'Dismiss';
  }
  queue.addEventListener('pointerdown', event => {
    swiped = false;
    const row = event.pointerType === 'touch' && !swipe ? event.target.closest('.queue li') : null;
    const action = row?.querySelector(':scope > .dismiss')?.getAttribute('action');
    if (action && !dismissals.has(action)) swipe = { row, action, id: event.pointerId, x: event.clientX, y: event.clientY, dx: 0 };
  });
  queue.addEventListener('pointermove', event => {
    if (event.pointerId !== swipe?.id) return;
    const dx = Math.min(0, event.clientX - swipe.x);
    const dy = Math.abs(event.clientY - swipe.y);
    if (!swipe.active) {
      // Leave vertical and diagonal movement to the browser.
      if (dy > 10) swipe = undefined;
      if (!swipe || -dx < 12 || -dx < dy * 2) return;
      swipe.active = true;
      swipe.row.classList.add('is-dragging');
    }
    swipe.dx = dx;
    swipe.row.style.transform = `translateX(${dx}px)`;
  });
  const endSwipe = event => {
    if (event.pointerId !== swipe?.id) return;
    const { row, action, active, dx } = swipe;
    swipe = undefined;
    if (!active) return;
    swiped = true;
    row.classList.remove('is-dragging');
    row.style.transform = '';
    if (event.type === 'pointerup' && -dx > row.offsetWidth * 0.35) {
      dismissals.set(action, setTimeout(() => sendDismissal(action), 4000));
      markDismissals();
    }
  };
  queue.addEventListener('pointerup', endSwipe);
  queue.addEventListener('pointercancel', endSwipe);
  queue.addEventListener('click', event => {
    // Some browsers fire a click at the end of a swipe; it must not open the question.
    if (swiped) return event.preventDefault();
    const action = event.target.closest('.dismiss')?.getAttribute('action');
    if (!dismissals.get(action)) return;
    event.preventDefault();
    restore(action);
    // A focused button inside the list would pause the polled refresh.
    event.target.closest('button')?.blur();
  });
  // Leaving the page or the tab sends any dismissal still waiting out its undo window.
  function sendWaiting(keepalive) {
    for (const [action, timer] of dismissals) {
      if (timer) {
        clearTimeout(timer);
        sendDismissal(action, keepalive);
      }
    }
  }
  window.addEventListener('pagehide', () => sendWaiting(true));

  sessionsTab?.addEventListener('click', event => {
    if (!preload || location.pathname === '/sessions' || holdingFocus() ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const { html, revision } = preload;
    function show() {
      queue.replaceChildren(...new DOMParser().parseFromString(html, 'text/html').body.childNodes);
      queue.dataset.revision = revision;
      queue.setAttribute('aria-label', 'Session list');
      sessionsTab.parentElement.querySelector('[aria-current]')?.removeAttribute('aria-current');
      sessionsTab.setAttribute('aria-current', 'page');
      // Focus the section, not its heading: focus inside the list pauses the polled refresh.
      queue.tabIndex = -1;
      queue.focus({ preventScroll: true });
      scrollTo(0, 0);
    }
    try {
      sendWaiting(false);
      history.pushState(null, '', '/sessions');
      // Cross-fade the list while the tab selection glides across, as a full page change would.
      if (document.startViewTransition) document.startViewTransition(show).updateCallbackDone.catch(() => location.assign('/sessions'));
      else show();
    } catch {
      location.assign('/sessions');
    }
  });
  // Back and Forward over that switch simply load the page. A reload keeps the pushed entry
  // same-document, so the reloaded page needs this listener too.
  window.addEventListener('popstate', () => location.reload());
}

const sessionCompose = document.querySelector('[data-session-compose]');
if (sessionCompose) {
  const send = sessionCompose.querySelector('button[type="submit"]');
  sessionCompose.addEventListener('submit', () => {
    send.disabled = true;
    send.textContent = 'Sending…';
  });
  window.addEventListener('pageshow', () => {
    send.disabled = false;
    send.textContent = 'Send';
  });
}

const notifications = document.querySelector('#notifications');
const supportsWorker = 'serviceWorker' in navigator;
const worker = supportsWorker
  ? navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).catch(() => null)
  : Promise.resolve(null);

if (notifications) {
  const status = document.querySelector('#notification-status');
  const isAppleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isAppleMobile && !standalone) {
    status.textContent = 'Install Agent Inbox and open it from your Home Screen to enable notifications.';
  } else if (!supportsWorker || !('PushManager' in window) || !('Notification' in window)) {
    status.textContent = 'Notifications are unavailable in this browser.';
  } else {
    configureNotifications().catch(() => {
      status.textContent = 'Notifications could not start. Reload the app to try again.';
    });
  }

  async function configureNotifications() {
    const registration = await worker;
    if (!registration) throw new Error('Service worker registration failed.');
    const push = registration.pushManager;
    let subscription = await push.getSubscription();
    function showState() {
      notifications.hidden = false;
      notifications.textContent = subscription ? 'Disable notifications' : 'Enable notifications';
      status.textContent = subscription ? 'Notifications are on for this device.' : 'Notifications are off for this device.';
    }

    async function save(body) {
      const response = await fetch('/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Inbox-CSRF': notifications.dataset.csrf },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error('Could not update push subscription.');
    }

    showState();
    if (subscription) {
      try { await save(subscription); } catch { status.textContent = 'Could not sync notifications for this device.'; }
    }

    notifications.addEventListener('click', async () => {
      notifications.disabled = true;
      try {
        if (subscription) {
          await save({ remove: true, endpoint: subscription.endpoint });
          await subscription.unsubscribe();
          subscription = null;
        } else {
          if (await Notification.requestPermission() !== 'granted') {
            status.textContent = 'Allow notifications in your browser or phone settings, then try again.';
            return;
          }
          const encoded = notifications.dataset.key.replace(/-/g, '+').replace(/_/g, '/');
          const applicationServerKey = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
          const candidate = await push.subscribe({ userVisibleOnly: true, applicationServerKey });
          try {
            await save(candidate);
          } catch (error) {
            await candidate.unsubscribe().catch(() => {});
            throw error;
          }
          subscription = candidate;
        }
        showState();
      } catch {
        status.textContent = 'Could not update notifications. Try again.';
      } finally {
        notifications.disabled = false;
      }
    });
  }
}

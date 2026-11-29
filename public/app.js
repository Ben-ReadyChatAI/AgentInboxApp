// iOS Safari only shows :active press states on pages that listen for touches.
document.addEventListener('touchstart', () => {}, { passive: true });

// The server only knows UTC; show times the way the phone does.
function localize(root = document) {
  const now = new Date();
  const midnight = date => new Date(date).setHours(0, 0, 0, 0);
  for (const time of root.querySelectorAll('time[data-local]')) {
    const date = new Date(time.dateTime);
    if (Number.isNaN(date.getTime())) continue;
    const days = Math.round((midnight(now) - midnight(date)) / 86400000);
    const clock = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const year = date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' };
    time.textContent = days === 0 ? `Today ${clock}` : days === 1 ? `Yesterday ${clock}` :
      `${date.toLocaleDateString([], { month: 'short', day: 'numeric', ...year })}, ${clock}`;
  }
}
localize();

// Sending, starring or renaming on a detail page replaces the current history entry instead of adding
// one, so the edge swipe back leaves the conversation rather than stepping through each message sent.
document.addEventListener('submit', async event => {
  const form = event.target;
  if (event.defaultPrevented || form.dataset.native || form.method !== 'post' || !form.closest('main.detail')) return;
  event.preventDefault();
  try {
    const response = await fetch(form.action, { method: 'POST', body: new URLSearchParams(new FormData(form, event.submitter)) });
    if (response.ok && response.redirected) return location.replace(response.url);
  } catch { /* Fall through to an ordinary post, which shows any error page. */ }
  // Message IDs make a repeated send safe: the server recognises it and does not deliver it twice.
  form.dataset.native = '1';
  form.requestSubmit(event.submitter?.disabled ? null : event.submitter);
});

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

// Suggested replies: one tap sends the suggestion, as if typed and sent.
const suggestionRow = document.querySelector('[data-suggestions]');
const suggestionField = suggestionRow?.nextElementSibling?.querySelector('textarea');
if (suggestionRow && suggestionField) {
  const typing = () => { suggestionRow.hidden = suggestionField.value.trim() !== ''; };
  typing();
  suggestionField.addEventListener('input', typing);
  suggestionRow.addEventListener('click', event => {
    const chip = event.target.closest('.suggestion');
    if (!chip || chip.disabled) return;
    suggestionField.value = chip.textContent;
    for (const button of suggestionRow.querySelectorAll('.suggestion')) button.disabled = true;
    suggestionField.form.requestSubmit();
  });
}
// Polled pages carry the chips after the conversation. Replacing them only on change keeps them still.
function syncSuggestions(next) {
  const incoming = next.querySelector('[data-suggestions]');
  incoming?.remove();
  if (incoming && suggestionRow && suggestionRow.innerHTML !== incoming.innerHTML) suggestionRow.replaceChildren(...incoming.childNodes);
}

const queue = document.querySelector('[data-queue]');
if (queue) {
  const status = document.querySelector('#queue-status');
  const chat = queue.hasAttribute('data-chat');
  const replyScroll = () => queue.querySelector('[data-session-reply]');
  const latestMessage = reply => reply.querySelector('.thread > :last-child');
  const showLatest = reply => { reply.scrollTop = latestMessage(reply)?.offsetTop ?? 0; };
  // Suggestions live at the end of the conversation, under the latest reply, so they scroll with it
  // instead of covering it. Polled updates replace the thread, so the row is put back each time.
  const thread = replyScroll() || (chat ? queue : null);
  const keepSuggestions = () => { if (suggestionRow && thread && suggestionRow.parentElement !== thread) thread.append(suggestionRow); };
  keepSuggestions();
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
    suggestionRow?.remove();
    const incoming = next.querySelector('[data-session-reply]');
    if (incoming && reply.innerHTML !== incoming.innerHTML) {
      const latest = latestMessage(reply);
      const previousTop = reply.scrollTop;
      const atLatest = reply.scrollHeight - previousTop - reply.clientHeight < 40 ||
        (latest && latest.offsetTop <= previousTop + 1);
      const changed = latest?.dataset.message !== latestMessage(incoming)?.dataset.message;
      reply.replaceChildren(...incoming.childNodes);
      keepSuggestions();
      if (atLatest && changed) showLatest(reply);
      else reply.scrollTop = previousTop;
    }
    keepSuggestions();
    for (const selector of ['[data-session-status]', '[data-session-details]']) {
      const current = queue.querySelector(selector);
      const updated = next.querySelector(selector);
      if (updated && current.innerHTML !== updated.innerHTML) current.replaceChildren(...updated.childNodes);
    }
  }
  // Tabs keep fresh copies of each other, so switching is instant and never waits on the network.
  const tabs = [...document.querySelectorAll('.tabs a')];
  const here = () => location.pathname + location.search;
  const copies = new Map();
  async function preloadTabs() {
    if (document.hidden) return;
    await Promise.all(tabs.map(async tab => {
      const href = tab.getAttribute('href');
      if (href === here()) return;
      try {
        const response = await fetch(href, {
          headers: { 'X-Inbox-Fragment': 'queue', 'If-None-Match': copies.get(href)?.revision ?? '' },
          signal: AbortSignal.timeout?.(4500),
        });
        if (response.status === 200) {
          const html = await response.text();
          copies.set(href, { html, revision: response.headers.get('ETag'), at: Date.now() });
          // Fetch the provider logos now, so the switch does not show them popping in.
          for (const [, src] of html.matchAll(/src="(\/icons\/session-[a-z]+\.png)"/g)) new Image().src = src;
        } else if (response.status === 304 && copies.has(href)) copies.get(href).at = Date.now();
        else copies.delete(href);
      } catch { copies.delete(href); }
    }));
  }
  // As in Telegram, the top of the screen says "Updating…" while the list catches up and
  // "Connecting…" while the server cannot be reached. Background polls only show it when slow.
  const sync = document.querySelector('#sync');
  let syncShown = 0;
  function showSync(text) {
    if (!sync) return;
    sync.lastElementChild.textContent = text;
    if (sync.hidden) syncShown = Date.now();
    sync.hidden = false;
  }
  async function hideSync() {
    if (!sync || sync.hidden) return;
    // Long enough to read, so a fast update does not flicker.
    await new Promise(resolve => setTimeout(resolve, Math.max(0, 600 - (Date.now() - syncShown))));
    sync.hidden = true;
  }
  let timer;
  let busy = false;
  let again = false;
  async function refresh(visible = false) {
    if (busy) return void (again = true);
    busy = true;
    clearTimeout(timer);
    const preloading = preloadTabs();
    if (!document.hidden && !holdingFocus()) {
      const slow = visible ? showSync('Updating…') : setTimeout(() => showSync('Updating…'), 1000);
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
            syncSuggestions(next);
            const reply = replyScroll();
            if (reply) updateSession(next, reply);
            else {
              const pinned = chat && queue.scrollHeight - queue.scrollTop - queue.clientHeight < 40;
              queue.replaceChildren(...next.body.childNodes);
              keepSuggestions();
              localize(queue);
              markDismissals();
              if (pinned) queue.scrollTop = queue.scrollHeight;
            }
            queue.dataset.revision = response.headers.get('ETag');
          }
        } else if (response.status !== 304) throw new Error(response.status);
        status.hidden = true;
        clearTimeout(slow);
        hideSync();
      } catch (error) {
        clearTimeout(slow);
        if (error.message === '401' || !sync) {
          hideSync();
          status.hidden = false;
          status.textContent = error.message === '401' ? 'Sign in again to see new questions.' : 'Inbox could not refresh. Retrying…';
        } else showSync('Connecting…');
      }
    }
    await preloading;
    busy = false;
    timer = setTimeout(refresh, again ? 0 : 5000);
    again = false;
  }
  timer = setTimeout(refresh, 5000);
  preloadTabs();
  // Hidden pages skip polls, so catch up the moment the page is shown again.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(true); });
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(true); });
  addEventListener('offline', () => showSync('Connecting…'));
  addEventListener('online', () => refresh(true));

  // Pull down at the top of a tab to refresh, as in Mail. The page keeps its own rubber-band scroll;
  // the spinner follows the finger and arms past the threshold.
  const pull = document.querySelector('.pull');
  if (pull) {
    const threshold = 70;
    let from = null;
    let distance = 0;
    const rest = () => { pull.style.opacity = pull.style.transform = ''; };
    addEventListener('touchstart', event => {
      from = scrollY <= 0 && event.touches.length === 1 && !pull.classList.contains('is-refreshing') ? event.touches[0].clientY : null;
      distance = 0;
    }, { passive: true });
    addEventListener('touchmove', event => {
      if (from === null) return;
      distance = swipe || scrollY > 0 ? 0 : Math.max(0, event.touches[0].clientY - from);
      pull.style.opacity = Math.min(1, distance / threshold);
      pull.style.transform = `translateY(${Math.min(distance, threshold * 2) * 0.35}px) rotate(${distance * 3}deg)`;
    }, { passive: true });
    const release = async () => {
      if (from === null) return;
      from = null;
      if (distance < threshold) return rest();
      rest();
      pull.classList.add('is-refreshing');
      // Long enough to be seen, even when the answer comes back at once.
      const shown = new Promise(resolve => setTimeout(resolve, 500));
      while (busy) await new Promise(resolve => setTimeout(resolve, 50));
      await refresh();
      await shown;
      pull.classList.remove('is-refreshing');
    };
    addEventListener('touchend', release);
    addEventListener('touchcancel', () => { from = null; rest(); });
  }

  // Dismissing hides the row and offers Undo for a few seconds before anything is sent. Keyed by
  // form action so the state survives the polled refresh replacing the rows. A null timer means sent.
  const dismissals = new Map();
  const undo = document.querySelector('#undo-dismiss');
  const rowFor = action => queue.querySelector(`.dismiss[action="${action}"]`)?.parentElement;
  let swiped = false;
  function markDismissals() {
    let waiting = 0;
    for (const [action, timer] of dismissals) {
      if (timer) waiting++;
      const row = rowFor(action);
      if (row && !row.classList.contains('is-leaving')) row.hidden = true;
    }
    const count = queue.querySelector('.count');
    if (count && dismissals.size) count.textContent = queue.querySelectorAll('.queue li:not([hidden])').length || '';
    if (undo) {
      undo.hidden = !waiting;
      undo.firstElementChild.textContent = waiting > 1 ? `${waiting} questions dismissed` : 'Question dismissed';
    }
  }
  const settle = () => document.startViewTransition ? document.startViewTransition(markDismissals) : markDismissals();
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
      markDismissals();
      status.hidden = false;
      status.textContent = 'The question could not be dismissed. Try again.';
    }
  }
  // One shared window: each new dismissal restarts it for the ones still waiting.
  function dismiss(action) {
    for (const timer of dismissals.values()) clearTimeout(timer);
    dismissals.set(action, 1);
    for (const [key, timer] of dismissals) if (timer) dismissals.set(key, setTimeout(() => sendDismissal(key), 4000));
  }
  undo?.querySelector('button').addEventListener('click', () => {
    for (const [action, timer] of dismissals) {
      if (!timer) continue;
      clearTimeout(timer);
      dismissals.delete(action);
      const row = rowFor(action);
      if (row) row.hidden = false;
    }
    settle();
  });
  // The row's own Dismiss button takes the same path, so it gets the same Undo.
  queue.addEventListener('submit', event => {
    const action = event.target.matches('.queue .dismiss') && event.target.getAttribute('action');
    if (!action) return;
    event.preventDefault();
    dismiss(action);
    settle();
  });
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
    if (event.type !== 'pointerup' || -dx < row.offsetWidth * 0.35) return void (row.style.transform = '');
    // The row finishes its slide off the edge, then the list closes up.
    dismiss(action);
    row.classList.add('is-leaving');
    row.style.transform = 'translateX(-100%)';
    markDismissals();
    setTimeout(() => {
      row.classList.remove('is-leaving');
      row.style.transform = '';
      settle();
    }, 220);
  };
  queue.addEventListener('pointerup', endSwipe);
  queue.addEventListener('pointercancel', endSwipe);
  queue.addEventListener('click', event => {
    // Some browsers fire a click at the end of a swipe; it must not open the question.
    if (swiped) event.preventDefault();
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

  for (const tab of tabs) tab.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const href = tab.getAttribute('href');
    // As on iPhone, tapping the tab you are on returns to the top.
    if (href === here()) return void (event.preventDefault(), scrollTo({ top: 0, behavior: 'smooth' }));
    const copy = copies.get(href);
    // A missing or old copy means a normal page load, which is always current.
    if (!copy || Date.now() - copy.at > 12000 || holdingFocus()) return;
    event.preventDefault();
    try {
      sendWaiting(false);
      // Tabs are peers, so switching replaces the history entry instead of stacking one.
      history.replaceState(null, '', href);
      const name = tab.textContent.trim();
      queue.replaceChildren(...new DOMParser().parseFromString(copy.html, 'text/html').body.childNodes);
      queue.dataset.revision = copy.revision;
      queue.setAttribute('aria-label', name === 'Sessions' ? 'Session list' : name === 'Channels' ? 'Channel list' : 'Question list');
      tab.parentElement.querySelector('[aria-current]')?.removeAttribute('aria-current');
      tab.setAttribute('aria-current', 'page');
      document.querySelector('.masthead h1').textContent = name;
      document.title = name + ' · Agent Inbox';
      copies.delete(href);
      localize(queue);
      markDismissals();
      // Screen readers land on the new list. Focus inside the list would pause the polled refresh.
      queue.tabIndex = -1;
      queue.focus({ preventScroll: true });
      scrollTo(0, 0);
      // Confirm the copy is current straight away instead of waiting for the next poll.
      refresh();
    } catch {
      location.assign(href);
    }
  });
}

const sessionCompose = document.querySelector('[data-session-compose]');
if (sessionCompose) {
  const send = sessionCompose.querySelector('button[type="submit"]');
  const field = sessionCompose.querySelector('textarea');
  const attach = sessionCompose.querySelector('[data-attach]');
  const picker = sessionCompose.querySelector('[data-attach-input]');
  const list = sessionCompose.querySelector('[data-attachments]');
  const note = sessionCompose.querySelector('[data-attach-status]');
  const template = sessionCompose.querySelector('[data-attachment]');
  // Keep in step with sessionImageLimit and sessionUploadLimit on the server.
  const limit = 4;
  // Form encoding grows base64 by about 6%, so the raw data URLs must stay under 11 MB.
  const budget = 11 * 1024 * 1024;
  let pending = Promise.resolve();
  const say = text => { note.textContent = text; note.hidden = !text; };
  const sync = () => {
    list.hidden = !list.children.length;
    field.required = !list.children.length;
    attach.disabled = list.children.length >= limit;
  };
  // Phone photos are shrunk to at most 2048 px and re-encoded as JPEG, which also drops their metadata.
  async function shrink(file) {
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const scale = Math.min(1, 2048 / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(image.naturalWidth * scale);
      canvas.height = Math.round(image.naturalHeight * scale);
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
      if (!blob) throw new Error('Encoding failed');
      return blob;
    } finally { URL.revokeObjectURL(url); }
  }
  const dataUrl = blob => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  async function add(files) {
    say('');
    for (const file of files) {
      if (list.children.length >= limit) { say(`You can send up to ${limit} photos at a time.`); break; }
      try {
        const blob = await shrink(file);
        const item = template.content.firstElementChild.cloneNode(true);
        const preview = URL.createObjectURL(blob);
        item.querySelector('img').src = preview;
        item.querySelector('input').value = await dataUrl(blob);
        item.querySelector('.remove').addEventListener('click', () => {
          URL.revokeObjectURL(preview);
          item.remove();
          say('');
          sync();
          field.focus();
        });
        list.append(item);
        sync();
      } catch { say('That photo could not be read. Try another one.'); }
    }
  }
  // Photos are added one batch at a time, so the count limit holds and Send waits for them.
  const queueFiles = files => {
    const images = [...files].filter(file => file.type.startsWith('image/'));
    if (!images.length) return;
    send.disabled = true;
    pending = pending.then(() => add(images)).finally(() => { send.disabled = false; });
  };
  attach.hidden = false;
  attach.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    queueFiles(picker.files);
    picker.value = '';
  });
  field.addEventListener('paste', event => {
    const files = [...event.clipboardData?.files || []].filter(file => file.type.startsWith('image/'));
    if (!files.length) return;
    event.preventDefault();
    queueFiles(files);
  });
  sessionCompose.addEventListener('submit', event => {
    const size = [...list.querySelectorAll('input')].reduce((total, input) => total + input.value.length, field.value.length);
    if (size > budget) {
      event.preventDefault();
      return say('These photos are too large to send together. Remove one and try again.');
    }
    send.disabled = true;
  });
  window.addEventListener('pageshow', () => { send.disabled = false; });
}

// Tapping a session image opens it full size over the page; without script the link opens the image itself.
const lightbox = document.querySelector('[data-lightbox]');
if (lightbox?.showModal) {
  document.addEventListener('click', event => {
    const link = event.target.closest?.('a.session-image');
    if (!link) return;
    event.preventDefault();
    const image = lightbox.querySelector('img');
    image.src = link.href;
    image.alt = link.querySelector('img')?.alt || '';
    lightbox.showModal();
  });
  lightbox.addEventListener('click', event => { if (!event.target.closest('button')) lightbox.close(); });
}

// The Suggested replies switch saves at once. A failed save puts the switch back.
const suggestionSetting = document.querySelector('[data-suggestion-setting]');
if (suggestionSetting) {
  const toggle = suggestionSetting.querySelector('[switch]');
  toggle.addEventListener('change', async () => {
    const body = new URLSearchParams(new FormData(suggestionSetting));
    toggle.disabled = true;
    try {
      const response = await fetch(suggestionSetting.action, { method: 'POST', body });
      if (!response.ok) throw new Error(response.status);
    } catch {
      toggle.checked = !toggle.checked;
      suggestionSetting.querySelector('#suggestions-help').textContent = 'The setting could not be saved. Try again.';
    } finally {
      toggle.disabled = false;
    }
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

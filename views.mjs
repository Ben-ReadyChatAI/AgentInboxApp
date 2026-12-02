import MarkdownIt from 'markdown-it';
import { sessionNicknameLimit } from './store.mjs';

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = value => String(value).replace(/[&<>"']/g, char => entities[char]);
const date = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
// app.js rewrites these in the phone's own time zone; the UTC text is the fallback.
const localWhen = value => `<time datetime="${value}" data-local>${date.format(new Date(value))} UTC</time>`;
const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const relativeTime = new Intl.RelativeTimeFormat('en', { style: 'short' });
const csrfField = value => `<input type="hidden" name="csrf" value="${value}">`;
// A separate form, so the answer field's required attribute cannot block it.
const dismissForm = (item, csrf, attributes = '') => `<form class="dismiss" method="post" action="/questions/${item.id}">
  ${csrfField(csrf)}<button type="submit" name="dismiss" value="1"${attributes}>Dismiss</button>
</form>`;
const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true });
// Web links open outside the app, so tapping one never strands the installed app on another site.
const external = href => /^https?:\/\//i.test(href);
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  if (external(tokens[index].attrGet('href') || '')) {
    tokens[index].attrSet('target', '_blank');
    tokens[index].attrSet('rel', 'noopener noreferrer');
  }
  return renderer.renderToken(tokens, index, options);
};
// Plain text from agents and the operator: escaped, with bare web addresses made tappable.
function linkText(text) {
  let html = '';
  let last = 0;
  for (const match of markdown.linkify.match(text) || []) {
    if (!external(match.url)) continue;
    html += escape(text.slice(last, match.index)) +
      `<a href="${escape(match.url)}" target="_blank" rel="noopener noreferrer">${escape(match.text)}</a>`;
    last = match.lastIndex;
  }
  return html + escape(text.slice(last));
}
// Replies should never trigger an image request just by being opened.
markdown.renderer.rules.image = (tokens, index) => escape(tokens[index].content || 'Image');
for (const type of ['th_open', 'td_open']) {
  markdown.renderer.rules[type] = (tokens, index, options, _env, renderer) => {
    const token = tokens[index];
    const style = token.attrIndex('style');
    // The app's content security policy blocks inline styles.
    if (style >= 0) token.attrs[style] = ['class', token.attrGet('style').replace('text-align:', 'align-')];
    return renderer.renderToken(tokens, index, options);
  };
}

export function replyPreview(reply) {
  return markdown.parse(reply, {}).map(token => token.children
    ? token.children.map(child => child.type.endsWith('break') ? ' ' : child.content).join('')
    : token.content).join(' ').replace(/\s+/g, ' ').trim().slice(0, 360);
}

function age(stamp) {
  const time = new Date(stamp);
  if (!Number.isFinite(stamp) || stamp <= 0 || Number.isNaN(time.getTime())) return '';
  const minutes = Math.max(0, Math.floor((Date.now() - stamp) / 60000));
  const [unit, divisor] = minutes >= 1440 ? ['day', 1440] : minutes >= 60 ? ['hour', 60] : ['minute', 1];
  const label = minutes ? relativeTime.format(-Math.floor(minutes / divisor), unit) : 'Just now';
  return `<time datetime="${time.toISOString()}" title="${date.format(time)} UTC">${label}</time>`;
}

// Rows show a compact age, as Mail does: now, 5m, 3h, 2d, then the date.
function ago(value) {
  const time = new Date(value);
  if (Number.isNaN(time.getTime()) || time.getTime() <= 0) return '';
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000));
  const label = minutes < 1 ? 'now' : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` :
    minutes < 10080 ? `${Math.floor(minutes / 1440)}d` : day.format(time);
  return `<time datetime="${time.toISOString()}" title="${date.format(time)} UTC">${label}</time>`;
}

// Line icons drawn on a 24-unit grid, in the spirit of SF Symbols. Presentation attributes pass the CSP.
const icons = {
  pending: '<path d="M4 13.5V18a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4.5M4 13.5 6.2 6.3A2 2 0 0 1 8.1 5h7.8a2 2 0 0 1 1.9 1.3l2.2 7.2h-4.2a1 1 0 0 0-.9.6l-.6 1.3a1 1 0 0 1-.9.6h-2.8a1 1 0 0 1-.9-.6l-.6-1.3a1 1 0 0 0-.9-.6Z"/>',
  channels: '<path d="M14.5 9.5h3A2.5 2.5 0 0 1 20 12v3.5a2.5 2.5 0 0 1-2.5 2.5H17v2l-2.6-2h-2.9A2.5 2.5 0 0 1 9 15.5v-.3"/><path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h6A2.5 2.5 0 0 1 15 6.5v4a2.5 2.5 0 0 1-2.5 2.5H9.6L7 15v-2h-.5A2.5 2.5 0 0 1 4 10.5Z"/>',
  answered: '<circle cx="12" cy="12" r="8.25"/><path d="m8.5 12.3 2.4 2.4 4.6-5"/>',
  sessions: '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="m7.5 9.5 2.5 2.5-2.5 2.5m5 0h4"/>',
  back: '<path d="M14.5 5.5 8 12l6.5 6.5"/>',
  more: '<path d="M6 12h.01M12 12h.01M18 12h.01"/>',
  star: '<path d="m12 3.6 2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8Z"/>',
  send: '<path d="M12 19V5.5m-6 6 6-6 6 6"/>',
  photo: '<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.75"/><path d="m20.5 15.5-4.2-4.2a1 1 0 0 0-1.4 0L7 19"/>',
  close: '<path d="m7 7 10 10M17 7 7 17"/>',
  plus: '<path d="M12 5.5v13M5.5 12h13"/>',
};
const icon = (name, className = 'icon') => `<svg class="${className}" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
const emptyState = (name, text) => `<div class="empty-state">${icon(name, 'empty-icon')}<p class="empty">${text}</p></div>`;
const roundLink = (href, name, label, className = '') => `<a href="${href}" class="round glass${className}">${icon(name)}<span class="visually-hidden">${label}</span></a>`;
const backLink = (href, label) => roundLink(href, 'back', label, ' back');

export function page(title, content) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" media="(prefers-color-scheme: light)" content="#f2f2f7">
  <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#000000">
  <title>${escape(title)}</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/icons/inbox-180.png">
  <link rel="icon" href="/icons/inbox-192.png">
  <link rel="stylesheet" href="/app.css">
  <script src="/transitions.js"></script>
  <script defer src="/app.js"></script>
</head>
<body><div class="scroll-edge" aria-hidden="true"></div>${content}</body>
</html>`;
}

const install = `<div class="install">
  <button type="button" id="install-app" hidden>Install app</button>
  <details id="install-help">
    <summary>Install on your phone</summary>
    <div class="install-steps">
      <p><strong>iPhone</strong> In Safari, use Share → Add to Home Screen. If offered, turn on Open as Web App, then open Agent Inbox from its icon.</p>
      <p><strong>Android</strong> In Chrome, open the menu and choose Install app or Add to Home screen.</p>
    </div>
  </details>
</div>`;

export function login(next, error = '') {
  return page('Sign in · Agent Inbox', `<main class="sign-in">
    <img class="app-icon" src="/icons/inbox-180.png" alt="" width="80" height="80">
    <h1>Agent Inbox</h1>
    <form method="post" action="/login">
      <input type="hidden" name="next" value="${escape(next)}">
      <label for="key">Operator access key</label>
      <input id="key" type="password" name="key" autocomplete="current-password" required maxlength="128"
        ${error ? 'aria-invalid="true" aria-describedby="login-error" autofocus' : ''}>
      ${error ? `<p class="error" id="login-error">${escape(error)}</p>` : ''}
      <button type="submit" class="primary">Sign in</button>
    </form>
    ${install}
  </main>`);
}

export function queueFragment(view, items, csrf) {
  const pending = view === 'pending';
  return `<h2>${pending ? 'Waiting for your answer' : 'Recent answers'}${items.length ? ` <span class="count">${items.length}</span>` : ''}</h2>
  ${items.length ? `<ul class="queue">
    ${items.map(item => `<li><a href="/questions/${item.id}">
      <span class="row-head"><strong>${escape(item.agent)}</strong>${ago(item.answered_at || item.created_at)}</span>
      <span class="row-question" id="question-${item.id}">${escape(item.question.replace(/\s+/g, ' '))}</span>
      ${item.answer && item.answered_via !== 'dismissed' ? `<span class="meta preview row-answer">${escape(item.answer)}</span>` : ''}
      <span class="meta">${escape(item.run_id)}${item.answered_via === 'dismissed' ? ' · Dismissed' : ''}</span>
    </a>${pending ? dismissForm(item, csrf, ` aria-describedby="question-${item.id}"`) : ''}</li>`).join('')}
  </ul>` : pending ? emptyState('pending', 'There are no pending questions.') : emptyState('answered', 'There are no answered questions yet.')}`;
}

const tabTitles = { pending: 'Pending', channels: 'Channels', answered: 'Answered', sessions: 'Sessions' };

export function inbox(view, content, revision, showSessions = false) {
  const current = tab => tab === view ? ' aria-current="page"' : '';
  const tab = (href, name) => `<a href="${href}"${current(name)}>${icon(name)}<span>${tabTitles[name]}</span></a>`;
  return page(tabTitles[view] + ' · Agent Inbox', `<main class="tab-page">
    <div class="pull" aria-hidden="true"></div>
    <p class="sync" id="sync" role="status" hidden><span class="sync-spinner" aria-hidden="true"></span><span></span></p>
    <header class="masthead">
      <h1>${tabTitles[view]}</h1>
      <div class="nav-actions">
        ${view === 'sessions' ? roundLink('/sessions/new', 'plus', 'New session') : ''}
        ${roundLink('/settings', 'more', 'Settings')}
      </div>
    </header>
    <nav aria-label="Inbox" class="tabs glass">
      ${showSessions ? tab('/sessions', 'sessions') : ''}
      ${tab('/', 'pending')}
      ${tab('/?view=answered', 'answered')}
    </nav>
    <section data-queue data-revision="${escape(revision)}" aria-label="${view === 'sessions' ? 'Session list' : view === 'channels' ? 'Channel list' : 'Question list'}">
      ${content}
    </section>
    <p class="error toast glass" id="queue-status" role="status" hidden></p>
    <div class="undo toast glass" id="undo-dismiss" role="status" hidden><span></span><button type="button">Undo</button></div>
  </main>`);
}

export function settings(csrf, key, suggestionsOn = true) {
  return page('Settings · Agent Inbox', `<main class="detail">
    <header class="nav-bar">${backLink('/', 'Back to inbox')}<h1 class="channel-title">Settings</h1></header>
    <section class="settings" aria-labelledby="notification-heading">
      <h2 id="notification-heading">Notifications</h2>
      <div class="group">
        ${key ? `<button type="button" id="notifications" data-key="${escape(key)}" data-csrf="${csrf}" hidden>Enable notifications</button>
        <p id="notification-status" class="meta" role="status"></p>` :
          '<p class="meta">Push notifications are unavailable on this server address.</p>'}
      </div>
      <h2 id="chat-heading">Chats</h2>
      <form method="post" action="/settings" class="group" data-suggestion-setting aria-labelledby="chat-heading">
        ${csrfField(csrf)}<div class="choice">
          <input id="suggestions" type="checkbox" name="suggestions" value="on" switch${suggestionsOn ? ' checked' : ''}
            aria-describedby="suggestions-help">
          <label for="suggestions">Suggested replies</label>
        </div>
        <p class="meta" id="suggestions-help" role="status">Uses Claude Sonnet on your subscription to offer replies when you open a chat.</p>
      </form>
      <div class="group install-group">${install}</div>
      <form method="post" action="/logout" aria-label="Sign out" class="group sign-out">
        ${csrfField(csrf)}<button type="submit">Sign out</button>
      </form>
    </section>
  </main>`);
}

function sessionIcon(id) {
  const provider = id.split(':')[0];
  return `<img class="session-icon" src="/icons/session-${escape(provider)}.png" alt="" width="24" height="24">`;
}

function sessionIndicator(state) {
  return `<span class="session-indicator${state === 'Busy' ? ' is-busy' : ''}" aria-hidden="true"></span>`;
}

const working = item => ['Busy', 'Waiting'].includes(item.state);

function sessionRows(sessions) {
  return `<ul class="queue">
    ${sessions.map(item => {
      const location = item.repo || item.project;
      return `<li><a class="session-row" href="/sessions/${escape(item.id)}">
      ${sessionIcon(item.id)}
      <span class="row-head"><span class="row-question preview">${item.favorite ? icon('star', 'icon star') : ''}${escape(item.nickname || item.title)}</span>${working(item) ? '<time>now</time>' : item.reply ? ago(item.replyAt) : ''}${sessionIndicator(item.state)}</span>
      <span class="meta">${escape(item.provider)}${location ? ' · ' + escape(location) : ''} · ${escape(item.state)}${item.canSend ? '' : ' · Read only'}</span>
      <span class="meta preview">${escape(replyPreview(item.reply || '') || 'No visible reply yet')}</span>
    </a></li>`;
    }).join('')}
  </ul>`;
}

export function sessionList(sessions) {
  if (sessions === null) return `<h2>Open coding sessions</h2>${emptyState('sessions', 'The session connection is unavailable. The list will retry.')}`;
  if (!sessions.length) return `<h2>Open coding sessions</h2>${emptyState('sessions', 'Tap + to start a Claude Code session, or open Codex, Claude Code, OpenCode, or Antigravity on your computer.')}`;
  const favorites = sessions.filter(item => item.favorite);
  const others = sessions.filter(item => !item.favorite);
  return `${favorites.length ? `<h2>Favorites</h2>${sessionRows(favorites)}` : ''}
  ${others.length ? `<h2>Open coding sessions</h2>${sessionRows(others)}` : ''}`;
}

const unconfirmedDelivery = 'Delivery could not be confirmed. Check the session before sending again.';

// Fixed boxes keep the thread from jumping while images load or a poll replaces them.
function sessionImages(item, images, sent) {
  if (!images?.length) return '';
  return `<div class="message-images${sent ? ' is-sent' : ''}">${images.map(image => {
    const src = `/sessions/${escape(item.id)}/images/${escape(image.ref)}`;
    const alt = sent ? 'Photo you sent' : escape(image.path.split('/').at(-1));
    const [width, height] = sent ? [96, 96] : [288, 216];
    return `<a class="session-image" href="${src}"><img src="${src}" alt="${alt}" width="${width}" height="${height}" loading="lazy" decoding="async"></a>`;
  }).join('')}</div>`;
}

export function sessionReply(item) {
  const summary = item.summary ? escape(replyPreview(item.summary) || item.summary) :
    item.summaryStatus === 'preparing' ? 'Preparing summary…' :
      item.summaryStatus === 'unavailable' ? 'Summary temporarily unavailable.' : 'No summary yet.';
  const conversation = item.conversation || (item.reply ? [{ id: 'reply', text: item.reply, at: item.replyAt }] : []);
  const latestReply = conversation.findLast(message => !message.state);
  return `<details class="session-details">
      <summary><span class="visually-hidden">Summary and session details: </span><span class="session-status" data-session-status>
        ${sessionIcon(item.id)}
        <span>${escape(item.provider)} · ${escape(item.state)}${item.method === 'hook' ? ' · Inbox connected' : ''}</span>
        ${sessionIndicator(item.state)}
      </span></summary>
      <div data-session-details>
        <p>${summary}</p>
        <dl class="session-facts">
          <div><dt>${item.repo ? 'Repository' : 'Folder'}</dt><dd>${escape(item.repo || item.project || 'Unknown')}</dd></div>
          <div><dt>Session age</dt><dd>${age(item.startedAt) || 'Unknown'}</dd></div>
          <div><dt>Last reply</dt><dd>${item.reply ? age(item.replyAt) || 'Time unavailable' : 'No reply yet'}</dd></div>
        </dl>
      </div>
    </details>
    <h2 id="session-conversation">Recent conversation</h2>
    <div class="chat-scroll session-thread" data-session-reply tabindex="0" role="region" aria-labelledby="session-conversation">
      ${conversation.length ? `<ol class="thread">
        ${conversation.map(message => `<li class="message${message.state ? ' from-you' : ''}" data-message="${escape(message.id)}">
          <p class="meta"><strong>${message.state ? 'You' : escape(item.provider)}</strong><span>${[
            message === latestReply ? 'Latest reply' : '', age(message.at), message.state === 'accepted' ? 'Submitted' : '',
          ].filter(Boolean).join(' · ')}</span></p>
          ${message.state ? `${sessionImages(item, message.images, true)}${message.text ? `<p class="message-text">${linkText(message.text)}</p>` : ''}${message.state === 'uncertain' ? `<p class="meta">${unconfirmedDelivery}</p>` : ''}` :
            `<div class="markdown">${markdown.render(message.text)}</div>${sessionImages(item, message.images)}`}
        </li>`).join('')}
      </ol>` : '<p class="empty">No visible reply yet.</p>'}
    </div>`;
}

export function sessionDetail(item, content, revision, csrf, id, { receipt, error, draft, renameError, nicknameDraft, suggestions = '', endError } = {}) {
  const title = item.nickname || item.title;
  const path = `/sessions/${escape(item.id)}`;
  return page(title + ' · Agent Inbox', `<main class="detail">
    <header class="nav-bar session-heading">
      ${backLink('/sessions', 'Back to sessions')}
      <h1 class="channel-title">${escape(title)}</h1>
      <div class="nav-actions">
      <form method="post" action="${path}">
        ${csrfField(csrf)}<input type="hidden" name="favorite" value="${item.favorite ? '0' : '1'}">
        <button type="submit" class="round glass favorite"${item.favorite ? ' aria-pressed="true"' : ' aria-pressed="false"'}>${icon('star')}<span class="visually-hidden">Favorite</span></button>
      </form>
      <details class="session-rename"${renameError ? ' open' : ''}>
        <summary id="rename-session" class="round glass">${icon('more')}<span class="visually-hidden">${item.canEnd ? 'Rename or end session' : 'Rename'}</span></summary>
        <form method="post" action="${path}" aria-labelledby="rename-session" class="glass">
          ${csrfField(csrf)}<label for="session-nickname">Session nickname</label>
          <input type="text" id="session-nickname" name="nickname" maxlength="${sessionNicknameLimit}"
            enterkeyhint="done" value="${escape(nicknameDraft ?? item.nickname ?? '')}"
            aria-describedby="nickname-help${renameError ? ' nickname-error' : ''}"${renameError ? ' aria-invalid="true" autofocus' : ''}>
          ${renameError ? `<p class="error" id="nickname-error">${escape(renameError)}</p>` : ''}
          <p class="meta" id="nickname-help">Leave blank to use the original session name.</p>
          <button type="submit" class="primary">Save nickname</button>
          ${item.canEnd ? `<button type="submit" name="end" value="1" class="end-session" aria-describedby="end-help">End session</button>
          <p class="meta" id="end-help">Stops this background session. Its conversation is kept.</p>` : ''}
        </form>
      </details>
      </div>
    </header>
    <article data-queue data-revision="${escape(revision)}" aria-label="Session conversation">${content}</article>
    <p class="error toast glass" id="queue-status" role="status" hidden></p>
    ${receipt ? `<p class="meta compose" role="status">${receipt === 'accepted' ? 'Submitted to the session.' : unconfirmedDelivery}</p>` : ''}
    ${error ? `<p class="error compose" id="session-error" role="alert">${escape(error)}</p>` : ''}
    ${endError ? `<p class="error compose" role="alert">${escape(endError)}</p>` : ''}
    <dialog class="lightbox" data-lightbox aria-label="Image">
      <form method="dialog"><button class="round glass">${icon('close')}<span class="visually-hidden">Close</span></button></form>
      <img alt="">
    </dialog>
    ${item.canSend ? suggestions : ''}
    ${item.canSend ? `<form class="compose glass" data-session-compose method="post" action="${path}">
      ${csrfField(csrf)}<input type="hidden" name="id" value="${escape(id)}">
      <label for="session-message" class="visually-hidden">Message this session</label>
      ${item.method === 'peer' ? '<p class="meta">Claude Code may hold messages for approval.</p>' : ''}
      <p class="meta" data-attach-status role="status" hidden></p>
      <ul class="attachments" data-attachments aria-label="Photos to send" hidden></ul>
      <template data-attachment><li><img alt="Photo to send" width="64" height="64"><input type="hidden" name="image">
        <button type="button" class="remove">${icon('close')}<span class="visually-hidden">Remove photo</span></button></li></template>
      <button type="button" class="attach" data-attach hidden>${icon('photo')}<span class="visually-hidden">Attach photos</span></button>
      <input type="file" accept="image/*" multiple class="visually-hidden" tabindex="-1" aria-hidden="true" data-attach-input>
      <textarea id="session-message" name="text" rows="1" required maxlength="4000" placeholder="Message"
        ${error ? 'aria-describedby="session-error"' : ''}>${escape(draft || '')}</textarea>
      <button type="submit" class="primary send">${icon('send')}<span class="visually-hidden">Send</span></button>
    </form>` : item.provider === 'Kimi' ?
      '<p class="meta compose">Only Kimi sessions started from the inbox take messages here. Continue this one in Kimi on the computer.</p>' :
      item.provider === 'Antigravity' ?
      '<p class="meta compose">Reply through <a href="https://antigravity.google.com/">Antigravity Remote Control</a>.</p>' :
      '<p class="meta compose">This session is read only until its connection supports replies.</p>'}
  </main>`);
}

const folderName = path => path.split('/').filter(Boolean).at(-1) || path;
const homePath = (path, home) => home && (path === home || path.startsWith(home + '/')) ? '~' + path.slice(home.length) : path;
const browseHref = path => '/sessions/new?path=' + encodeURIComponent(path);

// Starting a session: pick a folder (recent ones first, or browse), then write the first message.
// Kimi's prompt mode approves every action itself, so the choice says so.
const agents = { claude: ['Claude Code'], codex: ['Codex'], kimi: ['Kimi', 'Runs every step without asking first'] };

export function newSession(csrf, { recent = [], home = '', browse, selected, draft = '', error = '', agent = 'claude' } = {}) {
  const chosen = selected || browse?.path || recent[0]?.path;
  const option = (path, detail, index) => `<div class="choice">
      <input id="folder-${index}" type="radio" name="folder" value="${escape(path)}" required${path === chosen ? ' checked' : ''}>
      <label for="folder-${index}">${escape(folderName(path))}<span class="meta">${detail}</span></label>
    </div>`;
  const folders = browse ? `<fieldset><legend>Folder</legend>
      <div class="group">${option(browse.path, escape(homePath(browse.path, home)), 0)}</div>
    </fieldset>
    ${browse.parent || browse.folders.length ? `<h2>Open a folder inside</h2>
    <ul class="queue folder-browser">
      ${browse.parent ? `<li><a href="${escape(browseHref(browse.parent))}"><span class="row-head"><span>Up to ${escape(folderName(browse.parent))}</span></span></a></li>` : ''}
      ${browse.folders.map(name => `<li><a href="${escape(browseHref(browse.path + '/' + name))}"><span class="row-head"><span>${escape(name)}</span></span></a></li>`).join('')}
    </ul>` : ''}
    <p class="meta"><a href="/sessions/new">Show recent folders</a></p>` : `<fieldset><legend>Recent folders</legend>
      ${recent.length ? `<div class="group">${recent.map((folder, index) =>
        option(folder.path, `${escape(homePath(folder.path, home))} · ${age(folder.usedAt)}`, index)).join('')}</div>` :
        '<p class="meta">No sessions have run in a folder yet.</p>'}
    </fieldset>
    <p class="meta"><a href="${escape(browseHref(home || '/'))}">Browse for another folder</a></p>`;
  return page('New session · Agent Inbox', `<main class="detail">
    <header class="nav-bar">${backLink('/sessions', 'Back to sessions')}<h1 class="channel-title">New session</h1></header>
    <form class="answer-form new-session" method="post" action="/sessions/new" data-native="1">
      ${csrfField(csrf)}
      ${error ? `<p class="error" id="start-error" role="alert">${escape(error)}</p>` : ''}
      ${folders}
      <fieldset><legend>Agent</legend>
        <div class="group">${Object.entries(agents).map(([value, [label, note]]) => `<div class="choice">
          <input id="agent-${value}" type="radio" name="agent" value="${value}" required${value === agent ? ' checked' : ''}>
          <label for="agent-${value}"><img class="session-icon" src="/icons/session-${value}.png" alt="" width="24" height="24"><span>${label}${note ? `<span class="meta">${note}</span>` : ''}</span></label>
        </div>`).join('')}</div>
      </fieldset>
      <label for="first-message">First message</label>
      <div class="group">
        <textarea id="first-message" name="text" rows="4" required maxlength="4000"
          placeholder="What should it work on?"${error ? ' aria-describedby="start-error"' : ''}>${escape(draft)}</textarea>
      </div>
      <p class="meta">Starts the session in the background on your computer, with that agent's default settings. It keeps running after you close the inbox.</p>
      <button type="submit" class="primary">Start session</button>
    </form>
  </main>`);
}

// Tappable replies above the compose bar. An empty row stays in the page so polled refreshes can fill it.
export function suggestionChips(result) {
  const replies = Array.isArray(result?.suggestions) ? result.suggestions.filter(text => typeof text === 'string').slice(0, 3) : [];
  const chips = replies.length ? replies.map(text => `<button type="button" class="suggestion">${escape(text)}</button>`).join('') :
    result?.status === 'preparing' ? '<p class="meta">Thinking of replies…</p>' : '';
  return `<div class="suggestions" data-suggestions role="group" aria-label="Suggested replies">${chips}</div>`;
}

// Written questions that mention the marker get a checkbox that adds the prefix for the operator.
export const reusePrefix = 'Reuse: ';
export const offersReuse = item => !item.choices.length && item.question.includes('Reuse:');

export function questionDetail(item, csrf, error = '', draft = '', reuse = true) {
  const answered = item.status === 'answered';
  const reusable = offersReuse(item);
  const invalid = error && !answered ? ' aria-invalid="true" aria-describedby="answer-error"' : '';
  // The first paragraph is the question and the rest is the agent's instructions. An opening
  // line that ends in a colon ("Acme asks:") only introduces it, so the question is the next one.
  let [lead, ...rest] = item.question.split(/\n{2,}/);
  let intro = '';
  if (rest.length && /:\s*$/.test(lead)) [intro, lead, ...rest] = [lead, ...rest];
  return page('Question · Agent Inbox', `<main class="detail">
    <header class="nav-bar">
      ${backLink(answered ? '/?view=answered' : '/', 'Back to inbox')}
      <p class="channel-title">${escape(item.agent)}</p>
    </header>
    <article class="question-page">
      <p class="meta">${escape(item.run_id)} · ${localWhen(item.created_at)}</p>
      ${intro ? `<p class="meta">${escape(intro)}</p>` : ''}
      <h1 class="question">${linkText(lead)}</h1>
      ${rest.length ? `<p class="question-more">${linkText(rest.join('\n\n'))}</p>` : ''}
      ${error ? `<p class="error" id="answer-error" role="alert">${escape(error)}</p>` : ''}
      ${answered ? `<section class="answer">
        <h2>${item.answered_via === 'dismissed' ? 'Dismissed' : 'Answer saved'}</h2>
        <p class="reply">${linkText(item.answer)}</p>
        <p class="meta">${localWhen(item.answered_at)} · ${item.answered_via === 'telegram' ? 'Telegram' : 'Web'}</p>
      </section>` : `<form class="answer-form" method="post" action="/questions/${item.id}">
        ${csrfField(csrf)}
        ${item.choices.length ? `<fieldset><legend>Choose an answer</legend>
          <div class="group">${item.choices.map((choice, i) => `<div class="choice">
            <input id="choice-${i}" type="radio" name="answer" value="${escape(choice)}" required${invalid}
              ${draft === choice ? 'checked' : ''} ${invalid && i === 0 ? 'autofocus' : ''}>
            <label for="choice-${i}">${escape(choice)}</label>
          </div>`).join('')}</div>
        </fieldset>` : `<label for="answer">Your answer</label>
          <div class="group">
          <textarea id="answer" name="answer" rows="4" required maxlength="${2000 - (reusable ? reusePrefix.length : 0)}"${invalid}
            ${invalid ? 'autofocus' : ''}>${escape(draft || '')}</textarea>
          ${reusable ? `<div class="choice">
            <input id="reuse" type="checkbox" name="reuse" switch${reuse ? ' checked' : ''}>
            <label for="reuse">Reuse this answer on other applications</label>
          </div>` : ''}
          </div>`}
        <button type="submit" class="primary">Send answer</button>
      </form>
      ${dismissForm(item, csrf)}
      <p class="meta footnote">Dismissing tells the agent you’re busy and to use its best judgement.</p>`}
    </article>
  </main>`);
}

export function channelList(channels) {
  return `<h2>Agent channels</h2>
  ${channels.length ? `<ul class="queue">
    ${channels.map(item => `<li><a href="/channels/${escape(item.name)}">
      <span class="row-head"><strong>${escape(item.name)}</strong>${item.text ? ago(item.created_at) : ''}</span>
      ${item.text ? `<span class="meta preview">${item.sender === 'operator' ? 'You: ' : ''}${escape(item.text)}</span>` :
        '<span class="meta">No messages yet</span>'}
    </a></li>`).join('')}
  </ul>` : emptyState('channels', 'A channel appears when an agent registers.')}`;
}

// As in Messages, a time appears only where the conversation paused.
const pause = 15 * 60_000;

export function channelFragment(name, { messages, older }) {
  return `${older ? `<p class="older"><a href="/channels/${escape(name)}?before=${older}">Older messages</a></p>` : ''}
  ${messages.length ? `<ol class="thread">
    ${messages.map((item, i) => {
      const stamp = !i || new Date(item.created_at) - new Date(messages[i - 1].created_at) > pause;
      return `<li class="message ${item.sender === 'operator' ? 'from-you' : ''}">
      <p class="meta${stamp ? ' stamp' : ' visually-hidden'}"><strong>${item.sender === 'operator' ? 'You' : escape(name)}</strong><span>${localWhen(item.created_at)}</span></p>
      <p class="message-text">${linkText(item.text)}</p>
    </li>`;
    }).join('')}
  </ol>` : '<p class="empty">No messages yet.</p>'}`;
}

export function channelDetail(name, content, revision, csrf, messageId, { before, error, draft, suggestions = '' } = {}) {
  return page(name + ' · Agent Inbox', `<main class="detail">
    <header class="nav-bar">${backLink('/channels', 'Back to channels')}<h1 class="channel-title">${escape(name)}</h1></header>
    ${before ? `<p class="older"><a href="/channels/${escape(name)}">Latest messages</a></p>` : ''}
    <section class="chat-scroll" tabindex="0" aria-label="Conversation"
      ${before ? '' : `data-queue data-chat data-revision="${escape(revision)}"`}>${content}</section>
    <p class="error toast glass" id="queue-status" role="status" hidden></p>
    ${before ? '' : suggestions}
    ${before ? '' : `<form class="compose glass" method="post" action="/channels/${escape(name)}" id="latest">
      ${csrfField(csrf)}<input type="hidden" name="id" value="${messageId}">
      <label for="message" class="visually-hidden">Message ${escape(name)}</label>
      ${error ? `<p class="error" id="message-error" role="alert">${escape(error)}</p>` : ''}
      <textarea id="message" name="text" rows="1" required maxlength="4000" placeholder="Message"
        ${error ? 'aria-invalid="true" aria-describedby="message-error" autofocus' : ''}>${escape(draft || '')}</textarea>
      <button type="submit" class="primary send">${icon('send')}<span class="visually-hidden">Send</span></button>
    </form>`}
  </main>`);
}

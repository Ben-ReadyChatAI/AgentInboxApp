import MarkdownIt from 'markdown-it';
import { sessionNicknameLimit } from './store.mjs';

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = value => String(value).replace(/[&<>"']/g, char => entities[char]);
const date = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
const when = value => `<time datetime="${value}">${date.format(new Date(value))} UTC</time>`;
const relativeTime = new Intl.RelativeTimeFormat('en', { style: 'short' });
const csrfField = value => `<input type="hidden" name="csrf" value="${value}">`;
// A separate form, so the answer field's required attribute cannot block it.
const dismissForm = (item, csrf, attributes = '') => `<form class="dismiss" method="post" action="/questions/${item.id}">
  ${csrfField(csrf)}<button type="submit" name="dismiss" value="1"${attributes}>Dismiss</button>
</form>`;
const markdown = new MarkdownIt({ html: false, breaks: true });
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

function replyPreview(reply) {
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

export function page(title, content) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f5f6f8">
  <title>${escape(title)}</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/icons/inbox-180.png">
  <link rel="icon" href="/icons/inbox-192.png">
  <link rel="stylesheet" href="/app.css">
  <script defer src="/app.js"></script>
</head>
<body>${content}</body>
</html>`;
}

const install = `<div class="install">
  <button type="button" id="install-app" hidden>Install app</button>
  <details id="install-help">
    <summary>Install on your phone</summary>
    <p><strong>iPhone</strong> In Safari, use Share → Add to Home Screen. If offered, turn on Open as Web App, then open Agent Inbox from its icon.</p>
    <p><strong>Android</strong> In Chrome, open the menu and choose Install app or Add to Home screen.</p>
  </details>
</div>`;

export function login(next, error = '') {
  return page('Sign in · Agent Inbox', `<main class="sign-in">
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
      <span class="row-question" id="question-${item.id}">${escape(item.question)}</span>
      <span class="meta"><strong>${escape(item.agent)}</strong> · ${escape(item.run_id)} · ${when(item.answered_at || item.created_at)}${item.answered_via === 'dismissed' ? ' · Dismissed' : ''}</span>
    </a>${pending ? dismissForm(item, csrf, ` aria-describedby="question-${item.id}"`) : ''}</li>`).join('')}
  </ul>` : `<p class="empty">${pending ? 'There are no pending questions.' : 'There are no answered questions yet.'}</p>`}`;
}

export function inbox(view, content, revision, csrf, key, showSessions = false) {
  const current = tab => tab === view ? ' aria-current="page"' : '';
  return page('Agent Inbox', `<main>
    <header class="top">
      <h1>Agent Inbox</h1>
      <form method="post" action="/logout" aria-label="Sign out">
        ${csrfField(csrf)}<button type="submit">Sign out</button>
      </form>
    </header>
    <nav aria-label="Inbox" class="tabs${showSessions ? ' tabs-sessions' : ''}">
      <a href="/"${current('pending')}>Pending</a>
      <a href="/channels"${current('channels')}>Channels</a>
      <a href="/?view=answered"${current('answered')}>Answered</a>
      ${showSessions ? `<a href="/sessions"${current('sessions')}>Sessions</a>` : ''}
    </nav>
    <section data-queue data-revision="${escape(revision)}" aria-label="${view === 'sessions' ? 'Session list' : view === 'channels' ? 'Channel list' : 'Question list'}">
      ${content}
    </section>
    <p class="error" id="queue-status" role="status" hidden></p>
    <section class="settings" aria-labelledby="notification-heading">
      <h2 id="notification-heading">Notifications</h2>
      ${key ? `<button type="button" id="notifications" data-key="${escape(key)}" data-csrf="${csrf}" hidden>Enable notifications</button>
      <p id="notification-status" class="meta" role="status"></p>` :
        '<p class="meta">Push notifications are unavailable on this server address.</p>'}
      ${install}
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

export function sessionList(sessions) {
  return `<h2>Open coding sessions</h2>
  ${sessions === null ? '<p class="empty">The session connection is unavailable. The list will retry.</p>' :
    sessions.length ? `<ul class="queue">
    ${sessions.map(item => {
      const location = item.repo || item.project;
      const lastReply = item.reply && age(item.replyAt);
      return `<li><a class="session-row" href="/sessions/${escape(item.id)}">
      ${sessionIcon(item.id)}
      <span class="row-question preview">${escape(item.nickname || item.title)}</span>
      ${sessionIndicator(item.state)}
      <span class="meta">${escape(item.provider)}${location ? ' · ' + escape(location) : ''} · ${escape(item.state)}${lastReply ? ' · Reply ' + lastReply : ''}${item.canSend ? '' : ' · Read only'}</span>
      <span class="meta preview">${escape(replyPreview(item.reply || '') || 'No visible reply yet')}</span>
    </a></li>`;
    }).join('')}
  </ul>` : '<p class="empty">Open Codex, Claude Code, OpenCode, or Antigravity on your computer to see a session here.</p>'}`;
}

const unconfirmedDelivery = 'Delivery could not be confirmed. Check the session before sending again.';

export function sessionReply(item) {
  const summary = item.summary ? escape(replyPreview(item.summary) || item.summary) :
    item.summaryStatus === 'preparing' ? 'Preparing summary…' :
      item.summaryStatus === 'unavailable' ? 'Summary temporarily unavailable.' : 'No summary yet.';
  const conversation = item.conversation || (item.reply ? [{ id: 'reply', text: item.reply, at: item.replyAt }] : []);
  const latestReply = conversation.findLast(message => !message.state);
  return `<p class="meta session-status" data-session-status>
      ${sessionIcon(item.id)}
      <span>${escape(item.provider)} · ${escape(item.state)}${item.method === 'hook' ? ' · Inbox connected' : ''}</span>
      ${sessionIndicator(item.state)}
    </p>
    <h2 id="session-conversation">Recent conversation</h2>
    <div class="chat-scroll session-thread" data-session-reply tabindex="0" role="region" aria-labelledby="session-conversation">
      ${conversation.length ? `<ol class="thread">
        ${conversation.map(message => `<li class="message${message.state ? ' from-you' : ''}" data-message="${escape(message.id)}">
          <p class="meta"><strong>${message.state ? 'You' : escape(item.provider)}</strong>${message === latestReply ? ' · Latest reply' : ''}${age(message.at) ? ' · ' + age(message.at) : ''}${message.state === 'accepted' ? ' · Submitted' : ''}</p>
          ${message.state ? `<p class="message-text">${escape(message.text)}</p>${message.state === 'uncertain' ? `<p class="meta">${unconfirmedDelivery}</p>` : ''}` :
            `<div class="markdown">${markdown.render(message.text)}</div>`}
        </li>`).join('')}
      </ol>` : '<p class="empty">No visible reply yet.</p>'}
    </div>
    <details class="session-details">
      <summary>Summary and session details</summary>
      <div data-session-details>
        <p>${summary}</p>
        <dl class="session-facts">
          <div><dt>${item.repo ? 'Repository' : 'Folder'}</dt><dd>${escape(item.repo || item.project || 'Unknown')}</dd></div>
          <div><dt>Session age</dt><dd>${age(item.startedAt) || 'Unknown'}</dd></div>
          <div><dt>Last reply</dt><dd>${item.reply ? age(item.replyAt) || 'Time unavailable' : 'No reply yet'}</dd></div>
        </dl>
      </div>
    </details>`;
}

export function sessionDetail(item, content, revision, csrf, id, { receipt, error, draft, renameError, nicknameDraft } = {}) {
  const title = item.nickname || item.title;
  const path = `/sessions/${escape(item.id)}`;
  return page(title + ' · Agent Inbox', `<main>
    <header class="session-heading">
      <a href="/sessions" class="back">Back to sessions</a>
      <details class="session-rename"${renameError ? ' open' : ''}>
        <summary id="rename-session">Rename</summary>
        <form method="post" action="${path}" aria-labelledby="rename-session">
          ${csrfField(csrf)}<label for="session-nickname">Session nickname</label>
          <input type="text" id="session-nickname" name="nickname" maxlength="${sessionNicknameLimit}"
            enterkeyhint="done" value="${escape(nicknameDraft ?? item.nickname ?? '')}"
            aria-describedby="nickname-help${renameError ? ' nickname-error' : ''}"${renameError ? ' aria-invalid="true" autofocus' : ''}>
          ${renameError ? `<p class="error" id="nickname-error">${escape(renameError)}</p>` : ''}
          <p class="meta" id="nickname-help">Leave blank to use the original session name.</p>
          <button type="submit" class="primary">Save nickname</button>
        </form>
      </details>
    </header>
    <h1 class="channel-title">${escape(title)}</h1>
    <article data-queue data-revision="${escape(revision)}" aria-label="Session conversation">${content}</article>
    <p class="error" id="queue-status" role="status" hidden></p>
    ${receipt ? `<p class="meta compose" role="status">${receipt === 'accepted' ? 'Submitted to the session.' : unconfirmedDelivery}</p>` : ''}
    ${error ? `<p class="error compose" id="session-error" role="alert">${escape(error)}</p>` : ''}
    ${item.canSend ? `<form class="compose" data-session-compose method="post" action="${path}">
      ${csrfField(csrf)}<input type="hidden" name="id" value="${escape(id)}">
      <label for="session-message">Message this session</label>
      ${item.method === 'peer' ? '<p class="meta">Claude Code may hold messages for approval.</p>' : ''}
      <textarea id="session-message" name="text" rows="2" required maxlength="4000"
        ${error ? 'aria-describedby="session-error"' : ''}>${escape(draft || '')}</textarea>
      <button type="submit" class="primary">Send</button>
    </form>` : item.provider === 'Antigravity' ?
      '<p class="meta compose">Reply through <a href="https://antigravity.google.com/">Antigravity Remote Control</a>.</p>' :
      '<p class="meta compose">This session is read only until its connection supports replies.</p>'}
  </main>`);
}

// Written questions that mention the marker get a checkbox that adds the prefix for the operator.
export const reusePrefix = 'Reuse: ';
export const offersReuse = item => !item.choices.length && item.question.includes('Reuse:');

export function questionDetail(item, csrf, error = '', draft = '', reuse = true) {
  const answered = item.status === 'answered';
  const reusable = offersReuse(item);
  const invalid = error && !answered ? ' aria-invalid="true" aria-describedby="answer-error"' : '';
  return page('Question · Agent Inbox', `<main>
    <a href="${answered ? '/?view=answered' : '/'}" class="back">Back to inbox</a>
    <article>
      <p class="meta"><strong>${escape(item.agent)}</strong> · ${escape(item.run_id)} · ${when(item.created_at)}</p>
      <h1 class="question">${escape(item.question)}</h1>
      <p class="channel-link"><a href="/channels/${escape(item.agent)}">Open ${escape(item.agent)} channel</a></p>
      ${error ? `<p class="error" id="answer-error" role="alert">${escape(error)}</p>` : ''}
      ${answered ? `<section class="answer">
        <h2>${item.answered_via === 'dismissed' ? 'Dismissed' : 'Answer saved'}</h2>
        <p class="reply">${escape(item.answer)}</p>
        <p class="meta">${when(item.answered_at)} · ${item.answered_via === 'telegram' ? 'Telegram' : 'Web'}</p>
      </section>` : `<form method="post" action="/questions/${item.id}">
        ${csrfField(csrf)}
        ${item.choices.length ? `<fieldset><legend>Choose an answer</legend>
          ${item.choices.map((choice, i) => `<div class="choice">
            <input id="choice-${i}" type="radio" name="answer" value="${escape(choice)}" required${invalid}
              ${draft === choice ? 'checked' : ''} ${invalid && i === 0 ? 'autofocus' : ''}>
            <label for="choice-${i}">${escape(choice)}</label>
          </div>`).join('')}
        </fieldset>` : `<label for="answer">Your answer</label>
          <textarea id="answer" name="answer" rows="4" required maxlength="${2000 - (reusable ? reusePrefix.length : 0)}"${invalid}
            ${invalid ? 'autofocus' : ''}>${escape(draft || '')}</textarea>
          ${reusable ? `<div class="choice">
            <input id="reuse" type="checkbox" name="reuse"${reuse ? ' checked' : ''}>
            <label for="reuse">Reuse this answer on other applications</label>
          </div>` : ''}`}
        <button type="submit" class="primary">Send answer</button>
      </form>
      ${dismissForm(item, csrf)}`}
    </article>
  </main>`);
}

export function channelList(channels) {
  return `<h2>Agent channels</h2>
  ${channels.length ? `<ul class="queue">
    ${channels.map(item => `<li><a href="/channels/${escape(item.name)}">
      <span class="row-question">${escape(item.name)}</span>
      ${item.text ? `<span class="meta preview">${item.sender === 'operator' ? 'You · ' : ''}${escape(item.text)}</span>
      <span class="meta">${when(item.created_at)}</span>` : '<span class="meta">No messages yet</span>'}
    </a></li>`).join('')}
  </ul>` : '<p class="empty">A channel appears when an agent registers.</p>'}`;
}

export function channelFragment(name, { messages, older }) {
  return `${older ? `<p class="older"><a href="/channels/${escape(name)}?before=${older}">Older messages</a></p>` : ''}
  ${messages.length ? `<ol class="thread">
    ${messages.map(item => `<li class="message ${item.sender === 'operator' ? 'from-you' : ''}">
      <p class="meta"><strong>${item.sender === 'operator' ? 'You' : escape(name)}</strong> · ${when(item.created_at)}</p>
      <p class="message-text">${escape(item.text)}</p>
    </li>`).join('')}
  </ol>` : '<p class="empty">There are no messages in this channel yet.</p>'}`;
}

export function channelDetail(name, content, revision, csrf, messageId, { before, error, draft } = {}) {
  return page(name + ' · Agent Inbox', `<main>
    <a href="/channels" class="back">Back to channels</a>
    <h1 class="channel-title">${escape(name)}</h1>
    ${before ? `<p><a href="/channels/${escape(name)}">Latest messages</a></p>` : ''}
    <section class="chat-scroll" tabindex="0" aria-label="Conversation"
      ${before ? '' : `data-queue data-chat data-revision="${escape(revision)}"`}>${content}</section>
    <p class="error" id="queue-status" role="status" hidden></p>
    ${before ? '' : `<form class="compose" method="post" action="/channels/${escape(name)}" id="latest">
      ${csrfField(csrf)}<input type="hidden" name="id" value="${messageId}">
      <label for="message">Message ${escape(name)}</label>
      ${error ? `<p class="error" id="message-error" role="alert">${escape(error)}</p>` : ''}
      <textarea id="message" name="text" rows="3" required maxlength="4000"
        ${error ? 'aria-invalid="true" aria-describedby="message-error" autofocus' : ''}>${escape(draft || '')}</textarea>
      <button type="submit" class="primary">Send message</button>
    </form>`}
  </main>`);
}

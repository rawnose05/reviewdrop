// Feedback, to make ReviewDrop better: a short form (the account menu's "Send feedback")
// and a small pop-up that asks how it's going once ReviewDrop has been used for a bit.
// Stars open the form with them already chosen. What is sent, and where: lib/feedback.js.
import { h, icon, dialog, toast } from './ui.js';
import { feedbackPayload, sendFeedback, FeedbackError, FEEDBACK_MAX } from '../lib/feedback.js';
import { SITE } from '../lib/config.js';

const DAY = 86_400_000;
// chrome.storage.local `feedbackAsk`: { first, opens, used, asks, lastAsk, sent }
const KEY = 'feedbackAsk';
// The pop-up comes once ReviewDrop has had a proper try: files opened (2 reviews), 5
// minutes of use in all, and back on your files from a review. "Not now" brings it back 3
// weeks later, twice at most; never again once feedback was sent.
const OPENS = 2;
const USE = 5 * 60_000;
const AGAIN = 21 * DAY;
const ASKS = 2;
// use is counted in steps while a ReviewDrop screen is in front (not a tab behind others)
const TICK = 30_000;
const NAMES = ['Poor', 'Fair', 'Good', 'Very good', 'Excellent'];

const read = () => chrome.storage.local.get(KEY).then((r) => r[KEY] || {}, () => ({}));
const save = async (patch) => chrome.storage.local.set({ [KEY]: { ...(await read()), ...patch } }).catch(() => {});

// the live notes' session, from the service worker (lib/fbauth.js), like the review screen
async function liveToken(force) {
  const r = await chrome.runtime.sendMessage({ type: 'live:token', force });
  if (!r?.ok) throw new FeedbackError(r?.code || 'auth', r?.error || 'Sign in again to send feedback.');
  return r.token;
}
function version() {
  const m = chrome.runtime.getManifest();
  return `${m.version}${m.version_name ? ` ${m.version_name}` : ''}`;
}

// A review was opened: that counts toward asking.
export async function noteReviewOpened() {
  const s = await read();
  await save({ first: s.first || Date.now(), opens: (s.opens || 0) + 1 });
}

// Time with ReviewDrop in front, added up every 30 seconds until it reaches 5 minutes
// (nothing is written after that).
let ticking = null;
export function trackUse() {
  if (ticking) return;
  ticking = setInterval(async () => {
    if (document.hidden) return;
    const s = await read();
    if ((s.used || 0) >= USE) return clearInterval(ticking);
    await save({ used: (s.used || 0) + TICK });
  }, TICK);
}

// ------------------------------------------------------------------ stars
// Five stars as a radio group: arrows move, Space or a click picks. onPick(n) on a pick.
function stars(value, onPick, size = 26) {
  let cur = value || 0;
  const wrap = h('div', { class: 'fb-stars', role: 'radiogroup', 'aria-label': 'How is ReviewDrop working for you?' });
  const items = NAMES.map((name, i) =>
    h(
      'button',
      { type: 'button', class: 'fb-star', role: 'radio', 'aria-checked': 'false', 'aria-label': `${i + 1} of 5: ${name}`, title: name, onClick: () => set(i + 1, true) },
      icon('star', size),
      icon('starOn', size)
    )
  );
  function set(v, picked = false) {
    cur = v;
    items.forEach((b, i) => {
      b.classList.toggle('on', i < v);
      b.setAttribute('aria-checked', String(i + 1 === v));
      b.tabIndex = i + 1 === (v || 1) ? 0 : -1;
    });
    if (picked) onPick?.(v);
  }
  wrap.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const v = Math.min(5, Math.max(1, (cur || (step > 0 ? 0 : 6)) + step));
    set(v, true);
    items[v - 1].focus();
  });
  wrap.append(...items);
  set(cur);
  return { el: wrap, get value() { return cur; } };
}

// ------------------------------------------------------------------ the form
// where: 'menu' or 'ask' (the pop-up); rating: stars already chosen there.
export function openFeedback(app, { where = 'menu', rating = 0 } = {}) {
  dismissAsk();
  const account = app.account;
  const textId = `fb-text-${Date.now().toString(36)}`;
  const err = h('p', { class: 'inline-error hidden', role: 'alert' });
  const text = h('textarea', { class: 'input fb-text', id: textId, rows: 4, maxlength: FEEDBACK_MAX, placeholder: 'What worked, what got in the way, what you wish it did…' });
  const mail = h('input', { type: 'checkbox' });
  let sendBtn = null;
  const sync = () => sendBtn && (sendBtn.disabled = !(pick.value || text.value.trim()));
  const pick = stars(rating, () => {
    sync();
    if (where === 'ask') text.focus();
  });
  text.addEventListener('input', sync);
  const body = h(
    'div',
    { class: 'fb-form' },
    h('p', { class: 'pretty' }, 'Tell us how ReviewDrop is working for you. Every note is read, and it shapes what gets better next.'),
    pick.el,
    h('label', { class: 'field-label', for: textId }, 'What would make it better?'),
    text,
    account?.email ? h('label', { class: 'check fb-mail' }, mail, h('span', null, `You can email me about this (${account.email})`)) : null,
    err,
    h('p', { class: 'fb-fine' }, 'Sent to the ReviewDrop team with your stars, your words and this ReviewDrop version. ', h('a', { href: `${SITE}privacy`, target: '_blank', rel: 'noopener' }, 'Privacy policy'))
  );
  const d = dialog({
    title: 'Help make ReviewDrop better',
    body,
    width: 440,
    actions: [
      { label: 'Not now', value: null },
      {
        label: 'Send feedback',
        kind: 'primary',
        onClick: async (e) => {
          const b = e.currentTarget;
          const payload = feedbackPayload({ rating: pick.value, text: text.value, email: mail.checked ? account?.email : null, where, version: version() });
          if (!payload) return false;
          err.classList.add('hidden');
          b.disabled = true;
          b.textContent = 'Sending…';
          try {
            await sendFeedback(liveToken, payload);
          } catch (x) {
            err.replaceChildren(icon('warn', 13), h('span', null, x.message || 'ReviewDrop couldn’t send that. Try again in a minute.'));
            err.classList.remove('hidden');
            b.disabled = false;
            b.textContent = 'Send feedback';
            return false;
          }
          await save({ sent: Date.now() });
          toast('Thank you! Your feedback is with the ReviewDrop team.', { kind: 'ok', timeout: 5000 });
          return true;
        },
      },
    ],
  });
  sendBtn = d.box.querySelector('.dialog-actions .btn.primary');
  sync();
  (rating ? text : pick.el.querySelector('[tabindex="0"]'))?.focus({ preventScroll: true });
  return d;
}

// ------------------------------------------------------------------ the pop-up
// A small card in the corner, not in the way: "How's ReviewDrop working for you?" and five
// stars. A star opens the form; the cross or "Not now" closes it.
export function dismissAsk() {
  const el = document.querySelector('.fb-ask');
  if (!el || el.classList.contains('out')) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return el.remove();
  el.classList.add('out');
  const gone = () => el.remove();
  el.addEventListener('animationend', gone, { once: true });
  setTimeout(gone, 400); // in case the animation never ends (a hidden tab)
}

function showAsk(app) {
  const pick = stars(0, (n) => openFeedback(app, { where: 'ask', rating: n }), 24);
  const card = h(
    'section',
    { class: 'fb-ask', role: 'dialog', 'aria-label': 'Feedback' },
    h('button', { type: 'button', class: 'fb-ask-close', 'aria-label': 'Close', onClick: () => dismissAsk() }, icon('close', 14)),
    h('span', { class: 'fb-ask-ic', 'aria-hidden': 'true' }, icon('chat', 18)),
    h('h2', null, 'How’s ReviewDrop working for you?'),
    h('p', null, 'Pick a few stars. A word on what to improve helps even more.'),
    pick.el,
    h('button', { type: 'button', class: 'linkbtn fb-ask-later', onClick: () => dismissAsk() }, 'Not now')
  );
  document.body.append(card);
}

// Back on your files (home or a folder) from a review: ask, when it's time. Never over a
// review, a dialog or a menu, and never in a tab nobody is looking at (that leaves it to
// the next time back in a tab in front).
export async function maybeAskFeedback(app) {
  if (!app.account || document.hidden || document.querySelector('.fb-ask, .scrim, .menu')) return;
  const s = await read();
  const now = Date.now();
  if (s.sent || (s.asks || 0) >= ASKS || (s.opens || 0) < OPENS || (s.used || 0) < USE || (s.lastAsk && now - s.lastAsk < AGAIN)) return;
  await save({ asks: (s.asks || 0) + 1, lastAsk: now });
  showAsk(app);
}

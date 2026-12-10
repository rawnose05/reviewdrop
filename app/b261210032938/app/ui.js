// Small DOM toolkit: element builder, buttons, menus, dialogs, toasts, avatars.
import { icon } from './icons.js';
export { icon };

// the key shortcuts are written with: ⌘ on a Mac, Ctrl elsewhere
const nav = globalThis.navigator;
export const MOD_KEY = /mac|iphone|ipad/i.test(nav?.userAgentData?.platform || nav?.platform || '') ? '⌘' : 'Ctrl';

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'ref' && typeof v === 'function') v(el);
      else if (k === 'value') el.value = v;
      else if (typeof v === 'boolean' || (k in el && typeof v !== 'string' && k !== 'list')) el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const c of kids) {
    if (c == null || c === false || c === true) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}
export const clear = (el) => {
  while (el.firstChild) el.firstChild.remove();
  return el;
};

// Buttons ------------------------------------------------------------------
export function btn({ icon: ic, label, title, kind = '', onClick, pressed, disabled, size = 16, cls = '', type = 'button', aria } = {}) {
  const classes = ['btn', kind, !label ? 'icon' : '', cls].filter(Boolean).join(' ');
  const b = h(
    'button',
    {
      type,
      class: classes,
      title: title || aria || null, // labelled buttons get the description as a tooltip
      'aria-label': !label ? aria || title || ic : null,
      'aria-pressed': pressed == null ? null : String(!!pressed),
      disabled: !!disabled,
      onClick,
    },
    ic ? icon(ic, size) : null,
    label ? h('span', { class: 'btn-label' }, label) : null
  );
  return b;
}

// Menus --------------------------------------------------------------------
let openMenuEl = null;
export function closeMenu() {
  if (openMenuEl) {
    openMenuEl._cleanup?.();
    openMenuEl.remove();
    openMenuEl = null;
  }
}
// items: [{label, icon, onClick, checked, danger, disabled, hint}] | {sep:true} | {heading:'...'}
export function menu(anchor, items, { align = 'end', width } = {}) {
  closeMenu();
  const m = h('div', { class: 'menu', role: 'menu' });
  if (width) m.style.width = width + 'px';
  for (const it of items) {
    if (!it) continue;
    if (it.sep) {
      m.append(h('div', { class: 'menu-sep', role: 'separator' }));
      continue;
    }
    if (it.heading) {
      m.append(h('div', { class: 'menu-label' }, it.heading));
      continue;
    }
    const b = h(
      'button',
      {
        type: 'button',
        class: `menu-item${it.danger ? ' danger' : ''}`,
        role: it.checked != null ? 'menuitemradio' : 'menuitem',
        'aria-checked': it.checked != null ? String(!!it.checked) : null,
        disabled: !!it.disabled,
        onClick: (e) => {
          e.stopPropagation();
          closeMenu();
          it.onClick?.();
        },
      },
      h('span', { class: 'menu-ic' }, it.checked ? icon('check', 14) : it.icon ? icon(it.icon, 14) : it.swatch ? h('span', { class: 'dot', style: { background: it.swatch } }) : null),
      h('span', { class: 'menu-text' }, it.label),
      it.hint ? h('span', { class: 'menu-hint' }, it.hint) : null
    );
    m.append(b);
  }
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  const mw = m.offsetWidth;
  const mh = m.offsetHeight;
  let x = align === 'start' ? r.left : r.right - mw;
  x = Math.max(8, Math.min(x, innerWidth - mw - 8));
  let y = r.bottom + 4;
  if (y + mh > innerHeight - 8) y = Math.max(8, r.top - mh - 4);
  m.style.left = x + 'px';
  m.style.top = y + 'px';
  // Every handler acts only while this menu is the open one, so a handler left over
  // from an older menu can never close a newer one.
  const onDown = (e) => {
    if (openMenuEl === m && !m.contains(e.target) && !anchor.contains(e.target)) closeMenu();
  };
  const onKey = (e) => {
    if (openMenuEl !== m) return;
    const list = [...m.querySelectorAll('.menu-item:not(:disabled)')];
    const i = list.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      closeMenu();
      anchor.focus?.();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      list[(i + 1) % list.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      list[(i - 1 + list.length) % list.length]?.focus();
    }
  };
  // armed on the next tick so the click that opened the menu does not close it;
  // a menu closed before then (another menu opened in the same task) never arms.
  const arm = setTimeout(() => {
    if (openMenuEl !== m) return;
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
  });
  const onBlur = () => openMenuEl === m && closeMenu();
  window.addEventListener('blur', onBlur);
  m._cleanup = () => {
    clearTimeout(arm);
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', onBlur);
  };
  openMenuEl = m;
  m.querySelector('.menu-item:not(:disabled)')?.focus({ preventScroll: true });
  return m;
}

// Dialogs ------------------------------------------------------------------
const openDialogs = new Set();
// Close every open dialog as if cancelled (used when the app moves to another screen).
export function closeDialogs() {
  for (const close of [...openDialogs]) close(null);
}
// head: false leaves out the title row (the body carries its own); cls adds a class to the box
export function dialog({ title, body, actions = [], role = 'dialog', width, onClose, dismissable = true, head = true, cls = '' }) {
  const prev = document.activeElement;
  const scrim = h('div', { class: 'scrim' });
  const box = h('div', { class: `dialog${cls ? ' ' + cls : ''}`, role, 'aria-modal': 'true', 'aria-label': title });
  if (width) box.style.width = `min(${width}px, 100%)`;
  let closed = false;
  const close = (value) => {
    if (closed) return;
    closed = true;
    openDialogs.delete(close);
    scrim.remove();
    document.removeEventListener('keydown', onKey, true);
    prev?.focus?.({ preventScroll: true });
    onClose?.(value);
  };
  const onKey = (e) => {
    if (e.key === 'Escape' && dismissable) {
      e.stopPropagation();
      close(null);
    } else if (e.key === 'Tab') {
      const f = [...box.querySelectorAll('button:not(:disabled),input:not(:disabled),select,textarea,a[href]')];
      if (!f.length) return;
      const i = f.indexOf(document.activeElement);
      if (e.shiftKey && i <= 0) {
        e.preventDefault();
        f[f.length - 1].focus();
      } else if (!e.shiftKey && i === f.length - 1) {
        e.preventDefault();
        f[0].focus();
      }
    }
  };
  document.addEventListener('keydown', onKey, true);
  if (dismissable) scrim.addEventListener('pointerdown', (e) => e.target === scrim && close(null));
  if (head) box.append(h('div', { class: 'dialog-head' }, h('h2', null, title), dismissable ? btn({ icon: 'close', kind: 'ghost', aria: 'Close', onClick: () => close(null) }) : null));
  // (append() would turn a null into the text "null")
  box.append(h('div', { class: 'dialog-body' }, body));
  if (actions.length)
    box.append(
      h(
          'div',
          { class: 'dialog-actions' },
          actions.map((a) =>
            h(
              'button',
              {
                type: 'button',
                class: `btn ${a.kind || ''}`,
                disabled: !!a.disabled,
                onClick: async (e) => {
                  if (a.onClick) {
                    const keep = await a.onClick(e, close);
                    if (keep === false) return;
                  }
                  close(a.value ?? null);
                },
              },
              a.label
            )
          )
        )
    );
  scrim.append(box);
  document.body.append(scrim);
  openDialogs.add(close);
  const first = box.querySelector('[autofocus]') || box.querySelector('.dialog-body input, .dialog-body textarea, .dialog-actions .btn.primary, .dialog-actions .btn.danger');
  (first || box).focus?.({ preventScroll: true });
  return { close, box };
}

export function confirmDialog({ title, message, confirm = 'Delete', danger = true }) {
  return new Promise((resolve) => {
    dialog({
      title,
      role: 'alertdialog',
      body: h('p', { class: 'pretty' }, message),
      actions: [
        { label: 'Cancel', value: false },
        { label: confirm, kind: danger ? 'danger' : 'primary', value: true },
      ],
      onClose: (v) => resolve(!!v),
    });
  });
}

export function promptDialog({ title, label, value = '', placeholder = '', confirm = 'Save' }) {
  return new Promise((resolve) => {
    const input = h('input', { class: 'input', value, placeholder, 'aria-label': label || title, autofocus: true });
    const d = dialog({
      title,
      body: h('label', { class: 'field' }, label ? h('span', { class: 'field-label' }, label) : null, input),
      actions: [
        { label: 'Cancel', value: null },
        { label: confirm, kind: 'primary', onClick: () => { resolve(input.value.trim() || null); } },
      ],
      onClose: () => resolve(null),
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        resolve(input.value.trim() || null);
        d.close();
      }
    });
    input.select();
  });
}

// Toasts -------------------------------------------------------------------
// Toasts that offer an action (Undo, Open) act on the screen that showed them:
// they go when the app moves to another screen. Plain notices stay.
export function dropActionToasts() {
  for (const t of document.querySelectorAll('#toasts .toast')) if (t.querySelector('.toast-action')) t.remove();
}
export function toast(message, { kind = 'info', action, timeout } = {}) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const t = h(
    'div',
    { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    icon(kind === 'error' ? 'warn' : kind === 'ok' ? 'checkCircle' : 'info', 15),
    h('span', { class: 'toast-text' }, message),
    action
      ? h('button', { type: 'button', class: 'toast-action', onClick: () => { action.onClick(); t.remove(); } }, action.label)
      : null,
    h('button', { type: 'button', class: 'toast-close', 'aria-label': 'Dismiss', onClick: () => t.remove() }, icon('close', 13))
  );
  host.append(t);
  while (host.children.length > 3) host.firstChild.remove();
  setTimeout(() => t.remove(), timeout ?? (kind === 'error' ? 8000 : action ? 7000 : 3200));
  return t;
}

// People -------------------------------------------------------------------
// light fills so the initials can be dark ink (no purple, no cyan)
const PALETTE = ['#8ab4ff', '#ffc94a', '#46e59a', '#ff8f80', '#b8e05a', '#ffb27a', '#f4a7b9', '#e6cfa8', '#d5dbe5'];
export function colorFor(name = '') {
  let x = 0;
  for (const ch of name) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[x % PALETTE.length];
}
export function initials(name = '') {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}
export function avatar(person, size = 26) {
  const name = person?.name || '?';
  const el = h('span', {
    class: 'avatar',
    title: name,
    style: { width: size + 'px', height: size + 'px', background: colorFor(name), fontSize: Math.round(size * 0.4) + 'px' },
  });
  el.textContent = initials(name);
  if (person?.photo) {
    const img = h('img', { src: person.photo, alt: '', referrerpolicy: 'no-referrer', loading: 'lazy' });
    img.onerror = () => img.remove();
    el.append(img);
  }
  return el;
}

// Formatting ---------------------------------------------------------------
export function timeAgo(iso) {
  const t = Date.parse(iso);
  if (!t) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}
export function shortDate(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
export function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < u.length - 1);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}
export function fmtDuration(ms) {
  const s = Math.round((Number(ms) || 0) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// Text with clickable links, no HTML injection.
export function linkify(text) {
  const frag = document.createDocumentFragment();
  const re = /\bhttps?:\/\/[^\s<>"']+/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) frag.append(text.slice(last, m.index));
    const url = m[0].replace(/[),.;:!?]+$/, '');
    frag.append(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url));
    last = m.index + url.length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

export async function copyText(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(label, { kind: 'ok' });
  } catch {
    toast('Could not copy to the clipboard', { kind: 'error' });
  }
}

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}
export const isTyping = (e) => {
  const el = e.target;
  return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
};
export function skeletonRows(n = 4) {
  return h('div', { class: 'skeleton' }, Array.from({ length: n }, () => h('div', { class: 'sk-row' })));
}
export function emptyState({ icon: ic = 'folder', title, text, action }) {
  return h(
    'div',
    { class: 'empty' },
    h('div', { class: 'empty-ic' }, icon(ic, 22)),
    h('h3', null, title),
    text ? h('p', null, text) : null,
    action ? h('button', { type: 'button', class: 'btn primary', onClick: action.onClick }, action.icon ? icon(action.icon, 15) : null, h('span', null, action.label)) : null
  );
}

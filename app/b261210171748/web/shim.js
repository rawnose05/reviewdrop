// ReviewDrop on the web.
//
// The app's own code (app/, lib/) talks to the browser through a handful of `chrome.*`
// calls. This file provides those calls on top of what any web page has, so the same
// code runs on the ReviewDrop site:
//   storage.local / sync   IndexedDB (kept between visits); every open tab stays in step
//   storage.session        for as long as a ReviewDrop tab is open: memory, sessionStorage
//                          for reloads, shared with the other open tabs. The Google token
//                          (good for an hour) is also kept until it runs out, so coming
//                          back within the hour needs no new sign-in window.
//   runtime.sendMessage    the background (web/background.js), in this page
//   identity               Google's sign-in in a small window, or a hidden frame for a
//                          silent renewal; Google sends the answer to oauth.html
//   tabs.create            a new tab
//   notifications          the browser's own notifications, once allowed
//   action badge           the unread count on the tab's icon
// It must load before anything else (web/boot.js).
import { BUILD } from './build.js';

// the app's folder (index.html, oauth.html, sw.js); this file sits in <build>/web/
export const APP_BASE = new URL('../../', import.meta.url).href;
export const TAB = crypto.randomUUID();

function event() {
  const fns = new Set();
  return {
    addListener: (f) => void fns.add(f),
    removeListener: (f) => void fns.delete(f),
    hasListener: (f) => fns.has(f),
    hasListeners: () => fns.size > 0,
    fire(...args) {
      for (const f of [...fns]) {
        try {
          f(...args);
        } catch (e) {
          console.error(e);
        }
      }
    },
  };
}
// callback or promise, like the browser's own calls
const settle = (p, cb) => {
  if (typeof cb !== 'function') return p;
  p.then((v) => cb(v), () => cb(undefined));
};

const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel('rd-web') : null;
const bcListeners = new Set();
bc?.addEventListener('message', (e) => {
  for (const f of bcListeners) f(e.data || {});
});
const onBc = (f) => bcListeners.add(f);

// ---------------------------------------------------------------- storage
// Each value is kept as its JSON text (every read hands out a fresh copy, as the browser
// does) with a stamp [time, tab], so two tabs writing at once agree on the later one.
const PERSIST = new Set(['local', 'sync']);
const KEEP = new Set(['auth']); // session keys that also survive closing the tab (see above)
const data = { local: new Map(), sync: new Map(), session: new Map() };
const onChanged = event();
const areaEvents = { local: event(), sync: event(), session: event() };
let clock = 0;
const stamp = () => [(clock = Math.max(clock + 1, Date.now())), TAB];
const bump = (v) => {
  if (Array.isArray(v) && v[0] > clock) clock = v[0];
};
const newer = (a, b) => !b || a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
const live = (e) => e && e.s != null;

// Take one entry if it is newer than ours: returns the change ({oldValue, newValue}) or null.
function apply(area, key, e) {
  const cur = data[area].get(key);
  if (cur && !newer(e.v, cur.v)) return null;
  data[area].set(key, e);
  bump(e.v);
  const before = cur?.s ?? null;
  const after = e.s ?? null;
  if (before === after) return null;
  const ch = {};
  if (before != null) ch.oldValue = JSON.parse(before);
  if (after != null) ch.newValue = JSON.parse(after);
  return ch;
}
function announce(area, changes) {
  if (!Object.keys(changes).length) return;
  queueMicrotask(() => {
    onChanged.fire(changes, area);
    areaEvents[area].fire(changes);
  });
}

// IndexedDB: one store, keys "<area>:<key>", values { s, v }
let dbp = null;
const req = (r) =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open('reviewdrop', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.onblocked = () => reject(new Error('blocked'));
    });
    dbp.catch(() => {});
  }
  return dbp;
}
let writes = Promise.resolve();
function persist(rows) {
  // rows: [[id, { s, v }]]; never overwrites a later stamp another tab wrote
  const run = async () => {
    const d = await db();
    const tx = d.transaction('kv', 'readwrite');
    const st = tx.objectStore('kv');
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    for (const [id, e] of rows) {
      const cur = await req(st.get(id));
      if (!cur || !Array.isArray(cur.v) || newer(e.v, cur.v)) st.put({ s: e.s ?? null, v: e.v }, id);
    }
    await done;
  };
  writes = writes.then(run, run).catch((e) => console.warn('ReviewDrop could not save to this browser', e));
  return writes;
}
async function loadSaved() {
  try {
    const d = await db();
    const st = d.transaction('kv', 'readonly').objectStore('kv');
    const [keys, vals] = await Promise.all([req(st.getAllKeys()), req(st.getAll())]);
    keys.forEach((id, i) => {
      const at = String(id).indexOf(':');
      const area = String(id).slice(0, at);
      const key = String(id).slice(at + 1);
      const val = vals[i];
      if (!data[area] || !val || !Array.isArray(val.v)) return;
      if (area === 'session' && !KEEP.has(key)) return;
      if (area === 'session' && key === 'auth' && val.s != null) {
        // a token that has run out is no use to anyone
        try {
          if (!(JSON.parse(val.s).expires_at > Date.now() + 60_000)) return;
        } catch {
          return;
        }
      }
      data[area].set(key, { s: val.s ?? null, v: val.v });
      bump(val.v);
    });
  } catch (e) {
    console.warn('ReviewDrop: this browser keeps nothing between visits here', e);
  }
}

// session: sessionStorage for reloads of this tab
const SS_KEY = 'rd-session';
let ssTimer = 0;
function saveSession() {
  clearTimeout(ssTimer);
  ssTimer = setTimeout(() => {
    try {
      sessionStorage.setItem(SS_KEY, JSON.stringify([...data.session]));
    } catch {}
  }, 50);
}
function loadSession() {
  try {
    for (const [k, e] of JSON.parse(sessionStorage.getItem(SS_KEY) || '[]')) {
      if (e && Array.isArray(e.v)) apply('session', k, e);
    }
  } catch {}
}

// The site's home page shows "Sign in" only to people who aren't signed in: it reads this
// mark before it draws, then the sign-in itself from the storage above (store/site/index.html).
function markSignedIn() {
  try {
    if (live(data.local.get('account'))) localStorage.setItem('rd-signed-in', '1');
    else localStorage.removeItem('rd-signed-in');
  } catch {}
}

function commit(area, rows, changes) {
  if (!rows.length) return Promise.resolve();
  if (area === 'local' && rows.some(([k]) => k === 'account')) markSignedIn();
  let saved = Promise.resolve();
  if (PERSIST.has(area)) saved = persist(rows.map(([k, e]) => [`${area}:${k}`, e]));
  else {
    saveSession();
    const kept = rows.filter(([k]) => KEEP.has(k));
    if (kept.length) saved = persist(kept.map(([k, e]) => [`session:${k}`, e]));
  }
  bc?.postMessage({ t: 'set', area, rows, from: TAB });
  announce(area, changes);
  return saved.then(() => undefined);
}

function getFrom(area, keys) {
  const m = data[area];
  const val = (k) => {
    const e = m.get(k);
    return live(e) ? JSON.parse(e.s) : undefined;
  };
  const out = {};
  if (keys == null) {
    for (const [k, e] of m) if (live(e)) out[k] = JSON.parse(e.s);
  } else if (typeof keys === 'string') {
    const v = val(keys);
    if (v !== undefined) out[keys] = v;
  } else if (Array.isArray(keys)) {
    for (const k of keys) {
      const v = val(k);
      if (v !== undefined) out[k] = v;
    }
  } else if (typeof keys === 'object') {
    for (const [k, d] of Object.entries(keys)) {
      const v = val(k);
      out[k] = v !== undefined ? v : d;
    }
  }
  return out;
}
function setIn(area, items) {
  const rows = [];
  const changes = {};
  for (const [k, v] of Object.entries(items || {})) {
    if (v === undefined) continue;
    const e = { s: JSON.stringify(v), v: stamp() };
    const ch = apply(area, k, e);
    rows.push([k, e]);
    if (ch) changes[k] = ch;
  }
  return commit(area, rows, changes);
}
function removeIn(area, keys) {
  const rows = [];
  const changes = {};
  for (const k of typeof keys === 'string' ? [keys] : keys || []) {
    if (!data[area].has(k)) continue;
    const e = { s: null, v: stamp() };
    const ch = apply(area, k, e);
    rows.push([k, e]);
    if (ch) changes[k] = ch;
  }
  return commit(area, rows, changes);
}

function areaApi(area) {
  return {
    get: (keys, cb) => {
      if (typeof keys === 'function') [keys, cb] = [null, keys];
      return settle(ready.then(() => getFrom(area, keys)), cb);
    },
    set: (items, cb) => settle(ready.then(() => setIn(area, items)), cb),
    remove: (keys, cb) => settle(ready.then(() => removeIn(area, keys)), cb),
    clear: (cb) => settle(ready.then(() => removeIn(area, [...data[area].keys()])), cb),
    getBytesInUse: async () => [...data[area].values()].reduce((n, e) => n + (e.s ? e.s.length : 0), 0),
    setAccessLevel: async () => {},
    onChanged: areaEvents[area],
  };
}

// another tab wrote: take what is newer
onBc((m) => {
  if (m.t !== 'set' || m.from === TAB || !data[m.area] || !Array.isArray(m.rows)) return;
  const changes = {};
  for (const [k, e] of m.rows) {
    if (!e || !Array.isArray(e.v)) continue;
    const ch = apply(m.area, k, e);
    if (ch) changes[k] = ch;
  }
  if (m.area === 'session') saveSession();
  announce(m.area, changes);
});
// a new tab asks the open ones for the session
onBc((m) => {
  if (m.t === 'hello' && m.from !== TAB) bc.postMessage({ t: 'session', to: m.from, rows: [...data.session] });
});
let sessionHeard = null;
onBc((m) => {
  if (m.t !== 'session' || m.to !== TAB || !Array.isArray(m.rows)) return;
  for (const [k, e] of m.rows) if (e && Array.isArray(e.v)) apply('session', k, e);
  saveSession();
  sessionHeard?.();
});

async function otherTabsOpen() {
  try {
    const { held = [] } = await navigator.locks.query();
    return held.some((l) => String(l.name).startsWith('rd-tab:') && l.name !== `rd-tab:${TAB}`);
  } catch {
    return true; // can't tell: ask anyway
  }
}
async function joinSession() {
  loadSession();
  // this tab counts as open for the ones that come later
  navigator.locks?.request(`rd-tab:${TAB}`, () => new Promise(() => {})).catch(() => {});
  if (!bc || !(await otherTabsOpen())) return;
  await new Promise((resolve) => {
    sessionHeard = resolve;
    bc.postMessage({ t: 'hello', from: TAB });
    setTimeout(resolve, 300);
  });
  sessionHeard = null;
}

export const ready = (async () => {
  await loadSaved();
  markSignedIn();
  await joinSession();
})();

// ---------------------------------------------------------------- runtime
let background = null;
const onMessage = event();
// web/background.js answers what the add-on's service worker answered
export function setBackground(fn) {
  background = fn;
}
// what the add-on's service worker sent to its pages ('picked', ...)
export function dispatch(msg) {
  onMessage.fire(msg, { id: 'reviewdrop' }, () => {});
}
const runtime = {
  id: 'reviewdrop-web',
  getManifest: () => ({ manifest_version: 3, name: 'ReviewDrop', version: BUILD.version, version_name: BUILD.build }),
  getURL: (p) => new URL(String(p || '').replace(/^\/+/, ''), APP_BASE).href,
  sendMessage(...args) {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const msg = typeof args[0] === 'string' ? args[1] : args[0];
    const p = ready.then(() => {
      if (!background) throw new Error('ReviewDrop is still starting. Try again in a moment.');
      return background(msg);
    });
    return settle(p, cb);
  },
  onMessage,
  onMessageExternal: event(),
  onInstalled: event(),
  onStartup: event(),
  reload: () => location.reload(),
  lastError: undefined,
};

// ---------------------------------------------------------------- identity
// Google sends the answer (after the #) to oauth.html, which hands it to the page that
// asked: over a BroadcastChannel (same site only) and postMessage. `state` pairs them up.
const waits = new Map();
function heard(href) {
  let st = null;
  try {
    const u = new URL(href);
    st = new URLSearchParams(u.hash.slice(1) || u.search.slice(1)).get('state');
  } catch {
    return;
  }
  const w = waits.get(st);
  if (w) {
    waits.delete(st);
    w(href);
  }
}
const authBc = typeof BroadcastChannel === 'function' ? new BroadcastChannel('rd-oauth') : null;
authBc?.addEventListener('message', (e) => e.data?.t === 'oauth' && heard(String(e.data.url || '')));
window.addEventListener('message', (e) => {
  if (e.origin === location.origin && e.data?.t === 'oauth') heard(String(e.data.url || ''));
});

// Google's window, for a click (sign in, switch account, whole Drive)
function popupFlow(href, state) {
  return new Promise((resolve, reject) => {
    const w = 500;
    const h = 640;
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 3));
    const pop = window.open(href, 'rd-google', `popup=yes,width=${w},height=${h},left=${left},top=${top}`);
    if (!pop) return reject(new Error('Your browser blocked Google’s sign-in window. Allow pop-ups for this site, then try again.'));
    const opened = Date.now();
    let done = false;
    let cutOff = false; // Google's page can cut the link back to this page: watch the focus then
    let closedAt = 0;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      waits.delete(state);
      fn(v);
    };
    waits.set(state, (url) => {
      finish(resolve, url);
      try {
        pop.close();
      } catch {}
    });
    const timer = setInterval(() => {
      if (Date.now() - opened > 15 * 60_000) return finish(reject, new Error('The sign-in window was closed'));
      if (cutOff) return;
      let closed = false;
      try {
        closed = pop.closed;
      } catch {}
      if (!closed) return (closedAt = 0);
      if (Date.now() - opened < 1500) return (cutOff = true);
      if (!closedAt) closedAt = Date.now();
      else if (Date.now() - closedAt > 900) finish(reject, new Error('The sign-in window was closed'));
    }, 300);
    function onFocus() {
      if (!cutOff) return;
      setTimeout(() => {
        if (!done && document.hasFocus()) finish(reject, new Error('The sign-in window was closed'));
      }, 2500);
    }
    window.addEventListener('focus', onFocus);
  });
}
// a silent renewal: Google answers at once (a token, or "interaction_required")
function frameFlow(href, state, ms) {
  return new Promise((resolve, reject) => {
    const f = document.createElement('iframe');
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.style.cssText = 'position:fixed;width:1px;height:1px;left:-10px;top:-10px;border:0;opacity:0;pointer-events:none';
    const finish = (fn, v) => {
      clearTimeout(t);
      waits.delete(state);
      f.remove();
      fn(v);
    };
    waits.set(state, (url) => finish(resolve, url));
    const t = setTimeout(() => finish(reject, new Error('timeout')), Math.max(4000, ms || 10_000));
    f.src = href;
    (document.body || document.documentElement).append(f);
  });
}
const identity = {
  getRedirectURL: () => new URL('oauth.html', APP_BASE).href,
  launchWebAuthFlow(details, cb) {
    const p = (async () => {
      const state = crypto.randomUUID();
      const u = new URL(details.url);
      u.searchParams.set('state', state);
      return details.interactive ? popupFlow(u.href, state) : frameFlow(u.href, state, details.timeoutMsForNonInteractive);
    })();
    if (typeof cb === 'function') {
      p.then(cb, (e) => {
        runtime.lastError = { message: e.message };
        cb(undefined);
        runtime.lastError = undefined;
      });
      return;
    }
    return p;
  },
  clearAllCachedAuthTokens: async () => {},
};

// ---------------------------------------------------------------- tabs, alerts, badge
const tabs = {
  async create({ url } = {}) {
    let u = new URL(url || '', APP_BASE);
    // the add-on's wide tab is this site's app page
    if (u.origin === location.origin && /\/app\.html$/.test(u.pathname)) u = new URL(u.hash || '', APP_BASE);
    window.open(u.href, '_blank', 'noopener');
    return { id: -1 };
  },
  query: async () => [],
};

const clicked = event();
const notifications = {
  async create(id, opts) {
    if (typeof id === 'object') [opts, id] = [id, crypto.randomUUID()];
    if (typeof Notification !== 'function' || Notification.permission !== 'granted') return id;
    try {
      const n = new Notification(opts?.title || 'ReviewDrop', { body: opts?.message?.trim() || '', icon: opts?.iconUrl, tag: id });
      n.onclick = () => {
        window.focus();
        n.close();
        clicked.fire(id);
      };
    } catch {} // phones only allow alerts from a service worker
    return id;
  },
  clear: async () => true,
  onClicked: clicked,
  onClosed: event(),
};

// the unread count, drawn on the tab's icon (every open tab)
let badgeText = '';
let iconImg = null;
async function drawBadge(text) {
  badgeText = text || '';
  const link = document.querySelector('link[rel="icon"]');
  if (!link) return;
  link.dataset.base ||= link.href;
  if (!badgeText) return void (link.href = link.dataset.base);
  try {
    if (!iconImg) {
      iconImg = new Image();
      iconImg.src = link.dataset.base;
      await iconImg.decode();
    }
    const c = document.createElement('canvas');
    c.width = c.height = 32;
    const g = c.getContext('2d');
    g.drawImage(iconImg, 0, 0, 32, 32);
    g.fillStyle = '#2f6fed';
    g.beginPath();
    g.arc(23, 9, 9, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#fff';
    g.font = '700 12px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(badgeText.length > 2 ? '99' : badgeText, 23, 9.5);
    if (badgeText === text) link.href = c.toDataURL('image/png');
  } catch {}
}
onBc((m) => m.t === 'badge' && m.from !== TAB && drawBadge(m.text));
const action = {
  async setBadgeText({ text = '' } = {}) {
    drawBadge(text);
    bc?.postMessage({ t: 'badge', text, from: TAB });
  },
  setBadgeBackgroundColor: async () => {},
  setBadgeTextColor: async () => {},
};

const alarms = { get: async () => undefined, create: async () => {}, clear: async () => true, onAlarm: event() };

const api = {
  storage: { local: areaApi('local'), sync: areaApi('sync'), session: areaApi('session'), onChanged },
  runtime,
  identity,
  tabs,
  notifications,
  action,
  alarms,
};
// a page of this site can also see the browser's own `chrome` (from add-ons that know the
// site): the app gets this one
try {
  Object.defineProperty(globalThis, 'chrome', { value: api, writable: true, configurable: true });
} catch {
  globalThis.chrome = api;
}

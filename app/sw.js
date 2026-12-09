// ReviewDrop's video helper on the web (a service worker for the app's folder).
//
// Drive only hands out a file's bytes with the person's Google token on every request,
// and a <video> can't send one. So the review plays `stream/<file>[/<version>]` from this
// site, and this worker fetches those bytes from Drive with the token of the ReviewDrop
// page that asked, passing Range through: seeking reads only what it needs, and nothing
// is stored. `thumb?u=` does the same for Drive's thumbnails. The token comes from the
// page each time it is needed (web/boot.js); this worker keeps it for a minute at most.
const SCOPE = new URL(self.registration.scope);
const log = []; // the last requests, for the tests (fake Drive only)
const grants = new Map(); // page -> { token, api, dev, at }
const sizes = new Map(); // file@version -> bytes, when Drive hides Content-Range

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  const type = event.data?.type;
  // a page that loaded around this worker (a hard reload) asks to be served by it
  if (type === 'rd:claim') event.waitUntil(self.clients.claim());
  if (type === 'rd:stream-log') event.ports[0]?.postMessage(log.slice(-200));
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  const rel = url.pathname.slice(SCOPE.pathname.length);
  if (rel === 'stream-ping') {
    event.respondWith(new Response('pong', { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } }));
  } else if (rel.startsWith('stream/')) {
    event.respondWith(stream(event, url, rel));
  } else if (rel === 'thumb') {
    event.respondWith(thumb(event, url));
  }
});

// The page's Google token (and where Drive is: the tests use a fake one).
async function grant(event, force) {
  const id = event.clientId;
  const had = id && grants.get(id);
  if (!force && had && Date.now() - had.at < 60_000) return had;
  let client = id ? await self.clients.get(id) : null;
  if (!client) {
    const all = await self.clients.matchAll({ type: 'window' });
    client = all.find((c) => c.focused) || all[0];
  }
  if (!client) throw Object.assign(new Error('Open ReviewDrop to play this.'), { code: 'auth' });
  const r = await new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve({ ok: false, error: 'ReviewDrop didn’t answer.', code: 'auth' }), 20_000);
    ch.port1.onmessage = (e) => {
      clearTimeout(t);
      resolve(e.data || {});
    };
    client.postMessage({ type: 'rd:token', force: !!force }, [ch.port2]);
  });
  if (!r.ok) throw Object.assign(new Error(r.error || 'Sign in to Google Drive.'), { code: r.code || 'auth' });
  const g = { token: r.token, api: r.api, dev: !!r.dev, at: Date.now() };
  if (grants.size > 50) grants.clear();
  if (id) grants.set(id, g);
  return g;
}

const ID = /^[\w-]+$/;
const PASS = ['content-type', 'content-length', 'content-range', 'etag', 'last-modified'];

async function stream(event, url, rel) {
  const [, rawId, rawRev] = rel.split('/');
  const fileId = decodeURIComponent(rawId || '');
  const revId = rawRev ? decodeURIComponent(rawRev) : null;
  if (!ID.test(fileId) || (revId && !ID.test(revId))) return new Response('Bad id', { status: 400 });
  // The Range header goes to Drive unchanged and Drive's answer is streamed back: the
  // browser reads only what it needs and cancels on seek (request.signal).
  const range = event.request.headers.get('range');
  let res;
  let g;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      g = await grant(event, attempt > 0);
    } catch (e) {
      return new Response(e.message, { status: 401, headers: { 'X-RD-Auth': e.code || 'auth' } });
    }
    const target = revId
      ? `${g.api}/drive/v3/files/${fileId}/revisions/${revId}?alt=media`
      : `${g.api}/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`;
    const headers = new Headers({ Authorization: `Bearer ${g.token}` });
    if (range) headers.set('Range', range);
    try {
      res = await fetch(target, { headers, signal: event.request.signal, cache: 'no-store' });
    } catch {
      return new Response('Network error', { status: 502 });
    }
    if (res.status !== 401) break;
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    return new Response(body || `Drive answered ${res.status}`, { status: res.status, headers: { 'Content-Type': 'text/plain' } });
  }
  const out = new Headers();
  for (const h of PASS) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  // A page can't always read Drive's Content-Range (it is not a header Drive lets other
  // sites see): work it out from the range asked for, the length and the file's size.
  if (res.status === 206 && !out.has('content-range')) {
    const cr = await contentRange(range, res, g, fileId, revId, `${fileId}@${revId || url.search}`);
    if (cr) out.set('Content-Range', cr);
  }
  out.set('Accept-Ranges', 'bytes');
  out.set('Cache-Control', 'no-store');
  if (g.dev) {
    log.push({ path: `/${rel}${url.search}`, asked: range, status: res.status, cr: out.get('content-range'), at: Date.now() });
    if (log.length > 400) log.splice(0, 200);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
}

async function contentRange(range, res, g, fileId, revId, key) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(range || '');
  const len = Number(res.headers.get('content-length'));
  if (!m || !Number.isFinite(len) || len <= 0) return null;
  const start = Number(m[1]);
  let total = sizes.get(key);
  if (m[2] === '') {
    // "from here to the end": the end is the file's size
    total = start + len;
    sizes.set(key, total);
  }
  if (total == null) {
    try {
      const meta = revId
        ? `${g.api}/drive/v3/files/${fileId}/revisions/${revId}?fields=size`
        : `${g.api}/drive/v3/files/${fileId}?fields=size&supportsAllDrives=true`;
      const r = await fetch(meta, { headers: { Authorization: `Bearer ${g.token}` }, cache: 'no-store' });
      total = Number((await r.json()).size);
      if (Number.isFinite(total)) sizes.set(key, total);
    } catch {}
  }
  if (!Number.isFinite(total)) return null;
  return `bytes ${start}-${start + len - 1}/${total}`;
}

// Drive thumbnails of private files only load with credentials: the token first, then
// the browser's own Google sign-in.
async function thumb(event, url) {
  let u;
  try {
    u = new URL(url.searchParams.get('u') || '');
  } catch {
    return new Response('Bad thumbnail address', { status: 400 });
  }
  let g = null;
  try {
    g = await grant(event, false);
  } catch {}
  const allowed = (u.protocol === 'https:' && /(^|\.)googleusercontent\.com$/.test(u.hostname)) || (g?.dev && u.origin === new URL(g.api).origin);
  if (!allowed) return new Response('Not a Drive thumbnail', { status: 403 });
  if (g) {
    try {
      const r = await fetch(u, { headers: { Authorization: `Bearer ${g.token}` } });
      const type = r.headers.get('content-type') || '';
      if (r.ok && type.startsWith('image/')) return new Response(r.body, { headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=3600' } });
    } catch {}
  }
  try {
    return await fetch(u, { mode: 'no-cors', credentials: 'include' });
  } catch {
    return new Response('', { status: 502 });
  }
}

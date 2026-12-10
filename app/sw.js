// ReviewDrop's video helper on the web (a service worker for the app's folder).
//
// Drive only hands out a file's bytes with the person's Google token on every request,
// and a <video> can't send one. So the review plays `stream/<file>[/<version>]` from this
// site, and this worker fetches those bytes from Drive with the token of the ReviewDrop
// page that asked, passing Range through: seeking reads only what it needs, and this
// worker stores nothing. When the review is copying the file for smooth playback
// (lib/smooth.js), the parts already copied are read from that copy instead, and only the
// rest comes from Drive. `thumb?u=` does the same for Drive's thumbnails. The token comes
// from the page each time it is needed (web/boot.js); this worker keeps it for a minute.
const SCOPE = new URL(self.registration.scope);
const log = []; // the last requests, for the tests (fake Drive only)
const grants = new Map(); // page -> { token, api, dev, at }
let devMode = false; // the pages here use the fake Drive (the tests)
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
  devMode = g.dev;
  if (grants.size > 50) grants.clear();
  if (id) grants.set(id, g);
  return g;
}

const ID = /^[\w-]+$/;
const PASS = ['content-type', 'content-length', 'content-range', 'etag', 'last-modified'];

// The smooth copy (lib/smooth.js): a review copies the file it plays into this site's
// storage, in parts, under smooth/<file>@<version>~<copy>/ (info.json, then 0, 1, 2…).
// Any copy of the same file and version will do: the bytes are the same.
const copyKey = (fileId, rev) => `${fileId}@${String(rev || 'head').replace(/[^\w-]/g, '_')}`;
const STEP = 16 * 1024 * 1024; // how often a read from Drive looks for the copy again
const SLICE = 1024 * 1024; // the most read from a part at a time
async function copiesOf(key) {
  if (!self.navigator?.storage?.getDirectory) return [];
  const out = [];
  try {
    const top = await (await navigator.storage.getDirectory()).getDirectoryHandle('smooth');
    for await (const [name, dir] of top.entries()) {
      if (dir.kind !== 'directory' || !name.startsWith(`${key}~`)) continue;
      try {
        const info = JSON.parse(await (await (await dir.getFileHandle('info.json')).getFile()).text());
        if (info.size > 0 && info.part > 0) out.push({ dir, size: info.size, part: info.part, mime: info.mime || '' });
      } catch {}
    }
  } catch {}
  return out;
}
// the part of a copy that holds byte pos, when all of it is here (a part being written
// reads as empty until it is done): { file, base } or null
async function partAt(copies, pos) {
  for (const c of copies) {
    if (pos >= c.size) continue;
    const i = Math.floor(pos / c.part);
    try {
      const file = await (await c.dir.getFileHandle(String(i))).getFile();
      if (file.size === Math.min(c.part, c.size - i * c.part)) return { file, base: i * c.part };
    } catch {}
  }
  return null;
}
// Bytes a..end of the file: from the copies where they have them, from Drive where they
// don't. A read from Drive stops at a part boundary where a copy has the next part (and
// starts again past it when a gap follows), so the answer is whole, as the player asked,
// but only the gaps cross the network. first: a Drive answer that already starts at a.
function stitched({ key, copies, a, end, first, drive, entry, signal }) {
  let pos = a;
  let reader = first ? first.body.getReader() : null;
  let ctl = null;
  let pending = null; // what Drive sent past the boundary, until the copy is looked at
  let checkAt = reader ? nextStep(a) : 0;
  let listed = Date.now();
  function nextStep(p) {
    const step = Math.min(STEP, ...copies.map((c) => c.part));
    return (Math.floor(p / step) + 1) * step;
  }
  const stopDrive = () => {
    reader?.cancel().catch(() => {});
    ctl?.abort();
    reader = ctl = pending = null;
  };
  // the player let go of this answer (a seek): nothing more from Drive for it
  signal?.addEventListener('abort', stopDrive, { once: true });
  return new ReadableStream({
    async pull(out) {
      if (pos > end) {
        stopDrive();
        return out.close();
      }
      if (!reader || pos >= checkAt) {
        // a copy may have started since this answer began
        if (Date.now() - listed > 2000) {
          copies = await copiesOf(key);
          listed = Date.now();
        }
        const p = await partAt(copies, pos);
        if (p) {
          stopDrive();
          const n = Math.min(SLICE, p.base + p.file.size - pos, end - pos + 1);
          const buf = new Uint8Array(await p.file.slice(pos - p.base, pos - p.base + n).arrayBuffer());
          if (buf.byteLength !== n) throw new Error('the copy changed while it was read');
          pos += n;
          entry.copy += n;
          return out.enqueue(buf);
        }
        checkAt = nextStep(pos);
        if (!reader) {
          ctl = new AbortController();
          reader = (await drive(pos, end, ctl.signal)).body.getReader();
          entry.gaps++;
        }
      }
      let chunk = pending;
      pending = null;
      if (!chunk) {
        const { done, value } = await reader.read();
        if (done) {
          reader = null;
          if (pos <= end) throw new Error('Drive stopped early');
          return out.close();
        }
        chunk = value;
      }
      // up to the next boundary (where the copy is looked at again), and not past the end
      const room = Math.min(checkAt, end + 1) - pos;
      if (chunk.byteLength > room) {
        pending = chunk.subarray(room);
        chunk = chunk.subarray(0, room);
      }
      pos += chunk.byteLength;
      entry.drive += chunk.byteLength;
      out.enqueue(chunk);
    },
    cancel() {
      stopDrive();
    },
  });
}

async function stream(event, url, rel) {
  const [, rawId, rawRev] = rel.split('/');
  const fileId = decodeURIComponent(rawId || '');
  const revId = rawRev ? decodeURIComponent(rawRev) : null;
  if (!ID.test(fileId) || (revId && !ID.test(revId))) return new Response('Bad id', { status: 400 });
  // The Range header goes to Drive unchanged and Drive's answer is streamed back: the
  // browser reads only what it needs and cancels on seek (request.signal).
  const range = event.request.headers.get('range');
  const m = /^bytes=(\d+)-(\d*)$/.exec(range || '');
  // `dl=<name>`: a download (the review's Download button), saved under that name
  const dl = url.searchParams.get('dl');
  const key = copyKey(fileId, revId || url.searchParams.get('h'));
  const copies = await copiesOf(key);
  const target = (g) =>
    revId ? `${g.api}/drive/v3/files/${fileId}/revisions/${revId}?alt=media` : `${g.api}/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`;
  const entry = { path: `/${rel}${url.search}`, asked: range, copy: 0, drive: 0, gaps: 0, at: Date.now() };
  // a gap in the copy, from Drive (the token is asked for again once if Drive turns it down)
  const drive = async (from, to, signal) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const g = await grant(event, attempt > 0);
      const r = await fetch(target(g), { headers: { Authorization: `Bearer ${g.token}`, Range: `bytes=${from}-${to}` }, signal, cache: 'no-store' });
      if (r.status === 401 && attempt === 0) {
        r.body?.cancel().catch(() => {});
        continue;
      }
      if (r.status === 206 || (r.status === 200 && from === 0)) return r;
      r.body?.cancel().catch(() => {});
      throw new Error(`Drive answered ${r.status}`);
    }
    throw new Error('Drive turned the token down');
  };

  // The start is in a copy: the answer begins there, and the size is known.
  const c = copies[0];
  if (c && (m || !range)) {
    const a = m ? Number(m[1]) : 0;
    const size = c.size;
    const end = m && m[2] !== '' ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (copies.every((x) => x.size === size) && a <= end && (await partAt(copies, a))) {
      const body = stitched({ key, copies, a, end, drive, entry, signal: event.request.signal });
      const out = new Headers({ 'Content-Type': c.mime || 'application/octet-stream', 'Content-Length': String(end - a + 1), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
      if (range) out.set('Content-Range', `bytes ${a}-${end}/${size}`);
      if (dl) out.set('Content-Disposition', attachment(dl));
      if (devMode) record(entry, range ? 206 : 200, out);
      return new Response(body, { status: range ? 206 : 200, headers: out });
    }
  }

  let res;
  let g;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      g = await grant(event, attempt > 0);
    } catch (e) {
      return new Response(e.message, { status: 401, headers: { 'X-RD-Auth': e.code || 'auth' } });
    }
    const headers = new Headers({ Authorization: `Bearer ${g.token}` });
    if (range) headers.set('Range', range);
    try {
      res = await fetch(target(g), { headers, signal: event.request.signal, cache: 'no-store' });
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
  if (dl) out.set('Content-Disposition', attachment(dl));
  if (g.dev) record(entry, res.status, out);
  // Drive's answer, read on from the copy wherever a copy has the next part: worked out
  // from where the answer starts and ends (the whole file when no Range was asked for)
  const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(out.get('content-range') || '');
  const len = Number(res.headers.get('content-length'));
  const span = cr ? [Number(cr[1]), Number(cr[2])] : res.status === 200 && len > 0 ? [0, len - 1] : null;
  if (!span || !res.body) return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
  const body = stitched({ key, copies, a: span[0], end: span[1], first: res, drive, entry, signal: event.request.signal });
  return new Response(body, { status: res.status, statusText: res.statusText, headers: out });
}

// "Save as" for a download: the name as UTF-8 (RFC 6266), and a plain one for old browsers
function attachment(name) {
  const clean = String(name).replace(/[\u0000-\u001f"\\/]+/g, '_').slice(0, 180) || 'download';
  const plain = clean.replace(/[^\x20-\x7e]/g, '_');
  const utf = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${plain}"; filename*=UTF-8''${utf}`;
}

// what was asked and where the bytes came from, for the tests (fake Drive only; the
// copy/drive counts grow as the answer is read)
function record(entry, status, headers) {
  entry.status = status;
  entry.cr = headers.get('content-range');
  log.push(entry);
  if (log.length > 400) log.splice(0, 200);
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

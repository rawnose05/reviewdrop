// Live notes: everyone who opens the same Drive file in ReviewDrop sees its notes,
// replies, done-ticks and decisions the moment they are written, like Frame.io. It
// works for view-only files too, which Google Drive takes no comments on.
//
// The notes sit in a Firebase Realtime Database in the ReviewDrop Google project:
//   /r/<room>/n/<noteId> = { by, nm, ph, at, up, ed, tx, t, t2, f, fps, rv, dw, dn, dc, rp: { <replyId>: { by, nm, ph, at, ed, tx, ac } } }
// A Google Drive comment on a file that Drive takes no comments from you on (a view-only
// file) is replied to and ticked done here too, in a thread under its own ID:
//   /r/<room>/n/dx-<driveCommentId> = { by, nm, ph, at, up, t, f, fps, dn, rp: { ... } }
// (by = whoever opened the thread; t = the comment's time, for alerts). The review screen
// shows those replies under the Drive comment (NotesStore in lib/stores.js).
// A page listens with one streaming request (server-sent events) while a review is
// open, and writes with plain REST calls. The database rules (store/firebase/
// database.rules.json) let any signed-in ReviewDrop user read a room and add to it;
// only a note's author may change or delete it, and anyone may tick it done or reply.
//
// The room is a hash of the file's ID and its creation time. Both come from Drive, so
// only people who can open the file can work the room out: a review link alone (it
// carries just the ID) is not enough to read the notes.

import { frameOf } from './timecode.js';
import { inferRevision } from './codec.js';

export const ROOM_SALT = 'ReviewDrop live notes v1';
const SERVER_TIME = { '.sv': 'timestamp' };
const iso = (ms) => new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = (n, d = 4) => Math.round(n * 10 ** d) / 10 ** d;

// The room of a Drive file: hex SHA-256 of the salt, its ID and its creation time.
export async function roomFor(file) {
  const data = new TextEncoder().encode(`${ROOM_SALT}|${file.id}|${file.createdTime || ''}`);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Note and reply IDs: time first (so they sort), then randomness.
export function newId() {
  const r = new Uint8Array(8);
  crypto.getRandomValues(r);
  return `${Date.now().toString(36)}-${[...r].map((b) => (b % 36).toString(36)).join('')}`;
}

// The thread of a Drive comment: its key in the room (null when the comment's ID can't
// be one), and back. Note IDs never start with "dx-" (newId puts the dash further on).
export const THREAD_PREFIX = 'dx-';
export function threadKey(driveId) {
  const k = THREAD_PREFIX + String(driveId ?? '');
  return /^[A-Za-z0-9_-]{8,40}$/.test(k) ? k : null;
}
export function threadOf(key) {
  return typeof key === 'string' && key.startsWith(THREAD_PREFIX) && key.length > THREAD_PREFIX.length ? key.slice(THREAD_PREFIX.length) : null;
}
// What opening a thread writes: who opened it, and the Drive comment's time if it has one
// (so alerts can say where). No text: the comment itself stays in Drive.
export function threadPayload(me, seed = {}) {
  const n = { by: me.uid, nm: String(me.name || 'Someone').slice(0, 120), at: SERVER_TIME, up: SERVER_TIME };
  if (me.photo && String(me.photo).length <= 600) n.ph = String(me.photo);
  if (seed.t != null && Number.isFinite(seed.t)) {
    n.t = round(Math.max(0, seed.t));
    if (seed.fps > 0 && seed.fps <= 1000) {
      n.f = frameOf(seed.t, seed.fps);
      n.fps = seed.fps;
    }
  }
  return n;
}

const person = (by, nm, ph, uid) => ({ name: nm || 'Someone', photo: ph || null, me: !!uid && by === uid });

// A note as the database keeps it -> a ReviewDrop comment (the shape codec.js decodes
// Drive comments into, so the review screen shows both the same way).
export function liveComment(id, n, { uid = null, versions = null } = {}) {
  let drawing = null;
  try {
    drawing = n.dw ? JSON.parse(n.dw) : null;
  } catch {}
  const replies = Object.entries(n.rp && typeof n.rp === 'object' ? n.rp : {})
    .filter(([, r]) => r && typeof r === 'object')
    .map(([rid, r]) => ({
      id: rid,
      author: person(r.by, r.nm, r.ph, uid),
      createdTime: iso(r.at),
      modifiedTime: iso(r.ed || r.at),
      text: typeof r.tx === 'string' ? r.tx : '',
      action: r.ac === 'resolve' || r.ac === 'reopen' ? r.ac : null,
    }))
    .sort((a, b) => a.createdTime.localeCompare(b.createdTime) || a.id.localeCompare(b.id));
  const c = {
    id,
    author: person(n.by, n.nm, n.ph, uid),
    createdTime: iso(n.at),
    modifiedTime: iso(n.ed || n.at),
    text: typeof n.tx === 'string' ? n.tx : '',
    prefix: '',
    t: num(n.t),
    t2: num(n.t2),
    f: num(n.f),
    fps: num(n.fps),
    drawing,
    rev: typeof n.rv === 'string' ? n.rv : null,
    decision: n.dc === 'approved' || n.dc === 'changes' ? n.dc : null,
    resolved: !!n.dn,
    deleted: false,
    replies,
    source: 'live',
  };
  if (!c.rev && versions?.length > 1) {
    c.rev = inferRevision(c.createdTime, versions);
    c.revInferred = true;
  }
  return c;
}

// What a new note writes. me: { uid, name, photo }. at: keep an older note's time
// (notes moved over from this computer), else the server's clock.
export function notePayload(p, me, { at = null } = {}) {
  const n = { by: me.uid, nm: String(me.name || 'Someone').slice(0, 120), at: at ?? SERVER_TIME, up: SERVER_TIME, tx: String(p.text || '').trim().slice(0, 8000) };
  if (me.photo && String(me.photo).length <= 600) n.ph = String(me.photo);
  if (p.t != null && Number.isFinite(p.t)) {
    n.t = round(Math.max(0, p.t));
    if (p.fps) {
      n.f = frameOf(p.t, p.fps);
      n.fps = p.fps;
    }
  }
  if (p.t2 != null && Number.isFinite(p.t2)) n.t2 = round(Math.max(0, p.t2));
  if (p.drawing?.s?.length) n.dw = JSON.stringify(p.drawing);
  if (p.rev) n.rv = String(p.rev).slice(0, 200);
  if (p.decision === 'approved' || p.decision === 'changes') n.dc = p.decision;
  return n;
}

export function replyPayload(text, me, { action = null, at = null } = {}) {
  const r = { by: me.uid, nm: String(me.name || 'Someone').slice(0, 120), at: at ?? SERVER_TIME };
  if (me.photo && String(me.photo).length <= 600) r.ph = String(me.photo);
  if (text) r.tx = String(text).trim().slice(0, 8000);
  if (action) r.ac = action;
  return r;
}

// Put / patch a value at a path inside a plain object tree (how the stream's events apply).
export function applyAt(root, path, data, { merge = false } = {}) {
  const parts = String(path || '/').split('/').filter(Boolean);
  if (merge) {
    let out = root && typeof root === 'object' ? root : {};
    for (const [k, v] of Object.entries(data || {})) out = applyAt(out, [...parts, k].join('/'), v);
    return out;
  }
  if (!parts.length) return data && typeof data === 'object' ? data : {};
  const top = root && typeof root === 'object' ? root : {};
  let o = top;
  for (const k of parts.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  const last = parts[parts.length - 1];
  if (data === null || data === undefined) delete o[last];
  else o[last] = data;
  return top;
}

// What is new from other people between two snapshots: notes, replies and decisions.
export function freshBetween(before, after, uid) {
  const out = [];
  for (const [id, c] of after) {
    const prev = before.get(id);
    if (!prev) {
      if (!c.author.me) out.push(c);
      continue;
    }
    const seen = new Set(prev.replies.map((r) => r.id));
    const last = c.replies.filter((r) => !seen.has(r.id) && !r.author.me && r.text).at(-1);
    if (last) out.push({ ...c, replyFrom: last.author.name });
  }
  return out;
}

// Replies from other people that came into the threads of Drive comments, named by the
// Drive comment they answer (the review screen's toast opens that comment).
export function freshInThreads(before, after) {
  const out = [];
  for (const [driveId, th] of after) {
    const seen = new Set((before.get(driveId)?.replies || []).map((r) => r.id));
    const last = th.replies.filter((r) => !seen.has(r.id) && !r.author.me && r.text).at(-1);
    if (last) out.push({ id: driveId, author: last.author, replyFrom: last.author.name, decision: null, t: th.t, replies: [] });
  }
  return out;
}

export class LiveError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// The notes of one file, kept current by the stream. Same methods as the other stores
// (lib/stores.js). token({ force }) -> { uid, idToken, db } (the service worker's).
export class LiveStore extends EventTarget {
  constructor({ room, me, ctx = {}, token }) {
    super();
    this.kind = 'live';
    this.room = room;
    this.me = { name: me?.name || 'You', photo: me?.photo || null, uid: null };
    this.ctx = ctx;
    this.tokenFn = token;
    this.canComment = true;
    this.raw = {};
    this.items = new Map();
    this.threads = new Map(); // Drive comment ID -> its thread (a comment of replies)
    this.ready = false;
    this.closed = false;
    this.es = null;
    this.retry = 0;
  }
  list() {
    return [...this.items.values()];
  }
  get(id) {
    return this.items.get(id);
  }
  emit(detail = {}) {
    this.dispatchEvent(new CustomEvent('change', { detail }));
  }
  // what you just wrote, for email alerts (lib/alerts.js): { note, reply?, edit?, gone? }
  wrote(detail) {
    this.dispatchEvent(new CustomEvent('wrote', { detail }));
  }
  async token(force = false) {
    const t = await this.tokenFn({ force });
    this.me.uid = t.uid;
    return t;
  }
  // the thread of a Drive comment (its replies and done-ticks made here), or null
  thread(driveId) {
    return this.threads.get(driveId) || null;
  }
  rebuild() {
    const next = new Map();
    const threads = new Map();
    for (const [id, n] of Object.entries(this.raw || {})) {
      if (!n || typeof n !== 'object' || !n.by) continue;
      const c = liveComment(id, n, { uid: this.me.uid, versions: this.ctx.versions });
      // a thread isn't a note of its own: its replies show under the Drive comment
      const of = threadOf(id);
      if (of) threads.set(of, c);
      else next.set(id, c);
    }
    const fresh = this.ready ? [...freshBetween(this.items, next, this.me.uid), ...freshInThreads(this.threads, threads)] : [];
    this.items = next;
    this.threads = threads;
    return fresh;
  }

  // Opens the stream; resolves once the first copy of the notes is in.
  load() {
    if (this.loading) return this.loading;
    this.loading = new Promise((resolve, reject) => {
      this.onFirst = resolve;
      this.onFail = reject;
    });
    this.connect();
    return this.loading;
  }
  async connect(force = false) {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    this.es?.close();
    this.es = null;
    let t;
    try {
      t = await this.token(force);
    } catch (e) {
      this.onFail?.(e);
      // a build without live notes set up has nothing to wait for
      return e?.code === 'off' ? null : this.later();
    }
    if (this.closed) return;
    const url = `${t.db}/r/${this.room}/n.json?auth=${encodeURIComponent(t.idToken)}`;
    let es;
    try {
      es = new EventSource(url);
    } catch (e) {
      this.onFail?.(new LiveError('network', 'ReviewDrop couldn’t reach its live notes.'));
      return this.later();
    }
    this.es = es;
    const take = (merge) => (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      this.raw = applyAt(this.raw, m.path, m.data, { merge });
      const fresh = this.rebuild();
      this.retry = 0;
      if (!this.ready) {
        this.ready = true;
        this.onFirst?.();
        this.onFirst = this.onFail = null;
        this.emit({ reason: 'ready' });
      } else this.emit({ reason: 'live', fresh });
    };
    es.addEventListener('put', take(false));
    es.addEventListener('patch', take(true));
    // the sign-in ran out (after an hour): open again with a fresh one
    es.addEventListener('auth_revoked', () => this.connect(true));
    // the rules turned the room down
    es.addEventListener('cancel', () => {
      es.close();
      this.onFail?.(new LiveError('denied', 'ReviewDrop wasn’t let into this file’s live notes.'));
      this.later(60_000);
    });
    es.onerror = () => {
      // a closed stream (refused, or its token ran out) is opened again by hand; one that
      // only dropped reconnects by itself, and the database sends the notes again
      if (es.readyState === EventSource.CLOSED && this.es === es) {
        this.onFail?.(new LiveError('network', 'ReviewDrop couldn’t reach its live notes.'));
        this.later();
      }
    };
  }
  later(ms) {
    if (this.closed) return;
    const wait = ms ?? Math.min(60_000, 2000 * 2 ** this.retry++);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(true), wait);
  }
  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.es?.close();
    this.es = null;
  }

  // ---------------------------------------------------------------- writes
  async write(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      const t = await this.token(attempt > 0);
      const url = `${t.db}/r/${this.room}/n${path}.json?auth=${encodeURIComponent(t.idToken)}&print=silent`;
      let r;
      try {
        r = await fetch(url, {
          method,
          headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          credentials: 'omit',
          signal: AbortSignal.timeout(15000),
        });
      } catch {
        throw new LiveError('network', 'ReviewDrop couldn’t reach its live notes. Check the connection and try again.');
      }
      if (r.ok) return;
      let msg = '';
      try {
        msg = (await r.json()).error || '';
      } catch {}
      if (r.status === 401 && attempt === 0 && !/permission/i.test(msg)) continue; // token ran out: once more with a new one
      if (r.status === 401 || /permission/i.test(msg)) throw new LiveError('denied', 'Only the person who wrote a note can change it.');
      throw new LiveError('server', `ReviewDrop couldn’t save that (${msg || `error ${r.status}`}). Try again.`);
    }
  }
  // shown at once; the stream then brings the copy the database keeps
  local(path, data, merge = false) {
    this.raw = applyAt(this.raw, path, data, { merge });
    this.rebuild();
  }
  stamp(v) {
    // the server's clock stands in as "now" until the stream brings the real time
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = x && x['.sv'] === 'timestamp' ? Date.now() : this.stamp(x);
      return o;
    }
    return v;
  }

  async add(p) {
    if (!this.me.uid) await this.token();
    const id = newId();
    const n = notePayload(p, this.me);
    await this.write('PUT', `/${id}`, n);
    this.local(`/${id}`, this.stamp(n));
    this.emit({ reason: 'add', id });
    this.wrote({ note: id });
    return this.items.get(id);
  }
  decide({ st, note = '', rev = null }) {
    return this.add({ text: note, rev, decision: st });
  }
  // A note kept on this computer (offline, or from before live notes) goes live under
  // its own ID, so doing it twice changes nothing.
  async importNote(c) {
    if (!this.me.uid) await this.token();
    const at = Date.parse(c.createdTime) || Date.now();
    const n = notePayload({ text: c.text, t: c.t, t2: c.t2, fps: c.fps, drawing: c.drawing, rev: c.rev }, this.me, { at: Math.min(at, Date.now()) });
    if (c.resolved) n.dn = true;
    const rp = {};
    for (const r of c.replies || []) {
      if (!r.text && !r.action) continue;
      rp[/^[\w-]{8,40}$/.test(r.id) ? r.id : newId()] = replyPayload(r.text, this.me, { action: r.action || null, at: Math.min(Date.parse(r.createdTime) || at, Date.now()) });
    }
    if (Object.keys(rp).length) n.rp = rp;
    const id = /^[\w-]{8,40}$/.test(c.id) ? c.id : newId();
    await this.write('PUT', `/${id}`, n);
    this.local(`/${id}`, this.stamp(n));
    return id;
  }
  async edit(id, text) {
    const patch = { tx: String(text).trim().slice(0, 8000), ed: SERVER_TIME, up: SERVER_TIME };
    await this.write('PATCH', `/${id}`, patch);
    this.local(`/${id}`, this.stamp(patch), true);
    this.emit({ reason: 'edit', id });
    this.wrote({ note: id, edit: true });
  }
  async remove(id) {
    await this.write('DELETE', `/${id}`);
    this.local(`/${id}`, null);
    this.emit({ reason: 'remove', id });
    this.wrote({ note: id, gone: true });
  }
  async reply(id, text) {
    const rid = newId();
    const patch = { [`rp/${rid}`]: replyPayload(text, this.me), up: SERVER_TIME };
    await this.write('PATCH', `/${id}`, patch);
    this.local(`/${id}`, this.stamp(patch), true);
    this.emit({ reason: 'reply', id });
    this.wrote({ note: id, reply: rid });
  }
  async editReply(id, rid, text) {
    const patch = { [`rp/${rid}/tx`]: String(text).trim().slice(0, 8000), [`rp/${rid}/ed`]: SERVER_TIME, up: SERVER_TIME };
    await this.write('PATCH', `/${id}`, patch);
    this.local(`/${id}`, this.stamp(patch), true);
    this.emit({ reason: 'reply-edit', id });
    this.wrote({ note: id, reply: rid, edit: true });
  }
  async removeReply(id, rid) {
    await this.write('DELETE', `/${id}/rp/${rid}`);
    this.local(`/${id}/rp/${rid}`, null);
    this.emit({ reason: 'reply-remove', id });
    this.wrote({ note: id, reply: rid, gone: true });
  }
  async setResolved(id, resolved) {
    const rid = newId();
    const patch = { dn: !!resolved, [`rp/${rid}`]: replyPayload('', this.me, { action: resolved ? 'resolve' : 'reopen' }), up: SERVER_TIME };
    await this.write('PATCH', `/${id}`, patch);
    this.local(`/${id}`, this.stamp(patch), true);
    this.emit({ reason: 'resolve', id });
  }

  // ------------------------------------------- threads on Drive comments
  // A reply to a Drive comment from someone Drive takes no comments from. seed: the
  // comment's { t, fps }, kept when the thread opens.
  async threadReply(driveId, text, seed = {}) {
    if (!this.me.uid) await this.token();
    const rid = newId();
    await this.toThread(driveId, { [`rp/${rid}`]: replyPayload(text, this.me) }, seed);
    this.emit({ reason: 'reply', id: driveId });
    this.wrote({ note: threadKey(driveId), reply: rid });
  }
  async threadResolve(driveId, resolved, seed = {}) {
    if (!this.me.uid) await this.token();
    await this.toThread(driveId, { dn: !!resolved, [`rp/${newId()}`]: replyPayload('', this.me, { action: resolved ? 'resolve' : 'reopen' }) }, seed);
    this.emit({ reason: 'resolve', id: driveId });
  }
  async toThread(driveId, add, seed) {
    const key = threadKey(driveId);
    if (!key) throw new LiveError('id', 'ReviewDrop can’t add to this Drive comment.');
    const patch = { ...add, up: SERVER_TIME };
    // The first reply opens the thread. Someone who opened it a moment before makes the
    // database turn that down (a thread's opener and time never change): add to theirs.
    if (!this.raw?.[key]?.by) {
      const open = { ...threadPayload(this.me, seed), ...patch };
      try {
        await this.write('PATCH', `/${key}`, open);
        this.local(`/${key}`, this.stamp(open), true);
        return;
      } catch (e) {
        if (e.code !== 'denied') throw e;
      }
    }
    await this.write('PATCH', `/${key}`, patch);
    this.local(`/${key}`, this.stamp(patch), true);
  }
  async poll() {
    return [];
  }
}

// ---------------------------------------------------------------- background check
// Notes and replies other people wrote on a file after `since` (ms), for the service
// worker's minute check. One REST read of the notes changed since then.
export async function liveChangesSince({ db, idToken, uid, room, since }) {
  const q = new URLSearchParams({ orderBy: '"up"', startAt: String(Math.max(0, since)), auth: idToken });
  const r = await fetch(`${db}/r/${room}/n.json?${q}`, { credentials: 'omit', signal: AbortSignal.timeout(15000) });
  if (r.status === 401) throw new LiveError('auth', 'Live notes need a new sign-in.');
  if (!r.ok) throw new LiveError('server', `Live notes answered ${r.status}`);
  const all = (await r.json()) || {};
  const out = [];
  for (const [id, n] of Object.entries(all)) {
    if (!n?.by) continue;
    // a thread's replies answer its Drive comment (the alert opens that); the thread
    // itself is no new note
    const of = threadOf(id);
    const c = liveComment(of ?? id, n, { uid });
    if (!of && !c.author.me && (n.at ?? 0) > since) out.push({ type: c.decision ? c.decision : 'comment', c, at: n.at });
    for (const rep of c.replies) {
      if (rep.author.me || !rep.text) continue;
      const at = Date.parse(rep.createdTime);
      if (at > since) out.push({ type: 'reply', c, r: rep, at });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

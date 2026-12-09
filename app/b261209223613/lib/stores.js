// Where comments live.
//  DriveStore: real Google Drive comments on the file (written in Drive, or by
//              ReviewDrop before 1.3.0); shown beside the live notes.
//  LocalStore: notes kept in the extension's storage on this computer: a file
//              reviewed from this computer, or notes on a Drive file waiting to go
//              live (written offline, or before 1.3.0).
//  LiveStore:  (lib/live.js) the file's live notes: everyone who opens it in
//              ReviewDrop sees them as they are written, view-only files included.
//  NotesStore: what a Drive file shows (1.3.0+): the three together; new notes and
//              decisions go live. A Drive comment you can't answer in Drive (a view-only
//              file) is replied to and ticked done in the live notes (1.3.1): its thread
//              shows under it.

import { decodeComment, encodeComment, encodeDecision, prefixFor, person, inferRevision } from './codec.js';
import { threadKey } from './live.js';

class Store extends EventTarget {
  constructor() {
    super();
    this.items = new Map();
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
}

export class DriveStore extends Store {
  constructor(drive, file, ctx) {
    super();
    this.kind = 'drive';
    this.drive = drive;
    this.fileId = file.id;
    this.ctx = ctx; // { fps, dropFrame, duration, versions, me }
    this.canComment = file.capabilities?.canComment !== false;
    this.lastPoll = 0;
    this.anchorRejected = false;
  }
  decode(raw) {
    const c = decodeComment(raw, { fps: this.ctx.fps, duration: this.ctx.duration });
    if (!c.rev && this.ctx.versions?.length > 1) {
      c.rev = inferRevision(c.createdTime, this.ctx.versions);
      c.revInferred = true;
    }
    return c;
  }
  async load() {
    const started = Date.now();
    const raw = await this.drive.comments(this.fileId);
    this.items.clear();
    for (const r of raw) if (!r.deleted) this.items.set(r.id, this.decode(r));
    this.lastPoll = started;
    this.emit({ reason: 'load' });
  }
  async poll() {
    if (!this.lastPoll) return this.load();
    const started = Date.now();
    const since = new Date(this.lastPoll - 15_000).toISOString();
    const raw = await this.drive.comments(this.fileId, { startModifiedTime: since, includeDeleted: true });
    const fresh = [];
    let changed = false;
    for (const r of raw) {
      const prev = this.items.get(r.id);
      if (r.deleted) {
        if (prev) {
          this.items.delete(r.id);
          changed = true;
        }
        continue;
      }
      if (prev && prev.modifiedTime === r.modifiedTime && (prev.replies.length === (r.replies || []).filter((x) => !x.deleted).length)) continue;
      const c = this.decode(r);
      if (!prev && !c.author.me) fresh.push(c);
      else if (prev && c.replies.length > prev.replies.length) {
        const last = c.replies[c.replies.length - 1];
        if (!last.author.me && last.text) fresh.push({ ...c, replyFrom: last.author.name });
      }
      this.items.set(r.id, c);
      changed = true;
    }
    this.lastPoll = started;
    if (changed) this.emit({ reason: 'poll', fresh });
    return fresh;
  }
  async add(p) {
    const enc = encodeComment({ ...p, fps: p.t != null ? p.fps ?? this.ctx.fps : null, dropFrame: this.ctx.dropFrame });
    let raw;
    try {
      raw = await this.drive.createComment(this.fileId, this.anchorRejected ? { content: enc.content } : enc);
    } catch (e) {
      // Fallback if Drive ever refuses the anchor: keep the comment, lose the drawing.
      if (e.status === 400 && !this.anchorRejected) {
        this.anchorRejected = true;
        raw = await this.drive.createComment(this.fileId, { content: enc.content });
      } else throw e;
    }
    const c = this.decode(raw);
    if (this.anchorRejected && p.rev && !c.rev) c.rev = p.rev;
    this.items.set(c.id, c);
    this.emit({ reason: 'add', id: c.id });
    return c;
  }
  // A reviewer's Approve / Request changes on a version (a Drive comment, see codec.js).
  async decide({ st, note = '', rev = null }) {
    const raw = await this.drive.createComment(this.fileId, encodeDecision({ st, note, rev }));
    const c = this.decode(raw);
    if (!c.decision) c.decision = st; // Drive dropped the anchor: still show it
    if (!c.rev) c.rev = rev;
    this.items.set(c.id, c);
    this.emit({ reason: 'add', id: c.id });
    return c;
  }
  async edit(id, text) {
    const c = this.items.get(id);
    const prefix = c.prefix || (c.t != null ? prefixFor({ t: c.t, t2: c.t2, fps: c.fps || this.ctx.fps, dropFrame: this.ctx.dropFrame }) : '');
    const raw = await this.drive.updateComment(this.fileId, id, { content: prefix + text.trim() });
    const next = this.decode(raw);
    if (!next.drawing && c.drawing) next.drawing = c.drawing;
    this.items.set(id, next);
    this.emit({ reason: 'edit', id });
  }
  async remove(id) {
    await this.drive.deleteComment(this.fileId, id);
    this.items.delete(id);
    this.emit({ reason: 'remove', id });
  }
  async reply(id, text) {
    const r = await this.drive.createReply(this.fileId, id, { content: text.trim() });
    const c = this.items.get(id);
    c.replies.push({ id: r.id, author: person(r.author), createdTime: r.createdTime, modifiedTime: r.modifiedTime, text: r.content || '', action: r.action || null });
    c.modifiedTime = r.modifiedTime || c.modifiedTime;
    this.emit({ reason: 'reply', id });
  }
  async editReply(id, rid, text) {
    const r = await this.drive.updateReply(this.fileId, id, rid, { content: text.trim() });
    const c = this.items.get(id);
    const rep = c.replies.find((x) => x.id === rid);
    if (rep) rep.text = r.content || text;
    this.emit({ reason: 'reply-edit', id });
  }
  async removeReply(id, rid) {
    await this.drive.deleteReply(this.fileId, id, rid);
    const c = this.items.get(id);
    c.replies = c.replies.filter((x) => x.id !== rid);
    this.emit({ reason: 'reply-remove', id });
  }
  async setResolved(id, resolved) {
    const c = this.items.get(id);
    const r = await this.drive.createReply(this.fileId, id, { action: resolved ? 'resolve' : 'reopen' });
    c.resolved = resolved;
    c.replies.push({ id: r.id, author: person(r.author), createdTime: r.createdTime, text: r.content || '', action: r.action || (resolved ? 'resolve' : 'reopen') });
    this.emit({ reason: 'resolve', id });
  }
}

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

export class LocalStore extends Store {
  constructor(key, me) {
    super();
    this.kind = 'local';
    this.key = `local:${key}`;
    this.me = { name: me?.name || 'You', photo: me?.photo || null, me: true };
    this.canComment = true;
  }
  async load() {
    const r = await chrome.storage.local.get(this.key);
    this.items.clear();
    for (const c of r[this.key] || []) this.items.set(c.id, c);
    this.emit({ reason: 'load' });
  }
  async poll() {
    return [];
  }
  async save() {
    if (this.items.size) await chrome.storage.local.set({ [this.key]: this.list() });
    else await chrome.storage.local.remove(this.key);
  }
  async add(p) {
    const now = new Date().toISOString();
    const c = {
      id: uid(),
      author: this.me,
      createdTime: now,
      modifiedTime: now,
      text: (p.text || '').trim(),
      prefix: '',
      t: p.t ?? null,
      t2: p.t2 ?? null,
      f: p.f ?? null,
      fps: p.fps ?? null,
      drawing: p.drawing || null,
      rev: p.rev ?? null,
      resolved: false,
      replies: [],
      source: 'local',
    };
    this.items.set(c.id, c);
    await this.save();
    this.emit({ reason: 'add', id: c.id });
    return c;
  }
  async edit(id, text) {
    const c = this.items.get(id);
    c.text = text.trim();
    c.modifiedTime = new Date().toISOString();
    await this.save();
    this.emit({ reason: 'edit', id });
  }
  async remove(id) {
    this.items.delete(id);
    await this.save();
    this.emit({ reason: 'remove', id });
  }
  async reply(id, text) {
    const c = this.items.get(id);
    c.replies.push({ id: uid(), author: this.me, createdTime: new Date().toISOString(), text: text.trim(), action: null });
    await this.save();
    this.emit({ reason: 'reply', id });
  }
  async editReply(id, rid, text) {
    const rep = this.items.get(id).replies.find((x) => x.id === rid);
    if (rep) rep.text = text.trim();
    await this.save();
    this.emit({ reason: 'reply-edit', id });
  }
  async removeReply(id, rid) {
    const c = this.items.get(id);
    c.replies = c.replies.filter((x) => x.id !== rid);
    await this.save();
    this.emit({ reason: 'reply-remove', id });
  }
  async setResolved(id, resolved) {
    const c = this.items.get(id);
    c.resolved = resolved;
    c.replies.push({ id: uid(), author: this.me, createdTime: new Date().toISOString(), text: '', action: resolved ? 'resolve' : 'reopen' });
    await this.save();
    this.emit({ reason: 'resolve', id });
  }
}

export class NotesStore extends Store {
  // live: LiveStore (the file's live notes, lib/live.js), where new notes go while it is
  // reachable; local: LocalStore (notes kept on this computer: from before live notes, or
  // written while live notes were out of reach; they go live as soon as it is back);
  // drive: DriveStore (comments already in Google Drive on the file, shown beside them).
  constructor({ local, drive, live = null }) {
    super();
    this.local = local;
    this.drive = drive;
    this.live = live;
    this.ctx = drive.ctx;
    this.canComment = true;
    this.liveOn = false;
    const fwd = (e) => this.emit(e.detail);
    local.addEventListener('change', fwd);
    drive.addEventListener('change', fwd);
    live?.addEventListener('change', (e) => {
      // live notes came back after a slow start or a drop: what waited here goes up now
      if (e.detail?.reason === 'ready' && !this.liveOn) return this.onLiveReady();
      this.emit(e.detail);
    });
  }
  // 'live' while new notes go live; 'local' while they wait on this computer
  get kind() {
    return this.liveOn ? 'live' : 'local';
  }
  get anchorRejected() {
    return this.drive.anchorRejected;
  }
  list() {
    return [...(this.live?.list() || []), ...this.local.list(), ...this.drive.list().map((c) => this.withThread(c))];
  }
  get(id) {
    return this.live?.get(id) || this.local.get(id) || this.withThread(this.drive.get(id));
  }
  // A Drive comment with its live thread: the replies and done-ticks of people Drive
  // takes no comments from, in time order among Drive's own. The latest done or reopen,
  // in Drive or live, says whether it is done. A copy: Drive's own stays as Drive has it.
  withThread(c) {
    const th = c && this.live?.thread?.(c.id);
    if (!th?.replies?.length) return c;
    const at = (r) => Date.parse(r.createdTime) || 0;
    const replies = [...c.replies, ...th.replies].sort((a, b) => at(a) - at(b));
    const acts = replies.filter((r) => r.action === 'resolve' || r.action === 'reopen');
    return { ...c, replies, resolved: acts.length ? acts.at(-1).action === 'resolve' : c.resolved };
  }
  // which store holds a note
  owner(id) {
    if (this.live?.get(id)) return this.live;
    return this.local.get(id) ? this.local : this.drive;
  }
  // may you reply to it and tick it done: live notes and your own notes always; Drive
  // comments when Drive lets you comment, or else through the live notes (their thread)
  canAct(id) {
    if (this.live?.get(id) || this.local.get(id)) return true;
    return this.drive.canComment || this.threadable(id);
  }
  threadable(id) {
    return !!(this.liveOn && this.live?.threadReply && threadKey(id));
  }
  // a reply or tick on this Drive comment goes to its live thread (Drive won't take it)
  viaThread(id) {
    return !this.live?.get(id) && !this.local.get(id) && !!this.drive.get(id) && !this.drive.canComment && this.threadable(id);
  }
  // is this reply one in the Drive comment's live thread (changed there, not in Drive)
  inThread(id, rid) {
    return !!this.live?.thread?.(id)?.replies.some((r) => r.id === rid);
  }
  // what a new thread keeps of its Drive comment: where it is
  seedOf(id) {
    const c = this.drive.get(id);
    return { t: c?.t ?? null, fps: c?.fps || this.ctx?.fps || null };
  }
  // kept on this computer only (not shared yet)
  isPrivate(id) {
    return !!this.local.get(id);
  }
  isLive(id) {
    return !!this.live?.get(id);
  }
  async load({ wait = 12_000 } = {}) {
    await this.local.load();
    try {
      await this.drive.load();
      this.driveOff = false;
    } catch (e) {
      if (e.auth) throw e;
      // a viewer may not be allowed to list the file's comments: there are none to show
      this.driveOff = true;
    }
    if (!this.live) return;
    const first = this.live.load();
    first.catch(() => {}); // a slow start is retried by the live store itself
    try {
      await Promise.race([first, new Promise((_, no) => setTimeout(() => no(new Error('slow')), wait))]);
      this.liveOn = true;
      await this.moveLocal();
    } catch (e) {
      this.liveOn = false;
      this.liveError = e;
    }
  }
  async onLiveReady() {
    this.liveOn = true;
    this.liveError = null;
    try {
      await this.moveLocal();
    } catch {}
    this.emit({ reason: 'mode' });
  }
  // Notes kept on this computer go live, oldest first, with their replies and ticks.
  async moveLocal() {
    if (!this.live || this.moving) return 0;
    const mine = this.local.list().sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime));
    if (!mine.length) return 0;
    this.moving = true;
    let n = 0;
    try {
      for (const c of mine) {
        await this.live.importNote(c);
        await this.local.remove(c.id);
        n++;
      }
    } finally {
      this.moving = false;
    }
    this.moved = (this.moved || 0) + n;
    this.emit({ reason: 'moved', n });
    return n;
  }
  async poll() {
    if (this.driveOff) return [];
    return this.drive.poll();
  }
  add(p) {
    return this.liveOn ? this.live.add(p) : this.local.add(p);
  }
  // Approve / Request changes: live, so view-only reviewers can decide too. Without
  // live notes, a Drive comment when Drive takes comments from you.
  decide(x) {
    if (this.liveOn) return this.live.decide(x);
    if (this.drive.canComment) return this.drive.decide(x);
    throw new Error('ReviewDrop can’t reach its live notes right now. Check the connection and try again.');
  }
  edit(id, text) {
    return this.owner(id).edit(id, text);
  }
  remove(id) {
    return this.owner(id).remove(id);
  }
  reply(id, text) {
    if (this.viaThread(id)) return this.live.threadReply(id, text, this.seedOf(id));
    return this.owner(id).reply(id, text);
  }
  editReply(id, rid, text) {
    if (this.inThread(id, rid)) return this.live.editReply(threadKey(id), rid, text);
    return this.owner(id).editReply(id, rid, text);
  }
  removeReply(id, rid) {
    if (this.inThread(id, rid)) return this.live.removeReply(threadKey(id), rid);
    return this.owner(id).removeReply(id, rid);
  }
  setResolved(id, resolved) {
    if (this.viaThread(id)) return this.live.threadResolve(id, resolved, this.seedOf(id));
    return this.owner(id).setResolved(id, resolved);
  }
  close() {
    this.live?.close();
  }
}

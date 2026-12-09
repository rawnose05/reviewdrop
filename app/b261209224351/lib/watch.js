// Background watch, run by the service worker: every minute it looks at the
// Drive files you review (the ones you opened, sent for review, or that were
// shared with you) and turns other people's new comments, replies, approvals and
// versions into a toolbar badge, an Activity list and desktop alerts, even while
// ReviewDrop is closed. It reads Drive comments and the files' live notes (lib/live.js);
// it changes nothing.
//
// chrome.storage.local:
//   watch      { [fileId]: { id, name, mime, kind, role, addedAt, touchedAt, lastCheck, known, head, decision, status, seenAt, sent, sharedBy, gone } }
//   activity   [ { id, fileId, name, kind, who, text, cid, at, read } ]  newest first
//   watchMeta  { lastShared, lastRun, authProblem }

import { Drive } from './drive.js';
import { getToken } from './auth.js';
import { MEDIA_Q, FOLDER_MIME } from './config.js';
import { collectEvents, effectiveStatus, summarize, mergeActivity, unreadCount, decisionRecord } from './activity.js';
import { liveToken } from './fbauth.js';
import { roomFor, liveChangesSince } from './live.js';

export const ALARM = 'rd-check';
const MAX_WATCH = 40;
const MAX_ACTIVITY = 60;
const PER_RUN = 25;
const FILE_FIELDS = 'id,name,mimeType,createdTime,headRevisionId,modifiedTime,trashed,properties,lastModifyingUser(displayName,me),capabilities(canEdit,canComment)';
const COMMENT_FIELDS =
  'id,createdTime,modifiedTime,author(displayName,me),content,anchor,resolved,deleted,replies(id,createdTime,author(displayName,me),content,action,deleted)';

const drive = new Drive({ token: async ({ force }) => (await getToken({ force })).access_token });
const nowIso = () => new Date().toISOString();
const ms = (iso) => Date.parse(iso || '') || 0;

// one writer at a time for watch/activity (pages, alerts and the timer all change them)
let queue = Promise.resolve();
function locked(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}
async function load() {
  const r = await chrome.storage.local.get(['watch', 'activity', 'watchMeta', 'account', 'settings']);
  return { watch: r.watch || {}, activity: r.activity || [], meta: r.watchMeta || {}, account: r.account || null, settings: r.settings || {} };
}

export async function ensureAlarm() {
  const a = await chrome.alarms.get(ALARM);
  if (!a) await chrome.alarms.create(ALARM, { periodInMinutes: 1, delayInMinutes: 0.25 });
}

export async function updateBadge() {
  const { activity, account } = await load();
  const n = account ? unreadCount(activity) : 0;
  await chrome.action.setBadgeText({ text: n ? (n > 99 ? '99+' : String(n)) : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#2F6FED' });
  try {
    await chrome.action.setBadgeTextColor?.({ color: '#FFFFFF' });
  } catch {}
}

function prune(watch) {
  const list = Object.values(watch);
  if (list.length <= MAX_WATCH) return watch;
  list.sort((a, b) => ms(b.touchedAt || b.addedAt) - ms(a.touchedAt || a.addedAt));
  return Object.fromEntries(list.slice(0, MAX_WATCH).map((e) => [e.id, e]));
}

function newEntry(file, role, now) {
  return {
    id: file.id,
    name: file.name || 'Untitled',
    mime: file.mimeType || '',
    kind: file.mimeType === FOLDER_MIME ? 'folder' : 'file',
    role: role || 'reviewer',
    addedAt: now,
    touchedAt: now,
    seenAt: now,
    lastCheck: null,
    known: null,
    head: file.headRevisionId || null,
    decision: null,
    status: null,
    sent: [],
  };
}

// Opened in ReviewDrop or sent for review: keep an eye on it from now on.
export function addWatch({ file, role, sent = [], sharedBy = null }) {
  if (!file?.id) return Promise.resolve();
  return locked(async () => {
    const { watch } = await load();
    const now = nowIso();
    const e = watch[file.id] || newEntry(file, role, now);
    e.name = file.name || e.name;
    e.mime = file.mimeType || e.mime;
    if (role === 'editor' || !e.role) e.role = role || e.role;
    e.touchedAt = now;
    e.gone = false;
    if (sent.length) e.sent = [...new Set([...(e.sent || []), ...sent])];
    if (sharedBy) e.sharedBy = sharedBy;
    watch[file.id] = e;
    await chrome.storage.local.set({ watch: prune(watch) });
  });
}

export function removeWatch(fileId) {
  return locked(async () => {
    const { watch, activity } = await load();
    delete watch[fileId];
    await chrome.storage.local.set({ watch, activity: activity.filter((a) => a.fileId !== fileId) });
    await updateBadge();
  });
}

// You are looking at it: its alerts are read.
export function markSeen(fileId) {
  return locked(async () => {
    const { watch, activity } = await load();
    let changed = false;
    if (watch[fileId]) {
      watch[fileId].seenAt = nowIso();
      changed = true;
    }
    for (const a of activity) if (a.fileId === fileId && !a.read) a.read = changed = true;
    if (changed) await chrome.storage.local.set({ watch, activity });
    await updateBadge();
  });
}

export function markRead({ ids, all = false, clear = false } = {}) {
  return locked(async () => {
    let { activity } = await load();
    if (clear) activity = [];
    else for (const a of activity) if (all || ids?.includes(a.id)) a.read = true;
    await chrome.storage.local.set({ activity });
    await updateBadge();
  });
}

// A different Google account signed in: its files are not the old ones.
export function resetWatch() {
  return locked(async () => {
    await chrome.storage.local.remove(['watch', 'activity', 'watchMeta']);
    await updateBadge();
  });
}

async function viewingNow() {
  try {
    const { viewing } = await chrome.storage.session.get('viewing');
    return viewing && Date.now() - viewing.at < 45_000 ? viewing.id : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- the check
let running = null;
export function checkAll({ force = false } = {}) {
  if (!running) running = runCheck({ force }).finally(() => (running = null));
  return running;
}

async function runCheck({ force }) {
  const snap = await load();
  if (!snap.account) return { skipped: 'signed out' };
  try {
    await getToken({ interactive: false });
  } catch {
    await locked(async () => {
      const { meta } = await load();
      await chrome.storage.local.set({ watchMeta: { ...meta, authProblem: true } });
    });
    return { skipped: 'no token' };
  }
  const started = nowIso();
  const now = Date.now();
  // the busiest files first; quiet ones (no activity for a week) every 10 minutes
  const due = Object.values(snap.watch)
    .filter((e) => !e.gone)
    .filter((e) => {
      if (force || !e.lastCheck) return true;
      const quiet = now - ms(e.touchedAt || e.addedAt) > 7 * 86400_000;
      return !quiet || now - ms(e.lastCheck) > 10 * 60_000;
    })
    .sort((a, b) => ms(b.touchedAt || b.addedAt) - ms(a.touchedAt || a.addedAt))
    .slice(0, PER_RUN);

  const results = [];
  for (const e of due) {
    try {
      results.push(await (e.kind === 'folder' ? checkFolder(e, started) : checkFile(e)));
    } catch (err) {
      const status = err?.status || 0;
      results.push({ id: e.id, gone: status === 404 || status === 403, error: err?.message });
    }
  }
  let shared = null;
  try {
    shared = await checkShared(snap.meta);
  } catch {}

  return locked(async () => {
    const { watch, activity, meta, settings } = await load();
    const add = [];
    const byFile = new Map();
    const push = (fileId, name, ev) => {
      const a = { ...ev, fileId, name, read: false };
      add.push(a);
      if (!byFile.has(fileId)) byFile.set(fileId, { name, events: [], kind: ev.openKind || 'file' });
      byFile.get(fileId).events.push(a);
    };
    for (const r of results) {
      const e = watch[r.id];
      if (!e) continue; // removed meanwhile
      if (r.gone) {
        e.gone = true;
        continue;
      }
      if (r.error) continue;
      e.lastCheck = started;
      e.known = [...new Set([...(e.known || []), ...r.known])].slice(-500);
      if (r.name) e.name = r.name;
      if (r.head) e.head = r.head;
      if ('decision' in r) e.decision = r.decision;
      if (r.status) e.status = r.status;
      if (r.role) e.role = e.role === 'editor' ? 'editor' : r.role;
      if (r.events.length) e.touchedAt = r.events.at(-1).at > (e.touchedAt || '') ? r.events.at(-1).at : e.touchedAt;
      for (const ev of r.events) push(ev.fileId || e.id, ev.fileName || e.name, ev);
      for (const child of r.children || []) {
        if (!watch[child.id]) watch[child.id] = { ...newEntry(child, 'reviewer', started), sharedBy: child.by || null };
      }
    }
    if (shared) {
      for (const f of shared.files) {
        if (!watch[f.id]) watch[f.id] = { ...newEntry(f, 'reviewer', started), sharedBy: f.by };
        else watch[f.id].sharedBy = watch[f.id].sharedBy || f.by;
        if (f.event) push(f.id, f.name, f.event);
      }
      meta.lastShared = shared.lastShared;
    }
    meta.lastRun = started;
    meta.authProblem = false;

    // what you are looking at right now is already read, and needs no alert
    const viewing = await viewingNow();
    for (const a of add) if (a.fileId === viewing) a.read = true;

    await chrome.storage.local.set({ watch: prune(watch), activity: mergeActivity(activity, add, MAX_ACTIVITY), watchMeta: meta });
    await updateBadge();

    if (settings.notify !== false) {
      let shown = 0;
      for (const [fileId, { name, events, kind }] of byFile) {
        if (fileId === viewing || shown >= 3) continue;
        shown++;
        await notify(fileId, name, events, kind);
      }
    }
    return { checked: results.length, events: add.length };
  });
}

async function checkFile(e) {
  const file = await drive.get(e.id, FILE_FIELDS);
  if (file.trashed) return { id: e.id, gone: true };
  const first = !Array.isArray(e.known);
  // first look: all comments (to learn what is already there); later: what changed
  const since = first || !e.lastCheck ? undefined : new Date(ms(e.lastCheck) - 5 * 60_000).toISOString();
  const comments = await listComments(e.id, since);
  const r = collectEvents({ entry: e, file, comments });
  // the live notes too: new ones from other people, and their decisions
  const live = await liveCheck(e, file);
  const known = new Set(r.known);
  const events = [...r.events];
  for (const ev of live.events) {
    if (known.has(ev.id)) continue;
    known.add(ev.id);
    events.push(ev);
  }
  events.sort((a, b) => ms(a.at) - ms(b.at));
  let decision = r.decision;
  if (live.decision && (!decision || ms(live.decision.at) >= ms(decision.at))) decision = live.decision;
  return {
    id: e.id,
    name: file.name,
    head: r.head,
    known: [...known].slice(-500),
    decision,
    status: effectiveStatus(file, decision),
    role: file.capabilities?.canEdit ? 'editor' : 'reviewer',
    events,
  };
}

// New live notes, replies and decisions on a file from other people since the last look
// (on the first look: since it was added). Quietly nothing when live notes are off or
// can't be reached: the next minute tries again, and the Drive comments still count.
async function liveCheck(e, file) {
  const none = { events: [], decision: null };
  if (!file.createdTime) return none;
  const first = !Array.isArray(e.known) || !e.lastCheck;
  const since = first ? ms(e.addedAt) : ms(e.lastCheck) - 5 * 60_000;
  let list;
  try {
    const room = await roomFor(file);
    let tok = await liveToken();
    try {
      list = await liveChangesSince({ db: tok.db, idToken: tok.idToken, uid: tok.uid, room, since });
    } catch (err) {
      if (err?.code !== 'auth') throw err;
      tok = await liveToken({ force: true });
      list = await liveChangesSince({ db: tok.db, idToken: tok.idToken, uid: tok.uid, room, since });
    }
  } catch {
    return none;
  }
  const events = [];
  let decision = null;
  for (const x of list) {
    const c = x.c;
    if (x.type === 'reply') {
      events.push({ id: `l:${c.id}:${x.r.id}`, kind: 'reply', who: x.r.author.name, text: x.r.text, cid: c.id, t: c.t, at: x.r.createdTime });
      continue;
    }
    events.push({ id: `l:${c.id}`, kind: x.type, who: c.author.name, text: c.text, cid: c.id, t: c.t, at: c.createdTime });
    const d = decisionRecord(c);
    if (d && (!decision || ms(d.at) >= ms(decision.at))) decision = d;
  }
  return { events, decision };
}

async function listComments(id, startModifiedTime) {
  const out = [];
  let pageToken;
  do {
    const r = await drive.req(`/drive/v3/files/${encodeURIComponent(id)}/comments`, {
      query: { pageSize: 100, pageToken, includeDeleted: !!startModifiedTime, startModifiedTime, fields: `nextPageToken,comments(${COMMENT_FIELDS})` },
    });
    out.push(...(r.comments || []));
    pageToken = r.nextPageToken;
  } while (pageToken && out.length < 2000);
  return out;
}

// New videos dropped into a folder you were sent.
async function checkFolder(e, started) {
  const folder = await drive.get(e.id, 'id,name,trashed');
  if (folder.trashed) return { id: e.id, gone: true };
  const first = !Array.isArray(e.known);
  const since = new Date((first ? ms(e.addedAt) : ms(e.lastCheck)) - 5 * 60_000).toISOString();
  const res = await drive.list({
    q: `'${e.id}' in parents and trashed = false and createdTime > '${since}' and ${MEDIA_Q}`,
    orderBy: 'createdTime',
    pageSize: 50,
    fields: 'id,name,mimeType,createdTime,lastModifyingUser(displayName,me),owners(displayName,me)',
  });
  const known = new Set(e.known || []);
  const events = [];
  const children = [];
  for (const f of res.files || []) {
    if (known.has(f.id)) continue;
    known.add(f.id);
    const by = f.lastModifyingUser || f.owners?.[0] || {};
    if (first || by.me) continue;
    events.push({ id: `a:${f.id}`, kind: 'added', who: by.displayName || 'Someone', text: `In ${folder.name}`, fileId: f.id, fileName: f.name, at: f.createdTime || started });
    children.push({ ...f, by: by.displayName || null });
  }
  return { id: e.id, name: folder.name, known: [...known], events, children };
}

// Files and folders people shared with you (an editor sending you a cut).
async function checkShared(meta) {
  const res = await drive.list({
    q: `sharedWithMe = true and trashed = false and (${MEDIA_Q} or mimeType = '${FOLDER_MIME}')`,
    orderBy: 'sharedWithMeTime desc',
    pageSize: 10,
    fields: 'id,name,mimeType,sharedWithMeTime,headRevisionId,sharingUser(displayName,me),owners(displayName,me)',
  });
  const files = res.files || [];
  const newest = files.reduce((m, f) => (ms(f.sharedWithMeTime) > ms(m) ? f.sharedWithMeTime : m), meta.lastShared || null);
  const out = [];
  if (!meta.lastShared) {
    // first run: the recent ones (last 30 days) are listed under Reviews, without alerts
    for (const f of files.slice(0, 5)) {
      if (Date.now() - ms(f.sharedWithMeTime) > 30 * 86400_000) continue;
      out.push({ ...f, by: (f.sharingUser || f.owners?.[0])?.displayName || null });
    }
    return { files: out, lastShared: newest || nowIso() };
  }
  for (const f of files) {
    if (ms(f.sharedWithMeTime) <= ms(meta.lastShared)) continue;
    const by = (f.sharingUser || f.owners?.[0])?.displayName || 'Someone';
    out.push({
      ...f,
      by,
      event: { id: `s:${f.id}:${f.sharedWithMeTime}`, kind: 'shared', who: by, text: '', at: f.sharedWithMeTime, openKind: f.mimeType === FOLDER_MIME ? 'folder' : 'file' },
    });
  }
  return { files: out, lastShared: newest || meta.lastShared };
}

// The alert's id says what to open when it is clicked: rd|r|<fileId>|<commentId>|<n>
async function notify(fileId, name, events, kind) {
  const { title, message } = summarize(events, name);
  const last = events.at(-1);
  const cid = events.length === 1 && last.cid ? last.cid : '';
  const id = `rd|${kind === 'folder' ? 'f' : 'r'}|${fileId}|${cid}|${Date.now().toString(36)}`;
  try {
    await chrome.notifications.create(id, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title, message: message || ' ', priority: 0 });
  } catch {}
}

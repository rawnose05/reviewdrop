// What changed on a watched Drive file since the last look, in plain terms.
// Pure functions (no chrome.*): the service worker uses them for alerts and the
// toolbar badge, the pages use them for the status pill, the tests call them directly.

import { decodeComment, DECISIONS } from './codec.js';
import { STATUS_KEY, STATUS_AT_KEY } from './config.js';

const ms = (iso) => Date.parse(iso || '') || 0;

// "Maya Client commented on promo.mp4"
export const VERB = {
  comment: 'commented on',
  reply: 'replied on',
  approved: 'approved',
  changes: 'requested changes on',
  version: 'uploaded a new version of',
  shared: 'shared',
  added: 'added',
};
// "Maya Client commented" (the file name is shown on its own line)
export const VERB_SHORT = {
  comment: 'commented',
  reply: 'replied',
  approved: 'approved',
  changes: 'requested changes',
  version: 'uploaded a new version',
  shared: 'shared a file with you',
  added: 'added a file',
};
const FALLBACK = {
  approved: 'Approved this version.',
  changes: 'Asked for changes.',
  version: 'Open it in ReviewDrop to watch it.',
  shared: 'Open it in ReviewDrop to review it.',
  added: 'Open it in ReviewDrop to review it.',
};
export const eventText = (e) => (e.text || '').trim() || FALLBACK[e.kind] || '';

export function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t;
}

// A decoded decision comment -> the small record kept with a watched file.
export function decisionRecord(c) {
  if (!c?.decision) return null;
  return { id: c.id, st: c.decision, by: c.author?.name || 'Someone', me: !!c.author?.me, at: c.createdTime, rev: c.rev || null, note: c.text || '' };
}

// The newest decision that is about the current version (decoded comments).
export function newestDecision(decoded, head) {
  let best = null;
  for (const c of decoded) {
    if (!c.decision || c.deleted) continue;
    if (head && c.rev && c.rev !== head) continue;
    if (!best || ms(c.createdTime) > ms(best.createdTime)) best = c;
  }
  return decisionRecord(best);
}

// The status to show: the editor's status property, unless a reviewer decided
// on this version after the status was last set.
export function effectiveStatus(file, decision) {
  const props = file?.properties || {};
  const id = props[STATUS_KEY] || 'none';
  const at = props[STATUS_AT_KEY] || null;
  const head = file?.headRevisionId || null;
  const forHead = decision && (!decision.rev || !head || decision.rev === head);
  if (forHead && DECISIONS[decision.st] && (!at || ms(decision.at) > ms(at))) {
    return { id: decision.st, at: decision.at, by: decision.by, me: decision.me, note: decision.note || '', decided: true };
  }
  return { id, at, decided: false };
}

// Compare a fresh look at a file with what we knew before.
//   entry:    { known: [ids] | null (first look), head, decision, addedAt }
//   file:     files.get result (headRevisionId, lastModifyingUser, modifiedTime, properties)
//   comments: raw Drive comments (all of them on the first look, else the ones changed since)
// Returns the events from other people plus the new state to store.
export function collectEvents({ entry = {}, file = null, comments = [] }) {
  const first = !Array.isArray(entry.known);
  const known = new Set(entry.known || []);
  // Nothing written before we started watching counts as new. On the first look
  // that is the only test (everything is unknown); later the known ids decide and
  // this is a safety net with a minute of slack.
  const since = entry.addedAt ? ms(entry.addedAt) - (first ? 0 : 60_000) : first ? Infinity : 0;
  const events = [];
  let decision = entry.decision || null;
  for (const raw of comments) {
    if (raw.deleted) {
      if (decision && decision.id === raw.id) decision = null;
      continue;
    }
    const c = decodeComment(raw);
    if (c.decision) {
      const d = decisionRecord(c);
      if (!decision || ms(d.at) >= ms(decision.at)) decision = d;
    }
    const fresh = !known.has(raw.id) && ms(raw.createdTime) > since;
    known.add(raw.id);
    if (fresh && !raw.author?.me) {
      events.push({
        id: raw.id,
        kind: c.decision || 'comment',
        who: c.author.name,
        text: c.decision ? c.text : raw.content || '',
        cid: raw.id,
        t: c.t,
        at: raw.createdTime,
      });
    }
    for (const r of raw.replies || []) {
      if (r.deleted) continue;
      const rFresh = !known.has(r.id) && ms(r.createdTime) > since;
      known.add(r.id);
      if (rFresh && !r.author?.me && (r.content || '').trim()) {
        events.push({ id: r.id, kind: 'reply', who: r.author?.displayName || 'Someone', text: r.content, cid: raw.id, t: c.t, at: r.createdTime });
      }
    }
  }
  const head = file?.headRevisionId || entry.head || null;
  if (entry.head && file?.headRevisionId && file.headRevisionId !== entry.head && !file.lastModifyingUser?.me) {
    events.push({
      id: `v:${file.headRevisionId}`,
      kind: 'version',
      who: file.lastModifyingUser?.displayName || 'Someone',
      text: '',
      at: file.modifiedTime || new Date().toISOString(),
    });
  }
  events.sort((a, b) => ms(a.at) - ms(b.at));
  return { events, known: [...known].slice(-500), decision, head, first };
}

// One desktop alert for one file's new events.
export function summarize(events, name) {
  if (events.length === 1) {
    const e = events[0];
    return { title: `${e.who} ${VERB[e.kind] || 'updated'} ${name}`, message: clip(eventText(e), 180) };
  }
  return {
    title: `${events.length} updates on ${name}`,
    message: events
      .slice(-3)
      .map((e) => `${e.who}: ${clip(eventText(e) || VERB_SHORT[e.kind], 70)}`)
      .join('\n'),
  };
}

// Newest first, no duplicates (an item you already have keeps its read state), at most `cap` items.
export function mergeActivity(list, add, cap = 60) {
  const seen = new Set();
  const out = [];
  for (const a of [...list, ...add]) {
    const key = `${a.fileId}|${a.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out.sort((x, y) => ms(y.at) - ms(x.at)).slice(0, cap);
}

export const unreadCount = (activity, fileId) => (activity || []).filter((a) => !a.read && (!fileId || a.fileId === fileId)).length;

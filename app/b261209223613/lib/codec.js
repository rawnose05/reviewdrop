// Turns ReviewDrop comments into Google Drive comments and back.
//
// What people see in Drive's own comment panel:   "[00:00:03:12] Logo is too small"
// What ReviewDrop keeps in the comment's anchor:  {"r":"<revisionId>","rd":{"v":1,"t":3.48,"f":87,"fps":25,"d":{...}}}
// Comments typed straight into Drive ("0:12 fix the colour") still land on the
// timeline because the leading timecode is parsed.

import { framesToTC, frameOf, parseLeadingTimecode, stdTime } from './timecode.js';

const round = (n, d = 4) => (n == null ? n : Math.round(n * 10 ** d) / 10 ** d);

export function timeLabel(t, fps, dropFrame) {
  if (t == null) return '';
  if (!fps) return stdTime(t);
  return framesToTC(frameOf(t, fps), fps, { dropFrame });
}

export function prefixFor({ t, t2, fps, dropFrame }) {
  if (t == null) return '';
  const a = timeLabel(t, fps, dropFrame);
  const b = t2 != null ? ` – ${timeLabel(t2, fps, dropFrame)}` : '';
  return `[${a}${b}] `;
}

export function encodeComment({ text, t = null, t2 = null, fps = null, dropFrame = false, drawing = null, rev = null }) {
  const body = (text || '').trim();
  const content = prefixFor({ t, t2, fps, dropFrame }) + (body || (drawing ? '(drawing)' : ''));
  const rd = { v: 1 };
  if (t != null) {
    rd.t = round(t);
    if (fps) {
      rd.f = frameOf(t, fps);
      rd.fps = fps;
    }
  }
  if (t2 != null) rd.t2 = round(t2);
  if (drawing && drawing.s && drawing.s.length) rd.d = drawing;
  const anchor = { rd };
  if (rev) anchor.r = rev;
  return { content, anchor: JSON.stringify(anchor) };
}

// A reviewer's decision on a version ("Approve" / "Request changes") is a Drive
// comment too, so anyone with comment access can make one (file properties need
// edit access). It reads naturally in Drive: "Approved: lovely" / "Changes requested: ...".
export const DECISIONS = {
  approved: 'Approved',
  changes: 'Changes requested',
};
export function encodeDecision({ st, note = '', rev = null }) {
  if (!DECISIONS[st]) throw new Error(`Unknown decision ${st}`);
  const body = (note || '').trim();
  const anchor = { rd: { v: 1, st } };
  if (rev) anchor.r = rev;
  return { content: DECISIONS[st] + (body ? `: ${body}` : ''), anchor: JSON.stringify(anchor) };
}
const DECISION_LEAD = /^\s*(approved|changes requested)\s*(?::\s*)?/i;

const BRACKET = /^\s*\[[^\]]{4,40}\]\s?/;

function parseAnchor(anchor) {
  if (!anchor) return null;
  try {
    const a = JSON.parse(anchor);
    return a && typeof a === 'object' ? a : null;
  } catch {
    return null;
  }
}

const fixPhoto = (u) => (u && u.startsWith('//') ? 'https:' + u : u || null);
export function person(a) {
  return { name: a?.displayName || 'Someone', photo: fixPhoto(a?.photoLink), me: !!a?.me };
}

// Drive comment -> ReviewDrop comment
export function decodeComment(c, { fps = 25, duration = null } = {}) {
  const anchor = parseAnchor(c.anchor);
  const rd = anchor?.rd || null;
  let text = c.content || '';
  let t = null;
  let t2 = null;
  let prefix = '';
  let source = 'drive';
  const decision = rd && DECISIONS[rd.st] ? rd.st : null;
  if (decision) {
    source = 'rd';
    text = text.replace(DECISION_LEAD, '');
  } else if (rd) {
    source = 'rd';
    t = rd.t ?? null;
    t2 = rd.t2 ?? null;
    if (t != null) {
      const m = BRACKET.exec(text);
      if (m) {
        prefix = m[0];
        text = text.slice(m[0].length);
      }
    }
    if (text === '(drawing)' && rd.d) text = '';
  } else {
    const lead = parseLeadingTimecode(text, fps);
    if (lead && (duration == null || lead.t <= duration + 1)) {
      t = lead.t;
      t2 = lead.t2;
      prefix = text.slice(0, text.length - lead.rest.length);
      text = lead.rest;
    }
  }
  const replies = (c.replies || [])
    .filter((r) => !r.deleted)
    .map((r) => ({
      id: r.id,
      author: person(r.author),
      createdTime: r.createdTime,
      modifiedTime: r.modifiedTime,
      text: r.content || '',
      action: r.action || null,
    }));
  return {
    id: c.id,
    author: person(c.author),
    createdTime: c.createdTime,
    modifiedTime: c.modifiedTime,
    text,
    prefix,
    t,
    t2,
    f: rd?.f ?? null,
    fps: rd?.fps ?? null,
    drawing: rd?.d || null,
    rev: anchor?.r || null,
    decision,
    resolved: !!c.resolved,
    deleted: !!c.deleted,
    replies,
    source,
  };
}

// Which version was current when a comment was written (for comments typed in Drive).
export function inferRevision(createdTime, versions) {
  if (!versions?.length || !createdTime) return null;
  const at = Date.parse(createdTime);
  let pick = versions[0].id;
  for (const v of versions) if (Date.parse(v.modifiedTime) <= at + 1000) pick = v.id;
  return pick;
}

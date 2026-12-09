// Frame rates, SMPTE timecode (incl. drop-frame) and parsing of typed timecodes.

export const COMMON_RATES = [23.976, 24, 25, 29.97, 30, 47.952, 48, 50, 59.94, 60, 100, 119.88, 120];
const NTSC = [23.976, 29.97, 47.952, 59.94, 119.88];
const near = (a, b, tol = 0.002) => Math.abs(a - b) < tol;

export function snapRate(r) {
  if (!r || !isFinite(r) || r <= 0) return null;
  let best = null;
  let err = Infinity;
  for (const c of COMMON_RATES) {
    const e = Math.abs(c - r) / c;
    if (e < err) {
      err = e;
      best = c;
    }
  }
  return err < 0.004 ? best : Math.round(r * 1000) / 1000;
}

export const isNtsc = (r) => NTSC.some((x) => near(x, r));
export const timebase = (r) => Math.round(r);
// 23.976 -> 24000/1001 etc.
export const exactRate = (r) => (isNtsc(r) ? (Math.round(r) * 1000) / 1001 : r);
export const isDropRate = (r) => near(r, 29.97) || near(r, 59.94);

export function frameOf(t, fps) {
  if (!isFinite(t)) return 0;
  return Math.max(0, Math.floor(t * exactRate(fps) + 1e-3));
}
// Seek to the middle of a frame so rounding never lands on the neighbour.
export function timeOf(frame, fps) {
  return (frame + 0.5) / exactRate(fps);
}
export function frameStart(frame, fps) {
  return frame / exactRate(fps);
}

const p2 = (n) => String(n).padStart(2, '0');

export function framesToTC(frame, fps, { dropFrame = false } = {}) {
  const tb = timebase(fps);
  let f = Math.max(0, Math.round(frame));
  const df = dropFrame && isDropRate(fps);
  if (df) {
    const drop = Math.round(tb / 15); // 2 for 29.97, 4 for 59.94
    const per10 = Math.round(exactRate(fps) * 600);
    const perMin = tb * 60 - drop;
    const d = Math.floor(f / per10);
    const m = f % per10;
    f += 9 * drop * d + (m > drop ? drop * Math.floor((m - drop) / perMin) : 0);
  }
  const ff = f % tb;
  const s = Math.floor(f / tb);
  return `${p2(Math.floor(s / 3600))}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}${df ? ';' : ':'}${p2(ff)}`;
}

export function tcToFrames(h, m, s, f, fps, dropFrame) {
  const tb = timebase(fps);
  let total = ((h * 60 + m) * 60 + s) * tb + f;
  if (dropFrame && isDropRate(fps)) {
    const drop = Math.round(tb / 15);
    const mins = h * 60 + m;
    total -= drop * (mins - Math.floor(mins / 10));
  }
  return total;
}

export function stdTime(t) {
  if (!isFinite(t)) return '0:00';
  const neg = t < 0;
  t = Math.abs(t);
  const h = Math.floor(t / 3600);
  const m = Math.floor(t / 60) % 60;
  const s = Math.floor(t % 60);
  const body = h ? `${h}:${p2(m)}:${p2(s)}` : `${m}:${p2(s)}`;
  return (neg ? '-' : '') + body;
}

export function formatTime(t, fps, mode = 'tc', dropFrame = false) {
  if (t == null || !isFinite(t)) return '';
  if (mode === 'frames') return String(frameOf(t, fps));
  if (mode === 'std') {
    const tenths = Math.floor((t % 1) * 10);
    return `${stdTime(t)}.${tenths}`;
  }
  return framesToTC(frameOf(t, fps), fps, { dropFrame });
}

// One timecode token as people type it: 3:12, 00:03:12, 00:00:03:12, 00:00:03;12, 1:02.5
export const TC_TOKEN = String.raw`\d{1,2}(?::\d{2}){1,3}(?:[.;]\d{1,3})?`;

export function parseTimecode(str, fps = 25) {
  if (str == null) return null;
  const s = String(str).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?s$/.test(s)) return parseFloat(s);
  if (/^\d+f$/.test(s)) return timeOf(parseInt(s, 10), fps);
  const m = /^(\d{1,2}(?::\d{1,2}){0,3})(?:([.;])(\d{1,3}))?$/.exec(s);
  if (!m) return null;
  const parts = m[1].split(':').map((x) => parseInt(x, 10));
  const sep = m[2];
  const tail = m[3];
  if (sep === ';' && parts.length === 3) {
    // HH:MM:SS;FF drop-frame
    const fr = tcToFrames(parts[0], parts[1], parts[2], parseInt(tail, 10), fps, true);
    return frameStart(fr, fps);
  }
  if (parts.length === 4) {
    const fr = tcToFrames(parts[0], parts[1], parts[2], parts[3], fps, false);
    return frameStart(fr, fps);
  }
  let secs = 0;
  for (const p of parts) secs = secs * 60 + p;
  if (sep === '.' && tail) secs += parseFloat('0.' + tail);
  return secs;
}

// A comment typed straight into Drive like "0:12 fix the colour" or
// "[00:00:12:05 - 00:00:14:00] too long". Returns the times and the rest.
const LEAD = new RegExp(
  String.raw`^\s*[\[(]?\s*(${TC_TOKEN})(?:\s*(?:-|–|—|to)\s*(${TC_TOKEN}))?\s*[\])]?\s*(?:[-:–—]\s*)?`,
  'i'
);
export function parseLeadingTimecode(text, fps = 25) {
  const m = LEAD.exec(text || '');
  if (!m) return null;
  const t = parseTimecode(m[1], fps);
  if (t == null) return null;
  const t2 = m[2] ? parseTimecode(m[2], fps) : null;
  return { t, t2: t2 != null && t2 > t ? t2 : null, rest: text.slice(m[0].length) };
}

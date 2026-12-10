// Comment exports: CSV, plain-text to-do list, EDL markers (DaVinci Resolve),
// FCP 7 XML sequence markers (Premiere Pro / Final Cut) and JSON.

import { framesToTC, frameOf, isNtsc, isDropRate, timebase, tcToFrames, exactRate } from './timecode.js';

const sortRows = (rows) =>
  rows.slice().sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity) || a.createdTime.localeCompare(b.createdTime));

const tcOf = (t, meta) => (t == null ? '' : framesToTC(frameOf(t, meta.fps), meta.fps, { dropFrame: meta.dropFrame }));

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCSV(rows, meta) {
  const head = ['#', 'Timecode In', 'Timecode Out', 'Frame', 'Seconds', 'Commenter', 'Comment', 'Replies', 'Completed', 'Version', 'Created'];
  const lines = [head.join(',')];
  sortRows(rows).forEach((c, i) => {
    lines.push(
      [
        i + 1,
        tcOf(c.t, meta),
        tcOf(c.t2, meta),
        c.t == null ? '' : frameOf(c.t, meta.fps),
        c.t == null ? '' : c.t.toFixed(3),
        c.author.name,
        c.text,
        c.replies.filter((r) => r.text).map((r) => `${r.author.name}: ${r.text}`).join(' | '),
        c.resolved ? 'yes' : 'no',
        c.versionLabel || '',
        c.createdTime,
      ]
        .map(csvCell)
        .join(',')
    );
  });
  return '﻿' + lines.join('\r\n') + '\r\n';
}

export function toText(rows, meta) {
  const out = [`${meta.name} — review notes${meta.version ? ` (${meta.version})` : ''}`, ''];
  sortRows(rows).forEach((c, i) => {
    const tc = c.t == null ? 'General' : tcOf(c.t, meta) + (c.t2 != null ? ` – ${tcOf(c.t2, meta)}` : '');
    out.push(`${c.resolved ? '[x]' : '[ ]'} #${i + 1}  ${tc}  ${c.author.name}: ${c.text}`);
    for (const r of c.replies) if (r.text) out.push(`        ↳ ${r.author.name}: ${r.text}`);
  });
  return out.join('\n') + '\n';
}

const oneLine = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim();

// Notes as a message to send someone (an email, a chat): one line per note in
// timecode order, names only when more than one person wrote, then the file's link.
export function toMessage(rows, meta, { link = '' } = {}) {
  const list = sortRows(rows);
  const many = new Set(list.map((c) => c.author?.name)).size > 1;
  const out = [`Notes on ${meta.name}${meta.version ? ` (${meta.version})` : ''}`, ''];
  for (const c of list) {
    const tc = c.t == null ? 'General' : tcOf(c.t, meta) + (c.t2 != null ? ` – ${tcOf(c.t2, meta)}` : '');
    const text = String(c.text || '').trim().replace(/\s*\n\s*/g, '\n    ');
    out.push(`${c.resolved ? '✓ ' : ''}${tc}  ${many ? `${c.author.name}: ` : ''}${text}`);
    for (const r of c.replies) if (r.text) out.push(`    ↳ ${r.author.name}: ${oneLine(r.text)}`);
  }
  if (link) out.push('', link);
  return out.join('\n');
}

// CMX3600-style EDL with Resolve marker comments. startTC: '01:00:00:00' for Resolve's default timelines.
export function toEDL(rows, meta, { startTC = '00:00:00:00' } = {}) {
  const fps = meta.fps;
  const df = meta.dropFrame && (Math.abs(fps - 29.97) < 0.01 || Math.abs(fps - 59.94) < 0.01);
  const [h, m, s, f] = startTC.split(/[:;]/).map((x) => parseInt(x, 10));
  const offset = tcToFrames(h, m, s, f, fps, df);
  const tc = (fr) => framesToTC(fr + offset, fps, { dropFrame: df });
  const out = [`TITLE: ${oneLine(meta.name)}`, `FCM: ${df ? 'DROP FRAME' : 'NON-DROP FRAME'}`, ''];
  let n = 0;
  for (const c of sortRows(rows)) {
    if (c.t == null) continue;
    n++;
    const a = frameOf(c.t, fps);
    const b = c.t2 != null ? Math.max(a + 1, frameOf(c.t2, fps)) : a + 1;
    const num = String(n).padStart(3, '0');
    out.push(`${num}  001      V     C        ${tc(a)} ${tc(b)} ${tc(a)} ${tc(b)}  `);
    const color = c.resolved ? 'ResolveColorGreen' : 'ResolveColorBlue';
    out.push(` |C:${color} |M:${oneLine(c.author.name)}: ${oneLine(c.text)} |D:${b - a}`);
    out.push('');
  }
  return out.join('\r\n');
}

const xml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export function toFCPXML(rows, meta) {
  const fps = meta.fps;
  const tb = timebase(fps);
  const ntsc = isNtsc(fps) ? 'TRUE' : 'FALSE';
  const df = !!meta.dropFrame && isDropRate(fps);
  const rate = `<rate><timebase>${tb}</timebase><ntsc>${ntsc}</ntsc></rate>`;
  const dur = Math.max(1, Math.round((meta.duration || 1) * exactRate(fps)));
  const w = meta.width || 1920;
  const hgt = meta.height || 1080;
  const markers = sortRows(rows)
    .filter((c) => c.t != null)
    .map((c) => {
      const a = frameOf(c.t, fps);
      const b = c.t2 != null ? frameOf(c.t2, fps) : -1;
      const replies = c.replies.filter((r) => r.text).map((r) => ` / ${r.author.name}: ${r.text}`).join('');
      return `      <marker>
        <comment>${xml(oneLine(c.text + replies))}</comment>
        <name>${xml(`${c.resolved ? '✓ ' : ''}${c.author.name}`)}</name>
        <in>${a}</in>
        <out>${b}</out>
      </marker>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="4">
  <sequence id="reviewdrop-notes">
    <name>${xml(meta.name)} (review notes)</name>
    <duration>${dur}</duration>
    ${rate}
    <timecode>${rate}<string>${df ? '00;00;00;00' : '00:00:00:00'}</string><frame>0</frame><displayformat>${df ? 'DF' : 'NDF'}</displayformat></timecode>
    <in>-1</in>
    <out>-1</out>
    <media>
      <video>
        <format><samplecharacteristics>${rate}<width>${w}</width><height>${hgt}</height><pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics></format>
        <track></track>
      </video>
      <audio><track></track></audio>
    </media>
${markers}
  </sequence>
</xmeml>
`;
}

export function toJSON(rows, meta) {
  return JSON.stringify({ app: 'ReviewDrop', exported: new Date().toISOString(), meta, comments: sortRows(rows) }, null, 2);
}

export function download(name, text, type = 'text/plain') {
  const blob = new Blob([text], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export const safeName = (s) => String(s || 'review').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80);

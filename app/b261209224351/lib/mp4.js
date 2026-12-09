// Reads the frame rate, frame count and codec of an MP4/MOV straight from its
// boxes (moov may sit at the start or the end of the file). No decoding.
//
// readRange(start, endInclusive) -> Promise<{ buf: ArrayBuffer, total: number }>

const MAX_MOOV = 64 * 1024 * 1024;
const PRORES = ['apch', 'apcn', 'apcs', 'apco', 'ap4h', 'ap4x', 'aprn', 'aprh'];

const fourcc = (dv, o) =>
  String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));

function readHeader(dv, off) {
  if (off + 8 > dv.byteLength) return null;
  let size = dv.getUint32(off);
  const type = fourcc(dv, off + 4);
  let hs = 8;
  if (size === 1) {
    if (off + 16 > dv.byteLength) return { type, size: null, hs: 16 };
    size = Number(dv.getBigUint64(off + 8));
    hs = 16;
  } else if (size === 0) {
    size = Infinity;
  }
  return { type, size, hs };
}

function children(dv, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    const h = readHeader(dv, off);
    if (!h || !h.size || h.size < h.hs) break;
    const boxEnd = Math.min(end, off + h.size);
    out.push({ type: h.type, start: off, body: off + h.hs, end: boxEnd });
    if (!isFinite(h.size)) break;
    off += h.size;
  }
  return out;
}
const child = (dv, box, type) => children(dv, box.body, box.end).find((b) => b.type === type);
function path(dv, box, ...types) {
  let cur = box;
  for (const t of types) {
    cur = cur && child(dv, cur, t);
    if (!cur) return null;
  }
  return cur;
}

export function parseMoov(buf) {
  const dv = new DataView(buf);
  const moov = { body: 0, end: buf.byteLength };
  const traks = children(dv, moov.body, moov.end).filter((b) => b.type === 'trak');
  let movieDuration = null;
  const mvhd = child(dv, moov, 'mvhd');
  if (mvhd) {
    const v = dv.getUint8(mvhd.body);
    const ts = v === 1 ? dv.getUint32(mvhd.body + 20) : dv.getUint32(mvhd.body + 12);
    const dur = v === 1 ? Number(dv.getBigUint64(mvhd.body + 24)) : dv.getUint32(mvhd.body + 16);
    if (ts) movieDuration = dur / ts;
  }
  const tracks = [];
  for (const trak of traks) {
    const mdia = child(dv, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = child(dv, mdia, 'hdlr');
    const handler = hdlr ? fourcc(dv, hdlr.body + 8) : '';
    const mdhd = child(dv, mdia, 'mdhd');
    let timescale = 0;
    let duration = 0;
    if (mdhd) {
      const v = dv.getUint8(mdhd.body);
      timescale = v === 1 ? dv.getUint32(mdhd.body + 20) : dv.getUint32(mdhd.body + 12);
      duration = v === 1 ? Number(dv.getBigUint64(mdhd.body + 24)) : dv.getUint32(mdhd.body + 16);
    }
    const stbl = path(dv, mdia, 'minf', 'stbl');
    let codec = '';
    let width = 0;
    let height = 0;
    let samples = 0;
    const deltas = new Map();
    if (stbl) {
      const stsd = child(dv, stbl, 'stsd');
      if (stsd && stsd.body + 16 <= stsd.end) {
        codec = fourcc(dv, stsd.body + 12);
        if (handler === 'vide' && stsd.body + 8 + 36 <= stsd.end) {
          width = dv.getUint16(stsd.body + 8 + 32);
          height = dv.getUint16(stsd.body + 8 + 34);
        }
      }
      const stts = child(dv, stbl, 'stts');
      if (stts) {
        const n = dv.getUint32(stts.body + 4);
        for (let i = 0; i < n; i++) {
          const o = stts.body + 8 + i * 8;
          if (o + 8 > stts.end) break;
          const count = dv.getUint32(o);
          const delta = dv.getUint32(o + 4);
          samples += count;
          deltas.set(delta, (deltas.get(delta) || 0) + count);
        }
      }
    }
    tracks.push({ handler, timescale, duration, codec, width, height, samples, deltas });
  }
  const video = tracks.find((t) => t.handler === 'vide');
  const result = { duration: movieDuration, video: null, hasAudio: tracks.some((t) => t.handler === 'soun') };
  if (video && video.timescale) {
    let main = 0;
    let mainCount = -1;
    for (const [d, c] of video.deltas) {
      if (c > mainCount) {
        main = d;
        mainCount = c;
      }
    }
    const vfr = video.deltas.size > 2 || (video.deltas.size === 2 && mainCount < video.samples * 0.9);
    let fps = main ? video.timescale / main : 0;
    if ((vfr || !fps) && video.duration && video.samples) fps = video.samples / (video.duration / video.timescale);
    result.video = {
      fps,
      vfr,
      frames: video.samples,
      codec: video.codec,
      width: video.width,
      height: video.height,
      duration: video.duration / video.timescale,
      prores: PRORES.includes(video.codec),
      hevc: video.codec === 'hvc1' || video.codec === 'hev1',
    };
  }
  return result;
}

export async function probeMp4(readRange) {
  const first = await readRange(0, 64 * 1024 - 1);
  const total = first.total || first.buf.byteLength;
  let dv = new DataView(first.buf);
  // must start with an ISO box
  const h0 = readHeader(dv, 0);
  if (!h0 || !/^(ftyp|moov|mdat|wide|free|skip|pnot|uuid)$/.test(h0.type)) return null;
  let off = 0;
  let hops = 0;
  let base = 0; // absolute offset of dv[0]
  while (off < total && hops++ < 64) {
    let rel = off - base;
    if (rel < 0 || rel + 16 > dv.byteLength) {
      const chunk = await readRange(off, Math.min(total - 1, off + 64 * 1024 - 1));
      dv = new DataView(chunk.buf);
      base = off;
      rel = 0;
    }
    const h = readHeader(dv, rel);
    if (!h || !h.size) return null;
    if (h.type === 'moov') {
      const size = isFinite(h.size) ? h.size : total - off;
      if (size > MAX_MOOV) return null;
      let body;
      if (rel + size <= dv.byteLength) {
        body = dv.buffer.slice(dv.byteOffset + rel + h.hs, dv.byteOffset + rel + size);
      } else {
        const full = await readRange(off + h.hs, off + size - 1);
        body = full.buf;
      }
      const info = parseMoov(body);
      info.total = total;
      return info;
    }
    if (!isFinite(h.size)) return null;
    off += h.size;
  }
  return null;
}

// Helper for File/Blob sources (local review).
export function blobReader(blob) {
  return async (start, end) => ({
    buf: await blob.slice(start, Math.min(blob.size, end + 1)).arrayBuffer(),
    total: blob.size,
  });
}

// Helper for URL sources that honour Range (our /stream/ proxy).
export function urlReader(url) {
  return async (start, end) => {
    const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    const cr = res.headers.get('content-range');
    const total = cr ? parseInt(cr.split('/')[1], 10) : buf.byteLength;
    return { buf: res.status === 200 ? buf.slice(start, end + 1) : buf, total };
  };
}

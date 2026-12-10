// Smooth playback: a copy of the file on this computer, so playing, scrubbing and frame
// steps stop waiting for Drive (app/review.js). Made for big files, 4K among them.
//
// The copy comes down in parts (16 MB each), a few at a time, starting where you are
// watching, straight into the browser's own storage for this site (the origin private file
// system: smooth/<file>@<version>~<copy>/0, 1, 2…, with info.json first), never held in
// memory as a whole. While it comes, ReviewDrop's video helper on the web (web/sw.js) plays
// the parts already here from there and only the rest from Drive. Once every part is here
// the player moves onto the whole copy: one Blob made of the parts, nothing copied again.
//
// A file bigger than the room the browser gives this site (Brave tells every site it has
// 2 GB) is kept only in part: a window of parts from where the player is on, the parts
// farthest from it removed as it moves, and the player never moves off the helper.
//
// The parts are removed when the review closes or changes version, or, when the browser
// closed first, the next time ReviewDrop opens: a copy in use holds a Web Lock named
// rd-smooth:<its folder>, and folders nobody holds are cleared away.

export const PART = 16 * 1024 ** 2;
export const PARALLEL = 4;
// the largest file copied whole, the most kept of a bigger one, and the share of the room
// this site may use that a copy may take
export const COPY_MAX = 20 * 1024 ** 3;
export const WINDOW_MAX = 2 * 1024 ** 3;
const ROOM = 0.8;
const TRIES = 4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cancelled = () => Object.assign(new Error('cancelled'), { cancelled: true });

// The folder name of a file's version, the same one web/sw.js works out from the
// address it plays (stream/<file>/<version>, or stream/<file>?h=<head version>).
export function copyKey(fileId, rev) {
  const safe = (s) => String(s || 'head').replace(/[^\w-]/g, '_');
  return `${safe(fileId)}@${safe(rev)}`;
}

export function smoothSupported() {
  return !!(globalThis.navigator?.storage?.getDirectory && globalThis.FileSystemFileHandle?.prototype?.createWritable && globalThis.navigator?.locks?.request);
}

async function top(create = false) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('smooth', { create });
}

// The bytes a copy may take: 80% of the room the browser says this site has left (0
// where there is no such storage).
export async function copyRoom() {
  if (!smoothSupported()) return 0;
  try {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    return Math.max(0, Math.floor((quota - usage) * ROOM));
  } catch {
    return 0;
  }
}

// Clear away copies nobody holds (a tab that closed or crashed with one). The folders are
// listed before the locks are looked at: a copy takes its lock before it makes its folder.
export async function sweepSmooth() {
  if (!smoothSupported()) return 0;
  let n = 0;
  try {
    const dir = await top(false);
    const names = [];
    for await (const name of dir.keys()) names.push(name);
    const held = new Set(((await navigator.locks.query()).held || []).map((l) => l.name));
    for (const name of names) {
      if (held.has(`rd-smooth:${name}`)) continue;
      await dir.removeEntry(name, { recursive: true }).then(() => n++, () => {});
    }
  } catch {}
  return n;
}

export class SmoothCopy {
  // key: copyKey(file, version); url: Drive's address for its bytes; size: its size in
  // bytes; keep: the most bytes on disk at once (less than the size: a window);
  // token(force): a Google token; onProgress(copy): a part arrived
  constructor({ key, url, size, mime = '', part = PART, parallel = PARALLEL, keep = Infinity, backoff = 500, token, onProgress = () => {} }) {
    this.name = `${key}~${Math.random().toString(36).slice(2, 10)}`;
    this.url = url;
    this.size = size;
    this.mime = mime;
    this.part = part;
    this.parallel = parallel;
    this.backoff = backoff; // ms before the first retry of a part, doubling
    this.token = token;
    this.onProgress = onProgress;
    this.count = Math.ceil(size / part);
    this.have = new Uint8Array(this.count); // 1: that part is here
    this.busy = new Set(); // parts coming now
    this.cursor = 0;
    this.loaded = 0; // bytes here
    this.held = 0; // parts here
    // the most parts here at once: all of them, or a window ahead of the player
    this.maxParts = Math.max(parallel + 2, Math.floor(keep / part));
    this.whole = this.maxParts >= this.count;
    this.waiters = [];
    this.requests = 0;
    this.ctl = new AbortController();
    this.cancelled = false;
  }
  partSize(i) {
    return Math.min(this.part, this.size - i * this.part);
  }
  get done() {
    return this.loaded >= this.size;
  }
  // the parts here as byte ranges [a, b), joined where they meet
  ranges() {
    const out = [];
    for (let i = 0; i < this.count; i++) {
      if (!this.have[i]) continue;
      const a = i * this.part;
      const b = a + this.partSize(i);
      if (out.length && out[out.length - 1][1] === a) out[out.length - 1][1] = b;
      else out.push([a, b]);
    }
    return out;
  }
  // the next parts come from this byte on (where the player is), then wrap round; a window
  // moves here
  focus(at = 0) {
    const c = Math.max(0, Math.min(this.count - 1, Math.floor(at / this.part) || 0));
    if (c === this.cursor) return;
    this.cursor = c;
    this.poke();
  }
  // workers wait for the player to move on, or for a part to arrive
  changed() {
    return new Promise((r) => this.waiters.push(r));
  }
  poke() {
    for (const r of this.waiters.splice(0)) r();
  }
  // Fetch every part; resolves when they are all here (a window: never, it follows the
  // player until cancelled). Throws when cancelled, out of room, or Drive keeps failing.
  async start(at = 0) {
    try {
      await new Promise((granted, failed) => {
        navigator.locks
          .request(`rd-smooth:${this.name}`, () => {
            granted();
            // (cancelled while waiting: nothing to hold)
            return this.cancelled ? undefined : new Promise((r) => (this.release = r));
          })
          .catch(failed);
      });
      if (this.cancelled) throw cancelled();
      this.dir = await (await top(true)).getDirectoryHandle(this.name, { create: true });
      await this.write('info.json', JSON.stringify({ size: this.size, part: this.part, mime: this.mime }));
      this.focus(at);
      const workers = Array.from({ length: Math.min(this.parallel, this.count) }, () => this.worker());
      // the first failure stops the others
      try {
        await Promise.all(workers);
      } catch (e) {
        this.ctl.abort();
        throw e;
      }
      if (this.cancelled) throw cancelled();
    } catch (e) {
      // the folder may have been made after cancel() looked for it
      if (this.cancelled) {
        await this.removeDir();
        throw cancelled();
      }
      throw e;
    }
  }
  async write(name, data) {
    const w = await (await this.dir.getFileHandle(name, { create: true })).createWritable();
    try {
      await w.write(data);
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      throw e;
    }
  }
  next() {
    if (this.whole) {
      for (let k = 0; k < this.count; k++) {
        const i = (this.cursor + k) % this.count;
        if (!this.have[i] && !this.busy.has(i)) return i;
      }
      return -1;
    }
    // a window: the parts from the player's on (one short of the most kept, so that the
    // part just behind the player can stay)
    const end = Math.min(this.count, this.cursor + this.maxParts - 1);
    for (let i = this.cursor; i < end; i++) if (!this.have[i] && !this.busy.has(i)) return i;
    return -1;
  }
  // a window that is full: the part to remove, the farthest from the player outside it
  // (one behind the player counts double), or -1
  victim() {
    const lo = this.cursor - 1;
    const hi = this.cursor + this.maxParts - 1;
    let pick = -1;
    let far = 0;
    for (let j = 0; j < this.count; j++) {
      if (!this.have[j] || (j >= lo && j < hi)) continue;
      const d = j < lo ? (lo - j) * 2 : j - hi + 1;
      if (d > far) (far = d), (pick = j);
    }
    return pick;
  }
  async worker() {
    for (;;) {
      if (this.cancelled) throw cancelled();
      const i = this.next();
      if (i < 0) {
        if (this.whole) return;
        await this.changed();
        continue;
      }
      // a full window makes room first (decided here, before anything is awaited)
      let drop = -1;
      if (!this.whole && this.held + this.busy.size >= this.maxParts) {
        drop = this.victim();
        if (drop < 0) {
          await this.changed();
          continue;
        }
        this.have[drop] = 0;
        this.held--;
        this.loaded -= this.partSize(drop);
      }
      this.busy.add(i);
      try {
        if (drop >= 0) await this.dir.removeEntry(String(drop)).catch(() => {});
        await this.fetchPart(i);
      } finally {
        this.busy.delete(i);
      }
      this.have[i] = 1;
      this.held++;
      this.loaded += this.partSize(i);
      this.onProgress(this);
      this.poke();
    }
  }
  async fetchPart(i) {
    const a = i * this.part;
    const n = this.partSize(i);
    let force = false;
    for (let attempt = 1; ; attempt++) {
      if (this.cancelled) throw cancelled();
      let err;
      try {
        const token = await this.token(force);
        force = false;
        this.requests++;
        const r = await fetch(this.url, { headers: { Authorization: `Bearer ${token}`, Range: `bytes=${a}-${a + n - 1}` }, signal: this.ctl.signal, cache: 'no-store' });
        if (r.status === 401) {
          r.body?.cancel().catch(() => {});
          force = true;
          throw Object.assign(new Error('Drive turned the token down'), { status: 401 });
        }
        // anything but the part asked for (a whole file, an error) is no use here
        if (r.status !== 206) {
          r.body?.cancel().catch(() => {});
          throw Object.assign(new Error(`Drive answered ${r.status}`), { status: r.status, fatal: r.status !== 429 && r.status < 500 });
        }
        const buf = await r.arrayBuffer();
        if (buf.byteLength !== n) throw new Error(`part ${i}: ${buf.byteLength} of ${n} bytes`);
        await this.write(String(i), buf);
        return;
      } catch (e) {
        if (this.cancelled) throw cancelled();
        // no room left in the browser, or a refusal that won't change: stop
        if (e?.name === 'QuotaExceededError' || e?.fatal || attempt >= TRIES) throw e;
        err = e;
      }
      if (err?.status !== 401) await sleep(this.backoff * 2 ** (attempt - 1));
    }
  }
  // the whole file, made of the parts (nothing is copied again)
  async blob() {
    const files = [];
    for (let i = 0; i < this.count; i++) files.push(await (await this.dir.getFileHandle(String(i))).getFile());
    return new Blob(files, { type: this.mime || '' });
  }
  async removeDir() {
    try {
      await (await top(false)).removeEntry(this.name, { recursive: true });
    } catch {}
  }
  // stop, and remove the parts (call once nothing plays from them)
  async cancel() {
    if (this.gone) return;
    this.gone = true;
    this.cancelled = true;
    this.ctl.abort();
    this.poke();
    await this.removeDir();
    this.release?.();
  }
}

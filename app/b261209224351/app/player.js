// Frame-accurate player around <video>/<img>. Reports the frame actually on
// screen (requestVideoFrameCallback), steps by frames, J/K/L shuttle, loops.
import { h, clamp } from './ui.js';
import { frameOf, timeOf, exactRate } from '../lib/timecode.js';

// resolves on the event, fails on a media error or after ms
function waitFor(el, type, ms) {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => {
      clearTimeout(timer);
      el.removeEventListener(type, ok);
      el.removeEventListener('error', bad);
      fn(v);
    };
    const ok = () => done(resolve);
    const bad = () => done(reject, new Error(`media error ${el.error?.code || ''}`));
    const timer = setTimeout(() => done(reject, new Error(`no ${type} after ${ms} ms`)), ms);
    el.addEventListener(type, ok);
    el.addEventListener('error', bad);
  });
}

export class Player extends EventTarget {
  constructor(host, kind) {
    super();
    this.kind = kind;
    this.fps = 25;
    this.frames = 0;
    this.loop = null; // {a, b} seconds
    this._time = 0;
    this._pending = null;
    this._rev = null;
    this._revSpeed = 1;
    if (kind === 'image') {
      this.el = h('img', { class: 'media', alt: '', draggable: 'false' });
      this.el.addEventListener('load', () => this.fire('meta'));
      this.el.addEventListener('error', () => this.fire('error', { message: 'This image could not be shown.' }));
    } else {
      this.el = h('video', { class: 'media', playsInline: true, preload: 'auto', disablePictureInPicture: true, crossOrigin: null });
      const v = this.el;
      v.addEventListener('loadedmetadata', () => this.fire('meta'));
      v.addEventListener('durationchange', () => this.fire('meta'));
      v.addEventListener('play', () => {
        this.startLoop();
        this.fire('state');
      });
      v.addEventListener('pause', () => this.fire('state'));
      v.addEventListener('ratechange', () => this.fire('state'));
      v.addEventListener('volumechange', () => this.fire('state'));
      v.addEventListener('ended', () => this.fire('state'));
      v.addEventListener('seeked', () => {
        // a newer target arrived while this seek ran: go there before reporting
        if (this._queued) {
          this._queued = false;
          if (Math.abs(v.currentTime - this._target) > 1e-6) {
            v.currentTime = this._target;
            return;
          }
        }
        if (v.paused) this._time = v.currentTime;
        this._pending = null;
        this.fire('time');
      });
      v.addEventListener('progress', () => this.fire('buffer'));
      v.addEventListener('waiting', () => this.fire('waiting', { waiting: true }));
      v.addEventListener('playing', () => this.fire('waiting', { waiting: false }));
      v.addEventListener('canplay', () => this.fire('waiting', { waiting: false }));
      v.addEventListener('error', () => {
        if (this._swapping) return; // swap() reports its own failure
        const code = v.error?.code;
        const message =
          code === 4
            ? 'Chrome cannot play this file’s format (for example ProRes or DNxHD). Upload an H.264 or HEVC review copy.'
            : code === 2
              ? 'The video stopped loading. Check your connection or sign in again.'
              : 'This video could not be played.';
        this.fire('error', { message, code });
      });
    }
    host.prepend(this.el);
  }
  fire(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
  load(src) {
    this.el.src = src;
  }
  // Play another copy of the same picture (the smooth copy on this computer, or the
  // stream again after the connection dropped) without losing the place: same frame,
  // play state and speed, with the last picture held on screen while it changes.
  async swap(src, { timeout = 20000 } = {}) {
    if (!this.video) {
      this.load(src);
      return true;
    }
    this.stopReverse();
    const v = this.el;
    const t = this._time;
    const playing = !v.paused;
    const rate = v.playbackRate;
    const still = this.hold();
    this._swapping = true;
    try {
      v.src = src;
      await waitFor(v, 'loadedmetadata', timeout);
      v.playbackRate = rate;
      const to = Math.min(t, Math.max(0, v.duration - 0.0005) || t);
      if (Math.abs(v.currentTime - to) > 1e-6) {
        v.currentTime = to;
        await waitFor(v, 'seeked', timeout);
      }
      if (playing) await v.play().catch(() => {});
      // keep the still up until the new picture has been drawn
      await Promise.race([new Promise((r) => (v.requestVideoFrameCallback ? v.requestVideoFrameCallback(() => r()) : requestAnimationFrame(() => r()))), new Promise((r) => setTimeout(r, 300))]);
      return true;
    } catch (e) {
      console.warn('swap failed', e);
      return false;
    } finally {
      this._swapping = false;
      still?.remove();
      this.fire('state');
    }
  }
  // a still of the frame on screen, laid over the video while its source changes
  hold() {
    const v = this.el;
    if (!v.videoWidth || v.readyState < 2) return null;
    try {
      const c = document.createElement('canvas');
      const k = Math.min(1, 1920 / v.videoWidth);
      c.width = Math.max(1, Math.round(v.videoWidth * k));
      c.height = Math.max(1, Math.round(v.videoHeight * k));
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      c.className = 'freeze';
      v.after(c);
      return c;
    } catch {
      return null;
    }
  }
  destroy() {
    this.stopReverse();
    if (this.kind !== 'image') {
      try {
        this.el.pause();
      } catch {}
      this.el.removeAttribute('src');
      this.el.load?.();
    }
    this.el.remove();
  }
  get video() {
    return this.kind !== 'image';
  }
  get duration() {
    return this.video ? (isFinite(this.el.duration) ? this.el.duration : 0) : 0;
  }
  get paused() {
    return !this.video || (this.el.paused && !this._rev);
  }
  get time() {
    return this.video ? this._time : 0;
  }
  get frame() {
    return this._pending ?? frameOf(this.time, this.fps);
  }
  get lastFrame() {
    const n = this.frames || Math.round(this.duration * exactRate(this.fps));
    return Math.max(0, n - 1);
  }
  get rate() {
    return this._rev ? -this._revSpeed : this.el.playbackRate || 1;
  }
  get size() {
    return this.video ? { w: this.el.videoWidth, h: this.el.videoHeight } : { w: this.el.naturalWidth, h: this.el.naturalHeight };
  }
  setFps(fps, frames = 0) {
    this.fps = fps;
    this.frames = frames;
    this.fire('time');
  }

  startLoop() {
    const v = this.el;
    if (this._loopOn) return;
    this._loopOn = true;
    const tick = (now, md) => {
      if (v.paused) {
        this._loopOn = false;
        return;
      }
      this._time = md ? md.mediaTime : v.currentTime;
      if (this.loop && this._time >= this.loop.b - 0.5 / exactRate(this.fps)) {
        v.currentTime = this.loop.a;
        this._time = this.loop.a;
      }
      this.fire('time');
      schedule();
    };
    const schedule = () => (v.requestVideoFrameCallback ? v.requestVideoFrameCallback(tick) : requestAnimationFrame(() => tick(0, null)));
    schedule();
  }

  play() {
    if (!this.video) return;
    this.stopReverse();
    const v = this.el;
    if (this.loop && (this._time < this.loop.a || this._time >= this.loop.b)) v.currentTime = this.loop.a;
    else if (v.ended || this._time >= this.duration - 0.01) v.currentTime = 0;
    v.play().catch(() => {});
  }
  pause() {
    if (!this.video) return;
    const wasRev = !!this._rev;
    this.stopReverse();
    if (!this.el.paused) {
      this.el.pause();
      // land exactly on the frame that was on screen
      this.seekFrame(frameOf(this._time, this.fps));
    } else if (wasRev) this.fire('state');
  }
  toggle() {
    this.paused ? this.play() : this.pause();
  }
  // Chrome can leave an earlier frame on screen when seeks overlap (fast stepping),
  // so at most one seek runs at a time; the latest target wins when it lands.
  _seekTo(t) {
    const v = this.el;
    this._target = t;
    if (v.seeking) {
      this._queued = true;
      return;
    }
    this._queued = false;
    v.currentTime = t;
  }
  seek(t) {
    if (!this.video) return;
    t = clamp(t, 0, Math.max(0, this.duration - 0.0005) || t);
    this._time = t;
    this._seekTo(t);
    this.fire('time');
  }
  seekFrame(f) {
    if (!this.video) return;
    f = clamp(Math.round(f), 0, this.lastFrame || Math.round(f));
    this._pending = f;
    const t = timeOf(f, this.fps);
    this._time = t;
    this._seekTo(Math.min(t, Math.max(0, this.duration - 0.0005) || t));
    this.fire('time');
  }
  step(n) {
    if (!this.video) return;
    this.stopReverse();
    if (!this.el.paused) this.el.pause();
    this.seekFrame(this.frame + n);
  }
  shuttle(dir) {
    if (!this.video) return;
    const v = this.el;
    const speeds = [1, 2, 4, 8];
    if (dir === 0) return this.pause();
    if (dir > 0) {
      if (this._rev) {
        this.stopReverse();
        v.playbackRate = 1;
        this.play();
      } else if (v.paused) {
        v.playbackRate = 1;
        this.play();
      } else {
        const i = speeds.indexOf(v.playbackRate);
        v.playbackRate = speeds[Math.min(speeds.length - 1, i + 1)];
      }
      this.fire('state');
      return;
    }
    // reverse: Chrome has no negative playbackRate, so seek backwards in steps
    if (!v.paused) v.pause();
    if (this._rev) this._revSpeed = speeds[Math.min(speeds.length - 1, speeds.indexOf(this._revSpeed) + 1)];
    else {
      this._revSpeed = 1;
      this._rev = setInterval(() => {
        const t = this._time - 0.1 * this._revSpeed;
        if (t <= 0) {
          this.seek(0);
          this.stopReverse();
          this.fire('state');
        } else this.seek(t);
      }, 100);
    }
    this.fire('state');
  }
  stopReverse() {
    if (this._rev) {
      clearInterval(this._rev);
      this._rev = null;
    }
  }
  setRate(r) {
    if (this.video) this.el.playbackRate = r;
  }
  buffered() {
    if (!this.video || !this.duration) return [];
    const b = this.el.buffered;
    const out = [];
    for (let i = 0; i < b.length; i++) out.push([b.start(i), b.end(i)]);
    return out;
  }
}

// Scrubber with comment markers (author avatars), range bars, buffered ranges, a
// hover timecode, and the range bar for a new comment: drag its ends to set the
// in and out points, or its middle to move it (events: scrub, marker, range).
import { h, clamp, initials } from './ui.js';

export class Timeline extends EventTarget {
  constructor({ format }) {
    super();
    this.format = format; // t -> label
    this.duration = 0;
    this.markers = [];
    this.marks = h('div', { class: 'tl-marks' });
    this.rail = h('div', { class: 'tl-rail' });
    this.buf = h('div', { class: 'tl-buf' });
    this.prog = h('div', { class: 'tl-prog' });
    this.head = h('div', { class: 'tl-head' });
    this.tip = h('div', { class: 'tl-tip hidden' });
    this.track = h(
      'div',
      { class: 'tl-track', role: 'slider', tabindex: '-1', 'aria-label': 'Timeline', 'aria-valuemin': '0' },
      this.rail,
      this.buf,
      this.prog,
      this.head,
      this.tip
    );
    this.ra = null;
    this.rb = null;
    this.gripA = h('div', { class: 'tl-grip a', title: 'Drag to set the in point (I)' });
    this.gripB = h('div', { class: 'tl-grip b', title: 'Drag to set the out point (O)' });
    this.box = h('div', { class: 'tl-box', title: 'Drag to move the range' }, this.gripA, this.gripB);
    this.lane = h('div', { class: 'tl-lane hidden', role: 'group', 'aria-label': 'Range for the next comment' }, this.box);
    this.el = h('div', { class: 'tl' }, this.marks, this.track, this.lane);
    this.wire();
    this.wireRange();
    this.ro = new ResizeObserver(() => this.layoutMarkers());
    this.ro.observe(this.el);
  }
  destroy() {
    this.ro.disconnect();
  }
  fire(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
  tAt(clientX) {
    const r = this.track.getBoundingClientRect();
    return clamp((clientX - r.left) / Math.max(1, r.width), 0, 1) * this.duration;
  }
  wire() {
    let drag = false;
    const move = (e) => {
      const t = this.tAt(e.clientX);
      this.showTip(t);
      if (drag) this.fire('scrub', { t, phase: 'move' });
    };
    this.track.addEventListener('pointerdown', (e) => {
      if (!this.duration || e.button !== 0) return;
      drag = true;
      this.track.setPointerCapture(e.pointerId);
      this.fire('scrub', { t: this.tAt(e.clientX), phase: 'start' });
    });
    this.track.addEventListener('pointermove', move);
    const end = (e) => {
      if (!drag) return;
      drag = false;
      this.fire('scrub', { t: this.tAt(e.clientX), phase: 'end' });
    };
    this.track.addEventListener('pointerup', end);
    this.track.addEventListener('pointercancel', end);
    this.track.addEventListener('pointerleave', () => !drag && this.tip.classList.add('hidden'));
  }
  wireRange() {
    let mode = null;
    let grab = 0;
    const emit = (e, phase) => {
      const t = this.tAt(e.clientX);
      let a = this.ra;
      let b = this.rb;
      if (mode === 'a') a = clamp(t, 0, b ?? this.duration);
      else if (mode === 'b') b = clamp(t, a, this.duration);
      else {
        const len = b - a;
        a = clamp(t - grab, 0, this.duration - len);
        b = a + len;
      }
      this.showTip(mode === 'b' ? b : a);
      this.fire('range', { a, b, edge: mode === 'b' ? 'b' : 'a', phase });
    };
    this.box.addEventListener('pointerdown', (e) => {
      if (!this.duration || e.button !== 0 || this.ra == null) return;
      e.preventDefault();
      mode = e.target === this.gripA ? 'a' : e.target === this.gripB ? 'b' : this.rb == null ? 'a' : 'move';
      grab = this.tAt(e.clientX) - this.ra;
      this.box.setPointerCapture(e.pointerId);
      this.lane.classList.add('dragging');
      emit(e, 'start');
    });
    this.box.addEventListener('pointermove', (e) => mode && emit(e, 'move'));
    const end = (e) => {
      if (!mode) return;
      emit(e, 'end');
      mode = null;
      this.lane.classList.remove('dragging');
      this.tip.classList.add('hidden');
    };
    this.box.addEventListener('pointerup', end);
    this.box.addEventListener('pointercancel', end);
  }
  showTip(t) {
    if (!this.duration) return;
    this.tip.textContent = this.format(t);
    this.tip.style.left = (t / this.duration) * 100 + '%';
    this.tip.classList.remove('hidden');
  }
  setDuration(d) {
    this.duration = d || 0;
    this.track.setAttribute('aria-valuemax', String(Math.round(this.duration)));
    this.layoutMarkers();
    this.setRange(this.ra, this.rb);
  }
  setTime(t) {
    if (!this.duration) {
      this.prog.style.width = '0';
      this.head.style.left = '0';
      return;
    }
    const p = clamp(t / this.duration, 0, 1) * 100;
    this.prog.style.width = p + '%';
    this.head.style.left = p + '%';
    this.track.setAttribute('aria-valuenow', String(Math.round(t)));
  }
  // one bar per stretch that is here (a copy for smooth playback arrives in parts, from
  // where you are watching on), at most 24: past that the last ones are drawn as one
  setBuffered(ranges) {
    const d = this.duration;
    const segs = d ? ranges.filter(([a, b]) => b > a).slice() : [];
    if (segs.length > 24) segs.splice(23, segs.length, [segs[23][0], segs[segs.length - 1][1]]);
    this.bufs ||= [this.buf];
    while (this.bufs.length < segs.length) {
      const el = h('div', { class: 'tl-buf' });
      this.track.insertBefore(el, this.prog);
      this.bufs.push(el);
    }
    this.bufs.forEach((el, i) => {
      const s = segs[i];
      el.style.left = s ? (s[0] / d) * 100 + '%' : '0';
      el.style.width = s ? ((s[1] - s[0]) / d) * 100 + '%' : '0';
    });
  }
  // the range for the next comment (b null: only the in point is set so far)
  setRange(a, b) {
    this.ra = a ?? null;
    this.rb = a == null ? null : b ?? null;
    if (this.ra == null || !this.duration) {
      this.lane.classList.add('hidden');
      return;
    }
    const end = this.rb ?? this.ra;
    this.lane.classList.remove('hidden');
    this.box.classList.toggle('open', this.rb == null);
    this.box.style.left = (this.ra / this.duration) * 100 + '%';
    this.box.style.width = ((end - this.ra) / this.duration) * 100 + '%';
  }
  // [{id, t, t2, color, name, photo, done, sel, title}]
  setMarkers(list) {
    this.markers = list.filter((m) => m.t != null);
    this.layoutMarkers();
  }
  layoutMarkers() {
    const w = this.marks.clientWidth;
    this.marks.replaceChildren();
    if (!this.duration || !w) return;
    const sorted = this.markers.slice().sort((a, b) => a.t - b.t);
    const groups = [];
    for (const m of sorted) {
      const x = (clamp(m.t, 0, this.duration) / this.duration) * w;
      const g = groups[groups.length - 1];
      if (g && x - g.x < 15) g.items.push(m);
      else groups.push({ x, items: [m] });
    }
    for (const g of groups) {
      const first = g.items.find((m) => m.sel) || g.items[0];
      const many = g.items.length > 1;
      const sel = g.items.some((m) => m.sel);
      const allDone = g.items.every((m) => m.done);
      const b = h(
        'button',
        {
          type: 'button',
          class: `tl-mk${many ? ' cluster' : ''}${sel ? ' sel' : ''}${allDone ? ' done' : ''}`,
          style: { left: g.x + 'px', background: first.color },
          title: g.items.map((m) => m.title).join('\n'),
          'aria-label': many ? `${g.items.length} comments` : first.title,
          onClick: () => {
            // cycle through stacked markers
            const i = g.items.indexOf(first);
            const next = many && first.sel ? g.items[(i + 1) % g.items.length] : first;
            this.fire('marker', { id: next.id });
          },
        },
        many ? String(g.items.length) : initials(first.name)
      );
      if (!many && first.photo) {
        const img = h('img', { src: first.photo, alt: '', referrerpolicy: 'no-referrer' });
        img.onerror = () => img.remove();
        b.append(img);
      }
      this.marks.append(b);
      for (const m of g.items) {
        if (m.t2 == null) continue;
        const x2 = (clamp(m.t2, 0, this.duration) / this.duration) * w;
        const x1 = (clamp(m.t, 0, this.duration) / this.duration) * w;
        this.marks.append(h('span', { class: 'tl-span', style: { left: x1 + 'px', width: Math.max(3, x2 - x1) + 'px', background: m.color, opacity: m.done ? 0.4 : 1 } }));
      }
    }
  }
}

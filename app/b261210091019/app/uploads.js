// Upload queue + tray. Uploads are resumable and continue after network blips,
// but they need this page (side panel or tab) to stay open.
import { h, btn, toast, fmtBytes, icon } from './ui.js';

const uid = () => Math.random().toString(36).slice(2, 10);

export class Uploads {
  constructor(app) {
    this.app = app;
    this.items = [];
    this.running = 0;
    this.max = 2;
    this.listeners = new Set();
    this.el = null;
    this.rows = new Map();
  }
  active() {
    return this.items.some((i) => i.status === 'queued' || i.status === 'uploading');
  }
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  add(files, { parentId, fileId, targetName } = {}) {
    for (const file of files) {
      this.items.push({
        id: uid(),
        file,
        name: fileId ? `${targetName || file.name} — new version` : file.name,
        size: file.size,
        loaded: 0,
        status: 'queued',
        parentId,
        fileId,
        ctrl: new AbortController(),
        started: 0,
      });
    }
    this.render();
    this.pump();
  }
  pump() {
    while (this.running < this.max) {
      const it = this.items.find((i) => i.status === 'queued');
      if (!it) break;
      this.running++;
      this.run(it).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }
  async run(it) {
    const drive = this.app.drive;
    it.status = 'uploading';
    it.started = Date.now();
    this.renderItem(it);
    try {
      if (it.fileId) {
        // Drive deletes old versions after 30 days unless they are kept forever.
        try {
          const revs = await drive.revisions(it.fileId);
          for (const r of revs) if (!r.keepForever) await drive.updateRevision(it.fileId, r.id, { keepForever: true });
        } catch {}
      }
      const res = await drive.upload(it.file, {
        parentId: it.parentId,
        fileId: it.fileId,
        signal: it.ctrl.signal,
        onProgress: (loaded) => {
          it.loaded = loaded;
          this.renderItem(it);
        },
      });
      if (it.fileId && res?.headRevisionId) {
        try {
          await drive.updateRevision(it.fileId, res.headRevisionId, { keepForever: true });
        } catch {}
      }
      it.status = 'done';
      it.loaded = it.size;
      it.result = res;
      for (const fn of this.listeners) fn(it);
      toast(it.fileId ? `New version of “${res?.name || it.name}” is up` : `Uploaded “${res?.name || it.name}”`, { kind: 'ok' });
      // the toast says it all: once everything is up without errors, the tray goes away by itself
      clearTimeout(this.autoClear);
      this.autoClear = setTimeout(() => {
        if (!this.active() && !this.items.some((i) => i.status === 'error')) this.clearDone();
      }, 4000);
    } catch (e) {
      if (e.name === 'AbortError') it.status = 'cancelled';
      else {
        it.status = 'error';
        it.error = e.message;
        toast(`Upload failed: ${e.message}`, { kind: 'error' });
      }
    }
    this.render();
  }
  cancel(it) {
    if (it.status === 'queued') it.status = 'cancelled';
    else it.ctrl.abort();
    this.render();
  }
  clearDone() {
    this.items = this.items.filter((i) => i.status === 'queued' || i.status === 'uploading');
    this.render();
  }

  render() {
    if (!this.items.length) {
      this.el?.remove();
      this.el = null;
      this.rows.clear();
      return;
    }
    if (!this.el) {
      this.list = h('div', { class: 'tray-list' });
      this.head = h('span', { class: 'grow' });
      this.clearBtn = btn({ label: 'Clear', kind: 'ghost sm', onClick: () => this.clearDone() });
      this.minBtn = btn({ icon: 'chevronDown', kind: 'ghost sm', aria: 'Minimise uploads', pressed: false, onClick: () => this.setMin(!this.min) });
      this.el = h('div', { class: 'tray', role: 'region', 'aria-label': 'Uploads' }, h('div', { class: 'tray-head' }, icon('upload', 14), this.head, this.clearBtn, this.minBtn), this.list);
      document.body.append(this.el);
      this.setMin(!!this.min, { rerender: false });
    }
    const live = this.items.filter((i) => i.status === 'queued' || i.status === 'uploading').length;
    const total = this.items.reduce((s, i) => s + (i.size || 0), 0);
    const loaded = this.items.reduce((s, i) => s + (i.status === 'done' ? i.size || 0 : i.loaded || 0), 0);
    const pct = total ? Math.floor((loaded / total) * 100) : 0;
    this.head.textContent = live
      ? this.min
        ? `Uploading ${live} ${live === 1 ? 'file' : 'files'} · ${pct}%`
        : `Uploading ${live} ${live === 1 ? 'file' : 'files'} — keep ReviewDrop open`
      : this.items.some((i) => i.status === 'error')
        ? 'Some uploads failed'
        : 'Uploads finished';
    this.clearBtn.classList.toggle('hidden', !!live);
    for (const [id, row] of this.rows) if (!this.items.some((i) => i.id === id)) {
      row.el.remove();
      this.rows.delete(id);
    }
    for (const it of this.items) this.renderItem(it);
  }
  setMin(min, { rerender = true } = {}) {
    this.min = min;
    this.el?.classList.toggle('min', min);
    this.minBtn?.setAttribute('aria-pressed', String(min));
    this.minBtn?.setAttribute('aria-label', min ? 'Show uploads' : 'Minimise uploads');
    if (this.minBtn) this.minBtn.title = min ? 'Show uploads' : 'Minimise uploads';
    if (rerender && this.el) this.render();
  }
  renderItem(it) {
    if (!this.el) return this.render();
    if (this.min && it.status === 'uploading') {
      // the head shows the overall percentage while minimised
      const total = this.items.reduce((s, i) => s + (i.size || 0), 0);
      const loaded = this.items.reduce((s, i) => s + (i.status === 'done' ? i.size || 0 : i.loaded || 0), 0);
      const live = this.items.filter((i) => i.status === 'queued' || i.status === 'uploading').length;
      this.head.textContent = `Uploading ${live} ${live === 1 ? 'file' : 'files'} · ${total ? Math.floor((loaded / total) * 100) : 0}%`;
    }
    let row = this.rows.get(it.id);
    if (!row) {
      row = { bar: h('i'), sub: h('div', { class: 'up-sub' }), cancel: btn({ icon: 'close', kind: 'ghost sm', aria: 'Cancel upload', onClick: () => this.cancel(it) }) };
      row.el = h('div', { class: 'up' }, h('div', { class: 'up-name', title: it.name }, it.name), row.cancel, h('div', { class: 'bar' }, row.bar), row.sub);
      this.rows.set(it.id, row);
      this.list.append(row.el);
    }
    const pct = it.size ? Math.min(100, (it.loaded / it.size) * 100) : it.status === 'done' ? 100 : 0;
    row.bar.style.width = pct.toFixed(1) + '%';
    row.el.className = `up ${it.status}`;
    row.cancel.classList.toggle('hidden', !(it.status === 'queued' || it.status === 'uploading'));
    let right = '';
    if (it.status === 'uploading' && it.started) {
      const secs = (Date.now() - it.started) / 1000;
      const rate = it.loaded / Math.max(secs, 0.5);
      const left = rate > 0 ? (it.size - it.loaded) / rate : 0;
      right = rate > 1024 ? `${fmtBytes(rate)}/s · ${left > 90 ? Math.round(left / 60) + ' min' : Math.round(left) + ' s'} left` : '';
    }
    const label = { queued: 'Waiting', uploading: `${fmtBytes(it.loaded)} of ${fmtBytes(it.size)}`, done: `Done · ${fmtBytes(it.size)}`, error: it.error || 'Failed', cancelled: 'Cancelled' }[it.status];
    row.sub.replaceChildren(h('span', null, label), h('span', null, right));
  }
}

// The review screen: player + timeline + comments + drawing + versions + compare.
import { h, btn, icon, menu, dialog, toast, avatar, colorFor, timeAgo, shortDate, linkify, copyText, confirmDialog, isTyping, clamp, emptyState, fmtBytes, MOD_KEY } from './ui.js';
import { Player } from './player.js';
import { Timeline } from './timeline.js';
import { DriveStore, LocalStore, NotesStore } from '../lib/stores.js';
import { LiveStore, LiveError, roomFor } from '../lib/live.js';
import { alertsClient, alertsAvailable, ownsFile } from '../lib/alerts.js';
import { kindOf } from '../lib/drive.js';
import { STATUS, STATUS_KEY, STATUS_AT_KEY, statusOf, SHORTCUT_MIME, endpoints, reviewLink } from '../lib/config.js';
import { effectiveStatus, newestDecision, clip } from '../lib/activity.js';
import { formatTime, frameOf, timeOf, snapRate, isDropRate } from '../lib/timecode.js';
import { probeMp4, urlReader, blobReader } from '../lib/mp4.js';
import { SmoothCopy, copyRoom, copyKey, smoothSupported, PART, PARALLEL, COPY_MAX, WINDOW_MAX } from '../lib/smooth.js';
import { WEB } from '../lib/platform.js';
import { renderDrawing, renderStroke, finishStroke, containBox, COLORS } from '../lib/drawing.js';
import { toCSV, toText, toEDL, toFCPXML, toJSON, toMessage, download, safeName } from '../lib/export.js';
import { openShare, openShareNotes } from './share.js';
import { openShortcuts } from './home.js';
import { accessPanel, pickIfLinked } from './picker.js';

const GUIDES = [
  { id: 'off', label: 'No guides' },
  { id: 'safe', label: 'Action and title safe' },
  { id: 'shorts', label: 'Shorts / Reels UI' },
  { id: 'crop916', label: 'Crop to 9:16' },
  { id: 'crop45', label: 'Crop to 4:5' },
  { id: 'crop11', label: 'Crop to 1:1' },
  { id: 'scope', label: 'Letterbox 2.39:1' },
];
const RATES = [0.25, 0.5, 1, 1.5, 2];
const FPS_CHOICES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60];
const TOOL_ICONS = { pen: 'pen', arrow: 'arrowTool', line: 'lineTool', rect: 'rectTool', ellipse: 'ellipseTool' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// time ranges, sorted, with the ones that touch or overlap made one
function joinRanges(ranges) {
  const out = [];
  for (const [a, b] of ranges.filter(([x, y]) => y > x).sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 0.05) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
// the live notes' sign-in, from the service worker (lib/fbauth.js)
async function liveToken({ force = false } = {}) {
  const r = await chrome.runtime.sendMessage({ type: 'live:token', force });
  if (!r?.ok) throw new LiveError(r?.code || 'auth', r?.error || 'Live notes need you to sign in again.');
  return r.token;
}
const guessKind = (file) => {
  const k = kindOf(file.type || '');
  if (k !== 'file') return k;
  if (/\.(mp4|m4v|mov|webm|mkv)$/i.test(file.name)) return 'video';
  if (/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(file.name)) return 'image';
  if (/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(file.name)) return 'audio';
  return 'file';
};

export class ReviewView {
  constructor(app, params) {
    this.app = app;
    this.params = params;
    this.local = !!params.local;
    this.el = h('div', { class: 'view review' });
    this.selected = params.c || null;
    this.filter = 'all';
    this.scope = 'this';
    this.sort = app.settings.sort === 'newest' || app.settings.sort === 'oldest' || app.settings.sort === 'author' ? app.settings.sort : 'time';
    this.attachTime = true;
    this.range = { a: null, b: null };
    // f = the frame a finished, unsent drawing was made on (it only shows on that frame);
    // past = the strokes before each change, newest last, for Undo and Ctrl+Z
    this.draw = { on: false, tool: 'arrow', color: COLORS[0], strokes: [], past: [], live: null, f: null };
    // a comment drawing put on the picture with its Drawing chip: { id, seen }
    this.drawFor = null;
    // what the drawing layer holds right now: '', 'edit', 'draft' or 'c:<comment id>'
    this.drawKey = '';
    this.guide = 'off';
    this.compare = null;
    this.editing = null;
    this.replyOpen = new Set();
    this.drafts = new Map();
    this.fps = app.settings.fps;
    this.fpsSource = 'default';
    this.fpsSamples = [];
    this.disposers = [];
  }

  isBusy() {
    return !!(this.ta?.value.trim() || this.draw.strokes.length || this.editing || this.replyOpen.size);
  }

  // "Show my whole Drive" allowed from the access panel: the file opens now. An open
  // review stays as it is.
  onDriveAccess() {
    if (this.asking && this.app.driveAll) this.app.route();
  }

  // ------------------------------------------------------------------ setup
  async mount() {
    this.buildShell();
    try {
      if (this.local) await this.openLocal();
      else await this.openDrive();
    } catch (e) {
      if (!this.gone) this.fatal(e);
    }
  }

  destroy() {
    // a view left while it is still opening stops at its next step (stillHere)
    this.gone = true;
    if (!this.local && this.file?.id) {
      this.markSeen();
      const id = this.file.id;
      chrome.storage.session
        .get('viewing')
        .then(({ viewing }) => viewing?.id === id && chrome.storage.session.remove('viewing'))
        .catch(() => {});
    }
    this.letGo();
    document.documentElement.style.removeProperty('--dock');
    document.title = 'ReviewDrop';
  }

  // what the view holds: the live notes stream, timers, listeners, the player, copies
  letGo() {
    this.store?.close?.();
    clearInterval(this.pollTimer);
    clearInterval(this.awakeTimer);
    clearTimeout(this.stallTimer);
    for (const d of this.disposers.splice(0)) d();
    this.player?.destroy();
    this.stopSmooth();
    this.timeline?.destroy();
    this.stopCompare();
    this.ro?.disconnect();
    this.dockRO?.disconnect();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
  }

  // false once the view was left while it was opening (Back pressed at once): it lets
  // go of what it opened since, so no notes stream, poll or player outlives it
  stillHere() {
    if (!this.gone) return true;
    this.letGo();
    return false;
  }

  listen(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    this.disposers.push(() => target.removeEventListener(type, fn, opts));
  }

  buildShell() {
    const app = this.app;
    this.titleEl = h('h1', null, this.local ? this.params.file.name : 'Loading…');
    this.metaEl = h('div', { class: 'rv-meta' });
    this.actionsEl = h('div', { style: { display: 'flex', gap: '2px' } });
    const header = h(
      'header',
      { class: 'topbar' },
      btn({ icon: 'back', kind: 'ghost', aria: 'Back', onClick: () => app.back() }),
      h('div', { class: 'title' }, this.titleEl, this.metaEl),
      this.actionsEl
    );

    this.paneA = h('div', { class: 'pane' });
    this.paneB = h('div', { class: 'pane hidden' });
    // the play / pause sign a click on the picture shows for a moment
    this.bezelEl = h('div', { class: 'bezel', 'aria-hidden': 'true' });
    this.stage = h('div', { class: 'stage' }, this.paneA, this.paneB, this.bezelEl);
    this.listen(this.stage, 'pointerdown', (e) => (this.pressAt = { x: e.clientX, y: e.clientY }));
    this.listen(this.stage, 'click', (e) => this.onStageClick(e));
    this.msg = h('div', { class: 'stage-msg' }, h('div', { class: 'box' }, h('div', { class: 'spinner' })));
    this.paneA.append(this.msg);
    this.timelineSlot = h('div');
    this.transportSlot = h('div');
    this.main = h('section', { class: 'main' }, this.stage, this.timelineSlot, this.transportSlot);

    // comments column
    this.segAll = h('button', { type: 'button', 'aria-pressed': 'true', onClick: () => this.setFilter('all') }, 'All', h('span', { class: 'count' }));
    this.segOpen = h('button', { type: 'button', 'aria-pressed': 'false', onClick: () => this.setFilter('open') }, 'Open', h('span', { class: 'count' }));
    this.segDone = h('button', { type: 'button', 'aria-pressed': 'false', onClick: () => this.setFilter('done') }, 'Done', h('span', { class: 'count' }));
    this.sortBtn = btn({ icon: 'settings', kind: 'ghost sm', aria: 'Sort and show' });
    this.sortBtn.addEventListener('click', () => this.sortMenu());
    this.listEl = h('div', { class: 'c-list', role: 'list', 'aria-label': 'Comments' }, h('div', { class: 'skeleton' }, h('div', { class: 'sk-row' }), h('div', { class: 'sk-row' }), h('div', { class: 'sk-row' })));
    this.composerEl = h('div', { class: 'composer' });
    // toasts and the upload tray sit above the comment box instead of covering it
    this.dockRO = new ResizeObserver(() => document.documentElement.style.setProperty('--dock', `${this.composerEl.offsetHeight}px`));
    this.dockRO.observe(this.composerEl);
    // a reviewer's Approve / Request changes, or the client's decision for the editor
    this.decisionEl = h('div', { class: 'decision hidden' });
    // "Test Editor uploaded a new version"
    this.verBanner = h('div', { class: 'rv-banner hidden', role: 'status' });
    this.side = h(
      'aside',
      { class: 'side' },
      this.verBanner,
      this.decisionEl,
      h('div', { class: 'c-toolbar' }, h('div', { class: 'seg', role: 'group', 'aria-label': 'Filter comments' }, this.segAll, this.segOpen, this.segDone), h('span', { class: 'grow' }), this.sortBtn),
      this.listEl,
      this.composerEl
    );
    this.el.append(header, this.main, this.side);
    this.listen(document, 'keydown', (e) => this.onKey(e));
  }

  fatal(e) {
    if (e?.auth) this.app.showReconnect(e.message);
    // a Drive file ReviewDrop hasn't been given yet (a review link, an alert, the Drive
    // tab): Google's file picker opens on it, one click, and it opens here. That is a
    // normal first step, not an error. The stage grows to fit the panel.
    if (!this.local && !this.file && this.params.id && !this.app.driveAll && (e?.status === 404 || /appNotAuthorizedToFile/i.test(e?.reason || ''))) {
      this.asking = true;
      this.stage.classList.add('asking');
      this.side.classList.add('asking');
      this.titleEl.textContent = 'Open from Google Drive';
      const id = this.params.id;
      const panel = accessPanel(this.app, {
        id,
        kind: 'file',
        onPicked: (docs) => {
          const d = docs.find((x) => x.id === id) || docs[0];
          if (d.mimeType === 'application/vnd.google-apps.folder') this.app.go(`#/f/${encodeURIComponent(d.id)}`, { replace: true });
          else if (d.id === id) this.app.route();
          else this.app.go(`#/r/${encodeURIComponent(d.id)}`, { replace: true });
        },
      });
      this.msg.replaceChildren(h('div', { class: 'box access-box' }, panel));
      this.msg.classList.remove('hidden');
      this.listEl.replaceChildren();
      this.composerEl.classList.add('hidden');
      // came from a review link just now: Google's picker opens on the file by itself
      pickIfLinked(id, panel);
      return;
    }
    console.error(e);
    this.titleEl.textContent = this.file?.name || 'Could not open';
    this.msg.replaceChildren(
      h(
        'div',
        { class: 'box' },
        icon('warn', 22),
        h('p', null, e?.message || String(e)),
        h('div', { style: { display: 'flex', gap: '6px' } }, btn({ label: 'Back', onClick: () => this.app.back() }), e?.auth ? null : btn({ label: 'Try again', kind: 'primary', onClick: () => this.app.route() }))
      )
    );
    this.msg.classList.remove('hidden');
    this.listEl.replaceChildren();
    this.composerEl.classList.add('hidden');
  }

  async ensureStream() {
    if (this.app.streamOk != null) return this.app.streamOk;
    try {
      const r = await fetch('stream-ping', { cache: 'no-store' });
      this.app.streamOk = r.ok && (await r.text()) === 'pong';
    } catch {
      this.app.streamOk = false;
    }
    return this.app.streamOk;
  }

  async openDrive() {
    const drive = this.app.drive;
    let file = await drive.get(this.params.id);
    if (file.mimeType === SHORTCUT_MIME && file.shortcutDetails?.targetId) file = await drive.get(file.shortcutDetails.targetId);
    if (!this.stillHere()) return;
    this.file = file;
    // without a trial or a plan your own files wait for one (files sent to you stay free);
    // free reviews let the first few open
    if (await this.app.reviewLocked(file)) return this.stillHere() && this.app.showWall(file);
    if (!this.stillHere()) return;
    this.kind = kindOf(file.mimeType);
    this.titleEl.textContent = file.name;
    document.title = `${file.name} · ReviewDrop`;
    if (!['video', 'image', 'audio'].includes(this.kind)) return this.unsupported();

    this.versions = [];
    if (file.headRevisionId && file.capabilities?.canEdit) {
      try {
        const revs = await drive.revisions(file.id);
        this.versions = revs.map((r, i) => ({
          id: r.id,
          n: i + 1,
          label: `V${i + 1}`,
          modifiedTime: r.modifiedTime,
          name: r.originalFilename,
          size: r.size,
          mimeType: r.mimeType,
          user: r.lastModifyingUser?.displayName,
          keepForever: r.keepForever,
        }));
      } catch {}
      if (!this.stillHere()) return;
    }
    if (!this.versions.length) this.versions = [{ id: file.headRevisionId || 'head', n: 1, label: 'V1', modifiedTime: file.modifiedTime, name: file.name, size: file.size }];
    this.headRev = file.headRevisionId || this.versions[this.versions.length - 1].id;
    this.rev = this.params.v && this.versions.some((v) => v.id === this.params.v) ? this.params.v : this.headRev;
    const dur = (file.videoMediaMetadata?.durationMillis || 0) / 1000;
    const inDrive = new DriveStore(drive, file, {
      fps: this.fps,
      dropFrame: this.app.settings.dropFrame,
      duration: dur || null,
      versions: this.versions.length > 1 ? this.versions : null,
    });
    // Notes are live: everyone who opens this file in ReviewDrop sees them as they are
    // written, view-only files included (lib/live.js). Notes written while the live
    // notes are out of reach wait on this computer, and go up when they are back.
    const acct = this.app.account;
    const me = { name: acct?.name || this.app.settings.localName, photo: acct?.photo };
    const mine = new LocalStore(`drive:${file.id}`, me);
    const room = await roomFor(file);
    if (!this.stillHere()) return;
    const live = new LiveStore({ room, me, ctx: inDrive.ctx, token: liveToken });
    this.store = new NotesStore({ local: mine, drive: inDrive, live });
    this.store.addEventListener('change', (e) => this.onStoreChange(e.detail));
    // email alerts: what you write here is mailed to the others who get alerts for it
    this.room = room;
    this.alerts = alertsClient(liveToken);
    live.addEventListener('wrote', (e) => {
      alertsAvailable()
        .then((ok) => ok && this.alerts.wrote(room, e.detail))
        .catch(() => {});
    });
    // comments from others newer than your last look get a "New" tag
    try {
      const { watch } = await chrome.storage.local.get('watch');
      this.newSince = watch?.[file.id]?.seenAt || new Date().toISOString();
    } catch {
      this.newSince = new Date().toISOString();
    }
    if (!this.stillHere()) return;
    // keep an eye on it from now on: alerts, badge, the Reviews list on home
    this.app.watch(file, { role: file.capabilities?.canEdit ? 'editor' : 'reviewer' });
    this.renderHeader();
    this.buildMedia();
    this.buildComposer();
    const streaming = await this.ensureStream();
    if (!this.stillHere()) return;
    if (streaming) {
      this.player.load(this.srcFor(this.rev));
      if (this.kind === 'video') this.probePromise = this.probe(urlReader(this.srcFor(this.rev)));
      this.keepAwake();
      this.armSmooth();
    } else await this.loadBlobFallback();
    await Promise.race([this.probePromise, sleep(2500)]);
    if (!this.stillHere()) return;
    await this.loadComments();
    if (!this.stillHere()) return;
    this.markSeen();
    this.markViewing();
    this.syncEmailAlerts();
    this.pollTimer = setInterval(() => this.poll(), Math.max(5, this.app.settings.pollSeconds) * 1000);
    this.listen(window, 'focus', () => this.poll());
    this.listen(document, 'visibilitychange', () => {
      if (document.hidden) this.markSeen();
      else this.poll();
    });
  }

  // Sent for review from the share dialog: notes are live already, so the people it
  // was sent to see them as soon as they open it.
  onSentForReview() {
    this.renderHeader();
  }
  afterNotesMode() {
    const draft = this.ta?.value || '';
    this.buildComposer();
    if (draft && this.ta) {
      this.ta.value = draft;
      this.autosize(this.ta);
    }
    this.renderComments();
    this.renderDecision();
  }

  // you have looked at it: its alerts are read (and the badge drops)
  markSeen() {
    if (!this.local && this.file?.id) chrome.runtime.sendMessage({ type: 'watch:seen', fileId: this.file.id }).catch(() => {});
  }
  // tells the background check not to alert about the file on screen
  markViewing() {
    if (!this.local && this.file?.id && !document.hidden) chrome.storage.session.set({ viewing: { id: this.file.id, at: Date.now() } }).catch(() => {});
  }

  // Each version gets its own URL (the head carries its revision id as ?h=) so the
  // media cache can never mix bytes of the old head with a newly uploaded one.
  srcFor(rev) {
    const id = encodeURIComponent(this.file.id);
    if (rev && rev !== this.headRev && rev !== 'head') return `stream/${id}/${encodeURIComponent(rev)}`;
    return `stream/${id}?h=${encodeURIComponent(this.headRev || this.file.headRevisionId || 'head')}`;
  }

  async loadBlobFallback() {
    // Only used if the streaming worker is unavailable: download the whole file.
    this.msg.replaceChildren(h('div', { class: 'box' }, h('div', { class: 'spinner' }), h('p', null, 'Downloading for review…')));
    const res = await this.app.drive.req(`/drive/v3/files/${this.file.id}${this.rev !== this.headRev ? `/revisions/${this.rev}` : ''}`, { query: { alt: 'media' }, raw: true });
    const blob = await res.blob();
    this.objectUrl = URL.createObjectURL(blob);
    this.player.load(this.objectUrl);
    if (this.kind === 'video') this.probePromise = this.probe(blobReader(blob));
  }

  // ------------------------------------------------------------ smooth playback
  // Streaming reads each part of the file from Drive while it plays, so a long or
  // heavy file (a 4K camera original) can stall. The file is also copied to this computer
  // in the background, in parts, a few at a time, from where you are watching on
  // (lib/smooth.js); on the web the video helper plays the parts already copied from
  // there. Once the copy is complete the player moves onto it at the same frame, and
  // playing, scrubbing and frame steps stop waiting for the network.
  sizeOf(rev) {
    const v = this.versions?.find((x) => x.id === rev);
    return +(v?.size || (rev === this.headRev ? this.file?.size : 0) || 0);
  }
  // what the player should load for a version: the smooth copy once it is complete
  mediaSrc(rev = this.rev) {
    if (this.local) return this.objectUrl;
    return this.smooth?.rev === rev && this.smooth.ready ? this.smooth.url : this.srcFor(rev);
  }
  armSmooth() {
    if (this.local || !this.file?.id || !['video', 'audio'].includes(this.kind)) return;
    const size = this.sizeOf(this.rev);
    if (!size || this.app.settings.smooth === false || navigator.connection?.saveData || !smoothSupported()) return;
    const job = (this.smooth = { rev: this.rev, size, loaded: 0, url: null, copy: null, ready: false });
    // the stream gets the first seconds on screen before the copy shares the connection
    job.timer = setTimeout(() => this.copyForSmooth(job).catch((e) => this.smoothFailed(job, e)), 2500);
  }
  // call after the player has let go of the copy (it may still be playing from it)
  stopSmooth() {
    const job = this.smooth;
    if (!job) return;
    this.smooth = null;
    job.cancelled = true;
    clearTimeout(job.timer);
    if (job.url) URL.revokeObjectURL(job.url);
    // stops what is still coming and removes the parts
    job.copy?.cancel();
    delete this.stage?.dataset.smooth;
  }
  // the copy comes on from about where the player is (after a seek, from there)
  focusSmooth() {
    const c = this.smooth?.copy;
    const dur = this.player?.duration;
    if (!c || !dur || c.cancelled) return;
    c.focus(Math.max(0, (this.player.el.currentTime / dur) * c.size - c.part / 4));
  }
  async copyForSmooth(job) {
    // a format Chrome cannot play stays unplayable from a copy too
    if (this.player?.el?.error?.code === 4) return this.smoothFailed(job, new Error('format'));
    const ep = await endpoints();
    const id = encodeURIComponent(this.file.id);
    const url =
      job.rev && job.rev !== this.headRev && job.rev !== 'head'
        ? `${ep.api}/drive/v3/files/${id}/revisions/${encodeURIComponent(job.rev)}?alt=media`
        : `${ep.api}/drive/v3/files/${id}?alt=media&supportsAllDrives=true`;
    // The whole file when it fits the room the browser gives this site. On the web, a
    // bigger one is kept in part: a window ahead of the player, which the video helper
    // reads (the add-on has no helper that reads a copy, so no window there).
    // (the tests stand in a smaller room)
    const room = ep.smoothRoom ? Math.min(await copyRoom(), ep.smoothRoom) : await copyRoom();
    if (job.cancelled) return;
    const part = ep.smoothPart || PART;
    const whole = job.size <= Math.min(room, COPY_MAX);
    const keep = whole ? Infinity : WEB ? Math.min(room, WINDOW_MAX) : 0;
    if (!whole && keep < (PARALLEL + 2) * part) return this.smoothFailed(job, new Error('not enough room in the browser for a copy'));
    const rev = job.rev && job.rev !== this.headRev && job.rev !== 'head' ? job.rev : this.headRev || this.file.headRevisionId || 'head';
    const copy = (job.copy = new SmoothCopy({
      key: copyKey(this.file.id, rev),
      url,
      size: job.size,
      mime: this.versions?.find((v) => v.id === job.rev)?.mimeType || this.file.mimeType || '',
      part,
      keep,
      token: (force) => this.app.drive.token(force),
      onProgress: (c) => {
        job.loaded = c.loaded;
        this.showBuffered();
      },
    }));
    job.window = !copy.whole;
    this.stage.dataset.smooth = job.window ? 'ahead' : 'copying';
    const dur = this.player?.duration;
    // (a window runs until the review closes)
    await copy.start(dur ? (this.player.el.currentTime / dur) * job.size : 0);
    if (job.cancelled) return;
    const blob = await copy.blob();
    if (job.cancelled) return;
    job.url = URL.createObjectURL(blob);
    job.loaded = job.size;
    // not in the middle of a scrub, a seek or a reverse shuttle
    for (let i = 0; i < 40 && !job.cancelled && (this.scrubbing || this.player.el.seeking || this.player._rev); i++) await sleep(250);
    if (job.cancelled) return;
    const ok = await this.player.swap(job.url);
    if (job.cancelled) return;
    if (!ok) {
      job.failed = true;
      await this.player.swap(this.srcFor(job.rev));
      URL.revokeObjectURL(job.url);
      job.url = null;
      job.copy.cancel();
      this.stage.dataset.smooth = 'failed';
      this.showBuffered();
      return;
    }
    job.ready = true;
    this.stage.dataset.smooth = 'ready';
    this.showBuffered();
    if (!this.app.settings.smoothTold) {
      this.app.saveSettings?.({ smoothTold: true });
      toast('Smooth playback: the whole file is on this computer now, so playing and scrubbing no longer wait for Drive.', { kind: 'ok', timeout: 6000 });
    }
  }
  smoothFailed(job, e) {
    if (job.cancelled) return;
    console.warn('smooth copy stopped:', e?.message || e);
    job.failed = true;
    // what came of it goes too
    job.copy?.cancel();
    if (this.stage) this.stage.dataset.smooth = 'failed';
    this.showBuffered();
  }
  // the bar under the timeline: what is on this computer (the parts of the copy, at
  // about their place in time) joined with what the player has buffered
  showBuffered() {
    const p = this.player;
    const tl = this.timeline;
    if (!tl || !p?.video) return;
    const job = this.smooth;
    const dur = p.duration;
    if (job?.ready && dur) return tl.setBuffered([[0, dur]]);
    const ranges = p.buffered();
    if (job?.copy && !job.failed && job.size && dur) {
      const k = dur / job.size;
      return tl.setBuffered(joinRanges([...ranges, ...job.copy.ranges().map(([a, b]) => [a * k, b * k])]));
    }
    tl.setBuffered(ranges);
  }
  // A video streams through ReviewDrop's background worker, which Chrome stops when it
  // seems idle, cutting the stream. A small message every 20 seconds keeps it awake
  // while a review is open.
  keepAwake() {
    clearInterval(this.awakeTimer);
    if (this.local || !['video', 'audio'].includes(this.kind)) return;
    const ping = () => {
      if (!this.smooth?.ready || this.compare) chrome.runtime.sendMessage({ type: 'ping' }).catch(() => {});
    };
    this.awakeTimer = setInterval(ping, 20000);
  }
  // Playback waiting on the network for a long time, or the stream broke: load it
  // again at the same frame (at most three times a minute).
  watchStall(waiting) {
    clearTimeout(this.stallTimer);
    if (!waiting || this.local || this.smooth?.ready) return;
    this.stalls = (this.stalls || 0) + 1;
    this.heavyHint();
    this.stallTimer = setTimeout(async () => {
      const p = this.player;
      if (!p || p.paused || p.el.readyState >= 3) return;
      if ((await this.recover()) === false) this.mediaError({ message: 'The video stopped loading. Check your connection or sign in again.' });
    }, 12000);
  }
  // true: playing again; false: tried and failed; null: not tried (busy, or tried
  // three times in the last minute)
  async recover() {
    if (this.recovering || this.local || !this.player?.video) return null;
    const now = Date.now();
    this.recoveries = (this.recoveries || []).filter((t) => now - t < 60000);
    if (this.recoveries.length >= 3) return null;
    this.recoveries.push(now);
    this.recovering = true;
    try {
      this.msg.classList.remove('hidden');
      this.msg.replaceChildren(h('div', { class: 'box' }, h('div', { class: 'spinner' }), h('p', null, 'Reconnecting…')));
      try {
        await this.app.drive.token();
      } catch (e) {
        if (e.auth) this.app.showReconnect(e.message);
        return false;
      }
      const ok = await this.player.swap(this.mediaSrc());
      if (ok) this.msg.classList.add('hidden');
      return ok;
    } finally {
      this.recovering = false;
    }
  }
  // A camera original can need more than streaming can give. Said once per file, and
  // only when there is no whole copy for smooth playback coming.
  heavyHint() {
    if (this.heavyTold || this.local || this.stalls < 2 || (this.smooth && !this.smooth.failed && !this.smooth.window)) return;
    const size = this.sizeOf(this.rev);
    const dur = this.player?.duration;
    if (!size || !dur) return;
    const mbps = (size * 8) / dur / 1e6;
    if (mbps < 25) return;
    this.heavyTold = true;
    const canEdit = !!this.file.capabilities?.canEdit;
    toast(
      `This file needs about ${Math.round(mbps)} Mbit/s to stream, more than the connection keeps up with. For smooth review, export an H.264 copy at about 10 Mbit/s${canEdit ? ' and upload it as a new version.' : ' (ask the owner for one).'}`,
      { timeout: 16000, action: canEdit ? { label: 'Upload version', onClick: () => this.pickVersionFile() } : undefined }
    );
  }

  async openLocal() {
    const f = this.params.file;
    this.file = { id: null, name: f.name, mimeType: f.type, capabilities: { canComment: true, canEdit: false } };
    // a local file uses a free review too (the plans are in place of this screen otherwise)
    if (await this.app.reviewLocked(this.file, `local|${f.name}|${f.size}|${f.lastModified}`)) return this.stillHere() && this.app.showWall(this.file);
    if (!this.stillHere()) return;
    this.kind = guessKind(f);
    document.title = `${f.name} · ReviewDrop`;
    if (!['video', 'image', 'audio'].includes(this.kind)) return this.unsupported();
    this.versions = [{ id: 'local', n: 1, label: 'V1' }];
    this.rev = this.headRev = 'local';
    this.store = new LocalStore(`${f.name}|${f.size}|${f.lastModified}`, { name: this.app.settings.localName });
    this.store.addEventListener('change', (e) => this.onStoreChange(e.detail));
    this.renderHeader();
    this.buildMedia();
    this.buildComposer();
    this.objectUrl = URL.createObjectURL(f);
    this.player.load(this.objectUrl);
    if (this.kind === 'video') this.probePromise = this.probe(blobReader(f));
    await Promise.race([this.probePromise, sleep(1500)]);
    if (!this.stillHere()) return;
    await this.loadComments();
  }

  unsupported() {
    this.msg.replaceChildren(
      h(
        'div',
        { class: 'box' },
        icon('file', 22),
        h('p', null, 'ReviewDrop reviews video, images and audio. This file opens in Google Drive instead.'),
        this.file?.webViewLink ? btn({ label: 'Open in Google Drive', kind: 'primary', icon: 'external', onClick: () => chrome.tabs.create({ url: this.file.webViewLink }) }) : null
      )
    );
    this.listEl.replaceChildren();
    this.composerEl.classList.add('hidden');
  }

  async loadComments() {
    try {
      await this.store.load();
    } catch (e) {
      if (this.gone) return;
      this.listEl.replaceChildren(
        emptyState({ icon: 'warn', title: 'Comments did not load', text: e.message, action: { label: 'Try again', icon: 'refresh', onClick: () => this.loadComments() } })
      );
      if (e.auth) this.app.showReconnect(e.message);
      return;
    }
    if (this.gone) return;
    // Only the first load follows a deep link (?c= comment, ?t= time). A refresh
    // must not move the playhead or the selection.
    const first = !this.commentsLoaded;
    this.commentsLoaded = true;
    if (!first) return;
    if (this.selected && this.store.get(this.selected)) {
      this.scrollToSel = true;
      this.select(this.selected, { seek: true });
    } else if (this.params.t != null && this.player?.video) {
      const t = parseFloat(this.params.t);
      if (isFinite(t)) this.whenReady(() => this.player.seekFrame(frameOf(t, this.fps)));
    }
  }

  // other people's new notes, replies and decisions, as they come in
  announce(fresh) {
    for (const c of fresh.slice(0, 2)) {
      if (c.decision && !c.replyFrom) {
        toast(c.decision === 'approved' ? `${c.author.name} approved this version` : `${c.author.name} asked for changes`, { kind: c.decision === 'approved' ? 'ok' : 'info' });
        continue;
      }
      toast(c.replyFrom ? `${c.replyFrom} replied` : `${c.author.name} commented${c.t != null ? ' at ' + this.fmt(c.t) : ''}`, {
        action: { label: 'Show', onClick: () => this.select(c.id, { seek: true, scroll: true }) },
      });
    }
    if (fresh.length && !document.hidden) this.markSeen();
  }

  async poll() {
    if (document.hidden || !this.store || this.local || this.polling) return;
    this.polling = true;
    try {
      const fresh = await this.store.poll();
      if (fresh?.length) this.announce(fresh);
      this.markViewing();
      await this.checkHead();
    } catch (e) {
      if (e.auth) this.app.showReconnect(e.message);
    } finally {
      this.polling = false;
    }
  }

  // ------------------------------------------------------------------ header
  renderHeader() {
    const app = this.app;
    const f = this.file;
    const meta = this.metaEl;
    meta.replaceChildren();
    if (this.local) {
      meta.append(h('span', { class: 'muted', style: { fontSize: '11.5px' } }, 'On this computer · notes stay here'));
    } else {
      const v = this.versions.find((x) => x.id === this.rev) || this.versions[this.versions.length - 1];
      const canVersion = f.capabilities?.canEdit;
      if (this.versions.length > 1 || canVersion) {
        const vb = h('button', { type: 'button', class: `vbtn${this.rev === this.headRev ? '' : ' solid'}`, 'aria-label': 'Versions' }, v.label, icon('chevronDown', 12));
        vb.addEventListener('click', () => this.versionMenu(vb));
        meta.append(vb);
      }
      // the editor's status, or a reviewer's newer Approve / Request changes on this version
      const eff = this.effective();
      this.effKey = `${eff.id}|${eff.at}`;
      const st = statusOf(eff.id);
      const canEdit = !!f.capabilities?.canEdit;
      const why = eff.decided ? `${eff.me ? 'You' : eff.by} ${eff.id === 'approved' ? 'approved this version' : 'asked for changes'} ${timeAgo(eff.at)}` : '';
      const pill = h(
        'button',
        {
          type: 'button',
          class: `pill${st.id === 'none' ? ' neutral' : ''}`,
          style: st.id === 'none' ? null : { background: st.color, color: st.ink },
          disabled: !canEdit,
          title: canEdit ? (why ? `${why}. Click to change the status.` : 'Change status') : why || 'The editor sets the status. Use Approve or Request changes.',
        },
        st.label,
        canEdit ? icon('chevronDown', 11) : null
      );
      pill.addEventListener('click', () =>
        menu(
          pill,
          [why ? { heading: why } : null, ...STATUS.map((s) => ({ label: s.label, swatch: s.color, checked: s.id === st.id ? true : undefined, onClick: () => this.setStatus(s.id) }))],
          { align: 'start', width: 240 }
        )
      );
      meta.append(pill);
    }
    this.countEl = h('span', { class: 'muted tnum', style: { fontSize: '11.5px', whiteSpace: 'nowrap' } });
    meta.append(this.countEl);

    const a = this.actionsEl;
    a.replaceChildren();
    // Share: send the file for review when you may share it; otherwise send your notes
    a.append(btn({ icon: 'share', label: 'Share', kind: 'sm', cls: 'rv-share', title: f.capabilities?.canShare ? 'Send for review' : this.local ? 'Share your notes' : 'Share the review link and your notes', onClick: () => this.share() }));
    if (app.mode === 'panel' && !this.local) {
      a.append(btn({ icon: 'tab', kind: 'ghost', aria: 'Open in a full tab', onClick: () => this.openInTab() }));
    }
    // Download: the file on screen, straight to this computer (whoever opened the review
    // link can keep the cut they were sent)
    if (this.canDownload()) a.append(btn({ icon: 'download', kind: 'ghost', cls: 'rv-download', aria: 'Download', title: `Download this ${this.what()}`, onClick: () => this.downloadFile() }));
    const more = btn({ icon: 'more', kind: 'ghost', aria: 'More' });
    more.addEventListener('click', () => this.moreMenu(more));
    a.append(more);
  }

  // The header's Share button. A file you may share: send it for review. Any other
  // file (view-only, only the owner may share, or on this computer): send your notes
  // by email or as text, since they can't go into Drive.
  async share() {
    const f = this.file;
    if (!f) return;
    if (!this.local && f.capabilities?.canShare) {
      return openShare(this.app, f, { onSent: () => this.onSentForReview() });
    }
    const rows = this.exportRows();
    // no notes yet: the file itself still goes (its review link), except a file on
    // this computer, which has no link
    if (!rows.length && this.local) return toast('No notes to share yet: pause on a frame and write one.');
    // whoever shared it with you, else its owner
    const who = this.local ? null : f.sharingUser && !f.sharingUser.me ? f.sharingUser : f.owners?.find((o) => !o.me);
    // the review link opens the file in their ReviewDrop, or in Drive for them
    const link = this.local ? '' : await reviewLink({ id: f.id, name: f.name }).catch(() => f.webViewLink || '');
    openShareNotes(this.app, f, {
      reason: this.local ? 'local' : f.capabilities?.canComment === false ? 'view' : 'owner',
      text: rows.length ? toMessage(rows, this.exportMeta(), { link }) : '',
      count: rows.length,
      link,
      toEmail: who?.emailAddress || '',
    });
  }

  // ------------------------------------------------------------ download
  // what the file is, in words ("video")
  what() {
    return ['video', 'image', 'audio'].includes(this.kind) ? this.kind : 'file';
  }
  // On the website, a Drive file can be downloaded by anyone who may open it, unless its
  // owner turned downloads off for viewers (Drive's canDownload)
  canDownload() {
    return WEB && !this.local && !!this.file && this.file.capabilities?.canDownload !== false;
  }
  // The version on screen, saved to this computer under its own name. The video helper
  // fetches it from Drive with your Google token and hands it to the browser as a download
  // (web/sw.js, `dl=`), from the copy for smooth playback where it has the parts: nothing
  // big is held in the page. It is opened in a hidden frame: Chrome sends an <a download>
  // past the helper, straight to the site, but a frame's page goes through it. Without
  // the helper the review already holds the whole file (loadBlobFallback), and that is
  // saved.
  async downloadFile() {
    const f = this.file;
    if (!this.canDownload()) return;
    // the file's name in Drive; an older version keeps the name it was uploaded with
    const v = this.versions.find((x) => x.id === this.rev);
    const older = v && this.rev !== this.headRev && this.rev !== 'head';
    const name = String((older && v.name) || f.name || this.what()).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 180) || this.what();
    if (await this.ensureStream()) {
      // a first byte, to say here why it can't be had (signed out, no access) rather
      // than leave a broken download
      const src = this.srcFor(this.rev);
      try {
        const r = await fetch(src, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
        const why = r.ok ? '' : (await r.text().catch(() => '')).slice(0, 140);
        r.body?.cancel().catch(() => {});
        if (!r.ok) throw new Error(why || `Google Drive answered ${r.status}.`);
      } catch (e) {
        return toast(`Couldn’t download it: ${e.message || 'no connection.'}`, { kind: 'error' });
      }
      const u = new URL(src, location.href);
      u.searchParams.set('dl', name);
      const frame = h('iframe', { src: u.href, title: 'Download', 'aria-hidden': 'true', tabindex: '-1', class: 'dl-frame', style: { display: 'none' } });
      document.body.append(frame);
      // (the download goes on by itself once it has started)
      setTimeout(() => frame.remove(), 120_000);
    } else if (this.objectUrl) {
      const a = h('a', { href: this.objectUrl, download: name, style: { display: 'none' } });
      document.body.append(a);
      a.click();
      a.remove();
    } else return toast('Downloading isn’t possible here. Use Open in Google Drive in the ⋯ menu.', { kind: 'error' });
    toast(`Downloading “${name}”. It shows in your browser’s downloads.`, { kind: 'ok' });
  }

  openInTab() {
    const q = new URLSearchParams();
    if (this.rev !== this.headRev) q.set('v', this.rev);
    if (this.player?.video) q.set('t', this.player.time.toFixed(3));
    if (this.selected) q.set('c', this.selected);
    this.player?.pause();
    this.app.openInTab(`#/r/${encodeURIComponent(this.file.id)}?${q}`);
  }

  moreMenu(anchor) {
    const f = this.file;
    const wide = innerWidth >= 900;
    const canCompare = !this.local && this.kind === 'video' && this.versions.length > 1;
    menu(
      anchor,
      [
        this.canDownload() ? { label: `Download ${this.what()}`, icon: 'download', onClick: () => this.downloadFile() } : null,
        !this.local && f.webViewLink ? { label: 'Open in Google Drive', icon: 'external', onClick: () => chrome.tabs.create({ url: f.webViewLink }) } : null,
        !this.local ? { label: 'Copy review link', icon: 'link', onClick: async () => copyText(await reviewLink({ id: f.id, name: f.name }), 'Review link copied') } : null,
        !this.local && f.webViewLink ? { label: 'Copy Drive link', icon: 'link', onClick: () => copyText(f.webViewLink, 'Link copied') } : null,
        !this.local && f.capabilities?.canEdit ? { label: 'Upload new version…', icon: 'layers', onClick: () => this.pickVersionFile() } : null,
        canCompare ? { label: this.compare ? 'Stop comparing' : 'Compare versions', icon: 'compare', disabled: !wide && !this.compare, hint: wide ? '' : 'wider view', onClick: () => (this.compare ? this.stopCompare() : this.compareMenu(anchor)) } : null,
        !this.local && this.alertsReady ? { label: 'Email me about new notes', icon: 'bell', checked: !!this.emailOn, onClick: () => this.toggleEmailAlerts() } : null,
        { sep: true },
        { heading: 'Export comments' },
        { label: 'CSV spreadsheet', icon: 'download', onClick: () => this.exportAs('csv') },
        { label: 'Premiere Pro markers (XML)', icon: 'download', onClick: () => this.exportAs('xml') },
        { label: 'DaVinci Resolve markers (EDL)', icon: 'download', onClick: () => this.exportAs('edl') },
        { label: 'Text to-do list', icon: 'download', onClick: () => this.exportAs('txt') },
        { label: 'Print or save as PDF', icon: 'print', onClick: () => this.printReport() },
        { label: 'JSON backup', icon: 'download', onClick: () => this.exportAs('json') },
        { sep: true },
        !this.local ? { label: 'Refresh comments', icon: 'refresh', onClick: () => this.loadComments() } : null,
        { label: 'Keyboard shortcuts', icon: 'keyboard', hint: '?', onClick: () => openShortcuts() },
      ],
      { width: 250 }
    );
  }

  // Email alerts for this video: on by themselves for a video you own (unless you turned
  // them off for it, or in Settings); the ⋯ menu turns them on and off by hand.
  async syncEmailAlerts() {
    if (this.local || !this.room || !(await alertsAvailable()) || !this.stillHere()) return;
    this.alertsReady = true;
    try {
      const st = ownsFile(this.file) ? await this.alerts.auto(this.room, this.file) : await this.alerts.state(this.room);
      if (this.stillHere()) this.emailOn = !!st.on;
    } catch {
      // out of reach for now: the menu shows them off, and switching tries again
    }
  }
  async toggleEmailAlerts() {
    const on = !this.emailOn;
    try {
      const st = await this.alerts.set(this.room, this.file, on);
      this.emailOn = !!st.on;
      toast(this.emailOn ? 'You’ll get an email when someone else leaves a note on this video' : 'Email alerts are off for this video', { kind: 'ok' });
    } catch (e) {
      toast(e.message, { kind: 'error' });
    }
  }

  versionMenu(anchor) {
    const items = [{ heading: 'Versions' }];
    for (const v of this.versions.slice().reverse()) {
      items.push({
        label: `${v.label}${v.id === this.headRev ? ' · current' : ''} — ${v.modifiedTime ? shortDate(v.modifiedTime) : ''}`,
        checked: v.id === this.rev ? true : undefined,
        hint: v.size ? fmtBytes(v.size) : '',
        onClick: () => this.switchVersion(v.id),
      });
    }
    if (this.file.capabilities?.canEdit) {
      items.push({ sep: true }, { label: 'Upload new version…', icon: 'upload', onClick: () => this.pickVersionFile() });
    }
    if (this.kind === 'video' && this.versions.length > 1 && innerWidth >= 900) {
      items.push({ label: 'Compare versions…', icon: 'compare', onClick: () => this.compareMenu(anchor) });
    }
    menu(anchor, items, { align: 'start', width: 290 });
  }

  pickVersionFile() {
    const input = h('input', { type: 'file', accept: 'video/*,image/*,audio/*' });
    input.addEventListener('change', () => {
      const f = input.files[0];
      if (!f) return;
      const off = this.app.uploads.on(async (it) => {
        if (it.fileId !== this.file.id || it.status !== 'done') return;
        off();
        await this.reloadVersions(true);
        // a new cut is waiting for the client again
        if (this.file.capabilities?.canEdit) await this.setStatus('needs_review');
      });
      this.app.uploads.add([f], { fileId: this.file.id, targetName: this.file.name });
    });
    input.click();
  }

  async reloadVersions(jumpToHead) {
    const drive = this.app.drive;
    const file = await drive.get(this.file.id);
    this.file = file;
    const revs = await drive.revisions(file.id).catch(() => []);
    if (revs.length) this.versions = revs.map((r, i) => ({ id: r.id, n: i + 1, label: `V${i + 1}`, modifiedTime: r.modifiedTime, name: r.originalFilename, size: r.size, mimeType: r.mimeType, user: r.lastModifyingUser?.displayName }));
    this.headRev = file.headRevisionId || this.headRev;
    this.store.ctx.versions = this.versions.length > 1 ? this.versions : null;
    if (jumpToHead) this.switchVersion(this.headRev, { force: true });
    else this.renderHeader();
  }

  switchVersion(rev, { force = false, keepSelection = false } = {}) {
    if (rev === this.rev && !force) return;
    const t = this.player?.time || 0;
    this.rev = rev;
    // a selected comment from another version does not belong on this one
    const sel = !keepSelection && this.selected && this.store?.get(this.selected);
    if (sel && sel.rev && sel.rev !== rev) this.selected = null;
    if (!keepSelection) this.setDrawFor(null);
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    if (rev === this.headRev) q.delete('v');
    else q.set('v', rev);
    q.delete('c');
    history.replaceState(null, '', `#/r/${encodeURIComponent(this.file.id)}${q.toString() ? '?' + q : ''}`);
    this.msg.classList.remove('hidden');
    this.msg.replaceChildren(h('div', { class: 'box' }, h('div', { class: 'spinner' })));
    this.player.load(this.srcFor(rev));
    this.stopSmooth();
    this.armSmooth();
    this.whenReady(() => this.player.seek(Math.min(t, this.player.duration)));
    if (this.kind === 'video') this.probe(urlReader(this.srcFor(rev)));
    this.renderHeader();
    this.renderComments();
    if (this.compare) this.stopCompare();
  }

  async setStatus(id) {
    try {
      // the time goes with it, so a reviewer's newer decision can win over it
      const props = { [STATUS_KEY]: id === 'none' ? null : id, [STATUS_AT_KEY]: new Date().toISOString() };
      const res = await this.app.drive.update(this.file.id, { properties: props }, 'id,properties');
      this.file.properties = res.properties || {};
      this.renderHeader();
      this.renderDecision();
      this.updateCounts();
      toast(`Status: ${statusOf(id).label}`, { kind: 'ok' });
    } catch (e) {
      this.app.handleError(e);
    }
  }

  // ------------------------------------------------------------------ decisions
  // Status to show: the status property, or a newer Approve / Request changes on this version.
  effective() {
    if (this.local || !this.file) return { id: 'none', decided: false };
    const decision = this.store ? newestDecision(this.store.list(), this.headRev) : null;
    return effectiveStatus({ properties: this.file.properties, headRevisionId: this.headRev }, decision);
  }
  decisionsNow() {
    return this.store
      .list()
      .filter((c) => c.decision && (!c.rev || c.rev === this.headRev))
      .sort((a, b) => Date.parse(b.createdTime) - Date.parse(a.createdTime));
  }
  // Reviewers get one clear next step ("Done reviewing? Request changes / Approve");
  // editors see the client's latest decision on this version.
  renderDecision() {
    const el = this.decisionEl;
    if (!el) return;
    el.replaceChildren();
    // live notes take decisions from anyone who can open the file; without them, Drive
    // comments do from people Drive lets comment
    const usable = !this.local && this.store && (this.store.kind === 'live' || this.store.drive?.canComment) && this.file && ['video', 'image', 'audio'].includes(this.kind);
    if (!usable) return el.classList.add('hidden');
    const canEdit = !!this.file.capabilities?.canEdit;
    const all = this.decisionsNow();
    const label = (c) => (c.decision === 'approved' ? 'approved this version' : 'asked for changes');
    const mark = (st) => h('span', { class: `dec-ic ${st}` }, icon(st === 'approved' ? 'check' : 'refresh', 13));
    if (!canEdit && this.store.canComment) {
      const mine = all.find((c) => c.author.me);
      if (mine) {
        const change = h('button', { type: 'button', class: 'linkbtn' }, 'Change');
        change.addEventListener('click', () =>
          menu(change, [
            mine.decision === 'approved' ? { label: 'Request changes instead', icon: 'refresh', onClick: () => this.decide('changes') } : { label: 'Approve instead', icon: 'check', onClick: () => this.decide('approved') },
            { label: 'Withdraw my decision', icon: 'close', onClick: () => this.store.remove(mine.id).catch((e) => toast(e.message, { kind: 'error' })) },
          ])
        );
        el.append(mark(mine.decision), h('span', { class: 'grow dec-text' }, h('b', null, `You ${label(mine)}`), h('span', { class: 'muted' }, ` · ${timeAgo(mine.createdTime)}`)), change);
      } else {
        el.append(
          h('span', { class: 'grow dec-q' }, 'Done reviewing?'),
          btn({ label: 'Request changes', kind: 'sm', onClick: () => this.decide('changes') }),
          btn({ label: 'Approve', icon: 'check', kind: 'primary sm', onClick: () => this.decide('approved') })
        );
      }
    } else if (all.length) {
      const c = all[0];
      el.append(
        mark(c.decision),
        h('span', { class: 'grow dec-text' }, h('b', null, `${c.author.me ? 'You' : c.author.name} ${label(c)}`), c.text ? ` — “${clip(c.text, 90)}”` : '', h('span', { class: 'muted' }, ` · ${timeAgo(c.createdTime)}`))
      );
    } else return el.classList.add('hidden');
    el.classList.remove('hidden');
  }
  async decide(st) {
    let note = '';
    if (st === 'changes') {
      note = await this.askNote();
      if (note == null) return;
    }
    try {
      const c = await this.store.decide({ st, note, rev: this.headRev });
      toast(st === 'approved' ? 'Approved. The editor gets an alert.' : 'Change request sent. The editor gets an alert.', {
        kind: 'ok',
        action: { label: 'Undo', onClick: () => this.store.remove(c.id).catch((e) => toast(e.message, { kind: 'error' })) },
      });
    } catch (e) {
      this.app.handleError(e);
    }
  }
  // "What should change?" (optional). Resolves the note, or null when cancelled.
  askNote() {
    return new Promise((resolve) => {
      const ta = h('textarea', { class: 'input', rows: 3, 'aria-label': 'What should change?', placeholder: 'Optional. Your timecoded notes are already there.' });
      dialog({
        title: 'Request changes',
        body: h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'What should change?'), ta),
        actions: [
          { label: 'Cancel', value: null },
          { label: 'Send', kind: 'primary', value: 'send' },
        ],
        onClose: (v) => resolve(v === 'send' ? ta.value.trim() : null),
      });
      setTimeout(() => ta.focus(), 30);
    });
  }

  // ------------------------------------------------------------------ new versions
  // Picks up a version someone else uploaded while you watch, and the status they set.
  async checkHead() {
    if (this.local || !this.file || this.checkingHead) return;
    this.checkingHead = true;
    try {
      const f = await this.app.drive.get(this.file.id, 'id,headRevisionId,properties,modifiedTime,lastModifyingUser(displayName,me)');
      if (JSON.stringify(f.properties || {}) !== JSON.stringify(this.file.properties || {})) {
        this.file.properties = f.properties || {};
        this.renderHeader();
        this.renderDecision();
      }
      const head = f.headRevisionId;
      if (head && this.headRev && head !== this.headRev && head !== this.noticedHead) {
        this.noticedHead = head;
        this.showNewVersion(f);
      }
    } catch {
    } finally {
      this.checkingHead = false;
    }
  }
  showNewVersion(f) {
    const who = f.lastModifyingUser?.me ? 'You' : f.lastModifyingUser?.displayName || 'Someone';
    const go = btn({ label: 'Watch it', kind: 'primary sm' });
    go.addEventListener('click', async () => {
      this.verBanner.classList.add('hidden');
      if (this.file.capabilities?.canEdit) await this.reloadVersions(true).catch((e) => this.app.handleError(e));
      else this.app.route(); // opens again, on the new version
    });
    this.verBanner.replaceChildren(
      icon('layers', 15),
      h('span', { class: 'grow' }, `${who} uploaded a new version`),
      go,
      btn({ icon: 'close', kind: 'ghost sm', aria: 'Dismiss', onClick: () => this.verBanner.classList.add('hidden') })
    );
    this.verBanner.classList.remove('hidden');
  }

  // ------------------------------------------------------------------ media
  buildMedia() {
    const p = (this.player = new Player(this.paneA, this.kind));
    this.guideCanvas = h('canvas', { class: 'guides' });
    this.drawCanvas = h('canvas', { class: 'draw' });
    this.drawbar = this.buildDrawbar();
    this.paneA.append(this.guideCanvas, this.drawCanvas);
    if (this.kind === 'audio') this.paneA.append(h('div', { class: 'audio-art' }, icon('audio', 64)));
    this.paneA.append(this.msg);
    this.wireDrawing();

    p.addEventListener('meta', () => {
      this.msg.classList.add('hidden');
      const { w, h: hh } = p.size;
      if (w && hh) this.stage.style.aspectRatio = `${w} / ${hh}`;
      this.timeline?.setDuration(p.duration);
      this.updateTimeReadout();
      this.resizeCanvases();
      this.flushReady();
    });
    p.addEventListener('error', (e) => this.mediaError(e.detail));
    if (this.kind === 'image') return;

    this.timeline = new Timeline({ format: (t) => this.fmt(timeOf(frameOf(t, this.fps), this.fps)) });
    this.timeline.addEventListener('scrub', (e) => {
      const { t, phase } = e.detail;
      if (phase === 'start') {
        this.wasPlaying = !p.paused;
        p.pause();
      }
      this.scrubbing = phase !== 'end';
      p.seekFrame(frameOf(t, this.fps));
      if (phase === 'end' && this.wasPlaying) p.play();
    });
    this.timeline.addEventListener('marker', (e) => this.select(e.detail.id, { seek: true, scroll: true }));
    this.timeline.addEventListener('range', (e) => this.dragRange(e.detail));
    this.timelineSlot.replaceWith(this.timeline.el);
    this.timelineSlot = this.timeline.el;
    this.transportSlot.replaceWith(this.buildTransport());

    p.addEventListener('time', () => this.onTime());
    p.addEventListener('state', () => this.onState());
    p.addEventListener('buffer', () => this.showBuffered());
    p.el.addEventListener?.('seeking', () => this.focusSmooth());
    p.el.addEventListener?.('timeupdate', () => this.focusSmooth());
    p.addEventListener('waiting', (e) => {
      if (!this.local) this.watchStall(e.detail.waiting && !p.paused);
      if (e.detail.waiting && !p.paused) {
        this.msg.classList.remove('hidden');
        this.msg.replaceChildren(h('div', { class: 'box' }, h('div', { class: 'spinner' })));
      } else if (!e.detail.waiting) this.msg.classList.add('hidden');
    });
    const vol = this.app.settings.volume ?? 1;
    p.el.volume = vol;
    p.el.muted = !!this.app.settings.muted;
  }

  whenReady(fn) {
    if (this.player && (this.player.kind === 'image' ? this.player.el.complete : this.player.el.readyState >= 1)) fn();
    else (this.readyQueue ||= []).push(fn);
  }
  flushReady() {
    const q = this.readyQueue || [];
    this.readyQueue = [];
    for (const fn of q) fn();
  }

  async mediaError({ message, code }) {
    if (code === 2 && !this.local && (await this.recover())) return;
    this.msg.classList.remove('hidden');
    this.msg.replaceChildren(
      h(
        'div',
        { class: 'box' },
        icon('warn', 22),
        h('p', null, message),
        h(
          'div',
          { style: { display: 'flex', gap: '6px' } },
          btn({
            label: 'Try again',
            onClick: async () => {
              const r = await chrome.runtime.sendMessage({ type: 'auth:token' });
              if (!r?.ok) return this.app.showReconnect(r?.error);
              this.player.load(this.mediaSrc());
              this.msg.replaceChildren(h('div', { class: 'box' }, h('div', { class: 'spinner' })));
            },
          }),
          this.file?.webViewLink ? btn({ label: 'Open in Drive', icon: 'external', onClick: () => chrome.tabs.create({ url: this.file.webViewLink }) }) : null
        )
      )
    );
  }

  async probe(reader) {
    try {
      const info = await probeMp4(reader);
      const v = info?.video;
      if (v) {
        if (v.prores) toast('This is ProRes, which Chrome cannot play. Upload an H.264 or HEVC review copy as a new version.', { kind: 'error' });
        const fps = snapRate(v.fps);
        if (fps && this.fpsSource !== 'manual') this.setFps(fps, v.vfr ? 0 : v.frames, 'file');
      }
    } catch (e) {
      console.warn('fps probe failed', e);
    }
  }

  setFps(fps, frames, source) {
    this.fps = fps;
    this.fpsSource = source;
    this.player?.setFps(fps, frames || 0);
    if (this.store?.ctx) this.store.ctx.fps = fps;
    if (this.fpsBtn) this.fpsBtn.querySelector('.btn-label').textContent = `${fps} fps`;
    this.updateTimeReadout();
    this.renderComments();
  }

  fmt(t) {
    if (t == null) return '';
    const df = this.app.settings.dropFrame && isDropRate(this.fps);
    if (this.kind === 'audio' && this.app.settings.tcMode === 'tc') return formatTime(t, this.fps, 'std');
    return formatTime(t, this.fps, this.app.settings.tcMode, df);
  }

  buildTransport() {
    const p = this.player;
    this.playBtn = btn({ icon: 'play', kind: 'play', aria: 'Play or pause (Space)', onClick: () => p.toggle() });
    const back = btn({ icon: 'stepBack', kind: 'ghost', aria: 'Previous frame (←)', onClick: () => p.step(-1) });
    const fwd = btn({ icon: 'stepFwd', kind: 'ghost', aria: 'Next frame (→)', onClick: () => p.step(1) });
    this.tcNow = h('span', null, '00:00:00:00');
    this.tcDur = h('span', { class: 'dur' });
    const tc = h('button', { type: 'button', class: 'tc-read', title: 'Change the time display' }, this.tcNow, h('span', { class: 'dur' }, ' / '), this.tcDur);
    tc.addEventListener('click', () => {
      const order = ['tc', 'frames', 'std'];
      const next = order[(order.indexOf(this.app.settings.tcMode) + 1) % order.length];
      this.app.saveSettings({ tcMode: next }).then(() => {
        this.updateTimeReadout();
        this.renderComments();
      });
    });
    this.rateBtn = btn({ label: '1×', kind: 'ghost sm', cls: 'rate tr-speed', aria: 'Playback speed' });
    this.rateBtn.addEventListener('click', () =>
      menu(this.rateBtn, RATES.map((r) => ({ label: `${r}×`, checked: p.el.playbackRate === r ? true : undefined, onClick: () => p.setRate(r) })), { width: 140 })
    );
    this.fpsBtn = btn({ label: `${this.fps} fps`, kind: 'ghost sm', cls: 'hide-xs rate', aria: 'Frame rate' });
    this.fpsBtn.addEventListener('click', () =>
      menu(
        this.fpsBtn,
        [
          { heading: this.fpsSource === 'file' ? 'Read from the file' : this.fpsSource === 'manual' ? 'Set by you' : 'Not read yet' },
          ...FPS_CHOICES.map((f) => ({ label: `${f} fps`, checked: f === this.fps ? true : undefined, onClick: () => this.setFps(f, 0, 'manual') })),
        ],
        { width: 170 }
      )
    );
    this.loopBtn = btn({ icon: 'loop', kind: 'ghost', aria: 'Loop the in/out range', pressed: false, cls: 'hide-xs' });
    this.loopBtn.addEventListener('click', () => this.toggleLoop());
    this.guideBtn = btn({ icon: 'guides', kind: 'ghost', aria: 'Guides (G)', cls: 'tr-guides' });
    this.guideBtn.addEventListener('click', () =>
      menu(this.guideBtn, GUIDES.map((g) => ({ label: g.label, checked: g.id === this.guide ? true : undefined, onClick: () => this.setGuide(g.id) })), { width: 210 })
    );
    this.muteBtn = btn({ icon: p.el.muted ? 'mute' : 'volume', kind: 'ghost', aria: 'Mute (M)', onClick: () => this.toggleMute() });
    this.vol = h('input', { type: 'range', class: 'vol', min: '0', max: '1', step: '0.05', value: String(p.el.volume), 'aria-label': 'Volume' });
    this.vol.addEventListener('input', () => {
      p.el.volume = Number(this.vol.value);
      p.el.muted = p.el.volume === 0;
      this.app.saveSettings({ volume: p.el.volume, muted: p.el.muted });
    });
    const fs = btn({ icon: 'expand', kind: 'ghost', aria: 'Full screen (F)', onClick: () => this.toggleFullscreen() });
    return h('div', { class: 'transport' }, this.playBtn, back, fwd, tc, h('span', { class: 'grow' }), this.rateBtn, this.fpsBtn, this.loopBtn, this.guideBtn, this.muteBtn, this.vol, fs);
  }

  updateTimeReadout() {
    const p = this.player;
    if (!p || !p.video || !this.tcNow) return;
    this.tcNow.textContent = this.fmt(timeOf(p.frame, this.fps));
    this.tcDur.textContent = p.duration ? this.fmt(timeOf(p.lastFrame, this.fps)) : '';
    if (this.tcChipText) this.updateChip();
  }

  onTime() {
    const p = this.player;
    this.timeline.setTime(p.time);
    this.updateTimeReadout();
    if (this.fpsSource === 'default' && !p.paused) this.sampleFps(p.time);
    this.syncDrawingVisibility();
    this.syncCompare();
  }
  sampleFps(t) {
    const s = this.fpsSamples;
    if (s.length && t > s[s.length - 1]) s.push(t);
    else if (!s.length) s.push(t);
    if (s.length >= 40) {
      const d = [];
      for (let i = 1; i < s.length; i++) d.push(s[i] - s[i - 1]);
      d.sort((a, b) => a - b);
      const small = d.filter((x) => x > 0.004 && x < 0.1);
      const med = small[Math.floor(small.length / 4)];
      const fps = med ? snapRate(1 / med) : null;
      if (fps) this.setFps(fps, 0, 'playback');
      this.fpsSamples = [];
      if (!fps) this.fpsSource = 'unknown';
    }
  }
  onState() {
    const p = this.player;
    this.playBtn.replaceChildren(icon(p.paused ? 'play' : 'pause'));
    const r = p.rate;
    this.rateBtn.querySelector('.btn-label').textContent = r < 0 ? `◀ ${-r}×` : `${r}×`;
    this.muteBtn.replaceChildren(icon(p.el.muted ? 'mute' : 'volume'));
    this.syncDrawingVisibility();
    if (this.compare) {
      const b = this.compare.video;
      if (p.paused) {
        b.pause();
        b.currentTime = p.el.currentTime;
      } else {
        b.playbackRate = p.el.playbackRate;
        b.currentTime = p.el.currentTime;
        b.play().catch(() => {});
      }
    }
  }

  toggleMute() {
    const v = this.player?.el;
    if (!v || !this.player.video) return;
    v.muted = !v.muted;
    this.app.saveSettings({ muted: v.muted });
  }
  toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else this.stage.requestFullscreen?.().catch(() => toast('Full screen is not available here. Open the review in a tab.'));
  }
  toggleLoop() {
    const on = this.loopBtn.getAttribute('aria-pressed') !== 'true';
    if (on && (this.range.a == null || this.range.b == null)) {
      toast('Mark an in (I) and out (O) point first');
      return;
    }
    this.loopBtn.setAttribute('aria-pressed', String(on));
    this.player.loop = on ? { a: this.range.a, b: this.range.b } : null;
  }

  // ------------------------------------------------------------------ guides
  setGuide(id) {
    this.guide = id;
    this.guideBtn?.setAttribute('aria-pressed', String(id !== 'off'));
    this.drawGuides();
  }
  cycleGuide() {
    const i = GUIDES.findIndex((g) => g.id === this.guide);
    const next = GUIDES[(i + 1) % GUIDES.length];
    this.setGuide(next.id);
    toast(next.label, { timeout: 1200 });
  }
  box(canvas) {
    const { w, h: hh } = this.player.size;
    const dpr = devicePixelRatio || 1;
    const b = containBox(canvas.width / dpr, canvas.height / dpr, w || 16, hh || 9);
    return { x: b.x * dpr, y: b.y * dpr, w: b.w * dpr, h: b.h * dpr };
  }
  resizeCanvases() {
    const dpr = devicePixelRatio || 1;
    for (const c of [this.guideCanvas, this.drawCanvas]) {
      const w = Math.round(this.paneA.clientWidth * dpr);
      const hh = Math.round(this.paneA.clientHeight * dpr);
      if (c.width !== w || c.height !== hh) {
        c.width = w;
        c.height = hh;
      }
    }
    this.drawGuides();
    this.redrawDrawing();
    this.timeline?.layoutMarkers();
  }
  drawGuides() {
    const c = this.guideCanvas;
    if (!c) return;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    if (this.guide === 'off') return;
    const b = this.box(c);
    const dpr = devicePixelRatio || 1;
    ctx.save();
    ctx.lineWidth = 1 * dpr;
    ctx.font = `600 ${11 * dpr}px 'DM Sans', 'Segoe UI', system-ui, sans-serif`;
    const label = (text, x, y) => {
      ctx.fillStyle = 'rgba(0,0,0,.65)';
      const w = ctx.measureText(text).width + 8 * dpr;
      ctx.fillRect(x, y, w, 16 * dpr);
      ctx.fillStyle = '#fff';
      ctx.fillText(text, x + 4 * dpr, y + 12 * dpr);
    };
    if (this.guide === 'safe') {
      for (const [p, name] of [[0.9, 'Action safe 90%'], [0.8, 'Title safe 80%']]) {
        const w = b.w * p, hh = b.h * p;
        const x = b.x + (b.w - w) / 2, y = b.y + (b.h - hh) / 2;
        ctx.strokeStyle = p === 0.9 ? 'rgba(255,255,255,.75)' : 'rgba(138,180,255,.95)';
        ctx.setLineDash([6 * dpr, 4 * dpr]);
        ctx.strokeRect(x, y, w, hh);
        label(name, x + 4 * dpr, y + 4 * dpr);
      }
      ctx.setLineDash([]);
      ctx.strokeStyle = 'rgba(255,255,255,.5)';
      const cx = b.x + b.w / 2, cy = b.y + b.h / 2, s = 10 * dpr;
      ctx.beginPath();
      ctx.moveTo(cx - s, cy); ctx.lineTo(cx + s, cy); ctx.moveTo(cx, cy - s); ctx.lineTo(cx, cy + s);
      ctx.stroke();
    } else if (this.guide === 'shorts') {
      // Approximate YouTube Shorts / Reels overlay on a 9:16 frame
      const zones = [
        { x: 0, y: 0, w: 1, h: 0.075, t: 'Top bar' },
        { x: 0.84, y: 0.44, w: 0.16, h: 0.44, t: 'Buttons' },
        { x: 0, y: 0.78, w: 0.82, h: 0.14, t: 'Channel + caption' },
        { x: 0, y: 0.93, w: 1, h: 0.07, t: 'Progress / nav' },
      ];
      for (const z of zones) {
        const x = b.x + z.x * b.w, y = b.y + z.y * b.h, w = z.w * b.w, hh = z.h * b.h;
        ctx.fillStyle = 'rgba(0,0,0,.45)';
        ctx.fillRect(x, y, w, hh);
        ctx.strokeStyle = 'rgba(138,180,255,.95)';
        ctx.setLineDash([5 * dpr, 4 * dpr]);
        ctx.strokeRect(x + 0.5, y + 0.5, w - 1, hh - 1);
        ctx.setLineDash([]);
        label(z.t, x + 4 * dpr, y + 4 * dpr);
      }
    } else {
      const ratio = { crop916: 9 / 16, crop45: 4 / 5, crop11: 1, scope: 2.39 }[this.guide];
      let w = b.w, hh = b.h;
      if (b.w / b.h > ratio) w = b.h * ratio;
      else hh = b.w / ratio;
      const x = b.x + (b.w - w) / 2, y = b.y + (b.h - hh) / 2;
      ctx.fillStyle = 'rgba(0,0,0,.62)';
      ctx.fillRect(b.x, b.y, b.w, y - b.y);
      ctx.fillRect(b.x, y + hh, b.w, b.y + b.h - (y + hh));
      ctx.fillRect(b.x, y, x - b.x, hh);
      ctx.fillRect(x + w, y, b.x + b.w - (x + w), hh);
      ctx.strokeStyle = 'rgba(138,180,255,.95)';
      ctx.strokeRect(x + 0.5, y + 0.5, w - 1, hh - 1);
      label(GUIDES.find((g) => g.id === this.guide).label.replace('Crop to ', ''), x + 4 * dpr, y + 4 * dpr);
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ drawing
  // Three groups: shapes, colours, then Undo / Clear / Done. They sit on one row when the
  // panel is wide; in a narrow panel the colours take the second row (app.css).
  buildDrawbar() {
    const bar = h('div', { class: 'drawbar hidden', role: 'toolbar', 'aria-label': 'Drawing tools' });
    this.toolBtns = {};
    const tools = h('div', { class: 'db-tools', role: 'group', 'aria-label': 'Shape' });
    for (const t of Object.keys(TOOL_ICONS)) {
      const b = btn({ icon: TOOL_ICONS[t], kind: 'ghost sm', aria: t === 'pen' ? 'Pen' : t[0].toUpperCase() + t.slice(1), pressed: t === this.draw.tool, onClick: () => this.setTool(t) });
      this.toolBtns[t] = b;
      tools.append(b);
    }
    this.swatches = COLORS.map((c) =>
      h('button', { type: 'button', class: 'swatch', 'aria-label': `Colour ${c}`, 'aria-pressed': String(c === this.draw.color), onClick: () => this.setColor(c) }, h('span', { style: { background: c } }))
    );
    this.undoBtn = btn({ icon: 'undo', kind: 'ghost sm', aria: 'Undo', title: `Undo (${MOD_KEY}+Z)`, disabled: true, onClick: () => this.undoDrawing() });
    this.clearBtn = btn({ icon: 'trash', kind: 'ghost sm', aria: 'Clear drawing', disabled: true, onClick: () => this.clearDrawing() });
    bar.append(
      h(
        'div',
        { class: 'db-row' },
        tools,
        h('div', { class: 'db-colors', role: 'group', 'aria-label': 'Colour' }, this.swatches),
        h(
          'div',
          { class: 'db-actions' },
          this.undoBtn,
          this.clearBtn,
          btn({ label: 'Done', kind: 'sm', title: 'Done drawing (Esc)', onClick: () => { this.toggleDraw(false); this.ta?.focus(); } })
        )
      )
    );
    return bar;
  }
  setTool(t) {
    this.draw.tool = t;
    for (const [k, b] of Object.entries(this.toolBtns)) b.setAttribute('aria-pressed', String(k === t));
  }
  setColor(c) {
    this.draw.color = c;
    this.swatches.forEach((s, i) => s.setAttribute('aria-pressed', String(COLORS[i] === c)));
  }
  // every change keeps the strokes it replaced, so Undo takes back a stroke or a Clear
  addStroke(s) {
    this.draw.past.push(this.draw.strokes);
    if (this.draw.past.length > 200) this.draw.past.shift();
    this.draw.strokes = [...this.draw.strokes, s];
  }
  undoDrawing() {
    if (!this.draw.past.length) return;
    this.draw.strokes = this.draw.past.pop();
    this.redrawDrawing();
    this.updateDrawBtn();
  }
  clearDrawing() {
    if (!this.draw.strokes.length) return;
    this.draw.past.push(this.draw.strokes);
    this.draw.strokes = [];
    this.redrawDrawing();
    this.updateDrawBtn();
  }
  toggleDraw(force) {
    if (!this.store?.canComment) return;
    const on = force ?? !this.draw.on;
    if (on === this.draw.on) return;
    const video = this.kind !== 'image' && this.player?.video;
    if (on) {
      this.setDrawFor(null);
      // an unsent drawing belongs to the picture it was made on: go back to it to edit
      if (video && this.draw.strokes.length && this.draw.f != null && this.player.frame !== this.draw.f) {
        this.player.pause();
        this.player.seekFrame(this.draw.f);
      } else this.player?.pause();
    } else if (video) {
      this.draw.f = this.draw.strokes.length ? this.player.frame : null;
    }
    this.draw.on = on;
    this.drawbar.classList.toggle('hidden', !on);
    this.drawCanvas.classList.toggle('editing', on);
    this.stage.classList.toggle('drawing', on);
    this.updateDrawBtn();
    this.syncDrawingVisibility();
    this.updateChip();
  }
  updateDrawBtn() {
    // Undo and Clear wake up once there is something to take back
    if (this.undoBtn) this.undoBtn.disabled = !this.draw.past.length;
    if (this.clearBtn) this.clearBtn.disabled = !this.draw.strokes.length;
    if (!this.drawBtn) return;
    this.drawBtn.setAttribute('aria-pressed', String(this.draw.on));
    const kept = !this.draw.on && this.draw.strokes.length > 0;
    this.drawBtn.classList.toggle('has-dot', kept);
    const f = this.draftFrame();
    this.drawBtn.title = kept ? `Drawing ready to send${f != null ? ` (at ${this.fmt(timeOf(f, this.fps))})` : ''}. Click to edit it.` : 'Draw on the frame (D)';
  }
  // the frame an unsent drawing is pinned to (the comment goes there too), or null
  draftFrame() {
    if (this.kind === 'image' || !this.player?.video) return null;
    if (this.draw.on) return this.player.frame;
    return this.draw.strokes.length && this.draw.f != null ? this.draw.f : null;
  }
  wireDrawing() {
    const c = this.drawCanvas;
    const pos = (e) => {
      const r = c.getBoundingClientRect();
      const dpr = devicePixelRatio || 1;
      const b = this.box(c);
      const x = ((e.clientX - r.left) * dpr - b.x) / b.w;
      const y = ((e.clientY - r.top) * dpr - b.y) / b.h;
      return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
    };
    c.addEventListener('pointerdown', (e) => {
      if (!this.draw.on || e.button !== 0) return;
      c.setPointerCapture(e.pointerId);
      const p = pos(e);
      const k = this.draw.tool;
      this.draw.live = { k, c: this.draw.color, w: 0.006, p: k === 'pen' ? [p.x, p.y] : [p.x, p.y, p.x, p.y] };
      this.redrawDrawing();
    });
    c.addEventListener('pointermove', (e) => {
      const s = this.draw.live;
      if (!s) return;
      const p = pos(e);
      if (s.k === 'pen') {
        const n = s.p.length;
        if (Math.hypot(p.x - s.p[n - 2], p.y - s.p[n - 1]) > 0.002) s.p.push(p.x, p.y);
      } else {
        s.p[2] = p.x;
        s.p[3] = p.y;
      }
      this.redrawDrawing();
    });
    const end = () => {
      const s = this.draw.live;
      if (!s) return;
      this.draw.live = null;
      const big = s.k === 'pen' ? s.p.length >= 4 : Math.hypot(s.p[2] - s.p[0], s.p[3] - s.p[1]) > 0.008;
      if (big) this.addStroke(finishStroke(s));
      this.redrawDrawing();
      this.updateDrawBtn();
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    this.ro = new ResizeObserver(() => this.resizeCanvases());
    this.ro.observe(this.paneA);
  }
  redrawDrawing() {
    const c = this.drawCanvas;
    if (!c) return;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    const b = this.box(c);
    const dpr = devicePixelRatio || 1;
    if (this.drawKey === 'edit' || this.drawKey === 'draft') {
      renderDrawing(ctx, { s: this.draw.strokes }, b, { scale: dpr });
      if (this.draw.live) renderStroke(ctx, this.draw.live, b, dpr);
    } else if (this.drawShown) {
      renderDrawing(ctx, this.drawShown, b, { scale: dpr });
    }
  }
  // Decides what the drawing layer shows, and repaints only when that changes. Nothing
  // stays on the picture by itself: the drawing being made shows while drawing and on
  // its own frame; a comment's drawing shows after a click on its Drawing chip, until
  // the picture moves on (play, step, seek) or the chip is clicked again.
  syncDrawingVisibility() {
    const p = this.player;
    const image = this.kind === 'image';
    let key = '';
    let show = null;
    if (this.draw.on) key = 'edit';
    else if (this.draw.strokes.length && (image || this.draw.f == null || (p?.paused && p.frame === this.draw.f))) key = 'draft';
    else if (this.drawFor) {
      const c = this.store?.get(this.drawFor.id);
      // a general comment (no time) shows its drawing on the frame where its chip was clicked
      const target = c?.t != null ? frameOf(c.t, this.fps) : this.drawFor.f;
      if (!c?.drawing) this.setDrawFor(null);
      else if (image) show = c.drawing;
      else if (p?.paused && target != null && p.frame === target) {
        show = c.drawing;
        this.drawFor.seen = true;
      } else if (this.drawFor.seen) this.setDrawFor(null); // the picture moved on: put it away
      if (show) key = `c:${c.id}`;
    }
    this.drawShown = show;
    if (key !== this.drawKey) {
      this.drawKey = key;
      this.redrawDrawing();
    }
  }
  setDrawFor(v) {
    this.drawFor = v;
    for (const b of this.listEl?.querySelectorAll('.c-draw') || []) {
      const on = !!v && b.dataset.draw === v.id;
      b.setAttribute('aria-pressed', String(on));
      b.title = on ? 'Hide the drawing' : 'Show the drawing on the picture';
    }
  }
  // the Drawing chip on a comment: go to its frame and show the drawing; again to hide
  toggleCommentDrawing(id) {
    if (this.drawFor?.id === id) {
      this.setDrawFor(null);
      this.syncDrawingVisibility();
      return;
    }
    const c = this.store?.get(id);
    if (!c?.drawing) return;
    if (this.draw.on) this.toggleDraw(false);
    this.select(id, { seek: true });
    this.player?.pause();
    this.setDrawFor({ id, seen: false, f: c.t == null ? (this.player?.frame ?? null) : null });
    this.syncDrawingVisibility();
  }

  // ------------------------------------------------------------------ compare
  compareMenu(anchor) {
    const others = this.versions.filter((v) => v.id !== this.rev);
    menu(anchor, [{ heading: 'Compare with' }, ...others.slice().reverse().map((v) => ({ label: `${v.label} — ${shortDate(v.modifiedTime)}`, onClick: () => this.startCompare(v.id) }))], { width: 260 });
  }
  startCompare(rev) {
    this.stopCompare();
    const v = h('video', { class: 'media', playsInline: true, preload: 'auto', muted: true });
    v.muted = true;
    v.src = this.srcFor(rev);
    const vb = this.versions.find((x) => x.id === rev);
    const va = this.versions.find((x) => x.id === this.rev);
    const labelA = h('span', { class: 'pane-label cur' }, `${va?.label || ''}${this.rev === this.headRev ? ' · current' : ''}`);
    const close = btn({ icon: 'close', kind: 'sm', aria: 'Stop comparing', onClick: () => this.stopCompare() });
    close.style.cssText = 'position:absolute;right:8px;top:8px;z-index:10';
    this.paneB.replaceChildren(v, h('span', { class: 'pane-label' }, vb?.label || 'Other'), close);
    this.paneA.append(labelA);
    this.paneB.classList.remove('hidden');
    this.stage.classList.add('split');
    this.compare = { rev, video: v, labelA, lastSync: 0 };
    v.addEventListener('loadedmetadata', () => (v.currentTime = this.player.el.currentTime));
    this.resizeCanvases();
  }
  stopCompare() {
    if (!this.compare) return;
    const { video, labelA } = this.compare;
    video.pause();
    video.removeAttribute('src');
    video.load();
    labelA.remove();
    this.paneB.replaceChildren();
    this.paneB.classList.add('hidden');
    this.stage.classList.remove('split');
    this.compare = null;
    this.resizeCanvases();
  }
  syncCompare() {
    const c = this.compare;
    if (!c) return;
    const a = this.player.el;
    const b = c.video;
    if (a.paused) {
      if (Math.abs(b.currentTime - a.currentTime) > 0.001 && !b.seeking) b.currentTime = a.currentTime;
      return;
    }
    const now = performance.now();
    if (now - c.lastSync < 400) return;
    c.lastSync = now;
    if (Math.abs(b.currentTime - a.currentTime) > 0.12) b.currentTime = a.currentTime + 0.05;
  }

  // ------------------------------------------------------------------ in / out
  setIn() {
    if (!this.player?.video) return;
    this.range.a = timeOf(this.player.frame, this.fps);
    if (this.range.b != null && this.range.b <= this.range.a) this.range.b = null;
    this.applyRange();
  }
  setOut() {
    if (!this.player?.video) return;
    const t = timeOf(this.player.frame, this.fps);
    if (this.range.a == null || t <= this.range.a) this.range.a = this.range.a == null ? timeOf(0, this.fps) : this.range.a;
    if (t <= this.range.a) return toast('The out point must be after the in point');
    this.range.b = t;
    this.applyRange();
  }
  // the range button in the comment box: a range from this frame, about a tenth of
  // the file long (1 to 10 s), to trim on the timeline; pressed again it goes away
  toggleRange() {
    const p = this.player;
    if (!p?.video) return;
    if (this.range.a != null) return this.clearRange();
    p.pause();
    const last = p.lastFrame || 0;
    const len = Math.max(1, Math.round(clamp((p.duration || 0) * 0.1, 1, 10) * this.fps));
    let fa = p.frame;
    const fb = Math.min(last, fa + len);
    if (fb - fa < len) fa = Math.max(0, fb - len);
    if (fb <= fa) return toast('This file is too short for a range');
    this.range = { a: timeOf(fa, this.fps), b: timeOf(fb, this.fps) };
    this.applyRange();
  }
  // dragging the range bar: whole frames, at least one frame long; the picture
  // follows the end being dragged, so you see exactly where it starts and stops
  dragRange({ a, b, edge, phase }) {
    const p = this.player;
    if (!p?.video) return;
    if (phase === 'start') p.pause();
    const last = p.lastFrame || 0;
    let fa = clamp(frameOf(a, this.fps), 0, last);
    let fb = b == null ? null : clamp(frameOf(b, this.fps), 0, last);
    if (fb != null && fb <= fa) {
      if (edge === 'b') fb = Math.min(last, fa + 1);
      else fa = Math.max(0, fb - 1);
    }
    this.range = { a: timeOf(fa, this.fps), b: fb == null ? null : timeOf(fb, this.fps) };
    this.applyRange();
    p.seekFrame(edge === 'b' && fb != null ? fb : fa);
  }
  clearRange() {
    this.range = { a: null, b: null };
    this.loopBtn?.setAttribute('aria-pressed', 'false');
    if (this.player) this.player.loop = null;
    this.applyRange();
  }
  applyRange() {
    const { a, b } = this.range;
    this.timeline?.setRange(a, b);
    if (this.player?.loop && a != null && b != null) this.player.loop = { a, b };
    this.updateChip();
  }

  // ------------------------------------------------------------------ composer
  buildComposer() {
    const el = this.composerEl;
    el.replaceChildren();
    el.classList.remove('hidden');
    if (!this.store.canComment) {
      el.append(h('p', { class: 'muted', style: { fontSize: '12.5px' } }, 'You can view this file but not comment. Ask the owner for “Commenter” access in Drive.'));
      return;
    }
    const video = this.kind !== 'image';
    this.ta = h('textarea', { class: 'input', rows: 1, placeholder: video ? 'Leave a note at this frame…' : 'Leave a note…', 'aria-label': 'New comment' });
    const scope = this.local
      ? null
      : this.store.kind === 'live'
        ? h('div', { class: 'notes-scope shared' }, h('span', { class: 'live-dot', 'aria-hidden': 'true' }), h('span', null, h('b', null, 'Live'), ' for everyone who opens this file in ReviewDrop'))
        : h('div', { class: 'notes-scope' }, icon('warn', 12), h('span', null, 'Not connected: new notes wait on this computer and go live when ReviewDrop reconnects.'));
    this.ta.addEventListener('input', () => this.autosize(this.ta));
    this.ta.addEventListener('focus', () => this.player?.pause());
    this.ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.send();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.ta.blur();
      }
    });
    this.tcChipText = h('span', null, '00:00:00:00');
    this.tcChip = h('button', { type: 'button', class: 'chip', 'aria-pressed': 'true', title: 'Pinned to this frame. Click for a general comment.' }, icon('clock', 12), this.tcChipText);
    this.tcChip.addEventListener('click', () => {
      this.attachTime = !this.attachTime;
      this.updateChip();
    });
    this.rangeText = h('span');
    this.rangeChip = h('button', { type: 'button', class: 'chip hidden', 'aria-pressed': 'true', title: 'In/out range. Click to clear (X).' }, icon('range', 12), this.rangeText, h('span', { class: 'x' }, icon('close', 11)));
    this.rangeChip.addEventListener('click', () => this.clearRange());
    this.rangeBtn = btn({ icon: 'range', kind: 'ghost', aria: 'Comment on a range (I and O)', pressed: false, onClick: () => this.toggleRange() });
    this.drawBtn = btn({ icon: 'pen', kind: 'ghost', aria: 'Draw on the frame (D)', pressed: false, onClick: () => this.toggleDraw() });
    this.sendBtn = btn({ label: 'Send', kind: 'primary', onClick: () => this.send() });
    this.composerErr = h('div', { class: 'inline-error hidden', role: 'alert', style: { marginTop: '6px' } });
    el.append(
      scope,
      this.drawbar || null,
      this.ta,
      this.composerErr,
      h('div', { class: 'composer-row' }, video ? this.tcChip : null, video ? this.rangeChip : null, video ? this.rangeBtn : null, this.drawBtn, h('span', { class: 'grow' }), this.sendBtn)
    );
    this.updateChip();
  }
  autosize(ta) {
    ta.style.height = 'auto';
    ta.style.height = Math.min(160, ta.scrollHeight + 2) + 'px';
  }
  updateChip() {
    if (!this.tcChipText || !this.player) return;
    const { a, b } = this.range;
    const hasRange = a != null && b != null;
    this.rangeChip.classList.toggle('hidden', !hasRange && a == null);
    if (a != null) this.rangeText.textContent = `${this.fmt(a)} – ${b != null ? this.fmt(b) : '…'}`;
    this.tcChip.classList.toggle('hidden', hasRange);
    this.rangeBtn?.setAttribute('aria-pressed', String(a != null));
    this.tcChip.setAttribute('aria-pressed', String(this.attachTime));
    this.tcChipText.textContent = this.attachTime ? this.fmt(timeOf(this.draftFrame() ?? this.player.frame, this.fps)) : 'General';
  }
  focusComposer() {
    if (!this.ta) return;
    this.player?.pause();
    this.ta.focus();
  }

  async send() {
    if (!this.ta || this.sending) return;
    const text = this.ta.value.trim();
    const strokes = this.draw.strokes.slice();
    if (!text && !strokes.length) {
      this.ta.focus();
      return;
    }
    const video = this.kind !== 'image';
    let t = null;
    let t2 = null;
    if (video) {
      if (this.range.a != null && this.range.b != null) {
        t = this.range.a;
        t2 = this.range.b;
      } else if (this.attachTime) t = timeOf(this.draftFrame() ?? this.player.frame, this.fps);
    }
    const payload = { text, t, t2, fps: this.fps, drawing: strokes.length ? { v: 1, s: strokes } : null, rev: this.local ? null : this.rev };
    this.sending = true;
    this.sendBtn.disabled = true;
    this.sendBtn.querySelector('.btn-label').textContent = 'Sending…';
    this.composerErr.classList.add('hidden');
    try {
      const c = await this.store.add(payload);
      this.ta.value = '';
      this.autosize(this.ta);
      this.draw.strokes = [];
      this.draw.past = [];
      this.draw.f = null;
      this.toggleDraw(false);
      this.updateDrawBtn();
      if (t2 != null) this.clearRange();
      this.attachTime = true;
      this.selected = c.id;
      // the drawing just sent stays up while the picture is still on its frame
      const here = payload.drawing && (!video || (t != null && this.player.paused && this.player.frame === frameOf(t, this.fps)));
      this.setDrawFor(here ? { id: c.id, seen: video } : null);
      this.scrollToSel = true;
      this.renderComments();
      this.syncDrawingVisibility();
      if (this.store.anchorRejected && payload.drawing) toast('Saved. Drive refused the drawing data, so only the text and time were kept.', { kind: 'error' });
    } catch (e) {
      this.composerErr.replaceChildren(icon('warn', 14), h('span', null, e.message || 'Could not post the comment.'));
      this.composerErr.classList.remove('hidden');
      if (e.auth) this.app.showReconnect(e.message);
    } finally {
      this.sending = false;
      this.sendBtn.disabled = false;
      this.sendBtn.querySelector('.btn-label').textContent = 'Send';
      this.updateChip();
    }
  }

  // ------------------------------------------------------------------ comments
  onStoreChange(d = {}) {
    if (d.reason === 'mode') return this.afterNotesMode();
    if (d.reason === 'moved' && d.n) toast(`${d.n} ${d.n === 1 ? 'note' : 'notes'} from this computer ${d.n === 1 ? 'is' : 'are'} live now`, { kind: 'ok' });
    if (d.fresh?.length) this.announce(d.fresh);
    this.renderComments();
    this.syncDrawingVisibility();
    this.renderDecision();
    const eff = this.effective();
    if (`${eff.id}|${eff.at}` !== this.effKey) this.renderHeader();
  }
  // from someone else, after your last look
  isNew(c) {
    if (!this.newSince || this.local) return false;
    const since = Date.parse(this.newSince);
    return (!c.author.me && Date.parse(c.createdTime) > since) || c.replies.some((r) => !r.author.me && Date.parse(r.createdTime) > since);
  }
  setFilter(f) {
    this.filter = f;
    this.segAll.setAttribute('aria-pressed', String(f === 'all'));
    this.segOpen.setAttribute('aria-pressed', String(f === 'open'));
    this.segDone.setAttribute('aria-pressed', String(f === 'done'));
    this.renderComments();
  }
  sortMenu() {
    const set = (sort) => {
      this.sort = sort;
      this.app.saveSettings({ sort });
      this.renderComments();
    };
    const items = [
      { heading: 'Sort by' },
      { label: 'Timecode', checked: this.sort === 'time' ? true : undefined, onClick: () => set('time') },
      { label: 'Newest first', checked: this.sort === 'newest' ? true : undefined, onClick: () => set('newest') },
      { label: 'Oldest first', checked: this.sort === 'oldest' ? true : undefined, onClick: () => set('oldest') },
      { label: 'Commenter', checked: this.sort === 'author' ? true : undefined, onClick: () => set('author') },
    ];
    if (this.versions?.length > 1) {
      items.push(
        { sep: true },
        { heading: 'Show' },
        { label: 'This version only', checked: this.scope === 'this' ? true : undefined, onClick: () => { this.scope = 'this'; this.renderComments(); } },
        { label: 'All versions', checked: this.scope === 'all' ? true : undefined, onClick: () => { this.scope = 'all'; this.renderComments(); } }
      );
    }
    menu(this.sortBtn, items, { width: 200 });
  }

  inScope(c) {
    if (this.scope === 'all' || !this.versions || this.versions.length < 2) return true;
    if (!c.rev) return true;
    if (c.rev === this.rev) return true;
    // comment from a version we cannot list: treat it as older than the head
    if (!this.versions.some((v) => v.id === c.rev)) return false;
    return false;
  }
  // #1, #2… in timecode order among the comments this view shows (per version, like Frame.io)
  numbering() {
    const all = this.store.list().filter((c) => !c.decision && this.inScope(c)).sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity) || a.createdTime.localeCompare(b.createdTime));
    const map = new Map();
    all.forEach((c, i) => map.set(c.id, i + 1));
    return map;
  }
  visible() {
    let list = this.store.list().filter((c) => !c.decision && this.inScope(c));
    this.counts = { all: list.length, open: list.filter((c) => !c.resolved).length, done: list.filter((c) => c.resolved).length };
    if (this.filter === 'open') list = list.filter((c) => !c.resolved);
    else if (this.filter === 'done') list = list.filter((c) => c.resolved);
    const by = {
      time: (a, b) => (a.t ?? Infinity) - (b.t ?? Infinity) || a.createdTime.localeCompare(b.createdTime),
      newest: (a, b) => b.createdTime.localeCompare(a.createdTime),
      oldest: (a, b) => a.createdTime.localeCompare(b.createdTime),
      author: (a, b) => a.author.name.localeCompare(b.author.name) || (a.t ?? Infinity) - (b.t ?? Infinity),
    }[this.sort] || ((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity));
    return list.sort(by);
  }
  updateCounts() {
    if (!this.counts) return;
    this.segAll.querySelector('.count').textContent = this.counts.all;
    this.segOpen.querySelector('.count').textContent = this.counts.open;
    this.segDone.querySelector('.count').textContent = this.counts.done;
    if (this.countEl) {
      this.countEl.textContent = `${this.counts.open} open`;
      this.countEl.title = `${this.counts.open} open of ${this.counts.all} comments`;
    }
  }
  versionLabel(rev) {
    if (!rev) return '';
    return this.versions?.find((v) => v.id === rev)?.label || 'Older';
  }

  renderComments() {
    if (!this.store || !this.listEl) return;
    const list = this.visible();
    this.updateCounts();
    const nums = this.numbering();
    this.timeline?.setMarkers(
      list
        .filter((c) => c.t != null)
        .map((c) => ({ id: c.id, t: c.t, t2: c.t2, color: colorFor(c.author.name), name: c.author.name, photo: c.author.photo, done: c.resolved, sel: c.id === this.selected, title: `#${nums.get(c.id)} ${this.fmt(c.t)} ${c.author.name}: ${c.text.slice(0, 80)}` }))
    );
    const scroll = this.listEl.scrollTop;
    if (!list.length) {
      const total = this.store.list().filter((c) => !c.decision).length;
      this.listEl.replaceChildren(
        h(
          'div',
          { class: 'c-empty' },
          h('b', null, total ? 'No comments match' : this.kind === 'image' ? 'No comments yet' : 'No comments on this version yet'),
          total
            ? this.filter !== 'all'
              ? h('button', { type: 'button', class: 'btn sm', style: { marginTop: '8px' }, onClick: () => this.setFilter('all') }, 'Show all comments')
              : h('button', { type: 'button', class: 'btn sm', style: { marginTop: '8px' }, onClick: () => { this.scope = 'all'; this.renderComments(); } }, 'Show all versions')
            : this.store.canComment
              ? h('span', null, this.kind === 'image' ? 'Write below. Press D to draw on the image.' : 'Pause on a frame and write below. Press D to draw on it.')
              : null
        )
      );
      return;
    }
    // an edit or a reply being typed when an update redraws the list: its text is kept in
    // drafts; put the cursor back in the new box, where it was
    const act = document.activeElement;
    const typing =
      act?.tagName === 'TEXTAREA' && this.listEl.contains(act) && (act.dataset.edit != null || act.dataset.reply != null)
        ? {
            sel: act.dataset.edit != null ? `textarea[data-edit="${CSS.escape(act.dataset.edit)}"]` : `textarea[data-reply="${CSS.escape(act.dataset.reply)}"]`,
            start: act.selectionStart,
            end: act.selectionEnd,
          }
        : null;
    const frag = document.createDocumentFragment();
    for (const c of list) frag.append(this.renderItem(c, nums.get(c.id)));
    this.listEl.replaceChildren(frag);
    this.listEl.scrollTop = scroll;
    if (typing) {
      const ta = this.listEl.querySelector(typing.sel);
      if (ta) {
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(typing.start, typing.end);
      }
    }
    if (this.scrollToSel && this.selected) {
      this.scrollToSel = false;
      this.listEl.querySelector(`[data-id="${CSS.escape(this.selected)}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }

  renderItem(c, n) {
    const mine = c.author.me || this.local;
    const canAct = this.store.canAct ? this.store.canAct(c.id) : this.store.canComment;
    const priv = !this.local && !!this.store.isPrivate?.(c.id);
    const item = h('article', {
      class: `c-item${c.id === this.selected ? ' sel' : ''}${c.resolved ? ' done' : ''}`,
      role: 'listitem',
      dataset: { id: c.id },
    });
    item.addEventListener('click', (e) => {
      if (e.target.closest('button, a, textarea, input')) return;
      this.select(c.id, { seek: true });
    });
    const check = h(
      'button',
      { type: 'button', class: `c-check${c.resolved ? ' on' : ''}`, 'aria-label': c.resolved ? 'Mark as open' : 'Mark as done', title: c.resolved ? 'Done — click to reopen' : 'Mark as done', disabled: !canAct },
      icon('check', 12)
    );
    check.addEventListener('click', async () => {
      check.disabled = true;
      try {
        await this.store.setResolved(c.id, !c.resolved);
      } catch (e) {
        toast(e.message, { kind: 'error' });
        check.disabled = false;
      }
    });
    const tags = [];
    if (c.t != null) {
      const tc = h('button', { type: 'button', class: 'c-tc', title: 'Go to this frame' }, this.fmt(c.t) + (c.t2 != null ? ` – ${this.fmt(c.t2)}` : ''));
      tc.addEventListener('click', () => this.select(c.id, { seek: true }));
      tags.push(tc);
    }
    if (c.drawing) {
      const shown = this.drawFor?.id === c.id;
      const dt = h(
        'button',
        { type: 'button', class: 'c-tag c-draw', 'aria-pressed': String(shown), title: shown ? 'Hide the drawing' : 'Show the drawing on the picture', dataset: { draw: c.id } },
        icon('pen', 11),
        'Drawing'
      );
      dt.addEventListener('click', () => this.toggleCommentDrawing(c.id));
      tags.push(dt);
    }
    if (this.scope === 'all' && this.versions?.length > 1 && c.rev) tags.push(h('span', { class: 'c-tag ver' }, this.versionLabel(c.rev)));
    if (priv) tags.push(h('span', { class: 'c-tag', title: 'Kept on this computer: it goes live when ReviewDrop reconnects' }, 'Not sent yet'));
    else if (!this.local && c.source !== 'live') tags.push(h('span', { class: 'c-tag', title: c.source === 'drive' ? 'Written in Google Drive' : 'A Google Drive comment: people with access to the file see it' }, 'Drive'));

    const body =
      this.editing === c.id
        ? this.editor(c.text, async (text) => {
            await this.store.edit(c.id, text);
            this.editing = null;
          }, () => {
            this.editing = null;
            this.renderComments();
          }, c.id)
        : h('p', { class: 'c-text' }, linkify(c.text || (c.drawing ? '' : '')));

    const actions = h('div', { class: 'c-actions' });
    if (canAct) {
      const rb = h('button', { type: 'button', class: 'linkbtn' }, 'Reply');
      rb.addEventListener('click', () => {
        this.replyOpen.add(c.id);
        this.renderComments();
        this.listEl.querySelector(`[data-id="${CSS.escape(c.id)}"] .reply-box textarea`)?.focus();
      });
      actions.append(rb);
    }
    if (mine && this.editing !== c.id) {
      const eb = h('button', { type: 'button', class: 'linkbtn' }, 'Edit');
      eb.addEventListener('click', () => {
        this.editing = c.id;
        this.renderComments();
        const ta = this.listEl.querySelector(`[data-id="${CSS.escape(c.id)}"] .c-edit textarea`);
        ta?.focus();
        ta?.setSelectionRange(ta.value.length, ta.value.length);
      });
      const db = h('button', { type: 'button', class: 'linkbtn danger' }, 'Delete');
      db.addEventListener('click', async () => {
        const where = this.local || priv ? 'It will be removed from this computer.' : c.source === 'live' ? 'It is removed for everyone, with its replies.' : 'It is removed from Google Drive for everyone, with its replies.';
        if (!(await confirmDialog({ title: 'Delete this note?', message: where }))) return;
        try {
          await this.store.remove(c.id);
          if (this.selected === c.id) this.selected = null;
        } catch (e) {
          toast(e.message, { kind: 'error' });
        }
      });
      actions.append(eb, db);
    }
    if (!this.local && !priv) {
      const lb = h('button', { type: 'button', class: 'linkbtn' }, 'Copy link');
      // opens ReviewDrop on this note (or the note in Drive, for people without ReviewDrop)
      lb.addEventListener('click', async () => copyText(await reviewLink({ id: this.file.id, name: this.file.name, comment: c.id }), 'Comment link copied'));
      actions.append(lb);
    }

    const replies = c.replies.length ? h('div', { class: 'c-replies' }, c.replies.map((r) => this.renderReply(c, r))) : null;
    const replyBox = this.replyOpen.has(c.id) ? this.replyEditor(c) : null;

    item.append(
      // the big faint number in the corner, cut off by the card (decoration; #n in the head is the readable one)
      h('span', { class: 'c-idx', 'aria-hidden': 'true' }, String(n).padStart(2, '0')),
      avatar(c.author, 28),
      h(
        'div',
        { style: { minWidth: '0' } },
        h(
          'div',
          { class: 'c-head' },
          h('span', { class: 'c-num' }, `#${n}`),
          h('span', { class: 'c-name' }, c.author.name),
          h('span', { class: 'c-when', title: new Date(c.createdTime).toLocaleString() }, timeAgo(c.createdTime)),
          this.isNew(c) ? h('span', { class: 'c-new', title: 'New since you last looked' }, 'New') : null,
          check
        ),
        tags.length ? h('div', { class: 'c-tags' }, tags) : null,
        body,
        actions,
        replies,
        replyBox
      )
    );
    return item;
  }

  renderReply(c, r) {
    if (r.action && !r.text) {
      return h('div', { class: 'c-sys' }, icon(r.action === 'resolve' ? 'checkCircle' : 'refresh', 12), `${r.author.name} ${r.action === 'resolve' ? 'marked this done' : 'reopened this'} · ${timeAgo(r.createdTime)}`);
    }
    const mine = r.author.me || this.local;
    const key = `${c.id}/${r.id}`;
    const editing = this.editing === key;
    const actions = mine && !editing ? h('div', { class: 'c-actions' }) : null;
    if (actions) {
      const eb = h('button', { type: 'button', class: 'linkbtn' }, 'Edit');
      eb.addEventListener('click', () => {
        this.editing = key;
        this.renderComments();
      });
      const db = h('button', { type: 'button', class: 'linkbtn danger' }, 'Delete');
      db.addEventListener('click', async () => {
        if (!(await confirmDialog({ title: 'Delete this reply?', message: 'The reply is removed for everyone.' }))) return;
        try {
          await this.store.removeReply(c.id, r.id);
        } catch (e) {
          toast(e.message, { kind: 'error' });
        }
      });
      actions.append(eb, db);
    }
    return h(
      'div',
      { class: 'c-reply' },
      avatar(r.author, 20),
      h(
        'div',
        { style: { minWidth: '0' } },
        h('div', { class: 'c-head', style: { minHeight: '18px' } }, h('span', { class: 'c-name' }, r.author.name), h('span', { class: 'c-when' }, timeAgo(r.createdTime))),
        editing
          ? this.editor(r.text, async (text) => {
              await this.store.editReply(c.id, r.id, text);
              this.editing = null;
            }, () => {
              this.editing = null;
              this.renderComments();
            }, key)
          : h('p', { class: 'c-text', style: { marginTop: '1px' } }, linkify(r.text)),
        r.action === 'resolve' ? h('div', { class: 'c-sys' }, icon('checkCircle', 12), 'Marked done') : null,
        actions
      )
    );
  }

  // key: what is being edited (a note's ID, or "<note>/<reply>"). The text typed so far is
  // kept under it, so a note or reply arriving mid-edit (which redraws the list) keeps it.
  editor(value, onSave, onCancel, key) {
    const dk = `edit:${key}`;
    const ta = h('textarea', { class: 'input', rows: 2, value: this.drafts.get(dk) ?? value, dataset: { edit: key } });
    const err = h('div', { class: 'inline-error hidden' });
    const save = btn({ label: 'Save', kind: 'primary sm' });
    const cancel = () => {
      this.drafts.delete(dk);
      onCancel();
    };
    const doSave = async () => {
      const v = ta.value.trim();
      if (!v) return;
      save.disabled = true;
      try {
        await onSave(v);
        this.drafts.delete(dk);
      } catch (e) {
        err.replaceChildren(icon('warn', 14), h('span', null, e.message));
        err.classList.remove('hidden');
        save.disabled = false;
      }
    };
    save.addEventListener('click', doSave);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        doSave();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    });
    setTimeout(() => this.autosize(ta));
    ta.addEventListener('input', () => {
      this.drafts.set(dk, ta.value);
      this.autosize(ta);
    });
    return h('div', { class: 'c-edit' }, ta, err, h('div', { class: 'row-btns' }, btn({ label: 'Cancel', kind: 'ghost sm', onClick: cancel }), save));
  }

  replyEditor(c) {
    const ta = h('textarea', { class: 'input', rows: 1, placeholder: 'Reply…', value: this.drafts.get(c.id) || '', dataset: { reply: c.id } });
    ta.addEventListener('input', () => {
      this.drafts.set(c.id, ta.value);
      this.autosize(ta);
    });
    const err = h('div', { class: 'inline-error hidden' });
    const send = btn({ label: 'Reply', kind: 'primary sm' });
    const cancel = () => {
      this.replyOpen.delete(c.id);
      this.drafts.delete(c.id);
      this.renderComments();
    };
    const doSend = async () => {
      const v = ta.value.trim();
      if (!v) return;
      send.disabled = true;
      try {
        this.replyOpen.delete(c.id);
        this.drafts.delete(c.id);
        await this.store.reply(c.id, v);
      } catch (e) {
        this.replyOpen.add(c.id);
        this.drafts.set(c.id, v);
        this.renderComments();
        toast(e.message, { kind: 'error' });
      }
    };
    send.addEventListener('click', doSend);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        doSend();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    });
    // a Drive comment Drive won't take your reply on: say where it goes instead
    const where = this.store.viaThread?.(c.id) ? h('div', { class: 'c-sys reply-where' }, icon('info', 12), 'Goes to the live notes: Drive takes no replies from you on this file.') : null;
    return h('div', { class: 'c-edit reply-box' }, ta, where, err, h('div', { class: 'row-btns' }, btn({ label: 'Cancel', kind: 'ghost sm', onClick: cancel }), send));
  }

  select(id, { seek = false, scroll = false } = {}) {
    this.selected = id;
    const c = id && this.store?.get(id);
    // a note made on another version is shown on that version's picture, like Frame.io
    if (c && seek && c.rev && c.rev !== this.rev && !this.local && this.versions?.some((v) => v.id === c.rev)) {
      this.switchVersion(c.rev, { keepSelection: true });
    }
    if (c && seek && c.t != null && this.player?.video) {
      this.player.pause();
      const f = frameOf(c.t, this.fps);
      this.whenReady(() => this.player.seekFrame(f));
      if (c.t2 != null) this.timeline?.setRange(c.t, c.t2);
      else this.timeline?.setRange(this.range.a, this.range.b);
    }
    if (c && !this.inScope(c)) this.scope = 'all';
    this.scrollToSel = scroll || this.scrollToSel;
    // picking another comment puts the shown drawing away (its own chip shows it)
    if (this.drawFor && this.drawFor.id !== id) this.setDrawFor(null);
    this.renderComments();
    this.syncDrawingVisibility();
  }
  selectAdjacent(dir) {
    const list = this.visible().filter((c) => c.t != null || this.kind === 'image');
    if (!list.length) return;
    let i = list.findIndex((c) => c.id === this.selected);
    if (i < 0 && this.player?.video) {
      const t = this.player.time;
      i = dir > 0 ? list.findIndex((c) => c.t > t + 1e-3) - 1 : list.findIndex((c) => c.t >= t - 1e-3);
      if (dir < 0 && i < 0) i = list.length;
    }
    const next = list[clamp(i + dir, 0, list.length - 1)];
    if (next) this.select(next.id, { seek: true, scroll: true });
  }

  // ------------------------------------------------------------------ export
  exportRows() {
    return this.store
      .list()
      .filter((c) => !c.decision && this.inScope(c))
      .map((c) => ({ ...c, versionLabel: this.versionLabel(c.rev) }));
  }
  exportMeta() {
    const { w, h: hh } = this.player?.size || {};
    return {
      name: this.file?.name || 'review',
      fps: this.fps,
      dropFrame: this.app.settings.dropFrame && isDropRate(this.fps),
      duration: this.player?.duration || 0,
      width: w,
      height: hh,
      version: this.local ? '' : this.versionLabel(this.rev),
    };
  }
  exportAs(fmt) {
    const rows = this.exportRows();
    if (!rows.length) return toast('There are no comments to export yet');
    const meta = this.exportMeta();
    const base = `${safeName(meta.name)}${meta.version ? ' ' + meta.version : ''} comments`;
    if (fmt === 'csv') download(`${base}.csv`, toCSV(rows, meta), 'text/csv');
    else if (fmt === 'txt') download(`${base}.txt`, toText(rows, meta));
    else if (fmt === 'xml') download(`${base}.xml`, toFCPXML(rows, meta), 'application/xml');
    else if (fmt === 'edl') download(`${base}.edl`, toEDL(rows, meta, { startTC: '01:00:00:00' }));
    else if (fmt === 'json') download(`${base}.json`, toJSON(rows, meta), 'application/json');
    toast(fmt === 'edl' ? 'Saved. The EDL starts at 01:00:00:00 like a new Resolve timeline.' : fmt === 'xml' ? 'Saved. In Premiere: File → Import the .xml; comments arrive as sequence markers.' : 'Saved to your Downloads', { kind: 'ok', timeout: 5000 });
  }

  async printReport() {
    const rows = this.exportRows().sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity) || a.createdTime.localeCompare(b.createdTime));
    if (!rows.length) return toast('There are no comments to print yet');
    const meta = this.exportMeta();
    const t0 = toast('Capturing frames for the report…', { timeout: 60000 });
    const shots = {};
    try {
      const W = 480;
      if (this.kind === 'image') {
        const img = this.player.el;
        const H = Math.round((W * img.naturalHeight) / Math.max(1, img.naturalWidth));
        for (const c of rows) shots[c.id] = this.snap(img, W, H, c.drawing);
      } else if (this.kind === 'video') {
        const v = h('video', { muted: true, preload: 'auto', playsInline: true });
        v.muted = true;
        v.src = this.mediaSrc();
        await new Promise((res, rej) => {
          v.onloadeddata = res;
          v.onerror = () => rej(new Error('Could not load the video for frames'));
        });
        const H = Math.round((W * v.videoHeight) / Math.max(1, v.videoWidth));
        for (const c of rows) {
          if (c.t == null) continue;
          // after 'seeked' the new frame can be drawn. (requestVideoFrameCallback never
          // fires for a video that is not on screen, which made every grab wait 3 s.)
          const at = timeOf(frameOf(c.t, this.fps), this.fps);
          if (Math.abs(v.currentTime - at) > 1e-6 || v.seeking) {
            await new Promise((res) => {
              const done = () => (clearTimeout(timer), res());
              const timer = setTimeout(done, 4000);
              v.onseeked = done;
              v.currentTime = at;
            });
          }
          shots[c.id] = this.snap(v, W, H, c.drawing);
        }
        v.removeAttribute('src');
        v.load();
      }
    } catch (e) {
      toast(e.message, { kind: 'error' });
    }
    t0?.remove();
    const nums = this.numbering();
    const report = {
      meta: { ...meta, status: this.local ? '' : statusOf(this.effective().id).label, made: new Date().toISOString(), by: this.app.account?.name || this.app.settings.localName },
      rows: rows.map((c) => ({
        n: nums.get(c.id),
        tc: c.t != null ? this.fmt(c.t) + (c.t2 != null ? ` – ${this.fmt(c.t2)}` : '') : 'General',
        author: c.author.name,
        when: c.createdTime,
        text: c.text,
        done: c.resolved,
        version: c.versionLabel,
        shot: shots[c.id] || null,
        replies: c.replies.filter((r) => r.text).map((r) => ({ author: r.author.name, text: r.text })),
      })),
    };
    await chrome.storage.session.set({ report });
    chrome.tabs.create({ url: chrome.runtime.getURL('report.html') });
  }
  snap(src, W, H, drawing) {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const ctx = c.getContext('2d');
    ctx.drawImage(src, 0, 0, W, H);
    if (drawing) renderDrawing(ctx, drawing, { x: 0, y: 0, w: W, h: H }, { scale: 1 });
    return c.toDataURL('image/jpeg', 0.82);
  }

  // A click on the picture plays or pauses it, as in any video player. Not while drawing
  // (that click draws), not on a button or a message over the picture, and not when the
  // pointer moved between press and release (a drag that happens to end on the picture).
  onStageClick(e) {
    const p = this.player;
    if (!p?.video || this.draw?.on || this.asking || e.button !== 0) return;
    if (e.target.closest?.('button, a, input, textarea, select, .drawbar, .stage-msg .box')) return;
    const at = this.pressAt;
    if (at && Math.hypot(e.clientX - at.x, e.clientY - at.y) > 6) return;
    const willPlay = p.paused;
    p.toggle();
    this.showBezel(willPlay ? 'play' : 'pause');
  }
  showBezel(name) {
    const b = this.bezelEl;
    if (!b) return;
    b.replaceChildren(icon(name, 26));
    b.classList.remove('show');
    void b.offsetWidth; // a quick second click starts the sign over
    b.classList.add('show');
  }

  // ------------------------------------------------------------------ keys
  onKey(e) {
    if (e.defaultPrevented || document.querySelector('.scrim, .menu')) return;
    if (isTyping(e)) return;
    // Ctrl+Z (⌘Z on a Mac) takes back the last drawing step while the drawing tools are
    // open; in the comment box it stays the box's own text undo (isTyping above)
    if (this.draw.on && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key || '').toLowerCase() === 'z') {
      e.preventDefault();
      this.undoDrawing();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const p = this.player;
    if (!p) return;
    const k = e.key;
    const video = p.video;
    const handled = () => e.preventDefault();
    switch (k) {
      case ' ':
      case 'k':
      case 'K':
        if (video) handled(), p.toggle();
        break;
      case 'j':
      case 'J':
        if (video) handled(), p.shuttle(-1);
        break;
      case 'l':
      case 'L':
        if (video) handled(), p.shuttle(1);
        break;
      case 'ArrowLeft':
        if (video) handled(), p.step(e.shiftKey ? -Math.round(this.fps) : -1);
        break;
      case 'ArrowRight':
        if (video) handled(), p.step(e.shiftKey ? Math.round(this.fps) : 1);
        break;
      case 'ArrowUp':
        handled();
        this.selectAdjacent(-1);
        break;
      case 'ArrowDown':
        handled();
        this.selectAdjacent(1);
        break;
      case 'i':
      case 'I':
        handled();
        this.setIn();
        break;
      case 'o':
      case 'O':
        handled();
        this.setOut();
        break;
      case 'x':
      case 'X':
        handled();
        this.clearRange();
        break;
      case 'c':
      case 'C':
      case 'Enter':
        handled();
        this.focusComposer();
        break;
      case 'd':
      case 'D':
        handled();
        this.toggleDraw();
        break;
      case 'g':
      case 'G':
        handled();
        this.cycleGuide();
        break;
      case 'm':
      case 'M':
        handled();
        this.toggleMute();
        break;
      case 'f':
      case 'F':
        handled();
        this.toggleFullscreen();
        break;
      case 'Home':
        if (video) handled(), p.seekFrame(0);
        break;
      case 'End':
        if (video) handled(), p.seekFrame(p.lastFrame);
        break;
      case 'Escape':
        if (this.draw.on) this.toggleDraw(false);
        else if (this.selected) this.select(null);
        break;
      case '?':
        openShortcuts();
        break;
    }
  }

  onDriveContext(ctx) {
    if (!ctx || (ctx.kind === 'file' && ctx.id === this.file?.id)) return;
    const name = (ctx.title || '').replace(/ - Google Drive$/, '') || (ctx.kind === 'folder' ? 'a folder' : 'another file');
    toast(`Your Drive tab now shows “${name}”`, { action: { label: 'Open', onClick: () => this.app.openTarget(ctx) } });
  }
}

// ReviewDrop app shell: routing, settings, account, Drive-tab following.
import { h, clear, toast, btn, closeMenu, closeDialogs, dropActionToasts, confirmDialog } from './ui.js';
import { Drive, forgetToken } from '../lib/drive.js';
import { DEFAULT_SETTINGS, DEFAULT_CLIENT_ID } from '../lib/config.js';
import { updateFromDisk, newBuildOnDisk } from '../lib/selfupdate.js';
import { HomeView, SetupView, LinkView } from './home.js';
import { FolderView } from './folder.js';
import { ReviewView } from './review.js';
import { Uploads } from './uploads.js';
import { PaywallView } from './pricing.js';
import { noteReviewOpened, maybeAskFeedback, dismissAsk, trackUse } from './feedback.js';
import { licenseStatus, refreshPricing, recheckLicense, useFreeReview, refreshFreeReviews } from '../lib/license.js';
import { WEB } from '../lib/platform.js';
import { sweepSmooth } from '../lib/smooth.js';

// a saved client ID that is the built-in one is not your own app
const ownId = (id) => (id && id !== DEFAULT_CLIENT_ID ? id : null);
// lists of your own Drive: locked after the free trial (Shared with me stays open)
const OWN_LISTS = new Set(['root', 'starred', 'recent', 'drives']);
// yours: you own it, or it's in a shared drive where you can edit
const ownFile = (f) => !!(f?.owners?.some((o) => o.me) || (f?.driveId && f?.capabilities?.canEdit));
// the live notes' session, from the service worker (lib/fbauth.js): the free reviews are
// counted for the Google account in the same database
const liveToken = async (force) => {
  const r = await chrome.runtime.sendMessage({ type: 'live:token', force: !!force });
  if (!r?.ok) throw new Error(r?.error || 'no live sign-in');
  return r.token;
};

function parseHash(hash) {
  const raw = (hash || '').replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  return { parts, query: Object.fromEntries(new URLSearchParams(qs || '')) };
}

class App {
  constructor(root) {
    this.root = root;
    this.mode = document.body.dataset.mode || 'tab';
    this.drive = new Drive();
    this.settings = { ...DEFAULT_SETTINGS };
    this.projects = [];
    this.account = null;
    this.clientId = null;
    this.view = null;
    this.driveContext = null;
    this.localFile = null;
    this.lic = null; // the free trial and license (lib/license.js)
    this.cache = { meta: new Map(), counts: new Map(), versions: new Map() };
    this.uploads = new Uploads(this);
    this.bannerEl = h('div', { class: 'banner hidden', role: 'status' });
    this.viewHost = h('div', { class: 'view' });
    root.append(this.bannerEl, this.viewHost);
  }

  async start() {
    // A newer ReviewDrop was copied into the folder: switch to it before anything
    // else (the page closes, and the new build brings it back).
    if (await updateFromDisk({ reopen: this.mode === 'panel' ? 'panel' : 'tab', hash: location.hash })) return;
    const st = await chrome.storage.local.get(['settings', 'clientId', 'account', 'projects', 'driveAll']);
    this.settings = { ...DEFAULT_SETTINGS, ...(st.settings || {}) };
    this.clientId = ownId(st.clientId);
    this.account = st.account || null;
    // true once "Show my whole Drive" is allowed: lists show everything, like Google Drive;
    // otherwise they hold the files chosen for ReviewDrop (Google's file picker)
    this.driveAll = !!st.driveAll;
    this.projects = st.projects || [];
    // the site's pricing, read again when the copy here is over 5 minutes old (plans may have
    // opened since): waiting a moment at most, so the first screen is the right one; a late
    // answer still switches the screen (storage change below)
    await Promise.race([refreshPricing({ maxAge: 5 * 60_000 }).catch(() => {}), new Promise((r) => setTimeout(r, 800))]);
    this.lic = await licenseStatus().catch(() => null);
    // free reviews used in another browser count here too: the account's count, waiting a
    // moment at most (a late answer updates the screen through the storage change)
    if (this.lic?.free?.on && this.account) {
      await Promise.race([refreshFreeReviews(liveToken).catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
      this.lic = await licenseStatus().catch(() => this.lic);
    }
    // the license once a day, in the background
    recheckLicense().catch(() => {});
    // copies for smooth playback left behind by a tab that closed with a review open
    setTimeout(() => sweepSmooth().catch(() => {}), 3000);
    // minutes of use, toward asking for feedback (app/feedback.js)
    trackUse();
    setInterval(() => this.updateLicense(), 10 * 60_000);

    chrome.storage.onChanged.addListener((changes, area) => {
      if (changes.freeTrial || changes.freeReviews || (area === 'local' && (changes.license || changes.pricingCache))) this.updateLicense();
      if (area !== 'local') return;
      if (changes.settings) this.settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
      if (changes.projects) this.projects = changes.projects.newValue || [];
      if (changes.clientId) this.clientId = ownId(changes.clientId.newValue);
      if (changes.activity || changes.watch) this.view?.onActivity?.();
      if (changes.account) {
        const had = !!this.account;
        // another Google account: this page's token was the other one's
        if (changes.account.oldValue?.email !== changes.account.newValue?.email) {
          forgetToken();
          this.chosenSome = false; // home.js: whether this account has chosen files yet
        }
        this.account = changes.account.newValue || null;
        // a sign-in on this page decides where it lands itself (home.js signIn)
        if (had !== !!this.account && !this.holdRoute) this.route();
      }
      if (changes.dev) this.drive.ep = null;
      if (changes.driveAll) {
        // a token from before can't open what the new permission covers (or still could)
        forgetToken();
        this.driveAll = !!changes.driveAll.newValue;
        // home and folders redraw with the new lists; an open review stays as it is
        this.view?.onDriveAccess?.();
      }
    });
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'drive-context') this.onDriveContext(msg.ctx);
      if (msg?.type === 'open' && this.mode === 'panel') {
        chrome.storage.session.remove('pendingOpen');
        this.openTarget(msg.target);
      }
    });
    window.addEventListener('hashchange', () => this.route());
    window.addEventListener('beforeunload', (e) => {
      if (this.uploads.active()) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    this.watchBuild();

    let opened = false;
    if (this.mode === 'panel') {
      const { driveContext, pendingOpen } = await chrome.storage.session.get(['driveContext', 'pendingOpen']);
      this.driveContext = driveContext || null;
      if (pendingOpen && Date.now() - pendingOpen.at < 60_000) {
        await chrome.storage.session.remove('pendingOpen');
        opened = await this.openTarget(pendingOpen, { replace: true });
      } else if (!location.hash && this.ready && this.settings.follow && driveContext) {
        opened = await this.openTarget(driveContext, { replace: true, quiet: true });
      }
    }
    if (!opened) this.route();
  }

  // Signed in. (No client ID needed: without your own, the built-in one is used.)
  get ready() {
    return !!this.account;
  }

  // ---------- free trial and license
  // No license while pricing is on, and no trial running here: the one counted here is
  // over ('expired'), or the trial is Dodo's and hasn't been started at checkout ('start').
  get locked() {
    return this.lic?.state === 'expired' || this.lic?.state === 'start';
  }
  // Before a trial at checkout, the first few of your own files open free (pricing
  // freeReviews): home, lists and folders stay open, and a file uses one as it opens.
  get freeMode() {
    return this.locked && !!this.lic?.free?.on;
  }
  // Then your own files wait for a plan. With freeReviewers, files other people own (sent
  // to you for review) still open, like a reviewer on Frame.io never pays.
  lockedFile(f) {
    if (!this.locked || !f) return false;
    if (this.freeMode) return false; // folders stay open; each file is checked as it opens
    if (!this.lic.pricing.freeReviewers) return true;
    return ownFile(f);
  }
  // A file about to open for review: true when it has to wait for a plan. With free reviews
  // it uses one (a file that has one opens again free). `key`: a local file's own key.
  async reviewLocked(f, key = f?.id) {
    if (!this.locked || !f) return false;
    if (this.lic.pricing.freeReviewers && f.id && !ownFile(f)) return false;
    if (!this.freeMode) return true;
    const { total } = this.lic.free;
    // counted for the Google account (this browser's copy when the database can't be
    // reached); storage that fails lets the file open rather than lock someone out
    const got = await useFreeReview(key, total, liveToken).catch(() => 'had');
    if (got === 'new') {
      const st = await this.updateLicense();
      const n = Math.min(st?.free?.used || total, total);
      const month = st?.free?.monthly ? ' this month' : '';
      toast(n >= total ? `Your last free review${month} (${n} of ${total}). This file stays free to reopen.` : `Free review ${n} of ${total}${month}. This file stays free to reopen.`, { kind: 'ok' });
    }
    return !got;
  }
  showWall(file) {
    this.mount(new PaywallView(this, { file }));
  }
  // Read the trial and license again; redraw when it changed (bought, trial over, removed).
  // A review that is open is never pulled away: the change shows on the next screen.
  async updateLicense() {
    const before = this.lic?.state;
    let st;
    try {
      st = await licenseStatus();
    } catch {
      return this.lic;
    }
    this.lic = st;
    if (st.state !== before) {
      this.planOpen?.(); // a plan dialog showing the old state
      if (before && st.state === 'licensed') {
        // bought (the paid page passed the key) or a key typed in: the checkout notice is done
        for (const t of document.querySelectorAll('#toasts .checkout-toast')) t.remove();
        toast('ReviewDrop is unlocked. Thank you!', { kind: 'ok' });
      }
      if (!(this.view instanceof ReviewView)) this.route();
    } else {
      this.view?.onLicense?.(st);
    }
    return st;
  }

  // Keep an eye on this file in the background (alerts, badge, Reviews list).
  watch(file, { role, sent, sharedBy } = {}) {
    if (!file?.id) return;
    const f = { id: file.id, name: file.name, mimeType: file.mimeType, headRevisionId: file.headRevisionId || null };
    chrome.runtime.sendMessage({ type: 'watch:add', file: f, role, sent, sharedBy }).catch(() => {});
  }

  async saveSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    await chrome.storage.local.set({ settings: this.settings });
  }
  async setProjects(list) {
    this.projects = list;
    await chrome.storage.local.set({ projects: list });
  }
  isProject(id) {
    return this.projects.some((p) => p.id === id);
  }

  go(hash, { replace = false } = {}) {
    if (replace) {
      history.replaceState(null, '', hash);
      this.route();
    } else if (location.hash === hash) this.route();
    else location.hash = hash;
  }
  back() {
    if (history.length > 1 && this._navCount > 1) history.back();
    else this.go('#/');
  }

  route() {
    this._navCount = (this._navCount || 0) + 1;
    const { parts, query } = parseHash(location.hash);
    const [name, id] = parts;
    // Without a license or a trial, the plans stand in for your own screens. With
    // freeReviewers, a file or folder someone sent you still opens (the review and folder
    // screens check who owns it) and so does Shared with me.
    const free = this.lic?.pricing?.freeReviewers && ((name === 'r' && id) || (name === 'f' && id && !OWN_LISTS.has(id) && !id.startsWith('search:')));
    // with free reviews nothing stands in for the screens: a file checks as it opens
    const wall = this.locked && !free && !this.freeMode;
    let view;
    if (name === 'local') {
      view = wall ? new PaywallView(this) : this.localFile ? new ReviewView(this, { local: true, file: this.localFile, ...query }) : new HomeView(this);
    } else if (name === 'setup') {
      view = new SetupView(this, { force: true });
    } else if (!this.account) {
      view = new SetupView(this);
    } else if (wall) {
      view = new PaywallView(this);
    } else if (name === 'link') {
      view = new LinkView(this);
    } else if (name === 'f' && id) {
      view = new FolderView(this, { id });
    } else if (name === 'r' && id) {
      view = new ReviewView(this, { id, ...query });
    } else {
      view = new HomeView(this);
    }
    this.mount(view);
  }

  mount(view) {
    const prev = this.view;
    // menus, dialogs and action toasts (Undo, Open) belong to the screen that opened them
    closeMenu();
    closeDialogs();
    dropActionToasts();
    try {
      this.view?.destroy?.();
    } catch (e) {
      console.warn(e);
    }
    clear(this.viewHost);
    this.view = view;
    this.viewHost.append(view.el);
    Promise.resolve(view.mount?.()).catch((e) => this.handleError(e));
    // feedback: a review counts toward asking (the pop-up never sits over one); back on your
    // files from a review, it asks when it's time (app/feedback.js)
    clearTimeout(this.askTimer);
    if (view instanceof ReviewView) {
      dismissAsk();
      if (!view.local) noteReviewOpened().catch(() => {});
    } else if (prev instanceof ReviewView && (view instanceof HomeView || view instanceof FolderView)) {
      this.askTimer = setTimeout(() => this.view === view && maybeAskFeedback(this).catch(() => {}), 2500);
    }
  }

  handleError(e, where) {
    console.error(where || '', e);
    if (e?.auth) {
      this.showReconnect(e.message);
      return;
    }
    toast(e?.message || String(e), { kind: 'error' });
  }

  showReconnect(message) {
    const b = this.bannerEl;
    clear(b);
    b.className = 'banner';
    this.bannerKind = 'reconnect';
    b.append(
      h('span', { class: 'grow' }, message && !/^Drive answered/.test(message) ? message : 'Google needs you to sign in again.'),
      btn({
        label: 'Sign in',
        kind: 'primary sm',
        onClick: async () => {
          try {
            const r = await chrome.runtime.sendMessage({ type: 'auth:signin' });
            if (!r?.ok) throw new Error(r?.error || 'Sign-in failed');
            this.hideBanner();
            this.route();
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
        },
      })
    );
  }
  hideBanner() {
    this.bannerEl.className = 'banner hidden';
    clear(this.bannerEl);
    this.bannerKind = null;
  }

  // A newer ReviewDrop was copied in while this page is open. It is not switched under
  // you (a note being typed, an upload): a banner offers to restart into it, and the
  // page comes back where it was. Checked every minute and when the page gets focus;
  // the same build must be seen twice, so a copy still in progress is left alone.
  watchBuild() {
    let seen = null;
    const check = async () => {
      if (this.bannerKind) return;
      const nb = await newBuildOnDisk();
      if (!nb) return (seen = null);
      if (seen !== nb.build) return (seen = nb.build);
      if (Date.now() < (this.updateLater || 0)) return;
      this.showUpdate(nb);
    };
    setInterval(check, 60_000);
    window.addEventListener('focus', check);
  }
  showUpdate(nb) {
    const b = this.bannerEl;
    clear(b);
    b.className = 'banner info';
    this.bannerKind = 'update';
    b.append(
      h('span', { class: 'grow' }, WEB ? 'A new version of ReviewDrop is ready' : `ReviewDrop ${nb.version} is ready`),
      btn({
        label: 'Later',
        kind: 'ghost sm',
        onClick: () => {
          this.updateLater = Date.now() + 30 * 60_000;
          this.hideBanner();
        },
      }),
      btn({ label: WEB ? 'Reload' : 'Restart', kind: 'primary sm', onClick: () => this.restartForUpdate() })
    );
  }
  async restartForUpdate() {
    if (this.uploads.active() || this.view?.isBusy?.()) {
      const go = await confirmDialog({
        title: 'Restart ReviewDrop now?',
        message: this.uploads.active() ? 'An upload is still running and would stop.' : 'Text you have not sent yet would be lost.',
        confirm: 'Restart',
      });
      if (!go) return;
    }
    const went = await updateFromDisk({ reopen: this.mode === 'panel' ? 'panel' : 'tab', hash: location.hash, force: true });
    if (!went) toast('ReviewDrop could not restart. Close it and open it again.', { kind: 'error' });
  }

  // Open something from Drive: {kind:'file'|'folder'|'id', id, comment?}
  async openTarget(t, { replace = false, quiet = false } = {}) {
    if (!t) return false;
    // signed out: a file you asked for (review link, alert) stays in the address and
    // opens right after sign-in; following the Drive tab waits for sign-in
    if (!this.ready && (quiet || t.kind === 'id')) return false;
    let kind = t.kind;
    if (kind === 'id') {
      try {
        const f = await this.drive.get(t.id, 'id,mimeType');
        kind = f.mimeType === 'application/vnd.google-apps.folder' ? 'folder' : 'file';
      } catch (e) {
        // not given to ReviewDrop yet: the review screen offers Google's file picker on it
        // (with the whole Drive open, a missing file really isn't there for this account)
        if (!this.driveAll && (e?.status === 404 || /appNotAuthorizedToFile/i.test(e?.reason || ''))) kind = 'file';
        else {
          if (!quiet) this.handleError(e);
          return false;
        }
      }
    }
    const hash = kind === 'folder' ? `#/f/${encodeURIComponent(t.id)}` : `#/r/${encodeURIComponent(t.id)}${t.comment ? `?c=${encodeURIComponent(t.comment)}` : ''}`;
    this.go(hash, { replace });
    return true;
  }

  onDriveContext(ctx) {
    this.driveContext = ctx;
    if (this.mode !== 'panel' || !this.ready || !ctx) {
      this.view?.onDriveContext?.(ctx);
      return;
    }
    const cur = parseHash(location.hash);
    const same = (cur.parts[0] === 'f' && ctx.kind === 'folder' && cur.parts[1] === ctx.id) || (cur.parts[0] === 'r' && ctx.kind === 'file' && cur.parts[1] === ctx.id);
    if (same) return;
    const busy = this.view?.isBusy?.();
    if (this.settings.follow && !busy && (cur.parts[0] !== 'r' || ctx.kind === 'file')) {
      this.openTarget(ctx, { quiet: true });
    } else {
      this.view?.onDriveContext?.(ctx);
    }
  }

  openInTab(hash) {
    chrome.tabs.create({ url: chrome.runtime.getURL('app.html') + hash });
  }
}

const app = new App(document.getElementById('app'));
window.__rd = app; // handy for debugging from DevTools
app.start().catch((e) => app.handleError(e));

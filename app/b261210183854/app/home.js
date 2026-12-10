// Home (activity, reviews, projects, browse), first-run sign-in, and settings.
import { h, btn, icon, menu, dialog, toast, avatar, copyText, emptyState, confirmDialog, timeAgo, debounce, MOD_KEY } from './ui.js';
import { parseDriveUrl } from '../lib/driveurl.js';
import { statusOf, MEDIA_Q } from '../lib/config.js';
import { VERB_SHORT, eventText, clip, unreadCount } from '../lib/activity.js';
import { trialChip, planMenuItem } from './pricing.js';
import { openFeedback } from './feedback.js';
import { chooseAndOpen, showWholeDrive, pickFromDrive, wholeOffered, LINK_PICK } from './picker.js';
import { wholeDriveApproved } from '../lib/license.js';
import { WEB } from '../lib/platform.js';
import { alertsAvailable, alertsClient } from '../lib/alerts.js';

// With "Show my whole Drive" allowed, Browse is all of Drive, like Google Drive's own list.
const BROWSE_ALL = [
  { id: 'root', label: 'My Drive', icon: 'drive', sub: 'Your files' },
  { id: 'shared', label: 'Shared with me', icon: 'folderShared', sub: 'Files people shared with you' },
  { id: 'starred', label: 'Starred', icon: 'star', sub: 'Starred in Drive' },
  { id: 'recent', label: 'Recent media', icon: 'clock', sub: 'Latest videos, images and audio' },
  { id: 'drives', label: 'Shared drives', icon: 'layers', sub: 'Team drives' },
];
// Without it, ReviewDrop sees the Drive files people choose for it in Google's picker (or
// upload with it): the lists hold those.
const BROWSE_CHOSEN = [
  { id: 'recent', label: 'Your files', icon: 'clock', sub: 'Everything you’ve opened or uploaded in ReviewDrop' },
  { id: 'shared', label: 'Shared with you', icon: 'folderShared', sub: 'Files people sent you that you’ve opened' },
  { id: 'root', label: 'My Drive', icon: 'folder', sub: 'Folders you’ve opened, and uploads' },
];
const ms = (iso) => Date.parse(iso || '') || 0;

export function brandMark(size = 28) {
  return h('span', { class: 'brand-mark', style: { width: size + 'px', height: size + 'px' } }, icon('logo', Math.round(size * 0.69)));
}

// Google's "G", for the sign-in button (Google asks sign-in buttons to show it)
function googleMark(size = 18) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 48 48');
  s.setAttribute('width', size);
  s.setAttribute('height', size);
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML =
    '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>' +
    '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>' +
    '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>' +
    '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>';
  return s;
}

// "Happy Saturday, Sam." (the Rep City greeting)
function greeting(account) {
  const day = new Date().toLocaleDateString('en-US', { weekday: 'long' });
  const first = (account?.name || '').trim().split(/\s+/)[0];
  return first && !first.includes('@') ? `Happy ${day}, ${first}.` : `Happy ${day}.`;
}

export function accountButton(app) {
  const a = app.account;
  const b = h(
    'button',
    { type: 'button', class: 'btn ghost icon', 'aria-label': 'Account', title: a ? `${a.name} — ${a.email}` : 'Account' },
    a ? avatar({ name: a.name, photo: a.photo }, 24) : icon('user')
  );
  b.addEventListener('click', () =>
    menu(b, [
      a ? { heading: a.email } : null,
      planMenuItem(app),
      a && !app.driveAll
        ? wholeOffered(app)
          ? { label: 'Show my whole Drive', icon: 'drive', onClick: () => showWholeDrive(app) }
          : { label: 'Add from Google Drive', icon: 'drive', onClick: () => chooseAndOpen(app, LINK_PICK) }
        : null,
      { label: 'Settings', icon: 'settings', onClick: () => openSettings(app) },
      { label: 'Keyboard shortcuts', icon: 'keyboard', onClick: () => openShortcuts() },
      a ? { label: 'Send feedback', icon: 'chat', onClick: () => openFeedback(app) } : null,
      { label: 'Switch Google account', icon: 'user', onClick: () => signIn(app, true).catch((e) => toast(e.message, { kind: 'error' })) },
      { sep: true },
      { label: 'Sign out', icon: 'signout', danger: true, onClick: () => signOut(app) },
      { sep: true },
      { heading: `ReviewDrop ${chrome.runtime.getManifest().version}` },
    ])
  );
  return b;
}

// next: where to go once signed in (the sign-in screen keeps a file or folder that was
// asked for, a review link say; everything else lands on home). On the website, an
// account that hasn't given ReviewDrop any of its files yet lands on "Link your Google
// Drive" instead (LinkView): the screen holds still until that's known, so home doesn't
// flash past first (app.holdRoute, main.js).
async function signIn(app, switchAccount = false, next = '#/') {
  const ask = WEB && next === '#/' && !wholeOffered(app);
  app.holdRoute = ask;
  try {
    const r = await chrome.runtime.sendMessage({ type: 'auth:signin', switchAccount });
    if (!r?.ok) {
      const e = new Error(r?.error || 'Sign-in failed');
      e.code = r?.code;
      throw e;
    }
    app.account = r.account;
    app.hideBanner();
    toast(`Connected as ${r.account.email}`, { kind: 'ok' });
    app.chosenSome = false; // maybe another account: look again
    if (ask && !app.driveAll && !(await hasChosenMedia(app))) {
      app.linkStep = true; // LinkView: already known, no second look
      next = '#/link';
    }
    app.go(next, { replace: true });
    return r;
  } finally {
    app.holdRoute = false;
  }
}

// Has this Google account given ReviewDrop any videos, images or audio yet (chosen in
// Google's picker, or uploaded with it)? With the chosen-files permission Drive lists only
// those. Once yes, it stays yes for this page. A look that fails counts as yes: home, not
// a second ask.
async function hasChosenMedia(app) {
  if (app.chosenSome) return true;
  try {
    const r = await app.drive.list({ q: `trashed = false and ${MEDIA_Q}`, pageSize: 1, fields: 'id' });
    return (app.chosenSome = (r?.files || []).length > 0);
  } catch {
    return true;
  }
}
async function signOut(app) {
  if (!(await confirmDialog({ title: 'Sign out of Google Drive?', message: 'ReviewDrop forgets your Google token on this computer. Your comments stay in Drive.', confirm: 'Sign out' }))) return;
  await chrome.runtime.sendMessage({ type: 'auth:signout' });
  app.account = null;
  app.go('#/', { replace: true });
}

const readLists = () => chrome.storage.local.get(['activity', 'watch', 'watchMeta']).catch(() => ({}));
const kindIcon = (e) => (e.kind === 'folder' ? 'folderShared' : e.mime?.startsWith('image/') ? 'image' : e.mime?.startsWith('audio/') ? 'audio' : 'video');

export class HomeView {
  constructor(app) {
    this.app = app;
    this.el = h('div', { class: 'view' });
    this.moreActivity = false;
    this.moreReviews = false;
    this.onActivity = debounce(() => this.renderActivity(), 120);
  }
  destroy() {
    this.gone = true;
  }
  // "Show my whole Drive" allowed (or taken back): the lists change, so draw again
  onDriveAccess() {
    if (this.builtAll !== this.app.driveAll) this.app.route();
  }
  async mount() {
    const app = this.app;
    const all = (this.builtAll = !!app.driveAll);
    // Read what Activity and Reviews need before drawing anything, so the page
    // appears in one piece instead of shifting under the pointer a moment later.
    const lists = await readLists();
    if (this.gone) return;
    const search = h('input', {
      class: 'input',
      type: 'search',
      placeholder: all ? 'Search Drive, or paste a Drive link' : 'Search your files, or paste a Drive link',
      'aria-label': all ? 'Search Drive' : 'Search your files',
    });
    search.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const v = search.value.trim();
      if (!v) return;
      const t = parseDriveUrl(v);
      if (t) app.openTarget(t);
      else app.go(`#/f/${encodeURIComponent('search:' + v)}`);
    });
    this.ctxSlot = h('div');
    this.linkSlot = h('div');
    this.activitySlot = h('div');
    this.reviewsSlot = h('div');
    this.renderContext(app.driveContext);
    this.renderLists(lists);
    // the website's way in with nothing chosen yet: link your Google Drive (picker.js)
    const offer = wholeOffered(app);
    if (!all && !offer) this.renderLinkCard();

    const projects = app.projects.length
      ? h(
          'div',
          { class: 'rows' },
          app.projects.map((p) =>
            h(
              'button',
              { type: 'button', class: 'row', onClick: () => app.go(`#/f/${encodeURIComponent(p.id)}`) },
              h('span', { class: 'row-ic accent' }, icon('folder', 15)),
              h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, p.name), p.path ? h('div', { class: 'row-sub' }, p.path) : null),
              h('span', { class: 'row-end' }, icon('chevronRight', 14))
            )
          )
        )
      : h(
          'div',
          { class: 'rows' },
          emptyState({
            icon: 'star',
            title: 'No projects yet',
            text: 'Open a Drive folder and press the star to pin it here as a project.',
            action: all
              ? { label: 'Browse My Drive', icon: 'drive', onClick: () => app.go('#/f/root') }
              : { label: 'Choose a folder', icon: 'drive', onClick: () => chooseAndOpen(app, { multi: false, folders: true, title: 'Choose a folder for ReviewDrop' }) },
          })
        );

    const file = h('input', { type: 'file', accept: 'video/*,image/*,audio/*', class: 'hidden' });
    file.addEventListener('change', () => {
      if (!file.files[0]) return;
      app.localFile = file.files[0];
      app.go('#/local');
    });

    // the free trial's days left, beside the account button
    this.chipSlot = h('span', { class: 'chip-slot' }, trialChip(app));
    this.el.append(
      // one solid blue block on top: the bar, the greeting, and a tab at its foot (app.css)
      h('header', { class: 'topbar on-block' }, h('div', { class: 'brand' }, brandMark(), h('span', { class: 'brand-name' }, 'ReviewDrop')), this.chipSlot, accountButton(app)),
      h(
        'div',
        { class: 'scroll' },
        h('div', { class: 'hero' }, h('div', { class: 'home-wide hello' }, h('h2', null, greeting(app.account)))),
        h('div', { class: 'hero-foot' }, h('p', { class: 'hero-tab' }, 'What are we reviewing today?')),
        h(
          'div',
          { class: 'home-wide' },
          h('div', { class: 'section' }, h('label', { class: 'search' }, icon('search', 15), search)),
          this.ctxSlot,
          this.linkSlot,
          this.activitySlot,
          this.reviewsSlot,
          h('div', { class: 'section' }, h('div', { class: 'section-head' }, h('h2', null, 'Projects')), projects),
          h(
            'div',
            { class: 'section' },
            h('div', { class: 'section-head' }, h('h2', null, 'Browse')),
            h(
              'div',
              { class: 'rows' },
              all
                ? null
                : !offer
                  ? h(
                      'button',
                      { type: 'button', class: 'row pick-row add-row', onClick: () => chooseAndOpen(app, LINK_PICK) },
                      h('span', { class: 'row-ic accent' }, icon('drive', 15)),
                      h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, 'Add from Google Drive'), h('div', { class: 'row-sub' }, 'Choose videos, images or audio to review')),
                      h('span', { class: 'row-end' }, icon('chevronRight', 14))
                    )
                  : [
                    h(
                      'button',
                      { type: 'button', class: 'row pick-row whole-row', onClick: () => showWholeDrive(app) },
                      h('span', { class: 'row-ic accent' }, icon('drive', 15)),
                      h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, 'Show my whole Drive'), h('div', { class: 'row-sub' }, 'Every folder and video, like in Google Drive')),
                      h('span', { class: 'row-end' }, icon('chevronRight', 14))
                    ),
                    h(
                      'button',
                      { type: 'button', class: 'row', onClick: () => chooseAndOpen(app) },
                      h('span', { class: 'row-ic' }, icon('plus', 15)),
                      h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, 'Choose from Google Drive'), h('div', { class: 'row-sub' }, 'Pick only the videos, images or audio to review')),
                      h('span', { class: 'row-end' }, icon('chevronRight', 14))
                    ),
                  ],
              (all ? BROWSE_ALL : BROWSE_CHOSEN).map((b) =>
                h(
                  'button',
                  { type: 'button', class: 'row', onClick: () => app.go(`#/f/${b.id}`) },
                  h('span', { class: 'row-ic' }, icon(b.icon, 15)),
                  h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, b.label), h('div', { class: 'row-sub' }, b.sub)),
                  h('span', { class: 'row-end' }, icon('chevronRight', 14))
                )
              )
            )
          ),
          h(
            'div',
            { class: 'section', style: { paddingBottom: '20px' } },
            h('div', { class: 'section-head' }, h('h2', null, 'This computer')),
            h(
              'div',
              { class: 'rows' },
              h(
                'button',
                { type: 'button', class: 'row', onClick: () => file.click() },
                h('span', { class: 'row-ic' }, icon('monitor', 15)),
                h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, 'Review a local file'), h('div', { class: 'row-sub' }, 'Comments stay on this computer; export them any time')),
                h('span', { class: 'row-end' }, icon('chevronRight', 14))
              ),
              file
            )
          )
        )
      )
    );
  }
  onDriveContext(ctx) {
    this.renderContext(ctx);
  }
  onLicense() {
    this.chipSlot?.replaceChildren(...[trialChip(this.app)].filter(Boolean));
  }
  async renderContext(ctx) {
    const slot = this.ctxSlot;
    if (!slot) return;
    slot.replaceChildren();
    if (!ctx || this.app.mode !== 'panel') return;
    let title = ctx.id === 'root' ? 'My Drive' : (ctx.title || '').replace(/ - Google Drive$/, '') || 'Drive tab';
    // the one card that is "yours right now": what the Drive tab beside the panel shows
    const card = h(
      'button',
      { type: 'button', class: 'standout', title: 'Open what your Drive tab shows', onClick: () => this.app.openTarget(ctx) },
      h(
        'span',
        { class: 'so-main' },
        h('span', { class: 'kicker soft' }, 'In your Drive tab'),
        h('span', { class: 'so-title' }, title),
        h('span', { class: 'so-meta' }, ctx.kind === 'file' ? 'Open it here to review, frame by frame' : 'Open this folder here')
      ),
      h('span', { class: 'so-go', 'aria-hidden': 'true' }, icon('chevronRight', 16))
    );
    slot.append(h('div', { class: 'section' }, card));
  }
  // Nothing chosen from this Google account yet (website): the one card on top links the
  // Drive, in Google's picker. Gone once something is chosen.
  async renderLinkCard() {
    if (await hasChosenMedia(this.app)) return;
    if (this.gone || !this.linkSlot) return;
    const card = h(
      'button',
      { type: 'button', class: 'standout link-card', onClick: () => chooseAndOpen(this.app, LINK_PICK) },
      h(
        'span',
        { class: 'so-main' },
        h('span', { class: 'kicker soft' }, 'One more step'),
        h('span', { class: 'so-title' }, 'Link your Google Drive'),
        h('span', { class: 'so-meta' }, 'Choose the videos to review in Google’s own picker')
      ),
      h('span', { class: 'so-go', 'aria-hidden': 'true' }, icon('drive', 16))
    );
    this.linkSlot.replaceChildren(h('div', { class: 'section' }, card));
  }

  // ---------------------------------------------------------------- activity
  // What other people did on the files you review: new comments, replies,
  // approvals, versions, shares. The service worker fills this in the background.
  async renderActivity() {
    if (!this.activitySlot) return;
    const lists = await readLists();
    if (!this.gone) this.renderLists(lists);
  }
  renderLists({ activity = [], watch = {}, watchMeta = {} }) {
    this.renderActivityList(activity);
    this.renderReviews(watch, activity, watchMeta);
  }

  renderActivityList(activity) {
    const slot = this.activitySlot;
    if (!activity.length) return slot.replaceChildren();
    const unread = unreadCount(activity);
    const shown = activity.slice(0, this.moreActivity ? 20 : 5);
    const open = (a) => {
      chrome.runtime.sendMessage({ type: 'activity:read', ids: [a.id] }).catch(() => {});
      const folder = a.openKind === 'folder';
      this.app.openTarget(folder ? { kind: 'folder', id: a.fileId } : { kind: 'file', id: a.fileId, comment: a.cid || undefined });
    };
    slot.replaceChildren(
      h(
        'div',
        { class: 'section' },
        h(
          'div',
          { class: 'section-head' },
          h('h2', null, 'Activity', unread ? h('span', { class: 'head-count' }, `${unread} new`) : null),
          unread ? h('button', { type: 'button', class: 'linkbtn', onClick: () => chrome.runtime.sendMessage({ type: 'activity:read', all: true }).catch(() => {}) }, 'Mark all read') : null
        ),
        h(
          'div',
          { class: 'rows' },
          shown.map((a) => {
            const text = eventText(a);
            return h(
              'button',
              { type: 'button', class: `row act${a.read ? '' : ' unread'}`, title: `${a.who} ${VERB_SHORT[a.kind] || 'updated'} — ${a.name}`, onClick: () => open(a) },
              avatar({ name: a.who }, 28),
              h(
                'span',
                { class: 'row-main' },
                h('div', { class: 'row-title' }, h('b', null, a.who), ' ', h('span', { class: 'verb' }, VERB_SHORT[a.kind] || 'updated')),
                h('div', { class: 'row-sub' }, h('span', { class: 'fname' }, a.name), text && a.kind !== 'shared' && a.kind !== 'version' ? ` · ${clip(text, 90)}` : '')
              ),
              h('span', { class: 'row-end' }, h('span', { class: 'when' }, timeAgo(a.at)), a.read ? null : h('span', { class: 'unread-dot', 'aria-label': 'New' }))
            );
          }),
          activity.length > 5
            ? h(
                'button',
                { type: 'button', class: 'row more-row', onClick: () => ((this.moreActivity = !this.moreActivity), this.renderActivityList(activity)) },
                h('span', { class: 'row-main' }, h('div', { class: 'row-sub' }, this.moreActivity ? 'Show less' : `Show ${Math.min(20, activity.length) - 5} more`))
              )
            : null
        )
      )
    );
  }

  // Files you review: sent for review, opened, or shared with you. Status, the
  // last decision and how many updates you have not seen.
  renderReviews(watch, activity, meta) {
    const slot = this.reviewsSlot;
    const all = Object.values(watch)
      .filter((e) => !e.gone)
      .sort((a, b) => ms(b.touchedAt || b.addedAt) - ms(a.touchedAt || a.addedAt));
    if (!all.length) return slot.replaceChildren();
    const list = all.slice(0, this.moreReviews ? 40 : 6);
    const check = h('button', { type: 'button', class: 'linkbtn', title: meta.lastRun ? `Checked ${timeAgo(meta.lastRun)}` : 'Check Drive for updates' }, 'Check now');
    check.addEventListener('click', async () => {
      check.disabled = true;
      check.textContent = 'Checking…';
      try {
        await chrome.runtime.sendMessage({ type: 'watch:check', force: true });
      } catch {}
      check.disabled = false;
      check.textContent = 'Check now';
    });
    const row = (e) => {
      const st = e.status && e.status.id !== 'none' ? statusOf(e.status.id) : null;
      const n = unreadCount(activity, e.id);
      let sub = e.role === 'editor' ? (e.sent?.length ? `Sent to ${e.sent.slice(0, 2).join(', ')}${e.sent.length > 2 ? ` +${e.sent.length - 2}` : ''}` : 'Yours') : e.sharedBy ? `From ${e.sharedBy}` : 'Shared with you';
      if (e.status?.decided) sub += ` · ${e.status.me ? 'You' : e.status.by} ${e.status.id === 'approved' ? 'approved' : 'asked for changes'} ${timeAgo(e.status.at)}`;
      return h(
        'button',
        { type: 'button', class: 'row rev', onClick: () => this.app.openTarget({ kind: e.kind === 'folder' ? 'folder' : 'file', id: e.id }) },
        h('span', { class: 'row-ic' }, icon(kindIcon(e), 15)),
        h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, e.name), h('div', { class: 'row-sub' }, sub)),
        h(
          'span',
          { class: 'row-end' },
          st ? h('span', { class: 'pill sm', style: { background: st.color, color: st.ink } }, st.label) : null,
          n ? h('span', { class: 'count-badge', title: `${n} new` }, String(n)) : null,
          icon('chevronRight', 14)
        )
      );
    };
    slot.replaceChildren(
      h(
        'div',
        { class: 'section' },
        h('div', { class: 'section-head' }, h('h2', null, 'Reviews'), check),
        h(
          'div',
          { class: 'rows' },
          list.map(row),
          all.length > 6
            ? h(
                'button',
                { type: 'button', class: 'row more-row', onClick: () => ((this.moreReviews = !this.moreReviews), this.renderReviews(watch, activity, meta)) },
                h('span', { class: 'row-main' }, h('div', { class: 'row-sub' }, this.moreReviews ? 'Show less' : `Show ${all.length - 6} more`))
              )
            : null
        )
      )
    );
  }
}

// ---------------------------------------------------------------------------
// First run: one button. ReviewDrop's built-in Google sign-in needs no setup;
// your own Google Cloud client is an advanced option.
export class SetupView {
  constructor(app, opts = {}) {
    this.app = app;
    this.opts = opts;
    this.el = h('div', { class: 'view' });
  }
  async mount() {
    const app = this.app;
    const own = !!app.clientId;
    const redirect = chrome.identity.getRedirectURL();
    const extId = chrome.runtime.id;
    // once Google has approved it, sign-in asks for the whole Drive (lib/auth.js signIn)
    const whole = await wholeDriveApproved().catch(() => false);

    const err = h('div', { class: 'inline-error hidden', role: 'alert' });
    const showErr = (box, m) => {
      box.replaceChildren(icon('warn', 14), h('span', null, m));
      box.classList.remove('hidden');
    };
    const explain = (e) => e.message || String(e);

    // Google's screen came back with its Drive box unticked (website): which box, then the
    // same button again (Google asks for just that line the second time)
    const tick = WEB
      ? h(
          'div',
          { class: 'tick-help hidden', role: 'alert' },
          h('b', null, 'Google didn’t link your Drive'),
          h('p', null, 'On Google’s screen, tick this line, then press Continue. ReviewDrop gets only the Drive files you choose.'),
          h('div', { class: 'tick-row' }, h('span', { class: 'tick-box', 'aria-hidden': 'true' }, icon('check', 12)), h('span', null, 'See, edit, create and delete only the specific Google Drive files you use with this app'))
        )
      : null;

    const google = h('button', { type: 'button', class: 'btn google' }, googleMark(), h('span', { class: 'btn-label' }, 'Continue with Google'));
    google.addEventListener('click', async () => {
      err.classList.add('hidden');
      tick?.classList.add('hidden');
      google.disabled = true;
      try {
        await signIn(app, true, /^#\/(r|f)\/[\w-]/.test(location.hash) ? location.hash : '#/');
      } catch (e) {
        if (tick && e.code === 'scope') tick.classList.remove('hidden');
        else showErr(err, explain(e));
      } finally {
        google.disabled = false;
      }
    });

    // advanced: your own Google Cloud OAuth client
    const input = h('input', {
      class: 'input mono',
      value: app.clientId || '',
      placeholder: '1234567890-abc123.apps.googleusercontent.com',
      'aria-label': 'OAuth client ID',
      spellcheck: 'false',
    });
    const err2 = h('div', { class: 'inline-error hidden', role: 'alert' });
    const use = btn({ label: 'Use this client', kind: 'primary' });
    use.addEventListener('click', async () => {
      err2.classList.add('hidden');
      const id = input.value.trim();
      if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) {
        showErr(err2, 'That does not look like a client ID. It ends with .apps.googleusercontent.com');
        input.focus();
        return;
      }
      use.disabled = true;
      try {
        await chrome.storage.local.set({ clientId: id });
        app.clientId = id;
        await signIn(app, true);
      } catch (e) {
        showErr(err2, e.message || String(e));
      } finally {
        use.disabled = false;
      }
    });
    input.addEventListener('keydown', (e) => e.key === 'Enter' && use.click());
    const forget = own
      ? btn({
          label: 'Use the built-in sign-in instead',
          kind: 'ghost sm',
          onClick: async () => {
            await chrome.storage.local.remove('clientId');
            app.clientId = null;
            toast('Back to ReviewDrop’s own Google sign-in', { kind: 'ok' });
            app.route();
          },
        })
      : null;

    const step = (n, title, body) => h('li', null, h('span', { class: 'step-n' }, n), h('div', null, h('b', null, title), body));
    const ext = (href, label) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, label, ' ', icon('external', 11));
    // Your own Google Cloud app is only offered to people who already set one up (1.0):
    // the file picker and the live notes belong to ReviewDrop's own Google project.
    const advanced = !own ? null : h(
      'details',
      { class: 'advanced', open: true },
      h('summary', null, icon('settings', 14), h('span', { class: 'grow' }, 'Use your own Google Cloud app'), icon('chevronDown', 13)),
      h(
        'div',
        { class: 'adv-body' },
        h('p', { class: 'muted' }, 'For studios that want sign-in to run through their own Google project. Takes about five minutes, once.'),
        h(
          'ol',
          { class: 'steps' },
          step(1, 'Create a Google Cloud project', h('p', null, ext('https://console.cloud.google.com/projectcreate', 'Open Google Cloud'), ' — any name works, for example “ReviewDrop”.')),
          step(2, 'Turn on the Google Drive API', h('p', null, ext('https://console.cloud.google.com/apis/library/drive.googleapis.com', 'Drive API page'), ' → Enable.')),
          step(
            3,
            'Set up the sign-in screen',
            h('p', null, ext('https://console.cloud.google.com/auth/overview', 'Google Auth Platform'), ' → Get started → app name “ReviewDrop”, your email → Audience: External → Create. Then Audience → Test users → add your Gmail (and anyone who will review with you).')
          ),
          step(
            4,
            'Create an OAuth client',
            h(
              'div',
              null,
              h('p', null, ext('https://console.cloud.google.com/auth/clients/create', 'Clients → Create client'), ' → type “Web application” → under Authorized redirect URIs add:'),
              h('div', { class: 'copyline' }, h('code', null, redirect), btn({ icon: 'copy', aria: 'Copy redirect URI', onClick: () => copyText(redirect, 'Redirect URI copied') }))
            )
          ),
          step(5, 'Paste the client ID here', h('p', null, 'Google shows it after you press Create. It ends with .apps.googleusercontent.com.'))
        ),
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'OAuth client ID'), h('div', { class: 'connect-row' }, input, use)),
        err2,
        forget,
        h('p', { class: 'muted', style: { fontSize: '12px' } }, `Extension ID ${extId}.`)
      )
    );

    const file = h('input', { type: 'file', accept: 'video/*,image/*,audio/*', class: 'hidden' });
    file.addEventListener('change', () => {
      if (!file.files[0]) return;
      app.localFile = file.files[0];
      app.go('#/local');
    });

    const point = (ic, title, text) => h('li', null, h('span', { class: 'pt-ic' }, icon(ic, 15)), h('div', null, h('b', null, title), h('span', null, text)));

    this.el.append(
      h('header', { class: 'topbar' }, h('div', { class: 'brand' }, brandMark(), h('span', { class: 'brand-name' }, 'ReviewDrop')), app.account ? accountButton(app) : null),
      h(
        'div',
        { class: 'scroll' },
        h(
          'div',
          { class: 'setup' },
          h('h1', null, 'Review videos on Google Drive'),
          h('p', { class: 'lead' }, 'Sign in with the Google account that has your videos, or the one your editor shared them with. Notes land on the exact frame, and everyone on the file sees them live.'),
          h('div', { class: 'signin' }, google, tick, err),
          h(
            'ul',
            { class: 'points' },
            point('user', 'Pick your Google account', 'Google’s own window, no new password.'),
            whole
              ? point('drive', 'Allow your Drive', 'ReviewDrop lists your folders and videos the way Google Drive does.')
              : WEB
                ? point('drive', 'Link your Google Drive', 'Then choose the videos to review in Google Drive’s own picker. ReviewDrop gets only those.')
                : point('drive', 'Allow the files you choose', 'ReviewDrop opens only the Drive files you pick for it, or upload with it.'),
            point('checkCircle', 'That’s it', 'Notes sync live, so your editor or client sees them as you write.')
          ),
          h('div', { class: 'or' }, 'or'),
          h(
            'div',
            { class: 'rows' },
            h(
              'button',
              { type: 'button', class: 'row', onClick: () => file.click() },
              h('span', { class: 'row-ic' }, icon('monitor', 15)),
              h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, 'Try it with a local file first'), h('div', { class: 'row-sub' }, 'Full review tools; comments stay on this computer')),
              h('span', { class: 'row-end' }, icon('chevronRight', 14))
            ),
            file
          ),
          advanced,
          this.opts.force && app.account ? btn({ label: 'Back to ReviewDrop', kind: 'ghost', onClick: () => app.go('#/') }) : null
        )
      )
    );
    setTimeout(() => google.focus(), 50);
  }
}

// ---------------------------------------------------------------------------
// The website, straight after sign-in, while this Google account hasn't given ReviewDrop
// any of its files: link your Google Drive. Google's own picker opens on the Drive and
// ReviewDrop gets the videos chosen there (the chosen-files permission from sign-in, which
// Google doesn't warn about). Back here later with files chosen already: home.
export class LinkView {
  constructor(app) {
    this.app = app;
    this.el = h('div', { class: 'view' });
  }
  destroy() {
    this.gone = true;
  }
  async mount() {
    const app = this.app;
    const known = app.linkStep;
    app.linkStep = false;
    if (!known && (app.driveAll || (await hasChosenMedia(app)))) {
      if (!this.gone) app.go('#/', { replace: true });
      return;
    }
    if (this.gone) return;

    const err = h('div', { class: 'inline-error hidden', role: 'alert' });
    const go = h('button', { type: 'button', class: 'btn primary link-go' }, icon('drive', 17), h('span', { class: 'btn-label' }, 'Choose videos from Google Drive'));
    go.addEventListener('click', async () => {
      err.classList.add('hidden');
      go.disabled = true;
      try {
        const docs = await pickFromDrive(LINK_PICK);
        if (!docs || this.gone) return;
        app.chosenSome = true;
        if (docs.length === 1) return app.openTarget({ kind: 'file', id: docs[0].id });
        toast(`${docs.length} files linked to ReviewDrop`, { kind: 'ok' });
        app.go('#/f/recent', { replace: true });
      } catch (e) {
        err.replaceChildren(icon('warn', 14), h('span', null, e.message || String(e)));
        err.classList.remove('hidden');
      } finally {
        go.disabled = false;
      }
    });

    const first = (app.account?.name || '').trim().split(/\s+/)[0];
    const point = (ic, title, text) => h('li', null, h('span', { class: 'pt-ic' }, icon(ic, 15)), h('div', null, h('b', null, title), h('span', null, text)));
    this.el.append(
      h('header', { class: 'topbar' }, h('div', { class: 'brand' }, brandMark(), h('span', { class: 'brand-name' }, 'ReviewDrop')), accountButton(app)),
      h(
        'div',
        { class: 'scroll' },
        h(
          'div',
          { class: 'setup link-step' },
          // Drive and ReviewDrop, a line drawn between them, a tick (web.css)
          h(
            'div',
            { class: 'link-art', 'aria-hidden': 'true' },
            h('span', { class: 'la-node la-drive' }, icon('drive', 22)),
            h('span', { class: 'la-line' }),
            h('span', { class: 'la-node la-rd' }, brandMark(48), h('span', { class: 'la-tick' }, icon('check', 11)))
          ),
          h(
            'div',
            { class: 'link-head' },
            h('span', { class: 'link-ok' }, icon('checkCircle', 13), first && !first.includes('@') ? `Signed in as ${first}` : 'Signed in'),
            h('h1', null, 'Link your Google Drive')
          ),
          h('p', { class: 'lead' }, 'Choose the videos you want to review. Your Drive opens in Google’s own window, and ReviewDrop gets only the files you pick there.'),
          h('div', { class: 'signin' }, go, err),
          h(
            'ul',
            { class: 'points' },
            point('drive', 'Google’s own window', 'You pick in Google Drive’s file picker, signed in as you. No new password.'),
            point('video', 'Several at once', 'Open any folder and select the videos you want. Add more any time from home.'),
            point('lock', 'Only what you choose', 'ReviewDrop opens the files you pick and the ones you upload with it, nothing else in your Drive.')
          ),
          h('div', { class: 'link-skip' }, h('button', { type: 'button', class: 'linkbtn', onClick: () => app.go('#/', { replace: true }) }, 'Skip for now'))
        )
      )
    );
    setTimeout(() => !this.gone && go.focus(), 50);
  }
}

// ---------------------------------------------------------------------------
export function openSettings(app) {
  const s = { ...app.settings };
  const sel = (key, options) =>
    h(
      'select',
      { class: 'input', onChange: (e) => (s[key] = typeof options[0][0] === 'number' ? Number(e.target.value) : e.target.value) },
      options.map(([v, label]) => h('option', { value: String(v), selected: String(s[key]) === String(v) }, label))
    );
  const check = (key, label) =>
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!s[key], onChange: (e) => (s[key] = e.target.checked) }), h('span', null, label));
  const name = h('input', { class: 'input', value: s.localName, onInput: (e) => (s.localName = e.target.value) });
  // Email alerts are kept by the alerts service (lib/alerts.js), so every browser you use
  // and the emails' own "stop" links agree: the switch shows once the service has answered.
  const email = { was: null, box: h('input', { type: 'checkbox' }) };
  const emailGap = h('span', { hidden: true });
  const emailRow = h('label', { class: 'check', hidden: true }, email.box, h('span', null, 'Email me when someone leaves a note on my videos'));
  alertsAvailable()
    .then((ok) => (ok ? alertsClient().me() : null))
    .then((st) => {
      if (!st) return;
      email.was = !!st.auto;
      email.box.checked = email.was;
      emailGap.hidden = emailRow.hidden = false;
    })
    .catch(() => {});
  dialog({
    title: 'Settings',
    width: 460,
    body: h(
      'div',
      { class: 'kv' },
      h('span', null, 'Frame rate fallback'),
      sel('fps', [[23.976, '23.976'], [24, '24'], [25, '25'], [29.97, '29.97'], [30, '30'], [50, '50'], [59.94, '59.94'], [60, '60']]),
      h('span', null, 'Time display'),
      sel('tcMode', [['tc', 'Timecode (HH:MM:SS:FF)'], ['frames', 'Frames'], ['std', 'Minutes and seconds']]),
      h('span', null, 'Check for comments'),
      sel('pollSeconds', [[10, 'Every 10 seconds'], [15, 'Every 15 seconds'], [30, 'Every 30 seconds'], [60, 'Every minute']]),
      h('span', null, 'Name on local notes'),
      name,
      h('span', null, ''),
      check('notify', 'Desktop alerts for new comments, approvals and versions'),
      emailGap,
      emailRow,
      h('span', null, ''),
      check('smooth', 'Smooth playback: copy videos (4K too) to this computer while they are open'),
      h('span', null, ''),
      check('dropFrame', 'Drop-frame timecode for 29.97 / 59.94'),
      WEB ? null : h('span', null, ''),
      WEB ? null : check('follow', 'Follow the Drive tab (side panel)'),
      h('span', null, ''),
      check('mediaOnly', 'Only show folders, video, images and audio')
    ),
    actions: [
      {
        label: 'Sign-in options',
        onClick: () => {
          app.go('#/setup');
        },
      },
      { label: 'Cancel' },
      {
        label: 'Save',
        kind: 'primary',
        onClick: async () => {
          // the website shows alerts once the browser allows them (asked on this click)
          if (WEB && s.notify && typeof Notification === 'function' && Notification.permission === 'default') {
            await Notification.requestPermission().catch(() => {});
          }
          if (email.was != null && email.box.checked !== email.was) {
            try {
              await alertsClient().setMe(email.box.checked);
            } catch (e) {
              toast(e.message, { kind: 'error' });
            }
          }
          await app.saveSettings(s);
          toast('Settings saved', { kind: 'ok' });
          app.route();
        },
      },
    ],
  });
}

export function openShortcuts() {
  const rows = [
    ['Space / K', 'Play or pause'],
    ['J / L', 'Rewind / play faster (press again to speed up)'],
    ['← / →', 'Back / forward one frame'],
    ['Shift + ← / →', 'Back / forward one second'],
    ['↑ / ↓', 'Previous / next comment'],
    ['I / O', 'Mark in / out for a range comment'],
    ['X', 'Clear in and out'],
    ['C or Enter', 'Write a comment at this frame'],
    ['D', 'Draw on the frame'],
    [`${MOD_KEY} + Z`, 'Undo the last drawing step (while drawing)'],
    ['G', 'Cycle guides (safe areas, Shorts UI, crops)'],
    ['M', 'Mute'],
    ['F', 'Full screen'],
    ['Home / End', 'First / last frame'],
    ['Esc', 'Stop drawing, leave the comment box'],
  ];
  dialog({
    title: 'Keyboard shortcuts',
    body: h('div', { class: 'keys' }, rows.map(([k, v]) => [h('kbd', null, k), h('span', null, v)])),
    actions: [{ label: 'Done', kind: 'primary' }],
  });
}

// Drive folder browser: folders, media cards with status / versions / comment
// counts, drag-and-drop upload (drop on a card = new version).
import { h, btn, icon, menu, toast, timeAgo, fmtDuration, fmtBytes, copyText, emptyState, skeletonRows, promptDialog, confirmDialog } from './ui.js';
import { kindOf } from '../lib/drive.js';
import { FOLDER_MIME, SHORTCUT_MIME, MEDIA_Q, STATUS, STATUS_KEY, statusOf } from '../lib/config.js';
import { openShare } from './share.js';
import { pickFromDrive, accessPanel, showWholeDrive, pickIfLinked, wholeOffered, LINK_PICK } from './picker.js';

// With "Show my whole Drive" allowed, the lists are all of Drive. Without it, ReviewDrop
// sees the Drive files people chose for it (Google's file picker) or uploaded with it,
// so every list is of those: "Your files" is all of them.
const VIRTUAL = {
  shared: { title: 'Shared with you', all: 'Shared with me', icon: 'folderShared' },
  starred: { title: 'Starred', icon: 'star' },
  recent: { title: 'Your files', all: 'Recent media', icon: 'clock' },
  drives: { title: 'Shared drives', icon: 'layers' },
};
const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

// Thumbnails go through the service worker (/thumb), which adds your Google
// sign-in: Drive only serves thumbnails of private files to a signed-in request.
export function thumbUrl(f, size = 480) {
  if (!f.thumbnailLink) return null;
  return `thumb?u=${encodeURIComponent(f.thumbnailLink.replace(/=s\d+(-[a-z]+)?$/i, `=s${size}`))}`;
}
export function targetOf(f) {
  if (f.mimeType === SHORTCUT_MIME && f.shortcutDetails) return { id: f.shortcutDetails.targetId, mimeType: f.shortcutDetails.targetMimeType };
  return { id: f.id, mimeType: f.mimeType };
}

export class FolderView {
  constructor(app, { id }) {
    this.app = app;
    this.id = id;
    this.el = h('div', { class: 'view' });
    this.items = [];
    this.nextPageToken = null;
    this.meta = null;
    this.query = '';
    this.unsub = app.uploads.on((it) => {
      if (it.status === 'done' && (it.parentId === this.folderId || (it.fileId && this.items.some((x) => targetOf(x).id === it.fileId)))) this.reload();
    });
  }
  destroy() {
    this.unsub?.();
    this.io?.disconnect();
  }
  // "Show my whole Drive" allowed (or taken back): this list changes, so load it again
  onDriveAccess() {
    if (this.builtAll !== this.app.driveAll) this.app.route();
  }
  get virtual() {
    const v = VIRTUAL[this.id];
    if (v) return { ...v, title: (this.app.driveAll && v.all) || v.title };
    return this.id.startsWith('search:') ? { title: `Search: “${this.id.slice(7)}”`, icon: 'search' } : null;
  }
  get folderId() {
    return this.meta?.id || (this.virtual ? null : this.id);
  }

  async mount() {
    const app = this.app;
    this.builtAll = !!app.driveAll;
    this.titleEl = h('h1', null, this.virtual?.title || (this.id === 'root' ? 'My Drive' : 'Loading…'));
    this.crumbsEl = h('div', { class: 'sub' });
    this.actionsEl = h('div', { style: { display: 'flex', gap: '2px' } });
    this.fileInput = h('input', { type: 'file', multiple: true, class: 'hidden', accept: app.settings.mediaOnly ? 'video/*,image/*,audio/*' : null });
    this.fileInput.addEventListener('change', () => {
      if (this.fileInput.files.length) app.uploads.add([...this.fileInput.files], { parentId: this.folderId });
      this.fileInput.value = '';
    });
    const filter = h('input', { class: 'input', type: 'search', placeholder: 'Filter this folder', 'aria-label': 'Filter this folder' });
    filter.addEventListener('input', () => {
      this.query = filter.value.trim().toLowerCase();
      this.renderList();
    });
    this.viewBtn = btn({ icon: app.settings.view === 'grid' ? 'list' : 'grid', kind: 'ghost', aria: 'Switch between grid and list', onClick: () => this.toggleView() });
    this.sortBtn = btn({ icon: 'settings', kind: 'ghost', aria: 'Sort and filter', onClick: () => this.sortMenu() });
    this.body = h('div', { class: 'scroll' }, skeletonRows(5));
    this.dropzone = h('div', { class: 'dropzone hidden' });

    this.el.append(
      h(
        'header',
        { class: 'topbar' },
        btn({ icon: 'back', kind: 'ghost', aria: 'Back', onClick: () => app.back() }),
        h('div', { class: 'title' }, this.titleEl, this.crumbsEl),
        this.actionsEl
      ),
      h('div', { class: 'toolbar' }, h('label', { class: 'search grow' }, icon('search', 15), filter), this.sortBtn, this.viewBtn),
      this.body,
      this.dropzone,
      this.fileInput
    );
    this.wireDrop();
    try {
      await this.loadMeta();
    } catch (e) {
      // a folder ReviewDrop wasn't given: the files in it you did choose still list
      // (with the whole Drive open, a missing folder really isn't there)
      if (this.builtAll || !(e?.status === 404 || /appNotAuthorizedToFile/i.test(e?.reason || ''))) throw e;
      this.noMeta = true;
    }
    // after the free trial your own folders wait for a license (shared ones stay free)
    if (app.lockedFile(this.meta)) return app.showWall(this.meta);
    this.renderActions();
    await this.reload();
  }

  isBusy() {
    return false;
  }

  async loadMeta() {
    if (this.virtual) {
      this.crumbsEl.replaceChildren(h('button', { class: 'crumb', onClick: () => this.app.go('#/') }, 'Home'));
      return;
    }
    try {
      this.meta = await this.app.drive.get(this.id, 'id,name,parents,driveId,webViewLink,owners(me),capabilities(canAddChildren,canShare,canEdit)');
      this.titleEl.textContent = this.meta.parents?.length || this.meta.driveId !== this.meta.id ? this.meta.name : this.meta.name;
      if (this.id === 'root') this.titleEl.textContent = 'My Drive';
      this.loadCrumbs();
    } catch (e) {
      this.titleEl.textContent = 'Folder';
      throw e;
    }
  }
  async loadCrumbs() {
    const chain = [];
    let cur = this.meta;
    const cache = this.app.cache.meta;
    for (let i = 0; i < 8 && cur?.parents?.length; i++) {
      const pid = cur.parents[0];
      let p = cache.get(pid);
      if (!p) {
        try {
          p = await this.app.drive.get(pid, 'id,name,parents,driveId');
          cache.set(pid, p);
        } catch {
          break;
        }
      }
      chain.unshift(p);
      cur = p;
    }
    const crumbs = [h('button', { class: 'crumb', onClick: () => this.app.go('#/') }, 'Home')];
    for (const p of chain) {
      crumbs.push(h('span', { class: 'crumb-sep' }, '/'));
      crumbs.push(h('button', { class: 'crumb', onClick: () => this.app.go(`#/f/${encodeURIComponent(p.id)}`) }, p.parents?.length ? p.name : p.driveId ? p.name : 'My Drive'));
    }
    this.path = chain.map((p) => (p.parents?.length ? p.name : p.driveId ? p.name : 'My Drive')).join(' / ');
    this.crumbsEl.replaceChildren(...crumbs);
  }

  // Google's file picker, opened on this folder (or anywhere, for the lists)
  async addFromDrive() {
    const inFolder = !this.virtual && this.id !== 'root';
    try {
      // (on the website, folders open in the picker but aren't picked: see LINK_PICK)
      const docs = await pickFromDrive(inFolder ? { parent: this.id, multi: true } : wholeOffered(this.app) ? { multi: true, folders: true } : LINK_PICK);
      if (!docs) return;
      if (!inFolder && docs.length === 1) return this.app.openTarget({ kind: docs[0].mimeType === FOLDER_MIME ? 'folder' : 'file', id: docs[0].id });
      toast(`${docs.length} ${docs.length === 1 ? 'file' : 'files'} added to ReviewDrop`, { kind: 'ok' });
      this.reload();
    } catch (e) {
      toast(e.message, { kind: 'error' });
    }
  }

  renderActions() {
    const app = this.app;
    const a = this.actionsEl;
    a.replaceChildren();
    if (this.id !== 'drives' && !this.builtAll) a.append(btn({ icon: 'drive', kind: 'ghost', aria: 'Choose files from Google Drive', onClick: () => this.addFromDrive() }));
    const canUpload = !!this.meta?.capabilities?.canAddChildren;
    if (canUpload) a.append(btn({ icon: 'upload', kind: 'ghost', aria: 'Upload files here', onClick: () => this.fileInput.click() }));
    if (this.meta) {
      const pinned = app.isProject(this.meta.id);
      a.append(
        btn({
          icon: pinned ? 'starOn' : 'star',
          kind: 'ghost',
          aria: pinned ? 'Remove from projects' : 'Pin as a project',
          pressed: null,
          cls: pinned ? 'is-on' : '',
          onClick: () => this.togglePin(),
        })
      );
    }
    const more = btn({ icon: 'more', kind: 'ghost', aria: 'More' });
    more.addEventListener('click', () =>
      menu(more, [
        canUpload ? { label: 'Upload files…', icon: 'upload', onClick: () => this.fileInput.click() } : null,
        canUpload ? { label: 'New folder…', icon: 'folder', onClick: () => this.newFolder() } : null,
        this.meta?.capabilities?.canShare ? { label: 'Share folder…', icon: 'share', onClick: () => openShare(app, { ...this.meta, mimeType: FOLDER_MIME }) } : null,
        this.meta?.webViewLink ? { label: 'Open in Google Drive', icon: 'external', onClick: () => chrome.tabs.create({ url: this.meta.webViewLink }) } : null,
        this.meta?.webViewLink ? { label: 'Copy folder link', icon: 'link', onClick: () => copyText(this.meta.webViewLink, 'Link copied') } : null,
        app.mode === 'panel' ? { label: 'Open in a tab', icon: 'tab', onClick: () => app.openInTab(location.hash) } : null,
        { label: 'Refresh', icon: 'refresh', onClick: () => this.reload() },
      ])
    );
    a.append(more);
    const star = a.querySelector('.is-on');
    if (star) star.style.color = 'var(--gold)';
  }

  async togglePin() {
    const app = this.app;
    if (app.isProject(this.meta.id)) {
      await app.setProjects(app.projects.filter((p) => p.id !== this.meta.id));
      toast('Removed from projects');
    } else {
      await app.setProjects([...app.projects, { id: this.meta.id, name: this.id === 'root' ? 'My Drive' : this.meta.name, path: this.path || '' }]);
      toast('Pinned to projects', { kind: 'ok' });
    }
    this.renderActions();
  }

  async newFolder() {
    const name = await promptDialog({ title: 'New folder', label: 'Folder name', confirm: 'Create' });
    if (!name) return;
    try {
      await this.app.drive.createFolder(name, this.folderId);
      toast(`Created “${name}”`, { kind: 'ok' });
      this.reload();
    } catch (e) {
      this.app.handleError(e);
    }
  }

  listQuery() {
    const s = this.app.settings;
    const filter = s.mediaOnly ? ` and (${MEDIA_Q} or mimeType = '${FOLDER_MIME}' or mimeType = '${SHORTCUT_MIME}')` : '';
    const orderBy = s.sort === 'modified' ? 'folder,modifiedTime desc' : 'folder,name_natural';
    if (this.id === 'shared') return { q: `sharedWithMe = true and trashed = false${filter}`, orderBy: 'sharedWithMeTime desc' };
    if (this.id === 'starred') return { q: `starred = true and trashed = false${filter}`, orderBy };
    if (this.id === 'recent') return { q: `trashed = false and ${MEDIA_Q}`, orderBy: 'modifiedTime desc', pageSize: 60 };
    if (this.id.startsWith('search:')) return { q: `name contains '${esc(this.id.slice(7))}' and trashed = false${filter}`, orderBy: 'modifiedTime desc' };
    const fid = this.meta?.id || this.id;
    const q = { q: `'${esc(fid)}' in parents and trashed = false${filter}`, orderBy };
    if (this.meta?.driveId) q.driveId = this.meta.driveId;
    return q;
  }

  async reload() {
    this.items = [];
    this.nextPageToken = null;
    try {
      if (this.id === 'drives') {
        const r = await this.app.drive.drives();
        this.items = (r.drives || []).map((d) => ({ id: d.id, name: d.name, mimeType: FOLDER_MIME, isDrive: true }));
      } else {
        const r = await this.app.drive.list(this.listQuery());
        this.items = r.files || [];
        this.nextPageToken = r.nextPageToken || null;
      }
      this.renderList();
    } catch (e) {
      this.body.replaceChildren(
        emptyState({ icon: 'warn', title: 'Could not open this folder', text: e.message, action: e.auth ? null : { label: 'Try again', icon: 'refresh', onClick: () => this.reload() } })
      );
      if (e.auth) this.app.showReconnect(e.message);
    }
  }
  async loadMore() {
    if (!this.nextPageToken) return;
    const r = await this.app.drive.list({ ...this.listQuery(), pageToken: this.nextPageToken });
    this.items.push(...(r.files || []));
    this.nextPageToken = r.nextPageToken || null;
    this.renderList();
  }

  toggleView() {
    const v = this.app.settings.view === 'grid' ? 'list' : 'grid';
    this.app.saveSettings({ view: v });
    this.viewBtn.replaceChildren(icon(v === 'grid' ? 'list' : 'grid'));
    this.renderList();
  }
  sortMenu() {
    const s = this.app.settings;
    menu(this.sortBtn, [
      { heading: 'Sort' },
      { label: 'Name', checked: s.sort !== 'modified', onClick: () => this.app.saveSettings({ sort: 'name' }).then(() => this.reload()) },
      { label: 'Last modified', checked: s.sort === 'modified', onClick: () => this.app.saveSettings({ sort: 'modified' }).then(() => this.reload()) },
      { sep: true },
      { label: 'Only media and folders', checked: !!s.mediaOnly, onClick: () => this.app.saveSettings({ mediaOnly: !s.mediaOnly }).then(() => this.reload()) },
    ]);
  }

  renderList() {
    this.io?.disconnect();
    const q = this.query;
    const items = q ? this.items.filter((f) => f.name.toLowerCase().includes(q)) : this.items;
    const folders = items.filter((f) => targetOf(f).mimeType === FOLDER_MIME);
    const media = items.filter((f) => ['video', 'image', 'audio'].includes(kindOf(targetOf(f).mimeType)));
    const other = items.filter((f) => !folders.includes(f) && !media.includes(f));
    const out = [];
    if (!items.length) {
      const canUpload = !!this.meta?.capabilities?.canAddChildren;
      const realFolder = !this.virtual && this.id !== 'root';
      // the way to see everything: the folder or list redraws once it's allowed. On the
      // website, until Google has approved that, choosing in Google's picker (picker.js)
      const offer = wholeOffered(this.app);
      const whole = offer
        ? { label: 'Show my whole Drive', icon: 'drive', onClick: () => showWholeDrive(this.app, { go: null }) }
        : { label: 'Choose from Google Drive', icon: 'drive', onClick: () => this.addFromDrive() };
      if (q) out.push(emptyState({ icon: 'search', title: 'Nothing matches', text: `No file name here contains “${q}”.` }));
      else if (this.builtAll)
        out.push(
          emptyState(
            canUpload
              ? { icon: 'upload', title: 'This folder is empty', text: 'Drop videos here or upload them to start a review.', action: { label: 'Upload files', icon: 'upload', onClick: () => this.fileInput.click() } }
              : { icon: 'folder', title: 'Nothing here', text: 'No folders or media in this place.', action: { label: 'Go home', icon: 'home', onClick: () => this.app.go('#/') } }
          )
        );
      // a folder with nothing chosen from it yet: Google's picker, opened on it
      else if (realFolder && (this.noMeta || !canUpload)) {
        const panel = accessPanel(this.app, { id: this.id, kind: 'folder', onPicked: () => this.reload() });
        out.push(panel);
        // came from a review link just now: the picker opens on the folder by itself
        pickIfLinked(this.id, panel);
      }
      else if (this.id.startsWith('search:')) out.push(emptyState({ icon: 'search', title: 'Nothing found', text: `ReviewDrop searches the files you’ve chosen for it or uploaded with it. ${offer ? 'Show your whole Drive to search all of it.' : 'Choose more in Google Drive to find them here.'}`, action: whole }));
      else if (canUpload) out.push(emptyState({ icon: 'upload', title: realFolder ? 'Nothing chosen from this folder yet' : 'Nothing here yet', text: `Drop videos here to upload them for review, or ${offer ? 'show your whole Drive to see everything already in it.' : 'choose the ones already in it from Google Drive.'}`, action: whole }));
      else out.push(emptyState({ icon: 'drive', title: 'Nothing here yet', text: offer ? 'ReviewDrop shows the Drive files you choose for it. Show your whole Drive to see every folder and video here, or pick files with the Drive button above.' : 'ReviewDrop shows the Drive files you choose for it. Choose them in Google Drive and they show up here.', action: whole }));
    }
    if (folders.length) {
      out.push(
        h(
          'div',
          { class: 'section', style: { paddingBottom: media.length ? '0' : '12px' } },
          h(
            'div',
            { class: 'rows' },
            folders.map((f) => {
              const t = targetOf(f);
              return h(
                'button',
                { type: 'button', class: 'row', dataset: { folderId: t.id }, onClick: () => this.app.go(`#/f/${encodeURIComponent(t.id)}`) },
                h('span', { class: 'row-ic' }, icon(f.isDrive ? 'layers' : 'folder', 15)),
                h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, f.name), f.modifiedTime ? h('div', { class: 'row-sub' }, `Modified ${timeAgo(f.modifiedTime)}`) : null),
                h('span', { class: 'row-end' }, icon('chevronRight', 14))
              );
            })
          )
        )
      );
    }
    if (media.length) {
      const grid = this.app.settings.view !== 'list';
      out.push(grid ? h('div', { class: 'grid' }, media.map((f) => this.card(f))) : h('div', { class: 'section list' }, h('div', { class: 'rows' }, media.map((f) => this.listRow(f)))));
    }
    if (other.length) {
      out.push(
        h(
          'div',
          { class: 'section' },
          h('div', { class: 'section-head' }, h('h2', null, 'Other files')),
          h(
            'div',
            { class: 'rows' },
            other.map((f) =>
              h(
                'button',
                { type: 'button', class: 'row', onClick: () => f.webViewLink && chrome.tabs.create({ url: f.webViewLink }) },
                h('span', { class: 'row-ic' }, icon('file', 15)),
                h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, f.name), h('div', { class: 'row-sub' }, 'Opens in Google Drive')),
                h('span', { class: 'row-end' }, icon('external', 13))
              )
            )
          )
        )
      );
    }
    if (this.nextPageToken) out.push(h('div', { class: 'loadmore' }, btn({ label: 'Load more', onClick: () => this.loadMore().catch((e) => this.app.handleError(e)) })));
    this.body.replaceChildren(...out);
    this.observeCounts();
  }

  statusBits(f) {
    const st = statusOf(f.properties?.[STATUS_KEY]);
    return st.id === 'none' ? null : h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } }, h('span', { class: 'dot', style: { background: st.color } }), st.label);
  }

  card(f) {
    const t = targetOf(f);
    const kind = kindOf(t.mimeType);
    const src = thumbUrl(f);
    const thumb = h('div', { class: 'thumb' }, icon(kind === 'image' ? 'image' : kind === 'audio' ? 'audio' : 'video', 26));
    if (src) {
      const img = h('img', { src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.onerror = () => img.remove();
      thumb.append(img);
    }
    const dur = f.videoMediaMetadata?.durationMillis;
    if (dur) thumb.append(h('span', { class: 'badge br' }, fmtDuration(dur)));
    const counts = h('span', { class: 'cnt' });
    const ver = h('span', { class: 'badge tl solid hidden' });
    thumb.append(ver);
    const more = btn({ icon: 'more', kind: 'sm', cls: 'more', aria: 'More actions' });
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      this.itemMenu(more, f);
    });
    const card = h(
      'div',
      {
        class: 'card',
        role: 'button',
        tabindex: '0',
        dataset: { fileId: t.id, name: f.name },
        onClick: () => this.open(f),
        onKeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), this.open(f)),
      },
      thumb,
      more,
      h(
        'div',
        { class: 'card-body' },
        h('div', { class: 'card-name', title: f.name }, f.name),
        h('div', { class: 'card-meta' }, this.statusBits(f) || h('span', null, timeAgo(f.modifiedTime)), counts)
      )
    );
    card._refs = { f, counts, ver };
    return card;
  }
  listRow(f) {
    const t = targetOf(f);
    const kind = kindOf(t.mimeType);
    const src = thumbUrl(f, 160);
    const th = h('span', { class: 'thumb-sm' }, icon(kind === 'image' ? 'image' : kind === 'audio' ? 'audio' : 'video', 16));
    if (src) {
      const img = h('img', { src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.onerror = () => img.remove();
      th.append(img);
    }
    const counts = h('span', { class: 'cnt' });
    const ver = h('span', { class: 'badge tl solid hidden', style: { position: 'static' } });
    const more = btn({ icon: 'more', kind: 'ghost sm', aria: 'More actions' });
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      this.itemMenu(more, f);
    });
    const meta = [this.statusBits(f), h('span', null, f.videoMediaMetadata?.durationMillis ? fmtDuration(f.videoMediaMetadata.durationMillis) : f.size ? fmtBytes(f.size) : ''), counts];
    const row = h(
      'div',
      { class: 'row card', role: 'button', tabindex: '0', dataset: { fileId: t.id, name: f.name }, onClick: () => this.open(f), onKeydown: (e) => e.key === 'Enter' && this.open(f), style: { borderRadius: 0, boxShadow: 'none' } },
      th,
      h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, f.name), h('div', { class: 'row-sub card-meta', style: { marginTop: 0 } }, meta)),
      ver,
      more
    );
    row._refs = { f, counts, ver };
    return row;
  }

  open(f) {
    this.app.go(`#/r/${encodeURIComponent(targetOf(f).id)}`);
  }

  itemMenu(anchor, f) {
    const app = this.app;
    const t = targetOf(f);
    const canEdit = f.capabilities?.canEdit;
    const status = f.properties?.[STATUS_KEY] || 'none';
    menu(anchor, [
      { label: 'Open', icon: 'play', onClick: () => this.open(f) },
      app.mode === 'panel' ? { label: 'Open in a tab', icon: 'tab', onClick: () => app.openInTab(`#/r/${encodeURIComponent(t.id)}`) } : null,
      f.webViewLink ? { label: 'Open in Google Drive', icon: 'external', onClick: () => chrome.tabs.create({ url: f.webViewLink }) } : null,
      f.webViewLink ? { label: 'Copy Drive link', icon: 'link', onClick: () => copyText(f.webViewLink, 'Link copied') } : null,
      canEdit ? { label: 'Upload new version…', icon: 'layers', onClick: () => this.pickVersion(f) } : null,
      f.capabilities?.canShare ? { label: 'Share for review…', icon: 'share', onClick: () => openShare(app, f) } : null,
      canEdit ? { sep: true } : null,
      canEdit ? { heading: 'Status' } : null,
      ...(canEdit ? STATUS.map((s) => ({ label: s.label, swatch: s.color, checked: s.id === status ? true : undefined, onClick: () => this.setStatus(f, s.id) })) : []),
    ]);
  }

  async setStatus(f, id) {
    try {
      const props = { [STATUS_KEY]: id === 'none' ? null : id };
      const res = await this.app.drive.update(targetOf(f).id, { properties: props }, 'id,properties');
      f.properties = res.properties || {};
      this.renderList();
      toast(`Status: ${statusOf(id).label}`, { kind: 'ok' });
    } catch (e) {
      this.app.handleError(e);
    }
  }

  pickVersion(f) {
    const input = h('input', { type: 'file', accept: 'video/*,image/*,audio/*' });
    input.addEventListener('change', () => {
      if (input.files[0]) this.app.uploads.add([input.files[0]], { fileId: targetOf(f).id, targetName: f.name });
    });
    input.click();
  }

  // Lazy comment counts + version badges for cards on screen.
  observeCounts() {
    const cards = [...this.body.querySelectorAll('[data-file-id]')].filter((c) => c._refs);
    if (!cards.length) return;
    const queue = [];
    let running = 0;
    const pump = () => {
      while (running < 3 && queue.length) {
        const card = queue.shift();
        running++;
        this.fillCounts(card).finally(() => {
          running--;
          pump();
        });
      }
    };
    this.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          this.io.unobserve(e.target);
          queue.push(e.target);
        }
        pump();
      },
      { root: this.body, rootMargin: '200px' }
    );
    cards.forEach((c) => this.io.observe(c));
  }
  async fillCounts(card) {
    const { f, counts, ver } = card._refs;
    const id = targetOf(f).id;
    const key = `${id}:${f.modifiedTime}`;
    const cache = this.app.cache.counts;
    let info = cache.get(key);
    if (!info) {
      info = {};
      try {
        info.c = await this.app.drive.commentCount(id);
      } catch {}
      if (f.capabilities?.canEdit && f.headRevisionId) {
        try {
          info.v = (await this.app.drive.revisions(id)).length;
        } catch {}
      }
      cache.set(key, info);
    }
    if (info.c && info.c.total) {
      counts.replaceChildren(h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '3px' }, title: `${info.c.open} open, ${info.c.total} total` }, icon('reply', 12), h('span', { class: 'tnum' }, String(info.c.open || info.c.total))));
    }
    if (info.v > 1) {
      ver.textContent = `V${info.v}`;
      ver.classList.remove('hidden');
    }
  }

  // Drag and drop ------------------------------------------------------------
  wireDrop() {
    let depth = 0;
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    const clearTarget = () => {
      this.dropCard?.classList.remove('drop');
      this.dropCard = null;
    };
    this.el.addEventListener('dragenter', (e) => {
      if (!hasFiles(e) || !this.meta?.capabilities?.canAddChildren) return;
      depth++;
      this.dropzone.classList.remove('hidden');
    });
    this.el.addEventListener('dragleave', () => {
      if (--depth <= 0) {
        depth = 0;
        this.dropzone.classList.add('hidden');
        clearTarget();
      }
    });
    this.el.addEventListener('dragover', (e) => {
      if (!hasFiles(e) || !this.meta?.capabilities?.canAddChildren) return;
      e.preventDefault();
      const card = e.target.closest?.('[data-file-id]');
      const canVersion = card && card._refs?.f?.capabilities?.canEdit;
      if (card !== this.dropCard) {
        clearTarget();
        if (canVersion) {
          this.dropCard = card;
          card.classList.add('drop');
        }
      }
      this.dropzone.textContent = this.dropCard
        ? `Drop on “${this.dropCard.dataset.name}” to add a new version`
        : `Drop to upload to “${this.titleEl.textContent}”`;
    });
    this.el.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      this.dropzone.classList.add('hidden');
      const files = [...e.dataTransfer.files];
      const card = this.dropCard;
      clearTarget();
      if (!files.length) return;
      if (card && files.length === 1) {
        const ok = await confirmDialog({
          title: 'Upload as a new version?',
          message: `“${files[0].name}” becomes the newest version of “${card.dataset.name}”. Older versions and their comments stay available.`,
          confirm: 'Add version',
          danger: false,
        });
        if (ok) this.app.uploads.add(files, { fileId: card.dataset.fileId, targetName: card.dataset.name });
        return;
      }
      this.app.uploads.add(files, { parentId: this.folderId });
    });
  }
}

// Google's file picker, on the web: it opens right in the page (the add-on needs a window
// of the site for it). ReviewDrop signs in with `drive.file`, so these are the Drive files
// it may open: the ones chosen here. What was picked goes to the page as
// {type:'picked', nonce, docs}, the same message the add-on's pages hear (app/picker.js).
// With the test endpoints set (the tests' fake Drive), a plain list stands in for Google's.
import { dispatch } from './shim.js';
import { getToken } from '../lib/auth.js';
import { endpoints, PICKER } from '../lib/config.js';
import { h, btn, dialog, toast } from '../app/ui.js';

const PICK_ID = /^[\w-]{10,200}$/;
const FOLDER = 'application/vnd.google-apps.folder';

export async function openPicker(opts = {}) {
  const o = {
    fileIds: (Array.isArray(opts.fileIds) ? opts.fileIds : []).map(String).filter((x) => PICK_ID.test(x)).slice(0, 50),
    parent: PICK_ID.test(String(opts.parent || '')) ? String(opts.parent) : null,
    multi: !!opts.multi,
    folders: !!opts.folders,
    title: String(opts.title || '').slice(0, 80),
  };
  const ep = await endpoints();
  let token;
  try {
    token = (await getToken({ interactive: false })).access_token;
  } catch {
    throw new Error('Google needs you to sign in again before you choose files. Press Sign in at the top, then try again.');
  }
  const nonce = crypto.randomUUID();
  let sent = false;
  // after the page has its answer from pick:open and listens (app/picker.js)
  const done = (docs) => {
    if (sent) return;
    sent = true;
    setTimeout(() => dispatch({ type: 'picked', nonce, docs: Array.isArray(docs) && docs.length ? docs : null }), 0);
  };
  const show = ep.dev ? testPicker : googlePicker;
  show({ token, ep, o, done }).catch((e) => {
    toast(e?.message || 'Google’s file picker didn’t open. Try again.', { kind: 'error' });
    done(null);
  });
  return nonce;
}

let api = null;
function loadPickerApi() {
  if (!api) {
    api = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://apis.google.com/js/api.js';
      s.async = true;
      s.onload = () => window.gapi.load('picker', { callback: resolve, onerror: reject, timeout: 20000, ontimeout: reject });
      s.onerror = reject;
      document.head.append(s);
    }).catch(() => {
      api = null;
      throw new Error('Google’s file picker didn’t load. Check the connection and try again. In Brave, turn Shields down for this site, then try again.');
    });
  }
  return api;
}

async function googlePicker({ token, o, done }) {
  await loadPickerApi();
  const P = window.google.picker;
  const docs = () => new P.DocsView(P.ViewId.DOCS);
  const label = (v, text) => (typeof v.setLabel === 'function' ? v.setLabel(text) : v);
  const views = [];
  if (o.fileIds.length) {
    const v = docs().setIncludeFolders(true).setSelectFolderEnabled(true);
    if (typeof v.setFileIds === 'function') v.setFileIds(o.fileIds.join(','));
    views.push(v);
  } else if (o.parent) {
    views.push(docs().setParent(o.parent).setIncludeFolders(true).setSelectFolderEnabled(o.folders));
  } else {
    views.push(label(docs().setIncludeFolders(true).setSelectFolderEnabled(o.folders), 'My Drive'));
    views.push(label(docs().setOwnedByMe(false), 'Shared with me'));
    views.push(label(docs().setStarred(true), 'Starred'));
    views.push(label(docs().setEnableDrives(true).setIncludeFolders(true).setSelectFolderEnabled(o.folders), 'Shared drives'));
  }
  const title = o.title || (o.fileIds.length ? 'Open this file in ReviewDrop' : o.parent ? 'Choose files from this folder' : 'Choose files for ReviewDrop');
  let b = new P.PickerBuilder()
    .setOAuthToken(token)
    .setDeveloperKey(PICKER.apiKey)
    .setAppId(PICKER.appId)
    .setOrigin(location.origin)
    .setTitle(title)
    .enableFeature(P.Feature.SUPPORT_DRIVES)
    .setSize(Math.max(320, Math.min(1051, innerWidth - 24)), Math.max(320, Math.min(650, innerHeight - 24)))
    .setCallback((data) => {
      const action = data[P.Response.ACTION];
      if (action === P.Action.PICKED) {
        const list = (data[P.Response.DOCUMENTS] || [])
          .map((d) => ({ id: String(d[P.Document.ID] || ''), name: String(d[P.Document.NAME] || '').slice(0, 300), mimeType: String(d[P.Document.MIME_TYPE] || '').slice(0, 120) }))
          .filter((d) => PICK_ID.test(d.id));
        done(list);
      } else if (action === P.Action.CANCEL) {
        done(null);
      } else if (P.Action.ERROR && action === P.Action.ERROR) {
        toast('Google’s file picker ran into a problem. Try again.', { kind: 'error' });
        done(null);
      }
    });
  for (const v of views) b = b.addView(v);
  if (o.multi) b = b.enableFeature(P.Feature.MULTISELECT_ENABLED);
  if (views.length === 1) b = b.enableFeature(P.Feature.NAV_HIDDEN);
  b.build().setVisible(true);
}

// The tests' stand-in: the files the fake Drive offers, Select / Cancel.
async function testPicker({ token, ep, o, done }) {
  const qs = new URLSearchParams();
  if (o.fileIds.length) qs.set('ids', o.fileIds.join(','));
  if (o.parent) qs.set('parent', o.parent);
  const r = await fetch(`${ep.api}/__test/pickable?${qs}`, { headers: { Authorization: `Bearer ${token}` } });
  let files = (await r.json()).files || [];
  if (!o.folders) files = files.filter((f) => f.mimeType !== FOLDER || o.fileIds.length);
  const kind = o.multi ? 'checkbox' : 'radio';
  const list = h(
    'ul',
    { class: 'pick-list' },
    files.map((f) => h('li', null, h('label', { class: 'check' }, h('input', { type: kind, name: 'pick', value: f.id, 'data-name': f.name, 'data-mime': f.mimeType }), h('span', null, f.name))))
  );
  const select = btn({
    label: 'Select',
    kind: 'primary',
    onClick: async () => {
      const chosen = [...list.querySelectorAll('input:checked')].map((i) => ({ id: i.value, name: i.dataset.name, mimeType: i.dataset.mime }));
      if (!chosen.length) return;
      await fetch(`${ep.api}/__test/grant`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: chosen.map((c) => c.id) }) });
      done(chosen);
      d.close(true);
    },
  });
  select.id = 'pick-select';
  const cancel = btn({ label: 'Cancel', kind: 'ghost', onClick: () => d.close(null) });
  cancel.id = 'pick-cancel';
  const d = dialog({
    title: o.title || 'Choose files (test picker)',
    width: 460,
    cls: 'test-picker',
    body: h('div', null, files.length ? list : h('p', null, 'Nothing to choose here.'), h('div', { class: 'dialog-actions' }, cancel, select)),
    onClose: () => done(null),
  });
}

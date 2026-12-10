// Google's file picker: how people give ReviewDrop the Drive files it may open.
//
// ReviewDrop signs in with `drive.file`: the files people choose for it (or upload with
// it). Choosing happens in Google's own picker, which runs on a page of the ReviewDrop
// site (store/site/pick/) in a small window, because Google's picker script can't run
// inside an extension page. The service worker opens that window and hands the page
// what the picker needs; the page sends back what was picked (sw.js). People who want
// everything at once allow their whole Drive instead (showWholeDrive).
import { h, btn, icon, toast, confirmDialog } from './ui.js';
import { forgetToken } from '../lib/drive.js';
import { wholeDriveApproved } from '../lib/license.js';
import { WEB } from '../lib/platform.js';

// On the website "Show my whole Drive" is offered only once Google has approved ReviewDrop
// for whole-Drive access: until then Google answers it with its "hasn't verified this app"
// screen. People link their Drive by choosing files in Google's picker instead, which
// Google doesn't warn about (the add-on keeps offering it, with the warning explained).
export const wholeOffered = (app) => !WEB || !!app?.lic?.pricing?.wholeDriveApproved;

// "Link your Google Drive" / "Add from Google Drive": several files at once; folders open
// in the picker but aren't picked themselves (a picked folder gives ReviewDrop none of the
// files in it).
export const LINK_PICK = { multi: true, folders: false, title: 'Choose videos to review' };

// "Show my whole Drive": the extra Google permission (connectWholeDrive in lib/auth.js),
// after which every list shows all of Drive. Until Google has approved ReviewDrop for it,
// Google warns first that it hasn't verified ReviewDrop, so this says what to press before
// Google's window opens. Once approved, Google's window opens straight away.
// go: where to go after (null: stay). Resolves true once the whole Drive is open.
export async function showWholeDrive(app, { go = '#/f/root' } = {}) {
  if (!(await wholeDriveApproved())) {
    const ok = await confirmDialog({
      title: 'Show your whole Drive',
      message:
        'ReviewDrop will list every folder and video in your Drive. Google first says it “hasn’t verified this app”, because it hasn’t reviewed ReviewDrop for whole-Drive access yet. Press Advanced, then Go to ReviewDrop, tick the Drive box and press Continue.',
      confirm: 'Continue to Google',
      danger: false,
    });
    if (!ok) return false;
  }
  const r = await chrome.runtime.sendMessage({ type: 'auth:drive-all' });
  if (!r?.ok) {
    if (r?.code !== 'cancelled') toast(r?.error || 'Google’s window didn’t open. Try again.', { kind: 'error' });
    return false;
  }
  // the token this page holds was made for the chosen files only: get the new one
  forgetToken();
  app.account = r.account;
  app.driveAll = true;
  toast('Your whole Drive is here now', { kind: 'ok' });
  if (go) app.go(go);
  return true;
}

// opts: { fileIds: [id], parent: folderId, multi: bool, folders: bool, title }
// Resolves to [{ id, name, mimeType }], or null when the picker was closed.
export async function pickFromDrive(opts = {}) {
  const r = await chrome.runtime.sendMessage({ type: 'pick:open', opts });
  if (!r?.ok) throw new Error(r?.error || 'Google’s file picker didn’t open. Try again.');
  return new Promise((resolve) => {
    const on = (msg) => {
      if (msg?.type !== 'picked' || msg.nonce !== r.nonce) return;
      chrome.runtime.onMessage.removeListener(on);
      resolve(Array.isArray(msg.docs) && msg.docs.length ? msg.docs : null);
    };
    chrome.runtime.onMessage.addListener(on);
  });
}

const FOLDER = 'application/vnd.google-apps.folder';

// Pick, then open what was picked: one file opens for review, one folder opens, several
// go to "Your files".
export async function chooseAndOpen(app, opts = {}) {
  let docs;
  try {
    docs = await pickFromDrive({ multi: true, folders: true, ...opts });
  } catch (e) {
    return toast(e.message, { kind: 'error' });
  }
  if (!docs) return;
  if (docs.length === 1) return app.openTarget({ kind: docs[0].mimeType === FOLDER ? 'folder' : 'file', id: docs[0].id });
  toast(`${docs.length} files added to ReviewDrop`, { kind: 'ok' });
  app.go('#/f/recent');
}

// A review link the visitor just clicked: sw.js keeps its file or folder as `linkOpen`.
// The screen that shows the access panel for it opens Google's picker on it right away,
// once, so all that is left is Select. Only the panel still on screen takes it (a screen
// that draws twice while loading must not open two pickers).
const LINK_FRESH = 5 * 60_000; // signing in first can take a while
let linkTaken = '';
export async function pickIfLinked(id, panel) {
  const { linkOpen } = await chrome.storage.session.get('linkOpen').catch(() => ({}));
  if (!linkOpen || linkOpen.id !== id || Date.now() - linkOpen.at > LINK_FRESH) return false;
  const key = `${id}@${linkOpen.at}`;
  if (linkTaken === key || !panel?.isConnected) return false;
  linkTaken = key;
  chrome.storage.session.remove('linkOpen').catch(() => {});
  panel.start();
  return true;
}

// Shown in place of a file or folder ReviewDrop hasn't been given yet (a review link, an
// alert, the Drive tab): one button opens the picker on exactly that item.
// kind: 'file' | 'folder'. onPicked(docs) runs after a pick. panel.start() presses it.
export function accessPanel(app, { id, kind = 'file', name = '', onPicked }) {
  const folder = kind === 'folder';
  const err = h('p', { class: 'inline-error hidden', role: 'alert' });
  const go = btn({
    label: folder ? 'Choose files in Google Drive' : 'Open it from Google Drive',
    icon: 'drive',
    kind: 'primary',
    onClick: async () => {
      err.classList.add('hidden');
      go.disabled = true;
      try {
        const docs = await pickFromDrive(folder ? { parent: id, multi: true, folders: false } : { fileIds: [id], multi: false, folders: true });
        if (docs) await onPicked?.(docs);
      } catch (e) {
        err.replaceChildren(icon('warn', 13), h('span', null, e.message));
        err.classList.remove('hidden');
      } finally {
        go.disabled = false;
      }
    },
  });
  const who = app.account?.email;
  // or open everything at once: the screen showing this panel opens the item then
  // (its onDriveAccess)
  const whole = wholeOffered(app) ? h('button', { type: 'button', class: 'linkbtn access-alt', onClick: () => showWholeDrive(app, { go: null }) }, 'Or show your whole Drive') : null;
  const el = h(
    'div',
    { class: 'access' },
    h('span', { class: 'access-ic', 'aria-hidden': 'true' }, icon(folder ? 'folderShared' : 'drive', 22)),
    h('h2', null, folder ? 'Choose what to review from this folder' : name ? `Open “${name}” in ReviewDrop` : 'Open this file in ReviewDrop'),
    h(
      'p',
      null,
      folder
        ? 'ReviewDrop sees only the Drive files you choose for it. Pick the videos in this folder you want to review: Google’s file picker opens on it.'
        : 'Google asks once for each file: press Select in Google’s window and it opens here. Next time it opens straight away.'
    ),
    go,
    whole,
    err,
    h('p', { class: 'access-fine' }, `Not in Google’s window? It isn’t shared with ${who || 'this Google account'} yet: ask the person who sent it to share it with that address.`)
  );
  el.start = () => go.click();
  return el;
}

// The background, on the web. In the add-on a service worker answers the pages' messages
// (sign-in, tokens, the file picker, the list of files to watch); here the same answers
// come from this module, inside each ReviewDrop tab, using the same lib/ code. One tab at
// a time (a lock) runs the minute-by-minute check for new comments, approvals and
// versions; the others see its results through storage, as the add-on's pages do.
import { setBackground, APP_BASE } from './shim.js';
import { getToken, signIn, signOut, authState, connectWholeDrive, AuthError } from '../lib/auth.js';
import { endpoints } from '../lib/config.js';
import { liveToken, liveSignOut, recordSignIn } from '../lib/fbauth.js';
import { checkAll, addWatch, removeWatch, markSeen, markRead, resetWatch, updateBadge } from '../lib/watch.js';
import { refreshPricing, recheckLicense } from '../lib/license.js';
import { openPicker } from './picker.js';

async function run(msg) {
  switch (msg?.type) {
    case 'auth:token': {
      const token = await getToken({ interactive: !!msg.interactive, force: !!msg.force });
      return { token: { access_token: token.access_token, expires_at: token.expires_at } };
    }
    case 'auth:state':
      return { state: await authState() };
    case 'auth:signin': {
      const { account: before } = await chrome.storage.local.get('account');
      const r = await signIn({ switchAccount: !!msg.switchAccount });
      if (before?.email && before.email !== r.account.email) await resetWatch();
      checkAll({ force: true }).catch(() => {});
      recordSignIn().catch(() => {}); // the sign-in goes on the project's user list
      return r;
    }
    case 'auth:drive-all': {
      const { account: before } = await chrome.storage.local.get('account');
      const r = await connectWholeDrive();
      if (before?.email && before.email !== r.account.email) await resetWatch();
      checkAll({ force: true }).catch(() => {});
      return { account: r.account };
    }
    case 'auth:signout':
      await liveSignOut();
      await signOut();
      await updateBadge();
      return {};
    case 'live:token':
      return { token: await liveToken({ force: !!msg.force }) };
    case 'pick:open':
      return { nonce: await openPicker(msg.opts || {}) };
    case 'watch:add':
      await addWatch({ file: msg.file, role: msg.role, sent: msg.sent || [], sharedBy: msg.sharedBy || null });
      return {};
    case 'watch:remove':
      await removeWatch(msg.fileId);
      return {};
    case 'watch:seen':
      await markSeen(msg.fileId);
      return {};
    case 'activity:read':
      await markRead({ ids: msg.ids, all: !!msg.all, clear: !!msg.clear });
      return {};
    case 'watch:check':
      return { result: await checkAll({ force: !!msg.force }) };
    case 'tab:open':
      // the add-on's wide tab (app.html) is this site's app page
      window.open(new URL(String(msg.path || '').replace(/^app\.html/, ''), APP_BASE).href, '_blank', 'noopener');
      return {};
    case 'ping':
    case 'panel:open':
      return {};
    case 'stream:log': // test builds only (fake Drive endpoints set)
      return { log: (await endpoints()).dev ? await streamLog() : [] };
    default:
      return { ignored: true };
  }
}

setBackground(async (msg) => {
  try {
    return { ok: true, ...(await run(msg)) };
  } catch (e) {
    return { ok: false, error: e?.message || String(e), code: e instanceof AuthError ? e.code : e?.code || 'error' };
  }
});

// what the video helper (sw.js) fetched lately: for the tests
function streamLog() {
  const sw = navigator.serviceWorker?.controller;
  if (!sw) return [];
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve([]), 3000);
    ch.port1.onmessage = (e) => {
      clearTimeout(t);
      resolve(Array.isArray(e.data) ? e.data : []);
    };
    sw.postMessage({ type: 'rd:stream-log' }, [ch.port2]);
  });
}

// An alert was clicked: rd|<r|f>|<fileId>|<commentId>|<n> (lib/watch.js)
chrome.notifications.onClicked.addListener((nid) => {
  const [rd, kind, fileId, cid] = String(nid).split('|');
  if (rd !== 'rd' || !fileId) return;
  location.hash = kind === 'f' ? `#/f/${encodeURIComponent(fileId)}` : `#/r/${encodeURIComponent(fileId)}${cid ? `?c=${encodeURIComponent(cid)}` : ''}`;
});

// the check, in one tab at a time: every minute, the first one a little after opening
function checks() {
  const tick = () => {
    checkAll().catch(() => {});
    refreshPricing().catch(() => {});
    recheckLicense().catch(() => {});
  };
  return new Promise(() => {
    // signed in from before sign-ins were recorded: put this account on the user list once
    setTimeout(() => recordSignIn({ fresh: false }).catch(() => {}), 5_000);
    setTimeout(tick, 15_000);
    setInterval(tick, 60_000);
  });
}
if (navigator.locks?.request) navigator.locks.request('rd-checks', checks).catch(() => {});
else checks();
updateBadge().catch(() => {});

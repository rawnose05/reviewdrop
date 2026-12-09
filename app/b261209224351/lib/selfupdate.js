// Updating an unpacked install = copying new files over its folder (tools/install.ps1,
// or a newer client kit unzipped over the old one). Pages read those files fresh, but
// the service worker and the manifest stay on the old build until the extension
// reloads. These helpers notice a different build on disk and reload into it at a
// safe moment, so nobody has to press reload on the browser's extensions page.

const RETRY_MS = 10 * 60_000; // one try per build every 10 minutes: a failed reload can't loop
const REOPEN_MS = 2 * 60_000;

// A build is its version plus the stamp tools/install.ps1 and tools/make_kit.py put in
// version_name, so every copied build counts as new, even without a version bump.
const buildOf = (m) => (m && (m.version_name || m.version)) || null;
export const runningVersion = () => buildOf(chrome.runtime.getManifest());

export async function versionOnDisk() {
  try {
    const r = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' });
    if (!r.ok) return null;
    const v = buildOf(await r.json());
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null; // unreadable or half copied: look again later
  }
}

// A newer build on disk than the one running, for the "update ready" banner:
// { build, version } or null.
export async function newBuildOnDisk() {
  try {
    const r = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' });
    if (!r.ok) return null;
    const m = await r.json();
    const b = buildOf(m);
    return typeof b === 'string' && b && b !== runningVersion() ? { build: b, version: m.version } : null;
  } catch {
    return null;
  }
}

// Reload into the build on disk when it differs from the running one.
// `reopen` says what to bring back afterwards: 'panel', 'tab' (with `hash`) or 'none'.
// `force`: the person asked for it (the Restart button), so other ReviewDrop windows
// and an earlier failed try do not hold it back.
export async function updateFromDisk({ reopen = 'none', hash = '', force = false } = {}) {
  const disk = await versionOnDisk();
  const now = runningVersion();
  if (!disk || disk === now) return false;
  // Never pull the rug from another ReviewDrop window (an upload, a half-typed note):
  // switch only when this is the only one open. The minute check catches up later.
  if (!force && chrome.runtime.getContexts) {
    const open = await chrome.runtime.getContexts({ contextTypes: ['TAB', 'SIDE_PANEL', 'POPUP'] }).catch(() => []);
    if (open.length > 1) return false;
  }
  const { selfUpdate: last } = await chrome.storage.local.get('selfUpdate');
  if (!force && last && last.to === disk && Date.now() - last.at < RETRY_MS) return false;
  await chrome.storage.local.set({ selfUpdate: { from: now, to: disk, at: Date.now(), reopen, hash } });
  chrome.runtime.reload();
  return true;
}

// From the service worker's minute check: only while no ReviewDrop page is open (never
// in the middle of someone's work), and only once the same build has been on disk for
// two checks in a row, so a copy still in progress is left alone.
export async function updateInBackground() {
  const disk = await versionOnDisk();
  if (!disk || disk === runningVersion()) {
    await chrome.storage.session.remove('diskBuild');
    return false;
  }
  const { diskBuild } = await chrome.storage.session.get('diskBuild');
  if (diskBuild !== disk) {
    await chrome.storage.session.set({ diskBuild: disk });
    return false;
  }
  if (!chrome.runtime.getContexts) return false;
  const open = await chrome.runtime.getContexts({ contextTypes: ['TAB', 'SIDE_PANEL', 'POPUP'] });
  if (open.length) return false;
  return updateFromDisk({ reopen: 'none' });
}

// Right after the reload (onInstalled, reason "update"): bring back what was open.
export async function afterUpdate() {
  const { selfUpdate: u } = await chrome.storage.local.get('selfUpdate');
  if (!u || u.done || Date.now() - u.at > REOPEN_MS) return;
  await chrome.storage.local.set({ selfUpdate: { ...u, done: true } });
  if (u.reopen === 'tab') {
    await chrome.tabs.create({ url: chrome.runtime.getURL('app.html') + (u.hash || '') });
  } else if (u.reopen === 'panel') {
    // the side panel can only be opened by a click: say so, and let the alert be that click
    chrome.notifications?.create('rd|updated', {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: `ReviewDrop updated to ${chrome.runtime.getManifest().version}`,
      message: 'Click here or the ReviewDrop icon to open it.',
      priority: 1,
    });
  }
}

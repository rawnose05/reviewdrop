// Google sign-in, run by the service worker only (one place refreshes tokens).
// Uses chrome.identity.launchWebAuthFlow with a "Web application" OAuth client
// (ReviewDrop's built-in one, or your own if you set one up), so it works in
// Chrome, Brave and Edge. Access tokens live in chrome.storage.session (memory
// only) and are renewed silently; a renewal that fails waits before it is tried
// again (holdSilent). Each one comes with an ID token, which the live notes use to
// sign in to Firebase (lib/fbauth.js).

import { SCOPES, DRIVE_SCOPE, FULL_DRIVE_SCOPE, hasScope, DEFAULT_CLIENT_ID, endpoints } from './config.js';
import { wholeDriveApproved } from './license.js';

export class AuthError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

let inflight = null;

// A silent renewal that failed isn't tried again straight away. The email alerts (every
// minute), the live notes and the video helper keep asking for the token, and where the
// browser keeps Google's sign-in out of a hidden frame (Brave, Safari) every try loaded
// Google's page for nothing, several times a minute. So it waits 2, then 5, 10, then 30
// minutes, and meanwhile says what Google said last time. Google's window (a click) is
// never held back; a new token ends the wait, and so does the connection coming back.
export const SILENT_WAIT = [2, 5, 10, 30].map((m) => m * 60_000);

async function silentHeld() {
  const { authWait } = await chrome.storage.session.get('authWait');
  return authWait && authWait.until > Date.now() ? authWait : null;
}

async function holdSilent(e) {
  const { authWait: was } = await chrome.storage.session.get('authWait');
  const n = Math.min((was?.n || 0) + 1, SILENT_WAIT.length);
  const code = e?.code || 'interaction';
  const message = e?.message || 'Google needs you to sign in again.';
  await chrome.storage.session.set({ authWait: { n, until: Date.now() + SILENT_WAIT[n - 1], code, message } });
}

// Back online: a renewal that failed while the connection was down may work now.
globalThis.addEventListener?.('online', async () => {
  try {
    await chrome.storage.session.remove('authWait');
  } catch {}
});

async function stored() {
  const { auth } = await chrome.storage.session.get('auth');
  return auth || null;
}

// your own client ID if you saved one, otherwise ReviewDrop's built-in one
export async function clientIdInUse() {
  const { clientId } = await chrome.storage.local.get('clientId');
  return clientId || DEFAULT_CLIENT_ID;
}

export async function authState() {
  const { clientId, account, driveAll } = await chrome.storage.local.get(['clientId', 'account', 'driveAll']);
  const tok = await stored();
  return {
    clientId: clientId || DEFAULT_CLIENT_ID,
    ownClient: !!clientId && clientId !== DEFAULT_CLIENT_ID,
    account: account || null,
    redirectUri: chrome.identity.getRedirectURL(),
    tokenValid: !!(tok && tok.expires_at - Date.now() > 60_000),
    driveAll: !!driveAll,
  };
}

export async function getToken({ interactive = false, force = false } = {}) {
  const cur = await stored();
  if (!force && cur && cur.expires_at - Date.now() > 60_000) return cur;
  if (inflight) return inflight;
  inflight = (async () => {
    const { account, driveAll } = await chrome.storage.local.get(['account', 'driveAll']);
    const clientId = await clientIdInUse();
    const held = await silentHeld();
    if (held && !interactive) throw new AuthError(held.code, held.message);
    // (held: it would fail again, so straight to Google's window)
    if (!held) {
      try {
        return await renew({ clientId, hint: account?.email, full: !!driveAll });
      } catch (e) {
        await holdSilent(e).catch(() => {});
        if (!interactive) throw e;
      }
    }
    return await webAuth({ clientId, interactive: true, hint: account?.email, full: !!driveAll });
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

// A silent renewal asks for what was given before. Whole-Drive access taken back (in the
// Google account) makes Google want a screen: carry on with the files you chose instead.
async function renew({ clientId, hint, full }) {
  if (!full) return webAuth({ clientId, interactive: false, hint });
  try {
    return await webAuth({ clientId, interactive: false, hint, full: true });
  } catch (e) {
    if (e.code !== 'interaction') throw e;
    return webAuth({ clientId, interactive: false, hint });
  }
}

// "Show my whole Drive": Google's screen for the extra permission. Until Google has
// approved ReviewDrop for it, its "hasn't verified this app" screen comes first.
export async function connectWholeDrive() {
  const { account } = await chrome.storage.local.get('account');
  const clientId = await clientIdInUse();
  const token = await webAuth({ clientId, interactive: true, hint: account?.email, full: true });
  if (!hasScope(token.scope, FULL_DRIVE_SCOPE)) {
    throw new AuthError('scope_full', 'Tick “See, edit, create and delete all of your Google Drive files” on Google’s screen, so ReviewDrop can show your whole Drive.');
  }
  // the account picked on Google's screen may be another one
  const acct = await fetchAccount(token.access_token);
  await chrome.storage.local.set({ account: acct });
  return { token, account: acct };
}

async function webAuth({ clientId, interactive, hint, selectAccount = false, full = false }) {
  const ep = await endpoints();
  // an ID token comes too: it signs ReviewDrop in to its live notes (lib/fbauth.js)
  const nonce = crypto.randomUUID();
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'token id_token',
    redirect_uri: chrome.identity.getRedirectURL(),
    scope: (full ? [...SCOPES, FULL_DRIVE_SCOPE] : SCOPES).join(' '),
    // the token covers what was given before too (the whole Drive, once allowed)
    include_granted_scopes: 'true',
    nonce,
  });
  if (!interactive) params.set('prompt', 'none');
  else if (selectAccount || !hint) params.set('prompt', 'select_account');
  if (hint && !selectAccount) params.set('login_hint', hint);
  const url = `${ep.auth}/o/oauth2/v2/auth?${params}`;
  let responseUrl;
  try {
    responseUrl = await chrome.identity.launchWebAuthFlow(
      interactive ? { url, interactive: true } : { url, interactive: false, abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 10_000 }
    );
  } catch (e) {
    const msg = String(e?.message || e);
    if (/did not approve|canceled|cancelled|closed/i.test(msg)) throw new AuthError('cancelled', 'Sign-in was closed before it finished.');
    if (/interaction required|could not be loaded|timeout/i.test(msg)) throw new AuthError('interaction', 'Google needs you to sign in again.');
    throw new AuthError('auth_failed', msg);
  }
  const u = new URL(responseUrl);
  const frag = new URLSearchParams(u.hash.slice(1) || u.search.slice(1));
  const err = frag.get('error');
  if (err) {
    if (/interaction_required|login_required|consent_required|account_selection_required/.test(err))
      throw new AuthError('interaction', 'Google needs you to sign in again.');
    if (err === 'access_denied') throw new AuthError('denied', 'Google access was not allowed.');
    throw new AuthError(err, `Google said: ${err.replace(/_/g, ' ')}`);
  }
  const access_token = frag.get('access_token');
  if (!access_token) throw new AuthError('auth_failed', 'Google did not return a token.');
  const scope = frag.get('scope') || '';
  // Google lets people untick the Drive line: ReviewDrop can't open anything without it
  if (scope && !hasScope(scope, DRIVE_SCOPE) && !hasScope(scope, FULL_DRIVE_SCOPE)) {
    throw new AuthError('scope', 'Tick “See, edit, create and delete only the specific Google Drive files you use with this app” on the Google screen, so ReviewDrop can open the videos you choose.');
  }
  const token = {
    access_token,
    id_token: frag.get('id_token') || null,
    expires_at: Date.now() + (parseInt(frag.get('expires_in'), 10) || 3600) * 1000,
    scope,
  };
  await chrome.storage.session.set({ auth: token });
  await chrome.storage.session.remove('authWait');
  // what the token may open decides what ReviewDrop lists: the whole Drive, or the
  // files you chose (the panels redraw when this changes)
  if (scope) {
    const driveAll = hasScope(scope, FULL_DRIVE_SCOPE);
    const { driveAll: was } = await chrome.storage.local.get('driveAll');
    if (!!was !== driveAll) await chrome.storage.local.set({ driveAll });
  }
  return token;
}

export async function signIn({ switchAccount = false } = {}) {
  const { account } = await chrome.storage.local.get('account');
  const clientId = await clientIdInUse();
  // Once Google has approved ReviewDrop for the whole Drive, the same window asks for it,
  // so home lists everything straight after sign-in. Unticked there: the files people
  // choose, as before.
  const full = await wholeDriveApproved().catch(() => false);
  const token = await webAuth({ clientId, interactive: true, hint: switchAccount ? null : account?.email, selectAccount: switchAccount || !account, full });
  const acct = await fetchAccount(token.access_token);
  await chrome.storage.local.set({ account: acct });
  return { token, account: acct };
}

export async function fetchAccount(accessToken) {
  const ep = await endpoints();
  const res = await fetch(`${ep.api}/drive/v3/about?fields=user(displayName,emailAddress,photoLink,permissionId,me)`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    let msg = `Drive answered ${res.status}`;
    try {
      const j = await res.json();
      msg = j.error?.message || msg;
    } catch {}
    if (res.status === 403 && /has not been used|disabled/i.test(msg))
      throw new AuthError('api_disabled', 'Turn on the Google Drive API in your Google Cloud project, then try again.');
    throw new AuthError('drive', msg);
  }
  const { user } = await res.json();
  return {
    name: user.displayName,
    email: user.emailAddress,
    photo: user.photoLink || null,
    permissionId: user.permissionId,
  };
}

export async function signOut() {
  const tok = await stored();
  await chrome.storage.session.remove(['auth', 'authWait']);
  // (the free reviews' copy here belongs to the account: lib/license.js)
  await chrome.storage.local.remove(['account', 'driveAll', 'freeReviews']);
  await chrome.storage.sync.remove('freeReviews').catch(() => {});
  if (tok?.access_token) {
    const ep = await endpoints();
    try {
      await fetch(ep.revoke, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tok.access_token }),
      });
    } catch {}
  }
  try {
    await chrome.identity.clearAllCachedAuthTokens();
  } catch {}
}

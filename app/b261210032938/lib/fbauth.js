// Sign-in for the live notes, run by the service worker only (one place refreshes).
//
// The live notes sit in a Firebase Realtime Database in the ReviewDrop Google project
// (lib/live.js). Firebase lets people in with the same Google sign-in ReviewDrop already
// has: the ID token from lib/auth.js is swapped for a Firebase session once, and the
// session's refresh token keeps it going (an hour per token). Nothing else is asked.
//
// chrome.storage.local `fb`: { uid, idToken, refreshToken, expiresAt, email }
//   (email: the Google account it belongs to, so switching accounts starts afresh)

import { endpoints } from './config.js';
import { getToken } from './auth.js';

export class LiveError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const EARLY = 5 * 60_000; // renew five minutes before the hour is up
let inflight = null;

async function stored() {
  const { fb, account } = await chrome.storage.local.get(['fb', 'account']);
  if (!fb) return null;
  // a session for another Google account than the one signed in now is not yours
  if (account?.email && fb.email && fb.email !== account.email) {
    await chrome.storage.local.remove('fb');
    return null;
  }
  return fb;
}

async function post(url, body, form = false) {
  let r;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      body: form ? new URLSearchParams(body) : JSON.stringify(body),
      credentials: 'omit',
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new LiveError('network', 'ReviewDrop couldn’t reach its live notes. Check the connection.');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j?.error?.message || `error ${r.status}`;
    throw new LiveError(r.status === 400 ? 'rejected' : 'server', msg);
  }
  return j;
}

// A fresh Firebase session from the Google sign-in.
async function signInWithGoogle(ep) {
  const { account } = await chrome.storage.local.get('account');
  let g;
  try {
    g = await getToken({ interactive: false });
    // a token from before 1.3.0 came without an ID token: get one now, without a screen
    if (!g.id_token) g = await getToken({ interactive: false, force: true });
  } catch (e) {
    throw new LiveError('auth', e?.message || 'Google needs you to sign in again.');
  }
  const url = `${ep.fbAuth}/v1/accounts:signInWithIdp?key=${encodeURIComponent(ep.fbKey)}`;
  const tries = [];
  if (g.id_token) tries.push(`id_token=${encodeURIComponent(g.id_token)}&providerId=google.com`);
  tries.push(`access_token=${encodeURIComponent(g.access_token)}&providerId=google.com`);
  let last;
  for (const postBody of tries) {
    try {
      const j = await post(url, { postBody, requestUri: 'http://localhost', returnSecureToken: true, returnIdpCredential: false });
      if (!j.idToken || !j.localId) throw new LiveError('server', 'Firebase sent an answer ReviewDrop doesn’t understand.');
      const fb = {
        uid: j.localId,
        idToken: j.idToken,
        refreshToken: j.refreshToken,
        expiresAt: Date.now() + (parseInt(j.expiresIn, 10) || 3600) * 1000,
        email: account?.email || null,
      };
      await chrome.storage.local.set({ fb });
      return fb;
    } catch (e) {
      last = e;
      if (e.code === 'network') break;
    }
  }
  throw last;
}

async function refresh(ep, fb) {
  const j = await post(`${ep.fbToken}/v1/token?key=${encodeURIComponent(ep.fbKey)}`, { grant_type: 'refresh_token', refresh_token: fb.refreshToken }, true);
  const next = {
    ...fb,
    uid: j.user_id || fb.uid,
    idToken: j.id_token,
    refreshToken: j.refresh_token || fb.refreshToken,
    expiresAt: Date.now() + (parseInt(j.expires_in, 10) || 3600) * 1000,
  };
  await chrome.storage.local.set({ fb: next });
  return next;
}

export async function liveConfigured() {
  const ep = await endpoints();
  return !!(ep.fbDb && ep.fbKey);
}

// { uid, idToken, expiresAt, db } for the live notes. force: the old token was turned
// down (expired early, or revoked).
export async function liveToken({ force = false } = {}) {
  const ep = await endpoints();
  if (!ep.fbDb || !ep.fbKey) throw new LiveError('off', 'Live notes aren’t set up in this build.');
  const cur = await stored();
  if (!force && cur?.idToken && cur.expiresAt - Date.now() > EARLY) return { uid: cur.uid, idToken: cur.idToken, expiresAt: cur.expiresAt, db: ep.fbDb };
  if (inflight) return inflight;
  inflight = (async () => {
    let fb = null;
    if (cur?.refreshToken) {
      try {
        fb = await refresh(ep, cur);
      } catch (e) {
        if (e.code === 'network') throw e;
        // turned down (expired, account changed): a new session from the Google sign-in
        await chrome.storage.local.remove('fb');
      }
    }
    if (!fb) fb = await signInWithGoogle(ep);
    return { uid: fb.uid, idToken: fb.idToken, expiresAt: fb.expiresAt, db: ep.fbDb };
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

// Each Google sign-in also signs in to Firebase straight away, not only when a file opens,
// so the project's user list (Firebase console: Authentication, Users) shows everyone
// who signed in to ReviewDrop and when they last did. fresh: a new sign-in, so the old
// session goes and "Signed In" moves on; otherwise only when there is no session yet
// (people signed in from before this).
export async function recordSignIn({ fresh = true } = {}) {
  if (!(await liveConfigured())) return;
  const { account } = await chrome.storage.local.get('account');
  if (!account?.email) return;
  if (fresh) await chrome.storage.local.remove('fb');
  else if (await stored()) return;
  await liveToken();
}

export async function liveSignOut() {
  await chrome.storage.local.remove('fb');
}

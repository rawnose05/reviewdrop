// Email alerts: the ReviewDrop alerts service (alerts/ in the repo) emails the people who
// turned alerts on for a video when someone else leaves a note, reply or decision on it.
// Alerts turn on by themselves for videos you own (unless you turned them off for that
// video, or in Settings); a video's ⋯ menu turns them on or off by hand. Every email has
// a link that stops them. Nothing shows in a build without the service's address.
//
// The service knows you by the live notes' sign-in (lib/fbauth.js) and checks each note
// you tell it about in the live notes itself, so it can only send what is really there.

import { endpoints } from './config.js';

export class AlertsError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function alertsAvailable() {
  try {
    return !!(await endpoints()).alerts;
  } catch {
    return false;
  }
}

// the live notes' sign-in, from the service worker, the way pages get it
export async function pageToken({ force = false } = {}) {
  const r = await chrome.runtime.sendMessage({ type: 'live:token', force });
  if (!r?.ok) throw new AlertsError(401, r?.error || 'Sign in again to change email alerts.');
  return r.token;
}

// a video you own, or one in a shared drive you can change: alerts on by themselves
export function ownsFile(f) {
  return !!(f?.owners?.some((o) => o.me) || (f?.driveId && f?.capabilities?.canEdit));
}

const fileOf = (f) => ({ id: f.id, name: String(f.name || '').slice(0, 200) });

// token: ({ force }) -> { idToken }
export function alertsClient(token = pageToken) {
  async function call(method, path, body) {
    const ep = await endpoints();
    if (!ep.alerts) throw new AlertsError(0, 'Email alerts aren’t set up yet.');
    for (let attempt = 0; ; attempt++) {
      const t = await token({ force: attempt > 0 });
      let r;
      try {
        r = await fetch(`${ep.alerts.replace(/\/+$/, '')}${path}`, {
          method,
          headers: { Authorization: `Bearer ${t.idToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          credentials: 'omit',
          signal: AbortSignal.timeout(15000),
        });
      } catch {
        throw new AlertsError(0, 'ReviewDrop couldn’t reach its email alerts. Check the connection and try again.');
      }
      const j = await r.json().catch(() => ({}));
      if (r.ok) return j;
      // the sign-in ran out early: once more with a new one
      if (r.status === 401 && attempt === 0) continue;
      throw new AlertsError(r.status, j?.error || `Email alerts said ${r.status}. Try again.`);
    }
  }
  return {
    // -> { on, auto, email }
    state: (room) => call('GET', `/v1/watch?room=${encodeURIComponent(room)}`),
    // by hand, for this video -> { on, auto }
    set: (room, file, on) => call('POST', '/v1/watch', { room, file: fileOf(file), on: !!on }),
    // by itself, for a video you own: on unless you said otherwise -> { on, auto }
    auto: (room, file) => call('POST', '/v1/watch', { room, file: fileOf(file), auto: true }),
    // what you just wrote: { note, reply?, edit?, gone? } (lib/live.js "wrote" events)
    wrote: (room, w) =>
      call('POST', '/v1/note', {
        room,
        note: w.note,
        ...(w.reply ? { reply: w.reply } : {}),
        ...(w.edit ? { edit: true } : {}),
        ...(w.gone ? { gone: true } : {}),
      }),
    // the Settings switch: alerts on by themselves for your videos -> { auto, email }
    me: () => call('GET', '/v1/me'),
    setMe: (auto) => call('POST', '/v1/me', { auto: !!auto }),
  };
}

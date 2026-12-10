// Feedback: what someone using ReviewDrop says would make it better.
//
// It goes to the ReviewDrop project's own database, beside the live notes, under
// feedback/<the sender's Firebase uid>/<a new id> (store/firebase/database.rules.json):
// anyone signed in can add theirs, and nobody can read it back except the project's
// owner (Firebase console, Realtime Database). What goes: the stars (0: none given), the
// words, the ReviewDrop build and where it was asked, and the account's email only when
// the person ticks "You can email me about this".

export const FEEDBACK_MAX = 2000;
// every key a feedback entry can have (the database rules take these and no others)
export const FEEDBACK_KEYS = ['by', 'at', 'r', 'tx', 'v', 'w', 'em'];

export class FeedbackError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// What is written, less `by` (the sender, added when it goes). null: nothing to send.
// where: the place it was asked from ('menu', 'ask').
export function feedbackPayload({ rating = 0, text = '', email = null, where = 'menu', version = '' } = {}) {
  const r = Number.isInteger(rating) && rating >= 1 && rating <= 5 ? rating : 0;
  const tx = String(text || '').trim().slice(0, FEEDBACK_MAX);
  if (!r && !tx) return null;
  const p = { at: { '.sv': 'timestamp' }, r, tx, v: String(version || '').slice(0, 40), w: /^[a-z]{1,16}$/.test(where) ? where : 'menu' };
  if (email) p.em = String(email).slice(0, 200);
  return p;
}

// Send it. getToken(force) gives a live-notes session ({ db, idToken, uid }); a token that
// ran out is swapped for a new one once.
export async function sendFeedback(getToken, payload) {
  for (let attempt = 0; ; attempt++) {
    const t = await getToken(attempt > 0);
    const url = `${t.db}/feedback/${encodeURIComponent(t.uid)}.json?auth=${encodeURIComponent(t.idToken)}&print=silent`;
    let r;
    try {
      r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ by: t.uid, ...payload }),
        credentials: 'omit',
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new FeedbackError('network', 'ReviewDrop couldn’t send that. Check the connection and try again.');
    }
    if (r.ok) return;
    let msg = '';
    try {
      msg = (await r.json()).error || '';
    } catch {}
    if (r.status === 401 && attempt === 0 && !/permission/i.test(msg)) continue;
    throw new FeedbackError('server', `ReviewDrop couldn’t send that (${msg || `error ${r.status}`}). Try again in a minute.`);
  }
}

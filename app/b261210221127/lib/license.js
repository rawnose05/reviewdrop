// Trial and license.
//
// ReviewDrop is a subscription through Dodo Payments, by the month or by the year (one
// Dodo product each), and it starts with a 7-day free trial (or none: trialDays 0, so
// checkout takes the first payment, and the free reviews come first). With trialAtCheckout (the
// site's pricing.json) the trial is Dodo's: the products have a trial period, so the
// checkout takes a card, charges nothing today and bills when the trial ends unless the
// subscription is cancelled first, and the key comes at once ('start' until then: your
// own files wait for it). Without it the trial is counted here, no card, and the plans
// come after it ('trial', then 'expired'). Checkout is Dodo's own page: ReviewDrop never
// sees a card. After checkout, Dodo sends the buyer to the ReviewDrop site
// (store/site/paid/), which hands the license key straight to ReviewDrop; the key is also
// emailed. The key is activated on this browser with Dodo's public license API (made to
// be called from apps: no API key, and it answers extension pages) and checked again once
// a day.
//
// A subscription's key follows the subscription (Dodo's license key docs): it stays on
// while the subscription runs (a late payment's grace period too), goes off when it is
// cancelled or ends, and while it is paused or on hold, and comes back on when it
// resumes. A change of plan turns the old key off and emails a new one.
//
// Pricing stays off, with nothing shown or locked, until a plan has a Dodo payment link:
// in PRICING (config.js) or in pricing.json on the ReviewDrop site. The site's copy is
// read at most every 6 hours, so the prices shown and the links can change without a
// new build.
//
// After the trial, files other people own (sent to you for review) stay free when
// freeReviewers is on, the way reviewers never pay on Frame.io: what locks is
// reviewing your own files.

import { PRICING, endpoints } from './config.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const CACHE_MS = HOUR; // the site's pricing.json, read again at least this often
const CHECKOUT = /^https:\/\/(test\.)?checkout\.dodopayments\.com\/buy\/pdt_[\w-]{4,80}$/;
const LOCAL_CHECKOUT = /^http:\/\/127\.0\.0\.1:\d{2,5}\/buy\/pdt_[\w-]{4,80}$/; // tests: the fake Dodo
const PORTAL = /^https:\/\/(test\.)?customer\.dodopayments\.com\/login\/[\w-]{4,80}$/;
const LOCAL_PORTAL = /^http:\/\/127\.0\.0\.1:\d{2,5}\/login\/[\w-]{4,80}$/;
const PERS = new Set(['month', 'year']);

export class LicenseError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function cleanPlan(raw, dev) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && /^[a-z]{2,16}$/.test(raw.id) ? raw.id : null;
  const price = typeof raw.price === 'string' && /^\S.{0,11}$/.test(raw.price.trim()) ? raw.price.trim() : null;
  if (!id || !price || !PERS.has(raw.per)) return null;
  const c = typeof raw.checkout === 'string' ? raw.checkout.trim() : '';
  return { id, price, per: raw.per, checkout: CHECKOUT.test(c) || (dev && LOCAL_CHECKOUT.test(c)) ? c : '' };
}

// The launch code (PRICING.promo): a code as Dodo keeps it (capitals and digits), one
// short line on what it gives, and the plan it is for. Anything else: no code shown.
function cleanPromo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const code = typeof raw.code === 'string' && /^[A-Z0-9]{3,32}$/.test(raw.code.trim()) ? raw.code.trim() : null;
  const text = typeof raw.text === 'string' ? raw.text.trim().replace(/\s+/g, ' ') : '';
  if (!code || !text || text.length > 90) return null;
  const plan = typeof raw.plan === 'string' && /^[a-z]{2,16}$/.test(raw.plan) ? raw.plan : null;
  return plan ? { code, text, plan } : { code, text };
}

// pricing.json comes from the web: take only what fits, keep the rest built in. (A
// 1.3 file, one price and one link, has no plans: the built-in plans stay, off.)
export function cleanPricing(raw, { dev = false } = {}) {
  const p = { ...PRICING, plans: PRICING.plans.map((x) => ({ ...x })) };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return p;
  if (Array.isArray(raw.plans)) {
    const seen = new Set();
    const plans = raw.plans
      .slice(0, 4)
      .map((x) => cleanPlan(x, dev))
      .filter((x) => x && !seen.has(x.id) && seen.add(x.id));
    if (plans.length) p.plans = plans;
  }
  if (typeof raw.portal === 'string') {
    const u = raw.portal.trim();
    if (!u || PORTAL.test(u) || (dev && LOCAL_PORTAL.test(u))) p.portal = u;
  }
  // 0: no trial (the plans' button subscribes at once)
  if (Number.isInteger(raw.trialDays) && raw.trialDays >= 0 && raw.trialDays <= 30) p.trialDays = raw.trialDays;
  if (typeof raw.trialAtCheckout === 'boolean') p.trialAtCheckout = raw.trialAtCheckout;
  if ('promo' in raw) p.promo = cleanPromo(raw.promo);
  if (typeof raw.freeReviewers === 'boolean') p.freeReviewers = raw.freeReviewers;
  if (Number.isInteger(raw.freeReviews) && raw.freeReviews >= 0 && raw.freeReviews <= FREE_MAX) p.freeReviews = raw.freeReviews;
  if (typeof raw.freeMonthly === 'boolean') p.freeMonthly = raw.freeMonthly;
  if (typeof raw.wholeDriveApproved === 'boolean') p.wholeDriveApproved = raw.wholeDriveApproved;
  return p;
}

// Has Google approved ReviewDrop for whole-Drive access? (config.js PRICING, or the site's
// pricing.json). Then sign-in asks for it at once and nothing warns about Google's screen.
export async function wholeDriveApproved() {
  return !!(await pricing()).wholeDriveApproved;
}

// the plans that can be bought now (a payment link set); pricing is on with one
export const openPlans = (p) => (p?.plans || []).filter((x) => x.checkout);

// "$60" a year as a month ("$5"), and how much less that is than twelve monthly
// payments (28 for $6.99 and $60). 0 / null when the prices don't compare.
const amount = (s) => {
  const m = /^(\D*?)\s*(\d+(?:\.\d{1,2})?)\s*$/.exec(String(s || ''));
  return m ? { cur: m[1], n: Number(m[2]) } : null;
};
export function perMonth(plan) {
  const a = plan?.per === 'year' ? amount(plan.price) : null;
  if (!a || !a.cur || !(a.n > 0)) return null;
  const v = a.n / 12;
  return a.cur + (Number.isInteger(Math.round(v * 100) / 100) ? String(Math.round(v)) : v.toFixed(2));
}
export function yearlySaving(plans) {
  const m = plans?.find((x) => x.per === 'month');
  const y = plans?.find((x) => x.per === 'year');
  const a = amount(m?.price);
  const b = amount(y?.price);
  if (!a || !b || a.cur !== b.cur || !(a.n > 0) || !(b.n > 0)) return 0;
  return Math.max(0, Math.floor((1 - b.n / (12 * a.n)) * 100));
}

// Dodo's license API sits beside its checkout: test mode for a test-mode link
export function apiFor(checkout) {
  if (/^https:\/\/test\.checkout\.dodopayments\.com\//.test(checkout || '')) return 'https://test.dodopayments.com';
  const local = (checkout || '').match(/^(http:\/\/127\.0\.0\.1:\d{2,5})\/buy\//);
  if (local) return local[1];
  return 'https://live.dodopayments.com';
}
export const productOf = (checkout) => (checkout || '').match(/\/buy\/(pdt_[\w-]+)/)?.[1] || null;

// a key as pasted from the email: spaces, quotes or a "License key:" label around it are fine
export function cleanKey(raw) {
  const k = String(raw || '')
    .trim()
    .replace(/^license\s*key\s*[:：-]?\s*/i, '')
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
    .trim();
  return /^[A-Za-z0-9][\w-]{5,127}$/.test(k) ? k : null;
}
export const maskKey = (k) => (k && k.length > 8 ? `••••${k.slice(-4)}` : '••••');

// Where the trial stands. `last` is the latest time this browser has seen, so turning
// the computer's clock back does not give days back.
export function trialMath({ start, now, last = 0 }, trialDays) {
  const t = Math.max(now, last);
  const used = Math.max(0, (t - start) / DAY);
  return {
    used,
    daysLeft: Math.max(0, Math.ceil(trialDays - used - 1e-9)),
    day: Math.min(trialDays, Math.floor(used) + 1),
    over: used >= trialDays,
  };
}

// ------------------------------------------------------------------ free reviews
// Before a plan (or Dodo's trial, started at checkout), a few of your own files open for
// review free (pricing `freeReviews`): once, or with `freeMonthly` that many every month
// (the calendar month where you are). A file that opened free stays free to reopen, in
// any month. They are counted for the Google account: the live notes' database keeps,
// under free/<Firebase uid>, one code per file that used one, in a slot of its period
// (s0-s19 once, m<YYYYMM>s0-s19 for a month; each written once and never changed or
// removed; the rules are in store/firebase/database.rules.json). A code is the start of a
// SHA-256 of the uid and the file's key (a Drive file ID, or a local file's name, size and
// time), so the file can't be read back from it. This browser keeps its own copy in local
// and sync storage under `freeReviews`: { ids: the files it opened free, oldest first
// (either store counts), month: { k, ids } the ones it took in month k, acct: { uid,
// codes, k, used } the account's codes as last read (used: those of period k), email: the
// Google account it is for (a copy for another account is not yours) }. When the database
// can't be reached, or turns the list down, that copy decides, and what it took goes to
// the account the next time there is room. Signing out clears it.
const FREE_KEY = 'freeReviews';
const FREE_MAX = 20; // a period's slots, and the most free reviews pricing.json can give
const KEEP = 1000; // the files and codes kept here (every month adds some)
const SLOT = /^(m[0-9]{6})?s1?[0-9]$/;
const okId = (x) => typeof x === 'string' && !!x && x.length <= 300;
const isCode = (x) => typeof x === 'string' && /^[0-9a-f]{32}$/.test(x);
const okK = (k) => typeof k === 'string' && /^(m[0-9]{6})?$/.test(k);
const uniq = (xs, ok) => [...new Set(xs.filter(ok))];

// The period free reviews are counted in: '' (once), or this month (m202612).
export function freePeriod(p, now = Date.now()) {
  if (!p?.freeMonthly) return '';
  const d = new Date(now);
  return `m${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
}
// when this month's free reviews come back: the 1st of the next month, at midnight here
export function freeAgainAt(now = Date.now()) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
}
// the slots of period k, and the codes in them
const inPeriod = (k) => {
  const re = new RegExp(`^${k}s1?[0-9]$`);
  return (slot) => re.test(slot);
};
const periodCodes = (slots, k) => Object.entries(slots).filter(([slot]) => inPeriod(k)(slot)).map(([, c]) => c);

async function freeStored() {
  const [l0, s0, me] = await Promise.all([
    chrome.storage.local.get(FREE_KEY).then((r) => r[FREE_KEY], () => null),
    chrome.storage.sync.get(FREE_KEY).then((r) => r[FREE_KEY], () => null),
    chrome.storage.local.get('account').then((r) => r.account?.email || null, () => null),
  ]);
  const own = (x) => (x && typeof x === 'object' && (!x.email || !me || x.email === me) ? x : null);
  const [l, s] = [own(l0), own(s0)];
  const ids = [];
  for (const x of [...(Array.isArray(l?.ids) ? l.ids : []), ...(Array.isArray(s?.ids) ? s.ids : [])]) {
    if (okId(x) && !ids.includes(x)) ids.push(x);
  }
  // this month's files taken here: the later month of the two copies (both, the same month)
  const monthOf = (m) => (m && typeof m === 'object' && okK(m.k) && m.k && Array.isArray(m.ids) ? { k: m.k, ids: uniq(m.ids, okId).slice(-FREE_MAX) } : null);
  const [lm, sm] = [monthOf(l?.month), monthOf(s?.month)];
  const month = lm && sm ? (lm.k === sm.k ? { k: lm.k, ids: uniq([...lm.ids, ...sm.ids], okId).slice(-FREE_MAX) } : lm.k > sm.k ? lm : sm) : lm || sm;
  const a = l?.acct;
  let acct = null;
  if (a && typeof a.uid === 'string' && a.uid && Array.isArray(a.codes)) {
    acct = { uid: a.uid, codes: uniq(a.codes, isCode).slice(-KEEP) };
    if (okK(a.k) && Array.isArray(a.used)) Object.assign(acct, { k: a.k, used: uniq(a.used, isCode).slice(0, FREE_MAX) });
  }
  return { ids: ids.slice(-KEEP), month, acct, me };
}
export async function freeReviewIds() {
  return (await freeStored()).ids;
}
async function saveFree({ me }, ids, acct, month) {
  ids = ids.slice(-KEEP);
  const email = me ? { email: me } : {};
  const m = month ? { month } : {};
  await chrome.storage.local.set({ [FREE_KEY]: { ids, ...m, ...(acct ? { acct } : {}), ...email } });
  // sync storage takes small items only: the latest files (the copy here has them all)
  await chrome.storage.sync.set({ [FREE_KEY]: { ids: ids.slice(-FREE_MAX), ...m, ...email } }).catch(() => {});
}
// the files this browser took in period k (once: all it opened free), and the account's
// codes for it as last read (a list read for another period: none of this one's)
const hereIn = (st, k) => (k ? (st.month?.k === k ? st.month.ids : []) : st.ids);
const acctIn = (acct, k) => (acct.k === k ? acct.used : k ? [] : acct.codes);
// this month's file taken here, added to the month's list
const withId = (month, k, id) => (k ? { k, ids: [...(month?.k === k ? month.ids : []), id].slice(-FREE_MAX) } : month);
// the code for a file on an account (32 hex characters)
export async function freeCode(uid, id) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`ReviewDrop free review v1|${uid}|${id}`));
  return [...new Uint8Array(b, 0, 16)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
// how many are used in period k: the account's codes as last read, and this browser's files
async function freeUsed(st, k) {
  const here = hereIn(st, k);
  if (!st.acct) return here.length;
  const codes = new Set(acctIn(st.acct, k));
  for (const id of here) codes.add(await freeCode(st.acct.uid, id));
  return codes.size;
}

// The account's list. getToken(force): the live notes' session ({ db, idToken, uid }); a
// token that ran out is swapped for a new one once. Errors: code 'denied' (the database
// turned it down), 'network', 'server'.
const freeError = (code, message = code) => Object.assign(new Error(message), { code });
async function freeCall(getToken, slot = '', body) {
  for (let attempt = 0; ; attempt++) {
    const t = await getToken(attempt > 0);
    if (!t?.db || !t.uid || !t.idToken) throw freeError('server', 'no live sign-in');
    const url = `${t.db}/free/${encodeURIComponent(t.uid)}${slot ? `/${slot}` : ''}.json?auth=${encodeURIComponent(t.idToken)}`;
    let r;
    try {
      r = await fetch(url, {
        method: body === undefined ? 'GET' : 'PUT',
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'omit',
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw freeError('network');
    }
    if (r.ok) {
      const v = await r.json().catch(() => null);
      const slots = {};
      // (a slot with anything else in it still counts as taken)
      if (body === undefined && v && typeof v === 'object') for (const [k, c] of Object.entries(v)) if (SLOT.test(k)) slots[k] = String(c);
      return { uid: t.uid, slots };
    }
    let msg = '';
    try {
      msg = (await r.json()).error || '';
    } catch {}
    if (r.status === 401 && attempt === 0 && !/permission/i.test(msg)) continue;
    throw freeError(/permission/i.test(msg) ? 'denied' : 'server', msg || `error ${r.status}`);
  }
}
// Put a code in the first empty slot of period k. A slot another browser filled meanwhile
// is turned down: read the list again and take the next. Gives the list after, or null
// (the period's slots are all full). A code already in any slot needs none.
async function claimSlot(getToken, slots, code, k = '') {
  for (let tries = 0; tries < 5; tries++) {
    if (Object.values(slots).includes(code)) return slots;
    const i = [...Array(FREE_MAX).keys()].find((n) => !(`${k}s${n}` in slots));
    if (i == null) return null;
    try {
      await freeCall(getToken, `${k}s${i}`, code);
      return { ...slots, [`${k}s${i}`]: code };
    } catch (e) {
      if (e.code !== 'denied') throw e;
      slots = (await freeCall(getToken)).slots;
    }
  }
  throw freeError('server', 'the free reviews kept changing');
}
// Read the account's list and give it the files this browser took in period k that it
// hasn't got yet, while there is room: { uid, slots, ids, month } (ids, month: this
// browser's, none when they were another account's).
async function freeOnAccount(getToken, total, st, k) {
  let { uid, slots } = await freeCall(getToken);
  const mine = !st.acct || st.acct.uid === uid;
  for (const x of mine ? hereIn(st, k) : []) {
    if (periodCodes(slots, k).length >= total) break;
    slots = (await claimSlot(getToken, slots, await freeCode(uid, x), k)) || slots;
  }
  return { uid, slots, ids: mine ? st.ids : [], month: mine ? st.month : null };
}
// the account's list as kept here
const acctOf = (a, k) => ({ uid: a.uid, codes: Object.values(a.slots).filter(isCode).slice(-KEEP), k, used: periodCodes(a.slots, k).filter(isCode) });

// A file opening for review uses one of the `total` free reviews (this month's, with
// freeMonthly): 'had' (it has one already, from any month), 'new' (it took one now) or
// false (they're all used). getToken: the live notes' session, for the account's count;
// without it, or when the database can't be reached or turns it down, this browser's copy
// decides.
export async function useFreeReview(id, total, getToken = null) {
  if (!okId(id)) return false;
  const k = freePeriod(await pricing());
  const st = await freeStored();
  if (st.ids.includes(id)) return 'had';
  if (st.acct && st.acct.codes.includes(await freeCode(st.acct.uid, id))) {
    await saveFree(st, [...st.ids, id], st.acct, st.month);
    return 'had';
  }
  if (getToken) {
    try {
      const a = await freeOnAccount(getToken, total, st, k);
      const code = await freeCode(a.uid, id);
      let got = false;
      if (Object.values(a.slots).includes(code)) got = 'had';
      else if (periodCodes(a.slots, k).length < total) {
        const next = await claimSlot(getToken, a.slots, code, k);
        if (next) {
          a.slots = next;
          got = 'new';
        }
      }
      await saveFree(st, got ? [...a.ids, id] : a.ids, acctOf(a, k), got === 'new' ? withId(a.month, k, id) : a.month);
      return got;
    } catch {}
  }
  if ((await freeUsed(st, k)) >= total) return false;
  await saveFree(st, [...st.ids, id], st.acct, withId(st.month, k, id));
  return 'new';
}

// Read the account's count again (when ReviewDrop opens: free reviews used in another
// browser show here too). Quietly does nothing when the database can't be reached.
export async function refreshFreeReviews(getToken) {
  const p = await pricing();
  if (!(p.freeReviews > 0) || !getToken) return;
  const k = freePeriod(p);
  const st = await freeStored();
  try {
    const a = await freeOnAccount(getToken, p.freeReviews, st, k);
    const acct = acctOf(a, k);
    if (JSON.stringify([a.ids, a.month, acct]) !== JSON.stringify([st.ids, st.month, st.acct])) await saveFree(st, a.ids, acct, a.month);
  } catch {}
}

// ------------------------------------------------------------------ trial clock
// The trial starts on the first run in this browser with pricing on, or earlier on
// another computer with the same Chrome sync. Kept in local and sync storage under
// `freeTrial` (1.2.0 test builds counted from before pricing was on, under `trial`: not
// read); the earliest start wins.
export async function trialClock() {
  const [l, s] = await Promise.all([
    chrome.storage.local.get('freeTrial').then((r) => r.freeTrial, () => null),
    chrome.storage.sync.get('freeTrial').then((r) => r.freeTrial, () => null),
  ]);
  const ok = (v) => Number.isFinite(v) && v > 1_600_000_000_000;
  const now = Date.now();
  const starts = [l?.start, s?.start].filter(ok);
  const start = starts.length ? Math.min(...starts) : now;
  const last = Math.max(now, ...[l?.last, s?.last].filter(ok));
  // written back only when something moved on (sync storage has write limits)
  if (l?.start !== start || !(l?.last >= last - HOUR)) await chrome.storage.local.set({ freeTrial: { start, last } }).catch(() => {});
  if (s?.start !== start || !(s?.last >= last - 6 * HOUR)) await chrome.storage.sync.set({ freeTrial: { start, last } }).catch(() => {});
  return { start, now, last };
}

// ------------------------------------------------------------------ pricing
// The pricing in force: the site's pricing.json when ReviewDrop has a copy, else the
// built-in one. Never waits for the network.
export async function pricing() {
  const ep = await endpoints();
  const { pricingCache: c } = await chrome.storage.local.get('pricingCache').catch(() => ({}));
  return c?.url === ep.pricingUrl && c.data ? cleanPricing(c.data, { dev: ep.dev }) : { ...PRICING };
}

// Fetch pricing.json from the site when the copy here is older than maxAge: an hour by
// default (also after a failure), 5 minutes when ReviewDrop opens, a minute when the plans
// open, so plans that just opened (or a new code) show up at once.
export async function refreshPricing({ force = false, maxAge = CACHE_MS } = {}) {
  const ep = await endpoints();
  const { pricingCache: c } = await chrome.storage.local.get('pricingCache').catch(() => ({}));
  const same = c?.url === ep.pricingUrl;
  if (!force && same && Date.now() - c.at < maxAge) return;
  let data = null;
  try {
    const r = await fetch(ep.pricingUrl, { cache: 'no-cache', credentials: 'omit', signal: AbortSignal.timeout(8000) });
    if (r.ok) data = await r.json();
  } catch {}
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    await chrome.storage.local.set({ pricingCache: { url: ep.pricingUrl, at: Date.now(), data } });
  } else {
    // keep what we had and look again later (in an hour, or when asked with a shorter maxAge)
    await chrome.storage.local.set({ pricingCache: { url: ep.pricingUrl, at: Date.now(), data: same ? c.data || null : null } });
  }
}

// ------------------------------------------------------------------ status
// { state: 'off' | 'start' | 'trial' | 'expired' | 'licensed', daysLeft, day, trialDays, pricing, license }
// 'start': the trial is on Dodo's checkout and hasn't been started here (no key yet).
// license.plan: the plan the key was bought on ('monthly' | 'yearly'), when Dodo said.
export async function licenseStatus() {
  const [p, { license } = {}] = await Promise.all([pricing(), chrome.storage.local.get('license').catch(() => ({}))]);
  const on = openPlans(p).length > 0;
  // the clock runs only while pricing is on (days before a payment link was set don't
  // count), and only for a trial counted here: Dodo keeps the one on its checkout
  const t = on && !p.trialAtCheckout ? trialMath(await trialClock(), p.trialDays) : { daysLeft: p.trialDays, day: 1, over: false };
  const has = !!license?.key && license.valid !== false;
  const state = has ? 'licensed' : !on ? 'off' : p.trialAtCheckout ? 'start' : t.over ? 'expired' : 'trial';
  // free reviews: before a trial at checkout, never with a key here (a lapsed subscription
  // sees the plans)
  const freeOn = state === 'start' && !license?.key && p.freeReviews > 0;
  const fst = freeOn ? await freeStored() : { ids: [], acct: null };
  const used = freeOn ? Math.min(await freeUsed(fst, freePeriod(p)), p.freeReviews) : 0;
  const monthly = !!p.freeMonthly;
  return {
    state,
    pricing: p,
    trialDays: p.trialDays,
    daysLeft: t.daysLeft,
    day: t.day,
    // monthly: a month's free reviews, back on `again` (the 1st of next month)
    free: { on: freeOn, total: p.freeReviews, used, left: freeOn ? p.freeReviews - used : 0, ids: fst.ids, monthly, again: monthly ? freeAgainAt() : null },
    license: license?.key
      ? { masked: maskKey(license.key), valid: license.valid !== false, activatedAt: license.activatedAt || null, plan: license.plan || null, offAt: license.offAt || null }
      : null,
  };
}

// The Dodo checkout for a plan; after paying, Dodo sends the buyer to the paid page.
export async function checkoutUrl(planId) {
  const p = await pricing();
  const open = openPlans(p);
  const plan = open.find((x) => x.id === planId) || open[0];
  if (!plan) return null;
  const { paidPage } = await endpoints();
  const u = new URL(plan.checkout);
  u.searchParams.set('quantity', '1');
  u.searchParams.set('redirect_url', paidPage);
  return u.href;
}

// ------------------------------------------------------------------ Dodo license API
async function post(api, path, body) {
  try {
    return await fetch(api + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new LicenseError('ReviewDrop couldn’t reach Dodo Payments. Check the connection and try again.', 'network');
  }
}

// what Dodo lists for this activation: the app and the system, nothing about the person
function instanceName() {
  const os = String(globalThis.navigator?.userAgentData?.platform || '').replace(/[^\w .-]/g, '').slice(0, 30);
  return `ReviewDrop ${chrome.runtime.getManifest().version}${os ? ` · ${os}` : ''}`;
}

// Activate a license key on this browser. Throws LicenseError with a message to show.
export async function activateKey(raw) {
  const key = cleanKey(raw);
  if (!key) throw new LicenseError('That doesn’t look like a license key. Copy the whole key from the email.', 'format');
  const { license: old } = await chrome.storage.local.get('license');
  if (old?.key === key && old.valid !== false) return old; // already on this browser
  const open = openPlans(await pricing());
  const api = apiFor(open[0]?.checkout);
  const r = await post(api, '/licenses/activate', { license_key: key, name: instanceName() });
  if (r.status === 404) throw new LicenseError('That license key wasn’t found. Check it against the email from Dodo Payments.', 'notfound');
  if (r.status === 403) throw new LicenseError('That key is turned off: its subscription was cancelled, paused or changed to another plan (which emails a new key), or it was refunded.', 'inactive');
  if (r.status === 422) throw new LicenseError('That key is already in use on as many browsers as it allows. Remove it from one (Plan and license, then Remove from this browser) and try again.', 'limit');
  if (!r.ok) throw new LicenseError(`Dodo Payments couldn’t activate it right now (error ${r.status}). Try again in a minute.`, 'server');
  const j = await r.json().catch(() => ({}));
  if (!j?.id) throw new LicenseError('Dodo Payments sent an answer ReviewDrop doesn’t understand. Try again in a minute.', 'server');
  // a key for another product of the same seller doesn't unlock ReviewDrop; the product
  // says which plan it is
  const plans = new Map(open.map((x) => [productOf(x.checkout), x.id]));
  const got = j.product?.product_id;
  if (plans.size && got && !plans.has(got)) {
    post(api, '/licenses/deactivate', { license_key: key, license_key_instance_id: j.id }).catch(() => {});
    throw new LicenseError('That key is for a different product, not ReviewDrop.', 'product');
  }
  // a different key that was here frees its place
  if (old?.key && old.key !== key && old.instance && old.valid !== false) {
    post(old.api || api, '/licenses/deactivate', { license_key: old.key, license_key_instance_id: old.instance }).catch(() => {});
  }
  // only what is needed to check and free it later: no name or email from the answer
  const license = { key, instance: j.id, api, plan: (got && plans.get(got)) || null, activatedAt: Date.now(), checkedAt: Date.now(), valid: true };
  await chrome.storage.local.set({ license });
  return license;
}

// Is the key still good? Once a day while it is on: a cancelled or ended subscription,
// a pause, a hold or a refund turns it off. Every 6 hours while it is off: a subscription
// that resumes turns the same key on again. Being offline or a hiccup at Dodo changes
// nothing; only a clear answer does.
export async function recheckLicense({ force = false } = {}) {
  const { license } = await chrome.storage.local.get('license');
  if (!license?.key) return license || null;
  const every = license.valid === false ? 6 * HOUR : DAY;
  if (!force && Date.now() - (license.checkedAt || 0) < every) return license;
  let r;
  try {
    r = await post(license.api, '/licenses/validate', { license_key: license.key, license_key_instance_id: license.instance || null });
  } catch {
    return license;
  }
  if (!r.ok) return license;
  const j = await r.json().catch(() => null);
  if (typeof j?.valid !== 'boolean') return license;
  const { license: now } = await chrome.storage.local.get('license');
  if (now?.key !== license.key) return now || null; // removed or replaced meanwhile
  const next = { ...now, checkedAt: Date.now(), valid: j.valid };
  // when it went off, for the card ("Your subscription isn't active")
  if (j.valid) delete next.offAt;
  else next.offAt = now.offAt || Date.now();
  await chrome.storage.local.set({ license: next });
  return next;
}

// Remove the license from this browser; Dodo frees its place for another one.
export async function removeLicense() {
  const { license } = await chrome.storage.local.get('license');
  if (!license) return;
  if (license.instance && license.valid !== false) {
    // frees the browser, not the subscription: that keeps running until it is cancelled
    const r = await post(license.api, '/licenses/deactivate', { license_key: license.key, license_key_instance_id: license.instance });
    // 403/404: Dodo no longer has it on this browser anyway
    if (!r.ok && r.status !== 403 && r.status !== 404) {
      throw new LicenseError(`Dodo Payments couldn’t free this browser right now (error ${r.status}). Try again in a minute.`, 'server');
    }
  }
  await chrome.storage.local.remove('license');
}

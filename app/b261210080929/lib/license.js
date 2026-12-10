// Trial and license.
//
// ReviewDrop is a subscription through Dodo Payments, by the month or by the year (one
// Dodo product each), and it starts with a 7-day free trial. With trialAtCheckout (the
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
  if (Number.isInteger(raw.trialDays) && raw.trialDays >= 1 && raw.trialDays <= 30) p.trialDays = raw.trialDays;
  if (typeof raw.trialAtCheckout === 'boolean') p.trialAtCheckout = raw.trialAtCheckout;
  if ('promo' in raw) p.promo = cleanPromo(raw.promo);
  if (typeof raw.freeReviewers === 'boolean') p.freeReviewers = raw.freeReviewers;
  if (Number.isInteger(raw.freeReviews) && raw.freeReviews >= 0 && raw.freeReviews <= FREE_MAX) p.freeReviews = raw.freeReviews;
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
// Before a trial or a plan (Dodo's trial, started at checkout), the first few of your own
// files open for review free (pricing `freeReviews`). The files that used one are kept in
// local and sync storage under `freeReviews` ({ ids: [...] }, oldest first); either copy
// counts, and a file on the list opens again free.
const FREE_KEY = 'freeReviews';
const FREE_MAX = 20;
export async function freeReviewIds() {
  const [l, s] = await Promise.all([
    chrome.storage.local.get(FREE_KEY).then((r) => r[FREE_KEY], () => null),
    chrome.storage.sync.get(FREE_KEY).then((r) => r[FREE_KEY], () => null),
  ]);
  const ids = [];
  for (const x of [...(Array.isArray(l?.ids) ? l.ids : []), ...(Array.isArray(s?.ids) ? s.ids : [])]) {
    if (typeof x === 'string' && x && x.length <= 300 && !ids.includes(x)) ids.push(x);
  }
  return ids.slice(0, FREE_MAX);
}

// A file opening for review uses one of the `total` free reviews: 'had' (it has one
// already), 'new' (it took one now) or false (they're all used).
export async function useFreeReview(id, total) {
  if (!id || typeof id !== 'string') return false;
  const ids = await freeReviewIds();
  if (ids.includes(id)) return 'had';
  if (ids.length >= total) return false;
  ids.push(id);
  await chrome.storage.local.set({ [FREE_KEY]: { ids } });
  await chrome.storage.sync.set({ [FREE_KEY]: { ids } }).catch(() => {});
  return 'new';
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
  const ids = freeOn ? await freeReviewIds() : [];
  return {
    state,
    pricing: p,
    trialDays: p.trialDays,
    daysLeft: t.daysLeft,
    day: t.day,
    free: { on: freeOn, total: p.freeReviews, used: Math.min(ids.length, p.freeReviews), left: freeOn ? Math.max(0, p.freeReviews - ids.length) : 0, ids },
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

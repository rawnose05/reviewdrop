// The plans: the free trial, the two subscriptions and the paywall.
//
// Laid out like the paywall reference the user picked: a big "Our plans" title, a trial
// card with a round icon, two plan cards with hand-cut outlines and radio checks (the
// chosen one outlined in the accent colour, with a shape in its corner), one white
// button, and the renewal terms under it. Drawn in ReviewDrop's colours with DM Sans;
// the corner shape is ReviewDrop's own: a drip with a falling drop.
import { h, btn, icon, dialog, toast, confirmDialog } from './ui.js';
import { brandMark, accountButton } from './home.js';
import { checkoutUrl, activateKey, removeLicense, recheckLicense, refreshPricing, openPlans, perMonth, yearlySaving } from '../lib/license.js';
import { SITE } from '../lib/config.js';

const PRIVACY = `${SITE}privacy`;
export const daysText = (st) => (st.daysLeft <= 1 ? 'Last day' : `${st.daysLeft} days left`);
const freeWhat = (st) => (st.trialDays === 7 ? 'free week' : 'free trial');
const planName = (plan) => (plan?.per === 'year' ? 'Yearly' : 'Monthly');
const each = (per) => (per === 'year' ? 'a year' : 'a month');
// A trial to start at Dodo's checkout (no key here, never had one): the button says so.
// trialDays 0: no trial, the plans subscribe at once.
const trialToStart = (st) => st.state === 'start' && !st.license && st.trialDays > 0;
// free reviews: "3 free reviews", and " this month" for a month's
const reviews = (n) => `${n} free ${n === 1 ? 'review' : 'reviews'}`;
const thisMonth = (free) => (free?.monthly ? ' this month' : '');
// the day a month's free reviews come back ("1 Jan")
const againOn = (free) => new Date(free.again).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
// the day a trial started now ends, as Dodo's checkout says it ("from 17 Dec")
const trialEnd = (st) => new Date(Date.now() + st.trialDays * 86_400_000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
// the launch code, when it is for this plan (or any) and its plan can be bought
function promoFor(p, planId) {
  const c = p?.promo;
  if (!c) return null;
  const open = openPlans(p);
  if (c.plan) return c.plan === (planId ?? c.plan) && open.some((x) => x.id === c.plan) ? c : null;
  return open.length ? c : null;
}
let seq = 0;

// ------------------------------------------------------------------ shapes
const NS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs, ...kids) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v));
  el.append(...kids);
  return el;
}
// A hand-cut outline: straight top and bottom, the sides bowed out a little and a touch
// off square. Stretched to the card; the stroke keeps its width (non-scaling).
const EDGE = 'M1.4 0.6L98.9 0Q100.7 50 98.5 100L1.7 99.5Q-0.6 50 1.4 0.6Z';
const edge = () => svg('svg', { class: 'po-edge', viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, svg('path', { d: EDGE, 'vector-effect': 'non-scaling-stroke' }));
// The corner shape: a drip poured over the top right corner, its foot a wave with three
// runs of it, each narrowing to a neck and swelling into a round drop. Drawn to the card's
// corner (x 120 = its right edge, y 0 its top) in pieces that move on their own (app.css):
// the pour along the edge, then the runs, each starting inside the pour so they meet
// without a seam. Choosing a plan pours it in; choosing the other pulls it back up.
const POUR = 'M4 0H120V32C119 39 103 37 102 46H90V44C90 32 67.5 30 67.5 40V42H54.5V36C54.5 25 35 24 35 32V34H25V26C25 14 14 6 4 0Z';
const RUNS = {
  l: 'M35 30V37C35 39 37 40.5 37 43A7 7 0 0 1 23 43C23 40.5 25 39 25 37V30Z',
  r: 'M102 40V50C102 53 103.5 55 103.5 58.5A7.5 7.5 0 0 1 88.5 58.5C88.5 55 90 53 90 50V40Z',
  m: 'M67.5 36V78C67.5 81 69.5 83.5 69.5 87.5A8.5 8.5 0 0 1 52.5 87.5C52.5 83.5 54.5 81 54.5 78V36Z',
};
const drip = () =>
  svg('svg', { class: 'po-drip', viewBox: '0 0 120 120', 'aria-hidden': 'true' },
    svg('path', { class: 'pour', d: POUR }),
    ...Object.entries(RUNS).map(([k, d]) => svg('path', { class: `run run-${k}`, d })));
// The longest run keeps letting go of a drop: it swells out of the run's round end, falls
// and lands on the card's bottom edge, again and again (a teardrop pointed at the top).
const DROP = 'M5.5 0C7.9 4 11 7.6 11 12A5.5 5.5 0 0 1 0 12C0 7.6 3.1 4 5.5 0Z';
const fall = () =>
  h('span', { class: 'po-fall', 'aria-hidden': 'true' },
    h('span', { class: 'po-drop' }, svg('svg', { viewBox: '0 0 11 17.5' }, svg('path', { d: DROP }))));

// ------------------------------------------------------------------ actions
// Dodo's checkout in a new tab. ReviewDrop unlocks by itself once the trial has started
// (or the payment is through).
async function buy(planId, st) {
  const url = await checkoutUrl(planId);
  if (!url) return toast('Plans aren’t open yet. Try again later.', { kind: 'error' });
  await chrome.tabs.create({ url });
  const promo = promoFor(st?.pricing, planId);
  const code = promo ? ` Enter ${promo.code} there under “Have a discount code?”.` : '';
  // (with a trial used up before, checkout takes the first payment at once)
  const done = st && trialToStart(st) ? 'ReviewDrop unlocks by itself as soon as checkout is done.' : 'ReviewDrop unlocks by itself once you’ve paid.';
  const t = toast(`Checkout is open in a new tab.${code} ${done}`, { kind: 'ok', timeout: promo ? 10000 : 7000 });
  t?.classList.add('checkout-toast'); // goes as soon as ReviewDrop unlocks (main.js)
}

// The launch code with a copy button: Dodo's checkout takes it under "Have a discount
// code?" (a payment link can't bring it along).
function promoRow(promo) {
  const label = h('span', null, 'Copy');
  const copy = h('button', { type: 'button', class: 'pw-promo-copy', 'aria-label': `Copy the code ${promo.code}` }, icon('copy', 14), label);
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(promo.code);
      label.textContent = 'Copied';
    } catch {
      label.textContent = 'Select it';
    }
  });
  return h(
    'div',
    { class: 'pw-promo' },
    h('span', { class: 'pw-promo-ic' }, icon('tag', 18)),
    h('div', { class: 'pw-promo-text' }, h('b', { class: 'pw-promo-code' }, promo.code), h('p', null, `${promo.text} Enter it at checkout.`)),
    copy
  );
}

async function remove(close) {
  const ok = await confirmDialog({
    title: 'Remove the license from this browser?',
    message: 'ReviewDrop locks here, and the key is free for another browser. Your subscription keeps running until you cancel it. You can enter the key again any time.',
    confirm: 'Remove',
  });
  if (!ok) return;
  try {
    await removeLicense();
    toast('License removed from this browser');
    close?.();
  } catch (e) {
    toast(e.message, { kind: 'error' });
  }
}

// a subscription that was off: ask Dodo again now (a resumed one comes back on)
async function checkAgain(el) {
  el.disabled = true;
  const r = await recheckLicense({ force: true }).catch(() => null);
  el.disabled = false;
  if (r && r.valid === false) toast('Your subscription still isn’t active. A new plan’s key comes by email: enter that one.', { kind: 'error', timeout: 7000 });
}

// "Enter license key": paste the key from the email. Errors show right under the field.
function keyEntry({ onDone }) {
  const id = `plan-key-${++seq}`;
  const input = h('input', { class: 'input mono', id, placeholder: 'Paste your license key', autocomplete: 'off', spellcheck: false, 'aria-describedby': `${id}-err` });
  const err = h('p', { class: 'inline-error hidden', id: `${id}-err`, role: 'alert' });
  const go = btn({ label: 'Unlock', kind: 'primary', type: 'submit' });
  const label = go.querySelector('.btn-label');
  const form = h('form', { class: 'plan-key hidden' }, h('label', { class: 'field-label', for: id }, 'License key'), h('div', { class: 'plan-key-row' }, input, go), err);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.classList.add('hidden');
    go.disabled = true;
    label.textContent = 'Unlocking…';
    try {
      await activateKey(input.value); // the app sees the license and says thank you
      onDone?.();
    } catch (x) {
      err.replaceChildren(icon('warn', 13), h('span', null, x.message));
      err.classList.remove('hidden');
      input.focus();
      input.select();
    } finally {
      go.disabled = false;
      label.textContent = 'Unlock';
    }
  });
  form.open = () => {
    form.classList.remove('hidden');
    input.focus();
  };
  return form;
}

// ------------------------------------------------------------------ parts
// The card on top: where the trial (or the subscription) stands, with a round icon.
function noteCard(st, { file } = {}) {
  const p = st.pricing;
  const off = st.license && !st.license.valid;
  let ic, title, text;
  if (st.state === 'licensed') {
    const since = st.license.activatedAt ? `, since ${new Date(st.license.activatedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}` : '';
    ic = 'checkCircle';
    title = 'ReviewDrop is unlocked';
    text = `Key ${st.license.masked} on this browser${since}.`;
  } else if (off) {
    ic = 'warn';
    title = 'Your subscription isn’t active';
    text = 'It was cancelled or paused, or a payment didn’t go through. Changed plans? Enter the new key from your email.';
  } else if (st.state === 'off') {
    ic = 'bolt';
    title = 'Free for now';
    text = p.trialAtCheckout ? 'All of ReviewDrop is free until plans open.' : `All of ReviewDrop is free until plans open. Your ${st.trialDays} free days start then, no card needed.`;
  } else if (st.state === 'expired') {
    ic = 'lock';
    title = `Your ${freeWhat(st)} is over`;
    text = `${file?.name ? `“${file.name}” is yours. ` : ''}Pick a plan to keep reviewing your own files.${p.freeReviewers ? ' Files people send you stay free.' : ''}`;
  } else if (st.state === 'start' && !(st.trialDays > 0)) {
    // no trial: a plan unlocks at once. Before it, the free reviews (a month's, or once)
    const people = p.freeReviewers ? ' Files people send you stay free.' : '';
    const free = st.free?.on ? st.free : null;
    if (free?.left > 0) {
      ic = 'bolt';
      title = `${reviews(free.left)} left${thisMonth(free)}`;
      text = `${free.monthly ? `Review ${free.total} of your own files free every month` : free.total === 1 ? 'Your first review is free' : `Your first ${free.total} reviews are free`}, no card needed. For unlimited reviews, pick a plan.${people}`;
    } else if (free) {
      ic = 'bell';
      title = free.monthly ? `This month’s ${reviews(free.total)} are used` : free.total === 1 ? 'Your free review is used' : `Your ${reviews(free.total)} are used`;
      text = `${file?.name ? `To review “${file.name}” now, pick a plan.` : 'Pick a plan to review more of your own files.'} ${free.monthly ? `The ones you reviewed free still open free, and ${free.total} more come on ${againOn(free)}.` : free.total === 1 ? 'The file you reviewed still opens free.' : `The ${free.total} you reviewed still open free.`}${people}`;
    } else {
      ic = 'bolt';
      title = 'Unlimited reviews';
      text = `${file?.name ? `“${file.name}” is yours: pick a plan to review it. ` : ''}Review all your own files, as many as you like. Cancel anytime.${people}`;
    }
  } else if (st.state === 'start') {
    // the trial is Dodo's: it starts at checkout, with a card, and bills when it ends.
    // Dodo gives each person one trial per plan ("Prevent trial misuse"): someone who had
    // one pays at checkout
    const trial = `${st.trialDays} days free, one trial per person. Nothing is charged before ${trialEnd(st)}, and you can cancel anytime until then.${p.freeReviewers ? ' Files people send you stay free.' : ''}`;
    const free = st.free?.on ? st.free : null;
    if (free?.left > 0) {
      // before it, the first few of your own files open free, no card
      ic = 'bolt';
      title = `${free.left} free ${free.left === 1 ? 'review' : 'reviews'} left`;
      text = `${free.total === 1 ? 'Your first review is free' : `Your first ${free.total} reviews are free`}, no card needed. After that, start your ${st.trialDays}-day free trial (one per person) or pick a plan.${p.freeReviewers ? ' Files people send you stay free.' : ''}`;
    } else if (free) {
      ic = 'bell';
      title = free.total === 1 ? 'Your free review is used' : `Your ${free.total} free reviews are used`;
      text = `${file?.name ? `To review “${file.name}”, start your free trial.` : 'Start your free trial to review more of your own files.'} ${free.total === 1 ? 'The file you reviewed still opens free.' : `The ${free.total} you reviewed still open free.`} ${trial}`;
    } else {
      ic = 'bell';
      title = 'A stress-free trial';
      text = `${file?.name ? `“${file.name}” is yours: start your trial to review it. ` : ''}${trial}`;
    }
  } else {
    ic = 'bell';
    title = 'A stress-free trial';
    text = `Day ${st.day} of ${st.trialDays}, no card needed.${p.freeReviewers ? ' After it, files people send you stay free.' : ''}`;
  }
  return h(
    'div',
    { class: `pw-note${off ? ' warn' : ''}${st.state === 'licensed' ? ' ok' : ''}` },
    h('span', { class: 'pw-note-ic' }, icon(ic, 20)),
    h('div', { class: 'pw-note-text' }, h('b', null, title), h('p', null, text))
  );
}

// One plan card. A radio when there is a choice; `on` alone for the plan you have.
function planOption(plan, { name, checked, saving, own } = {}) {
  const year = plan.per === 'year';
  const offer = own ? 'Your plan' : year ? (saving > 0 ? `Save ${saving}%` : 'Best value') : 'Cancel anytime';
  const pm = year ? perMonth(plan) : null;
  const note = own ? 'Renews until you cancel' : year ? (pm ? `Just ${pm} a month` : 'Billed once a year') : 'Billed every month';
  const kids = [
    edge(),
    drip(),
    fall(),
    h('span', { class: 'po-radio', 'aria-hidden': 'true' }, icon('check', 14)),
    h(
      'span',
      { class: 'po-body' },
      h('span', { class: 'po-name' }, planName(plan)),
      h('span', { class: 'po-offer' }, offer),
      h('span', { class: 'po-price' }, `${plan.price} ${each(plan.per)}.`),
      h('span', { class: 'po-note' }, note)
    ),
  ];
  if (own) return h('div', { class: 'po on', dataset: { plan: plan.id } }, kids);
  const input = h('input', { type: 'radio', class: 'po-input sr', name, value: plan.id, checked: !!checked, 'aria-label': `${planName(plan)}: ${plan.price} ${each(plan.per)}, ${note.toLowerCase()}` });
  return h('label', { class: 'po', dataset: { plan: plan.id } }, input, kids);
}

// ------------------------------------------------------------------ the plans
// where: 'dialog' (from the trial chip or the account menu) or 'wall'. Until a plan has
// a payment link (state 'off') it shows what's coming and the button waits; everything
// is free till then.
export function planCard(app, st, { where = 'dialog', close, file } = {}) {
  const p = st.pricing;
  const licensed = st.state === 'licensed';
  const soon = st.state === 'off';
  const open = openPlans(p);
  // the plans to show: the ones open to buy, or, before any is, all of them; yearly first
  const plans = (soon ? p.plans : open).slice().sort((a, b) => (b.per === 'year') - (a.per === 'year'));
  const saving = yearlySaving(p.plans);
  const key = licensed || soon ? null : keyEntry({ onDone: () => where === 'dialog' && close?.() });
  const parts = [h('h1', { class: 'pw-title' }, licensed ? 'Your plan' : 'Our plans'), noteCard(st, { file })];

  let cta = null;
  if (licensed) {
    const mine = p.plans.find((x) => x.id === st.license.plan);
    parts.push(h('div', { class: 'pw-plans' }, mine ? planOption(mine, { own: true }) : null));
    if (p.portal) cta = h('a', { class: 'pw-cta', href: p.portal, target: '_blank', rel: 'noopener' }, 'Manage subscription', icon('external', 14));
  } else {
    const name = `plan-${++seq}`;
    const group = h(
      'div',
      { class: 'pw-plans', role: 'radiogroup', 'aria-label': 'Plans' },
      plans.map((x, i) => planOption(x, { name, checked: i === 0, saving }))
    );
    parts.push(group);
    const promo = soon ? null : promoFor(p);
    if (promo) parts.push(promoRow(promo));
    const chosen = () => plans.find((x) => x.id === group.querySelector('.po-input:checked')?.value) || plans[0];
    const label = h('span', { class: 'btn-label' });
    cta = h('button', { type: 'button', class: 'pw-cta' }, label);
    const trial = !soon && trialToStart(st);
    const sync = () => {
      const c = chosen();
      label.textContent = soon ? 'Plans open soon' : trial ? `Start ${st.trialDays}-day free trial` : `Subscribe for ${c.price} ${each(c.per)}`;
      terms.textContent = soon
        ? 'Plans renew automatically until you cancel. Cancel anytime.'
        : trial
          ? `${st.trialDays} days free, then ${c.price} ${each(c.per)}, renewing until you cancel. Checkout asks for a card; cancel before ${trialEnd(st)} and you aren’t charged. One free trial per person: if you’ve had one, you pay at checkout. Secure checkout by Dodo Payments; your key also comes by email.`
          : `Your plan renews automatically every ${c.per} until you cancel. Cancel anytime. Secure checkout by Dodo Payments; your key also comes by email.`;
    };
    const terms = h('p', { class: 'pw-terms' });
    group.addEventListener('change', sync);
    if (soon) cta.disabled = true;
    else {
      cta.addEventListener('click', () => buy(chosen()?.id, st));
      cta.setAttribute('autofocus', '');
    }
    parts.push(cta, terms);
    cta = null;
    sync();
  }
  if (cta) parts.push(cta);

  // the small links: a key from the email, privacy, and leaving
  const links = [];
  if (key) links.push(h('button', { type: 'button', class: 'linkbtn', onClick: () => key.open() }, 'Enter license key'));
  if (st.license && !st.license.valid) links.push(h('button', { type: 'button', class: 'linkbtn', onClick: (e) => checkAgain(e.currentTarget) }, 'Check again'));
  if (licensed) links.push(h('button', { type: 'button', class: 'linkbtn danger', onClick: () => remove(close) }, 'Remove from this browser'));
  links.push(h('a', { class: 'linkbtn', href: PRIVACY, target: '_blank', rel: 'noopener' }, 'Privacy policy'));
  if (where === 'dialog') links.push(h('button', { type: 'button', class: 'linkbtn', onClick: () => close?.(), autofocus: licensed || soon ? '' : null }, licensed || soon ? 'Done' : 'Not now'));
  if (licensed && !p.portal) parts.push(h('p', { class: 'pw-terms' }, 'To cancel or change your plan, use the link in your receipt email from Dodo Payments.'));
  parts.push(h('div', { class: 'pw-links' }, links), key);
  // pw-dialog / pw-wall: a bare `dialog` class would pull in the dialog box styles
  return h('div', { class: `pw pw-${where}` }, parts);
}

// The plans as a dialog, from the trial chip or the account menu. The price list is read
// again first when it's over a minute old (plans may have opened, a code changed), waiting
// a moment at most.
export async function openPricing(app) {
  const wasWall = app.view instanceof PaywallView;
  await Promise.race([refreshPricing({ maxAge: 60_000 }).catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
  const st = await app.updateLicense();
  if (!st) return null;
  // the plans opened just now: they fill the screen in place of your own files already
  if (!wasWall && app.view instanceof PaywallView) return null;
  let d = null;
  const close = () => d?.close();
  d = dialog({ title: 'ReviewDrop plans', body: planCard(app, st, { where: 'dialog', close }), head: false, cls: 'plans', width: 440, onClose: () => app.planOpen === close && (app.planOpen = null) });
  app.planOpen = close;
  return d;
}

// Home's top bar during the trial: days left, and the plans one click away. Before plans
// open: "Free for now", with the same screen behind it.
export function trialChip(app) {
  const st = app.lic;
  if (st?.state === 'off')
    return h('button', { type: 'button', class: 'chip trial-chip', title: 'ReviewDrop is free for now: see the plans', onClick: () => openPricing(app) }, icon('bolt', 13), h('span', null, 'Free for now'));
  // free reviews before a plan (or the trial): how many are left, then the plans, one
  // click away
  if (st?.free?.on && app.locked) {
    const left = st.free.left;
    const used = st.free.monthly ? 'This month’s free reviews are used' : 'Your free reviews are used';
    return h(
      'button',
      { type: 'button', class: `chip trial-chip${left <= 1 ? ' soon' : ''}`, title: left ? `Your free reviews${thisMonth(st.free)}: see the plans` : `${used}: see the plans`, onClick: () => openPricing(app) },
      icon(left ? 'bolt' : 'bell', 13),
      h('span', null, left ? `${reviews(left)} left` : st.trialDays > 0 ? 'Start free trial' : 'Get unlimited')
    );
  }
  if (st?.state !== 'trial') return null;
  return h(
    'button',
    { type: 'button', class: `chip trial-chip${st.daysLeft <= 2 ? ' soon' : ''}`, title: 'Your free trial: see the plans', onClick: () => openPricing(app) },
    icon('clock', 13),
    h('span', null, daysText(st))
  );
}

// "Plan and license" in the account menu
export function planMenuItem(app) {
  const st = app.lic;
  if (!st) return null;
  const mine = st.license?.plan && st.pricing.plans.find((x) => x.id === st.license.plan);
  const hint = st.state === 'licensed' ? (mine ? planName(mine) : 'Unlocked') : st.state === 'trial' ? daysText(st) : st.state === 'off' ? 'Free for now' : st.state === 'start' ? (st.license ? 'Not active' : st.free?.on && st.free.left ? `${st.free.left} free${st.free.monthly ? ' this month' : ` review${st.free.left === 1 ? '' : 's'}`}` : st.trialDays > 0 ? 'Free trial' : 'See plans') : 'Trial over';
  return { label: 'Plan and license', icon: 'key', hint, onClick: () => openPricing(app) };
}

// Without a license or a trial running here (the one counted here is over, or Dodo's is
// still to start): the plans, in place of the screen. `file`: your own file or folder
// that was asked for.
export class PaywallView {
  constructor(app, { file } = {}) {
    this.app = app;
    this.file = file || null;
    this.el = h('div', { class: 'view' });
  }
  mount() {
    this.render();
    // the price list, read again when it's over a minute old; a change draws this again
    refreshPricing({ maxAge: 60_000 }).catch(() => {});
  }
  // the license or the price list changed while this screen was open, with the same state:
  // draw it again only when the prices themselves changed (keeps the chosen plan otherwise)
  onLicense(st) {
    if (JSON.stringify(st?.pricing) !== this.drawn) this.render();
  }
  render() {
    const app = this.app;
    const st = app.lic;
    this.drawn = JSON.stringify(st.pricing);
    this.el.replaceChildren(
      h('header', { class: 'topbar' }, h('div', { class: 'brand' }, brandMark(), h('span', { class: 'brand-name' }, 'ReviewDrop')), app.account ? accountButton(app) : null),
      h(
        'div',
        { class: 'scroll' },
        h(
          'div',
          { class: 'paywall' },
          planCard(app, st, { where: 'wall', file: this.file }),
          this.rows(st)
        )
      )
    );
  }
  // Ways on that stay free: back to your files (with free reviews, the ones you reviewed
  // still open), and the files people send you.
  rows(st) {
    const app = this.app;
    const row = (ic, title, sub, onClick) =>
      h(
        'button',
        { type: 'button', class: 'row', onClick },
        h('span', { class: 'row-ic' }, icon(ic, 15)),
        h('span', { class: 'row-main' }, h('div', { class: 'row-title' }, title), h('div', { class: 'row-sub' }, sub)),
        h('span', { class: 'row-end' }, icon('chevronRight', 14))
      );
    const rows = [];
    if (app.freeMode) rows.push(row('home', 'Back to your files', st.free.monthly ? 'The files you reviewed free still open' : st.free.used === 1 ? 'The file you reviewed free still opens' : `The ${st.free.used} you reviewed free still open`, () => app.go('#/')));
    if (st.pricing.freeReviewers && app.account) rows.push(row('folderShared', 'Files people send you stay free', 'Open their review link, or find the file in Shared with me', () => app.go('#/f/shared')));
    return rows.length ? h('div', { class: 'rows' }, rows) : null;
  }
}

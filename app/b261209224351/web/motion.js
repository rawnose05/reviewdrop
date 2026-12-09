// A little more motion on the web: comments and files come in the first time they appear
// on a screen (in a short stagger when the screen opens, one by one after that), never
// again when a list redraws. The motion itself is in web.css, which turns it off for
// people who ask their system for less motion.
const KEYS = [
  ['.c-item', 'id'], // comments (app/review.js)
  ['.card', 'fileId'], // files in a folder's grid (app/folder.js)
];
const STAGGER = 10; // items that open with a screen come in one after another, up to this many

let screen = null;
let seen = new Map();
let opening = 0;

function mark(el) {
  for (const [sel, key] of KEYS) {
    if (!el.matches?.(sel)) continue;
    const id = el.dataset[key];
    if (!id) return;
    if (!seen.has(sel)) seen.set(sel, new Set());
    const set = seen.get(sel);
    if (set.has(id)) return;
    const withScreen = set.size === 0 || performance.now() < opening;
    set.add(id);
    if (withScreen) {
      // the list as the screen opens: one after another
      if (!opening) opening = performance.now() + 600;
      el.style.setProperty('--i', String(Math.min(set.size - 1, STAGGER)));
      el.classList.add('rd-in');
    } else {
      el.classList.add('rd-new');
    }
    el.addEventListener('animationend', () => el.classList.remove('rd-in', 'rd-new'), { once: true });
    return;
  }
}

function scan(node) {
  if (node.nodeType !== 1) return;
  mark(node);
  for (const [sel] of KEYS) node.querySelectorAll(sel).forEach(mark);
}

export function startMotion(root = document.getElementById('app')) {
  if (!root || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  new MutationObserver((records) => {
    // the app's screens sit in one holder (app/main.js): a new one starts afresh
    const cur = root.querySelector(':scope > .view')?.firstElementChild || null;
    if (cur !== screen) {
      screen = cur;
      seen = new Map();
      opening = 0;
    }
    for (const r of records) for (const n of r.addedNodes) scan(n);
  }).observe(root, { childList: true, subtree: true });
}

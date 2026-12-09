// The ReviewDrop web app starts here: the browser stand-ins first (web/shim.js), then the
// background (web/background.js), the video helper (sw.js), and the app itself (app/main.js).
import { ready } from './shim.js';

await ready;
const { getToken } = await import('../lib/auth.js');
const { endpoints } = await import('../lib/config.js');
await import('./background.js');

// The video helper asks this page for the Google token whenever it fetches from Drive.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', async (e) => {
    const port = e.ports?.[0];
    if (e.data?.type !== 'rd:token' || !port) return;
    try {
      const t = await getToken({ force: !!e.data.force });
      const ep = await endpoints();
      port.postMessage({ ok: true, token: t.access_token, api: ep.api, dev: ep.dev });
    } catch (err) {
      port.postMessage({ ok: false, error: err?.message || String(err), code: err?.code || 'auth' });
    }
  });
  navigator.serviceWorker.startMessages?.();
  await startWorker();
}

// Videos play through the helper, so it should be serving this page before the app opens
// one: the first visit waits for it to start (a moment), a hard reload asks it to take the
// page over. Without it the review falls back to copying the file first (app/review.js).
async function startWorker() {
  try {
    const reg = await navigator.serviceWorker.register(new URL('../../sw.js', import.meta.url), { updateViaCache: 'none' });
    if (navigator.serviceWorker.controller) return;
    const active = reg.active || (await withTimeout(navigator.serviceWorker.ready, 4000))?.active;
    if (navigator.serviceWorker.controller) return;
    const took = new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    active?.postMessage({ type: 'rd:claim' });
    await withTimeout(took, 3000);
  } catch (e) {
    console.warn('ReviewDrop: the video helper did not start', e);
  }
}
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}

// A review link (r/ on this site) lands here as #/r/<file>?link=1 or #/f/<folder>?link=1:
// the screen that asks for the file then opens Google's file picker on it by itself, once
// (app/picker.js pickIfLinked), so all that is left is Select.
{
  const m = /^#\/(r|f)\/([\w-]{10,200})\?(.*)$/.exec(location.hash);
  const q = new URLSearchParams(m?.[3] || '');
  if (m && q.get('link') === '1') {
    q.delete('link');
    const rest = q.toString();
    history.replaceState(null, '', `#/${m[1]}/${m[2]}${rest ? `?${rest}` : ''}`);
    await chrome.storage.session.set({ linkOpen: { id: m[2], at: Date.now() } });
  }
}

// a little more motion than the add-on (web/motion.js, web.css), then the app
const { startMotion } = await import('./motion.js');
startMotion();
await import('../app/main.js');
requestAnimationFrame(() => {
  const boot = document.querySelector('.boot');
  boot?.classList.add('gone');
  setTimeout(() => boot?.remove(), 300);
});

// The printable notes page (report.html) on the web: the same page as in the add-on, after
// the browser stand-ins have read the notes the review left for it (storage.session).
import { ready } from './shim.js';

await ready;
await import('../app/report.js');

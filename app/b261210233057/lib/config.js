// Shared constants. Endpoints can be pointed at a local fake Drive for tests
// by putting {dev:{api, upload, auth, revoke}} in chrome.storage.local.

export const GOOGLE = {
  api: 'https://www.googleapis.com',
  upload: 'https://www.googleapis.com',
  auth: 'https://accounts.google.com',
  revoke: 'https://oauth2.googleapis.com/revoke',
};

// Sign-in asks for the person's name and picture (to sign their notes) and for
// `drive.file`: only the Drive files they choose for ReviewDrop (in Google's file
// picker) or upload with it. That is a non-sensitive scope, so Google lets anyone sign
// in without a tester list or a review of the app.
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const SCOPES = ['openid', 'email', 'profile', DRIVE_SCOPE];
// "Show my whole Drive": an extra Google permission, so ReviewDrop lists every folder and
// file like Google Drive does. It is a "restricted" scope: until Google has approved
// ReviewDrop for it (store/google-verification.md), Google shows its "hasn't verified
// this app" screen first (Advanced, then Go to ReviewDrop), so it is asked only when
// someone presses that button. Once Google has approved it, pricing.json's
// `wholeDriveApproved` (PRICING below) makes sign-in ask for it in the same window.
export const FULL_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
// the scopes in a token's `scope` answer (space-separated)
export const hasScope = (scope, s) => String(scope || '').split(/\s+/).includes(s);

// Live notes: everyone who opens the same Drive file in ReviewDrop sees its notes
// as they are written. They sync through a Firebase Realtime Database in the ReviewDrop
// Google project (lib/live.js), signed in with the same Google sign-in.
// The apiKey only names the project to Firebase sign-in (it is not a secret).
export const FIREBASE = {
  apiKey: 'AIzaSyDLNd7fhByip-IdBNuA4r6ezD0Atg2y2Lg',
  db: 'https://reviewdrop-516822-default-rtdb.asia-southeast1.firebasedatabase.app',
};

// Email alerts: the ReviewDrop alerts service (alerts/ in the repo, a Cloudflare Worker).
// It emails the people who turned alerts on for a video when someone else leaves a note
// there. Empty: there is no service yet, and nothing about email alerts shows.
export const ALERTS = {
  api: '',
};

// The ReviewDrop website (store/site/, on Cloudflare Pages). The old address,
// rawnose05.github.io/reviewdrop/, still serves the same pages and forwards here.
export const SITE = 'https://reviewdrop.app/';

// Google's file picker, hosted on the ReviewDrop site (store/site/pick/): Google's
// picker script can't run inside an extension page. The picker key is limited to the
// Picker API on the ReviewDrop site; appId is the Google project's number, so the files
// people pick are opened for ReviewDrop.
export const PICKER = {
  apiKey: 'AIzaSyBnKO7uu7_6AWUUPaQRUvFbyuyicXBbbmQ',
  appId: '284346317263',
  page: `${SITE}pick/`,
};

// The built-in Google sign-in (the ReviewDrop project's own "Web application"
// client). Anyone can press "Continue with Google" without any Cloud setup.
export const DEFAULT_CLIENT_ID = '284346317263-73qqii4fsnfep2v90s1e1srvp4r0m5da.apps.googleusercontent.com';
export const CLOUD_PROJECT = 'reviewdrop-516822';

// The Chrome Web Store page people install ReviewDrop from. Put the item's ID here
// once the store has given it one; a copy installed from the store works it out itself.
export const STORE_ID = '';
export async function storeLink() {
  let id = STORE_ID;
  if (!id) {
    const self = await chrome.management?.getSelf?.().catch(() => null);
    if (self?.installType === 'normal') id = chrome.runtime.id;
  }
  return id ? `https://chromewebstore.google.com/detail/${id}` : null;
}

// Review links work like Frame.io's: a page on the ReviewDrop site
// (store/site/r/index.html) opens the file straight in the visitor's ReviewDrop, or
// shows how to add it. The file ID rides after the #, which browsers never send to
// the site. It opens for anyone the Drive file is shared with.
export const REVIEW_PAGE = `${SITE}r/`;
export async function reviewLink({ id, name, comment, folder = false }) {
  const { reviewPage } = await endpoints();
  const q = new URLSearchParams();
  q.set(folder ? 'd' : 'f', id);
  if (comment && !folder) q.set('c', comment);
  if (name) q.set('n', name);
  return `${reviewPage}#${q}`;
}

// Pricing: a 7-day free trial, then a subscription through Dodo Payments, by the month
// or by the year (lib/license.js). It stays off, with nothing shown or locked, until a
// plan's `checkout` holds the Dodo payment link of its product
// (https://checkout.dodopayments.com/buy/pdt_…). pricing.json on the ReviewDrop
// site (store/site/pricing.json) can change these without a new build.
export const PRICING = {
  // price: as shown on the card, the same as the Dodo product's price; per: month | year
  plans: [
    { id: 'monthly', price: '$6.99', per: 'month', checkout: '' },
    { id: 'yearly', price: '$60', per: 'year', checkout: '' },
  ],
  // Dodo's customer portal, where a subscriber cancels or changes plan:
  // https://customer.dodopayments.com/login/<business id>. Empty: the receipt email's link.
  portal: '',
  // 0: no trial (with trialAtCheckout, the plans' button subscribes; the Dodo products have
  // no trial either)
  trialDays: 7,
  // Where the free trial runs. true: on Dodo's checkout, with a card (the Dodo products
  // have trialDays of trial and charge when it ends); your own files wait until it is
  // started. false: counted here, no card, and the plans after it.
  trialAtCheckout: false,
  // A launch code people type at Dodo's checkout (payment links can't carry one), set up
  // on Dodo as a discount: { code, text (what it gives), plan (the plan id it is for) }.
  promo: null,
  freeReviewers: true, // after the trial, files other people send you still open free
  // Before a trial or a plan (a trial at checkout not started yet), the first this-many of
  // your own files open for review free, no card; each stays free to reopen. Home and
  // folders stay open meanwhile. 0: none, the plans come first.
  freeReviews: 0,
  // true: that many every calendar month (where you are), not once; a file that opened
  // free in an earlier month still reopens free
  freeMonthly: false,
  // Google's approval of ReviewDrop for whole-Drive access. Until then Google warns before
  // that permission, so sign-in asks only for the files people choose and the whole Drive
  // is a button. The day Google approves it, "wholeDriveApproved": true in the site's
  // pricing.json (no new build) makes sign-in ask for the whole Drive in the same Google
  // window, so home lists every folder straight after (people can still untick it), and
  // drops the notes about Google's warning.
  wholeDriveApproved: false,
};
export const PRICING_URL = `${SITE}pricing.json`;
// where Dodo sends the buyer after paying: the page hands the license key to ReviewDrop
export const PAID_PAGE = `${SITE}paid/`;

export const STATUS = [
  { id: 'none', label: 'No status', color: '#2b3342', ink: '#cfd6e2' },
  { id: 'in_progress', label: 'In progress', color: '#ffc94a', ink: '#2a1d00' },
  { id: 'needs_review', label: 'Needs review', color: '#ff8a3d', ink: '#1a0c02' },
  { id: 'changes', label: 'Changes requested', color: '#ff7b80', ink: '#2a0507' },
  { id: 'approved', label: 'Approved', color: '#46e59a', ink: '#062316' },
];
export const STATUS_KEY = 'rd_status';
// when the status property was last set (ISO time), so a client's newer
// Approve / Request changes decision can win over an older status
export const STATUS_AT_KEY = 'rd_status_at';
export const statusOf = (id) => STATUS.find((s) => s.id === id) || STATUS[0];

export const DEFAULT_SETTINGS = {
  fps: 25, // used until the real frame rate is read from the file
  dropFrame: true, // 29.97 / 59.94 shown as drop-frame (00:00:00;00) like Premiere
  tcMode: 'tc', // tc | frames | std
  follow: true, // follow the Drive tab you are looking at
  mediaOnly: true, // hide non-media files in folders
  pollSeconds: 15,
  notify: true, // desktop alerts for new comments, approvals and versions
  smooth: true, // copy the open video to this computer in parts (4K too), for smooth playback
  localName: 'You',
  sort: 'time',
  view: 'grid',
};

export const MEDIA_Q =
  "(mimeType contains 'video/' or mimeType contains 'image/' or mimeType contains 'audio/')";
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

export const FILE_FIELDS = [
  'id', 'name', 'mimeType', 'size', 'modifiedTime', 'createdTime', 'thumbnailLink', 'iconLink',
  'hasThumbnail', 'videoMediaMetadata(width,height,durationMillis)', 'imageMediaMetadata(width,height)',
  'properties', 'headRevisionId', 'webViewLink', 'starred', 'parents', 'driveId',
  'capabilities(canEdit,canComment,canShare,canAddChildren,canDelete,canDownload)',
  'owners(displayName,photoLink,me,emailAddress)', 'sharingUser(displayName,emailAddress,me)',
  'lastModifyingUser(displayName,photoLink,me)',
  'shortcutDetails(targetId,targetMimeType)',
].join(',');

export async function endpoints() {
  let dev = null;
  try {
    ({ dev } = await chrome.storage.local.get('dev'));
  } catch {}
  return {
    api: dev?.api || GOOGLE.api,
    upload: dev?.upload || dev?.api || GOOGLE.upload,
    auth: dev?.auth || GOOGLE.auth,
    revoke: dev?.revoke || GOOGLE.revoke,
    uploadChunk: dev?.uploadChunk || 8 * 1024 * 1024,
    // the copy for smooth playback (lib/smooth.js): its part size, and the room the browser
    // gives the site (the tests use small ones)
    smoothPart: dev?.smoothPart || 0,
    smoothRoom: dev?.smoothRoom || 0,
    reviewPage: dev?.reviewPage || REVIEW_PAGE,
    pricingUrl: dev?.pricingUrl || PRICING_URL,
    paidPage: dev?.paidPage || PAID_PAGE,
    // Firebase sign-in, its token service and the live notes database. A test build
    // never falls back to the real ones: without its own, live notes are off there.
    fbAuth: dev ? dev.fbAuth || '' : 'https://identitytoolkit.googleapis.com',
    fbToken: dev ? dev.fbToken || '' : 'https://securetoken.googleapis.com',
    fbDb: dev ? dev.fbDb || '' : FIREBASE.db,
    fbKey: dev ? dev.fbKey || '' : FIREBASE.apiKey,
    pickerPage: dev ? dev.pickerPage || `${dev.api}/reviewdrop/pick/` : PICKER.page,
    alerts: dev ? dev.alerts || '' : ALERTS.api,
    dev: !!dev,
  };
}

// Where this copy of ReviewDrop runs: the browser add-on, or the website (built from this
// same code by tools/build_web.py, with web/shim.js standing in for the browser's APIs).
// The few things that differ (the side panel, desktop alerts, the update banner) ask here.
export const WEB = typeof location === 'object' && location.protocol !== 'chrome-extension:';

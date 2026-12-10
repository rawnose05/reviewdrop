// One 16px outline icon set (1.5px stroke, currentColor). Filled shapes only
// where the glyph is a solid mark (play, pause, step).
const F = 'fill="currentColor" stroke="none"';

export const ICONS = {
  // ReviewDrop's mark (tools/brand_mark.py)
  logo: `<path fill-rule="evenodd" d="M8 .6L12.4 7.12A5.31 5.31 0 1 1 3.6 7.12ZM7.07 7.97L9.81 9.52A.55 .55 0 0 1 9.81 10.48L7.07 12.03A.55 .55 0 0 1 6.25 11.55L6.25 8.45A.55 .55 0 0 1 7.07 7.97Z" ${F}/>`,
  play: `<path d="M5.2 3.4v9.2a.6.6 0 0 0 .92.5l7.1-4.6a.6.6 0 0 0 0-1L6.12 2.9a.6.6 0 0 0-.92.5z" ${F}/>`,
  pause: `<rect x="4" y="3" width="2.7" height="10" rx=".7" ${F}/><rect x="9.3" y="3" width="2.7" height="10" rx=".7" ${F}/>`,
  stepBack: `<path d="M12 3.9v8.2L6.2 8z" ${F}/><path d="M4.3 3.9v8.2"/>`,
  stepFwd: `<path d="M4 3.9v8.2L9.8 8z" ${F}/><path d="M11.7 3.9v8.2"/>`,
  volume: `<path d="M2.4 6.2h2.3L8 3.6v8.8L4.7 9.8H2.4z" ${F}/><path d="M10.4 5.9a3 3 0 0 1 0 4.2M12.2 4.1a5.6 5.6 0 0 1 0 7.8"/>`,
  mute: `<path d="M2.4 6.2h2.3L8 3.6v8.8L4.7 9.8H2.4z" ${F}/><path d="M10.6 6.1l3.4 3.8M14 6.1l-3.4 3.8"/>`,
  expand: `<path d="M2.8 6V2.8H6M10 2.8h3.2V6M13.2 10v3.2H10M6 13.2H2.8V10"/>`,
  pen: `<path d="M10.8 2.7l2.5 2.5-7.8 7.8-3.1.6.6-3.1z"/><path d="M9.3 4.2l2.5 2.5"/>`,
  arrowTool: `<path d="M3 13L12.6 3.4M7.4 3.2h5.4v5.4"/>`,
  lineTool: `<path d="M3.2 12.8l9.6-9.6"/>`,
  rectTool: `<rect x="2.8" y="3.8" width="10.4" height="8.4" rx="1"/>`,
  ellipseTool: `<ellipse cx="8" cy="8" rx="5.4" ry="4.3"/>`,
  undo: `<path d="M5.6 3.6L2.6 6.6l3 3"/><path d="M2.6 6.6h6.9a3.9 3.9 0 0 1 0 7.8H7.2"/>`,
  trash: `<path d="M2.8 4.5h10.4M6.2 4.5V3h3.6v1.5M4.2 4.5l.6 8.6h6.4l.6-8.6"/>`,
  check: `<path d="M3.2 8.4l3.1 3L12.8 4.8"/>`,
  bell: `<path d="M8 2.3a3.8 3.8 0 0 0-3.8 3.8v2.6c0 .6-.2 1.2-.6 1.7l-.7.9h10.2l-.7-.9a2.8 2.8 0 0 1-.6-1.7V6.1A3.8 3.8 0 0 0 8 2.3z"/><path d="M6.4 13.3a1.7 1.7 0 0 0 3.2 0"/>`,
  reply: `<path d="M6.4 4L2.8 7.5 6.4 11"/><path d="M2.8 7.5h6.3a4 4 0 0 1 4 4v.8"/>`,
  more: `<circle cx="3.6" cy="8" r="1.25" ${F}/><circle cx="8" cy="8" r="1.25" ${F}/><circle cx="12.4" cy="8" r="1.25" ${F}/>`,
  upload: `<path d="M8 10.4V2.9M5.1 5.8L8 2.9l2.9 2.9"/><path d="M2.8 10v2.2c0 .6.4 1 1 1h8.4c.6 0 1-.4 1-1V10"/>`,
  download: `<path d="M8 2.9v7.5M5.1 7.5L8 10.4l2.9-2.9"/><path d="M2.8 10v2.2c0 .6.4 1 1 1h8.4c.6 0 1-.4 1-1V10"/>`,
  folder: `<path d="M2.4 4.3c0-.6.4-1 1-1h3.1l1.4 1.6h4.7c.6 0 1 .4 1 1v6.3c0 .6-.4 1-1 1H3.4c-.6 0-1-.4-1-1z"/>`,
  folderShared: `<path d="M2.4 4.3c0-.6.4-1 1-1h3.1l1.4 1.6h4.7c.6 0 1 .4 1 1v6.3c0 .6-.4 1-1 1H3.4c-.6 0-1-.4-1-1z"/><circle cx="8" cy="8.4" r="1.2"/><path d="M5.9 11.6c.4-.9 1.1-1.3 2.1-1.3s1.7.4 2.1 1.3"/>`,
  video: `<rect x="2" y="3.5" width="12" height="9" rx="1.6"/><path d="M6.8 6.1v3.8L9.9 8z" ${F}/>`,
  image: `<rect x="2" y="3" width="12" height="10" rx="1.6"/><circle cx="6" cy="6.6" r="1.2"/><path d="M2.6 11.6L6 8.7l2.4 2 2-1.6 3 2.4"/>`,
  audio: `<path d="M6 11.4V3.9l6.4-1.3v7.5"/><circle cx="4.5" cy="11.4" r="1.6"/><circle cx="10.9" cy="10.1" r="1.6"/>`,
  file: `<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>`,
  search: `<circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2l3.3 3.3"/>`,
  back: `<path d="M9.8 3.5L5.3 8l4.5 4.5"/>`,
  chevronDown: `<path d="M4.2 6.2L8 10l3.8-3.8"/>`,
  chevronRight: `<path d="M6.2 4.2L10 8l-3.8 3.8"/>`,
  external: `<path d="M9 2.8h4.2V7M13.2 2.8L7.6 8.4"/><path d="M11.6 9.6v2.9c0 .4-.3.7-.7.7H3.5c-.4 0-.7-.3-.7-.7V5.1c0-.4.3-.7.7-.7h2.9"/>`,
  link: `<path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.1-2.1a2.6 2.6 0 0 0-3.7-3.7l-.7.7"/><path d="M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.4 8.9a2.6 2.6 0 0 0 3.7 3.7l.7-.7"/>`,
  settings: `<path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6"/><circle cx="10" cy="4.5" r="1.5"/><circle cx="6" cy="11.5" r="1.5"/>`,
  refresh: `<path d="M13 3.4v3.1H9.9"/><path d="M12.7 6.4A5 5 0 1 0 13 9"/>`,
  compare: `<rect x="2" y="3.5" width="5.2" height="9" rx="1"/><rect x="8.8" y="3.5" width="5.2" height="9" rx="1"/>`,
  star: `<path d="M8 2.6l1.6 3.4 3.7.5-2.7 2.6.7 3.7L8 11l-3.3 1.8.7-3.7-2.7-2.6 3.7-.5z"/>`,
  starOn: `<path d="M8 2.6l1.6 3.4 3.7.5-2.7 2.6.7 3.7L8 11l-3.3 1.8.7-3.7-2.7-2.6 3.7-.5z" fill="currentColor"/>`,
  close: `<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/>`,
  clock: `<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.3"/>`,
  lock: `<rect x="3.3" y="7.2" width="9.4" height="6.3" rx="1.4"/><path d="M5.4 7.2V5.4a2.6 2.6 0 0 1 5.2 0v1.8"/>`,
  key: `<circle cx="5.4" cy="10.6" r="2.6"/><path d="M7.3 8.7l5.2-5.2M10.4 5.6l1.6 1.6M11.9 4.1l1.3 1.3"/>`,
  bolt: `<path d="M8.9 2.2L4 9h3.6l-.7 4.8L11.9 7H8.3z" ${F}/>`,
  range: `<path d="M4.6 3.6H2.7v8.8h1.9M11.4 3.6h1.9v8.8h-1.9"/><path d="M5.8 8h4.4"/>`,
  grid: `<rect x="2.5" y="2.5" width="4.5" height="4.5" rx=".9"/><rect x="9" y="2.5" width="4.5" height="4.5" rx=".9"/><rect x="2.5" y="9" width="4.5" height="4.5" rx=".9"/><rect x="9" y="9" width="4.5" height="4.5" rx=".9"/>`,
  list: `<path d="M5.6 4h7.9M5.6 8h7.9M5.6 12h7.9"/><path d="M2.6 4h.01M2.6 8h.01M2.6 12h.01" stroke-width="2"/>`,
  share: `<circle cx="6" cy="5.4" r="2.4"/><path d="M1.9 13.2c.6-2.3 2.1-3.6 4.1-3.6s3.5 1.3 4.1 3.6"/><path d="M12.4 5.2v4.2M10.3 7.3h4.2"/>`,
  guides: `<rect x="2" y="3" width="12" height="10" rx="1.2"/><rect x="4.6" y="5.3" width="6.8" height="5.4" stroke-dasharray="1.4 1.4"/>`,
  cloud: `<path d="M4.6 12.5h7.1a2.8 2.8 0 0 0 .4-5.6 4 4 0 0 0-7.7-.9 3.3 3.3 0 0 0 .2 6.5z"/>`,
  plus: `<path d="M8 3v10M3 8h10"/>`,
  home: `<path d="M2.8 7.2L8 2.8l5.2 4.4V13a.5.5 0 0 1-.5.5H9.7V10H6.3v3.5H3.3a.5.5 0 0 1-.5-.5z"/>`,
  loop: `<path d="M11 2.8l2 2-2 2"/><path d="M13 4.8H5.6a2.8 2.8 0 0 0-2.8 2.8v.4M5 13.2l-2-2 2-2"/><path d="M3 11.2h7.4a2.8 2.8 0 0 0 2.8-2.8V8"/>`,
  monitor: `<rect x="2" y="2.8" width="12" height="8.4" rx="1.2"/><path d="M5.5 13.5h5M8 11.2v2.3"/>`,
  layers: `<path d="M8 2.5l5.5 3-5.5 3-5.5-3z"/><path d="M2.5 8.2L8 11.2l5.5-3"/><path d="M2.5 10.8L8 13.8l5.5-3"/>`,
  signout: `<path d="M6.5 13.5H3.6a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h2.9"/><path d="M10.5 11l3-3-3-3M13.5 8H6.2"/>`,
  copy: `<rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/><path d="M10.5 5.5V3.6a1 1 0 0 0-1-1H3.6a1 1 0 0 0-1 1v5.9a1 1 0 0 0 1 1h1.9"/>`,
  checkCircle: `<circle cx="8" cy="8" r="5.6"/><path d="M5.5 8.2l1.8 1.7 3.3-3.6"/>`,
  info: `<circle cx="8" cy="8" r="5.6"/><path d="M8 7.4v3.6M8 5.1h.01"/>`,
  warn: `<path d="M8 2.6l5.9 10.4H2.1z"/><path d="M8 6.6v3M8 11.3h.01"/>`,
  print: `<path d="M4.5 5.5v-3h7v3"/><rect x="2.5" y="5.5" width="11" height="5.5" rx="1.2"/><path d="M4.5 9.5h7v4h-7z"/>`,
  keyboard: `<rect x="1.8" y="4" width="12.4" height="8" rx="1.4"/><path d="M4.5 6.6h.01M7 6.6h.01M9.5 6.6h.01M12 6.6h.01M4.6 9.4h6.8"/>`,
  eye: `<path d="M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8s-2.3 4.2-6.2 4.2S1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.8"/>`,
  drive: `<path d="M5.8 2.8h4.4l4 7-2.2 3.4H4l-2.2-3.4z"/><path d="M5.8 2.8l4.3 7.4M1.8 9.8h8.3M10.2 2.8L5.9 10.2"/>`,
  user: `<circle cx="8" cy="5.6" r="2.6"/><path d="M3 13.2c.7-2.4 2.6-3.8 5-3.8s4.3 1.4 5 3.8"/>`,
  tab: `<rect x="2" y="3" width="12" height="10" rx="1.4"/><path d="M2 6h12M5.5 3v3"/>`,
  tag: `<path d="M2.6 8.3V3.6a1 1 0 0 1 1-1h4.7l5.1 5.1a1 1 0 0 1 0 1.4l-4.6 4.6a1 1 0 0 1-1.4 0z"/><circle cx="5.7" cy="5.7" r="1.1"/>`,
  chat: `<path d="M2.6 4.1c0-.7.6-1.3 1.3-1.3h8.2c.7 0 1.3.6 1.3 1.3v5.5c0 .7-.6 1.3-1.3 1.3H7.3l-3 2.3V10.9h-.4c-.7 0-1.3-.6-1.3-1.3z"/>`,
};

export function icon(name, size = 16) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 16 16');
  s.setAttribute('width', size);
  s.setAttribute('height', size);
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.5');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  s.classList.add('ic');
  s.innerHTML = ICONS[name] || ICONS.file;
  return s;
}

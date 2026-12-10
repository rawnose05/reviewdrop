// Recognises Google Drive web addresses so the panel can follow the Drive tab.
// Returns { kind: 'file' | 'folder' | 'id', id, comment? } or null.

export function parseDriveUrl(href) {
  let u;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (u.hostname !== 'drive.google.com' && u.hostname !== 'docs.google.com') return null;
  const p = u.pathname;
  const comment = u.searchParams.get('disco') || undefined;
  let m;
  if ((m = p.match(/\/file\/d\/([\w-]{10,})/))) return { kind: 'file', id: m[1], comment };
  if ((m = p.match(/\/folders\/([\w-]{10,})/))) return { kind: 'folder', id: m[1] };
  if (u.hostname !== 'drive.google.com') return null;
  if (/\/(my-drive|home)\/?$/.test(p) || /^\/drive(\/u\/\d+)?\/?$/.test(p)) return { kind: 'folder', id: 'root' };
  if (/\/shared-with-me\/?$/.test(p)) return { kind: 'folder', id: 'shared' };
  if (/\/starred\/?$/.test(p)) return { kind: 'folder', id: 'starred' };
  if (/\/recent\/?$/.test(p)) return { kind: 'folder', id: 'recent' };
  if (/\/shared-drives\/?$/.test(p)) return { kind: 'folder', id: 'drives' };
  const id = u.searchParams.get('id');
  if ((p === '/open' || p === '/uc') && id && /^[\w-]{10,}$/.test(id)) return { kind: 'id', id };
  return null;
}

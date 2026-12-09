// Google Drive REST v3 client for the extension pages.
// Tokens come from the service worker (one refresher for side panel + tabs).

import { endpoints, FILE_FIELDS, FOLDER_MIME } from './config.js';

export class DriveError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

let cached = null;
export async function accessToken({ interactive = false, force = false } = {}) {
  if (!force && cached && cached.expires_at - Date.now() > 60_000) return cached.access_token;
  const r = await chrome.runtime.sendMessage({ type: 'auth:token', interactive, force });
  if (!r?.ok) {
    cached = null;
    const e = new DriveError(401, r?.error || 'Not connected to Google Drive', r?.code || 'auth');
    e.auth = true;
    throw e;
  }
  cached = r.token;
  return cached.access_token;
}
export function forgetToken() {
  cached = null;
}

export const COMMENT_FIELDS =
  'id,createdTime,modifiedTime,author(displayName,photoLink,me),content,anchor,resolved,deleted,' +
  'replies(id,createdTime,modifiedTime,author(displayName,photoLink,me),content,action,deleted)';
const REVISION_FIELDS = 'id,modifiedTime,keepForever,originalFilename,size,mimeType,lastModifyingUser(displayName,photoLink,me)';
const PERMISSION_FIELDS = 'id,type,role,emailAddress,displayName,photoLink,domain,deleted';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Drive {
  // token: optional ({force}) => access token. The service worker passes its own
  // (it cannot message itself); pages ask the service worker.
  constructor({ token } = {}) {
    this.ep = null;
    this.tokenFn = token || null;
  }
  token(force = false) {
    return this.tokenFn ? this.tokenFn({ force }) : accessToken({ force });
  }
  async endpoints() {
    if (!this.ep) this.ep = await endpoints();
    return this.ep;
  }

  async req(path, { method = 'GET', query, body, headers = {}, raw = false, signal, upload = false } = {}) {
    const ep = await this.endpoints();
    const url = new URL((upload ? ep.upload : ep.api) + path);
    if (query) for (const [k, v] of Object.entries(query)) if (v != null && v !== '') url.searchParams.set(k, String(v));
    let attempt = 0;
    let forced = false;
    for (;;) {
      const h = new Headers(headers);
      h.set('Authorization', `Bearer ${await this.token(forced)}`);
      let payload = body;
      if (body && !(body instanceof Blob) && typeof body === 'object' && !(body instanceof ArrayBuffer)) {
        h.set('Content-Type', 'application/json; charset=UTF-8');
        payload = JSON.stringify(body);
      }
      let res;
      try {
        res = await fetch(url, { method, headers: h, body: payload, signal });
      } catch (e) {
        if (signal?.aborted) throw e;
        if (attempt++ < 3) {
          await sleep(600 * attempt);
          continue;
        }
        throw new DriveError(0, 'Could not reach Google Drive. Check your connection.', 'network');
      }
      if (res.status === 401 && !forced) {
        forced = true;
        cached = null;
        continue;
      }
      if (res.ok) {
        if (raw) return res;
        if (res.status === 204) return null;
        const text = await res.text();
        return text ? JSON.parse(text) : null;
      }
      let message = `Drive answered ${res.status}`;
      let reason = '';
      try {
        const j = await res.json();
        message = j.error?.message || message;
        reason = j.error?.errors?.[0]?.reason || j.error?.status || '';
      } catch {}
      const retryable = res.status === 429 || res.status >= 500 || /rateLimitExceeded|userRateLimitExceeded/.test(reason);
      if (retryable && attempt++ < 4) {
        await sleep(500 * 2 ** attempt + Math.random() * 300);
        continue;
      }
      const err = new DriveError(res.status, friendly(res.status, message, reason), reason);
      if (res.status === 401) err.auth = true;
      throw err;
    }
  }

  about() {
    return this.req('/drive/v3/about', { query: { fields: 'user(displayName,emailAddress,photoLink,permissionId,me),storageQuota' } });
  }

  get(id, fields = FILE_FIELDS) {
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}`, { query: { fields, supportsAllDrives: true } });
  }

  async list({ q, orderBy = 'folder,name_natural', pageSize = 100, pageToken, fields = FILE_FIELDS, driveId, corpora } = {}) {
    const query = {
      q,
      orderBy,
      pageSize,
      pageToken,
      fields: `nextPageToken,files(${fields})`,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    };
    if (driveId) {
      query.driveId = driveId;
      query.corpora = 'drive';
    } else if (corpora) query.corpora = corpora;
    return this.req('/drive/v3/files', { query });
  }

  async drives(pageToken) {
    return this.req('/drive/v3/drives', { query: { pageSize: 100, pageToken, fields: 'nextPageToken,drives(id,name,backgroundImageLink,colorRgb)' } });
  }

  update(id, metadata, fields = FILE_FIELDS) {
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}`, { method: 'PATCH', query: { fields, supportsAllDrives: true }, body: metadata });
  }

  createFolder(name, parentId) {
    return this.req('/drive/v3/files', {
      method: 'POST',
      query: { fields: FILE_FIELDS, supportsAllDrives: true },
      body: { name, mimeType: FOLDER_MIME, parents: parentId ? [parentId] : undefined },
    });
  }

  async revisions(id) {
    const out = [];
    let pageToken;
    do {
      const r = await this.req(`/drive/v3/files/${encodeURIComponent(id)}/revisions`, {
        query: { pageSize: 200, pageToken, fields: `nextPageToken,revisions(${REVISION_FIELDS})` },
      });
      out.push(...(r.revisions || []));
      pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }

  updateRevision(id, revId, body) {
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revId)}`, {
      method: 'PATCH',
      query: { fields: REVISION_FIELDS },
      body,
    });
  }

  async comments(id, { startModifiedTime, includeDeleted = false } = {}) {
    const out = [];
    let pageToken;
    do {
      const r = await this.req(`/drive/v3/files/${encodeURIComponent(id)}/comments`, {
        query: { pageSize: 100, pageToken, includeDeleted, startModifiedTime, fields: `nextPageToken,comments(${COMMENT_FIELDS})` },
      });
      out.push(...(r.comments || []));
      pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }

  async commentCount(id) {
    let total = 0;
    let open = 0;
    let pageToken;
    do {
      const r = await this.req(`/drive/v3/files/${encodeURIComponent(id)}/comments`, {
        query: { pageSize: 100, pageToken, fields: 'nextPageToken,comments(id,resolved)' },
      });
      for (const c of r.comments || []) {
        total++;
        if (!c.resolved) open++;
      }
      pageToken = r.nextPageToken;
    } while (pageToken && total < 1000);
    return { total, open };
  }

  createComment(id, { content, anchor }) {
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}/comments`, {
      method: 'POST',
      query: { fields: COMMENT_FIELDS },
      body: anchor ? { content, anchor } : { content },
    });
  }
  updateComment(id, cid, { content }) {
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}/comments/${encodeURIComponent(cid)}`, {
      method: 'PATCH',
      query: { fields: COMMENT_FIELDS },
      body: { content },
    });
  }
  deleteComment(id, cid) {
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}/comments/${encodeURIComponent(cid)}`, { method: 'DELETE' });
  }
  createReply(id, cid, { content, action }) {
    const body = {};
    if (content) body.content = content;
    if (action) body.action = action;
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}/comments/${encodeURIComponent(cid)}/replies`, {
      method: 'POST',
      query: { fields: 'id,createdTime,modifiedTime,author(displayName,photoLink,me),content,action,deleted' },
      body,
    });
  }
  updateReply(id, cid, rid, { content }) {
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}/comments/${encodeURIComponent(cid)}/replies/${encodeURIComponent(rid)}`, {
      method: 'PATCH',
      query: { fields: 'id,createdTime,modifiedTime,author(displayName,photoLink,me),content,action,deleted' },
      body: { content },
    });
  }
  deleteReply(id, cid, rid) {
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}/comments/${encodeURIComponent(cid)}/replies/${encodeURIComponent(rid)}`, {
      method: 'DELETE',
    });
  }

  async permissions(id) {
    const r = await this.req(`/drive/v3/files/${encodeURIComponent(id)}/permissions`, {
      query: { supportsAllDrives: true, fields: `permissions(${PERMISSION_FIELDS})` },
    });
    return r.permissions || [];
  }
  createPermission(id, perm, { notify = true, message } = {}) {
    const query = { supportsAllDrives: true, fields: PERMISSION_FIELDS };
    if (perm.type === 'user' || perm.type === 'group') {
      query.sendNotificationEmail = notify;
      if (notify && message) query.emailMessage = message;
    }
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}/permissions`, { method: 'POST', query, body: perm });
  }
  deletePermission(id, pid) {
    return this.req(`/drive/v3/files/${encodeURIComponent(id)}/permissions/${encodeURIComponent(pid)}`, {
      method: 'DELETE',
      query: { supportsAllDrives: true },
    });
  }

  // Resumable upload. New file: {parentId}. New version of an existing file: {fileId}.
  async upload(file, { parentId, fileId, name, onProgress, signal } = {}) {
    const ep = await this.endpoints();
    const token = await accessToken();
    const isNew = !fileId;
    const init = new URL(`${ep.upload}/upload/drive/v3/files${isNew ? '' : '/' + encodeURIComponent(fileId)}`);
    init.searchParams.set('uploadType', 'resumable');
    init.searchParams.set('supportsAllDrives', 'true');
    init.searchParams.set('fields', FILE_FIELDS);
    const meta = isNew ? { name: name || file.name, parents: parentId ? [parentId] : undefined } : {};
    const type = file.type || 'application/octet-stream';
    const res = await fetch(init, {
      method: isNew ? 'POST' : 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': type,
        'X-Upload-Content-Length': String(file.size),
      },
      body: JSON.stringify(meta),
      signal,
    });
    if (!res.ok) {
      let msg = `Upload could not start (${res.status})`;
      try {
        msg = (await res.json()).error?.message || msg;
      } catch {}
      throw new DriveError(res.status, friendly(res.status, msg));
    }
    const session = res.headers.get('Location');
    if (!session) throw new DriveError(0, 'Drive did not return an upload address.');
    const chunk = ep.uploadChunk;
    let offset = 0;
    let fails = 0;
    onProgress?.(0, file.size);
    while (true) {
      if (signal?.aborted) throw new DOMException('Upload cancelled', 'AbortError');
      const end = Math.min(offset + chunk, file.size);
      let r;
      try {
        r = await putChunk(session, file, offset, end, onProgress, signal);
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        r = { status: 0 };
      }
      if (r.status === 200 || r.status === 201) {
        onProgress?.(file.size, file.size);
        return JSON.parse(r.body);
      }
      if (r.status === 308) {
        fails = 0;
        offset = r.range ? parseInt(r.range.split('-')[1], 10) + 1 : 0;
        onProgress?.(offset, file.size);
        continue;
      }
      if ((r.status === 0 || r.status >= 500 || r.status === 429) && fails++ < 6) {
        await sleep(1000 * 2 ** Math.min(fails, 5));
        const st = await queryUpload(session, file.size);
        if (st.status === 200 || st.status === 201) return JSON.parse(st.body);
        if (st.status === 308) offset = st.range ? parseInt(st.range.split('-')[1], 10) + 1 : 0;
        continue;
      }
      throw new DriveError(r.status, `Upload failed (${r.status || 'network'})`);
    }
  }
}

function putChunk(session, file, start, end, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', session);
    if (end > start) x.setRequestHeader('Content-Range', `bytes ${start}-${end - 1}/${file.size}`);
    else x.setRequestHeader('Content-Range', `bytes */${file.size}`);
    x.upload.onprogress = (e) => onProgress?.(start + e.loaded, file.size);
    x.onload = () => resolve({ status: x.status, range: x.getResponseHeader('Range'), body: x.responseText });
    x.onerror = () => resolve({ status: 0 });
    x.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
    signal?.addEventListener('abort', () => x.abort(), { once: true });
    x.send(end > start ? file.slice(start, end) : null);
  });
}
function queryUpload(session, size) {
  return new Promise((resolve) => {
    const x = new XMLHttpRequest();
    x.open('PUT', session);
    x.setRequestHeader('Content-Range', `bytes */${size}`);
    x.onload = () => resolve({ status: x.status, range: x.getResponseHeader('Range'), body: x.responseText });
    x.onerror = () => resolve({ status: 0 });
    x.send();
  });
}

function friendly(status, message, reason = '') {
  if (status === 404) return 'That file or folder is not in this Google account (or it was deleted).';
  if (status === 403 && /insufficientFilePermissions|forbidden/i.test(reason + message))
    return 'You do not have permission for that in Google Drive.';
  if (status === 403 && /storageQuotaExceeded/i.test(reason)) return 'Your Google Drive storage is full.';
  if (status === 403 && /has not been used|disabled/i.test(message)) return 'Turn on the Google Drive API in your Google Cloud project.';
  if (status === 403 && /downloadQuotaExceeded/i.test(reason)) return 'Google says this file was downloaded too often today. Try again later.';
  return message;
}

export const isFolder = (f) => f.mimeType === FOLDER_MIME;
export function kindOf(mime = '') {
  if (mime === FOLDER_MIME) return 'folder';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

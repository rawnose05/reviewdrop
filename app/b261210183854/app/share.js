// Send for review: invite people by email (Google Drive sends the invite), set
// link access, copy links. Uses Drive permissions, so Drive's own rules apply.
// Whoever you send it to is then watched: their notes, approvals and change
// requests come back to you live, as alerts and in Activity.
import { h, btn, dialog, toast, avatar, copyText, icon } from './ui.js';
import { reviewLink } from '../lib/config.js';

// the review link opens it in their ReviewDrop, or shows them how to add it
const defaultMessage = (file, isFolder, link) =>
  link
    ? `Here’s ${isFolder ? 'the folder ' : ''}“${file.name}” for your review:\n${link}\n\nThe link opens it in ReviewDrop, so you can leave notes right on the frames. If you don’t have ReviewDrop yet, the page shows you how to add it to Chrome or Brave.`
    : `Here’s ${isFolder ? 'the folder ' : ''}“${file.name}” for your review.`;

const ROLES = [
  ['commenter', 'Can comment'],
  ['reader', 'Can view'],
  ['writer', 'Can edit'],
];
const roleLabel = (r) => (r === 'owner' ? 'Owner' : r === 'fileOrganizer' || r === 'organizer' ? 'Manager' : ROLES.find((x) => x[0] === r)?.[1] || r);

// opts.onSent(): called after it was sent, so the open review can update.
export function openShare(app, file, opts = {}) {
  const drive = app.drive;
  const isFolder = file.mimeType === 'application/vnd.google-apps.folder';
  const emails = h('input', { class: 'input', placeholder: 'name@example.com, another@example.com', 'aria-label': 'Email addresses', autofocus: true });
  const role = h('select', { class: 'input', style: { width: '140px', flex: 'none' }, 'aria-label': 'Access' }, ROLES.map(([v, l]) => h('option', { value: v }, l)));
  const notify = h('input', { type: 'checkbox', checked: true });
  const message = h('textarea', { class: 'input', rows: 4, 'aria-label': 'Message', placeholder: 'Message (optional)', value: defaultMessage(file, isFolder) });
  // the review link: up top to copy, and in the message (unless it was already changed)
  const linkBox = h('input', { class: 'input', readOnly: true, placeholder: 'Making the link…', 'aria-label': 'Review link', spellcheck: 'false', style: { flex: '1', minWidth: '0' }, onFocus: (e) => e.currentTarget.select() });
  let rlink = '';
  reviewLink({ id: file.id, name: file.name, folder: isFolder })
    .then((l) => {
      rlink = l;
      linkBox.value = l;
      if (message.value === defaultMessage(file, isFolder)) message.value = defaultMessage(file, isFolder, l);
    })
    .catch(() => {});
  const copyLink = () => (rlink ? copyText(rlink, 'Review link copied') : toast('The link is still being made: try again in a moment.'));
  const err = h('div', { class: 'inline-error hidden', role: 'alert' });
  const sent = h('div', { class: 'sent hidden', role: 'status' });
  function showSent(list) {
    const linkSent = notify.checked && rlink && message.value.includes(rlink);
    sent.replaceChildren(
      h('div', { class: 'sent-head' }, icon('checkCircle', 15), h('b', null, `Sent to ${list.join(', ')}`)),
      h('p', null, `${linkSent ? 'Google Drive emails them your message with the review link. ' : notify.checked ? 'Google Drive emails them a link. ' : ''}The review link opens the file in their ReviewDrop, or shows them how to add it. Their notes show up here live, and their approvals and change requests come as alerts.`),
      h('div', { class: 'sent-actions' }, btn({ icon: 'copy', label: 'Copy review link', kind: 'sm', onClick: copyLink }))
    );
    sent.classList.remove('hidden');
  }
  const people = h('div', { class: 'people' }, h('div', { class: 'person muted' }, 'Loading who has access…'));
  const linkSel = h('select', { class: 'input', 'aria-label': 'General access' },
    h('option', { value: 'restricted' }, 'Restricted — only people added'),
    h('option', { value: 'commenter' }, 'Anyone with the link can comment'),
    h('option', { value: 'reader' }, 'Anyone with the link can view')
  );
  let anyone = null;
  let perms = [];

  async function loadPeople() {
    try {
      perms = (await drive.permissions(file.id)).filter((p) => !p.deleted);
      anyone = perms.find((p) => p.type === 'anyone') || null;
      linkSel.value = anyone ? (anyone.role === 'reader' ? 'reader' : 'commenter') : 'restricted';
      const list = perms.filter((p) => p.type !== 'anyone');
      people.replaceChildren(
        ...list.map((p) =>
          h(
            'div',
            { class: 'person' },
            avatar({ name: p.displayName || p.emailAddress || p.domain || '?', photo: p.photoLink }, 26),
            h('div', { class: 'grow' }, h('div', null, p.displayName || p.emailAddress || p.domain), h('div', null, p.emailAddress || (p.type === 'domain' ? `Anyone at ${p.domain}` : ''))),
            h('span', { class: 'role' }, roleLabel(p.role)),
            p.role !== 'owner'
              ? btn({
                  icon: 'close',
                  kind: 'ghost sm',
                  aria: `Remove ${p.displayName || p.emailAddress}`,
                  onClick: async () => {
                    try {
                      await drive.deletePermission(file.id, p.id);
                      toast('Access removed', { kind: 'ok' });
                      loadPeople();
                    } catch (e) {
                      toast(e.message, { kind: 'error' });
                    }
                  },
                })
              : null
          )
        )
      );
    } catch (e) {
      people.replaceChildren(h('div', { class: 'person muted' }, e.status === 403 ? 'Only people who can share this file can see who has access.' : e.message));
      linkSel.disabled = true;
    }
  }

  linkSel.addEventListener('change', async () => {
    const v = linkSel.value;
    linkSel.disabled = true;
    try {
      if (anyone) await drive.deletePermission(file.id, anyone.id);
      anyone = null;
      if (v !== 'restricted') anyone = await drive.createPermission(file.id, { type: 'anyone', role: v, allowFileDiscovery: false });
      toast(v === 'restricted' ? 'Only invited people can open it now' : 'Link access updated', { kind: 'ok' });
    } catch (e) {
      toast(e.message, { kind: 'error' });
      await loadPeople();
    } finally {
      linkSel.disabled = false;
    }
  });

  const link = file.webViewLink || `https://drive.google.com/${isFolder ? 'drive/folders' : 'file/d'}/${file.id}${isFolder ? '' : '/view'}`;

  dialog({
    title: `Send “${file.name}” for review`,
    width: 480,
    body: h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      h(
        'div',
        { class: 'field' },
        h('span', { class: 'field-label' }, 'Review link'),
        h('div', { style: { display: 'flex', gap: '6px' } }, linkBox, btn({ icon: 'copy', label: 'Copy link', kind: 'sm', cls: 'rv-copy-link', onClick: copyLink })),
        h('p', { class: 'muted', style: { fontSize: '12px', margin: '2px 0 0' } }, 'Opens in ReviewDrop, like a Frame.io link, for everyone the file is shared with: the people you send it to below, or anyone once General access lets anyone with the link in. People without ReviewDrop see how to add it.')
      ),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Send to'), h('div', { style: { display: 'flex', gap: '6px' } }, emails, role)),
      h('label', { class: 'check' }, notify, h('span', null, 'Email them a link (sent by Google Drive)')),
      message,
      err,
      sent,
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'People with access'), people),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'General access'), linkSel),
      h(
        'div',
        { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
        btn({ icon: 'link', label: 'Copy Drive link', onClick: () => copyText(link, 'Drive link copied') })
      ),
      h('p', { class: 'muted', style: { fontSize: '12px' } }, 'Reviewers without ReviewDrop can comment in Drive itself: a note that starts with a time like “0:12” lands on the timeline here.')
    ),
    actions: [
      { label: 'Close' },
      {
        label: 'Send for review',
        kind: 'primary',
        onClick: async () => {
          err.classList.add('hidden');
          sent.classList.add('hidden');
          const list = emails.value.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
          const bad = list.filter((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
          if (!list.length || bad.length) {
            err.replaceChildren(icon('warn', 14), h('span', null, list.length ? `Check these addresses: ${bad.join(', ')}` : 'Add at least one email address.'));
            err.classList.remove('hidden');
            return false;
          }
          try {
            for (const email of list) {
              await drive.createPermission(file.id, { type: 'user', role: role.value, emailAddress: email }, { notify: notify.checked, message: message.value.trim() || undefined });
            }
            app.watch(file, { role: 'editor', sent: list });
            toast(`Sent to ${list.length} ${list.length === 1 ? 'person' : 'people'}`, { kind: 'ok' });
            emails.value = '';
            showSent(list);
            loadPeople();
            opts.onSent?.();
          } catch (e) {
            err.replaceChildren(icon('warn', 14), h('span', null, e.message));
            err.classList.remove('hidden');
          }
          return false;
        },
      },
    ],
  });
  loadPeople();
}

// Share your notes on a file you can't send for review: one shared with you
// view-only, one only its owner may share, or a file on this computer. Notes on a Drive
// file are live already (the owner sees them in ReviewDrop); this also sends them as an
// email (Gmail opens a draft from your account, nothing is sent until you press Send
// there) or as text to paste anywhere.
// opts: { text, count, reason: 'view' | 'owner' | 'local', toEmail }
const WHY = {
  view: 'Your notes are live: the owner sees them as soon as they open this file in ReviewDrop. You can send them by email too, or copy them into a message.',
  owner: 'Your notes are live for everyone who opens this file in ReviewDrop. Only the owner can add people to it: send them your notes by email, or copy them into a message.',
  local: 'This file is on your computer. Send your notes by email, or copy them into a message.',
};
// no notes yet: the file itself goes, as its review link
const WHY_LINK = {
  view: 'The owner shared this file view-only, so only they can add people to it. Send its review link: it opens in ReviewDrop for anyone who can see the file.',
  owner: 'Only the owner can add people to this file. Send its review link: it opens in ReviewDrop for anyone who can see the file.',
};
const linkMessage = (file, link) =>
  `Have a look at “${file.name}”:\n${link}\n\nThe link opens it in ReviewDrop, so you can leave notes right on the frames. If you don’t have ReviewDrop yet, the page shows you how to add it to Chrome or Brave.`;
const MAX_URL = 7000; // longer Gmail draft links can fail: the notes then go on the clipboard

// opts.link: the file's review link (none for a file on this computer); opts.count 0
// shares just the file
export function openShareNotes(app, file, opts) {
  const noNotes = !opts.count;
  // notes go back to whoever shared the file; the file alone goes to whoever you like
  const to = h('input', { class: 'input', type: 'email', value: noNotes ? '' : opts.toEmail || '', placeholder: 'name@example.com', 'aria-label': 'Send to' });
  const text = h('textarea', { class: 'input', rows: noNotes ? 5 : 8, 'aria-label': noNotes ? 'Message' : 'Your notes', spellcheck: false });
  text.value = noNotes ? linkMessage(file, opts.link || '') : opts.text;
  const linkRow = opts.link
    ? h(
        'div',
        { class: 'field' },
        h('span', { class: 'field-label' }, 'Review link'),
        h(
          'div',
          { style: { display: 'flex', gap: '6px' } },
          h('input', { class: 'input', readOnly: true, value: opts.link, 'aria-label': 'Review link', spellcheck: false, style: { flex: '1', minWidth: '0' }, onFocus: (e) => e.currentTarget.select() }),
          btn({ icon: 'copy', label: 'Copy link', kind: 'sm', onClick: () => copyText(opts.link, 'Review link copied') })
        )
      )
    : null;
  const err = h('div', { class: 'inline-error hidden', role: 'alert' });
  const d = dialog({
    title: noNotes ? `Share “${file.name}”` : `Share your notes on “${file.name}”`,
    width: 480,
    body: h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      h('p', null, noNotes ? WHY_LINK[opts.reason] || WHY_LINK.owner : WHY[opts.reason] || WHY.owner),
      linkRow,
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Send to'), to),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, noNotes ? 'Message' : `Your notes (${opts.count})`), text),
      err
    ),
    actions: [
      { label: 'Copy', onClick: () => copyText(text.value, noNotes ? 'Message copied: paste it into any chat or email' : 'Notes copied: paste them into a message') },
      {
        label: 'Email with Gmail',
        kind: 'primary',
        onClick: () => {
          const addr = to.value.trim();
          if (addr && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr)) {
            err.replaceChildren(icon('warn', 14), h('span', null, 'Check the email address, or leave it empty and fill it in in Gmail.'));
            err.classList.remove('hidden');
            return false;
          }
          const q = { view: 'cm', fs: '1', to: addr, su: noNotes ? file.name : `Notes on ${file.name}`, body: text.value };
          if (app.account?.email) q.authuser = app.account.email; // the Gmail of the account signed in here
          let url = `https://mail.google.com/mail/?${new URLSearchParams(q)}`;
          if (url.length > MAX_URL) {
            copyText(text.value, 'Your notes are on the clipboard: paste them into the email');
            url = `https://mail.google.com/mail/?${new URLSearchParams({ ...q, body: '' })}`;
          }
          chrome.tabs.create({ url });
        },
      },
    ],
  });
  return d;
}

// Printable comment report (Print → Save as PDF). Data comes from the review via storage.session.
import { h } from './ui.js';

const { report } = await chrome.storage.session.get('report');
const page = document.getElementById('page');
if (!report) {
  page.replaceChildren(h('p', { class: 'empty' }, 'Nothing to show. Open a review and choose “Print or save as PDF” again.'));
} else {
  const m = report.meta;
  document.title = `${m.name} — review notes`;
  const open = report.rows.filter((r) => !r.done).length;
  page.replaceChildren(
    h(
      'header',
      null,
      h(
        'div',
        null,
        h('h1', null, m.name),
        h(
          'div',
          { class: 'meta' },
          [m.version, m.status && m.status !== 'No status' ? m.status : '', `${report.rows.length} comments, ${open} open`, `${m.fps} fps`, `Exported ${new Date(m.made).toLocaleString()}${m.by ? ' by ' + m.by : ''}`]
            .filter(Boolean)
            .join(' · ')
        )
      ),
      h('div', { class: 'actions' }, h('button', { type: 'button', onClick: () => print() }, 'Print / Save as PDF'))
    ),
    ...report.rows.map((r) =>
      h(
        'section',
        { class: `row${r.shot ? '' : ' noshot'}` },
        r.shot ? h('img', { class: 'shot', src: r.shot, alt: `Frame at ${r.tc}` }) : null,
        h(
          'div',
          null,
          h(
            'div',
            { class: 'top' },
            h('span', { class: 'n' }, `#${r.n}`),
            h('span', { class: 'tc' }, r.tc),
            h('span', { class: 'who' }, r.author),
            h('span', { class: 'when' }, new Date(r.when).toLocaleString()),
            r.version ? h('span', { class: 'when' }, r.version) : null,
            h('span', { class: r.done ? 'done' : 'open' }, r.done ? 'Done' : 'Open')
          ),
          h('p', { class: 'text' }, r.text || '(drawing)'),
          ...r.replies.map((x) => h('p', { class: 'reply' }, h('b', null, x.author + ': '), x.text))
        )
      )
    )
  );
}

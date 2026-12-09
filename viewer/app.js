// Router: #/ → list of reviews; review screen: #/r/<slug> (last used view, by source unless you switched),
// #/r/<slug>/<record>[/<field>] (by record), #/s/<slug>[/<claim>] (by source),
// #/y/<slug>/<output>[/<record>%2F<field>] (YAML, extractions with targets).

import { h, clear, getJson, STATUSES, STATUS_LABEL } from './dom.js';
import { renderReview } from './review.js';
import { applyTextSize, textSizeControls } from './textsize.js';
import { frozen } from './data.js';

applyTextSize();
if (frozen) document.querySelector('#topbar .brand').href = `#/r/${encodeURIComponent(frozen.meta.slug)}`;

const app = document.getElementById('app');
const ui = { crumb: document.getElementById('crumb'), toolbar: document.getElementById('toolbar') };
let cleanup = null;

async function route() {
  cleanup?.();
  cleanup = null;
  ui.crumb.replaceChildren();
  ui.toolbar.replaceChildren();
  document.getElementById('tooltip').hidden = true;
  document.getElementById('arrow-layer').replaceChildren();

  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  // A frozen export holds one review: there is no list to go back to.
  if (frozen && !(['r', 's', 'y'].includes(parts[0]) && parts[1] === frozen.meta.slug)) {
    location.replace(`#/r/${encodeURIComponent(frozen.meta.slug)}`);
    return;
  }
  try {
    if (parts[0] === 'r' && parts[1]) {
      document.body.classList.add('mode-review');
      cleanup = await renderReview(app, { slug: parts[1], recordId: parts[2], attrId: parts[3] }, ui);
    } else if (parts[0] === 'y' && parts[1]) {
      document.body.classList.add('mode-review');
      cleanup = await renderReview(app, { slug: parts[1], view: 'yaml', outputId: parts[2], rowId: parts[3] }, ui);
    } else if (parts[0] === 's' && parts[1]) {
      document.body.classList.add('mode-review');
      cleanup = await renderReview(app, { slug: parts[1], view: 'source', claimId: parts[2] }, ui);
    } else {
      document.body.classList.remove('mode-review');
      await renderList();
    }
  } catch (e) {
    clear(app).append(h('div.error-page', {}, h('h1', {}, 'Something went wrong'), h('p', {}, e.message), h('a', { href: '#/' }, '← Back to reviews')));
  }
}

async function renderList() {
  document.title = 'ai-extractor — reviews';
  ui.toolbar.replaceChildren(textSizeControls());
  const { root, reviews } = await getJson('/api/reviews');
  const list = h('div.review-list');
  if (!reviews.length) {
    list.append(
      h('div.empty', {}, h('p', {}, 'No extractions yet.'), h('p.hint', {}, `Looking in ${root}. Run `, h('code', {}, 'ai-extractor prepare <pdf>'), ' and have the AI write extraction.json.')),
    );
  }
  for (const r of reviews) {
    const ready = r.state === 'ready';
    const card = h(
      ready ? 'a.review-card' : 'div.review-card',
      { href: ready ? `#/r/${encodeURIComponent(r.slug)}` : null, class: `review-card state-${r.state}` },
      h('div.card-head', {}, h('h2', {}, r.title), h('span.slug.mono', {}, r.slug)),
      r.prompt ? h('p.card-prompt', {}, r.prompt.length > 320 ? r.prompt.slice(0, 320) + '…' : r.prompt) : null,
      ready
        ? h(
            'div.card-summary',
            {},
            h('span', {}, `${r.summary.records} records · ${r.summary.attributes} attributes`),
            STATUSES.map((s) =>
              r.summary[s] ? h('span.status-badge', { class: `status-badge status-${s}` }, `${r.summary[s]} ${STATUS_LABEL[s]}`) : null,
            ),
            reviewProgress(r.summary),
          )
        : h('div.card-summary', {}, r.state === 'prepared' ? 'Prepared — waiting for extraction.json' : `Invalid: ${(r.errors ?? []).join('; ')}`),
      h(
        'div.card-meta',
        {},
        r.createdBy ? h('span', {}, r.createdBy) : null,
        r.createdAt ? h('span', {}, new Date(r.createdAt).toLocaleString()) : null,
        r.numPages ? h('span', {}, `${r.numPages} pages`) : null,
        r.errors?.length && ready ? h('span.warn', {}, `${r.errors.length} file problem(s)`) : null,
      ),
    );
    list.append(card);
  }
  clear(app).append(h('div.list-page', {}, h('h1', {}, 'Reviews'), list));
}

/** Human review progress: confirmed / total, plus what still needs a person. */
function reviewProgress(summary) {
  const rv = summary.review;
  if (!rv) return null;
  const pct = summary.attributes ? Math.round((100 * rv.confirmed) / summary.attributes) : 0;
  const todo = rv.unreviewed + rv.outdated;
  return h(
    'span.card-review',
    { title: `${rv.confirmed} confirmed · ${rv.rejected} incorrect · ${rv.outdated} changed since review · ${rv.unreviewed} unreviewed` },
    h('span.progress', {}, h('span.progress-bar', { style: { width: `${pct}%` } })),
    `${rv.confirmed}/${summary.attributes} confirmed`,
    rv.rejected ? h('span.card-review-bad', {}, ` · ${rv.rejected} incorrect`) : null,
    todo ? ` · ${todo} to review` : null,
  );
}

window.addEventListener('hashchange', route);
route();

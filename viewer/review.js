// The review screen: PDF with source markers on the left, extracted data on the right,
// arrows from every on-screen source marker to the attribute it supports.

import { h, clear, getJson, formatValue, describeType, STATUSES, STATUS_LABEL, STATUS_HELP } from './dom.js';
import { PdfView } from './pdfview.js';

const PALETTE = ['#d9480f', '#1971c2', '#2f9e44', '#9c36b5', '#e8590c', '#0c8599', '#c2255c', '#5c940d', '#6741d9', '#a61e4d'];

export async function renderReview(app, { slug, recordId, attrId }, ui) {
  const review = await getJson(`/api/reviews/${encodeURIComponent(slug)}`);
  document.title = `${review.title} — ai-extractor`;
  const fieldSpecs = new Map((review.fields ?? []).map((f) => [f.id, f]));
  for (const r of review.records) for (const a of r.attributes) a.spec = fieldSpecs.get(a.id) ?? null;
  ui.crumb.replaceChildren(h('span.crumb-sep', {}, '/'), h('span.crumb-title', { title: review.title }, review.title));

  const pdfPane = h('section.pdf-pane', { 'aria-label': 'Source document' });
  const gutter = h('div.gutter');
  const dataPane = h('section.data-pane', { 'aria-label': 'Extracted data' });
  const layout = h('div.review', {}, pdfPane, gutter, dataPane);
  clear(app).append(layout);

  const view = new PdfView(pdfPane);
  const state = {
    review,
    view,
    record: review.records.find((r) => r.id === recordId) ?? review.records[0] ?? null,
    selected: null, // attribute id
    hovered: [], // attribute ids under the pointer (several when attributes share a source)
    hoveredCheck: null, // check id under the pointer (its sources are drawn as context markers)
    checkDefs: new Map((review.checks ?? []).map((c) => [c.id, c])),
    checkMarkers: new Map(), // check id -> marker elements of its sources
    spots: new Map(), // "role|page|x1,y1,x2,y2" -> attribute ids citing exactly that box
    filter: new Set(STATUSES),
    markers: new Map(), // attrId -> marker elements
    rows: new Map(), // attrId -> row element
  };

  // Toolbar: zoom
  ui.toolbar.replaceChildren(
    h('button.tool', { title: 'Zoom out (-)', on: { click: () => view.setZoom(view.zoom / 1.2) } }, '−'),
    h('button.tool', { title: 'Fit width (0)', on: { click: () => view.setZoom(1) } }, 'fit'),
    h('button.tool', { title: 'Zoom in (+)', on: { click: () => view.setZoom(view.zoom * 1.2) } }, '+'),
    h('span.tool-sep'),
    h('a.tool', { href: `/api/reviews/${encodeURIComponent(slug)}/export.json`, title: 'Typed values per record (JSON)' }, 'JSON'),
    h('a.tool', { href: `/api/reviews/${encodeURIComponent(slug)}/export.csv`, title: 'One row per record (CSV)' }, 'CSV'),
    h('a.tool', { href: `/api/reviews/${encodeURIComponent(slug)}/export.schema.json`, title: 'JSON Schema of the JSON export (generate pydantic/TypeScript types from it)' }, 'Schema'),
  );

  const arrows = new Arrows(state, pdfPane, dataPane);
  const tooltip = new Tooltip(document.getElementById('tooltip'));
  tooltip.checkName = (id) => state.checkDefs.get(id)?.name;
  view.onLayout = () => arrows.schedule();
  pdfPane.addEventListener('scroll', () => arrows.schedule(), { passive: true });
  dataPane.addEventListener('scroll', () => arrows.schedule(), { passive: true });
  window.addEventListener('resize', () => arrows.schedule());

  const ctx = { state, view, arrows, tooltip, dataPane, slug };
  renderDataPane(ctx);

  try {
    await view.load(`/files/${encodeURIComponent(slug)}/source.pdf`);
  } catch (e) {
    pdfPane.replaceChildren(h('p.error', {}, `Could not load the PDF: ${e.message}`));
    return () => {};
  }
  buildMarkers(ctx);
  if (attrId && state.rows.has(attrId)) select(ctx, attrId, { scrollPdf: true, scrollData: true });

  const onKey = (e) => onKeyDown(ctx, e);
  document.addEventListener('keydown', onKey);

  return () => {
    document.removeEventListener('keydown', onKey);
    view.destroy();
    arrows.clear();
    tooltip.hide();
  };
}

// ---------------------------------------------------------------- data pane

function renderDataPane(ctx) {
  const { state, dataPane } = ctx;
  const { review } = state;
  state.rows.clear();

  const header = h(
    'div.data-header',
    {},
    h('h1', {}, review.title),
    h(
      'div.meta',
      {},
      review.createdBy ? h('span', {}, `by ${review.createdBy}`) : null,
      review.createdAt ? h('span', {}, new Date(review.createdAt).toLocaleString()) : null,
      h('span', {}, `${review.document.numPages} pages`),
      h('span.mono', { title: `sha256 ${review.document.sha256}` }, `sha256 ${review.document.sha256.slice(0, 10)}…`),
    ),
    review.prompt ? h('details.prompt', {}, h('summary', {}, 'Prompt'), h('pre', {}, review.prompt)) : null,
    review.notes ? h('details.prompt', {}, h('summary', {}, 'Extractor notes'), h('pre', {}, review.notes)) : null,
    review.errors?.length
      ? h('div.errors', {}, h('strong', {}, 'Extraction file problems'), h('ul', {}, review.errors.map((e) => h('li', {}, e))))
      : null,
  );

  const records = h('nav.records', { 'aria-label': 'Records' });
  const groups = new Map();
  for (const r of review.records) {
    const g = r.group ?? '';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(r);
  }
  for (const [g, rs] of groups) {
    records.append(
      h(
        'div.record-group',
        {},
        g ? h('div.record-group-label', {}, g) : null,
        h(
          'div.record-chips',
          {},
          rs.map((r) =>
            h(
              'button.record-chip',
              {
                class: `record-chip${r === state.record ? ' active' : ''}${countStatus(r, 'flagged') ? ' has-flags' : ''}`,
                title: r.description ?? r.label,
                on: { click: () => switchRecord(ctx, r) },
              },
              r.label,
              countStatus(r, 'flagged') ? h('span.chip-flag', { title: 'flagged attributes' }, `⚑${countStatus(r, 'flagged')}`) : null,
            ),
          ),
        ),
      ),
    );
  }

  const filters = h(
    'div.filters',
    {},
    STATUSES.map((s) => {
      const n = state.record ? countStatus(state.record, s) : 0;
      return h(
        'button.filter',
        {
          class: `filter status-${s}${state.filter.has(s) ? ' on' : ''}`,
          title: STATUS_HELP[s],
          on: {
            click: () => {
              state.filter.has(s) ? state.filter.delete(s) : state.filter.add(s);
              renderDataPane(ctx);
              buildMarkers(ctx);
            },
          },
        },
        h('span.dot'),
        `${STATUS_LABEL[s]} ${n}`,
      );
    }),
  );

  const body = h('div.record-body');
  if (!state.record) {
    body.append(h('p.empty', {}, 'This extraction has no records.'));
  } else {
    const r = state.record;
    body.append(
      h(
        'div.record-sticky',
        {},
        h('div.record-title', {}, r.group ? h('span.record-title-group', {}, r.group) : null, h('h2', {}, r.label)),
        filters,
      ),
      r.description ? h('p.record-desc', {}, r.description) : null,
    );
    const list = h('ol.attrs');
    r.attributes.forEach((a, i) => {
      if (!state.filter.has(a.status)) return;
      const color = PALETTE[i % PALETTE.length];
      const pages = [...new Set(a.sources.flatMap((s) => s.rects.map((x) => x.page)))];
      const row = h(
        'li.attr',
        {
          class: `attr status-${a.status}`,
          tabindex: 0,
          dataset: { attr: a.id },
          style: { '--attr-color': color },
          on: {
            mouseenter: (e) => hover(ctx, [a.id], e),
            mousemove: (e) => ctx.tooltip.move(e),
            mouseleave: () => hover(ctx, []),
            click: () => select(ctx, a.id === state.selected ? null : a.id, { scrollPdf: true }),
            keydown: (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                select(ctx, a.id, { scrollPdf: true });
              }
            },
          },
        },
        h('span.attr-num', {}, String(i + 1)),
        h('span.attr-name', {}, a.name),
        h('span.attr-value', {}, formatValue(a)),
        h(
          'span.attr-meta',
          {},
          a.note ? h('span.note-icon', { title: 'Has a note (hover to read)' }, 'ƒ') : null,
          checkBadge(state, a),
          h('span.status-badge', { class: `status-badge status-${a.status}`, title: STATUS_HELP[a.status] }, STATUS_LABEL[a.status]),
          pages.length ? h('span.attr-pages', {}, `p.${pages.join(',')}`) : null,
        ),
      );
      row._index = i + 1;
      state.rows.set(a.id, row);
      list.append(row);
    });
    if (!list.children.length) list.append(h('li.empty', {}, 'No attributes match the status filter.'));
    body.append(list);
    if (r.checks?.length) body.append(renderChecks(ctx, r));
  }

  const legend = h(
    'div.legend',
    {},
    h('span', {}, h('i.swatch.swatch-value'), 'cited value'),
    h('span', {}, h('i.swatch.swatch-context'), 'context (row/column/notes) — shown for the hovered or selected attribute'),
    h('span.kbd-help', {}, '↑/↓ move between attributes · Esc clear · +/− zoom'),
  );

  clear(dataPane).append(header, records, body, legend);
}

// ---------------------------------------------------------------- checks

const CHECK_ICON = { pass: '✓', fail: '✗', skipped: '–' };
const CHECK_LABEL = { pass: 'consistent', fail: 'fails', skipped: 'skipped' };

/** ✓ / ✗ next to an attribute that takes part in checks (corroboration, not proof). */
function checkBadge(state, a) {
  if (!a.checks?.length) return null;
  const failed = a.checks.filter((c) => c.status === 'fail');
  const names = (list) => list.map((c) => state.checkDefs.get(c.id)?.name ?? c.id).join(', ');
  return failed.length
    ? h('span.check-mark.check-fail', { title: `Fails: ${names(failed)}` }, `✗ ${failed.length}`)
    : h('span.check-mark.check-pass', { title: `Consistent with: ${names(a.checks)}` }, `✓ ${a.checks.length}`);
}

function renderChecks(ctx, record) {
  const { state } = ctx;
  const count = (s) => record.checks.filter((c) => c.status === s).length;
  state.checkRows = [];
  const rows = record.checks.map((res) => {
    const def = state.checkDefs.get(res.id) ?? { name: res.id, formula: '', fields: [] };
    const row = h(
      'li.check',
      {
        class: `check check-${res.status}`,
        dataset: { check: res.id },
        on: {
          mouseenter: (e) => hover(ctx, def.fields ?? [], e, res.id),
          mousemove: (e) => ctx.tooltip.move(e),
          mouseleave: () => hover(ctx, []),
        },
      },
      h('span.check-icon', {}, CHECK_ICON[res.status]),
      h('span.check-name', {}, def.name),
      h('span.check-detail', {}, res.status === 'skipped' ? `skipped: ${res.reason}` : res.detail),
    );
    state.checkRows.push(row);
    return row;
  });
  return h(
    'section.checks',
    {},
    h('h3', {}, 'Checks', h('span.check-counts', {}, `${count('pass')} ✓ · ${count('fail')} ✗ · ${count('skipped')} skipped`)),
    h('p.checks-help', {}, 'Relations between values (formulas from the extraction). Hover to highlight the values involved.'),
    h('ol.check-list', {}, rows),
  );
}

function countStatus(record, status) {
  return record.attributes.filter((a) => a.status === status).length;
}

function switchRecord(ctx, record) {
  const { state } = ctx;
  state.record = record;
  state.selected = null;
  history.replaceState(null, '', `#/r/${encodeURIComponent(ctx.slug)}/${encodeURIComponent(record.id)}`);
  const scroll = ctx.dataPane.scrollTop;
  renderDataPane(ctx);
  ctx.dataPane.scrollTop = scroll;
  buildMarkers(ctx);
}

// ---------------------------------------------------------------- markers

function buildMarkers(ctx) {
  const { state, view } = ctx;
  view.clearMarkers();
  state.markers.clear();
  state.spots.clear();
  if (!state.record) return;
  state.record.attributes.forEach((a, i) => {
    if (!state.filter.has(a.status) || !state.rows.has(a.id)) return;
    const color = PALETTE[i % PALETTE.length];
    const els = [];
    a.sources.forEach((s, si) => {
      s.rects.forEach((rect, ri) => {
        const pct = view.rectToPercent(rect.page, rect.r);
        const overlay = view.overlayFor(rect.page);
        if (!pct || !overlay) return;
        const spot = `${s.role}|${rect.page}|${rect.r.join(',')}`;
        if (!state.spots.has(spot)) state.spots.set(spot, []);
        state.spots.get(spot).push(a.id);
        const el = h('div.marker', {
          class: `marker role-${s.role} status-${a.status}${s.status !== 'ok' ? ' broken' : ''}`,
          dataset: { attr: a.id, source: si, page: rect.page },
          style: {
            left: `${pct.left}%`,
            top: `${pct.top}%`,
            width: `${pct.width}%`,
            height: `${pct.height}%`,
            '--attr-color': color,
          },
          on: {
            mouseenter: (e) => hover(ctx, state.spots.get(spot) ?? [a.id], e),
            mousemove: (e) => ctx.tooltip.move(e),
            mouseleave: () => hover(ctx, []),
            click: (e) => {
              e.stopPropagation();
              select(ctx, a.id, { scrollData: true });
            },
          },
        });
        // Number tag on the first box of each value source, matching the row number.
        if (s.role === 'value' && ri === 0) el.append(h('span.marker-tag', {}, String(i + 1)));
        el._primary = s.role === 'value' && ri === 0;
        overlay.append(el);
        els.push(el);
      });
    });
    state.markers.set(a.id, els);
  });
  // Check sources (e.g. where the document states a formula): context boxes, shown while the check is hovered.
  state.checkMarkers.clear();
  for (const res of state.record.checks ?? []) {
    const def = state.checkDefs.get(res.id);
    const els = [];
    for (const s of def?.sources ?? []) {
      for (const rect of s.rects) {
        const pct = view.rectToPercent(rect.page, rect.r);
        const overlay = view.overlayFor(rect.page);
        if (!pct || !overlay) continue;
        const el = h('div.marker.role-context.check-src', {
          class: `marker role-context check-src${s.status !== 'ok' ? ' broken' : ''}`,
          style: { left: `${pct.left}%`, top: `${pct.top}%`, width: `${pct.width}%`, height: `${pct.height}%` },
        });
        overlay.append(el);
        els.push(el);
      }
    }
    state.checkMarkers.set(res.id, els);
  }
  applyHighlight(ctx);
  ctx.arrows.schedule();
}

// ---------------------------------------------------------------- interaction

function hover(ctx, attrIds, event, checkId = null) {
  const { state, tooltip } = ctx;
  state.hovered = [...new Set(attrIds)];
  state.hoveredCheck = checkId;
  applyHighlight(ctx);
  ctx.arrows.schedule();
  if (checkId) {
    const res = state.record.checks.find((c) => c.id === checkId);
    return tooltip.showCheck(state.checkDefs.get(checkId), res, event);
  }
  if (!state.hovered.length) return tooltip.hide();
  const attrs = state.hovered.map((id) => state.record.attributes.find((a) => a.id === id)).filter(Boolean);
  tooltip.show(attrs, event);
}

function focusSet(state) {
  return new Set([...state.hovered, state.selected].filter(Boolean));
}

function select(ctx, attrId, { scrollPdf = false, scrollData = false } = {}) {
  const { state, view } = ctx;
  state.selected = attrId;
  applyHighlight(ctx);
  if (attrId) {
    history.replaceState(
      null,
      '',
      `#/r/${encodeURIComponent(ctx.slug)}/${encodeURIComponent(state.record.id)}/${encodeURIComponent(attrId)}`,
    );
    const els = state.markers.get(attrId) ?? [];
    const target = els.find((e) => e._primary) ?? els[0];
    if (scrollPdf && target) {
      view.scrollToElement(target);
      flash(els);
    }
    const row = state.rows.get(attrId);
    if (scrollData && row) {
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      flash([row]);
    }
  }
  ctx.arrows.schedule();
}

function flash(els) {
  for (const el of els) {
    el.classList.remove('flash');
    void el.offsetWidth; // restart animation
    el.classList.add('flash');
  }
}

function applyHighlight(ctx) {
  const { state } = ctx;
  const focus = focusSet(state);
  const hovered = new Set(state.hovered);
  for (const [id, row] of state.rows) {
    row.classList.toggle('selected', id === state.selected);
    row.classList.toggle('hovered', hovered.has(id));
  }
  for (const [id, els] of state.markers) {
    for (const el of els) {
      el.classList.toggle('active', focus.has(id));
      el.classList.toggle('dim', focus.size > 0 && !focus.has(id));
    }
  }
  for (const [id, els] of state.checkMarkers) for (const el of els) el.classList.toggle('show', id === state.hoveredCheck);
  for (const row of state.checkRows ?? []) row.classList.toggle('hovered', row.dataset.check === state.hoveredCheck);
}

function onKeyDown(ctx, e) {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  const { state, view } = ctx;
  if (e.key === 'Escape') {
    select(ctx, null);
    return;
  }
  if (e.key === '+' || e.key === '=') return view.setZoom(view.zoom * 1.2);
  if (e.key === '-') return view.setZoom(view.zoom / 1.2);
  if (e.key === '0') return view.setZoom(1);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'j' || e.key === 'k') {
    const ids = [...state.rows.keys()];
    if (!ids.length) return;
    e.preventDefault();
    const cur = ids.indexOf(state.selected);
    const down = e.key === 'ArrowDown' || e.key === 'j';
    const next = cur < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, cur + (down ? 1 : -1)));
    select(ctx, ids[next], { scrollPdf: true, scrollData: true });
  }
}

// ---------------------------------------------------------------- arrows

class Arrows {
  constructor(state, pdfPane, dataPane) {
    this.state = state;
    this.pdfPane = pdfPane;
    this.dataPane = dataPane;
    this.layer = document.getElementById('arrow-layer');
    this.pending = false;
  }

  schedule() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.draw();
    });
  }

  clear() {
    this.layer.replaceChildren();
  }

  draw() {
    const { state } = this;
    const NS = 'http://www.w3.org/2000/svg';
    this.layer.replaceChildren();
    const pdfBox = this.pdfPane.getBoundingClientRect();
    const dataBox = this.dataPane.getBoundingClientRect();
    if (!pdfBox.width || !dataBox.width) return;
    const focus = focusSet(state);

    for (const [attrId, els] of state.markers) {
      const row = state.rows.get(attrId);
      if (!row) continue;
      const rowBox = row.getBoundingClientRect();
      const isFocus = focus.has(attrId);
      for (const el of els) {
        // Arrows from value sources always; from context sources only when focused.
        if (!el._primary && !(isFocus && el.classList.contains('role-context'))) continue;
        const b = el.getBoundingClientRect();
        const visible = b.bottom > pdfBox.top && b.top < pdfBox.bottom && b.right > pdfBox.left && b.left < pdfBox.right;
        if (!visible) continue;

        // Start at the marker's bottom-right corner so the horizontal run sits in the gap
        // under the text line instead of striking through neighbouring cells.
        const sx = Math.min(b.right, pdfBox.right - 2);
        const sy = Math.min(Math.max(b.bottom + 1, pdfBox.top + 2), pdfBox.bottom - 2);
        const ex = dataBox.left + 6;
        const rowCy = rowBox.top + Math.min(rowBox.height / 2, 14);
        const ey = Math.min(Math.max(rowCy, dataBox.top + 8), dataBox.bottom - 8);
        const offscreen = rowCy !== ey;
        // Run horizontally along the marker's line to the pane edge (least intrusive over the
        // document), then curve through the gutter to the attribute row.
        const gx = pdfBox.right;
        const dx = Math.max(18, (ex - gx) * 0.55);

        const color = el.style.getPropertyValue('--attr-color') || '#333';
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('d', `M${sx},${sy} L${gx},${sy} C${gx + dx},${sy} ${ex - dx},${ey} ${ex - 7},${ey}`);
        path.setAttribute('class', `arrow${isFocus ? ' focus' : ''}${focus.size && !isFocus ? ' dim' : ''}${offscreen ? ' offscreen' : ''}${el.classList.contains('role-context') ? ' context' : ''}`);
        path.style.stroke = color;
        const head = document.createElementNS(NS, 'path');
        head.setAttribute('d', `M${ex - 8},${ey - 4.5} L${ex},${ey} L${ex - 8},${ey + 4.5} z`);
        head.setAttribute('class', `arrow-head${isFocus ? ' focus' : ''}${focus.size && !isFocus ? ' dim' : ''}`);
        head.style.fill = color;
        const dot = document.createElementNS(NS, 'circle');
        dot.setAttribute('cx', sx);
        dot.setAttribute('cy', sy);
        dot.setAttribute('r', isFocus ? 3 : 2);
        dot.setAttribute('class', `arrow-dot${focus.size && !isFocus ? ' dim' : ''}`);
        dot.style.fill = color;
        this.layer.append(path, head, dot);
      }
    }
  }
}

// ---------------------------------------------------------------- tooltip

class Tooltip {
  constructor(el) {
    this.el = el;
  }

  show(attrs, event) {
    if (!attrs?.length) return this.hide();
    const parts =
      attrs.length === 1
        ? this.#detail(attrs[0])
        : [
            h('div.tt-multi', {}, `${attrs.length} attributes cite this text`),
            ...attrs.map((a) =>
              h(
                'div.tt-block',
                {},
                h('div.tt-head', {}, h('strong', {}, a.name), h('span.status-badge', { class: `status-badge status-${a.status}` }, STATUS_LABEL[a.status])),
                h('div.tt-value', {}, formatValue(a)),
                a.note ? h('div.tt-note', {}, h('span.tt-note-label', {}, 'Note / logic'), a.note) : null,
              ),
            ),
          ];
    this.el.replaceChildren(...parts.filter(Boolean));
    this.el.hidden = false;
    if (event) this.move(event);
  }

  #detail(attr) {
    const sources = attr.sources.map((s) =>
      h(
        'li',
        { class: `tt-source role-${s.role}${s.status !== 'ok' ? ' broken' : ''}` },
        h('span.tt-role', {}, s.label || s.role),
        s.rects[0] ? h('span.tt-page', {}, `p.${s.rects[0].page}`) : null,
        h('span.tt-quote', {}, `“${s.text ?? s.quote ?? ''}”`),
        s.status !== 'ok' ? h('span.tt-bad', {}, ` — ${s.status.replace('_', ' ')}`) : null,
      ),
    );
    return [
      h('div.tt-head', {}, h('strong', {}, attr.name), h('span.status-badge', { class: `status-badge status-${attr.status}` }, STATUS_LABEL[attr.status])),
      h('div.tt-value', {}, formatValue(attr)),
      attr.spec ? h('div.tt-type', {}, h('span.tt-type-label', {}, 'type'), describeType(attr.spec)) : null,
      attr.value !== null && attr.value !== undefined && typeof attr.value === 'object'
        ? h('pre.tt-raw', {}, JSON.stringify(attr.value))
        : null,
      attr.note ? h('div.tt-note', {}, h('span.tt-note-label', {}, 'Note / logic'), attr.note) : null,
      attr.issues?.length ? h('ul.tt-issues', {}, attr.issues.map((i) => h('li', {}, i))) : null,
      attr.checks?.length
        ? h(
            'ul.tt-checks',
            {},
            attr.checks.map((c) =>
              h('li', { class: `check-${c.status}` }, h('span.check-icon', {}, CHECK_ICON[c.status]), this.checkName?.(c.id) ?? c.id),
            ),
          )
        : null,
      sources.length ? h('ul.tt-sources', {}, sources) : null,
    ];
  }

  showCheck(def, res, event) {
    if (!def || !res) return this.hide();
    const sources = (def.sources ?? []).map((s) =>
      h(
        'li',
        { class: `tt-source role-context${s.status !== 'ok' ? ' broken' : ''}` },
        h('span.tt-role', {}, s.label || 'source'),
        s.rects[0] ? h('span.tt-page', {}, `p.${s.rects[0].page}`) : null,
        h('span.tt-quote', {}, `“${s.text ?? s.quote ?? ''}”`),
      ),
    );
    this.el.replaceChildren(
      ...[
        h('div.tt-head', {}, h('strong', {}, def.name), h('span.check-badge', { class: `check-badge check-${res.status}` }, CHECK_LABEL[res.status])),
        h('div.tt-formula', {}, def.formula),
        def.when ? h('div.tt-type', {}, h('span.tt-type-label', {}, 'when'), def.when) : null,
        res.detail ? h('div.tt-value', {}, res.detail) : null,
        res.reason ? h('div.tt-type', {}, h('span.tt-type-label', {}, 'skipped'), res.reason) : null,
        def.tolerance > 1e-6 ? h('div.tt-type', {}, h('span.tt-type-label', {}, 'tolerance'), `± ${def.tolerance}`) : null,
        def.note ? h('div.tt-note', {}, h('span.tt-note-label', {}, 'Note / logic'), def.note) : null,
        sources.length ? h('ul.tt-sources', {}, sources) : null,
      ].filter(Boolean),
    );
    this.el.hidden = false;
    if (event) this.move(event);
  }

  move(e) {
    if (this.el.hidden) return;
    const pad = 14;
    const { innerWidth: W, innerHeight: H } = window;
    const r = this.el.getBoundingClientRect();
    let x = e.clientX + pad;
    let y = e.clientY + pad;
    if (x + r.width > W - 8) x = e.clientX - r.width - pad;
    if (y + r.height > H - 8) y = Math.max(8, e.clientY - r.height - pad);
    this.el.style.transform = `translate(${Math.max(8, x)}px, ${y}px)`;
  }

  hide() {
    this.el.hidden = true;
  }
}

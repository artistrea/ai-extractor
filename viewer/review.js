// The review screen: PDF with source markers on the left, extracted data on the right,
// arrows from every on-screen source marker to the row it supports.
//
// Two views of the same data, switched with the toolbar tabs or `V` (the selection follows):
//   by source (default): one row per claim, in page order; the selected claim lists the records using it
//   by record:           one record's values (a row per field)
// Both views share the PDF pane, markers, arrows, tooltip, menu and keyboard handling: they only differ in
// which rows they show (`items(state)`), keyed by `id` (claim id, or field id within the record).

import { h, clear, formatValue, describeType, STATUSES, STATUS_LABEL, STATUS_HELP } from './dom.js';
import { PdfView } from './pdfview.js';
import { ACTIONS, MENU_ITEMS, SCREEN_KEYS } from './actions.js';
import { ActionMenu } from './menu.js';
import { textSizeControls } from './textsize.js';
import { frozen, loadReview, loadSession, pdfSource, exportHref } from './data.js';

const PALETTE = ['#d9480f', '#1971c2', '#2f9e44', '#9c36b5', '#e8590c', '#0c8599', '#c2255c', '#5c940d', '#6741d9', '#a61e4d'];

const VIEW_KEY = 'ai-extractor.view';
const TYPED_VIEW_KEY = 'ai-extractor.view.typed'; // extractions with outputs remember their own last view
const KEYS_KEY = 'ai-extractor.showShortcuts';
const SPLIT_KEY = 'ai-extractor.split';
const VIEWS = [
  { id: 'source', label: 'By source', help: 'One row per value as read from the PDF, in page order. Review each value once, and which records use it.' },
  { id: 'record', label: 'By record', help: 'One record at a time, a row per field.' },
  { id: 'yaml', label: 'YAML', help: 'The file the program reads: the whole file built by assemble, or one output. One row per value.' },
];

export async function renderReview(app, { slug, view: requestedView, recordId, attrId, claimId, outputId, rowId }, ui) {
  const [review, session] = await Promise.all([
    loadReview(slug),
    loadSession(),
  ]);
  document.title = `${review.title} — ai-extractor`;
  const fieldSpecs = new Map((review.fields ?? []).map((f) => [f.id, f]));
  const claimById = new Map((review.claims ?? []).map((c) => [c.id, c]));
  for (const c of claimById.values()) {
    c.spec = fieldSpecs.get(c.field) ?? null;
    c.uses = [];
    c.isClaim = true;
  }
  for (const r of review.records) {
    for (const a of r.attributes) {
      a.spec = fieldSpecs.get(a.id) ?? null;
      a.recordId = r.id;
      claimById.get(a.claim)?.uses.push(a);
    }
  }
  // Typed records (extractions with targets): list them by type in the record picker.
  const typeName = new Map((review.types ?? []).map((t) => [t.ref, t.name]));
  for (const r of review.records) if (r.type && !r.group) r.group = typeName.get(r.type) ?? null;
  const recordById = new Map(review.records.map((r) => [r.id, r]));
  const yaml = yamlDocs(review, recordById, slug);
  ui.crumb.replaceChildren(h('span.crumb-sep', {}, '/'), h('span.crumb-title', { title: review.title }, review.title));

  const pdfPane = h('section.pdf-pane', { 'aria-label': 'Source document' });
  const gutter = h('div.gutter');
  const dataPane = h('section.data-pane', { 'aria-label': 'Extracted data' });
  const layout = h('div.review', {}, pdfPane, gutter, dataPane);
  clear(app).append(layout);

  const view = new PdfView(pdfPane);
  const hasYaml = yaml.docs.length > 0;
  const stored = localStorage.getItem(hasYaml ? TYPED_VIEW_KEY : VIEW_KEY);
  const fallback = hasYaml ? 'yaml' : 'source';
  const mode = requestedView ?? (recordId ? 'record' : viewIds(hasYaml).includes(stored) ? stored : fallback);
  const state = {
    review,
    view,
    mode: mode === 'yaml' ? (hasYaml ? 'yaml' : 'record') : claimById.size ? mode : 'record',
    hasYaml,
    // the YAML view's document: a whole file built by `assemble` (first, if any) or one output
    doc: yaml.docs.find((d) => d.key === outputId) ?? yaml.docs[0] ?? null,
    yamlDocs: yaml.docs,
    yamlById: yaml.byId, // row id "<record>/<field>" -> row (proxy of the attribute)
    record: review.records.find((r) => r.id === recordId) ?? review.records[0] ?? null,
    claimList: sortByPosition([...claimById.values()]),
    claimById,
    recordById,
    selected: null, // row id: attribute (field) id in the record view, claim id in the source view
    hovered: [], // attribute ids under the pointer (several when attributes share a source)
    hoveredCheck: null, // check id under the pointer (its sources are drawn as context markers)
    checkDefs: new Map((review.checks ?? []).map((c) => [c.id, c])),
    checkMarkers: new Map(), // check id -> marker elements of its sources
    spots: new Map(), // "role|page|x1,y1,x2,y2" -> attribute ids citing exactly that box
    filters: Object.fromEntries(Object.entries(FILTERS).map(([m, dims]) => [m, new Map(dims.map((d) => [d.id, new Set(d.values)]))])), // view -> dimension -> values shown
    markers: new Map(), // row id -> marker elements
    rows: new Map(), // row id -> row element
  };

  // Toolbar: view switch, who is reviewing, zoom, exports
  const viewTabs = h(
    'div.view-switch',
    { role: 'tablist', 'aria-label': 'View' },
    VIEWS.filter((v) => viewIds(hasYaml).includes(v.id)).map((v) =>
      h('button.view-tab', { type: 'button', role: 'tab', dataset: { view: v.id }, title: `${v.help} (V switches views)`, on: { click: () => switchView(ctx, v.id) } }, v.label),
    ),
  );
  ui.toolbar.replaceChildren(
    viewTabs,
    h('span.tool-sep'),
    reviewerLabel(session),
    h('span.tool-sep'),
    h('button.tool', { title: 'Zoom out (-)', on: { click: () => view.setZoom(view.zoom / 1.2) } }, '−'),
    h('button.tool', { title: 'Fit width (0)', on: { click: () => view.setZoom(1) } }, 'fit'),
    h('button.tool', { title: 'Zoom in (+)', on: { click: () => view.setZoom(view.zoom * 1.2) } }, '+'),
    h('span.tool-sep'),
    textSizeControls(() => {
      arrows.schedule();
      if (tooltip.pinned) placeDetails(ctx);
    }),
    h('span.tool-sep'),
    // CSV and the export schema are per-field tables: not for typed records (extractions with targets)
    ...EXPORTS.filter(([ext]) => (review.targets ? !FLAT_ONLY.includes(ext) : !TYPED_ONLY.includes(ext))).map(([ext, label, title]) => {
      const link = exportHref(slug, ext);
      return link ? h('a.tool', { href: link.href, download: link.download, title }, label) : null;
    }).filter(Boolean),
  );

  const arrows = new Arrows(state, pdfPane, dataPane);
  const tooltip = new Tooltip(document.getElementById('tooltip'));
  tooltip.checkName = (id) => state.checkDefs.get(id)?.name;
  tooltip.extras = (item) => ACTIONS.map((act) => (item.isClaim ? act.claimTooltip?.(item) : act.tooltip?.(item)));
  tooltip.record = (id) => state.recordById.get(id);
  view.onLayout = () => arrows.schedule();
  const onMove = () => {
    arrows.schedule();
    if (tooltip.pinned) placeDetails(ctx);
  };
  pdfPane.addEventListener('scroll', onMove, { passive: true });
  dataPane.addEventListener('scroll', onMove, { passive: true });
  window.addEventListener('resize', onMove);

  // Marker legend: an overlay at the bottom left of the PDF (pointer events pass through to the markers).
  layout.append(
    h(
      'div.legend',
      { 'aria-label': 'Marker legend' },
      h('span', {}, h('i.swatch.swatch-idle'), 'cited value'),
      h('span', {}, h('i.swatch.swatch-value'), 'the selected value (or the hovered one when nothing is selected)'),
      h('span', {}, h('i.swatch.swatch-context'), 'its context (row / column / notes)'),
      h('span', {}, h('i.swatch.swatch-broken'), 'broken citation'),
    ),
  );

  const ctx = {
    state, view, arrows, tooltip, dataPane, pdfPane, slug, viewTabs,
    menu: new ActionMenu(),
    details: false, // the D popup is open
    showKeys: localStorage.getItem(KEYS_KEY) === '1', // the shortcut line (?) is shown
    recordPanel: null, // the open record picker list
  };
  setupSplit(layout, gutter, onMove);
  ctx.api = actionApi(ctx, session);
  updateViewTabs(ctx);
  renderDataPane(ctx);

  try {
    await view.load(pdfSource(slug));
  } catch (e) {
    pdfPane.replaceChildren(h('p.error', {}, `Could not load the PDF: ${e.message}`));
    return () => {};
  }
  buildMarkers(ctx);
  const initial = state.mode === 'source' ? claimId : state.mode === 'yaml' ? rowId : attrId;
  if (initial && state.rows.has(initial)) select(ctx, initial, { scrollPdf: true, scrollData: true });
  else setUrl(ctx);

  const onKey = (e) => onKeyDown(ctx, e);
  document.addEventListener('keydown', onKey);

  return () => {
    document.removeEventListener('keydown', onKey);
    ctx.menu.close();
    ctx.stickyObserver?.disconnect();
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
  state.checkRows = [];

  // One line: title, meta, then Prompt / Extractor notes (open full width).
  const header = h(
    'div.data-header',
    {},
    h('h1', { title: review.title }, review.title),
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

  closeRecordPanel(ctx);
  const parts = state.mode === 'source' ? renderSourceBody(ctx) : state.mode === 'yaml' ? renderYamlBody(ctx) : [renderRecordBody(ctx)];
  clear(dataPane).append(header, ...parts);
}

function renderRecordNav(ctx) {
  const { state } = ctx;
  const records = h('nav.records', { 'aria-label': 'Records' });
  const groups = new Map();
  for (const r of state.review.records) {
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
              ACTIONS.map((act) => act.chip?.(r)),
            ),
          ),
        ),
      ),
    );
  }
  return records;
}

/** Filter buttons for the current view; counts are over `rows` (every row the view could show). */
function filterBar(ctx, rows) {
  const { state } = ctx;
  const setFilter = (dim, values) => {
    state.filters[state.mode].set(dim.id, new Set(values));
    rerender(ctx);
  };
  return FILTERS[state.mode].map((dim) => {
    const shown = state.filters[state.mode].get(dim.id);
    const all = shown.size === dim.values.length;
    return h(
      'div.filters',
      { dataset: { dim: dim.id } },
      h('span.filter-label', {}, dim.label),
      dim.values.map((v) => {
        const n = rows.filter((a) => dim.of(a) === v).length;
        return h(
          'button.filter',
          {
            class: `filter ${dim.id}-${v}${shown.has(v) ? ' on' : ''}`,
            title: `${dim.help[v]}\nClick: toggle · Alt+click: only this`,
            on: {
              click: (e) => {
                if (e.altKey) return setFilter(dim, [v]);
                const next = new Set(shown);
                next.has(v) ? next.delete(v) : next.add(v);
                setFilter(dim, next);
              },
            },
          },
          h('span.dot'),
          `${dim.labels[v]} ${n}`,
        );
      }),
      (dim.presets ?? []).map((p) =>
        h('button.filter-preset', { title: `Show only: ${p.values.map((v) => dim.labels[v]).join(', ')}`, on: { click: () => setFilter(dim, p.values) } }, p.label),
      ),
      all ? null : h('button.filter-preset', { title: 'Show every value', on: { click: () => setFilter(dim, dim.values) } }, 'all'),
    );
  });
}

/** A row in either view: `item` is a record's value (by record) or a claim (by source); `i` its position. */
function itemRow(ctx, item, i, extraMeta = []) {
  const { state } = ctx;
  const color = PALETTE[i % PALETTE.length];
  const pages = [...new Set(item.sources.flatMap((s) => s.rects.map((x) => x.page)))];
  const row = h(
    'li.attr',
    {
      class: `attr status-${item.status}`,
      tabindex: 0,
      dataset: { attr: item.id },
      style: { '--attr-color': color },
      on: {
        mouseenter: (e) => hover(ctx, [item.id], e),
        mousemove: (e) => ctx.tooltip.move(e),
        mouseleave: () => hover(ctx, []),
        click: () => select(ctx, item.id === state.selected ? null : item.id, { scrollPdf: true }),
        keydown: (e) => {
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            select(ctx, item.id, { scrollPdf: true });
          }
        },
      },
    },
    h('span.attr-num', {}, String(i + 1)),
    h('span.attr-name', {}, item.name),
    h('span.attr-value', {}, formatValue(item)),
    h(
      'span.attr-meta',
      {},
      item.note ? h('span.note-icon', { title: 'Has a note (hover to read)' }, 'ƒ') : null,
      item.isClaim ? null : checkBadge(state, item),
      h('span.status-badge', { class: `status-badge status-${item.status}`, title: STATUS_HELP[item.status] }, STATUS_LABEL[item.status]),
      pages.length ? h('span.attr-pages', {}, `p.${pages.join(',')}`) : null,
      ...extraMeta,
    ),
    h(
      'span.attr-actions',
      {},
      ACTIONS.map((act) => (item.isClaim ? act.claimBadge?.(item) : act.badge?.(item))),
      h(
        'button.menu-btn',
        {
          type: 'button',
          title: 'Actions (m)',
          'aria-haspopup': 'menu',
          'aria-expanded': 'false',
          on: {
            click: (e) => {
              e.stopPropagation();
              openMenu(ctx, item, e.currentTarget);
            },
          },
        },
        '⋯',
      ),
    ),
  );
  row._index = i + 1;
  state.rows.set(item.id, row);
  return row;
}

function renderRecordBody(ctx) {
  const { state } = ctx;
  const body = h('div.record-body');
  if (!state.record) {
    body.append(h('p.empty', {}, 'This extraction has no records.'));
    return body;
  }
  const r = state.record;
  const all = state.review.records.flatMap((x) => x.attributes);
  const sticky = h(
    'div.record-sticky',
    {},
    h('div.record-title', {}, recordPicker(ctx), stickyEnd(ctx, ACTIONS.map((act) => act.progress?.(r.attributes, all)))),
    filterBar(ctx, r.attributes),
    shortcutHelp(ctx),
  );
  body.append(sticky);
  if (r.description) body.append(h('p.record-desc', {}, r.description));
  reserveStickySpace(ctx, sticky);
  const list = h('ol.attrs');
  r.attributes.forEach((a, i) => {
    if (isVisible(state, a)) list.append(itemRow(ctx, a, i));
  });
  if (!list.children.length) list.append(h('li.empty', {}, 'No attributes match the filters.'));
  body.append(list);
  if (r.checks?.length) body.append(renderChecks(ctx, r));
  return body;
}

/** ‹ [group · record ▾] ›: the current record; the button opens the list of every record (chips by group). */
function recordPicker(ctx) {
  const { state } = ctx;
  const r = state.record;
  const i = state.review.records.indexOf(r);
  const n = state.review.records.length;
  const flags = countStatus(r, 'flagged');
  const wrap = h('div.record-picker');
  wrap.append(
    h('button.record-step', { type: 'button', title: 'Previous record ([)', disabled: i <= 0, on: { click: () => stepRecord(ctx, -1) } }, '‹'),
    h(
      'button.record-pick',
      {
        type: 'button',
        title: `${r.description ?? r.label}\nRecord ${i + 1} of ${n}. Click to choose another.`,
        'aria-haspopup': 'true',
        'aria-expanded': 'false',
        on: {
          click: (e) => {
            e.stopPropagation();
            toggleRecordPanel(ctx, wrap, e.currentTarget);
          },
        },
      },
      r.group ? h('span.record-pick-group', {}, r.group) : null,
      h(
        'span.record-pick-main',
        {},
        h('span.record-pick-label', {}, r.label),
        flags ? h('span.chip-flag', { title: 'flagged attributes' }, `⚑${flags}`) : null,
        ACTIONS.map((act) => act.chip?.(r)),
        h('span.record-pick-caret', {}, '▾'),
      ),
    ),
    h('button.record-step', { type: 'button', title: 'Next record (])', disabled: i >= n - 1, on: { click: () => stepRecord(ctx, 1) } }, '›'),
  );
  return wrap;
}

function toggleRecordPanel(ctx, wrap, button) {
  if (ctx.recordPanel) return closeRecordPanel(ctx);
  const panel = h('div.record-panel', { on: { click: (e) => e.stopPropagation() } }, renderRecordNav(ctx));
  wrap.append(panel);
  button.setAttribute('aria-expanded', 'true');
  const onPointer = (e) => {
    if (!wrap.contains(e.target)) closeRecordPanel(ctx);
  };
  document.addEventListener('pointerdown', onPointer, true);
  ctx.recordPanel = { panel, close: () => (document.removeEventListener('pointerdown', onPointer, true), panel.remove(), button.setAttribute('aria-expanded', 'false')) };
  (panel.querySelector('.record-chip.active') ?? panel.querySelector('.record-chip'))?.focus();
}

function closeRecordPanel(ctx) {
  ctx.recordPanel?.close();
  ctx.recordPanel = null;
}

function stepRecord(ctx, d) {
  const { state } = ctx;
  if (state.mode !== 'record') return;
  const next = state.review.records[state.review.records.indexOf(state.record) + d];
  if (next) switchRecord(ctx, next);
}

// ---------------------------------------------------------------- YAML view (outputs, assembled files)

/**
 * Documents of the YAML view: the whole files built from this extraction by `assemble` (review.assembled, added
 * by the server) and each output (review.outputs). A row is a proxy of the record's attribute (Object.create:
 * review state, sources, actions are the attribute's own) whose `id` is "<record>/<field>"; the same row object
 * is used by the output and by every assembled file that includes it.
 * doc = { key, kind, id, sub, yaml, rows, rowIds, valueAt: Map(line → { row, end }), childAt, otherAt, output?, assembled? }
 */
function yamlDocs(review, recordById, slug) {
  const byId = new Map();
  const docs = [];
  const outDocs = [];
  for (const o of review.outputs ?? []) {
    const doc = { key: o.id, kind: 'output', id: o.id, output: o, yaml: o.yaml, rows: [], valueAt: new Map(), childAt: new Map(), otherAt: new Map() };
    doc.sub = review.types?.find((t) => t.ref === o.type)?.name ?? o.type;
    for (const line of o.lines) {
      if (line.child) {
        if (!doc.childAt.has(line.line)) doc.childAt.set(line.line, line);
        continue;
      }
      const attr = recordById.get(line.record)?.attributes.find((a) => a.id === line.field);
      if (!attr) continue;
      const id = `${line.record}/${line.field}`;
      const row = Object.create(attr, { id: { value: id, enumerable: true }, field: { value: attr.id } });
      byId.set(id, row);
      doc.rows.push(row);
      doc.valueAt.set(line.line, { row, end: line.end });
    }
    outDocs.push(doc);
  }
  for (const a of review.assembled ?? []) {
    const doc = { key: `@${a.id}`, kind: 'assembled', id: a.id, slug, sub: 'whole file', assembled: a, yaml: a.yaml ?? '', rows: [], valueAt: new Map(), childAt: new Map(), otherAt: new Map() };
    for (const line of a.lines) {
      if (line.extraction !== slug) {
        if (!doc.otherAt.has(line.line)) doc.otherAt.set(line.line, line);
      } else if (line.child) {
        if (!doc.childAt.has(line.line)) doc.childAt.set(line.line, line);
      } else {
        const row = byId.get(`${line.record}/${line.field}`);
        // an output used twice in the file: its values are reviewable at their first place only
        if (!row || doc.rows.includes(row)) continue;
        doc.rows.push(row);
        doc.valueAt.set(line.line, { row, end: line.end });
      }
    }
    docs.push(doc);
  }
  docs.push(...outDocs);
  for (const d of docs) d.rowIds = new Set(d.rows.map((r) => r.id));
  return { docs, byId };
}

function renderYamlBody(ctx) {
  const { state } = ctx;
  const doc = state.doc;
  if (!doc) return [h('div.record-body', {}, h('p.empty', {}, 'This extraction has no outputs.'))];
  const rows = doc.rows;
  const all = [...state.yamlById.values()];
  const sticky = h(
    'div.record-sticky',
    {},
    h('div.record-title', {}, outputPicker(ctx), stickyEnd(ctx, ACTIONS.map((act) => act.progress?.(rows, all)))),
    filterBar(ctx, rows),
    shortcutHelp(ctx),
  );
  reserveStickySpace(ctx, sticky);

  const text = doc.yaml.replace(/\n$/, '').split('\n');
  const list = h('ol.attrs.yaml', { 'aria-label': `${doc.id} as YAML` });
  for (let ln = 0; doc.yaml && ln < text.length; ) {
    const at = doc.valueAt.get(ln);
    const row = at?.row;
    const end = at ? Math.max(ln, at.end) : ln;
    const lines = text.slice(ln, end + 1);
    const child = doc.childAt.get(ln);
    const other = doc.otherAt.get(ln);
    list.append(row && isVisible(state, row) ? yamlRow(ctx, row, rows.indexOf(row), lines, child) : yamlPlain(ctx, lines, child, row, other));
    ln = end + 1;
  }
  return [h('div.record-body', {}, sticky, doc.kind === 'output' ? outputErrors(state, doc) : assembledStatus(doc), list)];
}

function outputErrors(state, doc) {
  const o = doc.output;
  if (!o.errors.length) return null;
  return h(
    'div.output-errors',
    {},
    h('strong', {}, `Not a valid ${doc.sub}`),
    ' (the program would reject this output). Values the document does not give are left out; required ones show up here.',
    h('ul', {}, o.errors.map((e) => h('li', {}, h('code', {}, e.path.join('.') || '(top level)'), ` ${e.message}`))),
  );
}

const BLOCK_REASON = { unreviewed: 'not reviewed yet', outdated: 'changed since reviewed', rejected: 'marked incorrect', flagged: 'flagged', invalid: 'not valid against the target' };

/** What `assemble` says about the whole file: unusable (errors), blocked (problems), or ready. */
function assembledStatus(doc) {
  const a = doc.assembled;
  const file = h('code', {}, a.file);
  if (a.errors.length) {
    return h('div.output-errors', {}, h('strong', {}, 'Cannot build this file'), ' (', file, '):', h('ul', {}, a.errors.map((e) => h('li', {}, e))));
  }
  const blocked = Object.entries(a.blocked ?? {});
  if (!blocked.length) return h('div.assembled-note.ready', {}, 'Built by assemble: ', file, ' plus the extractions it names. Every value is confirmed: ', h('code', {}, `ai-extractor assemble extractions/${a.file}`), ' writes this file.');
  const others = a.problems.filter((p) => p.reason !== 'unreviewed');
  return h(
    'div.assembled-note',
    { class: `assembled-note${others.length ? ' bad' : ''}` },
    'Built by assemble: ', file, ' plus the extractions it names. ',
    h('strong', {}, '"assemble" refuses it for now: '),
    blocked.map(([r, n]) => `${n} ${n === 1 ? 'value' : 'values'} ${BLOCK_REASON[r] ?? r}`).join(', '),
    '.',
    a.omitted ? ` ${a.omitted} of them have no line here (not found / not applicable, so left out): review them By record.` : '',
    others.length ? h('ul', {}, others.map((p) => h('li', {}, p.extraction && p.extraction !== doc.slug ? `${p.extraction}: ` : '', p.detail))) : null,
  );
}

/** `  key: value` with the key set apart (indentation and "- " kept as they are). */
function yamlText(line) {
  const m = /^(\s*(?:- )*)([^\s:#][^:#]*?:)(\s.*|)$/.exec(line);
  if (!m) return [line];
  return [m[1], h('span.yaml-key', {}, m[2]), m[3]];
}

/** The record a list item / nested object line opens: hover shows its name and outlines its own sources. */
function childHint(ctx, child) {
  const r = child && ctx.state.recordById.get(child.record);
  if (!r) return {};
  return {
    title: `${recordName(r)}${r.description ? `\n${r.description}` : ''}`,
    on: { mouseenter: () => showRecordSources(ctx, r), mouseleave: () => showRecordSources(ctx, null) },
  };
}

/**
 * A line without a reviewable value here: structure (`orbits:`), run settings of an assembled file, a value from
 * another extraction, or a value the filters hide (kept so the YAML reads whole).
 */
function yamlPlain(ctx, lines, child, hiddenRow, other) {
  const hint = childHint(ctx, child);
  const title = hiddenRow ? 'Hidden by the filters' : other ? `From extraction "${other.extraction}", output "${other.output}"` : hint.title;
  return h(
    'li.yaml-line',
    { class: `yaml-line${hiddenRow ? ' filtered' : ''}${other ? ' other' : ''}`, title, on: hint.on },
    h('code.yaml-code', {}, lines.flatMap((l, i) => [i ? '\n' : '', ...yamlText(l)])),
  );
}

function yamlRow(ctx, item, i, lines, child) {
  const { state } = ctx;
  const color = PALETTE[i % PALETTE.length];
  const row = h(
    'li.attr.yaml-row',
    {
      class: `attr yaml-row status-${item.status}`,
      tabindex: 0,
      dataset: { attr: item.id },
      style: { '--attr-color': color },
      on: {
        mouseenter: (e) => hover(ctx, [item.id], e),
        mousemove: (e) => ctx.tooltip.move(e),
        mouseleave: () => hover(ctx, []),
        click: () => select(ctx, item.id === state.selected ? null : item.id, { scrollPdf: true }),
        keydown: (e) => {
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            select(ctx, item.id, { scrollPdf: true });
          }
        },
      },
    },
    h('span.attr-num', {}, String(i + 1)),
    h('code.yaml-code', child ? childHint(ctx, child) : {}, lines.flatMap((l, k) => [k ? '\n' : '', ...yamlText(l)])),
    h(
      'span.attr-meta',
      {},
      item.note ? h('span.note-icon', { title: 'Has a note (hover to read)' }, 'ƒ') : null,
      checkBadge(state, item),
      h('span.status-badge', { class: `status-badge status-${item.status}`, title: STATUS_HELP[item.status] }, STATUS_LABEL[item.status]),
    ),
    h(
      'span.attr-actions',
      {},
      ACTIONS.map((act) => act.badge?.(item)),
      h(
        'button.menu-btn',
        {
          type: 'button',
          title: 'Actions (m)',
          'aria-haspopup': 'menu',
          'aria-expanded': 'false',
          on: {
            click: (e) => {
              e.stopPropagation();
              openMenu(ctx, item, e.currentTarget);
            },
          },
        },
        '⋯',
      ),
    ),
  );
  row._index = i + 1;
  state.rows.set(item.id, row);
  return row;
}

/** ‹ [document ▾] ›: which YAML is shown, a whole assembled file or one output (‹ › and [ ] step through them). */
function outputPicker(ctx) {
  const { state } = ctx;
  const docs = state.yamlDocs;
  const d = state.doc;
  const i = docs.indexOf(d);
  const group = d.kind === 'assembled' ? 'File' : 'Output';
  const label = h('span.record-pick-main', {}, h('span.record-pick-label', {}, d.id), h('span.output-type', {}, d.sub));
  if (docs.length < 2) return h('div.record-picker', { title: `${group} "${d.id}"` }, h('span.record-pick.static', {}, h('span.record-pick-group', {}, group), label));
  const option = (x) => h('option', { value: x.key, selected: x === d }, x.id);
  const files = docs.filter((x) => x.kind === 'assembled');
  const outs = docs.filter((x) => x.kind === 'output');
  return h(
    'div.record-picker',
    {},
    h('button.record-step', { type: 'button', title: 'Previous ([)', disabled: i <= 0, on: { click: () => stepOutput(ctx, -1) } }, '‹'),
    h(
      'label.record-pick.output-pick',
      { title: d.kind === 'assembled' ? `The whole file built from ${d.assembled.file} (as the program reads it)` : `Output ${outs.indexOf(d) + 1} of ${outs.length} (a ${d.output.type})` },
      h('span.record-pick-group', {}, group),
      h(
        'select.output-select',
        { on: { change: (e) => switchOutput(ctx, docs.find((x) => x.key === e.target.value)) } },
        files.length ? h('optgroup', { label: 'Whole files (assemble)' }, files.map(option)) : null,
        h('optgroup', { label: 'Outputs of this extraction' }, outs.map(option)),
      ),
      h('span.output-type', {}, d.sub),
    ),
    h('button.record-step', { type: 'button', title: 'Next (])', disabled: i >= docs.length - 1, on: { click: () => stepOutput(ctx, 1) } }, '›'),
  );
}

function stepOutput(ctx, d) {
  const docs = ctx.state.yamlDocs;
  const next = docs[docs.indexOf(ctx.state.doc) + d];
  if (next) switchOutput(ctx, next);
}

function switchOutput(ctx, doc) {
  const { state } = ctx;
  if (!doc || doc === state.doc) return;
  state.doc = doc;
  state.selected = null;
  ctx.tooltip.hide();
  renderDataPane(ctx);
  ctx.dataPane.scrollTop = 0;
  buildMarkers(ctx);
  setUrl(ctx);
  refreshDetails(ctx);
}

// ---------------------------------------------------------------- next to review (U)

const needsReview = (item) => ACTIONS.some((act) => (item.isClaim ? act.claimNeedsReview?.(item) : act.needsReview?.(item)));

/**
 * U: the next row (after the selected one, wrapping around) that still needs review and that the filters show.
 * By record it goes on through the following records. Filters are left alone.
 */
function nextToReview(ctx) {
  const { state } = ctx;
  const after = (list, id) => {
    const i = list.findIndex((x) => x.id === id);
    return [list.slice(i + 1), list.slice(0, i + 1)];
  };
  let hit = null;
  if (state.mode === 'source') {
    const [rest, before] = after(state.claimList, state.selected);
    hit = [...rest, ...before].find((c) => isVisible(state, c) && needsReview(c));
    if (hit) return select(ctx, hit.id, { scrollPdf: true, scrollData: true });
  } else if (state.mode === 'yaml') {
    const docs = state.yamlDocs;
    const di = docs.indexOf(state.doc);
    const [rest, before] = after(state.doc?.rows ?? [], state.selected);
    const order = [
      ...rest.map((a) => [state.doc, a]),
      ...[...docs.slice(di + 1), ...docs.slice(0, di)].flatMap((d) => d.rows.map((a) => [d, a])),
      ...before.map((a) => [state.doc, a]),
    ];
    hit = order.find(([, a]) => isVisible(state, a) && needsReview(a));
    if (hit) {
      if (hit[0] !== state.doc) switchOutput(ctx, hit[0]);
      return select(ctx, hit[1].id, { scrollPdf: true, scrollData: true });
    }
  } else if (state.record) {
    const recs = state.review.records;
    const ri = recs.indexOf(state.record);
    const [rest, before] = after(state.record.attributes, state.selected);
    const order = [
      ...rest.map((a) => [state.record, a]),
      ...[...recs.slice(ri + 1), ...recs.slice(0, ri)].flatMap((r) => r.attributes.map((a) => [r, a])),
      ...before.map((a) => [state.record, a]),
    ];
    hit = order.find(([, a]) => isVisible(state, a) && needsReview(a));
    if (hit) {
      if (hit[0] !== state.record) switchRecord(ctx, hit[0]);
      return select(ctx, hit[1].id, { scrollPdf: true, scrollData: true });
    }
  }
  const all = state.mode === 'source' ? state.claimList : state.mode === 'yaml' ? [...state.yamlById.values()] : state.review.records.flatMap((r) => r.attributes);
  const hidden = all.filter((x) => !isVisible(state, x) && needsReview(x)).length;
  toast(hidden ? `Nothing left to review in the rows shown (${hidden} hidden by the filters).` : 'Nothing left to review.');
}

// ---------------------------------------------------------------- resizable split

/** Drag the gutter to share the width between the PDF and the data; double-click resets. Remembered. */
function setupSplit(layout, gutter, onChange) {
  const apply = (f) => {
    layout.style.gridTemplateColumns = f ? `minmax(0, ${f}fr) var(--gutter) minmax(20rem, ${1 - f}fr)` : '';
  };
  const saved = Number(localStorage.getItem(SPLIT_KEY));
  apply(saved > 0 && saved < 1 ? saved : null);
  gutter.title = 'Drag to resize the panes · double-click to reset';
  // Visible affordance: a divider line plus a grip in the middle (drawn above the arrows).
  gutter.append(h('div.gutter-line'), h('div.gutter-grip', { 'aria-hidden': 'true' }, h('span'), h('span'), h('span')));
  gutter.setAttribute('role', 'separator');
  gutter.setAttribute('aria-orientation', 'vertical');
  gutter.setAttribute('aria-label', 'Resize the PDF and data panes');
  gutter.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    layout.classList.add('resizing');
    const move = (ev) => {
      const b = layout.getBoundingClientRect();
      const g = gutter.offsetWidth;
      const f = Math.min(0.8, Math.max(0.2, (ev.clientX - b.left - g / 2) / (b.width - g)));
      apply(f);
      localStorage.setItem(SPLIT_KEY, f.toFixed(3));
      onChange();
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      layout.classList.remove('resizing');
      onChange();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
  gutter.addEventListener('dblclick', () => {
    localStorage.removeItem(SPLIT_KEY);
    apply(null);
    onChange();
  });
}

// ---------------------------------------------------------------- by source

/** Claims in reading order: page, then top to bottom (PDF y grows upwards), then left to right. */
function sortByPosition(claims) {
  const pos = (c) => {
    const rect = c.sources.find((s) => s.role === 'value' && s.rects.length)?.rects[0] ?? c.sources.find((s) => s.rects.length)?.rects[0];
    return rect ? [rect.page, -rect.r[3], rect.r[0]] : [Infinity, 0, 0];
  };
  for (const c of claims) c._pos = pos(c);
  return claims.sort((a, b) => a._pos[0] - b._pos[0] || a._pos[1] - b._pos[1] || a._pos[2] - b._pos[2] || a.id.localeCompare(b.id));
}

const recordName = (r) => (r ? (r.group ? `${r.group} · ${r.label}` : r.label) : '?');

function renderSourceBody(ctx) {
  const { state } = ctx;
  const claims = state.claimList;
  const sticky = h(
    'div.record-sticky',
    {},
    h(
      'div.record-title',
      {},
      h('span.record-title-group', {}, 'All records'),
      h('h2', {}, `${claims.length} values, in page order`),
      stickyEnd(ctx, ACTIONS.map((act) => act.claimProgress?.(claims))),
    ),
    filterBar(ctx, claims),
    shortcutHelp(ctx),
  );
  reserveStickySpace(ctx, sticky);
  const list = h('ol.attrs.claims');
  let page = null;
  claims.forEach((c, i) => {
    if (!isVisible(state, c)) return;
    const p = Number.isFinite(c._pos[0]) ? c._pos[0] : null;
    if (p !== page || !list.children.length) {
      list.append(h('li.page-sep', {}, p ? `Page ${p}` : 'No cited text'));
      page = p;
    }
    const meta = [
      c.uses.length > 1 ? h('span.uses-count', { title: c.uses.map((a) => recordName(state.recordById.get(a.recordId))).join('\n') }, `${c.uses.length} records`) : null,
    ];
    const row = itemRow(ctx, c, i, meta);
    if (c.id === state.selected) row.append(useList(ctx, c));
    list.append(row);
  });
  if (!list.children.length) list.append(h('li.empty', {}, 'No values match the filters.'));
  return [h('div.record-body', {}, sticky, list)];
}

/** Under the selected claim: every record using it, each with its own ✓ / ✗ ("does it apply here?"). */
function useList(ctx, claim) {
  const { state } = ctx;
  return h(
    'div.use-list',
    { on: { click: (e) => e.stopPropagation() } },
    h('div.use-head', {}, claim.uses.length === 1 ? 'Used by 1 record. Does the value apply to it?' : `Used by ${claim.uses.length} records. Does the value apply to each?`),
    h(
      'ul',
      {},
      claim.uses.map((a) => {
        const r = state.recordById.get(a.recordId);
        return h(
          'li.use',
          {
            class: `use review-${a.review?.use?.state ?? 'unreviewed'}`,
            on: { mouseenter: () => showRecordSources(ctx, r), mouseleave: () => showRecordSources(ctx, null) },
          },
          h(
            'button.use-record',
            { type: 'button', title: 'Open this record in the record view', on: { click: () => switchView(ctx, 'record', { recordId: r.id, attrId: a.id }) } },
            r.group ? h('span.use-group', {}, `${r.group} · `) : null,
            r.label,
          ),
          ACTIONS.map((act) => act.useControls?.(a, ctx.api)),
        );
      }),
    ),
  );
}

/** Outline a record's own sources (its column header, band…) while its line under a claim is hovered. */
function showRecordSources(ctx, record) {
  const { view } = ctx;
  for (const el of ctx.recordSourceMarkers ?? []) el.remove();
  ctx.recordSourceMarkers = [];
  for (const s of record?.sources ?? []) {
    for (const rect of s.rects ?? []) {
      const pct = view.rectToPercent(rect.page, rect.r);
      const overlay = view.overlayFor(rect.page);
      if (!pct || !overlay) continue;
      const el = h('div.marker.role-context.check-src.show', {
        style: { left: `${pct.left}%`, top: `${pct.top}%`, width: `${pct.width}%`, height: `${pct.height}%` },
      });
      overlay.append(el);
      ctx.recordSourceMarkers.push(el);
    }
  }
}

/** Keep the record list under the selected claim only (cheaper than re-rendering 300 rows on every click). */
function updateUseList(ctx) {
  const { state } = ctx;
  if (state.mode !== 'source') return;
  for (const el of ctx.dataPane.querySelectorAll('.use-list')) el.remove();
  const claim = state.selected && state.claimById.get(state.selected);
  if (claim) state.rows.get(claim.id)?.append(useList(ctx, claim));
}

// ---------------------------------------------------------------- switching views

function updateViewTabs(ctx) {
  for (const b of ctx.viewTabs.children) {
    const on = b.dataset.view === ctx.state.mode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
}

/**
 * Switch views, keeping your place: a selected value opens its claim, a selected claim opens it in the
 * current record (if it uses it) or the first record that does. `target` picks an explicit record/claim.
 */
function switchView(ctx, mode, target = {}) {
  const { state } = ctx;
  if (mode === state.mode && !target.recordId && !target.claimId) return;
  if (mode === 'source' && !state.claimById.size) return;
  if (mode === 'yaml' && !state.hasYaml) return;
  const from = state.selected ? itemById(state, state.selected) : null;
  let sel = null;
  if (mode === 'source') {
    sel = target.claimId ?? (from && !from.isClaim ? from.claim : null);
  } else if (mode === 'yaml') {
    // a value → its line; a claim → the line of a record using it (in the current output if possible)
    const uses = from?.isClaim ? from.uses : from ? [from] : [];
    const ids = uses.map((a) => `${a.recordId}/${a.field ?? a.id}`).filter((id) => state.yamlById.has(id));
    const here = ids.find((id) => state.doc?.rowIds.has(id));
    sel = here ?? ids[0] ?? null;
    if (sel && !here) state.doc = state.yamlDocs.find((d) => d.kind === 'output' && d.rowIds.has(sel)) ?? state.doc;
  } else {
    const claim = from?.isClaim ? from : null;
    const users = claim?.uses.map((a) => a.recordId) ?? [];
    const recId = target.recordId ?? (claim ? (users.includes(state.record?.id) ? state.record.id : users[0]) : state.record?.id);
    state.record = state.recordById.get(recId) ?? state.record;
    sel = target.attrId ?? claim?.field ?? from?.field ?? null;
    if (!claim && from?.field && !target.recordId) state.record = state.recordById.get(from.recordId) ?? state.record;
  }
  state.mode = mode;
  localStorage.setItem(state.hasYaml ? TYPED_VIEW_KEY : VIEW_KEY, mode);
  state.selected = null;
  ctx.menu.close();
  ctx.tooltip.hide();
  showRecordSources(ctx, null);
  updateViewTabs(ctx);
  // The row to show might be hidden by this view's filters: show everything rather than lose it.
  const item = sel && itemById(state, sel);
  if (item && !isVisible(state, item)) state.filters[mode] = new Map(FILTERS[mode].map((d) => [d.id, new Set(d.values)]));
  renderDataPane(ctx);
  ctx.dataPane.scrollTop = 0;
  buildMarkers(ctx);
  if (sel && state.rows.has(sel)) select(ctx, sel, { scrollPdf: true, scrollData: true });
  else {
    setUrl(ctx);
    refreshDetails(ctx);
  }
}

/** The rows the current view can show, in order (before filters). */
function items(state) {
  if (state.mode === 'yaml') return state.doc?.rows ?? [];
  return state.mode === 'source' ? state.claimList : (state.record?.attributes ?? []);
}

function itemById(state, id) {
  if (state.mode === 'yaml') return state.yamlById.get(id) ?? null;
  return state.mode === 'source' ? state.claimById.get(id) : state.record?.attributes.find((a) => a.id === id);
}

/** Views this review has: YAML only for extractions with outputs. */
function viewIds(hasYaml) {
  return hasYaml ? ['yaml', 'source', 'record'] : ['source', 'record'];
}

/** Deep link for the current view and selection (replaceState: switching views never reloads the PDF). */
function setUrl(ctx) {
  const { state } = ctx;
  const enc = encodeURIComponent;
  const url =
    state.mode === 'yaml'
      ? `#/y/${enc(ctx.slug)}/${enc(state.doc?.key ?? '')}${state.selected ? `/${enc(state.selected)}` : ''}`
      : state.mode === 'source'
      ? `#/s/${enc(ctx.slug)}${state.selected ? `/${enc(state.selected)}` : ''}`
      : `#/r/${enc(ctx.slug)}${state.record ? `/${enc(state.record.id)}` : ''}${state.selected ? `/${enc(state.selected)}` : ''}`;
  history.replaceState(null, '', url);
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

// ---------------------------------------------------------------- filters and actions

/** Filter dimensions per view: the validator's status, plus one per action that declares a filter. */
const STATUS_FILTER = { id: 'status', label: 'Status', values: STATUSES, labels: STATUS_LABEL, help: STATUS_HELP, of: (a) => a.status };
const SHARING_FILTER = {
  id: 'sharing',
  label: 'Used by',
  values: ['single', 'shared'],
  labels: { single: 'one record', shared: 'several' },
  help: {
    single: 'Values used by a single record.',
    shared: 'Values shared by several records: confirming one covers all of them.',
  },
  of: (c) => (c.uses.length > 1 ? 'shared' : 'single'),
};
const FILTERS = {
  record: [STATUS_FILTER, ...ACTIONS.map((act) => act.filter).filter(Boolean)],
  yaml: [STATUS_FILTER, ...ACTIONS.map((act) => act.filter).filter(Boolean)],
  source: [STATUS_FILTER, SHARING_FILTER, ...ACTIONS.map((act) => act.claimFilter).filter(Boolean)],
};

function isVisible(state, item) {
  return FILTERS[state.mode].every((d) => state.filters[state.mode].get(d.id).has(d.of(item)));
}

/** Re-render the data pane in place (keeps scroll position and selection). */
/**
 * Scrolling a row into view must not leave it under the sticky record header. scroll-padding-top tells
 * scrollIntoView (and keyboard/focus scrolling) how much of the pane's top is covered; the header's height
 * changes when its filters or shortcut line wrap, so it is measured rather than hard-coded.
 */
function reserveStickySpace(ctx, sticky) {
  ctx.stickyObserver?.disconnect();
  const update = () => {
    ctx.dataPane.style.scrollPaddingTop = `${sticky.offsetHeight + 4}px`;
  };
  ctx.stickyObserver = new ResizeObserver(update);
  ctx.stickyObserver.observe(sticky);
  update();
}

/** Right end of the sticky title line: progress, then the `?` button that shows the shortcut line. */
function stickyEnd(ctx, progress) {
  const btn = h(
    'button.keys-btn',
    {
      type: 'button',
      class: `keys-btn${ctx.showKeys ? ' on' : ''}`,
      title: 'Keyboard shortcuts (?)',
      'aria-pressed': String(ctx.showKeys),
      on: { click: () => toggleShortcuts(ctx) },
    },
    h('kbd', {}, '?'),
    h('span.keys-label', {}, ' shortcuts'),
  );
  return h('span.sticky-end', {}, progress, btn);
}

function toggleShortcuts(ctx) {
  ctx.showKeys = !ctx.showKeys;
  localStorage.setItem(KEYS_KEY, ctx.showKeys ? '1' : '0');
  for (const el of ctx.dataPane.querySelectorAll('.kbd-help')) el.hidden = !ctx.showKeys;
  for (const el of ctx.dataPane.querySelectorAll('.keys-btn')) {
    el.classList.toggle('on', ctx.showKeys);
    el.setAttribute('aria-pressed', String(ctx.showKeys));
  }
}

/**
 * Every shortcut, generated from the same lists that bind them (so none can be hidden). Folded away behind
 * `?` (the button next to the progress is always visible), remembered per browser.
 */
function shortcutHelp(ctx) {
  const mode = ctx.state.mode;
  return h(
    'div.kbd-help',
    { 'aria-label': 'Keyboard shortcuts', hidden: !ctx.showKeys },
    [
      ...SCREEN_KEYS.filter((k) => !k.views || k.views.includes(mode)).map((k) => [k.keys, k.name]),
      ...MENU_ITEMS[mode].filter((it) => it.key).map((it) => [[it.key.toUpperCase()], it.name.replace(/…$/, '').toLowerCase()]),
    ].map(([keys, name]) => h('span.kbd-item', {}, keys.map((k) => h('kbd', {}, k)), ` ${name}`)),
  );
}

function openMenu(ctx, attr, anchor) {
  if (!anchor) return;
  if (ctx.state.selected !== attr.id) select(ctx, attr.id, { scrollPdf: true });
  if (!ctx.details) ctx.tooltip.hide();
  ctx.menu.open(anchor, attr, ctx.api, MENU_ITEMS[ctx.state.mode]);
}

function rerender(ctx) {
  const { state } = ctx;
  ctx.menu.close();
  const before = [...state.rows.keys()].indexOf(state.selected);
  const scroll = ctx.dataPane.scrollTop;
  renderDataPane(ctx);
  ctx.dataPane.scrollTop = scroll;
  buildMarkers(ctx);
  // If the selected row was filtered out (e.g. just confirmed under "needs review"), move on to the next one.
  if (state.selected && !state.rows.has(state.selected)) {
    const ids = [...state.rows.keys()];
    const next = before >= 0 && ids.length ? ids[Math.min(before, ids.length - 1)] : null;
    if (next) return select(ctx, next, { scrollPdf: true, scrollData: true });
    state.selected = null;
  }
  applyHighlight(ctx);
  refreshDetails(ctx);
}

const FLAT_ONLY = ['csv', 'schema.json'];
const TYPED_ONLY = ['yaml'];
const EXPORTS = [
  ['yaml', 'YAML', 'The target documents (outputs), as YAML'],
  ['json', 'JSON', 'Typed values per record (JSON)'],
  ['csv', 'CSV', 'One row per record (CSV)'],
  ['schema.json', 'Schema', 'JSON Schema of the JSON export (generate pydantic/TypeScript types from it)'],
  ['html', 'HTML', 'This review as one frozen, read-only HTML file (PDF included) that opens without a server'],
];

function reviewerLabel(session) {
  if (frozen) {
    const m = frozen.meta;
    const at = new Date(m.exportedAt);
    const title = [
      `Frozen copy exported ${at.toLocaleString()}${m.exportedBy ? ` by ${m.exportedBy}` : ''} (${m.tool}).`,
      'Review states are as they were then; marking is disabled.',
      `Extraction: ${m.slug}`,
      `PDF sha256: ${m.pdf.sha256}`,
    ].join('\n');
    return h('span.reviewer', { title }, `frozen ${at.toLocaleDateString()}`);
  }
  return h(
    'span.reviewer',
    { title: session.readOnly ? 'Started with --read-only: marking is disabled' : 'Verdicts are recorded under this name (serve --reviewer)' },
    session.readOnly ? 'read-only' : `reviewing as ${session.reviewer}`,
  );
}

/** What actions get to use (see viewer/actions.js). */
function actionApi(ctx, session) {
  const { state } = ctx;
  return {
    session,
    row: (item) => state.rows.get(item.id) ?? null,
    details: {
      get isOpen() {
        return ctx.details;
      },
      toggle: () => toggleDetails(ctx),
    },
    async post(input) {
      let body;
      try {
        const res = await fetch(`/api/reviews/${encodeURIComponent(ctx.slug)}/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        });
        body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
      } catch (e) {
        toast(e.message, { reload: /changed since/.test(e.message) });
        return false;
      }
      // Apply the server's fresh review states. A fingerprint we don't know means the file changed on disk.
      let changed = false;
      const byKey = new Map(body.states.map((x) => [`${x.record}\u0000${x.attribute}`, x]));
      for (const r of state.review.records) {
        for (const a of r.attributes) {
          const x = byKey.get(`${r.id}\u0000${a.id}`);
          if (!x) continue;
          if (x.fingerprints.claim !== a.fingerprints.claim || x.fingerprints.use !== a.fingerprints.use) changed = true;
          a.review = x.review;
        }
      }
      const claims = new Map((body.claims ?? []).map((c) => [c.id, c]));
      for (const c of state.review.claims ?? []) {
        const x = claims.get(c.id);
        if (x) c.review = x.review;
      }
      state.review.summary = body.summary;
      rerender(ctx);
      if (changed) toast('The extraction changed on disk since this page was loaded.', { reload: true });
      return true;
    },
  };
}

function toast(message, { reload = false } = {}) {
  document.querySelector('.toast')?.remove();
  const el = h(
    'div.toast',
    { role: 'alert' },
    h('span', {}, message),
    reload ? h('button', { on: { click: () => location.reload() } }, 'Reload') : null,
    h('button.toast-close', { title: 'Dismiss', on: { click: () => el.remove() } }, '×'),
  );
  document.body.append(el);
  if (!reload) setTimeout(() => el.remove(), 6000);
}

function switchRecord(ctx, record) {
  const { state } = ctx;
  state.record = record;
  state.selected = null;
  setUrl(ctx);
  const scroll = ctx.dataPane.scrollTop;
  renderDataPane(ctx);
  ctx.dataPane.scrollTop = scroll;
  buildMarkers(ctx);
  refreshDetails(ctx);
}

// ---------------------------------------------------------------- markers

function buildMarkers(ctx) {
  const { state, view } = ctx;
  view.clearMarkers();
  state.markers.clear();
  state.spots.clear();
  items(state).forEach((a, i) => {
    if (!state.rows.has(a.id)) return; // filtered out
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
        el._primary = s.role === 'value' && ri === 0;
        if (s.role === 'value') {
          view.fillFor(rect.page).append(el);
          // Number tag on the first box of each value source, matching the row number. It sits in the overlay
          // (not multiplied with the fills) so its white text stays readable over the page text.
          if (ri === 0) {
            el._tag = h('span.marker-tag', {
              style: { left: `${pct.left}%`, top: `${pct.top}%`, '--attr-color': color },
            }, String(i + 1));
            overlay.append(el._tag);
          }
        } else overlay.append(el);
        els.push(el);
      });
    });
    state.markers.set(a.id, els);
  });
  // Check sources (e.g. where the document states a formula): context boxes, shown while the check is hovered.
  state.checkMarkers.clear();
  for (const res of (state.mode === 'record' && state.record?.checks) || []) {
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
  // The D popup has priority: while it's open, hovering only highlights.
  if (ctx.details) return refreshDetails(ctx);
  if (checkId) {
    const res = state.record?.checks.find((c) => c.id === checkId);
    return tooltip.showCheck(state.checkDefs.get(checkId), res, event);
  }
  if (!state.hovered.length) return tooltip.hide();
  const attrs = state.hovered.map((id) => itemById(state, id)).filter(Boolean);
  tooltip.show(attrs, event);
}

// ---------------------------------------------------------------- details popup (D)

/** D: show / hide the selected row's full popup, pinned next to its PDF marker; it follows the selection. */
function toggleDetails(ctx) {
  ctx.details = !ctx.details && Boolean(ctx.state.selected);
  refreshDetails(ctx);
}

function refreshDetails(ctx) {
  const { state, tooltip } = ctx;
  const item = ctx.details && state.selected ? itemById(state, state.selected) : null;
  if (!item) {
    ctx.details = false;
    if (tooltip.pinned) tooltip.hide();
    return;
  }
  tooltip.show([item], null, { pinned: true });
  placeDetails(ctx);
}

/**
 * Next to the value's markers without covering any of them: a value can span several lines (or cells), so the
 * box is the union of every value marker on the primary marker's page. Below that box if the popup fits,
 * else above, else beside it (right, then left), else wherever it covers least; always inside the PDF pane
 * so the data pane stays visible. A value without a marker gets it next to its row instead.
 */
function placeDetails(ctx) {
  const { state, tooltip } = ctx;
  const els = state.markers.get(state.selected) ?? [];
  const primary = els.find((e) => e._primary) ?? els.find((e) => e.classList.contains('role-value')) ?? els[0];
  const box = tooltip.el.getBoundingClientRect();
  const gap = 10;
  if (!primary) {
    const row = state.rows.get(state.selected)?.getBoundingClientRect();
    if (row) tooltip.place(ctx.dataPane.getBoundingClientRect().left - box.width - gap, row.top);
    return;
  }
  const page = primary.dataset.page;
  const rects = els
    .filter((e) => e.dataset.page === page && (e.classList.contains('role-value') || e === primary))
    .map((e) => e.getBoundingClientRect());
  const m = {
    left: Math.min(...rects.map((r) => r.left)),
    right: Math.max(...rects.map((r) => r.right)),
    top: Math.min(...rects.map((r) => r.top)),
    bottom: Math.max(...rects.map((r) => r.bottom)),
  };
  const pane = ctx.pdfPane.getBoundingClientRect();
  const lo = { x: pane.left + 8, y: Math.max(pane.top, 0) + 8 };
  const hi = { x: pane.right - box.width - 8, y: Math.min(pane.bottom, window.innerHeight) - box.height - 8 };
  const clampX = (x) => Math.min(Math.max(x, lo.x), Math.max(lo.x, hi.x));
  const clampY = (y) => Math.min(Math.max(y, lo.y), Math.max(lo.y, hi.y));
  const candidates = [
    { x: clampX(m.left), y: m.bottom + gap }, // below
    { x: clampX(m.left), y: m.top - gap - box.height }, // above
    { x: m.right + gap, y: clampY(m.top) }, // right
    { x: m.left - gap - box.width, y: clampY(m.top) }, // left
  ];
  const fits = (c) => c.x >= lo.x - 0.5 && c.x <= hi.x + 0.5 && c.y >= lo.y - 0.5 && c.y <= hi.y + 0.5;
  const overlap = (c) => {
    const w = Math.max(0, Math.min(c.x + box.width, m.right) - Math.max(c.x, m.left));
    const h2 = Math.max(0, Math.min(c.y + box.height, m.bottom) - Math.max(c.y, m.top));
    return w * h2;
  };
  const best =
    candidates.find(fits) ??
    candidates.map((c) => ({ x: clampX(c.x), y: clampY(c.y) })).sort((a, b) => overlap(a) - overlap(b))[0];
  tooltip.place(best.x, best.y);
}

/**
 * The rows whose markers / arrows are highlighted: only one focus at a time. A selected row wins over hovering
 * other rows (hover then only shows the tooltip); hovering a check still shows the values it involves.
 */
function focusSet(state) {
  if (state.hoveredCheck || !state.selected) return new Set(state.hovered);
  return new Set([state.selected]);
}

function select(ctx, attrId, { scrollPdf = false, scrollData = false } = {}) {
  const { state, view } = ctx;
  const changed = state.selected !== attrId;
  state.selected = attrId;
  if (changed) updateUseList(ctx);
  applyHighlight(ctx);
  setUrl(ctx);
  refreshDetails(ctx);
  if (attrId) {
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
  const hovered = state.selected && !state.hoveredCheck ? new Set() : new Set(state.hovered);
  ctx.dataPane.classList.toggle('has-selection', Boolean(state.selected));
  for (const [id, row] of state.rows) {
    row.classList.toggle('selected', id === state.selected);
    row.classList.toggle('hovered', hovered.has(id));
  }
  for (const [id, els] of state.markers) {
    for (const el of els) {
      el.classList.toggle('active', focus.has(id));
      el.classList.toggle('dim', focus.size > 0 && !focus.has(id));
      el._tag?.classList.toggle('dim', focus.size > 0 && !focus.has(id));
      el._tag?.classList.toggle('active', focus.has(id));
    }
  }
  for (const [id, els] of state.checkMarkers) for (const el of els) el.classList.toggle('show', id === state.hoveredCheck);
  for (const row of state.checkRows ?? []) row.classList.toggle('hovered', row.dataset.check === state.hoveredCheck);
}

function onKeyDown(ctx, e) {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  const { state, view } = ctx;
  if (e.key === 'Escape') {
    if (ctx.recordPanel) return closeRecordPanel(ctx);
    if (ctx.details) return toggleDetails(ctx);
    select(ctx, null);
    return;
  }
  if (!e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === 'v') {
      e.preventDefault();
      const ids = viewIds(state.hasYaml);
      return switchView(ctx, ids[(ids.indexOf(state.mode) + 1) % ids.length]);
    }
    if (e.key === '?') return toggleShortcuts(ctx);
    if (e.key === 'u') {
      e.preventDefault();
      return nextToReview(ctx);
    }
    if ((e.key === '[' || e.key === ']') && state.mode === 'record') return stepRecord(ctx, e.key === ']' ? 1 : -1);
    if ((e.key === '[' || e.key === ']') && state.mode === 'yaml') return stepOutput(ctx, e.key === ']' ? 1 : -1);
  }
  if (state.selected && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const attr = itemById(state, state.selected);
    if (attr && e.key === 'm') {
      e.preventDefault();
      return openMenu(ctx, attr, state.rows.get(attr.id)?.querySelector('.menu-btn'));
    }
    const item = MENU_ITEMS[state.mode].find((it) => it.key === e.key);
    if (attr && item && !item.disabled?.(attr, ctx.api)) {
      e.preventDefault();
      return item.run(attr, ctx.api);
    }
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
      // By source there are hundreds of rows: only rows on screen (or focused) get arrows, else the gutter fills up.
      if (state.mode === 'source' && !isFocus && (rowBox.bottom < dataBox.top || rowBox.top > dataBox.bottom)) continue;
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

/** Records using a value, one per line (group dimmed), so it's clear where one name ends and the next begins. */
function usedByList(label, ids, recordById, max = 8) {
  if (!ids.length) return null;
  const shown = ids.length > max ? ids.slice(0, max - 1) : ids;
  return h(
    'div.tt-usedby',
    {},
    h('span.tt-type-label', {}, `${label} (${ids.length})`),
    h(
      'ul.tt-usedby-list',
      {},
      shown.map((id) => {
        const r = recordById(id);
        return h('li', {}, r?.group ? h('span.tt-usedby-group', {}, `${r.group} · `) : null, r?.label ?? id);
      }),
      ids.length > shown.length ? h('li.tt-usedby-more', {}, `and ${ids.length - shown.length} more`) : null,
    ),
  );
}

class Tooltip {
  constructor(el) {
    this.el = el;
  }

  /** `pinned`: the D popup (placed by the caller with place(), with a hint on how to close it). */
  show(attrs, event, { pinned = false } = {}) {
    if (!attrs?.length) return this.hide();
    this.pinned = pinned;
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
    const hint = pinned ? h('div.tt-hint', {}, h('kbd', {}, 'D'), ' or ', h('kbd', {}, 'Esc'), ' to close') : null;
    this.el.replaceChildren(...[...parts, hint].filter(Boolean));
    this.el.classList.toggle('pinned', pinned);
    this.el.hidden = false;
    if (event) this.move(event);
  }

  place(x, y) {
    const { innerWidth: W, innerHeight: H } = window;
    const r = this.el.getBoundingClientRect();
    this.el.style.transform = `translate(${Math.max(8, Math.min(x, W - r.width - 8))}px, ${Math.max(8, Math.min(y, H - r.height - 8))}px)`;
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
    // Order (user decision): value + type, who uses it, its review state, and only then the note / logic.
    const byId = (id) => this.record?.(id);
    return [
      h('div.tt-head', {}, h('strong', {}, attr.name), h('span.status-badge', { class: `status-badge status-${attr.status}` }, STATUS_LABEL[attr.status])),
      h('div.tt-value-row', {}, h('span.tt-value', {}, formatValue(attr)), attr.spec ? h('span.tt-value-type', {}, describeType(attr.spec)) : null),
      attr.value !== null && attr.value !== undefined && typeof attr.value === 'object'
        ? h('pre.tt-raw', {}, JSON.stringify(attr.value))
        : null,
      attr.isClaim
        ? usedByList('used by', attr.uses.map((a) => a.recordId), byId)
        : attr.sharedWith?.length
          ? usedByList('value shared with', attr.sharedWith, byId)
          : null,
      ...(this.extras?.(attr) ?? []),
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
      !attr.isClaim && attr.claim ? h('div.tt-type', {}, h('span.tt-type-label', {}, 'claim'), attr.claim) : null,
      sources.length ? h('ul.tt-sources', {}, sources) : null,
    ];
  }

  showCheck(def, res, event) {
    if (!def || !res) return this.hide();
    this.pinned = false;
    this.el.classList.remove('pinned');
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
    if (this.el.hidden || this.pinned) return;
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
    this.pinned = false;
  }
}

// Actions on the review screen. The screen renders whatever is registered in ACTIONS, so a new action
// (resolve a reference, ask an agent, multi-user review…) is one more entry here plus, if it records
// something, an event type in src/audit.js. The screen has two views: *by record* (rows = one record's
// values, `attr`) and *by source* (rows = claims, `claim`, each with the list of records using it).
// An action may contribute:
//
//   items      [{ id, name, key, label?(attr, api), active?(attr, api), disabled?(attr, api), run(attr, api) }]
//              entries in a value row's ⋯ menu (by record). `key` is the shortcut on the selected row; the menu
//              and the legend show it, so every shortcut is discoverable. Keys must be unique per view (checked below).
//   claimItems same, for a claim row's ⋯ menu (by source)
//   badge(attr) / claimBadge(claim)      → Node | null   compact state in the row, next to the ⋯ button
//   filter / claimFilter                 { id, label, values, labels, help, of(row), presets? }  a filter dimension
//   tooltip(attr) / claimTooltip(claim)  → Node | null   lines in the row's hover tooltip
//   chip(record)                         → Node | null   badge on the record chip
//   progress(attrs) / claimProgress(claims) → Node | null  progress line in the sticky header (over every row, not filtered)
//   needsReview(attr) / claimNeedsReview(claim) → bool    rows `U` (next to review) stops at
//   useControls(attr, api)               → Node | null   controls on a record line under the selected claim
//
// api: { session: { reviewer, readOnly }, post(event | { events: [...] }) → Promise<boolean>, row(item) → li element,
//        details: { isOpen, toggle() } (the selected row's full field popup, next to its PDF marker) }
// attr: a record's value; attr.claim / attr.sharedWith / attr.fingerprints.{claim,use} / attr.review.{state,claim,use}
// claim: review.claims[i] + claim.uses (the attrs of every record using it) + claim.review

import { h, STATUS_LABEL, formatValue, describeType } from './dom.js';
import { parseValue } from '/lib/types.js';

const REVIEW_LABEL = { unreviewed: 'unreviewed', outdated: 'changed', rejected: 'incorrect', confirmed: 'confirmed' };
const REVIEW_HELP = {
  unreviewed: 'Not reviewed yet: neither the value nor its use in this record has been confirmed.',
  outdated: 'Changed after it was reviewed (value, sources, note, field or record). Review it again.',
  rejected: 'A reviewer marked the value, or its use in this record, incorrect. The agent should fix it; the fix sends it back for review.',
  confirmed: 'A reviewer confirmed the value and that it applies to this record, and neither has changed since.',
};

// Two things are reviewed per attribute (src/audit.js): its *claim* (the value as read from the PDF, shared by
// every record using it) and its *use* (this record takes that claim). attr.review = { state (combined), claim, use }.
const NONE = { state: 'unreviewed', latest: null, history: [] };
const reviewState = (attr) => attr.review?.state ?? 'unreviewed';
const part = (attr, which) => attr.review?.[which] ?? NONE;
const verdictOf = (attr, which) => part(attr, which).latest?.verdict ?? null;
const when = (at) => (at ? new Date(at).toLocaleString() : '');
const readOnly = (attr, api) => (api.session.readOnly ? 'read-only viewer' : null);
const shared = (attr) => attr.sharedWith?.length ?? 0;

function verdictEvent(attr, which, verdict, comment) {
  // `field`: rows of the YAML view are proxies whose `id` is "<record>/<field>" (see yamlRows in review.js)
  const target = which === 'claim' ? { claim: attr.claim } : { use: { record: attr.recordId, field: attr.field ?? attr.id } };
  return { type: 'verdict', target, fingerprint: attr.fingerprints[which], verdict, comment };
}
const claimEvent = (claim, verdict, comment) => ({ type: 'verdict', target: { claim: claim.id }, fingerprint: claim.fingerprint, verdict, comment });

// A reviewer's correct value for a claim (src/audit.js `correction`): `set` = { value } | { value: null, status } | null.
const correctionEvent = (claimId, fingerprint, set) => ({ type: 'correction', target: { claim: claimId }, fingerprint, set });
/** Withdraw the claim's correction (when the "incorrect" verdict it came with is undone or replaced). */
const dropCorrection = (claimReview, claimId, fingerprint) => (claimReview?.correction ? [correctionEvent(claimId, fingerprint, null)] : []);
const attrDrop = (attr) => dropCorrection(part(attr, 'claim'), attr.claim, attr.fingerprints.claim);
const claimDrop = (c) => dropCorrection(c.review, c.id, c.fingerprint);
const shownCorrection = (spec, set) => (set.status === 'not_applicable' ? 'not applicable' : formatValue({ spec, value: set.value, status: 'literal' }));

/** Post one or several verdicts at once (the server records a batch all-or-nothing). */
function postEvents(api, events) {
  return events.length ? api.post(events.length === 1 ? events[0] : { events }) : Promise.resolve(true);
}
const setVerdicts = (attr, api, list, extra = []) => postEvents(api, [...list.map(([which, verdict, comment]) => verdictEvent(attr, which, verdict, comment)), ...extra]);

const CLAIM_PLACEHOLDER = (n) => `What is wrong with the value?${n > 1 ? ` (applies to all ${n} records)` : ''} Optional; the agent reads this.`;
const FORM = {
  claim: { placeholder: (attr) => CLAIM_PLACEHOLDER(shared(attr) + 1), submit: 'Mark value incorrect' },
  use: { placeholder: () => 'Why does this value not apply to this record? Optional; the agent reads this.', submit: 'Mark wrong for this record' },
};

const NOT_APPLICABLE = /^(n\.?\s?a\.?|not applicable)$/i;

/** What the reviewer typed as the correct value → `set` for a correction, or { error }. Empty → null. */
function readCorrection(spec, text) {
  const t = text.trim();
  if (!t) return null;
  if (NOT_APPLICABLE.test(t)) return { set: { value: null, status: 'not_applicable' } };
  const r = parseValue(spec, t);
  return r.error ? { error: r.error } : { set: { value: r.value } };
}

/**
 * A "what is wrong?" form appended to `container`; `onSubmit(comment, set)` records the verdict. With `spec`
 * (the field declaration) it also asks for the correct value, typed for the field (`set` = undefined if empty).
 */
function openCommentForm(container, kind, { placeholder, submit, onSubmit, spec = null }) {
  if (!container) return;
  const open = container.querySelector(':scope > .verdict-form');
  if (open?.dataset.which === kind) return open.querySelector('input').focus();
  open?.remove();
  const input = h('input.verdict-comment', { type: 'text', placeholder, maxlength: 4000, 'aria-label': 'Comment' });
  const type = spec ? describeType(spec) : '';
  const valueInput = spec
    ? h('input.verdict-value', {
        type: 'text',
        placeholder: `Correct value (optional)${type ? `: ${type}` : ''}`,
        title: 'The value the document actually gives, typed for the field, e.g. 46, 3–5, ≥ 3, yes, 43, 46, or "n.a." (not applicable). JSON also works.',
        'aria-label': 'Correct value',
        maxlength: 4000,
      })
    : null;
  const preview = spec ? h('div.verdict-preview', { 'aria-live': 'polite' }) : null;
  const showPreview = () => {
    const r = readCorrection(spec, valueInput.value);
    preview.className = `verdict-preview${r?.error ? ' bad' : ''}`;
    preview.textContent = !r ? '' : r.error ? `Correct value: ${r.error}` : `Correct value: ${shownCorrection(spec, r.set)}`;
    return r;
  };
  valueInput?.addEventListener('input', showPreview);
  const close = () => form.remove();
  const form = h(
    'form.verdict-form',
    {
      class: `verdict-form${spec ? ' with-value' : ''}`,
      dataset: { which: kind },
      on: {
        click: (e) => e.stopPropagation(),
        submit: (e) => {
          e.preventDefault();
          const r = spec ? showPreview() : null;
          if (r?.error) return valueInput.focus();
          onSubmit(input.value, r?.set);
        },
        keydown: (e) => {
          e.stopPropagation();
          if (e.key === 'Escape') close();
        },
      },
    },
    input,
    valueInput,
    h('button.verdict-submit', { type: 'submit' }, submit),
    h('button.verdict-cancel', { type: 'button', on: { click: close } }, 'Cancel'),
    preview,
  );
  container.append(form);
  input.focus();
}
const rejectPart = (attr, api, which, container = api.row(attr)) =>
  openCommentForm(container, which, {
    ...FORM[which],
    placeholder: FORM[which].placeholder(attr),
    spec: which === 'claim' ? attr.spec : null,
    onSubmit: (c, set) =>
      setVerdicts(attr, api, [[which, 'incorrect', c]], set ? [correctionEvent(attr.claim, attr.fingerprints.claim, set)] : []),
  });

// ---- claims (by-source view): a claim row's state is the worse of its own and every record's use of it
const SEVERITY = { confirmed: 0, unreviewed: 1, outdated: 2, rejected: 3 };
const worse = (a, b) => (SEVERITY[a] >= SEVERITY[b] ? a : b);
const claimPart = (claim) => claim.review ?? NONE;
const claimVerdict = (claim) => claimPart(claim).latest?.verdict ?? null;
const useStates = (claim) => (claim.uses ?? []).map((a) => part(a, 'use').state);
export const claimRowState = (claim) => useStates(claim).reduce(worse, claimPart(claim).state);
const allConfirmed = (claim) => claimRowState(claim) === 'confirmed';

// What changed since the last verdict (p.changes, from src/changes.js; null = verdict predates change tracking).
const shownValue = (c, v) => (v === null ? 'none' : c.what === 'status' ? (STATUS_LABEL[v] ?? v) : v);
function changeList(changes) {
  if (changes === null || changes === undefined) return h('div.tt-changes-none', {}, 'No details: this verdict was recorded before changes were tracked.');
  return h(
    'ul.tt-changes',
    {},
    changes.map((c) =>
      h(
        'li',
        {},
        h('span.tt-change-label', {}, `${c.label}: `),
        c.removed
          ? [
              ...c.removed.map((x) => h('div.tt-change-removed', {}, `− ${x}`)),
              ...c.added.map((x) => h('div.tt-change-added', {}, `+ ${x}`)),
            ]
          : c.note
            ? c.note
            : [h('del.tt-change-before', {}, shownValue(c, c.before)), ' → ', h('ins.tt-change-after', {}, shownValue(c, c.after))],
      ),
    ),
  );
}
/** Plain-text version, for title attributes. */
const changeText = (changes) =>
  !changes
    ? 'Changed after it was reviewed.'
    : changes
        .map((c) =>
          c.removed
            ? `${c.label}: ${[...c.removed.map((x) => `− ${x}`), ...c.added.map((x) => `+ ${x}`)].join('; ')}`
            : c.note ? `${c.label}: ${c.note}` : `${c.label}: ${shownValue(c, c.before)} → ${shownValue(c, c.after)}`,
        )
        .join('\n');

/** One tooltip line about the claim or the use (`spec` = field declaration, to show a correction). */
function reviewLine(prefix, p, spec = null) {
  const lead = prefix ? `${prefix}: ` : '';
  if (p.state === 'unreviewed') {
    const old = p.history.filter((x) => x.legacy && x.verdict !== 'cleared').at(-1);
    const hint = old ? ` (${old.by ?? 'someone'} marked it ${old.verdict} before values became shared claims)` : '';
    return h('div.tt-review-part.review-unreviewed', {}, `${lead}${prefix ? 'not reviewed' : 'Not reviewed yet'}${hint}`);
  }
  if (p.state === 'outdated') {
    const last = p.history.filter((x) => !x.legacy && x.verdict !== 'cleared').at(-1);
    return h(
      'div.tt-review-part.review-outdated',
      {},
      `${lead}changed since ${last.by ?? 'someone'} marked it ${last.verdict} (${when(last.at)})`,
      changeList(p.changes),
    );
  }
  const l = p.latest;
  return h(
    'div.tt-review-part',
    { class: `tt-review-part review-${p.state}` },
    `${lead}${p.state === 'confirmed' ? 'confirmed' : 'marked incorrect'} by ${l.by ?? 'someone'} · ${when(l.at)}`,
    l.comment ? h('div.tt-review-comment', {}, `“${l.comment}”`) : null,
    p.correction ? h('div.tt-correction', {}, h('span.tt-type-label', {}, 'correct value'), shownCorrection(spec, p.correction.set)) : null,
  );
}

const verdictAction = {
  id: 'verdict',

  // Choosing the verdict that is already in place undoes it.
  items: [
    {
      id: 'correct',
      name: 'Mark correct',
      key: 'y',
      label: (attr) => (reviewState(attr) === 'confirmed' ? 'Undo “correct”' : 'Mark correct'),
      active: (attr) => reviewState(attr) === 'confirmed',
      disabled: readOnly,
      // "Correct" here asserts both: the value is right, and it applies to this record. Undo clears this
      // record's part, and the value's too when no other record uses it.
      run: (attr, api) => {
        if (reviewState(attr) === 'confirmed') return setVerdicts(attr, api, [['use', 'cleared'], ...(shared(attr) ? [] : [['claim', 'cleared']])]);
        const todo = ['claim', 'use'].filter((w) => part(attr, w).state !== 'confirmed');
        return setVerdicts(attr, api, todo.map((w) => [w, 'correct']), todo.includes('claim') ? attrDrop(attr) : []);
      },
    },
    {
      id: 'value-incorrect',
      name: 'Value is incorrect…',
      key: 'n',
      label: (attr) =>
        verdictOf(attr, 'claim') === 'incorrect'
          ? 'Undo “value incorrect”'
          : shared(attr)
            ? `Value is incorrect (all ${shared(attr) + 1} records)…`
            : 'Value is incorrect…',
      active: (attr) => verdictOf(attr, 'claim') === 'incorrect',
      disabled: readOnly,
      run: (attr, api) => (verdictOf(attr, 'claim') === 'incorrect' ? setVerdicts(attr, api, [['claim', 'cleared']], attrDrop(attr)) : rejectPart(attr, api, 'claim')),
    },
    {
      id: 'use-incorrect',
      name: 'Wrong for this record…',
      key: 'r',
      label: (attr) => (verdictOf(attr, 'use') === 'incorrect' ? 'Undo “wrong for this record”' : 'Wrong for this record…'),
      active: (attr) => verdictOf(attr, 'use') === 'incorrect',
      disabled: readOnly,
      run: (attr, api) => (verdictOf(attr, 'use') === 'incorrect' ? setVerdicts(attr, api, [['use', 'cleared']]) : rejectPart(attr, api, 'use')),
    },
  ],

  badge(attr) {
    const state = reviewState(attr);
    if (state === 'unreviewed') return null;
    const icon = { outdated: '↻ changed', rejected: '✗ incorrect', confirmed: '✓ confirmed' }[state];
    return h('span.review-badge', { class: `review-badge review-${state}`, title: REVIEW_HELP[state] }, icon);
  },

  filter: {
    id: 'review',
    label: 'Review',
    values: ['unreviewed', 'outdated', 'rejected', 'confirmed'],
    labels: REVIEW_LABEL,
    help: REVIEW_HELP,
    of: reviewState,
    presets: [{ label: 'needs review', values: ['unreviewed', 'outdated'] }],
  },

  // One line while value and record agree; two ("Value: …" / "This record: …") when they differ.
  tooltip(attr) {
    const claim = part(attr, 'claim');
    const use = part(attr, 'use');
    const same = claim.state === use.state && (claim.state === 'unreviewed' || claim.state === 'confirmed');
    if (same && !claim.correction) return h('div.tt-review', {}, reviewLine(null, use.latest && claim.latest && use.latest.at < claim.latest.at ? claim : use));
    return h('div.tt-review', {}, reviewLine(shared(attr) ? `Value (shared by ${shared(attr) + 1} records)` : 'Value', claim, attr.spec), reviewLine('This record', use));
  },

  claimItems: [
    {
      id: 'claim-correct',
      name: 'Value is correct',
      key: 'y',
      label: (c) => (claimVerdict(c) === 'correct' ? 'Undo “value correct”' : 'Value is correct'),
      active: (c) => claimVerdict(c) === 'correct',
      disabled: readOnly,
      run: (c, api) => postEvents(api, [claimEvent(c, claimVerdict(c) === 'correct' ? 'cleared' : 'correct'), ...claimDrop(c)]),
    },
    {
      id: 'claim-incorrect',
      name: 'Value is incorrect…',
      key: 'n',
      label: (c) => (claimVerdict(c) === 'incorrect' ? 'Undo “value incorrect”' : c.uses.length > 1 ? `Value is incorrect (all ${c.uses.length} records)…` : 'Value is incorrect…'),
      active: (c) => claimVerdict(c) === 'incorrect',
      disabled: readOnly,
      run: (c, api) =>
        claimVerdict(c) === 'incorrect'
          ? postEvents(api, [claimEvent(c, 'cleared'), ...claimDrop(c)])
          : openCommentForm(api.row(c), 'claim', {
              placeholder: CLAIM_PLACEHOLDER(c.uses.length),
              submit: 'Mark value incorrect',
              spec: c.spec,
              onSubmit: (comment, set) => postEvents(api, [claimEvent(c, 'incorrect', comment), ...(set ? [correctionEvent(c.id, c.fingerprint, set)] : [])]),
            }),
    },
    {
      // The fast path: value right *and* every record listed under it takes it. Rejections stay one click away.
      id: 'claim-all',
      name: 'Correct for every record',
      key: 'a',
      label: (c) => (c.uses.length > 1 ? `Correct for all ${c.uses.length} records` : 'Correct for its record'),
      disabled: (c, api) => readOnly(c, api) ?? (allConfirmed(c) ? 'already confirmed' : null),
      run: (c, api) =>
        postEvents(api, [
          ...(claimPart(c).state === 'confirmed' ? [] : [claimEvent(c, 'correct'), ...claimDrop(c)]),
          ...c.uses.filter((a) => part(a, 'use').state !== 'confirmed').map((a) => verdictEvent(a, 'use', 'correct')),
        ]),
    },
  ],

  claimBadge(claim) {
    return this.badge({ review: { state: claimRowState(claim) } });
  },

  claimFilter: {
    id: 'review',
    label: 'Review',
    values: ['unreviewed', 'outdated', 'rejected', 'confirmed'],
    labels: REVIEW_LABEL,
    help: {
      unreviewed: 'The value, or one of the records using it, is not reviewed yet.',
      outdated: 'The value or one of its record links changed after it was reviewed.',
      rejected: 'The value, or its use in one of the records, was marked incorrect.',
      confirmed: 'The value and every record using it are confirmed.',
    },
    of: claimRowState,
    presets: [{ label: 'needs review', values: ['unreviewed', 'outdated'] }],
  },

  claimTooltip(claim) {
    const n = claim.uses.length;
    const count = (s) => useStates(claim).filter((x) => x === s).length;
    const parts = [count('confirmed') && `${count('confirmed')} confirmed`, count('rejected') && `${count('rejected')} incorrect`, count('outdated') && `${count('outdated')} changed`]
      .filter(Boolean)
      .join(', ');
    return h(
      'div.tt-review',
      {},
      reviewLine('Value', claimPart(claim), claim.spec),
      h('div.tt-review-part', { class: `tt-review-part review-${useStates(claim).reduce(worse, 'confirmed')}` }, `Records: ${n === 1 ? '1 record' : `${n} records`}${parts ? ` (${parts})` : ', not reviewed'}`),
    );
  },

  // ✓ / ✗ for one record under the selected claim: does the value apply to this record?
  useControls(attr, api) {
    const v = verdictOf(attr, 'use');
    const u = part(attr, 'use');
    const ro = api.session.readOnly;
    const note = u.state === 'outdated' ? h('span.use-note', { title: `Changed since it was reviewed:\n${changeText(u.changes)}` }, '↻ changed') : u.latest?.comment ? h('span.use-note', { title: u.latest.comment }, `“${u.latest.comment}”`) : null;
    return h(
      'span.use-controls',
      {},
      note,
      h(
        'button.use-btn.use-yes',
        {
          type: 'button',
          class: `use-btn use-yes${v === 'correct' ? ' on' : ''}`,
          disabled: ro,
          title: v === 'correct' ? `Confirmed by ${u.latest.by ?? 'someone'}. Click to undo` : 'Applies to this record',
          on: { click: (e) => (e.stopPropagation(), setVerdicts(attr, api, [['use', v === 'correct' ? 'cleared' : 'correct']])) },
        },
        '✓',
      ),
      h(
        'button.use-btn.use-no',
        {
          type: 'button',
          class: `use-btn use-no${v === 'incorrect' ? ' on' : ''}`,
          disabled: ro,
          title: v === 'incorrect' ? `Marked wrong by ${u.latest.by ?? 'someone'}. Click to undo` : 'Does not apply to this record…',
          on: {
            click: (e) => {
              e.stopPropagation();
              if (v === 'incorrect') return setVerdicts(attr, api, [['use', 'cleared']]);
              rejectPart(attr, api, 'use', e.currentTarget.closest('li'));
            },
          },
        },
        '✗',
      ),
    );
  },

  needsReview: (attr) => ['unreviewed', 'outdated'].includes(reviewState(attr)),
  claimNeedsReview: (claim) => ['unreviewed', 'outdated'].includes(claimRowState(claim)),
  progress(attrs, all) {
    return progressLine(attrs.map(reviewState), all?.map(reviewState));
  },
  claimProgress(claims) {
    return progressLine(claims.map(claimRowState));
  },

  chip(record) {
    const count = (s) => record.attributes.filter((a) => reviewState(a) === s).length;
    const todo = count('unreviewed') + count('outdated');
    const bad = count('rejected');
    if (!todo && !bad) return h('span.chip-review.done', { title: 'Every attribute confirmed' }, '✓');
    return [
      bad ? h('span.chip-review.bad', { title: `${bad} marked incorrect` }, `✗${bad}`) : null,
      todo ? h('span.chip-review.todo', { title: `${todo} need review (unreviewed or changed)` }, String(todo)) : null,
    ];
  },
};

// Show / hide the selected row's full field popup (what hovering shows), pinned next to its PDF marker.
const detailsItem = {
  id: 'details',
  name: 'Show details',
  key: 'd',
  label: (item, api) => (api.details.isOpen ? 'Hide details' : 'Show details'),
  active: (item, api) => api.details.isOpen,
  run: (item, api) => api.details.toggle(),
};
const detailsAction = { id: 'details', items: [detailsItem], claimItems: [detailsItem] };

/** "12 / 44 reviewed" (+ a bar); `all` = the same over every record (record view, in the hover text). */
function progressLine(states, all = null) {
  const count = (list) => {
    const n = (s) => list.filter((x) => x === s).length;
    return { done: n('confirmed') + n('rejected'), total: list.length, confirmed: n('confirmed'), rejected: n('rejected'), outdated: n('outdated'), unreviewed: n('unreviewed') };
  };
  const c = count(states);
  const a = all ? count(all) : null;
  const pct = c.total ? Math.round((100 * c.done) / c.total) : 0;
  const title = [
    `${c.confirmed} confirmed, ${c.rejected} incorrect, ${c.outdated} changed, ${c.unreviewed} unreviewed`,
    a ? `Every record: ${a.done} of ${a.total} reviewed` : null,
    'U: next one to review',
  ]
    .filter(Boolean)
    .join('\n');
  return h(
    'span.progress-line',
    { title },
    h('span.progress', {}, h('span.progress-bar', { style: { width: `${pct}%` } })),
    `${c.done} / ${c.total} reviewed`,
  );
}

export const ACTIONS = [verdictAction, detailsAction];

/** Keys the review screen itself uses; actions can't take them. */
// `views`: only listed (and bound) in those views.
export const SCREEN_KEYS = [
  { keys: ['V'], name: 'switch view', bind: ['v'] },
  { keys: ['↑', '↓'], name: 'previous / next', bind: ['ArrowUp', 'ArrowDown', 'j', 'k'] },
  { keys: ['U'], name: 'next to review', bind: ['u'] },
  { keys: ['[', ']'], name: 'previous / next record', bind: ['[', ']'], views: ['record'] },
  { keys: ['[', ']'], name: 'previous / next output', bind: ['[', ']'], views: ['yaml'] },
  { keys: ['M'], name: 'actions menu', bind: ['m'] },
  { keys: ['Esc'], name: 'deselect', bind: ['Escape'] },
  { keys: ['+', '−', '0'], name: 'zoom', bind: ['+', '=', '-', '0'] },
  { keys: ['?'], name: 'show / hide shortcuts', bind: ['?'] },
];

const flatten = (list) => ACTIONS.flatMap((action) => (action[list] ?? []).map((item) => ({ ...item, action: action.id })));
/** Every menu item per view, flattened, with its action (registry order = menu order). */
export const MENU_ITEMS = { record: flatten('items'), source: flatten('claimItems'), yaml: flatten('items') };

// Catch shortcut clashes as soon as a new action is registered.
for (const [view, items] of Object.entries(MENU_ITEMS)) {
  const taken = new Set(SCREEN_KEYS.flatMap((k) => k.bind));
  for (const item of items) {
    if (!item.key) continue;
    if (taken.has(item.key)) console.error(`ai-extractor: shortcut "${item.key}" of "${item.name}" (${view} view) is already taken`);
    taken.add(item.key);
  }
}

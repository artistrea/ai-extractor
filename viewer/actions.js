// Per-attribute actions on the review screen. The review screen renders whatever is registered in
// ACTIONS, so a new action (resolve a reference, ask an agent, multi-user review…) is one more entry
// here plus, if it records something, an event type in src/audit.js. An action may contribute:
//
//   items    [{ id, name, key, label?(attr), active?(attr), disabled?(attr, api), run(attr, api) }]
//            entries in the row's ⋯ menu. `key` is the shortcut on the selected attribute; the menu
//            and the legend show it, so every shortcut is discoverable. Keys must be unique (checked below).
//   badge(attr)          → Node | null   compact state shown in the row, next to the ⋯ button
//   filter               { id, label, values, labels, help, of(attr), presets? }  a filter dimension
//   tooltip(attr)        → Node | null   lines in the attribute's hover tooltip
//   chip(record)         → Node | null   badge on the record chip
//
// api: { session: { reviewer, readOnly }, post(input) → Promise<boolean>, row(attr) → li element }

import { h } from './dom.js';

const REVIEW_LABEL = { unreviewed: 'unreviewed', outdated: 'changed', rejected: 'incorrect', confirmed: 'confirmed' };
const REVIEW_HELP = {
  unreviewed: 'No person has reviewed this attribute yet.',
  outdated: 'The attribute changed after it was reviewed (value, sources, note, field or record). Review it again.',
  rejected: 'A reviewer marked this attribute incorrect. The agent should fix it; the fix sends it back for review.',
  confirmed: 'A reviewer confirmed this attribute, and it has not changed since.',
};

const reviewState = (attr) => attr.review?.state ?? 'unreviewed';
const currentVerdict = (attr) => attr.review?.latest?.verdict ?? null;
const when = (at) => (at ? new Date(at).toLocaleString() : '');
const readOnly = (attr, api) => (api.session.readOnly ? 'read-only viewer' : null);

function setVerdict(attr, api, verdict, comment) {
  return api.post({
    type: 'verdict',
    target: { record: attr.recordId, attribute: attr.id },
    fingerprint: attr.fingerprint,
    verdict,
    comment,
  });
}

function openCommentForm(attr, api) {
  const row = api.row(attr);
  if (!row || row.querySelector('.verdict-form')) return row?.querySelector('.verdict-form input')?.focus();
  const input = h('input', { type: 'text', placeholder: 'What is wrong? (optional, the agent reads this)', maxlength: 4000 });
  const close = () => form.remove();
  const form = h(
    'form.verdict-form',
    {
      on: {
        click: (e) => e.stopPropagation(),
        submit: (e) => {
          e.preventDefault();
          setVerdict(attr, api, 'incorrect', input.value);
        },
        keydown: (e) => {
          e.stopPropagation();
          if (e.key === 'Escape') close();
        },
      },
    },
    input,
    h('button.verdict-submit', { type: 'submit' }, 'Mark incorrect'),
    h('button.verdict-cancel', { type: 'button', on: { click: close } }, 'Cancel'),
  );
  row.append(form);
  input.focus();
}

const verdictAction = {
  id: 'verdict',

  // Choosing the verdict that is already in place undoes it.
  items: [
    {
      id: 'correct',
      name: 'Mark correct',
      key: 'y',
      label: (attr) => (currentVerdict(attr) === 'correct' ? 'Undo “correct”' : 'Mark correct'),
      active: (attr) => currentVerdict(attr) === 'correct',
      disabled: readOnly,
      run: (attr, api) => setVerdict(attr, api, currentVerdict(attr) === 'correct' ? 'cleared' : 'correct'),
    },
    {
      id: 'incorrect',
      name: 'Mark incorrect…',
      key: 'n',
      label: (attr) => (currentVerdict(attr) === 'incorrect' ? 'Undo “incorrect”' : 'Mark incorrect…'),
      active: (attr) => currentVerdict(attr) === 'incorrect',
      disabled: readOnly,
      run: (attr, api) => (currentVerdict(attr) === 'incorrect' ? setVerdict(attr, api, 'cleared') : openCommentForm(attr, api)),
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

  tooltip(attr) {
    const r = attr.review;
    const state = reviewState(attr);
    if (state === 'unreviewed') return h('div.tt-review.review-unreviewed', {}, 'Not reviewed yet');
    if (state === 'outdated') {
      const last = r.history.filter((x) => x.verdict !== 'cleared').at(-1);
      return h(
        'div.tt-review.review-outdated',
        {},
        `Changed since ${last.by ?? 'someone'} marked it ${last.verdict} (${when(last.at)}). Review again.`,
      );
    }
    const l = r.latest;
    return h(
      'div.tt-review',
      { class: `tt-review review-${state}` },
      `${state === 'confirmed' ? 'Confirmed' : 'Marked incorrect'} by ${l.by ?? 'someone'} · ${when(l.at)}`,
      l.comment ? h('div.tt-review-comment', {}, `“${l.comment}”`) : null,
    );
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

export const ACTIONS = [verdictAction];

/** Keys the review screen itself uses; actions can't take them. */
export const SCREEN_KEYS = [
  { keys: ['↑', '↓'], name: 'previous / next attribute', bind: ['ArrowUp', 'ArrowDown', 'j', 'k'] },
  { keys: ['M'], name: 'open the actions menu', bind: ['m'] },
  { keys: ['Esc'], name: 'clear selection / close menu', bind: ['Escape'] },
  { keys: ['+', '−', '0'], name: 'zoom in / out / fit', bind: ['+', '=', '-', '0'] },
];

/** Every action menu item, flattened, with its action (registry order = menu order). */
export const MENU_ITEMS = ACTIONS.flatMap((action) => (action.items ?? []).map((item) => ({ ...item, action: action.id })));

// Catch shortcut clashes as soon as a new action is registered.
{
  const taken = new Set(SCREEN_KEYS.flatMap((k) => k.bind));
  for (const item of MENU_ITEMS) {
    if (!item.key) continue;
    if (taken.has(item.key)) console.error(`ai-extractor: shortcut "${item.key}" of "${item.name}" is already taken`);
    taken.add(item.key);
  }
}

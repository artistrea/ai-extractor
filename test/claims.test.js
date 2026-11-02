// Format 2: contexts + shared claims + records (field → claim), and the format-1 migrator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReview, claimFingerprint, migrateExtraction, renameKeys, wordKeys, exportData, exportSchema } from '../src/index.js';

// A tiny words.json, one word per token on one line (word i at x = 10*i):
//   0:Table 1:1 2:Rural 3:Urban 4:Height 5:30 6:m 7:Power 8:46 9:43 10:Note 11:applies 12:16
const TOKENS = ['Table', '1', 'Rural', 'Urban', 'Height', '30', 'm', 'Power', '46', '43', 'Note', 'applies', '16'];
const W = Object.fromEntries(TOKENS.map((t, i) => [t, i]));
const wordsDoc = {
  document: { title: 'T', sha256: 'sha', numPages: 1 },
  pages: [{ page: 1, view: [0, 0, 200, 100], rotate: 0, width: 200, height: 100, words: TOKENS.map((t, i) => ({ t, i, l: 0, r: [i * 10, 0, i * 10 + 8, 10] })) }],
};
const ref = (token) => `p1:${W[token]}`;

const FIELDS = [
  { id: 'height', name: 'Height', unit: 'm', schema: { type: 'number', minimum: 0 } },
  { id: 'power', name: 'Power', unit: 'dBm', schema: { type: 'number' } },
];

/** A format-2 extraction: table 1 with Rural/Urban columns; both share the height cell, power differs. */
function doc(patch = (d) => d) {
  const d = {
    format: 2,
    title: 'Demo',
    fields: structuredClone(FIELDS),
    contexts: [
      { id: 't1', kind: 'table', words: 'p1:0-1', quote: 'Table 1' },
      { id: 't1.rural', kind: 'column', in: 't1', words: ref('Rural'), quote: 'Rural' },
      { id: 't1.urban', kind: 'column', in: 't1', words: ref('Urban'), quote: 'Urban' },
      { id: 't1.height', kind: 'row', in: 't1', words: ref('Height'), quote: 'Height' },
      { id: 't1.power', kind: 'row', in: 't1', words: ref('Power'), quote: 'Power' },
    ],
    claims: [
      { id: 'height', field: 'height', value: 30, sources: [{ role: 'value', words: 'p1:5-6', quote: '30 m' }, { context: 't1.height' }] },
      { id: 'power.rural', field: 'power', value: 46, sources: [{ words: ref('46'), quote: '46' }, { context: 't1.power' }, { context: 't1.rural' }] },
      { id: 'power.urban', field: 'power', value: 43, sources: [{ words: ref('43'), quote: '43' }, { context: 't1.power' }, { context: 't1.urban' }] },
    ],
    records: [
      { id: 'rural', label: 'Rural', sources: [{ context: 't1.rural' }], values: { height: 'height', power: 'power.rural' } },
      { id: 'urban', label: 'Urban', sources: [{ context: 't1.urban' }], values: { height: 'height', power: 'power.urban' } },
    ],
  };
  return patch(d) ?? d;
}
const build = (d) => buildReview(wordsDoc, d);
const attr = (review, record, field) => review.records.find((r) => r.id === record).attributes.find((a) => a.id === field);

// ------------------------------------------------------------------ validation

test('a valid format-2 extraction: claims are shared, records derive their attributes from them', () => {
  const { review, errors } = build(doc());
  assert.deepEqual(errors, []);
  assert.deepEqual(review.warnings, []);
  assert.equal(review.format, 2);
  assert.equal(review.summary.attributes, 4);
  assert.equal(review.summary.literal, 4);
  assert.deepEqual(
    { total: review.summary.claims.total, shared: review.summary.claims.shared, literal: review.summary.claims.literal },
    { total: 3, shared: 1, literal: 3 },
  );
  const height = review.claims.find((c) => c.id === 'height');
  assert.deepEqual(height.usedBy, ['rural', 'urban']);
  const a = attr(review, 'urban', 'height');
  assert.equal(a.claim, 'height');
  assert.deepEqual(a.sharedWith, ['rural']);
  assert.equal(a.value, 30);
  assert.equal(a.unit, 'm');
  // the context reference is resolved to a cited source (boxes, quote check, label from kind)
  const ctx = a.sources.find((s) => s.context === 't1.height');
  assert.equal(ctx.role, 'context');
  assert.equal(ctx.status, 'ok');
  assert.equal(ctx.label, 'row');
  assert.equal(ctx.rects.length, 1);
  assert.deepEqual(review.records[0].sources[0].context, 't1.rural');
  assert.equal(review.contexts.find((c) => c.id === 't1.rural').in, 't1');
});

test('format 1 is rejected with a pointer to migrate', () => {
  const { review, errors } = build({ fields: FIELDS, records: [{ id: 'r', label: 'R', attributes: [] }] });
  assert.equal(review, null);
  assert.match(errors[0], /format 1.*ai-extractor migrate/);
});

test('identical claims must be merged', () => {
  const { errors } = build(
    doc((d) => {
      d.claims.push({ id: 'height-copy', field: 'height', value: 30, sources: [{ words: [ref('30'), ref('m')], quote: '30 m' }] });
      d.records[1].values.height = 'height-copy';
    }),
  );
  assert.ok(errors.some((e) => /claims "height" and "height-copy" are the same claim/.test(e)), errors.join('\n'));
});

test('same words + same value is one claim even when the notes differ', () => {
  const { errors } = build(
    doc((d) => {
      d.claims[0].note = 'Rural: the table note applies';
      d.claims.push({ id: 'height-urban', field: 'height', value: 30, note: 'Urban: no caveat', sources: [{ words: 'p1:5-6', quote: '30 m' }, { context: 't1.urban' }] });
      d.records[1].values.height = 'height-urban';
    }),
  );
  assert.ok(errors.some((e) => /"height" and "height-urban" are the same claim \(same field, words and value\)/.test(e)), errors.join('\n'));
});

test('different values from the same words: allowed, each with a note', () => {
  const split = (note) =>
    doc((d) => {
      d.claims.push({ id: 'height-urban', field: 'height', value: 25, note, sources: [{ words: 'p1:5-6', quote: '30 m' }, { context: 't1.urban' }] });
      d.records[1].values.height = 'height-urban';
    });
  let { errors } = build(split('urban takes the other part'));
  assert.ok(errors.some((e) => /take different values from the same words for field "height"; each needs a "note"/.test(e)), 'the first claim has no note');

  const both = split('urban takes the other part');
  both.claims[0].note = 'rural takes the first part';
  const r = build(both);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.review.claims.find((c) => c.id === 'height').divergentWith, ['height-urban']);
});

test('context problems: unknown refs, bad parents, cycles, value refs; a bad context quote flags its claims', () => {
  const { errors } = build(
    doc((d) => {
      d.contexts.push({ id: 'x', in: 'y', words: ref('Note'), quote: 'Note' }, { id: 'y', in: 'x', words: ref('Note'), quote: 'Note' });
      d.contexts.push({ id: 'orphan', in: 'nowhere', words: ref('Note'), quote: 'Note' });
      d.claims[1].sources.push({ context: 'nope' }, { context: 't1', role: 'value' });
    }),
  );
  assert.ok(errors.some((e) => /unknown context "nope"/.test(e)));
  assert.ok(errors.some((e) => /"in" forms a cycle/.test(e)));
  assert.ok(errors.some((e) => /"in" refers to unknown context "nowhere"/.test(e)));
  assert.ok(errors.some((e) => /context reference can only have role "context"/.test(e)));

  const bad = build(doc((d) => void (d.contexts[3].quote = 'Width')));
  assert.deepEqual(bad.errors, []);
  assert.equal(attr(bad.review, 'rural', 'height').status, 'flagged');
  assert.equal(attr(bad.review, 'urban', 'height').status, 'flagged');
  assert.match(attr(bad.review, 'urban', 'height').issues[0], /^Context "t1.height": quote "Width" does not match/);
  assert.equal(attr(bad.review, 'urban', 'power').status, 'literal');
});

test('record problems: missing field, claim of another field, undeclared keys; unused claims/contexts warn', () => {
  const { errors, review } = build(
    doc((d) => {
      d.records[0].values = { power: 'height', extra: 'height' };
      d.records[1].sources = [{ role: 'value', words: ref('Urban'), quote: 'Urban' }];
      d.contexts.push({ id: 'unused', words: ref('Note'), quote: 'Note' });
    }),
  );
  assert.ok(errors.some((e) => /field "height" is missing from "values"/.test(e)));
  assert.ok(errors.some((e) => /values.power: claim "height" is for field "height"/.test(e)));
  assert.ok(errors.some((e) => /values: "extra" is not declared/.test(e)));
  assert.ok(errors.some((e) => /must have role "context"/.test(e)));
  assert.ok(review.warnings.includes('claim "power.rural" is not used by any record'));
  assert.ok(review.warnings.includes('context "unused" is not referenced'));
});

test('a check failing in one record flags the shared claim in every record that uses it', () => {
  const { review } = build(
    doc((d) => {
      // Fails for urban only (43 < 44); height is used by both records.
      d.checks = [{ id: 'c', expr: 'power - height >= 14', note: 'made up' }];
    }),
  );
  assert.equal(review.records[0].checks[0].status, 'pass');
  assert.equal(review.records[1].checks[0].status, 'fail');
  const heightClaim = review.claims.find((c) => c.id === 'height');
  assert.equal(heightClaim.status, 'flagged');
  assert.match(heightClaim.issues[0], /Check "c" fails: .* \(record "urban"\)/);
  assert.equal(attr(review, 'rural', 'height').status, 'flagged', 'shared with the failing record');
  assert.equal(attr(review, 'rural', 'power').status, 'literal', 'not shared');
  assert.equal(attr(review, 'urban', 'power').status, 'flagged');
});

// Fingerprints (claim vs use) are tested in audit.test.js.

test('export traces every value to its claim', () => {
  const { review } = build(doc());
  const data = exportData(review);
  assert.deepEqual(data.records[1].values, { height: 30, power: 43 });
  assert.deepEqual(data.records[1].claims, { height: 'height', power: 'power.urban' });
  assert.deepEqual(exportSchema(review).properties.records.items.required, ['id', 'label', 'values', 'status', 'claims']);
});

// ------------------------------------------------------------------ migration

test('computed / interpreted: declared flags, notes required, mutually exclusive', () => {
  const withPower = (extra) =>
    doc((d) => {
      Object.assign(d.claims[1], extra);
    });
  let { review, errors } = build(withPower({ value: 46, computed: true, note: 'sum of two cited terms' }));
  assert.deepEqual(errors, []);
  assert.equal(attr(review, 'rural', 'power').status, 'computed');
  assert.equal(review.summary.claims.computed, 1);
  ({ review } = build(withPower({ value: 47, computed: true })));
  assert.match(attr(review, 'rural', 'power').issues.join(' '), /"computed": true requires a "note"/);
  ({ review } = build(withPower({ interpreted: true, computed: true, note: 'x' })));
  assert.equal(attr(review, 'rural', 'power').status, 'flagged');
  assert.match(attr(review, 'rural', 'power').issues.join(' '), /only one of/);
  ({ review } = build(withPower({ value: 47 })));
  assert.match(attr(review, 'rural', 'power').issues.join(' '), /"computed": true for a formula/);
});

test('"derived" is rejected in format 2; renameKeys converts it and keeps the claim fingerprint', () => {
  const old = doc((d) => {
    Object.assign(d.claims[1], { derived: true, note: 'picked by position' });
  });
  const { errors } = build(structuredClone(old));
  assert.ok(errors.some((e) => /"derived" was renamed to "interpreted"/.test(e)), errors.join('\n'));
  assert.ok(!errors.some((e) => /unknown key "derived"/.test(e)));

  const renamed = structuredClone(old);
  assert.equal(renameKeys(renamed), 1);
  assert.equal(renameKeys(renamed), 0);
  assert.deepEqual(Object.keys(renamed.claims[1]), ['id', 'field', 'value', 'sources', 'interpreted', 'note']);
  const { review, errors: e2 } = build(renamed);
  assert.deepEqual(e2, []);
  assert.equal(attr(review, 'rural', 'power').status, 'interpreted');

  // The fingerprint the claim had before the rename (body with `derived`), so existing verdicts still match.
  const { id: _id, ...body } = old.claims[1];
  const ctx = (id) => old.contexts.find((c) => c.id === id);
  const before = claimFingerprint({ documentSha256: 'sha', field: FIELDS[1], claim: body, contexts: [ctx('t1.power'), ctx('t1.rural')] });
  assert.equal(review.claims.find((c) => c.id === 'power.rural').fingerprint, before);
});

test('wordKeys expands single-page ranges so equal spans compare equal', () => {
  assert.deepEqual(wordKeys('p1:4-6'), ['p1:4', 'p1:5', 'p1:6']);
  assert.deepEqual(wordKeys(['p1:5', 'p1:4', 'p1:6', 'p1:5']), ['p1:4', 'p1:5', 'p1:6']);
  assert.deepEqual(wordKeys('p1:9-p2:3'), ['p1:9-p2:3']);
});

test('migrate merges identical attributes into claims and deduplicates contexts', () => {
  const C = (token, label) => ({ role: 'context', words: ref(token), quote: token, label });
  const v1 = {
    title: 'Demo',
    prompt: 'p',
    fields: FIELDS,
    checks: [{ id: 'c', expr: 'power > 0' }],
    records: [
      {
        id: 'rural',
        label: 'Rural',
        group: 'Table 1',
        attributes: [
          { id: 'height', name: 'old', value: 30, sources: [{ words: 'p1:5-6', quote: '30 m' }, C('Height', 'row'), C('Rural', 'column')] },
          { id: 'power', value: 46, sources: [{ words: ref('46'), quote: '46' }, C('Power', 'row'), C('Rural', 'column')] },
          { id: 'power', value: 1, sources: [] },
        ],
      },
      {
        id: 'urban',
        label: 'Urban',
        attributes: [
          { id: 'height', value: 30, sources: [{ words: ['p1:5', 'p1:6'], quote: '30 m' }, C('Height', 'row'), C('Urban', 'column')] },
          { id: 'power', value: 43, sources: [{ words: ref('43'), quote: '43' }, C('Power', 'row'), C('Urban', 'column')] },
        ],
      },
    ],
  };
  const { extraction, problems, stats } = migrateExtraction(v1);
  assert.deepEqual(stats, { attributes: 5, claims: 3, contexts: 4 });
  assert.deepEqual(problems, ['record "rural": duplicate attribute "power" dropped (kept the first one)']);
  assert.equal(extraction.format, 2);
  assert.deepEqual(extraction.checks, v1.checks);
  assert.deepEqual(
    extraction.contexts.map((c) => [c.id, c.kind]),
    [
      ['ctx-p1-4', 'row'],
      ['ctx-p1-2', 'column'],
      ['ctx-p1-7', 'row'],
      ['ctx-p1-3', 'column'],
    ],
  );
  const height = extraction.claims.find((c) => c.field === 'height');
  assert.equal(height.id, 'height.rural');
  assert.deepEqual(height.sources, [
    { words: 'p1:5-6', quote: '30 m' },
    { context: 'ctx-p1-4' },
    { context: 'ctx-p1-2' },
    { context: 'ctx-p1-3' },
  ]);
  assert.equal('name' in height, false, 'v1-only keys are dropped');
  assert.deepEqual(extraction.records[1], { id: 'urban', label: 'Urban', values: { height: 'height.rural', power: 'power.urban' } });
  assert.throws(() => migrateExtraction(extraction), /already in format 2/);

  // The migrated file validates and gives the same per-record values as before.
  const { review, errors } = build(extraction);
  assert.deepEqual(errors, []);
  assert.deepEqual(exportData(review).records.map((r) => r.values), [
    { height: 30, power: 46 },
    { height: 30, power: 43 },
  ]);
});

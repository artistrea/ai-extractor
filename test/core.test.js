import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fixturePdf, textWidth } from './fixtures/make-pdf.js';
import {
  prepare,
  extractWords,
  validateExtraction,
  buildReview as buildV2,
  parseRef,
  findText,
  numbersIn,
  valueAppearsIn,
  normalizeText,
  slugify,
  isValidSlug,
  exportData,
  exportCsv,
  formatValue,
  compileField,
  describeType,
  exportSchema,
  createAjv,
} from '../src/index.js';
import { openPdf } from '../src/pdf.js';
import { parseValue } from '../src/types.js';
import { fromAttributes } from './helpers/attributes.js';

// Most fixtures are written per attribute (shorthand) and grouped into claims by test/helpers/attributes.js.
const buildReview = (words, x, opts) => buildV2(words, fromAttributes(x), opts);

let tmp;
let pdfPath;
let wordsDoc;
const SLUG = 'fixture';

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-extractor-test-'));
  pdfPath = path.join(tmp, 'fixture.pdf');
  await fs.writeFile(pdfPath, fixturePdf());
  await prepare({ source: pdfPath, slug: SLUG, root: path.join(tmp, 'extractions') });
  wordsDoc = JSON.parse(await fs.readFile(path.join(tmp, 'extractions', SLUG, 'words.json'), 'utf8'));
});

after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const page1 = () => wordsDoc.pages[0];
const word = (p, t, nth = 0) => wordsDoc.pages[p - 1].words.filter((w) => w.t === t)[nth];

// ------------------------------------------------------------------ word extraction

test('splits runs into words in reading order with stable IDs', () => {
  const texts = page1().words.map((w) => w.t);
  assert.deepEqual(texts, [
    'Deployment', 'table',
    'Antenna', 'height', '30', 'm',
    'Output', 'power', '46', '46', '46',
    'Noise', 'figure', '5', 'dB', '(macro)',
  ]);
  page1().words.forEach((w, i) => assert.equal(w.i, i));
});

test('places words inside a run using glyph widths', () => {
  const antenna = word(1, 'Antenna');
  const height = word(1, 'height');
  assert.ok(Math.abs(antenna.r[0] - 72) < 0.01, `Antenna x1 ${antenna.r[0]}`);
  assert.ok(Math.abs(antenna.r[2] - (72 + textWidth('Antenna'))) < 0.3, `Antenna x2 ${antenna.r[2]}`);
  const expected = 72 + textWidth('Antenna ');
  assert.ok(Math.abs(height.r[0] - expected) < 0.3, `height x1 ${height.r[0]} vs ${expected}`);
  // Vertical extent around the baseline (y=700, 12pt).
  assert.ok(height.r[1] < 700 && height.r[1] > 695, `y1 ${height.r[1]}`);
  assert.ok(height.r[3] > 707 && height.r[3] < 713, `y2 ${height.r[3]}`);
});

test('identical values in different columns get distinct positions', () => {
  const xs = [0, 1, 2].map((n) => word(1, '46', n).r[0]);
  assert.deepEqual(xs.map(Math.round), [250, 350, 450]);
});

test('groups words into lines', () => {
  const lines = page1().lines;
  assert.equal(lines.length, 4);
  assert.deepEqual(lines[2].w, [6, 10]); // Output power 46 46 46
});

test('rotated page: boxes are in user space and map onto the rotated viewport', async () => {
  const p2 = wordsDoc.pages[1];
  assert.equal(p2.rotate, 90);
  const w = p2.words.find((x) => x.t === '42');
  assert.ok(w, 'word 42 on rotated page');
  const x42 = 100 + textWidth('Rotated ');
  assert.ok(Math.abs(w.r[0] - x42) < 0.3);

  // This is exactly what the viewer does with the box.
  const doc = await openPdf(new Uint8Array(await fs.readFile(pdfPath)));
  const page = await doc.getPage(2);
  const vp = page.getViewport({ scale: 1 });
  assert.equal(Math.round(vp.width), 842);
  assert.equal(Math.round(vp.height), 595);
  const [a, b] = vp.convertToViewportPoint(w.r[0], w.r[1]);
  const [c, d] = vp.convertToViewportPoint(w.r[2], w.r[3]);
  const left = Math.min(a, c);
  const top = Math.min(b, d);
  // 90° clockwise: user y becomes viewport x, user x becomes viewport y.
  assert.ok(Math.abs(left - w.r[1]) < 0.5, `left ${left} vs ${w.r[1]}`);
  assert.ok(Math.abs(top - w.r[0]) < 0.5, `top ${top} vs ${w.r[0]}`);
  await doc.loadingTask.destroy();
});

test('prepare writes AI-readable text with IDs and column markers', async () => {
  const txt = await fs.readFile(path.join(tmp, 'extractions', SLUG, 'text', 'page-001.txt'), 'utf8');
  assert.match(txt, /Output\{6\} power\{7\} ┃@250 46\{8\} ┃@350 46\{9\} ┃@450 46\{10\}/);
});

test('prepare refuses to silently replace a different PDF under the same slug', async () => {
  const other = path.join(tmp, 'other.pdf');
  const bytes = fixturePdf();
  bytes[bytes.length - 2] = 0x20; // still a PDF, different hash
  await fs.writeFile(other, bytes);
  await assert.rejects(prepare({ source: other, slug: SLUG, root: path.join(tmp, 'extractions') }), /different PDF/);
});

// ------------------------------------------------------------------ references & text

test('parseRef', () => {
  assert.deepEqual(parseRef('p3:10'), { page: 3, from: 10, toPage: 3, to: 10 });
  assert.deepEqual(parseRef('p3:10-12'), { page: 3, from: 10, toPage: 3, to: 12 });
  assert.deepEqual(parseRef('p3:10-p4:2'), { page: 3, from: 10, toPage: 4, to: 2 });
  assert.throws(() => parseRef('3:10'), /Malformed/);
});

test('numbersIn handles minus signs, ranges, slashes and thousands', () => {
  assert.deepEqual(numbersIn('–9 dBm'), [-9]);
  assert.deepEqual(numbersIn('1-3 per urban'), [1, 3]);
  assert.deepEqual(numbersIn('43/46/46 dBm'), [43, 46, 46]);
  assert.deepEqual(numbersIn('400-6 000 MHz'), [400, 6000]);
  assert.deepEqual(numbersIn('0.17/5 MHz'), [0.17, 5]);
});

test('valueAppearsIn', () => {
  assert.ok(valueAppearsIn(46, '43/46/46 dBm'));
  assert.ok(!valueAppearsIn(45, '43/46/46 dBm'));
  assert.ok(valueAppearsIn(-6, '–6 dB'));
  assert.ok(valueAppearsIn('Linear/±45 degrees', 'Linear/±45 degrees'));
  assert.ok(valueAppearsIn(['a = 1', 'b = 2'], 'a = 1 b = 2'));
  assert.equal(normalizeText('  “Quoted”  –  text '), '"quoted" - text');
});

test('slugs', () => {
  assert.equal(slugify('R-REP-M.2292-2014-PDF-E.pdf'), 'r-rep-m-2292-2014-pdf-e');
  assert.ok(isValidSlug('abc-1.2'));
  assert.ok(!isValidSlug('../etc'));
  assert.ok(!isValidSlug('A'));
});

test('findText returns minimal citable runs', () => {
  const hits = findText(wordsDoc, '46');
  assert.deepEqual(hits.map((h) => h.ref), ['p1:8', 'p1:9', 'p1:10']);
  const multi = findText(wordsDoc, 'antenna height');
  assert.equal(multi[0].ref, 'p1:2-3');
  assert.equal(findText(wordsDoc, 'nothing like this').length, 0);
});

// ------------------------------------------------------------------ validation

// Declares one field per attribute ({"type": "number"} unless `schemas` gives another JSON Schema).
function review(attributes, schemas = {}, units = {}) {
  const fields = [];
  for (const a of attributes) {
    if (fields.some((f) => f.id === a.id)) continue;
    const unit = units[a.id] ?? a.unit;
    fields.push({ id: a.id, name: a.name ?? a.id, ...(unit ? { unit } : {}), schema: schemas[a.id] ?? { type: 'number' } });
  }
  const { review, errors } = buildReview(wordsDoc, { title: 't', fields, records: [{ id: 'r', label: 'R', attributes }] });
  return { attrs: review.records[0].attributes, errors, summary: review.summary, review };
}

test('literal: value literally in the cited words, quote matches', () => {
  const { attrs, errors } = review([
    {
      id: 'h',
      name: 'Antenna height',
      value: 30,
      unit: 'm',
      sources: [
        { role: 'value', words: 'p1:4-5', quote: '30 m' },
        { role: 'context', words: 'p1:2-3', quote: 'Antenna height' },
      ],
    },
  ]);
  assert.deepEqual(errors, []);
  assert.equal(attrs[0].status, 'literal');
  assert.equal(attrs[0].sources[0].rects.length, 1); // two words on one line → one box
  assert.equal(attrs[0].sources[0].rects[0].page, 1);
});

test('each of three identical cells resolves to its own box', () => {
  const { attrs } = review(
    ['p1:8', 'p1:9', 'p1:10'].map((w, i) => ({ id: `c${i}`, name: `col ${i}`, value: 46, sources: [{ words: w, quote: '46' }] })),
  );
  const lefts = attrs.map((a) => Math.round(a.sources[0].rects[0].r[0]));
  assert.deepEqual(lefts, [250, 350, 450]);
  assert.ok(attrs.every((a) => a.status === 'literal'));
});

test('flagged: quote does not match the cited words (wrong ID or hallucinated text)', () => {
  const { attrs } = review([{ id: 'x', name: 'power', value: 46, sources: [{ words: 'p1:4', quote: '46' }] }]);
  assert.equal(attrs[0].status, 'flagged');
  assert.equal(attrs[0].sources[0].status, 'quote_mismatch');
  assert.match(attrs[0].issues[0], /does not match/);
});

test('flagged: value not in the cited text and no note', () => {
  const { attrs } = review([{ id: 'x', name: 'power', value: 47, sources: [{ words: 'p1:8', quote: '46' }] }]);
  assert.equal(attrs[0].status, 'flagged');
  assert.match(attrs[0].issues[0], /does not appear/);
});

test('interpreted: a value not in the cited text, with a note, is interpreted by default', () => {
  const { attrs } = review([
    { id: 'x', name: 'power (W)', value: 39.8, unit: 'W', note: '46 dBm = 10^(46/10) mW ≈ 39.8 W', sources: [{ words: 'p1:8', quote: '46' }] },
  ]);
  assert.equal(attrs[0].status, 'interpreted');
});

test('interpreted flag forces review even when the value is literal; requires a note', () => {
  let { attrs } = review([{ id: 'x', name: 'nf', value: 5, interpreted: true, note: 'mapped macro → 5 dB', sources: [{ words: 'p1:13-15', quote: '5 dB (macro)' }] }]);
  assert.equal(attrs[0].status, 'interpreted');
  ({ attrs } = review([{ id: 'x', name: 'nf', value: 5, interpreted: true, sources: [{ words: 'p1:13-15', quote: '5 dB (macro)' }] }]));
  assert.equal(attrs[0].status, 'flagged');
  assert.match(attrs[0].issues.join(' '), /"interpreted": true requires a "note"/);
});

test('not_found and broken references', () => {
  const { attrs, summary } = review([
    { id: 'nf', name: 'Missing', status: 'not_found', note: 'not in the document' },
    { id: 'bad', name: 'Bad', value: 1, sources: [{ words: 'p1:999', quote: '1' }] },
    { id: 'bad2', name: 'Bad page', value: 1, sources: [{ words: 'p9:1', quote: '1' }] },
    { id: 'none', name: 'No sources', value: 1 },
  ]);
  assert.deepEqual(attrs.map((a) => a.status), ['not_found', 'flagged', 'flagged', 'flagged']);
  assert.equal(attrs[1].sources[0].status, 'bad_reference');
  assert.equal(summary.not_found, 1);
  assert.equal(summary.flagged, 3);
});

test('structural errors are reported', () => {
  const { errors } = buildV2(wordsDoc, {
    fields: [{ id: 'x', name: 'n', schema: { type: 'number' } }],
    claims: [
      { id: 'c', field: 'x', value: 1, status: 'literal', sources: [] },
      { id: 'c', field: 'x', value: 2, sources: [] },
      { id: 'd', field: 'nope', value: 1, name: 'v1 key' },
    ],
    records: [
      { id: 'a', values: { x: 'c' } },
      { id: 'a', label: 'dup record', values: {} },
      { id: 'b', label: 'B', values: { x: 'missing-claim' }, attributes: [] },
    ],
  });
  assert.ok(errors.some((e) => /missing "label"/.test(e)));
  assert.ok(errors.some((e) => /duplicate claim id "c"/.test(e)));
  assert.ok(errors.some((e) => /duplicate record id/.test(e)));
  assert.ok(errors.some((e) => /"status" may only be "not_found"/.test(e)));
  assert.ok(errors.some((e) => /field "x" is missing from "values"/.test(e))); // second record has no "x"
  assert.ok(errors.some((e) => /unknown claim "missing-claim"/.test(e)));
  assert.ok(errors.some((e) => /"field" "nope" is not declared/.test(e)));
  assert.ok(errors.some((e) => /unknown key "name"/.test(e)));
  assert.ok(errors.some((e) => /records\[2\] \("b"\): unknown key "attributes"/.test(e)));
});

test('validateExtraction writes review.json and detects a swapped PDF', async () => {
  const root = path.join(tmp, 'extractions');
  const dir = path.join(root, SLUG);
  await fs.writeFile(
    path.join(dir, 'extraction.json'),
    JSON.stringify(fromAttributes({ title: 'Fixture', fields: [{ id: 'a', name: 'h', unit: 'm', schema: { type: 'number' } }], records: [{ id: 'r', label: 'R', attributes: [{ id: 'a', value: 30, sources: [{ words: 'p1:4-5', quote: '30 m' }] }] }] })),
  );
  const ok = await validateExtraction({ slug: SLUG, root });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.review.summary.literal, 1);
  assert.ok(await fs.stat(path.join(dir, 'review.json')));

  const original = await fs.readFile(path.join(dir, 'source.pdf'));
  const tampered = Buffer.from(original);
  tampered[tampered.length - 2] = 0x20;
  await fs.writeFile(path.join(dir, 'source.pdf'), tampered);
  const bad = await validateExtraction({ slug: SLUG, root, write: false });
  assert.ok(bad.errors.some((e) => /sha256 mismatch/.test(e)));
  await fs.writeFile(path.join(dir, 'source.pdf'), original);
});

test('extractWords on raw bytes matches prepare output', async () => {
  const r = await extractWords(new Uint8Array(await fs.readFile(pdfPath)));
  assert.equal(r.numPages, 2);
  assert.deepEqual(r.pages[0].words, wordsDoc.pages[0].words);
});

// ------------------------------------------------------------------ typed values

const V = (words, quote) => ({ role: 'value', words, quote });

test('fields are required and every attribute must be declared', () => {
  let { errors } = buildReview(wordsDoc, { records: [{ id: 'r', label: 'R', attributes: [] }] });
  assert.ok(errors.some((e) => /"fields" must be a non-empty array/.test(e)));
  ({ errors } = buildReview(wordsDoc, {
    fields: [{ id: 'h', name: 'h', unit: 'm', schema: { type: 'number' } }],
    records: [{ id: 'r', label: 'R', attributes: [{ id: 'h', value: 30, unit: 'km', sources: [V('p1:4-5', '30 m')] }, { id: 'zz', value: 1, sources: [] }] }],
  }));
  assert.ok(errors.some((e) => /"zz" is not declared/.test(e)));
  assert.ok(errors.some((e) => /unit "km" differs from field "h" unit "m"/.test(e)));
});

const RANGE = { $ref: 'ai-extractor:range' };
const IRANGE = { $ref: 'ai-extractor:integer-range' };
const REF = { $ref: 'ai-extractor:reference' };
const ENUM = { enum: ['macro', 'micro'] };
const NUMS = { type: 'array', minItems: 1, items: { type: 'number' } };

test('bad field schemas are structural errors', () => {
  const errs = (f) => compileField({ id: 'x', name: 'x', ...f }).errors;
  assert.match(errs({ unit: 'dB (3-5 GHz)', schema: { type: 'number' } })[0], /single token/);
  assert.match(errs({ unit: 'm', schema: ENUM })[0], /does not apply to a enum/);
  assert.match(errs({ schema: { type: 'float' } })[0], /invalid schema/);
  assert.match(errs({ schema: { type: 'number', minimun: 0 } })[0], /invalid schema: strict mode: unknown keyword: "minimun"/);
  assert.match(errs({ schema: { $ref: 'ai-extractor:nope' } })[0], /can't resolve reference ai-extractor:nope/);
  assert.match(errs({ schema: { type: 'object', properties: { p: { type: 'number', unit: 'd B' } } } })[0], /keyword "unit" value is invalid/);
  assert.match(errs({ type: 'number' })[0], /unknown key "type"/);
  assert.match(errs({})[0], /"schema" must be a JSON Schema object/);
  assert.deepEqual(errs({ unit: 'cells/macro_cell', schema: { ...IRANGE, properties: { min: { minimum: 0 } } } }), []);
  assert.deepEqual(errs({ unit: 'deg', schema: NUMS }), []);
  const { errors } = buildReview(wordsDoc, { fields: [{ id: 'x', name: 'x', schema: { type: 'nope' } }], records: [] });
  assert.match(errors[0], /^fields\[0\] \(x\): invalid schema/);
});

test('values must match their field schema', () => {
  const { attrs } = review(
    [
      { id: 'str', value: '30 m', sources: [V('p1:4-5', '30 m')] },
      { id: 'int', value: 30.5, sources: [V('p1:4-5', '30 m')], note: 'x' },
      { id: 'max', value: 46, sources: [V('p1:8', '46')] },
      { id: 'en', value: 'pico', sources: [V('p1:13-15', '5 dB (macro)')] },
      { id: 'mul', value: 46, sources: [V('p1:8', '46')] },
      { id: 'obj', value: { power: 46, extra: 1 }, sources: [V('p1:8', '46')] },
    ],
    {
      int: { type: 'integer' },
      max: { type: 'number', maximum: 43 },
      en: ENUM,
      mul: NUMS,
      obj: { type: 'object', additionalProperties: false, required: ['power', 'nf'], properties: { power: { type: 'number' }, nf: { type: 'number' } } },
    },
  );
  assert.ok(attrs.every((a) => a.status === 'flagged'), attrs.map((a) => a.status).join());
  assert.equal(attrs[0].issues[0], 'value must be number (got "30 m") (type)');
  assert.equal(attrs[1].issues[0], 'value must be integer (got 30.5) (type)');
  assert.equal(attrs[2].issues[0], 'value must be <= 43 (maximum)');
  assert.match(attrs[3].issues[0], /must be equal to one of the allowed values: "macro", "micro" \(got "pico"\) \(enum\)/);
  assert.match(attrs[4].issues[0], /must be array/);
  assert.deepEqual(attrs[5].issues, [
    "value must have required property 'nf' (required)",
    'value must NOT have additional properties ("extra") (additionalProperties)',
  ]);
});

test('typed values are checked literally against the cited text', () => {
  const { attrs, errors } = review(
    [
      { id: 'en', value: 'macro', sources: [V('p1:13-15', '5 dB (macro)')] },
      { id: 'rng', value: { min: 5, max: 30 }, sources: [V(['p1:4', 'p1:13'], '30 5')] },
      { id: 'gt', value: { min: 30, max: null, minExclusive: true }, sources: [V('p1:4-5', '30 m')] },
      { id: 'cols', value: [46, 46, 46], sources: [V('p1:8-10', '46 46 46')] },
      { id: 'obj', value: { power: 46, nf: 5 }, sources: [V('p1:8', '46'), V('p1:13-14', '5 dB')] },
      { id: 'ref', value: { document: 'Deployment table' }, sources: [V('p1:0-1', 'Deployment table')] },
      { id: 'refx', value: { document: 'Deployment table', section: '9.9' }, sources: [V('p1:0-1', 'Deployment table')] },
      { id: 'bool', value: true, sources: [V('p1:13-15', '5 dB (macro)')] },
      { id: 'any', value: { a: [46], b: 'macro' }, sources: [V('p1:8-15', '46 46 46 Noise figure 5 dB (macro)')] },
      { id: 'loc', value: 46, sources: [V('p1:8', '46')] },
    ],
    {
      en: ENUM,
      rng: IRANGE,
      gt: RANGE,
      cols: NUMS,
      obj: { type: 'object', properties: { power: { type: 'number', unit: 'dBm' }, nf: { type: 'number', unit: 'dB' } } },
      ref: REF,
      refx: REF,
      bool: { type: 'boolean' },
      any: { oneOf: [{ type: 'object' }, { type: 'string' }] },
      loc: { $defs: { dbm: { type: 'number' } }, $ref: '#/$defs/dbm' },
    },
    { rng: 'dB', gt: 'm' },
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(
    attrs.map((a) => a.status),
    ['literal', 'literal', 'literal', 'literal', 'literal', 'literal', 'flagged', 'flagged', 'literal', 'literal'],
  );
  assert.match(attrs[6].issues[0], /does not appear/); // section 9.9 is not in the text
});

test('range checks', () => {
  const { attrs } = review(
    [
      { id: 'a', value: { min: 30, max: 5 }, sources: [V('p1:4-5', '30 m')], note: 'x' },
      { id: 'b', value: { min: 0.5, max: 3 }, sources: [V('p1:4-5', '30 m')], note: 'x' },
      { id: 'c', value: { min: null, max: null }, sources: [V('p1:4-5', '30 m')], note: 'x' },
      { id: 'd', value: { min: -1, max: 3 }, sources: [V('p1:4-5', '30 m')], note: 'x' },
      { id: 'e', value: [{ min: 2, max: 1 }], sources: [V('p1:4-5', '30 m')], note: 'x' },
    ],
    { a: RANGE, b: IRANGE, c: RANGE, d: { ...RANGE, properties: { min: { minimum: 0 } } }, e: { type: 'array', items: RANGE } },
  );
  assert.deepEqual(attrs[0].issues, ['value: min 30 > max 5']);
  assert.match(attrs[1].issues[0], /value\.min must be integer/);
  assert.match(attrs[2].issues[0], /must match a schema in anyOf: Interval .* at least one of min\/max must be a number.*\(anyOf\)$/);
  assert.equal(attrs[2].issues.length, 1);
  assert.deepEqual(attrs[3].issues, ['value.min must be >= 0 (minimum)']);
  assert.deepEqual(attrs[4].issues, ['value[0]: min 2 > max 1']);
});

test('not_applicable: null value, needs a note or a cited cell', () => {
  const { attrs, summary } = review([
    { id: 'a', status: 'not_applicable', sources: [V('p1:13-15', '5 dB (macro)')] },
    { id: 'b', status: 'not_applicable', note: 'omni antenna has no downtilt' },
    { id: 'c', status: 'not_applicable' },
    { id: 'd', status: 'not_applicable', value: 3, note: 'x' },
    { id: 'e', status: 'not_found' },
  ]);
  assert.deepEqual(attrs.map((x) => x.status), ['not_applicable', 'not_applicable', 'flagged', 'flagged', 'flagged']);
  assert.equal(summary.not_applicable, 2);
});

test('formatValue / describeType read the schema', () => {
  const F = (schema, unit) => ({ schema, ...(unit ? { unit } : {}) });
  assert.equal(formatValue(F({ type: 'number' }, 'dBm'), 46), '46 dBm');
  assert.equal(formatValue(F({ type: 'number' }, '%'), 50), '50%');
  assert.equal(formatValue(F(NUMS, 'deg'), [-45, 45]), '-45°, 45°');
  assert.equal(formatValue(F(NUMS, 'dBm'), [43, 46]), '43, 46 dBm');
  assert.equal(formatValue(F(RANGE, 'km'), { min: 0.5, max: 5 }), '0.5–5 km');
  assert.equal(formatValue(F(RANGE, 'km'), { min: 3, max: null, minExclusive: true }), '> 3 km');
  assert.equal(formatValue(F(RANGE), { min: null, max: 1, maxExclusive: true }), '< 1');
  assert.equal(formatValue(F(REF), { publisher: '3GPP', document: 'TS 36.104', version: '11.2.0', section: '6.6.2' }), '3GPP TS 36.104 v11.2.0 § 6.6.2');
  assert.equal(formatValue(F({ type: 'object', properties: { ka: { type: 'number' }, p: { type: 'number', unit: 'dBm' } } }), { ka: 0.7, p: 3 }), 'ka = 0.7, p = 3 dBm');
  assert.equal(formatValue(F({ type: 'boolean' }), false), 'no');
  assert.equal(formatValue(F({ oneOf: [{ type: 'object' }] }), { a: 1 }), '{"a":1}');

  assert.equal(describeType(F({ type: 'number', minimum: 0 }, 'm')), 'number ≥ 0 [m]');
  assert.equal(describeType(F({ ...IRANGE, properties: { min: { minimum: 0 } } }, 'km')), 'range⟨integer⟩ [km]');
  assert.equal(describeType(F({ enum: ['linear', 'circular'] })), 'enum: linear | circular');
  assert.equal(describeType(F({ type: 'array', items: { type: 'number', minimum: -90, maximum: 90 } }, 'deg')), 'list of number ≥ -90, ≤ 90 [deg]');
  assert.equal(describeType(F(REF)), 'reference');
});

test('export: typed JSON values, flattened CSV and a JSON Schema that validates the JSON', () => {
  const { review: rv } = review(
    [
      { id: 'h', name: 'Height', value: 30, unit: 'm', sources: [V('p1:4-5', '30 m')] },
      { id: 'rng', value: { min: 5, max: 30 }, sources: [V(['p1:4', 'p1:13'], '30 5')] },
      { id: 'bad', value: 47, sources: [V('p1:8', '46')] },
      { id: 'na', status: 'not_applicable', note: 'n/a here' },
      { id: 'obj', value: { p: 46 }, sources: [V('p1:8', '46')] },
      { id: 'loc', value: 46, sources: [V('p1:8', '46')] },
    ],
    {
      rng: { ...RANGE, properties: { min: { minimum: 0 } } },
      obj: { type: 'object', required: ['p'], properties: { p: { type: 'number', unit: 'dBm' } } },
      loc: { $defs: { dbm: { type: 'number' } }, $ref: '#/$defs/dbm' },
    },
    { rng: 'dB' },
  );
  const data = exportData(rv);
  assert.deepEqual(data.records[0].values, { h: 30, rng: { min: 5, max: 30 }, bad: null, na: null, obj: { p: 46 }, loc: 46 });
  assert.deepEqual(data.records[0].status, { h: 'literal', rng: 'literal', bad: 'flagged', na: 'not_applicable', obj: 'literal', loc: 'literal' });
  const [head, row] = exportCsv(rv).trim().split('\n');
  assert.equal(head, 'record,group,label,h [m],rng.min [dB],rng.max [dB],rng.minExclusive,rng.maxExclusive,bad,na,obj.p [dBm],loc');
  assert.equal(row, 'r,,R,30,5,30,false,false,,,46,46');

  const schema = exportSchema(rv);
  const ajv = createAjv();
  const validate = ajv.compile(schema);
  assert.ok(validate(JSON.parse(JSON.stringify(data))), JSON.stringify(validate.errors));
  assert.deepEqual(schema.$defs.range.anyOf.length, 2); // ai-extractor:range inlined
  assert.equal(schema.properties.records.items.properties.values.properties.rng.anyOf[0].$ref, '#/$defs/range');
  assert.equal(schema.$defs.field_loc.$ref, '#/$defs/field_loc/$defs/dbm'); // local refs re-rooted
  data.records[0].values.rng = { min: -1, max: 3 };
  assert.equal(validate(data), false);
  data.records[0].values.rng = { min: 5, max: 30 };
  data.records[0].values.h = '30 m';
  assert.equal(validate(data), false);
});

test('parseValue reads a value typed by a reviewer, guided by the field schema', () => {
  const f = (schema, unit) => ({ schema, unit });
  assert.deepEqual(parseValue(f({ type: 'number' }, 'dBm'), ' 46 dBm '), { value: 46 });
  assert.deepEqual(parseValue(f({ type: 'number' }), '−3.5'), { value: -3.5 });
  assert.ok(parseValue(f({ type: 'number' }), '1,000').error, 'no decimal comma guessing');
  assert.ok(parseValue(f({ type: 'integer' }), '2.5').error);
  assert.deepEqual(parseValue(f({ $ref: 'ai-extractor:range' }, 'km'), '0.5–5 km'), { value: { min: 0.5, max: 5 } });
  assert.deepEqual(parseValue(f({ $ref: 'ai-extractor:range' }), '> 3'), { value: { min: 3, max: null, minExclusive: true } });
  assert.deepEqual(parseValue(f({ $ref: 'ai-extractor:range' }), '≤ 5'), { value: { min: null, max: 5 } });
  assert.deepEqual(parseValue(f({ enum: ['small_cell', 'macro'] }), 'Small cell'), { value: 'small_cell' });
  assert.ok(parseValue(f({ enum: ['small_cell', 'macro'] }), 'micro').error);
  assert.deepEqual(parseValue(f({ type: 'array', items: { type: 'number' } }, 'deg'), '-45°, 45°'), { value: [-45, 45] });
  assert.deepEqual(parseValue(f({ type: 'boolean' }), 'No'), { value: false });
  assert.deepEqual(parseValue(f({ type: 'string' }), 'Single sector'), { value: 'Single sector' });
  assert.deepEqual(parseValue(f({ type: 'object', properties: { ka: { type: 'number' } } }), '{"ka": 0.7}'), { value: { ka: 0.7 } });
  assert.ok(parseValue(f({ type: 'object', properties: { ka: { type: 'number' } } }), 'ka 0.7').error, 'objects are typed as JSON');
});

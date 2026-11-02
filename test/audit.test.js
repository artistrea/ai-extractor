import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fixturePdf } from './fixtures/make-pdf.js';
import { prepare, startServer, buildReview, validateExtraction, applyAudit, canonicalJson, AUDIT_FILE } from '../src/index.js';

let tmp;
let root;
let wordsDoc;
let server;
let base;
let roServer;
let roBase;

const extraction = (value = 30, extra = {}) => ({
  title: 'Demo',
  fields: [
    { id: 'a', name: 'Height', unit: 'm', schema: { type: 'number', minimum: 0 } },
    { id: 'b', name: 'Power', schema: { type: 'number' } },
  ],
  records: [
    {
      id: 'r',
      label: 'R',
      attributes: [
        { id: 'a', value, sources: [{ words: 'p1:4-5', quote: '30 m' }], ...extra },
        { id: 'b', value: 46, sources: [{ words: 'p1:8', quote: '46' }] },
      ],
    },
  ],
});
const writeExtraction = (data) => fs.writeFile(path.join(root, 'demo', 'extraction.json'), JSON.stringify(data));
const attrOf = (review, id) => review.records[0].attributes.find((a) => a.id === id);

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-extractor-audit-'));
  root = path.join(tmp, 'extractions');
  const pdf = path.join(tmp, 'f.pdf');
  await fs.writeFile(pdf, fixturePdf());
  await prepare({ source: pdf, slug: 'demo', root });
  wordsDoc = JSON.parse(await fs.readFile(path.join(root, 'demo', 'words.json'), 'utf8'));
  await writeExtraction(extraction());
  ({ server, url: base } = await startServer({ root, port: 0, reviewer: 'Tester' }));
  ({ server: roServer, url: roBase } = await startServer({ root, port: 0, readOnly: true }));
});

after(async () => {
  server?.close();
  roServer?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const post = (body, { url = base, headers = {} } = {}) =>
  fetch(new URL('/api/reviews/demo/events', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const current = async () => (await validateExtraction({ slug: 'demo', root, write: false })).review;
const verdict = (attr, v, extra = {}) => ({ type: 'verdict', target: { record: 'r', attribute: attr.id }, fingerprint: attr.fingerprint, verdict: v, ...extra });

// ------------------------------------------------------------------ fingerprints

test('canonical JSON ignores key order', () => {
  assert.equal(canonicalJson({ b: 1, a: [{ y: 2, x: 1 }] }), canonicalJson({ a: [{ x: 1, y: 2 }], b: 1 }));
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: '1' }));
});

test('fingerprint changes with the attribute, its field or its record, not with other attributes', () => {
  const fp = (data) => {
    const { review } = buildReview(wordsDoc, data);
    return { a: attrOf(review, 'a').fingerprint, b: attrOf(review, 'b').fingerprint };
  };
  const base = fp(extraction());
  assert.match(base.a, /^[0-9a-f]{64}$/);
  assert.deepEqual(fp(extraction()), base, 'deterministic');

  const changedValue = fp(extraction(31));
  assert.notEqual(changedValue.a, base.a);
  assert.equal(changedValue.b, base.b, 'other attributes keep their verdicts');

  assert.notEqual(fp(extraction(30, { note: 'picked the first column' })).a, base.a);
  const quote = extraction();
  quote.records[0].attributes[0].sources[0].quote = '30  m';
  assert.notEqual(fp(quote).a, base.a, 'any edit to the sources counts');

  const unit = extraction();
  unit.fields[0].unit = 'km';
  assert.notEqual(fp(unit).a, base.a);
  assert.equal(fp(unit).b, base.b);

  const label = extraction();
  label.records[0].label = 'Other scenario';
  assert.notEqual(fp(label).a, base.a);

  const reordered = extraction();
  reordered.records[0].attributes[0] = { sources: [{ quote: '30 m', words: 'p1:4-5' }], value: 30, id: 'a' };
  assert.equal(fp(reordered).a, base.a, 'key order is irrelevant');
});

// ------------------------------------------------------------------ folding

test('the latest verdict on the current fingerprint decides; older fingerprints make it outdated', () => {
  const { review } = buildReview(wordsDoc, extraction());
  const a = attrOf(review, 'a');
  const ev = (verdict, fingerprint = a.fingerprint, attribute = 'a') => ({ type: 'verdict', target: { record: 'r', attribute }, fingerprint, verdict, by: 'X', at: 't' });

  assert.equal(attrOf(applyAudit(review, []), 'a').review.state, 'unreviewed');
  assert.equal(attrOf(applyAudit(review, [ev('correct')]), 'a').review.state, 'confirmed');
  assert.equal(attrOf(applyAudit(review, [ev('correct'), ev('incorrect')]), 'a').review.state, 'rejected');
  assert.equal(attrOf(applyAudit(review, [ev('correct'), ev('cleared')]), 'a').review.state, 'unreviewed');
  assert.equal(attrOf(applyAudit(review, [ev('correct', 'old')]), 'a').review.state, 'outdated');
  assert.equal(attrOf(applyAudit(review, [ev('correct', 'old'), ev('correct')]), 'a').review.state, 'confirmed');

  applyAudit(review, [ev('correct'), ev('correct', a.fingerprint, 'gone'), { type: 'from-the-future' }]);
  assert.deepEqual(review.summary.review, { unreviewed: 1, outdated: 0, rejected: 0, confirmed: 1 });
  assert.deepEqual(review.audit, { events: 3, orphaned: 1, unknown: 1 });
});

// ------------------------------------------------------------------ server (human actions)

test('reports who is reviewing', async () => {
  assert.deepEqual(await (await fetch(new URL('/api/session', base))).json(), { reviewer: 'Tester', readOnly: false });
  assert.equal((await (await fetch(new URL('/api/session', roBase))).json()).readOnly, true);
});

test('a verdict is appended to the log, and an edit by the agent invalidates it', async () => {
  await writeExtraction(extraction());
  let a = attrOf(await current(), 'a');
  const res = await post(verdict(a, 'incorrect', { comment: '  wrong column ' }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.event.by, 'Tester', 'the server stamps the reviewer');
  assert.equal(body.event.comment, 'wrong column');
  assert.equal(body.states.find((x) => x.attribute === 'a').review.state, 'rejected');
  assert.equal(body.summary.review.rejected, 1);

  const lines = (await fs.readFile(path.join(root, 'demo', AUDIT_FILE), 'utf8')).trim().split('\n');
  assert.equal(JSON.parse(lines.at(-1)).verdict, 'incorrect');

  // The agent fixes the value: the verdict no longer applies.
  await writeExtraction(extraction(30, { note: 'checked the column header again' }));
  let review = await current();
  assert.equal(attrOf(review, 'a').review.state, 'outdated');

  // A stale page can't confirm the new version.
  assert.equal((await post(verdict(a, 'correct'))).status, 409);

  a = attrOf(review, 'a');
  assert.equal((await post(verdict(a, 'correct'))).status, 200);
  review = await current();
  assert.equal(attrOf(review, 'a').review.state, 'confirmed');
  assert.equal(attrOf(review, 'a').review.history.length, 2);
});

test('refuses bad, cross-origin and read-only writes', async () => {
  const a = attrOf(await current(), 'a');
  assert.equal((await post({ ...verdict(a, 'maybe') })).status, 400);
  assert.equal((await post({ type: 'nope' })).status, 400);
  assert.equal((await post({ ...verdict(a, 'correct'), target: { record: 'r', attribute: 'zz' } })).status, 404);
  assert.equal((await post('{oops')).status, 400);
  assert.equal((await post(verdict(a, 'correct'), { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await post(verdict(a, 'correct'), { headers: { origin: 'http://evil.example' } })).status, 403);
  assert.equal((await post(verdict(a, 'correct'), { headers: { host: 'evil.example:4317', origin: 'http://evil.example:4317' } })).status, 403);
  assert.equal((await post(verdict(a, 'correct'), { url: roBase })).status, 403);
  const put = await fetch(new URL('/api/reviews/demo', base), { method: 'PUT' });
  assert.equal(put.status, 405);
});

test('a corrupt log line is reported by validate', async () => {
  const file = path.join(root, 'demo', AUDIT_FILE);
  const before = await fs.readFile(file, 'utf8');
  await fs.appendFile(file, 'not json\n');
  const { errors } = await validateExtraction({ slug: 'demo', root, write: false });
  assert.ok(errors.some((e) => e.includes(AUDIT_FILE)));
  await fs.writeFile(file, before);
});

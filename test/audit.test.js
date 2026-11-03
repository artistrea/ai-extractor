// Human review: claim verdicts ("the value is right"), use verdicts ("it applies to this record"),
// fingerprints, folding, and the viewer server's event endpoint.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fixturePdf } from './fixtures/make-pdf.js';
import { prepare, startServer, buildReview, validateExtraction, applyAudit, canonicalJson, combineStates, AUDIT_FILE } from '../src/index.js';

let tmp;
let root;
let wordsDoc;
let server;
let base;
let roServer;
let roBase;

// Fixture page 1 words: 0 Deployment 1 table 2 Antenna 3 height 4 30 5 m 6 Output 7 power 8 46 9 46 10 46 …
// Records r1 and r2 share the height claim; each has its own power cell.
const extraction = (patch) => {
  const d = {
    title: 'Demo',
    fields: [
      { id: 'a', name: 'Height', unit: 'm', schema: { type: 'number', minimum: 0 } },
      { id: 'b', name: 'Power', schema: { type: 'number' } },
    ],
    contexts: [
      { id: 'row.h', kind: 'row', words: 'p1:2-3', quote: 'Antenna height' },
      { id: 'row.p', kind: 'row', words: 'p1:6-7', quote: 'Output power' },
    ],
    claims: [
      { id: 'h', field: 'a', value: 30, sources: [{ words: 'p1:4-5', quote: '30 m' }, { context: 'row.h' }] },
      { id: 'p1', field: 'b', value: 46, sources: [{ words: 'p1:8', quote: '46' }, { context: 'row.p' }] },
      { id: 'p2', field: 'b', value: 46, sources: [{ words: 'p1:9', quote: '46' }, { context: 'row.p' }] },
    ],
    records: [
      { id: 'r1', label: 'R1', values: { a: 'h', b: 'p1' } },
      { id: 'r2', label: 'R2', values: { a: 'h', b: 'p2' } },
    ],
  };
  patch?.(d);
  return d;
};
const writeExtraction = (data) => fs.writeFile(path.join(root, 'demo', 'extraction.json'), JSON.stringify(data));
const attrOf = (review, record, id) => review.records.find((r) => r.id === record).attributes.find((a) => a.id === id);
const claimOf = (review, id) => review.claims.find((c) => c.id === id);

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
const onClaim = (review, id, v, extra = {}) => ({ type: 'verdict', target: { claim: id }, fingerprint: claimOf(review, id).fingerprint, verdict: v, ...extra });
const onUse = (review, record, field, v, extra = {}) => ({
  type: 'verdict',
  target: { use: { record, field } },
  fingerprint: attrOf(review, record, field).fingerprints.use,
  verdict: v,
  ...extra,
});

// ------------------------------------------------------------------ fingerprints

test('canonical JSON ignores key order', () => {
  assert.equal(canonicalJson({ b: 1, a: [{ y: 2, x: 1 }] }), canonicalJson({ a: [{ x: 1, y: 2 }], b: 1 }));
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: '1' }));
});

test('claim fingerprints follow what was read; use fingerprints follow which record takes which cell', () => {
  const fps = (patch) => {
    const { review, errors } = buildReview(wordsDoc, extraction(patch));
    assert.deepEqual(errors, []);
    const out = { claims: Object.fromEntries(review.claims.map((c) => [c.id, c.fingerprint])) };
    for (const r of review.records) for (const a of r.attributes) out[`${r.id}.${a.id}`] = a.fingerprints.use;
    return out;
  };
  const base = fps();
  assert.match(base.claims.h, /^[0-9a-f]{64}$/);
  assert.deepEqual(fps(), base, 'deterministic');
  {
    const { review } = buildReview(wordsDoc, extraction());
    assert.equal(attrOf(review, 'r1', 'a').fingerprints.claim, attrOf(review, 'r2', 'a').fingerprints.claim, 'one claim, one fingerprint');
  }

  // Fixing how a value was read reopens the claim, not the records that use it.
  const note = fps((d) => void (d.claims[0].note = 'checked the header'));
  assert.notEqual(note.claims.h, base.claims.h);
  assert.equal(note['r1.a'], base['r1.a']);
  assert.equal(note['r2.a'], base['r2.a']);
  assert.equal(note.claims.p1, base.claims.p1, 'other claims keep their verdicts');

  // A field's declaration is part of what was read; the use only names the field.
  const unit = fps((d) => void (d.fields[0].unit = 'km'));
  assert.notEqual(unit.claims.h, base.claims.h);
  assert.equal(unit['r1.a'], base['r1.a']);

  // Pointing a record at another cell reopens that use only.
  const repoint = fps((d) => void (d.records[1].values.b = 'p1'));
  assert.notEqual(repoint['r2.b'], base['r2.b']);
  assert.equal(repoint['r1.b'], base['r1.b']);
  assert.equal(repoint.claims.p1, base.claims.p1);

  // A new record using a confirmed claim adds a use; nothing else changes.
  const added = fps((d) => d.records.push({ id: 'r3', label: 'R3', values: { a: 'h', b: 'p1' } }));
  assert.equal(added.claims.h, base.claims.h);
  assert.equal(added['r1.a'], base['r1.a']);
  assert.ok(added['r3.a']);

  // The record's identity is part of each use.
  const label = fps((d) => void (d.records[0].label = 'Other scenario'));
  assert.notEqual(label['r1.a'], base['r1.a']);
  assert.equal(label['r2.a'], base['r2.a']);
  assert.equal(label.claims.h, base.claims.h);

  // A cited context's text belongs to the claim; its position also to the use.
  const ctxLabel = fps((d) => void (d.contexts[0].label = 'row header'));
  assert.notEqual(ctxLabel.claims.h, base.claims.h);
  assert.equal(ctxLabel['r1.a'], base['r1.a']);
  const ctxMoved = fps((d) => Object.assign(d.contexts[0], { words: 'p1:2', quote: 'Antenna' }));
  assert.notEqual(ctxMoved.claims.h, base.claims.h);
  assert.notEqual(ctxMoved['r1.a'], base['r1.a']);

  // Renaming a claim keeps both fingerprints (verdicts are matched by fingerprint).
  const renamed = fps((d) => {
    d.claims[0].id = 'height';
    d.records.forEach((r) => (r.values.a = 'height'));
  });
  assert.equal(renamed.claims.height, base.claims.h);
  assert.equal(renamed['r1.a'], base['r1.a']);

  const reordered = fps((d) => (d.claims[0] = { sources: d.claims[0].sources, value: 30, field: 'a', id: 'h' }));
  assert.deepEqual(reordered, base, 'key order is irrelevant');
});

test('divergent readings of the same words: which reading a record takes is part of its use', () => {
  const both = (patch) =>
    extraction((d) => {
      d.claims[0].note = 'reading 1';
      d.claims.push({ id: 'h-alt', field: 'a', value: 50, note: 'reading 2', sources: [{ words: 'p1:4-5', quote: '30 m' }, { context: 'row.h' }] });
      patch?.(d);
    });
  const use = (d) => attrOf(buildReview(wordsDoc, d).review, 'r2', 'a').fingerprints.use;
  assert.notEqual(use(both((d) => void (d.records[1].values.a = 'h-alt'))), use(both()));
});

// ------------------------------------------------------------------ folding

test('claim and use states fold independently; an attribute shows the worse of the two', () => {
  const { review } = buildReview(wordsDoc, extraction());
  const ev = (e) => ({ ...e, by: 'X', at: 't' });
  const c = (v, fp) => ev({ ...onClaim(review, 'h', v), ...(fp ? { fingerprint: fp } : {}) });
  const u = (record, v, fp) => ev({ ...onUse(review, record, 'a', v), ...(fp ? { fingerprint: fp } : {}) });
  const fold = (events) => applyAudit(structuredClone(review), events);

  let r = fold([]);
  assert.equal(attrOf(r, 'r1', 'a').review.state, 'unreviewed');
  assert.equal(claimOf(r, 'h').review.state, 'unreviewed');

  r = fold([c('correct')]);
  assert.equal(claimOf(r, 'h').review.state, 'confirmed');
  assert.equal(attrOf(r, 'r1', 'a').review.claim.state, 'confirmed', 'shared: confirmed for every record');
  assert.equal(attrOf(r, 'r2', 'a').review.claim.state, 'confirmed');
  assert.equal(attrOf(r, 'r1', 'a').review.state, 'unreviewed', 'the use still needs review');

  r = fold([c('correct'), u('r1', 'correct')]);
  assert.equal(attrOf(r, 'r1', 'a').review.state, 'confirmed');
  assert.equal(attrOf(r, 'r2', 'a').review.state, 'unreviewed');

  r = fold([c('correct'), u('r1', 'correct'), u('r2', 'incorrect')]);
  assert.equal(attrOf(r, 'r2', 'a').review.state, 'rejected', 'right value, wrong record');
  assert.equal(attrOf(r, 'r1', 'a').review.state, 'confirmed');

  r = fold([c('correct'), u('r1', 'correct'), c('incorrect')]);
  assert.equal(attrOf(r, 'r1', 'a').review.state, 'rejected', 'latest verdict on the claim wins');
  r = fold([c('correct'), c('cleared'), u('r1', 'correct')]);
  assert.equal(attrOf(r, 'r1', 'a').review.state, 'unreviewed');

  r = fold([c('correct', 'old'), u('r1', 'correct')]);
  assert.equal(claimOf(r, 'h').review.state, 'outdated');
  assert.equal(attrOf(r, 'r1', 'a').review.state, 'outdated');

  // Verdicts follow the fingerprint, not the target id: an event on a renamed claim still counts.
  r = fold([{ ...c('correct'), target: { claim: 'old-name' } }]);
  assert.equal(claimOf(r, 'h').review.state, 'confirmed');

  r = fold([c('correct'), u('r1', 'correct'), u('r2', 'correct'), { type: 'from-the-future' }, { ...c('correct'), fingerprint: 'gone', target: { claim: 'gone' } }]);
  assert.deepEqual(r.summary.review.claims, { unreviewed: 2, outdated: 0, rejected: 0, confirmed: 1 });
  assert.deepEqual(r.summary.review.uses, { unreviewed: 2, outdated: 0, rejected: 0, confirmed: 2 });
  assert.equal(r.summary.review.confirmed, 2);
  assert.deepEqual(r.audit, { events: 5, orphaned: 1, unknown: 1 });

  assert.equal(combineStates('confirmed', 'unreviewed'), 'unreviewed');
  assert.equal(combineStates('outdated', 'rejected'), 'rejected');
  assert.equal(combineStates('outdated', 'unreviewed'), 'outdated');
});

test('verdicts from before shared claims show as history on the use, without counting', () => {
  const { review } = buildReview(wordsDoc, extraction());
  const old = { type: 'verdict', target: { record: 'r1', attribute: 'a' }, fingerprint: 'v1-fp', verdict: 'correct', by: 'X', at: 't' };
  applyAudit(review, [old]);
  const a = attrOf(review, 'r1', 'a');
  assert.equal(a.review.state, 'unreviewed');
  assert.equal(a.review.use.state, 'unreviewed');
  assert.deepEqual(a.review.use.history, [{ verdict: 'correct', by: 'X', at: 't', comment: null, current: false, legacy: true }]);
  assert.equal(review.audit.orphaned, 0);
});

// ------------------------------------------------------------------ server (human actions)

test('reports who is reviewing', async () => {
  assert.deepEqual(await (await fetch(new URL('/api/session', base))).json(), { reviewer: 'Tester', readOnly: false });
  assert.equal((await (await fetch(new URL('/api/session', roBase))).json()).readOnly, true);
});

test('"correct" in the record view = a batch (claim + use); fixing the value reopens the claim only', async () => {
  await writeExtraction(extraction());
  let review = await current();
  const res = await post({ events: [onClaim(review, 'h', 'correct'), onUse(review, 'r1', 'a', 'correct')] });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.events.length, 2);
  assert.ok(body.events.every((e) => e.by === 'Tester'), 'the server stamps the reviewer');
  assert.equal(body.states.find((x) => x.record === 'r1' && x.attribute === 'a').review.state, 'confirmed');
  assert.equal(body.states.find((x) => x.record === 'r2' && x.attribute === 'a').review.claim.state, 'confirmed');
  assert.equal(body.claims.find((c) => c.id === 'h').review.state, 'confirmed');
  assert.equal(body.summary.review.confirmed, 1);

  const lines = (await fs.readFile(path.join(root, 'demo', AUDIT_FILE), 'utf8')).trim().split('\n');
  assert.deepEqual(lines.slice(-2).map((l) => JSON.parse(l).target), [{ claim: 'h' }, { use: { record: 'r1', field: 'a' } }]);

  // A reviewer rejects the use in r2 with a comment.
  assert.equal((await post(onUse(review, 'r2', 'a', 'incorrect', { comment: '  other column ' }))).status, 200);
  review = await current();
  assert.equal(attrOf(review, 'r2', 'a').review.use.latest.comment, 'other column');
  assert.equal(attrOf(review, 'r2', 'a').review.state, 'rejected');

  // The agent fixes how the value is read: the claim needs review again, r1's use stays confirmed.
  const stale = review;
  await writeExtraction(extraction((d) => void (d.claims[0].note = 'checked the header again')));
  review = await current();
  assert.equal(claimOf(review, 'h').review.state, 'outdated');
  assert.equal(attrOf(review, 'r1', 'a').review.use.state, 'confirmed');
  assert.equal(attrOf(review, 'r1', 'a').review.state, 'outdated');
  // …and says exactly what changed since the verdict.
  assert.deepEqual(claimOf(review, 'h').review.changes, [{ what: 'note', label: 'Note / logic', before: null, after: 'checked the header again' }]);
  assert.deepEqual(attrOf(review, 'r1', 'a').review.claim.changes, claimOf(review, 'h').review.changes);
  assert.ok(!('snapshot' in JSON.parse(JSON.stringify(claimOf(review, 'h')))), 'snapshots are not serialized');

  // A stale page can't confirm the new version.
  assert.equal((await post(onClaim(stale, 'h', 'correct'))).status, 409);
  assert.equal((await post(onClaim(review, 'h', 'correct'))).status, 200);
  review = await current();
  assert.equal(attrOf(review, 'r1', 'a').review.state, 'confirmed');
  assert.equal(claimOf(review, 'h').review.history.length, 2);
});

test('"value incorrect" can carry the correct value: typed, checked against the field, withdrawn, dropped when the claim changes', async () => {
  await writeExtraction(extraction());
  let review = await current();
  const fix = (r, id, set) => ({ type: 'correction', target: { claim: id }, fingerprint: claimOf(r, id).fingerprint, set });

  const res = await post({ events: [onClaim(review, 'h', 'incorrect', { comment: 'wrong row' }), fix(review, 'h', { value: 25 })] });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.claims.find((c) => c.id === 'h').review.correction, { set: { value: 25 }, by: 'Tester', at: body.events[1].at });
  review = await current();
  assert.deepEqual(attrOf(review, 'r2', 'a').review.claim.correction.set, { value: 25 }, 'every record using the claim sees it');

  // The server validates the value with the field's schema (minimum 0), all-or-nothing with the verdict.
  const file = path.join(root, 'demo', AUDIT_FILE);
  const before = await fs.readFile(file, 'utf8');
  assert.equal((await post({ events: [onClaim(review, 'p1', 'incorrect'), fix(review, 'p1', { value: 'x' })] })).status, 400);
  assert.equal((await post(fix(review, 'h', { value: -1 }))).status, 400);
  assert.equal((await post(fix(review, 'h', { value: null }))).status, 400, 'null needs status not_applicable');
  assert.equal((await post(fix(review, 'h', { value: 1, note: 'x' }))).status, 400);
  assert.equal((await post({ type: 'correction', target: { use: { record: 'r1', field: 'a' } }, fingerprint: attrOf(review, 'r1', 'a').fingerprints.use, set: { value: 1 } })).status, 400);
  assert.equal((await post({ ...fix(review, 'h', { value: 1 }), fingerprint: 'stale' })).status, 409);
  assert.equal(await fs.readFile(file, 'utf8'), before, 'nothing written');

  assert.equal((await post(fix(review, 'h', { value: null, status: 'not_applicable' }))).status, 200);
  review = await current();
  assert.deepEqual(claimOf(review, 'h').review.correction.set, { value: null, status: 'not_applicable' }, 'the latest correction wins');

  // Undo = verdict cleared + correction withdrawn.
  assert.equal((await post({ events: [onClaim(review, 'h', 'cleared'), fix(review, 'h', null)] })).status, 200);
  review = await current();
  assert.equal(claimOf(review, 'h').review.correction, null);

  // A correction on a claim the agent then rewrites no longer applies.
  assert.equal((await post({ events: [onClaim(review, 'h', 'incorrect'), fix(review, 'h', { value: 25 })] })).status, 200);
  await writeExtraction(extraction((d) => void (d.claims[0].note = 'reread')));
  review = await current();
  assert.equal(claimOf(review, 'h').review.state, 'outdated');
  assert.equal(claimOf(review, 'h').review.correction, null);
  assert.equal(review.audit.orphaned, 0, 'old corrections are history, not orphans');
  await writeExtraction(extraction());
});

test('a changed claim or use lists what changed since it was reviewed', async () => {
  await writeExtraction(extraction());
  let review = await current();
  assert.equal((await post({ events: [onClaim(review, 'p2', 'correct'), onUse(review, 'r2', 'b', 'correct')] })).status, 200);
  const line = JSON.parse((await fs.readFile(path.join(root, 'demo', AUDIT_FILE), 'utf8')).trim().split('\n').at(-1));
  assert.deepEqual(line.reviewed.basis.location.valueWords, ['p1:9'], 'the server stores what was judged');

  await writeExtraction(
    extraction((d) => {
      Object.assign(d.claims[2], { value: 47, note: 'rounded up', sources: [{ words: 'p1:10', quote: '46' }, { context: 'row.p' }] });
      d.fields[1].unit = 'dBm';
    }),
  );
  review = await current();
  const byWhat = (list) => Object.fromEntries(list.map((c) => [c.what, c]));
  const claim = byWhat(claimOf(review, 'p2').review.changes);
  assert.deepEqual(Object.keys(claim).sort(), ['citations', 'note', 'status', 'unit', 'value']);
  assert.deepEqual([claim.value.before, claim.value.after], ['46', '47 dBm']);
  assert.deepEqual([claim.status.before, claim.status.after], ['literal', 'interpreted']);
  assert.deepEqual(claim.citations, { what: 'citations', label: 'Citations', removed: ['value: p1:9 “46”'], added: ['value: p1:10 “46”'] });
  const use = byWhat(attrOf(review, 'r2', 'b').review.use.changes);
  assert.deepEqual([use['value-words'].before, use['value-words'].after], ['p1:9', 'p1:10']);

  // Verdicts recorded before snapshots existed: outdated, without details.
  const fp = claimOf(review, 'h').fingerprint;
  const { review: r } = buildReview(wordsDoc, extraction());
  applyAudit(r, [{ type: 'verdict', target: { claim: 'h' }, fingerprint: 'old-' + fp, verdict: 'correct' }]);
  assert.equal(claimOf(r, 'h').review.state, 'outdated');
  assert.equal(claimOf(r, 'h').review.changes, null);
});

test('refuses bad, cross-origin and read-only writes; a batch is all-or-nothing', async () => {
  const review = await current();
  const ok = onClaim(review, 'p1', 'correct');
  assert.equal((await post({ ...ok, verdict: 'maybe' })).status, 400);
  assert.equal((await post({ type: 'nope' })).status, 400);
  assert.equal((await post({ ...ok, target: { claim: 'zz' } })).status, 404);
  assert.equal((await post({ ...ok, target: { use: { record: 'r1', field: 'zz' } } })).status, 404);
  assert.equal((await post({ ...ok, target: { record: 'r1', attribute: 'b' } })).status, 400, 'old target format');
  assert.equal((await post({ events: [] })).status, 400);

  const file = path.join(root, 'demo', AUDIT_FILE);
  const before = await fs.readFile(file, 'utf8');
  assert.equal((await post({ events: [ok, { ...ok, fingerprint: 'stale' }] })).status, 409);
  assert.equal(await fs.readFile(file, 'utf8'), before, 'nothing written');

  assert.equal((await post('{oops')).status, 400);
  assert.equal((await post(ok, { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await post(ok, { headers: { origin: 'http://evil.example' } })).status, 403);
  assert.equal((await post(ok, { headers: { host: 'evil.example:4317', origin: 'http://evil.example:4317' } })).status, 403);
  assert.equal((await post(ok, { url: roBase })).status, 403);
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

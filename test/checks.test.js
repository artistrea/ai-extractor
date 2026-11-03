import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseExpr, analyzeExpr, evaluateExpr, renderExpr, ExprError, buildReview } from '../src/index.js';
import { fromAttributes } from './helpers/attributes.js';

// ------------------------------------------------------------------ expression language

const ev = (src, vars = {}, extra = {}) =>
  evaluateExpr(parseExpr(src), { value: (n) => vars[n], na: () => false, missing: () => false, ...extra });

test('expr: precedence and associativity', () => {
  assert.equal(ev('1 + 2 * 3'), 7);
  assert.equal(ev('(1 + 2) * 3'), 9);
  assert.equal(ev('10 - 4 - 3'), 3);
  assert.equal(ev('2 ^ 3 ^ 2'), 512);
  assert.equal(ev('-2 ^ 2'), -4);
  assert.equal(ev('2 ^ -1'), 0.5);
  assert.equal(ev('1.5e2 / .5'), 300);
  assert.equal(ev('1 < 2 and 2 < 3 or 1 > 2'), true);
  assert.equal(ev('not 1 > 2 and 3 > 2'), true);
  assert.equal(ev('a.min + b', { 'a.min': 1, b: 2 }), 3);
});

test('expr: functions and tolerance', () => {
  assert.ok(Math.abs(ev('db(50 / 100)') + 3.0103) < 1e-4);
  assert.equal(ev('lin(10)'), 10);
  assert.equal(ev('max(1, 5, 3) + min(2, 4)'), 7);
  assert.equal(ev('round(3.14159, 2)'), 3.14);
  assert.equal(ev('sqrt(16) + abs(-1) + log10(100)'), 7);
  assert.equal(evaluateExpr(parseExpr('59.4 == 59'), { tolerance: 0.5 }), true);
  assert.equal(evaluateExpr(parseExpr('59.6 == 59'), { tolerance: 0.5 }), false);
  assert.equal(evaluateExpr(parseExpr('59.6 != 59'), { tolerance: 0.5 }), true);
  assert.equal(ev('na(x)', {}, { na: (n) => n === 'x' }), true);
});

test('expr: syntax errors carry a position', () => {
  assert.throws(() => parseExpr('a +'), /Unexpected the end of the expression \(at character 4\)/);
  assert.throws(() => parseExpr('a == b == c'), /cannot be chained/);
  assert.throws(() => parseExpr('a $ b'), /Unexpected character "\$" \(at character 3\)/);
  assert.throws(() => parseExpr('(a + b'), /Expected "\)"/);
  assert.throws(() => parseExpr(''), ExprError);
  assert.throws(() => parseExpr('a b'), /Unexpected "b"/);
});

test('expr: static analysis', () => {
  const known = (n) => (n === 'a' || n === 'b' ? null : `unknown field "${n}"`);
  const an = (src) => analyzeExpr(parseExpr(src), known);
  assert.deepEqual(an('a == b + 1'), { type: 'boolean', errors: [], refs: ['a', 'b'], presence: [] });
  assert.deepEqual(an('a + 1').type, 'number');
  assert.match(an('a == zz').errors[0], /unknown field "zz"/);
  assert.match(an('foo(a) == 1').errors[0], /Unknown function "foo"/);
  assert.match(an('db(a, b) == 1').errors[0], /db\(\) takes 1 argument/);
  assert.match(an('(a > 1) + 1 == 2').errors[0], /Left side of "\+" must be a number, got a boolean/);
  assert.match(an('a and b').errors[0], /must be a boolean, got a number/);
  assert.match(an('na(a + 1)').errors[0], /takes exactly one field reference/);
  assert.deepEqual(an('na(b) and a > 1').presence, ['b']);
});

test('expr: render re-derives parentheses and substitutes values', () => {
  assert.equal(renderExpr(parseExpr('eirp == p + g - (l)')), 'eirp = p + g − l');
  assert.equal(renderExpr(parseExpr('a - (b - c)')), 'a − (b − c)');
  assert.equal(renderExpr(parseExpr('(a + b) * c')), '(a + b) × c');
  assert.equal(renderExpr(parseExpr('(2 ^ 3) ^ 2')), '(2 ^ 3) ^ 2');
  assert.equal(renderExpr(parseExpr('e == p + db(f / 100)'), (n) => ({ e: '56', p: '59', f: '50' })[n]), '56 = 59 + db(50 / 100)');
  assert.equal(renderExpr(parseExpr('na(x) or x > 1'), () => '7'), 'na(x) or 7 > 1');
});

// ------------------------------------------------------------------ checks in a review

// A tiny words.json: one line of words "46 16 3 59 56 50 n.a.", word i at x = 10*i.
const TOKENS = ['46', '16', '3', '59', '56', '50', 'n.a.', '61'];
const wordsDoc = {
  document: { title: 'T', sha256: 'x', numPages: 1 },
  pages: [
    {
      page: 1,
      view: [0, 0, 200, 100],
      rotate: 0,
      width: 200,
      height: 100,
      words: TOKENS.map((t, i) => ({ t, i, l: 0, r: [i * 10, 0, i * 10 + 8, 10] })),
    },
  ],
};
const W = Object.fromEntries(TOKENS.map((t, i) => [t, i]));
const val = (id, token, extra = {}) => ({ id, value: Number(token), sources: [{ words: `p1:${W[token]}`, quote: token }], ...extra });
const FIELDS = ['power', 'gain', 'loss', 'eirp', 'avg', 'activity', 'range'].map((id) => ({
  id,
  name: id,
  schema: id === 'range' ? { $ref: 'ai-extractor:range' } : { type: 'number' },
}));
const ATTRS = () => [
  val('power', '46'),
  val('gain', '16'),
  val('loss', '3'),
  val('eirp', '59'),
  val('avg', '56'),
  val('activity', '50'),
  { id: 'range', value: { min: 3, max: 16 }, sources: [{ words: ['p1:2', 'p1:1'], quote: '3 16' }] },
];
const build = (checks, attrs = ATTRS()) => buildReview(wordsDoc, fromAttributes({ fields: FIELDS, checks, records: [{ id: 'r', label: 'R', attributes: attrs }] }));

test('checks: pass, fail, tolerance, when, skipped; failures flag the values used', () => {
  const attrs = ATTRS();
  attrs[3] = val('eirp', '61'); // wrong cell: EIRP should be 59
  const { review, errors } = build(
    [
      { id: 'budget', name: 'EIRP budget', expr: 'eirp == power + gain - loss', note: 'link budget' },
      { id: 'avg', expr: 'avg == 59 + db(activity / 100)', tolerance: 0.5 },
      { id: 'avg_strict', expr: 'avg == 59 + db(activity / 100)' },
      { id: 'cond', expr: 'eirp == power + gain', when: 'na(loss)' },
      { id: 'bounds', expr: 'range.min <= range.max and range.max == gain' },
    ],
    attrs,
  );
  assert.deepEqual(errors, []);
  const [rec] = review.records;
  const by = Object.fromEntries(rec.checks.map((c) => [c.id, c]));
  assert.equal(by.budget.status, 'fail');
  assert.equal(by.budget.detail, '61 ≠ 46 + 16 − 3 = 59');
  assert.equal(by.budget.lhs, 61);
  assert.equal(by.avg.status, 'pass');
  assert.equal(by.avg.detail, '56 ≈ 59 + db(50 / 100) = 55.9897');
  assert.equal(by.avg_strict.status, 'fail');
  assert.equal(by.cond.status, 'skipped');
  assert.match(by.cond.reason, /condition "na\(loss\)" is false/);
  assert.equal(by.bounds.status, 'pass');

  const a = Object.fromEntries(rec.attributes.map((x) => [x.id, x]));
  for (const id of ['eirp', 'power', 'gain', 'loss']) {
    assert.equal(a[id].status, 'flagged', id);
    assert.match(a[id].issues.at(-1), /Check "EIRP budget" fails: 61 ≠ 46 \+ 16 − 3 = 59/);
  }
  assert.equal(a.activity.status, 'flagged'); // avg_strict failed
  assert.deepEqual(a.gain.checks, [{ id: 'budget', status: 'fail' }, { id: 'bounds', status: 'pass' }]);
  assert.deepEqual(review.summary.checks, { pass: 2, fail: 2, skipped: 1 });
  assert.equal(review.summary.flagged, 6);
  assert.equal(review.checks[0].formula, 'eirp = power + gain − loss');
  assert.deepEqual(review.checks[0].fields, ['eirp', 'power', 'gain', 'loss']);
});

test('checks: missing, n/a and flagged values skip the check; na()/missing() see them', () => {
  const attrs = ATTRS();
  attrs[2] = { id: 'loss', status: 'not_applicable', sources: [{ words: `p1:${W['n.a.']}`, quote: 'n.a.' }] };
  attrs[0] = val('power', '46');
  attrs[0].sources[0].quote = '47'; // quote mismatch → power is flagged
  const { review, errors } = build([
    { id: 'budget', expr: 'eirp == power + gain - loss' },
    { id: 'no_feeder', expr: 'eirp == 43 + gain', when: 'na(loss)' },
    { id: 'uses_flagged', expr: 'power > 0' },
    { id: 'presence', expr: 'missing(loss) and not missing(eirp)' },
  ], attrs);
  assert.deepEqual(errors, []);
  const by = Object.fromEntries(review.records[0].checks.map((c) => [c.id, c]));
  assert.equal(by.budget.status, 'skipped');
  assert.equal(by.budget.reason, 'power is flagged');
  assert.equal(by.no_feeder.status, 'pass');
  assert.equal(by.uses_flagged.status, 'skipped');
  assert.equal(by.uses_flagged.reason, 'power is flagged');
  assert.equal(by.presence.status, 'pass');
});

test('checks: static problems are structural errors and the check is not run', () => {
  const { review, errors } = build([
    { id: 'a', expr: 'eirp == powr + gain' },
    { id: 'b', expr: 'eirp + 1' },
    { id: 'c', expr: 'range == 3' },
    { id: 'd', expr: 'range.mid == 3' },
    { id: 'e', expr: 'eirp ==' },
    { id: 'f', expr: 'eirp == gain', when: 'na(range.min)', tolerance: -1, color: 'red' },
    { id: 'a', expr: 'eirp > 0' },
    { expr: 'eirp > 0' },
    { id: 'g', expr: 'eirp > 0', sources: [{ role: 'context', words: 'p1:0', quote: 'wrong' }] },
  ]);
  const has = (re) => assert.ok(errors.some((e) => re.test(e)), `${re} not in\n${errors.join('\n')}`);
  has(/checks\[0\] \(a\): "expr": unknown field "powr" \(did you mean "power"\?\)/);
  has(/checks\[1\] \(b\): "expr" must be a comparison or logical expression/);
  has(/checks\[2\] \(c\): "expr": "range" is a range; use "range.min" or "range.max"/);
  has(/checks\[3\] \(d\): "expr": "range" is a range; only ".min" and ".max"/);
  has(/checks\[4\] \(e\): "expr": Unexpected the end/);
  has(/checks\[5\] \(f\): unknown key "color"/);
  has(/checks\[5\] \(f\): "tolerance" must be a number >= 0/);
  has(/checks\[5\] \(f\): "when": na\(\) takes a field id/);
  has(/checks\[6\] \(a\): duplicate check id "a"/);
  has(/checks\[7\]: needs a string "id"/);
  has(/checks\[8\] \(g\): Source 1: quote "wrong" does not match the cited words "46"/);
  assert.deepEqual(review.records[0].checks, []);
});

test('checks: check sources are resolved like attribute sources', () => {
  const { review, errors } = build([{ id: 'g', expr: 'eirp > 0', sources: [{ role: 'context', words: 'p1:3', quote: '59', label: 'formula' }] }]);
  assert.deepEqual(errors, []);
  const s = review.checks[0].sources[0];
  assert.equal(s.status, 'ok');
  assert.deepEqual(s.rects, [{ page: 1, r: [30, 0, 38, 10] }]);
});

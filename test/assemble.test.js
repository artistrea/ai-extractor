// assemble: the whole target file from an assemble file + extraction outputs, gated on human review.
// Verdicts here are in-memory test events (applyAudit), never an audit.jsonl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReview, assemble } from '../src/index.js';

const TOKENS = ['Alpha', '8', 'planes', '12', 'Beta', '4'];
const W = Object.fromEntries(TOKENS.map((t, i) => [t, i]));
const wordsDoc = {
  document: { title: 'doc.pdf', sha256: 'a'.repeat(64), numPages: 1 },
  pages: [{ page: 1, view: [0, 0, 400, 100], rotate: 0, width: 400, height: 100, words: TOKENS.map((t, i) => ({ t, i, l: 0, r: [i * 10, 0, i * 10 + 8, 10] })) }],
};
const at = (token) => [{ words: `p1:${W[token]}`, quote: token }];

const TARGET = {
  $id: 'https://example.test/sim.schema.json',
  type: 'object',
  required: ['sim'],
  properties: { sim: { $ref: '#/$defs/sim' } },
  $defs: {
    sim: {
      type: 'object',
      required: ['name', 'systems'],
      additionalProperties: false,
      properties: { name: { type: 'string' }, seed: { type: 'integer' }, systems: { type: 'array', items: { $ref: '#/$defs/system' } } },
    },
    system: {
      type: 'object',
      required: ['label', 'n_co_channel'],
      additionalProperties: false,
      properties: { label: { type: 'string' }, n_co_channel: { type: 'integer' }, planes: { type: 'array', items: { type: 'integer' } } },
    },
  },
};

function extraction(label, nco) {
  return {
    title: label,
    targets: [{ id: 'sim', schema: 'targets/sim.schema.json' }],
    claims: [
      { id: 'label', field: 'system.label', value: label, sources: at(label) },
      { id: 'nco', field: 'system.n_co_channel', value: nco, sources: at(String(nco)) },
      { id: 'planes', field: 'system.planes', value: [12], sources: at('12') },
    ],
    records: [{ id: 's', label, type: 'sim#/$defs/system', values: { label: 'label', n_co_channel: 'nco', planes: 'planes' } }],
    outputs: [{ id: 'sys', record: 's' }],
  };
}

/** A review where a (simulated) person gave `verdict` on every claim and use. */
function reviewed(ext, verdict = 'correct') {
  const opts = { targets: new Map([['sim', { schema: TARGET, sha256: 't'.repeat(64) }]]) };
  const base = buildReview(wordsDoc, ext, opts);
  assert.deepEqual(base.errors, []);
  if (!verdict) return base;
  const events = [
    ...base.review.claims.map((c) => ({ type: 'verdict', target: { claim: c.id }, fingerprint: c.fingerprint, verdict })),
    ...base.review.records.flatMap((r) => r.attributes.map((a) => ({ type: 'verdict', target: { use: { record: r.id, field: a.id } }, fingerprint: a.fingerprints.use, verdict }))),
  ];
  return buildReview(wordsDoc, ext, { ...opts, events });
}

const FILE = `# hand-written
target: https://example.test/sim.schema.json
document:
  sim:
    name: run-1   # run settings live here
    seed: 125
    systems:
      - { $from: alpha }
      - $from: beta
        output: sys
`;

function run(reviews, opts = {}) {
  return assemble({
    text: opts.text ?? FILE,
    name: 'test.assemble.yaml',
    load: (slug) => reviews[slug] ?? { review: null, errors: [`no extraction "${slug}"`] },
    readSchema: () => TARGET,
    ...opts,
  });
}

test('assemble: references are replaced by the outputs, comments kept, provenance added', async () => {
  const res = await run({ alpha: reviewed(extraction('Alpha', 8)), beta: reviewed(extraction('Beta', 4)) });
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.problems, []);
  assert.deepEqual(res.value, {
    sim: { name: 'run-1', seed: 125, systems: [{ label: 'Alpha', n_co_channel: 8, planes: [12] }, { label: 'Beta', n_co_channel: 4, planes: [12] }] },
  });
  assert.match(res.yaml, /^# Built by "ai-extractor assemble" from test.assemble.yaml/);
  assert.match(res.yaml, /name: run-1 # run settings live here/);
  assert.match(res.yaml, /# from extraction "alpha", output "sys" \(sim#\/\$defs\/system\): 3 values, 3 confirmed; PDF sha256 aaaa/);
  assert.match(res.yaml, /planes: \[12\]/);
  assert.doesNotMatch(res.yaml, /\$from|target:/);
  assert.deepEqual(res.sources.map((s) => [s.extraction, s.values, s.confirmed]), [['alpha', 3, 3], ['beta', 3, 3]]);
});

test('assemble: unreviewed values are refused unless explicitly allowed; rejected ones always', async () => {
  const draft = { alpha: reviewed(extraction('Alpha', 8), null), beta: reviewed(extraction('Beta', 4)) };
  const refused = await run(draft);
  assert.equal(refused.yaml, null);
  assert.deepEqual(refused.problems.map((p) => [p.extraction, p.reason]), [['alpha', 'unreviewed'], ['alpha', 'unreviewed'], ['alpha', 'unreviewed']]);
  assert.match(refused.problems[0].link, /#\/r\/alpha\/s\/system.label$/);

  const allowed = await run(draft, { allowUnreviewed: true });
  assert.deepEqual(allowed.problems, []);
  assert.match(allowed.yaml, /WARNING: 3 values were NOT reviewed by a person \(--allow-unreviewed\)/);
  assert.match(allowed.yaml, /3 values, 0 confirmed, 3 NOT reviewed/);

  const rejected = await run({ alpha: reviewed(extraction('Alpha', 8), 'incorrect'), beta: reviewed(extraction('Beta', 4)) }, { allowUnreviewed: true });
  assert.equal(rejected.yaml, null);
  assert.ok(rejected.problems.every((p) => p.reason === 'rejected'));
});

test('assemble: invalid outputs, a whole document that fails the target, and bad references are refused', async () => {
  // an output missing a required value (not found)
  const ext = extraction('Alpha', 8);
  ext.claims[1] = { id: 'nco', field: 'system.n_co_channel', value: null, status: 'not_found', note: 'Not given.' };
  const missing = await run({ alpha: reviewed(ext), beta: reviewed(extraction('Beta', 4)) });
  assert.deepEqual(missing.problems.map((p) => [p.reason, p.detail]), [
    ['invalid', 'n_co_channel: required, but the extraction has no value for it (not found / not applicable)'],
    ['invalid', "document: sim.systems[0] must have required property 'n_co_channel' (required)"],
  ]);

  // the run settings break the target schema
  const bad = await run({ alpha: reviewed(extraction('Alpha', 8)), beta: reviewed(extraction('Beta', 4)) }, { text: FILE.replace('seed: 125', 'seed: lots') });
  assert.ok(bad.problems.some((p) => p.reason === 'invalid' && /sim.seed must be integer/.test(p.detail)), JSON.stringify(bad.problems));

  const refs = await run({ alpha: reviewed(extraction('Alpha', 8)) }, {
    text: 'target: https://example.test/sim.schema.json\ndocument:\n  sim:\n    name: x\n    systems:\n      - { $from: alpha, output: nope }\n      - { $from: gone }\n      - { $from: alpha, extra: 1 }\n    $ref: x\n',
  });
  assert.match(refs.errors.join('\n'), /unknown key "extra" next to "\$from"/);
  assert.match(refs.errors.join('\n'), /unknown key "\$ref" \("\$" keys are reserved/);

  const outs = await run({ alpha: reviewed(extraction('Alpha', 8)) }, {
    text: 'target: https://example.test/sim.schema.json\ndocument:\n  sim:\n    name: x\n    systems:\n      - { $from: alpha, output: nope }\n      - { $from: gone }\n',
  });
  assert.match(outs.errors.join('\n'), /extraction "alpha" has no output "nope" \(outputs: sys\)/);
  assert.match(outs.errors.join('\n'), /gone: the extraction has errors/);

  const otherTarget = await run({ alpha: reviewed(extraction('Alpha', 8)) }, { text: 'target: https://other/x.json\ndocument:\n  a: { $from: alpha }\n' });
  assert.match(otherTarget.errors.join('\n'), /fills sim#\/\$defs\/system, from target "https:\/\/example.test\/sim.schema.json", not "https:\/\/other\/x.json"/);
});

test('assemble: lines map the whole file back to records; preview builds it even when blocked', async () => {
  const draft = { alpha: reviewed(extraction('Alpha', 8), null), beta: reviewed(extraction('Beta', 4)) };
  const res = await run(draft, { preview: true });
  assert.equal(res.problems.length, 3);
  assert.match(res.yaml, /NOT BUILT/);
  const text = res.yaml.split('\n');
  const at = (ext, field) => res.lines.find((l) => l.extraction === ext && l.field === field);
  assert.match(text[at('alpha', 'system.n_co_channel').line], /^\s+n_co_channel: 8$/);
  assert.match(text[at('beta', 'system.planes').line], /^\s+planes: \[12\]$/);
  assert.deepEqual(at('beta', 'system.label').path, ['sim', 'systems', 1, 'label']);
  assert.ok(res.lines.some((l) => l.child && l.extraction === 'alpha' && l.record === 's'));
});

test('assemble: "set" fills values no extraction has, with a required note; never overrides extracted values', async () => {
  const ext = extraction('Alpha', 8);
  ext.claims[1] = { id: 'nco', field: 'system.n_co_channel', value: null, status: 'not_found', note: 'Not given.' };
  const reviews = { alpha: reviewed(ext), beta: reviewed(extraction('Beta', 4)) };
  const withSet = (set) => FILE.replace('- { $from: alpha }', `- $from: alpha\n        set: ${set}`);

  const res = await run(reviews, { text: withSet('[{ path: /n_co_channel, value: 6, note: "Provided by the user." }]') });
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.problems, []);
  assert.deepEqual(res.value.sim.systems[0], { label: 'Alpha', planes: [12], n_co_channel: 6 });
  assert.match(res.yaml, /# set in test.assemble.yaml, not from the extraction: Provided by the user.\n\s+n_co_channel: 6/);
  assert.match(res.yaml, /1 values set in test.assemble.yaml itself/);
  // extracted lines still map back to their records; the set line maps to none
  const lines = res.yaml.split('\n');
  assert.match(lines[res.lines.find((l) => l.extraction === 'alpha' && l.field === 'system.label').line], /label: Alpha/);
  assert.ok(!res.lines.some((l) => l.field === 'system.n_co_channel' && l.extraction === 'alpha'));

  // the value is still checked against the target
  const badType = await run(reviews, { text: withSet('[{ path: /n_co_channel, value: many, note: "x" }]') });
  assert.ok(badType.problems.some((p) => /n_co_channel must be integer/.test(p.detail)), JSON.stringify(badType.problems));

  const errs = async (set) => (await run(reviews, { text: withSet(set) })).errors.join('\n');
  assert.match(await errs('[{ path: /label, value: X, note: "x" }]'), /already has a value from the extraction \("Alpha"\)/);
  assert.match(await errs('[{ path: /n_co_channel, value: 6 }]'), /"note" is required/);
  assert.match(await errs('[{ path: n_co_channel, value: 6, note: x }]'), /JSON Pointer/);
  assert.match(await errs('[{ path: /nope/x, value: 6, note: x }]'), /not a property of an object/);
});

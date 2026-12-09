// Typed records: extraction.json with "targets" (fields come from a target JSON Schema's types).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildReview } from '../src/index.js';
import { loadTargets, inlineRefs } from '../src/targets.js';
import { exportYaml } from '../src/outputs.js';

// 0:System 1:Alpha 2:Nco 3:8 4:Shell 5:A 6:planes 7:12 8:incl 9:53 10:perigee 11:550 12:apogee 13:540 14:PFD 15:-115 16:Mode 17:RAND
const TOKENS = ['System', 'Alpha', 'Nco', '8', 'Shell', 'A', 'planes', '12', 'incl', '53', 'perigee', '550', 'apogee', '540', 'PFD', '-115', 'Mode', 'RAND'];
const W = Object.fromEntries(TOKENS.map((t, i) => [t, i]));
const wordsDoc = {
  document: { title: 'T', sha256: 'sha', numPages: 1 },
  pages: [{ page: 1, view: [0, 0, 400, 100], rotate: 0, width: 400, height: 100, words: TOKENS.map((t, i) => ({ t, i, l: 0, r: [i * 10, 0, i * 10 + 8, 10] })) }],
};
const at = (token) => [{ words: `p1:${W[token]}`, quote: token }];

/** A small simulator input schema, shaped like SHARC's (defs, $ref'd enum, nested objects and arrays). */
const TARGET = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://example.test/sim.schema.json',
  type: 'object',
  properties: { sim: { $ref: '#/$defs/sim' } },
  $defs: {
    strategy: { type: 'string', enum: ['RAND', 'WC'] },
    sim: {
      type: 'object',
      required: ['name', 'systems'],
      properties: { name: { type: 'string' }, seed: { type: 'integer' }, systems: { type: 'array', items: { $ref: '#/$defs/system' } } },
    },
    system: {
      type: 'object',
      required: ['label', 'n_co_channel', 'orbits'],
      additionalProperties: false,
      if: { properties: { label: { const: 'needs-mode' } } },
      then: { required: ['selection_strategy'] },
      properties: {
        label: { type: 'string', description: 'System name' },
        n_co_channel: { type: 'integer', minimum: 1 },
        selection_strategy: { $ref: '#/$defs/strategy', description: 'How satellites are picked' },
        tx_model: { type: 'object', properties: { pfd_dBW_m2: { type: 'number', unit: 'dBW/m2' } } },
        orbits: { type: 'array', items: { $ref: '#/$defs/orbit' } },
      },
    },
    node: { type: 'object', properties: { name: { type: 'string' }, sub: { type: 'array', items: { $ref: '#/$defs/node' } } } },
    orbit: {
      type: 'object',
      required: ['n_planes'],
      properties: {
        n_planes: { type: 'integer', minimum: 1 },
        inclination_deg: { type: 'number', title: 'Inclination' },
        perigee_alt_km: { type: 'number' },
        apogee_alt_km: { type: 'number' },
        t_max: { type: ['number', 'null'], description: 'null = no time limit' },
      },
    },
  },
};
const targets = () => new Map([['sim', { schema: structuredClone(TARGET), sha256: 'tsha' }]]);

function doc(patch = (d) => d) {
  const d = {
    title: 'Typed',
    targets: [{ id: 'sim', schema: 'targets/sim.schema.json' }],
    claims: [
      { id: 'label', field: 'system.label', value: 'Alpha', sources: at('Alpha') },
      { id: 'nco', field: 'system.n_co_channel', value: 8, sources: at('8') },
      { id: 'mode', field: 'system.selection_strategy', value: 'RAND', sources: at('RAND') },
      { id: 'pfd', field: 'tx_model.pfd_dBW_m2', value: -115, sources: at('-115') },
      { id: 'a.planes', field: 'orbit.n_planes', value: 12, sources: at('12') },
      { id: 'a.incl', field: 'orbit.inclination_deg', value: 53, sources: at('53') },
    ],
    records: [
      {
        id: 'alpha',
        label: 'Alpha',
        type: 'sim#/$defs/system',
        values: { label: 'label', n_co_channel: 'nco', selection_strategy: 'mode' },
        children: { tx_model: 'alpha-tx', orbits: ['shell-a'] },
      },
      { id: 'alpha-tx', label: 'Alpha TX', type: 'sim#/$defs/system/properties/tx_model', values: { pfd_dBW_m2: 'pfd' } },
      // optional perigee/apogee are left out here; tests add them
      { id: 'shell-a', label: 'Shell A', type: 'sim#/$defs/orbit', values: { n_planes: 'a.planes', inclination_deg: 'a.incl' } },
    ],
    outputs: [{ id: 'alpha', record: 'alpha' }],
  };
  return patch(d) ?? d;
}
const build = (d, opts = {}) => buildReview(wordsDoc, d, { targets: targets(), ...opts });
const has = (errors, re) => assert.ok(errors.some((e) => re.test(e)), `expected ${re} in:\n${errors.join('\n')}`);

test('typed records: fields come from the target types, values are keyed by property', () => {
  const { review, errors } = build(doc());
  assert.deepEqual(errors, []);
  assert.deepEqual(review.warnings, []);
  const ids = review.fields.map((f) => f.id);
  assert.deepEqual(ids.slice(0, 3), ['system.label', 'system.n_co_channel', 'system.selection_strategy']);
  assert.ok(ids.includes('tx_model.pfd_dBW_m2') && ids.includes('orbit.apogee_alt_km'));
  const sel = review.fields.find((f) => f.id === 'system.selection_strategy');
  // the $ref is inlined; the description is on the field, not in the value schema
  assert.deepEqual(sel.schema, { type: 'string', enum: ['RAND', 'WC'] });
  assert.equal(sel.description, 'How satellites are picked');
  assert.deepEqual([sel.type, sel.property], ['sim#/$defs/system', 'selection_strategy']);
  assert.equal(review.fields.find((f) => f.id === 'tx_model.pfd_dBW_m2').unit, 'dBW/m2');
  assert.equal(review.fields.find((f) => f.id === 'orbit.inclination_deg').name, 'Inclination');

  const shell = review.records.find((r) => r.id === 'shell-a');
  assert.equal(shell.type, 'sim#/$defs/orbit');
  assert.equal(shell.parent, 'alpha');
  // optional properties that are left out are not attributes
  assert.deepEqual(shell.attributes.map((a) => [a.id, a.property, a.status]), [
    ['orbit.n_planes', 'n_planes', 'literal'],
    ['orbit.inclination_deg', 'inclination_deg', 'literal'],
  ]);
  assert.deepEqual(review.records.find((r) => r.id === 'alpha').children, { tx_model: 'alpha-tx', orbits: ['shell-a'] });
  assert.deepEqual(review.outputs.map(({ id, record, type }) => ({ id, record, type })), [{ id: 'alpha', record: 'alpha', type: 'sim#/$defs/system' }]);
  assert.deepEqual(review.targets, [{ id: 'sim', file: 'targets/sim.schema.json', sha256: 'tsha', $id: TARGET.$id, title: null }]);
  assert.deepEqual(review.types.find((t) => t.name === 'system').children.orbits, { many: true, type: 'sim#/$defs/orbit' });
});

test('values are checked against the target property schema', () => {
  const { review, errors } = build(doc((d) => {
    d.claims.find((c) => c.id === 'mode').value = 'MAX';
    d.claims.find((c) => c.id === 'nco').value = 0;
  }));
  assert.deepEqual(errors, []);
  const alpha = review.records.find((r) => r.id === 'alpha');
  const a = (id) => alpha.attributes.find((x) => x.property === id);
  assert.equal(a('selection_strategy').status, 'flagged');
  assert.match(a('selection_strategy').issues.join(), /allowed values/);
  assert.equal(a('n_co_channel').status, 'flagged');
});

test('required properties (values and children) must be given; optional ones may be left out', () => {
  const { errors } = build(doc((d) => {
    delete d.records[0].values.n_co_channel;
    delete d.records[0].children.orbits;
    delete d.records[0].values.selection_strategy; // optional: fine
    delete d.records[0].children.tx_model; // optional: fine (its record is then left over)
  }));
  has(errors, /required property "n_co_channel" of sim#\/\$defs\/system is missing from "values"/);
  has(errors, /required property "orbits" of sim#\/\$defs\/system is missing from "children" \(a record id list of type sim#\/\$defs\/orbit\)/);
  assert.equal(errors.length, 2, errors.join('\n'));
});

test('structural errors: unknown properties, objects in values, wrong child types, claims for another field', () => {
  const { errors } = build(doc((d) => {
    d.records[0].values.colour = 'label';
    d.records[0].values.tx_model = 'pfd';
    d.records[0].children.orbits = ['alpha-tx'];
    d.records[0].children.label = 'x';
    d.records[2].values.inclination_deg = 'a.planes';
    d.claims.push({ id: 'bad', field: 'n_planes', value: 1, sources: at('12') });
  }));
  has(errors, /values: "colour" is not a property of sim#\/\$defs\/system/);
  has(errors, /values: "tx_model" is an object in sim#\/\$defs\/system; put the record id\(s\) in "children"/);
  has(errors, /children.orbits: record "alpha-tx" is a sim#\/\$defs\/system\/properties\/tx_model, expected sim#\/\$defs\/orbit/);
  has(errors, /children: "label" is not an object property .* \(it is a value: put a claim id in "values"\)/);
  has(errors, /values.inclination_deg: claim "a.planes" is for field "orbit.n_planes", not "orbit.inclination_deg"/);
  has(errors, /claims\[6\] \(bad\): "field" "n_planes" is not a field of any record type \(field ids are "<type>.<property>"/);
});

test('records form trees rooted at outputs', () => {
  const shared = build(doc((d) => {
    d.records.push({ id: 'beta', label: 'Beta', type: 'sim#/$defs/system', values: { label: 'label', n_co_channel: 'nco' }, children: { orbits: ['shell-a'] } });
    d.outputs.push({ id: 'beta', record: 'beta' }, { id: 'shell', record: 'shell-a' });
  }));
  has(shared.errors, /record "shell-a" is already a child of "alpha" \(records form a tree\)/);
  has(shared.errors, /outputs\[2\] \(shell\): record "shell-a" is a child of "alpha"; an output is the root of a tree/);

  const cycle = build(doc((d) => {
    d.records.push(
      { id: 'n1', label: 'N1', type: 'sim#/$defs/node', values: {}, children: { sub: ['n2'] } },
      { id: 'n2', label: 'N2', type: 'sim#/$defs/node', values: {}, children: { sub: ['n1', 'n2'] } },
    );
  }));
  has(cycle.errors, /children.sub: a record cannot be its own child/);
  has(cycle.errors, /form a cycle through "children"/);

  const wrongType = build(doc((d) => { d.records[0].children.tx_model = 'shell-a'; }));
  has(wrongType.errors, /record "shell-a" is a sim#\/\$defs\/orbit, expected sim#\/\$defs\/system\/properties\/tx_model/);

  const loose = build(doc((d) => {
    d.records.push({ id: 'shell-b', label: 'Shell B', type: 'sim#/$defs/orbit', values: { n_planes: 'a.planes' } });
  }));
  assert.deepEqual(loose.errors, []);
  assert.deepEqual(loose.review.warnings, ['record "shell-b" is neither an output nor a child of another record']);
});

test('checks run per record type, with property names as refs', () => {
  const add = (d) => {
    d.claims.push(
      { id: 'a.perigee', field: 'orbit.perigee_alt_km', value: 550, sources: at('550') },
      { id: 'a.apogee', field: 'orbit.apogee_alt_km', value: 540, sources: at('540') },
    );
    d.records[2].values.perigee_alt_km = 'a.perigee';
    d.records[2].values.apogee_alt_km = 'a.apogee';
    d.checks = [{ id: 'ecc', for: 'sim#/$defs/orbit', expr: 'perigee_alt_km <= apogee_alt_km' }];
  };
  const { review, errors } = build(doc(add));
  assert.deepEqual(errors, []);
  assert.deepEqual(review.records.find((r) => r.id === 'shell-a').checks.map((c) => c.status), ['fail']);
  assert.deepEqual(review.records.find((r) => r.id === 'alpha').checks, []);
  assert.equal(review.claims.find((c) => c.id === 'a.perigee').status, 'flagged');
  // the public check lists declared field ids (the viewer highlights attributes by id)
  assert.deepEqual(review.checks[0].fields, ['orbit.perigee_alt_km', 'orbit.apogee_alt_km']);
  assert.equal(review.checks[0].for, 'sim#/$defs/orbit');

  const missing = build(doc((d) => {
    add(d);
    delete d.checks[0].for;
    d.checks.push({ id: 'x', for: 'sim#/$defs/orbit', expr: 'nco > 0' });
  }));
  has(missing.errors, /checks\[0\] \(ecc\): "for" is required/);
  has(missing.errors, /checks\[1\] \(x\): "expr": unknown field "nco"/);
});

test('mixing modes is an error', () => {
  has(build(doc((d) => { d.fields = []; })).errors, /"fields" and "targets" cannot be combined/);
  has(build(doc((d) => { delete d.records[1].type; })).errors, /records\[1\] \("alpha-tx"\): missing "type"/);
  has(build(doc((d) => { d.records[2].type = 'sim#/$defs/strategy'; })).errors, /type "sim#\/\$defs\/strategy" is not an object schema with "properties"/);
  has(build(doc((d) => { d.records[2].type = 'other#/$defs/orbit'; })).errors, /unknown target "other"/);
  has(build(doc((d) => { d.records[2].type = 'sim#/properties/sim'; })).errors, /is a \$ref; use "sim#\/\$defs\/sim"/);
  has(build(doc(), { targets: new Map() }).errors, /targets\[0\] \(sim\): target schema "targets\/sim.schema.json" was not loaded/);

  const flat = buildReview(wordsDoc, {
    fields: [{ id: 'x', name: 'X', schema: { type: 'number' } }],
    claims: [{ id: 'x', field: 'x', value: 8, sources: at('8') }],
    records: [{ id: 'r', label: 'R', type: 'sim#/$defs/orbit', values: { x: 'x' } }],
    outputs: [],
    checks: [{ id: 'c', for: 'x', expr: 'x > 0' }],
  });
  has(flat.errors, /records\[0\] \("r"\): unknown key "type"/);
  has(flat.errors, /"outputs" only applies to extractions with "targets"/);
  has(flat.errors, /checks\[0\] \(c\): "for" only applies to extractions with "targets"/);
});

test('inlineRefs: annotations merge, other siblings become allOf, external refs are errors', () => {
  const root = { $defs: { n: { type: 'number' } } };
  const errors = [];
  assert.deepEqual(inlineRefs({ $ref: '#/$defs/n', description: 'd' }, root, errors, 'w'), { type: 'number', description: 'd' });
  assert.deepEqual(inlineRefs({ $ref: '#/$defs/n', minimum: 0 }, root, errors, 'w'), { allOf: [{ type: 'number' }], minimum: 0 });
  assert.deepEqual(inlineRefs({ $ref: 'ai-extractor:range' }, root, errors, 'w'), { $ref: 'ai-extractor:range' });
  assert.deepEqual(errors, []);
  inlineRefs({ $ref: 'https://x/y.json' }, root, errors, 'w');
  inlineRefs({ $ref: '#/$defs/missing' }, root, errors, 'w');
  assert.equal(errors.length, 2);
});

test('loadTargets reads and hashes target files inside the extraction folder only', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aix-targets-'));
  await fs.mkdir(path.join(dir, 'targets'));
  await fs.writeFile(path.join(dir, 'targets', 'sim.schema.json'), JSON.stringify(TARGET));
  const { loaded, errors } = await loadTargets(dir, [
    { id: 'sim', schema: 'targets/sim.schema.json' },
    { id: 'out', schema: '../elsewhere.json' },
    { id: 'gone', schema: 'targets/none.json' },
  ]);
  assert.equal(loaded.get('sim').schema.$id, TARGET.$id);
  assert.match(loaded.get('sim').sha256, /^[0-9a-f]{64}$/);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /must be a path inside the extraction folder/);
  assert.match(errors[1], /not found/);
  await fs.rm(dir, { recursive: true });
});

// ------------------------------------------------------------------ outputs

const output = (review, id = 'alpha') => review.outputs.find((o) => o.id === id);

test('outputs: nested value in target property order, YAML with a line map', () => {
  const { review, errors } = build(doc((d) => {
    d.records[0].values = { n_co_channel: 'nco', label: 'label' }; // order in "values" doesn't matter
  }));
  assert.deepEqual(errors, []);
  const o = output(review);
  assert.deepEqual(o.value, { label: 'Alpha', n_co_channel: 8, tx_model: { pfd_dBW_m2: -115 }, orbits: [{ n_planes: 12, inclination_deg: 53 }] });
  assert.deepEqual(o.errors, []);
  assert.equal(o.yaml, 'label: Alpha\nn_co_channel: 8\ntx_model:\n  pfd_dBW_m2: -115\norbits:\n  - n_planes: 12\n    inclination_deg: 53\n');
  const at = (line) => o.lines.filter((l) => l.line === line).map((l) => (l.child ? `child ${l.record}` : `${l.claim} ${l.field}`));
  assert.deepEqual(at(1), ['nco system.n_co_channel']);
  assert.deepEqual(at(2), ['child alpha-tx']);
  assert.deepEqual(at(5), ['child shell-a', 'a.planes orbit.n_planes']);
  assert.deepEqual(o.lines.find((l) => l.record === 'shell-a' && l.child), { line: 5, end: 6, path: ['orbits', 0], record: 'shell-a', child: true });
});

test('outputs: not found values are left out, and a missing required one makes the output invalid', () => {
  const { review, errors } = build(doc((d) => {
    d.claims.push({ id: 'nco?', field: 'system.n_co_channel', value: null, status: 'not_found', note: 'Not in the filing.' });
    d.records[0].values.n_co_channel = 'nco?';
  }));
  assert.deepEqual(errors, []);
  const o = output(review);
  assert.ok(!('n_co_channel' in o.value));
  assert.deepEqual(o.errors.map((e) => e.path), [['n_co_channel']]);
  assert.match(o.errors[0].message, /required, but the extraction has no value for it/);
  // the whole-object schema applies (if/then): label "needs-mode" requires selection_strategy
  const cond = build(doc((d) => {
    d.claims[0].value = 'needs-mode';
    d.claims[0].note = 'test';
    delete d.records[0].values.selection_strategy;
  }));
  const ce = output(cond.review).errors;
  assert.deepEqual(ce.map((e) => e.path), [['selection_strategy'], []]);
  assert.match(ce[1].message, /must match "then" schema \(if\)/);
});

test('null is a real value where the target accepts it, and needs a note', () => {
  const withNull = (claim) => build(doc((d) => {
    d.claims.push({ id: 'tmax', field: 'orbit.t_max', value: null, sources: at('12'), ...claim });
    d.records[2].values.t_max = 'tmax';
  }));
  const ok = withNull({ note: 'The filing gives no end time.' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.review.claims.find((c) => c.id === 'tmax').status, 'interpreted');
  assert.deepEqual(output(ok.review).value.orbits[0], { n_planes: 12, inclination_deg: 53, t_max: null });
  assert.match(output(ok.review).yaml, /t_max: null/);

  const noNote = withNull({});
  const c = noNote.review.claims.find((x) => x.id === 'tmax');
  assert.equal(c.status, 'flagged');
  assert.match(c.issues.join(), /null is a real value for "t_max" \(null = no time limit\); add a "note"/);

  const notNullable = build(doc((d) => {
    d.claims.push({ id: 'incl0', field: 'orbit.inclination_deg', value: null, note: 'x', sources: at('53') });
    d.records[2].values.inclination_deg = 'incl0';
  }));
  assert.match(notNullable.review.claims.find((x) => x.id === 'incl0').issues.join(), /Value is null, which sim#\/\$defs\/orbit does not accept for "inclination_deg"/);

  const notFound = withNull({ value: null, status: 'not_found', note: 'Not given.', sources: undefined });
  assert.ok(!('t_max' in output(notFound.review).value.orbits[0]));
});

test('flagged values are written with a comment; the YAML export has a header per output', () => {
  const { review } = build(doc((d) => {
    d.claims.find((c) => c.id === 'a.incl').value = 54; // not in the cited text, no note
    d.records.push({ id: 'beta', label: 'Beta', type: 'sim#/$defs/system', values: { label: 'label', n_co_channel: 'nco' }, children: { orbits: [] } });
    d.outputs.push({ id: 'beta', record: 'beta' });
  }));
  assert.match(output(review).yaml, /inclination_deg: 54 # flagged: Value 54 does not appear/);
  const all = exportYaml(review);
  assert.equal(all.split('---\n').length, 2);
  assert.match(all, /^# Typed — output "alpha" \(sim#\/\$defs\/system\)\n# Extracted from T/);
  const one = exportYaml(review, { only: 'beta' });
  assert.match(one, /output "beta"[\s\S]*label: Alpha\nn_co_channel: 8\norbits: \[\]\n$/);
  assert.throws(() => exportYaml(review, { only: 'nope' }), /no output "nope"/);
});

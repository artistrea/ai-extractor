// `assemble`: build a program's whole input file from a hand-written assemble file and the outputs of
// one or more extractions. See docs/plans/2026-11-11-target-documents.md (phase 4).
//
//   # scenarios.assemble.yaml (written by a person)
//   target: https://sharc.local/schemas/ngso2gso_params.schema.json   # $id of the target schema
//   document:
//     ngso2gso:
//       seed: 125                                     # run settings no document gives
//       ngso_systems:
//         - { $from: usasat-ngso-8, output: ngso }    # an extraction's output, as built by validate
//
// Every value an output depends on (every attribute of the records in its tree, including values left out as
// not found) must be confirmed by a person; `allowUnreviewed` lifts that requirement for unreviewed values only.
// Rejected, changed-since-review and flagged values, and outputs that are not valid against their type, are
// always refused. The whole document is validated against the target schema. Nothing is written to the
// extractions: assemble only reads them (review stays human-only).

import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { validateExtraction } from './validate.js';
import { defaultRoot, extractionDir } from './store.js';
import { targetValidator, formatErrors } from './schema.js';
import { locateLines } from './outputs.js';

export const REF_KEYS = ['$from', 'output'];
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * @param {object} o
 * @param {string} o.text            the assemble file's contents
 * @param {string} [o.name]          its name, for messages and the header comment
 * @param {string} [o.root]          extractions folder
 * @param {boolean} [o.allowUnreviewed]
 * @param {Function} [o.load]        slug → { review, errors } (default: validateExtraction without writing)
 * @param {Function} [o.readSchema]  (slug, target) → the target schema object (default: the copy in the extraction folder)
 * @param {string} [o.viewer]        viewer base URL for links in problems
 * @param {boolean} [o.preview]      build the YAML even when problems block it (the viewer shows it next to them)
 * @returns {Promise<{ yaml: string|null, value: object|null, errors: string[], problems: object[], sources: object[], lines: object[] }>}
 *   errors = the assemble file or an extraction is unusable; problems = values that block the result.
 *   lines = where each extracted value is in `yaml`: { line, end, extraction, output, record, field?, claim?, child? }.
 */
export async function assemble({ text, name = 'assemble file', root = defaultRoot(), allowUnreviewed = false, load = null, readSchema = null, viewer = 'http://127.0.0.1:4317', preview = false }) {
  const errors = [];
  const problems = [];
  const sources = [];
  const doc = YAML.parseDocument(text);
  for (const e of doc.errors) errors.push(`${name}: ${e.message}`);
  if (errors.length) return { yaml: null, value: null, errors, problems, sources, lines: [] };
  const top = doc.toJS();
  if (!isObj(top)) return fail(`${name}: must be a mapping with "target" and "document"`);
  for (const k of Object.keys(top)) if (!['target', 'document'].includes(k)) errors.push(`${name}: unknown key "${k}" (allowed: target, document)`);
  if (typeof top.target !== 'string' || !top.target) errors.push(`${name}: "target" must be the $id of the target JSON Schema`);
  if (!isObj(top.document)) errors.push(`${name}: "document" must be a mapping (the file to build)`);
  if (errors.length) return { yaml: null, value: null, errors, problems, sources, lines: [] };

  const loader = load ?? ((slug) => validateExtraction({ slug, root, write: false }));
  const cache = new Map();
  const loadOnce = (slug) => {
    if (!cache.has(slug)) cache.set(slug, Promise.resolve(loader(slug)).catch((e) => ({ review: null, errors: [e.message] })));
    return cache.get(slug);
  };

  // Find every { $from, output? } mapping under "document" (and reject other "$" keys: reserved).
  const docNode = doc.contents.get('document', true);
  const refs = [];
  YAML.visit(docNode, {
    Pair(_, pair, ancestors) {
      const key = pair.key?.value;
      if (typeof key !== 'string' || !key.startsWith('$')) return;
      const map = ancestors[ancestors.length - 1];
      if (key !== '$from') {
        if (key !== 'output' && !refs.some((r) => r.map === map)) errors.push(`${name}: unknown key "${key}" ("$" keys are reserved; use "$from")`);
        return;
      }
      if (!refs.some((r) => r.map === map)) refs.push({ map, where: pathOf(ancestors, docNode), path: pathArray(ancestors, docNode) });
    },
  });
  for (const r of refs) {
    const ref = r.map.toJSON();
    for (const k of Object.keys(ref)) if (!REF_KEYS.includes(k)) errors.push(`${name}: document.${r.where}: unknown key "${k}" next to "$from" (allowed: ${REF_KEYS.join(', ')})`);
    if (typeof ref.$from !== 'string' || !ref.$from) errors.push(`${name}: document.${r.where}: "$from" must be an extraction slug`);
    if (ref.output !== undefined && typeof ref.output !== 'string') errors.push(`${name}: document.${r.where}: "output" must be an output id`);
    r.slug = ref.$from;
    r.outputId = ref.output ?? null;
  }
  if (!refs.length) errors.push(`${name}: "document" has no { $from: <extraction> } references`);
  if (errors.length) return { yaml: null, value: null, errors, problems, sources, lines: [] };

  let target = null;
  for (const r of refs) {
    const { review, errors: errs } = await loadOnce(r.slug);
    if (!review || errs.length) {
      errors.push(`${r.slug}: the extraction has errors; run "ai-extractor validate ${r.slug}"${errs.length ? `:\n  ${errs.slice(0, 5).join('\n  ')}` : ''}`);
      continue;
    }
    const outs = review.outputs ?? [];
    const o = r.outputId ? outs.find((x) => x.id === r.outputId) : outs.length === 1 ? outs[0] : null;
    if (!o) {
      errors.push(
        `document.${r.where}: ${r.outputId ? `extraction "${r.slug}" has no output "${r.outputId}"` : `extraction "${r.slug}" has ${outs.length} outputs; say which with "output"`} (outputs: ${outs.map((x) => x.id).join(', ') || 'none'})`,
      );
      continue;
    }
    const t = review.targets.find((x) => x.id === o.type.split('#')[0]);
    if (t?.$id !== top.target) {
      errors.push(`document.${r.where}: output "${r.slug}/${o.id}" fills ${o.type}, from target ${JSON.stringify(t?.$id ?? null)}, not ${JSON.stringify(top.target)}`);
      continue;
    }
    if (!target) target = { review, slug: r.slug, t };
    else if (target.t.sha256 !== t.sha256) {
      errors.push(`extractions "${target.slug}" and "${r.slug}" use different copies of ${top.target} (sha256 differs); copy the same schema file into both`);
      continue;
    }
    r.review = review;
    r.output = o;
  }
  if (errors.length) return { yaml: null, value: null, errors, problems, sources, lines: [] };

  // Gate: every value the output depends on.
  for (const r of refs) {
    const { review, output } = r;
    const tree = recordTree(review, output.record);
    let total = 0;
    const count = { confirmed: 0, unreviewed: 0 };
    for (const rec of tree) {
      for (const a of rec.attributes) {
        total++;
        const state = a.review?.state ?? 'unreviewed';
        if (state in count) count[state]++;
        const link = `${viewer}/#/r/${encodeURIComponent(r.slug)}/${encodeURIComponent(rec.id)}/${encodeURIComponent(a.id)}`;
        const at = { extraction: r.slug, output: output.id, record: rec.id, field: a.id, claim: a.claim, link };
        if (a.status === 'flagged') problems.push({ ...at, reason: 'flagged', detail: a.issues[0] ?? 'flagged by validate' });
        if (state === 'rejected') problems.push({ ...at, reason: 'rejected', detail: 'a reviewer marked it incorrect' });
        else if (state === 'outdated') problems.push({ ...at, reason: 'outdated', detail: 'changed since it was reviewed' });
        else if (state === 'unreviewed' && !allowUnreviewed) problems.push({ ...at, reason: 'unreviewed', detail: 'not reviewed by a person yet' });
      }
    }
    for (const e of output.errors) {
      problems.push({ extraction: r.slug, output: output.id, path: e.path, reason: 'invalid', detail: `${e.path.join('.') || '(top level)'}: ${e.message}`, link: `${viewer}/#/y/${encodeURIComponent(r.slug)}/${encodeURIComponent(output.id)}` });
    }
    sources.push({
      extraction: r.slug,
      output: output.id,
      type: output.type,
      document: review.document.title ?? review.document.file ?? null,
      sha256: review.document.sha256,
      values: total,
      ...count,
    });
    r.count = { total, ...count };
  }

  // Replace each reference by the output's value, with a provenance comment above it.
  for (const r of refs) {
    const node = doc.createNode(r.output.value);
    YAML.visit(node, {
      Seq(_, seq) {
        if (seq.items.every((x) => YAML.isScalar(x))) seq.flow = true;
      },
    });
    const c = r.count;
    const parts = [`${c.confirmed} confirmed`, c.unreviewed ? `${c.unreviewed} NOT reviewed` : null].filter(Boolean).join(', ');
    node.commentBefore = ` from extraction "${r.slug}", output "${r.output.id}" (${r.output.type}): ${c.total} values, ${parts}; PDF sha256 ${r.review.document.sha256.slice(0, 16)}…`;
    replaceNode(doc, r.map, node);
  }
  const value = doc.toJS().document;

  // The whole document against the target schema (the copy the extractions were validated with).
  const schema = readSchema ? await readSchema(target.slug, target.t) : JSON.parse(await fs.readFile(path.join(extractionDir(root, target.slug), target.t.file), 'utf8'));
  const validate = targetValidator({ ...target.t, schema }, '#', errors);
  if (validate && !validate(value)) {
    for (const m of formatErrors(validate.errors)) problems.push({ reason: 'invalid', detail: `document: ${m.replace(/^value\.?/, '')}` });
  }
  if (errors.length || (problems.length && !preview)) return { yaml: null, value, errors, problems, sources, lines: [] };

  const unreviewed = sources.reduce((n, s) => n + s.unreviewed, 0);
  const header = [
    ` Built by "ai-extractor assemble" from ${name}. Edit that file (and the extractions), not this one.`,
    // one line per extraction (an extraction can fill many blocks)
    ...[...Map.groupBy(sources, (s) => s.extraction)].map(([slug, list]) => {
      const values = list.reduce((n, s) => n + s.values, 0);
      const confirmed = list.reduce((n, s) => n + s.confirmed, 0);
      const outs = list.length === 1 ? `output "${list[0].output}"` : `${list.length} outputs`;
      return ` - ${slug} (${list[0].document ?? 'document'}): ${outs}, ${values} values, ${confirmed} confirmed by a person`;
    }),
    unreviewed ? ` WARNING: ${unreviewed} values were NOT reviewed by a person (--allow-unreviewed).` : null,
    preview && problems.length ? ` NOT BUILT: "assemble" refuses this file until the problems are resolved (preview).` : null,
  ].filter((x) => x !== null);
  // The "document" node of the edited file: keeps the person's comments and the provenance comments.
  const final = new YAML.Document();
  final.contents = doc.contents.get('document', true);
  final.commentBefore = header.join('\n');
  const yaml = final.toString({ lineWidth: 0, flowCollectionPadding: false });
  // each output's line map, moved to where its reference was
  const meta = refs.flatMap((r) => {
    const at = { extraction: r.slug, output: r.output.id };
    return [
      { ...at, path: r.path, record: r.output.record, child: true },
      ...r.output.lines.map(({ line, end, path, ...m }) => ({ ...at, ...m, path: [...r.path, ...path] })),
    ];
  });
  return { yaml, value, errors, problems, sources, lines: locateLines(yaml, meta) };

  function fail(msg) {
    errors.push(msg);
    return { yaml: null, value: null, errors, problems, sources, lines: [] };
  }
}

/** A record and all its descendants (children), depth first. */
function recordTree(review, id) {
  const byId = new Map(review.records.map((r) => [r.id, r]));
  const out = [];
  const walk = (rid) => {
    const r = byId.get(rid);
    if (!r) return;
    out.push(r);
    for (const c of Object.values(r.children ?? {})) for (const x of Array.isArray(c) ? c : [c]) walk(x);
  };
  walk(id);
  return out;
}

function pathOf(ancestors, root) {
  const parts = [];
  const i = ancestors.indexOf(root);
  for (let k = i + 1; k < ancestors.length; k++) {
    const a = ancestors[k];
    if (YAML.isPair(a)) parts.push(String(a.key?.value));
    else if (YAML.isSeq(a)) parts.push(`[${a.items.indexOf(ancestors[k + 1])}]`);
  }
  return parts.join('.').replace(/\.\[/g, '[') || '(top)';
}

function pathArray(ancestors, root) {
  const parts = [];
  for (let k = ancestors.indexOf(root) + 1; k < ancestors.length; k++) {
    const a = ancestors[k];
    if (YAML.isPair(a)) parts.push(a.key?.value);
    else if (YAML.isSeq(a)) parts.push(a.items.indexOf(ancestors[k + 1]));
  }
  return parts;
}

function replaceNode(doc, target, node) {
  YAML.visit(doc, {
    Map(key, map) {
      if (map === target) return node;
    },
  });
}

/** CLI helper: read the file, assemble, return the result. */
export async function assembleFile(file, opts = {}) {
  const text = await fs.readFile(file, 'utf8');
  return assemble({ ...opts, text, name: path.basename(file) });
}

/**
 * The whole files built from this extraction, for the viewer: every "<root>/*.assemble.yaml" that references
 * `slug`, assembled in preview mode (the YAML is shown even when unreviewed or invalid values block it; the
 * problems come with it). `review` = this extraction's review (not validated again).
 */
export async function assembledFor(root, slug, review) {
  if (!review?.outputs) return [];
  let names;
  try {
    names = (await fs.readdir(root)).filter((n) => n.endsWith('.assemble.yaml')).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const text = await fs.readFile(path.join(root, n), 'utf8').catch(() => '');
    if (!text.includes(slug)) continue;
    let refsThis = false;
    YAML.visit(YAML.parseDocument(text), { Pair: (_, p) => void (p.key?.value === '$from' && p.value?.value === slug && (refsThis = true)) });
    if (!refsThis) continue;
    const res = await assemble({
      text,
      name: n,
      root,
      preview: true,
      load: (s) => (s === slug ? { review, errors: [] } : validateExtraction({ slug: s, root, write: false })),
    });
    const counts = {};
    for (const p of res.problems) counts[p.reason] = (counts[p.reason] ?? 0) + 1;
    out.push({
      id: n.replace(/\.assemble\.yaml$/, ''),
      file: n,
      target: YAML.parse(text)?.target ?? null,
      yaml: res.yaml,
      lines: res.lines,
      errors: res.errors,
      // values are listed in the rows; what the person must see here is the rest
      problems: res.problems.filter((p) => p.extraction !== slug || p.reason === 'invalid').map(({ reason, detail, extraction, output }) => ({ reason, detail, extraction: extraction ?? null, output: output ?? null })),
      blocked: counts,
      // values of this extraction the gate counts but the file has no line for (not found / not applicable)
      omitted: res.problems.filter((p) => p.extraction === slug && p.field && !res.lines.some((l) => l.record === p.record && l.field === p.field)).length,
    });
  }
  return out;
}

// Outputs: build the target documents an extraction fills (typed records → nested values), validate them
// against their target type, and print them as YAML with a map from lines to the records/claims behind them.
// Node only (Ajv, yaml). See docs/plans/2026-11-11-target-documents.md.
//
// A value comes from its claim as it is (a human correction is not sourced, so it is never used here).
// not_found / not_applicable values are left out (the key is absent); an explicit null value is written as null.
// Flagged values are written with a "# flagged" comment: the output exists, but `assemble` refuses it.

import YAML from 'yaml';
import { targetValidator, keptErrors, formatErrors } from './schema.js';

const OMITTED = new Set(['not_found', 'not_applicable']);

/**
 * @param records  live records from buildReview (attributes final: id, property, claim, value, status, issues)
 * @param types    Map(type ref → resolved type from src/targets.js)
 * @param targets  Map(target id → declared target with schema + sha256)
 * @param outputs  [{ id, record, type }]
 * @returns review.outputs entries: { id, record, type, value, errors, yaml, lines }
 */
export function buildOutputs(records, types, targets, outputs, structuralErrors) {
  const byId = new Map(records.map((r) => [r.id, r]));
  return outputs.map((o) => {
    const meta = [];
    const value = buildRecord(byId.get(o.record), [], byId, types, meta);
    const type = types.get(o.type);
    const errors = [];
    if (type) {
      const v = targetValidator(targets.get(type.target), type.pointer, structuralErrors);
      if (v && !v(value)) {
        const kept = keptErrors(v.errors);
        const messages = formatErrors(v.errors);
        kept.forEach((e, i) => {
          const path = e.instancePath.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~')).map((s) => (/^\d+$/.test(s) ? Number(s) : s));
          if (e.keyword === 'required') {
            // required values are always in the record (validate checks that), so here they are not_found / n.a.
            path.push(e.params.missingProperty);
            errors.push({ path, message: 'required, but the extraction has no value for it (not found / not applicable)' });
          } else errors.push({ path, message: messages[i].replace(/^value(\S*)\s/, '').trim() || messages[i] });
        });
      }
    }
    const { yaml, lines } = toYaml(value, meta);
    return { id: o.id, record: o.record, type: o.type, value, errors, yaml, lines };
  });
}

function buildRecord(rec, path, byId, types, meta) {
  const type = types.get(rec?.type);
  if (!rec || !type) return {};
  meta.push({ path, record: rec.id, child: true });
  const attrs = new Map(rec.attributes.map((a) => [a.property, a]));
  const out = {};
  for (const prop of type.order) {
    if (type.fields.has(prop)) {
      const a = attrs.get(prop);
      if (!a || OMITTED.has(a.status)) continue;
      out[prop] = a.value;
      meta.push({ path: [...path, prop], record: rec.id, field: a.id, claim: a.claim, status: a.status, issue: a.issues?.[0] ?? null });
    } else {
      const c = rec.children?.[prop];
      if (c === undefined) continue;
      out[prop] = Array.isArray(c)
        ? c.map((id, i) => buildRecord(byId.get(id), [...path, prop, i], byId, types, meta))
        : buildRecord(byId.get(c), [...path, prop], byId, types, meta);
    }
  }
  return out;
}

const isScalarList = (v) => Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object');

/**
 * YAML text + lines: [{ line, end, path, record, field?, claim?, child? }] (0-based line numbers; `end` = last line
 * of the value). Lists of scalars are written inline ("[19700, 20200]"), like hand-written simulator files.
 */
export function toYaml(value, meta = []) {
  const doc = new YAML.Document(value);
  YAML.visit(doc, {
    Seq(_, node) {
      if (isScalarList(node.toJSON())) node.flow = true;
    },
  });
  for (const m of meta) {
    if (m.status !== 'flagged') continue;
    const node = doc.getIn(m.path, true);
    if (node) node.comment = ` flagged: ${(m.issue ?? 'see the review').replace(/\s+/g, ' ')}`;
  }
  const yaml = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
  return { yaml, lines: locateLines(yaml, meta) };
}

/**
 * Lines of the values `meta` points at ({ path, ...rest }) in `yaml`: [{ line, end, path, ...rest }], 0-based,
 * sorted. Entries with `child` (a record's own line) keep no field/claim. Paths that are not in the YAML are left out.
 */
export function locateLines(yaml, meta) {
  const starts = [0];
  for (let i = 0; i < yaml.length; i++) if (yaml[i] === '\n') starts.push(i + 1);
  const lineOf = (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const parsed = YAML.parseDocument(yaml);
  const lines = [];
  for (const m of meta) {
    if (!m.path.length) continue; // the output's root record has no line of its own
    const parent = m.path.length > 1 ? parsed.getIn(m.path.slice(0, -1), true) : parsed.contents;
    const last = m.path[m.path.length - 1];
    let start;
    let end;
    if (typeof last === 'number') {
      const node = parent?.items?.[last];
      if (!node?.range) continue;
      start = node.range[0];
      end = node.range[1];
    } else {
      const pair = parent?.items?.find((p) => p.key?.value === last);
      if (!pair?.key?.range) continue;
      start = pair.key.range[0];
      end = pair.value?.range ? pair.value.range[1] : pair.key.range[1];
    }
    const { path, record, field, claim, child, status, issue, ...rest } = m;
    lines.push({
      line: lineOf(start),
      end: Math.max(lineOf(start), lineOf(Math.max(start, end - 1))),
      path,
      record,
      ...(child ? { child: true } : { field, claim }),
      ...rest,
    });
  }
  lines.sort((a, b) => a.line - b.line || (a.child ? -1 : 1));
  return lines;
}

/** The YAML export: one document per output (or only `only`), each with a short provenance header. */
export function exportYaml(review, { only = null } = {}) {
  const outs = (review.outputs ?? []).filter((o) => !only || o.id === only);
  if (!review.outputs) throw new Error('YAML export needs an extraction with "targets" and "outputs"');
  if (only && !outs.length) throw new Error(`no output "${only}" (outputs: ${review.outputs.map((o) => o.id).join(', ') || 'none'})`);
  const head = (o) => {
    const lines = [
      `# ${review.title} — output "${o.id}" (${o.type})`,
      `# Extracted from ${review.document.title ?? review.document.file ?? 'the document'} (sha256 ${review.document.sha256.slice(0, 16)}…), validated ${review.validatedAt}.`,
    ];
    for (const e of o.errors) lines.push(`# NOT VALID against the target: ${e.path.join('.') || '(top level)'}: ${e.message}`);
    return lines.join('\n');
  };
  return outs.map((o) => `${head(o)}\n${o.yaml}`).join('---\n');
}

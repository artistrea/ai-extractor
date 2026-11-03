// What changed between the version of a claim / use a reviewer judged and the current one.
//
// Every verdict stores what it judged (`reviewed`: the fingerprint basis plus a few display-only facts, see
// attachSnapshot in src/audit.js). When a target is `outdated`, the fold calls describeChanges(last reviewed,
// current) and the viewer shows the list, so the reviewer only re-checks what moved.
//
// Browser-safe (no Node imports). Output: a list of
//   { what, label, before, after }      a single value that changed (strings; null = absent)
//   { what, label, removed, added }     a list that changed (citations, contexts, words): the items that went / came
// `what` is a stable id (value, status, note, flags, citations, contexts, field, unit, …); for `status` the
// before/after are status ids (the viewer shows its labels).

import { formatValue } from './types.js';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

function stable(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
}
const same = (a, b) => stable(a ?? null) === stable(b ?? null);
const text = (v) => (v === undefined || v === null || v === '' ? null : typeof v === 'string' ? v : stable(v));

/** "p9:325", "p9:326", "p9:327", "p10:1" → "p9:325-327, p10:1" */
export function compactWords(keys) {
  const out = [];
  let run = null;
  for (const key of arr(keys)) {
    const m = /^p(\d+):(\d+)$/.exec(String(key));
    if (m && run && run.page === m[1] && Number(m[2]) === run.to + 1) {
      run.to++;
      continue;
    }
    if (run) out.push(run.from === run.to ? `p${run.page}:${run.from}` : `p${run.page}:${run.from}-${run.to}`);
    run = m ? { page: m[1], from: Number(m[2]), to: Number(m[2]) } : null;
    if (!m) out.push(String(key));
  }
  if (run) out.push(run.from === run.to ? `p${run.page}:${run.from}` : `p${run.page}:${run.from}-${run.to}`);
  return out.join(', ');
}

const words = (w) => arr(w).join(', ');
const quoted = (q) => (q ? ` “${q}”` : '');
const describeSource = (s) => `${s.label || s.role || 'value'}: ${words(s.words)}${quoted(s.quote)}`;
const describeContext = (c) => (c ? `${[c.kind, c.label].filter(Boolean).join(' ') || 'context'}: ${words(c.words)}${quoted(c.quote)}` : '(missing context)');

function single(out, what, label, before, after) {
  if (!same(before, after)) out.push({ what, label, before: text(before), after: text(after) });
}

function list(out, what, label, before, after) {
  const left = [...before];
  const added = [];
  for (const item of after) {
    const i = left.indexOf(item);
    if (i >= 0) left.splice(i, 1);
    else added.push(item);
  }
  if (left.length || added.length) out.push({ what, label, removed: left, added });
}

function fieldChanges(out, before, after, prefix = 'Field') {
  const b = before ?? {};
  const a = after ?? {};
  single(out, 'field', `${prefix} id`, b.id, a.id);
  single(out, 'field-name', `${prefix} name`, b.name, a.name);
  single(out, 'unit', 'Unit', b.unit, a.unit);
  single(out, 'field-description', `${prefix} description`, b.description, a.description);
  single(out, 'schema', 'Type (JSON Schema)', b.schema, a.schema);
}

const CLAIM_KEYS_SHOWN = ['field', 'value', 'status', 'note', 'interpreted', 'computed', 'unit', 'sources'];

function claimChanges(before, after) {
  const out = [];
  const b = before.basis ?? {};
  const a = after.basis ?? {};
  const bc = b.claim ?? {};
  const ac = a.claim ?? {};
  single(out, 'document', 'PDF (sha256)', b.document?.slice(0, 12), a.document?.slice(0, 12));
  if (!same(bc.value, ac.value)) {
    out.push({ what: 'value', label: 'Value', before: formatValue(b.field, bc.value), after: formatValue(a.field, ac.value) });
  }
  // The effective status (literal / interpreted / …) follows from the rest; it's shown, not hashed.
  single(out, 'status', 'Status', before.status, after.status);
  single(out, 'note', 'Note / logic', bc.note, ac.note);
  const flags = (c) => ['interpreted', 'computed'].filter((k) => c[k] === true).join(', ') || null;
  single(out, 'flags', 'Declared as', flags(bc), flags(ac));
  single(out, 'claim-unit', 'Claim unit', bc.unit, ac.unit);
  const cites = (c) => arr(c.sources).filter((s) => isObj(s) && !('context' in s)).map(describeSource);
  list(out, 'citations', 'Citations', cites(bc), cites(ac));
  list(out, 'contexts', 'Context', arr(b.contexts).map(describeContext), arr(a.contexts).map(describeContext));
  fieldChanges(out, b.field, a.field);
  for (const k of new Set([...Object.keys(bc), ...Object.keys(ac)])) {
    if (!CLAIM_KEYS_SHOWN.includes(k)) single(out, k, k, bc[k], ac[k]);
  }
  return out;
}

function useChanges(before, after) {
  const out = [];
  const b = before.basis ?? {};
  const a = after.basis ?? {};
  const br = b.record ?? {};
  const ar = a.record ?? {};
  single(out, 'document', 'PDF (sha256)', b.document?.slice(0, 12), a.document?.slice(0, 12));
  single(out, 'record', 'Record id', br.id, ar.id);
  single(out, 'record-label', 'Record label', br.label, ar.label);
  single(out, 'record-group', 'Record group', br.group, ar.group);
  single(out, 'record-description', 'Record description', br.description, ar.description);
  list(out, 'record-sources', 'Record sources', arr(br.contexts).map(describeContext), arr(ar.contexts).map(describeContext));
  single(out, 'field', 'Field', b.field, a.field);
  const bl = b.location ?? {};
  const al = a.location ?? {};
  // The value itself is the claim's business; here it only matters when the record now takes another claim.
  if (before.claim !== after.claim && !same(before.value, after.value)) {
    out.push({ what: 'value', label: 'Value', before: formatValue(before.field, before.value), after: formatValue(after.field, after.value) });
  }
  single(out, 'value-words', 'Value words', compactWords(bl.valueWords) || null, compactWords(al.valueWords) || null);
  const ctxWords = (l) => arr(l.contexts).map((w) => (w ? compactWords(w) : '(missing context)'));
  list(out, 'context-words', 'Context words', ctxWords(bl), ctxWords(al));
  single(out, 'reading', 'Reading of shared words', bl.reading, al.reading);
  return out;
}

/**
 * Changes between the snapshot a verdict was recorded on and the current one. `kind` is "claim" or "use".
 * Never empty when the bases differ: anything not described above shows as one "other" entry.
 */
export function describeChanges(kind, before, after) {
  if (!isObj(before) || !isObj(after)) return null;
  const out = kind === 'claim' ? claimChanges(before, after) : useChanges(before, after);
  if (!out.length && !same(before.basis, after.basis)) {
    out.push({ what: 'other', label: 'Other details', before: null, after: null, note: 'Changed in a way not listed here (for example a renamed context).' });
  }
  return out;
}

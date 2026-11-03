// Test shorthand: write fixtures per record → attributes → sources, and turn them into an extraction
// (contexts + shared claims + records mapping field → claim). Not part of the library: extraction.json
// has one format, which agents write directly.
//
// - Contexts: every `role: "context"` source, deduplicated by (words, quote, label).
// - Claims: attributes grouped by (field, value words, value, note, status, interpreted, computed, unit).
//   A merged claim keeps the first member's value sources and the union of the group's contexts.
// - Records: `values: { field: claimId }`.

import { canonicalJson } from '../../src/audit.js';
import { wordKeys } from '../../src/validate.js';

const KIND_BY_LABEL = [
  [/^row\b/i, 'row'],
  [/^column\b/i, 'column'],
  [/^table title\b/i, 'table'],
];

function contextId(words, taken) {
  const first = (Array.isArray(words) ? words[0] : words) ?? '';
  const m = /^\s*p(\d+):(\d+)/i.exec(String(first));
  const base = m ? `ctx-p${m[1]}-${m[2]}` : 'ctx';
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

/**
 * @param {object} x `{ title?, prompt?, fields, checks?, records: [{ id, label?, attributes: [{ id, value, sources, … }] }] }`
 * @returns {object} extraction
 */
export function fromAttributes(x) {
  const contexts = [];
  const contextByKey = new Map();
  const contextIds = new Set();
  const contextRef = (src) => {
    const key = canonicalJson([wordKeys(src.words ?? []), src.quote ?? null, src.label ?? null]);
    let ctx = contextByKey.get(key);
    if (!ctx) {
      ctx = { id: contextId(src.words, contextIds), words: src.words, quote: src.quote };
      if (src.label) ctx.label = src.label;
      const kind = KIND_BY_LABEL.find(([re]) => re.test(src.label ?? ''))?.[1];
      if (kind) ctx.kind = kind;
      contexts.push(ctx);
      contextByKey.set(key, ctx);
    }
    return ctx.id;
  };

  const claims = [];
  const claimByKey = new Map();
  const claimIds = new Set();

  const records = (x.records ?? []).map((rec, ri) => {
    const id = String(rec?.id ?? `r${ri}`);
    const out = { id };
    for (const k of ['group', 'label', 'description']) if (rec?.[k] !== undefined) out[k] = rec[k];
    const values = {};
    for (const attr of rec?.attributes ?? []) {
      const field = String(attr.id ?? '');
      if (field in values) throw new Error(`record "${id}": duplicate attribute "${field}"`);
      const valueSources = [];
      const contextIdsHere = [];
      for (const s of attr.sources ?? []) {
        if ((s?.role ?? 'value') === 'context' && s.words && typeof s.quote === 'string') contextIdsHere.push(contextRef(s));
        else valueSources.push(s);
      }
      const body = {};
      for (const k of ['value', 'note', 'interpreted', 'computed', 'status', 'unit']) if (attr[k] !== undefined) body[k] = attr[k];
      const valueWords = valueSources.filter((s) => (s?.role ?? 'value') === 'value').flatMap((s) => wordKeys(s?.words ?? []));
      const key = canonicalJson([field, [...new Set(valueWords)].sort(), body]);
      let claim = claimByKey.get(key);
      if (!claim) {
        let cid = `${field}.${id}`;
        for (let n = 2; claimIds.has(cid); n++) cid = `${field}.${id}-${n}`;
        claimIds.add(cid);
        claim = { id: cid, field, ...body, sources: [...valueSources], _contexts: [] };
        claims.push(claim);
        claimByKey.set(key, claim);
      }
      for (const c of contextIdsHere) if (!claim._contexts.includes(c)) claim._contexts.push(c);
      values[field] = claim.id;
    }
    out.values = values;
    return out;
  });

  for (const c of claims) {
    c.sources.push(...c._contexts.map((context) => ({ context })));
    delete c._contexts;
  }

  const extraction = {};
  for (const k of ['title', 'prompt', 'createdAt', 'createdBy', 'notes']) if (x[k] !== undefined) extraction[k] = x[k];
  extraction.fields = x.fields;
  if (x.checks !== undefined) extraction.checks = x.checks;
  extraction.contexts = contexts;
  extraction.claims = claims;
  extraction.records = records;
  return extraction;
}

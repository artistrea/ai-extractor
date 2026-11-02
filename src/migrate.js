// Convert a format-1 extraction.json (records → attributes → sources) into format 2
// (contexts + shared claims + records mapping field → claim). Pure and deterministic; no I/O.
//
// - Contexts: every `role: "context"` source, deduplicated by (words, quote, label).
// - Claims: attributes grouped by (field, value words, value, note, status, derived, unit; `derived` → `interpreted`). A merged claim keeps
//   the first member's value sources and the union of the group's contexts, in order of appearance.
// - Records: `values: { field: claimId }`.
// Names are generated (`ctx-p12-13`, `antenna_height.1_2ghz-macro-rural`); an agent can rename them later.

import { canonicalJson } from './audit.js';

export const FORMAT = 2;

/** Expand single-page word refs syntactically ("p3:4-6" → p3:4, p3:5, p3:6), so equal spans compare equal. */
export function wordKeys(words) {
  const list = Array.isArray(words) ? words : [words];
  const out = [];
  for (const ref of list) {
    const m = /^\s*p(\d+):(\d+)(?:\s*-\s*(?:p(\d+):)?(\d+))?\s*$/i.exec(String(ref));
    if (!m) {
      out.push(String(ref).trim());
      continue;
    }
    const page = Number(m[1]);
    const from = Number(m[2]);
    const toPage = m[3] ? Number(m[3]) : page;
    const to = m[4] !== undefined ? Number(m[4]) : from;
    if (toPage !== page || to < from || to - from > 2000) out.push(String(ref).replace(/\s+/g, ''));
    else for (let i = from; i <= to; i++) out.push(`p${page}:${i}`);
  }
  return [...new Set(out)].sort();
}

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
 * @param {object} v1 format-1 extraction
 * @returns {{ extraction: object, problems: string[], stats: { attributes, claims, contexts } }}
 */
/**
 * Format-2 key renames (in place). `derived` became `interpreted` on 2026-11-02, when the `derived` status was
 * split into `interpreted` and `computed`. Returns the number of claims changed.
 */
export function renameKeys(extraction) {
  let n = 0;
  for (const c of Array.isArray(extraction?.claims) ? extraction.claims : []) {
    if (!c || typeof c !== 'object' || !('derived' in c)) continue;
    const entries = Object.entries(c).map(([k, v]) => [k === 'derived' ? 'interpreted' : k, v]);
    for (const k of Object.keys(c)) delete c[k];
    Object.assign(c, Object.fromEntries(entries));
    n++;
  }
  return n;
}

export function migrateExtraction(v1) {
  if (!v1 || typeof v1 !== 'object') throw new Error('extraction must be a JSON object');
  if (v1.format === FORMAT || Array.isArray(v1.claims)) throw new Error('already in format 2');
  const problems = [];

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
  let attributes = 0;

  const records = (Array.isArray(v1.records) ? v1.records : []).map((rec, ri) => {
    const id = String(rec?.id ?? `r${ri}`);
    const out = { id };
    for (const k of ['group', 'label', 'description']) if (rec?.[k] !== undefined) out[k] = rec[k];
    const values = {};
    for (const attr of Array.isArray(rec?.attributes) ? rec.attributes : []) {
      if (!attr || typeof attr !== 'object') continue;
      attributes++;
      const field = String(attr.id ?? '');
      if (field in values) {
        problems.push(`record "${id}": duplicate attribute "${field}" dropped (kept the first one)`);
        continue;
      }
      const sources = Array.isArray(attr.sources) ? attr.sources : [];
      const valueSources = [];
      const contextIdsHere = [];
      for (const s of sources) {
        if ((s?.role ?? 'value') === 'context' && s.words && typeof s.quote === 'string') contextIdsHere.push(contextRef(s));
        else valueSources.push(s);
      }
      const body = {};
      for (const k of ['value', 'note', 'derived', 'status', 'unit']) if (attr[k] !== undefined) body[k === 'derived' ? 'interpreted' : k] = attr[k];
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
      } // else: same claim; if its words were spelt differently ("p1:4-5" vs ["p1:4","p1:5"]) the first spelling wins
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

  const extraction = { format: FORMAT };
  for (const k of ['title', 'prompt', 'createdAt', 'createdBy', 'notes']) if (v1[k] !== undefined) extraction[k] = v1[k];
  extraction.fields = v1.fields;
  if (v1.checks !== undefined) extraction.checks = v1.checks;
  extraction.contexts = contexts;
  extraction.claims = claims;
  extraction.records = records;
  return { extraction, problems, stats: { attributes, claims: claims.length, contexts: contexts.length } };
}

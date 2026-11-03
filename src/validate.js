// `validate`: resolve the AI's word-ID citations into page boxes and check them.
// extraction.json: contexts + claims (reviewed once) + records (field → claim).
//
// Nothing the AI writes is trusted for positioning: it only names word IDs, and
// the boxes come from words.json. The validator then checks that
//   - every cited word exists,
//   - the AI's `quote` matches the cited words' actual text,
//   - every value matches its field's JSON Schema (src/schema.js, Ajv),
//   - the value literally appears in the cited value text, or a `note` explains the derivation,
//   - the PDF is the same file that was prepared (sha256).

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { FILES, readJson, writeJson, exists, extractionDir, defaultRoot } from './store.js';
import { normalizeText, compactText, valueAppearsIn } from './text.js';
import { literalParts } from './types.js';
import { compileField, checkFieldValue } from './schema.js';
import { compileChecks, runChecks, describeCheck, CHECK_STATUSES } from './checks.js';
import { claimBasis, useBasis, fingerprintOf, attachSnapshot, applyAudit, readAudit, canonicalJson } from './audit.js';

export const REVIEW_VERSION = 4;
export const ROLES = ['value', 'context'];
export const STATUSES = ['literal', 'interpreted', 'computed', 'flagged', 'not_found', 'not_applicable'];
/** Statuses the AI may set itself; the others are computed. */
export const DECLARABLE = ['not_found', 'not_applicable'];
export const CONTEXT_KEYS = ['id', 'words', 'quote', 'kind', 'label', 'in'];
export const CLAIM_KEYS = ['id', 'field', 'value', 'note', 'interpreted', 'computed', 'status', 'unit', 'sources'];
export const RECORD_KEYS = ['id', 'label', 'group', 'description', 'sources', 'values'];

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

/**
 * Parse a citation like "p9:233", "p9:233-240" or "p9:233-p10:4".
 * @returns {{ page: number, from: number, toPage: number, to: number }}
 */
export function parseRef(ref) {
  const m = /^\s*p(\d+):(\d+)(?:\s*-\s*(?:p(\d+):)?(\d+))?\s*$/i.exec(String(ref));
  if (!m) throw new Error(`Malformed word reference ${JSON.stringify(ref)} (expected "p<page>:<id>" or "p<page>:<first>-<last>")`);
  const page = Number(m[1]);
  const from = Number(m[2]);
  const toPage = m[3] ? Number(m[3]) : page;
  const to = m[4] !== undefined ? Number(m[4]) : from;
  return { page, from, toPage, to };
}

/** Expand references into a list of { page, word } from words.json. Throws on unknown words. */
export function resolveWords(wordsDoc, refs) {
  const list = Array.isArray(refs) ? refs : [refs];
  const out = [];
  for (const ref of list) {
    const { page, from, toPage, to } = parseRef(ref);
    if (toPage < page || (toPage === page && to < from)) throw new Error(`Reference ${ref} is reversed`);
    for (let p = page; p <= toPage; p++) {
      const pg = wordsDoc.pages[p - 1];
      if (!pg) throw new Error(`Reference ${ref}: page ${p} does not exist (document has ${wordsDoc.pages.length})`);
      const a = p === page ? from : 0;
      const b = p === toPage ? to : pg.words.length - 1;
      if (a >= pg.words.length || b >= pg.words.length) {
        throw new Error(`Reference ${ref}: page ${p} only has words 0-${pg.words.length - 1}`);
      }
      if (b - a > 2000) throw new Error(`Reference ${ref} spans more than 2000 words; cite a narrower range`);
      for (let i = a; i <= b; i++) out.push({ page: p, word: pg.words[i] });
    }
  }
  return out;
}

/** Merge consecutive words on the same line into one box. */
export function wordsToRects(resolved) {
  const rects = [];
  let cur = null;
  for (const { page, word } of resolved) {
    if (cur && cur.page === page && cur.line === word.l && cur.last === word.i - 1) {
      cur.r = [
        Math.min(cur.r[0], word.r[0]),
        Math.min(cur.r[1], word.r[1]),
        Math.max(cur.r[2], word.r[2]),
        Math.max(cur.r[3], word.r[3]),
      ];
      cur.last = word.i;
    } else {
      cur = { page, line: word.l, last: word.i, r: [...word.r] };
      rects.push(cur);
    }
  }
  return rects.map(({ page, r }) => ({ page, r }));
}

function textOf(resolved) {
  return resolved.map((x) => x.word.t).join(' ');
}

function quoteMatches(quote, actual) {
  if (normalizeText(quote) === normalizeText(actual)) return true;
  return compactText(quote) === compactText(actual);
}
/**
 * Build a review from words.json + extraction.json contents (pure, no I/O).
 * `events` = the human review log (audit.jsonl), folded into each attribute's `review`.
 *
 * extraction.json: contexts (cited labels) → claims (one value for one field, with citations)
 * → records (field → claim). Each record's `attributes` in the review are derived from its claims.
 * @returns {{ review: object, errors: string[] }} errors = structural problems with the extraction file
 */
export function buildReview(wordsDoc, extraction, { events = [] } = {}) {
  const errors = [];
  const warnings = [];
  if (!isObj(extraction)) {
    return { review: null, errors: ['extraction.json must contain a JSON object'] };
  }
  for (const k of ['contexts', 'claims', 'records']) {
    if (extraction[k] !== undefined && !Array.isArray(extraction[k])) errors.push(`"${k}" must be an array`);
  }
  if (!Array.isArray(extraction.records)) errors.push('"records" must be an array');
  const docSha = wordsDoc.document.sha256;

  // ---- field declarations: one JSON Schema + unit per field, shared by every record
  const fields = [];
  const fieldMap = new Map();
  const rawFields = new Map(); // as written, for fingerprints
  if (!Array.isArray(extraction.fields) || !extraction.fields.length) {
    errors.push('"fields" must be a non-empty array declaring every attribute (id, name, unit, schema)');
  }
  (Array.isArray(extraction.fields) ? extraction.fields : []).forEach((f, fi) => {
    const where = `fields[${fi}]`;
    if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !f.id) {
      errors.push(`${where}: needs a string "id"`);
      return;
    }
    if (fieldMap.has(f.id)) errors.push(`${where}: duplicate field id "${f.id}"`);
    if (!f.name) errors.push(`${where} (${f.id}): missing "name"`);
    const specErrors = compileField(f).errors;
    errors.push(...specErrors.map((e) => `${where} (${f.id}): ${e}`));
    const field = { ...f, name: f.name ?? f.id, unit: f.unit ?? null, valid: specErrors.length === 0 };
    fieldMap.set(f.id, field);
    if (!rawFields.has(f.id)) rawFields.set(f.id, f);
    fields.push(field);
  });

  // ---- contexts: cited labels (table titles, row/column headers, notes), resolved once
  const contexts = new Map();
  arr(extraction.contexts).forEach((c, ci) => {
    const where = `contexts[${ci}]`;
    if (!isObj(c) || typeof c.id !== 'string' || !c.id) {
      errors.push(`${where}: needs a string "id"`);
      return;
    }
    const cw = `${where} (${c.id})`;
    if (contexts.has(c.id)) errors.push(`${where}: duplicate context id "${c.id}"`);
    unknownKeys(c, CONTEXT_KEYS, cw, errors);
    for (const k of ['kind', 'label', 'in']) {
      if (c[k] !== undefined && typeof c[k] !== 'string') errors.push(`${cw}: "${k}" must be a string`);
    }
    const issues = [];
    const source = resolveOne(wordsDoc, { role: 'context', words: c.words, quote: c.quote, label: c.label ?? c.kind ?? null }, `Context "${c.id}"`, cw, errors, issues);
    if (!contexts.has(c.id)) contexts.set(c.id, { id: c.id, raw: c, source, issues, used: 0 });
  });
  for (const ctx of contexts.values()) {
    if (contexts.has(ctx.raw.in)) contexts.get(ctx.raw.in).used++; // a table is referenced through its rows/columns
    let parent = ctx.raw.in;
    const seen = new Set([ctx.id]);
    while (typeof parent === 'string') {
      if (!contexts.has(parent)) {
        errors.push(`context "${ctx.id}": "in" refers to unknown context "${parent}"`);
        break;
      }
      if (seen.has(parent)) {
        errors.push(`context "${ctx.id}": "in" forms a cycle (${[...seen, parent].join(' → ')})`);
        break;
      }
      seen.add(parent);
      parent = contexts.get(parent).raw.in;
    }
  }

  /** Resolve a sources array: inline citations, or { context: id } references. */
  const expand = (list, where, issues, { contextOnly = false } = {}) => {
    if (list !== undefined && !Array.isArray(list)) {
      errors.push(`${where}: "sources" must be an array`);
      return [];
    }
    return (list ?? []).map((src, si) => {
      const sw = `${where}.sources[${si}]`;
      if (isObj(src) && 'context' in src) {
        unknownKeys(src, ['context', 'label', 'role'], sw, errors);
        if (src.role !== undefined && src.role !== 'context') {
          errors.push(`${sw}: a context reference can only have role "context" (value words are cited inline)`);
        }
        const ctx = contexts.get(src.context);
        if (!ctx) {
          errors.push(`${sw}: unknown context ${JSON.stringify(src.context)}`);
          return { role: 'context', context: String(src.context), words: null, quote: null, label: src.label ?? null, status: 'bad_reference', text: null, rects: [] };
        }
        ctx.used++;
        issues.push(...ctx.issues);
        return { ...ctx.source, context: ctx.id, label: src.label ?? ctx.source.label };
      }
      if (contextOnly && (src?.role ?? 'value') !== 'context') errors.push(`${sw}: must have role "context" (or be a { "context": id } reference)`);
      return resolveOne(wordsDoc, src, `Source ${si + 1}`, sw, errors, issues);
    });
  };

  // ---- cross-field checks: parsed and statically checked once, run per record
  const checks = compileChecks(extraction.checks, fieldMap, errors, (list, where, issues) => expand(list, where, issues));

  // ---- claims: one value for one field, reviewed once however many records use it
  const claims = new Map();
  arr(extraction.claims).forEach((c, ci) => {
    const where = `claims[${ci}]`;
    if (!isObj(c) || typeof c.id !== 'string' || !c.id) {
      errors.push(`${where}: needs a string "id"`);
      return;
    }
    const cw = `${where} (${c.id})`;
    if (claims.has(c.id)) {
      errors.push(`${where}: duplicate claim id "${c.id}"`);
      return;
    }
    unknownKeys(c, CLAIM_KEYS, cw, errors);
    const field = fieldMap.get(c.field);
    if (fieldMap.size && !field) errors.push(`${cw}: "field" ${JSON.stringify(c.field)} is not declared in "fields"`);
    const out = reviewClaim(c, field, cw, errors, expand);
    const valueWords = arr(c.sources)
      .filter((s) => isObj(s) && !('context' in s) && (s.role ?? 'value') === 'value')
      .flatMap((s) => wordKeys(s.words ?? []));
    claims.set(c.id, {
      id: c.id,
      field: typeof c.field === 'string' ? c.field : null,
      ...out,
      usedBy: [],
      divergentWith: [],
      raw: c,
      valueWords: [...new Set(valueWords)].sort(),
    });
  });

  // Same field + same value words + same value = one fact, whatever the notes say (record-specific caveats go in
  // that claim's single note). Different values from the same words are allowed, but each needs a note.
  // Claims without value words (e.g. not_found) are only duplicates when they are identical, notes included.
  const byReading = new Map();
  const bySpan = new Map();
  for (const c of claims.values()) {
    const keys = c.valueWords.length ? ['value', 'status'] : ['value', 'note', 'interpreted', 'computed', 'status', 'unit'];
    const reading = canonicalJson([c.field, c.valueWords, Object.fromEntries(keys.map((k) => [k, c.raw[k] ?? null]))]);
    const twin = byReading.get(reading);
    if (twin) {
      errors.push(
        c.valueWords.length
          ? `claims "${twin.id}" and "${c.id}" are the same claim (same field, words and value); merge them, point every record at one, and put any record-specific caveat in its note`
          : `claims "${twin.id}" and "${c.id}" are the same claim (field, value, note); merge them and point every record at one`,
      );
    } else byReading.set(reading, c);
    if (!c.valueWords.length) continue;
    const span = canonicalJson([c.field, c.valueWords]);
    if (!bySpan.has(span)) bySpan.set(span, []);
    bySpan.get(span).push(c);
  }
  for (const group of bySpan.values()) {
    if (group.length < 2) continue;
    for (const c of group) c.divergentWith = group.filter((o) => o !== c).map((o) => o.id);
    if (group.some((c) => !c.note)) {
      errors.push(
        `claims ${group.map((c) => `"${c.id}"`).join(', ')} take different values from the same words for field "${group[0].field}"; each needs a "note" saying which part it takes and why`,
      );
    }
  }

  // ---- records: field → claim
  const recordIds = new Set();
  const records = arr(extraction.records).map((rec, ri) => {
    const where = `records[${ri}]`;
    if (!isObj(rec)) {
      errors.push(`${where} must be an object`);
      return null;
    }
    const id = String(rec.id ?? `r${ri}`);
    if (recordIds.has(id)) errors.push(`${where}: duplicate record id "${id}"`);
    recordIds.add(id);
    unknownKeys(rec, RECORD_KEYS, `${where} ("${id}")`, errors);
    if (!rec.label) errors.push(`${where}: missing "label"`);
    const sourceIssues = [];
    const sources = expand(rec.sources, where, sourceIssues, { contextOnly: true });
    errors.push(...sourceIssues.map((i) => `${where} ("${id}") sources: ${i}`));

    if (!isObj(rec.values)) errors.push(`${where} ("${id}"): "values" must be an object mapping every field id to a claim id`);
    const values = isObj(rec.values) ? rec.values : {};
    for (const k of Object.keys(values)) {
      if (fieldMap.size && !fieldMap.has(k)) errors.push(`${where}.values: "${k}" is not declared in "fields"`);
    }
    const attributes = [];
    for (const f of fields) {
      const cid = values[f.id];
      if (cid === undefined) {
        errors.push(`${where} ("${id}"): field "${f.id}" is missing from "values"; point it at a claim (a value, or status "not_found" / "not_applicable")`);
        continue;
      }
      const claim = claims.get(cid);
      if (!claim) {
        errors.push(`${where}.values.${f.id}: unknown claim ${JSON.stringify(cid)}`);
        continue;
      }
      if (claim.field !== f.id) {
        errors.push(`${where}.values.${f.id}: claim "${cid}" is for field "${claim.field}"`);
        continue;
      }
      if (!claim.usedBy.includes(id)) claim.usedBy.push(id);
      attributes.push({ id: f.id, claim: cid, value: claim.value, status: claim.status, issues: [] });
    }
    return { id, label: rec.label ?? id, group: rec.group ?? null, description: rec.description ?? null, sources, attributes, raw: rec };
  });

  // Checks run per record on that record's values. All of them see pre-check statuses (order-independent);
  // a failure flags the *claims* whose values it used, so every record sharing a wrong claim shows it.
  const live = records.filter(Boolean);
  for (const r of live) {
    r.checks = runChecks(r.attributes, checks);
    for (const a of r.attributes) {
      if (!a.issues.length) continue;
      const claim = claims.get(a.claim);
      claim.status = 'flagged';
      claim.issues.push(...a.issues.map((i) => `${i} (record "${r.id}")`));
    }
  }
  // Fingerprints: one per claim (what was read), one per use (which record takes which cell).
  const citedContexts = (sources) => arr(sources).filter((s) => isObj(s) && 'context' in s).map((s) => contexts.get(s.context)?.raw ?? null);
  for (const c of claims.values()) {
    const { id: _id, ...body } = c.raw;
    const basis = claimBasis({ documentSha256: docSha, field: rawFields.get(c.field), claim: body, contexts: citedContexts(c.raw.sources) });
    c.fingerprint = fingerprintOf(basis);
    c.basis = basis;
    const { sources: _s, ...reading } = body;
    c.location = {
      valueWords: c.valueWords,
      contexts: citedContexts(c.raw.sources).map((x) => (x ? wordKeys(x.words ?? []) : null)),
      reading: c.divergentWith.length ? reading : null,
    };
  }
  for (const r of live) {
    const record = {
      id: r.id,
      group: r.raw.group ?? null,
      label: r.raw.label ?? null,
      description: r.raw.description ?? null,
      sources: r.raw.sources ?? null,
      contexts: citedContexts(r.raw.sources),
    };
    r.attributes = r.attributes.map((a) => {
      const c = claims.get(a.claim);
      const basis = useBasis({ documentSha256: docSha, record, field: a.id, location: c.location });
      // Not hashed, only shown when the use changed: which claim and value the record took.
      const snapshot = { basis, claim: c.id, value: c.value, field: rawFields.get(a.id) ?? null };
      return attachSnapshot({
        id: a.id,
        claim: c.id,
        sharedWith: c.usedBy.filter((x) => x !== r.id),
        name: c.name,
        value: c.value,
        unit: c.unit,
        note: c.note,
        status: c.status,
        issues: [...c.issues],
        sources: c.sources,
        ...(a.checks ? { checks: a.checks } : {}),
        fingerprints: {
          claim: c.fingerprint,
          use: fingerprintOf(basis),
        },
      }, snapshot);
    });
  }
  for (const c of claims.values()) if (!c.usedBy.length) warnings.push(`claim "${c.id}" is not used by any record`);
  for (const c of contexts.values()) if (!c.used) warnings.push(`context "${c.id}" is not referenced`);

  // Counted after the checks ran (a failing check flags the values it uses).
  const summary = { records: 0, attributes: 0 };
  for (const s of STATUSES) summary[s] = 0;
  summary.claims = { total: claims.size, shared: 0, divergent: 0 };
  for (const s of STATUSES) summary.claims[s] = 0;
  for (const c of claims.values()) {
    summary.claims[c.status]++;
    if (c.usedBy.length > 1) summary.claims.shared++;
    if (c.divergentWith.length) summary.claims.divergent++;
  }
  summary.contexts = contexts.size;
  summary.checks = Object.fromEntries(CHECK_STATUSES.map((s) => [s, 0]));
  for (const r of live) {
    summary.records++;
    for (const a of r.attributes) {
      summary.attributes++;
      summary[a.status]++;
    }
    for (const c of r.checks) summary.checks[c.status]++;
  }

  const review = {
    version: REVIEW_VERSION,
    document: wordsDoc.document,
    pages: wordsDoc.pages.map((p) => ({ page: p.page, view: p.view, rotate: p.rotate, width: p.width, height: p.height })),
    title: extraction.title ?? wordsDoc.document.title,
    prompt: extraction.prompt ?? null,
    createdAt: extraction.createdAt ?? null,
    createdBy: extraction.createdBy ?? null,
    notes: extraction.notes ?? null,
    validatedAt: new Date().toISOString(),
    summary,
    warnings,
    fields: fields.map(({ valid, ...f }) => f),
    checks: checks.map(describeCheck),
    contexts: [...contexts.values()].map((c) => ({
      id: c.id,
      kind: c.raw.kind ?? null,
      label: c.raw.label ?? null,
      in: c.raw.in ?? null,
      ...c.source,
      issues: c.issues,
    })),
    // The status is not hashed (it follows from what is), but shown when a claim changed.
    claims: [...claims.values()].map(({ raw, valueWords, location, basis, ...c }) => attachSnapshot(c, { basis, status: c.status })),
    records: live.map(({ raw, ...r }) => r),
  };
  applyAudit(review, events);
  return { review, errors };
}

const arr = (v) => (Array.isArray(v) ? v : []);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function unknownKeys(obj, allowed, where, errors) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) errors.push(`${where}: unknown key "${k}" (allowed: ${allowed.join(', ')})`);
  }
}

function appearsLiterally(spec, value, text) {
  const parts = literalParts(spec, value);
  if (parts.opaque) return false;
  return parts.numbers.every((n) => valueAppearsIn(n, text)) && parts.strings.every((s) => valueAppearsIn(s, text));
}

/**
 * Resolve one inline citation: boxes from words.json, quote check.
 * Problems with the citation go to `issues` (prefixed with `name`); a bad role is a structural error.
 */
function resolveOne(wordsDoc, src, name, sw, errors, issues) {
  const role = src?.role ?? 'value';
  if (!ROLES.includes(role)) errors.push(`${sw}: role must be one of ${ROLES.join(', ')}`);
  const base = { role, words: src?.words ?? null, quote: src?.quote ?? null, label: src?.label ?? null };
  let resolved;
  try {
    if (!src?.words) throw new Error('missing "words"');
    resolved = resolveWords(wordsDoc, src.words);
  } catch (e) {
    issues.push(`${name}: ${e.message}`);
    return { ...base, status: 'bad_reference', text: null, rects: [] };
  }
  const text = textOf(resolved);
  const rects = wordsToRects(resolved);
  if (typeof src.quote !== 'string' || !src.quote.trim()) {
    issues.push(`${name}: missing "quote" (the exact text you read at those words)`);
    return { ...base, status: 'quote_missing', text, rects };
  }
  if (!quoteMatches(src.quote, text)) {
    issues.push(`${name}: quote ${JSON.stringify(src.quote)} does not match the cited words ${JSON.stringify(text)}`);
    return { ...base, status: 'quote_mismatch', text, rects };
  }
  return { ...base, status: 'ok', text, rects };
}

function reviewClaim(claim, field, where, errors, expand) {
  const issues = [];
  const declared = claim.status;
  if (declared !== undefined && !DECLARABLE.includes(declared)) {
    errors.push(`${where}: "status" may only be ${DECLARABLE.map((s) => `"${s}"`).join(' or ')} (other statuses are computed)`);
  }
  if (claim.unit !== undefined && field && (claim.unit ?? null) !== field.unit) {
    errors.push(`${where}: unit ${JSON.stringify(claim.unit)} differs from field "${field.id}" unit ${JSON.stringify(field.unit)}; convert the value (with a note) instead`);
  }

  const sources = expand(claim.sources, where, issues);

  const value = claim.value === undefined ? null : claim.value;
  const note = typeof claim.note === 'string' && claim.note.trim() ? claim.note.trim() : null;
  const valueSources = sources.filter((s) => s.role === 'value');
  const sourceProblems = sources.some((s) => s.status !== 'ok');
  let status;
  if (declared === 'not_found' || declared === 'not_applicable') {
    status = declared;
    if (value !== null) issues.push(`Marked ${declared} but has a value; use null`);
    if (declared === 'not_found' && !note) issues.push('"not_found" needs a "note" saying what was looked for');
    if (declared === 'not_applicable' && !note && !valueSources.length) {
      issues.push('"not_applicable" needs a "note" or a value source (e.g. the "n.a." cell)');
    }
    if (issues.length || sourceProblems) status = 'flagged';
  } else {
    if (valueSources.length === 0) issues.push('No source with role "value"');
    if (value === null) issues.push('Value is null; use status "not_found" or "not_applicable"');
    else if (field?.valid) issues.push(...checkFieldValue(field, value));
    if (issues.length || sourceProblems) {
      status = 'flagged';
    } else {
      const valueText = valueSources.map((s) => s.text).join(' ');
      const interpreted = claim.interpreted === true;
      const computed = claim.computed === true;
      const marked = computed ? 'computed' : interpreted ? 'interpreted' : null;
      if (interpreted && computed) {
        status = 'flagged';
        issues.push('Set only one of "interpreted" and "computed" (use "interpreted" if any judgement was involved)');
      } else if (marked && !note) {
        status = 'flagged';
        issues.push(`"${marked}": true requires a "note" explaining ${computed ? 'the formula or conversion' : 'the interpretation'}`);
      } else if (marked) {
        status = marked;
      } else if (field?.valid ? appearsLiterally(field, value, valueText) : valueAppearsIn(value, valueText)) {
        status = 'literal';
      } else if (note) {
        status = 'interpreted';
      } else {
        status = 'flagged';
        issues.push(
          `Value ${JSON.stringify(value)} does not appear in the cited value text ${JSON.stringify(valueText)}; cite the right words, or add a "note" saying how you got it (plus "computed": true for a formula or unit conversion)`,
        );
      }
    }
  }

  return {
    name: field?.name ?? '(unknown field)',
    value,
    unit: field?.unit ?? null,
    note,
    status,
    issues,
    sources,
  };
}

/** Load files for an extraction folder, build the review, optionally write review.json. */
export async function validateExtraction({ slug, root = defaultRoot(), write = true }) {
  const dir = extractionDir(root, slug);
  const wordsPath = path.join(dir, FILES.words);
  const extractionPath = path.join(dir, FILES.extraction);
  if (!(await exists(wordsPath))) throw new Error(`No ${FILES.words} in ${dir}; run "prepare" first.`);
  if (!(await exists(extractionPath))) throw new Error(`No ${FILES.extraction} in ${dir} yet.`);

  const wordsDoc = await readJson(wordsPath);
  let extraction;
  try {
    extraction = await readJson(extractionPath);
  } catch (e) {
    return { slug, review: null, errors: [`${FILES.extraction} is not valid JSON: ${e.message}`] };
  }
  const audit = await readAudit(dir);
  const { review, errors } = buildReview(wordsDoc, extraction, { events: audit.events });
  errors.push(...audit.errors);

  const pdfPath = path.join(dir, FILES.pdf);
  if (await exists(pdfPath)) {
    const sha = crypto.createHash('sha256').update(await fs.readFile(pdfPath)).digest('hex');
    if (sha !== wordsDoc.document.sha256) {
      errors.push(`${FILES.pdf} changed since it was prepared (sha256 mismatch); re-run "prepare".`);
    }
  } else {
    errors.push(`${FILES.pdf} is missing from ${dir}.`);
  }

  if (review) review.errors = errors;
  if (write && review) await writeJson(path.join(dir, FILES.review), review);
  return { slug, review, errors };
}

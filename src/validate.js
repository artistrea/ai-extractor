// `validate`: resolve the AI's word-ID citations into page boxes and check them.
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
import { attributeFingerprint, applyAudit, readAudit } from './audit.js';

export const REVIEW_VERSION = 3;
export const ROLES = ['value', 'context'];
export const STATUSES = ['verified', 'derived', 'flagged', 'not_found', 'not_applicable'];
/** Statuses the AI may set itself; the others are computed. */
export const DECLARABLE = ['not_found', 'not_applicable'];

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
 * @returns {{ review: object, errors: string[] }} errors = structural problems with the extraction file
 */
export function buildReview(wordsDoc, extraction, { events = [] } = {}) {
  const errors = [];
  if (!extraction || typeof extraction !== 'object') {
    return { review: null, errors: ['extraction.json must contain a JSON object'] };
  }
  if (!Array.isArray(extraction.records)) errors.push('"records" must be an array');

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

  // ---- cross-field checks: parsed and statically checked once, run per record
  const checks = compileChecks(extraction.checks, fieldMap, errors, (list, where, issues) =>
    resolveSources(wordsDoc, list, where, errors, issues),
  );

  const recordIds = new Set();
  const records = (Array.isArray(extraction.records) ? extraction.records : []).map((rec, ri) => {
    const where = `records[${ri}]`;
    if (!rec || typeof rec !== 'object') {
      errors.push(`${where} must be an object`);
      return null;
    }
    const id = String(rec.id ?? `r${ri}`);
    if (recordIds.has(id)) errors.push(`${where}: duplicate record id "${id}"`);
    recordIds.add(id);
    if (!rec.label) errors.push(`${where}: missing "label"`);
    if (!Array.isArray(rec.attributes)) errors.push(`${where}: "attributes" must be an array`);

    const attrIds = new Set();
    const attributes = (Array.isArray(rec.attributes) ? rec.attributes : []).map((attr, ai) => {
      const aw = `${where}.attributes[${ai}]`;
      if (!attr || typeof attr !== 'object') {
        errors.push(`${aw} must be an object`);
        return null;
      }
      const aid = String(attr.id ?? `a${ai}`);
      if (attrIds.has(aid)) errors.push(`${aw}: duplicate attribute id "${aid}" in record "${id}"`);
      attrIds.add(aid);
      const field = fieldMap.get(aid);
      if (fieldMap.size && !field) errors.push(`${aw}: "${aid}" is not declared in "fields"`);
      const out = reviewAttribute(wordsDoc, attr, field, aw, errors);
      const fingerprint = attributeFingerprint({
        documentSha256: wordsDoc.document.sha256,
        record: { id, group: rec.group, label: rec.label, description: rec.description },
        field: rawFields.get(aid),
        attribute: attr,
      });
      return { id: aid, ...out, fingerprint };
    });
    for (const f of fields) {
      if (!attrIds.has(f.id)) {
        errors.push(`${where} ("${id}"): field "${f.id}" is missing; give it a value or status "not_found" / "not_applicable"`);
      }
    }
    const attrs = attributes.filter(Boolean);
    return {
      id,
      label: rec.label ?? id,
      group: rec.group ?? null,
      description: rec.description ?? null,
      attributes: attrs,
      checks: runChecks(attrs, checks),
    };
  });

  // Counted after the checks ran (a failing check flags the values it uses).
  const summary = { records: 0, attributes: 0 };
  for (const s of STATUSES) summary[s] = 0;
  summary.checks = Object.fromEntries(CHECK_STATUSES.map((s) => [s, 0]));
  for (const r of records) {
    if (!r) continue;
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
    fields: fields.map(({ valid, ...f }) => f),
    checks: checks.map(describeCheck),
    records: records.filter(Boolean),
  };
  applyAudit(review, events);
  return { review, errors };
}

function appearsLiterally(spec, value, text) {
  const parts = literalParts(spec, value);
  if (parts.opaque) return false;
  return parts.numbers.every((n) => valueAppearsIn(n, text)) && parts.strings.every((s) => valueAppearsIn(s, text));
}

/**
 * Resolve citations (attribute or check sources): boxes from words.json, quote check.
 * Problems with a citation go to `issues`; a bad role is a structural error.
 */
function resolveSources(wordsDoc, list, where, errors, issues) {
  return (Array.isArray(list) ? list : []).map((src, si) => {
    const sw = `${where}.sources[${si}]`;
    const role = src?.role ?? 'value';
    if (!ROLES.includes(role)) errors.push(`${sw}: role must be one of ${ROLES.join(', ')}`);
    const base = { role, words: src?.words ?? null, quote: src?.quote ?? null, label: src?.label ?? null };
    let resolved;
    try {
      if (!src?.words) throw new Error('missing "words"');
      resolved = resolveWords(wordsDoc, src.words);
    } catch (e) {
      issues.push(`Source ${si + 1}: ${e.message}`);
      return { ...base, status: 'bad_reference', text: null, rects: [] };
    }
    const text = textOf(resolved);
    const rects = wordsToRects(resolved);
    if (typeof src.quote !== 'string' || !src.quote.trim()) {
      issues.push(`Source ${si + 1}: missing "quote" (the exact text you read at those words)`);
      return { ...base, status: 'quote_missing', text, rects };
    }
    if (!quoteMatches(src.quote, text)) {
      issues.push(`Source ${si + 1}: quote ${JSON.stringify(src.quote)} does not match the cited words ${JSON.stringify(text)}`);
      return { ...base, status: 'quote_mismatch', text, rects };
    }
    return { ...base, status: 'ok', text, rects };
  });
}

function reviewAttribute(wordsDoc, attr, field, where, errors) {
  const issues = [];
  const declared = attr.status;
  if (declared !== undefined && !DECLARABLE.includes(declared)) {
    errors.push(`${where}: "status" may only be ${DECLARABLE.map((s) => `"${s}"`).join(' or ')} (other statuses are computed)`);
  }
  if (attr.sources !== undefined && !Array.isArray(attr.sources)) {
    errors.push(`${where}: "sources" must be an array`);
  }
  if (attr.unit !== undefined && field && (attr.unit ?? null) !== field.unit) {
    errors.push(`${where}: unit ${JSON.stringify(attr.unit)} differs from field "${field.id}" unit ${JSON.stringify(field.unit)}; convert the value (with a note) instead`);
  }

  const sources = resolveSources(wordsDoc, attr.sources, where, errors, issues);

  const value = attr.value === undefined ? null : attr.value;
  const note = typeof attr.note === 'string' && attr.note.trim() ? attr.note.trim() : null;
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
      const markedDerived = attr.derived === true;
      if (markedDerived && !note) {
        status = 'flagged';
        issues.push('"derived": true requires a "note" explaining the logic');
      } else if (markedDerived) {
        status = 'derived';
      } else if (field?.valid ? appearsLiterally(field, value, valueText) : valueAppearsIn(value, valueText)) {
        status = 'verified';
      } else if (note) {
        status = 'derived';
      } else {
        status = 'flagged';
        issues.push(
          `Value ${JSON.stringify(value)} does not appear in the cited value text ${JSON.stringify(valueText)}; cite the right words or add a "note" explaining the derivation`,
        );
      }
    }
  }

  return {
    name: field?.name ?? attr.name ?? '(unnamed)',
    value,
    unit: field?.unit ?? null,
    note,
    derived: attr.derived === true,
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

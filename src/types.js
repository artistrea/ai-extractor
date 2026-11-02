// Typed values for extraction fields.
//
// Every extraction declares its fields once (id, name, type, unit). Every record then gives a
// value of exactly that type, so the output can be loaded straight into a simulation or a
// spreadsheet without another (AI or regex) pass over strings.
//
// This module has no Node imports: the viewer loads it too (served at /lib/types.js).
//
// Type specs (recursive where noted):
//   { type: "number",  unit?, min?, max? }                 46
//   { type: "integer", unit?, min?, max? }                 3
//   { type: "boolean" }                                    true
//   { type: "string" }                                     "OFDM"            (free text: last resort)
//   { type: "enum", values: ["linear", "circular"] }       "linear"
//   { type: "range", of: "number"|"integer", unit?, min?, max? }
//                                                          { "min": 0.5, "max": 5 }
//                                                          { "min": 3, "max": null, "minExclusive": true }   (> 3)
//   { type: "reference" }                                  { "publisher": "3GPP", "document": "TS 36.104",
//                                                            "version": "11.2.0", "section": "6.6.2" }
//   { type: "object", properties: { ka: <spec>, … } }      { "ka": 0.7, … }
//   any spec + multiple: true                              [ … ] of that type (multi-select enums, lists)

export const TYPES = ['number', 'integer', 'boolean', 'string', 'enum', 'range', 'reference', 'object'];
export const REFERENCE_KEYS = ['publisher', 'document', 'version', 'section', 'title', 'url'];
const RANGE_KEYS = ['min', 'max', 'minExclusive', 'maxExclusive'];
const SPEC_KEYS = ['id', 'name', 'description', 'type', 'unit', 'values', 'of', 'properties', 'multiple', 'min', 'max'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Units are a separate machine-readable token: "dBm", "dB/dB", "%", "deg", "cells/macro_cell". */
export function isValidUnit(unit) {
  return typeof unit === 'string' && /^[^\s()[\]{},;]+$/.test(unit);
}

/** Problems with a type spec itself (structural errors in extraction.json). */
export function checkSpec(spec, where = 'spec') {
  const errs = [];
  if (!isObj(spec)) return [`${where} must be an object`];
  if (!TYPES.includes(spec.type)) {
    return [`${where}: "type" must be one of ${TYPES.join(', ')} (got ${JSON.stringify(spec.type)})`];
  }
  for (const k of Object.keys(spec)) if (!SPEC_KEYS.includes(k)) errs.push(`${where}: unknown key "${k}"`);
  if (spec.unit !== undefined && spec.unit !== null) {
    if (!isValidUnit(spec.unit)) {
      errs.push(`${where}: unit ${JSON.stringify(spec.unit)} must be a single token (no spaces or brackets); put qualifiers in the field name or a note`);
    }
    if (!['number', 'integer', 'range'].includes(spec.type)) errs.push(`${where}: "unit" only applies to number, integer and range`);
  }
  if (spec.multiple !== undefined && typeof spec.multiple !== 'boolean') errs.push(`${where}: "multiple" must be a boolean`);
  for (const k of ['min', 'max']) {
    if (spec[k] === undefined) continue;
    if (!isNum(spec[k])) errs.push(`${where}: "${k}" must be a number`);
    if (!['number', 'integer', 'range'].includes(spec.type)) errs.push(`${where}: "${k}" only applies to number, integer and range`);
  }
  if (spec.type === 'enum') {
    const ok = Array.isArray(spec.values) && spec.values.length > 0 && spec.values.every((v) => typeof v === 'string' && v.length > 0);
    if (!ok) errs.push(`${where}: enum needs "values": a non-empty array of strings`);
    else if (new Set(spec.values).size !== spec.values.length) errs.push(`${where}: enum "values" has duplicates`);
  } else if (spec.values !== undefined) errs.push(`${where}: "values" only applies to enum`);
  if (spec.type === 'range') {
    if (spec.of !== undefined && !['number', 'integer'].includes(spec.of)) errs.push(`${where}: range "of" must be "number" or "integer"`);
  } else if (spec.of !== undefined) errs.push(`${where}: "of" only applies to range`);
  if (spec.type === 'object') {
    if (!isObj(spec.properties) || !Object.keys(spec.properties).length) errs.push(`${where}: object needs "properties"`);
    else for (const [k, sub] of Object.entries(spec.properties)) errs.push(...checkSpec(sub, `${where}.properties.${k}`));
  } else if (spec.properties !== undefined) errs.push(`${where}: "properties" only applies to object`);
  return errs;
}

/** Problems with a value against its spec (makes the attribute "flagged"). */
export function checkValue(spec, value, path = 'value') {
  if (spec.multiple) {
    if (!Array.isArray(value)) return [`${path} must be an array (field is "multiple")`];
    if (!value.length) return [`${path} is an empty array; use status "not_found" or "not_applicable" instead`];
    return value.flatMap((v, i) => checkSingle(spec, v, `${path}[${i}]`));
  }
  return checkSingle(spec, value, path);
}

function bounds(spec, n, path) {
  const out = [];
  if (spec.min !== undefined && n < spec.min) out.push(`${path} = ${n} is below the field minimum ${spec.min}`);
  if (spec.max !== undefined && n > spec.max) out.push(`${path} = ${n} is above the field maximum ${spec.max}`);
  return out;
}

function checkSingle(spec, v, path) {
  const want = (what) => [`${path} must be ${what} (got ${JSON.stringify(v)})`];
  switch (spec.type) {
    case 'number':
      return isNum(v) ? bounds(spec, v, path) : want('a number');
    case 'integer':
      return Number.isInteger(v) ? bounds(spec, v, path) : want('an integer');
    case 'boolean':
      return typeof v === 'boolean' ? [] : want('true or false');
    case 'string':
      return typeof v === 'string' && v.trim() ? [] : want('a non-empty string');
    case 'enum':
      return spec.values.includes(v) ? [] : want(`one of ${spec.values.map((x) => JSON.stringify(x)).join(', ')}`);
    case 'range': {
      if (!isObj(v)) return want('a range object {"min": …, "max": …}');
      const out = [];
      for (const k of Object.keys(v)) if (!RANGE_KEYS.includes(k)) out.push(`${path}: unknown range key "${k}"`);
      const int = spec.of === 'integer';
      for (const k of ['min', 'max']) {
        const b = v[k];
        if (b === undefined || b === null) continue;
        if (int ? !Number.isInteger(b) : !isNum(b)) out.push(`${path}.${k} must be ${int ? 'an integer' : 'a number'} or null`);
        else out.push(...bounds(spec, b, `${path}.${k}`));
      }
      for (const k of ['minExclusive', 'maxExclusive']) {
        if (v[k] !== undefined && typeof v[k] !== 'boolean') out.push(`${path}.${k} must be a boolean`);
      }
      const hasMin = isNum(v.min);
      const hasMax = isNum(v.max);
      if (!hasMin && !hasMax) out.push(`${path} needs at least one of "min" / "max"`);
      if (hasMin && hasMax && v.min > v.max) out.push(`${path}: min ${v.min} > max ${v.max}`);
      return out;
    }
    case 'reference': {
      if (!isObj(v)) return want('a reference object {"document": …}');
      const out = [];
      if (typeof v.document !== 'string' || !v.document.trim()) out.push(`${path}.document must be a non-empty string`);
      for (const [k, x] of Object.entries(v)) {
        if (!REFERENCE_KEYS.includes(k)) out.push(`${path}: unknown reference key "${k}" (allowed: ${REFERENCE_KEYS.join(', ')})`);
        else if (typeof x !== 'string') out.push(`${path}.${k} must be a string`);
      }
      return out;
    }
    case 'object': {
      if (!isObj(v)) return want('an object');
      const out = [];
      for (const k of Object.keys(v)) if (!(k in spec.properties)) out.push(`${path}: unknown property "${k}"`);
      for (const [k, sub] of Object.entries(spec.properties)) {
        if (!(k in v) || v[k] === null) out.push(`${path}.${k} is missing`);
        else out.push(...checkValue(sub, v[k], `${path}.${k}`));
      }
      return out;
    }
    default:
      return [`${path}: unknown type ${spec.type}`];
  }
}

/**
 * The literal pieces of a value that should be visible in the cited text.
 * `opaque` = the value cannot be checked literally (booleans), so a note is needed.
 */
export function literalParts(spec, value) {
  const parts = { numbers: [], strings: [], opaque: false };
  const walk = (s, v) => {
    if (v === null || v === undefined) return;
    if (s.multiple) {
      for (const x of v) walk({ ...s, multiple: false }, x);
      return;
    }
    switch (s.type) {
      case 'number':
      case 'integer':
        parts.numbers.push(v);
        break;
      case 'range':
        if (isNum(v.min)) parts.numbers.push(v.min);
        if (isNum(v.max)) parts.numbers.push(v.max);
        break;
      case 'string':
        parts.strings.push(v);
        break;
      case 'enum':
        parts.strings.push(String(v).replace(/_/g, ' '));
        break;
      case 'reference':
        for (const k of REFERENCE_KEYS) if (typeof v[k] === 'string') parts.strings.push(v[k]);
        break;
      case 'object':
        for (const [k, sub] of Object.entries(s.properties)) walk(sub, v[k]);
        break;
      default:
        parts.opaque = true;
    }
  };
  walk(spec, value);
  return parts;
}

// ------------------------------------------------------------------ display

const GLUED_UNITS = new Set(['%', '°', 'deg']);

export function withUnit(text, unit) {
  if (!unit) return text;
  if (unit === 'deg') return `${text}°`;
  return GLUED_UNITS.has(unit) ? `${text}${unit}` : `${text} ${unit}`;
}

/** Human-readable rendering of a typed value (viewer, CSV reference cells). */
export function formatValue(spec, value, { unit = true } = {}) {
  if (value === null || value === undefined) return '—';
  if (!spec) return typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (spec.multiple && Array.isArray(value)) {
    const one = { ...spec, multiple: false };
    // Symbols like ° and % go on every item ("-45°, 45°"); word units once at the end ("43, 46 dBm").
    if (unit && GLUED_UNITS.has(spec.unit)) return value.map((v) => formatValue(one, v)).join(', ');
    const inner = value.map((v) => formatValue(one, v, { unit: false })).join(', ');
    return unit ? withUnit(inner, spec.unit) : inner;
  }
  const u = (t) => (unit ? withUnit(t, spec.unit) : t);
  switch (spec.type) {
    case 'number':
    case 'integer':
      return u(String(value));
    case 'boolean':
      return value ? 'yes' : 'no';
    case 'range': {
      const hasMin = isNum(value.min);
      const hasMax = isNum(value.max);
      if (hasMin && hasMax) {
        const lo = value.minExclusive ? '>' : '';
        const hi = value.maxExclusive ? ' (excl.)' : '';
        return u(`${lo}${value.min}–${value.max}${hi}`);
      }
      if (hasMin) return u(`${value.minExclusive ? '>' : '≥'} ${value.min}`);
      return u(`${value.maxExclusive ? '<' : '≤'} ${value.max}`);
    }
    case 'reference': {
      let s = [value.publisher, value.document].filter(Boolean).join(' ');
      if (value.version) s += ` v${value.version.replace(/^v\.?/i, '')}`;
      if (value.section) s += /^\d/.test(value.section) ? ` § ${value.section}` : `, ${value.section}`;
      if (value.title) s += ` (${value.title})`;
      return s;
    }
    case 'object':
      return Object.entries(spec.properties)
        .map(([k, sub]) => `${k} = ${formatValue(sub, value[k])}`)
        .join(', ');
    default:
      return String(value);
  }
}

/** Short description of a type spec, e.g. "number [dBm]", "range⟨integer⟩", "enum: linear | circular". */
export function describeType(spec) {
  if (!spec) return '';
  let s = spec.type;
  if (spec.type === 'range') s += `⟨${spec.of ?? 'number'}⟩`;
  if (spec.type === 'enum') s += `: ${spec.values.join(' | ')}`;
  if (spec.type === 'object') s += ` {${Object.keys(spec.properties).join(', ')}}`;
  if (spec.multiple) s = `list of ${s}`;
  if (spec.unit) s += ` [${spec.unit}]`;
  if (spec.min !== undefined || spec.max !== undefined) s += ` (${spec.min ?? '−∞'}…${spec.max ?? '∞'})`;
  return s;
}

// ------------------------------------------------------------------ flat export (CSV)

/** Columns for one field: [{ header, get(value) }]. Ranges and objects are split into sub-columns. */
export function columnsFor(spec, id) {
  const head = (name, unit) => (unit ? `${name} [${unit}]` : name);
  if (spec.multiple) {
    return [{ header: head(id, spec.unit), get: (v) => (Array.isArray(v) ? v.map((x) => scalarCell({ ...spec, multiple: false }, x)).join('; ') : '') }];
  }
  switch (spec.type) {
    case 'range':
      return [
        { header: head(`${id}.min`, spec.unit), get: (v) => (isNum(v?.min) ? v.min : '') },
        { header: head(`${id}.max`, spec.unit), get: (v) => (isNum(v?.max) ? v.max : '') },
        { header: `${id}.minExclusive`, get: (v) => (v ? Boolean(v.minExclusive) : '') },
        { header: `${id}.maxExclusive`, get: (v) => (v ? Boolean(v.maxExclusive) : '') },
      ];
    case 'object':
      return Object.entries(spec.properties).flatMap(([k, sub]) =>
        columnsFor(sub, `${id}.${k}`).map((c) => ({ header: c.header, get: (v) => (v ? c.get(v[k]) : '') })),
      );
    default:
      return [{ header: head(id, spec.unit), get: (v) => scalarCell(spec, v) }];
  }
}

function scalarCell(spec, v) {
  if (v === null || v === undefined) return '';
  if (spec.type === 'reference' || spec.type === 'range' || spec.type === 'object') return formatValue(spec, v, { unit: false });
  return v;
}

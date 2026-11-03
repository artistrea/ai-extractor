// Typed values for extraction fields, described with JSON Schema (draft 2020-12).
//
// Every extraction declares its fields once: { id, name, unit?, schema }. `schema` is a JSON Schema
// for the field's non-null value; every record then gives a value matching it, so the output can be
// loaded straight into a simulation or a spreadsheet without another (AI or regex) pass over strings.
//
// Validation itself (Ajv) lives in src/schema.js (Node only). This module has no imports: the viewer
// loads it too (served at /lib/types.js). It only *reads* schemas to know how to render a value,
// which parts of it must appear in the cited text, and how to split it into CSV columns.
//
// Shared definitions (schema/defs.schema.json), referenced with $ref:
//   ai-extractor:range           { "min": 0.5, "max": 5 }   { "min": 3, "max": null, "minExclusive": true }  (> 3)
//   ai-extractor:integer-range   same, integer bounds
//   ai-extractor:reference       { "publisher": "3GPP", "document": "TS 36.104", "version": "11.2.0", "section": "6.6.2" }
//
// Examples of field schemas:
//   { "type": "number", "minimum": 0 }                                    46
//   { "type": "integer", "minimum": 1 }                                   3
//   { "enum": ["linear", "circular"] }                                    "linear"
//   { "type": "array", "items": { "type": "number" }, "minItems": 1 }     [-45, 45]
//   { "type": "object", "properties": { "ka": { "type": "number" } } }    { "ka": 0.7 }
//   { "$ref": "ai-extractor:range", "properties": { "min": { "minimum": 0 } } }

export const DEF_PREFIX = 'ai-extractor:';
export const DEFS = ['range', 'integer-range', 'reference'];
export const REFERENCE_KEYS = ['publisher', 'document', 'version', 'section', 'title', 'url'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Units are a separate machine-readable token: "dBm", "dB/dB", "%", "deg", "cells/macro_cell". */
export function isValidUnit(unit) {
  return typeof unit === 'string' && /^[^\s()[\]{},;]+$/.test(unit);
}

// ------------------------------------------------------------------ reading schemas

function pointer(root, ref) {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return undefined;
  let node = root;
  for (const raw of ref.slice(2).split('/')) {
    const key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    if (node === null || typeof node !== 'object' || !(key in node)) return undefined;
    node = node[key];
  }
  return node;
}

/**
 * What a schema describes, as far as rendering/literal checks care:
 * { kind, unit, schema, root, values?, integer?, properties?, items? }
 * kind: number | integer | boolean | string | enum | range | reference | object | array | unknown
 * (unknown = oneOf, free-form objects, …: values are walked generically).
 */
export function shapeOf(schema, root = schema, depth = 0) {
  const base = { kind: 'unknown', unit: null, schema, root };
  if (!isObj(schema) || depth > 32) return base;
  const unit = typeof schema.unit === 'string' ? schema.unit : null;
  const out = (o) => ({ ...base, unit, ...o });
  const ref = schema.$ref;
  if (typeof ref === 'string') {
    if (ref === `${DEF_PREFIX}range`) return out({ kind: 'range', integer: false });
    if (ref === `${DEF_PREFIX}integer-range`) return out({ kind: 'range', integer: true });
    if (ref === `${DEF_PREFIX}reference`) return out({ kind: 'reference' });
    const target = ref.startsWith('#') ? pointer(root, ref) : undefined;
    if (!isObj(target)) return out({});
    const s = shapeOf(target, root, depth + 1);
    return unit ? { ...s, unit } : s;
  }
  if (Array.isArray(schema.enum)) return out({ kind: 'enum', values: schema.enum });
  if ('const' in schema) return out({ kind: 'enum', values: [schema.const] });
  let types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter((t) => t && t !== 'null');
  if (types.length === 2 && types.includes('number') && types.includes('integer')) types = ['number'];
  let type = types.length === 1 ? types[0] : null;
  if (!types.length) type = isObj(schema.properties) ? 'object' : isObj(schema.items) ? 'array' : null;
  switch (type) {
    case 'number':
    case 'integer':
    case 'boolean':
    case 'string':
      return out({ kind: type });
    case 'object':
      return isObj(schema.properties) && Object.keys(schema.properties).length ? out({ kind: 'object', properties: schema.properties }) : out({});
    case 'array':
      return isObj(schema.items) ? out({ kind: 'array', items: schema.items }) : out({});
    default:
      return out({});
  }
}

/** Shape of a sub-schema; `inherit` = unit passed down (array items get the array's / field's unit). */
function sub(parent, schema, inherit = null) {
  const s = shapeOf(schema, parent.root);
  return !s.unit && inherit ? { ...s, unit: inherit } : s;
}

/** Shape of a field's value; the field-level `unit` applies to the value (items of a list, bounds of a range). */
export function fieldShape(field) {
  const s = shapeOf(field?.schema);
  return field?.unit ? { ...s, unit: field.unit } : s;
}

const UNKNOWN = { kind: 'unknown', unit: null, schema: null, root: null };

/** Call fn(shape, value, path) on every leaf of a value, guided by its field schema. */
export function visit(field, value, fn) {
  const go = (shape, v, path) => {
    if (v === null || v === undefined) return;
    if (shape.kind === 'object' && isObj(v)) {
      for (const [k, s] of Object.entries(shape.properties)) go(sub(shape, s), v[k], `${path}.${k}`);
      return;
    }
    if (shape.kind === 'array' && Array.isArray(v)) {
      const it = sub(shape, shape.items, shape.unit);
      v.forEach((x, i) => go(it, x, `${path}[${i}]`));
      return;
    }
    if (shape.kind === 'unknown' && (Array.isArray(v) || isObj(v))) {
      for (const [k, x] of Object.entries(v)) go(UNKNOWN, x, Array.isArray(v) ? `${path}[${k}]` : `${path}.${k}`);
      return;
    }
    fn(shape, v, path);
  };
  go(fieldShape(field), value, 'value');
}

/**
 * The literal pieces of a value that should be visible in the cited text.
 * `opaque` = the value cannot be checked literally (booleans), so a note is needed.
 */
export function literalParts(field, value) {
  const parts = { numbers: [], strings: [], opaque: false };
  visit(field, value, (shape, v) => {
    if (shape.kind === 'range' && isObj(v)) {
      if (isNum(v.min)) parts.numbers.push(v.min);
      if (isNum(v.max)) parts.numbers.push(v.max);
    } else if (shape.kind === 'reference' && isObj(v)) {
      for (const k of REFERENCE_KEYS) if (typeof v[k] === 'string') parts.strings.push(v[k]);
    } else if (typeof v === 'number') {
      parts.numbers.push(v);
    } else if (typeof v === 'string') {
      // enum identifiers like "small_cell" are matched as "small cell"
      parts.strings.push(shape.kind === 'enum' ? v.replace(/_/g, ' ') : v);
    } else {
      parts.opaque = true; // booleans, objects we can't read
    }
  });
  return parts;
}

/** Problems JSON Schema can't express: range min <= max (anywhere in the value). */
export function rangeIssues(field, value) {
  const out = [];
  visit(field, value, (shape, v, path) => {
    if (shape.kind === 'range' && isObj(v) && isNum(v.min) && isNum(v.max) && v.min > v.max) {
      out.push(`${path}: min ${v.min} > max ${v.max}`);
    }
  });
  return out;
}

/**
 * Can `path` (e.g. [] or ["min"] or ["ka"]) inside a field be used as a number in a check?
 * @returns {string|null} why not, or null when it is numeric
 */
export function numericPathProblem(field, path) {
  let shape = fieldShape(field);
  const at = (i) => [field.id, ...path.slice(0, i)].join('.');
  for (let i = 0; i <= path.length; i++) {
    const key = path[i];
    const last = i === path.length;
    switch (shape.kind) {
      case 'number':
      case 'integer':
        return last ? null : `"${at(i)}" is a number; it has no ".${key}"`;
      case 'enum':
        if (!shape.values.every((v) => typeof v === 'number')) return `"${at(i)}" is an enum of strings, not a number`;
        return last ? null : `"${at(i)}" is a number; it has no ".${key}"`;
      case 'range':
        if (last) return `"${at(i)}" is a range; use "${at(i)}.min" or "${at(i)}.max"`;
        if (key !== 'min' && key !== 'max') return `"${at(i)}" is a range; only ".min" and ".max" can be used`;
        return i + 1 === path.length ? null : `"${at(i + 1)}" is a number; it has no ".${path[i + 1]}"`;
      case 'object':
        if (last) return `"${at(i)}" is an object; reference one of its properties (${Object.keys(shape.properties).map((k) => `"${at(i)}.${k}"`).join(', ')})`;
        if (!(key in shape.properties)) return `"${at(i)}" has no property "${key}"`;
        shape = sub(shape, shape.properties[key]);
        break;
      case 'array':
        return `"${at(i)}" is a list; lists can't be used in checks`;
      default:
        return `"${at(i)}" is a ${shape.kind === 'unknown' ? 'value of unsupported shape' : shape.kind}, not a number`;
    }
  }
  return null;
}

/** Read `path` inside a value (undefined/null → null). */
export function valueAtPath(value, path) {
  let v = value;
  for (const k of path) {
    if (!isObj(v)) return null;
    v = v[k];
  }
  return v === undefined ? null : v;
}

// ------------------------------------------------------------------ display

const GLUED_UNITS = new Set(['%', '°', 'deg']);

export function withUnit(text, unit) {
  if (!unit) return text;
  if (unit === 'deg') return `${text}°`;
  return GLUED_UNITS.has(unit) ? `${text}${unit}` : `${text} ${unit}`;
}

function generic(v) {
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

function fmt(shape, v, unit = true) {
  if (v === null || v === undefined) return '—';
  const u = (t) => (unit ? withUnit(t, shape.unit) : t);
  switch (shape.kind) {
    case 'number':
    case 'integer':
      return typeof v === 'number' ? u(String(v)) : generic(v);
    case 'boolean':
      return typeof v === 'boolean' ? (v ? 'yes' : 'no') : generic(v);
    case 'enum':
    case 'string':
      return typeof v === 'number' ? u(String(v)) : generic(v);
    case 'range': {
      if (!isObj(v)) return generic(v);
      const hasMin = isNum(v.min);
      const hasMax = isNum(v.max);
      if (hasMin && hasMax) return u(`${v.minExclusive ? '>' : ''}${v.min}–${v.max}${v.maxExclusive ? ' (excl.)' : ''}`);
      if (hasMin) return u(`${v.minExclusive ? '>' : '≥'} ${v.min}`);
      if (hasMax) return u(`${v.maxExclusive ? '<' : '≤'} ${v.max}`);
      return generic(v);
    }
    case 'reference': {
      if (!isObj(v)) return generic(v);
      let s = [v.publisher, v.document].filter(Boolean).join(' ');
      if (v.version) s += ` v${String(v.version).replace(/^v\.?/i, '')}`;
      if (v.section) s += /^\d/.test(v.section) ? ` § ${v.section}` : `, ${v.section}`;
      if (v.title) s += ` (${v.title})`;
      return s;
    }
    case 'object':
      if (!isObj(v)) return generic(v);
      return Object.entries(shape.properties)
        .filter(([k]) => k in v)
        .map(([k, s]) => `${k} = ${fmt(sub(shape, s), v[k])}`)
        .join(', ');
    case 'array': {
      if (!Array.isArray(v)) return generic(v);
      const it = sub(shape, shape.items, shape.unit);
      // Symbols like ° and % go on every item ("-45°, 45°"); word units once at the end ("43, 46 dBm").
      if (unit && GLUED_UNITS.has(it.unit)) return v.map((x) => fmt(it, x)).join(', ');
      const inner = v.map((x) => fmt(it, x, false)).join(', ');
      return unit ? withUnit(inner, it.unit) : inner;
    }
    default:
      return generic(v);
  }
}

/** Human-readable rendering of a typed value (viewer, CSV cells). `field` = { schema, unit }. */
export function formatValue(field, value, { unit = true } = {}) {
  if (value === null || value === undefined) return '—';
  if (!field?.schema) return generic(value);
  return fmt(fieldShape(field), value, unit);
}

function bounds(schema) {
  const b = [];
  if (isNum(schema.minimum)) b.push(`≥ ${schema.minimum}`);
  if (isNum(schema.exclusiveMinimum)) b.push(`> ${schema.exclusiveMinimum}`);
  if (isNum(schema.maximum)) b.push(`≤ ${schema.maximum}`);
  if (isNum(schema.exclusiveMaximum)) b.push(`< ${schema.exclusiveMaximum}`);
  return b.length ? ` ${b.join(', ')}` : '';
}

function describe(shape) {
  switch (shape.kind) {
    case 'number':
    case 'integer':
      return shape.kind + bounds(shape.schema);
    case 'range':
      return `range⟨${shape.integer ? 'integer' : 'number'}⟩`;
    case 'enum':
      return `enum: ${shape.values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' | ')}`;
    case 'object':
      return `object {${Object.keys(shape.properties).join(', ')}}`;
    case 'array':
      return `list of ${describe(sub(shape, shape.items))}`;
    case 'unknown':
      return 'JSON Schema';
    default:
      return shape.kind;
  }
}

/** Short description of a field's type, e.g. "number ≥ 0 [m]", "range⟨integer⟩ [km]", "enum: linear | circular". */
export function describeType(field) {
  if (!field?.schema) return '';
  const shape = fieldShape(field);
  return describe(shape) + (shape.unit ? ` [${shape.unit}]` : '');
}

// ------------------------------------------------------------------ flat export (CSV)

const head = (name, unit) => (unit ? `${name} [${unit}]` : name);

function cell(shape, v) {
  if (v === null || v === undefined) return '';
  return typeof v === 'object' ? fmt(shape, v, false) : v;
}

function columns(shape, id) {
  switch (shape.kind) {
    case 'range':
      return [
        { header: head(`${id}.min`, shape.unit), get: (v) => (isNum(v?.min) ? v.min : '') },
        { header: head(`${id}.max`, shape.unit), get: (v) => (isNum(v?.max) ? v.max : '') },
        { header: `${id}.minExclusive`, get: (v) => (isObj(v) ? Boolean(v.minExclusive) : '') },
        { header: `${id}.maxExclusive`, get: (v) => (isObj(v) ? Boolean(v.maxExclusive) : '') },
      ];
    case 'object':
      return Object.entries(shape.properties).flatMap(([k, s]) =>
        columns(sub(shape, s), `${id}.${k}`).map((c) => ({ header: c.header, get: (v) => (isObj(v) ? c.get(v[k]) : '') })),
      );
    case 'array': {
      const it = sub(shape, shape.items, shape.unit);
      return [{ header: head(id, it.unit), get: (v) => (Array.isArray(v) ? v.map((x) => cell(it, x)).join('; ') : '') }];
    }
    default:
      return [{ header: head(id, shape.unit), get: (v) => cell(shape, v) }];
  }
}

/** Columns for one field: [{ header, get(value) }]. Ranges and objects are split into sub-columns. */
export function columnsFor(field, id = field.id) {
  return columns(fieldShape(field), id);
}

// ------------------------------------------------------------------ parsing typed input (viewer)

// No decimal comma: "1,000" would silently become 1.
const NUM = String.raw`[-+−]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?`;
const toNum = (t) => Number(String(t).replace('−', '-'));

function stripUnit(text, unit) {
  const t = text.trim();
  if (!unit) return t;
  const u = unit === 'deg' ? '(?:deg|°)' : unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return t.replace(new RegExp(String.raw`\s*${u}$`), '').trim();
}

function parseNumber(shape, text) {
  const t = stripUnit(text, shape.unit);
  if (!new RegExp(`^${NUM}$`, 'i').test(t)) return { error: `expected a number${shape.unit ? ` (in ${shape.unit})` : ''}` };
  const n = toNum(t);
  if (shape.kind === 'integer' && !Number.isInteger(n)) return { error: 'expected an integer' };
  return { value: n };
}

function parseRange(shape, text) {
  const t = stripUnit(text, shape.unit);
  const n = `(${NUM})`;
  let m;
  const out = (o) => (shape.integer && [o.min, o.max].some((x) => x !== null && !Number.isInteger(x)) ? { error: 'expected integer bounds' } : { value: o });
  if ((m = new RegExp(`^${n}\\s*(?:–|—|-|to|\\.\\.)\\s*${n}$`, 'i').exec(t))) return out({ min: toNum(m[1]), max: toNum(m[2]) });
  if ((m = new RegExp(`^(>=|≥|>)\\s*${n}$`).exec(t))) return out({ min: toNum(m[2]), max: null, ...(m[1] === '>' ? { minExclusive: true } : {}) });
  if ((m = new RegExp(`^(<=|≤|<)\\s*${n}$`).exec(t))) return out({ min: null, max: toNum(m[2]), ...(m[1] === '<' ? { maxExclusive: true } : {}) });
  if ((m = new RegExp(`^${n}$`).exec(t))) return out({ min: toNum(m[1]), max: toNum(m[1]) });
  return { error: 'expected a range like "3–5", "≥ 3" or "< 5"' };
}

function parseShape(shape, text) {
  const t = text.trim();
  switch (shape.kind) {
    case 'number':
    case 'integer':
      return parseNumber(shape, t);
    case 'boolean':
      if (/^(yes|true|y)$/i.test(t)) return { value: true };
      if (/^(no|false|n)$/i.test(t)) return { value: false };
      return { error: 'expected yes or no' };
    case 'string':
      return t ? { value: t } : { error: 'empty' };
    case 'enum': {
      const norm = (v) => String(v).toLowerCase().replace(/[\s_-]+/g, '_');
      const hit = shape.values.find((v) => (typeof v === 'number' ? v === toNum(stripUnit(t, shape.unit)) : norm(v) === norm(t)));
      return hit !== undefined ? { value: hit } : { error: `expected one of ${shape.values.join(', ')}` };
    }
    case 'range':
      return parseRange(shape, t);
    case 'array': {
      const it = sub(shape, shape.items, shape.unit);
      const parts = stripUnit(t, it.kind === 'number' || it.kind === 'integer' ? it.unit : null).split(/\s*[;,]\s*/).filter(Boolean);
      const values = [];
      for (const p of parts) {
        const r = parseShape(it, p);
        if (r.error) return { error: `item "${p}": ${r.error}` };
        values.push(r.value);
      }
      return values.length ? { value: values } : { error: 'empty list' };
    }
    default:
      return { error: 'type this value as JSON' };
  }
}

/**
 * Read a value typed by a person for a field: "46 dBm" → 46, "3–5" → { min: 3, max: 5 }, "yes" → true,
 * "43, 46" → [43, 46]. Text starting with { [ or " is read as JSON. The server validates the result against
 * the field's schema (src/schema.js), so this only needs to get the shape right.
 * @returns {{ value: unknown } | { error: string }}
 */
export function parseValue(field, text) {
  const t = String(text ?? '').trim();
  if (!t) return { error: 'empty' };
  if (/^[[{"]/.test(t)) {
    try {
      return { value: JSON.parse(t) };
    } catch (e) {
      return { error: `not valid JSON (${e.message})` };
    }
  }
  return parseShape(fieldShape(field), t);
}

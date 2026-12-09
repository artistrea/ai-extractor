// Export a validated extraction as typed data for downstream tools (simulations, spreadsheets).
//
// JSON: { document, fields: [{ id, name, unit, schema }], records: [{ id, group, label, values: { field: typedValue|null },
//          status: { field: status }, claims: { field: claimId } }] }  — values are exactly the typed values from
//          extraction.json; `claims` traces each value back to the claim (and its citations) it came from.
// CSV:  one row per record; ranges/objects split into sub-columns; units in the header ("antenna_height [m]").
// Schema: a standalone JSON Schema (2020-12) for the JSON export, so consumers can generate types
//         (datamodel-code-generator → pydantic, json-schema-to-typescript, …) or validate it.

import { columnsFor, DEF_PREFIX } from './types.js';
import { loadDefs } from './schema.js';
import { STATUSES } from './validate.js';

export function exportData(review) {
  return {
    title: review.title,
    document: {
      title: review.document.title ?? null,
      file: review.document.file ?? null,
      origin: review.document.origin ?? null,
      sha256: review.document.sha256,
    },
    validatedAt: review.validatedAt,
    summary: review.summary,
    fields: review.fields,
    records: review.records.map((r) => {
      const byId = new Map(r.attributes.map((a) => [a.id, a]));
      const values = {};
      const status = {};
      const claims = {};
      // typed records (extractions with targets) only have their type's fields
      for (const f of r.type ? review.fields.filter((x) => x.type === r.type) : review.fields) {
        const a = byId.get(f.id);
        values[f.id] = a && a.status !== 'flagged' ? a.value : null;
        status[f.id] = a ? a.status : 'missing';
        claims[f.id] = a?.claim ?? null;
      }
      return { id: r.id, group: r.group, label: r.label, ...(r.type ? { type: r.type } : {}), values, status, claims };
    }),
    // extractions with targets: the target documents (src/outputs.js)
    ...(review.outputs ? { outputs: review.outputs.map(({ id, record, type, value, errors }) => ({ id, record, type, value, errors })) } : {}),
  };
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV and the export schema assume one set of fields for every record; typed records get YAML outputs instead. */
function flatOnly(review, what) {
  if (review.targets) throw new Error(`${what} export is not available for extractions with "targets" (typed records); use --format json`);
}

export function exportCsv(review) {
  flatOnly(review, 'CSV');
  const data = exportData(review);
  const cols = [
    { header: 'record', get: (r) => r.id },
    { header: 'group', get: (r) => r.group },
    { header: 'label', get: (r) => r.label },
    ...data.fields.flatMap((f) => columnsFor(f, f.id).map((c) => ({ header: c.header, get: (r) => c.get(r.values[f.id]) }))),
  ];
  const lines = [cols.map((c) => csvCell(c.header)).join(',')];
  for (const r of data.records) lines.push(cols.map((c) => csvCell(c.get(r))).join(','));
  return lines.join('\n') + '\n';
}

const clone = (v) => JSON.parse(JSON.stringify(v));

function hasLocalRef(node) {
  if (Array.isArray(node)) return node.some(hasLocalRef);
  if (node === null || typeof node !== 'object') return false;
  return Object.entries(node).some(([k, v]) => (k === '$ref' && typeof v === 'string' && v.startsWith('#')) || hasLocalRef(v));
}

/**
 * Copy a field schema into the export schema: ai-extractor:* refs point at the inlined defs,
 * local refs ("#/…") are re-rooted at `base` (where the field schema is moved to).
 */
function relocate(node, base, used) {
  if (Array.isArray(node)) return node.map((x) => relocate(x, base, used));
  if (node === null || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === '$schema' || k === '$id') continue; // only valid at a resource root
    if (k === '$ref' && typeof v === 'string') {
      if (v.startsWith(DEF_PREFIX)) {
        const name = v.slice(DEF_PREFIX.length);
        used.add(name);
        out[k] = `#/$defs/${name}`;
      } else out[k] = v.startsWith('#') ? `${base}${v.slice(1)}` : v;
    } else out[k] = relocate(v, base, used);
  }
  return out;
}

/** JSON Schema describing exportData(review) for this extraction (defs inlined, works offline). */
export function exportSchema(review) {
  flatOnly(review, 'Schema');
  const defs = loadDefs().$defs;
  const used = new Set();
  const $defs = {};
  const valueProps = {};
  for (const f of review.fields) {
    let schema;
    if (hasLocalRef(f.schema)) {
      const key = `field_${f.id}`;
      $defs[key] = relocate(f.schema, `#/$defs/${key}`, used);
      schema = { $ref: `#/$defs/${key}` };
    } else schema = relocate(f.schema, '#', used);
    const desc = [f.description, f.unit ? `Unit: ${f.unit}.` : null, 'null when not found, not applicable or flagged in review.'].filter(Boolean).join(' ');
    valueProps[f.id] = { title: f.name, description: desc, ...(f.unit ? { unit: f.unit } : {}), anyOf: [schema, { type: 'null' }] };
  }
  for (const name of used) {
    if (!defs[name]) continue; // unknown def: the field failed validation already
    const { $id, ...def } = defs[name];
    $defs[name] = def;
  }
  const ids = review.fields.map((f) => f.id);
  const nullableString = { type: ['string', 'null'] };
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: review.title ?? 'Extraction',
    description: `Typed export of an ai-extractor review (${review.document.title ?? review.document.file ?? 'document'}). "unit" is an annotation keyword: register it in strict validators (Ajv: addKeyword("unit")).`,
    type: 'object',
    required: ['records'],
    properties: {
      title: nullableString,
      document: {
        type: 'object',
        properties: { title: nullableString, file: nullableString, origin: nullableString, sha256: { type: 'string' } },
      },
      validatedAt: { type: 'string' },
      summary: { type: 'object' },
      fields: {
        type: 'array',
        description: 'Field declarations from extraction.json ({ id, name, unit, schema }).',
        items: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      },
      records: {
        type: 'array',
        items: {
          title: 'Record',
          type: 'object',
          required: ['id', 'label', 'values', 'status', 'claims'],
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            group: nullableString,
            label: { type: 'string' },
            values: { title: 'Values', type: 'object', required: ids, additionalProperties: false, properties: valueProps },
            status: {
              title: 'Status',
              type: 'object',
              required: ids,
              additionalProperties: false,
              properties: Object.fromEntries(ids.map((id) => [id, { $ref: '#/$defs/status' }])),
            },
            claims: {
              title: 'Claims',
              description: 'Id of the claim (in extraction.json / review.json) each value comes from.',
              type: 'object',
              required: ids,
              additionalProperties: false,
              properties: Object.fromEntries(ids.map((id) => [id, nullableString])),
            },
          },
        },
      },
    },
    $defs: { ...$defs, status: { title: 'AttributeStatus', enum: [...STATUSES, 'missing'] } },
  };
}

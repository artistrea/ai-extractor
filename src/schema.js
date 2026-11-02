// JSON Schema validation of field declarations and values (Ajv, draft 2020-12). Node only;
// the browser-safe schema readers (rendering, literal parts, CSV columns) are in src/types.js.

import fs from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { fieldShape, isValidUnit, rangeIssues } from './types.js';

const DEFS_PATH = new URL('../schema/defs.schema.json', import.meta.url);
const UNIT_PATTERN = '^[^\\s()\\[\\]{},;]+$';

/** Keys allowed in a field declaration. */
export const FIELD_KEYS = ['id', 'name', 'description', 'unit', 'schema'];

let defs;
/** schema/defs.schema.json (shared ai-extractor:range / integer-range / reference definitions). */
export function loadDefs() {
  defs ??= JSON.parse(fs.readFileSync(DEFS_PATH, 'utf8'));
  return defs;
}

/** A configured Ajv: strict (unknown keywords are errors), `unit` annotation keyword, shared defs. */
export function createAjv() {
  // strictTypes is off: `{"$ref": "ai-extractor:range", "properties": {…}}` and anyOf branches
  // without "type" are normal JSON Schema; everything else in strict mode stays on.
  const ajv = new Ajv2020({ strict: true, strictTypes: false, allErrors: true, verbose: true });
  ajv.addKeyword({ keyword: 'unit', metaSchema: { type: 'string', pattern: UNIT_PATTERN } });
  ajv.addSchema(loadDefs());
  return ajv;
}

let shared;
const compiled = new WeakMap();

/**
 * Compile a field's schema. Problems with the declaration itself are returned as `errors`
 * (structural errors in extraction.json); `validate` is null then.
 * @returns {{ validate: Function|null, errors: string[] }}
 */
export function compileField(field) {
  const errors = [];
  for (const k of Object.keys(field)) {
    if (!FIELD_KEYS.includes(k)) errors.push(`unknown key "${k}" (a field is { ${FIELD_KEYS.join(', ')} }; put type constraints in "schema")`);
  }
  if (field.schema === null || typeof field.schema !== 'object' || Array.isArray(field.schema)) {
    errors.push('"schema" must be a JSON Schema object for the value, e.g. {"type": "number"}');
    return { validate: null, errors };
  }
  if (field.unit !== undefined && field.unit !== null) {
    if (!isValidUnit(field.unit)) {
      errors.push(`unit ${JSON.stringify(field.unit)} must be a single token (no spaces or brackets); put qualifiers in the field name or a note`);
    }
    const kind = fieldShape({ schema: field.schema }).kind;
    if (['boolean', 'string', 'reference', 'object'].includes(kind) || (kind === 'enum' && !fieldShape(field).values.every((v) => typeof v === 'number'))) {
      errors.push(`"unit" does not apply to a ${kind} value${kind === 'object' ? ' (put "unit" on the numeric properties of the schema)' : ''}`);
    }
  }
  let validate = compiled.get(field.schema) ?? null;
  if (!validate) {
    try {
      shared ??= createAjv();
      validate = shared.compile(field.schema);
      compiled.set(field.schema, validate);
    } catch (e) {
      errors.push(`invalid schema: ${e.message}`);
      validate = null;
    }
  }
  return { validate: errors.length ? null : validate, errors };
}

const j = (v) => JSON.stringify(v);

function at(instancePath) {
  return (
    'value' +
    instancePath.replace(/\/([^/]*)/g, (_, raw) => {
      const k = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      return /^\d+$/.test(k) ? `[${k}]` : `.${k}`;
    })
  );
}

/** Ajv errors → readable lines: `value.min must be >= 0 (minimum)`. */
export function formatErrors(errors = []) {
  const groups = errors.filter((e) => e.keyword === 'anyOf' || e.keyword === 'oneOf');
  // Branch errors of a failed anyOf/oneOf are noise; the group error summarizes them.
  const kept = errors.filter((e) => !groups.some((g) => g !== e && e.schemaPath.startsWith(`${g.schemaPath}/`)));
  return kept.map((e) => {
    let msg = e.message;
    switch (e.keyword) {
      case 'type':
        msg += ` (got ${j(e.data)})`;
        break;
      case 'enum':
        msg += `: ${e.params.allowedValues.map(j).join(', ')} (got ${j(e.data)})`;
        break;
      case 'const':
        msg += ` ${j(e.params.allowedValue)} (got ${j(e.data)})`;
        break;
      case 'additionalProperties':
        msg += ` (${j(e.params.additionalProperty)})`;
        break;
      case 'anyOf':
      case 'oneOf': {
        const desc = e.parentSchema?.description;
        const branches = errors.filter((x) => x !== e && x.schemaPath.startsWith(`${e.schemaPath}/`)).map((x) => `${at(x.instancePath)} ${x.message}`);
        msg = desc ? `${msg}: ${desc}` : `${msg} (${branches.join('; ')})`;
        break;
      }
    }
    return `${at(e.instancePath)} ${msg} (${e.keyword})`;
  });
}

/** Problems with a (non-null) value against its field (make the attribute "flagged"). */
export function checkFieldValue(field, value) {
  const validate = compiled.get(field.schema) ?? compileField(field).validate;
  if (!validate) return [];
  if (!validate(value)) return formatErrors(validate.errors);
  return rangeIssues(field, value);
}

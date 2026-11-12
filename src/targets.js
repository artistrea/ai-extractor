// Target schemas: extract into parts of an existing JSON Schema (e.g. a simulator's input file).
//
// extraction.json declares `targets: [{ id, schema: "targets/<file>.schema.json" }]` (a copy kept in the
// extraction folder) and types its records with `type: "<target id>#<JSON pointer>"`, e.g.
// "sharc#/$defs/orbit". For a record type, every property whose schema is not an object (or an array of
// objects) is a field, id "<short type>.<property>" (short type = last pointer segment, e.g.
// "orbit.inclination_deg"); object properties are child records (`children`). The target's `required`
// says which properties a record must give. Browser-safe except loadTargets (Node, reads files).

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const TARGET_KEYS = ['id', 'schema'];
/** Keywords that only describe a schema; a $ref with only these beside it is merged into its target. */
const ANNOTATIONS = new Set(['title', 'description', '$comment', 'default', 'examples', 'unit', 'deprecated', 'readOnly', 'writeOnly']);

function decode(seg) {
  return decodeURIComponent(seg).replace(/~1/g, '/').replace(/~0/g, '~');
}
const encode = (key) => String(key).replace(/~/g, '~0').replace(/\//g, '~1');

/** Node at a JSON pointer ("#/$defs/orbit") inside `root`, or undefined. */
export function atPointer(root, pointer) {
  if (pointer === '#' || pointer === '') return root;
  if (!pointer.startsWith('#/')) return undefined;
  let node = root;
  for (const seg of pointer.slice(2).split('/')) {
    const key = decode(seg);
    if (!isObj(node) && !Array.isArray(node)) return undefined;
    if (!(key in node)) return undefined;
    node = node[key];
  }
  return node;
}

/** Follow local $refs from `pointer` until a schema without one: { pointer, schema } or { error }. */
function follow(root, pointer) {
  const seen = new Set();
  let p = pointer;
  for (;;) {
    const s = atPointer(root, p);
    if (!isObj(s)) return { error: `${p} is not a schema in the target` };
    if (typeof s.$ref !== 'string') return { pointer: p, schema: s };
    if (!s.$ref.startsWith('#')) return { pointer: p, schema: s };
    if (seen.has(p)) return { error: `$ref cycle at ${p}` };
    seen.add(p);
    p = s.$ref;
  }
}

/**
 * Copy of a schema with every local $ref replaced by what it points to, so it stands on its own
 * (Ajv compiles it without the target, the viewer's shapeOf reads it). A $ref with only annotations
 * beside it is merged ({ ...target, ...annotations }); with other keywords it becomes allOf.
 * ai-extractor:* refs are kept (the shared Ajv knows them); other external refs are an error.
 */
export function inlineRefs(schema, root, errors, where, stack = []) {
  if (Array.isArray(schema)) return schema.map((s) => inlineRefs(s, root, errors, where, stack));
  if (!isObj(schema)) return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$id' || k === '$schema' || k === '$defs' || k === 'definitions' || k === '$ref') continue;
    // keys of these maps are names, not keywords
    out[k] = ['properties', 'patternProperties', 'dependentSchemas'].includes(k) && isObj(v)
      ? Object.fromEntries(Object.entries(v).map(([n, s]) => [n, inlineRefs(s, root, errors, where, stack)]))
      : inlineRefs(v, root, errors, where, stack);
  }
  const ref = schema.$ref;
  if (typeof ref !== 'string') return out;
  if (ref.startsWith('ai-extractor:')) return { $ref: ref, ...out };
  if (!ref.startsWith('#')) {
    errors.push(`${where}: external $ref ${JSON.stringify(ref)} is not supported (only refs inside the target file)`);
    return out;
  }
  if (stack.includes(ref)) {
    errors.push(`${where}: recursive $ref ${JSON.stringify(ref)} in a field schema is not supported`);
    return out;
  }
  const target = atPointer(root, ref);
  if (!isObj(target)) {
    errors.push(`${where}: $ref ${JSON.stringify(ref)} does not point at a schema in the target`);
    return out;
  }
  const inner = inlineRefs(target, root, errors, where, [...stack, ref]);
  if (Object.keys(out).every((k) => ANNOTATIONS.has(k))) return { ...inner, ...out };
  return { allOf: [inner], ...out };
}

const typesOf = (s) => (Array.isArray(s.type) ? s.type : s.type === undefined ? [] : [s.type]);
const objectLike = (s) => typesOf(s).includes('object') || (!typesOf(s).length && isObj(s.properties));
const arrayLike = (s) => typesOf(s).includes('array') || (!typesOf(s).length && 'items' in s);

/**
 * How a property of a record type is filled: a field (value from a claim) or child record(s).
 * @returns {{ kind: 'field' } | { kind: 'child'|'children', type: pointer } | { error }}
 */
function propertyKind(root, pointer) {
  const r = follow(root, pointer);
  if (r.error) return r;
  if (objectLike(r.schema)) return { kind: 'child', type: r.pointer };
  if (arrayLike(r.schema) && isObj(r.schema.items)) {
    const it = follow(root, `${r.pointer}/items`);
    if (it.error) return it;
    if (objectLike(it.schema)) return { kind: 'children', type: it.pointer };
  }
  return { kind: 'field' };
}

/** "#/$defs/orbit" → "orbit"; "#/$defs/gso_link/properties/earth_station" → "earth_station". */
export function shortTypeName(pointer) {
  const segs = pointer.split('/');
  return decode(segs[segs.length - 1] || 'root');
}

/**
 * Check the `targets` declaration against the loaded schemas.
 * @param list     extraction.targets
 * @param loaded   Map(target id → { schema, sha256, file })
 * @returns Map(target id → { id, file, schema, sha256, $id, title })
 */
export function declareTargets(list, loaded, errors) {
  const out = new Map();
  if (!Array.isArray(list) || !list.length) {
    errors.push('"targets" must be a non-empty array of { id, schema } (schema = path of the target JSON Schema in the extraction folder)');
    return out;
  }
  list.forEach((t, ti) => {
    const where = `targets[${ti}]`;
    if (!isObj(t) || typeof t.id !== 'string' || !t.id || /[#.\s]/.test(t.id)) {
      errors.push(`${where}: needs a string "id" without "#", "." or spaces`);
      return;
    }
    for (const k of Object.keys(t)) if (!TARGET_KEYS.includes(k)) errors.push(`${where} (${t.id}): unknown key "${k}" (allowed: ${TARGET_KEYS.join(', ')})`);
    if (out.has(t.id)) {
      errors.push(`${where}: duplicate target id "${t.id}"`);
      return;
    }
    const l = loaded?.get(t.id);
    if (!l) {
      errors.push(`${where} (${t.id}): target schema ${JSON.stringify(t.schema)} was not loaded`);
      return;
    }
    if (!isObj(l.schema)) {
      errors.push(`${where} (${t.id}): ${t.schema} must contain a JSON Schema object`);
      return;
    }
    out.set(t.id, { id: t.id, file: t.schema, schema: l.schema, sha256: l.sha256 ?? null, $id: l.schema.$id ?? null, title: l.schema.title ?? null });
  });
  return out;
}

/**
 * Resolve a record type ("sharc#/$defs/orbit") into its fields and child slots. Cached per type string.
 * @returns {{ ref, target, pointer, name, fields: Map(property → field), children: Map(property → { many, type }), required: Set } | null}
 */
export function makeTypeResolver(targets, errors) {
  const cache = new Map();
  const names = new Map(); // short name → type ref
  return (ref, where) => {
    if (cache.has(ref)) return cache.get(ref);
    const m = typeof ref === 'string' ? /^([^#]+)(#.*)$/.exec(ref) : null;
    const target = m && targets.get(m[1]);
    let type = null;
    if (!m) errors.push(`${where}: "type" must be "<target id>#<JSON pointer>", e.g. "${[...targets.keys()][0] ?? 'target'}#/$defs/item"`);
    else if (!target) errors.push(`${where}: unknown target "${m[1]}" in type ${JSON.stringify(ref)}`);
    else {
      const r = follow(target.schema, m[2]);
      if (r.error) errors.push(`${where}: type ${JSON.stringify(ref)}: ${r.error}`);
      else if (!objectLike(r.schema) || !isObj(r.schema.properties)) errors.push(`${where}: type ${JSON.stringify(ref)} is not an object schema with "properties"`);
      else if (r.pointer !== m[2]) errors.push(`${where}: type ${JSON.stringify(ref)} is a $ref; use "${m[1]}${r.pointer}"`);
      else type = buildType(target, ref, r.pointer, r.schema, errors);
    }
    if (type) {
      const other = names.get(type.name);
      if (other && other !== ref) {
        errors.push(`record types ${JSON.stringify(other)} and ${JSON.stringify(ref)} have the same short name "${type.name}" (field ids would clash); this is not supported yet`);
        type = null;
      } else names.set(type.name, ref);
    }
    cache.set(ref, type);
    return type;
  };
}

function buildType(target, ref, pointer, schema, errors) {
  const name = shortTypeName(pointer);
  const fields = new Map();
  const children = new Map();
  for (const [prop, ps] of Object.entries(schema.properties)) {
    const pp = `${pointer}/properties/${encode(prop)}`;
    const kind = propertyKind(target.schema, pp);
    if (kind.error) {
      errors.push(`type ${JSON.stringify(ref)}, property "${prop}": ${kind.error}`);
      continue;
    }
    if (kind.kind !== 'field') {
      children.set(prop, { many: kind.kind === 'children', type: `${target.id}${kind.type}` });
      continue;
    }
    const where = `type ${JSON.stringify(ref)}, property "${prop}"`;
    const inlined = inlineRefs(ps, target.schema, errors, where);
    const { title, description, unit, ...rest } = inlined;
    fields.set(prop, {
      id: `${name}.${prop}`,
      name: typeof title === 'string' ? title : prop,
      ...(typeof description === 'string' ? { description } : {}),
      unit: typeof unit === 'string' ? unit : null,
      // the value schema; "description"/"title" stay on the field, not in the schema
      schema: rest,
      type: ref,
      property: prop,
    });
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((p) => typeof p === 'string') : []);
  // property order of the target (outputs are written in it)
  const order = Object.keys(schema.properties).filter((p) => fields.has(p) || children.has(p));
  return { ref, target: target.id, pointer, name, fields, children, required, order };
}

/** Node only: read and hash the target files of an extraction folder. */
export async function loadTargets(dir, list) {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const crypto = await import('node:crypto');
  const loaded = new Map();
  const errors = [];
  for (const [ti, t] of (Array.isArray(list) ? list : []).entries()) {
    if (!isObj(t) || typeof t.id !== 'string' || typeof t.schema !== 'string') continue; // reported by declareTargets
    const file = path.resolve(dir, t.schema);
    if (path.relative(dir, file).startsWith('..') || path.isAbsolute(t.schema)) {
      errors.push(`targets[${ti}] (${t.id}): "schema" must be a path inside the extraction folder (copy the target schema there, e.g. targets/<name>.schema.json)`);
      continue;
    }
    let bytes;
    try {
      bytes = await fs.readFile(file);
    } catch {
      errors.push(`targets[${ti}] (${t.id}): ${t.schema} not found in the extraction folder`);
      continue;
    }
    try {
      loaded.set(t.id, { schema: JSON.parse(bytes.toString('utf8')), sha256: crypto.createHash('sha256').update(bytes).digest('hex'), file: t.schema });
    } catch (e) {
      errors.push(`targets[${ti}] (${t.id}): ${t.schema} is not valid JSON: ${e.message}`);
    }
  }
  return { loaded, errors };
}

// Declarative cross-field checks (extraction.json "checks"), e.g.
//   { "id": "eirp_budget_10", "expr": "eirp_10 == max_power_10 + antenna_gain - feeder_loss", "tolerance": 0.5 }
// Expressions are parsed by src/expr.js (no eval). A failing check flags every attribute whose value
// it uses: a wrong-cell citation that passes the type checks usually breaks a physical relation.

import { parse, analyze, evaluate, render, fmtNum, ExprError } from './expr.js';
import { numericPathProblem, valueAtPath } from './types.js';

export const CHECK_KEYS = ['id', 'name', 'for', 'expr', 'when', 'tolerance', 'note', 'sources'];
export const CHECK_STATUSES = ['pass', 'fail', 'skipped'];
export const DEFAULT_TOLERANCE = 1e-9;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const split = (name) => {
  const [field, ...path] = name.split('.');
  return { field, path };
};

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Parse and statically check the "checks" array. Problems are structural errors; broken checks are not run.
 * @param list         extraction.checks
 * @param fieldMap     Map(field id → field declaration with `valid`)
 * @param errors       structural error list to append to
 * @param resolve      (sources, where, issues) → resolved citations (same rules as attribute sources)
 * @param scope        typed extractions: (check) → { map: Map(property → field) } | { error } for the check's
 *                     `for` (a record type); refs are then property names. Without it, `for` is an error.
 */
export function compileChecks(list, fieldMap, errors, resolve, { scope = null } = {}) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    errors.push('"checks" must be an array');
    return [];
  }

  const ids = new Set();
  const out = [];
  list.forEach((c, ci) => {
    if (!isObj(c) || typeof c.id !== 'string' || !c.id) {
      errors.push(`checks[${ci}]: needs a string "id"`);
      return;
    }
    const errs = [];
    let fields = fieldMap;
    if (scope) {
      const s = scope(c);
      if (s.error) errs.push(s.error);
      fields = s.map ?? new Map();
    } else if (c.for !== undefined) errs.push('"for" only applies to extractions with "targets" (typed records)');
    const known = [...fields.keys()];
    const unknownField = (id) => {
      const near = known.filter((k) => editDistance(k, id) <= 2 || k.startsWith(id) || id.startsWith(k)).slice(0, 3);
      return `unknown field "${id}"${near.length ? ` (did you mean ${near.map((k) => `"${k}"`).join(', ')}?)` : ''}`;
    };
    const checkRef = (name) => {
      const { field, path } = split(name);
      const f = fields.get(field);
      if (!f) return unknownField(field);
      return f.valid ? numericPathProblem(f, path) : null; // invalid fields are reported already
    };
    const checkPresence = (name, fn) => {
      const { field, path } = split(name);
      if (!fields.has(field)) return unknownField(field);
      if (fn === 'na' && path.length) return `na() takes a field id ("${field}"), not a path`;
      return null;
    };
    if (ids.has(c.id)) errs.push(`duplicate check id "${c.id}"`);
    ids.add(c.id);
    for (const k of Object.keys(c)) if (!CHECK_KEYS.includes(k)) errs.push(`unknown key "${k}" (allowed: ${CHECK_KEYS.join(', ')})`);
    if (c.tolerance !== undefined && !(typeof c.tolerance === 'number' && Number.isFinite(c.tolerance) && c.tolerance >= 0)) {
      errs.push('"tolerance" must be a number >= 0');
    }
    for (const k of ['name', 'note']) if (c[k] !== undefined && typeof c[k] !== 'string') errs.push(`"${k}" must be a string`);
    if (c.sources !== undefined && !Array.isArray(c.sources)) errs.push('"sources" must be an array');

    const compiled = {};
    for (const [key, required] of [
      ['expr', true],
      ['when', false],
    ]) {
      const src = c[key];
      if (src === undefined && !required) continue;
      if (typeof src !== 'string') {
        errs.push(`"${key}" must be a string expression`);
        continue;
      }
      try {
        const ast = parse(src);
        const a = analyze(ast, checkRef, checkPresence);
        errs.push(...a.errors.map((e) => `"${key}": ${e}`));
        if (a.type === 'number') errs.push(`"${key}" must be a comparison or logical expression (true/false), not a number`);
        compiled[key] = { src, ast, refs: a.refs, presence: a.presence };
      } catch (e) {
        if (!(e instanceof ExprError)) throw e;
        errs.push(`"${key}": ${e.message}`);
      }
    }

    const issues = [];
    const sources = resolve(Array.isArray(c.sources) ? c.sources : [], `checks[${ci}]`, issues);
    errs.push(...issues);
    errors.push(...errs.map((e) => `checks[${ci}] (${c.id}): ${e}`));
    if (errs.length) return;

    const fieldsOf = (x) => (x ? [...x.refs, ...x.presence].map((n) => split(n).field) : []);
    const involved = [...new Set([...fieldsOf(compiled.expr), ...fieldsOf(compiled.when)])];
    out.push({
      id: c.id,
      name: c.name ?? c.id,
      for: c.for ?? null,
      expr: compiled.expr,
      when: compiled.when ?? null,
      tolerance: c.tolerance ?? DEFAULT_TOLERANCE,
      note: typeof c.note === 'string' && c.note.trim() ? c.note.trim() : null,
      sources,
      // fields whose values the formula uses (flagged on failure) / every field involved (highlighted)
      valueFields: [...new Set(compiled.expr.refs.map((n) => split(n).field))],
      fields: involved,
      // the same as declared field ids (differ from `fields` when refs are property names of a record type)
      fieldIds: involved.map((k) => fields.get(k)?.id ?? k),
    });
  });
  return out;
}

/** The public description of a compiled check (review.checks). */
export function describeCheck(c) {
  return {
    id: c.id,
    name: c.name,
    for: c.for,
    expr: c.expr.src,
    formula: render(c.expr.ast),
    when: c.when?.src ?? null,
    tolerance: c.tolerance,
    note: c.note,
    sources: c.sources,
    fields: c.fieldIds,
  };
}

const NEGATE = { '==': '≠', '!=': '=', '<': '≥', '<=': '>', '>': '≤', '>=': '<' };
const HOLDS = { '==': '=', '!=': '≠', '<': '<', '<=': '≤', '>': '>', '>=': '≥' };

/** "61 ≠ 46 + 16 − 3 = 59": the formula with values substituted, both sides evaluated. */
function explain(ast, env) {
  const sub = (name) => fmtNum(env.value(name));
  let n = ast;
  while (n.type === 'group') n = n.expr;
  const ok = evaluate(n, env);
  if (n.type !== 'cmp') return { ok, detail: `${render(n, sub)} is ${ok}` };
  const lhs = evaluate(n.left, env);
  const rhs = evaluate(n.right, env);
  const side = (node, v) => {
    const t = render(node, sub);
    return t === fmtNum(v) ? t : `${t} = ${fmtNum(v)}`;
  };
  let op = ok ? HOLDS[n.op] : NEGATE[n.op];
  if (ok && n.op === '==' && lhs !== rhs) op = '≈';
  return { ok, lhs, rhs, detail: `${side(n.left, lhs)} ${op} ${side(n.right, rhs)}` };
}

/**
 * Run compiled checks on one record (mutates attributes: failed checks flag the attributes whose
 * values they use; attributes get `checks: [{ id, status }]`). All checks see the statuses from
 * before any check ran, so results don't depend on check order.
 * @returns per-check results [{ id, status, detail, reason, lhs?, rhs? }]
 */
export function runChecks(attributes, checks) {
  // `key` = the name checks use for an attribute (its property, in a typed record); defaults to the field id
  const byId = new Map(attributes.map((a) => [a.key ?? a.id, a]));
  const env = {
    value: (name) => {
      const { field, path } = split(name);
      return valueAtPath(byId.get(field)?.value, path);
    },
    na: (id) => byId.get(id)?.status === 'not_applicable',
    missing: (name) => {
      const { field, path } = split(name);
      const a = byId.get(field);
      return !a || valueAtPath(a.value, path) === null;
    },
  };
  /** Why the values of `refs` can't be used, or null. */
  const blocker = (refs) => {
    for (const name of refs) {
      const { field, path } = split(name);
      const a = byId.get(field);
      if (!a) return `${field} is missing from the record`;
      if (a.status === 'flagged') return `${field} is flagged`;
      if (typeof valueAtPath(a.value, path) !== 'number') {
        return `${name} is ${a.status === 'not_applicable' ? 'not applicable' : a.status === 'not_found' ? 'not found' : 'null'}`;
      }
    }
    return null;
  };

  const results = checks.map((c) => {
    const run = { ...env, tolerance: c.tolerance };
    if (c.when) {
      const b = blocker(c.when.refs);
      if (b) return { id: c.id, status: 'skipped', reason: `condition can't be evaluated: ${b}` };
      if (!evaluate(c.when.ast, run)) return { id: c.id, status: 'skipped', reason: `condition "${c.when.src}" is false` };
    }
    const b = blocker(c.expr.refs);
    if (b) return { id: c.id, status: 'skipped', reason: b };
    const { ok, detail, lhs, rhs } = explain(c.expr.ast, run);
    return { id: c.id, status: ok ? 'pass' : 'fail', detail, ...(lhs !== undefined ? { lhs, rhs } : {}) };
  });

  checks.forEach((c, i) => {
    const r = results[i];
    if (r.status === 'skipped') return;
    for (const id of c.valueFields) {
      const a = byId.get(id);
      if (!a) continue;
      (a.checks ??= []).push({ id: c.id, status: r.status });
      if (r.status === 'fail') {
        a.status = 'flagged';
        a.issues.push(`Check "${c.name}" fails: ${r.detail}`);
      }
    }
  });
  return results;
}

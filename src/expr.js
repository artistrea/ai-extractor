// Declarative cross-field check expressions: a tiny, safe language (no eval, no dependencies).
// Browser-safe (the viewer could re-render formulas with it).
//
//   expr    := or
//   or      := and ("or" and)*
//   and     := not ("and" not)*
//   not     := "not" not | cmp
//   cmp     := sum (("==" | "!=" | "<" | "<=" | ">" | ">=") sum)?      (not chainable)
//   sum     := prod (("+" | "-") prod)*
//   prod    := unary (("*" | "/") unary)*
//   unary   := "-" unary | pow
//   pow     := primary ("^" unary)?                                     (right-assoc: 2^3^2 = 2^9)
//   primary := number | ident ["(" args ")"] | "(" expr ")"
//   ident   := field id with optional dot path: eirp_10, cell_radius_range.min, pattern_params.ka
//
// Values: numbers and booleans. `==` / `!=` compare with a tolerance (per check).
// Functions: log10 ln sqrt abs min max round, db(x) = 10·log10(x), lin(x) = 10^(x/10),
// na(field) (status not_applicable), missing(field[.path]) (value is null).

export class ExprError extends Error {
  constructor(message, pos) {
    super(pos === undefined ? message : `${message} (at character ${pos + 1})`);
    this.pos = pos;
  }
}

const NUM = 'number';
const BOOL = 'boolean';

/** name → { args: [min, max], fn } for numeric functions. */
const FUNCS = {
  log10: { args: [1, 1], fn: Math.log10 },
  ln: { args: [1, 1], fn: Math.log },
  sqrt: { args: [1, 1], fn: Math.sqrt },
  abs: { args: [1, 1], fn: Math.abs },
  min: { args: [1, Infinity], fn: Math.min },
  max: { args: [1, Infinity], fn: Math.max },
  round: { args: [1, 2], fn: (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d },
  db: { args: [1, 1], fn: (x) => 10 * Math.log10(x) },
  lin: { args: [1, 1], fn: (x) => 10 ** (x / 10) },
};
/** Presence functions: take one reference, return a boolean, and don't need the value. */
const PRESENCE = ['na', 'missing'];
export const FUNCTIONS = [...Object.keys(FUNCS), ...PRESENCE];
const KEYWORDS = new Set(['and', 'or', 'not']);

// ------------------------------------------------------------------ tokenizer

function tokenize(src) {
  const tokens = [];
  const re = /\s*(?:(\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)|(==|!=|<=|>=|[-+*/^<>(),]))/y;
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) {
      const pos = i + (src.slice(i).length - src.slice(i).trimStart().length);
      throw new ExprError(`Unexpected character ${JSON.stringify(src[pos])}`, pos);
    }
    const pos = m.index + m[0].length - (m[1] ?? m[2] ?? m[3]).length;
    if (m[1] !== undefined) tokens.push({ t: 'num', v: Number(m[1]), pos });
    else if (m[2] !== undefined) tokens.push({ t: KEYWORDS.has(m[2]) ? 'kw' : 'id', v: m[2], pos });
    else tokens.push({ t: 'op', v: m[3], pos });
    i = re.lastIndex;
  }
  tokens.push({ t: 'end', v: '', pos: src.length });
  return tokens;
}

// ------------------------------------------------------------------ parser

/** Parse an expression into an AST. Throws ExprError on syntax errors. */
export function parse(src) {
  if (typeof src !== 'string' || !src.trim()) throw new ExprError('Expression is empty');
  const tokens = tokenize(src);
  let k = 0;
  const peek = () => tokens[k];
  const is = (t, v) => peek().t === t && (v === undefined || peek().v === v);
  const next = () => tokens[k++];
  const expect = (v) => {
    if (!is('op', v)) throw new ExprError(`Expected "${v}" but found ${describe(peek())}`, peek().pos);
    return next();
  };
  const describe = (tok) => (tok.t === 'end' ? 'the end of the expression' : `"${tok.v}"`);

  const orExpr = () => {
    let left = andExpr();
    while (is('kw', 'or')) {
      const { pos } = next();
      left = { type: 'logic', op: 'or', left, right: andExpr(), pos };
    }
    return left;
  };
  const andExpr = () => {
    let left = notExpr();
    while (is('kw', 'and')) {
      const { pos } = next();
      left = { type: 'logic', op: 'and', left, right: notExpr(), pos };
    }
    return left;
  };
  const notExpr = () => {
    if (is('kw', 'not')) {
      const { pos } = next();
      return { type: 'not', arg: notExpr(), pos };
    }
    return cmpExpr();
  };
  const CMP = ['==', '!=', '<', '<=', '>', '>='];
  const cmpExpr = () => {
    const left = sum();
    if (peek().t === 'op' && CMP.includes(peek().v)) {
      const { v: op, pos } = next();
      const node = { type: 'cmp', op, left, right: sum(), pos };
      if (peek().t === 'op' && CMP.includes(peek().v)) {
        throw new ExprError('Comparisons cannot be chained; use "and" (a < b and b < c)', peek().pos);
      }
      return node;
    }
    return left;
  };
  const sum = () => {
    let left = prod();
    while (is('op', '+') || is('op', '-')) {
      const { v: op, pos } = next();
      left = { type: 'bin', op, left, right: prod(), pos };
    }
    return left;
  };
  const prod = () => {
    let left = unary();
    while (is('op', '*') || is('op', '/')) {
      const { v: op, pos } = next();
      left = { type: 'bin', op, left, right: unary(), pos };
    }
    return left;
  };
  const unary = () => {
    if (is('op', '-')) {
      const { pos } = next();
      return { type: 'neg', arg: unary(), pos };
    }
    return pow();
  };
  const pow = () => {
    const base = primary();
    if (is('op', '^')) {
      const { pos } = next();
      return { type: 'bin', op: '^', left: base, right: unary(), pos };
    }
    return base;
  };
  const primary = () => {
    const tok = peek();
    if (tok.t === 'num') {
      next();
      return { type: 'num', value: tok.v, pos: tok.pos };
    }
    if (tok.t === 'id') {
      next();
      if (is('op', '(')) {
        next();
        const args = [];
        if (!is('op', ')')) {
          args.push(orExpr());
          while (is('op', ',')) {
            next();
            args.push(orExpr());
          }
        }
        expect(')');
        return { type: 'call', fn: tok.v, args, pos: tok.pos };
      }
      return { type: 'ref', name: tok.v, pos: tok.pos };
    }
    if (is('op', '(')) {
      next();
      const e = orExpr();
      expect(')');
      return { type: 'group', expr: e, pos: tok.pos };
    }
    throw new ExprError(`Unexpected ${describe(tok)}`, tok.pos);
  };

  const ast = orExpr();
  if (!is('end')) throw new ExprError(`Unexpected ${describe(peek())}`, peek().pos);
  return ast;
}

// ------------------------------------------------------------------ static analysis

/**
 * Type-check an AST.
 * @param ast
 * @param {(name: string) => string|null} checkRef  error message if `name` is not a numeric reference
 * @param {(name: string) => string|null} [checkPresence]  error message if `name` can't be used in na()/missing()
 * @returns {{ type: 'number'|'boolean'|null, errors: string[], refs: string[], presence: string[] }}
 *   refs = references whose values are needed; presence = references only used inside na()/missing().
 */
export function analyze(ast, checkRef, checkPresence = checkRef) {
  const errors = [];
  const refs = new Set();
  const presence = new Set();
  const want = (node, type, what) => {
    const t = walk(node);
    if (t && t !== type) errors.push(`${what} must be a ${type}, got a ${t} (at character ${node.pos + 1})`);
  };
  const walk = (n) => {
    switch (n.type) {
      case 'num':
        return NUM;
      case 'ref': {
        const err = checkRef(n.name);
        if (err) errors.push(err);
        refs.add(n.name);
        return NUM;
      }
      case 'group':
        return walk(n.expr);
      case 'neg':
        want(n.arg, NUM, 'Operand of "-"');
        return NUM;
      case 'bin':
        want(n.left, NUM, `Left side of "${n.op}"`);
        want(n.right, NUM, `Right side of "${n.op}"`);
        return NUM;
      case 'cmp':
        want(n.left, NUM, `Left side of "${n.op}"`);
        want(n.right, NUM, `Right side of "${n.op}"`);
        return BOOL;
      case 'logic':
        want(n.left, BOOL, `Left side of "${n.op}"`);
        want(n.right, BOOL, `Right side of "${n.op}"`);
        return BOOL;
      case 'not':
        want(n.arg, BOOL, 'Operand of "not"');
        return BOOL;
      case 'call': {
        if (PRESENCE.includes(n.fn)) {
          const [arg] = n.args;
          if (n.args.length !== 1 || arg.type !== 'ref') {
            errors.push(`${n.fn}() takes exactly one field reference (at character ${n.pos + 1})`);
          } else {
            const err = checkPresence(arg.name, n.fn);
            if (err) errors.push(err);
            presence.add(arg.name);
          }
          return BOOL;
        }
        const f = FUNCS[n.fn];
        if (!f) {
          errors.push(`Unknown function "${n.fn}" (allowed: ${FUNCTIONS.join(', ')})`);
          n.args.forEach(walk);
          return NUM;
        }
        const [lo, hi] = f.args;
        if (n.args.length < lo || n.args.length > hi) {
          errors.push(`${n.fn}() takes ${lo === hi ? lo : hi === Infinity ? `at least ${lo}` : `${lo} to ${hi}`} argument(s), got ${n.args.length}`);
        }
        n.args.forEach((a, i) => want(a, NUM, `Argument ${i + 1} of ${n.fn}()`));
        return NUM;
      }
      default:
        errors.push(`Unknown node ${n.type}`);
        return null;
    }
  };
  const type = walk(ast);
  for (const r of refs) presence.delete(r);
  return { type, errors, refs: [...refs], presence: [...presence] };
}

// ------------------------------------------------------------------ evaluation

/**
 * Evaluate an analyzed AST.
 * @param ast
 * @param {{ value(name): number, na(name): boolean, missing(name): boolean, tolerance?: number }} env
 *   value() is only called for references that analyze() reported in `refs` (the caller makes sure they exist).
 */
export function evaluate(ast, env) {
  const tol = env.tolerance ?? 1e-9;
  const ev = (n) => {
    switch (n.type) {
      case 'num':
        return n.value;
      case 'ref':
        return env.value(n.name);
      case 'group':
        return ev(n.expr);
      case 'neg':
        return -ev(n.arg);
      case 'bin': {
        const a = ev(n.left);
        const b = ev(n.right);
        return n.op === '+' ? a + b : n.op === '-' ? a - b : n.op === '*' ? a * b : n.op === '/' ? a / b : a ** b;
      }
      case 'cmp': {
        const a = ev(n.left);
        const b = ev(n.right);
        switch (n.op) {
          case '==':
            return Math.abs(a - b) <= tol;
          case '!=':
            return Math.abs(a - b) > tol;
          case '<':
            return a < b;
          case '<=':
            return a <= b;
          case '>':
            return a > b;
          default:
            return a >= b;
        }
      }
      case 'logic':
        return n.op === 'and' ? ev(n.left) && ev(n.right) : ev(n.left) || ev(n.right);
      case 'not':
        return !ev(n.arg);
      case 'call':
        if (n.fn === 'na') return env.na(n.args[0].name);
        if (n.fn === 'missing') return env.missing(n.args[0].name);
        return FUNCS[n.fn].fn(...n.args.map(ev));
      default:
        throw new ExprError(`Unknown node ${n.type}`);
    }
  };
  return ev(ast);
}

// ------------------------------------------------------------------ rendering

const PREC = { logic_or: 1, logic_and: 2, not: 3, cmp: 4, '+': 5, '-': 5, '*': 6, '/': 6, neg: 7, '^': 8 };
const SYM = { '-': '−', '*': '×', '/': '/', '==': '=', '!=': '≠', '<=': '≤', '>=': '≥', '<': '<', '>': '>', '+': '+', '^': '^' };

/** Format a number for display: at most 6 significant digits, no trailing zeros. */
export function fmtNum(x) {
  if (typeof x === 'boolean') return String(x);
  if (!Number.isFinite(x)) return String(x);
  return String(Number(x.toPrecision(6)));
}

function prec(n) {
  if (n.type === 'logic') return PREC[`logic_${n.op}`];
  if (n.type === 'bin') return PREC[n.op];
  return PREC[n.type] ?? 9;
}

/**
 * Render an AST as text. `sub(name)` may return a replacement for a reference (substituted values).
 * Parentheses are re-derived from precedence (only where needed).
 */
export function render(ast, sub = null) {
  const r = (n, parentPrec = 0, right = false) => {
    let s;
    switch (n.type) {
      case 'num':
        s = fmtNum(n.value);
        break;
      case 'ref':
        s = sub ? (sub(n.name) ?? n.name) : n.name;
        break;
      case 'group':
        return r(n.expr, parentPrec, right);
      case 'neg':
        s = `−${r(n.arg, PREC.neg)}`;
        break;
      case 'bin':
      case 'cmp': {
        const p = prec(n);
        // left-assoc ops need parens on an equal-precedence right operand; ^ is right-assoc
        const lp = n.op === '^' ? p + 1 : p;
        const rp = n.op === '^' ? p : p + 1;
        s = `${r(n.left, lp)} ${SYM[n.op]} ${r(n.right, rp, true)}`;
        break;
      }
      case 'logic':
        s = `${r(n.left, prec(n))} ${n.op} ${r(n.right, prec(n) + 1)}`;
        break;
      case 'not':
        s = `not ${r(n.arg, PREC.not)}`;
        break;
      case 'call':
        // presence calls keep the field name, never the value
        s = `${n.fn}(${n.args.map((a) => (PRESENCE.includes(n.fn) ? a.name : r(a))).join(', ')})`;
        break;
      default:
        s = '?';
    }
    return prec(n) < parentPrec ? `(${s})` : s;
  };
  return r(ast);
}

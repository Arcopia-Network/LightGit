/**
 * GitHub Actions style expression evaluator, shared by the API (job-level
 * `if:` and env interpolation) and the runner (step-level `if:`, step outputs).
 *
 * Syntax: ${{ ... }} with property access (a.b, a['b'], a.*.b), literals,
 * operators == != < > <= >= && || ! and the functions contains, startsWith,
 * endsWith, format, join, toJSON, fromJSON, success, failure, always,
 * cancelled, hashFiles (provided by the caller through __hashFiles).
 */

export class ExpressionError extends Error {}

type Ctx = Record<string, unknown>;

/** Replace every ${{ expr }} in a string */
export function interpolate(text: string, ctx: Ctx): string {
  return text.replace(/\$\{\{([\s\S]*?)\}\}/g, (_m, expr: string) => {
    const v = evaluate(expr, ctx);
    return v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

/** Evaluate an `if:` condition (implicitly wrapped in ${{ }}) */
export function condition(expr: string | undefined, ctx: Ctx, defaultFn = 'success()'): boolean {
  const raw = (expr ?? '').trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').trim();
  const usesStatus = /\b(success|failure|always|cancelled)\s*\(/.test(raw);
  const full = raw ? (usesStatus ? raw : `${defaultFn} && (${raw})`) : defaultFn;
  return truthy(evaluate(full, ctx));
}

function truthy(v: unknown): boolean {
  return !(v === false || v === 0 || v === '' || v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v)));
}

type Token = { t: 'num' | 'str' | 'id' | 'op' | 'punc'; v: string };

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      let s = '';
      while (j < src.length) {
        if (src[j] === "'" && src[j + 1] === "'") {
          s += "'";
          j += 2;
        } else if (src[j] === "'") break;
        else s += src[j++];
      }
      out.push({ t: 'str', v: s });
      i = j + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) {
      out.push({ t: 'op', v: two });
      i += 2;
      continue;
    }
    if ('<>!'.includes(c)) {
      out.push({ t: 'op', v: c });
      i += 1;
      continue;
    }
    if ('()[].,*'.includes(c)) {
      out.push({ t: 'punc', v: c });
      i += 1;
      continue;
    }
    const num = /^-?(0x[0-9a-f]+|\d+(\.\d+)?(e[+-]?\d+)?)/i.exec(src.slice(i));
    if (num && (out.length === 0 || out[out.length - 1]!.t === 'op' || ['(', ','].includes(out[out.length - 1]!.v))) {
      out.push({ t: 'num', v: num[0] });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(src.slice(i));
    if (id) {
      out.push({ t: 'id', v: id[0] });
      i += id[0].length;
      continue;
    }
    throw new ExpressionError(`unexpected character "${c}" in expression`);
  }
  return out;
}

function lookupProp(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined) return undefined;
  if (Array.isArray(obj) && key === '*') return obj;
  if (typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  if (key in rec) return rec[key];
  // Contexts are case-insensitive
  const found = Object.keys(rec).find((k) => k.toLowerCase() === key.toLowerCase());
  return found ? rec[found] : undefined;
}

function looseEq(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  if (typeof a === typeof b) return a === b;
  const num = (x: unknown) => (x === null ? 0 : typeof x === 'boolean' ? Number(x) : typeof x === 'string' ? (x.trim() === '' ? 0 : Number(x)) : Number(x));
  return num(a) === num(b);
}

export function evaluate(expr: string, ctx: Ctx): unknown {
  const tokens = tokenize(expr);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const expect = (v: string) => {
    const t = next();
    if (!t || t.v !== v) throw new ExpressionError(`expected "${v}" in expression "${expr}"`);
  };

  const fns: Record<string, (...a: unknown[]) => unknown> = {
    contains: (h, n) => (Array.isArray(h) ? h.some((x) => looseEq(x, n)) : String(h ?? '').toLowerCase().includes(String(n ?? '').toLowerCase())),
    startswith: (s, p) => String(s ?? '').toLowerCase().startsWith(String(p ?? '').toLowerCase()),
    endswith: (s, p) => String(s ?? '').toLowerCase().endsWith(String(p ?? '').toLowerCase()),
    format: (f, ...args) => String(f ?? '').replace(/\{(\d+)\}/g, (_m, i: string) => String(args[Number(i)] ?? '')),
    join: (a, sep) => (Array.isArray(a) ? a.join(sep === undefined ? ',' : String(sep)) : String(a ?? '')),
    tojson: (v) => JSON.stringify(v, null, 2),
    fromjson: (v) => JSON.parse(String(v)),
    success: () => (ctx.__status ?? 'success') === 'success',
    failure: () => ctx.__status === 'failure',
    always: () => true,
    cancelled: () => ctx.__status === 'cancelled',
    hashfiles: (...patterns) => (typeof ctx.__hashFiles === 'function' ? (ctx.__hashFiles as (p: unknown[]) => string)(patterns) : ''),
  };

  function primary(): unknown {
    const t = next();
    if (!t) throw new ExpressionError(`unexpected end of expression "${expr}"`);
    if (t.t === 'num') return Number(t.v);
    if (t.t === 'str') return t.v;
    if (t.v === '(') {
      const v = or();
      expect(')');
      return v;
    }
    if (t.v === '!') return !truthy(unary());
    if (t.t === 'id') {
      if (t.v === 'true') return true;
      if (t.v === 'false') return false;
      if (t.v === 'null') return null;
      if (peek()?.v === '(') {
        next();
        const args: unknown[] = [];
        if (peek()?.v !== ')') {
          args.push(or());
          while (peek()?.v === ',') {
            next();
            args.push(or());
          }
        }
        expect(')');
        const fn = fns[t.v.toLowerCase()];
        if (!fn) throw new ExpressionError(`unknown function "${t.v}"`);
        return fn(...args);
      }
      let v: unknown = lookupProp(ctx, t.v);
      for (;;) {
        const p = peek();
        if (p?.v === '.') {
          next();
          const k = next();
          if (!k) throw new ExpressionError('expected property name');
          v = k.v === '*' && Array.isArray(v) ? v : Array.isArray(v) && k.t === 'id' ? v.map((x) => lookupProp(x, k.v)) : lookupProp(v, k.v);
        } else if (p?.v === '[') {
          next();
          const key = or();
          expect(']');
          v = lookupProp(v, String(key));
        } else break;
      }
      return v;
    }
    throw new ExpressionError(`unexpected token "${t.v}" in expression "${expr}"`);
  }
  function unary(): unknown {
    if (peek()?.v === '!') {
      next();
      return !truthy(unary());
    }
    return primary();
  }
  function cmp(): unknown {
    let l = unary();
    while (peek() && ['==', '!=', '<', '>', '<=', '>='].includes(peek()!.v)) {
      const op = next()!.v;
      const r = unary();
      if (op === '==') l = looseEq(l, r);
      else if (op === '!=') l = !looseEq(l, r);
      else {
        const a = Number(l);
        const b = Number(r);
        l = op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : a >= b;
      }
    }
    return l;
  }
  function and(): unknown {
    let l = cmp();
    while (peek()?.v === '&&') {
      next();
      const r = cmp();
      l = truthy(l) ? r : l;
    }
    return l;
  }
  function or(): unknown {
    let l = and();
    while (peek()?.v === '||') {
      next();
      const r = and();
      l = truthy(l) ? l : r;
    }
    return l;
  }
  const v = or();
  if (pos < tokens.length) throw new ExpressionError(`unexpected "${tokens[pos]!.v}" in expression "${expr}"`);
  return v;
}

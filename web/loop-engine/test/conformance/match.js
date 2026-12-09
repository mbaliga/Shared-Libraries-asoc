/* Matching rules and input helpers for the conformance corpus (conformance/loops/README.md is the normative text;
   the JVM runner implements the same rules). Pure, dependency-free. */

const OPS = ['$in', '$notIn', '$lt', '$lte', '$gt', '$gte', '$any', '$absent', '$contains', '$notContains', '$exact', '$setEquals'];

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isOp = (v) => isPlainObject(v) && Object.keys(v).length === 1 && OPS.includes(Object.keys(v)[0]);

export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (Array.isArray(b) || typeof a !== 'object') return false;
  const ka = Object.keys(a).filter((k) => a[k] !== undefined).sort();
  const kb = Object.keys(b).filter((k) => b[k] !== undefined).sort();
  return deepEqual(ka, kb) && ka.every((k) => deepEqual(a[k], b[k]));
}

/** Returns null when `actual` matches `expected`, else a list of '<path>: <why>' strings. */
export function match(expected, actual, path = '$') {
  const out = [];
  walk(expected, actual, path, out);
  return out.length ? out : null;
}

function show(v) { const s = JSON.stringify(v); return s === undefined ? 'undefined' : s.length > 160 ? s.slice(0, 157) + '...' : s; }

function walk(exp, act, path, out) {
  if (isOp(exp)) {
    const [op] = Object.keys(exp); const arg = exp[op];
    switch (op) {
      case '$any': if (act === undefined) out.push(`${path}: expected a value, got none`); return;
      case '$absent': if (act !== undefined && act !== null) out.push(`${path}: expected absent, got ${show(act)}`); return;
      case '$exact': if (!deepEqual(arg, act)) out.push(`${path}: expected exactly ${show(arg)}, got ${show(act)}`); return;
      case '$in': if (!arg.some((x) => match(x, act) === null)) out.push(`${path}: expected one of ${show(arg)}, got ${show(act)}`); return;
      case '$notIn': if (arg.some((x) => match(x, act) === null)) out.push(`${path}: expected none of ${show(arg)}, got ${show(act)}`); return;
      case '$lt': case '$lte': case '$gt': case '$gte': {
        const ok = typeof act === 'number' && (op === '$lt' ? act < arg : op === '$lte' ? act <= arg : op === '$gt' ? act > arg : act >= arg);
        if (!ok) out.push(`${path}: expected ${op.slice(1)} ${arg}, got ${show(act)}`); return;
      }
      case '$contains': case '$notContains': {
        const has = typeof act === 'string' ? typeof arg === 'string' && act.includes(arg)
          : Array.isArray(act) ? act.some((x) => match(arg, x) === null) : false;
        if (op === '$contains' && !has) out.push(`${path}: expected to contain ${show(arg)}, got ${show(act)}`);
        if (op === '$notContains' && (has || !(typeof act === 'string' || Array.isArray(act)))) out.push(`${path}: expected not to contain ${show(arg)}, got ${show(act)}`);
        return;
      }
      case '$setEquals': {
        if (!Array.isArray(act) || act.length !== arg.length) { out.push(`${path}: expected the set ${show(arg)}, got ${show(act)}`); return; }
        const used = new Set();
        for (const e of arg) {
          const i = act.findIndex((a, j) => !used.has(j) && match(e, a) === null);
          if (i < 0) { out.push(`${path}: expected the set ${show(arg)}, got ${show(act)}`); return; }
          used.add(i);
        }
        return;
      }
    }
  }
  if (Array.isArray(exp)) {
    if (!Array.isArray(act)) { out.push(`${path}: expected an array, got ${show(act)}`); return; }
    if (act.length !== exp.length) { out.push(`${path}: expected ${exp.length} item(s), got ${act.length}: ${show(act)}`); return; }
    exp.forEach((e, i) => walk(e, act[i], `${path}[${i}]`, out));
    return;
  }
  if (isPlainObject(exp)) {
    if (!isPlainObject(act)) { out.push(`${path}: expected an object, got ${show(act)}`); return; }
    for (const k of Object.keys(exp)) walk(exp[k], act[k], `${path}.${k}`, out);
    return;
  }
  if (!deepEqual(exp, act)) out.push(`${path}: expected ${show(exp)}, got ${show(act)}`);
}

/** Expands the input helpers {"$repeat": [text, n]} and {"$concat": [part, ...]} into strings, at any depth. */
export function materialize(v) {
  if (Array.isArray(v)) return v.map(materialize);
  if (!isPlainObject(v)) return v;
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === '$repeat') { const [s, n] = v.$repeat; return String(s).repeat(n); }
  if (keys.length === 1 && keys[0] === '$concat') return v.$concat.map(materialize).join('');
  const o = {};
  for (const k of keys) o[k] = materialize(v[k]);
  return o;
}

export const MATCH_OPERATORS = OPS;

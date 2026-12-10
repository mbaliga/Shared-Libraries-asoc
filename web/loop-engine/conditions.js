/* Gateway conditions, language fb-cond-1 (LOOP_ENGINEERING_SPEC_V2.1 §5; owner decision D1, approved 2026-12-09).
   `GatewayOutcome.conditionExpression` is a string. fb-cond-1 is the typed expression language below plus Fonebrew's
   closed set (Kotlin ConditionSyntax / ConditionEvaluator) as sugar with identical meaning. A definition names its
   language in `def.conditionLanguage`; absent means 'fb-cond-1'. The static check makes a malformed or ill-typed
   condition a validation finding, not a runtime surprise.

   Grammar (no function calls, no assignment, no side effects; a condition can only read):
     expr    := or
     or      := and ( '||' and )*
     and     := not ( '&&' not )*
     not     := '!' not | 'not' not | cmp
     cmp     := atom ( ('=='|'!='|'<'|'<='|'>'|'>=') atom | 'in' list | 'contains' atom | 'startsWith' atom )?
     atom    := number | 'string' | "string" | true | false | null | path | sugar | '(' expr ')'
     path    := ident ( '.' ident | '[' number ']' )*
     list    := '[' atom ( ',' atom )* ']'
     sugar   := name '(' text ')'          name ∈ contains, contains-ci, equals, equals-ci, startsWith, startsWith-ci
              | 'length>' N | 'length<' N | 'is-empty' | 'is-not-empty'   (and `approved`, see Scope)
   Sugar meaning (Kotlin ConditionEvaluator, identical on every surface):
     - it reads the output text, capped at INPUT_CAP (65 536) UTF-16 units; anything beyond the cap is invisible;
     - plain names are case-sensitive, the `-ci` forms compare per UTF-16 unit ignoring case;
     - `equals` compares the trimmed text, `startsWith` the text with leading whitespace removed, `contains` the raw text;
     - `length>N` / `length<N` count code points, 0 <= N <= 65 536, at most 9 digits, no spaces;
     - `is-empty` / `is-not-empty` test for blank text; `approved` means the text, leading whitespace removed, begins with
       APPROVE ignoring case (an output object with its own `approved` field is read instead);
     - `text` is literal: no quoting, no escapes, no regular expressions, 1..200 UTF-16 units. Inside an expression it
       runs to the matching ')' (nested parentheses balance). When the whole condition is one closed-set form that the
       expression grammar cannot read (an unbalanced ')' in the text, `NOT APPROVED`), it is read exactly as Kotlin's
       ConditionSyntax.parse reads it: keywords ignore case, the text runs from the first '(' to the final ')'.
     - `!contains(x)` is `!` applied to `contains(x)`, as in Kotlin.
   Scope: the reserved roots `output` (the node output), `text` (its text, capped), `params`, `round` (visit count of
   the source node) and `usage` (steps/tokens/cost so far) always resolve to the run's own values, so a node output
   cannot spoof them (runtime-13); output object fields are top-level identifiers after that, and always reachable as
   `output.<field>`. `length`, `contains`, `equals`, `startsWith` and `is` are not values: a path rooted at one is a
   parse error, so `length > 3` cannot silently read an undefined path (parity-02). */

export const CONDITION_LANGUAGE = 'fb-cond-1';
export const CONDITION_LANGUAGES = Object.freeze([CONDITION_LANGUAGE]);
/** Output text beyond this many UTF-16 units is ignored (Kotlin ConditionEvaluator.INPUT_CAP). */
export const INPUT_CAP = 65536;
/** Longest literal a closed-set condition may carry (Kotlin ConditionSyntax.MAX_TEXT). */
export const MAX_TEXT = 200;
/** Largest N a length condition accepts (Kotlin ConditionSyntax.MAX_LENGTH_N). */
export const MAX_LENGTH_N = INPUT_CAP;
/** Roots that resolve to the run, never to output fields. */
export const RESERVED_ROOTS = Object.freeze(['output', 'text', 'params', 'round', 'usage']);
const SUGAR_ROOTS = new Set(['length', 'contains', 'equals', 'startsWith', 'is']);
const CALL_SUGAR = /^(contains|equals|startsWith)(-ci)?\(/;
const KW = { true: true, false: false, null: null };
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export class CondError extends Error { constructor(msg, at) { super(`${msg} at ${at}`); this.name = 'CondError'; this.at = at; } }

/** Whether `language` is one this engine evaluates (null/undefined means the default, fb-cond-1). */
export function isSupportedLanguage(language) { return language == null || CONDITION_LANGUAGES.includes(language); }

// ---- whitespace, case and length exactly as Kotlin (Char.isWhitespace, Char.equals(ignoreCase), codePointCount)
const WS = /[\t\n\u000B\f\r\u001C-\u001F\p{Zs}\u2028\u2029]/u;
const isWs = (c) => WS.test(c);
function trimStartK(s) { let i = 0; while (i < s.length && isWs(s[i])) i++; return s.slice(i); }
function trimK(s) { let j = s.length; while (j > 0 && isWs(s[j - 1])) j--; return trimStartK(s.slice(0, j)); }
const isBlankK = (s) => trimK(s).length === 0;
const up1 = (c) => { const u = c.toUpperCase(); return u.length === 1 ? u : c; };
const low1 = (c) => { const l = c.toLowerCase(); return l.length === 1 ? l : c; };
// The -ci forms compare per UTF-16 unit by Unicode SIMPLE case folding (CaseFolding.txt statuses C and S), identically on every
// surface (w2fix-b, verify:parity minor 1). Two units match when they are equal, when their simple uppercase forms are equal, or when
// the simple lowercase of those are (Kotlin Char.equals(ignoreCase = true)); JS's String case maps are full mappings, so a unit whose
// full mapping is not one unit keeps itself (the simple mapping either is itself or, for U+1F80..U+1FF3, gives the same match).
// U+0130 (I with dot above) and U+0131 (dotless i) have only Turkic (T) or full (F) foldings, so simple folding leaves them alone:
// each matches only itself (before, JS said contains-ci(\u0130) on "i" was false and the JVM said true).
const UNFOLDED = new Set(['\u0130', '\u0131']);
function charEq(a, b, ci) {
  if (a === b) return true;
  if (!ci) return false;
  if (UNFOLDED.has(a) || UNFOLDED.has(b)) return false;
  const ua = up1(a), ub = up1(b);
  return ua === ub || low1(ua) === low1(ub);
}
function regionMatches(s, off, t, ci) {
  if (off < 0 || off + t.length > s.length) return false;
  for (let i = 0; i < t.length; i++) if (!charEq(s[off + i], t[i], ci)) return false;
  return true;
}
function containsK(s, t, ci) {
  if (!ci) return s.includes(t);
  for (let off = 0; off + t.length <= s.length; off++) if (regionMatches(s, off, t, true)) return true;
  return false;
}
/** Code points in `s` (a lone surrogate counts as one), as Kotlin String.codePointCount. */
export function codePointCount(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { const d = s.charCodeAt(i + 1); if (d >= 0xdc00 && d <= 0xdfff) i++; }
    n++;
  }
  return n;
}
/** Kotlin ConditionEvaluator: input beyond INPUT_CAP UTF-16 units is ignored. */
export const capText = (s) => (s.length > INPUT_CAP ? s.slice(0, INPUT_CAP) : s);
const approvedText = (t) => regionMatches(trimStartK(t), 0, 'APPROVE', true);

function sugarCall(name, ci, text, at) {
  if (!text.length) throw new CondError(`${name}${ci ? '-ci' : ''}() needs a non-empty text`, at);
  if (text.length > MAX_TEXT) throw new CondError(`${name}${ci ? '-ci' : ''}(...) text is longer than ${MAX_TEXT}`, at);
  return { k: 'sugar', op: name, ci: !!ci, text };
}
function lengthSugar(cmp, digits, at) {
  if (!/^[0-9]{1,9}$/.test(digits)) throw new CondError(`length${cmp}N needs a whole number N of at most 9 digits`, at);
  const n = Number(digits);
  if (n > MAX_LENGTH_N) throw new CondError(`length${cmp}N: N must be at most ${MAX_LENGTH_N}`, at);
  return { k: 'sugar', op: cmp === '>' ? 'length>' : 'length<', n };
}

export function tokenize(src) {
  const toks = []; let i = 0;
  const s = String(src);
  const atAtomStart = () => {
    const p = toks[toks.length - 1];
    return !p || (p.t === 'op' && p.v !== ')' && p.v !== ']') || (p.t === 'id' && p.v === 'not');
  };
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    const rest = s.slice(i);
    // closed-set sugar (fb-cond-1)
    let m = /^is-(not-)?empty(?![A-Za-z0-9_$-])/.exec(rest);
    if (m) { toks.push({ t: 'sugar', v: { k: 'sugar', op: m[1] ? 'is-not-empty' : 'is-empty' }, at: i }); i += m[0].length; continue; }
    if (/^length[<>]/.test(rest)) {
      const lm = /^length([<>])([^\s()&|!]*)/.exec(rest);
      toks.push({ t: 'sugar', v: lengthSugar(lm[1], lm[2], i), at: i }); i += lm[0].length; continue;
    }
    if (atAtomStart() && (m = CALL_SUGAR.exec(rest))) {
      let j = i + m[0].length, depth = 1;
      for (; j < s.length; j++) { if (s[j] === '(') depth++; else if (s[j] === ')' && --depth === 0) break; }
      if (j >= s.length) throw new CondError(`unterminated ${m[1]}${m[2] || ''}(`, i);
      toks.push({ t: 'sugar', v: sugarCall(m[1], m[2], s.slice(i + m[0].length, j), i), at: i }); i = j + 1; continue;
    }
    const two = s.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) { toks.push({ t: 'op', v: two, at: i }); i += 2; continue; }
    if ('<>!()[],.'.includes(c)) { toks.push({ t: c === '.' ? 'dot' : 'op', v: c, at: i }); i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1; let out = '';
      while (j < s.length && s[j] !== c) { if (s[j] === '\\' && j + 1 < s.length) j++; out += s[j]; j++; }
      if (j >= s.length) throw new CondError('unterminated string', i);
      toks.push({ t: 'str', v: out, at: i }); i = j + 1; continue;
    }
    if (/[0-9]/.test(c) || (c === '-' && /[0-9]/.test(s[i + 1] || ''))) {
      m = /^-?\d+(\.\d+)?/.exec(rest); toks.push({ t: 'num', v: Number(m[0]), at: i }); i += m[0].length; continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest); toks.push({ t: 'id', v: m[0], at: i }); i += m[0].length; continue;
    }
    throw new CondError(`unexpected character '${c}'`, i);
  }
  return toks;
}

function parseExpression(src) {
  const toks = tokenize(src); let p = 0;
  const peek = () => toks[p]; const next = () => toks[p++];
  const isOp = (v) => peek() && peek().t === 'op' && peek().v === v;
  const isId = (v) => peek() && peek().t === 'id' && peek().v === v;
  const startsAtom = (t) => t && (t.t === 'id' || t.t === 'sugar' || t.t === 'num' || t.t === 'str' || (t.t === 'op' && (t.v === '(' || t.v === '!')));
  function expect(v) { if (!isOp(v)) throw new CondError(`expected '${v}'`, peek() ? peek().at : src.length); next(); }
  function or() { let l = and(); while (isOp('||')) { next(); l = { k: 'or', l, r: and() }; } return l; }
  function and() { let l = not(); while (isOp('&&')) { next(); l = { k: 'and', l, r: not() }; } return l; }
  function not() {
    if (isOp('!')) { next(); return { k: 'not', e: not() }; }
    if (isId('not') && startsAtom(toks[p + 1])) { next(); return { k: 'not', e: not() }; }
    return cmp();
  }
  function cmp() {
    const l = atom();
    const t = peek();
    if (t && t.t === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(t.v)) { next(); return { k: 'cmp', op: t.v, l, r: atom() }; }
    if (isId('in')) {
      next(); expect('['); const items = [atom()];
      while (isOp(',')) { next(); items.push(atom()); }
      expect(']'); return { k: 'in', l, items };
    }
    if (isId('contains') || isId('startsWith')) { const op = next().v; return { k: op, l, r: atom() }; }
    return l;
  }
  function atom() {
    const t = next();
    if (!t) throw new CondError('unexpected end', src.length);
    if (t.t === 'num') return { k: 'lit', v: t.v, ty: 'number' };
    if (t.t === 'str') return { k: 'lit', v: t.v, ty: 'string' };
    if (t.t === 'sugar') return t.v;
    if (t.t === 'op' && t.v === '(') { const e = or(); expect(')'); return e; }
    if (t.t === 'id') {
      if (own(KW, t.v)) return { k: 'lit', v: KW[t.v], ty: t.v === 'null' ? 'null' : 'boolean' };
      if (SUGAR_ROOTS.has(t.v)) throw new CondError(`'${t.v}' is not a value (closed-set forms: length>N, length<N, contains(text), equals(text), startsWith(text), is-empty)`, t.at);
      const path = [t.v];
      for (;;) {
        if (peek() && peek().t === 'dot') { next(); const id = next(); if (!id || id.t !== 'id') throw new CondError('expected identifier after .', t.at); path.push(id.v); }
        else if (isOp('[')) { next(); const n = next(); if (!n || n.t !== 'num') throw new CondError('expected index', t.at); expect(']'); path.push(n.v); }
        else break;
      }
      return { k: 'path', path };
    }
    throw new CondError(`unexpected '${t.v}'`, t.at);
  }
  const ast = or();
  if (p < toks.length) throw new CondError(`unexpected '${toks[p].v}'`, toks[p].at);
  return ast;
}

/** Kotlin ConditionSyntax.parse, verbatim: the whole (trimmed) string as one closed-set form, or null. */
export function parseClosedSet(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  switch (s.toLowerCase()) {
    case 'approved': return { k: 'path', path: ['approved'] };
    case '!approved': case 'not approved': return { k: 'not', e: { k: 'path', path: ['approved'] } };
    case 'is-empty': return { k: 'sugar', op: 'is-empty' };
    case 'is-not-empty': return { k: 'sugar', op: 'is-not-empty' };
    default: break;
  }
  if (s.startsWith('length>') || s.startsWith('length<')) {
    try { return lengthSugar(s[6], s.slice(7), 0); } catch { return null; }
  }
  const open = s.indexOf('(');
  if (open <= 0 || !s.endsWith(')')) return null;
  const name = s.slice(0, open), text = s.slice(open + 1, s.length - 1);
  if (!text.length || text.length > MAX_TEXT) return null;
  const m = /^(!?)(contains|equals|startsWith)(-ci)?$/.exec(name);
  if (!m || (m[1] && m[2] !== 'contains')) return null;
  const node = { k: 'sugar', op: m[2], ci: !!m[3], text };
  return m[1] ? { k: 'not', e: node } : node;
}

/** Parse a condition. The keyword forms (`approved`, `!approved`, `not approved`, `is-empty`, `is-not-empty`) are read
 *  first, ignoring case as Kotlin does; then the expression grammar; if that fails, the whole string as one Kotlin
 *  closed-set form; otherwise the grammar's error is thrown. */
export function parse(src) {
  const s = String(src ?? '');
  const t = s.trim().toLowerCase();
  if (t === 'approved' || t === '!approved' || t === 'not approved' || t === 'is-empty' || t === 'is-not-empty') return parseClosedSet(s);
  try { return parseExpression(s); }
  catch (e) {
    const cs = e instanceof CondError ? parseClosedSet(s) : null;
    if (cs) return cs;
    throw e;
  }
}

/** Static check. Returns { ok, error?, identifiers, warnings }. A condition must be boolean-valued at the root: a bare
 *  path is allowed (truthiness), a bare literal that is not boolean is rejected; comparing two literals of different
 *  types with an ordering operator is rejected.
 *  options.language: the definition's conditionLanguage (default fb-cond-1); an unknown language is an error.
 *  options.fields:   when the source node's output fields are known, a root that is neither reserved, `approved`, nor
 *                    one of them is an unknown identifier (error); an output field that shares a reserved root's name
 *                    and is read by its bare name is a warning, since the condition reads the run's value (the field is
 *                    `output.<name>`). */
export function check(src, options = {}) {
  const { language = null, fields = null } = options || {};
  if (!isSupportedLanguage(language)) return { ok: false, error: `unknown condition language '${language}' (this engine evaluates ${CONDITION_LANGUAGES.join(', ')})`, identifiers: [], warnings: [] };
  let ast;
  try { ast = parse(src); } catch (e) { return { ok: false, error: e.message, identifiers: [], warnings: [] }; }
  const ids = new Set();
  let error = null;
  const ty = (n) => {
    switch (n.k) {
      case 'lit': return n.ty;
      case 'path': ids.add(String(n.path[0])); return 'any';
      case 'sugar': return 'boolean';
      case 'not': ty(n.e); return 'boolean';
      case 'and': case 'or': ty(n.l); ty(n.r); return 'boolean';
      case 'in': ty(n.l); n.items.forEach(ty); return 'boolean';
      case 'contains': case 'startsWith': ty(n.l); ty(n.r); return 'boolean';
      case 'cmp': {
        const a = ty(n.l), b = ty(n.r);
        const ordering = ['<', '<=', '>', '>='].includes(n.op);
        if (a !== 'any' && b !== 'any' && a !== b && (ordering || (a !== 'null' && b !== 'null'))) error = error || `type mismatch: ${a} ${n.op} ${b}`;
        if (ordering && (a === 'boolean' || b === 'boolean' || a === 'null' || b === 'null')) error = error || `operator ${n.op} needs number or string operands`;
        return 'boolean';
      }
      default: return 'any';
    }
  };
  const root = ty(ast);
  if (!error && root !== 'boolean' && root !== 'any') error = `condition must be boolean, got ${root}`;
  const warnings = [];
  if (Array.isArray(fields)) {
    const known = new Set(fields);
    for (const id of ids) {
      if (RESERVED_ROOTS.includes(id) || id === 'approved') continue;
      if (!known.has(id)) error = error || `unknown identifier '${id}': not a reserved root (${RESERVED_ROOTS.join(', ')}, approved) and not an output field`;
    }
    for (const f of fields) if (RESERVED_ROOTS.includes(f) && ids.has(f)) warnings.push(`'${f}' reads the run's ${f}, not the output field of that name; use output.${f} for the field`);
  }
  return error ? { ok: false, error, identifiers: [...ids], warnings } : { ok: true, identifiers: [...ids], warnings };
}

export function textOf(output) {
  if (output == null) return '';
  return typeof output === 'string' ? output : JSON.stringify(output);
}

function lookup(scope, path) {
  const [head, ...rest] = path;
  let v;
  if (head === 'output') v = scope.output;
  else if (head === 'text') v = scope.text;
  else if (head === 'params') v = scope.params;
  else if (head === 'round') v = scope.round;
  else if (head === 'usage') v = scope.usage;
  else if (own(scope.fields, head)) v = scope.fields[head];
  else if (head === 'approved') v = approvedText(scope.text);
  else v = undefined;
  for (const k of rest) { if (v == null) return undefined; v = v[k]; }
  return v;
}

export function makeScope({ output, params = {}, round = 0, usage = {} } = {}) {
  const fields = output && typeof output === 'object' && !Array.isArray(output) ? output : {};
  return { fields, output, text: capText(textOf(output)), params: params ?? {}, round, usage: usage ?? {} };
}

function evalSugar(n, t) {
  switch (n.op) {
    case 'contains': return containsK(t, n.text, n.ci);
    case 'equals': { const x = trimK(t); return x.length === n.text.length && regionMatches(x, 0, n.text, n.ci); }
    case 'startsWith': return regionMatches(trimStartK(t), 0, n.text, n.ci);
    case 'length>': return codePointCount(t) > n.n;
    case 'length<': return codePointCount(t) < n.n;
    case 'is-empty': return isBlankK(t);
    case 'is-not-empty': return !isBlankK(t);
    default: return false;
  }
}

export function evaluate(ast, scope) {
  const text = capText(String(scope.text ?? ''));
  const ev = (n) => {
    switch (n.k) {
      case 'lit': return n.v;
      case 'path': return lookup(scope, n.path);
      case 'sugar': return evalSugar(n, text);
      case 'not': return !ev(n.e);
      case 'and': return !!ev(n.l) && !!ev(n.r);
      case 'or': return !!ev(n.l) || !!ev(n.r);
      case 'in': { const v = ev(n.l); return n.items.some((i) => ev(i) === v); }
      case 'contains': { const l = ev(n.l), r = ev(n.r); return Array.isArray(l) ? l.includes(r) : typeof l === 'string' && l.includes(String(r)); }
      // case-sensitive, like `contains` (fb-cond-1; it lowercased both sides before, parity-02)
      case 'startsWith': { const l = ev(n.l), r = ev(n.r); return typeof l === 'string' && l.startsWith(String(r)); }
      case 'cmp': {
        const a = ev(n.l), b = ev(n.r);
        switch (n.op) {
          case '==': return a === b || (a == null && b == null);
          case '!=': return !(a === b || (a == null && b == null));
          case '<': return a < b; case '<=': return a <= b; case '>': return a > b; case '>=': return a >= b;
        }
      }
    }
    return false;
  };
  return !!ev(ast);
}

/** Human-readable meaning of a condition, for gateway decision reasons (Kotlin ConditionSyntax.describe for sugar). */
export function describe(src) {
  let ast;
  try { ast = parse(src); } catch { return String(src); }
  const isApproved = (n) => n.k === 'path' && n.path.length === 1 && n.path[0] === 'approved';
  if (isApproved(ast)) return 'output is approved';
  if (ast.k === 'not' && isApproved(ast.e)) return 'output is not approved';
  const neg = ast.k === 'not' && ast.e.k === 'sugar';
  const n = neg ? ast.e : ast;
  if (n.k !== 'sugar') return String(src).trim();
  const cs = n.ci ? 'ignoring case' : 'case-sensitive';
  const not = neg ? 'not: ' : '';
  switch (n.op) {
    case 'contains': return `output ${neg ? 'does not contain' : 'contains'} "${n.text}" (${cs})`;
    case 'equals': return `${not}output equals "${n.text}" (${cs})`;
    case 'startsWith': return `${not}output starts with "${n.text}" (${cs})`;
    case 'length>': return `${not}output is longer than ${n.n} characters`;
    case 'length<': return `${not}output is shorter than ${n.n} characters`;
    case 'is-empty': return neg ? 'output is not empty' : 'output is empty';
    case 'is-not-empty': return neg ? 'output is empty' : 'output is not empty';
    default: return String(src).trim();
  }
}

const cache = new Map();
/** Parse (cached) and evaluate `src` against a node output. Throws CondError on a malformed expression or on a
 *  condition language this engine does not evaluate (`language`, default fb-cond-1). */
export function evalCondition(src, scopeInput, language = null) {
  if (!isSupportedLanguage(language)) throw new CondError(`unknown condition language '${language}'`, 0);
  let ast = cache.get(src);
  if (!ast) { ast = parse(src); if (cache.size > 4096) cache.clear(); cache.set(src, ast); }
  return evaluate(ast, scopeInput.fields ? scopeInput : makeScope(scopeInput));
}

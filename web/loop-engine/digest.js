/* Canonical JSON (fb-loop-canon-1, canonicalization.v1.json) and the two digests built on it:
   semanticDigest (semantic-digest.v1.json, fb-semantic-digest-1) and packageContentDigest (floop-container-format.v1.json).

   canonicalize(value) is the pure profile and nothing else:
     - numbers: integers within ±(2^53-1) only. A fractional, non-finite or out-of-range number throws
       CanonicalizationError { code: 'LOOP-PKG-003', path }. Decimals travel as constrained decimal strings ("0.75").
       There is no lenient path and no V8 number formatting for fractions (LOOP_WEB_STUDIO_SPEC: the browser
       canonicalizer MUST NOT invent a JavaScript-native number policy).
     - strings and object keys are NFC-normalized; members are sorted on the NFC key by UTF-16 code unit;
       two keys that collide after NFC are an error (the profile cannot say which one wins).
     - lone surrogates are an error (I-JSON, RFC 8785 §3.1); escaping is RFC 8785 §3.2.2 (what JSON.stringify does for
       well-formed strings: \" \\ \b \f \n \r \t, other C0 controls as \u00xx, '/' not escaped).
     - arrays keep source order; no insignificant whitespace; no trailing newline.
     - every key is kept, including presentation/layout/x/y/notes (golden vector 05 has an "x" and a "y").
   semanticDigest(def) first removes the exclusionListV1 keys at every depth, then canonicalizes, then SHA-256.
   A JS value cannot tell 1.0 from 1, so text that has to be checked against the number policy is read with
   parseCanonicalJson(text), which rejects '.', 'e' and 'E' in number literals and duplicate member names. */

import { semanticDigestRegistry } from './schemas.js';

export const CANONICALIZATION_VERSION = 'fb-loop-canon-1';
export const SEMANTIC_DIGEST_VERSION = semanticDigestRegistry.semanticDigestVersion;
export const EXCLUDED_KEYS = semanticDigestRegistry.exclusionListV1;
const EXCLUDED = new Set(EXCLUDED_KEYS);
const MAX_SAFE = Number.MAX_SAFE_INTEGER; // 2^53-1, the registry's integer range

export class CanonicalizationError extends Error {
  constructor(detail, path) {
    super(`LOOP-PKG-003: path or canonicalization error at '${path || '/'}': ${detail}`);
    this.name = 'CanonicalizationError';
    this.code = 'LOOP-PKG-003';
    this.path = path;
    this.detail = detail;
  }
}

/** RFC 6901 JSON Pointer segment. */
const seg = (k) => '/' + String(k).replace(/~/g, '~0').replace(/\//g, '~1');

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** UTF-16 code-unit order (RFC 8785 §3.2.3). JS string comparison is exactly that. */
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function numberIssue(n) {
  if (!Number.isFinite(n)) return `non-finite number ${String(n)}`;
  if (!Number.isInteger(n)) return `fractional number ${String(n)} (write decimals as a string such as "0.05")`;
  if (Math.abs(n) > MAX_SAFE) return `integer ${String(n)} is outside ±(2^53-1)`;
  return null;
}

/**
 * Walks a value under the fb-loop-canon-1 rules and returns the canonical text, calling `fail(detail, path)` on
 * each violation. `fail` may throw (canonicalize) or record and continue (canonicalizationIssues).
 */
function walk(value, path, fail) {
  if (value === null || value === true || value === false) return String(value);
  switch (typeof value) {
    case 'number': {
      const p = numberIssue(value);
      if (p) { fail(p, path); return '0'; }
      return Object.is(value, -0) ? '0' : String(value);
    }
    case 'string': {
      if (LONE_SURROGATE.test(value)) { fail('string contains a lone surrogate', path); return '""'; }
      return JSON.stringify(value.normalize('NFC'));
    }
    case 'object': {
      if (Array.isArray(value)) {
        const parts = [];
        for (let i = 0; i < value.length; i++) {
          if (value[i] === undefined) { fail('array element is undefined (not JSON)', path + seg(i)); continue; }
          parts.push(walk(value[i], path + seg(i), fail));
        }
        return '[' + parts.join(',') + ']';
      }
      const members = new Map(); // NFC key -> [raw key, value]
      for (const k of Object.keys(value)) {
        if (value[k] === undefined) continue; // as JSON.stringify: an undefined member is absent
        if (LONE_SURROGATE.test(k)) { fail('object key contains a lone surrogate', path + seg(k)); continue; }
        const nk = k.normalize('NFC');
        if (members.has(nk)) { fail(`object keys '${members.get(nk)[0]}' and '${k}' are the same after NFC normalization`, path + seg(nk)); continue; }
        members.set(nk, [k, value[k]]);
      }
      const keys = [...members.keys()].sort(byCodeUnit);
      return '{' + keys.map((nk) => JSON.stringify(nk) + ':' + walk(members.get(nk)[1], path + seg(nk), fail)).join(',') + '}';
    }
    default:
      fail(`${typeof value} is not a JSON value`, path);
      return 'null';
  }
}

/** The fb-loop-canon-1 canonical text of a JSON value. Throws CanonicalizationError (LOOP-PKG-003) on the first violation. */
export function canonicalize(value) {
  return walk(value, '', (detail, path) => { throw new CanonicalizationError(detail, path); });
}

/** Every fb-loop-canon-1 violation in a value, as [{ code: 'LOOP-PKG-003', path, detail }] (empty when canonicalizable). */
export function canonicalizationIssues(value) {
  const out = [];
  walk(value, '', (detail, path) => { out.push({ code: 'LOOP-PKG-003', path, detail }); });
  return out;
}

/** A deep copy without the semantic-digest exclusionListV1 keys (presentation, layout, x, y, notes) at any depth. */
export function stripExcluded(value) {
  if (Array.isArray(value)) return value.map(stripExcluded);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) {
      if (EXCLUDED.has(k)) continue;
      Object.defineProperty(out, k, { value: stripExcluded(value[k]), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

// ───────────────────────── strict JSON text reader

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

/**
 * JSON.parse with the profile's text-level rules: a number literal containing '.', 'e' or 'E' (even 1.0 or 0.00),
 * an integer literal outside ±(2^53-1) and a duplicate member name are LOOP-PKG-003 errors with their JSON Pointer.
 * Text that is not JSON at all throws a SyntaxError.
 */
export function parseCanonicalJson(text) {
  const s = String(text);
  let i = s.charCodeAt(0) === 0xfeff ? 1 : 0; // a BOM decoded to U+FEFF is not part of the value
  const ws = () => { while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++; };
  const bad = (what) => { throw new SyntaxError(`not JSON: ${what} at offset ${i}`); };
  const str = () => {
    const start = i; i++;
    while (i < s.length && s[i] !== '"') { if (s[i] === '\\') i++; i++; }
    if (i >= s.length) bad('unterminated string');
    i++;
    return JSON.parse(s.slice(start, i));
  };
  const put = (obj, k, v) => Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true }); // safe for "__proto__"
  const value = (path) => {
    ws();
    const c = s[i];
    if (c === '{') {
      i++; const obj = {}; const seen = new Set(); ws();
      if (s[i] === '}') { i++; return obj; }
      for (;;) {
        ws(); if (s[i] !== '"') bad('expected a member name');
        const k = str();
        if (seen.has(k)) throw new CanonicalizationError(`duplicate member name '${k}'`, path + seg(k));
        seen.add(k);
        ws(); if (s[i] !== ':') bad("expected ':'"); i++;
        put(obj, k, value(path + seg(k)));
        ws(); if (s[i] === ',') { i++; continue; } if (s[i] === '}') { i++; return obj; } bad("expected ',' or '}'");
      }
    }
    if (c === '[') {
      i++; const arr = []; ws();
      if (s[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(value(path + seg(arr.length)));
        ws(); if (s[i] === ',') { i++; continue; } if (s[i] === ']') { i++; return arr; } bad("expected ',' or ']'");
      }
    }
    if (c === '"') return str();
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(s);
    if (m) {
      const lit = m[0]; i += lit.length;
      if (/[.eE]/.test(lit)) throw new CanonicalizationError(`number literal ${lit} has a fraction or exponent (write decimals as a string such as "0.05")`, path);
      const n = Number(lit);
      if (Math.abs(n) > MAX_SAFE) throw new CanonicalizationError(`integer ${lit} is outside ±(2^53-1)`, path);
      return n;
    }
    for (const [w, v] of [['true', true], ['false', false], ['null', null]]) if (s.startsWith(w, i)) { i += w.length; return v; }
    return bad('unexpected character');
  };
  const v = value('');
  ws(); if (i !== s.length) bad('trailing characters');
  return v;
}

/** Canonical text of raw JSON text: parseCanonicalJson, then canonicalize. */
export function canonicalizeJson(text) { return canonicalize(parseCanonicalJson(text)); }

// ───────────────────────── digests

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256Bytes(bytes) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) throw new Error('crypto.subtle is unavailable (needs a secure context in browsers, Node >= 19)');
  return toHex(await subtle.digest('SHA-256', bytes));
}

/** Lowercase hex SHA-256 of the UTF-8 bytes of `text` (or of the bytes themselves, for a Uint8Array). */
export async function sha256Hex(text) {
  return sha256Bytes(typeof text === 'string' ? enc.encode(text) : text);
}

/** { digest: 'sha256:<hex>', version: 'fb-semantic-digest-1', canonicalizationVersion: 'fb-loop-canon-1' }.
 *  Throws CanonicalizationError (LOOP-PKG-003) when the definition, minus the excluded keys, breaks the profile. */
export async function semanticDigest(definition) {
  const text = canonicalize(stripExcluded(definition));
  return { digest: 'sha256:' + (await sha256Hex(text)), version: SEMANTIC_DIGEST_VERSION, canonicalizationVersion: CANONICALIZATION_VERSION };
}

/** floop-container-format.v1 pathRules for an archive-relative path. Returns the NFC path or throws LOOP-PKG-003. */
export function normalizePackagePath(path) {
  const raw = String(path);
  const fail = (d) => { throw new CanonicalizationError(d, raw); };
  if (LONE_SURROGATE.test(raw)) fail('path contains a lone surrogate');
  const p = raw.normalize('NFC');
  if (!p) fail('empty path');
  if (p.includes('\\')) fail("path uses '\\'; the separator is '/' only");
  if (p.startsWith('/')) fail('absolute path');
  if (/^[A-Za-z]:/.test(p)) fail('drive prefix');
  if (/[\u0000-\u001f\u007f]/.test(p)) fail('control character in path');
  const parts = p.split('/');
  if (parts.some((x) => x === '.' || x === '..')) fail("'.' or '..' segment");
  if (parts.some((x) => x === '')) fail('empty path segment');
  if (enc.encode(p).length > 255) fail('path longer than 255 bytes');
  return p;
}

/** The inventory classification floop-container-format.v1 gives a path when the caller does not say. */
export function classifyPackagePath(path) {
  if (path === 'definition.bpmn') return 'derivedFile';
  if (path.startsWith('signatures/')) return 'signatureFile';
  return 'semanticFile';
}

/**
 * packageContentDigest per floop-container-format.v1.json: over the canonical file list, not archive bytes.
 * `files` is { path: string | Uint8Array } or [{ path, content | bytes, classification? }] (a string is taken as its
 * UTF-8 bytes). Every semanticFile contributes the tuple [normalizedPath, byteLength, sha256Hex(fileBytes)].
 * Derived files (definition.bpmn) and signatures/ are left out, and so is manifest.json, which carries this digest
 * and so cannot be inside it. The tuples are sorted by path (UTF-16 code units), canonicalized as one JSON array
 * (fb-loop-canon-1) and hashed once more. Path-rule violations and duplicate normalized paths (including
 * case-insensitive collisions) throw LOOP-PKG-003, whatever the file's classification.
 * Returns the IntegrityRef shape of loop-package-manifest.schema.json plus the list that was hashed:
 *   { algorithm: 'SHA-256', digestHex, byteLength, digest: 'sha256:<hex>', fileList }
 * where byteLength is the byte length of the canonical list.
 */
export async function packageContentDigest(files) {
  const list = Array.isArray(files)
    ? files.map((f) => ({ path: f.path, content: f.content ?? f.bytes, classification: f.classification }))
    : Object.keys(files).map((path) => ({ path, content: files[path] }));
  const seen = new Map();
  const tuples = [];
  for (const f of list) {
    const path = normalizePackagePath(f.path);
    const folded = path.toLowerCase();
    if (seen.has(folded)) throw new CanonicalizationError(`duplicate normalized path (collides with '${seen.get(folded)}')`, path);
    seen.set(folded, path);
    if (path === 'manifest.json') continue;
    const cls = f.classification || classifyPackagePath(path);
    if (cls !== 'semanticFile') continue;
    let bytes;
    if (typeof f.content === 'string') bytes = enc.encode(f.content);
    else if (f.content instanceof Uint8Array) bytes = f.content;
    else throw new TypeError(`file '${path}' has no content (a string or a Uint8Array)`);
    tuples.push([path, bytes.length, await sha256Bytes(bytes)]);
  }
  tuples.sort((a, b) => byCodeUnit(a[0], b[0]));
  const canonical = canonicalize(tuples);
  const digestHex = await sha256Hex(canonical);
  return { algorithm: 'SHA-256', digestHex, byteLength: enc.encode(canonical).length, digest: 'sha256:' + digestHex, fileList: tuples };
}

/* package-scan.js: the local, on-device content-safety scan every loop import (and every export) runs before a person reviews the loop.
   loop-validation-rules.v1 LOOP-PKG-001 (secret-like material), 002 (executable payload), 003 (path or size), 005 (all-or-nothing),
   006 (invisible or bidi Unicode, nonDismissible) and 008 (prompt-risk heuristic, WARNING only). LOOP_PACKAGE_SPEC.md §6, §7, §13.

   Port of android-ide-core LoopPackageCodec.kt (scanContentSafety, scanPromptRisk, findPathIssues, findForbiddenPayloads and the
   document size cap), widened per review finding designer-10: instead of a fixed list of fields, every string in the document is walked
   recursively (config, ext and arg.* values, edge labels and conditions, gateway labels, prompts, explanations, readme, licence and
   manifest strings), and object member names are checked for invisible Unicode too. The patterns are data in scan-patterns.js so the
   Kotlin :loop-engine port runs the identical list.

   Pure and local: no network, no storage, no clock. Nothing here executes or interprets package content (LOOP-PKG-004).

   Finding: { code, severity: 'ERROR' | 'WARNING', path, nonDismissible, class, message }
     path    RFC 6901 JSON Pointer into the scanned document ('' is the whole document).
     class   the matched pattern class (FB-RAT-PKG-007: a rejection names the class, not just "secret found").
   Result:  { ok, findings }  ok is false when any finding is an ERROR. Findings are sorted by path, then code, then class. */
import {
  DEFAULT_SCAN_LIMITS, SECRET_PATTERNS, SECRET_KEY_NAME, FORBIDDEN_EXTENSIONS, INVISIBLE_RANGES, PROMPT_RISK_PATTERNS, SCAN_PATTERNS_VERSION,
} from './scan-patterns.js';

export { SCAN_PATTERNS, SCAN_PATTERNS_VERSION, DEFAULT_SCAN_LIMITS } from './scan-patterns.js';

export const LEGACY_PACKAGE_FORMAT = 'fonebrew-loop-package-document';

const compile = (p) => new RegExp(p.source, p.flags);
const SECRET_RES = SECRET_PATTERNS.map((p) => ({ id: p.id, re: compile(p) }));
const SECRET_KEY_RE = compile(SECRET_KEY_NAME);
const PROMPT_RES = PROMPT_RISK_PATTERNS.map((p) => ({ id: p.id, cls: p.class, re: compile(p) }));

const MESSAGES = {
  'LOOP-PKG-001': (f) => `String at '${f.path}' matches a secret-like pattern (${f.class}). Remove the secret; secrets are resolved by reference at runtime, never embedded.`,
  'LOOP-PKG-002': (f) => `File '${f.detail}' is a forbidden executable payload (${f.class}). Packages are declarative-only.`,
  'LOOP-PKG-003': (f) => `Path or canonicalization error at '${f.detail ?? f.path}': ${f.class}.`,
  'LOOP-PKG-005': () => 'Part of this file failed the safety scan, so none of it is imported: partial import is unsupported.',
  'LOOP-PKG-006': (f) => `Model- or human-visible string at '${f.path}' contains disallowed invisible/control Unicode (${f.class}) not individually declared and justified in the manifest.`,
  'LOOP-PKG-008': (f) => `Heuristic prompt-risk scan flagged '${f.path}': ${f.class}. Human review required; this is a heuristic flag, not proof of malice.`,
};

const ptrEscape = (k) => String(k).replace(/~/g, '~0').replace(/\//g, '~1');
const ptr = (base, k) => `${base}/${ptrEscape(k)}`;
const utf8Bytes = (s) => { let n = 0; for (const ch of s) { const c = ch.codePointAt(0); n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4; } return n; };
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function makeCollector() {
  const seen = new Set(), list = [];
  return {
    add(code, path, cls, detail) {
      const key = `${code}\u0000${path}\u0000${cls}`;
      if (seen.has(key)) return;
      seen.add(key);
      const severity = code === 'LOOP-PKG-008' ? 'WARNING' : 'ERROR';
      const f = { code, severity, path, nonDismissible: code === 'LOOP-PKG-006', class: cls };
      f.message = MESSAGES[code]({ ...f, detail });
      list.push(f);
    },
    get count() { return list.length; },
    hasErrorUnder(prefix) { return list.some((f) => f.severity === 'ERROR' && (f.path === prefix || f.path.startsWith(prefix + '/'))); },
    result() {
      const findings = list.slice().sort((a, b) => cmp(a.path, b.path) || cmp(a.code, b.code) || cmp(a.class, b.class));
      return { ok: !findings.some((f) => f.severity === 'ERROR'), findings, patternsVersion: SCAN_PATTERNS_VERSION };
    },
  };
}

// ───────────────────────── strings

/** The invisible-Unicode classes present in `s` (LOOP-PKG-006). */
export function invisibleClasses(s) {
  const out = new Set();
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (c < 0x061C) continue;
    for (const [from, to, cls] of INVISIBLE_RANGES) if (c >= from && c <= to) { out.add(cls); break; }
  }
  return [...out].sort();
}

function scanStringInto(col, s, path) {
  if (typeof s !== 'string' || s === '') return;
  for (const cls of invisibleClasses(s)) col.add('LOOP-PKG-006', path, cls);
  for (const { id, re } of SECRET_RES) if (re.test(s)) col.add('LOOP-PKG-001', path, id);
  for (const { cls, re } of PROMPT_RES) if (re.test(s)) col.add('LOOP-PKG-008', path, cls);
}

/** Scan one string as if it sat at `path`. Returns { ok, findings }. */
export function scanText(text, path = '') { const col = makeCollector(); scanStringInto(col, text, path); return col.result(); }

const isLiteralSecretValue = (v) => typeof v === 'string' && v.length >= SECRET_KEY_NAME.minValueLength && ![...SECRET_KEY_NAME.placeholderChars].some((c) => v.includes(c));

function walk(col, value, path, depth, limits) {
  if (typeof value === 'string') { scanStringInto(col, value, path); return; }
  if (value === null || typeof value !== 'object') return;
  if (depth >= limits.maxDepth) { col.add('LOOP-PKG-003', path, 'depth-limit'); return; }
  if (Array.isArray(value)) { value.forEach((v, i) => walk(col, v, ptr(path, i), depth + 1, limits)); return; }
  for (const k of Object.keys(value)) {
    const p = ptr(path, k), v = value[k];
    for (const cls of invisibleClasses(k)) col.add('LOOP-PKG-006', p, cls);
    if (SECRET_KEY_RE.test(k) && isLiteralSecretValue(v)) col.add('LOOP-PKG-001', p, SECRET_KEY_NAME.id);
    walk(col, v, p, depth + 1, limits);
  }
}

// ───────────────────────── paths (floop-container-format.v1 pathRules)

/** The pathRules violations of one package path, as class names ([] when the path is fine). */
export function pathIssues(path, { maxPathBytes = DEFAULT_SCAN_LIMITS.maxPathBytes } = {}) {
  if (typeof path !== 'string') return ['not-a-string'];
  if (path === '') return ['empty-path'];
  const out = [], nfc = path.normalize('NFC');
  if (/[\u0000-\u001F\u007F]/.test(nfc)) out.push('control-character');
  if (nfc.includes('\\')) out.push('backslash-separator');
  if (/^[A-Za-z]:/.test(nfc) || /^[\\/]{2}/.test(nfc)) out.push('drive-or-unc-prefix');
  if (nfc.startsWith('/') || nfc.startsWith('\\')) out.push('absolute-path');
  const segs = nfc.replace(/\\/g, '/').split('/');
  if (segs.includes('..')) out.push('path-traversal');
  if (segs.includes('.')) out.push('dot-segment');
  if (segs.slice(1, -1).includes('') || (segs.length > 1 && segs[segs.length - 1] === '')) out.push('empty-segment');
  if (utf8Bytes(nfc) > maxPathBytes) out.push('path-too-long');
  return [...new Set(out)];
}

/** The forbidden extension `path` ends with, or null (LOOP-PKG-002). */
export function forbiddenExtension(path) {
  if (typeof path !== 'string') return null;
  const low = path.normalize('NFC').toLowerCase();
  let best = null;
  for (const ext of FORBIDDEN_EXTENSIONS) if (low.endsWith(ext) && (!best || ext.length > best.length)) best = ext;
  return best;
}

/** entries: [{ path, at }] where `at` is the JSON Pointer of the path string. Duplicates compare NFC + lower case (pathRules.caseSensitivity). */
function scanPathsInto(col, entries, limits) {
  const seen = new Map();
  for (const { path, at } of entries) {
    for (const cls of pathIssues(path, limits)) col.add('LOOP-PKG-003', at, cls, typeof path === 'string' ? path : at);
    const ext = forbiddenExtension(path);
    if (ext) col.add('LOOP-PKG-002', at, 'executable-payload', path);
    if (typeof path !== 'string') continue;
    const norm = path.normalize('NFC').toLowerCase();
    if (seen.has(norm)) col.add('LOOP-PKG-003', at, 'duplicate-normalized-path', path);
    else seen.set(norm, path);
  }
}

// ───────────────────────── documents

const sizeOk = (col, bytes, limits) => {
  if (bytes <= limits.maxDocumentBytes) return true;
  col.add('LOOP-PKG-003', '', 'size-limit', `document (${bytes} bytes > ${limits.maxDocumentBytes})`);
  return false;
};
const limitsOf = (opts) => ({ ...DEFAULT_SCAN_LIMITS, ...((opts && opts.limits) || {}) });

/** The shape of a parsed loop document: 'floop-json' | 'legacy-package' | 'bundle' | 'array' | 'definition'. */
export function packageShape(doc) {
  if (Array.isArray(doc)) return 'array';
  if (doc && typeof doc === 'object') {
    if (doc.packageFormat === LEGACY_PACKAGE_FORMAT) return 'legacy-package';
    if (doc.manifest && typeof doc.manifest === 'object' && (doc.files !== undefined || !('nodes' in doc))) return 'floop-json';
    if (Array.isArray(doc.loops)) return 'bundle';
  }
  return 'definition';
}

/** Scan one LoopDefinition (any version, any shape): every string and member name, plus the size cap. */
export function scanDefinition(def, opts = {}) {
  const limits = limitsOf(opts), col = makeCollector(), base = opts.basePath || '';
  let text;
  try { text = JSON.stringify(def); } catch (_) { text = null; }
  if (text != null && !sizeOk(col, utf8Bytes(text), limits)) return col.result();
  walk(col, def, base, 0, limits);
  return col.result();
}

/**
 * Scan a whole import or export unit, all-or-nothing (LOOP-PKG-005). `input` is the file text or an already-parsed object:
 *  - `.floop.json` { manifest, files: { "definition.json": <v2 or text>, "docs/README.md": "...", ... } }
 *  - the Fonebrew legacy package document { packageFormat: 'fonebrew-loop-package-document', manifest, definition, ... }
 *  - an `asoc.loops` bundle, a bare array of definitions, or one bare definition.
 * Manifest inventory paths and `files` member names are checked against pathRules (003) and the executable-payload list (002); every
 * string anywhere in the document is scanned (001, 006, 008). When the unit carries several loops and only some fail, the result also
 * carries LOOP-PKG-005 at '' so the clean ones are not imported on their own. Returns { ok, findings, shape }.
 */
export function scanPackage(input, opts = {}) {
  const limits = limitsOf(opts), col = makeCollector();
  let doc = input;
  if (typeof input === 'string') {
    if (!sizeOk(col, utf8Bytes(input), limits)) return { ...col.result(), shape: null };
    try { doc = JSON.parse(input); } catch (_) { col.add('LOOP-PKG-003', '', 'malformed-json', 'document'); return { ...col.result(), shape: null }; }
  } else {
    let text;
    try { text = JSON.stringify(input); } catch (_) { text = null; }
    if (text != null && !sizeOk(col, utf8Bytes(text), limits)) return { ...col.result(), shape: null };
  }
  const shape = packageShape(doc);
  if (shape === 'floop-json' || shape === 'legacy-package') {
    const inv = doc.manifest && Array.isArray(doc.manifest.packageInventory) ? doc.manifest.packageInventory : [];
    scanPathsInto(col, inv.map((e, i) => ({ path: e && e.path, at: `/manifest/packageInventory/${i}/path` })), limits);
    if (doc.files && typeof doc.files === 'object' && !Array.isArray(doc.files)) {
      scanPathsInto(col, Object.keys(doc.files).map((k) => ({ path: k, at: ptr('/files', k) })), limits);
    }
  }
  walk(col, doc, '', 0, limits);
  const loopRoots = shape === 'array' ? doc.map((_, i) => `/${i}`) : shape === 'bundle' ? doc.loops.map((_, i) => `/loops/${i}`) : [];
  if (loopRoots.length > 1) {
    const bad = loopRoots.filter((r) => col.hasErrorUnder(r)).length;
    if (bad > 0 && bad < loopRoots.length) col.add('LOOP-PKG-005', '', 'partial-import-refused');
  }
  return { ...col.result(), shape };
}

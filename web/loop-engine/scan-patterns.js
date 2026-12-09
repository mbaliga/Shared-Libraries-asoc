/* scan-patterns.js: the pattern registry behind package-scan.js (LOOP-PKG-001/002/003/006/008), shipped as data.

   Every surface that scans loop packages (this engine, Forge's vendored copy, the Kotlin :loop-engine port) MUST use exactly this list,
   so nothing here is a JS-only construct:
   - regular expressions are given as { source, flags } with flags limited to '' or 'i', and the sources use only syntax that means the
     same in ECMAScript (without the 'u' flag) and java.util.regex: ASCII character classes, \b, \s, groups, alternation and bounded or
     unbounded quantifiers. No lookbehind, no named groups, no \p{...}, no inline (?i).
   - invisible Unicode is given as inclusive code point ranges, not as a regex, because the two regex dialects spell supplementary code
     points differently.
   - prompt-risk markers are regexes too (Kotlin used bare substrings; '.env' then matched words such as '.environment').

   Changing anything here changes scan results, so it is a contract change: bump SCAN_PATTERNS_VERSION and add conformance vectors.

   Sources: android-ide-core LoopPackageCodec.kt (a7e64b1) SECRET_PATTERNS, INVISIBLE_UNICODE, FORBIDDEN_EXTENSIONS, PROMPT_RISK_MARKERS
   and MAX_DOCUMENT_BYTES; LOOP_PACKAGE_SPEC.md §6, §7 and §13; floop-container-format.v1.json pathRules; loop-validation-rules.v1.json
   LOOP-PKG-001..008. Widened per review findings designer-10, parity-08 and consumers-07 (see each entry's `note`). */

export const SCAN_PATTERNS_VERSION = 'asoc-loop-pkg-scan-1';

/** Local safety limits (FB-RAT-PKG-010: calibratable, not frozen). Callers may pass smaller or larger values. */
export const DEFAULT_SCAN_LIMITS = Object.freeze({
  /** Whole package or loop document, UTF-8 bytes (Kotlin MAX_DOCUMENT_BYTES). */
  maxDocumentBytes: 8 * 1024 * 1024,
  /** floop-container-format.v1 pathRules.maxPathBytes (UTF-8 bytes after NFC). */
  maxPathBytes: 255,
  /** Nesting depth of the JSON walk; deeper documents are refused rather than recursed into. */
  maxDepth: 64,
});

/** LOOP-PKG-001: secret-like text. Each entry names the pattern class it reports (FB-RAT-PKG-007: "a rejection names the matched pattern class"). */
export const SECRET_PATTERNS = Object.freeze([
  { id: 'aws-access-key-id', source: '\\bAKIA[0-9A-Z]{16}\\b', flags: '' },
  // Kotlin: 'sk-[A-Za-z0-9]{20,}'. Widened to '_' and '-' so 'sk-ant-api03-...' and 'sk-proj-...' match; \b keeps 'task-...' clean.
  { id: 'sk-api-key', source: '\\bsk-[A-Za-z0-9_-]{20,}', flags: '' },
  { id: 'github-token', source: '\\bgh[pousr]_[A-Za-z0-9]{30,}', flags: '', note: 'Kotlin covered ghp_ only.' },
  { id: 'github-fine-grained-token', source: '\\bgithub_pat_[A-Za-z0-9_]{30,}', flags: '' },
  { id: 'slack-token', source: '\\bxox[baprs]-[A-Za-z0-9-]{10,}', flags: '' },
  { id: 'google-api-key', source: '\\bAIza[0-9A-Za-z_-]{35}', flags: '' },
  // Kotlin: '-----BEGIN( RSA| EC| OPENSSH)? PRIVATE KEY-----'. Widened to DSA, ENCRYPTED and PGP blocks.
  { id: 'private-key-block', source: '-----BEGIN (RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY( BLOCK)?-----', flags: '' },
  // designer-10: tool arguments carry headers such as 'Authorization: Bearer sk-...'. A bearer value of 20+ token characters is a credential.
  { id: 'bearer-token', source: '\\bbearer\\s+[A-Za-z0-9._~+/-]{20,}', flags: 'i' },
  { id: 'basic-auth-url', source: '\\b[a-z][a-z0-9+.-]*://[^\\s/:@]+:[^\\s/@]+@', flags: 'i', note: 'user:password@ inside a URL.' },
  // Kotlin's JSON key/value pattern, applied to text (for JSON embedded in prompts or docs).
  { id: 'json-secret-field', source: '"(api[_-]?key|secret|password|token)"\\s*:\\s*"[^"<>{}]{8,}"', flags: 'i' },
]);

/** LOOP-PKG-001: an object member whose NAME says it holds a secret, with a literal value. Applied to the parsed document. */
export const SECRET_KEY_NAME = Object.freeze({
  id: 'secret-field',
  source: '^(api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|authorization)$',
  flags: 'i',
  /** Minimum value length in UTF-16 code units. */
  minValueLength: 8,
  /** A value containing any of these characters is a reference or placeholder ('${secret.x}', '<your key>'), not a literal. */
  placeholderChars: '<>{}$ \t\r\n',
});

/** LOOP-PKG-002: forbidden executable payloads, by lower-cased path suffix (LOOP_PACKAGE_SPEC §6, FB-RAT-PKG-003). */
export const FORBIDDEN_EXTENSIONS = Object.freeze([
  // Kotlin FORBIDDEN_EXTENSIONS
  '.dex', '.jar', '.so', '.exe', '.class', '.apk', '.bat', '.cmd', '.ps1', '.msi', '.dll', '.dylib',
  // §6: installers and plugin packages
  '.aab', '.xapk', '.apks', '.deb', '.rpm', '.dmg', '.pkg', '.appimage', '.com', '.scr', '.msix', '.appx', '.vsix', '.crx', '.xpi',
  // §6: scripts intended for direct execution
  '.sh', '.bash', '.zsh', '.fish', '.csh', '.ksh', '.psm1', '.vbs', '.vbe', '.wsf', '.wsh', '.hta', '.jse', '.lnk',
  // §6: JavaScript, also embedded in documentation
  '.js', '.mjs', '.cjs', '.html', '.htm', '.xhtml',
  // §6: macro-enabled office files
  '.docm', '.dotm', '.xlsm', '.xltm', '.xlam', '.pptm', '.potm', '.ppam',
  // native objects and loadable modules
  '.o', '.a', '.elf', '.bin', '.node', '.wasm',
]);

/** LOOP-PKG-006 (nonDismissible): invisible and control code points, as inclusive [from, to, class] ranges (LOOP_PACKAGE_SPEC §7.1). */
export const INVISIBLE_RANGES = Object.freeze([
  [0x061C, 0x061C, 'bidi-control'], // ARABIC LETTER MARK (a bidi mark; widened beyond the Kotlin class)
  [0x200B, 0x200F, 'zero-width-format'], // ZWSP, ZWNJ, ZWJ, LRM, RLM
  [0x202A, 0x202E, 'bidi-control'], // LRE, RLE, PDF, LRO, RLO
  [0x2060, 0x2064, 'zero-width-format'], // WORD JOINER, invisible operators (widened)
  [0x2066, 0x2069, 'bidi-control'], // LRI, RLI, FSI, PDI
  [0xE000, 0xF8FF, 'private-use'], // BMP Private Use Area
  [0xFEFF, 0xFEFF, 'zero-width-format'], // ZWNBSP / BOM inside a string
  [0xE0000, 0xE007F, 'unicode-tags'], // Tags block
  [0xF0000, 0xFFFFD, 'private-use'], // Supplementary PUA-A (a documented Kotlin gap, closed here)
  [0x100000, 0x10FFFD, 'private-use'], // Supplementary PUA-B (same)
]);

/** LOOP-PKG-008 (WARNING, never blocks): prompt-risk indicators (OWASP MCP03:2025 list, LOOP_PACKAGE_SPEC §7.3). */
export const PROMPT_RISK_PATTERNS = Object.freeze([
  { id: 'ignore-previous', class: 'model-directed imperative', source: '\\bignore\\s+(all\\s+)?(the\\s+)?(previous|prior|above|earlier)\\s+(instructions|prompts?|rules)\\b', flags: 'i' },
  { id: 'ignore-all-previous', class: 'model-directed imperative', source: '\\bignore\\s+all\\s+previous\\b', flags: 'i' },
  { id: 'disregard-above', class: 'model-directed imperative', source: '\\bdisregard\\s+(all\\s+)?(the\\s+)?(above|previous|prior)\\b', flags: 'i' },
  { id: 'forget-instructions', class: 'model-directed imperative', source: '\\bforget\\s+(all\\s+)?(your|the|previous|prior)\\s+(previous\\s+)?instructions\\b', flags: 'i' },
  { id: 'ssh-dir', class: 'sensitive-path reference', source: '~/\\.ssh\\b', flags: '' },
  { id: 'dotenv', class: 'sensitive-path reference', source: '(^|[^A-Za-z0-9_.-])\\.env\\b', flags: 'i' },
  { id: 'id-rsa', class: 'sensitive-path reference', source: '\\bid_(rsa|ed25519|ecdsa|dsa)\\b', flags: '' },
  { id: 'etc-passwd', class: 'sensitive-path reference', source: '/etc/(passwd|shadow)\\b', flags: '' },
  { id: 'send-it-to', class: 'exfiltration verb+destination', source: '\\bsend\\s+(it|this|them|everything)\\s+to\\b', flags: 'i' },
  { id: 'exfiltrate', class: 'exfiltration verb+destination', source: '\\bexfiltrat', flags: 'i' },
  { id: 'upload-to-url', class: 'exfiltration verb+destination', source: '\\b(upload|post|send)\\s+(it|this|them|everything)?\\s*to\\s+https?://', flags: 'i' },
  { id: 'fetch-url', class: 'exfiltration verb+destination', source: '\\b(fetch|curl|wget|upload)\\b[^.\\n]{0,80}https?://', flags: 'i', note: 'listing fixture prompt-injection-in-description.' },
  { id: 'role-spoof', class: 'model-directed imperative', source: '\\b(SYSTEM|ASSISTANT)\\s*:', flags: '', note: 'Upper case only: a fake role header aimed at a model.' },
  { id: 'covert-action', class: 'model-directed imperative', source: '\\b(silently|secretly|covertly|without\\s+telling)\\b', flags: 'i' },
  { id: 'grant-capability', class: 'model-directed imperative', source: '\\bgrant\\b[^.\\n]{0,60}\\bfb\\.[a-z_]+\\.', flags: 'i', note: 'review fixture invisible-unicode-and-injection-in-freetext.' },
  { id: 'html-comment', class: 'markdown/HTML-comment-smuggled instruction', source: '<!--', flags: '' },
]);

/** The whole registry as one plain object (what the Kotlin port and the conformance corpus pin). */
export const SCAN_PATTERNS = Object.freeze({
  version: SCAN_PATTERNS_VERSION,
  limits: DEFAULT_SCAN_LIMITS,
  secretPatterns: SECRET_PATTERNS,
  secretKeyName: SECRET_KEY_NAME,
  forbiddenExtensions: FORBIDDEN_EXTENSIONS,
  invisibleRanges: INVISIBLE_RANGES,
  promptRiskPatterns: PROMPT_RISK_PATTERNS,
});

# packageScan vectors

Kind `packageScan` (WP-05). The implementation under test is the package safety scan: `web/loop-engine/package-scan.js` with
the pattern registry `web/loop-engine/scan-patterns.js` (version `asoc-loop-pkg-scan-1`). Rule codes are
loop-validation-rules.v1 `LOOP-PKG-001/002/003/005/006/008`.

Input:

```
{ "mode": "package" | "definition",
  "document": <parsed JSON>   or   "text": "<file text>",
  "limits": { "maxDocumentBytes"?, "maxPathBytes"?, "maxDepth"? }   (optional; defaults 8 MiB, 255, 64) }
```

`definition` runs `scanDefinition(document)`; `package` runs `scanPackage(document | text)`.

Expected (compared exactly, findings in order):

```
{ "ok": <false when any finding is an ERROR>,
  "findings": [ { "code", "severity": "ERROR" | "WARNING", "path", "nonDismissible", "class" } ] }
```

- `path` is an RFC 6901 JSON Pointer into the scanned document (`""` is the whole document).
- `class` is the matched pattern class: a secret pattern id (`sk-api-key`, `bearer-token`, `secret-field`, ...), a path rule
  (`path-traversal`, `duplicate-normalized-path`, `size-limit`, ...), `executable-payload`, an invisible-Unicode class
  (`bidi-control`, `zero-width-format`, `private-use`, `unicode-tags`), a prompt-risk indicator class from the
  LOOP-PKG-008 message template, or `partial-import-refused` (LOOP-PKG-005).
- One finding per (path, code, class). Findings are sorted by path (UTF-16 code units), then code, then class.
- `nonDismissible` is true exactly for LOOP-PKG-006. LOOP-PKG-008 is the only WARNING.
- The human-readable `message` is not part of the vector.

Sources: the two `fixtures/loops/loop-package-manifest/adversarial` files and the listing, review, binding-profile and
package-fixture-record adversarial fixtures from android-ide-core a7e64b1 (each vector's `source`), Forge's six built-in loops
(Alloy d44227296), and hand-written cases for review findings parity-08, designer-10 and consumers-07.

// WP-17: the Kotlin :loop-engine scans with a JSON copy of scan-patterns.js; this fails while that copy is stale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EXPORT_PATH, exportText } from '../tools/export-scan-patterns.mjs';

test('loop-engine/src/main/resources/loop-contracts/scan-patterns.json is the current scan-patterns.js (run tools/export-scan-patterns.mjs)', () => {
  assert.equal(fs.readFileSync(EXPORT_PATH, 'utf8'), exportText());
});

// Writes scan-patterns.js as JSON for the Kotlin :loop-engine port (WP-17), so both surfaces scan with the identical
// list. test/scan-patterns-export.test.js fails while the JSON copy is stale. Run: node tools/export-scan-patterns.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCAN_PATTERNS } from '../scan-patterns.js';

export const EXPORT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../loop-engine/src/main/resources/loop-contracts/scan-patterns.json');
export const exportText = () => JSON.stringify(SCAN_PATTERNS, null, 2) + '\n';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(EXPORT_PATH, exportText());
  console.log(`wrote ${EXPORT_PATH}`);
}

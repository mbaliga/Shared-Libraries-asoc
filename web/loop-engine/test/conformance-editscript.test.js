// Runs the editScript vectors of the conformance corpus (conformance/loops/editScript/*.json) against the designer. Until the corpus runner
// of WP-01 (test/conformance.test.js) lands, this is the runner hook for this kind; it follows the same rules: a vector whose `status.js`
// is "pass" must pass, one whose status is "xfail:<owner>" must fail (an unexpected pass fails), and a vector of another kind is an error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { runEditScript } from './kinds/edit-script.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'conformance', 'loops', 'editScript');
const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();

test('the editScript corpus is not empty', () => assert.ok(files.length >= 20, `${files.length} vectors`));
for (const f of files) {
  const v = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  test(`editScript ${v.id}`, async () => {
    assert.equal(v.kind, 'editScript', `${f}: kind ${v.kind}`);
    assert.equal(v.id, 'editScript/' + f.replace(/\.json$/, ''), `${f}: id does not match the file name`);
    const status = (v.status && v.status.js) || 'pass';
    const r = await runEditScript(v);
    if (status === 'pass') assert.ok(r.ok, r.problems.join('\n'));
    else { assert.match(status, /^xfail:/, `${f}: unknown status ${status}`); assert.ok(!r.ok, `${f}: unexpected pass (status ${status})`); }
  });
}

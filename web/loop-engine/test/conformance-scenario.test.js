// Scenario conformance vectors owned by WP-04 (runner and driver safety): conformance/loops/scenario/wp04-*.json.
// Until WP-01's corpus runner (test/conformance.test.js, kind -> function registry) lands, this file is the minimal
// runner hook for them; WP-01 registers `runScenarioVector` from ./scenario-runner.js as the `scenario` kind and this
// file can then be deleted. Status semantics follow the corpus rule: `status.js === 'pass'` must pass; an `xfail:*`
// vector must fail, and an unexpected pass fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as engine from '../index.js';
import { runScenarioVector } from './scenario-runner.js';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../conformance/loops/scenario');
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^wp04-.*\.json$/.test(f)).sort() : [];

test('WP-04 scenario vectors are present', () => { assert.ok(files.length >= 30, `found ${files.length} wp04 scenario vectors in ${dir}`); });

for (const f of files) {
  const vector = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  test(`conformance ${vector.id}`, async () => {
    assert.equal(vector.kind, 'scenario');
    assert.equal(vector.id, `scenario/${f.replace(/\.json$/, '')}`, 'id matches the file name');
    const status = vector.status?.js ?? 'pass';
    const r = await runScenarioVector(vector, engine);
    if (status === 'pass') assert.ok(r.ok, `${vector.id}:\n  ${r.problems.join('\n  ')}`);
    else assert.ok(!r.ok, `${vector.id}: unexpected pass (status ${status})`);
  });
}

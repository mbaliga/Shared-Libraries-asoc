// Owner decision D4 (w2fix-b): the invented codes (SCHEMA, StagePresenter's, DESIGNER-*, LIBRARY-*) are in the proposed v1.1
// loop-validation-rules registry, and the code constants (codes.js), the registry file and what the sources emit agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_CODES, STAGE_PRESENTER_CODES, DESIGNER_CODES, LIBRARY_CODES, V1_1_CODES, registryCodeOf } from '../codes.js';
import { COMPAT_CODES } from '../compat.js';
import { validateLoop, openDraft } from '../designer.js';
import { createLibrary, LibraryError } from '../library.js';
import { budgetCostOf, moneyBudgetConflict } from '../budget.js';

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, '..'), repo = join(root, '..', '..');
const reg = JSON.parse(readFileSync(join(repo, 'contracts/loops/loop-validation-rules.v1.1-compat.proposed.json'), 'utf8'));
const v1 = JSON.parse(readFileSync(join(root, 'schemas/registries/loop-validation-rules.v1.json'), 'utf8'));

test('every v1.1 code constant is a registry rule with that alias, and every registry rule has a constant', () => {
  const byAlias = Object.fromEntries(reg.rules.map((r) => [r.alias, r.code]));
  for (const [alias, code] of Object.entries(V1_1_CODES)) assert.equal(byAlias[alias], code, alias);
  const known = { ...COMPAT_CODES, ...V1_1_CODES };
  // a rule with no alias is emitted under its numbered code (LOOP-BUDGET-003)
  for (const r of reg.rules) if (r.alias != null) assert.equal(known[r.alias], r.code, `registry rule ${r.code} (${r.alias}) has no code constant`);
  assert.equal(new Set(reg.rules.map((r) => r.code)).size, reg.rules.length, 'numbered codes are unique');
  for (const r of reg.rules) {
    assert.match(r.code, /^LOOP-[A-Z]+-[0-9]{3}$/);
    assert.ok(!v1.rules.some((x) => x.code === r.code), `${r.code} must not reuse a v1 code`);
    assert.ok(r.namespace && r.severity && r.messageTemplate && r.sourceObligation, r.code);
  }
  assert.equal(reg.status, 'PROPOSED');
});

test('every DESIGNER-*, LIBRARY-* and SCHEMA code the sources emit has a registry code', () => {
  const emitted = new Set();
  for (const f of readdirSync(root).filter((x) => x.endsWith('.js') && x !== 'codes.js')) {
    const src = readFileSync(join(root, f), 'utf8');
    for (const m of src.matchAll(/['"]((?:DESIGNER|LIBRARY)-[A-Z0-9-]+)['"]/g)) emitted.add(m[1]);
    if (/code: 'SCHEMA'/.test(src)) emitted.add('SCHEMA');
  }
  const kt = join(repo, 'loop-engine/src/main/kotlin/com/asystemofcells/loop/engine/Validate.kt');
  if (existsSync(kt) && /Finding\("SCHEMA"/.test(readFileSync(kt, 'utf8'))) emitted.add('SCHEMA');
  assert.ok(emitted.has('SCHEMA') && emitted.has('DESIGNER-KIND-UNKNOWN') && emitted.has('LIBRARY-NOT-EDITABLE'));
  for (const c of emitted) assert.ok(registryCodeOf(c) && registryCodeOf(c) !== c, `${c} is emitted but has no v1.1 registry code`);
  for (const c of Object.keys({ ...DESIGNER_CODES, ...LIBRARY_CODES, ...SCHEMA_CODES })) assert.ok(emitted.has(c), `${c} is in codes.js but nothing emits it`);
});

test('StagePresenter codes match Fonebrew (when FONEBREW_CHECKOUT points at android-ide-core)', { skip: !process.env.FONEBREW_CHECKOUT ? 'FONEBREW_CHECKOUT not set' : false }, () => {
  const src = readFileSync(join(process.env.FONEBREW_CHECKOUT, 'core-engine/src/main/java/dev/fonebrew/ui/loops/StagePresenter.kt'), 'utf8');
  const got = new Set([...src.matchAll(/"(LOOP-[A-Z]+-[A-Z-]+)"/g)].map((m) => m[1]).filter((c) => !/-[0-9]{3}$/.test(c)));
  assert.deepEqual([...got].sort(), Object.keys(STAGE_PRESENTER_CODES).sort());
});

test('findings and errors carry the numbered registry code beside the name', () => {
  const f = validateLoop(null, null).findings[0];
  assert.equal(f.code, 'DESIGNER-NOT-A-LOOP'); assert.equal(f.registryCode, 'LOOP-DESIGNER-001');
  const lib = createLibrary({ storage: { get: () => null, set: () => {} } });
  assert.throws(() => lib.compatibility('nope'), (e) => e instanceof LibraryError && e.code === 'LIBRARY-NO-SUCH-LOOP' && e.registryCode === 'LOOP-LIBRARY-003');
  assert.equal(registryCodeOf('SCHEMA'), 'LOOP-SCHEMA-003'); assert.equal(registryCodeOf('LOOP-ID-002'), 'LOOP-ID-002'); assert.equal(registryCodeOf('nonsense'), null);
  assert.ok(openDraft);
});

// verify:io wave-2 MAJOR: LOOP-BUDGET-003 (emitted by validate.js and Validate.kt) was in no registry, because the check above only
// looked at DESIGNER-*, LIBRARY-* and SCHEMA. Every LOOP-* code (numbered or named) and every named code the JS and Kotlin sources
// emit must be in the v1 registry or in the proposed v1.1 registry (as a code or as an alias).
const ktRoot = join(repo, 'loop-engine/src/main/kotlin');
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
function emittedCodes() {
  const files = [...readdirSync(root).filter((x) => x.endsWith('.js') && x !== 'codes.js').map((f) => join(root, f)), ...(existsSync(ktRoot) ? walk(ktRoot).filter((f) => f.endsWith('.kt')) : [])];
  const namespaces = new Set([...(v1.namespaces || []).map((n) => (typeof n === 'string' ? n : n.namespace || n.id || n.prefix)), ...reg.rules.map((r) => r.namespace)]);
  const out = new Map();
  const add = (c, f) => { if (!out.has(c)) out.set(c, new Set()); out.get(c).add(f.slice(repo.length + 1)); };
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/['"`](LOOP-[A-Z]+(?:-[A-Z0-9]+)*)['"`]/g)) if (!namespaces.has(m[1])) add(m[1], f);
    for (const m of src.matchAll(/['"`]((?:DESIGNER|LIBRARY)-[A-Z0-9-]+)['"`]/g)) add(m[1], f);
    if (/code: 'SCHEMA'|Finding\("SCHEMA"|Error\('SCHEMA'|Error\("SCHEMA"/.test(src)) add('SCHEMA', f);
  }
  return out;
}

test('every LOOP-* and named code the JS and Kotlin sources emit is in the v1 or the proposed v1.1 registry', () => {
  const inRegistry = new Set([...v1.rules.map((r) => r.code), ...reg.rules.map((r) => r.code), ...reg.rules.map((r) => r.alias).filter(Boolean)]);
  const emitted = emittedCodes();
  for (const c of ['LOOP-BUDGET-003', 'LOOP-BUDGET-OVERRIDE', 'LOOP-PRICING-RATE', 'LOOP-USAGE-INVALID', 'LOOP-MONEY', 'LOOP-COMPAT-ENGINE', 'SCHEMA']) assert.ok(emitted.has(c), `the scan no longer sees ${c}`);
  const missing = [...emitted].filter(([c]) => !inRegistry.has(c)).map(([c, fs]) => `${c} (${[...fs].join(', ')})`);
  assert.deepEqual(missing, [], `emitted but in no registry: ${missing.join('; ')}`);
  for (const [c] of emitted) assert.ok(registryCodeOf(c) || COMPAT_CODES[c], `${c} has no numbered code in codes.js`);
});

// The D2 text proposed for ratification must state the rule the engine enforces (verify:io wave-2 MAJOR: A1 said amountMinor was the cap).
const D2_RULE = 'When `amountMinor` and `amount` are both present and disagree, the smaller cap is enforced and validation warns\n  LOOP-BUDGET-003.';
test('AMENDMENTS-PROPOSED.md A1, the schema $comment and the engine agree on conflicting amount and amountMinor (D2)', () => {
  const doc = readFileSync(join(repo, 'docs/loop-engine/AMENDMENTS-PROPOSED.md'), 'utf8');
  const a1 = doc.slice(doc.indexOf('## A1.'), doc.indexOf('## A2.')), a2 = doc.slice(doc.indexOf('## A2.'), doc.indexOf('## A3.'));
  assert.ok(a1.includes(D2_RULE), 'A1 does not state the enforced rule');
  assert.ok(!/`amountMinor` is the cap|amountMinor wins/.test(doc), 'the proposed text still says amountMinor wins');
  assert.ok(a2.includes('`LOOP-BUDGET-003`'), 'A2 does not list LOOP-BUDGET-003');
  const rule = 'when amountMinor and amount are both present and disagree, the smaller cap is enforced and validation warns LOOP-BUDGET-003';
  const schemaFile = JSON.parse(readFileSync(join(root, 'schemas/loop-definition.v2.schema.json'), 'utf8'));
  assert.ok(schemaFile.$defs.BudgetCost.$comment.includes(rule), 'schema file $comment');
  assert.ok(readFileSync(join(root, 'schemas.js'), 'utf8').includes(rule), 'schemas.js inline copy');
  assert.ok(!/amountMinor wins/.test(readFileSync(join(root, 'schemas.js'), 'utf8')));
  // ... and the engine does what the text says, in both directions
  for (const [cost, cap] of [[{ amountMinor: 100000, amount: 1, currency: 'USD' }, 100], [{ amountMinor: 5, amount: 1, currency: 'USD' }, 5]]) {
    const def = { budgets: { cost } };
    assert.equal(budgetCostOf(def).amountMinor, cap);
    assert.equal(moneyBudgetConflict(def).effective, cap);
  }
  assert.ok(reg.rules.some((r) => r.code === 'LOOP-BUDGET-003' && r.severity === 'WARNING'));
});

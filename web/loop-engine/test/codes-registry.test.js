// Owner decision D4 (w2fix-b): the invented codes (SCHEMA, StagePresenter's, DESIGNER-*, LIBRARY-*) are in the proposed v1.1
// loop-validation-rules registry, and the code constants (codes.js), the registry file and what the sources emit agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_CODES, STAGE_PRESENTER_CODES, DESIGNER_CODES, LIBRARY_CODES, V1_1_CODES, registryCodeOf } from '../codes.js';
import { COMPAT_CODES } from '../compat.js';
import { validateLoop, openDraft } from '../designer.js';
import { createLibrary, LibraryError } from '../library.js';

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, '..'), repo = join(root, '..', '..');
const reg = JSON.parse(readFileSync(join(repo, 'contracts/loops/loop-validation-rules.v1.1-compat.proposed.json'), 'utf8'));
const v1 = JSON.parse(readFileSync(join(root, 'schemas/registries/loop-validation-rules.v1.json'), 'utf8'));

test('every v1.1 code constant is a registry rule with that alias, and every registry rule has a constant', () => {
  const byAlias = Object.fromEntries(reg.rules.map((r) => [r.alias, r.code]));
  for (const [alias, code] of Object.entries(V1_1_CODES)) assert.equal(byAlias[alias], code, alias);
  const known = { ...COMPAT_CODES, ...V1_1_CODES };
  for (const r of reg.rules) assert.equal(known[r.alias], r.code, `registry rule ${r.code} (${r.alias}) has no code constant`);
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

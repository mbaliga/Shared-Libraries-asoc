// Forge's six built-in loops (Alloy forge/loops/*.loop.json) are PolyForm-NC in Alloy and are NOT copied into this
// public repository (owner decision D5, 2026-12-09). Their semantic digests are pinned here instead, and the loops are
// read from an Alloy checkout when ALLOY_FORGE_LOOPS points at its forge/loops directory:
//   ALLOY_FORGE_LOOPS=/path/to/Alloy/forge/loops npm test
// Without it these tests skip. The pins are the digests the engine gave before WP-02 (e0253bb) and that the removed
// corpus vectors semanticDigest/wp02-forge-* held (Alloy d44227296, unchanged at 872dbb629); WP-02 must not change them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { semanticDigest } from '../digest.js';
import { validateDefinition } from '../validate.js';
import { scanDefinition } from '../package-scan.js';

export const FORGE_BUILTIN_DIGESTS = {
  'asoc.cell-compact': 'sha256:4d8d0407ac450c1153e1894e462274f1e0c9e8a8de74fcaf212c1b9ae1c5ca85',
  'asoc.cell-enclosure': 'sha256:3cadbab95739ab76f29401c15de6dbac4306f7d61c4f88aea4336047e413d4c7',
  'asoc.cooling-first': 'sha256:ca82337a9ee24f1e173074afd4b05316b150d981524eb22c455ea678871d6788',
  'asoc.quick-pass': 'sha256:e884fc157c9384be400b398a160fceb5404b6aa34f436d0816015fcac4c11570',
  'asoc.rugged': 'sha256:e8c7ac3500cba9d950717efbb9f0f95b45d65a7e36d5930e235284c11830a133',
  'forge.enclosure-design': 'sha256:844ebfda6f4b3fe1cf7766606efcfd11a4339fadd61b7d065f880c5bed3d9531',
};

const dir = process.env.ALLOY_FORGE_LOOPS;
const skip = !dir || !existsSync(dir) ? 'ALLOY_FORGE_LOOPS not set (owner decision D5: Forge loops are not copied here)' : false;
const loops = () => readdirSync(dir).filter((f) => f.endsWith('.loop.json')).sort().map((f) => ({ f, def: JSON.parse(readFileSync(join(dir, f), 'utf8')) }));

test('Forge built-ins: every pinned loop is present and keeps its semantic digest (ALLOY_FORGE_LOOPS)', { skip }, async () => {
  const got = loops();
  assert.deepEqual(got.map((x) => x.def.loopId).sort(), Object.keys(FORGE_BUILTIN_DIGESTS).sort());
  for (const { f, def } of got) assert.equal((await semanticDigest(def)).digest, FORGE_BUILTIN_DIGESTS[def.loopId], f);
});

test('Forge built-ins: they validate clean and the package scan finds nothing (ALLOY_FORGE_LOOPS)', { skip }, () => {
  for (const { f, def } of loops()) {
    assert.deepEqual(validateDefinition(def).findings.filter((x) => x.severity === 'ERROR'), [], f);
    const scan = scanDefinition(def);
    assert.equal(scan.ok, true, f); assert.deepEqual(scan.findings, [], f);
  }
});

test('Forge built-ins: a fractional default or presentation coordinate fails with LOOP-PKG-003 at its pointer (library-09, ALLOY_FORGE_LOOPS)', { skip }, () => {
  const qp = loops().find((x) => x.def.loopId === 'asoc.quick-pass').def;
  const a = structuredClone(qp); a.inputSchema.inlineSchema.properties.threshold.default = 7.5;
  assert.deepEqual(validateDefinition(a).findings.filter((x) => x.severity === 'ERROR').map((x) => [x.code, x.objectId]), [['LOOP-PKG-003', '/inputSchema/inlineSchema/properties/threshold/default']]);
  const b = structuredClone(qp); b.nodes[0].presentation = { ...(b.nodes[0].presentation || {}), x: 12.5 };
  assert.deepEqual(validateDefinition(b).findings.filter((x) => x.severity === 'ERROR').map((x) => [x.code, x.objectId]), [['LOOP-PKG-003', '/nodes/0/presentation/x']]);
});

test('no copy of a Forge built-in loop is in this repository\'s corpus (owner decision D5)', () => {
  const root = new URL('../../../conformance/loops/', import.meta.url);
  const walk = (u) => readdirSync(u, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(new URL(e.name + '/', u)) : e.name.endsWith('.json') ? [new URL(e.name, u)] : []));
  const ids = Object.keys(FORGE_BUILTIN_DIGESTS).map((id) => new RegExp(`"loopId"\\s*:\\s*"${id.replace('.', '\\.')}"`));
  for (const f of walk(root)) { const text = readFileSync(f, 'utf8'); for (const re of ids) assert.doesNotMatch(text, re, f.pathname); }
});

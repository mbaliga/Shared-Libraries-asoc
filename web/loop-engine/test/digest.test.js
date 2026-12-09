// WP-02: fb-loop-canon-1, semanticDigest, packageContentDigest and the LOOP-PKG-003 number rule.
// The conformance vectors live in ../../../conformance/loops/<kind>/wp02-*.json. Until the shared corpus runner
// (WP-01, test/conformance.test.js) is merged, the minimal runner below executes this package's vectors with the same
// rules: status.js 'pass' must pass, 'xfail:<reason>' must fail (an unexpected pass fails the run), an unknown kind fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import {
  canonicalize, canonicalizeJson, parseCanonicalJson, canonicalizationIssues, stripExcluded, semanticDigest, packageContentDigest,
  sha256Hex, CanonicalizationError, validateDefinition, validateLoop, setDefaults, CANONICALIZATION_VERSION, SEMANTIC_DIGEST_VERSION,
} from '../index.js';
import { seqDef } from './helpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const CORPUS = join(here, '..', '..', '..', 'conformance', 'loops');

const caught = (fn) => { try { fn(); return null; } catch (e) { return e; } };
const errorOf = (e) => {
  if (e instanceof CanonicalizationError) return { error: { code: e.code, path: e.path } };
  throw e;
};

// ───────────────────────── minimal runner hook for this package's vectors (kind -> implementation)
const KINDS = {
  async canonicalize(input) {
    try {
      const text = 'json' in input ? canonicalizeJson(input.json) : canonicalize(input.value);
      return { canonical: text, digest: 'sha256:' + (await sha256Hex(text)) };
    } catch (e) { return errorOf(e); }
  },
  async semanticDigest(input) {
    try { const r = await semanticDigest(input.definition); return { digest: r.digest, version: r.version }; } catch (e) { return errorOf(e); }
  },
  async packageContentDigest(input) {
    try {
      const r = await packageContentDigest(input.files.map((f) => ({ path: f.path, content: f.text })));
      return { algorithm: r.algorithm, digestHex: r.digestHex, byteLength: r.byteLength, fileList: r.fileList };
    } catch (e) { return errorOf(e); }
  },
  async validate(input) {
    const r = validateDefinition(input.definition);
    const key = (f) => `${f.code}|${f.severity}|${f.objectId ?? ''}`;
    return { valid: r.valid, findings: r.findings.map((f) => ({ code: f.code, severity: f.severity, objectId: f.objectId ?? null })).sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)) };
  },
};
const normExpected = (kind, exp) => (kind === 'validate' && exp.findings
  ? { ...exp, findings: exp.findings.map((f) => ({ code: f.code, severity: f.severity, objectId: f.objectId ?? null })).sort((a, b) => { const k = (f) => `${f.code}|${f.severity}|${f.objectId ?? ''}`; return k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0; }) }
  : exp);

function vectors() {
  const out = [];
  for (const kind of readdirSync(CORPUS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    for (const f of readdirSync(join(CORPUS, kind)).filter((x) => x.startsWith('wp02-') && x.endsWith('.json'))) {
      out.push({ file: `${kind}/${f}`, v: JSON.parse(readFileSync(join(CORPUS, kind, f), 'utf8')) });
    }
  }
  return out;
}

test('WP-02 conformance vectors (canonicalize, semanticDigest, packageContentDigest, validate)', async () => {
  assert.ok(existsSync(CORPUS), 'conformance/loops exists');
  const all = vectors();
  assert.ok(all.length >= 40, `found ${all.length} wp02 vectors`);
  const problems = [];
  for (const { file, v } of all) {
    assert.equal(v.id, file.replace(/\.json$/, ''), `${file}: id matches the file`);
    const impl = KINDS[v.kind];
    if (!impl) { problems.push(`${file}: unknown kind '${v.kind}'`); continue; }
    const status = (v.status && v.status.js) || 'pass';
    const actual = await impl(v.input);
    let pass = true;
    try { assert.deepEqual(actual, normExpected(v.kind, v.expected)); } catch (_) { pass = false; }
    if (status === 'pass' && !pass) problems.push(`${file}: expected ${JSON.stringify(v.expected).slice(0, 300)} got ${JSON.stringify(actual).slice(0, 300)}`);
    else if (status.startsWith('xfail') && pass) problems.push(`${file}: unexpected pass (status ${status})`);
    else if (status !== 'pass' && !status.startsWith('xfail')) problems.push(`${file}: unknown status '${status}'`);
  }
  assert.deepEqual(problems, []);
});

// ───────────────────────── canonicalize

test('fb-loop-canon-1 golden vectors reproduce byte-identically across 1,000 runs (goldenVectorPolicy)', async () => {
  const goldens = vectors().filter(({ v }) => v.id.startsWith('canonicalize/wp02-fonebrew-'));
  assert.equal(goldens.length, 6);
  for (const { v } of goldens) {
    const parsed = parseCanonicalJson(v.input.json);
    for (let i = 0; i < 1000; i++) assert.equal(canonicalize(parsed), v.expected.canonical, v.id);
    assert.equal('sha256:' + (await sha256Hex(v.expected.canonical)), v.expected.digest);
  }
});

test('golden 05: canonicalize keeps x and y; only the semantic digest drops them (parity-04)', async () => {
  const input = { z: { y: 1, x: 2 }, a: { c: 3, b: 4 } };
  assert.equal(canonicalize(input), '{"a":{"b":4,"c":3},"z":{"x":2,"y":1}}');
  assert.equal(canonicalize(stripExcluded(input)), '{"a":{"b":4,"c":3},"z":{}}');
  assert.equal((await semanticDigest(input)).digest, 'sha256:' + (await sha256Hex('{"a":{"b":4,"c":3},"z":{}}')));
});

test('a fractional number throws CanonicalizationError LOOP-PKG-003 with a JSON Pointer', () => {
  const e = caught(() => canonicalize({ budgets: { cost: { amount: 0.05 } } }));
  assert.ok(e instanceof CanonicalizationError);
  assert.equal(e.code, 'LOOP-PKG-003'); assert.equal(e.path, '/budgets/cost/amount'); assert.match(e.message, /^LOOP-PKG-003/);
  for (const bad of [NaN, Infinity, -Infinity, 2 ** 53, 0.1 + 0.2]) assert.equal(caught(() => canonicalize([bad]))?.code, 'LOOP-PKG-003', String(bad));
  for (const bad of [undefined, () => 1, Symbol('s'), 1n]) assert.equal(caught(() => canonicalize([bad]))?.code, 'LOOP-PKG-003', typeof bad);
  assert.equal(canonicalize({ a: undefined, b: 1 }), '{"b":1}'); // an undefined member is absent, as in JSON.stringify
});

test('canonicalizationIssues reports every violation, not only the first', () => {
  assert.deepEqual(canonicalizationIssues({ a: 1.5, b: [2, 0.25], c: 'ok' }).map((i) => i.path), ['/a', '/b/1']);
  assert.deepEqual(canonicalizationIssues({ a: 1, b: ['x'] }), []);
});

test('parseCanonicalJson: text-level number rules, duplicates, prototype safety, and JSON syntax', () => {
  assert.equal(caught(() => parseCanonicalJson('{"a":[1,2.0]}')).path, '/a/1');
  assert.equal(caught(() => parseCanonicalJson('{"a":1E2}')).path, '/a');
  assert.equal(caught(() => parseCanonicalJson('{"a":{"b":1,"b":1}}')).path, '/a/b');
  const p = parseCanonicalJson('{"__proto__":{"polluted":1}}');
  assert.equal(Object.getPrototypeOf(p), Object.prototype); assert.deepEqual(Object.keys(p), ['__proto__']); assert.equal({}.polluted, undefined);
  assert.equal(canonicalize(p), '{"__proto__":{"polluted":1}}');
  assert.deepEqual(parseCanonicalJson('﻿ {"a" : [ true , null , "x\\u00e9" ] }'), { a: [true, null, 'xé'] });
  for (const bad of ['', '{', '{"a":1,}', '[1 2]', 'tru', '01', '{"a":1} x', "{'a':1}", '"\u0001"', '+1', '1.']) {
    const e = caught(() => parseCanonicalJson(bad));
    assert.ok(e instanceof SyntaxError || e instanceof CanonicalizationError, `${JSON.stringify(bad)} -> ${e}`);
    assert.ok(e, `${JSON.stringify(bad)} must not parse`);
  }
  // agrees with JSON.parse on conforming text
  const t = readFileSync(join(here, '..', 'schemas', 'fixtures', 'loop-definition.v2', 'adversarial', '01-duplicate-node-id.adversarial.json'), 'utf8');
  assert.deepEqual(parseCanonicalJson(t), JSON.parse(t));
});

// ───────────────────────── semanticDigest

test('semanticDigest reports its versions and refuses a fractional number outside the excluded keys', async () => {
  const d = seqDef(2);
  const r = await semanticDigest(d);
  assert.equal(r.version, 'fb-semantic-digest-1'); assert.equal(SEMANTIC_DIGEST_VERSION, 'fb-semantic-digest-1');
  assert.equal(r.canonicalizationVersion, CANONICALIZATION_VERSION); assert.match(r.digest, /^sha256:[0-9a-f]{64}$/);
  d.nodes[0].presentation = { x: 1.5, y: 2.5 }; d.notes = 'n';
  assert.equal((await semanticDigest(d)).digest, r.digest, 'excluded keys are removed before the number policy applies');
  d.budgets.tokens = 10.5;
  await assert.rejects(semanticDigest(d), (e) => e instanceof CanonicalizationError && e.path === '/budgets/tokens');
});

// ───────────────────────── LOOP-PKG-003 in validation (library-09)

test('library-09: setDefaults(threshold 7.5) now fails validation with LOOP-PKG-003; integer defaults still pass', () => {
  const d = seqDef(2);
  d.inputSchema = { location: 'INLINE', inlineSchema: { type: 'object', properties: {} } };
  assert.equal(validateDefinition(d).valid, true);
  setDefaults(d, { threshold: 7 });
  assert.equal(validateLoop(d).ok, true);
  setDefaults(d, { threshold: 7.5 });
  const r = validateDefinition(d);
  assert.equal(r.valid, false);
  assert.deepEqual(r.findings.map((f) => [f.code, f.severity, f.objectId]), [['LOOP-PKG-003', 'ERROR', '/inputSchema/inlineSchema/properties/threshold/default']]);
  assert.ok(r.findings[0].remediation, 'carries the registry remediation');
  const v = validateLoop(d);
  assert.equal(v.ok, false); assert.match(v.errors[0], /^LOOP-PKG-003: .*threshold\/default/);
  setDefaults(d, { threshold: '7.5' }); // a constrained decimal string is the lawful form
  assert.equal(validateDefinition(d).valid, true);
  assert.deepEqual(validateDefinition(d, { schemaOnly: true }).findings.filter((f) => f.code === 'LOOP-PKG-003'), []);
});

test('validateDefinition never throws on values the profile cannot represent', () => {
  for (const bad of [null, 5, 'x', { nodes: [{ nodeId: 'a', w: NaN }] }, { a: [undefined] }]) assert.doesNotThrow(() => validateDefinition(bad));
  const r = validateDefinition({ nodes: [], k: Infinity });
  assert.ok(r.findings.some((f) => f.code === 'LOOP-PKG-003' && f.objectId === '/k'));
});

// ───────────────────────── packageContentDigest

test('packageContentDigest: IntegrityRef shape, string and byte content agree, classification override', async () => {
  const def = canonicalize(seqDef(1));
  const a = await packageContentDigest({ 'definition.json': def, 'docs/README.md': 'hello' });
  assert.equal(a.algorithm, 'SHA-256'); assert.match(a.digestHex, /^[0-9a-f]{64}$/); assert.equal(a.digest, 'sha256:' + a.digestHex);
  assert.equal(a.byteLength, new TextEncoder().encode(canonicalize(a.fileList)).length);
  const b = await packageContentDigest([{ path: 'docs/README.md', bytes: new TextEncoder().encode('hello') }, { path: 'definition.json', content: def }]);
  assert.equal(b.digestHex, a.digestHex);
  const c = await packageContentDigest([{ path: 'definition.json', content: def }, { path: 'docs/README.md', content: 'hello', classification: 'derivedFile' }]);
  assert.notEqual(c.digestHex, a.digestHex);
  assert.deepEqual(c.fileList.map((t) => t[0]), ['definition.json']);
  await assert.rejects(packageContentDigest([{ path: 'definition.json' }]), TypeError);
  await assert.rejects(packageContentDigest({ ['x/'.repeat(130) + 'a']: 'x' }), (e) => e.code === 'LOOP-PKG-003' && /255 bytes/.test(e.detail));
});

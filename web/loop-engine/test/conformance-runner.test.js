// The conformance runner's own rules: unknown kinds fail, xfail must fail, an unexpected pass fails, statuses are
// per surface, corpus files are schema-checked, and the matcher operators behave as conformance/loops/README.md says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCorpus, loadHandlers, runVector, statusFor } from './conformance/runner.js';
import { match, materialize } from './conformance/match.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REAL = path.resolve(here, '../../../conformance/loops');
const handlers = await loadHandlers(path.join(here, 'conformance/kinds'));
const vec = (over) => ({ id: 'condition/t', kind: 'condition', input: { expression: 'true', output: '' }, expected: { value: true }, status: 'pass', ...over });

test('a passing vector with status pass is ok; a failing one is not', async () => {
  assert.equal((await runVector(vec(), handlers)).verdict, 'pass');
  const r = await runVector(vec({ expected: { value: false } }), handlers);
  assert.equal(r.ok, false); assert.equal(r.verdict, 'fail');
});

test('an xfail vector that fails is ok; one that passes is an unexpected pass and fails', async () => {
  const x = await runVector(vec({ expected: { value: false }, status: 'xfail:WP-03' }), handlers);
  assert.equal(x.ok, true); assert.equal(x.verdict, 'xfail');
  const u = await runVector(vec({ status: 'xfail:WP-03' }), handlers);
  assert.equal(u.ok, false); assert.equal(u.verdict, 'unexpected-pass');
});

test('a kind with no handler fails whatever its status', async () => {
  for (const status of ['pass', 'xfail:WP-99']) {
    const r = await runVector(vec({ id: 'summary/t', kind: 'summary', status }), new Map());
    assert.equal(r.ok, false); assert.equal(r.verdict, 'unknown-kind');
  }
});

test('status is per surface: jvm and forge defaults', () => {
  assert.equal(statusFor(vec({ status: { js: 'pass' } }), 'jvm'), 'xfail:WP-17');
  assert.equal(statusFor(vec({ kind: 'canonicalize', status: { js: 'pass' } }), 'jvm'), 'xfail:WP-10');
  assert.equal(statusFor(vec({ status: { js: 'xfail:WP-03' } }), 'forge'), 'xfail:WP-03');
  assert.equal(statusFor(vec({ status: { js: 'pass', jvm: 'pass', forge: 'xfail:WP-19' } }), 'forge'), 'xfail:WP-19');
  assert.equal(statusFor(vec({ status: 'xfail:WP-02' }), 'js'), 'xfail:WP-02');
});

test('an isolated vector that never yields is terminated and reported unsettled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-conf-'));
  fs.writeFileSync(path.join(dir, 'spin.js'), 'export const isolate = true;\nexport async function run() { for (;;) {} }\n');
  const h = await loadHandlers(dir);
  const r = await runVector({ id: 'scenario/spin', kind: 'spin', input: { timeoutMs: 300 }, expected: { settled: true }, status: 'pass' }, h);
  assert.equal(r.ok, false);
  assert.equal(r.actual.terminated, true);
});

test('corpus loading rejects malformed files, misplaced kinds, bad ids and duplicates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-corpus-'));
  fs.copyFileSync(path.join(REAL, 'vector.schema.json'), path.join(dir, 'vector.schema.json'));
  fs.writeFileSync(path.join(dir, 'VERSION'), '9.9.9\n');
  for (const k of ['condition', 'gateway', 'bogus']) fs.mkdirSync(path.join(dir, k));
  fs.writeFileSync(path.join(dir, 'condition', 'a.json'), JSON.stringify([vec({ id: 'condition/a' }), vec({ id: 'condition/a' })]));
  fs.writeFileSync(path.join(dir, 'condition', 'b.json'), JSON.stringify(vec({ id: 'condition/b', status: 'maybe' })));
  fs.writeFileSync(path.join(dir, 'gateway', 'c.json'), JSON.stringify(vec({ id: 'gateway/c' })));
  fs.writeFileSync(path.join(dir, 'gateway', 'd.json'), '{ not json');
  const c = loadCorpus(dir);
  assert.equal(c.version, '9.9.9');
  const text = c.problems.join('\n');
  assert.match(text, /bogus\/: not a kind/);
  assert.match(text, /duplicate vector id condition\/a/);
  assert.match(text, /condition\/b\.json: /);
  assert.match(text, /gateway\/c\.json: vector gateway\/c has kind 'condition'/);
  assert.match(text, /gateway\/d\.json: not JSON/);
  assert.deepEqual(c.vectors.map((v) => v.id), ['condition/a']);
});

test('the real corpus has a VERSION and loads without problems', () => {
  const c = loadCorpus(REAL);
  assert.match(c.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(c.problems, []);
});

test('matcher: plain values, subsets and arrays', () => {
  assert.equal(match({ a: 1 }, { a: 1, b: 2 }), null);
  assert.ok(match({ a: 1, c: 3 }, { a: 1 }));
  assert.ok(match([1, 2], [1, 2, 3]));
  assert.equal(match([{ a: 1 }], [{ a: 1, z: 0 }]), null);
  assert.ok(match('x', 'y'));
  assert.ok(match(0, '0'));
});

test('matcher: operators', () => {
  assert.equal(match({ $in: ['A', 'B'] }, 'B'), null); assert.ok(match({ $in: ['A'] }, 'B'));
  assert.equal(match({ $notIn: ['A'] }, 'B'), null); assert.ok(match({ $notIn: ['B'] }, 'B'));
  assert.equal(match({ $lte: 3 }, 3), null); assert.ok(match({ $lt: 3 }, 3)); assert.ok(match({ $gte: 1 }, '5'));
  assert.equal(match({ $gt: 1 }, 2), null);
  assert.equal(match({ $any: true }, null), null); assert.ok(match({ $any: true }, undefined));
  assert.equal(match({ $absent: true }, undefined), null); assert.ok(match({ $absent: true }, 'x'));
  assert.equal(match({ $contains: 'b' }, ['a', 'b']), null); assert.equal(match({ $contains: 'ell' }, 'hello'), null);
  assert.ok(match({ $contains: 'z' }, ['a']));
  assert.equal(match({ $notContains: 'z' }, ['a']), null); assert.ok(match({ $notContains: 'a' }, ['a'])); assert.ok(match({ $notContains: 'a' }, null));
  assert.equal(match({ $exact: { a: 1 } }, { a: 1 }), null); assert.ok(match({ $exact: { a: 1 } }, { a: 1, b: 2 }));
  assert.equal(match({ $setEquals: [{ c: 'B' }, { c: 'A' }] }, [{ c: 'A' }, { c: 'B' }]), null);
  assert.ok(match({ $setEquals: [{ c: 'A' }] }, [{ c: 'A' }, { c: 'B' }]));
  assert.ok(match({ $setEquals: [{ c: 'A' }, { c: 'A' }] }, [{ c: 'A' }, { c: 'B' }]));
  assert.equal(match({ $setEquals: [] }, []), null);
});

test('input helpers expand $repeat and $concat', () => {
  assert.deepEqual(materialize({ s: { $concat: [{ $repeat: ['ab', 3] }, '!'] }, n: [1, { $repeat: ['x', 2] }] }), { s: 'ababab!', n: [1, 'xx'] });
});

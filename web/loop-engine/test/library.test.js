// The loop library and the loop file format.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLibrary, importLoops, exportLoops, BUNDLE_FORMAT, BUNDLE_VERSION } from '../library.js';
import { seqDef, refineDef } from './helpers.js';

const mem = () => { const m = new Map(); return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), m }; };
const A = seqDef(2, { over: { loopId: 'a.one', name: 'One' } }), B = refineDef({ loopId: 'a.two', name: 'Two' });

test('the file format: one loop is a bare definition, several are a bundle; both read back; a bare array is read too', () => {
  assert.equal(JSON.parse(exportLoops([A])).loopId, 'a.one');
  const b = JSON.parse(exportLoops([A, B])); assert.equal(b.format, BUNDLE_FORMAT); assert.equal(b.formatVersion, BUNDLE_VERSION); assert.equal(b.loops.length, 2);
  assert.equal(importLoops(exportLoops([A, B])).loops.length, 2); assert.equal(importLoops(exportLoops([A])).loops.length, 1); assert.equal(importLoops(JSON.stringify([A, B])).loops.length, 2);
});

test('import: bad loops named and left out, clashing ids numbered, nothing marked built-in, other formats and newer versions refused', () => {
  const r = importLoops(exportLoops([A, { loopId: 'x', nodes: [] }]), { existingIds: ['a.one'] });
  assert.equal(r.loops.length, 1); assert.equal(r.loops[0].loopId, 'a.one-2'); assert.equal(r.loops[0].provenance.imported, true); assert.equal(r.rejected.length, 1); assert.equal(r.rejected[0].name, 'x');
  assert.match(importLoops('{nope').rejected[0].errors[0], /not JSON/); assert.match(importLoops('{"format":"other","loops":[]}').rejected[0].errors[0], /not a loop file/);
  assert.match(importLoops(JSON.stringify({ format: BUNDLE_FORMAT, formatVersion: 9, loops: [A] })).rejected[0].errors[0], /version 9/);
  assert.equal(importLoops('[]').loops.length, 0); assert.equal(A.provenance.imported, undefined, 'the input is not modified');
});

test('the library: built-ins are read-only, yours are saved, copied, drafted, removed, and survive a reload', () => {
  const st = mem(); const lib = createLibrary({ storage: st, builtins: [A] });
  assert.equal(lib.list()[0].source, 'built-in'); assert.throws(() => lib.save(A), /duplicate it first/); assert.throws(() => lib.remove('a.one'), /cannot be removed/);
  const mine = lib.duplicate('a.one', 'Mine'); assert.equal(mine.name, 'Mine'); assert.equal(lib.get(mine.loopId).provenance.copiedFrom, 'a.one');
  const draft = lib.draft('a.one'); assert.equal(lib.get(draft.loopId), null, 'a draft is not saved'); lib.save(draft); assert.ok(lib.get(draft.loopId));
  const again = createLibrary({ storage: st, builtins: [A] }); assert.equal(again.list().filter((x) => x.source === 'yours').length, 2);
  again.remove(mine.loopId); assert.equal(createLibrary({ storage: st, builtins: [A] }).get(mine.loopId), null);
  assert.throws(() => lib.save({ ...A, loopId: 'bad', nodes: [] }), Error); assert.throws(() => lib.duplicate('nope'), /no such loop/);
  const imp = lib.importText(exportLoops([B])); assert.equal(imp.loops.length, 1); assert.equal(lib.list().find((x) => x.def.loopId === 'a.two').source, 'imported'); assert.match(lib.exportMine(), /a\.two/);
});

test('the run record: what ran, the last result, capped at 100, a summary only; a full or blocked store does not break it', () => {
  const st = mem(); const lib = createLibrary({ storage: st, builtins: [A, B] });
  assert.ok(lib.list().every((x) => x.stats.runs === 0));
  lib.record({ loopId: 'a.one', goal: 'g', state: 'SUCCEEDED_VERIFIED', ok: true, rounds: 2, score: 8, tokens: 100, project: { secret: 1 }, extra: 'x' });
  const row = lib.list().find((x) => x.def.loopId === 'a.one'); assert.equal(row.stats.runs, 1); assert.equal(row.stats.ok, 1); assert.equal(row.stats.last.rounds, 2); assert.ok(!st.get('looprun').includes('secret'));
  for (let i = 0; i < 120; i++) lib.record({ loopId: 'a.two', ok: false }); assert.equal(lib.history().length, 100); lib.clearHistory(); assert.equal(lib.history().length, 0);
  const broken = createLibrary({ storage: { get: () => { throw new Error('blocked'); }, set: () => { throw new Error('full'); } }, builtins: [A] });
  assert.doesNotThrow(() => broken.record({ loopId: 'a.one', ok: true })); assert.equal(broken.history().length, 1);
});

// loop-studio on the designer core (WP-18): the studio has no editing operations of its own, every edit is a designer operation with
// the designer's history and refusals, and import/export go through the library's loop-file pipeline.
// Run: node --test web/loop-studio/*.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CATEGORIES, STUDIO_KINDS, newDefinition, createStudioModel, importStudioText, exportStudioText, exportStudioFile, importFindings, searchSteps, mockOutput, SUBLOOP_DEFAULTS,
  costMinorOf, FAILURE_STATES,
} from './studio.js';
import { validateDefinition, LoopRunDriver, semanticDigest } from '../loop-engine/index.js';
import { DESIGNER_OPS, openDraft, toDefinition } from '../loop-engine/designer.js';
import { BUNDLE_FORMAT, exportLoops } from '../loop-engine/library.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, 'studio.js'), 'utf8');
const errs = (d) => validateDefinition(d).findings.filter((f) => f.severity === 'ERROR').map((f) => `${f.code} ${f.message}`);
const onDevice = () => 'on-device'; // WP-13: an unpriced mock model step needs a tier under the money cap
const mocks = () => Object.fromEntries(CATEGORIES.map(([c]) => [c, async (node, _i, ctx) => mockOutput(node, ctx.round)]));
const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r.refused || r.message)); return r; };

test('the studio has no editing operations of its own (the acceptance grep)', () => {
  for (const name of ['addNode', 'deleteNode', 'deleteEdge', 'connect', 'renameNode', 'setOutcome', 'addOutcome', 'removeOutcome', 'setPath', 'setStart', 'toggleTerminal', 'autoLayout', 'makeNode', 'uniqueId']) {
    assert.doesNotMatch(src, new RegExp(`function\\s+${name}\\s*\\(`), `studio.js defines ${name}`);
  }
  // no direct writes to a definition's graph: every change is a designer operation
  assert.doesNotMatch(src, /\.(nodes|edges|gateways|terminalNodeIds|startNodeId|budgets|verificationPolicy)\s*(=(?!=)|\.push\(|\.splice\()/);
  assert.match(src, /from '\.\.\/loop-engine\/designer\.js'/);
  assert.match(src, /importAny, exportAny, EXPORT_FORMATS \} from '\.\.\/loop-engine\/library\.js'/); // w2fix-b: the one door (was importLoops / exportLoops)
  assert.doesNotMatch(src, /JSON\.parse\(await/, 'import must not commit raw JSON');
});

test('the studio registers one designer step kind per node category', () => {
  assert.equal(CATEGORIES.length, 8);
  assert.deepEqual(STUDIO_KINDS.list.map((k) => k.category).sort(), CATEGORIES.map((c) => c[0]).sort());
  const m = createStudioModel();
  for (const [category, , , kindId] of CATEGORIES) {
    const r = kindId === 'subloop' ? ok(m.apply('addSubloop', SUBLOOP_DEFAULTS.ref, SUBLOOP_DEFAULTS.maxRecursionDepth)) : ok(m.apply('addStep', kindId));
    const n = m.def.nodes.find((x) => x.nodeId === r.added);
    assert.equal(n.category, category);
    assert.equal(m.draft.steps.find((s) => s.id === r.added).kind, kindId, 'the draft names the step by the studio kind');
  }
  assert.equal(m.def.nodes.find((n) => n.category === 'BOUNDED_SUBLOOP').implementation.kind, 'EMBEDDED_SUBLOOP');
});

test('a new definition is valid and runs (start > end)', async () => {
  const d = newDefinition();
  assert.deepEqual(errs(d), []);
  const run = await new LoopRunDriver({ executors: {} }).run(d, 'x');
  assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED');
});

test('a second untested way out is not made: needsCondition, nothing changes; with a test it becomes a gateway', () => {
  const m = createStudioModel();
  const a = ok(m.apply('addStep', 'model')).added;
  const before = JSON.stringify(m.def);
  const r = m.apply('connect', 'start', a);
  assert.equal(r.ok, false); assert.equal(r.needsCondition, true); assert.deepEqual(r.pending, { from: 'start', to: a });
  assert.equal(JSON.stringify(m.def), before, 'the draft is unchanged');
  assert.equal(m.canUndo(), true); m.undo(); m.redo(); // the refused connect left no history entry: one undo goes back past addStep
  ok(m.apply('connect', 'start', a, { cond: 'approved', label: 'go' }));
  assert.equal(m.def.gateways.length, 1);
  const g = m.def.gateways[0];
  assert.equal(g.outcomes[0].targetNodeId, a); assert.equal(g.defaultOrTerminalFailurePath.targetNodeId, 'end', 'the existing way out is the default');
  assert.deepEqual(errs(m.def), []);
  // the old studio hard-coded the condition 'approved' on the FIRST exit and made the new one the default (designer-05)
  assert.notEqual(g.defaultOrTerminalFailurePath.targetNodeId, a);
});

test('an invalid test is refused with the designer code, not written', () => {
  const m = createStudioModel(); const a = ok(m.apply('addStep', 'model')).added;
  const r = m.apply('connect', 'start', a, { cond: 'approved &&' });
  assert.equal(r.ok, false); assert.equal(r.refused.code, 'invalidCondition');
  assert.equal(m.def.edges.length, 1);
});

test('removing a step closes its wires up; the start step stays (refused, not blanked)', () => {
  const m = createStudioModel();
  ok(m.apply('disconnect', m.wireOfEdge('e1')));
  const a = ok(m.apply('addStep', 'transform')).added;
  ok(m.apply('connect', 'start', a)); ok(m.apply('connect', a, 'end'));
  ok(m.apply('removeStep', a));
  assert.deepEqual(m.def.edges.map((e) => [e.fromNodeId, e.toNodeId]), [['start', 'end']]);
  const r = m.apply('removeStep', 'start');
  assert.equal(r.ok, false); assert.equal(m.def.startNodeId, 'start', 'the old studio set startNodeId to "" here');
});

test('every edit is undoable through the designer history, and a no-op is not an entry', () => {
  const m = createStudioModel(); const d0 = JSON.stringify(m.def);
  ok(m.apply('setMeta', { objective: 'Something else.' }));
  ok(m.apply('setBudget', 'steps', 20));
  const same = ok(m.apply('setBudget', 'steps', 20)); assert.equal(same.changed, false);
  m.undo(); assert.equal(m.def.budgets.steps, 12); m.undo(); assert.equal(JSON.stringify(m.def), d0);
  assert.equal(m.canUndo(), false);
  m.redo(); m.redo(); assert.equal(m.def.budgets.steps, 20);
  const bad = m.apply('setBudget', 'steps', 0); assert.equal(bad.ok, false); assert.equal(m.def.budgets.steps, 20);
});

test('fields the designer does not edit are refused (setNodeField whitelist)', () => {
  const m = createStudioModel(); const a = ok(m.apply('addStep', 'tool')).added;
  assert.equal(m.apply('setNodeField', a, 'category', 'VERIFIER').refused.code, 'unknownField');
  ok(m.apply('setNodeField', a, 'config', { mock: 'x|y', role: 'r' }));
  ok(m.apply('setNodeField', a, 'config', { role: null }));
  assert.deepEqual([m.def.nodes.find((n) => n.nodeId === a).config.mock, 'role' in m.def.nodes.find((n) => n.nodeId === a).config], ['x|y', false]);
});

test('a proposal is one undo entry', () => {
  const m = createStudioModel(); const d0 = JSON.stringify(m.def);
  const r = m.proposal([{ op: 'addStep', args: ['model'] }, { op: 'setMeta', args: [{ name: 'P' }] }], 'ai');
  assert.equal(r.ok, true); assert.equal(m.def.name, 'P');
  m.undo(); assert.equal(JSON.stringify(m.def), d0);
});

test('an asoc.loops bundle import yields loops, not { format, loops } as the definition', async () => {
  const a = newDefinition('loop.a'), b = newDefinition('loop.b');
  const text = await exportStudioText([a, b]);
  assert.equal(JSON.parse(text).format, BUNDLE_FORMAT);
  const m = createStudioModel();
  const r = await m.importText(text);
  assert.deepEqual(r.loops.map((l) => l.loopId), ['loop.a', 'loop.b']);
  assert.deepEqual(r.findings, []);
  assert.equal(m.def.loopId, 'loop.a');
  assert.equal(m.def.format, undefined); assert.ok(Array.isArray(m.def.nodes));
  m.undo(); assert.equal(m.def.loopId, 'loop.new', 'the import is one undoable step');
});

test('raw invalid JSON is rejected with findings and changes nothing', async () => {
  const m = createStudioModel(); const d0 = JSON.stringify(m.def);
  const r = await m.importText('{"loopId": "x", nodes: [}');
  assert.equal(r.loops.length, 0);
  assert.ok(r.findings.length > 0);
  assert.equal(r.findings[0].severity, 'ERROR'); assert.equal(r.findings[0].stage, 'REJECTED_UNSAFE'); assert.equal(r.findings[0].code, 'LOOP-PKG-003');
  assert.equal(JSON.stringify(m.def), d0); assert.equal(m.canUndo(), false);
});

test('JSON that is not a valid loop is rejected at the policy stage with its rule findings', async () => {
  const r1 = await importStudioText('{"loopId":"x"}');
  assert.equal(r1.loops.length, 0); assert.equal(r1.findings[0].stage, 'REJECTED_POLICY'); assert.equal(r1.findings[0].code, 'DESIGNER-NOT-A-LOOP');
  const bad = newDefinition('loop.bad'); bad.edges[0].toNodeId = 'nowhere';
  const r2 = await importStudioText(JSON.stringify(bad));
  assert.equal(r2.loops.length, 0); assert.ok(r2.findings.every((f) => f.stage === 'REJECTED_POLICY' && /^LOOP-/.test(f.code)), JSON.stringify(r2.findings));
  // one good and one bad loop in a bundle: the good one comes through, the bad one is a finding
  const r3 = await importStudioText(await exportStudioText([newDefinition('loop.good'), bad]));
  assert.deepEqual(r3.loops.map((l) => l.loopId), ['loop.good']); assert.ok(r3.findings.some((f) => f.loop === 'loop.bad'));
});

test('a content-unsafe file is rejected by the scan, all or nothing (no clean loop slips through)', async () => {
  const secret = newDefinition('loop.secret'); secret.objective = 'use key AKIA' + 'ABCDEFGHIJKLMNOP'; // LOOP-PKG-001
  const m = createStudioModel(); const d0 = JSON.stringify(m.def);
  // exportStudioText now refuses to write it (every export format is scanned), so the file is written by the raw bundle writer
  await assert.rejects(exportStudioText([newDefinition('loop.fine'), secret]), (e) => e.name === 'PackageError');
  const r = await m.importText(exportLoops([newDefinition('loop.fine'), secret]));
  assert.equal(r.loops.length, 0);
  const codes = r.findings.map((f) => f.code);
  assert.ok(codes.includes('LOOP-PKG-001'), codes.join()); assert.ok(codes.includes('LOOP-PKG-005'), codes.join());
  assert.ok(r.findings.every((f) => f.stage === 'REJECTED_UNSAFE'));
  assert.equal(JSON.stringify(m.def), d0);
  assert.deepEqual(importFindings([{ name: 'file', stage: 'REJECTED_UNSAFE', errors: ['too big'] }]), [{ code: 'REJECTED_UNSAFE', severity: 'ERROR', message: 'too big', objectId: null, objectType: null, stage: 'REJECTED_UNSAFE', loop: 'file' }]);
});

test('export then import gives back the same loop (same semantic digest)', async () => {
  const m = createStudioModel(); const a = ok(m.apply('addStep', 'model')).added;
  ok(m.apply('connect', 'start', a, { cond: 'approved' })); ok(m.apply('connect', a, 'end'));
  const text = await m.exportText();
  assert.equal(JSON.parse(text).loopId, 'loop.new', 'one loop exports bare');
  const back = await importStudioText(text);
  assert.equal(back.loops.length, 1, JSON.stringify(back.findings));
  assert.deepEqual(await semanticDigest(back.loops[0]), await semanticDigest(m.def));
});

test('every valid v2 fixture opens in the studio and writes back with the same semantic digest', async () => {
  const dir = join(here, '../loop-engine/schemas/fixtures/loop-definition.v2/valid');
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length > 0);
  for (const f of files) {
    const def = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    const m = createStudioModel({ definition: def });
    const want = await semanticDigest(def); // every valid fixture is canonical since the D2 amendment of valid/01
    {
      assert.deepEqual(await semanticDigest(m.definition()), want, f);
      assert.deepEqual(await semanticDigest(toDefinition(openDraft(def, STUDIO_KINDS))), want, f);
    }
    const noPos = (d) => JSON.stringify(d, (k, v) => (k === 'presentation' ? undefined : v));
    assert.equal(noPos(m.definition()), noPos(def), f);
  }
});

test('a loop from another app (other slots) validates without kind errors and runs on the category mocks', async () => {
  const d = newDefinition('loop.foreign');
  const m = createStudioModel({ definition: d });
  ok(m.apply('disconnect', m.wireOfEdge('e1')));
  const a = ok(m.apply('addStep', 'model')).added; ok(m.apply('connect', 'start', a)); ok(m.apply('connect', a, 'end'));
  const foreign = m.definition(); foreign.nodes.find((n) => n.nodeId === a).implementation.slotId = 'forge.plan';
  const m2 = createStudioModel({ definition: foreign });
  assert.equal(m2.draft.steps.find((s) => s.id === a).kind, 'unknown');
  assert.equal(m2.validate().findings.filter((f) => f.code === 'DESIGNER-KIND-UNKNOWN').length, 0);
  const run = await new LoopRunDriver({ executors: mocks(), tierOf: onDevice }).run(m2.def, 'x');
  assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED');
});

test('search finds steps by id, name, category and explanation', () => {
  const m = createStudioModel(); const a = ok(m.apply('addStep', 'human')).added; ok(m.apply('setNodeField', a, 'config', { name: 'Sign-off' }));
  assert.deepEqual(m.search('sign'), [a]); assert.deepEqual(searchSteps(m.def, 'HUMAN_dec'), [a]); assert.deepEqual(searchSteps(m.def, ''), []);
  assert.deepEqual(searchSteps(m.def, 'start'), ['start']);
});

test('mock outputs cycle by round, substitute {round} and parse JSON', () => {
  const n = { nodeId: 'a', category: 'MODEL_INFERENCE', config: { mock: 'one|two {round}|{"x":1}' } };
  assert.equal(mockOutput(n, 1), 'one'); assert.equal(mockOutput(n, 2), 'two 2'); assert.deepEqual(mockOutput(n, 3), { x: 1 }); assert.deepEqual(mockOutput(n, 9), { x: 1 });
  assert.deepEqual(mockOutput({ nodeId: 'v', category: 'VERIFIER' }, 1), { passed: true });
});

test('the demo loop is built only from designer operations and runs to a verified success', async () => {
  const html = readFileSync(join(here, 'demo.html'), 'utf8');
  const script = html.slice(html.indexOf('<script type="module">') + 22, html.indexOf('const auto = '));
  assert.doesNotMatch(script, /\.(nodes|edges|gateways)\s*(=(?!=)|\.push\()/, 'the demo must not write the graph directly');
  const tmp = mkdtempSync(join(tmpdir(), 'loop-studio-demo-')), file = join(tmp, 'demo.mjs');
  writeFileSync(file, script.replace("from './studio.js'", `from ${JSON.stringify(pathToFileURL(join(here, 'studio.js')).href)}`) + '\nexport default d;\n');
  const { default: d } = await import(pathToFileURL(file).href);
  assert.deepEqual(errs(d), []);
  const run = await new LoopRunDriver({ executors: mocks(), tierOf: onDevice }).run(d, 'x', { params: { topic: 't' } });
  assert.equal(run.runState, 'SUCCEEDED_VERIFIED');
  assert.ok(Object.keys(DESIGNER_OPS).length > 10);
});

// w2fix-b (WP-18 regressions): the structure operations reach the studio, and files go through importAny / exportAny.
test('start and end steps, category, failure state, retarget and rename are designer operations the studio applies', () => {
  const m = createStudioModel();
  const a = ok(m.apply('addStep', 'model')).added; ok(m.apply('connect', 'start', a, { cond: 'approved' })); ok(m.apply('connect', a, 'end'));
  ok(m.apply('renameStep', a, 'writer')); assert.ok(m.def.nodes.some((n) => n.nodeId === 'writer')); assert.ok(m.def.edges.every((e) => e.fromNodeId !== a && e.toNodeId !== a));
  ok(m.apply('setCategory', 'writer', 'TYPED_TOOL')); assert.equal(m.def.nodes.find((n) => n.nodeId === 'writer').category, 'TYPED_TOOL');
  ok(m.apply('setOnFailure', 'writer', 'STOPPED_POLICY')); assert.equal(m.def.nodes.find((n) => n.nodeId === 'writer').onFailureTerminalState, 'STOPPED_POLICY');
  ok(m.apply('setEnd', 'writer', true)); assert.ok(m.def.terminalNodeIds.includes('writer'));
  ok(m.apply('setEnd', 'writer', false)); assert.ok(!m.def.terminalNodeIds.includes('writer'));
  const w = m.draft.wires.find((x) => x.from === 'start' && x.to === 'writer').id;
  const r = m.apply('retarget', w, 'end'); // start already leads to end (the default way out): a second wire start -> end is refused
  assert.equal(r.ok, false); assert.equal(r.refused.code, 'refused');
  assert.equal(m.apply('setStart', 'nope').refused.code, 'noSuchStep');
  assert.equal(validateDefinition(m.def).valid, true, errs(m.def).join('; '));
  assert.deepEqual(FAILURE_STATES.slice().sort(), ['CANCELLED', 'FAILED_SAFE', 'FAILED_SIDE_EFFECTS_POSSIBLE', 'STOPPED_BUDGET', 'STOPPED_POLICY', 'TARGET_STATE_UNKNOWN']);
});

test('the inspector wires the structure operations (no read-only start, end, category, failure state or target)', () => {
  for (const op of ['renameStep', 'setCategory', 'setOnFailure', 'setStart', 'setEnd', 'retarget']) assert.match(src, new RegExp(`act\\('${op}'`), op);
  assert.doesNotMatch(src, /shown\('(Id|Category|On failure|Target)'/);
});

test('import and export go through importAny / exportAny: a package and BPMN round-trip, a .floop.json is no longer refused', async () => {
  assert.match(src, /importAny/); assert.match(src, /exportAny/); assert.doesNotMatch(src, /importLoops|exportLoops/);
  const m = createStudioModel(); const a = ok(m.apply('addStep', 'model')).added; ok(m.apply('connect', 'start', a, { cond: 'approved' })); ok(m.apply('connect', a, 'end'));
  const want = await semanticDigest(m.def);
  for (const format of ['loop-file', 'floop-json', 'bpmn']) {
    const f = await m.exportFile({ format });
    assert.ok(f.fileName.endsWith(format === 'loop-file' ? '.loop.json' : format === 'floop-json' ? '.floop.json' : '.bpmn'), f.fileName);
    const other = createStudioModel(); const r = await other.importText(f.text, { name: f.fileName });
    assert.equal(r.loops.length, 1, format + ' ' + JSON.stringify(r.findings));
    assert.deepEqual(await semanticDigest(other.def), want, format);
  }
  const bad = await importStudioText('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e "e">]><x/>', { name: 'evil.bpmn' });
  assert.equal(bad.loops.length, 0); assert.ok(bad.findings.length > 0 && bad.findings[0].severity === 'ERROR');
  assert.equal((await exportStudioFile([newDefinition('loop.x'), newDefinition('loop.y')])).fileName, 'loops.loop.json');
});

test('budgets: the studio writes cost in minor units (D2) and reads a legacy major amount', () => {
  assert.equal(costMinorOf({ amountMinor: 250, currency: 'USD' }), 250);
  assert.equal(costMinorOf({ amount: 2, currency: 'USD' }), 200);
  assert.equal(costMinorOf({ amount: '0.05', currency: 'USD' }), 5);
  assert.equal(costMinorOf(null), null);
  const m = createStudioModel(); ok(m.apply('setBudget', 'cost', { amountMinor: 75, currency: 'USD' }));
  assert.deepEqual(m.def.budgets.cost, { amountMinor: 75, currency: 'USD' });
});

// wave-2 fix 3 minors (verify:parity minor 6, verify:io): the cost field shows the cap the engine enforces, an empty file
// says so, a BOM-prefixed loop file imports, and every export format is scanned.
test('the cost field shows the stricter cap when amountMinor and amount disagree', () => {
  assert.equal(costMinorOf({ amountMinor: 500, amount: 1, currency: 'USD' }), 100);
  assert.equal(costMinorOf({ amountMinor: 50, amount: 1, currency: 'USD' }), 50);
  assert.equal(costMinorOf({ amountMinor: 100, amount: '1.00', currency: 'USD' }), 100);
});

test('an empty bundle or array imports nothing and says so; a BOM-prefixed loop file imports', async () => {
  for (const text of [JSON.stringify({ format: BUNDLE_FORMAT, formatVersion: 1, loops: [] }), '[]']) {
    const r = await importStudioText(text, { name: 'empty.loop.json' });
    assert.equal(r.loops.length, 0); assert.equal(r.empty, true); assert.match(r.notice, /nothing to import/);
  }
  const def = newDefinition();
  const r = await importStudioText('﻿' + JSON.stringify(def), { name: 'bom.loop.json' });
  assert.equal(r.loops.length, 1, JSON.stringify(r.rejected)); assert.equal(r.empty, undefined);
});

test('exportStudioFile scans the loop-file and BPMN formats as it scans a package', async () => {
  const def = newDefinition();
  def.nodes[1] = { ...def.nodes[1], config: { ...(def.nodes[1].config || {}), apiKey: 'sk-live-abcdefghijklmnopqrstuvwxyz0123456789' } };
  for (const format of ['loop-file', 'bpmn', 'floop-json']) await assert.rejects(exportStudioFile(def, { format }), (e) => e.name === 'PackageError' && /export safety scan/.test(e.message), format);
  for (const format of ['loop-file', 'bpmn']) assert.ok((await exportStudioFile(newDefinition(), { format })).text.length > 0);
});

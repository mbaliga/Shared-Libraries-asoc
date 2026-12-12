// The designer core: step kinds, drafts, editing with undo, wires and gateways, validation. A tiny host ("notes") stands in for an app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKinds, typedSlotNode, openDraft, toDefinition, addStep, removeStep, moveStep, setStep, connect, disconnect, setWire, tidy, createHistory, validateLoop, freeId, defaultsOf, setDefaults, nameOf } from '../designer.js';
import { baseDef, edge } from './helpers.js';

const kinds = createKinds([
  { id: 'start', slotId: 'n-start', category: 'DETERMINISTIC_TRANSFORMATION', label: 'Start', single: true, required: true, fixed: true, make: (id, x, y) => typedSlotNode({ id, category: 'DETERMINISTIC_TRANSFORMATION', slotId: 'n-start', name: 'Start', passthrough: true, x, y }) },
  { id: 'write', slotId: 'n-write', category: 'MODEL_INFERENCE', label: 'Writer', single: true, required: true, prompt: true, nodeId: 'write', tip: 'Writes.' },
  { id: 'check', slotId: 'n-check', category: 'VERIFIER', label: 'Check', single: true, required: true, verifier: true, escalates: true, conditions: [['passed', 'it passes'], ['!passed', 'it fails']], tip: 'Checks.' },
  { id: 'review', slotId: 'n-review', category: 'MODEL_INFERENCE', label: 'Reviewer', prompt: true, needs: ['check'], conditions: [['ok', 'ok']], tip: 'Reviews.' },
  { id: 'end', slotId: 'n-end', category: 'DETERMINISTIC_TRANSFORMATION', label: 'End', single: true, required: true, fixed: true, make: (id, x, y) => typedSlotNode({ id, category: 'DETERMINISTIC_TRANSFORMATION', slotId: 'n-end', name: 'End', passthrough: true, x, y }) },
]);
const mk = () => {
  const d = baseDef({ loopId: 'notes.basic', name: 'Basic' });
  const draft0 = { def: d, steps: [], wires: [], kinds };
  let dr = draft0;
  d.nodes = [kinds.make('start', 'start', 40, 150), kinds.make('write', 'write', 150, 120, { prompt: 'Write about ${goal}.' }), kinds.make('check', 'check', 330, 120), kinds.make('end', 'end', 520, 150)];
  d.edges = [edge('e1', 'start', 'write'), edge('e2', 'write', 'check'), edge('e3', 'check', 'end')];
  d.inputSchema = { location: 'INLINE', inlineSchema: { type: 'object', properties: { goal: { type: 'string' } } } };
  // The loop declares its own verification (the designer never derives it from the kinds: designer-01).
  d.verificationPolicy = { requireVerificationForSuccess: true, verifiers: [{ verifierId: 'v-hard-checks', appliesToNodeIds: ['check'], requiredForSuccess: true }] };
  d.terminalStateMapping = { unverifiedSuccessAllowed: false, nodeFailureEscalations: [{ nodeId: 'check', onFailure: 'FAILED_SAFE' }] };
  dr = openDraft(d, kinds); return { d, dr };
};

test('a node from a kind is a complete LoopDefinition v2 node; a bad kind is refused', () => {
  const n = typedSlotNode({ id: 'x', category: 'MODEL_INFERENCE', slotId: 's', name: 'X', prompt: 'p' });
  assert.equal(n.implementation.slotId, 's'); assert.equal(n.config.systemPrompt, 'p'); assert.deepEqual(n.permittedExecutionTargets, ['LOCAL_ANDROID']);
  assert.throws(() => kinds.make('a', 'nope'), /unknown step kind/); assert.throws(() => createKinds([{ id: 'a', slotId: 's' }, { id: 'a', slotId: 't' }]), /duplicate/);
  const eff = typedSlotNode({ id: 'e', category: 'ARTIFACT_IMPORT_EXPORT', slotId: 'ex', sideEffectClass: 'REVERSIBLE_LOCAL', authorityClass: 'MODIFY_DRAFT' }); assert.equal(eff.idempotencyKeyStrategy, 'loopRunId+nodeId'); assert.equal(eff.compensation.compensable, true);
});

test('a draft round-trips: steps and wires out of a definition and back give the same graph; presentation is kept', () => {
  const { d, dr } = mk(); assert.deepEqual(dr.steps.map((s) => s.kind), ['start', 'write', 'check', 'end']);
  const back = toDefinition(dr); assert.deepEqual(back.nodes.map((n) => n.nodeId), d.nodes.map((n) => n.nodeId)); assert.deepEqual(back.edges.map((e) => [e.fromNodeId, e.toNodeId]), d.edges.map((e) => [e.fromNodeId, e.toNodeId]));
  assert.equal(back.verificationPolicy.requireVerificationForSuccess, true); assert.equal(back.verificationPolicy.verifiers[0].appliesToNodeIds[0], 'check');
  assert.equal(back.terminalStateMapping.unverifiedSuccessAllowed, false);
  assert.deepEqual(back, d, 'an open and a write-back with no edit give the same definition');
  assert.ok(validateLoop(back, kinds).ok, validateLoop(back, kinds).errors.join('; '));
});

test('editing returns new drafts and leaves the old one alone; undo and redo walk back and forth', () => {
  const { dr } = mk(); const h = createHistory(dr);
  const d2 = addStep(h.current, 'review'); h.push(d2); assert.equal(d2.steps.length, 5); assert.equal(dr.steps.length, 4, 'the original is unchanged');
  const d3 = moveStep(d2, 'review', 251, 333); h.push(d3); assert.deepEqual([d3.steps[4].x, d3.steps[4].y], [250, 330]);
  assert.equal(h.undo().steps[4].x === 250, false); assert.equal(h.undo().steps.length, 4); assert.equal(h.canUndo(), false); assert.equal(h.redo().steps.length, 5); assert.ok(h.canRedo());
  h.push(setStep(h.current, 'review', { name: 'Tone', prompt: 'Is the tone right?' })); assert.equal(h.canRedo(), false, 'a new edit clears redo');
});

test('adding: one of a single kind only, ids are free ones, required steps cannot be removed, wires close up when a step goes', () => {
  const { dr } = mk();
  assert.throws(() => addStep(dr, 'write'), /only one Writer/);
  let d = addStep(dr, 'review'); d = addStep(d, 'review'); assert.deepEqual(d.steps.filter((s) => s.kind === 'review').map((s) => s.id), ['review', 'review2']);
  assert.equal(freeId(toDefinition(d), 'review'), 'review3');
  assert.throws(() => removeStep(dr, 'check'), /stays/);
  d = connect(d, 'check', 'review'); d = connect(d, 'review', 'end'); d = disconnect(d, d.wires.find((w) => w.from === 'check' && w.to === 'end').id);
  const closed = removeStep(d, 'review'); assert.ok(closed.wires.some((w) => w.from === 'check' && w.to === 'end'), 'check now leads to end'); assert.ok(!closed.steps.some((s) => s.id === 'review'));
});

test('a second way out of a step becomes a gateway: the first wire gets the "passes" test, the new one is the default; the result validates', () => {
  let { dr } = mk(); dr = connect(dr, 'check', 'write');
  const cw = dr.wires.filter((w) => w.from === 'check'); assert.equal(cw.find((w) => w.to === 'end').cond, 'passed'); assert.equal(cw.find((w) => w.to === 'write').cond, '');
  const def = toDefinition(dr); assert.equal(def.gateways.length, 1); assert.equal(def.gateways[0].outcomes[0].targetNodeId, 'end'); assert.equal(def.gateways[0].defaultOrTerminalFailurePath.targetNodeId, 'write');
  assert.ok(validateLoop(def, kinds).ok, validateLoop(def, kinds).errors.join('; '));
  dr = setWire(dr, dr.wires.find((w) => w.to === 'write').id, { label: 'redo' }); assert.equal(toDefinition(dr).edges.find((e) => e.toNodeId === 'write').label, 'redo');
  assert.throws(() => connect(dr, 'check', 'check'), /itself/); assert.throws(() => connect(dr, 'check', 'write'), /already wired/); assert.throws(() => connect(dr, 'check', 'ghost'), /no such step/);
  // a gateway that is re-opened reads back the same tests
  assert.deepEqual(openDraft(def, kinds).wires.filter((w) => w.from === 'check').map((w) => [w.to, w.cond]).sort(), [['end', 'passed'], ['write', '']]);
});

test('validation: the engine\'s rules, then the kinds\' rules, with plain reasons', () => {
  const { d } = mk(); const base = JSON.parse(JSON.stringify(d));
  assert.ok(validateLoop(base, kinds).ok);
  const noWriter = JSON.parse(JSON.stringify(base)); noWriter.nodes = noWriter.nodes.filter((n) => n.nodeId !== 'write'); noWriter.edges = [edge('e1', 'start', 'check'), edge('e3', 'check', 'end')]; assert.ok(validateLoop(noWriter, kinds).errors.some((e) => /needs a Writer step/.test(e)));
  const noPrompt = JSON.parse(JSON.stringify(base)); noPrompt.nodes.find((n) => n.nodeId === 'write').config.systemPrompt = ' '; assert.ok(validateLoop(noPrompt, kinds).errors.some((e) => /needs a prompt/.test(e)));
  const foreign = JSON.parse(JSON.stringify(base)); foreign.nodes[1].implementation.slotId = 'rm-rf'; assert.ok(validateLoop(foreign, kinds).errors.some((e) => /not a step this app can run/.test(e)));
  const needs = JSON.parse(JSON.stringify(base)); needs.nodes.push(kinds.make('review', 'review', 0, 0)); needs.nodes = needs.nodes.filter((n) => n.nodeId !== 'check'); needs.edges = [edge('e1', 'start', 'write'), edge('e2', 'write', 'review'), edge('e3', 'review', 'end')]; assert.ok(validateLoop(needs, kinds).errors.some((e) => /Reviewer needs a Check step/.test(e)));
  const wrongId = JSON.parse(JSON.stringify(base)); wrongId.nodes[1].nodeId = 'w'; wrongId.edges = [edge('e1', 'start', 'w'), edge('e2', 'w', 'check'), edge('e3', 'check', 'end')]; assert.ok(validateLoop(wrongId, kinds).errors.some((e) => /must have the id "write"/.test(e)));
  assert.ok(!validateLoop({}, kinds).ok); assert.ok(!validateLoop(null, kinds).ok); assert.ok(validateLoop(base).ok, 'no kinds: the engine\'s rules alone');
});

test('tidy lays steps out in run order; defaults live in the input schema and survive a write', () => {
  const { dr } = mk(); const t = tidy(moveStep(dr, 'end', 10, 400)); assert.ok(t.steps.find((s) => s.id === 'start').x < t.steps.find((s) => s.id === 'write').x);
  const def = toDefinition(dr); setDefaults(def, { goal: 'a note', threshold: 7, hint: '' }); assert.deepEqual(defaultsOf(def), { goal: 'a note', threshold: 7 }); assert.equal(nameOf(def), 'Basic');
  setDefaults(def, { goal: '' }); assert.equal(defaultsOf(def).goal, undefined);
});

// The designer's typed operations beyond the edit-script corpus: identity on open/save, structured findings, the refusal contract,
// proposals and the semantic diff, the connection grammar, and a property test over random edit scripts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setStart, setEnd, setCategory, setOnFailure, retarget, renameStep } from '../designer.js';
import { createKinds, typedSlotNode, openDraft, toDefinition, addStep, removeStep, moveStep, setStep, connect, disconnect, setWire, setGateway, setBudget, setMeta, setNodeField, addParam, removeParam, addSubloop, applyProposal, semanticDiff, connectionDraft, connectionStep, validateLoop, DesignerRefusal, DESIGNER_OPS, applyOp, createHistory } from '../designer.js';
import { validateDefinition } from '../validate.js';
import { semanticDigest } from '../digest.js';
import { baseDef, edge } from './helpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const kinds = createKinds([
  { id: 'start', slotId: 'k-start', category: 'DETERMINISTIC_TRANSFORMATION', label: 'Start', single: true, required: true, fixed: true, make: (id, x, y) => typedSlotNode({ id, category: 'DETERMINISTIC_TRANSFORMATION', slotId: 'k-start', name: 'Start', passthrough: true, x, y }) },
  { id: 'make', slotId: 'k-make', category: 'MODEL_INFERENCE', label: 'Maker', single: true, required: true, prompt: true, escalates: true },
  { id: 'build', slotId: 'k-build', category: 'DETERMINISTIC_TRANSFORMATION', label: 'Build', single: true, escalates: true, conditions: [['ok', 'built'], ['!ok', 'rejected']] },
  { id: 'check', slotId: 'k-check', category: 'VERIFIER', label: 'Check', single: true, required: true, verifier: true, escalates: true, conditions: [['passed', 'passes'], ['!passed', 'fails']] },
  { id: 'review', slotId: 'k-review', category: 'MODEL_INFERENCE', label: 'Reviewer', prompt: true, conditions: [['ok', 'ok'], ['!ok', 'notes']] },
  { id: 'polish', slotId: 'k-polish', category: 'MODEL_INFERENCE', label: 'Polish', prompt: true },
  { id: 'capability', implementation: 'CAPABILITY_BINDING', category: 'DETERMINISTIC_TRANSFORMATION', label: 'Capability' },
  { id: 'end', slotId: 'k-end', category: 'DETERMINISTIC_TRANSFORMATION', label: 'End', single: true, required: true, fixed: true, make: (id, x, y) => typedSlotNode({ id, category: 'DETERMINISTIC_TRANSFORMATION', slotId: 'k-end', name: 'End', passthrough: true, x, y }) },
]);
function loop() {
  const d = baseDef({ loopId: 'ops.loop', name: 'Ops', objective: 'Make ${goal}.', budgets: { steps: 30, wallClockSeconds: 600, tokens: 100000, cost: { amount: 2, currency: 'USD' }, toolCalls: 10 } });
  d.inputSchema = { location: 'INLINE', inlineSchema: { type: 'object', properties: { goal: { type: 'string' } } } };
  d.nodes = [kinds.make('start', 'start', 40, 150), kinds.make('make', 'make', 150, 120, { prompt: 'Make ${goal}.' }), kinds.make('build', 'build', 260, 120), kinds.make('check', 'check', 380, 120), kinds.make('end', 'end', 520, 150)];
  d.edges = [edge('e1', 'start', 'make'), edge('e2', 'make', 'build'), edge('e3', 'build', 'check'), edge('e4', 'check', 'end', 'pass', 'g-check'), edge('e5', 'check', 'make', 'fix', 'g-check')];
  d.gateways = [{ gatewayId: 'g-check', exhaustive: false, outcomes: [{ label: 'pass', conditionExpression: 'passed', priority: 1, targetNodeId: 'end' }], defaultOrTerminalFailurePath: { label: 'fix', conditionExpression: null, priority: null, targetNodeId: 'make' } }];
  d.verificationPolicy = { requireVerificationForSuccess: true, verifiers: [{ verifierId: 'v-hard-checks', appliesToNodeIds: ['check'], requiredForSuccess: true }] };
  d.terminalStateMapping = { unverifiedSuccessAllowed: false, nodeFailureEscalations: ['make', 'build', 'check'].map((nodeId) => ({ nodeId, onFailure: 'FAILED_SAFE' })) };
  return d;
}

const digestOrError = async (d) => { try { return (await semanticDigest(d)).digest; } catch (e) { return `error ${e.code} ${e.path}`; } };

test('open and write back is the identity, byte for byte, for every repo fixture and for the base loop', async () => {
  const dir = join(here, '..', 'schemas', 'fixtures', 'loop-definition.v2');
  const defs = [loop(), ...['valid', 'invalid', 'adversarial'].flatMap((sub) => readdirSync(join(dir, sub)).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, sub, f), 'utf8'))))];
  for (const def of defs) {
    for (const k of [kinds, undefined]) {
      const back = toDefinition(openDraft(def, k)); assert.equal(JSON.stringify(back), JSON.stringify(def));
      // A definition fb-loop-canon-1 cannot represent (e.g. a fractional legacy cost; valid/01 is amended by D2) must fail the same way
      // before and after the round trip (WP-02 made a fractional number a LOOP-PKG-003 error).
      if (Array.isArray(def.nodes) && def.nodes.every((n) => n && n.nodeId)) assert.equal(await digestOrError(back), await digestOrError(def));
    }
  }
});

// Forge's shipped loops live in the Alloy repository (PolyForm-NC; owner decision D5: they are not copied here).
// Point ALLOY_FORGE_LOOPS at forge/loops to check them here.
const forgeDir = process.env.ALLOY_FORGE_LOOPS;
test('Forge\'s shipped loops keep their semantic digest through open/save (ALLOY_FORGE_LOOPS)', { skip: !forgeDir || !existsSync(forgeDir) ? 'ALLOY_FORGE_LOOPS not set (owner decision D5)' : false }, async () => {
  const files = readdirSync(forgeDir).filter((f) => f.endsWith('.loop.json')); assert.ok(files.length >= 6);
  for (const f of files) { const def = JSON.parse(readFileSync(join(forgeDir, f), 'utf8')); const back = toDefinition(openDraft(def, kinds)); assert.equal((await semanticDigest(back)).digest, (await semanticDigest(def)).digest, f); assert.deepEqual(back.budgets, def.budgets, f); }
});

test('edits leave the draft they were given alone; wire ids survive edits so a canvas selection stays', () => {
  const d0 = openDraft(loop(), kinds), snap = JSON.stringify(d0.def);
  const d1 = addStep(d0, 'review'), d2 = moveStep(d1, 'review', 333, 333), d3 = setStep(d2, 'make', { name: 'Maker!' });
  assert.equal(JSON.stringify(d0.def), snap);
  const wid = d0.wires.find((w) => w.from === 'check' && w.to === 'make').id;
  const d4 = disconnect(d3, d3.wires.find((w) => w.from === 'build' && w.to === 'check').id);
  assert.equal(d4.wires.find((w) => w.from === 'check' && w.to === 'make').id, wid);
  const d5 = connect(d4, 'build', 'review'); assert.ok(d5.added && d5.added.startsWith('w')); assert.ok(!d4.wires.some((w) => w.id === d5.added && (w.from !== 'build' || w.to !== 'review')));
});

test('setStep writes only what changed: the same name on a node without config.name adds nothing', async () => {
  const def = loop(); delete def.nodes[2].config.name; const d = openDraft(def, kinds);
  const same = setStep(d, 'build', { name: 'build', prompt: '' }); assert.equal(JSON.stringify(toDefinition(same)), JSON.stringify(def));
  assert.equal(toDefinition(setStep(d, 'build', { name: 'Builder' })).nodes[2].config.name, 'Builder');
});

test('connect never throws for a missing test: it returns the unchanged draft with needsCondition; applyOp turns that into a refusal', () => {
  const d = openDraft(loop(), kinds); const r = connect(d, 'make', 'end');
  assert.equal(r.needsCondition, true); assert.deepEqual(r.pending, { from: 'make', to: 'end' }); assert.equal(JSON.stringify(r.def), JSON.stringify(d.def)); assert.ok(Array.isArray(r.steps));
  assert.throws(() => applyOp(d, { op: 'connect', args: ['make', 'end'] }), (e) => e instanceof DesignerRefusal && e.code === 'needsCondition');
  const ok = connect(d, 'make', 'end', { cond: 'skip == true', label: 'skip' }); assert.ok(validateDefinition(toDefinition(ok)).valid);
});

test('validateLoop: structured findings with node ids; the old string views are unchanged; slotless kinds count as host kinds', () => {
  const def = loop(); def.nodes[1].config.systemPrompt = ''; const v = validateLoop(def, kinds);
  assert.ok(v.findings.some((f) => f.code === 'DESIGNER-KIND-PROMPT' && f.objectId === 'make' && f.severity === 'ERROR'));
  assert.ok(v.errors.includes('Maker needs a prompt')); assert.equal(v.ok, false);
  const bad = loop(); bad.edges.push(edge('e9', 'make', 'end')); const vb = validateLoop(bad, kinds);
  assert.ok(vb.errors.some((e) => /^LOOP-GRAPH-003: /.test(e))); assert.ok(vb.findings.some((f) => f.code === 'LOOP-GRAPH-003' && f.objectId === 'make'));
  const cap = loop(); cap.nodes.splice(2, 0, { ...typedSlotNode({ id: 'obs', category: 'DETERMINISTIC_TRANSFORMATION', slotId: null }), implementation: { kind: 'CAPABILITY_BINDING', capabilityId: 'fb.workspace.observe' } });
  assert.equal(openDraft(cap, kinds).steps[2].kind, 'capability'); assert.ok(!validateLoop(cap, kinds).findings.some((f) => f.objectId === 'obs' && f.code === 'DESIGNER-KIND-UNKNOWN'));
  const noHost = createKinds(kinds.list.filter((k) => k.id !== 'capability')); assert.ok(validateLoop(cap, noHost).errors.some((e) => /capability binding this app has no step kind/.test(e)));
});

test('semanticDiff: presentation-only changes are no change; authority widening is listed apart; validation before and after', () => {
  const a = loop(), b = toDefinition(moveStep(openDraft(a, kinds), 'make', 500, 500)); assert.equal(semanticDiff(a, b).empty, true);
  const c = toDefinition(setNodeField(addStep(openDraft(a, kinds), 'polish'), 'make', 'requestedCapabilities', ['fb.network.egress']));
  const diff = semanticDiff(a, c); assert.deepEqual(diff.nodes.added, ['polish']); assert.deepEqual(diff.authority, [{ nodeId: 'make', change: 'capabilities', added: ['fb.network.egress'], removed: [], widening: true }]);
  assert.equal(diff.validation.before.valid, true);
});

test('applyProposal: one history entry, nothing applied on refusal', () => {
  const d = openDraft(loop(), kinds), h = createHistory(d);
  const p = applyProposal(d, [{ op: 'addStep', args: ['polish'] }, { op: 'setBudget', args: ['steps', 50] }]); assert.ok(p.ok); h.push(p.draft);
  assert.equal(h.undo(), d); assert.equal(h.canUndo(), false);
  const bad = applyProposal(d, [{ op: 'setBudget', args: ['steps', 50] }, { op: 'nope', args: [] }]); assert.equal(bad.ok, false); assert.equal(bad.refused.index, 1); assert.equal(bad.draft, d);
});

test('the connection grammar: cancel from any intermediate state is a pure discard; a new step can be the destination', () => {
  const d = openDraft(loop(), kinds); let c = connectionDraft();
  c = connectionStep(c, d, { type: 'selectSource', from: 'build' }); c = connectionStep(c, d, { type: 'connectFromHere' });
  assert.deepEqual(connectionStep(c, d, { type: 'cancel' }), { state: 'IDLE' });
  c = connectionStep(c, d, { type: 'chooseDestination', newKind: 'polish' }); c = connectionStep(c, d, { type: 'label', label: 'rejected' }); c = connectionStep(c, d, { type: 'condition', cond: '!ok' });
  c = connectionStep(c, d, { type: 'preview' }); assert.equal(c.state, 'PREVIEWING'); assert.deepEqual(c.preview.diff.nodes.added, ['polish']);
  const done = connectionStep(c, d, { type: 'commit' }); assert.equal(done.state, 'COMMITTED');
  const def = toDefinition(done.draft); assert.equal(def.gateways.find((g) => g.gatewayId === 'g-build').outcomes[0].conditionExpression, '!ok');
  assert.throws(() => connectionStep({ state: 'IDLE' }, d, { type: 'cancel' }), /not possible/);
  assert.throws(() => connectionStep(connectionStep(connectionDraft(), d, { type: 'selectSource', from: 'build' }), d, { type: 'commit' }), (e) => e.code === 'illegalTransition');
});

test('every operation is exported by name for proposals and edit scripts', () => {
  for (const n of ['addStep', 'removeStep', 'moveStep', 'setStep', 'connect', 'disconnect', 'setWire', 'tidy', 'setMeta', 'setBudget', 'setNodeField', 'addParam', 'removeParam', 'setParam', 'setGateway', 'addSubloop', 'setVerification', 'setStart', 'setEnd', 'setCategory', 'setOnFailure', 'retarget', 'renameStep']) assert.equal(typeof DESIGNER_OPS[n], 'function', n);
});

// ── property: 200 random edit scripts. After every operation that is not refused, the only errors the definition may have are the ones a
// draft has while it is still being wired (LOOP-GRAPH-001 no end reachable, LOOP-GRAPH-004 a cycle with no way out yet). When the
// script ends with every step able to reach the end, the definition is valid.
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }
const CONDS = ['passed', '!passed', 'ok', 'score > 3', 'round < 2', 'decision == "approved"', '', 'passed &&'];
test('property: 200 random edit scripts over host kinds give a valid draft (up to unfinished wiring) or a refused operation', () => {
  let accepted = 0, refused = 0, fullyValid = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed), pick = (a) => a[Math.floor(r() * a.length)]; let d = openDraft(loop(), kinds);
    for (let i = 0; i < 25; i++) {
      const ids = d.steps.map((s) => s.id), ws = d.wires, ops = [
        () => addStep(d, pick(['review', 'polish', 'build'])),
        () => removeStep(d, pick(ids)),
        () => connect(d, pick(ids), pick(ids), r() < 0.5 ? { cond: pick(CONDS), label: pick(['a', 'b', '', 'pass']) } : {}),
        () => (ws.length ? disconnect(d, pick(ws).id) : d),
        () => (ws.length ? setWire(d, pick(ws).id, pick([{ cond: pick(CONDS) }, { label: pick(['x', 'pass', 'fix', '']) }, { priority: pick([1, 2, 3, null, 1.5]) }])) : d),
        () => (d.gateways.length ? setGateway(d, pick(d.gateways).gatewayId, pick([{ exhaustive: r() < 0.5 }, { defaultWire: pick(ws).id }, { defaultWire: null }, { conditions: [{ wire: pick(ws).id, cond: pick(CONDS) }] }])) : d),
        () => setStep(d, pick(ids), { name: pick(['A', 'B']), prompt: pick(['Do it.', '']) }),
        () => moveStep(d, pick(ids), r() * 800, r() * 600),
        () => setBudget(d, pick(['steps', 'tokens', 'toolCalls', 'wallClockSeconds']), pick([0, 1, 40, -3, 2.5])),
        () => setNodeField(d, pick(ids), pick(['retryPolicy', 'idempotencyMode', 'sideEffectClass', 'authorityClass']), pick([{ maxRetries: 1 }, 'PURE', 'NOPE', 'EXTERNAL_VISIBLE', 'READ'])),
        () => pick([addParam, removeParam])(d, pick(['goal', 'tone'])),
        () => setMeta(d, { name: pick(['n1', 'n2']) }),
        () => addSubloop(d, 'sub/x.json', pick([0, 1, 3])),
      ];
      let next;
      try { next = pick(ops)(); } catch (e) { if (e instanceof DesignerRefusal || /stays|only one|itself|no such step|already wired|unknown step kind/.test(e.message)) { refused++; continue; } throw e; }
      if (next.needsCondition) { refused++; continue; }
      d = next; accepted++;
      const errs = validateDefinition(toDefinition(d)).findings.filter((f) => f.severity === 'ERROR' && !['LOOP-GRAPH-001', 'LOOP-GRAPH-004'].includes(f.code));
      assert.deepEqual(errs.map((f) => `${f.code} ${f.message}`), [], `seed ${seed}, step ${i}`);
    }
    const rep = validateDefinition(toDefinition(d)); const wiring = rep.findings.filter((f) => f.severity === 'ERROR');
    if (!wiring.length) fullyValid++; else assert.ok(wiring.every((f) => ['LOOP-GRAPH-001', 'LOOP-GRAPH-004'].includes(f.code)));
  }
  assert.ok(accepted > 1000 && refused > 200 && fullyValid >= 20, `accepted ${accepted}, refused ${refused}, fully valid ${fullyValid}`);
});

// w2fix-b: the structure operations (WP-18 regressions) and minor-unit money (owner decision D2).
test('setStart moves the start to a step that leads into the old one; setEnd and renameStep keep the loop valid', () => {
  let d = openDraft(loop(), kinds);
  d = addStep(d, 'polish'); d = connect(d, 'polish', 'start');
  d = setStart(d, 'polish'); assert.equal(d.def.startNodeId, 'polish'); assert.equal(validateDefinition(d.def).valid, true);
  d = renameStep(d, 'polish', 'opener'); assert.equal(d.def.startNodeId, 'opener'); assert.equal(d.renamed, 'opener');
  d = renameStep(d, 'check', 'gate');
  assert.deepEqual(d.def.verificationPolicy.verifiers[0].appliesToNodeIds, ['gate']);
  assert.ok(d.def.gateways[0].outcomes.length && d.def.edges.some((e) => e.fromNodeId === 'gate' && e.gatewayId));
  d = setEnd(d, 'build'); assert.deepEqual(d.def.terminalNodeIds, ['end', 'build']);
  d = setCategory(d, 'build', 'TYPED_TOOL'); assert.equal(d.def.nodes.find((n) => n.nodeId === 'build').category, 'TYPED_TOOL');
  d = setOnFailure(d, 'build', 'STOPPED_POLICY'); assert.equal(d.def.nodes.find((n) => n.nodeId === 'build').onFailureTerminalState, 'STOPPED_POLICY');
  assert.equal(validateDefinition(d.def).valid, true);
  assert.throws(() => retarget(d, { from: 'gate', to: 'make' }, 'nowhere'), (e) => e instanceof DesignerRefusal && e.code === 'noSuchStep');
});

test('setBudget takes Money in minor units (D2) and never leaves two cost figures', () => {
  let d = openDraft(loop(), kinds);
  d = setBudget(d, 'cost', { amountMinor: 250, currency: 'USD' });
  assert.deepEqual(d.def.budgets.cost, { amountMinor: 250, currency: 'USD' });
  d = setBudget(d, 'cost', 3); assert.deepEqual(d.def.budgets.cost, { currency: 'USD', amount: 3 }, 'a legacy amount drops amountMinor');
  for (const bad of [{ amountMinor: 2.5, currency: 'USD' }, { amountMinor: -1, currency: 'USD' }, { amountMinor: 5, currency: 'usd' }]) assert.throws(() => setBudget(d, 'cost', bad), (e) => e instanceof DesignerRefusal && e.code === 'invalid', JSON.stringify(bad));
});

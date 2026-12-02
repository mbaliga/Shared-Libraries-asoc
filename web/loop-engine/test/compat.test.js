// Can this app run this loop? The outcome levels of LOOP_COMPATIBILITY_CONTRACT §3, per node, for two pretend apps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCompatibility, withoutUnavailable, profileFromServers, OUTCOMES, AXES_COVERED } from '../compat.js';
import { validateDefinition } from '../validate.js';
import { node, passthrough, edge, baseDef } from './helpers.js';

const cats = ['DETERMINISTIC_TRANSFORMATION', 'MODEL_INFERENCE', 'VERIFIER', 'HUMAN_DECISION', 'ARTIFACT_IMPORT_EXPORT'];
const slotNode = (id, category, slot, over = {}) => node(id, category, { implementation: { kind: 'TYPED_SLOT', slotId: slot }, ...over });
const loop = (nodes, extra = {}) => baseDef({ loopId: 'x.loop', nodes: [passthrough('start'), ...nodes, passthrough('end')], edges: [edge('e0', 'start', nodes[0].nodeId), ...nodes.slice(1).map((n, i) => edge('e' + (i + 1), nodes[i].nodeId, n.nodeId)), edge('eN', nodes[nodes.length - 1].nodeId, 'end')], ...extra });
const forge = profileFromServers({ app: 'forge', categories: cats, slots: ['t-start', 'forge-designer', 'forge-build', 'forge-check', 'forge-critic', 'forge-review'], capabilities: ['fb.forge.ops_propose', 'fb.forge.ops_apply', 'fb.forge.check_run'], models: true });
const ide = profileFromServers({ app: 'ide', categories: cats, slots: ['ide-plan', 'ide-edit'], capabilities: ['fb.repo.read', 'fb.repo.write_draft'], models: false });
const L = (nodes, extra) => { const d = loop(nodes, extra); for (const n of d.nodes) if (n.nodeId === 'start' || n.nodeId === 'end') n.implementation = { kind: 'TYPED_SLOT', slotId: 'std-passthrough' }; return d; };
forge.slots.push('std-passthrough'); ide.slots.push('std-passthrough');

test('the loops used here are valid engine loops, so every result below is about the app and not the loop', () => {
  assert.equal(validateDefinition(L([slotNode('a', 'MODEL_INFERENCE', 'forge-designer')])).valid, true);
});

test('a loop made for the app is COMPATIBLE; the outcome names exist and the axes covered are stated', () => {
  const r = evaluateCompatibility(L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer', { requestedCapabilities: ['fb.forge.ops_propose'] }), slotNode('c', 'VERIFIER', 'forge-check', { requestedCapabilities: ['fb.forge.check_run'] })]), forge);
  assert.equal(r.outcome, 'COMPATIBLE'); assert.ok(r.runnable); assert.deepEqual(r.findings, []); assert.ok(OUTCOMES.includes(r.outcome)); assert.ok(AXES_COVERED.includes('capability'));
});

test('a loop made for another app: its steps cannot run here (UNSUPPORTED), per node, with the way out', () => {
  const r = evaluateCompatibility(L([slotNode('p', 'MODEL_INFERENCE', 'ide-plan', { requestedCapabilities: ['fb.repo.read'] }), slotNode('e', 'MODEL_INFERENCE', 'ide-edit', { requestedCapabilities: ['fb.repo.write_draft'] })]), forge);
  assert.equal(r.outcome, 'UNSUPPORTED'); assert.equal(r.runnable, false); assert.deepEqual([r.perNode.p, r.perNode.e], ['missing', 'missing']);
  assert.equal(r.findings[0].code, 'LOOP-COMPAT-NODE'); assert.equal(r.findings[0].remediationType, 'USE_OTHER_APP'); assert.match(r.findings[0].observed, /forge cannot run/);
});

test('a step the app can run that asks for a capability it does not have: BLOCKED, and the remedy is to connect a provider', () => {
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer', { requestedCapabilities: ['fb.forge.ops_propose', 'fb.repo.read'] })]);
  const r = evaluateCompatibility(d, forge); assert.equal(r.outcome, 'BLOCKED'); assert.equal(r.findings[0].code, 'LOOP-COMPAT-CAPABILITY'); assert.deepEqual(r.findings[0].capabilities, ['fb.repo.read']); assert.equal(r.findings[0].remediationType, 'CONNECT_PROVIDER');
  // connect a server that DECLARES it provides that capability, and the same loop is compatible
  const withServer = profileFromServers({ ...forge, app: 'forge', categories: cats, slots: forge.slots, capabilities: forge.capabilities, models: true, servers: [{ id: 'git-mcp', provides: ['fb.repo.read'], tools: ['read_file'] }] });
  assert.equal(evaluateCompatibility(d, withServer).outcome, 'COMPATIBLE'); assert.deepEqual(withServer.providers['fb.repo.read'], ['git-mcp']);
  assert.equal(profileFromServers({ app: 'a', categories: cats, slots: [], servers: [{ id: 's', tools: ['fb.repo.read'] }] }).capabilities.includes('fb.repo.read'), false, 'tool names are never read as capabilities');
});

test('an optional step that is not available: DEGRADED, and the loop that would run has that step closed up and still validates', () => {
  const opt = slotNode('r', 'MODEL_INFERENCE', 'ide-review', { config: { name: 'Style review', optional: true, systemPrompt: 'x' } });
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer'), opt, slotNode('c', 'VERIFIER', 'forge-check')]);
  const r = evaluateCompatibility(d, forge); assert.equal(r.outcome, 'DEGRADED'); assert.ok(r.runnable); assert.equal(r.perNode.r, 'degraded'); assert.match(r.findings[0].remediation, /optional: the loop runs without it/);
  const run = withoutUnavailable(d, r); assert.ok(!run.nodes.some((n) => n.nodeId === 'r')); assert.ok(run.edges.some((e) => e.fromNodeId === 'd' && e.toNodeId === 'c')); assert.equal(validateDefinition(run).valid, true, JSON.stringify(validateDefinition(run).findings));
  assert.ok(d.nodes.some((n) => n.nodeId === 'r'), 'the original is untouched');
  assert.throws(() => withoutUnavailable(L([slotNode('p', 'MODEL_INFERENCE', 'ide-plan')]), evaluateCompatibility(L([slotNode('p', 'MODEL_INFERENCE', 'ide-plan')]), forge)), /required step/);
});

test('a step that decides where the loop goes is never optional, even when marked: leaving it out would leave the loop with no way back', () => {
  const gate = slotNode('g', 'MODEL_INFERENCE', 'ide-gate', { config: { name: 'Gate', optional: true, systemPrompt: 'x' } });
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer'), gate]); d.nodes.push(slotNode('z', 'MODEL_INFERENCE', 'forge-designer')); d.edges = d.edges.filter((e) => e.fromNodeId !== 'g'); d.edges.push(edge('x1', 'g', 'end', 'done', 'gw'), edge('x2', 'g', 'd', 'again', 'gw'));
  d.gateways = [{ gatewayId: 'gw', exhaustive: false, outcomes: [{ label: 'done', conditionExpression: 'ok', priority: 1, targetNodeId: 'end' }], defaultOrTerminalFailurePath: { label: 'again', conditionExpression: null, priority: null, targetNodeId: 'd' } }];
  const r = evaluateCompatibility(d, forge); assert.notEqual(r.outcome, 'DEGRADED'); assert.equal(r.perNode.g, 'missing');
});

test('no model set up for a required model slot: COMPATIBLE_WITH_BINDINGS, bind it and it is COMPATIBLE', () => {
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')], { bindingSlots: [{ slotId: 'designer-model', kind: 'MODEL', required: true }] });
  const r = evaluateCompatibility(d, { ...forge, models: false }); assert.equal(r.outcome, 'COMPATIBLE_WITH_BINDINGS'); assert.ok(r.runnable); assert.equal(r.findings[0].remediationType, 'BIND_SLOT');
  assert.equal(evaluateCompatibility(d, { ...forge, models: { 'designer-model': true } }).outcome, 'COMPATIBLE'); assert.equal(evaluateCompatibility(d, forge).outcome, 'COMPATIBLE');
});

test('engine and schema: a loop that needs a newer engine, or is not a loop, is UNSUPPORTED; precedence puts UNSUPPORTED over BLOCKED over DEGRADED', () => {
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')], { minEngineVersion: '2.0.0' }); const r = evaluateCompatibility(d, forge); assert.equal(r.outcome, 'UNSUPPORTED'); assert.equal(r.findings[0].code, 'LOOP-COMPAT-ENGINE'); assert.equal(r.findings[0].remediationType, 'UPDATE_APP');
  assert.equal(evaluateCompatibility({ nodes: 1 }, forge).outcome, 'UNSUPPORTED'); assert.equal(evaluateCompatibility(L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')], { maxEngineVersion: '0.9.0' }), forge).outcome, 'UNSUPPORTED');
  const mixed = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer', { requestedCapabilities: ['fb.repo.read'] }), slotNode('o', 'MODEL_INFERENCE', 'zzz', { config: { optional: true, name: 'o' } })]); assert.equal(evaluateCompatibility(mixed, forge).outcome, 'BLOCKED');
  const bad = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer', { requestedCapabilities: ['fb.repo.read'] }), slotNode('x', 'MODEL_INFERENCE', 'ide-plan')]); assert.equal(evaluateCompatibility(bad, forge).outcome, 'UNSUPPORTED');
  const cat = L([slotNode('h', 'HUMAN_DECISION', 'forge-approve')]); assert.equal(evaluateCompatibility(cat, { ...forge, categories: ['MODEL_INFERENCE', 'DETERMINISTIC_TRANSFORMATION'] }).findings[0].requirement, 'node category HUMAN_DECISION');
  assert.equal(evaluateCompatibility(d, ide).outcome, 'UNSUPPORTED');
});

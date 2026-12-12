// WP-04 unit tests beside the scenario vectors: the static LOOP-GRAPH-004 passthrough-cycle rule, the structured stop
// classification and the runner's macrotask yield.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateDefinition, stopCategory, GraphRunner, YIELD_EVERY_HOPS, failureClassOf, TimeoutError } from '../index.js';
import { baseDef, passthrough, node, edge, refineDef, seqDef, allOnDevice } from './helpers.js';

const cycleDef = (bNode) => baseDef({
  nodes: [passthrough('start'), passthrough('a'), bNode, passthrough('end')],
  edges: [edge('e0', 'start', 'a'), edge('e1', 'a', 'end', 'exit', 'g'), edge('e2', 'a', 'b', 'again', 'g'), edge('e3', 'b', 'a')],
  gateways: [{ gatewayId: 'g', exhaustive: true, outcomes: [
    { label: 'exit', conditionExpression: 'round > 3', priority: 1, targetNodeId: 'end' },
    { label: 'again', conditionExpression: null, priority: 2, targetNodeId: 'b' }] }],
});

test('LOOP-GRAPH-004 rejects a cycle made only of passthrough nodes', () => {
  const r = validateDefinition(cycleDef(passthrough('b')));
  assert.equal(r.valid, false);
  const f = r.findings.filter((x) => x.code === 'LOOP-GRAPH-004');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'ERROR');
  assert.match(f[0].message, /only of passthrough nodes/);
});

test('LOOP-GRAPH-004 passthrough rule leaves cycles through an executing node alone', () => {
  const r = validateDefinition(cycleDef(node('b', 'MODEL_INFERENCE')));
  assert.deepEqual(r.findings.filter((x) => x.code === 'LOOP-GRAPH-004'), []);
  assert.deepEqual(validateDefinition(refineDef()).findings.filter((x) => x.code === 'LOOP-GRAPH-004'), []);
});

test('LOOP-GRAPH-004 flags a passthrough self-loop', () => {
  const d = baseDef({ nodes: [passthrough('start'), passthrough('end')], edges: [edge('e0', 'start', 'start', 'again', 'g'), edge('e1', 'start', 'end', 'exit', 'g')],
    gateways: [{ gatewayId: 'g', exhaustive: true, outcomes: [{ label: 'exit', conditionExpression: 'round > 3', priority: 1, targetNodeId: 'end' }, { label: 'again', conditionExpression: null, priority: 2, targetNodeId: 'start' }] }] });
  assert.ok(validateDefinition(d).findings.some((x) => x.code === 'LOOP-GRAPH-004' && /passthrough/.test(x.message)));
});

test('stopCategory classifies structured stops, not strings', () => {
  assert.equal(stopCategory({ kind: 'dead-end', reason: 'anything' }), 'NODE_FAILURE_NO_SIDE_EFFECTS');
  assert.equal(stopCategory({ kind: 'budget', dimension: 'cost' }), 'BUDGET_COST_EXHAUSTED');
  assert.equal(stopCategory({ kind: 'cap', dimension: 'visits' }), 'BUDGET_STEPS_EXHAUSTED');
  assert.equal(stopCategory({ kind: 'failure', state: 'STOPPED_BUDGET' }), 'NODE_FAILURE_NO_SIDE_EFFECTS');
  assert.equal(stopCategory({ kind: 'failure', state: 'STOPPED_BUDGET', dimension: 'wall' }), 'BUDGET_WALL_CLOCK_EXHAUSTED');
  assert.equal(stopCategory({ kind: 'failure', state: 'TARGET_STATE_UNKNOWN' }), 'SIDE_EFFECT_OUTCOME_UNCONFIRMED');
  assert.equal(stopCategory({ kind: 'params' }), 'VALIDATION_FAILURE');
});

test('failureClassOf: failureClass, then code, then TIMEOUT', () => {
  assert.equal(failureClassOf(Object.assign(new Error('x'), { failureClass: 'RATE_LIMITED' })), 'RATE_LIMITED');
  assert.equal(failureClassOf(Object.assign(new Error('x'), { code: 'ECONNRESET' })), 'ECONNRESET');
  assert.equal(failureClassOf(new TimeoutError('t')), 'TIMEOUT');
  assert.equal(failureClassOf(new Error('x')), 'UNCLASSIFIED');
});

test('the runner yields a macrotask every YIELD_EVERY_HOPS visits', async () => {
  const d = cycleDef(passthrough('b'));
  d.gateways[0].outcomes[0].conditionExpression = 'round > 1000000';
  let ticks = 0;
  const iv = setInterval(() => ticks++, 0);
  const res = await new GraphRunner({ tierOf: allOnDevice,}).run(d, 'go', { hardCap: 1000, visitCap: YIELD_EVERY_HOPS * 20, nodeVisitCap: 1e9 });
  clearInterval(iv);
  assert.equal(res.stop.kind, 'cap');
  assert.equal(res.totalVisits, YIELD_EVERY_HOPS * 20 + 1);
  assert.ok(ticks >= 5, `timers ran ${ticks} times during the run`);
});

test('a throwing emit observer does not break a run', async () => {
  const res = await new GraphRunner({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: async () => 'x' } }).run(seqDef(2), 'go', { emit: () => { throw new Error('bad listener'); } });
  assert.equal(res.stop.kind, 'end');
  assert.ok(res.hookErrors.length > 0);
});

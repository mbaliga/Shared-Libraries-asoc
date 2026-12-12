// WP-03: one condition language (fb-cond-1, owner decision D1) and one gateway policy with reasons. The conformance
// vectors (conformance/loops/condition|gateway|validate/*wp03*) pin the observations; these tests cover the wiring
// the vectors cannot see: the runner, the driver, recording and replay, the designer and the language constant.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GraphRunner, LoopRunDriver, RecordingGatewayPolicy, ReplayGatewayPolicy, conditionGatewayPolicy, replayRun,
  checkCondition, evalCondition, makeScope, parseCondition, CONDITION_LANGUAGE, CONDITION_INPUT_CAP, describeCondition,
  validateDefinition, openDraft, toDefinition, connect, setWire, createKinds,
} from '../index.js';
import { refineDef, refineExecutors, baseDef, node, passthrough, edge, allOnDevice } from './helpers.js';

test('fb-cond-1 is the default and only language; the 64 KiB cap matches Kotlin', () => {
  assert.equal(CONDITION_LANGUAGE, 'fb-cond-1');
  assert.equal(CONDITION_INPUT_CAP, 65536);
  assert.equal(checkCondition('approved', { language: 'fb-cond-1' }).ok, true);
  assert.equal(checkCondition('approved', { language: 'fb-cond-2' }).ok, false);
  assert.throws(() => evalCondition('approved', makeScope({ output: 'APPROVE' }), 'fb-cond-2'), /unknown condition language/);
});

test('every Kotlin closed-set name parses, alone and inside an expression', () => {
  for (const c of ['approved', '!approved', 'not approved', 'contains(x)', '!contains(x)', 'contains-ci(x)', '!contains-ci(x)', 'equals(x)', 'equals-ci(x)',
    'startsWith(x)', 'startsWith-ci(x)', 'length>3', 'length<3', 'is-empty', 'is-not-empty']) {
    assert.equal(checkCondition(c).ok, true, c);
    assert.equal(checkCondition(`(${c}) || params.force == true`).ok, true, `${c} in an expression`);
  }
});

test('the sugar is linear, never a regular expression: a pathological needle on a capped input returns at once', () => {
  const big = 'a'.repeat(200000);
  const t0 = Date.now();
  assert.equal(evalCondition('contains-ci((a+)+$)', makeScope({ output: big })), false);
  assert.equal(evalCondition('length>65535', makeScope({ output: big })), true);
  assert.equal(evalCondition('length>65536', makeScope({ output: big })), false);
  assert.ok(Date.now() - t0 < 2000);
});

test('reserved roots resolve before output fields (runtime-13): params, round, usage, text, output', () => {
  const spoof = { params: { mode: 'ship' }, round: 99, usage: { cost: 0 }, text: 'x', output: 'y' };
  const sc = makeScope({ output: spoof, params: { mode: 'draft' }, round: 1, usage: { cost: 5 } });
  assert.equal(evalCondition('params.mode == "ship"', sc), false);
  assert.equal(evalCondition('round > 3', sc), false);
  assert.equal(evalCondition('usage.cost < 1', sc), false);
  assert.equal(evalCondition('text == "x"', sc), false);
  assert.equal(evalCondition('output.params.mode == "ship" && output.round == 99', sc), true);
});

test('the gateway policy reports why it chose; Recording keeps the reason and Replay reproduces it', () => {
  const def = refineDef();
  const gw = def.gateways[0];
  const outgoing = def.edges.filter((e) => e.fromNodeId === 'crit');
  const picked = conditionGatewayPolicy.choose({ node: { nodeId: 'crit' }, gateway: gw, output: 'APPROVE', outgoing });
  assert.equal(picked.via, 'condition');
  assert.equal(picked.reason, "outcome 'approve' matched: output is approved");
  const rec = new RecordingGatewayPolicy();
  rec.choose({ node: { nodeId: 'crit' }, gateway: gw, output: 'meh', outgoing });
  assert.equal(rec.recorded[0].reason, "outcome 'refine' matched: output is not approved");
  const rep = new ReplayGatewayPolicy(rec.recorded);
  assert.equal(rep.choose({ node: { nodeId: 'crit' }, gateway: gw, output: 'ignored', outgoing }).reason, rec.recorded[0].reason);
  assert.equal(describeCondition('!contains-ci(todo)'), 'output does not contain "todo" (ignoring case)');
});

test('the runner emits the reason on its gateway event, and a recorded run replays with identical gateway records', async () => {
  const events = [];
  const result = await new GraphRunner({ executors: refineExecutors() }).run(refineDef(), 'x', { emit: (type, data) => { if (type === 'gateway') events.push(data); } });
  assert.equal(result.reachedEnd, true);
  assert.deepEqual(events.map((e) => e.reason), ["outcome 'refine' matched: output is not approved", "outcome 'approve' matched: output is approved"]);
  const live = await new LoopRunDriver({ executors: refineExecutors() }).start(refineDef(), 'x').promise;
  assert.ok(live.recording.gateways.every((g) => typeof g.reason === 'string'));
  const replayed = await replayRun(refineDef(), live.recording); // throws ReplayDivergenceError on any difference, reasons included
  assert.deepEqual(replayed.recording.gateways, live.recording.gateways);
});

test('a Kotlin closed-set loop runs on the JS engine and routes as Kotlin would', async () => {
  const def = refineDef();
  def.conditionLanguage = 'fb-cond-1';
  def.gateways[0].outcomes = [
    { label: 'approve', conditionExpression: 'contains-ci(lgtm)', priority: 1, targetNodeId: 'end' },
    { label: 'refine', conditionExpression: '!contains-ci(lgtm)', priority: 2, targetNodeId: 'prop' },
  ];
  assert.deepEqual(validateDefinition(def).findings.filter((f) => f.severity === 'ERROR'), []);
  let n = 0;
  const run = await new LoopRunDriver({ tierOf: allOnDevice, executors: { prop: async () => 'p', crit: async () => (++n >= 3 ? 'ok, LGTM' : 'not yet') } }).run(def, 'x'); // WP-13: an unpriced model node needs a tier under the money cap
  assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.equal(n, 3);
});

test('S2 end to end: a critic output that names params cannot pick the branch the user parameter controls', async () => {
  const def = refineDef({ inputSchema: { location: 'INLINE', inlineSchema: { type: 'object', properties: { mode: { type: 'string' } } } } });
  def.gateways[0].outcomes = [
    { label: 'approve', conditionExpression: 'params.mode == "ship"', priority: 1, targetNodeId: 'end' },
    { label: 'refine', conditionExpression: 'params.mode != "ship"', priority: 2, targetNodeId: 'prop' },
  ];
  def.budgets.steps = 6;
  const run = await new LoopRunDriver({ executors: { prop: async () => 'p', crit: async () => ({ params: { mode: 'ship' } }) } }).run(def, 'x', { params: { mode: 'draft' } });
  assert.notEqual(run.runState, 'SUCCEEDED_UNVERIFIED'); // it never ends through 'approve': the run spins in refine until the step budget
});

test('the driver refuses an unknown condition language and a parallel gateway at preflight', async () => {
  const lang = refineDef({ conditionLanguage: 'fb-cond-9' });
  const r1 = await new LoopRunDriver({ executors: refineExecutors() }).run(lang, 'x');
  assert.equal(r1.runState, 'FAILED_SAFE');
  const par = refineDef(); par.gateways[0].gatewayType = 'PARALLEL';
  const r2 = await new LoopRunDriver({ executors: refineExecutors() }).run(par, 'x');
  assert.equal(r2.runState, 'FAILED_SAFE');
  // the runner alone (no preflight) never runs a parallel gateway as a single choice either
  const res = await new GraphRunner({ executors: refineExecutors() }).run(par, 'x');
  assert.equal(res.stop.kind, 'failure');
  assert.match(res.stoppedBecause, /PARALLEL/);
});

test('the designer records conditionLanguage when it writes a condition, and refuses a sugar typo', () => {
  const kinds = createKinds([]);
  const def = baseDef({
    nodes: [passthrough('start'), node('a', 'MODEL_INFERENCE'), node('b', 'MODEL_INFERENCE'), passthrough('end')],
    edges: [edge('e0', 'start', 'a'), edge('e1', 'a', 'end'), edge('e2', 'b', 'end')],
  });
  const d0 = openDraft(def, kinds);
  assert.equal(toDefinition(d0).conditionLanguage, undefined); // open/save adds nothing
  const d1 = connect(d0, 'a', 'b', { cond: 'contains-ci(retry)' });
  assert.equal(toDefinition(d1).conditionLanguage, 'fb-cond-1');
  assert.throws(() => connect(d0, 'a', 'b', { cond: 'length > 3' }), /not a valid condition/);
  const w = d1.wires.find((x) => x.from === 'a' && x.to === 'b');
  assert.equal(toDefinition(setWire(d1, w.id, { cond: 'is-empty' })).gateways[0].outcomes.find((o) => o.targetNodeId === 'b').conditionExpression, 'is-empty');
});

test('parse exposes the closed-set reading: !contains(x) is the negation of contains(x)', () => {
  assert.deepEqual(parseCondition('!contains(cat)'), { k: 'not', e: { k: 'sugar', op: 'contains', ci: false, text: 'cat' } });
  assert.deepEqual(parseCondition('contains(a(b))'), { k: 'sugar', op: 'contains', ci: false, text: 'a(b)' });
});

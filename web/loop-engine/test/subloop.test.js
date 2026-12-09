// WP-14 (runtime-11; LOOP_ENGINEERING_SPEC_V2.1 §17): bounded subloops run by the engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GraphRunner, LoopRunDriver, replayRun, toLedgerEntries, toTreeNodes, measuredTotalMinor, MAX_SUBLOOP_DEPTH } from '../index.js';
import { baseDef, node, passthrough, edge, seqDef, allOnDevice } from './helpers.js';
import { subloopParentDef } from './fork-helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A child loop: start > c1 > c2 > end (model nodes, slot 'child'). */
const childDef = (over = {}) => {
  const d = seqDef(2, { over: { loopId: 'child.loop', ...over } });
  for (const n of d.nodes) if (n.category === 'MODEL_INFERENCE') n.implementation = { kind: 'TYPED_SLOT', slotId: 'child' };
  return d;
};
const resolverFor = (map) => async (ref) => map[ref] ?? null;

test('R15: a self-embedding subloop with maxRecursionDepth 1 fails at depth 2 (never succeeds), and nothing is retried', async () => {
  const def = subloopParentDef('self', { maxRecursionDepth: 1, nodeOver: { retryPolicy: { maxRetries: 3, backoff: 'NONE' } } });
  const out = await new LoopRunDriver({ executors: {} }).execute(def, 'q', { resolveSubloop: async () => def });
  assert.equal(out.run.runState, 'FAILED_SAFE');
  assert.match(out.run.terminalReason.detail, /would run at depth 2, above its depth limit of 1/);
  // the depth-1 child's attempt at t1 is one attempt, not four (SubloopError is never retried)
  assert.equal(out.result.attempts.length, 1);
});

test('depth: a child runs at depth 1 under maxRecursionDepth 1; the limit is the tightest along the chain and never above MAX_SUBLOOP_DEPTH', async () => {
  const ok = await new LoopRunDriver({ executors: { child: async () => 'c' }, tierOf: allOnDevice }).execute(subloopParentDef('child.loop', { maxRecursionDepth: 1 }), 'q', { resolveSubloop: resolverFor({ 'child.loop': childDef() }) });
  assert.equal(ok.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.equal(ok.result.steps[0].subloop.depth, 1);
  assert.equal(ok.result.steps[0].subloop.runState, 'SUCCEEDED_UNVERIFIED');
  // a recursive chain declaring maxRecursionDepth 50 still stops at the engine ceiling
  const deep = subloopParentDef('self', { maxRecursionDepth: 50 });
  const r = await new GraphRunner({ executors: {}, tierOf: allOnDevice }).run(deep, 'q', { resolveSubloop: async () => deep, hardCap: 100 });
  assert.equal(r.stop.kind, 'failure');
  assert.match(r.stoppedBecause, new RegExp(`depth ${MAX_SUBLOOP_DEPTH + 1}, above its depth limit of ${MAX_SUBLOOP_DEPTH}`));
});

test("the child's spend is charged to the parent: totals, the subloop step, the ledger and the steps budget", async () => {
  const ex = { child: async (_n, _i, ctx) => { ctx.reportUsage({ tier: 'cloud', tokensIn: 10, tokensOut: 2, cost: { amountMinor: 7, currency: 'USD' } }); return 'child says hi'; } };
  const out = await new LoopRunDriver({ executors: ex }).execute(subloopParentDef(), 'q', { resolveSubloop: resolverFor({ 'child.loop': childDef() }) });
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  const res = out.result;
  assert.equal(res.totalCostMinor, 14);
  assert.equal(res.totalTokensIn, 20);
  assert.equal(res.steps.length, 1);
  assert.equal(res.steps[0].output, 'child says hi');
  assert.equal(res.steps[0].costMinor, 14);
  assert.equal(res.usage.steps, 3); // the subloop step plus the child's two
  let k = 0;
  const rows = toLedgerEntries(res, toTreeNodes('o', res, { loopRunId: 'r', idGen: () => `n${k++}` }), { runId: 'r' });
  assert.equal(measuredTotalMinor(rows), 14);
  assert.deepEqual(out.run.usage.cost, { amountMinor: 14, currency: 'USD' });
});

test("the child's budget is carved: the node's declared share, and never more than the parent has left", async () => {
  const pay = (minor) => async (_n, _i, ctx) => { ctx.reportUsage({ tier: 'cloud', cost: { amountMinor: minor, currency: 'USD' } }); return 'x'; };
  // declared share 10 minor; the child's steps cost 8 each: the second overruns the share
  const share = await new GraphRunner({ executors: { child: pay(8) } }).run(subloopParentDef('child.loop', { subloop: { budget: { costMinor: 10 } } }), 'q', { resolveSubloop: resolverFor({ 'child.loop': childDef() }) });
  assert.equal(share.stop.state, 'STOPPED_BUDGET');
  assert.equal(share.stop.dimension, 'cost');
  assert.equal(share.totalCostMinor, 16); // what the child really spent is charged, overrun included
  // no declared share: the parent's remaining tokens (50) bound the child, whose own budget allows 1e8
  const parent = subloopParentDef('child.loop', { over: { budgets: { steps: 100, wallClockSeconds: 0, tokens: 50, cost: { amount: 10, currency: 'USD' }, toolCalls: 10 } } });
  const tok = await new GraphRunner({ executors: { child: async (_n, _i, ctx) => { ctx.reportUsage({ tier: 'on-device', tokensIn: 40, tokensOut: 0 }); return 'x'; } } }).run(parent, 'q', { resolveSubloop: resolverFor({ 'child.loop': childDef() }) });
  assert.equal(tok.stop.state, 'STOPPED_BUDGET');
  assert.equal(tok.stop.dimension, 'tokens');
});

test('a child cost that is unknown makes the parent cost unknown (fail closed under the money cap)', async () => {
  const out = await new LoopRunDriver({ executors: { child: async () => 'unpriced model step' } }).execute(subloopParentDef(), 'q', { resolveSubloop: resolverFor({ 'child.loop': childDef() }) });
  assert.equal(out.run.runState, 'STOPPED_BUDGET');
  assert.match(out.run.terminalReason.detail, /cost unknown/);
});

test('a child money budget in another currency than the capped parent is refused (no exchange rate)', async () => {
  const child = childDef({ budgets: { steps: 10, wallClockSeconds: 0, tokens: 1000, cost: { amount: 1, currency: 'EUR' }, toolCalls: 0 } });
  const r = await new GraphRunner({ executors: { child: async () => 'x' }, tierOf: allOnDevice }).run(subloopParentDef(), 'q', { resolveSubloop: resolverFor({ 'child.loop': child }) });
  assert.equal(r.stop.state, 'STOPPED_BUDGET');
  assert.match(r.stoppedBecause, /EUR.*USD.*no exchange rate/);
});

test('authority is not inherited: a child node that widens the subloop node is refused STOPPED_POLICY; each child node is authorised on its own', async () => {
  const resolve = (child) => resolverFor({ 'child.loop': child });
  const capChild = childDef(); capChild.nodes[1].requestedCapabilities = ['fb.net.http'];
  const a = await new LoopRunDriver({ executors: { child: async () => 'x' }, tierOf: allOnDevice }).execute(subloopParentDef(), 'q', { resolveSubloop: resolve(capChild) });
  assert.equal(a.run.runState, 'STOPPED_POLICY');
  assert.match(a.run.terminalReason.detail, /requests fb\.net\.http/);
  const rungChild = childDef(); rungChild.nodes[1].authorityClass = 'EXECUTE_EXTERNAL';
  const b = await new GraphRunner({ executors: { child: async () => 'x' }, tierOf: allOnDevice }).run(subloopParentDef(), 'q', { resolveSubloop: resolve(rungChild) });
  assert.equal(b.stop.state, 'STOPPED_POLICY');
  const fxChild = childDef(); fxChild.nodes[1].sideEffectClass = 'REVERSIBLE_LOCAL';
  const c = await new GraphRunner({ executors: { child: async () => 'x' }, tierOf: allOnDevice }).run(subloopParentDef(), 'q', { resolveSubloop: resolve(fxChild) });
  assert.equal(c.stop.state, 'STOPPED_POLICY');
  // within the request: runs, and authorize is asked for the subloop node and for every child node
  const asked = [];
  const ok = await new GraphRunner({ executors: { child: async () => 'x' }, tierOf: allOnDevice }).run(subloopParentDef(), 'q', { resolveSubloop: resolve(childDef()), authorize: (n) => { asked.push(n.nodeId); return true; } });
  assert.equal(ok.reachedEnd, true);
  assert.deepEqual(asked, ['t1', 't1', 't2']);
  // a child node the host refuses stops the run, although the subloop node itself was authorised
  const no = await new GraphRunner({ executors: { child: async () => 'x' }, tierOf: allOnDevice }).run(subloopParentDef(), 'q', { resolveSubloop: resolve(childDef()), authorize: (n, ctx) => !(n.nodeId === 't2') });
  assert.equal(no.stop.state, 'STOPPED_POLICY');
});

test('terminal-state mapping: explicit, and never hiding possible side effects', async () => {
  const failing = { child: async () => { throw new Error('child broke'); } };
  const resolve = resolverFor({ 'child.loop': childDef() });
  // default: a child FAILED_SAFE takes the node's onFailureTerminalState
  const d = await new GraphRunner({ executors: failing, tierOf: allOnDevice }).run(subloopParentDef('child.loop', { nodeOver: { onFailureTerminalState: 'STOPPED_POLICY' } }), 'q', { resolveSubloop: resolve });
  assert.equal(d.stop.state, 'STOPPED_POLICY');
  // FAILED_SAFE -> SUCCEEDED: the parent goes on
  const m = await new GraphRunner({ executors: failing, tierOf: allOnDevice }).run(subloopParentDef('child.loop', { subloop: { terminalStateMapping: { FAILED_SAFE: 'SUCCEEDED' } } }), 'q', { resolveSubloop: resolve });
  assert.equal(m.reachedEnd, true);
  assert.equal(m.steps[0].subloop.runState, 'FAILED_SAFE');
  // FAILED_SIDE_EFFECTS_POSSIBLE cannot be mapped away
  const ext = childDef(); for (const n of ext.nodes) if (n.category === 'MODEL_INFERENCE') n.sideEffectClass = 'EXTERNAL_VISIBLE';
  const parent = subloopParentDef('child.loop', { subloop: { terminalStateMapping: { FAILED_SIDE_EFFECTS_POSSIBLE: 'SUCCEEDED' } }, nodeOver: { sideEffectClass: 'EXTERNAL_VISIBLE', idempotencyMode: 'IDEMPOTENT_WITH_KEY', idempotencyKeyStrategy: 'k' } });
  const s = await new LoopRunDriver({ executors: failing, tierOf: allOnDevice }).execute(parent, 'q', { resolveSubloop: resolverFor({ 'child.loop': ext }) });
  assert.equal(s.run.runState, 'FAILED_SIDE_EFFECTS_POSSIBLE');
});

test('a REFERENCED_SUBLOOP pinned by package digest runs only on the same digest', async () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  const parent = subloopParentDef('x', { nodeOver: { implementation: { kind: 'REFERENCED_SUBLOOP', referencedLoopId: 'child.loop', referencedSemanticVersion: '1.0.0', referencedPackageDigest: digest } } });
  const ex = { child: async () => 'c' };
  const asked = [];
  const good = await new GraphRunner({ executors: ex, tierOf: allOnDevice }).run(parent, 'q', { resolveSubloop: async (ref, info) => { asked.push([ref, info.semanticVersion, info.packageDigest]); return { definition: childDef(), packageDigest: digest }; } });
  assert.equal(good.reachedEnd, true);
  assert.deepEqual(asked, [['child.loop', '1.0.0', digest]]);
  const bad = await new GraphRunner({ executors: ex, tierOf: allOnDevice }).run(parent, 'q', { resolveSubloop: async () => ({ definition: childDef(), packageDigest: 'sha256:' + 'b'.repeat(64) }) });
  assert.equal(bad.stop.state, 'STOPPED_POLICY');
  const bare = await new GraphRunner({ executors: ex, tierOf: allOnDevice }).run(parent, 'q', { resolveSubloop: async () => childDef() });
  assert.equal(bare.stop.state, 'STOPPED_POLICY'); // a bare definition cannot prove its digest
});

test('without the engine resolving the child, a host executor runs the node (with ctx.subloopDepth); with neither, preflight refuses', async () => {
  let depthSeen = null;
  const host = { t1: async (_n, _i, ctx) => { depthSeen = ctx.subloopDepth; return 'host ran it'; } };
  const viaHost = await new LoopRunDriver({ executors: host, tierOf: allOnDevice }).execute(subloopParentDef(), 'q', { resolveSubloop: async () => null });
  assert.equal(viaHost.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.equal(viaHost.result.finalOutput, 'host ran it');
  assert.equal(depthSeen, 0);
  const none = await new LoopRunDriver({ executors: {} }).run(subloopParentDef(), 'q');
  assert.equal(none.runState, 'FAILED_SAFE');
  assert.match(none.terminalReason.detail, /No executor bound for node 't1'/);
});

test('cancel reaches into the child; a child decision uses the parent state machine legally', async () => {
  let aborted = false;
  const hang = { child: (_n, _i, ctx) => new Promise((_r, rej) => ctx.signal.addEventListener('abort', () => { aborted = true; const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }, { once: true })) };
  const h = new LoopRunDriver({ executors: hang, tierOf: allOnDevice }).start(subloopParentDef(), 'q', { resolveSubloop: resolverFor({ 'child.loop': childDef() }) });
  setTimeout(() => h.cancel(), 20);
  const out = await h.promise;
  assert.equal(out.run.runState, 'CANCELLED');
  assert.ok(aborted);
  // a HUMAN_DECISION inside the child enters the parent's WAITING_USER and back
  const humanChild = baseDef({ loopId: 'child.loop', nodes: [passthrough('start'), node('ask', 'HUMAN_DECISION'), passthrough('end')], edges: [edge('a', 'start', 'ask'), edge('b', 'ask', 'end')] });
  const run = await new LoopRunDriver({ executors: { ask: async () => { await sleep(5); return 'yes'; } }, tierOf: allOnDevice }).run(subloopParentDef(), 'q', { resolveSubloop: resolverFor({ 'child.loop': humanChild }) });
  assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.deepEqual(run.eventLog.map((e) => e.toState).slice(-4), ['RUNNING', 'WAITING_USER', 'RUNNING', 'SUCCEEDED_UNVERIFIED']);
});

test('input and output mapping; a run with a subloop replays from its recording without re-running the child', async () => {
  const seen = [];
  const ex = { child: async (n, input) => { seen.push([n.nodeId, input.objective, input.params.topic]); return `${n.nodeId} on ${input.params.topic}`; } };
  const def = subloopParentDef('child.loop', { subloop: { objective: 'Summarise ${topic}', params: { topic: 'child-${topic}' }, output: 'outputs' } });
  def.inputSchema = { location: 'INLINE', inlineSchema: { type: 'object', properties: { topic: { type: 'string' } } } };
  const out = await new LoopRunDriver({ executors: ex, tierOf: allOnDevice }).execute(def, 'go', { params: { topic: 'rivers' }, resolveSubloop: resolverFor({ 'child.loop': childDef() }) });
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.deepEqual(seen, [['t1', 'Summarise rivers', 'child-rivers'], ['t2', 'Summarise rivers', 'child-rivers']]);
  assert.deepEqual(out.result.finalOutput, { t1: 't1 on child-rivers', t2: 't2 on child-rivers' });
  const replayed = await replayRun(def, out.recording);
  assert.equal(replayed.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.equal(seen.length, 2); // the child was not run again
});

// WP-14 (owner decision D7; runtime-07): token fork/join for PARALLEL and INCLUSIVE gateways.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GraphRunner, LoopRunDriver, replayRun, validateDefinition, RecordingGatewayPolicy, conditionGatewayPolicy, toLedgerEntries, toTreeNodes, measuredTotalMinor } from '../index.js';
import { baseDef, node, passthrough, edge, allOnDevice } from './helpers.js';
import { moaDef, voteDef, inclusiveDef } from './fork-helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errorsOf = (def) => validateDefinition(def).findings.filter((f) => f.severity === 'ERROR');

/** Proposer executors that count concurrency; branch i sleeps delays[i] ms. */
function proposers(delays = [5, 5, 5]) {
  const stats = { live: 0, max: 0, calls: [] };
  const ex = {
    proposer: async (n) => {
      const i = +n.nodeId.slice(1);
      stats.calls.push(n.nodeId); stats.live++; stats.max = Math.max(stats.max, stats.live);
      await sleep(delays[i] ?? 5);
      stats.live--;
      return `answer ${n.nodeId}`;
    },
    agg: async (_n, input) => { stats.aggInput = input; return `synthesis of ${input.last.length}`; },
  };
  return { ex, stats };
}

test('MoA (Distiller fan-out-aggregate): a parallel split runs all N branches concurrently and the join waits for every one', async () => {
  const def = moaDef(3);
  assert.deepEqual(errorsOf(def), []);
  const { ex, stats } = proposers([30, 20, 10]); // the last branch finishes first
  const out = await new LoopRunDriver({ executors: ex, tierOf: allOnDevice }).execute(def, 'q');
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.equal(stats.max, 3);
  assert.deepEqual(stats.calls.sort(), ['p0', 'p1', 'p2']);
  // the aggregator ran once, after every branch, and sees the branches in branch order
  assert.deepEqual(stats.aggInput.last, ['answer p0', 'answer p1', 'answer p2']);
  assert.deepEqual(stats.aggInput.branches.map((b) => [b.label, b.output]), [['p0', 'answer p0'], ['p1', 'answer p1'], ['p2', 'answer p2']]);
  // steps are merged in branch order, whatever order they finished in, with indices assigned at the join
  assert.deepEqual(out.result.steps.map((s) => [s.index, s.nodeId]), [[0, 'p0'], [1, 'p1'], [2, 'p2'], [3, 'agg']]);
  assert.deepEqual(out.result.steps.slice(0, 3).map((s) => s.branch), ['/gfork@1:0', '/gfork@1:1', '/gfork@1:2']);
  assert.match(out.result.steps[3].output, /synthesis of 3/);
  // the fork is recorded with every chosen branch
  assert.deepEqual(out.recording.gateways, [{ nodeId: 'fork', gatewayId: 'gfork', gatewayType: 'PARALLEL', chosenEdgeRef: null, chosenEdgeRefs: ['e_f0', 'e_f1', 'e_f2'], alternativeRefs: [], reason: 'parallel split: all 3 branches' }]);
});

test('maxParallel bounds the branches running at once (gateway, then run option, then default 4)', async () => {
  const a = proposers([10, 10, 10, 10, 10, 10]);
  await new GraphRunner({ executors: a.ex, tierOf: allOnDevice }).run(moaDef(6, { maxParallel: 2 }), 'q');
  assert.equal(a.stats.max, 2);
  const b = proposers([10, 10, 10]);
  await new LoopRunDriver({ executors: b.ex, tierOf: allOnDevice }).run(moaDef(3), 'q', { maxParallel: 1 });
  assert.equal(b.stats.max, 1);
  const c = proposers([10, 10, 10, 10, 10, 10]);
  await new GraphRunner({ executors: c.ex, tierOf: allOnDevice }).run(moaDef(6), 'q');
  assert.equal(c.stats.max, 4);
});

test('multi-layer MoA: the fork is re-entered through a back edge and every layer forks and joins again', async () => {
  const def = moaDef(2, { rounds: 3 });
  assert.deepEqual(errorsOf(def), []);
  const { ex } = proposers([3, 1]);
  const out = await new LoopRunDriver({ executors: ex, tierOf: allOnDevice }).execute(def, 'q');
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.deepEqual(out.result.steps.map((s) => s.nodeId), ['p0', 'p1', 'agg', 'p0', 'p1', 'agg', 'p0', 'p1', 'agg']);
  assert.deepEqual(out.result.steps.filter((s) => s.branch).map((s) => s.branch), ['/gfork@1:0', '/gfork@1:1', '/gfork@2:0', '/gfork@2:1', '/gfork@3:0', '/gfork@3:1']);
});

test('sample-vote (Distiller): N samples run and the vote sees all of them', async () => {
  const answers = ['42', '41', '42', '42', '7'];
  const ex = {
    solver: async (n) => answers[+n.nodeId.slice(1)],
    vote: async (_n, input) => {
      const tally = {}; for (const a of input.branches.map((b) => b.output)) tally[a] = (tally[a] || 0) + 1;
      return Object.entries(tally).sort((x, y) => y[1] - x[1])[0][0];
    },
  };
  const out = await new LoopRunDriver({ executors: ex, tierOf: allOnDevice }).execute(voteDef(5), 'q');
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.equal(out.result.finalOutput, '42');
  assert.equal(out.result.steps.length, 6);
});

test('inclusive split takes every matching outcome and the join waits only for the activated set; no match takes the default alone', async () => {
  const calls = [];
  const mk = (cls) => ({ cls: async () => cls, a: async () => { calls.push('a'); return 'A'; }, b: async () => { calls.push('b'); return 'B'; }, c: async () => { calls.push('c'); return 'C'; }, d: async () => { calls.push('d'); return 'D'; } });
  const def = inclusiveDef();
  assert.deepEqual(errorsOf(def), []);
  const out = await new LoopRunDriver({ executors: mk('alpha and gamma'), tierOf: allOnDevice }).execute(def, 'q');
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.deepEqual(calls.sort(), ['a', 'c']);
  assert.deepEqual(out.result.steps.map((s) => s.nodeId), ['cls', 'a', 'c']);
  assert.deepEqual(out.recording.gateways[0].chosenEdgeRefs, ['ea', 'ec']);
  calls.length = 0;
  const none = await new LoopRunDriver({ executors: mk('nothing here'), tierOf: allOnDevice }).execute(def, 'q');
  assert.equal(none.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.deepEqual(calls, ['d']);
  assert.equal(none.recording.gateways[0].reason, "no condition matched - default path 'none'");
});

test('replay of a parallel run is deterministic: recordings are ordered by branch, whatever the timing, and replay reproduces the run', async () => {
  const def = moaDef(3, { rounds: 2 });
  // two runs with opposite branch timings record identically
  const r1 = await new LoopRunDriver({ executors: proposers([30, 15, 1]).ex, tierOf: allOnDevice }).execute(def, 'q');
  const r2 = await new LoopRunDriver({ executors: proposers([1, 15, 30]).ex, tierOf: allOnDevice }).execute(def, 'q');
  assert.deepEqual(r1.recording.gateways, r2.recording.gateways);
  assert.deepEqual(r1.recording.steps.map((s) => s.nodeId), r2.recording.steps.map((s) => s.nodeId));
  const replayed = await replayRun(def, r1.recording); // throws ReplayDivergenceError on any difference
  assert.equal(replayed.run.runState, r1.run.runState);
  assert.deepEqual(replayed.result.steps.map((s) => s.output), r1.result.steps.map((s) => s.output));
});

test('decisions inside branches are recorded per branch and replay from per-branch queues', async () => {
  // each branch is a small refine loop: w_i > c_i =EXCLUSIVE=> w_i (retry) | join
  const nodes = [passthrough('start'), passthrough('fork')];
  const edges = [edge('e0', 'start', 'fork')];
  const outcomes = []; const gateways = [];
  for (const i of [0, 1]) {
    nodes.push(node(`w${i}`), node(`c${i}`));
    edges.push(edge(`f${i}`, 'fork', `w${i}`, `b${i}`, 'gf'), edge(`wc${i}`, `w${i}`, `c${i}`), edge(`ok${i}`, `c${i}`, 'join', 'ok', `gc${i}`), edge(`again${i}`, `c${i}`, `w${i}`, 'again', `gc${i}`));
    outcomes.push({ label: `b${i}`, conditionExpression: null, priority: null, targetNodeId: `w${i}` });
    gateways.push({ gatewayId: `gc${i}`, exhaustive: true, outcomes: [{ label: 'ok', conditionExpression: 'approved', priority: 1, targetNodeId: 'join' }, { label: 'again', conditionExpression: '!approved', priority: 2, targetNodeId: `w${i}` }] });
  }
  nodes.push(passthrough('join'), passthrough('end'));
  edges.push(edge('ej', 'join', 'end'));
  gateways.unshift({ gatewayId: 'gf', gatewayType: 'PARALLEL', exhaustive: true, joinNodeId: 'join', outcomes });
  const def = baseDef({ loopId: 'branch-loops', nodes, edges, gateways });
  assert.deepEqual(errorsOf(def), []);
  const counts = { c0: 0, c1: 0 };
  const ex = {
    w0: async () => { await sleep(4); return 'draft'; }, w1: async () => 'draft',
    c0: async () => (++counts.c0 >= 3 ? 'APPROVED' : 'no'), c1: async () => (++counts.c1 >= 2 ? 'APPROVED' : 'no'),
  };
  const out = await new LoopRunDriver({ executors: ex, tierOf: allOnDevice }).execute(def, 'q');
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  const g = out.recording.gateways;
  assert.deepEqual(g.map((r) => [r.branch ?? '', r.nodeId, r.chosenEdgeRef]), [
    ['', 'fork', null],
    ['/gf@1:0', 'c0', 'again0'], ['/gf@1:0', 'c0', 'again0'], ['/gf@1:0', 'c0', 'ok0'],
    ['/gf@1:1', 'c1', 'again1'], ['/gf@1:1', 'c1', 'ok1'],
  ]);
  const replayed = await replayRun(def, out.recording);
  assert.equal(replayed.run.runState, 'SUCCEEDED_UNVERIFIED');
});

test('a branch that fails stops the run: its siblings are cancelled and awaited, and nothing is dispatched afterwards', async () => {
  const def = moaDef(3);
  let aborted = 0; let after = 0; let failedAt = null;
  const ex = {
    proposer: async (n, _i, ctx) => {
      if (failedAt) after++;
      if (n.nodeId === 'p1') { await sleep(5); failedAt = Date.now(); throw new Error('provider down'); }
      return new Promise((_res, rej) => ctx.signal.addEventListener('abort', () => { aborted++; const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }, { once: true }));
    },
    agg: async () => { after++; return 'x'; },
  };
  const out = await new LoopRunDriver({ executors: ex, tierOf: allOnDevice }).execute(def, 'q');
  assert.equal(out.run.runState, 'FAILED_SAFE');
  assert.equal(out.result.stop.branch, '/gfork@1:1');
  assert.match(out.run.terminalReason.detail, /p1: provider down/);
  assert.equal(aborted, 2);
  assert.equal(after, 0);
});

test('a sibling stopped with an EXTERNAL attempt still in flight makes the outcome TARGET_STATE_UNKNOWN', async () => {
  const def = moaDef(2);
  def.nodes.find((n) => n.nodeId === 'p0').sideEffectClass = 'EXTERNAL_VISIBLE';
  def.nodes.find((n) => n.nodeId === 'p0').idempotencyMode = 'IDEMPOTENT_WITH_KEY';
  def.nodes.find((n) => n.nodeId === 'p0').idempotencyKeyStrategy = 'run-node-visit';
  const ex = {
    proposer: async (n) => { if (n.nodeId === 'p1') { await sleep(5); throw new Error('boom'); } return new Promise(() => {}); }, // p0 never settles
    agg: async () => 'x',
  };
  const out = await new LoopRunDriver({ executors: ex, tierOf: allOnDevice, cancelGraceMs: 10 }).execute(def, 'q');
  assert.equal(out.run.runState, 'TARGET_STATE_UNKNOWN');
  assert.equal(out.run.sideEffectState, 'UNKNOWN');
});

test('each branch is held to its share of the budget left at the fork (per-branch reservation)', async () => {
  // tokens left 90 at the fork, 3 branches: 30 each. Branch 0 runs two steps of 30 tokens: the second has no room in
  // its share although the run as a whole has spent only 30 + 3 + 3.
  const def = moaDef(3, { over: { budgets: { steps: 100, wallClockSeconds: 0, tokens: 90, cost: { amount: 10, currency: 'USD' }, toolCalls: 10 } } });
  def.nodes.push(node('p0b', 'MODEL_INFERENCE'));
  def.edges = def.edges.filter((e) => e.edgeId !== 'e_j0').concat([edge('e_p0b', 'p0', 'p0b'), edge('e_j0b', 'p0b', 'join')]);
  assert.deepEqual(errorsOf(def), []);
  const seen = [];
  const ex = {
    proposer: async (n, _i, ctx) => { seen.push([n.nodeId, ctx.remaining.tokens]); ctx.reportUsage({ tier: 'on-device', tokensIn: n.nodeId === 'p0' ? 30 : 3, tokensOut: 0 }); return 'ok'; },
    p0b: async () => { seen.push(['p0b']); return 'never'; },
    agg: async () => 'x',
  };
  const out = await new GraphRunner({ executors: ex, tierOf: allOnDevice }).run(def, 'q');
  assert.equal(out.stop.kind, 'budget');
  assert.equal(out.stop.dimension, 'tokens');
  assert.equal(out.stop.branch, '/gfork@1:0');
  assert.ok(!seen.some(([id]) => id === 'p0b'));
  assert.deepEqual(seen.map(([id, left]) => [id, left]).sort(), [['p0', 30], ['p1', 30], ['p2', 30]]); // ctx.remaining is the share
  assert.equal(out.totalTokensIn, 36);
});

test('two branches that wait for a human take turns: the state machine stays legal and both decisions are recorded', async () => {
  const nodes = [passthrough('start'), passthrough('fork'), node('h0', 'HUMAN_DECISION'), node('h1', 'HUMAN_DECISION'), node('m', 'MODEL_INFERENCE'), passthrough('join'), passthrough('end')];
  const edges = [edge('e0', 'start', 'fork'), edge('f0', 'fork', 'h0', 'h0', 'g'), edge('f1', 'fork', 'h1', 'h1', 'g'), edge('f2', 'fork', 'm', 'm', 'g'), edge('j0', 'h0', 'join'), edge('j1', 'h1', 'join'), edge('j2', 'm', 'join'), edge('je', 'join', 'end')];
  const def = baseDef({ loopId: 'humans', nodes, edges, gateways: [{ gatewayId: 'g', gatewayType: 'PARALLEL', exhaustive: true, joinNodeId: 'join', outcomes: ['h0', 'h1', 'm'].map((t) => ({ label: t, conditionExpression: null, priority: null, targetNodeId: t })) }] });
  assert.deepEqual(errorsOf(def), []);
  let waiting = 0; let maxWaiting = 0;
  const human = async () => { waiting++; maxWaiting = Math.max(maxWaiting, waiting); await sleep(10); waiting--; return 'yes'; };
  const out = await new LoopRunDriver({ executors: { h0: human, h1: human, m: async () => 'model' }, tierOf: allOnDevice }).execute(def, 'q');
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.equal(maxWaiting, 1);
  assert.equal(out.run.userInterventions.filter((i) => i.kind === 'HUMAN_DECISION_SUPPLIED').length, 2);
  assert.deepEqual(out.run.eventLog.map((e) => e.toState).filter((s) => s === 'WAITING_USER' || s === 'RUNNING'), ['RUNNING', 'WAITING_USER', 'RUNNING', 'WAITING_USER', 'RUNNING']);
});

test('suspend during a fork pauses every branch once and resumes them', async () => {
  const { ex, stats } = proposers([20, 20, 20]);
  const h = new LoopRunDriver({ executors: ex, tierOf: allOnDevice }).start(moaDef(3, { rounds: 2 }), 'q');
  h.on('fork', () => { h.suspend(); setTimeout(() => h.resume(), 40); });
  const out = await h.promise;
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  const states = out.run.eventLog.map((e) => e.toState);
  assert.ok(states.includes('SUSPENDED'));
  assert.equal(stats.calls.length, 6);
});

test('cancel during a fork cancels every branch; no dispatch after the cancel', async () => {
  let afterCancel = 0; let cancelled = false;
  const ex = {
    proposer: async (_n, _i, ctx) => { if (cancelled) afterCancel++; return new Promise((res, rej) => { const t = setTimeout(() => res('late'), 200); ctx.signal.addEventListener('abort', () => { clearTimeout(t); const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }, { once: true }); }); },
    agg: async () => { afterCancel++; return 'x'; },
  };
  const h = new LoopRunDriver({ executors: ex, tierOf: allOnDevice }).start(moaDef(6, { maxParallel: 2 }), 'q');
  setTimeout(() => { cancelled = true; h.cancel(); }, 20);
  const out = await h.promise;
  assert.equal(out.run.runState, 'CANCELLED');
  assert.equal(afterCancel, 0);
});

test('nested forks: a branch can split again; steps merge in branch order at every level', async () => {
  const nodes = [passthrough('start'), passthrough('f1'), node('a'), passthrough('f2'), node('b1'), node('b2'), passthrough('j2'), node('c'), passthrough('j1'), passthrough('end')];
  const edges = [edge('e0', 'start', 'f1'), edge('x1', 'f1', 'a', 'a', 'G1'), edge('x2', 'f1', 'f2', 'b', 'G1'), edge('ya', 'a', 'j1'),
    edge('z1', 'f2', 'b1', 'b1', 'G2'), edge('z2', 'f2', 'b2', 'b2', 'G2'), edge('w1', 'b1', 'j2'), edge('w2', 'b2', 'j2'), edge('wc', 'j2', 'c'), edge('yc', 'c', 'j1'), edge('ee', 'j1', 'end')];
  const gw = (id, join, outs) => ({ gatewayId: id, gatewayType: 'PARALLEL', exhaustive: true, joinNodeId: join, outcomes: outs.map(([l, t]) => ({ label: l, conditionExpression: null, priority: null, targetNodeId: t })) });
  const def = baseDef({ loopId: 'nested', nodes, edges, gateways: [gw('G1', 'j1', [['a', 'a'], ['b', 'f2']]), gw('G2', 'j2', [['b1', 'b1'], ['b2', 'b2']])] });
  assert.deepEqual(errorsOf(def), []);
  const ex = { a: async () => { await sleep(15); return 'A'; }, b1: async () => { await sleep(5); return 'B1'; }, b2: async () => 'B2', c: async (_n, i) => i.last.join('+') };
  const out = await new LoopRunDriver({ executors: ex, tierOf: allOnDevice }).execute(def, 'q');
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.deepEqual(out.result.steps.map((s) => [s.index, s.nodeId, s.output]), [[0, 'a', 'A'], [1, 'b1', 'B1'], [2, 'b2', 'B2'], [3, 'c', 'B1+B2']]);
  assert.equal(out.result.steps[1].branch, '/G1@1:1/G2@1:0');
});

test('a host gateway policy without chooseAll still forks (never a single choice), and records through RecordingGatewayPolicy', async () => {
  const host = { choose: (ctx) => { if (ctx.gateway) throw new Error('never asked for a single choice at a fork'); return conditionGatewayPolicy.choose(ctx); } };
  const rec = new RecordingGatewayPolicy(host);
  const { ex } = proposers();
  const out = await new GraphRunner({ executors: ex, gatewayPolicy: rec, tierOf: allOnDevice }).run(moaDef(3), 'q');
  assert.equal(out.reachedEnd, true);
  assert.deepEqual(rec.recorded[0].chosenEdgeRefs, ['e_f0', 'e_f1', 'e_f2']);
});

test('branch spend is on the ledger: runner total equals the ledger measured sum, and onStep sees branch steps as they finish', async () => {
  const seen = [];
  const ex = {
    proposer: async (n, _i, ctx) => { ctx.reportUsage({ tier: 'cloud', tokensIn: 10, tokensOut: 5, cost: { amountMinor: 3 + +n.nodeId.slice(1), currency: 'USD' } }); return 'p'; },
    agg: async (_n, _i, ctx) => { ctx.reportUsage({ tier: 'cloud', cost: { amountMinor: 10, currency: 'USD' } }); return 'a'; },
  };
  const res = await new GraphRunner({ executors: ex }).run(moaDef(3), 'q', { onStep: (s) => seen.push([s.nodeId, s.branch ?? null, s.index]) });
  assert.equal(res.reachedEnd, true);
  assert.equal(res.totalCostMinor, 3 + 4 + 5 + 10);
  let k = 0;
  const rows = toLedgerEntries(res, toTreeNodes('o', res, { loopRunId: 'r', idGen: () => `n${k++}` }), { runId: 'r' });
  assert.equal(measuredTotalMinor(rows), res.totalCostMinor);
  assert.equal(seen.length, 4);
  assert.ok(seen.slice(0, 3).every(([, b, i]) => b && i === null)); // indices are assigned at the join
  assert.deepEqual(seen[3], ['agg', null, 3]);
  assert.deepEqual(res.steps.map((s) => s.index), [0, 1, 2, 3]);
  assert.deepEqual(res.attemptCharges.map((c) => c.stepIndex).sort(), [0, 1, 2, 3]); // every branch charge points at its merged step
});

test('validation (LOOP-GRAPH-003): fork/join structure', () => {
  const ok = moaDef(3);
  assert.deepEqual(errorsOf(ok), []);
  const only = (def) => errorsOf(def).map((f) => [f.code, f.objectId, f.message]);
  const noJoin = moaDef(2); delete noJoin.gateways[0].joinNodeId;
  assert.match(only(noJoin)[0][2], /no joinNodeId/);
  const cond = moaDef(2); cond.gateways[0].outcomes[0].conditionExpression = 'approved';
  assert.match(only(cond)[0][2], /PARALLEL: every branch is taken/);
  const term = moaDef(2); term.edges = term.edges.map((e) => (e.edgeId === 'e_j1' ? { ...e, toNodeId: 'end' } : e));
  assert.ok(only(term).some(([, , m]) => /reaches terminal 'end' before its join/.test(m)));
  const shared = moaDef(2); shared.edges = shared.edges.map((e) => (e.edgeId === 'e_j0' ? { ...e, toNodeId: 'p1' } : e));
  assert.ok(only(shared).some(([, , m]) => /share node 'p1'/.test(m)));
  const back = moaDef(2); back.edges.push(edge('e_back', 'p1', 'fork')); // p1 now has two plain exits as well
  assert.ok(only(back).some(([, , m]) => /loops back to the forking node 'fork'/.test(m)));
  const mp = moaDef(2, { maxParallel: 2 }); mp.gateways[0].maxParallel = 0;
  assert.match(only(mp)[0][2], /maxParallel 0/);
  const typo = moaDef(2); typo.gateways[0].gatewayType = 'PARALELL';
  assert.ok(only(typo).some(([, , m]) => /gatewayType 'PARALELL'/.test(m)));
  // every fork finding is on the gateway
  for (const d of [noJoin, cond, term, shared, mp]) assert.ok(errorsOf(d).every((f) => f.code === 'LOOP-GRAPH-003' && f.objectId === 'gfork'));
  // INCLUSIVE: outcomes need conditions; priorities are not required on a fork
  const inc = inclusiveDef(); inc.gateways[0].outcomes[1].conditionExpression = null;
  assert.match(only(inc)[0][2], /outcome 'beta' has no condition/);
  assert.deepEqual(errorsOf(inclusiveDef()), []);
});

test('the runner without preflight refuses a fork with no join (never one branch)', async () => {
  const def = moaDef(2); delete def.gateways[0].joinNodeId;
  const { ex } = proposers();
  const res = await new GraphRunner({ executors: ex, tierOf: allOnDevice }).run(def, 'q');
  assert.equal(res.stop.kind, 'failure');
  assert.match(res.stoppedBecause, /PARALLEL but declares no joinNodeId/);
  assert.equal(res.steps.length, 0);
});

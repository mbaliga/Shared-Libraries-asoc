// Wave-2 fix 5: engine turns and the run's event sequence (clock.js TurnGate). Usage reported in the instant an
// attempt is aborted replays before the attempt settles (verify:replay MAJOR 1, verify:parity MAJOR 1); events that
// share a millisecond replay in recorded order, on a real clock too; a what-if charges a call it stops where the
// recording did not as an upper bound (money never under-counted). The extended fuzzer runs here on fixed seeds in
// every variant (runon, honour, sync on a virtual clock; real on the real event loop).
import test from 'node:test';
import assert from 'node:assert/strict';
import { runCase } from './differential/whatif-fuzz.mjs';
import { LoopRunDriver, VirtualClock, TurnGate, replayRun, replayWhatIf, simulateWhatIf, ReplayDivergenceError, WhatIfUnanswerableError, RECORDING_VERSION, isTimelineRecording } from '../index.js';
import { seqDef, node, edge, passthrough, baseDef } from './helpers.js';

const BUDGETS = { steps: 100, wallClockSeconds: 0, tokens: 1e8, cost: { amountMinor: 1e8, currency: 'USD' }, toolCalls: 100 };
const money = (tokens, minor) => ({ tokensIn: tokens, tokensOut: 0, tier: 'cloud', cost: { amountMinor: minor, currency: 'USD' } });
const N = Number(process.env.LOOP_WHATIF_FUZZ5_N || 12);

for (const variant of ['runon', 'honour', 'sync', 'real']) {
  test(`what-if fuzzer, variant ${variant}: ${N} cases, every recording replays exactly and every answered what-if equals (or, where it assumed, is fail-safe against) the live run`, async () => {
    const problems = [];
    for (let i = 0; i < N; i++) {
      const r = await runCase(7_100_000 + i, variant);
      problems.push(...r.problems.map((p) => `case ${r.id}: ${p}`));
    }
    assert.deepEqual(problems, []);
  });
}

test('the turn gate: one continuation per turn, the others first come first served, every turn logged in order', async () => {
  const clock = new VirtualClock();
  const order = [];
  await clock.run(async () => {
    const gate = new TurnGate({ clock });
    gate.claim();
    gate.observe('a', () => order.push('a'));
    gate.observe('b', () => order.push('b'));
    order.push('first');
    await gate.turn('c');
    order.push('c');
    assert.deepEqual(gate.log.map((t) => t.id), ['a', 'b', 'c']);
    assert.deepEqual(gate.log.map((t) => t.seq), [1, 2, 3]);
  });
  assert.deepEqual(order, ['first', 'a', 'b', 'c']);
});

test('real clock: a call that reports its usage when the timeout aborts it, and rejects in that same millisecond, replays exactly (verify:parity new/y5-real.mjs)', async () => {
  const t = node('t1', 'MODEL_INFERENCE', { implementation: { kind: 'TYPED_SLOT', slotId: 's1' } });
  t.timeoutPolicy = { timeoutSeconds: 1, onTimeout: 'RETRY', graceSeconds: 0 }; t.retryPolicy = { maxRetries: 2, backoff: 'NONE', baseDelaySeconds: 0 };
  const def = baseDef({ loopId: 'y5', nodes: [passthrough('start'), t, passthrough('end')], edges: [edge('e0', 'start', 't1'), edge('e1', 't1', 'end')], budgets: BUDGETS });
  let n = 0;
  const ex = { t1: (_n, _i, ctx) => { n++; if (n === 1) return new Promise((_res, rej) => ctx.signal.addEventListener('abort', () => { ctx.reportUsage(money(900, 90)); rej(new Error('aborted')); }, { once: true }));
    ctx.reportUsage(money(10, 1)); return 'ok'; } };
  const out = await new LoopRunDriver({ executors: ex }).execute(def, 'go');
  assert.equal(out.result.totalCostMinor, 91);
  const rec = JSON.parse(JSON.stringify(out.recording));
  assert.equal(rec.clock, 'real');
  const a1 = rec.attempts[0];
  // the report made at the abort comes after the abort and before the executor settled, in the run's sequence
  assert.ok(a1.abortSeq < a1.reports[0].seq && a1.reports[0].seq < a1.settleSeq, JSON.stringify(a1));
  const r = await replayRun(def, rec);
  assert.equal(r.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.equal(r.result.totalCostMinor, 91);
  for (const budget of [{}, { maxCostMinor: 1000 }]) {
    const w = await replayWhatIf(def, rec, { budget });
    assert.equal(w.wouldStop, false); assert.equal(w.runState, 'SUCCEEDED_UNVERIFIED'); assert.equal(w.spendAtStop.costMinor, 91); assert.equal(w.spendAtStop.costKnown, true);
  }
  const w = await replayWhatIf(def, rec, { budget: { maxCostMinor: 50 } });
  assert.equal(w.wouldStop, true); assert.equal(w.dimension, 'cost'); assert.equal(w.spendAtStop.costMinor, 90);
});

test('a host that cancels from an event listener, in the middle of an engine turn, replays to the same point', async () => {
  const def = seqDef(3);
  const ex = { MODEL_INFERENCE: (_n, _i, ctx) => new Promise((res, rej) => { const t = setTimeout(() => res('x'), 5); ctx.signal.addEventListener('abort', () => { clearTimeout(t); const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }, { once: true }); }) };
  const h = new LoopRunDriver({ executors: ex }).start(def, 'go', { tierOf: () => 'on-device' });
  let k = 0; h.on('node:started', () => { if (++k === 2) h.cancel(); });
  const out = await h.promise;
  assert.equal(out.run.runState, 'CANCELLED');
  const r = await replayRun(def, JSON.parse(JSON.stringify(out.recording)));
  assert.equal(r.run.runState, 'CANCELLED');
  assert.equal(r.result.steps.length, out.result.steps.length);
});

test('a what-if that stops a call where the recording did not charges it as an upper bound by default (cost then unknown), or as running on when asked', async () => {
  const w = (id) => node(id, 'MODEL_INFERENCE', { implementation: { kind: 'TYPED_SLOT', slotId: `${id}-s` } });
  const def = baseDef({ loopId: 'ub', nodes: [passthrough('start'), passthrough('f'), w('a'), w('b'), passthrough('j'), passthrough('end')],
    edges: [edge('e0', 'start', 'f'), edge('e1', 'f', 'a', 'A', 'g'), edge('e2', 'f', 'b', 'B', 'g'), edge('e3', 'a', 'j'), edge('e4', 'b', 'j'), edge('e5', 'j', 'end')],
    gateways: [{ gatewayId: 'g', gatewayType: 'PARALLEL', exhaustive: true, joinNodeId: 'j', outcomes: [{ label: 'A', conditionExpression: null, priority: null, targetNodeId: 'a' }, { label: 'B', conditionExpression: null, priority: null, targetNodeId: 'b' }] }], budgets: BUDGETS });
  const clock = new VirtualClock();
  const ex = {
    a: (_n, _i, ctx) => new Promise((res) => clock.timer(() => { ctx.reportUsage(money(100, 50)); res('a'); }, 100)),
    b: (_n, _i, ctx) => new Promise((res) => { clock.timer(() => ctx.reportUsage(money(10, 5)), 150); clock.timer(() => { ctx.reportUsage(money(300, 30)); res('b'); }, 1000); }),
  };
  const out = await clock.run(() => new LoopRunDriver({ executors: ex, clock }).execute(def, 'go', { tierOf: () => 'cloud' }));
  const rec = JSON.parse(JSON.stringify(out.recording));
  // under maxCostMinor 40 the run stops after a (50 spent) and cuts b at 100 ms, where the recording let it run
  const up = await simulateWhatIf(def, rec, { budget: { maxCostMinor: 40 } });
  assert.equal(up.runOnCuts, 1);
  assert.equal(up.answer.spendAtStop.costKnown, false);
  assert.equal(up.answer.spendAtStop.costMinor, 85); // 50 + everything b reported in the recording (5 + 30)
  const on = await simulateWhatIf(def, rec, { budget: { maxCostMinor: 40 }, stoppedCalls: 'runOn' });
  assert.equal(on.answer.spendAtStop.costMinor, 50); // b ran on, nothing within the 25 ms grace window
  await assert.rejects(simulateWhatIf(def, rec, { budget: {}, stoppedCalls: 'maybe' }), TypeError);
});

test('recording version 3; a version 2 recording replays the earlier way and is too old for a what-if; a newer version is refused', async () => {
  const def = seqDef(2);
  const out = await new LoopRunDriver({ executors: { MODEL_INFERENCE: async (_n, _i, ctx) => { ctx.reportUsage({ tier: 'on-device', toolCalls: 2 }); return 'x'; } } }).execute(def, 'go');
  const rec = JSON.parse(JSON.stringify(out.recording));
  assert.equal(RECORDING_VERSION, 3); assert.equal(rec.version, 3); assert.ok(isTimelineRecording(rec)); assert.ok(Array.isArray(rec.turns));
  const v2 = { ...rec, version: 2 }; delete v2.turns;
  assert.equal((await replayRun(def, v2)).run.runState, out.run.runState);
  await assert.rejects(replayWhatIf(def, v2, { budget: { maxSteps: 1 } }), (e) => e instanceof WhatIfUnanswerableError && e.code === 'RECORDING_TOO_OLD');
  for (const version of [4, 99]) {
    await assert.rejects(replayRun(def, { ...rec, version }), (e) => e instanceof ReplayDivergenceError && /newer than this engine reads/.test(e.message));
    await assert.rejects(replayWhatIf(def, { ...rec, version }, { budget: {} }), (e) => e instanceof ReplayDivergenceError && /newer than this engine reads/.test(e.message));
  }
});

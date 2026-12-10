// Wave-2 fix 4: replay and the what-if are a deterministic re-execution of the recorded timeline (timeline-replay.js).
// The differential fuzzer (test/differential/whatif-fuzz.mjs) runs here on a fixed set of seeds: every what-if that
// answers must equal the live run under that budget, and every recording must replay exactly. Run more with
// `node test/differential/whatif-fuzz.mjs --seed N --n CASES`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runCase } from './differential/whatif-fuzz.mjs';
import { LoopRunDriver, replayRun, replayWhatIf, WhatIfUnanswerableError, ReplayDivergenceError, isTimelineRecording, RECORDING_VERSION, VirtualClock } from '../index.js';
import { seqDef } from './helpers.js';

const N = Number(process.env.LOOP_WHATIF_FUZZ_N || 40);

test(`what-if fuzzer: ${N} cases, every answered what-if equals the live run and every recording replays exactly`, async () => {
  const total = { budgets: 0, compared: 0, refused: 0, beyond: 0 };
  const problems = [];
  for (let i = 0; i < N; i++) {
    const r = await runCase(7_000_000 + i);
    for (const k of Object.keys(total)) total[k] += r.counts[k];
    problems.push(...r.problems.map((p) => `case ${r.id}: ${p}`));
  }
  assert.deepEqual(problems, []);
  assert.ok(total.compared > total.budgets / 2, `most what-ifs are answered (${JSON.stringify(total)})`);
});

test('a recording carries the attempt timeline (version 2 and later); an older one is refused for what-if, not answered', async () => {
  const def = seqDef(2);
  const out = await new LoopRunDriver({ executors: { MODEL_INFERENCE: async (_n, _i, ctx) => { ctx.reportUsage({ tier: 'on-device', toolCalls: 2 }); return 'x'; } } }).execute(def, 'go');
  const rec = out.recording;
  assert.equal(rec.version, RECORDING_VERSION);
  assert.ok(isTimelineRecording(rec));
  assert.ok(rec.attempts.every((a) => typeof a.startedAtMs === 'number' && Array.isArray(a.reports)));
  assert.ok(rec.checks.some((c) => c.k === 'hop') && rec.checks.some((c) => c.k === 'post'));
  const old = structuredClone(rec); delete old.version; delete old.checks;
  await assert.rejects(replayWhatIf(def, old, { budget: { maxToolCalls: 1 } }), (e) => e instanceof WhatIfUnanswerableError && e instanceof ReplayDivergenceError && e.code === 'RECORDING_TOO_OLD' && /recording too old for what-if/.test(e.message));
  // an older recording still replays (replayRun), the earlier way
  const r = await replayRun(def, old);
  assert.equal(r.run.runState, out.run.runState);
  // and the timeline one replays on the virtual clock, tool calls included
  const r2 = await replayRun(def, rec);
  assert.deepEqual(r2.result.steps.map((s) => s.toolCalls), [2, 2]);
  const w = await replayWhatIf(def, rec, { budget: { maxToolCalls: 1 } });
  assert.deepEqual([w.wouldStop, w.dimension, w.stepsRun, w.spendAtStop.toolCalls], [true, 'toolCalls', 1, 2]);
});

test('a looser budget runs past the recording: the answer says where (beyondRecording), never a stop it cannot know', async () => {
  const clock = new VirtualClock();
  const def = seqDef(3);
  const ex = { MODEL_INFERENCE: (_n, _i, ctx) => new Promise((res) => clock.timer(() => { ctx.reportUsage({ tier: 'cloud', cost: { amountMinor: 10, currency: 'USD' } }); res('x'); }, 100, { prio: 0 })) };
  const out = await clock.run(() => new LoopRunDriver({ executors: ex, clock }).execute(def, 'go', { budget: { maxCostMinor: 15 } }));
  assert.equal(out.run.runState, 'STOPPED_BUDGET');
  const w = await replayWhatIf(def, out.recording, { budget: { maxCostMinor: 1000 } });
  assert.equal(w.beyondRecording, true); assert.equal(w.wouldStop, false); assert.equal(w.runState, 'RUNNING');
  assert.deepEqual([w.beyondAt.nodeId, w.beyondAt.atMs, w.stepsRun, w.spendAtStop.costMinor], ['t3', 200, 2, 20]);
});

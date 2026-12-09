// WP-15: experiments under one shared cap, pre-flight, comparison, record schema, what-if replay (owner decision D8).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  runExperiment, SharedBudgetPool, experimentSchema, validateExperimentRecord, LoopRunDriver, replayRun, replayWhatIf,
  compareRuns, ReplayDivergenceError, loopRunSchema, validateJsonSchema,
} from '../index.js';
import { refineDef, seqDef } from './helpers.js';

const usd = (m) => ({ amountMinor: m, currency: 'USD' });
const paying = (minor, out = 'needs work', delayMs = 0) => async (_n, _i, ctx) => {
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  ctx.reportUsage({ tokensIn: 5, tokensOut: 5, cost: usd(minor) });
  return out;
};
const neverApprove = (minor = 10, delayMs = 0) => ({ prop: paying(minor, 'proposal', delayMs), crit: paying(minor, 'needs work', delayMs) });

test('the embedded experiment schema is the contract file (run tools/embed-experiment-schema.mjs when it changes)', () => {
  const file = JSON.parse(fs.readFileSync(new URL('../../../contracts/loops/loop-experiment.schema.json', import.meta.url), 'utf8'));
  assert.deepEqual(experimentSchema, file);
  assert.match(file.$comment, /PROPOSED for Fonebrew ratification/);
});

test('analytics-08: N runs each given the full cap overspend it; the shared pool keeps the total within the cap', async () => {
  const def = refineDef();
  // the old way (Forge runVariants): each variant gets the whole cap of 100 minor units
  let old = 0;
  for (let i = 0; i < 3; i++) {
    const out = await new LoopRunDriver({ executors: neverApprove() }).execute(def, 'go', { budget: { maxCostMinor: 100 }, hardCap: 100 });
    old += out.result.totalCostMinor;
  }
  assert.ok(old > 100, `independent runs spend ${old} against a cap of 100`);
  const { record } = await runExperiment({
    experimentId: 'e', seed: 7, hardCap: 100, totalBudget: { cost: usd(100) }, estimates: { default: { costMinor: 10 } },
    arms: ['a', 'b', 'c'].map((armId) => ({ armId, definition: def })),
  }, { executors: neverApprove() });
  assert.ok(record.spend.cost.amountMinor <= 100);
  assert.equal(record.spend.withinCap, true);
  assert.equal(record.status, 'STOPPED_BUDGET');
  for (const a of record.arms) { assert.equal(a.status, 'CANCELLED'); assert.equal(a.stopCategory, 'BUDGET_COST_EXHAUSTED'); }
  assert.deepEqual(validateExperimentRecord(record), []);
});

test('concurrent arms cannot together pass the cap: each attempt reserves before dispatch', async () => {
  const { record, runs } = await runExperiment({
    experimentId: 'e', concurrency: 4, trials: 2, hardCap: 100, totalBudget: { cost: usd(95) }, estimates: { default: { costMinor: 10 } },
    arms: ['a', 'b', 'c', 'd'].map((armId) => ({ armId, definition: refineDef() })),
  }, { executors: neverApprove(10, 3) });
  assert.ok(record.spend.cost.amountMinor <= 95, `spent ${record.spend.cost.amountMinor}`);
  assert.equal(record.spend.withinCap, true);
  assert.ok(runs.length >= 2);
  for (const r of runs) assert.deepEqual(validateJsonSchema(loopRunSchema, r.run), []);
});

test('ctx.remaining shows the shared pool, so an executor can clamp its own request', async () => {
  const seen = [];
  const ex = { MODEL_INFERENCE: async (_n, _i, ctx) => { seen.push(ctx.remaining.costMinor); ctx.reportUsage({ cost: usd(10) }); return 'ok'; } };
  await runExperiment({ experimentId: 'e', trials: 2, totalBudget: { cost: usd(50) }, estimates: { default: { costMinor: 10 } }, arms: [{ armId: 'a', definition: seqDef(1) }, { armId: 'b', definition: seqDef(1) }] }, { executors: ex });
  assert.deepEqual(seen, [50, 40, 30, 20]);
});

test('an executor that spends more than its reserved estimate is reported, never hidden', async () => {
  const ex = { MODEL_INFERENCE: async (_n, _i, ctx) => { ctx.reportUsage({ cost: usd(40) }); return 'ok'; } };
  const { record } = await runExperiment({ experimentId: 'e', trials: 1, totalBudget: { cost: usd(50) }, estimates: { default: { costMinor: 10 } }, arms: [{ armId: 'a', definition: seqDef(1) }, { armId: 'b', definition: seqDef(1) }] }, { executors: ex });
  assert.equal(record.spend.withinCap, false);
  assert.deepEqual(record.spend.overrun, { dimension: 'cost', by: 30 });
  assert.ok(record.warnings.some((w) => /spent more than its reserved estimate/.test(w)));
  assert.deepEqual(validateExperimentRecord(record), []);
});

test('SharedBudgetPool: per-arm caps sit inside the shared cap; a throwing estimate refuses', () => {
  const pool = new SharedBudgetPool({ cost: usd(100) }, { perArm: { cost: usd(30) } });
  const a = pool.view('a', 'ra', () => ({ costMinor: 20, tokens: 0, toolCalls: 0 }));
  assert.equal(a.reserve({ nodeId: 'n' }), true);
  a.charge({ cost: { state: 'priced', minor: 20 }, currency: 'USD' });
  assert.equal(a.remaining().costMinor, 10);
  assert.equal(a.reserve({ nodeId: 'n' }).ok, false); // 20 more would pass the arm's 30
  const b = pool.view('b', 'rb', () => ({ costMinor: 30, tokens: 0, toolCalls: 0 }));
  assert.equal(b.reserve({ nodeId: 'n' }), true);
  assert.equal(pool.remainingFor('c').costMinor, 30); // 100 - 20 spent - 30 reserved by b, capped at c's 30
  const bad = pool.view('d', 'rd', () => { throw new Error('boom'); });
  assert.equal(bad.reserve({ nodeId: 'n' }).ok, false);
  // an unknown cost under a money cap leaves nothing: the total is no longer known
  b.charge({ cost: { state: 'unknown', reason: 'no price' }, currency: 'USD' });
  assert.equal(pool.remainingFor('c').costMinor, 0);
  assert.equal(pool.costKnown, false);
});

test('per-arm budget: one arm cannot starve the others', async () => {
  const { record } = await runExperiment({
    experimentId: 'e', seed: 7, hardCap: 100, totalBudget: { cost: usd(90) }, perArmBudget: { cost: usd(30) }, estimates: { default: { costMinor: 10 } },
    arms: ['a', 'b', 'c'].map((armId) => ({ armId, definition: refineDef() })),
  }, { executors: neverApprove() });
  for (const a of record.arms) { assert.equal(a.runs.length, 1); assert.equal(a.runs[0].runState, 'STOPPED_BUDGET'); assert.ok(a.runs[0].cost.amountMinor <= 30); }
  assert.ok(record.spend.cost.amountMinor <= 90);
});

test('the experiment wall-clock cap stops runs as a budget, and later arms never start', async () => {
  const { record } = await runExperiment({
    experimentId: 'e', seed: 1, trials: 3, hardCap: 100, totalBudget: { wallMs: 60 },
    arms: ['a', 'b'].map((armId) => ({ armId, definition: refineDef() })),
  }, { executors: neverApprove(0, 10), tierOf: () => 'on-device' });
  assert.equal(record.status, 'STOPPED_BUDGET');
  assert.ok(record.arms.every((a) => a.status === 'CANCELLED' && a.stopCategory === 'BUDGET_WALL_CLOCK_EXHAUSTED'));
  const states = record.arms.flatMap((a) => a.runs.map((r) => [r.runState, r.terminalCategory, r.stoppedByPool]));
  assert.deepEqual(states, [['STOPPED_BUDGET', 'BUDGET_WALL_CLOCK_EXHAUSTED', true]]);
});

test('a host cancel ends in-flight runs as real CANCELLED LoopRuns and the arms CANCELLED', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  const { record, runs } = await runExperiment({
    experimentId: 'e', trials: 2, hardCap: 100, totalBudget: { cost: usd(10000) }, estimates: { default: { costMinor: 1 } },
    arms: ['a', 'b'].map((armId) => ({ armId, definition: refineDef() })),
  }, { executors: neverApprove(1, 10), signal: ac.signal, cancelGraceMs: 20 });
  assert.equal(record.status, 'CANCELLED');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].run.runState, 'CANCELLED');
  assert.equal(runs[0].counted, false);
  assert.ok(record.arms.every((a) => a.status === 'CANCELLED' && a.stopCategory === 'CANCELLATION_REQUESTED'));
  assert.deepEqual(validateExperimentRecord(record), []);
});

test('the same seed gives the same schedule, runs and verdict; the record goes to the host store', async () => {
  const stored = [];
  const spec = () => ({
    experimentId: 'e', seed: 11, trials: 3, totalBudget: { cost: usd(1000) }, estimates: { default: { costMinor: 5 } },
    arms: [{ armId: 'x', definition: seqDef(1) }, { armId: 'y', definition: seqDef(1) }, { armId: 'z', definition: seqDef(1) }],
  });
  const ex = { MODEL_INFERENCE: paying(5, 'ok') };
  const one = await runExperiment(spec(), { executors: ex, store: { put: (r) => stored.push(r) } });
  const two = await runExperiment(spec(), { executors: ex });
  assert.deepEqual(one.record.schedule, two.record.schedule);
  assert.deepEqual(one.runs.map((r) => r.runId), two.runs.map((r) => r.runId));
  assert.deepEqual(one.record.ranking, two.record.ranking);
  assert.equal(stored.length, 1);
  assert.equal(stored[0], one.record);
  assert.equal(one.record.comparison.clear, false); // three identical arms: nothing separates them
});

test('runs are never synthesised: every record run is a real LoopRun with its real terminal state', async () => {
  const { record, runs } = await runExperiment({
    experimentId: 'e', seed: 7, hardCap: 100, totalBudget: { cost: usd(100) }, estimates: { default: { costMinor: 10 } },
    arms: ['a', 'b', 'c'].map((armId) => ({ armId, definition: refineDef() })),
  }, { executors: neverApprove() });
  const byId = new Map(runs.map((r) => [r.runId, r.run]));
  const recRuns = record.arms.flatMap((a) => a.runs);
  assert.equal(recRuns.length, runs.length);
  for (const r of recRuns) assert.equal(byId.get(r.runId).runState, r.runState);
  assert.equal(record.arms.reduce((n, a) => n + a.notStarted, 0), 2);
});

test('compareRuns reports usage drift (analytics-13)', async () => {
  const def = seqDef(2);
  const out = await new LoopRunDriver({ executors: { MODEL_INFERENCE: paying(7, 'x') } }).execute(def, 'go');
  const replayed = await replayRun(def, out.recording);
  assert.deepEqual(compareRuns(out.recording, replayed), []);
  const drifted = { ...replayed, result: { ...replayed.result, steps: replayed.result.steps.map((s, i) => (i === 1 ? { ...s, tokensIn: 99, costMinor: 8 } : s)) } };
  const diffs = compareRuns(out.recording, drifted);
  assert.ok(diffs.includes('step 1: usage tokensIn 5 vs 99'), diffs.join('; '));
  assert.ok(diffs.some((d) => /step 1: usage cost 7 USD vs 8 USD/.test(d)), diffs.join('; '));
  assert.deepEqual(compareRuns(out.recording, drifted, { usage: false }), []);
});

test('replayWhatIf reports the counterfactual stop instead of throwing; a changed definition still diverges', async () => {
  const def = seqDef(3);
  const out = await new LoopRunDriver({ executors: { MODEL_INFERENCE: paying(30, 'x') } }).execute(def, 'go');
  // before WP-15, replaying under a tighter budget threw ReplayDivergenceError on the stop reason
  await assert.rejects(replayRun(def, out.recording, { budget: { maxCostMinor: 40 } }), ReplayDivergenceError);
  const w = await replayWhatIf(def, out.recording, { budget: { maxCostMinor: 40 } });
  assert.deepEqual([w.wouldStop, w.wouldStopAt, w.phase, w.dimension, w.spendAtStop.costMinor], [true, 1, 'after-step', 'cost', 60]);
  await assert.rejects(replayWhatIf(seqDef(4), out.recording, { budget: { maxCostMinor: 40 } }), ReplayDivergenceError);
});

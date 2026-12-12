// Wave-2 fix 3 (verify:parity MAJOR, verify:money minor 2): replayWhatIf matches steps to the recording by node and
// occurrence, so a budget that cuts one fork branch (a retried proposer) is answered, not reported as a divergence,
// while changed outputs, usage and decisions still diverge; recordings keep rejected usage reports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LoopRunDriver, replayRun, replayWhatIf, ReplayDivergenceError } from '../index.js';
import { moaDef } from './fork-helpers.js';
import { seqDef, refineDef } from './helpers.js';

function flakyMoa() {
  const m = moaDef(3);
  for (const nd of m.nodes) if (nd.category === 'MODEL_INFERENCE') nd.retryPolicy = { maxRetries: 2, backoff: 'NONE' };
  const usage = { tier: 'cloud', cost: { amountMinor: 30, currency: 'USD' } };
  const ex = {
    proposer: async (n, _i, ctx) => {
      await new Promise((r) => setTimeout(r, n.nodeId === 'p1' ? 20 : 5));
      ctx.reportUsage(usage);
      if (n.nodeId === 'p1' && ctx.attempt < 3) throw new Error('flaky');
      return 'prop ' + n.nodeId;
    },
    MODEL_INFERENCE: async (_n, _i, ctx) => { ctx.reportUsage(usage); return 'agg'; },
  };
  return { m, ex };
}

test('replayWhatIf answers a budget that cuts a retried fork branch, matching the live run', async () => {
  const { m, ex } = flakyMoa();
  const rec = (await new LoopRunDriver({ executors: ex }).execute(m, 'q')).recording;
  assert.deepEqual(rec.steps.map((s) => s.nodeId), ['p0', 'p1', 'p2', 'agg']);
  for (const cap of [150, 100, 75, 45]) {
    const live = await new LoopRunDriver({ executors: ex }).execute(m, 'q', { budget: { maxCostMinor: cap } });
    const w = await replayWhatIf(m, rec, { budget: { maxCostMinor: cap } });
    assert.equal(w.wouldStop, true, `cap ${cap}`);
    assert.equal(w.dimension, 'cost');
    assert.equal(w.stepsRun, live.result.steps.length);
    assert.equal(w.spendAtStop.costMinor, live.result.totalCostMinor);
    assert.equal(w.wouldStopAt, 2); // after p2 (recorded index 2); p1 never completed
  }
});

test('replayWhatIf by node identity still diverges on a changed definition or changed decisions', async () => {
  const { m, ex } = flakyMoa();
  const rec = (await new LoopRunDriver({ executors: ex }).execute(m, 'q')).recording;
  await assert.rejects(replayWhatIf(moaDef(4), rec, { budget: { maxCostMinor: 150 } }), ReplayDivergenceError);
  // a sequential run is still answered as before (wouldStopAt n - 1 after the step that overran)
  const def = seqDef(3);
  const seqEx = { MODEL_INFERENCE: async (n, _i, ctx) => { ctx.reportUsage({ tier: 'cloud', cost: { amountMinor: 10, currency: 'USD' } }); return 'out ' + n.nodeId; } };
  const srec = (await new LoopRunDriver({ executors: seqEx }).execute(def, 'q')).recording;
  const w = await replayWhatIf(def, srec, { budget: { maxCostMinor: 15 } });
  assert.deepEqual([w.wouldStopAt, w.phase, w.stepsRun], [1, 'after-step', 2]);
  // a recording that lost a step its attempts say succeeded: the replay itself fails, which is a divergence (before
  // fix 3 this came back as a plain FAILED_SAFE answer with wouldStop false)
  const lost = structuredClone(srec); lost.steps.splice(1, 1);
  await assert.rejects(replayWhatIf(def, lost, { budget: { maxCostMinor: 1000 } }), (e) => e instanceof ReplayDivergenceError && /no recorded output left for node 't2'/.test(e.message));
  // recorded decisions are still compared: a decision the what-if does not reproduce is a divergence
  const rdef = refineDef();
  const rex = { MODEL_INFERENCE: async (n, _i, ctx) => { ctx.reportUsage({ tier: 'cloud', cost: { amountMinor: 10, currency: 'USD' } }); return n.nodeId === 'crit' ? 'needs work' : 'draft'; } };
  const rrec = (await new LoopRunDriver({ executors: rex }).execute(rdef, 'q')).recording;
  assert.ok(rrec.gateways.length > 0);
  const t = structuredClone(rrec); t.gateways[0] = { ...t.gateways[0], chosenEdgeRef: 'no-such-edge' };
  await assert.rejects(replayWhatIf(rdef, t, { budget: { maxCostMinor: 1000 } }), (e) => e instanceof ReplayDivergenceError && /no-such-edge/.test(e.message));
});

test('a recording keeps a rejected usage report, so replayRun and replayWhatIf reproduce the stop and its dimension', async () => {
  const def = seqDef(3);
  for (const bad of [0.5, -500, '300']) {
    const ex = { MODEL_INFERENCE: async (n, _i, ctx) => { ctx.reportUsage({ tier: 'on-device', tokensIn: n.nodeId === 't2' ? bad : 300, tokensOut: 0 }); return 'ok'; } };
    const out = await new LoopRunDriver({ executors: ex }).execute(def, 'q');
    assert.equal(out.run.runState, 'STOPPED_BUDGET');
    assert.match(out.recording.steps[1].usageInvalid, /tokensIn/);
    assert.match(out.recording.attempts[1].usage.usageInvalid, /tokensIn/);
    const rr = await replayRun(def, out.recording);
    assert.equal(rr.run.runState, 'STOPPED_BUDGET');
    assert.equal(rr.result.stoppedBecause, out.result.stoppedBecause);
    const w = await replayWhatIf(def, out.recording, { budget: { maxTokensTotal: 10000 } });
    assert.equal(w.dimension, 'tokens'); assert.equal(w.wouldStopAt, 1); assert.equal(w.sameAsRecorded, true);
  }
});

test('toolCalls reports are validated like token counts: rejected, never added, and the tool-call cap fails closed', async () => {
  const { GraphRunner, mergeUsage } = await import('../graph-runner.js');
  for (const bad of [-100, 0.6, '2', true, NaN]) {
    const m = mergeUsage(null, { toolCalls: bad });
    assert.equal(m.toolCalls, undefined, String(bad));
    assert.match(m.usageInvalid, /toolCalls/); assert.equal(m.toolCallsInvalid, m.usageInvalid);
  }
  assert.equal(mergeUsage(null, { toolCalls: 2 }).toolCalls, 2);
  const def = seqDef(3); def.budgets = { steps: 20, wallClockSeconds: 0, tokens: 1000000, toolCalls: 1 };
  const ex = { MODEL_INFERENCE: async (_n, _i, ctx) => { ctx.reportUsage({ tier: 'on-device', toolCalls: -5 }); return 'ok'; } };
  const r = await new GraphRunner({ executors: ex }).run(def, 'q');
  assert.equal(r.stop.dimension, 'toolCalls');
  assert.match(r.stop.detail, /tool-call count unknown/);
  assert.equal(r.steps.length, 1);
  assert.equal(r.usage.toolCallsUnknown, 'toolCalls -5 is negative');
  assert.equal(r.usage.tokensUnknown, undefined); // the token count stays known
  assert.deepEqual(r.hookErrors.map((e) => e.registryCode), ['LOOP-USAGE-001']);
});

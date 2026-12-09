// runtime-12 (R10, R19): failed, stopped and cancelled runs replay to the same end (WP-16 closes the finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { LoopRunDriver, replayRun, ReplayDivergenceError } from '../index.js';
import { seqDef, node, passthrough, edge, baseDef, allOnDevice } from './helpers.js';

const drv = (executors, extra = {}) => new LoopRunDriver({ executors, tierOf: allOnDevice, ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function roundTrip(def, out, opts = {}) {
  const r = await replayRun(def, out.recording, opts);
  assert.equal(r.run.runState, out.run.runState);
  assert.equal(r.result.stoppedBecause, out.result.stoppedBecause);
  assert.deepEqual(r.recording.attempts.map((a) => `${a.nodeId}:${a.outcome}`), out.recording.attempts.map((a) => `${a.nodeId}:${a.outcome}`));
  return r;
}

test('R10: a run that failed on its second step replays to FAILED_SAFE (the recorded error is re-raised)', async () => {
  const def = seqDef(2);
  let n = 0;
  const out = await drv({ MODEL_INFERENCE: async () => { if (++n === 2) throw new Error('boom'); return 'x'; } }).execute(def, 'go');
  assert.equal(out.run.runState, 'FAILED_SAFE');
  assert.deepEqual(out.recording.attempts.map((a) => a.error?.message ?? null), [null, 'boom']);
  await roundTrip(def, out);
});

test('R19: a run stopped by the wall-clock budget replays to the same stop, whatever the live clock does', async () => {
  const def = seqDef(3, { over: { budgets: { steps: 10, wallClockSeconds: 1, tokens: 1000000, cost: { amount: 1, currency: 'USD' }, toolCalls: 10 } } });
  const out = await drv({ MODEL_INFERENCE: async () => { await sleep(450); return 'x'; } }).execute(def, 'go');
  assert.equal(out.run.runState, 'STOPPED_BUDGET');
  assert.equal(out.recording.stop.dimension, 'wall');
  const t0 = Date.now();
  const r = await roundTrip(def, out);
  assert.ok(Date.now() - t0 < 500, 'the replay does not wait for the live clock');
  assert.equal(r.run.terminalReason.category, 'BUDGET_WALL_CLOCK_EXHAUSTED');
});

test('a wall stop between steps (no attempt in flight) replays at the same hop', async () => {
  // the live clock runs out while the passthrough hop is taken: inject a clock that jumps after the first step
  let now = 1_000_000;
  const def = seqDef(2, { over: { budgets: { steps: 10, wallClockSeconds: 5, tokens: 1000000, cost: { amount: 1, currency: 'USD' }, toolCalls: 10 } } });
  const out = await drv({ MODEL_INFERENCE: async () => { now += 6000; return 'x'; } }, { now: () => now }).execute(def, 'go');
  assert.equal(out.run.runState, 'STOPPED_BUDGET');
  assert.equal(out.result.steps.length, 1);
  await roundTrip(def, out);
});

test('a cancel while a step is in flight replays as the same cancel', async () => {
  const def = seqDef(3);
  const d = drv({ MODEL_INFERENCE: (_n, _i, ctx) => new Promise((res, rej) => { const t = setTimeout(() => res('x'), 300); ctx.signal.addEventListener('abort', () => { clearTimeout(t); const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }, { once: true }); }) });
  const h = d.start(def, 'go');
  let started = 0;
  h.on('node:started', () => { if (++started === 2) setTimeout(() => h.cancel(), 10); });
  const out = await h.promise;
  assert.equal(out.run.runState, 'CANCELLED');
  assert.equal(out.recording.attempts.at(-1).endedBy, 'cancel');
  const r = await roundTrip(def, out);
  assert.ok(r.run.userInterventions.some((i) => i.kind === 'CANCELLATION_REQUESTED'));
});

test('a timed-out attempt replays as a timeout (onTimeout RETRY applies, not the failure classes)', async () => {
  const def = seqDef(1);
  def.nodes[1].timeoutPolicy = { timeoutSeconds: 1, onTimeout: 'RETRY' };
  def.nodes[1].retryPolicy = { maxRetries: 1, backoff: 'NONE', retryableFailureClasses: ['NEVER_THIS'] };
  let n = 0;
  const out = await drv({ MODEL_INFERENCE: async () => { if (++n === 1) await sleep(1300); return 'late or second'; } }).execute(def, 'go');
  assert.equal(out.run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.deepEqual(out.recording.attempts.map((a) => a.outcome), ['TIMED_OUT', 'SUCCEEDED']);
  const t0 = Date.now();
  await roundTrip(def, out);
  assert.ok(Date.now() - t0 < 600, 'a replayed timeout does not wait for the timer');
});

test('a NOT_IDEMPOTENT retry decision is answered from the recording', async () => {
  const def = seqDef(1);
  def.nodes[1].idempotencyMode = 'NOT_IDEMPOTENT';
  def.nodes[1].retryPolicy = { maxRetries: 2, backoff: 'NONE' };
  let n = 0;
  const answers = ['retry', 'fail'];
  const out = await drv({ MODEL_INFERENCE: async () => { n++; throw new Error(`fail ${n}`); } }).execute(def, 'go', { onDecision: () => answers.shift() });
  assert.equal(out.run.runState, 'FAILED_SAFE');
  assert.deepEqual(out.recording.decisions.map((d) => d.action), ['retry', 'fail']);
  const r = await roundTrip(def, out);
  assert.equal(r.run.userInterventions.filter((i) => i.kind === 'HUMAN_DECISION_SUPPLIED').length, 2);
});

test('a wall stop during a pending decision replays as the same stop', async () => {
  const def = seqDef(1, { over: { budgets: { steps: 10, wallClockSeconds: 1, tokens: 1000000, cost: { amount: 1, currency: 'USD' }, toolCalls: 10 } } });
  def.nodes[1].idempotencyMode = 'NOT_IDEMPOTENT';
  def.nodes[1].retryPolicy = { maxRetries: 2, backoff: 'NONE' };
  const out = await drv({ MODEL_INFERENCE: async () => { throw new Error('no'); } }).execute(def, 'go'); // nobody answers
  assert.equal(out.run.runState, 'STOPPED_BUDGET');
  assert.deepEqual(out.recording.decisions.map((d) => d.action), ['stopped']);
  await roundTrip(def, out);
});

test('an authorize refusal and an authorize failure replay at the same node', async () => {
  const def = seqDef(2);
  const ex = { MODEL_INFERENCE: async () => 'x' };
  const refused = await drv(ex).execute(def, 'go', { authorize: (n) => n.nodeId !== 't2' });
  assert.equal(refused.run.runState, 'STOPPED_POLICY');
  await roundTrip(def, refused);
  const threw = await drv(ex).execute(def, 'go', { authorize: (n) => { if (n.nodeId === 't2') throw new Error('policy store offline'); return true; } });
  assert.equal(threw.run.runState, 'STOPPED_POLICY');
  await roundTrip(def, threw);
});

test('a policy error raised by an executor replays to STOPPED_POLICY with the same reason', async () => {
  const def = seqDef(1);
  const { PolicyBoundaryError } = await import('../index.js');
  const out = await drv({ MODEL_INFERENCE: async () => { throw new PolicyBoundaryError('egress to a host outside the plan'); } }).execute(def, 'go');
  assert.equal(out.run.runState, 'STOPPED_POLICY');
  await roundTrip(def, out);
});

test('an EXTERNAL attempt that never settled replays as TARGET_STATE_UNKNOWN', async () => {
  const def = baseDef({ nodes: [passthrough('start'), node('w', 'TYPED_TOOL', { sideEffectClass: 'EXTERNAL_VISIBLE', timeoutPolicy: { timeoutSeconds: 1, onTimeout: 'FAIL_SAFE', graceSeconds: 0 } }), passthrough('end')], edges: [edge('e0', 'start', 'w'), edge('e1', 'w', 'end')] });
  const out = await drv({ TYPED_TOOL: () => new Promise(() => {}) }).execute(def, 'go');
  assert.equal(out.run.runState, 'TARGET_STATE_UNKNOWN');
  assert.equal(out.recording.attempts[0].settled, false);
  await roundTrip(def, out);
});

test('a recording that disagrees with the replay is still a divergence', async () => {
  const def = seqDef(2);
  let n = 0;
  const out = await drv({ MODEL_INFERENCE: async () => { if (++n === 2) throw new Error('boom'); return 'x'; } }).execute(def, 'go');
  const tampered = JSON.parse(JSON.stringify(out.recording));
  tampered.attempts[1].nodeId = 't1'; // claims t1 ran twice
  await assert.rejects(replayRun(def, tampered), ReplayDivergenceError);
});

test('an older recording (no attempts) still replays a clean run', async () => {
  const def = seqDef(2);
  const out = await drv({ MODEL_INFERENCE: async () => 'x' }).execute(def, 'go');
  const old = { ...out.recording }; delete old.attempts; delete old.stop; delete old.decisions; delete old.options;
  const r = await replayRun(def, old);
  assert.equal(r.run.runState, out.run.runState);
});

test('the recorded run options bound the replay (a hardCap stop replays without passing hardCap again)', async () => {
  const def = seqDef(3);
  const out = await drv({ MODEL_INFERENCE: async () => 'x' }).execute(def, 'go', { hardCap: 2 });
  assert.equal(out.run.runState, 'STOPPED_BUDGET');
  assert.equal(out.recording.options.hardCap, 2);
  await roundTrip(def, out);
});

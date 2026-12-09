// Wave-1 integration fixes (verify:runtime and verify:corpus findings on c66cde1):
//  - cancel and the wall-clock budget interrupt the grace window of a failed or timed-out attempt;
//  - timeoutPolicy.graceSeconds is bounded by validate (MAX_GRACE_SECONDS) and PURE on an EXTERNAL node warns;
//  - R14: ESCALATE_TO_USER waits in WAITING_USER with nobody listening yet; a host can answer later;
//  - sideEffectState follows what actually happened; emits and usage reports after 'done' are dropped (hook:late).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoopRunDriver, GraphRunner, validateDefinition, MAX_GRACE_SECONDS } from '../index.js';
import { seqDef, allOnDevice } from './helpers.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Fails the test instead of hanging when `p` takes longer than `ms`. */
const within = (p, ms, what) => Promise.race([p, wait(ms).then(() => { throw new Error(`${what} did not settle within ${ms} ms`); })]);
const hang = () => new Promise(() => {});

function oneNode(over = {}, defOver = {}) {
  const d = seqDef(1);
  Object.assign(d.nodes[1], over);
  Object.assign(d, defOver);
  return d;
}

test('a cancel interrupts the grace window of a timed-out attempt (graceSeconds 30)', async () => {
  const d = oneNode({ timeoutPolicy: { timeoutSeconds: 1, onTimeout: 'FAIL_SAFE', graceSeconds: 30 } });
  const h = new LoopRunDriver({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: hang } }).start(d, 'go');
  const t0 = Date.now();
  setTimeout(() => h.cancel(), 1300);
  const { run } = await within(h.promise, 5000, 'cancelled run');
  assert.equal(run.runState, 'CANCELLED');
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
  assert.ok(run.eventLog.some((e) => e.toState === 'CANCELLING'));
});

test('the wall-clock budget interrupts the grace window (graceSeconds 30, wall 2 s)', async () => {
  const d = oneNode({ timeoutPolicy: { timeoutSeconds: 1, onTimeout: 'FAIL_SAFE', graceSeconds: 30 } });
  d.budgets.wallClockSeconds = 2;
  const t0 = Date.now();
  const { run, result } = await within(new LoopRunDriver({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: hang } }).execute(d, 'go'), 5000, 'wall-bounded run');
  assert.equal(run.runState, 'STOPPED_BUDGET');
  assert.equal(run.terminalReason.category, 'BUDGET_WALL_CLOCK_EXHAUSTED');
  assert.equal(result.stop.dimension, 'wall');
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
});

test('the wall-clock budget interrupts a retry backoff on the runner surface', async () => {
  const d = oneNode({ retryPolicy: { maxRetries: 3, backoff: 'FIXED', baseDelaySeconds: 30 } });
  d.budgets.wallClockSeconds = 1;
  let calls = 0;
  const t0 = Date.now();
  const res = await within(new GraphRunner({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: async () => { calls++; throw new Error('flaky'); } } }).run(d, 'go'), 4000, 'runner');
  assert.equal(res.stop.kind, 'budget');
  assert.equal(res.stop.dimension, 'wall');
  assert.equal(calls, 1);
  assert.ok(Date.now() - t0 < 2000);
});

test('validate bounds timeoutPolicy.graceSeconds to 0..MAX_GRACE_SECONDS', () => {
  assert.equal(MAX_GRACE_SECONDS, 60);
  const finding = (g) => validateDefinition(oneNode({ timeoutPolicy: { timeoutSeconds: 1, onTimeout: 'RETRY', graceSeconds: g } }))
    .findings.find((f) => f.path === '/nodes/1/timeoutPolicy/graceSeconds');
  assert.equal(finding(60), undefined);
  assert.equal(finding(0), undefined);
  assert.equal(finding(null), undefined);
  for (const bad of [61, 3600, -1, '5']) {
    const f = finding(bad);
    assert.ok(f, `graceSeconds ${JSON.stringify(bad)} is reported`);
    assert.equal(f.severity, 'ERROR');
    assert.equal(f.code, 'SCHEMA');
  }
  assert.equal(validateDefinition(oneNode({ timeoutPolicy: { timeoutSeconds: 1, onTimeout: 'RETRY', graceSeconds: 61 } })).valid, false);
});

test('validate warns when an EXTERNAL side-effect node declares idempotencyMode PURE', () => {
  for (const cls of ['PERSISTENT_LOCAL', 'EXTERNAL_VISIBLE', 'DESTRUCTIVE']) {
    const r = validateDefinition(oneNode({ sideEffectClass: cls, idempotencyMode: 'PURE' }));
    const f = r.findings.find((x) => x.path === '/nodes/1/idempotencyMode');
    assert.ok(f, cls);
    assert.equal(f.severity, 'WARNING');
    assert.equal(r.valid, true);
  }
  const keyed = validateDefinition(oneNode({ sideEffectClass: 'EXTERNAL_VISIBLE', idempotencyMode: 'IDEMPOTENT_WITH_KEY', idempotencyKeyStrategy: 'run-node-visit' }));
  assert.equal(keyed.findings.find((x) => x.path === '/nodes/1/idempotencyMode'), undefined);
  assert.equal(validateDefinition(oneNode({ idempotencyMode: 'PURE' })).findings.find((x) => x.path === '/nodes/1/idempotencyMode'), undefined);
});

function humanDef(defOver = {}) {
  const d = seqDef(1);
  d.nodes[1] = { ...d.nodes[1], category: 'HUMAN_DECISION', timeoutPolicy: { timeoutSeconds: 1, onTimeout: 'ESCALATE_TO_USER' } };
  return Object.assign(d, defOver);
}

test('R14: ESCALATE_TO_USER with no listener waits in WAITING_USER; a host answering later retries the node', async () => {
  let calls = 0;
  const executors = { HUMAN_DECISION: () => (++calls === 1 ? hang() : Promise.resolve({ decision: 'approved' })) };
  const h = new LoopRunDriver({ tierOf: allOnDevice, executors }).start(humanDef(), 'go');
  await wait(1600);
  assert.equal(h.state, 'WAITING_USER', 'still waiting after the timeout, with nobody listening');
  assert.equal(h.pendingDecision, true);
  assert.equal(h.decisionRequest.kind, 'TIMEOUT_ESCALATION');
  assert.deepEqual(h.decisionRequest.options, ['retry', 'fail']);
  assert.equal(h.decide('retry'), true);
  const { run } = await within(h.promise, 3000, 'answered run');
  assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.equal(calls, 2);
  assert.deepEqual(run.userInterventions.map((i) => i.kind), ['AUTHORITY_GRANT_APPROVED', 'HUMAN_DECISION_SUPPLIED', 'HUMAN_DECISION_SUPPLIED']);
});

test('R14: an escalation answered fail through onDecision ends FAILED_SAFE with the timeout on the event', async () => {
  const { run, ledger } = await within(new LoopRunDriver({ tierOf: allOnDevice, executors: { HUMAN_DECISION: hang } })
    .execute(humanDef(), 'go', { onDecision: () => 'fail' }), 4000, 'run');
  assert.equal(run.runState, 'FAILED_SAFE');
  assert.ok(run.eventLog.some((e) => e.toState === 'RUNNING' && e.metadata?.humanDecision === 'TIMED_OUT'));
  assert.ok(ledger.entries.some((e) => e.type === 'decision'));
  assert.ok(!ledger.entries.some((e) => e.type === 'decision:unanswered'));
});

test('R14: the unanswered escalation is cancellable', async () => {
  const h = new LoopRunDriver({ tierOf: allOnDevice, executors: { HUMAN_DECISION: hang } }).start(humanDef(), 'go');
  await wait(1300);
  assert.equal(h.state, 'WAITING_USER');
  h.cancel();
  const { run } = await within(h.promise, 2000, 'cancelled run');
  assert.equal(run.runState, 'CANCELLED');
  assert.ok(!run.userInterventions.some((i) => i.kind === 'HUMAN_DECISION_SUPPLIED'));
});

test('sideEffectState: a throwing tokenCounter after an EXTERNAL step succeeded is PARTIAL, not NONE', async () => {
  const d = oneNode({ sideEffectClass: 'EXTERNAL_VISIBLE', idempotencyMode: 'NOT_IDEMPOTENT' });
  const { run } = await new LoopRunDriver({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: async () => 'posted' }, tokenCounter: () => { throw new Error('counter broke'); } }).execute(d, 'go');
  assert.equal(run.runState, 'FAILED_SAFE');
  assert.equal(run.nodeAttempts[0].outcome, 'SUCCEEDED');
  assert.equal(run.sideEffectState, 'PARTIAL');
});

test('sideEffectState: an EXTERNAL step that completed before a later side-effect-free failure is PARTIAL', async () => {
  const d = seqDef(2);
  Object.assign(d.nodes[1], { sideEffectClass: 'EXTERNAL_VISIBLE', idempotencyMode: 'NOT_IDEMPOTENT' });
  const executors = { t1: async () => 'posted', t2: async () => { throw new Error('later failure'); } };
  const { run } = await new LoopRunDriver({ tierOf: allOnDevice, executors }).execute(d, 'go');
  assert.equal(run.runState, 'FAILED_SAFE');
  assert.equal(run.sideEffectState, 'PARTIAL');
  // the same failure with no external step stays NONE
  const plain = await new LoopRunDriver({ tierOf: allOnDevice, executors }).execute(seqDef(2), 'go');
  assert.equal(plain.run.runState, 'FAILED_SAFE');
  assert.equal(plain.run.sideEffectState, 'NONE');
});

test('emits and usage reports from an attempt still running after done are dropped as hook:late', async () => {
  const d = oneNode({ timeoutPolicy: { timeoutSeconds: 1, onTimeout: 'FAIL_SAFE' } });
  let lateDone;
  const lateFinished = new Promise((r) => { lateDone = r; });
  const executors = {
    MODEL_INFERENCE: async (_n, _i, ctx) => {
      await wait(1400); // ignores the abort; the run has ended by now
      ctx.emit('custom:late', { x: 1 });
      ctx.reportUsage({ tokensIn: 999, cost: 5 });
      lateDone();
      return 'too late';
    },
  };
  const h = new LoopRunDriver({ tierOf: allOnDevice, executors }).start(d, 'go');
  const late = [];
  h.on('hook:late', (e) => late.push(e));
  const { run, result, ledger } = await h.promise;
  assert.equal(run.runState, 'FAILED_SAFE');
  const n = ledger.entries.length;
  assert.equal(ledger.entries[n - 1].type, 'done');
  await within(lateFinished, 3000, 'late attempt');
  assert.equal(ledger.entries.length, n, 'nothing lands in the ledger after done');
  assert.ok(late.some((e) => e.hook === 'emit' && e.eventType === 'custom:late'));
  assert.ok(late.some((e) => e.hook === 'reportUsage'));
  assert.equal(result.totalCost, 0);
});

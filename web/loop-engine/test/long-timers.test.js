// Delays past setTimeout's 2^31-1 ms horizon (about 24.8 days). Every JS runtime clamps a longer delay to 1 ms, so a
// wall-clock budget of 30 days (or a maxWallMs override, a huge timeoutSeconds or retry backoff) used to fire at once:
// the run stopped budget:wall on its first retry or decision, the node timed out after 1 ms, the backoff was skipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoopRunDriver, validateDefinition } from '../index.js';
import { longTimeout, MAX_TIMER_MS } from '../graph-runner.js';
import { seqDef, allOnDevice } from './helpers.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms, what) => Promise.race([p, wait(ms).then(() => { throw new Error(`${what} did not settle within ${ms} ms`); })]);
const budgets = (wall) => ({ budgets: { steps: 1000, wallClockSeconds: wall, tokens: 1e8, cost: { amount: 1000, currency: 'USD' }, toolCalls: 1000 } });
const states = (run) => run.eventLog.map((e) => e.toState);

for (const wall of [30 * 86400, 3_000_000]) {
  test(`wall budget ${wall}s (past the 2^31-1 ms timer horizon) does not stop a run that retries`, async () => {
    assert.ok(wall * 1000 > MAX_TIMER_MS);
    const def = seqDef(1, { over: budgets(wall) });
    Object.assign(def.nodes[1], { retryPolicy: { maxRetries: 3, backoff: 'FIXED', baseDelaySeconds: 1 } });
    assert.equal(validateDefinition(def).valid, true);
    let n = 0;
    const { run } = await within(new LoopRunDriver({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: async () => { if (++n === 1) throw new Error('transient'); return 'ok'; } } }).execute(def, 'go'), 5000, 'run');
    assert.equal(n, 2);
    assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED', `${run.runState} ${run.terminalReason?.detail}`);
  });

  test(`wall budget ${wall}s: an ESCALATE_TO_USER decision answered 'retry' succeeds`, async () => {
    const def = seqDef(1, { over: budgets(wall) });
    Object.assign(def.nodes[1], { category: 'HUMAN_DECISION', timeoutPolicy: { timeoutSeconds: 1, onTimeout: 'ESCALATE_TO_USER', graceSeconds: 0 } });
    let n = 0;
    const h = new LoopRunDriver({ tierOf: allOnDevice, executors: { HUMAN_DECISION: async () => (++n === 1 ? new Promise(() => {}) : 'yes') } }).start(def, 'go');
    h.on('decision', () => setTimeout(() => h.decide('retry'), 100));
    const { run } = await within(h.promise, 5000, 'run');
    assert.equal(n, 2);
    assert.ok(states(run).includes('WAITING_USER'));
    assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED', `${run.runState} ${run.terminalReason?.detail}`);
  });
}

test('maxWallMs override past the timer horizon does not stop a run that retries', async () => {
  const def = seqDef(1, { over: budgets(0) });
  Object.assign(def.nodes[1], { retryPolicy: { maxRetries: 1, backoff: 'FIXED', baseDelaySeconds: 1 } });
  let n = 0;
  const { run } = await within(new LoopRunDriver({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: async () => { if (++n === 1) throw new Error('transient'); return 'ok'; } } })
    .execute(def, 'go', { budget: { maxWallMs: 40 * 86400 * 1000 } }), 5000, 'run');
  assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED', `${run.runState} ${run.terminalReason?.detail}`);
});

test('a huge timeoutSeconds does not time the node out at once', async () => {
  const def = seqDef(1);
  Object.assign(def.nodes[1], { timeoutPolicy: { timeoutSeconds: 3_000_000, onTimeout: 'FAIL_SAFE' } });
  const { run } = await within(new LoopRunDriver({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: async () => { await wait(50); return 'ok'; } } }).execute(def, 'go'), 5000, 'run');
  assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED', `${run.runState} ${run.terminalReason?.detail}`);
});

for (const backoff of ['FIXED', 'EXPONENTIAL']) {
  test(`a huge ${backoff} backoff is waited out, not skipped; cancel ends it`, async () => {
    const def = seqDef(1);
    Object.assign(def.nodes[1], { retryPolicy: { maxRetries: 2, backoff, baseDelaySeconds: 3_000_000 } });
    let n = 0;
    const h = new LoopRunDriver({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: async () => { if (++n === 1) throw new Error('transient'); return 'ok'; } } }).start(def, 'go');
    await wait(150);
    assert.equal(n, 1, 'the retry must not be dispatched before its backoff');
    h.cancel();
    const { run } = await within(h.promise, 5000, 'run');
    assert.equal(n, 1);
    assert.equal(run.runState, 'CANCELLED');
  });
}

test('a huge backoff yields to a short wall budget', async () => {
  const def = seqDef(1, { over: budgets(1) });
  Object.assign(def.nodes[1], { retryPolicy: { maxRetries: 2, backoff: 'FIXED', baseDelaySeconds: 3_000_000 } });
  let n = 0;
  const { run } = await within(new LoopRunDriver({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: async () => { if (++n === 1) throw new Error('transient'); return 'ok'; } } }).execute(def, 'go'), 5000, 'run');
  assert.equal(n, 1);
  assert.equal(run.runState, 'STOPPED_BUDGET');
});

test('longTimeout re-arms in chunks of at most 2^31-1 ms and fires only at the real deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let fired = 0;
  longTimeout(() => fired++, 30 * 86400 * 1000);
  t.mock.timers.tick(MAX_TIMER_MS);
  assert.equal(fired, 0);
  t.mock.timers.tick(30 * 86400 * 1000 - MAX_TIMER_MS - 1);
  assert.equal(fired, 0);
  t.mock.timers.tick(1);
  assert.equal(fired, 1);
  let never = 0;
  const cancel = longTimeout(() => never++, Infinity); cancel();
  const c2 = longTimeout(() => never++, 10); c2();
  t.mock.timers.tick(100);
  assert.equal(never, 0);
});

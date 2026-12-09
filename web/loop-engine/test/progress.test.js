// RunProgress v1 (WP-16): the live event stream, its JSONL codec and the engine-emit mapping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LoopRunDriver, GraphRunner, observeProgress, progressFromLedger, createProgressMapper, encodeProgress, encodeAllProgress, decodeProgress, decodeAllProgress, progressEvent, PROGRESS_EVENTS, EMIT_TO_PROGRESS } from '../index.js';
import { seqDef, refineDef, refineExecutors, allOnDevice } from './helpers.js';

test('a driver run streams RunProgress v1 live; the ledger replays the same stream', async () => {
  const def = seqDef(2);
  const drv = new LoopRunDriver({ tierOf: allOnDevice, executors: { MODEL_INFERENCE: async (n, _i, ctx) => { if (n.nodeId === 't1') { ctx.delta('he'); ctx.delta(''); ctx.delta('llo'); } return n.nodeId === 't1' ? 'hello' : 'x'; } } });
  const h = drv.start(def, 'go');
  const live = [];
  observeProgress(h, (e) => live.push(e));
  const out = await h.promise;
  assert.equal(live[0].e, 'run_started');
  assert.equal(live.at(-1).e, 'run_finished');
  assert.equal(live.at(-1).runState, 'SUCCEEDED_UNVERIFIED');
  const deltas = live.filter((e) => e.e === 'step_delta' && e.stepIndex === 0);
  assert.equal(deltas.map((e) => e.text).join(''), 'hello'); // an empty chunk is not an event
  const s = live.findIndex((e) => e.e === 'step_started'); const c = live.findIndex((e) => e.e === 'step_completed');
  assert.ok(live.filter((e) => e.e === 'step_delta').every((e) => { const i = live.indexOf(e); return i > s && i < c; }));
  assert.deepEqual(progressFromLedger(out.ledger).map((e) => e.e), live.map((e) => e.e));
});

test('gateway decisions name the chosen and rejected edges, and a loop-back is a repeat', async () => {
  const out = await new LoopRunDriver({ executors: refineExecutors() }).execute(refineDef(), 'go');
  const ev = progressFromLedger(out.ledger);
  const g = ev.filter((e) => e.e === 'gateway_decided');
  assert.deepEqual(g.map((e) => e.chosenEdgeId), ['e5', 'e4']);
  assert.deepEqual(g[0].alternativeEdgeIds, ['e4']);
  assert.equal(g[1].chosenLabel, 'approve');
  assert.equal(ev.filter((e) => e.e === 'step_started' && e.nodeId === 'prop').length, 2);
  assert.deepEqual(ev.filter((e) => e.e === 'edge_taken').map((e) => e.edgeId), ['e1', 'e2', 'e5', 'e2', 'e4']);
});

test('the runner alone ends with run_finished from its own event, whatever stopped it', async () => {
  for (const hardCap of [1, 24]) {
    const m = createProgressMapper({ mode: 'runner' });
    const evs = [];
    await new GraphRunner({ executors: { MODEL_INFERENCE: async () => 'x' }, tierOf: allOnDevice }).run(seqDef(2), 'o', { hardCap, emit: (t, d) => evs.push(...m.push(t, d)) });
    assert.equal(evs.at(-1).e, 'run_finished');
    assert.equal(evs.at(-1).stoppedBecause, hardCap === 1 ? 'hit step cap (1)' : 'reached end');
  }
});

test('a preflight failure still gives run_finished (with the state) and nothing after it', async () => {
  const h = new LoopRunDriver({ executors: {} }).start(seqDef(1), 'go');
  const evs = []; observeProgress(h, (e) => evs.push(e));
  await h.promise;
  assert.deepEqual(evs.map((e) => e.e), ['run_finished']);
  assert.equal(evs[0].runState, 'FAILED_SAFE');
});

test('codec: every event type round-trips; lines are one JSON object each; null optionals are left out', () => {
  const evs = [
    progressEvent('run_started', 1, { objective: 'o\nbj', nodeCount: 3, hardCap: 9 }),
    progressEvent('node_entered', 2, { nodeId: 'n', kind: 'task', viaEdgeId: null }),
    progressEvent('step_started', 3, { stepIndex: 0, nodeId: 'n', role: 'r', model: null }),
    progressEvent('step_delta', 4, { stepIndex: 0, nodeId: 'n', text: '"\\é\u2028' }),
    progressEvent('step_completed', 5, { step: { index: 0, nodeId: 'n', role: 'r', output: { a: 1 }, durationMs: 3 } }),
    progressEvent('step_failed', 6, { stepIndex: 0, nodeId: 'n', message: 'm' }),
    progressEvent('gateway_decided', 7, { nodeId: 'n', chosenEdgeId: 'a', alternativeEdgeIds: [] }),
    progressEvent('edge_taken', 8, { edgeId: 'a', from: 'n', to: 'm' }),
    progressEvent('step_retry', 9, { stepIndex: 0, nodeId: 'n', attempt: 1 }),
    progressEvent('verifier_result', 10, { nodeId: 'v', passed: true }),
    progressEvent('wait_started', 11, { nodeId: 'h' }),
    progressEvent('budget_snapshot', 12, { steps: 1, tokens: 2, costMinor: 3 }),
    progressEvent('run_finished', 13, { stoppedBecause: 'x', reachedEnd: false, stepCount: 1, elapsedMs: 12 }),
  ];
  assert.equal(new Set(evs.map((e) => e.e)).size, PROGRESS_EVENTS.length);
  const text = encodeAllProgress(evs);
  assert.equal(text.split('\n').length, evs.length);
  assert.deepEqual(decodeAllProgress(text), evs);
  assert.equal(evs[4].step.output, '{"a":1}');
  assert.ok(!encodeProgress(evs[1]).includes('viaEdgeId'));
  assert.ok(!encodeProgress(evs[4]).includes('tokensIn'));
});

test('codec: decode never throws and rejects what Kotlin rejects', () => {
  for (const l of ['', '   ', 'null', '[]', '{"v":1,"e":"edge_taken"}', '{"v":2,"t":1,"e":"wait_started","nodeId":"h"}', '{"v":1,"t":1.5,"e":"wait_started","nodeId":"h"}', '{"v":1,"t":1,"e":"step_completed","step":"x"}', '{"v":1,"t":1,"e":"__proto__"}']) {
    assert.equal(decodeProgress(l), null, l);
  }
  assert.throws(() => progressEvent('nope', 1, {}), TypeError);
  assert.throws(() => progressEvent('edge_taken', 1, { edgeId: 'a' }), /from/);
});

test('every engine emit name in the mapping produces an event type of v1', () => {
  for (const e of Object.values(EMIT_TO_PROGRESS)) assert.ok(PROGRESS_EVENTS.includes(e), e);
});

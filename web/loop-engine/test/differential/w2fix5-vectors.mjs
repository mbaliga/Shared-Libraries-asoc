#!/usr/bin/env node
/* Writes conformance/loops/experiment/w2fix5-ordered-replay.json (wave-2 fix 5): the verifiers' wave-2 fix 4 repros
   (verify:replay MAJOR 1, verify:parity MAJOR 1: usage reported in the instant an attempt is aborted, replayed after
   the attempt had settled) and the bug classes the extended what-if fuzzer (whatif-fuzz.mjs variants honour, sync,
   real) found while the ordered replay was built.

   - whatIfLive vectors (virtual clock): abort-honouring executors that report usage in the instant they are aborted
     (`abort: 'honour'`, `partial`), executors that settle inside the call (`sync`), late reports.
   - whatIfRecorded vectors: recordings of runs on the REAL clock (zero-delay executors whose events share
     milliseconds), embedded in the vector. Both surfaces replay them and ask the what-if on them; the expected answers
     come from this engine, and before a vector is written the generator checks them against the live runs: the replay
     must equal the live run (everything but the times), and every what-if answer must equal the live run under that
     budget, or, where it charged a stopped call as an upper bound (simulateWhatIf runOnCuts / orderAssumed), be
     fail-safe against it.

   Usage: node test/differential/w2fix5-vectors.mjs > ../../conformance/loops/experiment/w2fix5-ordered-replay.json */
import { node, edge, passthrough, baseDef, seqDef } from '../helpers.js';
import { genCase, budgetsFor, looseBudgetFor, liveRun, fingerprint, failOpen, firstDiff } from './whatif-fuzz.mjs';
import { run } from '../conformance/kinds/experiment.js';
import { LoopRunDriver, replayRun, simulateWhatIf, whatIfAnswer } from '../../index.js';

const BUDGETS = { steps: 1000, wallClockSeconds: 0, tokens: 100000000, cost: { amountMinor: 100000000, currency: 'USD' }, toolCalls: 1000 };
const money = (tokens, minor) => ({ tokensIn: tokens, tokensOut: 0, tier: 'cloud', cost: { amountMinor: minor, currency: 'USD' } });
const json = (x) => JSON.parse(JSON.stringify(x));
const vectors = [];
const add = (id, notes, findings, input, expected) => vectors.push({ id, kind: 'experiment', status: { js: 'pass', jvm: 'pass' }, source: 'wave-2 fix 5 (ordered replay)', findings, notes, input, expected });

async function live(id, notes, findings, input) {
  const out = await run({ op: 'whatIfLive', ...input });
  if (!out.replayExact) throw new Error(`${id}: the recording does not replay exactly`);
  add(id, notes, findings, { op: 'whatIfLive', ...input }, out);
}

// --- verify:replay MAJOR 1 / verify:parity MAJOR 1 (virtual clock)
{
  const def = seqDef(3, { over: { budgets: BUDGETS } });
  const t2 = def.nodes.find((n) => n.nodeId === 't2');
  t2.timeoutPolicy = { timeoutSeconds: 1, onTimeout: 'RETRY', graceSeconds: 0 };
  t2.retryPolicy = { maxRetries: 2, backoff: 'NONE', baseDelaySeconds: 0 };
  const quick = (tokens, minor, ret) => ({ dur: 100, reports: [{ at: 100, usage: money(tokens, minor) }], return: ret });
  await live('experiment/w2fix5-timeout-report-at-abort', 'seqDef(3); t2 times out after 1 s and, when its signal aborts, reports 500 tokens / 50 cents and rejects in that same instant (abort-honouring, partial 1); its retry reports 20 / 10. The live run charges the report made at the abort; the replay played it after the attempt had settled and stopped on budget:cost (money not measured), and the what-if missed or invented stops. Replay must be exact and every what-if equal the live run.', ['verify:replay-w2f4-major1', 'verify:parity-w2f4-major1'],
    { variant: 'honour', definition: def, script: { t1: [quick(10, 10, 'one')], t2: [{ dur: 5000, hang: true, abort: 'honour', partial: 1, reports: [{ at: 4000, usage: money(500, 50) }] }, quick(20, 10, 'two')], t3: [quick(10, 10, 'three')] },
      budgets: [{}, { maxTokensTotal: 400 }, { maxCostMinor: 50 }, { maxCostMinor: 1000 }, { maxTokensTotal: 515 }, { maxTokensTotal: 525 }] });
  const retryFails = { dur: 100, reports: [{ at: 100, usage: money(10, 10) }], throw: { message: 'still broken' } };
  await live('experiment/w2fix5-timeout-report-at-abort-retry-fails', 'As above, but t2 reports 20 / 20 while running, 50 / 50 more when the timeout aborts it, and its retry fails too. Under maxCostMinor 60 and 75 the live run stops at the retry re-check (80 spent); the what-if said FAILED_SAFE with 90 "known", missing the stop (fail-open).', ['verify:replay-w2f4-major1'],
    { variant: 'honour', definition: def, script: { t1: [quick(10, 10, 'one')], t2: [{ dur: 5000, hang: true, abort: 'honour', partial: 1, reports: [{ at: 50, usage: money(20, 20) }, { at: 4000, usage: money(50, 50) }] }, retryFails], t3: [quick(10, 10, 'three')] },
      budgets: [{}, { maxCostMinor: 60 }, { maxCostMinor: 75 }, { maxCostMinor: 100 }] });
}
{
  const w = (id) => node(id, 'MODEL_INFERENCE', { implementation: { kind: 'TYPED_SLOT', slotId: `${id}-s` } });
  const def = baseDef({ loopId: 'y1', nodes: [passthrough('start'), w('t1'), w('t2'), passthrough('end')], edges: [edge('e0', 'start', 't1'), edge('e1', 't1', 't2'), edge('e2', 't2', 'end')], budgets: BUDGETS });
  await live('experiment/w2fix5-wall-cut-report-at-abort', 'A provider call that reports 900 tokens / 90 cents when the wall clock cuts it at 300 ms (and rejects in that instant). Recorded under maxWallMs 300: the live run charged 100 known; the replay gave 10 with the cost unknown.', ['verify:parity-w2f4-major1'],
    { variant: 'honour', definition: def, looseBudget: { maxWallMs: 300 }, script: { t1: [{ dur: 100, reports: [{ at: 100, usage: money(100, 10) }], return: 'a' }], t2: [{ dur: 5000, hang: true, abort: 'honour', partial: 1, reports: [{ at: 4000, usage: money(900, 90) }] }] },
      budgets: [{ maxWallMs: 300 }, { maxWallMs: 300, maxTokensTotal: 950 }, { maxWallMs: 300, maxCostMinor: 50 }] });
  const fdef = baseDef({ loopId: 'y3', nodes: [passthrough('start'), passthrough('f'), w('a'), w('b'), passthrough('j'), passthrough('end')],
    edges: [edge('e0', 'start', 'f'), edge('e1', 'f', 'a', 'A', 'g'), edge('e2', 'f', 'b', 'B', 'g'), edge('e3', 'a', 'j'), edge('e4', 'b', 'j'), edge('e5', 'j', 'end')],
    gateways: [{ gatewayId: 'g', gatewayType: 'PARALLEL', exhaustive: true, joinNodeId: 'j', outcomes: [{ label: 'A', conditionExpression: null, priority: null, targetNodeId: 'a' }, { label: 'B', conditionExpression: null, priority: null, targetNodeId: 'b' }] }], budgets: BUDGETS });
  await live('experiment/w2fix5-fork-sibling-report-at-abort', 'A fork: branch a fails at 300 ms; its sibling b reports 900 tokens / 90 cents in the instant the failure cuts it (abort-honouring). The live run charged 91 known; the what-if said 1 with 10 tokens.', ['verify:parity-w2f4-major1'],
    { variant: 'honour', definition: fdef, tiers: { a: 'cloud', b: 'cloud' }, script: { a: [{ dur: 300, reports: [{ at: 100, usage: money(10, 1) }], throw: { message: 'a failed' } }], b: [{ dur: 5000, abort: 'honour', partial: 1, reports: [{ at: 900, usage: money(900, 90) }], return: 'b' }] },
      budgets: [{}, { maxTokensTotal: 500 }, { maxCostMinor: 50 }, { maxCostMinor: 1000 }] });
}

// --- the fuzzer's bug classes (virtual clock): honour, sync and runon seeds
for (const [variant, seed, why] of [
  ['honour', 2100037, 'a timeout whose abort-honouring executor settles in the same instant'],
  ['honour', 2200032, 'a wall deadline at the instant a recorded stop cut a sibling'],
  ['honour', 2100035, 'a stopped call whose partial report is bounded by the whole call'],
  ['sync', 2100039, 'attempts that settle inside the executor call, cut at fork start'],
  ['sync', 2400052, 'a stop at fork start with siblings already settled inside their calls'],
  ['runon', 2100037, 'the wall deadline and a recorded timeout in the same millisecond'],
  ['runon', 2300055, 'a recorded stop of the same kind at another point of the run'],
  ['runon', 2200037, 'a turn the recording does not have (after its end)'],
]) {
  const c = genCase(seed, variant);
  const un = await liveRun(c, null);
  const looseBudget = looseBudgetFor(seed, un.out, variant);
  const loose = looseBudget ? await liveRun(c, looseBudget) : un;
  const budgets = budgetsFor(seed, loose.out, variant);
  await live(`experiment/w2fix5-fuzz-${variant}-${seed}`, `whatif-fuzz.mjs case ${seed}, variant ${variant}: ${why}. The what-if must equal the live run (agree) except where it charged a stopped call as an upper bound (fail-safe, checked by the fuzzer).`, ['verify:replay-w2f4-major1'],
    { ...c, budgets, looseBudget, observeAnswers: false });
}

// --- real-clock recordings (whatIfRecorded)
async function recorded(id, notes, findings, def, recording, budgets, liveUnder) {
  const out = await run({ op: 'whatIfRecorded', definition: def, recording, budgets });
  // checked against the live runs before it is written
  const strip = (fp) => { const x = json(fp); delete x.elapsedMs; x.steps = x.steps.map((s) => s.filter((_, i) => i !== 9)); x.attempts = x.attempts.map((a) => a.filter((_, i) => i !== 4 && i !== 5)); return x; };
  const loose = await liveUnder(null);
  if (out.replay.error || firstDiff(json(loose.fp), strip(out.replay))) throw new Error(`${id}: the replay differs from the live run: ${out.replay.error ?? firstDiff(json(loose.fp), strip(out.replay))}`);
  for (const [i, b] of budgets.entries()) {
    const a = out.answers[i].whatIf;
    if (a.error) continue;
    const l = await liveUnder(b);
    const la = json(whatIfAnswer(recording, l.out)); delete la.spendAtStop.elapsedMs;
    const wa = json(a); delete wa.spendAtStop.elapsedMs;
    if (wa.beyondRecording) continue;
    const sim = await simulateWhatIf(def, recording, { budget: b });
    if (sim.runOnCuts || sim.orderAssumed) { const fo = failOpen(la, wa, sim.out?.result?.usage); if (fo) throw new Error(`${id} ${JSON.stringify(b)}: not fail-safe: ${fo}`); }
    else if (firstDiff(la, wa)) throw new Error(`${id} ${JSON.stringify(b)}: differs from the live run: ${firstDiff(la, wa)}`);
  }
  add(id, notes, findings, { op: 'whatIfRecorded', definition: def, recording, budgets }, out);
}
{
  const t = node('t1', 'MODEL_INFERENCE', { implementation: { kind: 'TYPED_SLOT', slotId: 's1' } });
  t.timeoutPolicy = { timeoutSeconds: 1, onTimeout: 'RETRY', graceSeconds: 0 }; t.retryPolicy = { maxRetries: 2, backoff: 'NONE', baseDelaySeconds: 0 };
  const def = baseDef({ loopId: 'y5', nodes: [passthrough('start'), t, passthrough('end')], edges: [edge('e0', 'start', 't1'), edge('e1', 't1', 'end')], budgets: BUDGETS });
  const liveUnder = async (budget) => {
    let n = 0;
    const ex = { t1: (_n, _i, ctx) => { n++; if (n === 1) return new Promise((res, rej) => ctx.signal.addEventListener('abort', () => { ctx.reportUsage(money(900, 90)); rej(new Error('aborted')); }, { once: true }));
      ctx.reportUsage(money(10, 1)); return 'ok'; } };
    const out = await new LoopRunDriver({ executors: ex, idGenerator: () => 'r' }).execute(def, 'go', budget ? { budget } : {});
    return { out, fp: fingerprint(out, { times: false }) };
  };
  const first = await liveUnder(null);
  await recorded('experiment/w2fix5-real-clock-timeout-report-at-abort', 'verify:parity new/y5-real.mjs on the REAL clock: t1 times out after 1 s and its executor reports 900 tokens / 90 cents when aborted and rejects in that same millisecond; the retry succeeds at once with 10 / 1. The recording (embedded) replays to SUCCEEDED_UNVERIFIED with 91 spent; replayRun threw (budget:cost, money not measured) and the what-if under maxCostMinor 1000 said it would stop.', ['verify:parity-w2f4-major1'],
    def, json(first.out.recording), [{}, { maxCostMinor: 1000 }, { maxCostMinor: 50 }, { maxTokensTotal: 500 }], async (b) => (b ? liveUnder(b) : first));
}
for (const seed of [2200039, 2100024, 2300030, 2200017, 2100055, 2200075, 2400027]) {
  const c = genCase(seed, 'real');
  const un = await liveRun(c, null);
  const looseBudget = looseBudgetFor(seed, un.out, 'real');
  const loose = looseBudget ? await liveRun(c, looseBudget) : un;
  const budgets = budgetsFor(seed, loose.out, 'real');
  await recorded(`experiment/w2fix5-real-clock-fuzz-${seed}`, `whatif-fuzz.mjs case ${seed}, variant real: zero-delay executors on the real event loop (settling inside the call, after microtasks or after setImmediate turns; abort-honouring with partial usage; late reports), the run's time source held at one reading so that every event shares a millisecond. The recording is embedded; replay and what-if must agree on both surfaces.`, ['verify:replay-w2f4-major1'],
    c.definition, json(loose.out.recording), budgets, async (b) => { const r = b ? await liveRun(c, b) : loose; return { out: r.out, fp: fingerprint(r.out, { times: false }) }; });
}

process.stdout.write(JSON.stringify(vectors, null, 2) + "\n");

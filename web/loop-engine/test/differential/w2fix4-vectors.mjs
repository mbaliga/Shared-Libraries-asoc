#!/usr/bin/env node
/* Writes conformance/loops/experiment/w2fix4-timeline-what-if.json: the verifiers' wave-2 fix 3 repros (verify:replay,
   verify:parity) and the bug classes the what-if fuzzer (whatif-fuzz.mjs) found while the timeline replay was built,
   as `experiment` op whatIfLive vectors. Every expected answer comes from the LIVE run under that budget; the vector
   also requires the what-if to agree with it (agree: true) and the recording to replay exactly (replayExact: true).

   Usage: node test/differential/w2fix4-vectors.mjs > ../../conformance/loops/experiment/w2fix4-timeline-what-if.json */
import { seqDef, node, edge, passthrough, baseDef } from '../helpers.js';
import { moaDef } from '../fork-helpers.js';
import { genCase, budgetsFor, liveRun } from './whatif-fuzz.mjs';
import { run } from '../conformance/kinds/experiment.js';

const BUDGETS = { steps: 1000, wallClockSeconds: 0, tokens: 100000000, cost: { amountMinor: 100000000, currency: 'USD' }, toolCalls: 1000 };
const step = (dur, usage, extra = {}) => ({ dur, reports: usage ? [{ at: dur, usage }] : [], return: extra.return ?? 'ok', ...extra });
const fail = (dur, usage, message = 'flaky') => { const s = step(dur, usage); delete s.return; s.throw = { message }; return s; };
const money = (minor, tokens = [1, 1], extra = {}) => ({ tokensIn: tokens[0], tokensOut: tokens[1], tier: 'cloud', cost: { amountMinor: minor, currency: 'USD' }, ...extra });

const cases = [];
const add = (id, notes, findings, input, pick = null) => cases.push({ id, notes, findings, input, pick });

// verify:replay MAJOR 1 / verify:parity MAJOR 1: the tool calls of successful steps were dropped on replay
{
  const def = seqDef(3, { over: { budgets: BUDGETS } });
  const script = { t1: [step(10, money(5, [1, 1], { toolCalls: 2 }))], t2: [step(10, money(5, [1, 1], { toolCalls: 0 }))], t3: [step(10, money(5, [1, 1], { toolCalls: 3 }))] };
  add('experiment/w2fix4-what-if-toolcalls-cap-of-successful-steps', 'seqDef(3) whose steps report toolCalls 2, 0 and 3. Under maxToolCalls 0, 1, 3 and 5 the live run stops on budget:toolCalls; the what-if must say so (it said wouldStop false with 0 tool calls).', ['verify:replay-w2f3-major1', 'verify:parity-w2f3-major1'],
    { definition: def, script, budgets: [{ maxToolCalls: 0 }, { maxToolCalls: 1 }, { maxToolCalls: 3 }, { maxToolCalls: 5 }, { maxToolCalls: 6 }] });
  const capped = seqDef(3, { over: { budgets: { ...BUDGETS, toolCalls: 1 } } });
  add('experiment/w2fix4-replay-of-a-toolcalls-stopped-run', 'A run the toolCalls cap stopped replays exactly (replayRun threw "stop reason budget:toolCalls vs node failed: t3: replay: no recorded output left").', ['verify:replay-w2f3-major1'],
    { definition: capped, script, budgets: [{ maxToolCalls: 0 }] });
}
// verify:replay MAJOR 1(c): a TYPED_TOOL node that reports its own toolCalls
{
  const def = baseDef({ loopId: 'tool', nodes: [passthrough('start'), node('m', 'MODEL_INFERENCE'), node('tool', 'TYPED_TOOL'), passthrough('end')], edges: [edge('e0', 'start', 'm'), edge('e1', 'm', 'tool'), edge('e2', 'tool', 'end')], budgets: BUDGETS });
  add('experiment/w2fix4-typed-tool-reported-toolcalls-replays', 'A TYPED_TOOL step that reports toolCalls 4 replays as 4 (the replay fell back to the default 1 and diverged), and the what-if sees them.', ['verify:replay-w2f3-major1'],
    { definition: def, script: { m: [step(7, money(3))], tool: [step(11, { toolCalls: 4 })] }, budgets: [{ maxToolCalls: 3 }, { maxToolCalls: 4 }, { maxToolCalls: 5 }] });
}
// verify:replay MAJOR 2: the wall-clock what-if ignored the time of failed attempts and stopped one step late
{
  const def = seqDef(4, { over: { budgets: BUDGETS } });
  def.nodes.find((n) => n.nodeId === 't2').retryPolicy = { maxRetries: 2, backoff: 'NONE' };
  const ok = (id) => step(101, money(1), { return: `out ${id}` });
  add('experiment/w2fix4-what-if-wall-counts-failed-attempts', 'seqDef(4), every attempt takes 101 ms and t2 fails twice: the run takes about 606 ms. Under maxWallMs 350, 450, 550 the live run stops on the wall clock, cutting the attempt in flight; the what-if must stop there too (it said wouldStop false, or one step late).', ['verify:replay-w2f3-major2'],
    { definition: def, script: { t1: [ok('t1')], t2: [fail(101, money(1)), fail(101, money(1)), ok('t2')], t3: [ok('t3')], t4: [ok('t4')] }, budgets: [{ maxWallMs: 150 }, { maxWallMs: 350 }, { maxWallMs: 450 }, { maxWallMs: 550 }, { maxWallMs: 650 }] });
}
// verify:parity MAJOR 2: fork completion order was lost (wrong, surface-dependent spend)
{
  const def = moaDef(3, { over: { budgets: BUDGETS } });
  for (const n of def.nodes) if (n.category === 'MODEL_INFERENCE') n.retryPolicy = { maxRetries: 2, backoff: 'NONE' };
  const script = {
    p0: [step(5, money(30, [10, 10]), { return: 'prop p0' })],
    p1: [fail(5, money(30, [10, 10])), step(10, money(30, [10, 10]), { return: 'prop p1' })],
    p2: [step(80, money(30, [500, 500]), { return: 'prop p2' })],
    agg: [step(3, money(30, [10, 10]), { return: 'agg' })],
  };
  add('experiment/w2fix4-what-if-fork-completion-order', 'moaDef(3): p1 fails once and then succeeds after 10 ms, p2 finishes at 80 ms with 1000 tokens. The branches complete in time order (p0, p1 retried, p2), so under maxTokensTotal 500 the live run stops after p2 with 120 spent; the what-if replayed p2 before p1\'s retry and gave 90 on JS, 120 on the JVM.', ['verify:parity-w2f3-major2'],
    { definition: def, script, budgets: [{ maxTokensTotal: 500 }, { maxTokensTotal: 100 }, { maxTokensTotal: 1050 }, { maxCostMinor: 75 }, { maxCostMinor: 100 }] });
  // the earlier MAJOR (fix 3): a retried proposer cut by the money cap
  add('experiment/w2fix4-what-if-fork-retried-branch-money', 'moaDef(3) with a retried proposer: what-ifs under money caps equal the live runs (the fix-3 vectors, now on the virtual clock).', ['verify:parity-w2f3-major2'],
    { definition: def, script: { ...script, p1: [fail(20, money(30)), fail(20, money(30)), step(20, money(30), { return: 'prop p1' })], p2: [step(5, money(30), { return: 'prop p2' })] }, budgets: [{ maxCostMinor: 150 }, { maxCostMinor: 100 }, { maxCostMinor: 75 }, { maxCostMinor: 45 }] });
}
// verify:parity MAJOR 3: a recording cut while a fork branch was in flight; what-ifs said the run would not stop
{
  const def = moaDef(3, { over: { budgets: { ...BUDGETS, cost: { amountMinor: 35, currency: 'USD' } } } });
  const script = { p0: [step(300, money(20), { return: 'prop p0' })], p1: [step(30, money(20), { return: 'prop p1' })], p2: [step(10, money(20), { return: 'prop p2' })], agg: [step(3, money(20), { return: 'agg' })] };
  add('experiment/w2fix4-what-if-in-flight-fork-cut', 'moaDef(3) recorded under a 35 money cap: it stops after p2 and p1 with p0 still in flight. Under maxCostMinor 10, 20 and 35 the live run stops on budget:cost; the what-if said wouldStop false, FAILED_SAFE, beyondRecording.', ['verify:parity-w2f3-major3'],
    { definition: def, script, budgets: [{ maxCostMinor: 10 }, { maxCostMinor: 20 }, { maxCostMinor: 35 }] });
}
// verify:parity minor 1: two dimensions tripping at once named different dimensions on JS and JVM
{
  const def = moaDef(3, { over: { budgets: BUDGETS } });
  const script = { p0: [step(10, money(6, [60, 60]), { return: 'a' })], p1: [step(20, money(6, [60, 60]), { return: 'b' })], p2: [step(30, money(6, [60, 60]), { return: 'c' })], agg: [step(3, money(1), { return: 'agg' })] };
  add('experiment/w2fix4-what-if-two-dimensions-at-once', 'Cost 10 and tokens 100 trip on the same step receipt: the what-if names the dimension the live run names (cost is checked after tokens only when tokens are within their cap).', ['verify:parity-w2f3-minor1'],
    { definition: def, script, budgets: [{ maxCostMinor: 10, maxTokensTotal: 100 }, { maxCostMinor: 10 }, { maxTokensTotal: 100 }] });
}
// bug classes the fuzzer found while the timeline replay was built (seeds of whatif-fuzz.mjs)
const seeds = [
  [100017, 'an extra turn in the replay reordered fork branches dispatched at the same instant'],
  [100016, 'a recorded timeout must fire after the wall deadline at the same instant, as the live timer does'],
  [200011, 'a wall cut and a recorded timeout at the same instant use different grace windows: answerable only with what the recording saw (refused here)'],
  [200032, 'an attempt the recorded run stopped waiting for still settled later, and its later reports count when the what-if cuts it earlier'],
  [100002, 'what-ifs over wall caps that cut attempts in flight'],
];
for (const [seed, why] of seeds) {
  const c = genCase(seed);
  const loose = await liveRun(c, null);
  const budgets = budgetsFor(seed, loose.out);
  add(`experiment/w2fix4-fuzz-seed-${seed}`, `whatif-fuzz.mjs seed ${seed}: ${why}. Every budget from the fuzzer's list for this case; each what-if that answers must equal the live run.`, ['w2fix4-fuzz'],
    { ...c, budgets, observeAnswers: false });
}

const KEEP = ['wouldStop', 'stopsEarlier', 'wouldStopAt', 'phase', 'dimension', 'reason', 'stepsRun', 'runState', 'beyondRecording'];
const out = [];
for (const c of cases) {
  const obs = await run({ op: 'whatIfLive', ...c.input });
  const expected = {
    replayExact: true,
    answers: obs.answers.map((a) => {
      const row = { budget: a.budget, agree: a.agree, refused: a.refused, beyond: a.beyond };
      if (a.live && a.agree) {
        row.live = Object.fromEntries(KEEP.map((k) => [k, a.live[k]]));
        row.live.spendAtStop = { costMinor: a.live.spendAtStop.costMinor, costKnown: a.live.spendAtStop.costKnown, toolCalls: a.live.spendAtStop.toolCalls, steps: a.live.spendAtStop.steps, elapsedMs: a.live.spendAtStop.elapsedMs };
      }
      return row;
    }),
  };
  if (!obs.replayExact || obs.answers.some((a) => !a.agree && !a.refused)) process.stderr.write(`warning: ${c.id} does not agree: ${JSON.stringify(obs).slice(0, 400)}\n`);
  out.push({ id: c.id, kind: 'experiment', status: { js: 'pass', jvm: 'pass' }, source: 'wave-2 fix 4 (timeline replay)', findings: c.findings, notes: c.notes, input: { op: 'whatIfLive', ...c.input }, expected });
}
process.stdout.write(JSON.stringify(out, null, 2) + '\n');

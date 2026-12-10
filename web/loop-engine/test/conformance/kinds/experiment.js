// The `experiment` kind (WP-15; owner decision D8). Input forms, by input.op:
//   run (default)  { experiment: { ...runExperiment spec, arms: [{ armId, definition | loopRef (+ digest), params?, budget?,
//                    estimates?, executors: { key: [attempt, ...] }, tiers?: { key: tier }, prices?: { entries, currency } }] },
//                    loops?: { ref: definition } }
//                  Executors are scripted as in the scenario harness (attempt { delayMs?, usage?, return | throw }); the
//                  n-th call of a key within an arm uses entry n (the last repeats), counted across that arm's trials.
//                  -> { status, preflight: {ok, reasons, warnings, perArm}, spend, withinCap, arms: { armId: { status,
//                       stopCategory, runStates, categories, counted, notStarted, n, passRate, score, cost } },
//                       schedule: [[armId, trial, started]], ranking, winner, clear, basis, reason, stoppedBecause,
//                       schemaErrors (the record against loop-experiment.schema.json), runsValid (every LoopRun against
//                       loop-run.schema.json), realStates (each record run state equals its LoopRun's runState) }
//   schedule       { armIds, trials, seed }                         -> { schedule: [[armId, trial]] }
//   interval       { wilson: [k, n] } | { mean: [x, ...] }          -> the interval
//                  | { percentile: [[x, ...], p] }                   -> { value }: experiment.js percentile, p in 0..100
//                    (index.js `percentile` is runs.js's, q in 0..1; the experiment one is `experimentPercentile`)
//   compare        { arms: [{ armId, passed, n, scores?, costs?, unknownCost? }] } -> { ranking, winner, clear, basis }
//   whatIf         a scripted run (corpus README "Scripted runs") plus { whatIf: { budget, hardCap? } }
//                  -> { run: {runState, steps, totalCostMinor}, whatIf: replayWhatIf(...) } or { whatIf: { error } }
//   validateRecord { record }                                       -> { valid, errors: [path] }
//   whatIfLive     (wave-2 fix 4) a timeline case: { definition, children?, script, pricing, tiers?, options?, budgets,
//                  looseBudget?, observeAnswers? } with executors scripted on a virtual clock (test/differential/whatif-fuzz.mjs: the
//                  k-th call of a node plays script[node][k]: { dur, reports: [{ at, usage }], return | throw, hang? }).
//                  Records a live run under looseBudget (default: the definition's own), replays it, and for each budget runs the case
//                  live and asks replayWhatIf on the recording.
//                  -> { replayExact, answers: [{ budget, agree, refused, beyond, whatIf (the answer, or { error, code }),
//                       live (the live run's answer) }] }: agree = the what-if answer and its re-executed run equal the
//                       live ones; with observeAnswers false only { budget, agree, refused, beyond } are reported
//                  (wave-2 fix 5) script entries may also carry `sync`, `abort: 'honour'` with `partial` and `late` (whatif-fuzz.mjs);
//                  `variant` other than runon asks the what-if under its default 'upperBound' model, else under 'runOn'
//   whatIfRecorded (wave-2 fix 5) { definition, recording, budgets, stoppedCalls? }: a recording made elsewhere (a run on the
//                  real clock, events sharing milliseconds) replayed and asked about on both surfaces
//                  -> { replay (the replayed run's fingerprint, or { error }), answers: [{ budget, whatIf (the answer, or
//                       { error, code }) }] }: the simulation of a recording is deterministic, so both surfaces give the same
import {
  runExperiment, experimentSchedule, wilsonInterval, meanInterval, experimentPercentile as percentile, compareArms, validateExperimentRecord,
  replayWhatIf, LoopRunDriver, PricingBook, loopRunSchema, validateJsonSchema,
} from '../../../index.js';
import { tierOfFrom } from '../scenario-harness.js';

export const isolate = true;

function scripted(executors) {
  const calls = {};
  const out = {};
  for (const [key, script] of Object.entries(executors || {})) {
    out[key] = (_node, _in, ctx) => {
      const n = calls[key] = (calls[key] || 0) + 1;
      const a = script[Math.min(n - 1, script.length - 1)] || {};
      return new Promise((resolve, reject) => setTimeout(() => {
        if (a.usage && ctx?.reportUsage) ctx.reportUsage(a.usage);
        if (a.throw) { const e = new Error(a.throw.message || 'scripted failure'); if (a.throw.name) e.name = a.throw.name; reject(e); }
        else resolve(a.return === undefined ? 'ok' : a.return);
      }, a.delayMs || 0));
    };
  }
  return out;
}

const bookOf = (p) => (p ? new PricingBook(p.entries || {}, p.fallback || undefined, { currency: p.currency || 'USD' }) : null);

function statsFrom(a) {
  const costs = a.costs || [];
  return {
    armId: a.armId,
    stats: {
      n: a.n, passed: a.passed, passRate: wilsonInterval(a.passed, a.n), score: meanInterval(a.scores || []),
      cost: { measuredMinor: costs.reduce((x, y) => x + y, 0), currency: 'USD', unknownCount: a.unknownCost || 0, perRun: meanInterval(costs) },
    },
  };
}

async function runOp(input) {
  const x = input.experiment || {};
  const arms = (x.arms || []).map((a) => {
    const { executors, tiers, prices, ...rest } = a;
    return { ...rest, binding: { ref: a.bindingRef ?? null, executors: scripted(executors), tierOf: tiers ? tierOfFrom(tiers) : null, pricingBook: bookOf(prices) } };
  });
  const loops = input.loops || {};
  const { record, runs } = await runExperiment({ ...x, arms }, { resolveLoop: async (ref) => loops[ref] ?? null, cancelGraceMs: 50 });
  const runsValid = runs.every((r) => validateJsonSchema(loopRunSchema, r.run).length === 0);
  const live = new Map(runs.map((r) => [r.runId, r.run.runState]));
  const realStates = record.arms.every((a) => a.runs.every((r) => live.get(r.runId) === r.runState));
  const armsObs = {};
  for (const a of record.arms) {
    armsObs[a.armId] = {
      status: a.status, stopCategory: a.stopCategory, runStates: a.runs.map((r) => r.runState), categories: a.runs.map((r) => r.terminalCategory),
      counted: a.runs.map((r) => r.counted), stoppedByPool: a.runs.map((r) => r.stoppedByPool), notStarted: a.notStarted, n: a.stats.n,
      passRate: a.stats.passRate, score: a.stats.score, cost: a.stats.cost,
    };
  }
  return {
    status: record.status,
    preflight: { ok: record.preflight.ok, reasons: record.preflight.reasons, warnings: record.preflight.warnings, perArm: record.preflight.perArm },
    spend: record.spend, withinCap: record.spend.withinCap, arms: armsObs,
    schedule: record.schedule.map((s) => [s.armId, s.trial, s.started]),
    ranking: record.ranking, winner: record.comparison.winner, clear: record.comparison.clear, basis: record.comparison.basis,
    reason: record.comparison.reason, stoppedBecause: record.stoppedBecause,
    schemaErrors: validateExperimentRecord(record).map((e) => `${e.path} ${e.message}`), runsValid, realStates,
  };
}

async function whatIfLiveOp(input) {
  const { liveRun, fingerprint } = await import('../../differential/whatif-fuzz.mjs');
  const { replayRun, simulateWhatIf, whatIfAnswer, WhatIfUnanswerableError } = await import('../../../index.js');
  const c = { children: {}, tiers: {}, options: {}, ...input, pricing: input.pricing || { byModel: {}, fallback: { centsPer1kInput: 1, centsPer1kOutput: 3 }, currency: 'USD' } };
  c.options = { hardCap: 60, maxParallel: null, cancelGraceMs: 25, ...c.options };
  const json = (x) => JSON.parse(JSON.stringify(x));
  const loose = await liveRun(c, input.looseBudget ?? null);
  const recording = json(loose.out.recording);
  let replayExact;
  try { replayExact = JSON.stringify(json(fingerprint(await replayRun(c.definition, recording)))) === JSON.stringify(json(fingerprint(loose.out))); } catch { replayExact = false; }
  const answers = [];
  for (const budget of input.budgets || []) {
    const live = await liveRun(c, budget);
    const liveAnswer = json(whatIfAnswer(recording, live.out));
    let wi = null; let err = null;
    // the scripted executors run on when aborted (wave-2 fix 5): the what-if is asked under that assumption, the one it
    // is exact for ('runOn'); its default ('upperBound') charges a stopped call everything it reported (fail-safe)
    try { wi = await simulateWhatIf(c.definition, recording, { budget, stoppedCalls: c.variant && c.variant !== 'runon' ? 'upperBound' : 'runOn' }); } catch (e) { err = e; }
    const refused = !!err && err instanceof WhatIfUnanswerableError;
    const beyond = !!wi?.answer.beyondRecording;
    const agree = !err && !beyond && JSON.stringify(json(wi.answer)) === JSON.stringify(liveAnswer) && JSON.stringify(json(fingerprint(wi.out))) === JSON.stringify(json(fingerprint(live.out)));
    const row = { budget, agree, refused, beyond };
    if (input.observeAnswers !== false) { row.whatIf = err ? { error: err.name, code: err.code ?? null } : json(wi.answer); row.live = liveAnswer; }
    answers.push(row);
  }
  return { replayExact, answers };
}

async function whatIfRecordedOp(input) {
  const { fingerprint } = await import('../../differential/whatif-fuzz.mjs');
  const { replayRun, simulateWhatIf, WhatIfUnanswerableError } = await import('../../../index.js');
  const json = (x) => JSON.parse(JSON.stringify(x));
  const recording = json(input.recording);
  let replay;
  try { replay = json(fingerprint(await replayRun(input.definition, recording))); } catch (e) { replay = { error: e?.name ?? 'Error' }; }
  const answers = [];
  for (const budget of input.budgets || []) {
    let whatIf;
    try { whatIf = json((await simulateWhatIf(input.definition, recording, { budget, stoppedCalls: input.stoppedCalls ?? 'upperBound' })).answer); }
    catch (e) { whatIf = { error: e instanceof WhatIfUnanswerableError ? 'WhatIfUnanswerableError' : e?.name ?? 'Error', code: e?.code ?? null }; }
    answers.push({ budget, whatIf });
  }
  return { replay, answers };
}

async function whatIfOp(input) {
  const o = input.options || {};
  const driver = new LoopRunDriver({ executors: scripted(input.executors) });
  const out = await driver.execute(input.definition, input.objective ?? 'go', {
    params: o.params, budget: o.budget, hardCap: o.hardCap, ...(o.tiers ? { tierOf: tierOfFrom(o.tiers) } : {}),
  });
  const runObs = { runState: out.run.runState, steps: out.result?.steps.length ?? 0, totalCostMinor: out.result?.totalCostMinor ?? null };
  // (scripted executors run on when aborted: the 'runOn' assumption, wave-2 fix 5)
  try { return { run: runObs, whatIf: await replayWhatIf(input.definition, out.recording, { stoppedCalls: 'runOn', ...(input.whatIf || {}) }) }; }
  catch (e) { return { run: runObs, whatIf: { error: e?.name || 'Error', message: e?.message } }; }
}

export async function run(input) {
  switch (input?.op) {
    case 'schedule': return { schedule: experimentSchedule(input.armIds, input.trials, input.seed).map((s) => [s.armId, s.trial]) };
    case 'interval':
      if (input.wilson) return wilsonInterval(...input.wilson);
      if (input.percentile) return { value: percentile(input.percentile[0], input.percentile[1]) };
      return meanInterval(input.mean || []);
    case 'compare': {
      const { ranking, comparison } = compareArms((input.arms || []).map(statsFrom));
      return { ranking, winner: comparison.winner, clear: comparison.clear, basis: comparison.basis, reason: comparison.reason };
    }
    case 'whatIf': return whatIfOp(input);
    case 'whatIfLive': return whatIfLiveOp(input);
    case 'whatIfRecorded': return whatIfRecordedOp(input);
    case 'validateRecord': {
      const errors = validateExperimentRecord(input.record);
      return { valid: errors.length === 0, errors: errors.map((e) => e.path) };
    }
    default: return JSON.parse(JSON.stringify(await runOp(input)));
  }
}

/* Scripted-executor harness for `scenario`, `budget` and `replay` vectors. It drives the public LoopRunDriver API
   only (start, on, cancel, suspend, resume, promise), so the same input runs unchanged as the engine improves.
   Runs inside a worker thread (see runner.js): a run that starves the event loop is terminated from outside.

   input:
     surface      "driver" (default: LoopRunDriver.start, preflight included) | "runner" (GraphRunner.run, no preflight:
                  for liveness vectors whose definition the driver rejects statically; only `atMs` cancel/abortSignal
                  actions apply, and `runState` is the §9 state the runner's stop maps to, see RUNNER_STOP_STATE)
     definition   LoopDefinition v2
     objective    string (default 'go')
     options      { params, budget, hardCap, resolveBinding, resolveAuthority, onStepThrows, tiers, toolPlan, pricingBook }
                  resolveBinding/resolveAuthority: 'never' = a promise that never settles, true/false = that answer;
                  onStepThrows: true = an onStep hook that throws (a buggy host observer);
                  tiers: { key: 'cloud' | 'on-device' } = the host's tier binding (options.tierOf), key resolved like an
                  executor key (nodeId, capabilityId, slotId, category); WP-13: an on-device node costs zero;
                  toolPlan: the WP-17b egress preflight, see toolPlanFrom;
                  pricingBook: { entries: { model: {centsPer1kInput, centsPer1kOutput} }, fallback?, currency? } = the
                  run's PricingBook (explicit rates that price reported provider usage);
                  with any `abortSignal` action an AbortSignal is passed as options.signal
     driver       { cancelGraceMs }
     subloops     { ref: LoopDefinition | { definition, packageDigest } | 'SELF' }   offered to the engine as
                  options.resolveSubloop(ref); 'SELF' is the vector's own definition
     executors    { key: [attempt, ...] }   key = nodeId | capabilityId | slotId | category (engine resolution);
                  attempt n of that key uses the n-th entry, the last entry repeats. An attempt is
                  { delayMs?, usage?: {tokensIn, tokensOut, cost, toolCalls}, abortable?: bool,
                    and one of  return: <value> | throw: {message, name?} | hang: true }
                  abortable (default false) ends the attempt with an AbortError as soon as ctx.signal aborts;
                  a non-abortable attempt ignores the signal, as a careless or remote executor would.
     actions      [{ atMs, do } | { onState, do } | { onEvent, count?, do }]   do: cancel | suspend | resume | abortSignal
     settleMs     how long to wait for the run to settle before reporting settled:false (default 2000)
     replay       true: after the run, replay its recording (replayRun) and report it under `replay`

   observation:
     settled, runState, category, sideEffectState, states (eventLog toState order), interventions (kinds),
     stoppedBecause, steps, totalCost, totalTokensIn, totalTokensOut, elapsedMs, rejected (message, when the run
     promise rejected), invocations {key: n}, completed {key: n}, maxConcurrent {key: n}, callsAfterCancel,
     replay { ok, runState, error };
     WP-13 money: detail (terminal reason detail), totalCostMinor, currency, costUnknown (reason | null), usageCost
     (LoopRun.usage.cost), ledgerMeasuredMinor (sum of measuredCostMinor over toLedgerEntries rows) and ledgerAgrees
     (the runner's total equals the ledger's measured sum: checked for every scripted vector by the kind handlers);
     usageOvershoot (LoopRun.usage.overshoot / GraphRunResult.usage.overshoot: how far the run went past a limit),
     usageTokens (the usage meter's tokensIn + tokensOut over every attempt, or null), usageRounds;
     usageTokensUnknown (a usage report was rejected, LOOP-USAGE-INVALID), usageToolCallsUnknown (a tool-call count was
     rejected), hookErrorCodes (codes of GraphRunResult.hookErrors);
     with input.observeLedger, ledger: the rows (model, provider, tier, inputTokens, outputTokens, estCostMinor,
     measuredCostMinor, costSource, status). */

import { LoopRunDriver, GraphRunner, replayRun, toLedgerEntries, toTreeNodes, measuredTotalMinor, PricingBook } from '../../index.js';
import { match as genericMatch } from './match.js';

/** Ledger rows of a run result plus the invariant "runner total = ledger measured sum" (WP-13 acceptance). */
export function ledgerView(result) {
  let n = 0;
  const nodes = toTreeNodes('o', result, { loopRunId: 'run', idGen: () => `n${n++}` });
  const rows = toLedgerEntries(result, nodes, { runId: 'run', timestampMillis: 0 });
  const measured = measuredTotalMinor(rows);
  return { rows, measured, agrees: measured === (result.totalCostMinor ?? 0) };
}
const LEDGER_FIELDS = ['nodeId', 'model', 'provider', 'tier', 'inputTokens', 'outputTokens', 'estCostMinor', 'measuredCostMinor', 'costSource', 'status', 'attempt'];
export const ledgerRows = (rows) => rows.map((r) => Object.fromEntries(LEDGER_FIELDS.map((k) => [k, r[k] ?? null])));

/** The generic matcher plus the WP-13 ledger invariant, for every scripted (budget / scenario / replay) vector. */
export function matchWithLedgerInvariant(expected, actual) {
  const diffs = genericMatch(expected, actual) || [];
  if (actual && actual.ledgerAgrees === false) diffs.push(`ledger invariant: runner totalCostMinor ${actual.totalCostMinor} != ledger measured sum ${actual.ledgerMeasuredMinor}`);
  return diffs.length ? diffs : null;
}

/** The §9 terminal state LoopRunDriver enters for each runner stop kind (run-driver.js classification; a 'failure' stop
 *  carries its own state, 'end' depends on verification and is reported as REACHED_END). */
const RUNNER_STOP_STATE = { budget: 'STOPPED_BUDGET', cap: 'STOPPED_BUDGET', cancelled: 'CANCELLED', policy: 'STOPPED_POLICY', 'dead-end': 'FAILED_SAFE', params: 'FAILED_SAFE', invalid: 'FAILED_SAFE', end: 'REACHED_END' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runScenario(input) {
  const objective = input.objective ?? 'go';
  const counters = { invocations: {}, completed: {}, concurrent: {}, maxConcurrent: {}, callsAfterCancel: 0 };
  let cancelIssued = false;

  const executors = {};
  for (const [key, script] of Object.entries(input.executors || {})) {
    executors[key] = (node, _in, ctx) => {
      const n = counters.invocations[key] = (counters.invocations[key] || 0) + 1;
      if (cancelIssued) counters.callsAfterCancel++;
      counters.concurrent[key] = (counters.concurrent[key] || 0) + 1;
      counters.maxConcurrent[key] = Math.max(counters.maxConcurrent[key] || 0, counters.concurrent[key]);
      const a = script[Math.min(n - 1, script.length - 1)] || {};
      const leave = () => { counters.concurrent[key]--; };
      return new Promise((resolve, reject) => {
        let done = false;
        const settle = (fn) => { if (done) return; done = true; leave(); fn(); };
        if (a.abortable && ctx?.signal) {
          const onAbort = () => { const e = new Error('aborted'); e.name = 'AbortError'; settle(() => reject(e)); };
          if (ctx.signal.aborted) return onAbort();
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        }
        if (a.hang) return;
        setTimeout(() => settle(() => {
          if (a.usage && ctx?.reportUsage) ctx.reportUsage(a.usage);
          counters.completed[key] = (counters.completed[key] || 0) + 1;
          if (a.throw) { const e = new Error(a.throw.message || 'scripted failure'); if (a.throw.name) e.name = a.throw.name; reject(e); }
          else resolve(a.return === undefined ? 'ok' : a.return);
        }), a.delayMs || 0);
      });
    };
  }

  const ac = new AbortController();
  const o = input.options || {};
  const answer = (v) => (v === 'never' ? () => new Promise(() => {}) : v === undefined ? undefined : () => Promise.resolve(v));
  const opts = {
    params: o.params, budget: o.budget, hardCap: o.hardCap,
    resolveBinding: answer(o.resolveBinding), resolveAuthority: answer(o.resolveAuthority),
  };
  if (o.onStepThrows) opts.onStep = () => { throw new Error('scripted onStep failure'); };
  if (o.tiers) opts.tierOf = tierOfFrom(o.tiers);
  if (o.toolPlan) opts.toolPlan = toolPlanFrom(o.toolPlan);
  if (o.pricingBook) opts.pricingBook = bookFrom(o.pricingBook);
  for (const k of Object.keys(opts)) if (opts[k] === undefined) delete opts[k];
  if ((input.actions || []).some((x) => x.do === 'abortSignal')) opts.signal = ac.signal;
  if (input.subloops) opts.resolveSubloop = async (ref) => (input.subloops[ref] === 'SELF' ? input.definition : input.subloops[ref] ?? null);

  if (input.surface === 'runner') return runRunner(input, executors, counters, o, () => { cancelIssued = true; });

  const driver = new LoopRunDriver({ executors, ...(input.driver || {}) });
  const t0 = Date.now();
  const h = driver.start(input.definition, objective, opts);

  const act = (what) => {
    if (what === 'cancel') { cancelIssued = true; h.cancel(); }
    else if (what === 'abortSignal') { cancelIssued = true; ac.abort(); }
    else if (what === 'suspend') h.suspend();
    else if (what === 'resume') h.resume();
  };
  const timers = [];
  for (const a of input.actions || []) {
    if (a.atMs != null) timers.push(setTimeout(() => act(a.do), a.atMs));
    else if (a.onState) { let fired = false; h.on('state', (e) => { if (!fired && e.to === a.onState) { fired = true; setTimeout(() => act(a.do), 0); } }); }
    else if (a.onEvent) { let n = 0; let fired = false; h.on(a.onEvent, () => { if (!fired && ++n >= (a.count || 1)) { fired = true; act(a.do); } }); }
  }

  let outcome; let rejected = null;
  try {
    outcome = await Promise.race([h.promise, sleep(input.settleMs ?? 2000).then(() => null)]);
  } catch (e) { rejected = String(e && e.message || e); outcome = null; }
  const elapsedMs = Date.now() - t0;
  // Let stale attempts finish so completed/maxConcurrent count them, then stop timers.
  await sleep(input.drainMs ?? 150);
  for (const t of timers) clearTimeout(t);

  const run = outcome?.run;
  const result = outcome?.result;
  const obs = {
    settled: !!outcome,
    runState: run ? run.runState : h.state,
    category: run?.terminalReason?.category ?? null,
    sideEffectState: run?.sideEffectState ?? null,
    states: run ? run.eventLog.map((e) => e.toState) : h.events.map((e) => e.toState),
    interventions: run ? run.userInterventions.map((i) => i.kind) : null,
    stoppedBecause: result?.stoppedBecause ?? null,
    steps: result ? result.steps.length : null,
    totalCost: result?.totalCost ?? null,
    totalTokensIn: result?.totalTokensIn ?? null,
    totalTokensOut: result?.totalTokensOut ?? null,
    elapsedMs,
    invocations: counters.invocations, completed: counters.completed, maxConcurrent: counters.maxConcurrent,
    callsAfterCancel: counters.callsAfterCancel,
    detail: run?.terminalReason?.detail ?? null, totalCostMinor: result?.totalCostMinor ?? null, currency: result?.currency ?? null,
    costUnknown: result?.costUnknown ?? null, usageCost: run?.usage?.cost ?? null,
    usageOvershoot: run?.usage?.overshoot ?? null, usageTokens: usageTokens(result?.usage), usageRounds: run?.usage?.rounds ?? null,
    usageTokensUnknown: result ? result.usage?.tokensUnknown != null : null, usageToolCallsUnknown: result ? result.usage?.toolCallsUnknown != null : null, hookErrorCodes: result ? (result.hookErrors || []).map((e) => e.code).filter(Boolean) : null,
  };
  if (result) {
    const lv = ledgerView(result);
    obs.ledgerMeasuredMinor = lv.measured; obs.ledgerAgrees = lv.agrees;
    if (input.observeLedger) obs.ledger = ledgerRows(lv.rows);
  }
  if (rejected != null) obs.rejected = rejected;
  if (input.replay && outcome) {
    try { const r = await replayRun(input.definition, outcome.recording); obs.replay = { ok: true, runState: r.run.runState, error: null }; }
    catch (e) { obs.replay = { ok: false, runState: null, error: e && e.name || 'Error' }; }
  }
  return JSON.parse(JSON.stringify(obs));
}

/** options.toolPlan -> the driver's toolPlan (WP-17b). Input:
 *    { tools: { toolId: { sideEffect, hosts?: [string], hostArg?: argName, invalid?: message } }, confirmation: {toolIds,
 *      hosts} | null }
 *  `hostArg` names an argument holding a URL whose host the tool contacts (after `${param}` substitution); a value
 *  that is not an absolute URL contributes no host. `invalid` makes the tool reject any arguments with that message. */
export function toolPlanFrom(spec) {
  const tools = {};
  for (const [id, t] of Object.entries(spec.tools || {})) {
    tools[id] = {
      sideEffect: t.sideEffect ?? 'NONE',
      hosts: (args) => {
        const out = [...(t.hosts || [])];
        if (t.hostArg && args[t.hostArg] != null) { const m = /^[a-z][a-z0-9+.-]*:\/\/([a-z0-9.-]+)(?=[/?#:]|$)/i.exec(args[t.hostArg]); if (m) out.push(m[1].toLowerCase()); }
        return out;
      },
      validate: () => (t.invalid ? t.invalid : null),
      summarize: (args) => Object.keys(args).sort().map((k) => `${k}=${args[k]}`).join(', '),
    };
  }
  return { registry: tools, confirmation: spec.confirmation ?? null };
}

/** options.pricingBook -> a PricingBook. */
export function bookFrom(b) { return new PricingBook(b.entries || {}, b.fallback || undefined, { currency: b.currency || 'USD' }); }

/** The usage meter's token total over every attempt (null when nothing was counted). */
function usageTokens(u) { return u && (u.tokensIn != null || u.tokensOut != null) ? (u.tokensIn ?? 0) + (u.tokensOut ?? 0) : null; }

/** options.tiers -> tierOf(node), keys resolved like executor keys. */
export function tierOfFrom(tiers) {
  return (node) => {
    for (const k of [node.nodeId, node.implementation?.capabilityId, node.implementation?.slotId, node.implementation?.subloopDefinitionRef, node.category]) {
      if (k && Object.prototype.hasOwnProperty.call(tiers, k)) return tiers[k];
    }
    return null;
  };
}

async function runRunner(input, executors, counters, o, markCancel) {
  const ac = new AbortController();
  const runner = new GraphRunner({ executors, ...(input.driver || {}) });
  const t0 = Date.now();
  const timers = [];
  for (const a of input.actions || []) if (a.atMs != null && (a.do === 'cancel' || a.do === 'abortSignal')) timers.push(setTimeout(() => { markCancel(); ac.abort(); }, a.atMs));
  let res = null; let rejected = null;
  try {
    res = await Promise.race([
      runner.run(input.definition, input.objective ?? 'go', { params: o.params || {}, budget: o.budget || null, hardCap: o.hardCap ?? 24, signal: ac.signal, tierOf: o.tiers ? tierOfFrom(o.tiers) : null, pricingBook: o.pricingBook ? bookFrom(o.pricingBook) : null }),
      sleep(input.settleMs ?? 2000).then(() => null),
    ]);
  } catch (e) { rejected = String(e && e.message || e); }
  const elapsedMs = Date.now() - t0;
  await sleep(input.drainMs ?? 150);
  for (const t of timers) clearTimeout(t);
  const obs = {
    settled: !!res,
    runState: res ? (res.stop.kind === 'failure' ? res.stop.state || 'FAILED_SAFE' : RUNNER_STOP_STATE[res.stop.kind] ?? null) : null,
    stopKind: res?.stop?.kind ?? null, dimension: res?.stop?.dimension ?? null,
    stoppedBecause: res?.stoppedBecause ?? null, steps: res ? res.steps.length : null, totalVisits: res?.totalVisits ?? null,
    elapsedMs, invocations: counters.invocations, completed: counters.completed, maxConcurrent: counters.maxConcurrent,
    callsAfterCancel: counters.callsAfterCancel,
    detail: res?.stop?.detail ?? null, totalCostMinor: res?.totalCostMinor ?? null, totalCost: res?.totalCost ?? null, currency: res?.currency ?? null,
    costUnknown: res?.costUnknown ?? null, usageCost: res?.usage?.cost ?? null,
    usageOvershoot: res?.usage?.overshoot ?? null, usageTokens: usageTokens(res?.usage), usageRounds: res?.usage?.rounds ?? null,
    usageTokensUnknown: res ? res.usage?.tokensUnknown != null : null, usageToolCallsUnknown: res ? res.usage?.toolCallsUnknown != null : null, hookErrorCodes: res ? (res.hookErrors || []).map((e) => e.code).filter(Boolean) : null,
  };
  if (res) {
    const lv = ledgerView(res);
    obs.ledgerMeasuredMinor = lv.measured; obs.ledgerAgrees = lv.agrees;
    if (input.observeLedger) obs.ledger = ledgerRows(lv.rows);
  }
  if (rejected != null) obs.rejected = rejected;
  return JSON.parse(JSON.stringify(obs));
}

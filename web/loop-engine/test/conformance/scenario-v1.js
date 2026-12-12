// The "loop-scenario/1" input format of the `scenario` kind (WP-04: runner and driver safety). kinds/scenario.js
// dispatches here when input.format is "loop-scenario/1": observeScenarioV1 runs inside the corpus runner's worker
// thread and returns a serializable observation; checkScenarioV1 compares it with `expected` by the rules below.
// runScenarioVector(vector, engine) does both in one call.
//
// A vector is { id, kind: 'scenario', status: {js, jvm, forge}, input, expected, notes? }.
//
// input:
//   format      "loop-scenario/1"
//   surface     "driver" (LoopRunDriver.start) | "runner" (GraphRunner.run, no preflight)
//   definition  a LoopDefinition v2
//   objective, params
//   options     { hardCap, budget, visitCap, nodeVisitCap, cancelGraceMs, tiers }  tiers (WP-13): { <executor key>: 'cloud' |
//               'on-device' }, the host's tier binding (tierOf); an on-device node costs zero
//   executors   { <executor key>: [step, ...] }  one step per call, the last step repeats. A step is
//                 { "return": v } | { "throw": {name, message, failureClass?, dimension?} } | { "hang": true }
//               plus optional "delayMs" (before returning/throwing) and "cooperative" (reject with AbortError when
//               ctx.signal aborts; a non-cooperative step ignores the signal).
//   hooks       { onStep|tokenCounter|authorize: "throw", resolveBinding|resolveAuthority: "pending"|"throw"|false }
//   signal      true: the driver gets an external AbortSignal (action "abortSignal" aborts it); "aborted": already aborted
//   decisions   answers ("retry"|"fail") given in order to 'decision' events through handle.decide(); absent = no
//               listener, so the run waits in WAITING_USER until a cancel or the wall-clock budget ends the wait
//   actions     [{ afterMs?, on?: <event type>, to?: <state, for on:"state">, nth?: 1, delayMs?: 0,
//                  do: "cancel"|"suspend"|"resume"|"abortSignal" }]
//   settleWithinMs  the run must settle within this (default 3000) or the vector fails as HUNG
//
// expected (every key optional; only the keys given are checked):
//   runState, category, sideEffectState, detailIncludes, interventions (exact list of kinds), eventStates (exact
//   list of toState), eventMetadata [{toState, metadata subset}], stopKind, dimension, reachedEnd, visits {nodeId: n},
//   calls {key: n}, maxConcurrent {key: n}, callsAfterCancel n, maxElapsedMs n, hookErrors n,
//   attemptOutcomes [..], sameIdempotencyKey true (every attempt of the node in `idempotencyNode` used one key),
//   idempotencyNode, ledgerHas [event type, ...]

const SCRATCH = Symbol('scratch');
import { tierOfFrom, ledgerView } from './scenario-harness.js';

function makeError(spec, engine) {
  const msg = spec.message ?? 'scripted failure';
  let e;
  switch (spec.name) {
    case 'PolicyBoundaryError': e = new engine.PolicyBoundaryError(msg); break;
    case 'SideEffectsPossibleError': e = new engine.SideEffectsPossibleError(msg); break;
    case 'TargetStateUnknownError': e = new engine.TargetStateUnknownError(msg); break;
    case 'NotDispatchedError': e = new engine.NotDispatchedError(msg); break;
    case 'BudgetExhaustedError': e = new engine.BudgetExhaustedError(msg, spec.dimension); break;
    default: e = new Error(msg);
  }
  if (spec.failureClass) e.failureClass = spec.failureClass;
  return e;
}

function abortError() { const e = new Error('aborted'); e.name = 'AbortError'; return e; }

function scriptedExecutors(spec, engine, meter) {
  const out = {};
  for (const [key, steps] of Object.entries(spec || {})) {
    let i = 0;
    meter.calls[key] = 0; meter.maxConcurrent[key] = 0; meter.live[key] = 0;
    out[key] = (node, _input, ctx) => {
      const step = steps[Math.min(i++, steps.length - 1)];
      meter.calls[key]++;
      if (meter.cancelledAt != null) meter.callsAfterCancel++;
      meter.live[key]++; meter.maxConcurrent[key] = Math.max(meter.maxConcurrent[key], meter.live[key]);
      meter.keys.push({ nodeId: node.nodeId, key: ctx.idempotencyKey ?? null });
      const end = () => { meter.live[key]--; };
      return new Promise((resolve, reject) => {
        const finish = () => {
          if (step.hang) return; // never settles on its own
          end();
          if (step.throw) reject(makeError(step.throw, engine)); else resolve(step.return ?? 'ok');
        };
        if (step.cooperative && ctx.signal) {
          const onAbort = () => { end(); reject(abortError()); };
          if (ctx.signal.aborted) return onAbort();
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        }
        if (step.delayMs) setTimeout(finish, step.delayMs); else finish();
      });
    };
  }
  return out;
}

const subset = (actual, exp) => Object.entries(exp).every(([k, v]) => JSON.stringify(actual?.[k]) === JSON.stringify(v));

/** Runs one scenario vector against `engine` (the module namespace of web/loop-engine/index.js). Returns
 *  { ok, problems, observed }. Never throws for a failing expectation. */
export async function runScenarioVector(vector, engine) {
  const obs = await observeScenarioV1(vector.input, engine);
  const problems = checkScenarioV1(vector.expected || {}, obs, vector.input);
  return { ok: problems.length === 0, problems, observed: obs.observed };
}

/** Runs the scenario and returns { format, observed, keys, problems } (problems: HUNG or a rejected run promise). */
export async function observeScenarioV1(inp, engine) {
  const fail = (msg) => ({ format: 'loop-scenario/1', observed: null, keys: [], problems: [msg] });
  if (inp.format !== 'loop-scenario/1') return fail(`unknown scenario format '${inp.format}'`);
  const meter = { calls: {}, maxConcurrent: {}, live: {}, callsAfterCancel: 0, cancelledAt: null, keys: [] };
  const executors = scriptedExecutors(inp.executors, engine, meter);
  const hooks = inp.hooks || {};
  const opt = inp.options || {};
  const thrower = (name) => () => { throw new Error(`${name} hook failure`); };
  const timers = [];
  const t0 = Date.now();
  let observed;
  const hung = Symbol('hung');
  const withTimeout = (p) => Promise.race([p, new Promise((r) => timers.push(setTimeout(() => r(hung), inp.settleWithinMs ?? 3000)))]);

  if (inp.surface === 'runner') {
    const ac = new AbortController();
    const runner = new engine.GraphRunner({ executors, cancelGraceMs: opt.cancelGraceMs, tokenCounter: hooks.tokenCounter === 'throw' ? thrower('tokenCounter') : null });
    const fire = (a) => { if (a.do === 'cancel' || a.do === 'abortSignal') { meter.cancelledAt = Date.now() - t0; ac.abort(); } };
    for (const a of inp.actions || []) if (a.afterMs != null) timers.push(setTimeout(() => fire(a), a.afterMs));
    const res = await withTimeout(runner.run(inp.definition, inp.objective ?? 'go', {
      hardCap: opt.hardCap ?? 24, params: inp.params || {}, budget: opt.budget || null, signal: ac.signal,
      visitCap: opt.visitCap ?? null, nodeVisitCap: opt.nodeVisitCap ?? null, tierOf: opt.tiers ? tierOfFrom(opt.tiers) : null,
      onStep: hooks.onStep === 'throw' ? thrower('onStep') : null, authorize: hooks.authorize === 'throw' ? thrower('authorize') : null,
    }));
    for (const t of timers) clearTimeout(t);
    if (res === hung) return fail(`HUNG: runner did not settle within ${inp.settleWithinMs ?? 3000}ms`);
    observed = {
      stopKind: res.stop.kind, dimension: res.stop.dimension ?? null, reachedEnd: res.reachedEnd, visits: res.visits,
      calls: meter.calls, maxConcurrent: meter.maxConcurrent, callsAfterCancel: meter.callsAfterCancel, elapsedMs: Date.now() - t0,
      hookErrors: res.hookErrors.length, attemptOutcomes: res.attempts.map((a) => a.outcome), detail: res.stoppedBecause,
      ledgerAgrees: ledgerView(res).agrees,
    };
  } else {
    const ext = inp.signal ? new AbortController() : null;
    if (inp.signal === 'aborted') ext.abort();
    const driver = new engine.LoopRunDriver({ executors, cancelGraceMs: opt.cancelGraceMs, tokenCounter: hooks.tokenCounter === 'throw' ? thrower('tokenCounter') : null });
    const seam = (v) => v === 'pending' ? () => new Promise(() => {}) : v === 'throw' ? thrower('seam') : v === false ? () => false : undefined;
    const handle = driver.start(inp.definition, inp.objective ?? 'go', {
      hardCap: opt.hardCap ?? 24, params: inp.params || {}, budget: opt.budget || null, signal: ext?.signal,
      visitCap: opt.visitCap ?? null, nodeVisitCap: opt.nodeVisitCap ?? null, tierOf: opt.tiers ? tierOfFrom(opt.tiers) : null,
      onStep: hooks.onStep === 'throw' ? thrower('onStep') : null, authorize: hooks.authorize === 'throw' ? thrower('authorize') : null,
      resolveBinding: seam(hooks.resolveBinding), resolveAuthority: seam(hooks.resolveAuthority),
    });
    const fire = (a) => {
      if (a.do === 'cancel') { meter.cancelledAt = Date.now() - t0; handle.cancel('scenario action'); }
      else if (a.do === 'abortSignal') { meter.cancelledAt = Date.now() - t0; ext?.abort(); }
      else if (a.do === 'suspend') handle.suspend();
      else if (a.do === 'resume') handle.resume();
    };
    const later = (a) => (a.delayMs ? timers.push(setTimeout(() => fire(a), a.delayMs)) : fire(a));
    for (const a of inp.actions || []) {
      if (a.afterMs != null) timers.push(setTimeout(() => fire(a), a.afterMs));
      else if (a.on) {
        let seen = 0;
        handle.on(a.on, (ev) => { if (a.to && ev.to !== a.to) return; if (++seen === (a.nth ?? 1)) later(a); });
      }
    }
    if (Array.isArray(inp.decisions)) {
      const answers = [...inp.decisions];
      handle.on('decision', () => { const d = answers.shift() ?? 'fail'; queueMicrotask(() => handle.decide(d)); });
    }
    const out = await withTimeout(handle.promise.then((v) => v, (e) => ({ [SCRATCH]: e })));
    for (const t of timers) clearTimeout(t);
    if (out === hung) return fail(`HUNG: run did not settle within ${inp.settleWithinMs ?? 3000}ms (state ${handle.state})`);
    if (out[SCRATCH]) return fail(`run promise rejected: ${out[SCRATCH]?.message}`);
    const { run, result } = out;
    observed = {
      runState: run.runState, category: run.terminalReason?.category ?? null, detail: run.terminalReason?.detail ?? '', sideEffectState: run.sideEffectState,
      interventions: run.userInterventions.map((i) => i.kind), eventStates: run.eventLog.map((e) => e.toState), eventLog: run.eventLog,
      stopKind: result?.stop?.kind ?? null, dimension: result?.stop?.dimension ?? null, reachedEnd: result?.reachedEnd ?? false, visits: result?.visits ?? {},
      calls: meter.calls, maxConcurrent: meter.maxConcurrent, callsAfterCancel: meter.callsAfterCancel, elapsedMs: Date.now() - t0,
      hookErrors: result?.hookErrors?.length ?? 0, attemptOutcomes: run.nodeAttempts.map((a) => a.outcome),
      nodeAttempts: run.nodeAttempts, ledgerTypes: handle.ledger.entries ? handle.ledger.entries.map((e) => e.type) : (handle.ledger.events || []).map((e) => e.type),
      schemaProblems: engine.validateJsonSchema(engine.loopRunSchema, run),
      transitionProblems: engine.checkEventSequence(run.eventLog),
      ledgerAgrees: result ? ledgerView(result).agrees : true,
    };
  }
  return { format: 'loop-scenario/1', observed, keys: meter.keys, problems: [] };
}

/** Compares an observation from observeScenarioV1 with `expected`; returns the list of problems (empty = met). */
export function checkScenarioV1(exp, obs, inp) {
  if (!obs || obs.problems?.length || !obs.observed) return obs?.problems?.length ? [...obs.problems] : ['no observation'];
  const { observed } = obs; const meter = { keys: obs.keys || [] };
  const problems = [];
  const eq = (k) => { if (k in exp && JSON.stringify(observed[k]) !== JSON.stringify(exp[k])) problems.push(`${k}: expected ${JSON.stringify(exp[k])}, got ${JSON.stringify(observed[k])}`); };
  for (const k of ['runState', 'category', 'sideEffectState', 'interventions', 'eventStates', 'stopKind', 'dimension', 'reachedEnd', 'callsAfterCancel', 'hookErrors', 'attemptOutcomes']) eq(k);
  for (const k of ['calls', 'maxConcurrent', 'visits']) if (exp[k] && !subset(observed[k], exp[k])) problems.push(`${k}: expected ${JSON.stringify(exp[k])} ⊆ ${JSON.stringify(observed[k])}`);
  if (exp.detailIncludes && !String(observed.detail).includes(exp.detailIncludes)) problems.push(`detail '${observed.detail}' does not include '${exp.detailIncludes}'`);
  if (exp.maxElapsedMs != null && observed.elapsedMs > exp.maxElapsedMs) problems.push(`elapsed ${observed.elapsedMs}ms > ${exp.maxElapsedMs}ms`);
  for (const m of exp.eventMetadata || []) {
    if (!(observed.eventLog || []).some((e) => e.toState === m.toState && e.metadata && subset(e.metadata, m.metadata))) problems.push(`no event into ${m.toState} with metadata ${JSON.stringify(m.metadata)}`);
  }
  if (exp.sameIdempotencyKey) {
    const ks = meter.keys.filter((k) => k.nodeId === exp.idempotencyNode).map((k) => k.key);
    if (ks.length < 2 || ks.some((k) => !k || k !== ks[0])) problems.push(`idempotency keys for '${exp.idempotencyNode}' differ or are missing: ${JSON.stringify(ks)}`);
    const used = (observed.nodeAttempts || []).filter((a) => a.nodeId === exp.idempotencyNode).map((a) => a.idempotencyKeyUsed);
    if (inp.surface !== 'runner' && (used.length !== ks.length || used.some((k) => k !== ks[0]))) problems.push(`nodeAttempts idempotencyKeyUsed ${JSON.stringify(used)} does not match ${JSON.stringify(ks)}`);
  }
  for (const t of exp.ledgerHas || []) if (!(observed.ledgerTypes || []).includes(t)) problems.push(`ledger has no '${t}' event`);
  // every driver scenario must also produce a schema-valid LoopRun with a legal §9 event sequence
  if (observed.schemaProblems?.length) problems.push(`LoopRun schema: ${JSON.stringify(observed.schemaProblems.slice(0, 3))}`);
  if (observed.transitionProblems?.length) problems.push(`event sequence: ${observed.transitionProblems.join('; ')}`);
  // WP-13: the runner's money total equals the ledger's measured sum in every scenario
  if (observed.ledgerAgrees === false) problems.push('ledger invariant: runner totalCostMinor differs from the ledger measured sum');
  return problems;
}

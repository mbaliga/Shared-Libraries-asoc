/* GraphRunner — executes a LoopDefinition v2 graph. Port of Kotlin GraphRunner (docs: LOOP_ENGINEERING_SPEC_V2.1 §4,
   §5, §17, §18), generalised from "one Generator per task" to the eight node categories executed through
   host-supplied executors:

     executors: { [nodeId | implementation.capabilityId | implementation.slotId | category]: async (node, input, ctx) => output }

   Resolution order per node: nodeId, then implementation ref (capabilityId / slotId / subloopDefinitionRef), then
   category. The engine never calls a model, tool or network itself; hosts do (sovereignty: BYOK stays in the host).

   Like the Kotlin runner it is pure orchestration and returns every stop — cancel, budget, cap, failure — as a normal
   result carrying the steps that completed, never as a thrown error. */

import * as Params from './params.js';
import { makeScope, textOf } from './conditions.js';
import { conditionGatewayPolicy } from './gateway.js';
import { MAX_GRACE_SECONDS } from './validate.js';
import { effectiveLimits, UsageMeter, BUDGET_DIMENSIONS as BUDGET_DIMS, toMajor, stopReasonFor } from './budget.js';
import { resolveCost } from './pricing.js';

/** An executor throws these to steer the terminal state of the run (§9). */
export class PolicyBoundaryError extends Error { constructor(m) { super(m); this.name = 'PolicyBoundaryError'; } }
export class SideEffectsPossibleError extends Error { constructor(m) { super(m); this.name = 'SideEffectsPossibleError'; } }
export class TargetStateUnknownError extends Error { constructor(m) { super(m); this.name = 'TargetStateUnknownError'; } }
export class TimeoutError extends Error { constructor(m) { super(m); this.name = 'TimeoutError'; this.failureClass = 'TIMEOUT'; } }
/** An executor throws this to state positively that nothing was dispatched, so a failure of a side-effecting node
 *  keeps the node's declared failure state instead of defaulting to FAILED_SIDE_EFFECTS_POSSIBLE. */
export class NotDispatchedError extends Error { constructor(m) { super(m); this.name = 'NotDispatchedError'; } }
/** An executor throws this when a budget it enforces itself ran out; `dimension` is one of steps|wall|tokens|cost|toolCalls|rounds. */
export class BudgetExhaustedError extends Error { constructor(m, dimension) { super(m); this.name = 'BudgetExhaustedError'; this.dimension = dimension; } }
/** Replay only (runtime-12): a replayed attempt that failed. `original` is the error the recorded attempt ended with;
 *  `timeout` says the runner's own timer ended it (so onTimeout applies, not the retryable failure classes), and
 *  `settled: false` that it did not settle within its grace window (so it is never retried over). */
export class ReplayedAttemptError extends Error {
  constructor(original, { timeout = false, settled = true } = {}) { super(original?.message ?? 'replayed failure'); this.name = 'ReplayedAttemptError'; this.original = original; this.timeout = !!timeout; this.settled = settled !== false; }
}
/** What a failed attempt ended with, as recorded for replay: name, message, and the fields the runner reads. */
export function errorRecord(e) {
  if (!e) return null;
  const out = { name: String(e.name || 'Error'), message: String(e.message ?? e) };
  if (typeof e.failureClass === 'string') out.failureClass = e.failureClass;
  if (typeof e.code === 'string') out.code = e.code;
  if (typeof e.dimension === 'string') out.dimension = e.dimension;
  return out;
}

/** Side-effect classes whose effects are visible outside the run (the §9 FAILED_SIDE_EFFECTS_POSSIBLE /
 *  TARGET_STATE_UNKNOWN rows apply to these). */
export const EXTERNAL_SIDE_EFFECTS = Object.freeze(['PERSISTENT_LOCAL', 'EXTERNAL_VISIBLE', 'DESTRUCTIVE']);
const EXTERNAL = new Set(EXTERNAL_SIDE_EFFECTS);
const WAITING = new Set(['HUMAN_DECISION', 'WAIT_EVENT_GATE']);
const BUDGET_DIMENSIONS = new Set(BUDGET_DIMS);
/** How many node visits (any node, passthrough included) run between macrotask yields, so timers (cancel, UI) fire. */
export const YIELD_EVERY_HOPS = 64;
const macrotask = () => new Promise((res) => setTimeout(res, 0));
/** Upper bound on timeoutPolicy.graceSeconds (validate reports a larger value as an ERROR; the runner clamps too). */
export { MAX_GRACE_SECONDS };
/** The longest delay setTimeout honours (2^31-1 ms, about 24.8 days); a longer one is clamped to 1 ms by every JS
 *  runtime, so longer delays are split into re-armed chunks. */
export const MAX_TIMER_MS = 2 ** 31 - 1;
/** setTimeout for any delay: chunks of at most MAX_TIMER_MS, re-armed until the real (Date.now) deadline has passed.
 *  A delay that is not a finite number (Infinity, NaN from overflowing arithmetic) never fires. Returns a cancel. */
export function longTimeout(fn, ms) {
  let t = null; let done = false;
  if (!(typeof ms === 'number' && ms < Infinity)) return () => {};
  const deadline = Date.now() + Math.max(0, ms);
  const arm = () => {
    const left = deadline - Date.now();
    if (left <= 0 && t !== null) { done = true; fn(); return; }
    t = setTimeout(arm, Math.min(Math.max(0, left), MAX_TIMER_MS));
  };
  arm();
  return () => { if (!done) clearTimeout(t); done = true; };
}
/** Resolves when `signal` aborts (never, without a signal). */
const onAbort = (signal) => new Promise((res) => { if (!signal) return; if (signal.aborted) res(); else signal.addEventListener('abort', () => res(), { once: true }); });
/** An AbortSignal that aborts when any of `signals` does (AbortSignal.any is not in every supported runtime). */
function anySignal(signals) {
  const ac = new AbortController();
  for (const s of signals) if (s) { if (s.aborted) { ac.abort(s.reason); break; } s.addEventListener('abort', () => ac.abort(s.reason), { once: true }); }
  return ac.signal;
}

/** The failure class of an error, for RetryPolicy.retryableFailureClasses: `failureClass`, else a string `code`,
 *  else 'TIMEOUT' for a timeout, else 'UNCLASSIFIED'. */
export function failureClassOf(e) {
  if (!e) return 'UNCLASSIFIED';
  if (typeof e.failureClass === 'string' && e.failureClass) return e.failureClass;
  if (typeof e.code === 'string' && e.code) return e.code;
  return e instanceof TimeoutError ? 'TIMEOUT' : 'UNCLASSIFIED';
}

export function isAbortError(e) { return !!e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'); }

export function resolveExecutorKey(node, executors) {
  const keys = [node.nodeId, node.implementation?.capabilityId, node.implementation?.slotId, node.implementation?.subloopDefinitionRef, node.category];
  for (const k of keys) if (k && typeof executors[k] === 'function') return k;
  return null;
}

/** Run-state hooks. `decide(request, {signal})` asks a human (via the driver) and resolves to 'retry' | 'fail' |
 *  'cancelled' | 'stopped' ('stopped': `signal` aborted, i.e. the wall-clock budget ran out while waiting); without a
 *  driver there is nobody to ask, so the answer is 'fail'. */
export const defaultControl = { enter() {}, async checkpoint() {}, isCancelled: () => false, async decide() { return 'fail'; } };

/** Limits from the definition's budgets tightened by a per-run override (budget.js; WP-13, owner decision D2). */
export { effectiveLimits };

/** The back edges of the graph: edges into a node on the current path of a depth-first walk from the start node
 *  (edges in definition order). Taking one starts a new round (budgets.rounds). */
export function backEdgesOf(def) {
  const out = new Map();
  for (const e of def.edges || []) { if (!out.has(e.fromNodeId)) out.set(e.fromNodeId, []); out.get(e.fromNodeId).push(e); }
  const back = new Set(); const state = new Map(); // 1 on the path, 2 done
  const stack = [[def.startNodeId, 0]];
  state.set(def.startNodeId, 1);
  while (stack.length) {
    const top = stack[stack.length - 1];
    const es = out.get(top[0]) || [];
    if (top[1] >= es.length) { state.set(top[0], 2); stack.pop(); continue; }
    const e = es[top[1]++];
    const st = state.get(e.toNodeId);
    if (st === 1) back.add(e.edgeId);
    else if (st == null) { state.set(e.toNodeId, 1); stack.push([e.toNodeId, 0]); }
  }
  return back;
}
const backEdges_ = backEdgesOf;

/** Accumulates reportUsage calls of one attempt: counts add up; tier, provider, model and `measured` keep the first
 *  value given (a later contradicting one makes the tier unknown); costs add up when they are the same kind (Money in
 *  one currency, or legacy numbers) and become unreadable otherwise. */
export function mergeUsage(acc, u) {
  const out = acc ? { ...acc } : {};
  const add = (k) => { if (u[k] != null && Number.isFinite(u[k])) out[k] = (out[k] ?? 0) + u[k]; };
  add('tokensIn'); add('tokensOut'); add('toolCalls');
  if (u.tier != null) out.tier = out.tier == null || out.tier === u.tier ? u.tier : 'mixed';
  for (const k of ['provider', 'model', 'pricingKey']) if (u[k] != null && out[k] == null) out[k] = u[k];
  if (u.measured != null) out.measured = out.measured === false ? false : !!u.measured;
  if (u.estimated != null) out.estimated = out.estimated === false ? false : u.estimated;
  if (Array.isArray(u.hosts)) out.hosts = [...new Set([...(out.hosts || []), ...u.hosts.map(String)])];
  if (u.cost != null) {
    const a = out.cost, b = u.cost;
    if (a == null) out.cost = typeof b === 'object' ? { ...b } : b;
    else if (typeof a === 'number' && typeof b === 'number') out.cost = a + b;
    else if (a && b && typeof a === 'object' && typeof b === 'object' && a.currency === b.currency && Number.isSafeInteger(a.amountMinor) && Number.isSafeInteger(b.amountMinor)) out.cost = { amountMinor: a.amountMinor + b.amountMinor, currency: a.currency };
    else out.cost = { unreadable: true };
  }
  return out;
}

function stepOutputText(o) { return typeof o === 'string' ? o : textOf(o); }

export class GraphRunner {
  /**
   * @param {object} cfg
   * @param {Record<string,Function>} cfg.executors
   * @param {object} [cfg.gatewayPolicy]   { choose(ctx) -> {edge,outcome,via}|null }
   * @param {Function} [cfg.tokenCounter]  async (node, input, output) => {inputTokens,outputTokens,estimated}|null
   * @param {Function} [cfg.now]           injectable ms clock (budgets, durations deterministic under test)
   * @param {Function} [cfg.sleep]         async (ms, signal) for retry backoff
   * @param {number}   [cfg.cancelGraceMs] how long to wait for an in-flight executor to settle after cancel; also the
   *                                       default grace for a failed or timed-out attempt (timeoutPolicy.graceSeconds)
   * @param {PricingBook} [cfg.pricingBook] explicit per-model rates that price reported usage (pricing.js)
   * @param {Function} [cfg.tierOf]        (node) => 'cloud' | 'on-device' | null: the tier the host binds the node to,
   *                                       known before dispatch (an on-device node costs zero, reported or not)
   */
  constructor({ executors = {}, gatewayPolicy = conditionGatewayPolicy, tokenCounter = null, now = Date.now, sleep = null, cancelGraceMs = 25, pricingBook = null, tierOf = null } = {}) {
    this.executors = executors; this.gatewayPolicy = gatewayPolicy; this.tokenCounter = tokenCounter; this.now = now;
    this.cancelGraceMs = cancelGraceMs; this.pricingBook = pricingBook; this.tierOf = tierOf;
    this.sleep = sleep || ((ms, signal) => new Promise((res) => {
      if (!ms || ms < 0) return res();
      if (signal?.aborted) return res();
      const cancel = longTimeout(res, ms); signal?.addEventListener('abort', () => { cancel(); res(); }, { once: true });
    }));
  }

  /**
   * Run `def` toward `objective`. Options mirror the Kotlin signature: hardCap (engine safety net, default 24, always
   * applies), params, budget (user intent, checked before dispatching each step), onStep (awaited once per completed
   * step, in order). Extras: signal (AbortSignal), control (run state hooks from LoopRunDriver), emit(type,data),
   * authorize(node, ctx) -> boolean (false = STOPPED_POLICY), visitCap (every node visit, passthrough included;
   * default hardCap*4), nodeVisitCap (visits of any one node; default hardCap*2), idempotencyKeyBase (prefix of the
   * per-visit ctx.idempotencyKey; LoopRunDriver passes the run id).
   *
   * Budgets (§18, WP-13): limits are checked before each dispatch, after each step receipt (the terminal step included)
   * and between retries; the wall clock is a deadline raced against the in-flight attempt, which is aborted. Every
   * attempt's usage is charged whatever its outcome. With a money cap, an unknown or unmeasured cost stops the run
   * (STOPPED_BUDGET, dimension cost, detail "cost unknown ..."). budgets.rounds bounds back-edge traversals. Extras:
   * pricingBook and tierOf (override the constructor's), budgetPool ({ reserve(estimate), charge(usage), remaining() },
   * a shared budget above this run, consulted on every check).
   *
   * Hooks never break the "returns, never throws" contract: a throwing onStep or emit is logged ('hook:error') and the
   * run goes on; a throwing tokenCounter stops FAILED_SAFE; a throwing authorize stops STOPPED_POLICY.
   * @returns {Promise<GraphRunResult>}
   */
  async run(def, objective, { hardCap = 24, params = {}, budget = null, onStep = null, signal = null, control = defaultControl, emit = () => {}, authorize = null, visitCap = null, nodeVisitCap = null, idempotencyKeyBase = 'run', pricingBook = null, tierOf = null, budgetPool = null, replayWall = null } = {}) {
    const now = this.now;
    const runStart = now();
    const elapsed = () => now() - runStart;
    const steps = []; const attempts = []; const verifierResults = {}; const visits = {}; const outputs = {};
    const book = pricingBook || this.pricingBook || null;
    const tierFn = tierOf || this.tierOf || null;
    const limits = effectiveLimits(def, budget);
    if (!limits.currency && book?.currency) limits.currency = book.currency;
    // replay (runtime-12): the wall-clock budget is the recording's, not the live clock: it expires exactly when
    // `replayWall` aborts (where the recorded run stopped), so a replay neither stops early nor runs past that point
    const meter = new UsageMeter(replayWall ? { ...limits, wallMs: null } : limits, { pool: budgetPool, now, runStart, steps: () => steps.length });
    const attemptCharges = [];
    let deprecationWarned = false;
    let backEdges = 0;
    const maxVisits = Number.isFinite(visitCap) ? visitCap : hardCap * 4;
    const maxNodeVisits = Number.isFinite(nodeVisitCap) ? nodeVisitCap : hardCap * 2;
    let hops = 0;
    const ctl = { ...defaultControl, ...control };
    const hookErrors = [];
    let closed = false; // set by finish(): emits and usage reports from attempts still running afterwards are late
    const late = (hook, data) => { try { emit('hook:late', { hook, ...data }); } catch { /* the observer itself is broken */ } };
    // the wall-clock budget also interrupts waits inside an attempt: the grace window, retry backoff and a pending
    // WAITING_USER decision (runtime-10). The timer is a backstop; the injected clock still decides at every hop.
    // longTimeout: a budget past setTimeout's 2^31-1 ms horizon (about 24.8 days) is re-armed, never clamped to 1 ms,
    // and the timer only aborts once the real deadline has passed, so wallExpired() never trusts an early fire.
    const wallAc = new AbortController();
    const wallDeadline = !replayWall && limits.wallMs != null ? Date.now() + Math.max(0, limits.wallMs - elapsed()) : null;
    const wallTimer = wallDeadline != null ? longTimeout(() => wallAc.abort(), wallDeadline - Date.now()) : null;
    if (replayWall) { if (replayWall.aborted) wallAc.abort(); else replayWall.addEventListener('abort', () => wallAc.abort(), { once: true }); }
    const wallExpired = () => (replayWall ? replayWall.aborted : limits.wallMs != null && ((wallAc.signal.aborted && Date.now() >= wallDeadline) || elapsed() >= limits.wallMs));
    const safeEmit = (type, data) => {
      if (closed) { late('emit', { eventType: type }); return; }
      try { emit(type, data); } catch (e) {
        hookErrors.push({ hook: 'emit', eventType: type, message: String(e?.message ?? e) });
        if (type !== 'hook:error') { try { emit('hook:error', { hook: 'emit', eventType: type, message: String(e?.message ?? e) }); } catch { /* the observer itself is broken */ } }
      }
    };

    const finish = (stop, extra = {}) => {
      // RunProgress v1 (WP-16): the runner's last event, whatever ended the run
      safeEmit('run:finished', { stoppedBecause: stop.reason, reachedEnd: stop.kind === 'end', stopKind: stop.kind, stepCount: steps.length, elapsedMs: elapsed() });
      closed = true; if (wallTimer) wallTimer();
      const ins = steps.map((s) => s.tokensIn).filter((x) => x != null);
      const outs = steps.map((s) => s.tokensOut).filter((x) => x != null);
      return {
        steps, stoppedBecause: stop.reason, reachedEnd: stop.kind === 'end', stop,
        totalTokensIn: ins.length ? ins.reduce((a, b) => a + b, 0) : null,
        totalTokensOut: outs.length ? outs.reduce((a, b) => a + b, 0) : null,
        // totalCost: known spend in major units (legacy field, display only); totalCostMinor + currency are authoritative
        totalCost: limits.currency ? toMajor(meter.costMinor, limits.currency) : meter.costMinor,
        totalCostMinor: meter.costMinor, currency: limits.currency ?? null, costUnknown: meter.unknownCost,
        usage: meter.summary(), attemptCharges: attemptCharges.slice(),
        toolCalls: meter.toolCalls, elapsedMs: elapsed(),
        get finalOutput() { return steps.length ? steps[steps.length - 1].output : ''; },
        attempts, verifierResults, outputs, limits, visits: { ...visits }, totalVisits: hops, hookErrors, ...extra,
      };
    };

    safeEmit('run:started', { objective, nodeCount: (def?.nodes || []).length, hardCap });
    const missing = Params.missing(def, objective, params);
    if (missing.length) return finish({ kind: 'params', reason: `missing params: ${missing.join(', ')}` });
    const resolvedObjective = Params.substitute(objective, params);

    const byId = new Map((def.nodes || []).map((n) => [n.nodeId, n]));
    let current = byId.get(def.startNodeId);
    if (!current) return finish({ kind: 'invalid', reason: 'no start event' });
    const terminals = new Set(def.terminalNodeIds || []);
    const backEdgeIds = backEdges_(def);

    let transcript = 'Objective:\n' + resolvedObjective + '\n';
    let lastOutput = '';
    let lastRole = null;
    let viaEdgeId = null; // the edge the walk crossed to reach `current` (RunProgress node_entered)
    const cancelled = () => !!(signal && signal.aborted) || ctl.isCancelled();

    const declaredTier = (node) => { if (!tierFn) return null; try { return tierFn(node) ?? null; } catch { return null; } };
    // which dimensions a node spends, for the "0 means none permitted" rule before dispatch: a model node spends tokens
    // and (unless the host binds it on-device) money; a typed tool spends a tool call
    const blocksOf = (node) => ({
      tokens: node.category === 'MODEL_INFERENCE',
      cost: node.category === 'MODEL_INFERENCE' && declaredTier(node) !== 'on-device',
      toolCalls: node.category === 'TYPED_TOOL',
    });
    const budgetStopOf = (x, nodeId) => ({ kind: 'budget', reason: stopReasonFor(x.dimension), dimension: x.dimension, ...(nodeId ? { nodeId } : {}), ...(x.detail ? { detail: x.detail } : {}), ...(x.costUnknown ? { costUnknown: true } : {}), ...(x.pool ? { pool: true } : {}) });
    const snapshot = () => ({ steps: steps.length, tokens: meter.tokens, cost: limits.currency ? toMajor(meter.costMinor, limits.currency) : meter.costMinor, costMinor: meter.costMinor, costKnown: meter.unknownCost == null, toolCalls: meter.toolCalls, rounds: meter.rounds, elapsedMs: elapsed(), limits });

    /** Charges one attempt's reported usage (whatever its outcome) to the run, once; later reports are charged as they come. */
    const chargeAttempt = (node, buf, rec, extraTokens = null, late = false) => {
      const u = buf.u ? { ...buf.u } : (extraTokens ? {} : null);
      if (extraTokens) { u.tokensIn = extraTokens.tokensIn; u.tokensOut = extraTokens.tokensOut; if (u.measured == null && extraTokens.estimated != null) u.measured = !extraTokens.estimated; }
      const r = resolveCost({ u, category: node.category, declaredTier: declaredTier(node), book, currency: limits.currency });
      if (r.deprecated && !deprecationWarned) {
        deprecationWarned = true;
        safeEmit('usage:deprecated', { nodeId: node.nodeId, message: 'reportUsage({cost: number}) is read as major units of the budget currency; report { cost: { amountMinor, currency } } (owner decision D2)' });
      }
      const dispatched = rec ? rec.dispatched !== false : true;
      const charge = {
        nodeId: node.nodeId, attemptNumber: rec?.attemptNumber ?? null, category: node.category,
        tokensIn: u?.tokensIn ?? null, tokensOut: u?.tokensOut ?? null,
        toolCalls: u?.toolCalls ?? (node.category === 'TYPED_TOOL' && dispatched && !late ? 1 : 0),
        tier: r.tier, provider: u?.provider ?? null, model: u?.model ?? node.config?.model ?? null, hosts: Array.isArray(u?.hosts) ? [...u.hosts] : [],
        cost: r.cost, outcome: rec?.outcome ?? null, stepIndex: null, ...(late ? { late: true } : {}),
      };
      if (!late) meter.attempts++;
      meter.charge(charge);
      attemptCharges.push(charge);
      buf.charge = charge; buf.charged = true;
      if (rec && !late) rec.charge = charge;
      return charge;
    };

    while (current) {
      await ctl.checkpoint();
      if (cancelled()) return finish({ kind: 'cancelled', reason: 'cancelled' });
      const node = current;

      // liveness (runtime-01): every visit counts, passthrough included, and the loop yields to the event loop
      hops++;
      if (hops % YIELD_EVERY_HOPS === 0) {
        await macrotask();
        if (cancelled()) return finish({ kind: 'cancelled', reason: 'cancelled' });
      }
      if (hops > maxVisits) return finish({ kind: 'cap', reason: `hit visit cap (${maxVisits} node visits)`, dimension: 'visits', nodeId: node.nodeId });
      safeEmit('node:entered', { nodeId: node.nodeId, category: node.category, viaEdgeId, start: node.nodeId === def.startNodeId, terminal: terminals.has(node.nodeId) });
      // wall clock is checked on every hop (a passthrough cycle cannot outrun it); arriving at a terminal is not a new step
      if (!terminals.has(node.nodeId) && (replayWall ? replayWall.aborted : limits.wallMs != null && elapsed() >= limits.wallMs)) return finish({ kind: 'budget', reason: 'budget:wall', dimension: 'wall' });

      if (node.config?.passthrough) {
        visits[node.nodeId] = (visits[node.nodeId] || 0) + 1;
        if (visits[node.nodeId] > maxNodeVisits) return finish({ kind: 'cap', reason: `hit per-node visit cap (${maxNodeVisits}) at '${node.nodeId}'`, dimension: 'visits', nodeId: node.nodeId });
        safeEmit('node:passed', { nodeId: node.nodeId, round: visits[node.nodeId] });
      } else {
        if (steps.length >= hardCap) return finish({ kind: 'cap', reason: `hit step cap (${hardCap})`, dimension: 'steps' });
        const pre = meter.exhausted('pre', blocksOf(node)) || meter.reserve({ nodeId: node.nodeId, category: node.category, tier: declaredTier(node), remaining: meter.remaining() });
        if (pre) return finish(budgetStopOf(pre));
        const key = resolveExecutorKey(node, this.executors);
        if (!key) return finish({ kind: 'failure', reason: `no executor for node '${node.nodeId}'`, nodeId: node.nodeId, state: 'FAILED_SAFE', message: 'no executor bound' });

        visits[node.nodeId] = (visits[node.nodeId] || 0) + 1;
        if (visits[node.nodeId] > maxNodeVisits) return finish({ kind: 'cap', reason: `hit per-node visit cap (${maxNodeVisits}) at '${node.nodeId}'`, dimension: 'visits', nodeId: node.nodeId });
        const role = node.config?.role || node.config?.name || node.nodeId;
        const system = Params.substitute(node.config?.systemPrompt ?? node.explanation ?? '', params);
        const user = transcript + `\nProduce your contribution as ${role}.`;
        const input = {
          objective: resolvedObjective, params, role, system, user, transcript, last: lastOutput, lastRole,
          outputs: { ...outputs }, round: visits[node.nodeId], stepIndex: steps.length,
        };

        if (authorize) {
          let ok;
          try { ok = await authorize(node, { steps, usage: snapshot() }); } catch (e) {
            return finish({ kind: 'policy', reason: `policy: authorize failed at '${node.nodeId}': ${e?.message ?? e}`, nodeId: node.nodeId, hook: 'authorize' });
          }
          if (!ok) return finish({ kind: 'policy', reason: `policy: node '${node.nodeId}' not authorised`, nodeId: node.nodeId });
        }

        safeEmit('node:started', { nodeId: node.nodeId, category: node.category, stepIndex: steps.length, round: visits[node.nodeId], role, model: node.config?.model ?? null });
        const waiting = WAITING.has(node.category);
        if (waiting) ctl.enter('WAITING_USER', `Waiting for ${node.category === 'HUMAN_DECISION' ? 'a decision' : 'an event'} at '${node.nodeId}'.`, node.nodeId);

        // usage is reported per attempt (ctx.reportUsage is bound to the attempt by #attempt) and charged when the attempt
        // ends, whatever its outcome (runtime-06); a report after that is charged as it arrives
        const report = (buf, rec) => (u = {}) => {
          if (closed) { late('reportUsage', { nodeId: node.nodeId }); return; }
          if (!u || typeof u !== 'object') return;
          if (buf.charged) { chargeAttempt(node, { u: mergeUsage(null, u) }, rec, null, true); return; }
          buf.u = mergeUsage(buf.u, u);
        };
        const ctx = {
          signal, params, objective: resolvedObjective, node, round: visits[node.nodeId], role, now, emit: safeEmit,
          idempotencyKey: node.idempotencyMode === 'IDEMPOTENT_WITH_KEY' ? `${idempotencyKeyBase}:${node.nodeId}:${visits[node.nodeId]}` : null,
          get usage() { return snapshot(); }, get remaining() { return meter.remaining(); }, outputs,
          reportUsage: () => {},
          // streamed output (RunProgress step_delta, WP-16): a chunk of this step's text as it is produced; the full
          // output still arrives as the executor's return value
          delta: (text) => { if (text == null || text === '') return; safeEmit('step:delta', { nodeId: node.nodeId, stepIndex: input.stepIndex, text: String(text) }); },
        };
        const charging = {
          report,
          charge: (buf, rec) => chargeAttempt(node, buf, rec),
          // between retries: a dispatch needs room in every dimension (and a known cost under a money cap)
          recheck: () => meter.exhausted('pre', blocksOf(node)) || meter.reserve({ nodeId: node.nodeId, category: node.category, tier: declaredTier(node), remaining: meter.remaining(), retry: true }),
        };

        const run = await this.#attempt(node, key, input, ctx, attempts, now, signal, ctl, cancelled, wallAc.signal, wallExpired, charging);
        if (waiting && !run.cancelled) {
          // HUMAN_DECISION_SUPPLIED only when the human/event node actually produced a result (runtime-14)
          const outcome = run.error || run.wall ? (run.timedOut ? 'TIMED_OUT' : run.wall ? 'NOT_SUPPLIED' : 'DISMISSED') : 'SUPPLIED';
          ctl.enter('RUNNING', outcome !== 'SUPPLIED' ? `Node '${node.nodeId}' ended without a decision (${outcome.toLowerCase()}); resuming to stop.` : `Node '${node.nodeId}' resolved; resuming.`, node.nodeId, { humanDecision: outcome, category: node.category });
          if (run.error) safeEmit(outcome === 'TIMED_OUT' ? 'human:timedOut' : 'human:dismissed', { nodeId: node.nodeId, message: run.error.message });
          else if (run.wall && run.timedOut) safeEmit('human:timedOut', { nodeId: node.nodeId, message: run.message });
        }
        if (run.wall) return finish({ kind: 'budget', reason: 'budget:wall', dimension: 'wall', nodeId: node.nodeId, inFlight: { nodeId: node.nodeId, sideEffectClass: node.sideEffectClass, settled: run.settled !== false } });
        if (run.budget) return finish(budgetStopOf(run.budget, node.nodeId));
        if (run.cancelled) return finish({ kind: 'cancelled', reason: 'cancelled', inFlight: { nodeId: node.nodeId, sideEffectClass: node.sideEffectClass, settled: run.settled } });
        if (run.error) {
          const e = run.error;
          const state = failureState(def, node, e, run);
          const kind = state === 'STOPPED_POLICY' ? 'policy' : 'failure';
          const dimension = state === 'STOPPED_BUDGET' && BUDGET_DIMENSIONS.has(e?.dimension) ? e.dimension : undefined;
          safeEmit('node:failed', { nodeId: node.nodeId, stepIndex: input.stepIndex, message: e.message, state });
          return finish({ kind, reason: `node failed: ${node.nodeId}: ${e.message}`, nodeId: node.nodeId, state, message: e.message, dimension, dispatched: !run.notDispatched, settled: run.settled !== false });
        }

        const output = typeof run.output === 'string' ? run.output.trim() : run.output;
        const su = run.buf.u || {};
        let tIn = su.tokensIn ?? null, tOut = su.tokensOut ?? null, est = su.estimated ?? (su.measured != null ? !su.measured : null);
        let counted = null;
        if (this.tokenCounter && tIn == null && tOut == null) {
          let tk;
          try { tk = await this.tokenCounter(node, input, output); } catch (e) {
            chargeAttempt(node, run.buf, run.rec); // the attempt ran: its spend counts even though the run stops
            return finish({ kind: 'failure', reason: `token counter failed at '${node.nodeId}': ${e?.message ?? e}`, nodeId: node.nodeId, state: 'FAILED_SAFE', message: String(e?.message ?? e), hook: 'tokenCounter' });
          }
          if (tk) { tIn = tk.inputTokens; tOut = tk.outputTokens; est = tk.estimated; counted = { tokensIn: tIn, tokensOut: tOut, estimated: tk.estimated }; }
        }
        const charge = chargeAttempt(node, run.buf, run.rec, counted);
        charge.stepIndex = steps.length;
        const c = charge.cost;

        const step = {
          index: steps.length, nodeId: node.nodeId, role, category: node.category, model: su.model ?? node.config?.model ?? null, output,
          tokensIn: tIn, tokensOut: tOut,
          // cost: legacy major-unit number of measured spend (null when none); costMinor/currency/costState are authoritative
          cost: c.state === 'priced' && c.minor > 0 ? (limits.currency ? toMajor(c.minor, limits.currency) : c.minor) : null,
          costMinor: c.state === 'priced' ? c.minor : c.state === 'free' ? 0 : null, currency: limits.currency ?? null,
          costState: c.state, costSource: c.source ?? null, costReason: c.reason ?? null,
          tier: charge.tier, provider: charge.provider,
          toolCalls: su.toolCalls ?? (node.category === 'TYPED_TOOL' ? 1 : null),
          ...(node.category === 'TYPED_TOOL' ? { toolId: node.implementation?.capabilityId ?? node.implementation?.slotId ?? node.nodeId, hosts: charge.hosts } : {}),
          durationMs: run.durationMs, estimated: est ?? true, round: visits[node.nodeId], attempt: run.attempt,
        };
        steps.push(step);
        outputs[node.nodeId] = output;
        if (node.category === 'VERIFIER') {
          const passed = output === true || (output && typeof output === 'object' && (output.passed === true || output.ok === true));
          verifierResults[node.nodeId] = { passed: !!passed, stepIndex: step.index, output };
          safeEmit('verifier', { nodeId: node.nodeId, passed: !!passed });
        }
        safeEmit('node:finished', { step });
        safeEmit('budget', snapshot());
        if (onStep) {
          try { await onStep(step); } catch (e) {
            hookErrors.push({ hook: 'onStep', nodeId: node.nodeId, message: String(e?.message ?? e) });
            safeEmit('hook:error', { hook: 'onStep', nodeId: node.nodeId, message: String(e?.message ?? e) });
          }
        }
        transcript += `\n${role}:\n${stepOutputText(output)}\n`;
        lastOutput = output; lastRole = role;
        // §18: limits are checked again after the step receipt, so an overrunning step (the terminal one included)
        // stops the run instead of ending it as a success (runtime-04, analytics-03)
        const post = meter.exhausted('post');
        if (post) return finish(budgetStopOf(post, node.nodeId));
      }

      if (terminals.has(node.nodeId)) return finish({ kind: 'end', reason: 'reached end', terminalNodeId: node.nodeId });

      const outgoing = (def.edges || []).filter((e) => e.fromNodeId === node.nodeId);
      const gwId = outgoing.find((e) => e.gatewayId)?.gatewayId;
      const gateway = gwId ? (def.gateways || []).find((g) => g.gatewayId === gwId) || null : null;
      let picked;
      try {
        picked = this.gatewayPolicy.choose({ node, gateway, output: lastOutput, outgoing, scope: makeScope({ output: lastOutput, params, round: visits[node.nodeId] || 0, usage: snapshot() }) });
      } catch (e) {
        return finish({ kind: 'failure', reason: `gateway error at '${node.nodeId}': ${e.message}`, nodeId: node.nodeId, state: 'FAILED_SAFE', message: e.message });
      }
      if (!picked) {
        const reason = gateway ? `gateway gap: no outcome matched at '${gateway.gatewayId}'` : outgoing.length ? `ambiguous outgoing edges at '${node.nodeId}'` : 'no outgoing edge';
        return finish({ kind: 'dead-end', reason, nodeId: node.nodeId, gap: !!gateway });
      }
      if (gateway || outgoing.length > 1) {
        safeEmit('gateway', {
          nodeId: node.nodeId, gatewayId: gateway?.gatewayId ?? null, edgeId: picked.edge.edgeId, label: picked.outcome?.label ?? picked.edge.label ?? null,
          via: picked.via, alternatives: outgoing.filter((e) => e.edgeId !== picked.edge.edgeId).map((e) => e.edgeId), toNodeId: picked.edge.toNodeId,
        });
      }
      // budgets.rounds (owner decision D2 amendment, consumers-15): a traversal back to an already visited node starts a
      // new round; the round that would exceed the bound never starts
      if (backEdgeIds.has(picked.edge.edgeId)) {
        if (limits.rounds != null && meter.rounds + 1 > limits.rounds) return finish({ kind: 'budget', reason: stopReasonFor('rounds'), dimension: 'rounds', nodeId: node.nodeId, edgeId: picked.edge.edgeId });
        backEdges++; meter.rounds = 1 + backEdges;
      }
      safeEmit('edge', { edgeId: picked.edge.edgeId, fromNodeId: node.nodeId, toNodeId: picked.edge.toNodeId });
      viaEdgeId = picked.edge.edgeId;
      current = byId.get(picked.edge.toNodeId);
      if (!current) return finish({ kind: 'dead-end', reason: `edge '${picked.edge.edgeId}' points at unknown node`, nodeId: node.nodeId });
    }
    return finish({ kind: 'dead-end', reason: 'no outgoing edge' });
  }

  /** Runs one node with timeout, retries and cancellation (runtime-02/03/10/14).
   *  - Each attempt gets its own AbortController linked to the run signal (ctx.signal), aborted on timeout.
   *  - A failed or timed-out attempt is given `graceSeconds` (node.timeoutPolicy.graceSeconds, else cancelGraceMs) to
   *    settle. A side-effecting attempt that does not settle is never retried over: an EXTERNAL node then ends
   *    TARGET_STATE_UNKNOWN, any other side-effecting node fails with its declared state.
   *  - Retries are gated on retryableFailureClasses (empty = every class) and idempotencyMode: PURE retries freely,
   *    IDEMPOTENT_WITH_KEY retries with the same ctx.idempotencyKey, NOT_IDEMPOTENT asks the user (control.decide).
   *  - onTimeout ESCALATE_TO_USER asks the user (retry / fail) instead of failing.
   *  - Cancellation is checked before every dispatch and after every backoff sleep.
   *  - The wall-clock budget is a deadline raced against the attempt: when it passes, the attempt is aborted (given the
   *    cancel grace to settle) and the run stops budget:wall, so a pending HUMAN_DECISION is bounded too (R16).
   *  - Every attempt's usage is charged when it ends, whatever its outcome (charging.charge); the budget is checked
   *    again before a retry is dispatched (charging.recheck), so failed retries cannot spend past a cap (runtime-06). */
  async #attempt(node, key, input, ctx, attempts, now, signal, control, cancelled, wallSignal = null, wallExpired = () => false, charging = null) {
    const exec = this.executors[key];
    const maxRetries = node.retryPolicy?.maxRetries ?? 0;
    const timeoutS = node.timeoutPolicy?.timeoutSeconds;
    const onTimeout = node.timeoutPolicy?.onTimeout || 'FAIL_SAFE';
    const graceS = node.timeoutPolicy?.graceSeconds;
    const graceMs = Number.isFinite(graceS) && graceS >= 0 ? Math.min(graceS, MAX_GRACE_SECONDS) * 1000 : this.cancelGraceMs;
    // a cancel or the wall-clock budget ends every wait below (grace window, backoff, decision)
    const stopSignal = anySignal([signal, wallSignal]);
    const base = (node.retryPolicy?.baseDelaySeconds ?? 0) * 1000;
    const retryClasses = Array.isArray(node.retryPolicy?.retryableFailureClasses) ? node.retryPolicy.retryableFailureClasses : [];
    const idem = node.idempotencyMode || 'PURE';
    const sideEffecting = !!node.sideEffectClass && node.sideEffectClass !== 'NONE';
    const external = EXTERNAL.has(node.sideEffectClass);
    let lastError = null;
    let retriesUsed = 0;
    let lastTimedOut = false;
    for (let n = 0; ; n++) {
      if (cancelled()) return { cancelled: true, settled: true };
      const rec = {
        nodeId: node.nodeId, attemptNumber: attempts.filter((a) => a.nodeId === node.nodeId).length + 1, startedAtMs: now(), nodeCategory: node.category,
        outcome: null, endedAtMs: null, idempotencyKeyUsed: ctx.idempotencyKey ?? null, sideEffectClass: node.sideEffectClass ?? null,
        dispatched: true, settled: true,
      };
      attempts.push(rec);
      const buf = { u: null, charged: false };
      const charge = () => { if (charging && !buf.charged) charging.charge(buf, rec); };
      const started = now();
      const attemptAc = new AbortController();
      const linkAbort = () => attemptAc.abort(signal?.reason);
      if (signal) { if (signal.aborted) linkAbort(); else signal.addEventListener('abort', linkAbort, { once: true }); }
      let cancelTimer = () => {}; let settled = false;
      const reportUsage = charging ? charging.report(buf, rec) : ctx.reportUsage;
      const p = Promise.resolve().then(() => exec(node, input, { ...ctx, signal: attemptAc.signal, attempt: n + 1, reportUsage })).finally(() => { settled = true; });
      p.catch(() => {});
      const racers = [p.then((v) => ({ v }), (e) => ({ e }))];
      if (timeoutS > 0) racers.push(new Promise((res) => { cancelTimer = longTimeout(() => res({ e: new TimeoutError(`node '${node.nodeId}' timed out after ${timeoutS}s`), timeout: true }), timeoutS * 1000); }));
      let abortListener; let wallListener;
      if (signal) racers.push(new Promise((res) => {
        abortListener = () => res({ aborted: true });
        if (signal.aborted) abortListener(); else signal.addEventListener('abort', abortListener, { once: true });
      }));
      if (wallSignal) racers.push(new Promise((res) => {
        wallListener = () => res({ wall: true });
        if (wallSignal.aborted) wallListener(); else wallSignal.addEventListener('abort', wallListener, { once: true });
      }));
      let r = await Promise.race(racers);
      // replay (runtime-12): a recorded failure is re-raised as it ended live (timeout, unsettled)
      let replayUnsettled = false;
      if (r.e instanceof ReplayedAttemptError) { replayUnsettled = !r.e.settled; r = { e: r.e.original, timeout: r.e.timeout }; }
      cancelTimer();
      if (signal && abortListener) signal.removeEventListener('abort', abortListener);
      if (wallSignal && wallListener) wallSignal.removeEventListener('abort', wallListener);
      // runtime-10: the grace window yields to a cancel and to the wall-clock budget
      const waitSettle = async () => { if (!settled) await Promise.race([p.catch(() => {}), this.sleep(graceMs, stopSignal), onAbort(stopSignal)]); };
      if (r.aborted || (r.e && isAbortError(r.e) && cancelled())) {
        // cooperative executors settle within the grace window; non-cooperative ones are reported as unsettled
        if (!settled) await Promise.race([p.catch(() => {}), this.sleep(this.cancelGraceMs)]);
        if (signal) signal.removeEventListener('abort', linkAbort);
        rec.outcome = 'FAILED'; rec.endedAtMs = now(); rec.settled = settled; rec.endedBy = 'cancel';
        charge();
        return { cancelled: true, settled };
      }
      if (r.wall && !r.e) {
        // R16: the wall-clock deadline passed with the attempt in flight: abort it and stop budget:wall
        attemptAc.abort(new Error('wall-clock budget exhausted'));
        if (!settled) await Promise.race([p.catch(() => {}), this.sleep(this.cancelGraceMs)]);
        if (signal) signal.removeEventListener('abort', linkAbort);
        rec.outcome = 'FAILED'; rec.endedAtMs = now(); rec.settled = settled; rec.endedBy = 'wall';
        charge();
        return { wall: true, timedOut: false, settled, message: `wall-clock budget ran out while '${node.nodeId}' was in flight` };
      }
      if (!r.e) {
        if (signal) signal.removeEventListener('abort', linkAbort);
        rec.outcome = 'SUCCEEDED'; rec.endedAtMs = now();
        // charged by the caller after its token counter has run (the counts belong to this attempt)
        return { output: r.v, durationMs: now() - started, attempt: n + 1, buf, rec };
      }

      // failed or timed out: stop the attempt and give it the grace window to settle
      lastError = r.e; lastTimedOut = !!r.timeout;
      if (r.timeout) attemptAc.abort(r.e);
      await waitSettle();
      if (replayUnsettled) settled = false;
      if (signal) signal.removeEventListener('abort', linkAbort);
      // the error the attempt itself raised (a TargetStateUnknownError the runner derives from it is derived again on replay)
      rec.endedAtMs = now(); rec.error = errorRecord(r.e);
      rec.settled = settled; rec.dispatched = !(lastError instanceof NotDispatchedError);
      rec.outcome = r.timeout ? 'TIMED_OUT' : 'FAILED';
      charge();
      const fail = (outcome, extra = {}) => { rec.outcome = outcome; if (rec.charge) rec.charge.outcome = outcome; return { error: lastError, timedOut: lastTimedOut, settled, notDispatched: lastError instanceof NotDispatchedError, ...extra }; };
      if (cancelled()) { rec.outcome = 'FAILED'; return { cancelled: true, settled }; }
      if (!settled && sideEffecting) {
        // never dispatch again over an attempt that may still be writing (runtime-02)
        if (external) {
          lastError = new TargetStateUnknownError(`node '${node.nodeId}' ${r.timeout ? 'timed out' : 'failed'} and its ${node.sideEffectClass} attempt did not stop within ${graceMs}ms: ${r.e.message}`);
        }
        return fail(r.timeout ? 'TIMED_OUT' : 'FAILED', { settled: false });
      }
      if (r.e instanceof PolicyBoundaryError || r.e instanceof TargetStateUnknownError || r.e instanceof SideEffectsPossibleError || r.e instanceof BudgetExhaustedError) {
        return fail(r.timeout ? 'TIMED_OUT' : 'FAILED');
      }
      const wallStop = () => { rec.outcome = rec.outcome || (r.timeout ? 'TIMED_OUT' : 'FAILED'); return { wall: true, timedOut: lastTimedOut, settled, message: r.e.message }; };
      if (wallExpired()) return wallStop();

      // A decision waits in WAITING_USER until it is answered, the run is cancelled or the wall-clock budget runs out
      // (owner decision, wave 1: a host may attach its decision listener later, so there is no automatic 'fail').
      const ask = async (kind) => {
        // control.decide honours `signal` itself (it must leave WAITING_USER before the run stops), so it is not raced here
        let d;
        try { d = await control.decide({ kind, nodeId: node.nodeId, attempt: n + 1, message: r.e.message, options: ['retry', 'fail'] }, { signal: wallSignal }); } catch { d = 'fail'; }
        if (d === 'cancelled' || cancelled()) { rec.outcome = r.timeout ? 'TIMED_OUT' : 'FAILED'; return { cancelled: true, settled: true }; }
        if (d === 'stopped' || wallExpired()) return wallStop();
        return { retry: d === 'retry' };
      };
      let retry = false;
      if (r.timeout && onTimeout === 'ESCALATE_TO_USER') {
        // runtime-14: a timeout escalates to the user (WAITING_USER) with a retry / fail decision
        const a = await ask('TIMEOUT_ESCALATION');
        if (!('retry' in a)) return a;
        retry = a.retry;
      } else {
        // runtime-03 R13: failure-class gating comes first; a class outside retryableFailureClasses is never retried,
        // so it never asks the user either
        const classOk = r.timeout ? onTimeout === 'RETRY' : (retryClasses.length === 0 || retryClasses.includes(failureClassOf(r.e)));
        if (classOk && retriesUsed < maxRetries) {
          if (idem === 'NOT_IDEMPOTENT' && !(r.e instanceof NotDispatchedError)) {
            // retrying a non-idempotent dispatch needs explicit user confirmation
            const a = await ask('RETRY_NOT_IDEMPOTENT');
            if (!('retry' in a)) return a;
            retry = a.retry;
          } else retry = true;
        }
      }
      if (!retry) return fail(r.timeout ? 'TIMED_OUT' : 'FAILED');
      rec.outcome = r.timeout ? 'TIMED_OUT' : 'RETRIED';
      if (rec.charge) rec.charge.outcome = rec.outcome;
      // runtime-06: the failed attempt's spend is charged; a retry is a new dispatch and needs room in the budget
      const exhausted = charging ? charging.recheck() : null;
      if (exhausted) return { budget: exhausted, settled: true };
      retriesUsed++;
      const delay = node.retryPolicy?.backoff === 'EXPONENTIAL' ? base * 2 ** (retriesUsed - 1) : node.retryPolicy?.backoff === 'FIXED' ? base : 0;
      ctx.emit('node:retry', { nodeId: node.nodeId, stepIndex: input.stepIndex, attempt: n + 1, delayMs: delay, message: r.e.message, idempotencyKey: ctx.idempotencyKey ?? null });
      await Promise.race([this.sleep(delay, stopSignal), onAbort(stopSignal)]);
      if (cancelled()) return { cancelled: true, settled: true }; // runtime-10: no dispatch after a cancel during backoff
      if (wallExpired()) return { wall: true, timedOut: false, settled: true, message: r.e.message };
    }
  }
}

/** The terminal state a node failure maps to (§9): explicit executor signals first, then the definition's mapping;
 *  a failure of an EXTERNAL node after dispatch is never reported as FAILED_SAFE (runtime-03). */
function failureState(def, node, e, run) {
  if (e instanceof PolicyBoundaryError) return 'STOPPED_POLICY';
  if (e instanceof TargetStateUnknownError) return 'TARGET_STATE_UNKNOWN';
  if (e instanceof SideEffectsPossibleError) return 'FAILED_SIDE_EFFECTS_POSSIBLE';
  if (e instanceof BudgetExhaustedError) return 'STOPPED_BUDGET';
  const mapped = def.terminalStateMapping?.nodeFailureEscalations?.find((x) => x.nodeId === node.nodeId)?.onFailure || node.onFailureTerminalState || 'FAILED_SAFE';
  if (mapped === 'FAILED_SAFE' && EXTERNAL.has(node.sideEffectClass) && !run.notDispatched) return 'FAILED_SIDE_EFFECTS_POSSIBLE';
  return mapped;
}

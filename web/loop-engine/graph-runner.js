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

/** An executor throws these to steer the terminal state of the run (§9). */
export class PolicyBoundaryError extends Error { constructor(m) { super(m); this.name = 'PolicyBoundaryError'; } }
export class SideEffectsPossibleError extends Error { constructor(m) { super(m); this.name = 'SideEffectsPossibleError'; } }
export class TargetStateUnknownError extends Error { constructor(m) { super(m); this.name = 'TargetStateUnknownError'; } }
export class TimeoutError extends Error { constructor(m) { super(m); this.name = 'TimeoutError'; this.failureClass = 'TIMEOUT'; } }
/** An executor throws this to state positively that nothing was dispatched, so a failure of a side-effecting node
 *  keeps the node's declared failure state instead of defaulting to FAILED_SIDE_EFFECTS_POSSIBLE. */
export class NotDispatchedError extends Error { constructor(m) { super(m); this.name = 'NotDispatchedError'; } }
/** An executor throws this when a budget it enforces itself ran out; `dimension` is one of steps|wall|tokens|cost|toolCalls. */
export class BudgetExhaustedError extends Error { constructor(m, dimension) { super(m); this.name = 'BudgetExhaustedError'; this.dimension = dimension; } }

/** Side-effect classes whose effects are visible outside the run (the §9 FAILED_SIDE_EFFECTS_POSSIBLE /
 *  TARGET_STATE_UNKNOWN rows apply to these). */
export const EXTERNAL_SIDE_EFFECTS = Object.freeze(['PERSISTENT_LOCAL', 'EXTERNAL_VISIBLE', 'DESTRUCTIVE']);
const EXTERNAL = new Set(EXTERNAL_SIDE_EFFECTS);
const WAITING = new Set(['HUMAN_DECISION', 'WAIT_EVENT_GATE']);
const BUDGET_DIMENSIONS = new Set(['steps', 'wall', 'tokens', 'cost', 'toolCalls']);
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

/** limits derived from the definition's budgets, tightened by an optional per-run override
 *  { maxSteps, maxWallMs, maxTokensTotal, maxCost, maxToolCalls } (Kotlin LoopBudget). 0 for tokens/cost/toolCalls
 *  means "none permitted"; 0 wall-clock means "no wall-clock limit declared". */
export function effectiveLimits(def, override) {
  const b = def.budgets || {};
  const min = (a, c) => (a == null ? c : c == null ? a : Math.min(a, c));
  return {
    steps: min(Number.isFinite(b.steps) ? b.steps : null, override?.maxSteps ?? null),
    wallMs: min(b.wallClockSeconds > 0 ? b.wallClockSeconds * 1000 : null, override?.maxWallMs ?? null),
    tokens: min(Number.isFinite(b.tokens) ? b.tokens : null, override?.maxTokensTotal ?? null),
    cost: min(typeof b.cost?.amount === 'number' ? b.cost.amount : null, override?.maxCost ?? null),
    toolCalls: min(Number.isFinite(b.toolCalls) ? b.toolCalls : null, override?.maxToolCalls ?? null),
  };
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
   */
  constructor({ executors = {}, gatewayPolicy = conditionGatewayPolicy, tokenCounter = null, now = Date.now, sleep = null, cancelGraceMs = 25 } = {}) {
    this.executors = executors; this.gatewayPolicy = gatewayPolicy; this.tokenCounter = tokenCounter; this.now = now;
    this.cancelGraceMs = cancelGraceMs;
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
   * Hooks never break the "returns, never throws" contract: a throwing onStep or emit is logged ('hook:error') and the
   * run goes on; a throwing tokenCounter stops FAILED_SAFE; a throwing authorize stops STOPPED_POLICY.
   * @returns {Promise<GraphRunResult>}
   */
  async run(def, objective, { hardCap = 24, params = {}, budget = null, onStep = null, signal = null, control = defaultControl, emit = () => {}, authorize = null, visitCap = null, nodeVisitCap = null, idempotencyKeyBase = 'run' } = {}) {
    const now = this.now;
    const runStart = now();
    const elapsed = () => now() - runStart;
    const steps = []; const attempts = []; const verifierResults = {}; const visits = {}; const outputs = {};
    const usage = { tokensIn: null, tokensOut: null, tokens: 0, cost: 0, toolCalls: 0 };
    const limits = effectiveLimits(def, budget);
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
    const wallDeadline = limits.wallMs != null ? Date.now() + Math.max(0, limits.wallMs - elapsed()) : null;
    const wallTimer = wallDeadline != null ? longTimeout(() => wallAc.abort(), wallDeadline - Date.now()) : null;
    const wallExpired = () => limits.wallMs != null && ((wallAc.signal.aborted && Date.now() >= wallDeadline) || elapsed() >= limits.wallMs);
    const safeEmit = (type, data) => {
      if (closed) { late('emit', { eventType: type }); return; }
      try { emit(type, data); } catch (e) {
        hookErrors.push({ hook: 'emit', eventType: type, message: String(e?.message ?? e) });
        if (type !== 'hook:error') { try { emit('hook:error', { hook: 'emit', eventType: type, message: String(e?.message ?? e) }); } catch { /* the observer itself is broken */ } }
      }
    };

    const finish = (stop, extra = {}) => {
      closed = true; if (wallTimer) wallTimer();
      const ins = steps.map((s) => s.tokensIn).filter((x) => x != null);
      const outs = steps.map((s) => s.tokensOut).filter((x) => x != null);
      return {
        steps, stoppedBecause: stop.reason, reachedEnd: stop.kind === 'end', stop,
        totalTokensIn: ins.length ? ins.reduce((a, b) => a + b, 0) : null,
        totalTokensOut: outs.length ? outs.reduce((a, b) => a + b, 0) : null,
        totalCost: usage.cost, toolCalls: usage.toolCalls, elapsedMs: elapsed(),
        get finalOutput() { return steps.length ? steps[steps.length - 1].output : ''; },
        attempts, verifierResults, outputs, limits, visits: { ...visits }, totalVisits: hops, hookErrors, ...extra,
      };
    };

    const missing = Params.missing(def, objective, params);
    if (missing.length) return finish({ kind: 'params', reason: `missing params: ${missing.join(', ')}` });
    const resolvedObjective = Params.substitute(objective, params);

    const byId = new Map((def.nodes || []).map((n) => [n.nodeId, n]));
    let current = byId.get(def.startNodeId);
    if (!current) return finish({ kind: 'invalid', reason: 'no start event' });
    const terminals = new Set(def.terminalNodeIds || []);

    let transcript = 'Objective:\n' + resolvedObjective + '\n';
    let lastOutput = '';
    let lastRole = null;
    const cancelled = () => !!(signal && signal.aborted) || ctl.isCancelled();

    const budgetStop = (node) => {
      if (limits.steps != null && steps.length >= limits.steps) return 'steps';
      if (limits.wallMs != null && elapsed() >= limits.wallMs) return 'wall';
      const zero = (lim, used, blocks) => lim === 0 ? (used > 0 || blocks) : (lim != null && used >= lim);
      if (zero(limits.tokens, usage.tokens, node.category === 'MODEL_INFERENCE')) return 'tokens';
      if (zero(limits.cost, usage.cost, false)) return 'cost';
      if (zero(limits.toolCalls, usage.toolCalls, node.category === 'TYPED_TOOL')) return 'toolCalls';
      return null;
    };
    const snapshot = () => ({ steps: steps.length, tokens: usage.tokens, cost: usage.cost, toolCalls: usage.toolCalls, elapsedMs: elapsed(), limits });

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
      // wall clock is checked on every hop (a passthrough cycle cannot outrun it); arriving at a terminal is not a new step
      if (!terminals.has(node.nodeId) && limits.wallMs != null && elapsed() >= limits.wallMs) return finish({ kind: 'budget', reason: 'budget:wall', dimension: 'wall' });

      if (node.config?.passthrough) {
        visits[node.nodeId] = (visits[node.nodeId] || 0) + 1;
        if (visits[node.nodeId] > maxNodeVisits) return finish({ kind: 'cap', reason: `hit per-node visit cap (${maxNodeVisits}) at '${node.nodeId}'`, dimension: 'visits', nodeId: node.nodeId });
        safeEmit('node:passed', { nodeId: node.nodeId, round: visits[node.nodeId] });
      } else {
        if (steps.length >= hardCap) return finish({ kind: 'cap', reason: `hit step cap (${hardCap})`, dimension: 'steps' });
        const dim = budgetStop(node);
        if (dim) return finish({ kind: 'budget', reason: `budget:${dim}`, dimension: dim });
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

        safeEmit('node:started', { nodeId: node.nodeId, category: node.category, stepIndex: steps.length, round: visits[node.nodeId], role });
        const waiting = WAITING.has(node.category);
        if (waiting) ctl.enter('WAITING_USER', `Waiting for ${node.category === 'HUMAN_DECISION' ? 'a decision' : 'an event'} at '${node.nodeId}'.`, node.nodeId);

        const stepUsage = { tokensIn: null, tokensOut: null, cost: 0, toolCalls: null, estimated: null };
        const ctx = {
          signal, params, objective: resolvedObjective, node, round: visits[node.nodeId], role, now, emit: safeEmit,
          idempotencyKey: node.idempotencyMode === 'IDEMPOTENT_WITH_KEY' ? `${idempotencyKeyBase}:${node.nodeId}:${visits[node.nodeId]}` : null,
          get usage() { return snapshot(); }, outputs,
          reportUsage(u = {}) {
            if (closed) { late('reportUsage', { nodeId: node.nodeId }); return; }
            if (u.tokensIn != null) stepUsage.tokensIn = (stepUsage.tokensIn ?? 0) + u.tokensIn;
            if (u.tokensOut != null) stepUsage.tokensOut = (stepUsage.tokensOut ?? 0) + u.tokensOut;
            if (u.cost != null) stepUsage.cost += u.cost;
            if (u.toolCalls != null) stepUsage.toolCalls = (stepUsage.toolCalls ?? 0) + u.toolCalls;
            if (u.estimated != null) stepUsage.estimated = stepUsage.estimated === false ? false : u.estimated;
          },
        };

        const run = await this.#attempt(node, key, input, ctx, attempts, now, signal, ctl, cancelled, wallAc.signal, wallExpired);
        if (waiting && !run.cancelled) {
          // HUMAN_DECISION_SUPPLIED only when the human/event node actually produced a result (runtime-14)
          const outcome = run.error || run.wall ? (run.timedOut ? 'TIMED_OUT' : run.wall ? 'NOT_SUPPLIED' : 'DISMISSED') : 'SUPPLIED';
          ctl.enter('RUNNING', outcome !== 'SUPPLIED' ? `Node '${node.nodeId}' ended without a decision (${outcome.toLowerCase()}); resuming to stop.` : `Node '${node.nodeId}' resolved; resuming.`, node.nodeId, { humanDecision: outcome, category: node.category });
          if (run.error) safeEmit(outcome === 'TIMED_OUT' ? 'human:timedOut' : 'human:dismissed', { nodeId: node.nodeId, message: run.error.message });
          else if (run.wall && run.timedOut) safeEmit('human:timedOut', { nodeId: node.nodeId, message: run.message });
        }
        if (run.wall) return finish({ kind: 'budget', reason: 'budget:wall', dimension: 'wall', nodeId: node.nodeId });
        if (run.cancelled) return finish({ kind: 'cancelled', reason: 'cancelled', inFlight: { nodeId: node.nodeId, sideEffectClass: node.sideEffectClass, settled: run.settled } });
        if (run.error) {
          const e = run.error;
          const state = failureState(def, node, e, run);
          const kind = state === 'STOPPED_POLICY' ? 'policy' : 'failure';
          const dimension = state === 'STOPPED_BUDGET' && BUDGET_DIMENSIONS.has(e?.dimension) ? e.dimension : undefined;
          safeEmit('node:failed', { nodeId: node.nodeId, message: e.message, state });
          return finish({ kind, reason: `node failed: ${node.nodeId}: ${e.message}`, nodeId: node.nodeId, state, message: e.message, dimension, dispatched: !run.notDispatched, settled: run.settled !== false });
        }

        const output = typeof run.output === 'string' ? run.output.trim() : run.output;
        let tIn = stepUsage.tokensIn, tOut = stepUsage.tokensOut, est = stepUsage.estimated;
        if (this.tokenCounter && tIn == null && tOut == null) {
          let tk;
          try { tk = await this.tokenCounter(node, input, output); } catch (e) {
            return finish({ kind: 'failure', reason: `token counter failed at '${node.nodeId}': ${e?.message ?? e}`, nodeId: node.nodeId, state: 'FAILED_SAFE', message: String(e?.message ?? e), hook: 'tokenCounter' });
          }
          if (tk) { tIn = tk.inputTokens; tOut = tk.outputTokens; est = tk.estimated; }
        }
        if (tIn != null || tOut != null) usage.tokens += (tIn ?? 0) + (tOut ?? 0);
        usage.cost += stepUsage.cost;
        usage.toolCalls += stepUsage.toolCalls ?? (node.category === 'TYPED_TOOL' ? 1 : 0);

        const step = {
          index: steps.length, nodeId: node.nodeId, role, category: node.category, model: node.config?.model || null, output,
          tokensIn: tIn, tokensOut: tOut, cost: stepUsage.cost || null, toolCalls: stepUsage.toolCalls ?? (node.category === 'TYPED_TOOL' ? 1 : null),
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
      }

      if (terminals.has(node.nodeId)) return finish({ kind: 'end', reason: 'reached end', terminalNodeId: node.nodeId });

      const outgoing = (def.edges || []).filter((e) => e.fromNodeId === node.nodeId);
      const gwId = outgoing.find((e) => e.gatewayId)?.gatewayId;
      const gateway = gwId ? (def.gateways || []).find((g) => g.gatewayId === gwId) || null : null;
      let picked;
      try {
        picked = this.gatewayPolicy.choose({ node, gateway, output: lastOutput, outgoing, language: def.conditionLanguage ?? null, scope: makeScope({ output: lastOutput, params, round: visits[node.nodeId] || 0, usage: snapshot() }) });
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
          reason: picked.reason ?? null, // WP-03
        });
      }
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
   *  - Cancellation is checked before every dispatch and after every backoff sleep. */
  async #attempt(node, key, input, ctx, attempts, now, signal, control, cancelled, wallSignal = null, wallExpired = () => false) {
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
      const started = now();
      const attemptAc = new AbortController();
      const linkAbort = () => attemptAc.abort(signal?.reason);
      if (signal) { if (signal.aborted) linkAbort(); else signal.addEventListener('abort', linkAbort, { once: true }); }
      let cancelTimer = () => {}; let settled = false;
      const p = Promise.resolve().then(() => exec(node, input, { ...ctx, signal: attemptAc.signal, attempt: n + 1 })).finally(() => { settled = true; });
      p.catch(() => {});
      const racers = [p.then((v) => ({ v }), (e) => ({ e }))];
      if (timeoutS > 0) racers.push(new Promise((res) => { cancelTimer = longTimeout(() => res({ e: new TimeoutError(`node '${node.nodeId}' timed out after ${timeoutS}s`), timeout: true }), timeoutS * 1000); }));
      let abortListener;
      if (signal) racers.push(new Promise((res) => {
        abortListener = () => res({ aborted: true });
        if (signal.aborted) abortListener(); else signal.addEventListener('abort', abortListener, { once: true });
      }));
      const r = await Promise.race(racers);
      cancelTimer();
      if (signal && abortListener) signal.removeEventListener('abort', abortListener);
      // runtime-10: the grace window yields to a cancel and to the wall-clock budget
      const waitSettle = async () => { if (!settled) await Promise.race([p.catch(() => {}), this.sleep(graceMs, stopSignal), onAbort(stopSignal)]); };
      if (r.aborted || (r.e && isAbortError(r.e) && cancelled())) {
        // cooperative executors settle within the grace window; non-cooperative ones are reported as unsettled
        if (!settled) await Promise.race([p.catch(() => {}), this.sleep(this.cancelGraceMs)]);
        if (signal) signal.removeEventListener('abort', linkAbort);
        rec.outcome = 'FAILED'; rec.endedAtMs = now(); rec.settled = settled;
        return { cancelled: true, settled };
      }
      if (!r.e) {
        if (signal) signal.removeEventListener('abort', linkAbort);
        rec.outcome = 'SUCCEEDED'; rec.endedAtMs = now();
        return { output: r.v, durationMs: now() - started, attempt: n + 1 };
      }

      // failed or timed out: stop the attempt and give it the grace window to settle
      lastError = r.e; lastTimedOut = !!r.timeout;
      if (r.timeout) attemptAc.abort(r.e);
      await waitSettle();
      if (signal) signal.removeEventListener('abort', linkAbort);
      rec.endedAtMs = now();
      rec.settled = settled; rec.dispatched = !(lastError instanceof NotDispatchedError);
      const fail = (outcome, extra = {}) => { rec.outcome = outcome; return { error: lastError, timedOut: lastTimedOut, settled, notDispatched: lastError instanceof NotDispatchedError, ...extra }; };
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
      retriesUsed++;
      const delay = node.retryPolicy?.backoff === 'EXPONENTIAL' ? base * 2 ** (retriesUsed - 1) : node.retryPolicy?.backoff === 'FIXED' ? base : 0;
      ctx.emit('node:retry', { nodeId: node.nodeId, attempt: n + 1, delayMs: delay, message: r.e.message, idempotencyKey: ctx.idempotencyKey ?? null });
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

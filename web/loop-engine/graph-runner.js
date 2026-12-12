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
import { conditionGatewayPolicy, chooseAllWith, isForkGateway, gatewayTypeOf, branchKey, RecordingGatewayPolicy, ReplayGatewayPolicy } from './gateway.js';
import { SubloopError, SubloopFailedError, isSubloopNode, subloopRefOf, depthLimitFor, resolveChild, checkChild, childBudget, childInput, childOutput, childTerminalState, mapChildState, childUsage } from './subloop.js';
import { MAX_GRACE_SECONDS } from './validate.js';
import { effectiveLimits, UsageMeter, BUDGET_DIMENSIONS as BUDGET_DIMS, toMajor, stopReasonFor, costMicroOf, microToMinor, MICRO_PER_MINOR, tokenCountIssue, USAGE_INVALID_CODE } from './budget.js';
import { resolveCost } from './pricing.js';
import { TurnGate, PRIO_EXEC } from './clock.js';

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
export const defaultControl = { enter() {}, checkpoint() {}, isCancelled: () => false, async decide() { return 'fail'; } };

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
  // token counts must be non-negative integers: a fractional, negative, string or non-finite count is rejected
  // (LOOP-USAGE-INVALID), never added, truncated or dropped silently; the attempt's usage is then not measured
  const bad = [];
  for (const k of ['tokensIn', 'tokensOut']) {
    const issue = tokenCountIssue(u[k]);
    if (issue) bad.push(`${k} ${typeof u[k] === 'string' ? JSON.stringify(u[k]) : String(u[k])} is ${issue}`);
    else add(k);
  }
  // tool-call counts get the same check (LOOP-USAGE-INVALID): a rejected count is never added, and the tool-call count
  // becomes unknown, so a toolCalls cap fails closed (toolCallsInvalid)
  const tcIssue = tokenCountIssue(u.toolCalls);
  const tcBad = tcIssue ? `toolCalls ${typeof u.toolCalls === 'string' ? JSON.stringify(u.toolCalls) : String(u.toolCalls)} is ${tcIssue}` : null;
  if (tcBad) bad.push(tcBad); else add('toolCalls');
  // passed through from a subloop's child or a replayed recording: a report that was rejected when it was made
  if (typeof u.usageInvalid === 'string' && u.usageInvalid) bad.push(u.usageInvalid);
  if (bad.length) out.usageInvalid = [...(out.usageInvalid ? [out.usageInvalid] : []), ...bad].join('; ');
  const tcPass = typeof u.toolCallsInvalid === 'string' && u.toolCallsInvalid ? u.toolCallsInvalid : null;
  if (tcBad || tcPass) out.toolCallsInvalid = [out.toolCallsInvalid, tcBad, tcPass].filter(Boolean).join('; ');
  if (u.costKnownZero === true && out.costKnownZero !== false) out.costKnownZero = true;
  if (u.tier != null) out.tier = out.tier == null || out.tier === u.tier ? u.tier : 'mixed';
  for (const k of ['provider', 'model', 'pricingKey']) if (u[k] != null && out[k] == null) out[k] = u[k];
  if (u.measured != null) out.measured = out.measured === false ? false : !!u.measured;
  if (u.estimated != null) out.estimated = out.estimated === false ? false : u.estimated;
  if (typeof u.costUnknown === 'string' && u.costUnknown && !out.costUnknown) out.costUnknown = u.costUnknown; // WP-14 subloop
  if (Array.isArray(u.hosts)) out.hosts = [...new Set([...(out.hosts || []), ...u.hosts.map(String)])];
  if (u.cost != null) {
    const a = out.cost, b = u.cost;
    if (a == null) out.cost = typeof b === 'object' ? { ...b } : b;
    else if (typeof a === 'number' && typeof b === 'number') out.cost = a + b;
    else if (a && b && typeof a === 'object' && typeof b === 'object' && a.currency === b.currency && Number.isSafeInteger(a.amountMinor) && Number.isSafeInteger(b.amountMinor)) {
      // exact micro-minor amounts add up exactly; the minor amount is their ceiling (D2 rounding ruling)
      const micro = costMicroOf(a) + costMicroOf(b);
      out.cost = { amountMinor: microToMinor(micro), currency: a.currency, ...(micro % MICRO_PER_MINOR ? { microMinor: micro } : {}) };
    }
    else out.cost = { unreadable: true };
  }
  return out;
}

function stepOutputText(o) { return typeof o === 'string' ? o : textOf(o); }

/** Default bound on the branches of one split that run at once (WP-14). */
export const DEFAULT_MAX_PARALLEL = 4;
const positiveInt = (x) => (Number.isInteger(x) && x >= 1 ? x : null);
const minN = (a, b) => (a == null ? b : b == null ? a : Math.min(a, b));
const notDispatched = (e) => e instanceof NotDispatchedError || e?.notDispatched === true;
/** Per-attempt hook the engine's own subloop executor uses to attach the child run's summary to the step. Exported
 *  for the replay player (timeline-replay.js), which re-attaches a recorded subloop step's summary. */
export const NOTE = Symbol('loop-engine.attemptNote');
/** Per-attempt: the attempt record (the engine's subloop executor notes its carve and child steps on it). */
export const ATTEMPT = Symbol('loop-engine.attempt');
/** Per-attempt: adds a subloop child's step count to the run's steps (the replay player re-applies a recorded one). */
export const CHILD_STEPS = Symbol('loop-engine.childSteps');
/** Per-attempt (timeline replay): the recorded timeout of this attempt happens now (instead of on a timer). */
export const TIMEOUT_NOW = Symbol('loop-engine.timeoutNow');
/** Per-attempt (what-if only): the attempt was stopped where the recorded run did not stop it, so what it spent is known
 *  only as an upper bound: its charge is followed by an unknown cost (the reason given), so the money is never taken
 *  as known, and with `counts` unknown token and tool-call counts too (timeline-replay.js). */
export const CUT_UNKNOWN = Symbol('loop-engine.cutUnknown');
/** On an attempt record: whether the attempt's own signal has aborted (a report after that is an after-abort report). */
const ABORTED = Symbol('loop-engine.attemptAborted');
/** Separators of turn ids (TurnGate): fields of an id, and the prefix of a subloop child's turns (not the parent's). */
const SEP = '\u0001';
const SUB = 'sub\u0002';
/** The five budget dimensions a subloop carve is taken from (what a recording keeps of ctx.remaining). */
const CARVE_KEYS = ['steps', 'tokens', 'costMinor', 'toolCalls', 'wallMs'];

/** A branch's share of the budget at a fork (WP-14): steps, tokens, money (minor units) and tool calls, checked before
 *  every dispatch in the branch (and its sub-branches) alongside the run's own limits. null = no limit. */
class Share {
  constructor(lim) { this.lim = lim; this.used = { steps: 0, tokens: 0, costMinor: 0, toolCalls: 0 }; this.costMicro = 0; }
  charge(c) {
    this.used.tokens += (c.tokensIn || 0) + (c.tokensOut || 0);
    // exact micro-minor accumulation, the ceiling enforced (D2 rounding ruling)
    if (c.cost?.state === 'priced') { this.costMicro += costMicroOf(c.cost); this.used.costMinor = microToMinor(this.costMicro); }
    this.used.toolCalls += c.toolCalls || 0;
  }
  remaining() {
    const r = {};
    for (const k of Object.keys(this.used)) r[k] = this.lim[k] == null ? null : Math.max(0, this.lim[k] - this.used[k]);
    return r;
  }
  /** The exhausted dimension before a dispatch (the UsageMeter 'pre' rule: 0 permits none of what the node spends). */
  exhausted(blocks = {}) {
    for (const [k, dim, blocking] of [['steps', 'steps', true], ['tokens', 'tokens', blocks.tokens], ['costMinor', 'cost', blocks.cost], ['toolCalls', 'toolCalls', blocks.toolCalls]]) {
      const lim = this.lim[k]; const used = this.used[k];
      if (lim == null) continue;
      if (lim === 0 ? used > 0 || !!blocking : used >= lim) return { dimension: dim, detail: `this branch's share of the ${dim} budget is used up` };
    }
    return null;
  }
}

const TOKEN_CONTROL = Symbol('loop-engine.tokenControl');
/** Run-state hooks shared by every token of a run (and of its subloop children): one human prompt at a time
 *  (acquire/release, re-entrant per token), and one suspension at a time (concurrent checkpoints share it; a
 *  checkpoint is skipped while another token's prompt is open, so the state machine never goes WAITING_USER ->
 *  SUSPENDED under it). With a single token this is the driver's control unchanged. */
function tokenControl(base) {
  let owner = null; let depth = 0; let gate = null; const waiters = [];
  const wake = () => { for (const f of waiters.splice(0)) f(); };
  const acquire = (tok) => {
    if (owner === tok) { depth++; return null; }
    if (!owner && !gate) { owner = tok; depth = 1; return null; }
    return (async () => {
      while (owner || gate) { if (gate) await gate; else await new Promise((r) => waiters.push(r)); }
      owner = tok; depth = 1;
    })();
  };
  return {
    [TOKEN_CONTROL]: true,
    enter: (...a) => base.enter(...a),
    isCancelled: () => base.isCancelled(),
    decide: (...a) => base.decide(...a),
    acquire,
    release(tok) { if (owner !== tok) return; if (--depth <= 0) { owner = null; depth = 0; wake(); } },
    checkpoint(tok) {
      if (owner && owner !== tok) return undefined;
      if (gate) return gate;
      const p = base.checkpoint();
      if (!p || typeof p.then !== 'function') return p;
      gate = Promise.resolve(p).finally(() => { gate = null; wake(); });
      return gate;
    },
  };
}

/** The policy a subloop child decides with: the host's policy without the parent's recording or replay wrapper (the
 *  parent records only its own decisions; a replay never runs children, it replays the subloop step's output). */
function unwrapPolicy(p) {
  let x = p;
  while (x instanceof RecordingGatewayPolicy || x instanceof ReplayGatewayPolicy) x = x.inner;
  return x || conditionGatewayPolicy;
}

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
   * @param {number}   [cfg.maxParallel]   default bound on concurrently running branches of one split (WP-14; default 4)
   * @param {Function} [cfg.resolveSubloop] (ref, info) => LoopDefinition | {definition, packageDigest} | null (subloop.js)
   */
  constructor({ executors = {}, gatewayPolicy = conditionGatewayPolicy, tokenCounter = null, now = Date.now, sleep = null, cancelGraceMs = 25, pricingBook = null, tierOf = null, maxParallel = null, resolveSubloop = null, clock = null } = {}) {
    this.executors = executors; this.gatewayPolicy = gatewayPolicy; this.tokenCounter = tokenCounter;
    this.cancelGraceMs = cancelGraceMs; this.pricingBook = pricingBook; this.tierOf = tierOf;
    this.maxParallel = maxParallel; this.resolveSubloop = resolveSubloop;
    // clock.js: with a clock (a VirtualClock in replay, the what-if and deterministic tests) every wait of the run —
    // timeouts, the wall deadline, backoff, grace windows, the periodic yield — is on that clock, never on real timers
    this.clock = clock;
    this.now = clock ? clock.now : now;
    this.customSleep = clock ? null : sleep;
    this.sleep = clock ? ((ms, signal) => clock.sleepFor(ms, signal)) : sleep || ((ms, signal) => new Promise((res) => {
      if (!ms || ms < 0) return res();
      if (signal?.aborted) return res();
      const cancel = longTimeout(res, ms); signal?.addEventListener('abort', () => { cancel(); res(); }, { once: true });
    }));
    this.timer = clock ? ((fn, ms, tag) => clock.timer(fn, ms, { tag })) : ((fn, ms) => longTimeout(fn, ms));
    this.yieldTurn = clock ? () => clock.yield() : macrotask;
  }

  /** An engine timer: fn after `ms` on the run's clock (or the real one). On a clock, a replay may place it where the
   *  recorded turn `id` happened (gate.timerPlacer: its recorded time and sequence number). Returns a cancel. */
  #engineTimer(gate, fn, ms, id, tag = null) {
    if (this.clock) {
      const at = this.clock.now() + (ms > 0 ? ms : 0);
      const pl = id && gate?.timerPlacer ? gate.timerPlacer(id, at) : null;
      if (pl) return this.clock.timerAt(pl.at, fn, { prio: PRIO_EXEC, key: pl.key, tag });
      return this.clock.timerAt(at, fn, { tag });
    }
    return longTimeout(fn, ms);
  }

  /** Resolves in the turn `id` after `ms`, or when `signal` aborts first (at once for a delay that is not positive):
   *  backoff and grace windows. */
  #gatedSleep(gate, ms, signal, id) {
    let done = false; let cancel = () => {}; let onAbort = null;
    // stop(): the wait is no longer needed (its timer and its abort listener go, and no turn comes of it)
    const stop = () => { done = true; cancel(); if (onAbort) signal?.removeEventListener('abort', onAbort); };
    const p = new Promise((res) => {
      const go = (timer) => { if (done) return; stop(); gate.observe(id, res, { timer }); };
      if (!(ms > 0) || signal?.aborted) { go(false); return; }
      if (!this.clock && this.customSleep) this.customSleep(ms, signal).then(() => go(true), () => go(true));
      else cancel = this.#engineTimer(gate, () => go(true), ms, id);
      if (signal) { onAbort = () => go(false); signal.addEventListener('abort', onAbort, { once: true }); }
    });
    p.stop = stop;
    return p;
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
   * (STOPPED_BUDGET, dimension cost, detail "cost unknown ..."). budgets.rounds bounds back-edge traversals,
   * counted per token: a branch inherits the count of the token that forked it, its own back edges count only for it,
   * and after a join the token goes on with the highest count of its branches (usage.rounds is the highest count any
   * token reached). Extras:
   * pricingBook and tierOf (override the constructor's), budgetPool ({ reserve(estimate), charge(usage), remaining() },
   * a shared budget above this run, consulted on every check).
   *
   * Fork/join (WP-14, owner decision D7). A node whose gateway is PARALLEL or INCLUSIVE splits the token: each activated
   * branch runs as its own token from the outcome's target until it reaches the gateway's `joinNodeId`; the join waits
   * for every activated branch, then one token goes on from the join node. At most `maxParallel` branches of a split
   * run at once (gateway.maxParallel, else the run option, else the constructor's, else 4). Each branch gets a share of
   * what is left of the steps, tokens, money and tool-call budgets when it forks (an equal split, the remainder to
   * the first branches) and is checked against it before every dispatch, as well as against the run's limits. A branch
   * that stops (failure, budget, policy) stops the run: its siblings are cancelled and awaited. Results are merged in
   * branch order (the outcome's declaration order): steps, transcript and recorded gateway decisions, so a parallel
   * run records and replays deterministically. The first node that runs from the join on (the join node itself, or
   * the node after a passthrough join) gets `branches` [{ branchId, label, toNodeId, output, role }] in its input; the
   * token's `last` after the join is the array of branch outputs. A step taken inside a branch reaches
   * onStep when it completes, with `branch` set and `index` null (its index is assigned when the branches merge).
   * Only one branch at a time waits for a human (WAITING_USER); the others keep running, and a suspend request is
   * honoured once the open prompt is answered.
   *
   * Bounded subloops (WP-14, subloop.js): with `resolveSubloop`, a BOUNDED_SUBLOOP node runs its child loop in the
   * engine, depth-limited, on a budget carved from what the parent has left, and charged to the parent.
   *
   * Hooks never break the "returns, never throws" contract: a throwing onStep or emit is logged ('hook:error') and the
   * run goes on; a throwing tokenCounter stops FAILED_SAFE; a throwing authorize stops STOPPED_POLICY.
   * @returns {Promise<GraphRunResult>}
   */
  async run(def, objective, { hardCap = 24, params = {}, budget = null, onStep = null, signal = null, control = defaultControl, emit = () => {}, authorize = null, visitCap = null, nodeVisitCap = null, idempotencyKeyBase = 'run', pricingBook = null, tierOf = null, budgetPool = null, maxParallel = null, resolveSubloop = null, subloopDepth = 0, subloopDepthLimit = Infinity, replayWall = null, timeline = null, observe = null, gate: runGate = null, turnScope = '' } = {}) {
    const now = this.now;
    const runStart = now();
    // the run's turns and event sequence (clock.js TurnGate): shared with subloop children; this turn runs engine work
    const gate = runGate || new TurnGate({ clock: this.clock, now });
    gate.claim();
    const elapsed = () => now() - runStart;
    const steps = []; const attempts = []; const verifierResults = {}; const visits = {}; const outputs = {};
    // stepsDone: this run's own steps (every token); childSteps: steps of subloop children, charged to this run
    let stepsDone = 0; let childSteps = 0;
    const book = pricingBook || this.pricingBook || null;
    const tierFn = tierOf || this.tierOf || null;
    const resolver = resolveSubloop || this.resolveSubloop || null;
    const limits = effectiveLimits(def, budget);
    if (!limits.currency && book?.currency) limits.currency = book.currency;
    // replay (runtime-12): the wall-clock budget is the recording's, not the live clock: it expires exactly when
    // `replayWall` aborts (where the recorded run stopped), so a replay neither stops early nor runs past that point.
    // A timeline replay (`timeline`, a recording with times) keeps the limit too: its clock is the recorded one, so the
    // elapsed-time checks at hops and after steps hold as they did live, and only in-flight cuts come from replayWall
    const wallByClock = !replayWall || !!timeline;
    const meter = new UsageMeter(wallByClock ? limits : { ...limits, wallMs: null }, { pool: budgetPool, now, runStart, steps: () => stepsDone + childSteps });
    // the run's budget check points (hops, step receipts, retries, authorize calls) with their times, for the recording
    const checks = [];
    const budgetStops = [];
    const check = (k, nodeId, tok, extra = null) => { checks.push({ k, nodeId, branch: tok?.key || null, atMs: now(), seq: gate.seq(), ...(extra || {}) }); timeline?.checked?.(); };
    const attemptCharges = [];
    const stepCharge = new WeakMap();
    let deprecationWarned = false;
    const maxVisits = Number.isFinite(visitCap) ? visitCap : hardCap * 4;
    const maxNodeVisits = Number.isFinite(nodeVisitCap) ? nodeVisitCap : hardCap * 2;
    const runMaxParallel = positiveInt(maxParallel) ?? positiveInt(this.maxParallel) ?? DEFAULT_MAX_PARALLEL;
    let hops = 0;
    const ctl = control && control[TOKEN_CONTROL] ? control : tokenControl({ ...defaultControl, ...control });
    const hookErrors = [];
    let closed = false; // set by finish(): emits and usage reports from attempts still running afterwards are late
    const late = (hook, data) => { try { emit('hook:late', { hook, ...data }); } catch { /* the observer itself is broken */ } };
    // the wall-clock budget also interrupts waits inside an attempt: the grace window, retry backoff and a pending
    // WAITING_USER decision (runtime-10). The timer is a backstop; the injected clock still decides at every hop.
    // longTimeout: a budget past setTimeout's 2^31-1 ms horizon (about 24.8 days) is re-armed, never clamped to 1 ms,
    // and the timer only aborts once the real deadline has passed, so wallExpired() never trusts an early fire.
    const wallAc = new AbortController();
    const clock = this.clock;
    const wallDeadline = !replayWall && !clock && limits.wallMs != null ? Date.now() + Math.max(0, limits.wallMs - elapsed()) : null;
    const wallTimer = !replayWall && limits.wallMs != null
      ? (clock ? this.#engineTimer(gate, () => wallAc.abort(), Math.max(0, limits.wallMs - elapsed()), `${turnScope}wall`, 'wall') : longTimeout(() => wallAc.abort(), wallDeadline - Date.now()))
      : null;
    if (replayWall) { if (replayWall.aborted) wallAc.abort(); else replayWall.addEventListener('abort', () => wallAc.abort(), { once: true }); }
    // when the wall-clock deadline fired (a replay fires it there: it ends waits, not only attempts in flight)
    let wallFiredAtMs = null; let wallFiredSeq = null;
    const wallFired = () => { wallFiredAtMs = now(); wallFiredSeq = gate.seq(); timeline?.wallFired?.(); };
    if (wallAc.signal.aborted) wallFired(); else wallAc.signal.addEventListener('abort', wallFired, { once: true });
    const clockWall = () => wallByClock && limits.wallMs != null && elapsed() >= limits.wallMs;
    const wallExpired = () => (replayWall?.aborted ? true : clock || replayWall ? clockWall() : limits.wallMs != null && ((wallAc.signal.aborted && Date.now() >= wallDeadline) || elapsed() >= limits.wallMs));
    const safeEmit = (type, data) => {
      if (closed) { late('emit', { eventType: type }); return; }
      try { emit(type, data); timeline?.checked?.(); } catch (e) {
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
        totalCostMinor: meter.costMinor, totalCostMicro: meter.costMicro, currency: limits.currency ?? null, costUnknown: meter.unknownCost,
        usage: meter.summary(), attemptCharges: attemptCharges.slice(),
        toolCalls: meter.toolCalls, elapsedMs: elapsed(),
        get finalOutput() { return steps.length ? steps[steps.length - 1].output : ''; },
        attempts, verifierResults, outputs, limits, visits: { ...visits }, totalVisits: hops, hookErrors,
        // the clock reading the run started at and its check points (absolute, on the run's clock): run-driver.js
        // records them relative to the start, so a replay or what-if can re-execute the run on its own timeline
        runStartMs: runStart, checks, budgetStops, wallFiredAtMs, wallFiredSeq, wallLimitMs: limits.wallMs ?? null,
        // every turn of the run with its time and sequence number (subloop children's turns are not the run's own)
        turns: turnScope ? null : gate.log.filter((t) => !t.id.startsWith(SUB)), ...extra,
      };
    };

    safeEmit('run:started', { objective, nodeCount: (def?.nodes || []).length, hardCap });
    const missing = Params.missing(def, objective, params);
    if (missing.length) return finish({ kind: 'params', reason: `missing params: ${missing.join(', ')}` });
    const resolvedObjective = Params.substitute(objective, params);

    const byId = new Map((def.nodes || []).map((n) => [n.nodeId, n]));
    const startNode = byId.get(def.startNodeId);
    if (!startNode) return finish({ kind: 'invalid', reason: 'no start event' });
    const terminals = new Set(def.terminalNodeIds || []);
    const backEdgeIds = backEdges_(def);
    const runCancelled = () => !!(signal && signal.aborted) || ctl.isCancelled();

    const declaredTier = (node) => { if (!tierFn) return null; try { return tierFn(node) ?? null; } catch { return null; } };
    // which dimensions a node spends, for the "0 means none permitted" rule before dispatch: a model node spends tokens
    // and (unless the host binds it on-device) money; a typed tool spends a tool call
    const blocksOf = (node) => ({
      tokens: node.category === 'MODEL_INFERENCE',
      cost: node.category === 'MODEL_INFERENCE' && declaredTier(node) !== 'on-device',
      toolCalls: node.category === 'TYPED_TOOL',
    });
    const budgetStopOf = (x, nodeId) => ({ kind: 'budget', reason: stopReasonFor(x.dimension), dimension: x.dimension, ...(nodeId ? { nodeId } : {}), ...(x.detail ? { detail: x.detail } : {}), ...(x.costUnknown ? { costUnknown: true } : {}), ...(x.pool ? { pool: true } : {}), ...(x.branch ? { branch: x.branch } : {}) });
    const snapshot = () => ({ steps: stepsDone + childSteps, tokens: meter.tokens, cost: limits.currency ? toMajor(meter.costMinor, limits.currency) : meter.costMinor, costMinor: meter.costMinor, costKnown: meter.unknownCost == null, toolCalls: meter.toolCalls, rounds: meter.rounds, elapsedMs: elapsed(), limits });
    // a timeline replay reads the run's spend where it leaves the recording (replay.js: an answer beyond the recording)
    // how far the run has got (check points, attempts): the driver records where a cancel came, a replay re-applies it there
    const counts = () => ({ checks: checks.length, attempts: attempts.length });
    if (observe) observe({ counts });
    if (timeline?.attach) timeline.attach({ counts, gate, probe: () => ({ steps: stepsDone, childSteps, tokensIn: meter.tokensCounted ? meter.tokensIn : null, tokensOut: meter.tokensCounted ? meter.tokensOut : null, toolCalls: meter.toolCalls, costMinor: meter.costMinor, costKnown: meter.unknownCost == null, currency: limits.currency ?? null, elapsedMs: elapsed() }) });
    /** What is left for a token: the run's remaining budget, tightened by every branch share it runs under. */
    const tokenRemaining = (tok) => {
      const r = meter.remaining();
      for (const s of tok.shares) {
        const sr = s.remaining();
        r.steps = minN(r.steps, sr.steps); r.tokens = minN(r.tokens, sr.tokens); r.costMinor = minN(r.costMinor, sr.costMinor); r.toolCalls = minN(r.toolCalls, sr.toolCalls);
      }
      if (tok.shares.length) r.cost = r.costMinor != null && limits.currency ? { amountMinor: r.costMinor, currency: limits.currency } : null;
      r.rounds = limits.rounds == null ? null : Math.max(0, limits.rounds - tok.rounds);
      return r;
    };
    /** Before a dispatch (and before a retry): room in the run's limits, the pool, and the token's branch shares. */
    const preCheck = (node, tok, retry = false) => {
      const x = meter.exhausted('pre', blocksOf(node));
      if (x) return x;
      for (const s of tok.shares) { const sx = s.exhausted(blocksOf(node)); if (sx) return { ...sx, branch: tok.key }; }
      return meter.reserve({ nodeId: node.nodeId, category: node.category, tier: declaredTier(node), remaining: tokenRemaining(tok), ...(retry ? { retry: true } : {}), ...(tok.key ? { branch: tok.key } : {}) });
    };

    /** Charges one attempt's reported usage (whatever its outcome) to the run, once; later reports are charged as they come. */
    const chargeAttempt = (node, buf, rec, extraTokens = null, late = false, tok = null) => {
      let u = buf.u ? { ...buf.u } : (extraTokens ? {} : null);
      if (extraTokens) {
        // the host's token counter is a usage report too: its counts go through the same check
        const m = mergeUsage(null, { tokensIn: extraTokens.tokensIn, tokensOut: extraTokens.tokensOut });
        u.tokensIn = m.tokensIn; u.tokensOut = m.tokensOut;
        if (m.usageInvalid) u.usageInvalid = [u.usageInvalid, m.usageInvalid].filter(Boolean).join('; ');
        if (u.measured == null && extraTokens.estimated != null) u.measured = !extraTokens.estimated;
      }
      if (u?.usageInvalid && !buf.usageErrorRecorded) {
        buf.usageErrorRecorded = true;
        const err = { hook: 'reportUsage', nodeId: node.nodeId, code: USAGE_INVALID_CODE, registryCode: 'LOOP-USAGE-001', message: `usage report rejected: ${u.usageInvalid}` };
        hookErrors.push(err); safeEmit('hook:error', err);
      }
      const dispatched = rec ? rec.dispatched !== false : true;
      const r = resolveCost({ u, category: node.category, declaredTier: declaredTier(node), book, currency: limits.currency, dispatched });
      if (r.deprecated && !deprecationWarned) {
        deprecationWarned = true;
        safeEmit('usage:deprecated', { nodeId: node.nodeId, message: 'reportUsage({cost: number}) is read as major units of the budget currency; report { cost: { amountMinor, currency } } (owner decision D2)' });
      }
      const charge = {
        nodeId: node.nodeId, attemptNumber: rec?.attemptNumber ?? null, category: node.category,
        tokensIn: u?.tokensIn ?? null, tokensOut: u?.tokensOut ?? null,
        toolCalls: u?.toolCalls ?? (node.category === 'TYPED_TOOL' && dispatched && !late ? 1 : 0),
        tier: r.tier, provider: u?.provider ?? null, model: u?.model ?? node.config?.model ?? null, hosts: Array.isArray(u?.hosts) ? [...u.hosts] : [],
        cost: r.cost, outcome: rec?.outcome ?? null, stepIndex: null, ...(late ? { late: true } : {}), ...(tok?.key ? { branch: tok.key } : {}),
        ...(u?.usageInvalid ? { usageInvalid: u.usageInvalid } : {}),
        ...(u?.toolCallsInvalid ? { toolCallsInvalid: u.toolCallsInvalid } : {}),
      };
      if (!late) meter.attempts++;
      meter.charge(charge);
      // what-if: an upper bound of what a stopped call spent, not a measurement
      if (!late && rec?.[CUT_UNKNOWN]) {
        const x = rec[CUT_UNKNOWN];
        meter.charge({ tokensIn: null, tokensOut: null, toolCalls: 0, tier: charge.tier, cost: { state: 'unknown', reason: x.reason }, ...(x.counts ? { usageInvalid: `token counts: ${x.reason}`, toolCallsInvalid: `tool calls: ${x.reason}` } : {}) });
      }
      for (const s of tok?.shares || []) s.charge(charge);
      attemptCharges.push(charge);
      buf.charge = charge; buf.charged = true;
      if (rec && !late) rec.charge = charge;
      return charge;
    };

    /** A token: one path of control through the graph. The root token's steps are the run's; a branch token's are its
     *  own until its fork merges them. */
    const makeToken = (parent, { key = '', joinNodeId = null, signal: sig = signal, shares = [] } = {}) => {
      const tok = {
        key, isRoot: !parent, joinNodeId, signal: sig, shares,
        steps: parent ? [] : steps,
        transcript: parent ? parent.transcript : 'Objective:\n' + resolvedObjective + '\n',
        lastOutput: parent ? parent.lastOutput : '', lastRole: parent ? parent.lastRole : null,
        joinInput: null,
        // budgets.rounds is counted per token (path of control): a branch starts with the round count of the token that
        // forked it and counts its own back edges; after a join the token goes on with the highest count of its branches
        rounds: parent ? parent.rounds : 1,
      };
      tok.cancelled = parent ? () => runCancelled() || !!(tok.signal && tok.signal.aborted) : runCancelled;
      tok.ctl = {
        ...ctl,
        decide: async (request, o) => {
          const p = ctl.acquire(tok); if (p) await p;
          try { return await ctl.decide(request, o); } finally { ctl.release(tok); }
        },
      };
      return tok;
    };

    /** The executor of a BOUNDED_SUBLOOP node the engine runs itself (subloop.js); falls back to a bound host executor
     *  when the resolver does not know the child. */
    const subloopExecutor = (node, tok, key) => async (_n, input, actx) => {
      const childDepth = subloopDepth + 1;
      const limit = depthLimitFor(node, subloopDepthLimit);
      if (childDepth > limit) throw new SubloopError(`subloop at '${node.nodeId}' would run at depth ${childDepth}, above its depth limit of ${limit} (maxRecursionDepth)`, 'SUBLOOP_DEPTH');
      const got = await resolveChild(resolver, node, childDepth);
      if (!got) {
        if (key) return this.executors[key](node, input, actx);
        throw new SubloopError(`subloop '${subloopRefOf(node).ref}' at '${node.nodeId}' could not be resolved`, 'SUBLOOP_UNRESOLVED');
      }
      const child = got.definition;
      checkChild(node, child);
      const left = tokenRemaining(tok);
      // the recording keeps what this token had left at dispatch (the carve is a function of it), so a what-if can tell
      // whether the child would have had the same budget
      const rec = actx[ATTEMPT];
      if (rec) rec.remaining = Object.fromEntries(CARVE_KEYS.map((k) => [k, left[k] ?? null]));
      const cb = childBudget(node, child, left, limits.currency);
      if (cb.refused) throw new BudgetExhaustedError(`subloop at '${node.nodeId}': ${cb.refused}`, 'cost');
      const ci = childInput(node, resolvedObjective, params);
      const basePolicy = unwrapPolicy(this.gatewayPolicy);
      const runner = new GraphRunner({ executors: this.executors, gatewayPolicy: basePolicy, tokenCounter: this.tokenCounter, now, sleep: this.sleep, cancelGraceMs: this.cancelGraceMs, pricingBook: book, tierOf: tierFn, maxParallel: this.maxParallel, clock: this.clock });
      // the child's limits are the carve (what this token had left, its branch share included); a shared pool above
      // this run (an experiment) is consulted by the child too, but charged once, by this run, when the subloop step ends
      const pool = budgetPool ? {
        ...(budgetPool.remaining ? { remaining: () => budgetPool.remaining() } : {}),
        ...(budgetPool.reserve ? { reserve: (estimate) => budgetPool.reserve({ ...estimate, subloop: node.nodeId, depth: childDepth }) } : {}),
      } : null;
      safeEmit('subloop:started', { nodeId: node.nodeId, ref: got.ref, depth: childDepth, ...(tok.key ? { branch: tok.key } : {}) });
      const res = await runner.run(child, ci.objective, {
        hardCap, params: ci.params, budget: cb, signal: actx.signal, control: ctl,
        emit: (type, data) => safeEmit('subloop:event', { nodeId: node.nodeId, depth: childDepth, type, data }),
        authorize, visitCap, nodeVisitCap, idempotencyKeyBase: `${idempotencyKeyBase}:${node.nodeId}:${visits[node.nodeId]}`,
        budgetPool: pool, maxParallel, resolveSubloop: resolver, subloopDepth: childDepth, subloopDepthLimit: limit,
        gate, turnScope: `${SUB}${turnScope}${node.nodeId}${SEP}${visits[node.nodeId]}${SEP}${actx.attempt}\u0002`,
      });
      const cs = res.usage?.steps ?? res.steps.length;
      childSteps += cs;
      if (rec) { rec.childSteps = cs; rec.childStop = { kind: res.stop?.kind ?? null, dimension: res.stop?.dimension ?? null }; }
      actx.reportUsage(childUsage(res));
      const state = childTerminalState(child, res);
      const info = { ref: got.ref, depth: childDepth, runState: state, steps: res.steps.length, stoppedBecause: res.stoppedBecause, totalCostMinor: res.totalCostMinor, currency: res.currency };
      actx[NOTE]?.(info);
      safeEmit('subloop:finished', { nodeId: node.nodeId, ...info });
      const mapped = mapChildState(node, state);
      if (mapped === 'SUCCEEDED') return childOutput(node, res);
      const msg = `subloop '${got.ref}' ended ${state}: ${res.stoppedBecause}${res.stop?.detail && !String(res.stoppedBecause).includes(res.stop.detail) ? `: ${res.stop.detail}` : ''}`;
      // a child that could not run a subloop of its own (depth, resolution, authority) fails the same way on a retry
      if (res.stop?.subloopError && !['FAILED_SIDE_EFFECTS_POSSIBLE', 'TARGET_STATE_UNKNOWN', 'STOPPED_BUDGET'].includes(mapped)) throw new SubloopError(msg, res.stop.subloopError, mapped === 'STOPPED_POLICY' || mapped === 'CANCELLED' || mapped === 'FAILED_SAFE' ? mapped : null);
      if (mapped === 'STOPPED_BUDGET') throw new BudgetExhaustedError(msg, BUDGET_DIMENSIONS.has(res.stop?.dimension) ? res.stop.dimension : undefined);
      if (mapped === 'STOPPED_POLICY') throw new PolicyBoundaryError(msg);
      if (mapped === 'FAILED_SIDE_EFFECTS_POSSIBLE') throw new SideEffectsPossibleError(msg);
      if (mapped === 'TARGET_STATE_UNKNOWN') throw new TargetStateUnknownError(msg);
      throw new SubloopFailedError(msg, mapped); // CANCELLED, an explicit FAILED_SAFE, or null: the node's own mapping
    };

    /** Splits `tok` at a PARALLEL / INCLUSIVE gateway, runs the branches (at most maxParallel at once) and joins them.
     *  Returns { stop } when a branch stopped the run, else { joinInput }. */
    const fork = async (tok, node, gateway, picked) => {
      const k = picked.picks.length;
      const limit = positiveInt(gateway.maxParallel) ?? runMaxParallel;
      const forkAc = new AbortController();
      const base = tokenRemaining(tok);
      const visit = visits[node.nodeId] || 0;
      const branches = picked.picks.map((p, i) => {
        const lim = {};
        for (const d of ['steps', 'tokens', 'costMinor', 'toolCalls']) lim[d] = base[d] == null ? null : Math.floor(base[d] / k) + (i < base[d] % k ? 1 : 0);
        const b = makeToken(tok, { key: branchKey(tok.key, gateway.gatewayId, visit, p.index), joinNodeId: gateway.joinNodeId, signal: anySignal([tok.signal, forkAc.signal]), shares: [...tok.shares, new Share(lim)] });
        b.pick = p;
        b.onStop = (r) => { if (!forkAc.signal.aborted) forkAc.abort(new Error(`branch '${b.key}' stopped: ${r.reason}`)); };
        return b;
      });
      safeEmit('fork', { nodeId: node.nodeId, gatewayId: gateway.gatewayId, gatewayType: gatewayTypeOf(gateway), branches: branches.map((b) => ({ branch: b.key, label: b.pick.outcome?.label ?? null, toNodeId: b.pick.edge.toNodeId })), maxParallel: limit, ...(tok.key ? { branch: tok.key } : {}) });
      const results = new Array(k);
      let nextIdx = 0;
      const worker = async () => {
        while (nextIdx < k) {
          const i = nextIdx++;
          const b = branches[i];
          if (forkAc.signal.aborted || tok.cancelled()) { results[i] = { kind: 'cancelled', reason: 'cancelled', notStarted: true }; continue; }
          const target = byId.get(b.pick.edge.toNodeId);
          let r;
          if (!target) r = { kind: 'dead-end', reason: `edge '${b.pick.edge.edgeId}' points at unknown node`, nodeId: node.nodeId };
          else { safeEmit('edge', { edgeId: b.pick.edge.edgeId, fromNodeId: node.nodeId, toNodeId: target.nodeId, branch: b.key }); try { r = await walk(b, target, b.pick.edge.edgeId); } catch (e) { r = { kind: 'failure', reason: `branch '${b.key}' failed: ${e?.message ?? e}`, nodeId: node.nodeId, state: 'FAILED_SAFE', message: String(e?.message ?? e) }; } }
          results[i] = r;
          if (r.kind !== 'joined' && !forkAc.signal.aborted) forkAc.abort(new Error(`branch '${b.key}' stopped: ${r.reason}`));
        }
      };
      await Promise.all(Array.from({ length: Math.min(limit, k) }, worker));
      // merge in branch order: steps (indices assigned now), transcript, outputs of the branches
      const forkTranscript = tok.transcript;
      for (const b of branches) {
        for (const s of b.steps) {
          if (tok.isRoot) { s.index = tok.steps.length; const c = stepCharge.get(s); if (c) c.stepIndex = s.index; }
          tok.steps.push(s);
        }
        tok.transcript += b.transcript.slice(forkTranscript.length);
      }
      // the stop that ends the run: the first (in branch order) branch that stopped on its own; siblings it cancelled
      // are not stops of their own, but one left in flight on an external effect makes the outcome unconfirmed
      const real = results.map((r, i) => ({ r, i })).filter(({ r }) => r.kind !== 'joined' && r.kind !== 'cancelled');
      const cancelledStops = results.filter((r) => r.kind === 'cancelled');
      const unsafe = cancelledStops.find((r) => r.inFlight && r.inFlight.settled === false && EXTERNAL.has(r.inFlight.sideEffectClass));
      if (real.length) {
        const first = { ...real[0].r, branch: branches[real[0].i].key };
        if (unsafe && first.state !== 'TARGET_STATE_UNKNOWN') {
          return { stop: { kind: 'failure', reason: `${first.reason}; a sibling branch was stopped with '${unsafe.inFlight.nodeId}' (${unsafe.inFlight.sideEffectClass}) still in flight`, nodeId: unsafe.inFlight.nodeId, state: 'TARGET_STATE_UNKNOWN', message: `sibling of a failed branch did not stop: ${first.reason}`, branch: first.branch, cause: first } };
        }
        return { stop: first };
      }
      if (cancelledStops.length) return { stop: unsafe || cancelledStops.find((r) => r.inFlight) || cancelledStops[0] };
      tok.lastOutput = branches.map((b) => b.lastOutput);
      tok.lastRole = null;
      tok.rounds = Math.max(tok.rounds, ...branches.map((b) => b.rounds));
      return { joinInput: branches.map((b) => ({ branchId: b.key, label: b.pick.outcome?.label ?? null, toNodeId: b.pick.edge.toNodeId, output: b.lastOutput, role: b.lastRole })) };
    };

    /** A branch's stop takes effect on its siblings at once (its fork aborts them before any other branch moves), as
     *  on the JVM, where a branch runs until it waits: a sibling that has not dispatched yet never does. */
    const stopped = (tok, r) => {
      // every budget or cap stop decision with its time and sequence number (a what-if tells its own stops from the recorded ones)
      if (r && (r.kind === 'budget' || r.kind === 'cap')) budgetStops.push({ atMs: now(), seq: gate.seq(), kind: r.kind, reason: r.reason ?? null, dimension: r.dimension ?? null, nodeId: r.nodeId ?? null, branch: tok.key || null });
      timeline?.stopped?.(r, tok);
      if (tok.onStop && r && r.kind !== 'joined') tok.onStop(r);
      return r;
    };
    /** Moves `tok` from `start` until it ends the run (returns the stop) or, for a branch token, reaches its join
     *  (returns { kind: 'joined' }). */
    const walk = async (tok, start, via = null) => {
      let current = start;
      let viaEdgeId = via; // the edge the walk crossed to reach `current` (RunProgress node_entered, WP-16)
      while (current) {
        // (awaited only when there is something to wait for: an idle turn would let concurrent branches overtake this one)
        const cp = tok.ctl.checkpoint(tok);
        if (cp && typeof cp.then === 'function') await cp;
        if (tok.cancelled()) return stopped(tok, { kind: 'cancelled', reason: 'cancelled' });
        const node = current;
        if (tok.joinNodeId && node.nodeId === tok.joinNodeId) return { kind: 'joined' };

        // liveness (runtime-01): every visit counts, passthrough included, and the loop yields to the event loop
        hops++;
        if (hops % YIELD_EVERY_HOPS === 0) {
          // a turn of its own (always a macrotask: a yield to the event loop)
          gate.claim();
          await gate.turn(`${turnScope}yield${SEP}${tok.key}${SEP}${hops}`);
          if (tok.cancelled()) return stopped(tok, { kind: 'cancelled', reason: 'cancelled' });
        }
        if (hops > maxVisits) return stopped(tok, { kind: 'cap', reason: `hit visit cap (${maxVisits} node visits)`, dimension: 'visits', nodeId: node.nodeId });
        safeEmit('node:entered', { nodeId: node.nodeId, category: node.category, viaEdgeId, start: node.nodeId === def.startNodeId, terminal: terminals.has(node.nodeId), ...(tok.key ? { branch: tok.key } : {}) });
        // a timeline replay reaches this check point when the recorded run did (time spent in hooks included)
        // (only a wait that is needed is awaited: an extra turn would reorder concurrent branches at the same instant)
        if (timeline) { const w = timeline.until('hop', node.nodeId, tok.key); if (w) { await w; if (tok.cancelled()) return stopped(tok, { kind: 'cancelled', reason: 'cancelled' }); } }
        check('hop', node.nodeId, tok);
        // wall clock is checked on every hop (a passthrough cycle cannot outrun it); arriving at a terminal is not a new step
        if (!terminals.has(node.nodeId) && (replayWall?.aborted || clockWall())) return stopped(tok, { kind: 'budget', reason: 'budget:wall', dimension: 'wall' });

        if (node.config?.passthrough) {
          timeline?.passed?.('hop', node.nodeId, tok.key);
          visits[node.nodeId] = (visits[node.nodeId] || 0) + 1;
          if (visits[node.nodeId] > maxNodeVisits) return stopped(tok, { kind: 'cap', reason: `hit per-node visit cap (${maxNodeVisits}) at '${node.nodeId}'`, dimension: 'visits', nodeId: node.nodeId });
          safeEmit('node:passed', { nodeId: node.nodeId, round: visits[node.nodeId], ...(tok.key ? { branch: tok.key } : {}) });
        } else {
          if (stepsDone >= hardCap) return stopped(tok, { kind: 'cap', reason: `hit step cap (${hardCap})`, dimension: 'steps' });
          const pre = preCheck(node, tok);
          if (pre) return stopped(tok, budgetStopOf(pre));
          timeline?.passed?.('hop', node.nodeId, tok.key);
          const key = resolveExecutorKey(node, this.executors);
          const engineSubloop = isSubloopNode(node) && !!resolver;
          if (!key && !engineSubloop) return stopped(tok, { kind: 'failure', reason: `no executor for node '${node.nodeId}'`, nodeId: node.nodeId, state: 'FAILED_SAFE', message: 'no executor bound' });

          visits[node.nodeId] = (visits[node.nodeId] || 0) + 1;
          if (visits[node.nodeId] > maxNodeVisits) return stopped(tok, { kind: 'cap', reason: `hit per-node visit cap (${maxNodeVisits}) at '${node.nodeId}'`, dimension: 'visits', nodeId: node.nodeId });
          // the branches of the last join reach the first node that runs after it (a passthrough join hands them on)
          const joinInput = tok.joinInput; tok.joinInput = null;
          const role = node.config?.role || node.config?.name || node.nodeId;
          const system = Params.substitute(node.config?.systemPrompt ?? node.explanation ?? '', params);
          const user = tok.transcript + `\nProduce your contribution as ${role}.`;
          const input = {
            objective: resolvedObjective, params, role, system, user, transcript: tok.transcript, last: tok.lastOutput, lastRole: tok.lastRole,
            outputs: { ...outputs }, round: visits[node.nodeId], stepIndex: stepsDone,
            ...(joinInput ? { branches: joinInput } : {}), ...(tok.key ? { branch: tok.key } : {}),
          };

          if (authorize) {
            let ok; let authAsync = false;
            // an asynchronous answer is observed in an engine turn of its own (clock.js TurnGate)
            try { ok = authorize(node, { steps, usage: snapshot(), ...(tok.key ? { branch: tok.key } : {}) }); if (ok && typeof ok.then === 'function') { authAsync = true; ok = await gate.gated(ok, `${turnScope}auth${SEP}${node.nodeId}${SEP}${tok.key}${SEP}${visits[node.nodeId]}`); } } catch (e) {
              check('auth', node.nodeId, tok, { ok: false, error: String(e?.message ?? e), ...(authAsync ? { async: true } : {}) });
              return stopped(tok, { kind: 'policy', reason: `policy: authorize failed at '${node.nodeId}': ${e?.message ?? e}`, nodeId: node.nodeId, hook: 'authorize' });
            }
            check('auth', node.nodeId, tok, { ok: !!ok, ...(authAsync ? { async: true } : {}) });
            if (!ok) return stopped(tok, { kind: 'policy', reason: `policy: node '${node.nodeId}' not authorised`, nodeId: node.nodeId });
          }

          safeEmit('node:started', { nodeId: node.nodeId, category: node.category, stepIndex: tok.isRoot ? steps.length : null, round: visits[node.nodeId], role, model: node.config?.model ?? null, ...(tok.key ? { branch: tok.key } : {}) });
          const waiting = WAITING.has(node.category);
          if (waiting) {
            // one human prompt at a time: a branch waits here while another branch's prompt is open
            const p = ctl.acquire(tok); if (p) await p;
            ctl.enter('WAITING_USER', `Waiting for ${node.category === 'HUMAN_DECISION' ? 'a decision' : 'an event'} at '${node.nodeId}'.`, node.nodeId);
          }

          // usage is reported per attempt (ctx.reportUsage is bound to the attempt by #attempt) and charged when the attempt
          // ends, whatever its outcome (runtime-06); a report after that is charged as it arrives
          const report = (buf, rec) => (u = {}) => {
            if (closed) { late('reportUsage', { nodeId: node.nodeId }); return; }
            if (!u || typeof u !== 'object') return;
            // every report is kept with its time (the recording replays it then), checked as it is charged: a rejected
            // value is kept as the rejection (usageInvalid / toolCallsInvalid), which mergeUsage passes on
            const m = mergeUsage(null, u);
            rec.reports?.push({ atMs: now(), seq: gate.seq(), usage: m, ...(rec[ABORTED]?.() ? { afterAbort: true } : {}), ...(buf.charged ? { late: true } : {}) });
            // charged as it arrives, in an engine turn of its own (clock.js TurnGate)
            if (buf.charged) {
              const k = buf.lateN = (buf.lateN || 0) + 1;
              gate.observe(`late${SEP}${rec.aid}${SEP}${k}`, () => { if (closed) { late('reportUsage', { nodeId: node.nodeId }); return; } chargeAttempt(node, { u: m }, rec, null, true, tok); });
              return;
            }
            buf.u = mergeUsage(buf.u, u);
          };
          const ctx = {
            signal: tok.signal, params, objective: resolvedObjective, node, round: visits[node.nodeId], role, now, emit: safeEmit,
            idempotencyKey: node.idempotencyMode === 'IDEMPOTENT_WITH_KEY' ? `${idempotencyKeyBase}:${node.nodeId}:${visits[node.nodeId]}` : null,
            get usage() { return snapshot(); }, get remaining() { return tokenRemaining(tok); }, outputs,
            reportUsage: () => {}, subloopDepth, ...(tok.key ? { branch: tok.key } : {}),
            // streamed output (RunProgress step_delta, WP-16): a chunk of this step's text as it is produced; the full
            // output still arrives as the executor's return value
            delta: (text) => { if (text == null || text === '') return; safeEmit('step:delta', { nodeId: node.nodeId, stepIndex: input.stepIndex, text: String(text), ...(tok.key ? { branch: tok.key } : {}) }); },
          };
          const charging = {
            report,
            charge: (buf, rec) => chargeAttempt(node, buf, rec, null, false, tok),
            // between retries: a dispatch needs room in every dimension (and a known cost under a money cap)
            recheck: () => { check('retry', node.nodeId, tok); return preCheck(node, tok, true); },
            runCancelled,
            branch: tok.key || null, gate, scope: turnScope,
            addChildSteps: (n) => { if (Number.isSafeInteger(n) && n > 0) childSteps += n; },
            // a timeline replay dispatches each attempt and re-checks a retry when the recorded run did, and times attempts
            // out where the recording says (replay mode) instead of on a timer
            ...(timeline ? {
              beforeStart: () => timeline.attemptStart(node.nodeId, tok.key), beforeRecheck: () => timeline.until('retry', node.nodeId, tok.key),
              passed: (k) => timeline.passed?.(k, node.nodeId, tok.key),
              recordedTimeouts: !!timeline.recordedTimeouts,
            } : {}),
          };

          const exec = engineSubloop ? subloopExecutor(node, tok, key) : this.executors[key];
          let run;
          try {
            run = await this.#attempt(node, exec, input, ctx, attempts, now, tok.signal, tok.ctl, tok.cancelled, wallAc.signal, wallExpired, charging);
          } finally {
            if (waiting) {
              // HUMAN_DECISION_SUPPLIED only when the human/event node actually produced a result (runtime-14)
              if (run && !run.cancelled) {
                const outcome = run.error || run.wall ? (run.timedOut ? 'TIMED_OUT' : run.wall ? 'NOT_SUPPLIED' : 'DISMISSED') : 'SUPPLIED';
                ctl.enter('RUNNING', outcome !== 'SUPPLIED' ? `Node '${node.nodeId}' ended without a decision (${outcome.toLowerCase()}); resuming to stop.` : `Node '${node.nodeId}' resolved; resuming.`, node.nodeId, { humanDecision: outcome, category: node.category });
                if (run.error) safeEmit(outcome === 'TIMED_OUT' ? 'human:timedOut' : 'human:dismissed', { nodeId: node.nodeId, message: run.error.message });
                else if (run.wall && run.timedOut) safeEmit('human:timedOut', { nodeId: node.nodeId, message: run.message });
              }
              ctl.release(tok);
            }
          }
          if (run.wall) return stopped(tok, { kind: 'budget', reason: 'budget:wall', dimension: 'wall', nodeId: node.nodeId, inFlight: { nodeId: node.nodeId, sideEffectClass: node.sideEffectClass, settled: run.settled !== false } });
          if (run.budget) return stopped(tok, budgetStopOf(run.budget, node.nodeId));
          if (run.cancelled) return stopped(tok, { kind: 'cancelled', reason: 'cancelled', inFlight: { nodeId: node.nodeId, sideEffectClass: node.sideEffectClass, settled: run.settled } });
          if (run.error) {
            const e = run.error;
            const state = failureState(def, node, e, run);
            const kind = state === 'STOPPED_POLICY' ? 'policy' : 'failure';
            const dimension = state === 'STOPPED_BUDGET' && BUDGET_DIMENSIONS.has(e?.dimension) ? e.dimension : undefined;
            safeEmit('node:failed', { nodeId: node.nodeId, stepIndex: input.stepIndex, message: e.message, state, ...(tok.key ? { branch: tok.key } : {}) });
            return stopped(tok, { kind, reason: `node failed: ${node.nodeId}: ${e.message}`, nodeId: node.nodeId, state, message: e.message, dimension, dispatched: !run.notDispatched, settled: run.settled !== false, ...(e instanceof SubloopError ? { subloopError: e.code } : {}) });
          }

          const output = typeof run.output === 'string' ? run.output.trim() : run.output;
          const su = run.buf.u || {};
          let tIn = su.tokensIn ?? null, tOut = su.tokensOut ?? null, est = su.estimated ?? (su.measured != null ? !su.measured : null);
          let counted = null;
          if (this.tokenCounter && tIn == null && tOut == null) {
            let tk; let countAsync = false;
            try {
              tk = this.tokenCounter(node, input, output);
              if (tk && typeof tk.then === 'function') { countAsync = true; tk = await gate.gated(tk, `count${SEP}${run.rec.aid}`); }
            } catch (e) {
              run.rec.counted = { error: String(e?.message ?? e), ...(countAsync ? { async: true } : {}) };
              chargeAttempt(node, run.buf, run.rec, null, false, tok); // the attempt ran: its spend counts even though the run stops
              return stopped(tok, { kind: 'failure', reason: `token counter failed at '${node.nodeId}': ${e?.message ?? e}`, nodeId: node.nodeId, state: 'FAILED_SAFE', message: String(e?.message ?? e), hook: 'tokenCounter' });
            }
            run.rec.counted = { result: tk ? { inputTokens: tk.inputTokens, outputTokens: tk.outputTokens, estimated: tk.estimated } : null, ...(countAsync ? { async: true } : {}) };
            if (tk) { tIn = tk.inputTokens; tOut = tk.outputTokens; est = tk.estimated; counted = { tokensIn: tIn, tokensOut: tOut, estimated: tk.estimated }; }
          }
          const charge = chargeAttempt(node, run.buf, run.rec, counted, false, tok);
          if (counted) { tIn = charge.tokensIn ?? null; tOut = charge.tokensOut ?? null; } // only the counts that passed the check
          charge.stepIndex = tok.isRoot ? steps.length : null;
          const c = charge.cost;

          const step = {
            index: tok.isRoot ? steps.length : null, nodeId: node.nodeId, role, category: node.category, model: su.model ?? node.config?.model ?? null, output,
            tokensIn: tIn, tokensOut: tOut,
            // cost: legacy major-unit number of measured spend (null when none); costMinor/currency/costState are authoritative
            cost: c.state === 'priced' && c.minor > 0 ? (limits.currency ? toMajor(c.minor, limits.currency) : c.minor) : null,
            costMinor: c.state === 'priced' ? c.minor : c.state === 'free' ? 0 : null, currency: limits.currency ?? null,
            ...(c.state === 'priced' ? { costMicro: costMicroOf(c) } : {}),
            costState: c.state, costSource: c.source ?? null, costReason: c.reason ?? null,
            tier: charge.tier, provider: charge.provider,
            toolCalls: su.toolCalls ?? (node.category === 'TYPED_TOOL' ? 1 : null),
            ...(node.category === 'TYPED_TOOL' ? { toolId: node.implementation?.capabilityId ?? node.implementation?.slotId ?? node.nodeId, hosts: charge.hosts } : {}),
            durationMs: run.durationMs, estimated: est ?? true, round: visits[node.nodeId], attempt: run.attempt,
            ...(tok.key ? { branch: tok.key } : {}), ...(run.buf.subloop ? { subloop: run.buf.subloop } : {}),
            // a rejected usage report (LOOP-USAGE-INVALID) stays on the step, so a recording replays it as rejected
            ...(charge.usageInvalid ? { usageInvalid: charge.usageInvalid } : {}), ...(charge.toolCallsInvalid ? { toolCallsInvalid: charge.toolCallsInvalid } : {}),
          };
          stepCharge.set(step, charge);
          tok.steps.push(step); stepsDone++;
          for (const s of tok.shares) s.used.steps++;
          outputs[node.nodeId] = output;
          if (node.category === 'VERIFIER') {
            const passed = output === true || (output && typeof output === 'object' && (output.passed === true || output.ok === true));
            verifierResults[node.nodeId] = { passed: !!passed, stepIndex: step.index, output };
            safeEmit('verifier', { nodeId: node.nodeId, passed: !!passed });
          }
          safeEmit('node:finished', { step });
          safeEmit('budget', snapshot());
          if (onStep) {
            try {
              const x = onStep(step);
              if (x && typeof x.then === 'function') { run.rec.onStepAsync = true; await gate.gated(x, `onStep${SEP}${run.rec.aid}`); }
            } catch (e) {
              hookErrors.push({ hook: 'onStep', nodeId: node.nodeId, message: String(e?.message ?? e) });
              safeEmit('hook:error', { hook: 'onStep', nodeId: node.nodeId, message: String(e?.message ?? e) });
            }
          }
          tok.transcript += `\n${role}:\n${stepOutputText(output)}\n`;
          tok.lastOutput = output; tok.lastRole = role;
          // §18: limits are checked again after the step receipt, so an overrunning step (the terminal one included)
          // stops the run instead of ending it as a success (runtime-04, analytics-03)
          if (timeline) { const w = timeline.until('post', node.nodeId, tok.key); if (w) await w; }
          check('post', node.nodeId, tok);
          const post = meter.exhausted('post');
          if (post) return stopped(tok, budgetStopOf(post, node.nodeId));
          timeline?.passed?.('post', node.nodeId, tok.key);
        }

        if (terminals.has(node.nodeId)) {
          if (!tok.isRoot) return stopped(tok, { kind: 'dead-end', reason: `branch '${tok.key}' reached terminal '${node.nodeId}' before its join '${tok.joinNodeId}'`, nodeId: node.nodeId });
          return stopped(tok, { kind: 'end', reason: 'reached end', terminalNodeId: node.nodeId });
        }

        const outgoing = (def.edges || []).filter((e) => e.fromNodeId === node.nodeId);
        const gwId = outgoing.find((e) => e.gatewayId)?.gatewayId;
        const gateway = gwId ? (def.gateways || []).find((g) => g.gatewayId === gwId) || null : null;
        const gctx = { node, gateway, output: tok.lastOutput, outgoing, language: def.conditionLanguage ?? null, scope: makeScope({ output: tok.lastOutput, params, round: visits[node.nodeId] || 0, usage: snapshot() }), ...(tok.key ? { branch: tok.key } : {}) };

        if (gateway && isForkGateway(gateway)) {
          // fork/join (WP-14, owner decision D7)
          const type = gatewayTypeOf(gateway);
          if (!gateway.joinNodeId || !byId.has(gateway.joinNodeId)) return stopped(tok, { kind: 'failure', reason: `gateway '${gateway.gatewayId}' is ${type} but declares no joinNodeId that is a node`, nodeId: node.nodeId, state: 'FAILED_SAFE', message: `${type} gateway without a join` });
          let picked;
          try { picked = chooseAllWith(this.gatewayPolicy, gctx); } catch (e) {
            return stopped(tok, { kind: 'failure', reason: `gateway error at '${node.nodeId}': ${e.message}`, nodeId: node.nodeId, state: 'FAILED_SAFE', message: e.message });
          }
          if (!picked || !picked.picks.length) return stopped(tok, { kind: 'dead-end', reason: `gateway gap: no outcome matched at '${gateway.gatewayId}'`, nodeId: node.nodeId, gap: true });
          safeEmit('gateway', {
            nodeId: node.nodeId, gatewayId: gateway.gatewayId, gatewayType: type, edgeIds: picked.picks.map((p) => p.edge.edgeId), labels: picked.picks.map((p) => p.outcome?.label ?? p.edge.label ?? null),
            via: picked.via, toNodeIds: picked.picks.map((p) => p.edge.toNodeId), reason: picked.reason ?? null, ...(tok.key ? { branch: tok.key } : {}),
          });
          const f = await fork(tok, node, gateway, picked);
          if (f.stop) return stopped(tok, f.stop);
          safeEmit('join', { nodeId: gateway.joinNodeId, gatewayId: gateway.gatewayId, branches: f.joinInput.map((b) => b.branchId), ...(tok.key ? { branch: tok.key } : {}) });
          tok.joinInput = f.joinInput;
          viaEdgeId = null; // the join is reached by every branch, not by one edge
          current = byId.get(gateway.joinNodeId);
          continue;
        }

        let picked;
        try {
          picked = this.gatewayPolicy.choose(gctx);
        } catch (e) {
          return stopped(tok, { kind: 'failure', reason: `gateway error at '${node.nodeId}': ${e.message}`, nodeId: node.nodeId, state: 'FAILED_SAFE', message: e.message });
        }
        if (!picked) {
          const reason = gateway ? `gateway gap: no outcome matched at '${gateway.gatewayId}'` : outgoing.length ? `ambiguous outgoing edges at '${node.nodeId}'` : 'no outgoing edge';
          return stopped(tok, { kind: 'dead-end', reason, nodeId: node.nodeId, gap: !!gateway });
        }
        if (gateway || outgoing.length > 1) {
          safeEmit('gateway', {
            nodeId: node.nodeId, gatewayId: gateway?.gatewayId ?? null, edgeId: picked.edge.edgeId, label: picked.outcome?.label ?? picked.edge.label ?? null,
            via: picked.via, alternatives: outgoing.filter((e) => e.edgeId !== picked.edge.edgeId).map((e) => e.edgeId), toNodeId: picked.edge.toNodeId,
            reason: picked.reason ?? null, // WP-03
            ...(tok.key ? { branch: tok.key } : {}),
          });
        }
        // budgets.rounds (owner decision D2 amendment, consumers-15): a traversal back to an already visited node starts a
        // new round; the round that would exceed the bound never starts
        if (backEdgeIds.has(picked.edge.edgeId)) {
          if (limits.rounds != null && tok.rounds + 1 > limits.rounds) return stopped(tok, { kind: 'budget', reason: stopReasonFor('rounds'), dimension: 'rounds', nodeId: node.nodeId, edgeId: picked.edge.edgeId, ...(tok.key ? { branch: tok.key } : {}) });
          tok.rounds++; meter.rounds = Math.max(meter.rounds, tok.rounds);
        }
        safeEmit('edge', { edgeId: picked.edge.edgeId, fromNodeId: node.nodeId, toNodeId: picked.edge.toNodeId, ...(tok.key ? { branch: tok.key } : {}) });
        viaEdgeId = picked.edge.edgeId;
        current = byId.get(picked.edge.toNodeId);
        if (!current) return stopped(tok, { kind: 'dead-end', reason: `edge '${picked.edge.edgeId}' points at unknown node`, nodeId: node.nodeId });
      }
      return stopped(tok, { kind: 'dead-end', reason: 'no outgoing edge' });
    };

    const last = await walk(makeToken(null), startNode);
    // a timeline replay ends the run when the recorded run ended (time spent after its last turn included)
    if (timeline?.end) { const w = timeline.end(); if (w) await w; }
    return finish(last);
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
  async #attempt(node, exec, input, ctx, attempts, now, signal, control, cancelled, wallSignal = null, wallExpired = () => false, charging = null) {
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
    // engine turns (clock.js TurnGate): every resume after a wait is observed through the run's gate
    const gate = charging?.gate || new TurnGate({ clock: this.clock, now });
    const scope = charging?.scope || '';
    for (let n = 0; ; n++) {
      if (cancelled()) return { cancelled: true, settled: true };
      // a timeline replay dispatches the attempt when the recorded one started
      const startWait = charging?.beforeStart ? charging.beforeStart() : null;
      if (startWait) { await startWait; if (cancelled()) return { cancelled: true, settled: true }; }
      const rec = {
        nodeId: node.nodeId, attemptNumber: attempts.filter((a) => a.nodeId === node.nodeId).length + 1, startedAtMs: now(), nodeCategory: node.category,
        outcome: null, endedAtMs: null, idempotencyKeyUsed: ctx.idempotencyKey ?? null, sideEffectClass: node.sideEffectClass ?? null,
        dispatched: true, settled: true,
        // the timeline of the attempt (absolute on the run's clock): when its executor returned or threw (raisedAtMs),
        // when the runner aborted it (timeout, cancel, wall: abortedAtMs), when its executor settled, and every usage report
        branch: charging?.branch ?? null, raisedAtMs: null, abortedAtMs: null, settledAtMs: null, reports: [],
        startSeq: gate.seq(),
      };
      // the attempt's identity in turn ids
      rec.aid = `${scope}${node.nodeId}${SEP}${charging?.branch || ''}${SEP}${rec.attemptNumber}`;
      const tid = (k) => `${k}${SEP}${rec.aid}`;
      attempts.push(rec);
      const buf = { u: null, charged: false };
      const charge = () => { if (charging && !buf.charged) charging.charge(buf, rec); };
      const started = now();
      const attemptAc = new AbortController();
      // when the attempt's own signal aborted (before the executor's own abort listeners run)
      attemptAc.signal.addEventListener('abort', () => { rec.abortSignalAtMs = now(); rec.abortSeq = gate.seq(); }, { once: true });
      const linkAbort = () => attemptAc.abort(signal?.reason);
      if (signal) { if (signal.aborted) linkAbort(); else signal.addEventListener('abort', linkAbort, { once: true }); }
      let cancelTimer = () => {}; let settled = false;
      // `settled` is the engine's view: the executor's end observed in a turn (settledP); settledAtMs/settleSeq record
      // when the executor itself settled
      rec[ABORTED] = () => attemptAc.signal.aborted;
      const reportUsage = charging ? charging.report(buf, rec) : ctx.reportUsage;
      let timeoutNow = null;
      const p = Promise.resolve().then(() => exec(node, input, {
        ...ctx, signal: attemptAc.signal, attempt: n + 1, reportUsage, [NOTE]: (info) => { buf.subloop = info; rec.subloop = info; },
        [ATTEMPT]: rec, [CHILD_STEPS]: charging?.addChildSteps ?? null, [TIMEOUT_NOW]: () => { timeoutNow?.(); },
        [CUT_UNKNOWN]: (reason, { counts = false } = {}) => { rec[CUT_UNKNOWN] = { reason: String(reason), counts: !!counts }; },
      })).finally(() => { rec.settledAtMs = now(); rec.settleSeq = gate.seq(); });
      p.catch(() => {});
      const settledP = new Promise((res) => p.then(
        (v) => gate.observe(tid('settle'), () => { settled = true; res({ v }); }),
        (e) => gate.observe(tid('settle'), () => { settled = true; res({ e }); }),
      ));
      const racers = [settledP];
      const timedOut = () => ({ e: new TimeoutError(`node '${node.nodeId}' timed out after ${timeoutS}s`), timeout: true });
      // a timeline replay times the attempt out where the recording did (a timeout does not depend on the budget)
      if (timeoutS > 0 && charging?.recordedTimeouts) racers.push(new Promise((res) => { timeoutNow = () => gate.observe(tid('timeout'), () => res(timedOut()), { timer: true }); }));
      else if (timeoutS > 0) racers.push(new Promise((res) => { cancelTimer = this.#engineTimer(gate, () => gate.observe(tid('timeout'), () => res(timedOut()), { timer: true }), timeoutS * 1000, tid('timeout'), 'timeout'); }));
      let abortListener; let wallListener;
      if (signal) racers.push(new Promise((res) => {
        abortListener = () => gate.observe(tid('abort'), () => res({ aborted: true }));
        if (signal.aborted) abortListener(); else signal.addEventListener('abort', abortListener, { once: true });
      }));
      if (wallSignal) racers.push(new Promise((res) => {
        wallListener = () => gate.observe(tid('wall'), () => res({ wall: true }));
        if (wallSignal.aborted) wallListener(); else wallSignal.addEventListener('abort', wallListener, { once: true });
      }));
      let r = await Promise.race(racers);
      // replay (runtime-12): a recorded failure is re-raised as it ended live (timeout, unsettled)
      let replayUnsettled = false;
      if (r.e instanceof ReplayedAttemptError) { replayUnsettled = !r.e.settled; r = { e: r.e.original, timeout: r.e.timeout }; }
      if (r.timeout || r.aborted || r.wall || (r.e && isAbortError(r.e) && cancelled())) rec.abortedAtMs = now();
      else rec.raisedAtMs = now();
      cancelTimer();
      if (signal && abortListener) signal.removeEventListener('abort', abortListener);
      if (wallSignal && wallListener) wallSignal.removeEventListener('abort', wallListener);
      // runtime-10: the grace window yields to a cancel and to the wall-clock budget. An attempt that was stopped is
      // first given the rest of this turn (what its executor does at once when aborted counts, whatever the window)
      const waitSettle = async (ms, stop) => {
        if (settled) return;
        await gate.turn(tid('cut'));
        if (!settled) { const g = this.#gatedSleep(gate, ms, stop, tid('grace')); await Promise.race([settledP, g]); g.stop(); }
      };
      if (r.aborted || (r.e && isAbortError(r.e) && cancelled())) {
        // cooperative executors settle within the grace window; non-cooperative ones are reported as unsettled
        await waitSettle(this.cancelGraceMs, null);
        if (signal) signal.removeEventListener('abort', linkAbort);
        rec.outcome = 'FAILED'; rec.endedAtMs = now(); rec.settled = settled; rec.endedBy = 'cancel';
        charge();
        return { cancelled: true, settled };
      }
      if (r.wall && !r.e) {
        // R16: the wall-clock deadline passed with the attempt in flight: abort it and stop budget:wall
        attemptAc.abort(new Error('wall-clock budget exhausted'));
        await waitSettle(this.cancelGraceMs, null);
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
      await waitSettle(graceMs, stopSignal);
      if (signal) signal.removeEventListener('abort', linkAbort);
      if (replayUnsettled) settled = false;
      // the error the attempt itself raised (a TargetStateUnknownError the runner derives from it is derived again on replay)
      rec.endedAtMs = now(); rec.error = errorRecord(r.e);
      rec.settled = settled; rec.dispatched = !notDispatched(lastError);
      rec.outcome = r.timeout ? 'TIMED_OUT' : 'FAILED';
      charge();
      const fail = (outcome, extra = {}) => { rec.outcome = outcome; if (rec.charge) rec.charge.outcome = outcome; return { error: lastError, timedOut: lastTimedOut, settled, notDispatched: notDispatched(lastError), ...extra }; };
      // a wait the wall clock ended reports the wall clock, even when a sibling branch's stop at that same instant has
      // also cancelled this token (which of the two this token sees first is the engine's turn order, not the run's)
      const siblingCut = () => cancelled() && !(wallExpired() && !charging?.runCancelled?.());
      if (siblingCut()) { rec.outcome = 'FAILED'; return { cancelled: true, settled }; }
      if (!settled && sideEffecting) {
        // never dispatch again over an attempt that may still be writing (runtime-02)
        if (external) {
          lastError = new TargetStateUnknownError(`node '${node.nodeId}' ${r.timeout ? 'timed out' : 'failed'} and its ${node.sideEffectClass} attempt did not stop within ${graceMs}ms: ${r.e.message}`);
        }
        return fail(r.timeout ? 'TIMED_OUT' : 'FAILED', { settled: false });
      }
      // a subloop that could not start (depth, resolution, authority) is not retried: nothing about it changes (WP-14)
      if (r.e instanceof PolicyBoundaryError || r.e instanceof TargetStateUnknownError || r.e instanceof SideEffectsPossibleError || r.e instanceof BudgetExhaustedError || r.e instanceof SubloopError) {
        return fail(r.timeout ? 'TIMED_OUT' : 'FAILED');
      }
      const wallStop = () => { rec.outcome = rec.outcome || (r.timeout ? 'TIMED_OUT' : 'FAILED'); return { wall: true, timedOut: lastTimedOut, settled, message: r.e.message }; };
      if (wallExpired()) return wallStop();

      // A decision waits in WAITING_USER until it is answered, the run is cancelled or the wall-clock budget runs out
      // (owner decision, wave 1: a host may attach its decision listener later, so there is no automatic 'fail').
      const ask = async (kind) => {
        // control.decide honours `signal` itself (it must leave WAITING_USER before the run stops), so it is not raced here
        let d;
        try { d = await gate.gated(control.decide({ kind, nodeId: node.nodeId, attempt: n + 1, message: r.e.message, options: ['retry', 'fail'] }, { signal: wallSignal }), tid(`decide${SEP}${kind}`)); } catch { d = 'fail'; }
        if (d === 'cancelled' || siblingCut()) { rec.outcome = r.timeout ? 'TIMED_OUT' : 'FAILED'; return { cancelled: true, settled: true }; }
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
          if (idem === 'NOT_IDEMPOTENT' && !notDispatched(r.e)) {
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
      const recheckWait = charging?.beforeRecheck ? charging.beforeRecheck() : null;
      if (recheckWait) await recheckWait;
      const exhausted = charging ? charging.recheck() : null;
      if (exhausted) return { budget: exhausted, settled: true };
      charging?.passed?.('retry');
      retriesUsed++;
      const delay = node.retryPolicy?.backoff === 'EXPONENTIAL' ? base * 2 ** (retriesUsed - 1) : node.retryPolicy?.backoff === 'FIXED' ? base : 0;
      ctx.emit('node:retry', { nodeId: node.nodeId, stepIndex: input.stepIndex, attempt: n + 1, delayMs: delay, message: r.e.message, idempotencyKey: ctx.idempotencyKey ?? null });
      await this.#gatedSleep(gate, delay, stopSignal, tid('backoff'));
      if (siblingCut()) return { cancelled: true, settled: true }; // runtime-10: no dispatch after a cancel during backoff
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
  // WP-14: a subloop error that names its parent state (an explicit terminal-state mapping, a digest or authority
  // refusal) keeps it; otherwise the node's own mapping applies
  if ((e instanceof SubloopError || e instanceof SubloopFailedError) && e.state) return e.state;
  const mapped = def.terminalStateMapping?.nodeFailureEscalations?.find((x) => x.nodeId === node.nodeId)?.onFailure || node.onFailureTerminalState || 'FAILED_SAFE';
  if (mapped === 'FAILED_SAFE' && EXTERNAL.has(node.sideEffectClass) && !run.notDispatched) return 'FAILED_SIDE_EFFECTS_POSSIBLE';
  return mapped;
}

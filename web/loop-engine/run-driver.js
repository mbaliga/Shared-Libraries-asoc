/* LoopRunDriver — the §9 lifecycle around GraphRunner. Port of Kotlin LoopRunDriver, with the state machine live
   (events are emitted as states are entered, not reconstructed afterwards) so a UI can show WAITING_USER, SUSPENDED
   and CANCELLING as they happen.

   CREATED > PREFLIGHT > WAITING_BINDING > WAITING_AUTHORITY > READY > RUNNING > { WAITING_USER | SUSPENDED }* > terminal

   The two seams `resolveBinding` / `resolveAuthority` default to "auto-resolve", as in Kotlin: hosts wire them to a
   real binding / authority prompt. Every transition is checked against the §9 table (an illegal one throws, mirroring
   Kotlin's RunEvent constructor), and the result is a LoopRun that validates against loop-run.schema.json. */

import { GraphRunner, resolveExecutorKey, effectiveLimits, EXTERNAL_SIDE_EFFECTS, ReplayedAttemptError, PolicyBoundaryError, SideEffectsPossibleError, TargetStateUnknownError, TimeoutError, NotDispatchedError, BudgetExhaustedError } from './graph-runner.js';
import { RecordingGatewayPolicy, ReplayGatewayPolicy, conditionGatewayPolicy } from './gateway.js';
import { RunLedger } from './ledger.js';
import { isValidTransition, isTerminal } from './states.js';
import { validateDefinition, evaluateVerification } from './validate.js';
import { semanticDigest } from './digest.js';
import { semanticDigestSync } from './lineage.js';
import { isSubloopNode } from './subloop.js';
import * as Params from './params.js';
import { costMicroOf } from './budget.js';
import { planRun, preflightEgress, callTimeGaps, isToolNode, EGRESS_NOT_CONFIRMED } from './egress.js';
import { makeTimelineReplay, isTimelineRecording, RECORDING_VERSION } from './timeline-replay.js';
import { TurnGate } from './clock.js';

const iso = (ms) => new Date(ms).toISOString();
let counter = 0;
const rid = (p) => p + (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 20) : `${Date.now().toString(36)}${(counter++).toString(36)}`);

export class IllegalTransitionError extends Error { constructor(a, b) { super(`'${a}' -> '${b}' is not a valid LOOP_ENGINEERING_SPEC_V2.1 §9 transition`); this.name = 'IllegalTransitionError'; } }

const BUDGET_CATEGORY = {
  steps: 'BUDGET_STEPS_EXHAUSTED', wall: 'BUDGET_WALL_CLOCK_EXHAUSTED', tokens: 'BUDGET_TOKENS_EXHAUSTED',
  cost: 'BUDGET_COST_EXHAUSTED', toolCalls: 'BUDGET_TOOL_CALLS_EXHAUSTED',
  // the engine's visit cap (passthrough hops included) is the runtime hard limit behind the step budget
  visits: 'BUDGET_STEPS_EXHAUSTED',
};
const FAILURE_CATEGORY = {
  FAILED_SAFE: 'NODE_FAILURE_NO_SIDE_EFFECTS', FAILED_SIDE_EFFECTS_POSSIBLE: 'NODE_FAILURE_SIDE_EFFECTS_POSSIBLE',
  TARGET_STATE_UNKNOWN: 'SIDE_EFFECT_OUTCOME_UNCONFIRMED', STOPPED_POLICY: 'POLICY_BOUNDARY', CANCELLED: 'CANCELLATION_REQUESTED',
};
const EXTERNAL = new Set(EXTERNAL_SIDE_EFFECTS);

/** The terminal reason category for a structured stop `{kind, dimension?, state?}` (runtime-15). Classification
 *  never parses the `stoppedBecause` string, which is kept only for display and replay compatibility. */
export function stopCategory(stop) {
  switch (stop?.kind) {
    case 'end': return null; // depends on verification
    case 'budget': case 'cap': return BUDGET_CATEGORY[stop.dimension] || 'BUDGET_STEPS_EXHAUSTED';
    case 'policy': return 'POLICY_BOUNDARY';
    case 'cancelled': return 'CANCELLATION_REQUESTED';
    case 'dead-end': return 'NODE_FAILURE_NO_SIDE_EFFECTS';
    case 'failure': {
      const st = stop.state || 'FAILED_SAFE';
      // a node failure mapped to STOPPED_BUDGET names a budget only when the executor said which one ran out
      if (st === 'STOPPED_BUDGET') return BUDGET_CATEGORY[stop.dimension] || 'NODE_FAILURE_NO_SIDE_EFFECTS';
      return FAILURE_CATEGORY[st] || 'NODE_FAILURE_NO_SIDE_EFFECTS';
    }
    default: return 'VALIDATION_FAILURE'; // params | invalid
  }
}

/** Legal path from any non-terminal state to a terminal one, used when something unexpected throws (runtime-09). */
const FORCED_PATH = {
  CREATED: ['PREFLIGHT', 'FAILED_SAFE'], PREFLIGHT: ['FAILED_SAFE'], WAITING_BINDING: ['CANCELLING', 'CANCELLED'],
  WAITING_AUTHORITY: ['CANCELLING', 'CANCELLED'], READY: ['RUNNING', 'FAILED_SAFE'], RUNNING: ['FAILED_SAFE'],
  WAITING_USER: ['RUNNING', 'FAILED_SAFE'], SUSPENDED: ['RUNNING', 'FAILED_SAFE'], CANCELLING: ['CANCELLED'],
};
const SIDE_EFFECT_STATE = { FAILED_SIDE_EFFECTS_POSSIBLE: 'PARTIAL', TARGET_STATE_UNKNOWN: 'UNKNOWN' };
const SIDE_EFFECT_RANK = { NONE: 0, PARTIAL: 1, UNKNOWN: 2 };

/** LoopRun.sideEffectState from what actually happened, not from the terminal state alone (contract enum NONE |
 *  PARTIAL | COMPLETED | UNKNOWN; "UNKNOWN MUST be used rather than guessing NONE"):
 *  - a successful run is COMPLETED;
 *  - TARGET_STATE_UNKNOWN, or an EXTERNAL attempt that never settled, is UNKNOWN;
 *  - any other EXTERNAL attempt that was dispatched (succeeded, or failed without NotDispatchedError) means effects
 *    may have been applied, so at least PARTIAL, whatever ended the run afterwards (a throwing tokenCounter, a later
 *    node failure, a budget stop, a cancel);
 *  - `floor` (the state-specific value the classifier asked for) is never lowered. */
export function deriveSideEffectState(runState, res, floor) {
  if (runState === 'SUCCEEDED_VERIFIED' || runState === 'SUCCEEDED_UNVERIFIED') return 'COMPLETED';
  let level = SIDE_EFFECT_STATE[runState] ?? 'NONE';
  const raise = (v) => { if (SIDE_EFFECT_RANK[v] > SIDE_EFFECT_RANK[level]) level = v; };
  if (floor && floor in SIDE_EFFECT_RANK) raise(floor);
  for (const a of res?.attempts || []) {
    if (!EXTERNAL.has(a.sideEffectClass) || a.dispatched === false) continue;
    raise(a.settled === false && a.outcome !== 'SUCCEEDED' ? 'UNKNOWN' : 'PARTIAL');
  }
  return level;
}
const ABORTED = Symbol('aborted');
const UNKNOWN_DIGEST = 'sha256:' + '0'.repeat(64);

/** Required-verifier evaluation (§9 rows SUCCEEDED_*): moved to validate.js (WP-14, shared with subloop.js); re-exported. */
export { evaluateVerification };

export class LoopRunDriver {
  /**
   * @param {object} cfg
   * @param {Record<string,Function>} cfg.executors
   * @param {object} [cfg.gatewayPolicy]  default conditionGatewayPolicy; always wrapped by a RecordingGatewayPolicy
   * @param {Function} [cfg.tokenCounter]
   * @param {Function} [cfg.idGenerator]  () => run id
   * @param {Function} [cfg.now]          () => epoch ms (injectable clock)
   * @param {Function} [cfg.sleep]
   * @param {PricingBook} [cfg.pricingBook]  explicit rates that price reported usage (WP-13)
   * @param {Function} [cfg.tierOf]          (node) => 'cloud' | 'on-device' | null: the tier the host binds each node to
   * @param {object} [cfg.clock]             a clock (clock.js VirtualClock) for every wait of the run; its now() is the run's clock
   */
  constructor({ executors = {}, gatewayPolicy = conditionGatewayPolicy, tokenCounter = null, idGenerator = () => rid('run_'), now = Date.now, sleep = null, cancelGraceMs, pricingBook = null, tierOf = null, clock = null } = {}) {
    Object.assign(this, { executors, gatewayPolicy, tokenCounter, idGenerator, now: clock ? clock.now : now, sleep, cancelGraceMs, pricingBook, tierOf, clock });
  }

  /** Convenience: the LoopRun only (Kotlin `run`). */
  async run(def, objective, opts = {}) { return (await this.start(def, objective, opts).promise).run; }
  /** { run, result, ledger, recording } */
  execute(def, objective, opts = {}) { return this.start(def, objective, opts).promise; }

  /**
   * Starts a run and returns a live handle { runId, on, off, cancel, suspend, resume, state, events, ledger, promise }.
   * opts: sourceRef, bindingProfileRef, hardCap, params, budget, resolveBinding, resolveAuthority, authorize, onStep,
   *       signal, replay (a recording from an earlier run — see replay.js), projectId, pricingBook, tierOf, budgetPool
   *       (WP-13: a shared budget above this run, see GraphRunner.run), maxParallel and resolveSubloop (WP-14: fork/join
   *       concurrency and engine-run subloops, see GraphRunner.run and subloop.js), toolPlan (WP-17b: { registry,
   *       confirmation } turns on the TYPED_TOOL egress preflight and the call-time host re-check, see egress.js)
   */
  start(def, objective, opts = {}) {
    const now = this.now;
    const runId = this.idGenerator();
    const listeners = new Map();
    const ledger = new RunLedger(now);
    const eventLog = [];
    const userInterventions = [];
    let state = null;
    let evtN = 0;
    let suspendRequested = false; let resumeWaiter = null; let cancelRequested = false;
    const ac = new AbortController();
    let decisionWaiter = null; // { resolve, request } while a WAITING_USER decision is pending
    let doneEmitted = false;
    const decisions = []; // every WAITING_USER decision and how it ended, for the recording (runtime-12)
    let cancelAtMs = null; let cancelMark = null; let cancelSeq = null; // when a cancel was requested and how far the run had got (a replay re-applies it there)
    // the run's engine turns and event sequence (clock.js TurnGate), shared with the runner
    const gate = new TurnGate({ clock: this.clock, now: this.clock ? this.clock.now : now });
    let runnerCounts = null;
    // replay (runtime-12): the recorded run's own stop (wall clock, cancel, decisions, authorize) is replayed, not
    // re-derived from the live clock or a live host. A recording with the attempt timeline (version 2) is re-executed on
    // this driver's clock instead (timeline-replay.js), in 'recorded' mode (replayRun) or 'whatIf' mode (replayWhatIf)
    // (a driver without a clock given a recording replays it the earlier way: per node, the recorded stop replayed in place)
    const timelineReplay = !!(opts.replay && isTimelineRecording(opts.replay) && this.clock);
    const replayCtl = !opts.replay ? null : timelineReplay
      ? makeTimelineReplay(opts.replay, { clock: this.clock, mode: opts.replayMode === 'whatIf' ? 'whatIf' : 'recorded', cancel: (r) => handle.cancel(r), rebuildError, gate, stoppedCalls: opts.stoppedCalls })
      : makeReplayControl(opts.replay, { cancel: () => handle.cancel('replayed cancellation') });
    if (replayCtl && opts.onReplayControl) opts.onReplayControl(replayCtl);

    const emitEvent = (type, data = {}) => {
      // anything after 'done' (an abandoned attempt that still emits or reports usage) is not part of the run: it is
      // passed to listeners as 'hook:late' and kept out of the ledger
      if (doneEmitted) {
        const lateData = type === 'hook:late' ? data : { hook: 'emit', eventType: type };
        for (const fn of [...(listeners.get('hook:late') || []), ...(listeners.get('*') || [])]) { try { fn({ type: 'hook:late', runId, ...lateData }); } catch { /* ignore */ } }
        return;
      }
      ledger.append(type, data);
      if (type === 'done') doneEmitted = true;
      for (const fn of [...(listeners.get(type) || []), ...(listeners.get('*') || [])]) { try { fn({ type, runId, ...data }); } catch { /* a listener must not break a run */ } }
    };
    const on = (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); return () => off(type, fn); };
    const off = (type, fn) => listeners.get(type)?.delete(fn);

    const enter = (to, description, nodeId = null, metadata = null) => {
      if (state !== null && !isValidTransition(state, to)) throw new IllegalTransitionError(state, to);
      if (state === null && to !== 'CREATED') throw new IllegalTransitionError('(none)', to);
      const ev = { eventId: `evt_${runId}_${++evtN}`, occurredAtUtc: iso(now()), toState: to, description, fromState: state, nodeId };
      if (metadata) ev.metadata = { ...metadata };
      eventLog.push(ev);
      const from = state; state = to;
      emitEvent('state', { from, to, description, nodeId });
    };

    const intervene = (kind, extra = {}) => userInterventions.push({ interventionId: `int_${userInterventions.length + 1}`, occurredAtUtc: iso(now()), kind, ...extra });
    const control = {
      enter: (to, d, nodeId, meta = null) => {
        if (to === 'WAITING_USER') emitEvent('wait', { nodeId });
        enter(to, d, nodeId, meta);
        // runtime-14: only a supplied decision is a HUMAN_DECISION_SUPPLIED / WAIT_EVENT_SUPPLIED; a timed-out or dismissed
        // node is recorded in the event metadata (the intervention vocabulary in loop-run.schema is closed)
        if (to === 'RUNNING' && nodeId && meta?.humanDecision === 'SUPPLIED') {
          intervene(meta.category === 'WAIT_EVENT_GATE' ? 'WAIT_EVENT_SUPPLIED' : 'HUMAN_DECISION_SUPPLIED', { nodeId });
        }
      },
      isCancelled: () => cancelRequested,
      /** A WAITING_USER decision (runtime-03 NOT_IDEMPOTENT retry, runtime-14 ESCALATE_TO_USER). Asked through
       *  opts.onDecision(request) when given, else through handle.decide() by whoever listens to 'decision' (now or
       *  later: handle.pendingDecision shows the open request). With nobody listening yet the run still waits in
       *  WAITING_USER; the wait ends with an answer, a cancel, or `signal` (the wall-clock budget) aborting.
       *  Resolves 'retry' | 'fail' | 'cancelled' | 'stopped'. */
      decide: async (request, { signal = null } = {}) => {
        if (cancelRequested) return 'cancelled';
        const entered = state !== 'WAITING_USER';
        if (entered) enter('WAITING_USER', `Waiting for a decision at '${request.nodeId}': ${request.kind}.`, request.nodeId, { decisionKind: request.kind });
        const answer = new Promise((resolve) => { decisionWaiter = { resolve, request: { ...request } }; });
        const stopped = new Promise((resolve) => { if (!signal) return; if (signal.aborted) resolve('stopped'); else signal.addEventListener('abort', () => resolve('stopped'), { once: true }); });
        emitEvent('decision', { ...request });
        let d;
        const onDecision = replayCtl ? replayCtl.onDecision : opts.onDecision;
        if (onDecision) {
          d = await Promise.race([answer, stopped, Promise.resolve().then(() => onDecision({ ...request })).then((x) => (typeof x === 'string' ? x : x?.action), () => 'fail')]);
        } else d = await Promise.race([answer, stopped]);
        decisionWaiter = null;
        replayCtl?.decided?.();
        const outcome = cancelRequested || d === 'cancelled' ? 'cancelled' : d === 'stopped' ? 'stopped' : d === 'retry' ? 'retry' : 'fail';
        decisions.push({ nodeId: request.nodeId, kind: request.kind, attempt: request.attempt ?? null, action: outcome, atMs: now(), seq: gate.seq() });
        if (cancelRequested || d === 'cancelled') return 'cancelled';
        if (d === 'stopped') {
          if (entered) enter('RUNNING', `No decision at '${request.nodeId}' before the wall-clock budget ran out.`, request.nodeId, { decisionKind: request.kind, decision: 'NOT_SUPPLIED' });
          return 'stopped';
        }
        const action = d === 'retry' ? 'retry' : 'fail';
        intervene('HUMAN_DECISION_SUPPLIED', { nodeId: request.nodeId, details: `${request.kind}: ${action}` });
        if (entered) enter('RUNNING', `Decision supplied at '${request.nodeId}': ${action}.`, request.nodeId, { decisionKind: request.kind, decision: action });
        return action;
      },
      // a promise only when there is a pause to wait for (an idle turn would reorder concurrent branches)
      checkpoint: () => {
        if (!(suspendRequested && !cancelRequested)) return undefined;
        return (async () => {
          enter('SUSPENDED', 'Operational pause requested.');
          await new Promise((res) => { resumeWaiter = res; });
          resumeWaiter = null;
          if (!cancelRequested) enter('RUNNING', 'Run resumed.');
        })();
      },
    };

    const handle = {
      runId, on, off, ledger,
      get state() { return state; },
      get events() { return eventLog.slice(); },
      cancel(reason = 'cancelled by user') {
        if (isTerminal(state) || cancelRequested) return;
        cancelRequested = true;
        cancelAtMs = now(); cancelSeq = gate.seq(); cancelMark = runnerCounts ? runnerCounts() : null;
        intervene('CANCELLATION_REQUESTED', { details: reason });
        ac.abort(); resumeWaiter?.(); decisionWaiter?.resolve('cancelled');
      },
      /** Answer a pending WAITING_USER decision: 'retry' or 'fail'. Returns false when no decision is pending. */
      decide(action) { if (!decisionWaiter) return false; decisionWaiter.resolve(action === 'retry' ? 'retry' : 'fail'); return true; },
      get pendingDecision() { return !!decisionWaiter; },
      /** The open decision request ({kind, nodeId, attempt, message, options}) or null: a host that attaches late reads it here. */
      get decisionRequest() { return decisionWaiter ? { ...decisionWaiter.request } : null; },
      suspend() { if (state === 'RUNNING') { suspendRequested = true; userInterventions.push({ interventionId: `int_${userInterventions.length + 1}`, occurredAtUtc: iso(now()), kind: 'SUSPEND_REQUESTED' }); } },
      resume() { if (suspendRequested) { suspendRequested = false; userInterventions.push({ interventionId: `int_${userInterventions.length + 1}`, occurredAtUtc: iso(now()), kind: 'RESUME_REQUESTED' }); resumeWaiter?.(); } },
      promise: null,
    };
    // runtime-10: an external AbortSignal is a cancel like any other (it also wakes SUSPENDED and pending decisions)
    if (opts.signal) {
      if (opts.signal.aborted) handle.cancel('external signal aborted');
      else opts.signal.addEventListener('abort', () => handle.cancel('external signal aborted'), { once: true });
    }
    const abortPromise = new Promise((res) => { if (ac.signal.aborted) res(ABORTED); else ac.signal.addEventListener('abort', () => res(ABORTED), { once: true }); });

    handle.promise = (async () => {
      const params = opts.params || {};
      const sourceRef = opts.sourceRef || { draftId: 'draft-local', draftRevisionNumber: 0 };
      const bindingProfileRef = opts.bindingProfileRef || { objectId: 'binding-local' };
      const createdAt = iso(now());
      let recorder = null;
      let digest = null;
      let result = null;
      // what the run was bound to, for the recording (the tier of each node, the prices, which host hooks ran)
      let runTierOf = null; let runBook = null; let runAuthorize = null; let runTokenCounter = null;

      const build = (terminalReason, res, extra = {}) => ({
        schemaVersion: '1.0.0', runId, definitionDigest: digest?.digest ?? UNKNOWN_DIGEST, sourceRef, bindingProfileRef, runState: state, createdAtUtc: createdAt,
        parameters: params, targetDecisions: [], eventLog: eventLog.map((e) => ({ ...e })), nodeAttempts: (res?.attempts || []).map((a) => ({
          nodeId: a.nodeId, attemptNumber: a.attemptNumber, startedAtUtc: iso(a.startedAtMs), endedAtUtc: a.endedAtMs != null ? iso(a.endedAtMs) : null,
          outcome: a.outcome, nodeCategory: a.nodeCategory, ...(a.idempotencyKeyUsed ? { idempotencyKeyUsed: a.idempotencyKeyUsed } : {}),
          ...(a.charge ? { usage: attemptUsage(a.charge, res?.currency ?? null) } : {}),
        })), userInterventions, outputs: res && (res.reachedEnd || res.steps.length) ? {
          primaryResult: res.finalOutput, artifacts: [], receipts: [], warnings: [],
          humanReadableSummary: (typeof res.finalOutput === 'string' ? res.finalOutput : JSON.stringify(res.finalOutput ?? '')).slice(0, 500) || null,
        } : null, terminalReason, authorityGrants: [], sideEffectState: deriveSideEffectState(state, res, extra.sideEffectState), updatedAtUtc: iso(now()),
        // WP-13: what the run used (loop-run.schema allows additional properties); null when nothing ran
        usage: res?.usage ? runUsage(res) : null,
      });
      const done = (terminalReason, res, extra) => {
        const run = build(terminalReason, res, extra);
        let recording = null;
        try {
          recording = recorder && res ? makeRecording(digest?.digest ?? UNKNOWN_DIGEST, opts, objective, res, recorder, decisions, {
            def, clockKind: this.clock ? 'virtual' : 'real', cancelAtMs, cancelSeq, cancelMark, cancelGraceMs: this.cancelGraceMs ?? null, tierOf: runTierOf, pricingBook: runBook,
            hooks: { authorize: !!runAuthorize, tokenCounter: !!runTokenCounter, onStep: !!opts.onStep },
          }) : null;
        } catch { recording = null; }
        const out = { run, result: res, ledger, recording, handle };
        // RunProgress v1 run_finished (WP-16) reads the runner's stop alongside the §9 state
        emitEvent('done', { runState: state, terminalReason, stoppedBecause: res?.stoppedBecause ?? terminalReason?.detail ?? null, reachedEnd: !!res?.reachedEnd, stepCount: res ? res.steps.length : 0, elapsedMs: res?.elapsedMs ?? 0 });
        return out;
      };
      const cancelBeforeRun = (detail) => {
        if (state !== 'CANCELLING') enter('CANCELLING', 'Cancellation requested before execution started.');
        enter('CANCELLED', 'Run cancelled before execution started.');
        return done({ category: 'CANCELLATION_REQUESTED', detail }, null);
      };

      try {
        // a definition the canonicalizer refuses (a legacy fractional cost.amount, LOOP-PKG-003) is a validation
        // failure of that definition, reported at preflight, not an internal error (review MINOR 4)
        let digestProblem = null;
        // on a clock (clock.js) nothing may wait on real asynchronous work, which would not keep to the virtual timeline
        try { digest = this.clock ? { digest: semanticDigestSync(def) } : await semanticDigest(def); } catch (e) { if (e?.name !== 'CanonicalizationError') throw e; digestProblem = e.message; }
        enter('CREATED', 'Run initiated.');
        enter('PREFLIGHT', 'Preflight: static validation, budget declaration, parameters, executors.');

        // --- preflight
        const report = validateDefinition(def);
        const problems = [];
        if (digestProblem && !report.findings.some((f) => f.severity === 'ERROR' && digestProblem.startsWith(`${f.code}:`))) problems.push(digestProblem);
        if (!report.valid) problems.push(...report.findings.filter((f) => f.severity === 'ERROR').map((f) => `${f.code}: ${f.message}`));
        const missing = Params.missing(def, objective, params);
        if (missing.length) problems.push(`Missing params: ${missing.join(', ')}`);
        const execs = !opts.replay ? this.executors : timelineReplay ? replayCtl.executors(def) : replayExecutors(def, opts.replay, replayCtl);
        // a BOUNDED_SUBLOOP node needs no executor when the engine can resolve its child (WP-14; never on replay, which
        // replays the subloop step's recorded output)
        const resolver = opts.replay ? null : (opts.resolveSubloop || null);
        for (const n of def.nodes || []) if (!n.config?.passthrough && !resolveExecutorKey(n, execs) && !(resolver && isSubloopNode(n))) problems.push(`No executor bound for node '${n.nodeId}'`);
        // WP-17b (runtime-16, parity-09): the TYPED_TOOL egress plan, when the host supplies a tool registry
        // (opts.toolPlan = { registry, confirmation }). Checked after the static problems, so a definition that is
        // invalid is still reported as such; an unknown tool or invalid arguments are validation failures, uncovered
        // egress a policy boundary. Nothing has run yet either way.
        const toolPlan = opts.toolPlan && opts.toolPlan.registry ? opts.toolPlan : null;
        let egress = null;
        if (toolPlan) {
          const plan = planRun(def, toolPlan.registry, params);
          egress = preflightEgress(plan, toolPlan.confirmation ?? null);
          emitEvent('preflight:tools', { plan, verdict: egress });
        }
        emitEvent('preflight', { findings: report.findings, missing });
        if (!problems.length && egress) {
          enter('FAILED_SAFE', `Preflight failed: ${egress.reason}.`, egress.nodeId ?? null);
          return done({ category: egress.code === 'unconfirmed' ? 'POLICY_BOUNDARY' : 'VALIDATION_FAILURE', detail: egress.reason }, null);
        }
        if (problems.length) {
          enter('FAILED_SAFE', `Preflight failed: ${problems.length} problem(s).`);
          return done({ category: 'VALIDATION_FAILURE', detail: missing.length && problems.length === 1 ? `Missing params: ${missing.join(', ')}` : problems.join('; ') }, null);
        }

        // runtime-10: binding and authority prompts race the cancel signal
        enter('WAITING_BINDING', 'Awaiting execution-target binding.');
        if (cancelRequested) return cancelBeforeRun('Cancelled while awaiting execution-target binding.');
        const bound = await Promise.race([abortPromise, Promise.resolve().then(() => (opts.resolveBinding ? opts.resolveBinding() : true))]);
        if (bound === ABORTED || cancelRequested) return cancelBeforeRun('Cancelled while awaiting execution-target binding.');
        if (!bound) {
          enter('CANCELLING', 'Binding could not be resolved; cancelling.');
          enter('CANCELLED', 'Run cancelled: no execution target bound.');
          return done({ category: 'CANCELLATION_REQUESTED', detail: 'Execution-target binding was not resolved.' }, null);
        }
        enter('WAITING_AUTHORITY', 'Awaiting authority grant.');
        if (cancelRequested) return cancelBeforeRun('Cancelled while awaiting the authority grant.');
        const granted = await Promise.race([abortPromise, Promise.resolve().then(() => (opts.resolveAuthority ? opts.resolveAuthority() : true))]);
        if (granted === ABORTED || cancelRequested) return cancelBeforeRun('Cancelled while awaiting the authority grant.');
        if (!granted) {
          userInterventions.push({ interventionId: 'int_authority', occurredAtUtc: iso(now()), kind: 'AUTHORITY_GRANT_DECLINED' });
          enter('CANCELLING', 'Authority not granted; cancelling.');
          enter('CANCELLED', 'Run cancelled: authority grant declined.');
          return done({ category: 'CANCELLATION_REQUESTED', detail: 'Authority grant was declined.' }, null);
        }
        userInterventions.push({ interventionId: 'int_authority', occurredAtUtc: iso(now()), kind: 'AUTHORITY_GRANT_APPROVED' });
        enter('READY', 'Ready to run.');
        enter('RUNNING', 'Execution started.');
        if (replayCtl && !timelineReplay) replayCtl.started();

        // --- run
        let policy = opts.replay ? new ReplayGatewayPolicy(opts.replay.gateways, this.gatewayPolicy) : this.gatewayPolicy;
        if (timelineReplay) policy = replayCtl.gatewayPolicy(policy, this.gatewayPolicy);
        recorder = new RecordingGatewayPolicy(policy);
        runBook = timelineReplay ? replayCtl.pricingBook : opts.pricingBook || this.pricingBook || null;
        runTierOf = replayCtl ? replayCtl.tierOf : (opts.tierOf || this.tierOf || null);
        runTokenCounter = replayCtl ? replayCtl.tokenCounter : this.tokenCounter;
        runAuthorize = replayCtl ? replayCtl.authorize : egressAuthorize(toolPlan, params, opts.authorize || null);
        const runner = new GraphRunner({ executors: execs, gatewayPolicy: recorder, tokenCounter: runTokenCounter, now, sleep: this.sleep, cancelGraceMs: this.cancelGraceMs, pricingBook: runBook, tierOf: runTierOf, clock: this.clock });
        if (timelineReplay) replayCtl.started();
        result = await runner.run(def, objective, {
          hardCap: opts.hardCap ?? 24, params, budget: opts.budget || null, signal: ac.signal, control, authorize: runAuthorize,
          onStep: timelineReplay ? replayCtl.onStep : opts.onStep || null, emit: (t, d) => { emitEvent(t, d); if (replayCtl?.onEmit) replayCtl.onEmit(t, d); }, visitCap: opts.visitCap ?? null, nodeVisitCap: opts.nodeVisitCap ?? null,
          idempotencyKeyBase: runId, budgetPool: opts.budgetPool || null, replayWall: !replayCtl ? null : timelineReplay ? replayCtl.replayWall : replayCtl.wallSignal,
          maxParallel: opts.maxParallel ?? null, resolveSubloop: resolver, // WP-14
          timeline: timelineReplay ? replayCtl.timeline : null, observe: ({ counts }) => { runnerCounts = counts; }, gate,
        });
        const stop = result.stop;
        const detail = result.stoppedBecause;

        // classify (§9 terminal rows) on the structured stop, never on the detail string (runtime-15)
        if (stop.kind === 'end') {
          const v = evaluateVerification(def, result.verifierResults);
          if (v.allPassed) { enter('SUCCEEDED_VERIFIED', 'Run stopped: reached end; every required verifier passed.'); return done({ category: 'ALL_REQUIRED_VERIFIERS_PASSED', detail }, result, { sideEffectState: 'COMPLETED' }); }
          if (def.verificationPolicy?.requireVerificationForSuccess && def.terminalStateMapping?.unverifiedSuccessAllowed === false) {
            enter('FAILED_SAFE', 'Run reached its end but required verification is incomplete and unverified success is not allowed.');
            return done({ category: 'REQUIRED_VERIFIER_INCOMPLETE', detail: `${detail}; verification incomplete` }, result);
          }
          enter('SUCCEEDED_UNVERIFIED', 'Run stopped: reached end; verification incomplete or none required.');
          return done({ category: 'REQUIRED_VERIFIER_INCOMPLETE', detail }, result, { sideEffectState: 'COMPLETED' });
        }
        if (stop.kind === 'cancelled') {
          enter('CANCELLING', 'Cancellation requested; stopping in-flight work.');
          const inf = stop.inFlight;
          const unsafe = inf && !inf.settled && EXTERNAL.has(inf.sideEffectClass);
          if (unsafe) { enter('TARGET_STATE_UNKNOWN', `In-flight node '${inf.nodeId}' could not be confirmed stopped.`, inf.nodeId); return done({ category: 'CANCELLATION_TARGET_UNCONFIRMED', detail: `node '${inf.nodeId}' (${inf.sideEffectClass}) still in flight` }, result, { sideEffectState: 'UNKNOWN' }); }
          enter('CANCELLED', 'Run cancelled mid-execution.');
          return done({ category: 'CANCELLATION_REQUESTED', detail }, result);
        }
        if (stop.kind === 'budget' || stop.kind === 'cap') {
          const d = stop.detail ? `${detail}: ${stop.detail}` : detail; // e.g. budget:cost: cost unknown - cannot enforce the money budget (...)
          enter('STOPPED_BUDGET', `Run stopped: ${d}.`);
          return done({ category: stopCategory(stop), detail: d }, result);
        }
        if (stop.kind === 'policy') { enter('STOPPED_POLICY', `Run stopped: ${detail}.`); return done({ category: 'POLICY_BOUNDARY', detail }, result); }
        if (stop.kind === 'failure') {
          const st = stop.state || 'FAILED_SAFE';
          if (st === 'CANCELLED') { enter('CANCELLING', `Node '${stop.nodeId}' failed; mapped to cancellation.`, stop.nodeId); enter('CANCELLED', `Run stopped: ${detail}.`, stop.nodeId); }
          else enter(st, `Run stopped: ${detail}.`, stop.nodeId);
          return done({ category: stopCategory(stop), detail }, result, { sideEffectState: SIDE_EFFECT_STATE[st] ?? 'NONE' });
        }
        // dead-end (runtime) | params | invalid (static)
        enter('FAILED_SAFE', `Run stopped: ${detail}.`, stop.nodeId ?? null);
        return done({ category: stopCategory(stop), detail }, result);
      } catch (e) {
        // runtime-09: whatever throws (a host seam, a listener-free bug), the run still ends in a terminal LoopRun
        const message = String(e?.message ?? e);
        emitEvent('internal:error', { message });
        try {
          if (state === null) enter('CREATED', 'Run initiated.');
          if (!isTerminal(state)) for (const to of FORCED_PATH[state] || []) enter(to, to === 'FAILED_SAFE' || to === 'CANCELLED' ? `Run stopped: internal error: ${message}.` : 'Leaving to stop after an internal error.');
        } catch { /* the event log keeps every legal step that was taken */ }
        const category = state === 'CANCELLED' ? 'CANCELLATION_REQUESTED' : 'NODE_FAILURE_NO_SIDE_EFFECTS';
        return done({ category, detail: `internal error: ${message}` }, result);
      }
    })();
    return handle;
  }
}

/** The runner's authorize hook with the call-time egress re-check in front of the host's own (WP-17b): before a
 *  TYPED_TOOL node is dispatched, the hosts it is about to contact and its tool must be confirmed, whatever path led
 *  there. A gap throws, which the runner turns into a STOPPED_POLICY stop naming the gap. (A replay answers authorize
 *  from the recording instead, WP-16.) */
function egressAuthorize(toolPlan, params, hostAuthorize) {
  if (!toolPlan) return hostAuthorize;
  return async (node, ctx) => {
    if (isToolNode(node)) {
      const gaps = callTimeGaps(node, toolPlan.registry, toolPlan.confirmation ?? null, params);
      if (gaps.length) throw new Error(`${EGRESS_NOT_CONFIRMED}: ${gaps.join(', ')}`);
    }
    return hostAuthorize ? hostAuthorize(node, ctx) : true;
  };
}

function makeRecording(digest, opts, objective, result, recorder, decisions = [], extra = {}) {
  const stop = result?.stop || {};
  // version 2: the run's timeline on its own clock, relative to the run's start (timeline-replay.js)
  const base = typeof result?.runStartMs === 'number' ? result.runStartMs : 0;
  const rel = (t) => (typeof t === 'number' && Number.isFinite(t) ? t - base : null);
  const tierOf = extra.tierOf;
  const tiers = {};
  for (const n of extra.def?.nodes || []) { let t = null; try { t = tierOf ? tierOf(n) ?? null : null; } catch { t = null; } tiers[n.nodeId] = t; }
  const book = extra.pricingBook;
  return {
    format: 'loop-recording/1', version: RECORDING_VERSION, definitionDigest: digest, objective, params: opts.params || {},
    // the clock the run ran on: 'virtual' (a VirtualClock) or 'real' (time also passes inside an engine turn)
    clock: extra.clockKind ?? null,
    steps: (result?.steps || []).map((s) => ({
      nodeId: s.nodeId, branch: s.branch ?? null, output: s.output, tokensIn: s.tokensIn, tokensOut: s.tokensOut, cost: s.cost, toolCalls: s.toolCalls, estimated: s.estimated, durationMs: s.durationMs,
      // WP-13: enough to reproduce the step's money outcome on replay (tier, measured Money or unknown)
      tier: s.tier ?? null, costState: s.costState ?? null, costMinor: s.costMinor ?? null, currency: s.currency ?? null, costSource: s.costSource ?? null,
      ...(Number.isSafeInteger(s.costMicro) ? { costMicro: s.costMicro } : {}),
      // a usage report rejected when the run was made (LOOP-USAGE-INVALID; the message names the rejected values) is
      // re-reported as rejected on replay, so the replay stops where the run stopped, on the same dimension
      ...(s.usageInvalid ? { usageInvalid: s.usageInvalid } : {}), ...(s.toolCallsInvalid ? { toolCallsInvalid: s.toolCallsInvalid } : {}),
    })),
    gateways: recorder.recorded, stoppedBecause: result?.stoppedBecause ?? null,
    verifierResults: result?.verifierResults ?? {},
    // runtime-12: every attempt with how it ended (the error it raised, a timeout, a cancel or the wall clock cutting it
    // off, whether it settled), every WAITING_USER decision, the structured stop and the run options that bound it, so a
    // failed, stopped or cancelled run replays to the same end. Absent in older recordings, which replay as before.
    attempts: (result?.attempts || []).map((a) => ({
      nodeId: a.nodeId, attemptNumber: a.attemptNumber, outcome: a.outcome, error: a.error ?? null, endedBy: a.endedBy ?? null, settled: a.settled !== false,
      branch: a.branch ?? null, startedAtMs: rel(a.startedAtMs), endedAtMs: rel(a.endedAtMs), raisedAtMs: rel(a.raisedAtMs), abortedAtMs: rel(a.abortedAtMs), settledAtMs: rel(a.settledAtMs),
      // version 3: the run's event sequence numbers (when it started, when its signal aborted, when its executor settled)
      startSeq: a.startSeq ?? null, abortSignalAtMs: rel(a.abortSignalAtMs), abortSeq: a.abortSeq ?? null, settleSeq: a.settleSeq ?? null,
      reports: (a.reports || []).map((r) => ({ atMs: rel(r.atMs), seq: r.seq ?? null, usage: r.usage, ...(r.afterAbort ? { afterAbort: true } : {}), ...(r.late ? { late: true } : {}) })),
      ...(a.onStepAsync ? { onStepAsync: true } : {}),
      ...(a.counted ? { counted: a.counted } : {}), ...(a.remaining ? { remaining: a.remaining } : {}),
      ...(a.childSteps != null ? { childSteps: a.childSteps, childStop: a.childStop ?? null } : {}), ...(a.subloop ? { subloop: a.subloop } : {}),
      usage: a.charge ? { tokensIn: a.charge.tokensIn, tokensOut: a.charge.tokensOut, toolCalls: a.charge.toolCalls, tier: a.charge.tier ?? null, costState: a.charge.cost?.state ?? null, costMinor: a.charge.cost?.minor ?? null, ...(a.charge.cost?.state === 'priced' ? { costMicro: costMicroOf(a.charge.cost) } : {}), currency: result?.currency ?? null, ...(a.charge.usageInvalid ? { usageInvalid: a.charge.usageInvalid } : {}), ...(a.charge.toolCallsInvalid ? { toolCallsInvalid: a.charge.toolCallsInvalid } : {}) } : null,
    })),
    decisions: decisions.map((d) => ({ ...d, atMs: rel(d.atMs) })),
    stop: { kind: stop.kind ?? null, reason: stop.reason ?? null, dimension: stop.dimension ?? null, nodeId: stop.nodeId ?? null, state: stop.state ?? null, hook: stop.hook ?? null, message: stop.message ?? null },
    options: { hardCap: opts.hardCap ?? null, budget: opts.budget ?? null, visitCap: opts.visitCap ?? null, nodeVisitCap: opts.nodeVisitCap ?? null, maxParallel: opts.maxParallel ?? null, cancelGraceMs: extra.cancelGraceMs ?? null },
    // version 2: check points, a cancel, the host's tier per node, prices and which host hooks ran
    checks: (result?.checks || []).map((c) => ({ ...c, atMs: rel(c.atMs) })), budgetStops: (result?.budgetStops || []).map((c) => ({ ...c, atMs: rel(c.atMs) })), runEndMs: typeof result?.elapsedMs === 'number' ? result.elapsedMs : null,
    wallFiredAtMs: rel(result?.wallFiredAtMs), wallFiredSeq: result?.wallFiredSeq ?? null, wallLimitMs: result?.wallLimitMs ?? null,
    cancelAtMs: rel(extra.cancelAtMs), cancelSeq: extra.cancelSeq ?? null, ...(extra.cancelMark ? { cancelMark: extra.cancelMark } : {}), tiers,
    // version 3: every engine turn of the run in order ({ id, atMs, seq }, clock.js TurnGate)
    turns: (result?.turns || []).map((t) => ({ id: t.id, atMs: rel(t.atMs), seq: t.seq, ...(t.timer ? { timer: true } : {}) })),
    pricing: book ? { byModel: { ...book.byModel }, fallback: book.fallback ? { ...book.fallback } : null, currency: book.currency ?? null } : null,
    hooks: extra.hooks || {},
  };
}

const ERROR_CLASSES = { PolicyBoundaryError, SideEffectsPossibleError, TargetStateUnknownError, TimeoutError, NotDispatchedError };
/** The recorded error of a failed attempt as an instance of the class the runner reads (failureState, retry gating). */
function rebuildError(rec) {
  const r = rec || { name: 'Error', message: 'replayed failure' };
  let e;
  if (r.name === 'BudgetExhaustedError') e = new BudgetExhaustedError(r.message, r.dimension);
  else if (ERROR_CLASSES[r.name]) e = new ERROR_CLASSES[r.name](r.message);
  else { e = new Error(r.message); e.name = r.name || 'Error'; }
  if (r.failureClass) e.failureClass = r.failureClass;
  if (r.code) e.code = r.code;
  return e;
}

/**
 * How a replay ends where the recorded run ended (runtime-12, R10/R19). Executor failures are re-raised by the replay
 * executors; what did not come from an executor is replayed at the same point of the attempt sequence:
 *  - a wall-clock stop: the replay's wall budget (runner `replayWall`) expires there, never by the live clock;
 *  - a cancel: the replay cancels itself there;
 *  - WAITING_USER decisions: answered from the recording;
 *  - an authorize refusal or failure, a token-counter failure: the replayed hook refuses or throws there.
 * "There" is: inside the attempt the stop cut off; else at the decision that the stop ended; else right after the
 * last recorded attempt (before its error is re-raised, or once its step is recorded); with no attempt, at the start.
 */
function makeReplayControl(recording, { cancel }) {
  const attempts = Array.isArray(recording.attempts) ? recording.attempts : null;
  // what-if (replayWhatIf, WP-15): every recorded attempt (failed and retried ones included) replays with its spend, but
  // the recorded stop does not: the budget being asked about decides where the run ends, on the replay's virtual clock
  const whatIf = recording.whatIf === true;
  const stop = whatIf ? {} : recording.stop || {};
  const wallAc = new AbortController();
  const kind = stop.kind === 'budget' && stop.dimension === 'wall' ? 'wall' : stop.kind === 'cancelled' ? 'cancel' : null;
  let fired = false;
  const trigger = () => { if (fired || !kind) return; fired = true; if (kind === 'wall') wallAc.abort(); else cancel(); };
  const decisions = (recording.decisions || []).map((d) => ({ ...d }));
  const lastDecision = decisions[decisions.length - 1];
  const total = attempts ? attempts.length : 0;
  let consumed = 0;
  const used = attempts ? new Array(attempts.length).fill(false) : [];
  const allConsumed = () => attempts != null && consumed >= total;
  const last = attempts && total ? attempts[total - 1] : null;
  // the stop ended a pending decision on the last attempt
  const stopAtDecision = !!(kind && last && lastDecision && (lastDecision.action === 'stopped' || lastDecision.action === 'cancelled') && lastDecision.nodeId === last.nodeId);
  // the tier each node ran at, so the pre-dispatch "0 means none permitted" rule sees what the live run saw
  const onDevice = new Map();
  for (const a of attempts || []) if (a.usage) onDevice.set(a.nodeId, (onDevice.get(a.nodeId) ?? true) && a.usage.tier === 'on-device');
  for (const s of recording.steps || []) if (s.tier) onDevice.set(s.nodeId, (onDevice.get(s.nodeId) ?? true) && s.tier === 'on-device');
  return {
    attempts, whatIf, wallSignal: attempts && !whatIf ? wallAc.signal : null,
    started() { if (attempts && total === 0) trigger(); },
    next(nodeId) {
      if (!attempts) return null;
      // per node, in recorded order. Parallel branches (WP-14) share no node, so a per-node queue replays a fork the
      // same whatever order its branches dispatched in; outside a fork the walk is sequential and the order is the
      // recording's. A node with nothing left is divergence (compareRuns then reports any other drift).
      const i = attempts.findIndex((a, k) => !used[k] && a.nodeId === nodeId);
      if (i < 0) return null;
      used[i] = true; consumed++;
      return { a: attempts[i], isLast: consumed === total };
    },
    /** before the last attempt's error is re-raised */
    beforeThrow() { if (allConsumed() && !stopAtDecision) trigger(); },
    /** the last attempt was cut off by the stop */
    cutOff() { trigger(); },
    onEmit(type, data) {
      // the last attempt succeeded: the stop came after its step was recorded
      if (type === 'node:finished' && allConsumed() && last?.outcome === 'SUCCEEDED' && data?.step?.nodeId === last.nodeId) trigger();
    },
    async onDecision(request) {
      const d = decisions.shift();
      if (!d || d.nodeId !== request.nodeId) return 'fail';
      if (d.action === 'stopped' || d.action === 'cancelled') {
        // what-if: the recorded run was stopped while this decision was open; nobody answered it, so the run fails here
        if (whatIf) return 'fail';
        trigger(); return new Promise(() => {});
      }
      return d.action;
    },
    tierOf: (node) => (onDevice.get(node.nodeId) ? 'on-device' : null),
    authorize: stop.kind === 'policy' && stop.nodeId ? (node) => {
      if (!allConsumed() || node.nodeId !== stop.nodeId) return true;
      if (stop.hook === 'authorize') { const prefix = `policy: authorize failed at '${stop.nodeId}': `; throw new Error(String(stop.reason || '').startsWith(prefix) ? stop.reason.slice(prefix.length) : String(stop.reason || 'authorize failed')); }
      return false;
    } : null,
    tokenCounter: stop.hook === 'tokenCounter' ? async (node) => {
      if (allConsumed() && node.nodeId === stop.nodeId) throw new Error(stop.message || 'token counter failed');
      return null;
    } : null,
  };
}

/** Executors that answer from a recording. With per-attempt records (runtime-12) every attempt replays as it ended:
 *  a success returns the recorded output, a failure re-raises the recorded error (timeouts and unsettled attempts
 *  included), an attempt the stop cut off waits for that stop. An older recording replays the successful steps only. */
function replayExecutors(def, recording, ctl) {
  const per = new Map();
  for (const s of recording.steps) { if (!per.has(s.nodeId)) per.set(s.nodeId, []); per.get(s.nodeId).push(s); }
  const ex = {};
  const diverged = (node) => { const e = new Error(`replay: no recorded output left for node '${node.nodeId}'`); e.name = 'ReplayDivergenceError'; return e; };
  for (const n of def.nodes) {
    ex[n.nodeId] = async (node, _input, ctx) => {
      if (ctl?.attempts) {
        const got = ctl.next(node.nodeId);
        if (!got) throw diverged(node);
        const { a } = got;
        if (a.outcome === 'SUCCEEDED') {
          const s = per.get(node.nodeId)?.shift();
          if (s) { ctx.reportUsage(replayUsage(s)); return s.output; }
          // a success that never became a step: only the last attempt of a run whose token counter failed after it
          if (!(got.isLast && ctl.tokenCounter)) throw diverged(node);
          if (a.usage) ctx.reportUsage(attemptReplayUsage(a.usage));
          return '';
        }
        if (a.usage) ctx.reportUsage(attemptReplayUsage(a.usage));
        // what-if: an attempt the recorded stop cut off has no recorded end; the run would go on beyond the recording
        if (a.endedBy && ctl.whatIf) throw diverged(node);
        if (a.endedBy) {
          // cut off by the wall clock or a cancel: wait for that stop (a settled attempt then ends, an unsettled one never does)
          ctl.cutOff();
          await new Promise((res) => { if (ctx.signal.aborted) res(); else ctx.signal.addEventListener('abort', () => res(), { once: true }); });
          if (!a.settled) await new Promise(() => {});
          const e = new Error('aborted'); e.name = 'AbortError'; throw e;
        }
        ctl.beforeThrow();
        throw new ReplayedAttemptError(rebuildError(a.error), { timeout: a.outcome === 'TIMED_OUT', settled: a.settled });
      }
      const q = per.get(node.nodeId);
      const s = q && q.shift();
      if (!s) throw diverged(node);
      ctx.reportUsage(replayUsage(s));
      return s.output;
    };
  }
  return ex;
}

/** A recorded rejected usage report (LOOP-USAGE-INVALID) is re-reported as rejected (mergeUsage passes it through). */
function replayRejected(out, r) {
  if (typeof r.usageInvalid === 'string' && r.usageInvalid) out.usageInvalid = r.usageInvalid;
  if (typeof r.toolCallsInvalid === 'string' && r.toolCallsInvalid) out.toolCallsInvalid = r.toolCallsInvalid;
}

/** The usage a recorded failed attempt re-reports on replay. */
function attemptReplayUsage(u) {
  const out = { tokensIn: u.tokensIn ?? undefined, tokensOut: u.tokensOut ?? undefined, toolCalls: u.toolCalls ?? undefined };
  if (u.tier) out.tier = u.tier;
  replayRejected(out, u);
  if (u.costState === 'priced' && Number.isSafeInteger(u.costMinor) && u.currency) out.cost = { amountMinor: u.costMinor, currency: u.currency, ...(Number.isSafeInteger(u.costMicro) ? { microMinor: u.costMicro } : {}) };
  else if (u.costState === 'unknown' || u.costState === 'not-measured') out.measured = false;
  return out;
}

/** The usage a recorded step re-reports on replay. A WP-13 recording carries the money outcome (tier, measured Money,
 *  or nothing for an unknown cost, which then stays unknown); an older one only a legacy cost number. */
function replayUsage(s) {
  const u = { tokensIn: s.tokensIn ?? undefined, tokensOut: s.tokensOut ?? undefined, estimated: s.estimated };
  if (s.tier) u.tier = s.tier;
  replayRejected(u, s);
  if (s.costState === 'priced' && Number.isSafeInteger(s.costMinor) && s.currency) u.cost = { amountMinor: s.costMinor, currency: s.currency, ...(Number.isSafeInteger(s.costMicro) ? { microMinor: s.costMicro } : {}) };
  else if (s.costState == null && s.cost != null) u.cost = s.cost;
  else if (s.costState === 'unknown' || s.costState === 'not-measured') u.measured = false;
  return u;
}

/** NodeAttempt.usage (additional property): what one attempt reported and was charged. */
function attemptUsage(c, currency) {
  return {
    tokensIn: c.tokensIn, tokensOut: c.tokensOut, toolCalls: c.toolCalls, tier: c.tier,
    cost: c.cost.state === 'priced' ? { amountMinor: c.cost.minor, currency, ...(costMicroOf(c.cost) % 1_000_000 ? { microMinor: costMicroOf(c.cost) } : {}) } : c.cost.state === 'free' ? { amountMinor: 0, currency } : { unknown: true, reason: c.cost.reason ?? null },
  };
}

/** LoopRun.usage (additional property): run totals, cost as Money or { unknown, reason, atLeast }, and the tier split. */
function runUsage(res) {
  const u = res.usage;
  return { tokensIn: u.tokensIn, tokensOut: u.tokensOut, cost: u.cost, costMicroMinor: u.costMicroMinor ?? null, toolCalls: u.toolCalls, steps: u.steps, attempts: u.attempts, rounds: u.rounds, tierSplit: u.tierSplit, overshoot: u.overshoot ?? [] };
}

export { effectiveLimits };

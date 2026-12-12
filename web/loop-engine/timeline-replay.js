/* Timeline replay (wave-2 fix 4): replay and the what-if as a deterministic re-execution of the recorded run.

   A recording of version 2 (loop-recording/1 with `version: 2`, made by run-driver.js) carries the run's timeline on
   its own clock, relative to the run's start: for every attempt, successful or failed, its node and branch, when it
   started, when its executor returned or threw (raisedAtMs), when the runner aborted it (abortedAtMs: a timeout, a
   cancel, the wall clock or a sibling branch's stop) and when it then settled, and every usage report it made with its
   time (reports after the attempt was aborted, and late ones, are marked); the run's check points (every hop, step
   receipt, retry re-check and authorize call), every decision with the time it was answered, the time of a cancel,
   the tier the host bound each node to, the pricing book and the run options.

   Replaying it runs the live engine itself on a VirtualClock (clock.js) with executors that play each recorded
   attempt back on that clock: its reports at their times, its end at its recorded end. Nothing is approximated: the
   engine's own budget logic runs at the same check points with the same spend, so the timeline reproduces branch
   completion order, failed attempts' time, tool calls, timeouts and cuts.

   Two modes:
   - 'recorded' (replayRun): what did not come from an executor ends the run where the recording says: a timeout, a
     wall-clock cut and a stop during a decision happen at their recorded times (so a real-clock recording replays
     exactly, whatever the timer jitter was), and the wall budget is otherwise checked on the recorded clock.
   - 'whatIf' (replayWhatIf): the budget asked about decides. Timeouts and the wall deadline are timers on the virtual
     clock, as in a live run. A recorded cancel, decision, authorize answer or token-counter result is replayed where it
     happened. When the run under the new budget needs something the recording does not hold (an attempt it never ran,
     an attempt it cut off running on past that cut, a decision nobody gave, a gateway decision it never made), the
     simulation stops there: the run was still going at that time, and the answer says so (beyondRecording). When the
     answer depends on something the recording cannot tell (a subloop child on a smaller budget carve; an attempt cut at
     another time than recorded that reported usage after its cut), it is refused (WhatIfUnanswerableError).

   Assumption: an attempt the what-if stops at a time the recorded run did not stop it is assumed to run on as recorded
   (a stopped provider call is still billed): its reports keep coming at their recorded times and it ends when it did,
   and the engine's own grace window decides what is charged and whether it settled, as for a live executor that does
   not stop on its abort signal. Money is then never under-counted. */

import { ReplayDivergenceError, chooseAllWith } from './gateway.js';
import { NOTE, CHILD_STEPS, TIMEOUT_NOW, CUT_UNKNOWN } from './graph-runner.js';
import { PRIO_EXEC, PRIO_ENGINE } from './clock.js';
import { PricingBook } from './pricing.js';

/** The recording version this engine writes: 2 added the attempt timeline, 3 the run's event sequence (every engine
 *  turn and every executor event numbered in order, so events that share a millisecond replay in recorded order). */
export const RECORDING_VERSION = 3;

/** A recording this engine re-executes on a timeline: version 3 (with the event sequence), attempts and check points
 *  present. A version 2 recording replays the earlier way (replayRun) and is too old for a what-if; a version newer than
 *  this engine's is not one it can read (isNewerRecording). */
export function isTimelineRecording(r) { return !!r && Number(r.version) === RECORDING_VERSION && Array.isArray(r.attempts) && Array.isArray(r.checks) && Array.isArray(r.turns); }
/** A recording made by a newer engine (a version above RECORDING_VERSION): refused, never read as an older one. */
export function isNewerRecording(r) { return !!r && Number.isFinite(Number(r.version)) && Number(r.version) > RECORDING_VERSION; }

/** A what-if the recording cannot answer (code: RECORDING_TOO_OLD | SUBLOOP_CARVE | CUT_UNKNOWN). */
export class WhatIfUnanswerableError extends ReplayDivergenceError {
  constructor(message, code) { super(message); this.name = 'WhatIfUnanswerableError'; this.code = code; }
}

export const keyOf = (nodeId, branch) => `${nodeId}\u0000${branch || ''}`;
const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
const CARVE_KEYS = ['steps', 'tokens', 'costMinor', 'toolCalls', 'wallMs'];
const abortError = () => { const e = new Error('aborted'); e.name = 'AbortError'; return e; };
const never = () => new Promise(() => {});

/** Whether a subloop child given `left` (what its token has left now) would run as it did with `rec` recorded. */
export function sameCarve(left, rec, childStop) {
  let equal = true; let looser = true;
  for (const k of CARVE_KEYS) {
    const x = left?.[k] ?? null; const y = rec?.[k] ?? null;
    if (x === y) continue;
    equal = false;
    if (!(x == null || (y != null && x >= y))) looser = false;
  }
  if (equal) return true;
  // a looser carve changes nothing for a child that did not stop on its budget
  return looser && !(childStop && (childStop.kind === 'budget' || childStop.kind === 'cap'));
}

/**
 * The replay controller for a timeline recording. `cancel` cancels the replaying run; `rebuildError` turns a recorded
 * error back into the error class the runner reads; `gate` is the run's TurnGate (clock.js), whose turns this controller
 * places where the recording has them. Returns the executors, the gateway policy wrapper, the runner's timeline hooks,
 * the replayed host hooks and `state` ({ beyond, unanswerable, divergence, runOnCuts }).
 *
 * Ordering: every recorded engine turn ({ id, atMs, seq }), executor event (a usage report, the executor settling) and
 * host event (a decision, a cancel, the wall deadline firing) is placed on the virtual clock at its recorded time with
 * its sequence number as the key, so what happened in one millisecond happens again in that order (clock.js). In a
 * what-if, a turn is placed where it was recorded only when it happens at its recorded time; otherwise the live rule
 * decides (the turn runs at once, or after the turns already waiting), as in a live run on a virtual clock.
 */
export function makeTimelineReplay(recording, { clock, mode, cancel, rebuildError, gate, stoppedCalls = 'upperBound' }) {
  const whatIf = mode === 'whatIf';
  const runOn = stoppedCalls === 'runOn';
  const state = { beyond: null, unanswerable: null, divergence: null, probe: null, runOnCuts: 0, orderAssumed: 0, diverged: false };
  const attemptsBy = new Map(); for (const a of recording.attempts) push(attemptsBy, keyOf(a.nodeId, a.branch), a);
  const stepsBy = new Map(); for (const s of recording.steps || []) push(stepsBy, keyOf(s.nodeId, s.branch), s);
  const checksBy = new Map(); for (const c of recording.checks) push(checksBy, `${c.k}\u0001${keyOf(c.nodeId, c.branch)}`, c);
  const decisionsBy = new Map(); for (const d of recording.decisions || []) push(decisionsBy, d.nodeId, d);
  const turnsBy = new Map(); for (const t of recording.turns || []) push(turnsBy, t.id, t);
  const lastServed = new Map();
  const pending = []; // missing information that ends the what-if unless the run stops first
  const wallAc = new AbortController();
  let openDecision = null;
  const graceMs = Number.isFinite(recording.options?.cancelGraceMs) ? recording.options.cancelGraceMs : 25;
  const SEP = '\u0001';
  // a recorded cancel: at its time and sequence number, or at once when it is the next event of the run (a host that
  // cancelled from inside an event listener or a hook cancelled in the middle of an engine turn)
  const cm = recording.cancelAtMs != null ? { done: false } : null;
  const fireCancel = () => { if (!cm || cm.done) return; cm.done = true; cancel('replayed cancellation'); };

  /** A timer at a recorded (time, sequence number): fn runs in a turn of its own. */
  const execPending = new Set(); // executor events placed on the clock that have not happened yet
  const keyed = (t, key, fn, tag = 'exec') => {
    if (tag !== 'exec') return clock.timerAt(t, fn, { prio: PRIO_EXEC, key: typeof key === 'number' ? key : null, tag });
    const e = { at: t, key: typeof key === 'number' ? key : Infinity };
    const cancel = clock.timerAt(t, () => { execPending.delete(e); fn(); }, { prio: PRIO_EXEC, key: typeof key === 'number' ? key : null, tag });
    execPending.add(e);
    return () => { execPending.delete(e); cancel(); };
  };
  /** Resolves at a recorded (time, sequence number) when that is later than now, in a turn of its own; else undefined
   *  (the continuation goes on in its own turn, as it did live). */
  const waitFor = (t, key) => {
    if (!(typeof t === 'number' && t > clock.now())) return undefined;
    // the recorded run's clock moved inside a turn (a real clock): move it the same way, without leaving the turn
    if ((!whatIf || !state.diverged) && clock.advanceTo(t, typeof key === 'number' ? key : Infinity)) return undefined;
    return new Promise((res) => keyed(t, key, () => { gate.claim(); res(); }, 'wait'));
  };
  // the recorded turns: placed at their recorded time and sequence number. A what-if follows the recorded timeline
  // until its run does something the recorded run did not (a stop of its own, the wall deadline at another time, a cut
  // the recording does not have: state.diverged); from there a recorded turn is placed only where it happens at its
  // recorded time, and the live rule decides the rest
  const fits = (t, at) => (whatIf && state.diverged ? t.atMs === at : t.atMs >= clock.now());
  // turns placed on the clock that have not run yet
  const placedTurns = new Set();
  const place = (at, key, run, id = null) => {
    const e = { at, key, run, id };
    e.cancel = keyed(at, key, () => { placedTurns.delete(e); gate.claim(); run(); }, 'turn');
    placedTurns.add(e);
  };
  // leaving the recorded timeline: the turns placed but not run yet join the gate's queue in recorded order, and from
  // here on every turn follows the live rule (at once, or behind the turns already waiting), as in a live run on a
  // virtual clock; executor events stay at their recorded times
  const diverge = () => {
    if (state.diverged) return;
    state.diverged = true;
    const xs = [...placedTurns].sort((x, y) => (x.at - y.at) || (x.key === y.key ? 0 : x.key < y.key ? -1 : 1));
    for (const e of xs) {
      // a turn the recording has after an executor event still to come stays where it is (a real clock interleaves
      // them; where the what-if's own turns come against them is then not known: orderAssumed)
      const blocked = [...execPending].some((x) => x.at < e.at || (x.at === e.at && x.key < e.key));
      if (blocked) { state.orderAssumed++; break; }
      placedTurns.delete(e);
      e.cancel();
      // a late charge of a real-clock recording: where it comes against the what-if's own turns is not known
      if (recording.clock === 'real' && e.id && e.id.startsWith(`late${SEP}`)) state.orderAssumed++;
      gate.enqueue(e.run);
    }
  };
  // real-clock recordings: the attempts whose recorded reports may still be due when the what-if's run ends
  const lateWatch = [];
  gate.placer = (id, run) => {
    if (whatIf && state.diverged) {
      // a late charge off the timeline of a real-clock recording: whether it came before the what-if's own turns is not
      // known (counted, see end())
      if (recording.clock === 'real' && id.startsWith(`late${SEP}`)) state.orderAssumed++;
      return false;
    }
    const q = turnsBy.get(id); const t = q?.[0];
    // a turn the recording does not have, while the replay follows it: it came after the recorded run ended (or never)
    if (!t) { place(Math.max(clock.now(), recording.runEndMs ?? 0), Infinity, run, id); return true; }
    if (!fits(t, clock.now())) return false;
    q.shift();
    if (clock.curKey === t.seq && clock.now() === t.atMs) { gate.claim(); run(); return true; }
    place(t.atMs, t.seq, run, id);
    return true;
  };
  gate.timerPlacer = (id, at) => {
    // the wall deadline at the recorded limit fires where it fired (a real clock fires late)
    if (/(^|\u0002)wall$/.test(id)) {
      if (whatIf && recording.wallFiredAtMs != null && recording.wallLimitMs != null && at === recording.wallLimitMs) return { at: recording.wallFiredAtMs, key: recording.wallFiredSeq };
      // another deadline: armed when the run started, it fires before every engine timer the recorded run armed later
      // for that millisecond (an attempt's timeout, a backoff, a grace window), after its executor events
      if (whatIf) {
        const first = timerTurnAt.get(at);
        return { at, key: first == null ? Infinity : first - 0.5 };
      }
      return null;
    }
    if (whatIf && state.diverged) return null;
    const t = turnsBy.get(id)?.[0];
    // (only a turn that was this timer firing: one that a stop or a settling executor ended early was not)
    if (!t || !t.timer || !fits(t, at)) return null;
    return { at: t.atMs, key: t.seq };
  };
  // the first engine-timer turn (timeout, backoff, grace window) the recording has at each millisecond
  const timerTurnAt = new Map();
  for (const t of recording.turns || []) if (t.timer && !(timerTurnAt.get(t.atMs) <= t.seq)) timerTurnAt.set(t.atMs, t.seq);
  const recStops = (recording.budgetStops || []).slice();
  // the recorded check points a budget or cap stop came right after (by sequence number), and the last recorded check
  // point each check of the replaying run matched
  const stopAfter = new Set((recording.budgetStops || []).map((x) => x.seq - 1));
  const lastCheck = new Map();
  const lastCheckOf = new Map(); // branch -> the last recorded check point its checks matched
  const checkSeqs = new Set(recording.checks.map((c) => c.seq));
  const sigOf = (r, branch) => JSON.stringify([r.kind, r.reason ?? null, r.dimension ?? null, r.nodeId ?? null, branch || null]);

  const markBeyond = (info) => {
    if (state.beyond || state.unanswerable) return;
    state.beyond = { ...info, atMs: clock.now(), spend: state.probe ? state.probe() : null };
    clock.halt();
  };
  const unanswerable = (code, message) => { if (!state.unanswerable && !state.beyond) { state.unanswerable = { code, message }; clock.halt(); } };
  const divergence = (message) => { if (!state.divergence) state.divergence = message; };
  /** The what-if needs `info` unless, by the end of this instant, the run no longer does (`still()` false). */
  const needs = (info, still) => {
    pending.push({ info, still });
    clock.endOfInstant(() => { if (still()) markBeyond(info); });
  };

  /** Plays one recorded attempt back on the clock: its usage reports and its executor's end at their recorded times
   *  and sequence numbers; what the engine did (observing the end, a timeout, a cut) happens in the engine's turns. */
  function play(a, node, ctx, k) {
    return new Promise((resolve, reject) => {
      const sig = ctx.signal;
      let done = false;
      const aid = `${node.nodeId}${SEP}${a.branch || ''}${SEP}${a.attemptNumber}`;
      // how long the recording saw this attempt: to its end when it settled, else until the recorded run ended
      const observedUntil = a.settledAtMs != null ? a.settledAtMs : (recording.runEndMs ?? a.endedAtMs ?? 0);
      const report = (r) => ctx.reportUsage(r.usage);
      const finishChild = () => { if (a.childSteps != null) ctx[CHILD_STEPS]?.(a.childSteps); if (a.subloop) ctx[NOTE]?.(a.subloop); };
      const reports = Array.isArray(a.reports) ? a.reports : [];
      // the executor settled before its signal aborted (or was never aborted): that end is its own
      const ownEnd = a.settledAtMs != null && (a.abortSeq == null || (a.settleSeq ?? Infinity) < a.abortSeq);
      const settle = () => {
        if (done) return;
        done = true;
        finishChild();
        if (a.raisedAtMs != null && a.outcome === 'SUCCEEDED') {
          const s = stepsBy.get(k)?.shift();
          if (s) { resolve(s.output); return; }
          // a success that never became a step: its token counter failed after it
          if (a.counted && a.counted.error != null) { resolve(''); return; }
          const m = `replay: no recorded output left for node '${node.nodeId}'`;
          divergence(m);
          const e = new Error(m); e.name = 'ReplayDivergenceError'; reject(e);
          return;
        }
        if (a.raisedAtMs != null) { reject(rebuildError(a.error)); return; }
        // ended after a timeout, a cut or a cancel had already ended the attempt for the engine
        reject(abortError());
      };
      const pendingReports = new Map(); // recorded reports not yet made: report -> cancel
      // (a report after the abort of an attempt whose executor had already settled is the executor's own, not its answer
      // to the abort: it comes whether or not the attempt is aborted)
      const own = (r) => !r.afterAbort || ownEnd;
      for (const r of reports) if (own(r)) pendingReports.set(r, keyed(r.atMs, r.seq, () => { pendingReports.delete(r); report(r); }));
      if (whatIf && recording.clock === 'real') lateWatch.push({ a, pendingReports, report });
      if (ownEnd) keyed(a.settledAtMs, a.settleSeq, settle);
      // a recorded timeout happens where it was recorded, in both modes (it does not depend on the budget)
      const to = turnsBy.get(`timeout${SEP}${aid}`)?.[0];
      if (to) keyed(to.atMs, to.seq, () => { if (!done && !sig.aborted) ctx[TIMEOUT_NOW]?.(); }, 'timeout');
      // what-if: the recording stopped seeing an attempt that had not settled when the recorded run ended; if the run
      // under this budget is still going then, what the attempt did next (its end, a late report) is not recorded
      if (whatIf && a.settledAtMs == null && Number.isFinite(observedUntil)) {
        keyed(observedUntil, Infinity, () => clock.endOfInstant(() => { if (!done) markBeyond({ nodeId: a.nodeId, branch: a.branch ?? null, what: 'an attempt the recorded run stopped watching before it settled' }); }));
      }
      // the recording cut this attempt off where the what-if does not: under this budget it runs on, and how it ended is not recorded
      if (whatIf && a.endedBy != null && a.abortedAtMs != null && !ownEnd) {
        keyed(a.abortedAtMs, a.abortSeq, () => {
          if (done || sig.aborted) return;
          needs({ nodeId: a.nodeId, branch: a.branch ?? null, what: 'an attempt the recorded run cut off' }, () => !done && !sig.aborted);
        });
      }
      const onAbort = () => {
        const tau = clock.now();
        const recAbort = a.abortSignalAtMs ?? a.abortedAtMs ?? null;
        // the recorded cut itself: while the what-if follows the recorded timeline, or at the recorded time
        const cause = (x) => (x?.name === 'TimeoutError' ? 'timeout' : x?.message === 'wall-clock budget exhausted' ? 'wall' : 'cancel');
        const recCause = a.endedBy === 'wall' ? 'wall' : a.endedBy === 'cancel' ? 'cancel' : a.outcome === 'TIMED_OUT' ? 'timeout' : null;
        // (off the timeline, a cut at the recorded time and of the recorded kind is the recorded one on a virtual clock;
        // on a real clock a millisecond holds many events, so there it is not)
        const sameCut = a.abortSeq != null && recAbort != null && (!state.diverged || (recording.clock !== 'real' && tau === recAbort && recCause === cause(sig.reason)));
        if (whatIf && !sameCut) diverge();
        if (whatIf && !sameCut) {
          // stopped where the recorded run did not stop it (the wall clock, a sibling branch's stop, a cancel): the call is
          // assumed to run on as recorded (a stopped provider call is still billed): its reports keep coming at their
          // times and it ends when it did, and the engine's grace window decides what is charged and whether it settled.
          // That needs the attempt's recorded behaviour up to the end of the grace window (or its end); a subloop child
          // cut at another point than recorded has a spend the recording does not hold
          if (done) return;
          const child = a.childSteps != null || !!a.subloop;
          const where = `'${a.nodeId}'${a.branch ? ` (branch '${a.branch}')` : ''}`;
          if (child) { unanswerable('CUT_UNKNOWN', `what-if depends on how the subloop child at ${where} would have ended if stopped at ${tau} ms${recAbort == null ? '' : ` instead of ${recAbort} ms`}: its spend at that point is not in the recording`); return; }
          const need = Math.min(a.settledAtMs ?? Infinity, tau + graceMs);
          if (need > observedUntil) { unanswerable('CUT_UNKNOWN', `what-if depends on what ${where} did until ${need} ms (stopped at ${tau} ms, with the ${graceMs} ms grace window), but the recording saw it only until ${observedUntil} ms`); return; }
          state.runOnCuts++;
          if (runOn) {
            // the 'runOn' assumption (the host's calls do not stop when aborted): the call goes on as recorded, its
            // reports at their times, and the grace window decides what counts (exact for such executors)
            for (const r of reports) if (!own(r)) keyed(r.atMs, r.seq, () => report(r));
            if (!ownEnd && a.settledAtMs != null) keyed(a.settledAtMs, a.settleSeq, settle);
            return;
          }
          // the default ('upperBound'): money never under-counted. What the stopped call spends is not known, so it is
          // charged everything the recorded call reported, at once (a stopped call is taken never to spend more than the
          // whole call did), and its cost is then unknown; it settles when the recorded call settled, and the engine's
          // grace window decides whether that is in time
          // (on a real clock the recording may also end before the call's last reports, which then come before its charge:
          // its token and tool-call counts are then not known either)
          ctx[CUT_UNKNOWN]?.(`what '${a.nodeId}' spent after it was stopped at ${tau} ms is not in the recording (at most what the whole recorded call reported, which is charged)`, { counts: recording.clock === 'real' });
          for (const r of reports) {
            if (pendingReports.has(r)) { pendingReports.get(r)(); pendingReports.delete(r); report(r); } else if (!own(r)) report(r);
          }
          // a typed tool call that reported no tool calls counts one when stopped without a report: at least that
          if (node.category === 'TYPED_TOOL') {
            const tc = reports.map((r) => r.usage?.toolCalls).filter((x) => x != null);
            const sum = tc.reduce((t, x) => t + (Number.isSafeInteger(x) && x >= 0 ? x : 0), 0);
            if (tc.length && sum < 1) ctx.reportUsage({ toolCalls: 1 - sum });
          }
          if (!ownEnd && a.settledAtMs != null) keyed(a.settledAtMs, a.settleSeq, settle);
          return;
        }
        // the rest of the attempt as recorded: its reports after the stop, and its end
        for (const r of reports) if (!own(r)) keyed(r.atMs, r.seq, () => report(r));
        if (!ownEnd && a.settledAtMs != null) keyed(a.settledAtMs, a.settleSeq, settle);
      };
      if (sig.aborted) onAbort(); else sig.addEventListener('abort', onAbort, { once: true });
    });
  }

  function missing(node, ctx) {
    const m = `replay: no recorded output left for node '${node.nodeId}'`;
    if (!whatIf) { divergence(m); const e = new Error(m); e.name = 'ReplayDivergenceError'; return Promise.reject(e); }
    return new Promise(() => {
      // stopped in the instant it was dispatched: what it would have reported or how it would have ended within the grace
      // window is not in the recording (a stopped call is assumed to run on, see above)
      const onAbort = () => unanswerable('CUT_UNKNOWN', `what-if depends on what '${node.nodeId}'${ctx.branch ? ` (branch '${ctx.branch}')` : ''}, an attempt the recorded run never made, did in the ${graceMs} ms grace window after it was stopped at ${clock.now()} ms`);
      if (ctx.signal.aborted) { onAbort(); return; }
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      needs({ nodeId: node.nodeId, branch: ctx.branch ?? null, what: 'an attempt the recorded run never made' }, () => !ctx.signal.aborted);
    });
  }

  function serve(node, ctx) {
    const k = keyOf(node.nodeId, ctx.branch);
    const a = attemptsBy.get(k)?.shift();
    if (!whatIf && ctx.signal.aborted && !a) return Promise.reject(abortError());
    if (!a) return missing(node, ctx);
    lastServed.set(k, a);
    if (whatIf && a.remaining && !sameCarve(ctx.remaining, a.remaining, a.childStop)) {
      unanswerable('SUBLOOP_CARVE', `what-if depends on how the subloop child at '${node.nodeId}' would have run on a different budget carve (${JSON.stringify(ctx.remaining && Object.fromEntries(CARVE_KEYS.map((x) => [x, ctx.remaining[x] ?? null])))} instead of the recorded ${JSON.stringify(a.remaining)}); the recording holds only the child run it made`);
      return never();
    }
    return play(a, node, ctx, k);
  }

  const hooks = recording.hooks || {};
  /** A recorded host answer: a promise when the live hook answered asynchronously (its answer is then observed in an
   *  engine turn of its own, placed where the recording has it). */
  const answer = (async, fn, turn) => {
    if (!async) return fn();
    return new Promise((res, rej) => {
      const go = () => { try { res(fn()); } catch (e) { rej(e); } };
      // answered when the recorded run had its answer (just before the turn that observed it)
      if (turn && turn.atMs > clock.now()) keyed(turn.atMs, turn.seq - 0.5, go, 'hook'); else go();
    });
  };
  const authTurns = new Map();
  for (const t of recording.turns || []) if (t.id.startsWith(`auth${SEP}`)) push(authTurns, t.id.slice(0, t.id.lastIndexOf(SEP)), t);
  const aidOf = (a) => `${a.nodeId}${SEP}${a.branch || ''}${SEP}${a.attemptNumber}`;
  return {
    state, whatIf,
    executors(def) {
      const ex = {};
      for (const n of def.nodes || []) ex[n.nodeId] = (node, _input, ctx) => serve(node, ctx);
      return ex;
    },
    /** Wraps the ReplayGatewayPolicy: a what-if past the recorded decisions ends there; any other replay error is a divergence. */
    gatewayPolicy(replay, inner) {
      const exhausted = (ctx) => !(replay.queues.get(ctx.branch || '')?.length);
      const wrap = (fn, ctx) => {
        if (whatIf && exhausted(ctx)) {
          needs({ nodeId: ctx.node.nodeId, branch: ctx.branch ?? null, what: 'a gateway decision the recorded run never made' }, () => true);
          return null;
        }
        try { return fn(); } catch (e) { divergence(String(e?.message ?? e)); throw e; }
      };
      return {
        inner: replay,
        choose: (ctx) => {
          if (ctx.outgoing.length <= 1) return replay.choose(ctx);
          const r = wrap(() => replay.choose(ctx), ctx);
          return r === null ? inner.choose(ctx) : r;
        },
        chooseAll: (ctx) => {
          const r = wrap(() => replay.chooseAll(ctx), ctx);
          return r === null ? chooseAllWith(inner, ctx) : r;
        },
      };
    },
    timeline: {
      recordedTimeouts: true,
      attach({ probe }) { state.probe = probe; },
      checked() { if (cm && !cm.done && (!whatIf || !state.diverged) && typeof recording.cancelSeq === 'number' && gate.n + 1 === recording.cancelSeq) fireCancel(); },
      /** A token of the what-if's run stopped: a budget or cap stop the recorded run did not make is where it leaves the recorded timeline. */
      stopped(r, tok) {
        if (!whatIf || state.diverged || !r || (r.kind !== 'budget' && r.kind !== 'cap')) return;
        const x = recStops.shift();
        if (!x || x.atMs !== clock.now() || sigOf(x, x.branch) !== sigOf(r, tok?.key)) { diverge(); return; }
        // a stop the recorded run made right after a check point is the same stop only right after that check point
        if (checkSeqs.has(x.seq - 1) && lastCheckOf.get(tok?.key || '')?.seq !== x.seq - 1) diverge();
      },
      /** The what-if's wall deadline fired: where the recorded one fired (the same limit) or a divergence. */
      wallFired() {
        if (!whatIf || state.diverged) return;
        if (!(recording.wallLimitMs != null && recording.wallFiredAtMs === clock.now() && clock.curKey === recording.wallFiredSeq)) diverge();
      },
      until(kind, nodeId, branch) { const k = `${kind}\u0001${keyOf(nodeId, branch)}`; const c = checksBy.get(k)?.shift(); lastCheck.set(k, c ?? null); lastCheckOf.set(branch || '', c ?? null); return waitFor(c?.atMs, c?.seq); },
      /** A check point of the what-if's run passed: where the recorded run stopped there, the what-if leaves its timeline. */
      passed(kind, nodeId, branch) {
        if (!whatIf || state.diverged) return;
        const c = lastCheck.get(`${kind}\u0001${keyOf(nodeId, branch)}`);
        if (c && stopAfter.has(c.seq)) diverge();
      },
      /** The run is about to end. A replay ends when the recorded run ended. A what-if off the timeline of a real-clock
       *  recording: a usage report the recording has for an attempt that already ran, due by now, is charged before the
       *  end (where it came relative to the what-if's own turns is not in the recording; money never under-counted). */
      end() {
        if (!whatIf) return waitFor(recording.runEndMs, Infinity);
        if (!state.diverged || recording.clock !== 'real') return undefined;
        let any = false;
        for (const w of lateWatch) for (const [r, cancelR] of [...w.pendingReports]) if (r.atMs <= clock.now() && r.late) { cancelR(); w.pendingReports.delete(r); w.report(r); any = true; state.orderAssumed++; }
        // late charges waiting for their recorded place: charged now
        for (const e of [...placedTurns]) if (e.id && e.id.startsWith(`late${SEP}`) && e.at <= clock.now()) { e.cancel(); placedTurns.delete(e); gate.enqueue(e.run); any = true; state.orderAssumed++; }
        return any ? gate.turn('end') : undefined;
      },
      attemptStart(nodeId, branch) { const a = attemptsBy.get(keyOf(nodeId, branch))?.[0]; return waitFor(a?.startedAtMs, a?.startSeq); },
    },
    replayWall: whatIf ? null : wallAc.signal,
    started() {
      // a recorded cancel happens where it happened (its time and sequence number), in both modes
      if (cm) keyed(recording.cancelAtMs, recording.cancelSeq, fireCancel, 'cancel');
      // replay: the recorded wall-clock deadline fires when it fired live (it ends a backoff, a grace window or a decision too)
      if (!whatIf && typeof recording.wallFiredAtMs === 'number') keyed(recording.wallFiredAtMs, recording.wallFiredSeq, () => wallAc.abort(), 'wall');
    },
    decided() { openDecision = null; },
    async onDecision(request) {
      const d = decisionsBy.get(request.nodeId)?.shift();
      const mine = {};
      openDecision = mine;
      if (!d) {
        if (whatIf) { needs({ nodeId: request.nodeId, branch: null, what: 'a decision the recorded run never asked for' }, () => openDecision === mine); return never(); }
        return 'fail';
      }
      if (d.action === 'retry' || d.action === 'fail') { await new Promise((res) => keyed(d.atMs, d.seq, res, 'decision')); return d.action; }
      // the recorded decision was ended by the wall clock or a cancel
      if (d.action === 'stopped') {
        const fire = () => {
          if (openDecision !== mine) return;
          if (whatIf) needs({ nodeId: request.nodeId, branch: null, what: 'a decision nobody answered in the recorded run' }, () => openDecision === mine);
          else wallAc.abort();
        };
        if (typeof d.atMs === 'number') keyed(d.atMs, d.seq, fire, 'decision'); else fire();
      }
      return never();
    },
    tierOf: (node) => recording.tiers?.[node.nodeId] ?? null,
    pricingBook: recording.pricing ? new PricingBook(recording.pricing.byModel || {}, recording.pricing.fallback, { currency: recording.pricing.currency || 'USD' }) : null,
    authorize: hooks.authorize ? (node, ctx) => {
      const c = checksBy.get(`auth\u0001${keyOf(node.nodeId, ctx?.branch)}`)?.shift();
      if (!c) return true; // past the recording: the attempt after it is missing anyway
      return answer(c.async, () => { if (c.error != null) throw new Error(c.error); return !!c.ok; }, c.async ? authTurns.get(`auth${SEP}${node.nodeId}${SEP}${ctx?.branch || ''}`)?.shift() : null);
    } : null,
    tokenCounter: hooks.tokenCounter ? (node, input) => {
      const a = lastServed.get(keyOf(node.nodeId, input?.branch));
      const c = a?.counted;
      if (!c) return null;
      return answer(c.async, () => { if (c.error != null) throw new Error(c.error); return c.result ?? null; }, turnsBy.get(`count${SEP}${aidOf(a)}`)?.[0]);
    } : null,
    onStep: hooks.onStep ? (step) => {
      const a = lastServed.get(keyOf(step.nodeId, step.branch));
      return a?.onStepAsync ? answer(true, () => undefined, turnsBy.get(`onStep${SEP}${aidOf(a)}`)?.[0]) : undefined;
    } : null,
    /** After the run finished: missing information it needed and still needed then. */
    settle() { for (const p of pending) if (p.still()) { markBeyond(p.info); break; } },
  };
}

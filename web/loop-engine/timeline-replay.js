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
import { NOTE, CHILD_STEPS, TIMEOUT_NOW } from './graph-runner.js';
import { PRIO_EXEC, PRIO_ENGINE } from './clock.js';
import { PricingBook } from './pricing.js';

/** The recording version this engine writes: 2 adds the attempt timeline (older recordings replay as before). */
export const RECORDING_VERSION = 2;

/** A recording with the attempt timeline (version 2 or later, attempts and check points present). */
export function isTimelineRecording(r) { return !!r && Number(r.version) >= 2 && Array.isArray(r.attempts) && Array.isArray(r.checks); }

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
 * error back into the error class the runner reads. Returns the executors, the gateway policy wrapper, the runner's
 * timeline hooks, the replayed host hooks and `state` ({ beyond, unanswerable, divergence }).
 */
export function makeTimelineReplay(recording, { clock, mode, cancel, rebuildError }) {
  const whatIf = mode === 'whatIf';
  const state = { beyond: null, unanswerable: null, divergence: null, probe: null };
  const attemptsBy = new Map(); for (const a of recording.attempts) push(attemptsBy, keyOf(a.nodeId, a.branch), a);
  const stepsBy = new Map(); for (const s of recording.steps || []) push(stepsBy, keyOf(s.nodeId, s.branch), s);
  const checksBy = new Map(); for (const c of recording.checks) push(checksBy, `${c.k}\u0001${keyOf(c.nodeId, c.branch)}`, c);
  const decisionsBy = new Map(); for (const d of recording.decisions || []) push(decisionsBy, d.nodeId, d);
  const lastServed = new Map();
  const pending = []; // missing information that ends the what-if unless the run stops first
  const wallAc = new AbortController();
  let openDecision = null;
  const graceMs = Number.isFinite(recording.options?.cancelGraceMs) ? recording.options.cancelGraceMs : 25;
  let counts = null;
  // a recorded cancel is re-applied at its time, once the replay has got as far as the run had (check points, attempts)
  const cm = recording.cancelAtMs != null ? { atMs: recording.cancelAtMs, checks: recording.cancelMark?.checks ?? 0, attempts: recording.cancelMark?.attempts ?? 0, done: false } : null;
  const reached = () => { const c = counts ? counts() : { checks: Infinity, attempts: Infinity }; return c.checks >= cm.checks && c.attempts >= cm.attempts; };
  const maybeCancel = () => {
    if (!cm || cm.done || clock.now() < cm.atMs || !reached()) return;
    cm.done = true; cancel('replayed cancellation');
  };
  /** Before the run moves past where the recorded cancel came: wait for its time and apply it. */
  const gateDue = () => !!(cm && !cm.done && reached());
  const gate = async () => {
    if (!gateDue()) return;
    await sleepUntil(cm.atMs);
    maybeCancel();
  };
  /** A wait (a promise) only when one is needed: an extra turn would reorder concurrent branches at the same instant. */
  const waitFor = (t, again = false) => {
    const late = typeof t === 'number' && t > clock.now();
    if (!late && !gateDue()) return undefined;
    return (async () => { await gate(); await sleepUntil(t); if (again) await gate(); })();
  };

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

  const sleepUntil =(t) => (typeof t === 'number' && t > clock.now() ? clock.sleepUntil(t, null, { prio: PRIO_EXEC }) : null);

  /** Plays one recorded attempt back on the clock. */
  function play(a, node, ctx, k) {
    return new Promise((resolve, reject) => {
      const sig = ctx.signal;
      const timers = [];
      let done = false; let timedOut = false;
      // how long the recording saw this attempt: to its end when it settled, else until the recorded run ended
      const observedUntil = a.settledAtMs != null || a.raisedAtMs != null ? Math.max(a.settledAtMs ?? -Infinity, a.raisedAtMs ?? -Infinity) : (recording.runEndMs ?? a.endedAtMs ?? 0);
      const at = (t, fn) => { timers.push(clock.timerAt(t, fn, { prio: PRIO_EXEC, tag: 'exec' })); };
      const recAbort = a.abortedAtMs ?? null;
      const reports = Array.isArray(a.reports) ? a.reports : [];
      const after = reports.filter((r) => r.afterAbort);
      const report = (r) => ctx.reportUsage(r.usage);
      const finishChild = () => { if (a.childSteps != null) ctx[CHILD_STEPS]?.(a.childSteps); if (a.subloop) ctx[NOTE]?.(a.subloop); };
      for (const r of reports) if (!r.afterAbort) at(r.atMs, () => report(r));
      if (a.raisedAtMs != null) {
        at(a.raisedAtMs, () => {
          if (done) return;
          done = true;
          finishChild();
          if (a.outcome === 'SUCCEEDED') {
            const s = stepsBy.get(k)?.shift();
            if (s) { resolve(s.output); return; }
            // a success that never became a step: its token counter failed after it
            if (a.counted && a.counted.error != null) { resolve(''); return; }
            const m = `replay: no recorded output left for node '${node.nodeId}'`;
            divergence(m);
            const e = new Error(m); e.name = 'ReplayDivergenceError'; reject(e);
            return;
          }
          reject(rebuildError(a.error));
        });
      } else if (recAbort != null) {
        // a recorded timeout happens where it was recorded, in both modes: it does not depend on the budget
        // (an engine timer, as the live attempt timeout was: after executor events and after the wall deadline at that instant)
        if (a.endedBy == null) timers.push(clock.timerAt(recAbort, () => { if (!done && !sig.aborted) { timedOut = true; ctx[TIMEOUT_NOW]?.(); } }, { prio: PRIO_ENGINE, tag: 'timeout' }));
        else at(recAbort, () => {
          if (done || sig.aborted) return;
          if (whatIf) {
            // the recording cut this attempt off here; under this budget it runs on, and how it ends is not recorded
            needs({ nodeId: a.nodeId, branch: a.branch ?? null, what: 'an attempt the recorded run cut off' }, () => !done && !sig.aborted);
            return;
          }
          if (a.endedBy === 'wall') wallAc.abort(); // the recorded wall-clock cut
        });
      }
      // what-if: the recording stopped seeing an attempt that had not settled when the recorded run ended; if the run
      // under this budget is still going then, what the attempt did next (its end, a late report) is not recorded
      if (whatIf && a.raisedAtMs == null && a.settledAtMs == null && Number.isFinite(observedUntil)) {
        at(observedUntil, () => clock.endOfInstant(() => { if (!done) markBeyond({ nodeId: a.nodeId, branch: a.branch ?? null, what: 'an attempt the recorded run stopped watching before it settled' }); }));
      }
      const onAbort = () => {
        if (done) return;
        const tau = clock.now();
        if (whatIf && !timedOut) {
          // stopped by the what-if's budget (the wall clock, a sibling branch's stop) or a recorded cancel: the call is
          // assumed to run on as recorded (a stopped provider call is still billed): its reports keep coming at their
          // times and it ends when it did, and the engine's grace window decides what is charged and whether it
          // settled. That needs the attempt's recorded behaviour up to the end of the grace window (or its end); a
          // subloop child cut at another point than recorded has a spend the recording does not hold
          const child = a.childSteps != null || !!a.subloop;
          const sameCut = recAbort != null && tau === recAbort && a.endedBy != null;
          const where = `'${a.nodeId}'${a.branch ? ` (branch '${a.branch}')` : ''}`;
          if (child && !sameCut) { unanswerable('CUT_UNKNOWN', `what-if depends on how the subloop child at ${where} would have ended if stopped at ${tau} ms${recAbort == null ? '' : ` instead of ${recAbort} ms`}: its spend at that point is not in the recording`); return; }
          const settleT = a.raisedAtMs ?? a.settledAtMs ?? null;
          const need = Math.min(settleT ?? Infinity, tau + graceMs);
          if (need > observedUntil) { unanswerable('CUT_UNKNOWN', `what-if depends on what ${where} did until ${need} ms (stopped at ${tau} ms, with the ${graceMs} ms grace window), but the recording saw it only until ${observedUntil} ms`); return; }
        }
        // the rest of the attempt as recorded: its reports after the stop, and its end
        for (const r of after) at(r.atMs, () => report(r));
        // (settledAtMs is when the executor settled, even after the run stopped waiting for it)
        if (a.raisedAtMs == null && a.settledAtMs != null) {
          const finish = () => { if (done) return; done = true; finishChild(); reject(abortError()); };
          if (a.settledAtMs <= tau) finish(); else at(a.settledAtMs, finish);
        }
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
    maybeCancel();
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
      attach({ probe, counts: c }) { state.probe = probe; counts = c; },
      checked() { maybeCancel(); },
      until(kind, nodeId, branch) { const c = checksBy.get(`${kind}\u0001${keyOf(nodeId, branch)}`)?.shift(); return waitFor(c?.atMs); },
      attemptStart(nodeId, branch) { return waitFor(attemptsBy.get(keyOf(nodeId, branch))?.[0]?.startedAtMs, true); },
    },
    replayWall: whatIf ? null : wallAc.signal,
    started() {
      if (cm) clock.timerAt(cm.atMs, maybeCancel, { prio: PRIO_ENGINE });
      // replay: the recorded wall-clock deadline fires when it fired live (it ends a backoff, a grace window or a decision too)
      if (!whatIf && typeof recording.wallFiredAtMs === 'number') clock.timerAt(recording.wallFiredAtMs, () => wallAc.abort(), { prio: PRIO_ENGINE });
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
      if (d.action === 'retry' || d.action === 'fail') { await sleepUntil(d.atMs); return d.action; }
      // the recorded decision was ended by the wall clock or a cancel
      if (d.action === 'stopped') {
        const fire = () => {
          if (openDecision !== mine) return;
          if (whatIf) needs({ nodeId: request.nodeId, branch: null, what: 'a decision nobody answered in the recorded run' }, () => openDecision === mine);
          else wallAc.abort();
        };
        if (typeof d.atMs === 'number') clock.timerAt(d.atMs, fire, { prio: PRIO_ENGINE }); else fire();
      }
      return never();
    },
    tierOf: (node) => recording.tiers?.[node.nodeId] ?? null,
    pricingBook: recording.pricing ? new PricingBook(recording.pricing.byModel || {}, recording.pricing.fallback, { currency: recording.pricing.currency || 'USD' }) : null,
    authorize: hooks.authorize ? (node, ctx) => {
      const c = checksBy.get(`auth\u0001${keyOf(node.nodeId, ctx?.branch)}`)?.shift();
      if (!c) return true; // past the recording: the attempt after it is missing anyway
      if (c.error != null) throw new Error(c.error);
      return !!c.ok;
    } : null,
    tokenCounter: hooks.tokenCounter ? (node, input) => {
      const c = lastServed.get(keyOf(node.nodeId, input?.branch))?.counted;
      if (!c) return null;
      if (c.error != null) throw new Error(c.error);
      return c.result ?? null;
    } : null,
    /** After the run finished: missing information it needed and still needed then. */
    settle() { for (const p of pending) if (p.still()) { markBeyond(p.info); break; } },
  };
}

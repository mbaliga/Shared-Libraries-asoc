/* Deterministic replay of a recorded run — the web equivalent of Kotlin's RecordingGatewayPolicy used for replay.
   A recording (`execute(...).recording`) holds every node output (with its reported usage) and every gateway decision
   in order. Replaying re-walks the same definition with executors that answer from the recording and a gateway
   policy that replays the recorded choices: no model, tool or human is consulted, and the run reproduces the same
   step sequence, outputs, terminal state and terminal reason. Divergence (a different definition, a node asked for
   more outputs than were recorded, a gateway reached out of order) throws ReplayDivergenceError.

   runtime-12 (R10, R19): a recording also carries every attempt with how it ended, the WAITING_USER decisions, the
   structured stop and the run options (hardCap, budget, visit caps). A failed run re-raises its recorded errors, a
   timed-out attempt times out again, and a stop that did not come from an executor (the wall clock, a cancel, an
   authorize refusal) is replayed where it happened instead of being re-derived from the live clock, so failed,
   stopped and cancelled runs replay to the same terminal state. Options passed to replayRun override the recorded
   ones.

   Wave-2 fix 4: a recording of version 2 carries the run's timeline (every attempt's times and timed usage reports,
   the check points, decisions and cancel with their times, tiers, prices). replayRun re-executes it with the live
   engine on a VirtualClock (clock.js, timeline-replay.js): recorded attempts report and end at their recorded times,
   so the replay reproduces the terminal state, stop reason and dimension exactly. Older recordings replay as above. */

import { LoopRunDriver } from './run-driver.js';
import { ReplayDivergenceError } from './gateway.js';
import { semanticDigest } from './digest.js';
import { VirtualClock, HALTED } from './clock.js';
import { isTimelineRecording, isNewerRecording, WhatIfUnanswerableError, keyOf, RECORDING_VERSION } from './timeline-replay.js';

export { ReplayDivergenceError, WhatIfUnanswerableError, isTimelineRecording, RECORDING_VERSION };

const tooNew = (r) => new ReplayDivergenceError(`recording version ${r.version} is newer than this engine reads (${RECORDING_VERSION}): replay it with that engine`);

export async function replayRun(def, recording, { driver = null, ...opts } = {}) {
  if (!recording || recording.format !== 'loop-recording/1') throw new ReplayDivergenceError('not a loop recording');
  if (isNewerRecording(recording)) throw tooNew(recording);
  const d = (await semanticDigest(def)).digest;
  if (recording.definitionDigest !== d) throw new ReplayDivergenceError(`definition changed since the recording (${recording.definitionDigest} vs ${d})`);
  const recorded = {};
  for (const [k, v] of Object.entries(recording.options || {})) if (v != null && k !== 'cancelGraceMs') recorded[k] = v;
  let out;
  if (isTimelineRecording(recording)) {
    // version 2: re-executed on a virtual clock that reaches every recorded attempt end in recorded order
    const clock = new VirtualClock();
    const drv = new LoopRunDriver({ clock, gatewayPolicy: driver?.gatewayPolicy, idGenerator: driver?.idGenerator, cancelGraceMs: recording.options?.cancelGraceMs ?? driver?.cancelGraceMs });
    let ctl = null;
    try {
      out = await clock.run(() => drv.execute(def, recording.objective, { params: recording.params, ...recorded, ...opts, replay: recording, replayMode: 'recorded', onReplayControl: (c) => { ctl = c; } }));
    } catch (e) { throw new ReplayDivergenceError(`replay diverged: ${e?.message ?? e}`); }
    if (ctl?.state.divergence) throw new ReplayDivergenceError('replay diverged: ' + ctl.state.divergence);
  } else {
    const drv = driver || new LoopRunDriver({});
    out = await drv.execute(def, recording.objective, { params: recording.params, ...recorded, ...opts, replay: recording });
  }
  const diffs = compareRuns(recording, out);
  if (diffs.length) throw new ReplayDivergenceError('replay diverged: ' + diffs.join('; '));
  return out;
}

/** Differences between a recording and a replayed execute() result (empty = identical behaviour). With `usage` (the
 *  default) each step's tokens, tool calls and money outcome are compared too (durations are not: a replay is fast). */
export function compareRuns(recording, replayed, { usage = true } = {}) {
  const diffs = [];
  const a = recording.steps, b = replayed.result.steps;
  if (a.length !== b.length) diffs.push(`step count ${a.length} vs ${b.length}`);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i].nodeId !== b[i].nodeId) diffs.push(`step ${i}: node ${a[i].nodeId} vs ${b[i].nodeId}`);
    else if (JSON.stringify(a[i].output) !== JSON.stringify(b[i].output)) diffs.push(`step ${i}: output differs`);
  }
  // WP-15 (analytics-13): usage is part of behaviour; a replay that reproduces the steps but not their usage has drifted
  if (usage) for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i].nodeId === b[i].nodeId) diffs.push(...usageDrift(i, a[i], b[i]));
  if (JSON.stringify(recording.gateways) !== JSON.stringify(replayed.recording.gateways)) diffs.push('gateway decisions differ');
  // runtime-12: with per-attempt records, the attempt sequence (node and outcome) must match as well
  if (Array.isArray(recording.attempts) && Array.isArray(replayed.recording?.attempts)) {
    // per node, in order (WP-14 branches run concurrently, so attempts of different nodes may interleave differently)
    const sig = (xs) => {
      const per = new Map();
      for (const x of xs) { if (!per.has(x.nodeId)) per.set(x.nodeId, []); per.get(x.nodeId).push(x.outcome); }
      return [...per.keys()].sort().map((k) => `${k}:${per.get(k).join('/')}`).join(',');
    };
    if (sig(recording.attempts) !== sig(replayed.recording.attempts)) diffs.push(`attempts '${sig(recording.attempts)}' vs '${sig(replayed.recording.attempts)}'`);
  }
  if (recording.stoppedBecause !== replayed.result.stoppedBecause) diffs.push(`stop reason '${recording.stoppedBecause}' vs '${replayed.result.stoppedBecause}'`);
  return diffs;
}

/** The money class of a recorded or replayed step: 'priced' | 'free' | 'unpriced' (unknown or not measured), or null
 *  for a recording made before WP-13 (no costState). Replay re-reports an unmeasured step as unmeasured usage, so
 *  'unknown' and 'not-measured' are the same class. */
const costClass = (s) => (s.costState == null ? null : s.costState === 'unknown' || s.costState === 'not-measured' ? 'unpriced' : s.costState);

function usageDrift(i, r, p) {
  const out = [];
  for (const k of ['tokensIn', 'tokensOut']) if ((r[k] ?? null) !== (p[k] ?? null)) out.push(`step ${i}: usage ${k} ${r[k] ?? null} vs ${p[k] ?? null}`);
  if (r.toolCalls != null && p.toolCalls != null && r.toolCalls !== p.toolCalls) out.push(`step ${i}: usage toolCalls ${r.toolCalls} vs ${p.toolCalls}`);
  const rc = costClass(r), pc = costClass(p);
  if (rc != null && pc != null) {
    if (rc !== pc) out.push(`step ${i}: usage cost ${rc} vs ${pc}`);
    else if (rc === 'priced' && (r.costMinor !== p.costMinor || (r.currency ?? null) !== (p.currency ?? null))) out.push(`step ${i}: usage cost ${r.costMinor} ${r.currency ?? ''} vs ${p.costMinor} ${p.currency ?? ''}`.replace(/ +/g, ' '));
  }
  return out;
}

/**
 * What-if replay (WP-15, analytics-13): would this recorded run have stopped under a different budget, and where?
 * The recording (version 2, with the attempt timeline) is re-executed on a virtual clock by the live engine itself under
 * `budget` (a WP-13 per-run override: maxCostMinor, maxTokensTotal, maxToolCalls, maxSteps, maxWallMs, maxRounds,
 * ...): every recorded attempt (failed, retried and timed-out ones included) reports its usage and ends at its recorded
 * time, so the engine's own checks (before each dispatch with the branch shares, after each step, between retries, the
 * wall deadline cutting an attempt in flight) decide, at the same check points, exactly as the live run would have
 * (timeline-replay.js). A budget stop is the answer, not a divergence:
 *   { wouldStop, stopsEarlier, wouldStopAt, phase, dimension, reason, detail, spendAtStop, stepsRun, recordedSteps,
 *     runState, category, beyondRecording, sameAsRecorded, recorded }
 * wouldStopAt is the index of the recorded step at which the run stops: phase 'after-step' (the last step that
 * completed, which overran the budget, or after which the run stopped) or 'before-step' (the first recorded step that
 * never completed). spendAtStop is what the live run would have charged by its stop (money never under-counted: every
 * attempt's reported usage counts, failed ones and cut-off ones included, as live).
 * beyondRecording: the run under this budget would still be running at spendAtStop.elapsedMs, where it needs
 * something the recording does not hold (an attempt the recorded run never made or cut off, a decision it never
 * made); wouldStop is then false, meaning "no stop up to that point", and what happens next is not known.
 * Refused with WhatIfUnanswerableError (a ReplayDivergenceError): a recording without the timeline (made before
 * version 2: 'recording too old for what-if'), a subloop child that would have run on a different budget carve, an
 * attempt cut at another time than recorded that reported usage after its cut. A changed definition, a step the
 * recording never made or a decision out of order throws ReplayDivergenceError.
 */
export async function replayWhatIf(def, recording, { budget = null, hardCap = null, stoppedCalls = 'upperBound' } = {}) {
  return (await simulateWhatIf(def, recording, { budget, hardCap, stoppedCalls })).answer;
}

/** replayWhatIf with the replayed run kept: { answer, out } (out is the what-if's execute() result; null beyond the recording). */
export async function simulateWhatIf(def, recording, { budget = null, hardCap = null, stoppedCalls = 'upperBound' } = {}) {
  if (stoppedCalls !== 'upperBound' && stoppedCalls !== 'runOn') throw new TypeError(`stoppedCalls must be 'upperBound' or 'runOn', not ${JSON.stringify(stoppedCalls)}`);
  if (!recording || recording.format !== 'loop-recording/1') throw new ReplayDivergenceError('not a loop recording');
  if (isNewerRecording(recording)) throw tooNew(recording);
  const d = (await semanticDigest(def)).digest;
  if (recording.definitionDigest !== d) throw new ReplayDivergenceError(`definition changed since the recording (${recording.definitionDigest} vs ${d})`);
  if (!isTimelineRecording(recording)) throw new WhatIfUnanswerableError(`recording too old for what-if: it was made before loop-recording version ${RECORDING_VERSION} and has no ordered event timeline, so the budget checks cannot be re-run at their check points; replay it with replayRun, or record the run again`, 'RECORDING_TOO_OLD');
  const ro = recording.options || {};
  const clock = new VirtualClock();
  const drv = new LoopRunDriver({ clock, idGenerator: () => 'run_whatif', cancelGraceMs: ro.cancelGraceMs ?? undefined });
  let ctl = null;
  let got;
  try {
    got = await clock.run(() => drv.execute(def, recording.objective, {
      params: recording.params, budget, hardCap: hardCap ?? ro.hardCap ?? 24, visitCap: ro.visitCap ?? null, nodeVisitCap: ro.nodeVisitCap ?? null, maxParallel: ro.maxParallel ?? null,
      replay: recording, replayMode: 'whatIf', stoppedCalls, onReplayControl: (c) => { ctl = c; },
    }));
  } catch (e) { throw new ReplayDivergenceError(`what-if replay diverged: ${e?.message ?? e}`); }
  const st = ctl.state;
  if (got !== HALTED) ctl.settle();
  if (st.unanswerable) throw new WhatIfUnanswerableError(st.unanswerable.message, st.unanswerable.code);
  if (st.divergence) throw new ReplayDivergenceError('what-if replay diverged: ' + st.divergence);
  const rec = recording.steps || [];
  if (st.beyond) {
    const sp = st.beyond.spend || {};
    const answer = {
      wouldStop: false, stopsEarlier: false, wouldStopAt: null, phase: null, dimension: null, reason: null, detail: null,
      spendAtStop: { costMinor: sp.costMinor ?? 0, currency: sp.currency ?? null, costKnown: sp.costKnown !== false, tokensIn: sp.tokensIn ?? null, tokensOut: sp.tokensOut ?? null, toolCalls: sp.toolCalls ?? 0, steps: sp.steps ?? 0, elapsedMs: st.beyond.atMs },
      stepsRun: sp.steps ?? 0, recordedSteps: rec.length, runState: 'RUNNING', category: null,
      beyondRecording: true, beyondAt: { atMs: st.beyond.atMs, nodeId: st.beyond.nodeId ?? null, branch: st.beyond.branch ?? null, needs: st.beyond.what ?? null },
      sameAsRecorded: false, recorded: { stoppedBecause: recording.stoppedBecause ?? null },
    };
    return { answer, out: null, runOnCuts: st.runOnCuts, orderAssumed: st.orderAssumed, offTimeline: st.diverged };
  }
  const out = got;
  if (!out.result) throw new ReplayDivergenceError(`what-if replay did not run: ${out.run.terminalReason?.detail ?? out.run.runState}`);
  // every step must be a recorded step of the same node and branch (by occurrence), the decisions a prefix of the recorded ones
  const steps = out.result.steps;
  const mapped = mapSteps(rec, steps);
  const diffs = [];
  steps.forEach((s, i) => {
    const j = mapped[i];
    if (j == null) diffs.push(`step ${i}: node ${s.nodeId}${s.branch ? ` (branch ${s.branch})` : ''} was not recorded`);
    else if (JSON.stringify(rec[j].output) !== JSON.stringify(s.output)) diffs.push(`step ${i}: output differs`);
    else diffs.push(...usageDrift(i, rec[j], s));
  });
  const gotG = out.recording?.gateways || [];
  const want = recording.gateways || [];
  const wantPer = new Map(); for (const g of want) { const k = g.branch || ''; if (!wantPer.has(k)) wantPer.set(k, []); wantPer.get(k).push(JSON.stringify(g)); }
  const seenPer = new Map();
  for (const g of gotG) { const k = g.branch || ''; const i = seenPer.get(k) ?? 0; seenPer.set(k, i + 1); if (wantPer.get(k)?.[i] !== JSON.stringify(g)) { diffs.push('gateway decisions differ'); break; } }
  if (diffs.length) throw new ReplayDivergenceError('what-if replay diverged: ' + diffs.join('; '));
  return { answer: whatIfAnswer(recording, out), out, runOnCuts: st.runOnCuts, orderAssumed: st.orderAssumed, offTimeline: st.diverged };
}

/** The k-th step of a node in a branch is the k-th recorded step of that node in that branch: the recorded index of each step. */
function mapSteps(rec, steps) {
  const idx = new Map();
  rec.forEach((s, j) => { const k = keyOf(s.nodeId, s.branch); if (!idx.has(k)) idx.set(k, []); idx.get(k).push(j); });
  const seen = new Map();
  return steps.map((s) => { const k = keyOf(s.nodeId, s.branch); const n = seen.get(k) ?? 0; seen.set(k, n + 1); return idx.get(k)?.[n] ?? null; });
}

/** The what-if answer for a run (`out`, an execute() result) against the recording it is asked about: replayWhatIf's
 *  answer, and the same answer for a live run under that budget (the differential fuzzer compares the two). */
export function whatIfAnswer(recording, out) {
  const rec = recording.steps || [];
  const res = out.result;
  const steps = res.steps;
  const n = steps.length;
  const mapped = mapSteps(rec, steps);
  const stop = res.stop || {};
  const budgetStop = stop.kind === 'budget' || stop.kind === 'cap';
  const after = budgetStop && stop.kind === 'budget' && stop.nodeId != null && stop.dimension !== 'rounds';
  const ran = new Set(mapped);
  let firstMissing = 0; while (ran.has(firstMissing)) firstMissing++;
  const wouldStopAt = budgetStop ? (after ? (n ? mapped[n - 1] ?? -1 : -1) : firstMissing) : null;
  const same = n === rec.length && res.stoppedBecause === recording.stoppedBecause;
  const u = res.usage || {};
  return {
    wouldStop: budgetStop,
    stopsEarlier: budgetStop && !same && (n < rec.length || res.stoppedBecause !== recording.stoppedBecause),
    wouldStopAt, phase: budgetStop ? (after ? 'after-step' : 'before-step') : null,
    dimension: budgetStop ? stop.dimension ?? null : null, reason: res.stoppedBecause, detail: stop.detail ?? null,
    spendAtStop: {
      costMinor: res.totalCostMinor ?? 0, currency: res.currency ?? null, costKnown: res.costUnknown == null,
      tokensIn: u.tokensIn ?? null, tokensOut: u.tokensOut ?? null, toolCalls: res.toolCalls ?? 0, steps: n, elapsedMs: res.elapsedMs ?? 0,
    },
    stepsRun: n, recordedSteps: rec.length, runState: out.run.runState, category: out.run.terminalReason?.category ?? null,
    beyondRecording: false, sameAsRecorded: same,
    recorded: { stoppedBecause: recording.stoppedBecause ?? null },
  };
}

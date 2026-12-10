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
   ones. */

import { LoopRunDriver } from './run-driver.js';
import { ReplayDivergenceError } from './gateway.js';
import { semanticDigest } from './digest.js';

export { ReplayDivergenceError };

export async function replayRun(def, recording, { driver = null, ...opts } = {}) {
  if (!recording || recording.format !== 'loop-recording/1') throw new ReplayDivergenceError('not a loop recording');
  const d = (await semanticDigest(def)).digest;
  if (recording.definitionDigest !== d) throw new ReplayDivergenceError(`definition changed since the recording (${recording.definitionDigest} vs ${d})`);
  const drv = driver || new LoopRunDriver({});
  const recorded = {};
  for (const [k, v] of Object.entries(recording.options || {})) if (v != null) recorded[k] = v;
  const out = await drv.execute(def, recording.objective, { params: recording.params, ...recorded, ...opts, replay: recording });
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
 * Replays the recording through the driver with `budget` (a WP-13 per-run override: maxCostMinor, maxTokensTotal,
 * maxToolCalls, maxSteps, maxWallMs, maxRounds, ...) on a virtual clock that advances by each recorded step's
 * durationMs, so the wall-clock what-if uses the recorded durations. A budget stop is the answer, not a divergence:
 *   { wouldStop, stopsEarlier, wouldStopAt, phase, dimension, reason, detail, spendAtStop, stepsRun, recordedSteps,
 *     runState, category, beyondRecording, recorded }
 * wouldStopAt is the index of the recorded step at which the run stops: phase 'before-step' (that step would never be
 * dispatched) or 'after-step' (it ran and overran the budget). beyondRecording: the budget is looser than whatever
 * ended the recorded run, so the run would go on past what was recorded (what happens next is unknown).
 * Spend counts every recorded attempt, failed and retried ones included (a recording made before runtime-12 has no
 * attempts and counts its steps only). For a run of plain steps the answer equals what the live run would have charged.
 * A BOUNDED_SUBLOOP step is recorded as one step carrying its whole child's spend, so the what-if cannot re-apply the
 * child's own budget carve under the asked budget: it charges the whole recorded child at once, and the answer is
 * conservative (it may report more spend at the stop than the live run, whose child would have been cut off earlier
 * by its carve; it never reports less, and a stop the live run would make is never missed). Steps are matched to the
 * recording by node and occurrence, not by index: a budget stop at a fork can cut one branch (a retried proposer, say)
 * while another branch's later step completes, and that is still the budget answer. A changed definition, a changed
 * output or usage, a step the recording never made, or a decision out of order still throws ReplayDivergenceError.
 */
export async function replayWhatIf(def, recording, { budget = null, hardCap = 24 } = {}) {
  if (!recording || recording.format !== 'loop-recording/1') throw new ReplayDivergenceError('not a loop recording');
  const d = (await semanticDigest(def)).digest;
  if (recording.definitionDigest !== d) throw new ReplayDivergenceError(`definition changed since the recording (${recording.definitionDigest} vs ${d})`);
  let clock = 0;
  const rec = recording.steps || [];
  // node-attempt identity: the k-th completed step of a node is the k-th recorded step of that node. A budget stop at
  // a fork can drop one branch's step while another branch's later step completes, so the what-if steps need not be
  // an index prefix of the recording; each is matched to its recorded step by node and occurrence instead
  const recIdx = new Map();
  rec.forEach((s, j) => { if (!recIdx.has(s.nodeId)) recIdx.set(s.nodeId, []); recIdx.get(s.nodeId).push(j); });
  const seen = new Map();
  const matchStep = (nodeId) => { const k = seen.get(nodeId) ?? 0; seen.set(nodeId, k + 1); return recIdx.get(nodeId)?.[k] ?? null; };
  const drv = new LoopRunDriver({ now: () => clock, idGenerator: () => 'run_whatif' });
  const out = await drv.execute(def, recording.objective, {
    // a what-if replays every recorded attempt (failed and retried ones with their spend, review MAJOR 3) and the
    // recorded decisions under the new budget on the virtual clock; the recorded stop is not replayed (whatIf), or it
    // would override the very budget being asked about
    params: recording.params, budget, hardCap, replay: { ...recording, stop: undefined, whatIf: true },
    onStep: (step) => { const j = matchStep(step.nodeId); const ms = j == null ? null : rec[j]?.durationMs; clock += Number.isFinite(ms) && ms > 0 ? ms : 0; },
  });
  const res = out.result;
  if (!res) throw new ReplayDivergenceError(`what-if replay did not run: ${out.run.terminalReason?.detail ?? out.run.runState}`);
  const steps = res.steps;
  const n = steps.length;
  // every what-if step must be a recorded step of the same node (by occurrence) with the same output and usage, and
  // the decisions must be a prefix of the recorded ones; a step the recording never made is a divergence
  const diffs = [];
  seen.clear();
  const mapped = steps.map((s) => matchStep(s.nodeId));
  for (let i = 0; i < n; i++) {
    const j = mapped[i];
    if (j == null) diffs.push(`step ${i}: node ${steps[i].nodeId} was not recorded${recIdx.has(steps[i].nodeId) ? ' that often' : ''}`);
    else if (JSON.stringify(rec[j].output) !== JSON.stringify(steps[i].output)) diffs.push(`step ${i}: output differs`);
    else diffs.push(...usageDrift(i, rec[j], steps[i]));
  }
  const got = out.recording?.gateways || [];
  const want = recording.gateways || [];
  if (JSON.stringify(got) !== JSON.stringify(want.slice(0, got.length))) diffs.push('gateway decisions differ');
  const stop = res.stop || {};
  const beyondRecording = stop.kind === 'failure' && /replay: no recorded output left/.test(stop.message || '') && n >= rec.length;
  if (diffs.length || (n > rec.length)) throw new ReplayDivergenceError('what-if replay diverged: ' + (diffs.join('; ') || `ran ${n} steps, ${rec.length} recorded`));
  // a failure raised by the replay itself (a recorded decision the definition cannot take, a node asked for an output
  // the recording does not have while recorded steps remain) is a divergence, not an answer
  const replayFailure = stop.kind === 'failure' && !beyondRecording && /replay: /.test(`${stop.message ?? ''} ${res.stoppedBecause ?? ''}`);
  if (replayFailure) throw new ReplayDivergenceError('what-if replay diverged: ' + (stop.message || res.stoppedBecause));
  const budgetStop = stop.kind === 'budget' || stop.kind === 'cap';
  const after = budgetStop && stop.kind === 'budget' && stop.nodeId != null && stop.dimension !== 'rounds';
  // the recorded index of the step the run stops after (the last step it completed), or of the first recorded step it
  // never completed (before-step); for a run that is a prefix of the recording these are n - 1 and n
  const ran = new Set(mapped);
  let firstMissing = 0; while (ran.has(firstMissing)) firstMissing++;
  const wouldStopAt = budgetStop ? (after ? (n ? mapped[n - 1] : -1) : firstMissing) : null;
  const same = n === rec.length && res.stoppedBecause === recording.stoppedBecause;
  const u = res.usage || {};
  return {
    wouldStop: budgetStop,
    stopsEarlier: budgetStop && !same && (n < rec.length || res.stoppedBecause !== recording.stoppedBecause),
    wouldStopAt, phase: budgetStop ? (after ? 'after-step' : 'before-step') : null,
    dimension: budgetStop ? stop.dimension ?? null : null, reason: res.stoppedBecause, detail: stop.detail ?? null,
    spendAtStop: {
      costMinor: res.totalCostMinor ?? 0, currency: res.currency ?? null, costKnown: res.costUnknown == null,
      tokensIn: u.tokensIn ?? null, tokensOut: u.tokensOut ?? null, toolCalls: res.toolCalls ?? 0, steps: n, elapsedMs: clock,
    },
    stepsRun: n, recordedSteps: rec.length, runState: out.run.runState, category: out.run.terminalReason?.category ?? null,
    beyondRecording, sameAsRecorded: same,
    recorded: { stoppedBecause: recording.stoppedBecause ?? null },
  };
}

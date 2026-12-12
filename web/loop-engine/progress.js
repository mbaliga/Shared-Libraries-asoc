/* progress.js — RunProgress v1: the live run-event stream as data, and its JSONL codec (WP-16).

   RunProgress v1 is the union of Kotlin's RunProgress events (dev.fonebrew.domain.loop.RunProgress, wire names from
   RunProgressCodec) and the events only the JS engine has:

     Kotlin (wire name)   fields
     run_started          t, objective, nodeCount, hardCap
     node_entered         t, nodeId, kind (BPMN element name), viaEdgeId?           JS adds category?
     step_started         t, stepIndex, nodeId, role, model?, agentId, parentAgentId
     step_delta           t, stepIndex, nodeId, text, agentId
     step_completed       t, step {index, nodeId, role, model?, output, tokensIn?, tokensOut?, durationMs, estimated}, agentId
     step_failed          t, stepIndex, nodeId, message, agentId                    JS adds state?
     gateway_decided      t, nodeId, chosenEdgeId, chosenLabel?, alternativeEdgeIds
     edge_taken           t, edgeId, from, to
     run_finished         t, stoppedBecause, reachedEnd, stepCount, elapsedMs       JS adds runState?, category?

     JS only              fields
     step_retry           t, stepIndex, nodeId, attempt, delayMs, message, agentId
     verifier_result      t, nodeId, passed
     wait_started         t, nodeId                     (the run entered WAITING_USER)
     budget_snapshot      t, steps, tokens, costMinor, currency?, costKnown, toolCalls, rounds, elapsedMs

   Every line is one JSON object with `v: 1`, `t` (epoch ms) and `e` (the wire name). Decoding follows Kotlin's rules:
   blank, malformed, unknown-event and future-version (`v` > 1) lines decode to null, unknown fields are ignored, and
   optional fields take Kotlin's defaults (agentId `step-<stepIndex>`, parentAgentId `run`, a missing token count is
   null, never 0). decode(encode(e)) equals e for every well-formed event.

   Pure data: no I/O, no clock unless the mapper is given one. */

export const PROGRESS_VERSION = 1;
export const ROOT_AGENT = 'run';
export const agentIdFor = (stepIndex) => `step-${stepIndex}`;

/** Kotlin BpmnNodeKind element names (node_entered.kind). */
export const BPMN_NODE_KINDS = Object.freeze(['startEvent', 'endEvent', 'task', 'userTask', 'serviceTask', 'scriptTask', 'businessRuleTask', 'manualTask', 'sendTask', 'receiveTask', 'callActivity', 'subProcess', 'exclusiveGateway', 'parallelGateway', 'inclusiveGateway']);
/** LoopDefinition v2 node category -> the BPMN element a Kotlin reader understands. */
export const CATEGORY_BPMN_KIND = Object.freeze({
  MODEL_INFERENCE: 'task', HUMAN_DECISION: 'userTask', TYPED_TOOL: 'serviceTask', DETERMINISTIC_TRANSFORMATION: 'scriptTask',
  VERIFIER: 'businessRuleTask', WAIT_EVENT_GATE: 'receiveTask', BOUNDED_SUBLOOP: 'callActivity', EMBEDDED_SUBLOOP: 'subProcess',
});
export const KOTLIN_EVENTS = Object.freeze(['run_started', 'node_entered', 'step_started', 'step_delta', 'step_completed', 'step_failed', 'gateway_decided', 'edge_taken', 'run_finished']);
export const JS_EVENTS = Object.freeze(['step_retry', 'verifier_result', 'wait_started', 'budget_snapshot']);
export const PROGRESS_EVENTS = Object.freeze([...KOTLIN_EVENTS, ...JS_EVENTS]);

// ---- field readers (throw on a missing or mistyped required field; decode turns that into null)
class Bad extends Error {}
const isInt = (x) => typeof x === 'number' && Number.isSafeInteger(x);
const req = {
  str: (o, k) => { if (typeof o[k] !== 'string') throw new Bad(k); return o[k]; },
  int: (o, k) => { if (!isInt(o[k])) throw new Bad(k); return o[k]; },
  num: (o, k) => { if (typeof o[k] !== 'number' || !Number.isFinite(o[k])) throw new Bad(k); return o[k]; },
  bool: (o, k) => { if (typeof o[k] !== 'boolean') throw new Bad(k); return o[k]; },
  strs: (o, k) => { if (!Array.isArray(o[k]) || o[k].some((x) => typeof x !== 'string')) throw new Bad(k); return o[k].slice(); },
};
const opt = {
  str: (o, k, d = null) => (o[k] == null ? d : req.str(o, k)),
  int: (o, k, d = null) => (o[k] == null ? d : req.int(o, k)),
  bool: (o, k, d) => (o[k] == null ? d : req.bool(o, k)),
};

function stepOf(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Bad('step');
  // Kotlin GraphStep.output is a String; a JS step may produce structured output, which travels as JSON text
  const output = typeof s.output === 'string' ? s.output : JSON.stringify(s.output ?? '');
  return {
    index: req.int(s, 'index'), nodeId: req.str(s, 'nodeId'), role: req.str(s, 'role'), model: opt.str(s, 'model'), output,
    tokensIn: opt.int(s, 'tokensIn'), tokensOut: opt.int(s, 'tokensOut'), durationMs: opt.int(s, 'durationMs', 0) ?? 0, estimated: opt.bool(s, 'estimated', false),
  };
}

/** The normalised event for a wire name, built from an object (a decoded line or a mapper draft). Throws Bad. */
const BUILD = {
  run_started: (o) => ({ objective: req.str(o, 'objective'), nodeCount: req.int(o, 'nodeCount'), hardCap: req.int(o, 'hardCap') }),
  node_entered: (o) => {
    const kind = req.str(o, 'kind'); if (!BPMN_NODE_KINDS.includes(kind)) throw new Bad('kind');
    const out = { nodeId: req.str(o, 'nodeId'), kind, viaEdgeId: opt.str(o, 'viaEdgeId') };
    if (o.category != null) out.category = req.str(o, 'category');
    return out;
  },
  step_started: (o) => {
    const stepIndex = req.int(o, 'stepIndex');
    return { stepIndex, nodeId: req.str(o, 'nodeId'), role: req.str(o, 'role'), model: opt.str(o, 'model'), agentId: opt.str(o, 'agentId', agentIdFor(stepIndex)), parentAgentId: opt.str(o, 'parentAgentId', ROOT_AGENT) };
  },
  step_delta: (o) => { const stepIndex = req.int(o, 'stepIndex'); return { stepIndex, nodeId: req.str(o, 'nodeId'), text: req.str(o, 'text'), agentId: opt.str(o, 'agentId', agentIdFor(stepIndex)) }; },
  step_completed: (o) => { const step = stepOf(o.step); return { step, agentId: opt.str(o, 'agentId', agentIdFor(step.index)) }; },
  step_failed: (o) => {
    const stepIndex = req.int(o, 'stepIndex');
    const out = { stepIndex, nodeId: req.str(o, 'nodeId'), message: req.str(o, 'message'), agentId: opt.str(o, 'agentId', agentIdFor(stepIndex)) };
    if (o.state != null) out.state = req.str(o, 'state');
    return out;
  },
  gateway_decided: (o) => ({ nodeId: req.str(o, 'nodeId'), chosenEdgeId: req.str(o, 'chosenEdgeId'), chosenLabel: opt.str(o, 'chosenLabel'), alternativeEdgeIds: req.strs(o, 'alternativeEdgeIds') }),
  edge_taken: (o) => ({ edgeId: req.str(o, 'edgeId'), from: req.str(o, 'from'), to: req.str(o, 'to') }),
  run_finished: (o) => {
    const out = { stoppedBecause: req.str(o, 'stoppedBecause'), reachedEnd: req.bool(o, 'reachedEnd'), stepCount: req.int(o, 'stepCount'), elapsedMs: req.int(o, 'elapsedMs') };
    if (o.runState != null) out.runState = req.str(o, 'runState');
    if (o.category != null) out.category = req.str(o, 'category');
    return out;
  },
  step_retry: (o) => { const stepIndex = req.int(o, 'stepIndex'); return { stepIndex, nodeId: req.str(o, 'nodeId'), attempt: req.int(o, 'attempt'), delayMs: opt.int(o, 'delayMs', 0) ?? 0, message: opt.str(o, 'message', '') ?? '', agentId: opt.str(o, 'agentId', agentIdFor(stepIndex)) }; },
  verifier_result: (o) => ({ nodeId: req.str(o, 'nodeId'), passed: req.bool(o, 'passed') }),
  wait_started: (o) => ({ nodeId: req.str(o, 'nodeId') }),
  budget_snapshot: (o) => ({
    steps: req.int(o, 'steps'), tokens: req.int(o, 'tokens'), costMinor: req.int(o, 'costMinor'), currency: opt.str(o, 'currency'),
    costKnown: opt.bool(o, 'costKnown', true), toolCalls: opt.int(o, 'toolCalls', 0) ?? 0, rounds: opt.int(o, 'rounds', 1) ?? 1, elapsedMs: opt.int(o, 'elapsedMs', 0) ?? 0,
  }),
};

/** A well-formed RunProgress v1 event from its parts, or a thrown TypeError naming the bad field. */
export function progressEvent(e, t, fields = {}) {
  const build = Object.hasOwn(BUILD, e) ? BUILD[e] : null;
  if (!build) throw new TypeError(`unknown RunProgress event '${e}'`);
  if (!isInt(t)) throw new TypeError('t must be an integer epoch-millisecond time');
  try { return { v: PROGRESS_VERSION, t, e, ...build(fields) }; } catch (x) { if (x instanceof Bad) throw new TypeError(`${e}: bad or missing field '${x.message}'`); throw x; }
}

/** One event -> one JSON line (no newline). Null optional fields are left out, as Kotlin's putOpt does. */
export function encodeProgress(ev) {
  const norm = progressEvent(ev.e, ev.t, ev);
  const drop = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, v && typeof v === 'object' && !Array.isArray(v) ? drop(v) : v]));
  return JSON.stringify(drop(norm));
}
export const encodeAllProgress = (events) => events.map(encodeProgress).join('\n');

/** One line -> the event, or null for a blank, malformed, unknown or future-version line (never throws). */
export function decodeProgress(line) {
  if (typeof line !== 'string' || !line.trim()) return null;
  let o; try { o = JSON.parse(line); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  if (o.v != null && !(isInt(o.v) && o.v <= PROGRESS_VERSION)) return null;
  if (!isInt(o.t) || typeof o.e !== 'string' || !Object.hasOwn(BUILD, o.e)) return null;
  try { return { v: PROGRESS_VERSION, t: o.t, e: o.e, ...BUILD[o.e](o) }; } catch { return null; }
}
export const decodeAllProgress = (text) => String(text ?? '').split(/\r?\n/).map(decodeProgress).filter(Boolean);

/** The engine emit names (GraphRunner.run `emit`, LoopRunDriver handle events and RunLedger entry types) that map to
 *  RunProgress v1 events. 'run:finished' is the runner's own last event; the driver's 'done' (which adds the §9 run
 *  state) supersedes it when a mapper runs in driver mode. */
export const EMIT_TO_PROGRESS = Object.freeze({
  'run:started': 'run_started', 'node:entered': 'node_entered', 'node:started': 'step_started', 'step:delta': 'step_delta',
  'node:finished': 'step_completed', 'node:failed': 'step_failed', gateway: 'gateway_decided', edge: 'edge_taken',
  'run:finished': 'run_finished', done: 'run_finished', 'node:retry': 'step_retry', verifier: 'verifier_result', wait: 'wait_started', budget: 'budget_snapshot',
});

/**
 * A stateful mapper from engine events to RunProgress v1 events.
 *   const m = createProgressMapper({ now });  handle.on('*', (ev) => m.push(ev.type, ev).forEach(send));
 * `mode`: 'driver' (default; run_finished from the driver's 'done', which carries the run state) or 'runner'
 * (GraphRunner.run alone; run_finished from 'run:finished'). `t` is data.atMs (a RunLedger entry) when present, else
 * now(). Returns the events for one engine event (zero or one). Events after run_finished are dropped.
 */
export function createProgressMapper({ now = Date.now, mode = 'driver' } = {}) {
  let finished = false; let started = null; let lastStepIndex = -1;
  const lastStepOf = new Map(); // nodeId -> stepIndex of its latest step_started
  const tOf = (d) => (isInt(d?.atMs) ? d.atMs : Math.round(now()));
  const out = (e, t, f) => { try { return [progressEvent(e, t, f)]; } catch { return []; } };
  return {
    get finished() { return finished; },
    push(type, d = {}) {
      if (finished) return [];
      const e = Object.hasOwn(EMIT_TO_PROGRESS, type) ? EMIT_TO_PROGRESS[type] : null;
      if (!e) return [];
      const t = tOf(d);
      switch (type) {
        case 'run:started': started = t; return out(e, t, { objective: String(d.objective ?? ''), nodeCount: d.nodeCount ?? 0, hardCap: d.hardCap ?? 0 });
        case 'node:entered': {
          const kind = d.start ? 'startEvent' : d.terminal ? 'endEvent' : CATEGORY_BPMN_KIND[d.category] || 'task';
          return out(e, t, { nodeId: d.nodeId, kind, viaEdgeId: d.viaEdgeId ?? null, category: d.category ?? null });
        }
        case 'node:started':
          lastStepIndex = d.stepIndex; lastStepOf.set(d.nodeId, d.stepIndex);
          return out(e, t, { stepIndex: d.stepIndex, nodeId: d.nodeId, role: String(d.role ?? d.nodeId), model: d.model ?? null });
        case 'step:delta': return out(e, t, { stepIndex: d.stepIndex ?? lastStepOf.get(d.nodeId) ?? lastStepIndex, nodeId: d.nodeId, text: d.text });
        case 'node:finished': {
          const s = d.step || {};
          return out(e, t, { step: { index: s.index, nodeId: s.nodeId, role: String(s.role ?? s.nodeId), model: s.model ?? null, output: s.output, tokensIn: s.tokensIn ?? null, tokensOut: s.tokensOut ?? null, durationMs: Math.round(s.durationMs ?? 0), estimated: !!s.estimated } });
        }
        case 'node:failed': return out(e, t, { stepIndex: d.stepIndex ?? lastStepOf.get(d.nodeId) ?? lastStepIndex, nodeId: d.nodeId, message: String(d.message ?? ''), state: d.state ?? null });
        case 'gateway': return out(e, t, { nodeId: d.nodeId, chosenEdgeId: d.edgeId, chosenLabel: d.label ?? null, alternativeEdgeIds: d.alternatives || [] });
        case 'edge': return out(e, t, { edgeId: d.edgeId, from: d.fromNodeId, to: d.toNodeId });
        case 'node:retry': return out(e, t, { stepIndex: d.stepIndex ?? lastStepOf.get(d.nodeId) ?? lastStepIndex, nodeId: d.nodeId, attempt: d.attempt, delayMs: Math.round(d.delayMs ?? 0), message: String(d.message ?? '') });
        case 'verifier': return out(e, t, { nodeId: d.nodeId, passed: !!d.passed });
        case 'wait': return out(e, t, { nodeId: d.nodeId ?? '' });
        case 'budget': return out(e, t, { steps: d.steps ?? 0, tokens: d.tokens ?? 0, costMinor: d.costMinor ?? 0, currency: d.limits?.currency ?? null, costKnown: d.costKnown !== false, toolCalls: d.toolCalls ?? 0, rounds: d.rounds ?? 1, elapsedMs: Math.round(d.elapsedMs ?? 0) });
        case 'run:finished':
          if (mode === 'driver') return [];
          finished = true;
          return out(e, t, { stoppedBecause: String(d.stoppedBecause ?? ''), reachedEnd: !!d.reachedEnd, stepCount: d.stepCount ?? 0, elapsedMs: Math.round(d.elapsedMs ?? 0) });
        case 'done':
          if (mode !== 'driver') return [];
          finished = true;
          return out(e, t, {
            stoppedBecause: String(d.stoppedBecause ?? d.terminalReason?.detail ?? d.runState ?? ''), reachedEnd: !!d.reachedEnd, stepCount: d.stepCount ?? 0,
            elapsedMs: Math.round(d.elapsedMs ?? (started != null ? t - started : 0)), runState: d.runState ?? null, category: d.terminalReason?.category ?? null,
          });
        default: return [];
      }
    },
  };
}

/** RunProgress v1 events of a finished run, from its RunLedger (`execute(...).ledger`): entry atMs is the time. */
export function progressFromLedger(ledger, { mode = 'driver' } = {}) {
  const m = createProgressMapper({ mode, now: () => 0 });
  const entries = Array.isArray(ledger) ? ledger : ledger?.entries || [];
  return entries.flatMap((x) => m.push(x.type, x));
}

/** Attach a live RunProgress v1 observer to a LoopRunDriver handle; returns the detach function. */
export function observeProgress(handle, onEvent, { now = Date.now } = {}) {
  const m = createProgressMapper({ now, mode: 'driver' });
  return handle.on('*', (ev) => { for (const p of m.push(ev.type, ev)) { try { onEvent(p); } catch { /* an observer must not break a run */ } } });
}

/* bpmngraph.js: the legacy Fonebrew BpmnGraph -> LoopDefinition v2 mapper (read only; nothing writes BpmnGraph any more).

   Fonebrew (android-ide-core domain/bpmn BpmnGraph, LoopPackageCodec.graphToJson) stores a loop as
     { id, name, objective?, nodes: [{ id, kind, name, x, y, width, height, ext: { key: string } }],
       edges: [{ id, sourceId, targetId, name, condition }] }
   and runs it with Kotlin GraphRunner + ConditionGatewayPolicy. This module maps that graph to v2 so it runs on the shared
   engine with the SAME routing wherever v2 can say it, and says so (a `note`) wherever it cannot. Owner decision D1 makes
   Kotlin's closed condition set fb-cond-1 sugar with identical meaning, so closed-set conditions are kept verbatim.

   Nodes (GraphRunner runs every node that is not an event or a gateway as a model step, a serviceTask with ext.tool as a tool):
     START_EVENT, END_EVENT, *_GATEWAY   -> DETERMINISTIC_TRANSFORMATION passthrough markers (config.passthrough), so the last
                                            step's output reaches the gateway decision exactly as in Kotlin
     SERVICE_TASK with ext.tool          -> TYPED_TOOL, config.tool + config.args (from ext arg.*)
     any other task kind                 -> MODEL_INFERENCE (Kotlin ran it as a model step; ext.role/model become config)
     ext.systemPrompt, else ext.prompt   -> config.systemPrompt (LoopConfigBpmn wrote 'prompt')
     every other ext key                 -> config.legacyExt (kept, never dropped)
   Start is the first START_EVENT (GraphRunner's choice), terminals are the END_EVENTs.

   Routing at a node with more than one outgoing edge, reproducing ConditionGatewayPolicy's three passes:
     1. edges whose condition Kotlin's ConditionSyntax parses (the closed set), in edge order -> outcomes, priorities 1..k
     2. edges named approve / approved / yes -> outcome `approved`; refine / reject / no -> outcome `!approved` (label sugar),
        in edge order, priorities after pass 1
     3. Kotlin's default was "the first edge with no condition, else the first edge". The first conditionless edge becomes the
        explicit default (or, from BPMN XML, the gateway's `default=` flow). With no conditionless edge, Kotlin fell back to the
        first edge; v2 never does that: the gateway gets a terminal-failure default (a dead-end passthrough node, so the run
        stops FAILED_SAFE) and a `legacy-first-edge-fallback` note that names the edge Kotlin would have taken as the suggestion.
   An edge whose condition is not in the closed set was never matched by Kotlin (it skipped it), and an edge shadowed by an earlier
   default was never taken at all; such an edge keeps its wire with an outcome whose condition is `false` (never true), with a
   `legacy-condition-not-closed-set` (original text kept as edge.legacyCondition) or `legacy-edge-never-taken` note. A condition on a node's only edge was
   ignored by Kotlin; it is kept as edge.legacyCondition with a note. Parallel and inclusive gateways ran one branch in Kotlin
   (review finding runtime-07); they are mapped as that one-branch choice, with a note, until token fork/join lands (WP-14, D7).

   Budgets: a BpmnGraph carries none (Kotlin took them from the caller). The mapped definition gets Kotlin's step cap (24) and the
   limits loop-config.js already uses for Kotlin's refine loop, with a `legacy-budgets-defaulted` note.

   Pure: no I/O. mapBpmnGraph(graph, options) -> { definition, notes: [{ class, objectId, message, suggestion? }] }. */
import { parseClosedSet, parse as parseCondition, CONDITION_LANGUAGE } from './conditions.js';
import { placeholdersIn } from './params.js';

export const LEGACY_HARD_CAP = 24; // Kotlin GraphRunner.run hardCap default
export const LEGACY_DEFAULT_BUDGETS = Object.freeze({ steps: LEGACY_HARD_CAP, wallClockSeconds: 600, tokens: 200000, cost: { amount: 5, currency: 'USD' }, toolCalls: LEGACY_HARD_CAP });

const KINDS = ['START_EVENT', 'END_EVENT', 'TASK', 'USER_TASK', 'SERVICE_TASK', 'SCRIPT_TASK', 'BUSINESS_RULE_TASK', 'MANUAL_TASK', 'SEND_TASK', 'RECEIVE_TASK', 'CALL_ACTIVITY', 'SUBPROCESS', 'EXCLUSIVE_GATEWAY', 'PARALLEL_GATEWAY', 'INCLUSIVE_GATEWAY'];
const GATEWAY_KINDS = new Set(['EXCLUSIVE_GATEWAY', 'PARALLEL_GATEWAY', 'INCLUSIVE_GATEWAY']);
const SIDE_EFFECTS = new Set(['NONE', 'REVERSIBLE_LOCAL', 'PERSISTENT_LOCAL', 'EXTERNAL_VISIBLE', 'DESTRUCTIVE']);
const APPROVE_LABELS = new Set(['approve', 'approved', 'yes']);
const REFINE_LABELS = new Set(['refine', 'reject', 'no']);
/** BPMN element local name -> BpmnNodeKind (Kotlin BpmnNodeKind.element). */
export const BPMN_ELEMENT_KINDS = Object.freeze({
  startEvent: 'START_EVENT', endEvent: 'END_EVENT', task: 'TASK', userTask: 'USER_TASK', serviceTask: 'SERVICE_TASK', scriptTask: 'SCRIPT_TASK',
  businessRuleTask: 'BUSINESS_RULE_TASK', manualTask: 'MANUAL_TASK', sendTask: 'SEND_TASK', receiveTask: 'RECEIVE_TASK', callActivity: 'CALL_ACTIVITY',
  subProcess: 'SUBPROCESS', exclusiveGateway: 'EXCLUSIVE_GATEWAY', parallelGateway: 'PARALLEL_GATEWAY', inclusiveGateway: 'INCLUSIVE_GATEWAY',
});

/** Whether a parsed JSON value looks like a Fonebrew BpmnGraph (graphToJson output), not a LoopDefinition v2. */
export function isBpmnGraph(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.nodes) || 'nodeId' in (o.nodes[0] || {}) || 'loopId' in o || 'startNodeId' in o) return false;
  const n0 = o.nodes[0];
  return !n0 || (typeof n0.id === 'string' && typeof n0.kind === 'string' && KINDS.includes(n0.kind));
}

const str = (v) => (v == null ? '' : String(v));
const layoutNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0); // presentation only; fb-loop-canon-1 has no fractions

function baseNode(id, category, explanation, extra) {
  return {
    nodeId: id, category, inputPorts: [], outputPorts: [], implementation: { kind: 'TYPED_SLOT', slotId: 'marker' }, requestedCapabilities: [],
    authorityClass: 'OBSERVE', preferredExecutionTargets: ['LOCAL_ANDROID'], permittedExecutionTargets: ['LOCAL_ANDROID'],
    timeoutPolicy: { timeoutSeconds: null, onTimeout: 'FAIL_SAFE' }, retryPolicy: { maxRetries: 0, backoff: 'NONE' }, idempotencyMode: 'PURE',
    compensation: { compensable: false, nonCompensabilityAcknowledged: true }, verificationRequirements: { requiredForSuccess: false, verifierIds: [] },
    sideEffectClass: 'NONE', onFailureTerminalState: 'FAILED_SAFE', explanation: explanation || id, ...extra,
  };
}

/**
 * Map a legacy BpmnGraph to a LoopDefinition v2.
 * options: { objective, loopId, semanticVersion, license (SPDX id), sourceLocation, initiatingPrincipal, defaultEdgeIds: [edgeId] }
 * `defaultEdgeIds` are edges a BPMN file marked as its gateway's `default=` flow (Kotlin's BpmnArchive ignored that attribute).
 */
export function mapBpmnGraph(graph, options = {}) {
  const notes = [];
  const note = (cls, objectId, message, suggestion) => notes.push({ class: cls, objectId: objectId ?? null, message, ...(suggestion !== undefined ? { suggestion } : {}) });
  const g = graph || {};
  const nodesIn = Array.isArray(g.nodes) ? g.nodes : [];
  const edgesIn = Array.isArray(g.edges) ? g.edges : [];
  const defaults = new Set(options.defaultEdgeIds || []);
  const ids = new Set(nodesIn.map((n) => str(n.id)));
  const fresh = (base) => { let id = base, k = 2; while (ids.has(id)) id = `${base}-${k++}`; ids.add(id); return id; };

  const startEvents = nodesIn.filter((n) => n.kind === 'START_EVENT');
  const start = startEvents[0] || null;
  const objective = str(options.objective ?? g.objective).trim() ? str(options.objective ?? g.objective) : str(start && start.ext && start.ext.objective) || str(g.name) || str(g.id) || 'Imported loop';
  if (!start) note('legacy-no-start-event', null, 'The graph has no start event; Kotlin GraphRunner refused to run it ("no start event"), and the mapped definition has no start node.');
  for (const s of startEvents.slice(1)) note('legacy-extra-start-event', str(s.id), `Start event '${s.id}' is not the first one; Kotlin only ever started at '${start.id}', so it stays unreachable.`);

  const nodes = [];
  const slots = [];
  const usedParams = [];
  const addParams = (t) => { for (const p of placeholdersIn(t)) if (!usedParams.includes(p)) usedParams.push(p); };
  addParams(objective);
  for (const n of nodesIn) {
    const id = str(n.id), kind = str(n.kind), ext = n.ext && typeof n.ext === 'object' ? n.ext : {}, name = str(n.name);
    const presentation = { x: layoutNum(n.x ?? (n.bounds && n.bounds.x)), y: layoutNum(n.y ?? (n.bounds && n.bounds.y)) };
    const legacyExt = {};
    if (!KINDS.includes(kind)) note('legacy-unknown-kind', id, `Node '${id}' has kind '${kind}', which Fonebrew does not define; it is mapped as a model step.`);
    if (kind === 'START_EVENT' || kind === 'END_EVENT' || GATEWAY_KINDS.has(kind)) {
      for (const [k, v] of Object.entries(ext)) legacyExt[k] = str(v);
      const config = { name: name || id, passthrough: true, legacyKind: kind, ...(Object.keys(legacyExt).length ? { legacyExt } : {}) };
      nodes.push(baseNode(id, 'DETERMINISTIC_TRANSFORMATION', name || id, { config, presentation }));
      if (kind === 'PARALLEL_GATEWAY' || kind === 'INCLUSIVE_GATEWAY') {
        note('legacy-parallel-as-exclusive', id, `'${id}' is a ${kind === 'PARALLEL_GATEWAY' ? 'parallel' : 'inclusive'} gateway. Kotlin GraphRunner ran exactly one of its branches (review finding runtime-07), so it is mapped as that one-branch choice; true fork/join is WP-14 (owner decision D7).`);
      }
      continue;
    }
    const prompt = ext.systemPrompt != null && str(ext.systemPrompt) !== '' ? str(ext.systemPrompt) : ext.prompt != null ? str(ext.prompt) : null;
    const tool = kind === 'SERVICE_TASK' && str(ext.tool).trim() ? str(ext.tool) : null;
    const args = {};
    for (const [k, v] of Object.entries(ext)) {
      if (k === 'systemPrompt' || k === 'role' || k === 'model' || k === 'sideEffectClass') continue;
      if (k === 'prompt' && (ext.systemPrompt == null || str(ext.systemPrompt) === '')) continue;
      if (tool && (k === 'tool' || k.startsWith('arg.'))) { if (k !== 'tool') args[k.slice(4)] = str(v); continue; }
      legacyExt[k] = str(v);
    }
    const config = { name: name || id };
    if (ext.role != null && str(ext.role) !== '') config.role = str(ext.role);
    if (prompt != null) config.systemPrompt = prompt;
    if (ext.model != null && str(ext.model) !== '') config.model = str(ext.model);
    if (Object.keys(legacyExt).length) config.legacyExt = legacyExt;
    addParams(prompt);
    if (tool) {
      config.tool = tool; config.args = args;
      for (const v of Object.values(args)) addParams(v);
      const se = SIDE_EFFECTS.has(str(ext.sideEffectClass)) ? str(ext.sideEffectClass) : 'EXTERNAL_VISIBLE';
      if (!SIDE_EFFECTS.has(str(ext.sideEffectClass))) note('legacy-tool-side-effect-assumed', id, `Tool node '${id}' (${tool}) does not declare its side-effect class; it is treated as EXTERNAL_VISIBLE and not idempotent (never retried) until someone says otherwise.`);
      nodes.push(baseNode(id, 'TYPED_TOOL', name || id, {
        implementation: { kind: 'TYPED_SLOT', slotId: `tool:${tool}` }, authorityClass: se === 'NONE' ? 'READ' : 'EXECUTE_EXTERNAL',
        idempotencyMode: se === 'NONE' ? 'PURE' : 'NOT_IDEMPOTENT', sideEffectClass: se, config, presentation,
      }));
      continue;
    }
    const slotId = `${id}-model`;
    slots.push({ slotId, kind: 'MODEL', required: false });
    if (ext.sideEffectClass != null && str(ext.sideEffectClass) !== 'NONE') (config.legacyExt = config.legacyExt || {}).sideEffectClass = str(ext.sideEffectClass);
    nodes.push(baseNode(id, 'MODEL_INFERENCE', name || id, {
      inputPorts: [{ portId: 'in', mediaType: 'text/plain' }], outputPorts: [{ portId: 'out', mediaType: 'text/plain' }],
      implementation: { kind: 'TYPED_SLOT', slotId }, authorityClass: 'PROPOSE', config, presentation,
    }));
  }

  // ---- edges and gateways
  const edges = [];
  const gateways = [];
  const extraNodes = [];
  const bySource = new Map();
  for (const e of edgesIn) { const s = str(e.sourceId); if (!bySource.has(s)) bySource.set(s, []); bySource.get(s).push(e); }
  const gatewayIds = new Set(nodesIn.map((n) => str(n.id)));
  const freshGw = (base) => { let id = base, k = 2; while (gatewayIds.has(id)) id = `${base}-${k++}`; gatewayIds.add(id); return id; };
  const edgeOut = (e, extra = {}) => {
    const out = { edgeId: str(e.id), fromNodeId: str(e.sourceId), toNodeId: str(e.targetId), label: e.name == null || e.name === '' ? null : str(e.name), gatewayId: null, ...extra };
    return out;
  };
  for (const e of edgesIn) {
    const s = str(e.sourceId);
    const out = bySource.get(s);
    if (out.length === 1) {
      const m = edgeOut(e);
      if (e.condition != null) { m.legacyCondition = str(e.condition); note('legacy-condition-on-single-edge', str(e.id), `Edge '${e.id}' is the only way out of '${s}', so Kotlin took it whatever its condition ('${e.condition}') said; it is still taken unconditionally (the text is kept as edge.legacyCondition).`); }
      edges.push(m);
    }
  }
  for (const [src, out] of bySource) {
    if (out.length < 2) continue;
    const gid = freshGw(`gw.${src}`);
    const outcomes = [];
    const labels = new Set();
    const uniq = (l) => { let x = l || 'branch', k = 2; while (labels.has(x)) x = `${l || 'branch'} (${k++})`; labels.add(x); return x; };
    let prio = 1;
    const edgeObjs = out.map((e) => edgeOut(e, { gatewayId: gid }));
    // pass 1: closed-set conditions
    out.forEach((e, i) => {
      if (e.condition == null) return;
      const raw = str(e.condition);
      const cs = parseClosedSet(raw);
      if (!cs) {
        edgeObjs[i].legacyCondition = raw;
        note('legacy-condition-not-closed-set', str(e.id), `Edge '${e.id}' has the condition '${raw}', which Kotlin's closed set does not parse, so Kotlin never took it by condition. It keeps its wire with the condition 'false' (the original text is kept as edge.legacyCondition); give it a condition fb-cond-1 reads if the branch should run.`);
        return;
      }
      const text = raw.trim();
      let same = false;
      try { same = JSON.stringify(parseCondition(text)) === JSON.stringify(cs); } catch { same = false; }
      if (!same) note('legacy-condition-reinterpreted', str(e.id), `fb-cond-1 reads '${text}' differently from Kotlin's closed set; check the outcome.`);
      outcomes.push({ label: uniq(edgeObjs[i].label || `when ${text}`), conditionExpression: text, priority: prio++, targetNodeId: str(e.targetId), _edge: i });
    });
    // pass 2: label sugar
    out.forEach((e, i) => {
      const l = str(e.name).trim().toLowerCase();
      const cond = APPROVE_LABELS.has(l) ? 'approved' : REFINE_LABELS.has(l) ? '!approved' : null;
      if (!cond) return;
      outcomes.push({ label: uniq(str(e.name)), conditionExpression: cond, priority: prio++, targetNodeId: str(e.targetId), _edge: i, _sugar: true });
    });
    // pass 3: default
    let dIdx = out.findIndex((e) => defaults.has(str(e.id)));
    if (dIdx < 0) dIdx = out.findIndex((e) => e.condition == null);
    let defaultPath = null;
    if (dIdx >= 0) {
      // The default edge's own label-sugar outcome is redundant when nothing after it in the order could take a different route
      // in its place (a later outcome is either the opposite test or goes to the same node): when it would match, the default
      // gives the same route. That is the loop-config.js shape, an `approved` outcome plus a refine default.
      const k = outcomes.findIndex((o) => o._sugar && o._edge === dIdx);
      if (k >= 0 && outcomes.slice(k + 1).every((o) => o.conditionExpression !== outcomes[k].conditionExpression || o.targetNodeId === outcomes[k].targetNodeId)) {
        labels.delete(outcomes[k].label); outcomes.splice(k, 1);
      }
      defaultPath = { label: uniq(edgeObjs[dIdx].label || 'otherwise'), conditionExpression: null, priority: null, targetNodeId: str(out[dIdx].targetId) };
    } else {
      const failId = fresh(`${src}.no-route`);
      extraNodes.push(baseNode(failId, 'DETERMINISTIC_TRANSFORMATION', `No branch matched at '${src}': the run stops here (FAILED_SAFE).`, {
        config: { name: 'No route', passthrough: true, legacyNoRoute: true },
        presentation: { x: 0, y: 0 },
      }));
      const failEdge = { edgeId: fresh(`${src}.no-route-edge`), fromNodeId: src, toNodeId: failId, label: 'no route', gatewayId: gid };
      edgeObjs.push(failEdge);
      defaultPath = { label: uniq('no route'), conditionExpression: null, priority: null, targetNodeId: failId };
      note('legacy-first-edge-fallback', src, `Every way out of '${src}' has a condition. When none matched, Kotlin took the first edge ('${out[0].id}' to '${out[0].targetId}'); v2 never falls back silently, so the run now stops FAILED_SAFE there. If the fallback was intended, make '${out[0].id}' the default path.`, { defaultEdgeId: str(out[0].id), targetNodeId: str(out[0].targetId) });
    }
    // An edge Kotlin could never take (its condition outside the closed set, or shadowed by an earlier default) keeps its wire with
    // an outcome that never matches (`false`), so the definition stays valid and the branch stays visible and editable.
    out.forEach((e, i) => {
      const t = str(e.targetId);
      if (outcomes.some((o) => o.targetNodeId === t) || defaultPath.targetNodeId === t) return;
      outcomes.push({ label: uniq(edgeObjs[i].label || `never ${e.id}`), conditionExpression: 'false', priority: 0, targetNodeId: t, _edge: i });
      if (edgeObjs[i].legacyCondition == null) note('legacy-edge-never-taken', str(e.id), `Kotlin never took edge '${e.id}' (to '${t}'): an earlier edge was always chosen first. It is kept with the condition 'false'; give it a real condition if the branch should run.`);
    });
    outcomes.forEach((o, i) => { o.priority = i + 1; });
    gateways.push({ gatewayId: gid, outcomes: outcomes.map(({ _edge, _sugar, ...o }) => o), exhaustive: false, defaultOrTerminalFailurePath: defaultPath });
    edges.push(...edgeObjs);
  }
  // keep the source's edge order for the plain edges and gateway groups alike
  const order = new Map(edgesIn.map((e, i) => [str(e.id), i]));
  edges.sort((a, b) => (order.get(a.edgeId) ?? Infinity) - (order.get(b.edgeId) ?? Infinity));

  const terminals = nodesIn.filter((n) => n.kind === 'END_EVENT').map((n) => str(n.id));
  if (!terminals.length) note('legacy-no-end-event', null, 'The graph has no end event; Kotlin could only stop it "with no outgoing edge" (not a success), and the mapped definition has no terminal node.');
  note('legacy-budgets-defaulted', null, `A BpmnGraph carries no budgets (Kotlin took them from the caller). Defaults: ${LEGACY_DEFAULT_BUDGETS.steps} steps (Kotlin's step cap), ${LEGACY_DEFAULT_BUDGETS.wallClockSeconds} s, ${LEGACY_DEFAULT_BUDGETS.tokens} tokens, ${LEGACY_DEFAULT_BUDGETS.cost.amount} ${LEGACY_DEFAULT_BUDGETS.cost.currency}, ${LEGACY_DEFAULT_BUDGETS.toolCalls} tool calls.`);

  const definition = {
    loopId: str(options.loopId || g.id) || 'imported.loop',
    semanticVersion: str(options.semanticVersion) || '1.0.0',
    name: str(g.name) || str(g.id),
    objective,
    documentationRef: null,
    inputSchema: { location: 'INLINE', inlineSchema: { type: 'object', properties: Object.fromEntries(usedParams.map((p) => [p, { type: 'string' }])) } },
    outputSchema: { location: 'INLINE', inlineSchema: { type: 'string' } },
    startNodeId: start ? str(start.id) : '',
    terminalNodeIds: terminals,
    nodes: [...nodes, ...extraNodes],
    edges,
    gateways,
    conditionLanguage: CONDITION_LANGUAGE,
    budgets: JSON.parse(JSON.stringify(LEGACY_DEFAULT_BUDGETS)),
    bindingSlots: slots,
    requiredCapabilities: [],
    executionTargetConstraints: { permittedTargetTypes: ['LOCAL_ANDROID'], preferredTargetTypes: ['LOCAL_ANDROID'], requiresAlwaysOnLocal: false },
    distributionConstraints: {},
    minEngineVersion: '1.0.0',
    maxEngineVersion: null,
    verificationPolicy: { requireVerificationForSuccess: false, verifiers: [] },
    terminalStateMapping: { unverifiedSuccessAllowed: true, nodeFailureEscalations: [] },
    provenance: { sourceLocation: str(options.sourceLocation) || 'legacy-bpmngraph', projectRevision: 'n/a', initiatingPrincipal: str(options.initiatingPrincipal) || 'user:local' },
    licenseRef: { spdxId: str(options.license) || 'NOASSERTION' },
  };
  return { definition, notes };
}

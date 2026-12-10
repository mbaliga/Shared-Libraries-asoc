/* designer.js: the loop designer core. Every app that lets a person design a loop (Forge's canvas, the web studio, the phone
   editor's counterpart) edits the same model through these pure functions, so a loop means the same thing in all of them. UIs differ;
   this does not. No DOM, no storage, no network.

   A host registers its STEP KINDS (what its nodes are, which typed slot runs each, what each needs). A draft is
   { def, steps, wires, gateways }: `def` is the LoopDefinition v2 being edited and is the only source of truth; `steps`, `wires` and
   `gateways` are read-only views of def.nodes / def.edges / def.gateways for a canvas. Every edit is a typed operation that returns a new
   draft (the old one is left alone), so `createHistory` gives undo and redo. Opening and writing back with no edit changes nothing:
   `toDefinition(openDraft(def))` is the definition itself, so its semantic digest is unchanged. Edits touch only what they name: adding
   or removing a step adds or removes that step's own verifier and escalation entries; budgets, the verification flags and gateway
   identity (ids, labels, priorities, exhaustiveness) are never changed implicitly.

   An operation that would make the loop invalid in a way the designer is responsible for (an ambiguous gateway, a schema error, a
   duplicate id, a lost required verifier) is refused with a DesignerRefusal and the draft is unchanged. What a draft may be while it is
   still being drawn (a step not wired yet, so no end is reachable) is reported by `validateLoop`, not refused. `validateLoop` returns
   structured findings ({ code, severity, message, objectId }) and keeps the string lists as views. */
import { DESIGNER_CODES } from './codes.js';
import { validateDefinition, verifierMatches } from './validate.js';
import { check as checkCondition, CONDITION_LANGUAGE } from './conditions.js';
import { semanticDigestRegistry } from './schemas.js';

const clone = (o) => JSON.parse(JSON.stringify(o));
export const slug = (s) => String(s || 'loop').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'loop';
export const nameOf = (def) => def.name || (def.loopId || 'loop').replace(/^[a-z]+\./, '').replace(/[-_.]+/g, ' ');

/** An operation the designer will not do. `code` says why ('refused', 'invalid', 'needsCondition', 'unknownField', ...). */
export class DesignerRefusal extends Error {
  constructor(message, code = 'refused', detail = {}) { super(message); this.name = 'DesignerRefusal'; this.code = code; this.detail = detail; }
}
const refuse = (msg, code = 'refused', detail = {}) => { throw new DesignerRefusal(msg, code, detail); };

/**
 * A node of a LoopDefinition v2 with every required field filled. `slotId` is the typed slot a host's executor is registered under.
 * Overrides replace any field; `config` is merged.
 */
export function typedSlotNode({ id, category, slotId, name, role, prompt, capabilities = [], explanation = '', authorityClass = 'PROPOSE', sideEffectClass = 'NONE', targets = ['LOCAL_ANDROID'], x = 0, y = 0, passthrough = false, verifier = false, over = {} }) {
  const n = {
    nodeId: id, category, inputPorts: [], outputPorts: [], implementation: { kind: 'TYPED_SLOT', slotId }, requestedCapabilities: [...capabilities], authorityClass,
    preferredExecutionTargets: [], permittedExecutionTargets: [...targets], timeoutPolicy: { timeoutSeconds: null, onTimeout: 'FAIL_SAFE' }, retryPolicy: { maxRetries: 0, backoff: 'NONE' },
    idempotencyMode: sideEffectClass === 'NONE' ? 'PURE' : 'IDEMPOTENT_WITH_KEY', compensation: sideEffectClass === 'NONE' ? { compensable: false, nonCompensabilityAcknowledged: true } : { compensable: true, compensationDescription: 'Undo in the host restores the previous state.' },
    verificationRequirements: { requiredForSuccess: verifier, verifierIds: verifier ? ['v-hard-checks'] : [] }, sideEffectClass, onFailureTerminalState: 'FAILED_SAFE', explanation: explanation || name || id,
    config: { name: name || id, ...(role ? { role } : {}), ...(passthrough ? { passthrough: true } : {}), ...(prompt != null ? { systemPrompt: prompt } : {}) }, presentation: { x, y },
  };
  if (sideEffectClass !== 'NONE') n.idempotencyKeyStrategy = 'loopRunId+nodeId';
  return Object.assign(n, over, { config: { ...n.config, ...(over.config || {}) } });
}

/**
 * The step kinds a host offers. Each kind: { id, slotId, category, label, tip, single?, required?, fixed?, prompt?: bool, needs?: [kindId],
 * optional?: bool, capabilities?: [id], conditions?: [[expression, label]], verifier?: bool, escalates?: bool, make(id, x, y, over) -> node }.
 * `make` defaults to typedSlotNode. A kind for a node with no slot (a capability binding or a subloop) names its `implementation`
 * ('CAPABILITY_BINDING', 'EMBEDDED_SUBLOOP', 'REFERENCED_SUBLOOP') instead of a slotId.
 */
export function createKinds(list = []) {
  const byId = new Map(), bySlot = new Map(), byImpl = new Map();
  for (const k of list) {
    if (byId.has(k.id)) throw new Error(`duplicate step kind "${k.id}"`);
    byId.set(k.id, k); if (k.slotId != null) bySlot.set(k.slotId, k); if (k.implementation && !byImpl.has(k.implementation)) byImpl.set(k.implementation, k);
  }
  return {
    list: [...byId.values()], get: (id) => byId.get(id) || null, ofSlot: (slot) => (slot == null ? null : bySlot.get(slot) || null), ofImplementation: (impl) => byImpl.get(impl) || null, slots: () => [...bySlot.keys()],
    make(id, kindId, x = 0, y = 0, over = {}) {
      const k = byId.get(kindId); if (!k) throw new Error(`unknown step kind "${kindId}"`);
      return k.make ? k.make(id, x, y, over) : typedSlotNode({ id, category: k.category, slotId: k.slotId, name: over.name || k.label, role: k.id, prompt: k.prompt ? over.prompt ?? '' : undefined, capabilities: k.capabilities || [], explanation: k.tip || k.label, verifier: !!k.verifier, x, y });
    },
  };
}
const NO_KINDS = createKinds([]);

/** A node id not used yet: "review", "review2", … */
export function freeId(def, kindId) { const ids = new Set(def.nodes.map((n) => n.nodeId)); if (!ids.has(kindId)) return kindId; for (let i = 2; ; i++) if (!ids.has(kindId + i)) return kindId + i; }
const freeOf = (taken, base) => { const s = new Set(taken); if (!s.has(base)) return base; for (let i = 2; ; i++) if (!s.has(base + i)) return base + i; };

/** The defaults a loop carries for its run form (JSON-Schema `default`s in the input schema). */
export function defaultsOf(def) {
  const p = (def.inputSchema && def.inputSchema.inlineSchema && def.inputSchema.inlineSchema.properties) || {};
  const o = {}; for (const [k, v] of Object.entries(p)) if (v && v.default !== undefined) o[k] = v.default; return o;
}
export function setDefaults(def, d = {}) {
  const sch = def.inputSchema.inlineSchema; sch.properties = sch.properties || {};
  for (const [k, v] of Object.entries(d)) { if (v === '' || v == null) { if (sch.properties[k]) delete sch.properties[k].default; continue; } sch.properties[k] = sch.properties[k] || { type: typeof v === 'number' ? 'number' : 'string' }; sch.properties[k].default = v; }
  return def;
}

// ───────────────────────── views
/** Kind ids for nodes no host slot names: a capability binding and a subloop open as steps of their own, not as 'unknown'. */
export const SLOTLESS_KINDS = Object.freeze({ CAPABILITY_BINDING: 'capability', EMBEDDED_SUBLOOP: 'subloop', REFERENCED_SUBLOOP: 'subloop' });
function kindOfNode(n, kinds) {
  const impl = (n && n.implementation) || {};
  if (impl.kind === 'TYPED_SLOT' || (impl.kind == null && impl.slotId != null)) { const k = kinds.ofSlot(impl.slotId); return k ? k.id : 'unknown'; }
  const k = kinds.ofImplementation ? kinds.ofImplementation(impl.kind) : null; if (k) return k.id;
  return SLOTLESS_KINDS[impl.kind] || 'unknown';
}
const gatewayById = (def, gid) => (def.gateways || []).find((g) => g.gatewayId === gid) || null;
const gatewayEdges = (def, gid) => def.edges.filter((e) => e.gatewayId === gid);
const gatewayOf = (def, from) => { const e = def.edges.find((x) => x.fromNodeId === from && x.gatewayId); return e ? gatewayById(def, e.gatewayId) : null; };
const outcomeFor = (g, to) => (g.outcomes || []).find((o) => o.targetNodeId === to) || null;
const isDefaultFor = (g, to) => !!(g.defaultOrTerminalFailurePath && g.defaultOrTerminalFailurePath.targetNodeId === to);

/** Build a draft (views included) around `def`. `prev` keeps the wire ids of edges it already knew, so a canvas selection survives edits. */
function make(def, kinds, prev) {
  const known = prev ? prev.wireIds || {} : null, ids = new Array(def.edges.length), used = new Set();
  if (known) def.edges.forEach((e, i) => { const id = known[e.edgeId]; if (id && !used.has(id)) { ids[i] = id; used.add(id); } });
  const reserved = new Set([...used, ...(known ? Object.values(known) : [])]); let k = 1;
  def.edges.forEach((e, i) => {
    if (ids[i]) return; let id = known ? null : 'w' + (i + 1);
    if (!id || reserved.has(id)) { while (reserved.has('w' + k)) k++; id = 'w' + k; }
    reserved.add(id); ids[i] = id;
  });
  const wireIds = {}; def.edges.forEach((e, i) => { wireIds[e.edgeId] = ids[i]; });
  const steps = def.nodes.map((n) => ({ id: n.nodeId, kind: kindOfNode(n, kinds), name: (n.config && n.config.name) || n.nodeId, prompt: (n.config && n.config.systemPrompt) || '', x: n.presentation && n.presentation.x != null ? n.presentation.x : 0, y: n.presentation && n.presentation.y != null ? n.presentation.y : 0, category: n.category, implementation: (n.implementation && n.implementation.kind) || null }));
  const wires = def.edges.map((e, i) => {
    const g = e.gatewayId && gatewayById(def, e.gatewayId), o = g ? outcomeFor(g, e.toNodeId) : null, dflt = !!(g && !o && isDefaultFor(g, e.toNodeId));
    return { id: ids[i], edgeId: e.edgeId, from: e.fromNodeId, to: e.toNodeId, label: e.label || '', cond: o ? o.conditionExpression || '' : '', gatewayId: e.gatewayId || null, priority: o ? o.priority ?? null : null, outcomeLabel: o ? o.label : dflt ? g.defaultOrTerminalFailurePath.label : null, isDefault: dflt };
  });
  const gateways = (def.gateways || []).map((g) => {
    const ws = wires.filter((w) => w.gatewayId === g.gatewayId);
    const outs = ws.filter((w) => !w.isDefault && w.outcomeLabel != null).sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity));
    return { gatewayId: g.gatewayId, from: ws.length ? ws[0].from : null, exhaustive: !!g.exhaustive, defaultWire: (ws.find((w) => w.isDefault) || {}).id || null, outcomes: outs.map((w) => w.id) };
  });
  return { def, steps, wires, gateways, kinds, wireIds };
}

// ───────────────────────── drafts
/** Steps, wires and gateways of a definition. `kinds` names each node's kind from its slot ('unknown' when the host has none). */
export function openDraft(def, kinds) { return make(clone(def), kinds || NO_KINDS, null); }

/** Write a draft back to a definition. The draft's definition is the truth, so a draft opened and never edited gives the same definition. */
export function toDefinition(draft) { return clone(draft.def); }

// The errors a draft may have while it is still being drawn: nothing reaches the end yet, a cycle has no way out yet, a prompt names
// a parameter not declared yet. Every other error an edit would introduce is refused.
const DRAFT_INCOMPLETE = new Set(['LOOP-GRAPH-001', 'LOOP-GRAPH-004', 'LOOP-SCHEMA-001']);
export const DRAFT_INCOMPLETE_CODES = Object.freeze([...DRAFT_INCOMPLETE]);
const fkey = (f) => `${f.code}|${f.objectId ?? f.path ?? ''}|${f.message}`;
function guard(before, after, allowed = DRAFT_INCOMPLETE) {
  const had = new Set(validateDefinition(before).findings.filter((f) => f.severity === 'ERROR').map(fkey));
  const fresh = validateDefinition(after).findings.filter((f) => f.severity === 'ERROR' && !allowed.has(f.code) && !had.has(fkey(f)));
  if (fresh.length) refuse(`that change would make the loop invalid: ${fresh[0].code}: ${fresh[0].message}`, 'invalid', { findings: fresh });
}
/** Apply `fn` to a copy of the definition and refuse when it introduces an error the designer is responsible for. */
function edit(d, fn, { allowed, check = true } = {}) {
  const def = clone(d.def); const extra = fn(def) || {};
  if (check) guard(d.def, def, allowed);
  return Object.assign(make(def, d.kinds || NO_KINDS, d), extra);
}
const nodeOf = (def, id) => { const n = def.nodes.find((x) => x.nodeId === id); if (!n) refuse(`no step "${id}"`, 'noSuchStep'); return n; };
/** A wire by id or edgeId, or by { from, to }. */
export function wireOf(d, ref) {
  if (ref == null) return null;
  if (typeof ref === 'string') return d.wires.find((x) => x.id === ref) || d.wires.find((x) => x.edgeId === ref) || null;
  return d.wires.find((x) => x.from === ref.from && x.to === ref.to) || null;
}
const edgeOfWire = (def, w) => def.edges.find((e) => e.edgeId === w.edgeId && e.fromNodeId === w.from && e.toNodeId === w.to) || def.edges.find((e) => e.fromNodeId === w.from && e.toNodeId === w.to);
const freeEdgeId = (def) => freeOf(def.edges.map((e) => e.edgeId), 'e' + (def.edges.length + 1));
const labelsOf = (g, except) => new Set([...(g.outcomes || []), g.defaultOrTerminalFailurePath].filter((o) => o && o !== except).map((o) => o.label));
const uniqueLabel = (g, want, except = null) => freeOf(labelsOf(g, except), want);
const maxPriority = (g) => Math.max(0, ...(g.outcomes || []).map((o) => (Number.isInteger(o.priority) ? o.priority : 0)));
const checked = (cond, def = null) => { const c = checkCondition(cond, { language: def ? def.conditionLanguage ?? null : null }); if (!c.ok) refuse(`that test is not a valid condition: ${c.error}`, 'invalidCondition'); return cond; };
/** WP-03 (owner decision D1): a definition the designer writes a condition into names its condition language. */
const recordLanguage = (def) => { if (def.conditionLanguage == null) def.conditionLanguage = CONDITION_LANGUAGE; };

/** Keep a gateway meaningful after an edge left it: gone with its last edge, dissolved into a plain wire when one way out is left. */
function normalizeGateway(def, gid) {
  const g = gatewayById(def, gid); if (!g) return;
  const es = gatewayEdges(def, gid), targets = new Set(es.map((e) => e.toNodeId));
  g.outcomes = (g.outcomes || []).filter((o) => targets.has(o.targetNodeId));
  if (g.defaultOrTerminalFailurePath && !targets.has(g.defaultOrTerminalFailurePath.targetNodeId)) g.defaultOrTerminalFailurePath = null;
  const drop = () => { def.gateways = def.gateways.filter((x) => x.gatewayId !== gid); };
  if (!es.length) { drop(); return; }
  if (es.length === 1 && (!g.exhaustive || !g.outcomes.length)) { es[0].gatewayId = null; drop(); }
}

/** The verifier and escalation entries a newly added node carries; nothing else in the policies moves. */
function addPolicyEntries(def, node, K) {
  const vr = node.verificationRequirements || {};
  if (node.category === 'VERIFIER' || (K && K.verifier)) {
    def.verificationPolicy = def.verificationPolicy || { requireVerificationForSuccess: false, verifiers: [] };
    const list = def.verificationPolicy.verifiers = def.verificationPolicy.verifiers || [];
    for (const vid of vr.verifierIds || []) {
      const v = list.find((x) => x.verifierId === vid);
      if (v) { v.appliesToNodeIds = v.appliesToNodeIds || []; if (!v.appliesToNodeIds.includes(node.nodeId)) v.appliesToNodeIds.push(node.nodeId); }
      else list.push({ verifierId: vid, appliesToNodeIds: [node.nodeId], requiredForSuccess: !!vr.requiredForSuccess });
    }
  }
  if (K && K.escalates) {
    def.terminalStateMapping = def.terminalStateMapping || { unverifiedSuccessAllowed: true, nodeFailureEscalations: [] };
    const list = def.terminalStateMapping.nodeFailureEscalations = def.terminalStateMapping.nodeFailureEscalations || [];
    if (!list.some((x) => x.nodeId === node.nodeId)) list.push({ nodeId: node.nodeId, onFailure: node.onFailureTerminalState || 'FAILED_SAFE' });
  }
}
/** Take a removed node out of the verifier references and the escalation index; a verifier reference that no node can serve any more goes. */
function removePolicyEntries(def, id) {
  const vp = def.verificationPolicy;
  if (vp && Array.isArray(vp.verifiers)) {
    vp.verifiers = vp.verifiers.map((v) => {
      if (!(v.appliesToNodeIds || []).includes(id)) return v;
      const rest = v.appliesToNodeIds.filter((x) => x !== id), next = { ...v, appliesToNodeIds: rest };
      return rest.length || def.nodes.some((n) => n.category === 'VERIFIER' && verifierMatches(next, n)) ? next : null;
    }).filter(Boolean);
  }
  const tm = def.terminalStateMapping; if (tm && Array.isArray(tm.nodeFailureEscalations)) tm.nodeFailureEscalations = tm.nodeFailureEscalations.filter((x) => x.nodeId !== id);
}

// ───────────────────────── steps
export function addStep(d, kindId, at) {
  const K = d.kinds.get(kindId); if (!K) throw new Error(`unknown step kind "${kindId}"`);
  if (K.single && d.steps.some((s) => s.kind === kindId)) throw new Error(`there can be only one ${K.label} step`);
  const id = freeId(d.def, kindId);
  let x = at ? at.x : 40, y = at ? at.y : 300; while (!at && d.steps.some((s) => Math.abs(s.x - x) < 106 && Math.abs(s.y - y) < 44)) { x += 110; if (x > 760) { x = 40; y += 64; } }
  return edit(d, (def) => { const node = d.kinds.make(id, kindId, x, y); def.nodes.push(node); addPolicyEntries(def, node, K); return { added: id }; });
}

/** Add a subloop step: `ref` is a package-relative path (EMBEDDED_SUBLOOP) or { loopId, semanticVersion, packageDigest } (REFERENCED_SUBLOOP). */
export function addSubloop(d, ref, maxRecursionDepth, at = null, over = {}) {
  if (!Number.isInteger(maxRecursionDepth) || maxRecursionDepth < 1) refuse('a subloop needs a depth limit of at least 1 (maxRecursionDepth)', 'invalid');
  const impl = typeof ref === 'string' ? (ref.trim() ? { kind: 'EMBEDDED_SUBLOOP', subloopDefinitionRef: ref } : null)
    : ref && ref.loopId ? { kind: 'REFERENCED_SUBLOOP', referencedLoopId: ref.loopId, referencedSemanticVersion: ref.semanticVersion ?? null, referencedPackageDigest: ref.packageDigest ?? null } : null;
  if (!impl) refuse('a subloop needs a definition path or a { loopId } reference', 'invalid');
  const id = freeId(d.def, over.id || 'subloop'), x = at ? at.x : 40, y = at ? at.y : 300;
  return edit(d, (def) => {
    const node = typedSlotNode({ id, category: 'BOUNDED_SUBLOOP', slotId: null, name: over.name || 'Subloop', explanation: over.explanation || 'Runs a bounded subloop.', x, y });
    node.implementation = impl; node.maxRecursionDepth = maxRecursionDepth; def.nodes.push(node); return { added: id };
  });
}

/** Remove a step; the wires through it are closed up (what led in now leads to what it led to). Required and fixed steps stay. */
export function removeStep(d, id) {
  const s = d.steps.find((x) => x.id === id); if (!s) return d; const K = d.kinds.get(s.kind) || {}; if (K.required || K.fixed) throw new Error(`the ${K.label} step stays: every loop needs it`);
  if (d.def.startNodeId === id) refuse('the start step stays', 'refused');
  if ((d.def.terminalNodeIds || []).includes(id) && d.def.terminalNodeIds.length === 1) refuse('the only end step stays', 'refused');
  return edit(d, (def) => {
    const first = def.edges.find((e) => e.fromNodeId === id && e.toNodeId !== id);
    const ins = def.edges.filter((e) => e.toNodeId === id && e.fromNodeId !== id);
    const own = new Set(def.edges.filter((e) => e.fromNodeId === id && e.gatewayId).map((e) => e.gatewayId));
    const touched = new Set(), dropped = new Set();
    for (const a of ins) {
      const g = a.gatewayId ? gatewayById(def, a.gatewayId) : null;
      if (first && a.fromNodeId !== first.toNodeId && !def.edges.some((e) => e !== a && e.fromNodeId === a.fromNodeId && e.toNodeId === first.toNodeId)) {
        if (g) { const o = outcomeFor(g, id) || (isDefaultFor(g, id) ? g.defaultOrTerminalFailurePath : null); if (o) o.targetNodeId = first.toNodeId; }
        a.toNodeId = first.toNodeId;
      } else { dropped.add(a); if (g) touched.add(g.gatewayId); }
    }
    def.edges = def.edges.filter((e) => !dropped.has(e) && e.fromNodeId !== id && e.toNodeId !== id);
    def.gateways = (def.gateways || []).filter((g) => !own.has(g.gatewayId));
    def.nodes = def.nodes.filter((n) => n.nodeId !== id);
    def.terminalNodeIds = (def.terminalNodeIds || []).filter((t) => t !== id);
    for (const gid of touched) normalizeGateway(def, gid);
    removePolicyEntries(def, id);
  });
}
export function moveStep(d, id, x, y) {
  if (!d.def.nodes.some((n) => n.nodeId === id)) return d;
  return edit(d, (def) => { const n = nodeOf(def, id); n.presentation = { ...(n.presentation || {}), x: Math.max(0, Math.round(x / 10) * 10), y: Math.max(40, Math.round(y / 10) * 10) }; }, { check: false });
}
/** Rename a step or change its prompt. Only what changed is written, so a field that was never edited is never filled in. */
export function setStep(d, id, patch = {}) {
  if (!d.def.nodes.some((n) => n.nodeId === id)) return d;
  return edit(d, (def) => {
    const n = nodeOf(def, id), K = d.kinds.get(kindOfNode(n, d.kinds)), cfg = n.config || {};
    if (patch.name != null && patch.name !== (cfg.name || n.nodeId) && !cfg.passthrough) n.config = { ...cfg, name: String(patch.name) };
    if (patch.prompt != null && patch.prompt !== (cfg.systemPrompt || '') && ((K && K.prompt) || typeof cfg.systemPrompt === 'string')) n.config = { ...(n.config || {}), systemPrompt: String(patch.prompt) };
  });
}

/** The node fields `setNodeField` may change. `authorityRung` is accepted as another name for `authorityClass`. */
export const NODE_FIELDS = Object.freeze(['explanation', 'config', 'timeoutPolicy', 'retryPolicy', 'idempotencyMode', 'idempotencyKeyStrategy', 'sideEffectClass', 'requestedCapabilities', 'authorityClass', 'maxRecursionDepth']);
/** Change one whitelisted field of a step. `config`, `timeoutPolicy` and `retryPolicy` are merged (a null value removes a key); the rest are replaced. */
export function setNodeField(d, id, field, value) {
  const f = field === 'authorityRung' ? 'authorityClass' : field;
  if (!NODE_FIELDS.includes(f)) refuse(`"${field}" is not a field the designer edits (it edits ${NODE_FIELDS.join(', ')})`, 'unknownField');
  nodeOf(d.def, id);
  return edit(d, (def) => {
    const n = nodeOf(def, id);
    if (['config', 'timeoutPolicy', 'retryPolicy'].includes(f)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) refuse(`${f} takes an object`, 'invalid');
      const next = { ...(n[f] || {}) }; for (const [k, v] of Object.entries(value)) { if (v === null && f === 'config') delete next[k]; else next[k] = v; } n[f] = next;
    } else if (value === undefined) delete n[f]; else n[f] = clone(value);
  });
}

// ───────────────────────── wires and gateways
/**
 * Wire `from` to `to`. `opts`: { cond, label, priority }. The first way out of a step is a plain wire. A second way out makes a gateway:
 * with a `cond` the new wire is a tested outcome and the existing one the default; without one, when the step's kind offers tests, the
 * existing wire takes the kind's first test and the new one is the default. A wire that would be a second untested way out is not made:
 * the draft comes back unchanged with `needsCondition: true`, `pending: { from, to }` and a `message`, so the UI can ask for a test.
 */
export function connect(d, from, to, opts = {}) {
  if (from === to) throw new Error('a step cannot lead to itself'); if (!d.steps.some((s) => s.id === from) || !d.steps.some((s) => s.id === to)) throw new Error('no such step');
  if (d.wires.some((w) => w.from === from && w.to === to)) throw new Error('those two steps are already wired');
  const cond = opts.cond != null ? String(opts.cond).trim() : ''; if (cond) checked(cond, d.def);
  const outs = d.def.edges.filter((e) => e.fromNodeId === from), g0 = gatewayOf(d.def, from);
  const K = d.kinds.get((d.steps.find((s) => s.id === from) || {}).kind), kc = K && K.conditions && K.conditions[0];
  const needs = (message) => Object.assign(make(d.def, d.kinds, d), { needsCondition: true, pending: { from, to }, message });
  if (!cond && outs.length) {
    if (g0 && g0.defaultOrTerminalFailurePath) return needs(`"${from}" already has a default way out; give the new wire a test`);
    if (!g0 && (outs.length > 1 || !kc)) return needs(`"${from}" already has a way out; give the new wire a test`);
  }
  const n = edit(d, (def) => {
    const edgeId = freeEdgeId(def), label = opts.label != null && opts.label !== '' ? String(opts.label) : null;
    const es = def.edges.filter((e) => e.fromNodeId === from);
    if (!es.length) { def.edges.push({ edgeId, fromNodeId: from, toNodeId: to, label, gatewayId: null }); return; }
    let g = gatewayOf(def, from);
    if (!g) {
      const gid = freeOf((def.gateways || []).map((x) => x.gatewayId), 'g-' + from), first = es[0];
      def.gateways = def.gateways || [];
      if (cond) g = { gatewayId: gid, exhaustive: false, outcomes: [], defaultOrTerminalFailurePath: { label: first.label || 'otherwise', conditionExpression: null, priority: null, targetNodeId: first.toNodeId } };
      else { first.label = first.label || 'pass'; g = { gatewayId: gid, exhaustive: false, outcomes: [{ label: first.label, conditionExpression: kc[0], priority: 1, targetNodeId: first.toNodeId }], defaultOrTerminalFailurePath: null }; recordLanguage(def); }
      def.gateways.push(g); for (const e of es) e.gatewayId = gid;
    }
    const edge = { edgeId, fromNodeId: from, toNodeId: to, label, gatewayId: g.gatewayId };
    if (cond) { g.outcomes.push({ label: uniqueLabel(g, label || 'then'), conditionExpression: cond, priority: Number.isInteger(opts.priority) ? opts.priority : maxPriority(g) + 1, targetNodeId: to }); recordLanguage(def); }
    else { edge.label = label || 'otherwise'; g.defaultOrTerminalFailurePath = { label: uniqueLabel(g, edge.label), conditionExpression: null, priority: null, targetNodeId: to }; }
    def.edges.push(edge);
  });
  const w = n.wires.find((x) => x.from === from && x.to === to); n.added = w ? w.id : null; return n;
}

/** Remove a wire. The default way out of a gateway that still has two or more tested ways out cannot go until another wire is the default. */
export function disconnect(d, wireRef) {
  const w = wireOf(d, wireRef); if (!w) return d;
  return edit(d, (def) => {
    const e = edgeOfWire(def, w), g = e.gatewayId ? gatewayById(def, e.gatewayId) : null;
    if (g && isDefaultFor(g, e.toNodeId) && !outcomeFor(g, e.toNodeId) && !g.exhaustive && (g.outcomes || []).length > 1) refuse(`this is the default way out of "${e.fromNodeId}"; make another wire the default first`, 'needsDefault');
    def.edges = def.edges.filter((x) => x !== e); if (g) normalizeGateway(def, g.gatewayId);
  });
}

/**
 * Change a wire: { label, cond, priority, outcomeLabel }. `label` is the edge label (an outcome label that matched it follows it).
 * A test on the only way out of a step is refused (there is nothing to choose between). Clearing the test of an outcome makes it the
 * default way out, refused when there already is one. Testing the default way out is refused unless the gateway is exhaustive.
 */
export function setWire(d, wireRef, patch = {}) {
  const w = wireOf(d, wireRef); if (!w) return d;
  return edit(d, (def) => {
    const e = edgeOfWire(def, w); let g = e.gatewayId ? gatewayById(def, e.gatewayId) : null;
    if (patch.cond != null) {
      const cond = String(patch.cond).trim(); if (cond) { checked(cond, def); recordLanguage(def); }
      if (!g) {
        if (cond) {
          const sib = def.edges.filter((x) => x.fromNodeId === e.fromNodeId && x !== e);
          if (!sib.length) refuse(`"${e.fromNodeId}" has one way out and always takes it; wire a second way out before giving this one a test`, 'needsSecondWire');
          if (sib.length > 1 || sib[0].gatewayId) refuse(`"${e.fromNodeId}" has several untested ways out; use setGateway to sort them out`, 'refused');
          const gid = freeOf((def.gateways || []).map((x) => x.gatewayId), 'g-' + e.fromNodeId);
          g = { gatewayId: gid, exhaustive: false, outcomes: [{ label: e.label || 'then', conditionExpression: cond, priority: 1, targetNodeId: e.toNodeId }], defaultOrTerminalFailurePath: { label: sib[0].label || 'otherwise', conditionExpression: null, priority: null, targetNodeId: sib[0].toNodeId } };
          if (g.defaultOrTerminalFailurePath.label === g.outcomes[0].label) g.defaultOrTerminalFailurePath.label = uniqueLabel(g, g.defaultOrTerminalFailurePath.label, g.defaultOrTerminalFailurePath);
          def.gateways = def.gateways || []; def.gateways.push(g); e.gatewayId = gid; sib[0].gatewayId = gid;
        }
      } else {
        const o = outcomeFor(g, e.toNodeId), isD = !o && isDefaultFor(g, e.toNodeId);
        if (cond && o) o.conditionExpression = cond;
        else if (cond && isD) {
          if (!g.exhaustive) refuse(`this wire is the default way out of "${e.fromNodeId}"; make another wire the default first, or mark the gateway exhaustive`, 'needsDefault');
          g.outcomes.push({ label: g.defaultOrTerminalFailurePath.label, conditionExpression: cond, priority: maxPriority(g) + 1, targetNodeId: e.toNodeId }); g.defaultOrTerminalFailurePath = null;
        } else if (!cond && o) {
          if (g.defaultOrTerminalFailurePath) refuse(`"${e.fromNodeId}" already has a default way out; a second untested way out is ambiguous`, 'needsCondition');
          g.outcomes = g.outcomes.filter((x) => x !== o); g.defaultOrTerminalFailurePath = { label: o.label, conditionExpression: null, priority: null, targetNodeId: e.toNodeId };
          normalizeGateway(def, g.gatewayId); g = gatewayById(def, g.gatewayId);
        }
      }
    }
    const target = () => (g ? outcomeFor(g, e.toNodeId) || (isDefaultFor(g, e.toNodeId) ? g.defaultOrTerminalFailurePath : null) : null);
    if (patch.label != null) {
      const L = String(patch.label), old = e.label, o = target(); e.label = L || null;
      if (o && L && (o.label === old || old == null)) { if (labelsOf(g, o).has(L)) refuse(`"${e.fromNodeId}" already has a way out labelled "${L}"`, 'duplicateLabel'); o.label = L; }
    }
    if (patch.outcomeLabel != null) {
      const o = target(), L = String(patch.outcomeLabel); if (!o) refuse('this wire is not a gateway outcome', 'refused'); if (!L) refuse('an outcome needs a label', 'invalid');
      if (labelsOf(g, o).has(L)) refuse(`"${e.fromNodeId}" already has a way out labelled "${L}"`, 'duplicateLabel'); o.label = L;
    }
    if (patch.priority !== undefined) {
      const o = g && outcomeFor(g, e.toNodeId); if (!o) refuse('only a tested way out has a priority', 'refused');
      if (patch.priority !== null && !Number.isInteger(patch.priority)) refuse('a priority is a whole number', 'invalid'); o.priority = patch.priority;
    }
  });
}

/**
 * Edit a gateway as a decision group. `ref` is its gatewayId or the step it leaves from. `patch`:
 *   conditions: [{ wire, cond }]  free-form tests (checked with checkCondition); testing the default makes it an outcome
 *   defaultWire: wireRef | null    which way out is the default (an outcome loses its test); null removes the default (exhaustive only)
 *   order: [wireRef]               every outcome, first tried first (priorities 1..n)
 *   priorities: [{ wire, priority }]
 *   exhaustive: boolean
 */
export function setGateway(d, ref, patch = {}) {
  const g0 = gatewayById(d.def, ref) || gatewayOf(d.def, ref); if (!g0) refuse(`no gateway "${ref}"`, 'noSuchGateway');
  const gid = g0.gatewayId;
  const inG = (r) => { const w = wireOf(d, r); if (!w || w.gatewayId !== gid) refuse(`that wire is not a way out of gateway "${gid}"`, 'refused'); return w; };
  return edit(d, (def) => {
    const g = gatewayById(def, gid);
    for (const { wire, cond } of patch.conditions || []) {
      const w = inG(wire), c = String(cond || '').trim(); if (!c) refuse('a test cannot be empty; use defaultWire to make a wire the default', 'invalid'); checked(c, def); recordLanguage(def);
      const o = outcomeFor(g, w.to);
      if (o) o.conditionExpression = c;
      else if (isDefaultFor(g, w.to)) { g.outcomes.push({ label: g.defaultOrTerminalFailurePath.label, conditionExpression: c, priority: maxPriority(g) + 1, targetNodeId: w.to }); g.defaultOrTerminalFailurePath = null; }
    }
    if (patch.defaultWire !== undefined) {
      if (patch.defaultWire === null) g.defaultOrTerminalFailurePath = null;
      else {
        const w = inG(patch.defaultWire), o = outcomeFor(g, w.to);
        if (g.defaultOrTerminalFailurePath && g.defaultOrTerminalFailurePath.targetNodeId !== w.to) refuse(`"${g.defaultOrTerminalFailurePath.label}" is the default way out; give it a test (conditions) first`, 'needsCondition');
        if (o) { g.outcomes = g.outcomes.filter((x) => x !== o); g.defaultOrTerminalFailurePath = { label: o.label, conditionExpression: null, priority: null, targetNodeId: w.to }; }
      }
    }
    if (patch.order) {
      const ws = patch.order.map(inG), outs = g.outcomes || [];
      if (ws.length !== outs.length || !outs.every((o) => ws.some((w) => w.to === o.targetNodeId))) refuse('order must list every tested way out once', 'invalid');
      ws.forEach((w, i) => { outcomeFor(g, w.to).priority = i + 1; });
    }
    for (const { wire, priority } of patch.priorities || []) {
      const w = inG(wire), o = outcomeFor(g, w.to); if (!o) refuse('only a tested way out has a priority', 'refused');
      if (priority !== null && !Number.isInteger(priority)) refuse('a priority is a whole number', 'invalid'); o.priority = priority;
    }
    if (patch.exhaustive !== undefined) g.exhaustive = !!patch.exhaustive;
    if (!g.outcomes.length) refuse(`gateway "${gid}" needs at least one tested way out`, 'invalid');
  });
}

/** Lay the steps out in the order a run reaches them. */
export function tidy(d) {
  const order = [], seen = new Set(), q = [(d.def.startNodeId || 'start')];
  while (q.length) { const id = q.shift(); if (seen.has(id)) continue; seen.add(id); order.push(id); for (const w of d.wires.filter((w) => w.from === id)) q.push(w.to); }
  d.steps.filter((s) => !seen.has(s.id)).forEach((s) => order.push(s.id));
  return edit(d, (def) => { order.forEach((id, i) => { const n = def.nodes.find((x) => x.nodeId === id); if (n) n.presentation = { ...(n.presentation || {}), x: 30 + (i % 6) * 136, y: 120 + Math.floor(i / 6) * 120 }; }); }, { check: false });
}

// ───────────────────────── the loop as a whole
/** Name and objective. `setMeta(d, { name, objective })` or `setMeta(d, name, objective)`. */
export function setMeta(d, a, b) {
  const patch = a && typeof a === 'object' ? a : { name: a, objective: b };
  for (const k of Object.keys(patch)) if (!['name', 'objective'].includes(k)) refuse(`setMeta edits name and objective, not "${k}"`, 'unknownField');
  return edit(d, (def) => {
    if (patch.name != null) def.name = String(patch.name);
    if (patch.objective != null) { if (!String(patch.objective).trim()) refuse('a loop needs an objective', 'invalid'); def.objective = String(patch.objective); }
  });
}

/** Whether the loop claims verified success, and whether an unverified success is acceptable. Changed only here, never by other edits. */
export function setVerification(d, patch = {}) {
  return edit(d, (def) => {
    if (patch.requireVerificationForSuccess !== undefined) def.verificationPolicy = { ...(def.verificationPolicy || { verifiers: [] }), requireVerificationForSuccess: !!patch.requireVerificationForSuccess };
    if (patch.unverifiedSuccessAllowed !== undefined) def.terminalStateMapping = { ...(def.terminalStateMapping || { nodeFailureEscalations: [] }), unverifiedSuccessAllowed: !!patch.unverifiedSuccessAllowed };
  });
}

// ───────────────────────── structure (w2fix-b, WP-18 regressions): start and end steps, category, failure state, retarget, rename
/** Make `id` the start step. The old start step stays a step. */
export function setStart(d, id) {
  nodeOf(d.def, id);
  return edit(d, (def) => { def.startNodeId = id; });
}
/** Mark (`isEnd` true, the default) or unmark a step as an end step. The last end step cannot be unmarked. */
export function setEnd(d, id, isEnd = true) {
  nodeOf(d.def, id);
  const ends = d.def.terminalNodeIds || [];
  if (!isEnd && ends.includes(id) && ends.length === 1) refuse('the only end step stays an end step: mark another one first', 'refused');
  return edit(d, (def) => {
    const t = def.terminalNodeIds = [...(def.terminalNodeIds || [])];
    if (isEnd && !t.includes(id)) t.push(id);
    if (!isEnd) def.terminalNodeIds = t.filter((x) => x !== id);
  });
}
/** Change a step's node category (one of the schema's NodeCategory values); a change the rules reject is refused. */
export function setCategory(d, id, category) {
  nodeOf(d.def, id);
  if (typeof category !== 'string' || !category) refuse('a category is one of the NodeCategory names', 'invalid');
  return edit(d, (def) => { nodeOf(def, id).category = category; });
}
/** Which failure terminal state a step's failure leads to (FailureTerminalState); its escalation entry, if any, follows. */
export function setOnFailure(d, id, state) {
  nodeOf(d.def, id);
  return edit(d, (def) => {
    const n = nodeOf(def, id); n.onFailureTerminalState = state;
    const list = def.terminalStateMapping && def.terminalStateMapping.nodeFailureEscalations;
    if (Array.isArray(list)) for (const x of list) if (x.nodeId === id) x.onFailure = state;
  });
}
/** Point a wire at another step. A gateway outcome (or the default way out) on that wire follows it, keeping its test and label. */
export function retarget(d, wireRef, to) {
  const w = wireOf(d, wireRef); if (!w) refuse('no such wire', 'noSuchWire');
  nodeOf(d.def, to);
  if (w.to === to) return d;
  if (w.from === to) refuse('a step cannot lead to itself', 'refused');
  if (d.wires.some((x) => x.from === w.from && x.to === to)) refuse(`"${w.from}" already leads to "${to}"`, 'refused');
  return edit(d, (def) => {
    const e = edgeOfWire(def, w), g = e.gatewayId ? gatewayById(def, e.gatewayId) : null;
    if (g) { const o = outcomeFor(g, e.toNodeId) || (isDefaultFor(g, e.toNodeId) ? g.defaultOrTerminalFailurePath : null); if (o) o.targetNodeId = to; }
    e.toNodeId = to;
  });
}
/**
 * Rename a step's id. Every reference follows: edges, gateway outcomes and defaults, a fork's joinNodeId, the start and end steps,
 * verifier references and the escalation index. The new id must be free. (The display name is setStep's `name`.)
 */
export function renameStep(d, id, newId) {
  nodeOf(d.def, id);
  const nid = String(newId == null ? '' : newId).trim();
  if (!nid) refuse('a step id cannot be empty', 'invalid');
  if (nid === id) return d;
  if (d.def.nodes.some((n) => n.nodeId === nid)) refuse(`there is already a step "${nid}"`, 'duplicateId');
  return edit(d, (def) => {
    const r = (x) => (x === id ? nid : x);
    nodeOf(def, id).nodeId = nid;
    for (const e of def.edges) { e.fromNodeId = r(e.fromNodeId); e.toNodeId = r(e.toNodeId); }
    for (const g of def.gateways || []) {
      for (const o of g.outcomes || []) o.targetNodeId = r(o.targetNodeId);
      if (g.defaultOrTerminalFailurePath) g.defaultOrTerminalFailurePath.targetNodeId = r(g.defaultOrTerminalFailurePath.targetNodeId);
      if (g.joinNodeId != null) g.joinNodeId = r(g.joinNodeId);
    }
    def.startNodeId = r(def.startNodeId);
    def.terminalNodeIds = (def.terminalNodeIds || []).map(r);
    for (const v of (def.verificationPolicy && def.verificationPolicy.verifiers) || []) if (Array.isArray(v.appliesToNodeIds)) v.appliesToNodeIds = v.appliesToNodeIds.map(r);
    for (const x of (def.terminalStateMapping && def.terminalStateMapping.nodeFailureEscalations) || []) x.nodeId = r(x.nodeId);
    return { renamed: nid };
  });
}

/** The budget dimensions `setBudget` edits: the five the schema requires, plus the optional nullable ones. */
export const BUDGET_DIMENSIONS = Object.freeze(['steps', 'wallClockSeconds', 'tokens', 'cost', 'toolCalls', 'memoryBytes', 'storageBytes', 'networkBytesTotal', 'deviceOperations']);
/**
 * Set one budget dimension. `cost` takes Money { amountMinor (integer minor units), currency } (owner decision D2), the legacy
 * { amount, currency }, or a bare number (legacy major units, keeping the currency). The written cost carries one amount field: setting
 * amountMinor drops a legacy amount and vice versa, so a definition never holds two figures that disagree. A value the schema does not
 * allow is refused.
 */
export function setBudget(d, dim, value) {
  if (!BUDGET_DIMENSIONS.includes(dim)) refuse(`"${dim}" is not a budget dimension the designer edits (${BUDGET_DIMENSIONS.join(', ')})`, 'unknownField');
  const int = (v, min) => Number.isInteger(v) && v >= min;
  if (dim === 'steps' && !int(value, 1)) refuse('budgets.steps is a whole number of at least 1', 'invalid');
  if (['tokens', 'toolCalls'].includes(dim) && !int(value, 0)) refuse(`budgets.${dim} is a whole number of at least 0`, 'invalid');
  if (dim === 'wallClockSeconds' && !(typeof value === 'number' && Number.isFinite(value) && value >= 0)) refuse('budgets.wallClockSeconds is a number of at least 0', 'invalid');
  if (['memoryBytes', 'storageBytes', 'networkBytesTotal', 'deviceOperations'].includes(dim) && !(value === null || int(value, 0))) refuse(`budgets.${dim} is a whole number of at least 0, or null`, 'invalid');
  return edit(d, (def) => {
    def.budgets = { ...(def.budgets || {}) };
    if (dim === 'cost') {
      const cur = def.budgets.cost || {};
      const minor = value && typeof value === 'object' && 'amountMinor' in value;
      let next = typeof value === 'number' ? { ...cur, amount: value } : value && typeof value === 'object' ? { ...cur, ...value } : null;
      if (next && minor) { const { amount: _a, amountMinor, currency, ...rest } = next; next = { amountMinor, currency, ...rest }; } // Money's own key order
      else if (next && (typeof value === 'number' || 'amount' in value)) delete next.amountMinor;
      const cc = next && /^[A-Z]{3}$/.test(String(next.currency || ''));
      if (!next || !cc) refuse('budgets.cost is { amountMinor: a whole number >= 0, currency: an ISO 4217 code } (or the legacy { amount >= 0, currency })', 'invalid');
      if ('amountMinor' in next ? !int(next.amountMinor, 0) : !(typeof next.amount === 'number' && next.amount >= 0)) refuse('budgets.cost is { amountMinor: a whole number >= 0, currency: an ISO 4217 code } (or the legacy { amount >= 0, currency })', 'invalid');
      def.budgets.cost = next;
    } else def.budgets[dim] = value;
  });
}

// parameters: the inline input schema's properties
const inlineSchema = (def) => {
  const s = def.inputSchema; if (!s || s.location !== 'INLINE' || !s.inlineSchema || typeof s.inlineSchema !== 'object') refuse('this loop\'s input schema is not inline, so the designer cannot edit its parameters', 'unsupported');
  s.inlineSchema.properties = s.inlineSchema.properties || {}; return s.inlineSchema;
};
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Declare a run parameter: `schema` is its JSON Schema (default { type: 'string' }); `{ required }` adds it to the required list. */
export function addParam(d, name, schema = { type: 'string' }, { required = false } = {}) {
  if (!PARAM_NAME.test(String(name))) refuse(`"${name}" is not a parameter name (letters, digits and _)`, 'invalid');
  return edit(d, (def) => {
    const s = inlineSchema(def); if (Object.prototype.hasOwnProperty.call(s.properties, name)) refuse(`there is already a parameter "${name}"`, 'duplicate');
    s.properties[name] = clone(schema || { type: 'string' }); if (required) s.required = [...new Set([...(s.required || []), name])];
  });
}
/** Remove a run parameter; refused while a prompt or the objective still uses it. */
export function removeParam(d, name) {
  return edit(d, (def) => {
    const s = inlineSchema(def); if (!Object.prototype.hasOwnProperty.call(s.properties, name)) refuse(`there is no parameter "${name}"`, 'noSuchParam');
    delete s.properties[name]; if (Array.isArray(s.required)) { s.required = s.required.filter((x) => x !== name); if (!s.required.length) delete s.required; }
  }, { allowed: new Set(['LOOP-GRAPH-001', 'LOOP-GRAPH-004']) });
}
/** Change a run parameter's schema: `patch` keys are merged (null removes one); `required: bool` moves it in or out of the required list. */
export function setParam(d, name, patch = {}) {
  return edit(d, (def) => {
    const s = inlineSchema(def); if (!Object.prototype.hasOwnProperty.call(s.properties, name)) refuse(`there is no parameter "${name}"`, 'noSuchParam');
    const p = { ...(s.properties[name] || {}) };
    for (const [k, v] of Object.entries(patch)) { if (k === 'required') continue; if (v === null) delete p[k]; else p[k] = clone(v); }
    s.properties[name] = p;
    if (patch.required === true) s.required = [...new Set([...(s.required || []), name])];
    if (patch.required === false && Array.isArray(s.required)) { s.required = s.required.filter((x) => x !== name); if (!s.required.length) delete s.required; }
  });
}

// ───────────────────────── proposals (FB-RAT-PHN-006) and the semantic diff
/** Every typed operation by name, for proposals, edit scripts and the conformance corpus. */
export const DESIGNER_OPS = Object.freeze({ addStep, removeStep, moveStep, setStep, connect, disconnect, setWire, tidy, setMeta, setBudget, setNodeField, addParam, removeParam, setParam, setGateway, addSubloop, setVerification, setStart, setEnd, setCategory, setOnFailure, retarget, renameStep });
/** Apply one { op, args } to a draft. A refusal throws a DesignerRefusal (a `needsCondition` connect is turned into one). */
export function applyOp(d, { op, args = [] }) {
  const fn = DESIGNER_OPS[op]; if (!fn) refuse(`"${op}" is not a designer operation`, 'unknownOp');
  const r = fn(d, ...args); if (r && r.needsCondition) refuse(r.message, 'needsCondition', { pending: r.pending });
  const { added, needsCondition, pending, message, ...rest } = r; void added; void needsCondition; void pending; void message; return rest;
}

const EXCLUDED = new Set(semanticDigestRegistry.exclusionListV1);
const strip = (v) => (Array.isArray(v) ? v.map(strip) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).filter((k) => !EXCLUDED.has(k) && v[k] !== undefined).sort().map((k) => [k, strip(v[k])])) : v);
const same = (a, b) => JSON.stringify(strip(a)) === JSON.stringify(strip(b));
const RUNGS = ['OBSERVE', 'READ', 'PROPOSE', 'MODIFY_DRAFT', 'EXECUTE_REVERSIBLE', 'EXECUTE_EXTERNAL', 'EXECUTE_DESTRUCTIVE', 'PUBLISH_OR_RELEASE'];
const EFFECTS = ['NONE', 'REVERSIBLE_LOCAL', 'PERSISTENT_LOCAL', 'EXTERNAL_VISIBLE', 'DESTRUCTIVE'];
function byKey(a, b, key) {
  const A = new Map((a || []).map((x) => [x && x[key], x])), B = new Map((b || []).map((x) => [x && x[key], x]));
  const added = [...B.keys()].filter((k) => !A.has(k)), removed = [...A.keys()].filter((k) => !B.has(k)), changed = [];
  for (const [k, x] of A) if (B.has(k) && !same(x, B.get(k))) changed.push({ id: k, fields: [...new Set([...Object.keys(x), ...Object.keys(B.get(k))])].filter((f) => !EXCLUDED.has(f) && !same(x[f], B.get(k)[f])).sort() });
  return { added, removed, changed };
}
const summary = (def) => { const r = validateDefinition(def); return { valid: r.valid, errors: r.findings.filter((f) => f.severity === 'ERROR').map((f) => ({ code: f.code, objectId: f.objectId ?? null })), warnings: r.findings.filter((f) => f.severity === 'WARNING').map((f) => ({ code: f.code, objectId: f.objectId ?? null })) }; };
/**
 * What changed between two definitions, in the groups FB-RAT-PHN-006 asks a review to show: nodes, edges, gateways, schemas, budgets,
 * verification, other loop fields, and validation before and after. Authority changes (a higher authority rung, new capabilities, a
 * stronger side-effect class, a new node that asks for any) are listed apart, in `authority`, so a UI can show them separately.
 * Presentation-only changes (the semantic digest's excluded keys) are not changes.
 */
export function semanticDiff(before, after) {
  const nodes = byKey(before.nodes, after.nodes, 'nodeId'), edges = byKey(before.edges, after.edges, 'edgeId'), gateways = byKey(before.gateways, after.gateways, 'gatewayId');
  const authority = [], bN = new Map((before.nodes || []).map((n) => [n.nodeId, n]));
  for (const n of after.nodes || []) {
    const o = bN.get(n.nodeId);
    if (!o) { if ((n.requestedCapabilities || []).length || RUNGS.indexOf(n.authorityClass) > RUNGS.indexOf('PROPOSE') || EFFECTS.indexOf(n.sideEffectClass) > 0) authority.push({ nodeId: n.nodeId, change: 'newNode', authorityClass: n.authorityClass, sideEffectClass: n.sideEffectClass, capabilities: [...(n.requestedCapabilities || [])], widening: true }); continue; }
    if (o.authorityClass !== n.authorityClass) authority.push({ nodeId: n.nodeId, change: 'authorityClass', before: o.authorityClass, after: n.authorityClass, widening: RUNGS.indexOf(n.authorityClass) > RUNGS.indexOf(o.authorityClass) });
    if (o.sideEffectClass !== n.sideEffectClass) authority.push({ nodeId: n.nodeId, change: 'sideEffectClass', before: o.sideEffectClass, after: n.sideEffectClass, widening: EFFECTS.indexOf(n.sideEffectClass) > EFFECTS.indexOf(o.sideEffectClass) });
    const oc = new Set(o.requestedCapabilities || []), nc = new Set(n.requestedCapabilities || []);
    const plus = [...nc].filter((c) => !oc.has(c)), minus = [...oc].filter((c) => !nc.has(c));
    if (plus.length || minus.length) authority.push({ nodeId: n.nodeId, change: 'capabilities', added: plus, removed: minus, widening: plus.length > 0 });
  }
  const budgets = [], bb = before.budgets || {}, ab = after.budgets || {};
  for (const k of [...new Set([...Object.keys(bb), ...Object.keys(ab)])].sort()) if (!same(bb[k], ab[k])) budgets.push({ dimension: k, before: bb[k] ?? null, after: ab[k] ?? null });
  const verification = same(before.verificationPolicy, after.verificationPolicy) && same(before.terminalStateMapping, after.terminalStateMapping) ? null
    : { verificationPolicy: { before: before.verificationPolicy ?? null, after: after.verificationPolicy ?? null }, terminalStateMapping: { before: before.terminalStateMapping ?? null, after: after.terminalStateMapping ?? null } };
  const schemas = ['inputSchema', 'outputSchema'].filter((k) => !same(before[k], after[k]));
  const GROUPED = new Set(['nodes', 'edges', 'gateways', 'budgets', 'verificationPolicy', 'terminalStateMapping', 'inputSchema', 'outputSchema', ...EXCLUDED]);
  const meta = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => !GROUPED.has(k) && !same(before[k], after[k])).sort().map((k) => ({ key: k, before: before[k] ?? null, after: after[k] ?? null }));
  const nodeOrder = !nodes.added.length && !nodes.removed.length && (before.nodes || []).map((n) => n.nodeId).join('\n') !== (after.nodes || []).map((n) => n.nodeId).join('\n');
  const empty = !nodes.added.length && !nodes.removed.length && !nodes.changed.length && !nodeOrder && !edges.added.length && !edges.removed.length && !edges.changed.length && !gateways.added.length && !gateways.removed.length && !gateways.changed.length && !budgets.length && !verification && !schemas.length && !meta.length && same(before.edges, after.edges);
  return { empty, nodes: { ...nodes, reordered: nodeOrder }, edges, gateways, schemas, budgets, verification, meta, authority, validation: { before: summary(before), after: summary(after) } };
}

/**
 * An AI or Distiller proposal (FB-RAT-PHN-006): a list of { op, args } over the draft. Nothing changes until the caller pushes the
 * returned draft, which is exactly one undo entry however many operations the proposal had. Returns
 * { ok: true, draft, diff, historyEntry } or, when any operation is refused, { ok: false, refused: { index, op, code, message }, draft: d }.
 */
export function applyProposal(d, ops, { label = 'proposal' } = {}) {
  let cur = d;
  for (let i = 0; i < (ops || []).length; i++) {
    try { cur = applyOp(cur, ops[i]); } catch (e) { return { ok: false, refused: { index: i, op: ops[i] && ops[i].op, code: e.code || 'error', message: e.message }, draft: d, diff: null }; }
  }
  return { ok: true, draft: cur, diff: semanticDiff(d.def, cur.def), historyEntry: { label, ops: clone(ops || []), count: (ops || []).length } };
}

// ───────────────────────── the tap connection grammar (FB-RAT-PHN-004)
/** The states of a connection draft, as LOOP_PHONE_AUTHORING_SPEC §7 names them. Only `commit` changes the loop draft. */
export const CONNECTION_STATES = Object.freeze(['IDLE', 'SOURCE_SELECTED', 'AWAITING_DESTINATION', 'DESTINATION_CHOSEN', 'LABELED', 'CONDITIONED', 'PREVIEWING', 'COMMITTED']);
export function connectionDraft() { return { state: 'IDLE' }; }
/**
 * One event on a connection draft. Events: { type: 'selectSource', from } | { type: 'connectFromHere' } | { type: 'chooseDestination', to }
 * or { type: 'chooseDestination', newKind } (a new step, made at commit) | { type: 'label', label, port? } | { type: 'condition', cond } |
 * { type: 'preview' } | { type: 'commit' } | { type: 'cancel' }. Returns the next connection draft; an event the state does not take is
 * refused. `preview` returns { preview: { draft, diff, needsCondition, message } }; `commit` returns { state: 'COMMITTED', draft }.
 */
export function connectionStep(c, d, ev) {
  const s = c.state, t = ev && ev.type;
  const bad = () => refuse(`"${t}" is not possible while ${s}`, 'illegalTransition');
  if (t === 'cancel') { if (s === 'IDLE' || s === 'COMMITTED') bad(); return { state: 'IDLE' }; }
  if (t === 'selectSource') { if (s !== 'IDLE') bad(); if (!d.steps.some((x) => x.id === ev.from)) refuse(`no step "${ev.from}"`, 'noSuchStep'); return { state: 'SOURCE_SELECTED', from: ev.from }; }
  if (t === 'connectFromHere') { if (s !== 'SOURCE_SELECTED') bad(); return { ...c, state: 'AWAITING_DESTINATION' }; }
  if (t === 'chooseDestination') {
    if (s !== 'AWAITING_DESTINATION') bad();
    if (ev.newKind) { if (!d.kinds.get(ev.newKind)) refuse(`unknown step kind "${ev.newKind}"`, 'invalid'); return { ...c, state: 'DESTINATION_CHOSEN', newKind: ev.newKind }; }
    if (!d.steps.some((x) => x.id === ev.to)) refuse(`no step "${ev.to}"`, 'noSuchStep'); return { ...c, state: 'DESTINATION_CHOSEN', to: ev.to };
  }
  if (t === 'label') { if (s !== 'DESTINATION_CHOSEN') bad(); return { ...c, state: 'LABELED', label: ev.label || '', port: ev.port || null }; }
  if (t === 'condition') { if (s !== 'LABELED') bad(); const cond = String(ev.cond || '').trim(); if (!cond) refuse('a test cannot be empty', 'invalid'); checked(cond); return { ...c, state: 'CONDITIONED', cond }; }
  const attempt = () => {
    let base = d, to = c.to;
    if (c.newKind) { base = addStep(d, c.newKind); to = base.added; }
    const r = connect(base, c.from, to, { label: c.label, cond: c.cond });
    return { r, to };
  };
  if (t === 'preview') {
    if (s !== 'LABELED' && s !== 'CONDITIONED') bad();
    const { r } = attempt(); const { added, needsCondition, pending, message, ...draft } = r; void added; void pending;
    return { ...c, state: 'PREVIEWING', preview: { draft, diff: semanticDiff(d.def, draft.def), needsCondition: !!needsCondition, message: message || null } };
  }
  if (t === 'commit') {
    if (s !== 'PREVIEWING') bad(); if (c.preview && c.preview.needsCondition) refuse(c.preview.message, 'needsCondition');
    const { r } = attempt(); return { state: 'COMMITTED', draft: r };
  }
  return bad();
}

/** Undo and redo over drafts: push each new draft; `undo()` and `redo()` return the draft to show. */
export function createHistory(initial, limit = 100) {
  const past = [], future = []; let cur = initial;
  return { get current() { return cur; }, push(d) { past.push(cur); if (past.length > limit) past.shift(); future.length = 0; cur = d; return cur; }, undo() { if (past.length) { future.push(cur); cur = past.pop(); } return cur; }, redo() { if (future.length) { past.push(cur); cur = future.pop(); } return cur; }, canUndo: () => past.length > 0, canRedo: () => future.length > 0 };
}

// ───────────────────────── validation
/**
 * The engine's validator plus the rules the kinds declare. Returns { ok, findings, errors, warnings }: `findings` are structured
 * ({ code, severity, message, objectId, objectType }); `errors` and `warnings` are the old string views. The host-kind rules are this
 * designer's own and carry codes starting with DESIGNER-, with their numbered `registryCode` from the proposed v1.1 registry (owner
 * decision D4, codes.js DESIGNER_CODES).
 */
export function validateLoop(def, kinds, options = {}) {
  const findings = [];
  const add = (code, severity, message, objectId = null, objectType = null) => findings.push({ code, registryCode: DESIGNER_CODES[code], severity, message, objectId, objectType, registry: false });
  if (!def || typeof def !== 'object' || !Array.isArray(def.nodes)) { add('DESIGNER-NOT-A-LOOP', 'ERROR', 'this is not a loop definition'); return result(findings); }
  const rep = validateDefinition(def, options);
  for (const f of rep.findings) findings.push({ code: f.code, severity: f.severity, message: f.message, objectId: f.objectId ?? null, objectType: f.objectType ?? null, ...(f.path ? { path: f.path } : {}), ...(f.remediation ? { remediation: f.remediation } : {}) });
  if (kinds) {
    const ks = def.nodes.map((n) => { const id = kindOfNode(n, kinds); return kinds.get(id); });
    def.nodes.forEach((n, i) => {
      if (ks[i]) return; const impl = (n.implementation && n.implementation.kind) || null;
      if (impl && impl !== 'TYPED_SLOT' && SLOTLESS_KINDS[impl]) add('DESIGNER-KIND-UNKNOWN', 'ERROR', `step "${n.nodeId}" is a ${impl === 'CAPABILITY_BINDING' ? 'capability binding' : 'subloop'} this app has no step kind for (${impl})`, n.nodeId, 'node');
      else add('DESIGNER-KIND-UNKNOWN', 'ERROR', `step "${n.nodeId}" is not a step this app can run (slot ${n.implementation && n.implementation.slotId})`, n.nodeId, 'node');
    });
    for (const K of kinds.list) {
      const c = ks.filter((x) => x && x.id === K.id).length;
      if (K.required && c !== 1) add(c ? 'DESIGNER-KIND-SINGLE' : 'DESIGNER-KIND-REQUIRED', 'ERROR', c ? `there can be only one ${K.label} step` : `a loop needs a ${K.label} step`, K.id, 'kind');
      else if (K.single && c > 1) add('DESIGNER-KIND-SINGLE', 'ERROR', `there can be only one ${K.label} step`, K.id, 'kind');
      if (c) for (const need of K.needs || []) if (!ks.some((x) => x && x.id === need)) add('DESIGNER-KIND-NEEDS', 'ERROR', `${K.label} needs a ${(kinds.get(need) || {}).label || need} step in the loop`, K.id, 'kind');
    }
    def.nodes.forEach((n, i) => {
      const K = ks[i]; if (!K) return;
      if (K.prompt && !String((n.config && n.config.systemPrompt) || '').trim()) add('DESIGNER-KIND-PROMPT', 'ERROR', `${(n.config && n.config.name) || n.nodeId} needs a prompt`, n.nodeId, 'node');
      if (K.nodeId && n.nodeId !== K.nodeId) add('DESIGNER-KIND-NODE-ID', 'ERROR', `the ${K.label} step must have the id "${K.nodeId}"`, n.nodeId, 'node');
    });
  }
  if (def.nodes.length > (options.maxSteps || 40)) add('DESIGNER-MAX-STEPS', 'ERROR', `a loop can have at most ${options.maxSteps || 40} steps`);
  const steps = def.budgets && def.budgets.steps, want = def.nodes.length * 4 + 6;
  if (Number.isInteger(steps) && steps < want) add('DESIGNER-BUDGET-STEPS', 'WARNING', `budgets.steps is ${steps}: a run that visits each of the ${def.nodes.length} steps a few times may need about ${want}. The designer does not raise it for you.`, 'budgets', 'definition');
  return result(findings);
}
function result(findings) {
  const view = (sev) => [...new Set(findings.filter((f) => f.severity === sev).map((f) => (f.registry === false ? f.message : `${f.code}: ${f.message}`)))];
  const errors = view('ERROR'); return { ok: errors.length === 0, findings, errors, warnings: view('WARNING') };
}

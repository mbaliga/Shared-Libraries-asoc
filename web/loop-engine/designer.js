/* designer.js: the loop designer core. Every app that lets a person design a loop (Forge's canvas, the web studio, the phone
   editor's counterpart) edits the same model through these pure functions, so a loop means the same thing in all of them. UIs differ;
   this does not. No DOM, no storage, no network.

   A host registers its STEP KINDS (what its nodes are, which typed slot runs each, what each needs). A draft is { def, steps, wires }:
   steps and wires are the canvas's view of def.nodes / def.edges / def.gateways, and `toDefinition` writes them back, building each
   gateway from the wires (the wires with a condition become its outcomes, in order; the one without is its default path). Edits return
   a new draft; `createHistory` gives undo and redo over them. `validateLoop` is the engine's validator plus the rules the kinds declare. */
import { validateDefinition } from './validate.js';

const clone = (o) => JSON.parse(JSON.stringify(o));
export const slug = (s) => String(s || 'loop').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'loop';
export const nameOf = (def) => def.name || (def.loopId || 'loop').replace(/^[a-z]+\./, '').replace(/[-_.]+/g, ' ');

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
 * optional?: bool, capabilities?: [id], conditions?: [[expression, label]], make(id, x, y, over) -> node }. `make` defaults to typedSlotNode.
 */
export function createKinds(list) {
  const byId = new Map(), bySlot = new Map();
  for (const k of list) { if (byId.has(k.id)) throw new Error(`duplicate step kind "${k.id}"`); byId.set(k.id, k); bySlot.set(k.slotId, k); }
  return {
    list: [...byId.values()], get: (id) => byId.get(id) || null, ofSlot: (slot) => bySlot.get(slot) || null, slots: () => [...bySlot.keys()],
    make(id, kindId, x = 0, y = 0, over = {}) {
      const k = byId.get(kindId); if (!k) throw new Error(`unknown step kind "${kindId}"`);
      return k.make ? k.make(id, x, y, over) : typedSlotNode({ id, category: k.category, slotId: k.slotId, name: over.name || k.label, role: k.id, prompt: k.prompt ? over.prompt ?? '' : undefined, capabilities: k.capabilities || [], explanation: k.tip || k.label, verifier: !!k.verifier, x, y });
    },
  };
}

/** A node id not used yet: "review", "review2", … */
export function freeId(def, kindId) { const ids = new Set(def.nodes.map((n) => n.nodeId)); if (!ids.has(kindId)) return kindId; for (let i = 2; ; i++) if (!ids.has(kindId + i)) return kindId + i; }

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

// ───────────────────────── drafts
/** Steps and wires of a definition. `kinds` names each node's kind from its slot ('unknown' when the host has none). */
export function openDraft(def, kinds) {
  const steps = def.nodes.map((n) => { const k = kinds.ofSlot(n.implementation && n.implementation.slotId); return { id: n.nodeId, kind: k ? k.id : 'unknown', name: (n.config && n.config.name) || n.nodeId, prompt: (n.config && n.config.systemPrompt) || '', x: n.presentation ? n.presentation.x : 0, y: n.presentation ? n.presentation.y : 0 }; });
  const gw = Object.fromEntries((def.gateways || []).map((g) => [g.gatewayId, g]));
  const wires = def.edges.map((e, i) => {
    const g = e.gatewayId && gw[e.gatewayId]; let cond = ''; if (g) { const o = g.outcomes.find((x) => x.targetNodeId === e.toNodeId); cond = o ? o.conditionExpression || '' : ''; }
    return { id: 'w' + (i + 1), from: e.fromNodeId, to: e.toNodeId, label: e.label || '', cond };
  });
  return { def: clone(def), steps, wires, kinds };
}
const cp = (d) => ({ def: d.def, steps: d.steps.map((s) => ({ ...s })), wires: d.wires.map((w) => ({ ...w })), kinds: d.kinds });
const nextWireId = (d) => { const ids = new Set(d.wires.map((w) => w.id)); let i = 1; while (ids.has('w' + i)) i++; return 'w' + i; };

/** Write a draft back to a definition (gateways built from the wires; verification policy and binding slots follow the steps). */
export function toDefinition(draft) {
  const { def, steps, wires, kinds } = draft; const out = clone(def);
  out.nodes = steps.map((s) => {
    const old = def.nodes.find((n) => n.nodeId === s.id); const n = old ? clone(old) : kinds.make(s.id, s.kind, s.x, s.y, { name: s.name, prompt: s.prompt });
    n.presentation = { x: Math.round(s.x), y: Math.round(s.y) }; const k = kinds.get(s.kind);
    if (n.config && !n.config.passthrough) n.config.name = s.name; if (n.config && k && k.prompt) n.config.systemPrompt = s.prompt; return n;
  });
  const byFrom = new Map(); for (const w of wires) { if (!byFrom.has(w.from)) byFrom.set(w.from, []); byFrom.get(w.from).push(w); }
  out.edges = []; out.gateways = []; let k = 1;
  for (const [from, ws] of byFrom) {
    const cond = ws.filter((w) => w.cond), plain = ws.filter((w) => !w.cond);
    if (ws.length > 1 && cond.length && plain.length === 1) {
      const gid = 'g-' + from;
      out.gateways.push({ gatewayId: gid, exhaustive: false, outcomes: cond.map((w, i) => ({ label: w.label || 'then', conditionExpression: w.cond, priority: i + 1, targetNodeId: w.to })), defaultOrTerminalFailurePath: { label: plain[0].label || 'otherwise', conditionExpression: null, priority: null, targetNodeId: plain[0].to } });
      for (const w of ws) out.edges.push({ edgeId: 'e' + k++, fromNodeId: from, toNodeId: w.to, label: w.label || null, gatewayId: gid });
    } else for (const w of ws) out.edges.push({ edgeId: 'e' + k++, fromNodeId: from, toNodeId: w.to, label: w.label || null, gatewayId: null });
  }
  const verifierNode = steps.find((s) => (kinds.get(s.kind) || {}).verifier);
  out.verificationPolicy = verifierNode ? { requireVerificationForSuccess: true, verifiers: [{ verifierId: 'v-hard-checks', appliesToNodeIds: [verifierNode.id], requiredForSuccess: true }] } : { requireVerificationForSuccess: false, verifiers: [] };
  out.terminalStateMapping = { unverifiedSuccessAllowed: !verifierNode, nodeFailureEscalations: steps.filter((s) => (kinds.get(s.kind) || {}).escalates).map((s) => ({ nodeId: s.id, onFailure: 'FAILED_SAFE' })) };
  out.budgets = { ...out.budgets, steps: Math.max(out.budgets.steps || 0, steps.length * 4 + 6) };
  return out;
}

export function addStep(d, kindId, at) {
  const K = d.kinds.get(kindId); if (!K) throw new Error(`unknown step kind "${kindId}"`);
  if (K.single && d.steps.some((s) => s.kind === kindId)) throw new Error(`there can be only one ${K.label} step`);
  const n = cp(d), id = freeId({ nodes: d.steps.map((s) => ({ nodeId: s.id })) }, kindId);
  let x = at ? at.x : 40, y = at ? at.y : 300; while (!at && n.steps.some((s) => Math.abs(s.x - x) < 106 && Math.abs(s.y - y) < 44)) { x += 110; if (x > 760) { x = 40; y += 64; } }
  const proto = d.kinds.make(id, kindId, x, y); n.steps.push({ id, kind: kindId, name: proto.config.name, prompt: proto.config.systemPrompt || '', x, y }); n.added = id; return n;
}
/** Remove a step; the wires through it are closed up (what led in now leads to what it led to). Required and fixed steps stay. */
export function removeStep(d, id) {
  const s = d.steps.find((x) => x.id === id); if (!s) return d; const K = d.kinds.get(s.kind) || {}; if (K.required || K.fixed) throw new Error(`the ${K.label} step stays: every loop needs it`);
  const n = cp(d), ins = n.wires.filter((w) => w.to === id), outs = n.wires.filter((w) => w.from === id && w.to !== id);
  n.wires = n.wires.filter((w) => w.from !== id && w.to !== id);
  for (const a of ins) for (const b of outs.slice(0, 1)) if (a.from !== b.to && !n.wires.some((w) => w.from === a.from && w.to === b.to)) n.wires.push({ id: nextWireId(n), from: a.from, to: b.to, label: a.label, cond: a.cond });
  n.steps = n.steps.filter((x) => x.id !== id); return n;
}
export function moveStep(d, id, x, y) { const n = cp(d); const s = n.steps.find((q) => q.id === id); if (s) { s.x = Math.max(0, Math.round(x / 10) * 10); s.y = Math.max(40, Math.round(y / 10) * 10); } return n; }
export function setStep(d, id, patch) { const n = cp(d); const s = n.steps.find((q) => q.id === id); if (s) for (const k of ['name', 'prompt']) if (patch[k] != null) s[k] = patch[k]; return n; }
/** Wire `from` to `to`. A second way out of a step gets a test: the first wire takes the step's "passes" condition and the new one is the default. */
export function connect(d, from, to) {
  if (from === to) throw new Error('a step cannot lead to itself'); if (!d.steps.some((s) => s.id === from) || !d.steps.some((s) => s.id === to)) throw new Error('no such step');
  if (d.wires.some((w) => w.from === from && w.to === to)) throw new Error('those two steps are already wired');
  const n = cp(d), out = n.wires.filter((w) => w.from === from), w = { id: nextWireId(n), from, to, label: '', cond: '' }; n.wires.push(w);
  if (out.length === 1 && !out[0].cond) { const K = d.kinds.get(d.steps.find((s) => s.id === from).kind); const c = K && K.conditions && K.conditions[0]; if (c) { out[0].cond = c[0]; out[0].label = out[0].label || 'pass'; w.label = 'otherwise'; } }
  n.added = w.id; return n;
}
export function disconnect(d, wireId) { const n = cp(d); n.wires = n.wires.filter((w) => w.id !== wireId); return n; }
export function setWire(d, wireId, patch) { const n = cp(d); const w = n.wires.find((q) => q.id === wireId); if (w) for (const k of ['label', 'cond']) if (patch[k] != null) w[k] = patch[k]; return n; }
/** Lay the steps out in the order a run reaches them. */
export function tidy(d) {
  const n = cp(d), order = [], seen = new Set(), q = [(n.def.startNodeId || 'start')];
  while (q.length) { const id = q.shift(); if (seen.has(id)) continue; seen.add(id); order.push(id); for (const w of n.wires.filter((w) => w.from === id)) q.push(w.to); }
  n.steps.filter((s) => !seen.has(s.id)).forEach((s) => order.push(s.id));
  order.forEach((id, i) => { const s = n.steps.find((x) => x.id === id); if (s) { s.x = 30 + (i % 6) * 136; s.y = 120 + Math.floor(i / 6) * 120; } }); return n;
}

/** Undo and redo over drafts: push each new draft; `undo()` and `redo()` return the draft to show. */
export function createHistory(initial, limit = 100) {
  const past = [], future = []; let cur = initial;
  return { get current() { return cur; }, push(d) { past.push(cur); if (past.length > limit) past.shift(); future.length = 0; cur = d; return cur; }, undo() { if (past.length) { future.push(cur); cur = past.pop(); } return cur; }, redo() { if (future.length) { past.push(cur); cur = future.pop(); } return cur; }, canUndo: () => past.length > 0, canRedo: () => future.length > 0 };
}

// ───────────────────────── validation
/** The engine's validator plus the rules the kinds declare. { ok, errors: [string], warnings: [string] }. */
export function validateLoop(def, kinds, options = {}) {
  const errors = [], warnings = [];
  if (!def || typeof def !== 'object' || !Array.isArray(def.nodes)) return { ok: false, errors: ['this is not a loop definition'], warnings };
  const rep = validateDefinition(def, options);
  for (const f of rep.findings) { if (f.severity === 'ERROR') errors.push(`${f.code}: ${f.message}`); else if (f.severity === 'WARNING') warnings.push(`${f.code}: ${f.message}`); }
  if (kinds) {
    const ks = def.nodes.map((n) => kinds.ofSlot(n.implementation && n.implementation.slotId));
    def.nodes.forEach((n, i) => { if (!ks[i]) errors.push(`step "${n.nodeId}" is not a step this app can run (slot ${n.implementation && n.implementation.slotId})`); });
    for (const K of kinds.list) {
      const c = ks.filter((x) => x && x.id === K.id).length;
      if (K.required && c !== 1) errors.push(c ? `there can be only one ${K.label} step` : `a loop needs a ${K.label} step`); else if (K.single && c > 1) errors.push(`there can be only one ${K.label} step`);
      if (c) for (const need of K.needs || []) if (!ks.some((x) => x && x.id === need)) errors.push(`${K.label} needs a ${(kinds.get(need) || {}).label || need} step in the loop`);
    }
    def.nodes.forEach((n, i) => { const K = ks[i]; if (!K) return; if (K.prompt && !String((n.config && n.config.systemPrompt) || '').trim()) errors.push(`${(n.config && n.config.name) || n.nodeId} needs a prompt`); if (K.nodeId && n.nodeId !== K.nodeId) errors.push(`the ${K.label} step must have the id "${K.nodeId}"`); });
  }
  if (def.nodes.length > (options.maxSteps || 40)) errors.push(`a loop can have at most ${options.maxSteps || 40} steps`);
  return { ok: errors.length === 0, errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

/* bpmn.js: LoopDefinition v2 <-> BPMN 2.0 XML (review findings designer-09, designer-02, parity-01, consumers-01).

   BPMN is the portable picture of a loop: any BPMN tool opens the file, and the loop comes back from it unchanged. In a
   `.floop` package it is `definition.bpmn`, a DERIVED file outside the package digest (floop-container-format.v1).

   WRITE  toBpmn(def) -> XML text
     process            id = loopId (made an NCName if it is not), name = def.name; <loop:definition> carries every top-level
                        field except nodes, edges and gateways, as JSON (those three are written as "@bpmn" placeholders so the
                        field order survives).
     node               one flow element per node, by category: MODEL_INFERENCE task, TYPED_TOOL serviceTask, HUMAN_DECISION
                        userTask, BOUNDED_SUBLOOP callActivity, VERIFIER businessRuleTask, WAIT_EVENT_GATE receiveTask,
                        ARTIFACT_IMPORT_EXPORT sendTask, DETERMINISTIC_TRANSFORMATION scriptTask. <loop:node> holds the node as
                        JSON (multi-line prompts are element text, so line breaks survive). BPMN-DI shapes carry presentation x/y.
     gateway            exclusiveGateway (parallelGateway / inclusiveGateway for gatewayType PARALLEL / INCLUSIVE), fed by a
                        synthetic flow from its source node. Each v2 edge of the gateway is a flow out of it; each outcome sits on
                        the flow to its target with a standard <conditionExpression language="fb-cond-1"> and <loop:outcome>
                        (label, priority, extra fields). The default path is the gateway's standard `default=` flow.
     edge               plain edges are flows node -> node; every edge carries <loop:edge> JSON.
     start / end        a synthetic startEvent flows into startNodeId and each terminal node flows into a synthetic endEvent, so
                        the diagram is ordinary BPMN; both are marked <loop:synthetic/> and dropped on read.
   Every extension element is in the namespace LOOP_V2_NS. Strings go through xml.js escaping (tab, LF and CR in attributes as
   character references), so nothing is flattened.

   READ  fromBpmn(xml, options) -> { definition, notes, format }
     - format 'v2': the process carries <loop:definition>. Nodes, edges and gateways come from the flow elements and their JSON;
       the BPMN structure wins where a BPMN tool can edit it: a flow's target, an outcome's condition text (conditionExpression)
       and which flow is the gateway's default. Shapes moved in a BPMN tool update presentation x/y.
     - format 'legacy': any other BPMN (Fonebrew BpmnArchive files, with node data in <fonebrew:meta> or the read-only legacy
       <aarso:meta> attributes, or files from other tools). It becomes a Fonebrew BpmnGraph and goes through bpmngraph.js, which
       says in `notes` where routing differs from Kotlin's. `default=` on a gateway is honoured.
     The XML reader (xml.js) refuses DOCTYPE and ENTITY declarations; nothing is fetched or resolved.

   Pure and dependency-free; the browser and Node both work. */
import { parseXml, writeXml, elementsOf, firstElement, textOf, attrOf, isNCName, XmlError } from './xml.js';
import { mapBpmnGraph, BPMN_ELEMENT_KINDS } from './bpmngraph.js';
import { ENGINE_VERSION } from './version.js';

export const BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL';
export const BPMNDI_NS = 'http://www.omg.org/spec/BPMN/20100524/DI';
export const DC_NS = 'http://www.omg.org/spec/DD/20100524/DC';
export const DI_NS = 'http://www.omg.org/spec/DD/20100524/DI';
export const XSI_NS = 'http://www.w3.org/2001/XMLSchema-instance';
/** The v2 extension namespace this module writes. */
export const LOOP_V2_NS = 'https://fonebrew.dev/bpmn/loop-definition-v2';
/** Fonebrew BpmnArchive's node-data namespace (read). */
export const FONEBREW_BPMN_NS = 'https://fonebrew.dev/bpmn';
/** The pre-rename namespace: read, never written (Fonebrew CLAUDE.md "legacy reads"). */
export const LEGACY_AARSO_BPMN_NS = 'https://aarso.dev/bpmn';

const PLACEHOLDER = '@bpmn';
const ELEMENT_BY_CATEGORY = {
  MODEL_INFERENCE: 'task', TYPED_TOOL: 'serviceTask', HUMAN_DECISION: 'userTask', BOUNDED_SUBLOOP: 'callActivity', VERIFIER: 'businessRuleTask',
  WAIT_EVENT_GATE: 'receiveTask', ARTIFACT_IMPORT_EXPORT: 'sendTask', DETERMINISTIC_TRANSFORMATION: 'scriptTask',
};
const GATEWAY_ELEMENT = { EXCLUSIVE: 'exclusiveGateway', PARALLEL: 'parallelGateway', INCLUSIVE: 'inclusiveGateway' };
const TASK_ELEMENTS = new Set(Object.keys(BPMN_ELEMENT_KINDS).filter((k) => !/Gateway$|Event$/.test(k)));
const GATEWAY_ELEMENTS = new Set(['exclusiveGateway', 'parallelGateway', 'inclusiveGateway', 'complexGateway', 'eventBasedGateway']);

export class BpmnError extends Error {
  constructor(code, message) { super(message); this.name = 'BpmnError'; this.code = code; }
}

const json = (v) => JSON.stringify(v);
const withPlaceholders = (obj, keys) => {
  const out = {};
  for (const k of Object.keys(obj)) out[k] = keys.includes(k) ? PLACEHOLDER : obj[k];
  return out;
};

/** Allocates document-unique XML ids: the v2 id itself when it is an NCName and still free, else a sanitized form. */
function idAllocator() {
  const used = new Set();
  return (wanted, prefix) => {
    let base = isNCName(wanted) ? wanted : `${prefix}_${String(wanted).replace(/[^A-Za-z0-9_.-]/g, '_')}`;
    if (!isNCName(base)) base = `${prefix}_${base}`;
    let id = base, k = 2;
    while (used.has(id)) id = `${base}_${k++}`;
    used.add(id);
    return id;
  };
}

const ext = (...children) => ({ name: 'bpmn:extensionElements', children });
const loopEl = (local, value, attrs = []) => ({ name: `loop:${local}`, attrs, children: value == null ? [] : [value] });

/** BPMN 2.0 XML for a LoopDefinition v2. Throws BpmnError on a definition that is not an object with node and edge arrays,
 *  and XmlError XML-CHAR when a string holds a character XML 1.0 cannot carry (JSON payloads escape them; condition text cannot). */
export function toBpmn(def) {
  if (!def || typeof def !== 'object' || !Array.isArray(def.nodes)) throw new BpmnError('BPMN-NOT-A-LOOP', 'toBpmn needs a LoopDefinition v2');
  const nodes = def.nodes, edges = Array.isArray(def.edges) ? def.edges : [], gateways = Array.isArray(def.gateways) ? def.gateways : [];
  const xid = idAllocator();
  const processId = xid(String(def.loopId || 'loop'), 'loop');
  const nodeX = new Map(), gwX = new Map();
  const startX = xid('loop_start', 'loop');
  for (const n of nodes) nodeX.set(n.nodeId, xid(String(n.nodeId), 'node'));
  for (const g of gateways) gwX.set(g.gatewayId, xid(String(g.gatewayId), 'gateway'));

  const flows = []; // { id, source, target, name, children, edgeJson?, synthetic? }
  const incoming = new Map(), outgoing = new Map();
  const link = (f) => {
    flows.push(f);
    if (!outgoing.has(f.source)) outgoing.set(f.source, []); outgoing.get(f.source).push(f.id);
    if (!incoming.has(f.target)) incoming.set(f.target, []); incoming.get(f.target).push(f.id);
    return f;
  };
  const target = (nodeId) => nodeX.get(nodeId) ?? null;

  // start
  if (nodeX.has(def.startNodeId)) link({ id: xid('loop_start_flow', 'flow'), source: startX, target: nodeX.get(def.startNodeId), synthetic: true });
  // edges, in definition order
  const gwFlows = new Map(); // gatewayId -> [flow]
  const gwSources = new Map(); // gatewayId -> Set(nodeId)
  for (const e of edges) {
    const gw = e.gatewayId != null && gwX.has(e.gatewayId) ? e.gatewayId : null;
    const to = target(e.toNodeId);
    const f = { id: xid(String(e.edgeId), 'flow'), source: gw ? gwX.get(gw) : target(e.fromNodeId), target: to, name: e.label ?? null, edgeJson: e, children: [] };
    if (f.source == null || f.target == null) {
      // an edge to or from a node that does not exist cannot be drawn; it still travels in <loop:definition> (see below)
      continue;
    }
    link(f);
    if (gw) {
      if (!gwFlows.has(gw)) gwFlows.set(gw, []); gwFlows.get(gw).push(f);
      if (!gwSources.has(gw)) gwSources.set(gw, new Set()); gwSources.get(gw).add(e.fromNodeId);
    }
  }
  const undrawn = edges.filter((e) => !flows.some((f) => f.edgeJson === e));
  // gateway inputs and outcomes
  const gwDefaultFlow = new Map();
  const undrawnOutcomes = [];
  for (const g of gateways) {
    const gx = gwX.get(g.gatewayId);
    for (const src of gwSources.get(g.gatewayId) || []) if (nodeX.has(src)) link({ id: xid(`${g.gatewayId}_in`, 'flow'), source: nodeX.get(src), target: gx, synthetic: true, children: [] });
    const pool = [...(gwFlows.get(g.gatewayId) || [])];
    const used = new Set();
    const place = (o, index, isDefault) => {
      let f = pool.find((x) => !used.has(x) && x.edgeJson.toNodeId === o.targetNodeId && x.edgeJson.label === o.label) || pool.find((x) => !used.has(x) && x.edgeJson.toNodeId === o.targetNodeId);
      if (!f) {
        // an outcome with no edge of its own (the runner synthesizes one) is drawn as an outcome-only flow; one whose target is
        // not a node cannot be drawn at all and travels whole in <loop:undrawnOutcomes>
        if (!nodeX.has(o.targetNodeId)) { undrawnOutcomes.push({ gatewayId: g.gatewayId, index, outcome: o }); return; }
        f = link({ id: xid(`${g.gatewayId}_${o.label}`, 'flow'), source: gx, target: nodeX.get(o.targetNodeId), name: o.label, children: [] });
      }
      used.add(f);
      const outcomeJson = withPlaceholders(o, ['conditionExpression', 'targetNodeId']);
      if (o.conditionExpression != null) {
        const text = String(o.conditionExpression);
        f.children.push({ name: 'bpmn:conditionExpression', attrs: [['xsi:type', 'bpmn:tFormalExpression'], ['language', def.conditionLanguage || 'fb-cond-1']], children: text === '' ? [] : [text] });
      }
      f.outcome = { json: outcomeJson, index, isDefault };
      if (f.name == null) f.name = o.label;
      if (isDefault) gwDefaultFlow.set(g.gatewayId, f.id);
    };
    (g.outcomes || []).forEach((o, i) => place(o, i, false));
    if (g.defaultOrTerminalFailurePath) place(g.defaultOrTerminalFailurePath, null, true);
  }
  // terminals
  const ends = [];
  (Array.isArray(def.terminalNodeIds) ? def.terminalNodeIds : []).forEach((t) => {
    if (!nodeX.has(t)) return;
    const ex = xid(`loop_end_${t}`, 'end');
    ends.push(ex);
    link({ id: xid(`loop_end_flow_${t}`, 'flow'), source: nodeX.get(t), target: ex, synthetic: true, children: [] });
  });

  // ---- definition JSON (top-level fields; gateways and edges that cannot be drawn travel here whole)
  const top = withPlaceholders(def, ['nodes', 'edges', 'gateways']);
  const definitionEl = loopEl('definition', json(top), [['format', 'loop-definition-v2']]);
  const extras = [];
  if (undrawn.length) extras.push(loopEl('undrawnEdges', json(undrawn)));
  if (undrawnOutcomes.length) extras.push(loopEl('undrawnOutcomes', json(undrawnOutcomes)));

  const refs = (x) => [...(incoming.get(x) || []).map((id) => ({ name: 'bpmn:incoming', children: [id] })), ...(outgoing.get(x) || []).map((id) => ({ name: 'bpmn:outgoing', children: [id] }))];
  const nameOf = (n) => (n.config && typeof n.config.name === 'string' && n.config.name) || n.explanation || null;
  const processKids = [ext(definitionEl, ...extras)];
  processKids.push({ name: 'bpmn:startEvent', attrs: [['id', startX], ['name', 'Start']], children: [ext(loopEl('synthetic', null)), ...refs(startX)] });
  for (const n of nodes) {
    const el = ELEMENT_BY_CATEGORY[n.category] || 'task';
    processKids.push({ name: `bpmn:${el}`, attrs: [['id', nodeX.get(n.nodeId)], ['name', nameOf(n)]], children: [ext(loopEl('node', json(n))), ...refs(nodeX.get(n.nodeId))] });
  }
  for (const g of gateways) {
    const el = GATEWAY_ELEMENT[g.gatewayType || 'EXCLUSIVE'] || 'exclusiveGateway';
    const gx = gwX.get(g.gatewayId);
    processKids.push({
      name: `bpmn:${el}`, attrs: [['id', gx], ['name', g.label ?? null], ['gatewayDirection', 'Diverging'], ['default', gwDefaultFlow.get(g.gatewayId) ?? null]],
      children: [ext(loopEl('gateway', json(withPlaceholders(g, ['outcomes', 'defaultOrTerminalFailurePath'])))), ...refs(gx)],
    });
  }
  for (const ex of ends) processKids.push({ name: 'bpmn:endEvent', attrs: [['id', ex], ['name', 'End']], children: [ext(loopEl('synthetic', null)), ...refs(ex)] });
  for (const f of flows) {
    const meta = [];
    if (f.synthetic) meta.push(loopEl('synthetic', null));
    if (f.edgeJson) meta.push(loopEl('edge', json(f.edgeJson)));
    if (f.outcome) meta.push(loopEl('outcome', json(f.outcome.json), [['index', f.outcome.index == null ? null : String(f.outcome.index)], ['role', f.outcome.isDefault ? 'default' : null]]));
    processKids.push({ name: 'bpmn:sequenceFlow', attrs: [['id', f.id], ['name', f.name ?? null], ['sourceRef', f.source], ['targetRef', f.target]], children: [ext(...meta), ...(f.children || [])] });
  }

  // ---- BPMN-DI: shapes for nodes (from presentation x/y, else a simple column layout), gateways and events; edges by reference
  const shapes = [];
  const pos = (n, i) => {
    const p = n.presentation || {};
    return { x: typeof p.x === 'number' && Number.isFinite(p.x) ? p.x : 160 + 180 * i, y: typeof p.y === 'number' && Number.isFinite(p.y) ? p.y : 80 };
  };
  const shape = (ref, x, y, w, h) => ({ name: 'bpmndi:BPMNShape', attrs: [['id', `${ref}_di`], ['bpmnElement', ref]], children: [{ name: 'dc:Bounds', attrs: [['x', String(x)], ['y', String(y)], ['width', String(w)], ['height', String(h)]] }] });
  shapes.push(shape(startX, 40, 98, 36, 36));
  nodes.forEach((n, i) => { const p = pos(n, i); shapes.push(shape(nodeX.get(n.nodeId), p.x, p.y, 130, 64)); });
  gateways.forEach((g, i) => shapes.push(shape(gwX.get(g.gatewayId), 160 + 180 * i, 240, 50, 50)));
  ends.forEach((ex, i) => shapes.push(shape(ex, 160 + 180 * (nodes.length + i), 98, 36, 36)));
  for (const f of flows) shapes.push({ name: 'bpmndi:BPMNEdge', attrs: [['id', `${f.id}_di`], ['bpmnElement', f.id]] });

  const root = {
    name: 'bpmn:definitions',
    attrs: [['xmlns:bpmn', BPMN_NS], ['xmlns:bpmndi', BPMNDI_NS], ['xmlns:dc', DC_NS], ['xmlns:di', DI_NS], ['xmlns:xsi', XSI_NS], ['xmlns:loop', LOOP_V2_NS],
      ['id', `defs_${processId}`], ['targetNamespace', 'https://fonebrew.dev/loops'], ['exporter', 'asoc-loop-engine'], ['exporterVersion', ENGINE_VERSION]],
    children: [
      { name: 'bpmn:process', attrs: [['id', processId], ['name', def.name ?? null], ['isExecutable', 'false']], children: processKids },
      { name: 'bpmndi:BPMNDiagram', attrs: [['id', `${processId}_diagram`]], children: [{ name: 'bpmndi:BPMNPlane', attrs: [['id', `${processId}_plane`], ['bpmnElement', processId]], children: shapes }] },
    ],
  };
  return writeXml(root);
}

// ───────────────────────── read

const loopChild = (el, local) => { const ee = firstElement(el, BPMN_NS, 'extensionElements'); return ee ? firstElement(ee, LOOP_V2_NS, local) : null; };
function readJson(el, what) {
  try { return JSON.parse(textOf(el)); } catch (e) { throw new BpmnError('BPMN-EXTENSION-JSON', `<loop:${what}> is not JSON: ${e.message}`); }
}

function boundsById(defs) {
  const out = new Map();
  for (const d of elementsOf(defs, BPMNDI_NS, 'BPMNDiagram')) for (const p of elementsOf(d, BPMNDI_NS, 'BPMNPlane')) for (const s of elementsOf(p, BPMNDI_NS, 'BPMNShape')) {
    const b = firstElement(s, DC_NS, 'Bounds');
    if (!b) continue;
    const num = (k, d) => { const v = Number(attrOf(b, k)); return Number.isFinite(v) ? v : d; };
    out.set(attrOf(s, 'bpmnElement'), { x: num('x', 0), y: num('y', 0), width: num('width', 130), height: num('height', 64) });
  }
  return out;
}

/**
 * Read BPMN 2.0 XML. Returns { definition, notes, format: 'v2' | 'legacy' }.
 * options: { maxBytes, maxDepth } for the XML reader; the rest is passed to mapBpmnGraph for legacy files (objective, loopId, ...).
 * Throws XmlError (malformed, DOCTYPE, ENTITY, ...) or BpmnError (no process, broken extension JSON).
 */
export function fromBpmn(xml, options = {}) {
  const { root } = parseXml(xml, { ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}), ...(options.maxDepth ? { maxDepth: options.maxDepth } : {}) });
  if (root.ns !== BPMN_NS || root.local !== 'definitions') throw new BpmnError('BPMN-NOT-BPMN', 'not a BPMN 2.0 document (root must be bpmn:definitions)');
  const process = firstElement(root, BPMN_NS, 'process');
  if (!process) throw new BpmnError('BPMN-NO-PROCESS', 'the BPMN document has no process');
  const bounds = boundsById(root);
  const defEl = loopChild(process, 'definition');
  return defEl ? readV2(process, defEl, bounds) : readLegacy(process, bounds, options);
}

function readV2(process, defEl, bounds) {
  const notes = [];
  const top = readJson(defEl, 'definition');
  const kids = elementsOf(process, BPMN_NS);
  const flowEls = kids.filter((k) => k.local === 'sequenceFlow');
  const xmlToNode = new Map(), xmlToGateway = new Map();
  const nodes = [], gateways = [];
  for (const el of kids) {
    if (el.local === 'sequenceFlow' || el.local === 'extensionElements') continue;
    if (loopChild(el, 'synthetic')) continue;
    const id = attrOf(el, 'id');
    if (GATEWAY_ELEMENTS.has(el.local)) {
      const gj = loopChild(el, 'gateway');
      const g = gj ? readJson(gj, 'gateway') : { gatewayId: id, exhaustive: false };
      if (!gj) notes.push({ class: 'bpmn-gateway-added', objectId: id, message: `Gateway '${id}' has no loop data (added in another tool); it is read as a non-exhaustive exclusive gateway.` });
      xmlToGateway.set(id, { g, el });
      gateways.push(g);
      continue;
    }
    const nj = loopChild(el, 'node');
    if (!nj) {
      notes.push({ class: 'bpmn-element-ignored', objectId: id, message: `<${el.name}> '${id}' has no loop data (added in another tool) and is not part of the loop.` });
      continue;
    }
    const n = readJson(nj, 'node');
    const b = bounds.get(id);
    if (b && n.presentation && typeof n.presentation.x === 'number' && typeof n.presentation.y === 'number' && (n.presentation.x !== b.x || n.presentation.y !== b.y)) n.presentation = { ...n.presentation, x: b.x, y: b.y };
    xmlToNode.set(id, n.nodeId);
    nodes.push(n);
  }
  const edges = [];
  const outcomesByGw = new Map();
  for (const f of flowEls) {
    if (loopChild(f, 'synthetic')) continue;
    const id = attrOf(f, 'id'), src = attrOf(f, 'sourceRef'), tgt = attrOf(f, 'targetRef');
    const ej = loopChild(f, 'edge');
    const gw = xmlToGateway.get(src);
    const toNodeId = xmlToNode.has(tgt) ? xmlToNode.get(tgt) : null;
    if (ej) {
      const e = readJson(ej, 'edge');
      if (toNodeId != null && toNodeId !== e.toNodeId) e.toNodeId = toNodeId;
      if (gw && e.gatewayId !== gw.g.gatewayId) e.gatewayId = gw.g.gatewayId;
      if (!gw && xmlToNode.has(src) && xmlToNode.get(src) !== e.fromNodeId) e.fromNodeId = xmlToNode.get(src);
      edges.push(e);
    } else if (!loopChild(f, 'outcome')) {
      notes.push({ class: 'bpmn-flow-ignored', objectId: id, message: `Sequence flow '${id}' has no loop data (added in another tool) and is not part of the loop.` });
    }
    if (gw) {
      const oj = loopChild(f, 'outcome');
      const ce = firstElement(f, BPMN_NS, 'conditionExpression');
      const isDefault = attrOf(gw.el, 'default') === id || (attrOf(gw.el, 'default') == null && oj && attrOf(oj, 'role') === 'default');
      let o;
      if (oj) {
        o = readJson(oj, 'outcome');
      } else if (isDefault || ce) {
        o = { label: attrOf(f, 'name') || (isDefault ? 'default' : id), conditionExpression: null, priority: null, targetNodeId: PLACEHOLDER };
      } else continue;
      if ('conditionExpression' in o || ce) o.conditionExpression = ce ? textOf(ce) : null;
      if (isDefault && o.conditionExpression != null) {
        notes.push({ class: 'bpmn-default-condition-dropped', objectId: id, message: `Flow '${id}' is the gateway's default; its condition '${o.conditionExpression}' is not evaluated (a default path is unconditional).` });
        o.conditionExpression = null;
      }
      if (toNodeId != null) o.targetNodeId = toNodeId;
      const index = oj && attrOf(oj, 'index') != null ? Number(attrOf(oj, 'index')) : Number.MAX_SAFE_INTEGER;
      if (!outcomesByGw.has(gw.g.gatewayId)) outcomesByGw.set(gw.g.gatewayId, []);
      outcomesByGw.get(gw.g.gatewayId).push({ o, index, isDefault, order: outcomesByGw.get(gw.g.gatewayId).length });
    }
  }
  const undrawnO = loopChild(process, 'undrawnOutcomes');
  if (undrawnO) for (const u of readJson(undrawnO, 'undrawnOutcomes')) {
    if (!outcomesByGw.has(u.gatewayId)) outcomesByGw.set(u.gatewayId, []);
    outcomesByGw.get(u.gatewayId).push({ o: u.outcome, index: u.index == null ? Number.MAX_SAFE_INTEGER : u.index, isDefault: u.index == null, order: Number.MAX_SAFE_INTEGER });
  }
  for (const g of gateways) {
    const list = outcomesByGw.get(g.gatewayId) || [];
    const defaults = list.filter((x) => x.isDefault);
    const outs = list.filter((x) => !x.isDefault).sort((a, b) => (a.index - b.index) || (a.order - b.order)).map((x) => x.o);
    if ('outcomes' in g || outs.length) g.outcomes = outs;
    if ('defaultOrTerminalFailurePath' in g || defaults.length) g.defaultOrTerminalFailurePath = defaults.length ? defaults[0].o : null;
  }
  const undrawn = loopChild(process, 'undrawnEdges');
  if (undrawn) edges.push(...readJson(undrawn, 'undrawnEdges'));
  const out = {};
  for (const k of Object.keys(top)) out[k] = top[k] === PLACEHOLDER ? (k === 'nodes' ? nodes : k === 'edges' ? edges : k === 'gateways' ? gateways : top[k]) : top[k];
  for (const [k, v] of [['nodes', nodes], ['edges', edges], ['gateways', gateways]]) if (!(k in out) && v.length) out[k] = v;
  return { definition: out, notes, format: 'v2' };
}

function readLegacy(process, bounds, options) {
  const nodes = [], edges = [], defaultEdgeIds = [];
  for (const c of elementsOf(process, BPMN_NS)) {
    if (c.local === 'sequenceFlow') {
      const ce = firstElement(c, BPMN_NS, 'conditionExpression');
      const cond = ce ? textOf(ce).trim() : '';
      edges.push({ id: attrOf(c, 'id'), sourceId: attrOf(c, 'sourceRef'), targetId: attrOf(c, 'targetRef'), name: attrOf(c, 'name') || null, condition: cond || null });
      continue;
    }
    const kind = BPMN_ELEMENT_KINDS[c.local];
    if (!kind) continue;
    const ext = {};
    const ee = firstElement(c, BPMN_NS, 'extensionElements');
    const meta = ee && (firstElement(ee, FONEBREW_BPMN_NS, 'meta') || firstElement(ee, LEGACY_AARSO_BPMN_NS, 'meta'));
    if (meta) for (const a of meta.attrs) { if (a.name === 'xmlns' || a.prefix === 'xmlns') continue; ext[a.local] = a.value; }
    const id = attrOf(c, 'id');
    const b = bounds.get(id) || { x: 0, y: 0, width: 130, height: 64 };
    nodes.push({ id, kind, name: attrOf(c, 'name') || '', x: b.x, y: b.y, width: b.width, height: b.height, ext });
    if (GATEWAY_ELEMENTS.has(c.local) && attrOf(c, 'default')) defaultEdgeIds.push(attrOf(c, 'default'));
  }
  for (const c of elementsOf(process, BPMN_NS)) if (GATEWAY_ELEMENTS.has(c.local) && !BPMN_ELEMENT_KINDS[c.local]) throw new BpmnError('BPMN-UNSUPPORTED', `<${c.name}> '${attrOf(c, 'id')}' is not a gateway kind a loop can run`);
  const graph = { id: attrOf(process, 'id'), name: attrOf(process, 'name') || '', nodes, edges };
  const { definition, notes } = mapBpmnGraph(graph, { ...options, defaultEdgeIds: [...defaultEdgeIds, ...(options.defaultEdgeIds || [])] });
  return { definition, notes, format: 'legacy', graph };
}

export { XmlError };

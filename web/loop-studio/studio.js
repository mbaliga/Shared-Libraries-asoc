/* loop-studio — a minimal browser editor for LoopDefinition v2 that runs on ../loop-engine.
   One module. It has no editing operations of its own: every edit is a typed operation of the designer core
   (../loop-engine/designer.js: addStep, removeStep, connect, disconnect, setWire, setGateway, setNodeField, setMeta, setBudget, ...),
   with the designer's undo history, refusals and `needsCondition` rule, so a loop edited here means what it means in Forge and every
   other app on the designer, including the structure operations (setStart, setEnd, setCategory, setOnFailure, retarget, renameStep).
   Import and export go through the library's one door (../loop-engine/library.js importAny and exportAny, both async): `.floop.json`
   packages, BPMN 2.0 XML and loop files, with the size cap, the content-safety scan and rule validation; a bundle yields its loops.

     import { mountStudio } from './studio.js';
     const studio = mountStudio(document.getElementById('app'), { definition, executors, onChange(def) {} });
     studio.getDefinition(); studio.setDefinition(def); studio.validate(); studio.run(); studio.destroy();

   `createStudioModel` is the same editor without a DOM (the node tests drive it; mountStudio draws it).

   Per LOOP_WEB_STUDIO_SPEC §7 the browser never holds credentials or originates real execution: the Run panel runs the
   engine against MOCK executors (scripted outputs, a human prompt for human-decision nodes). Hosts may pass their own
   `executors` — that is the host's decision, not the studio's. */

import { LoopRunDriver, replayRun, checkCondition, RUN_STATES, TERMINAL, effectiveLimits, budgetCostOf } from '../loop-engine/index.js';
import { openDraft, toDefinition, createKinds, typedSlotNode, createHistory, DESIGNER_OPS, applyProposal, validateLoop } from '../loop-engine/designer.js';
import { importAny, exportAny, EXPORT_FORMATS } from '../loop-engine/library.js';

/* ================================================================== the studio's step kinds and model (no DOM) */

/** The eight node categories, as designer step kinds: [category, glyph, label, kind id]. */
export const CATEGORIES = [
  ['DETERMINISTIC_TRANSFORMATION', 'DT', 'Transform', 'transform'], ['MODEL_INFERENCE', 'AI', 'Model', 'model'], ['TYPED_TOOL', 'TL', 'Tool', 'tool'], ['HUMAN_DECISION', 'HD', 'Human', 'human'],
  ['BOUNDED_SUBLOOP', 'SL', 'Subloop', 'subloop'], ['VERIFIER', 'VF', 'Verifier', 'verifier'], ['ARTIFACT_IMPORT_EXPORT', 'IO', 'Artifact', 'artifact'], ['WAIT_EVENT_GATE', 'WG', 'Wait', 'wait'],
];
const clone = (x) => JSON.parse(JSON.stringify(x));
export const glyphOf = (cat) => (CATEGORIES.find((c) => c[0] === cat) || [, '??'])[1];
/** The embedded definition path a new subloop step points at, and its depth limit. */
export const SUBLOOP_DEFAULTS = Object.freeze({ ref: 'subloops/sub.definition.json', maxRecursionDepth: 2 });

function subloopNode(id, x, y, over = {}) {
  const n = typedSlotNode({ id, category: 'BOUNDED_SUBLOOP', slotId: null, name: over.name || 'Subloop', explanation: 'Runs a bounded subloop.', x, y });
  n.implementation = { kind: 'EMBEDDED_SUBLOOP', subloopDefinitionRef: SUBLOOP_DEFAULTS.ref }; n.maxRecursionDepth = SUBLOOP_DEFAULTS.maxRecursionDepth;
  return n;
}

/** A wait step carries a timeout: the schema requires a number for WAIT_EVENT_GATE. */
const waitNode = (id, x, y, over = {}) => { const n = typedSlotNode({ id, category: 'WAIT_EVENT_GATE', slotId: 'studio.wait', name: over.name || 'Wait', role: 'wait', explanation: 'Waits for an event.', x, y }); n.timeoutPolicy = { timeoutSeconds: 60, onTimeout: 'FAIL_SAFE' }; return n; };

/** The studio's step kinds: one per category. A typed-slot kind runs under the slot `studio.<kind>`; the run panel's mock executors are
 *  keyed by category, so a loop from another app (other slots) runs here too. The subloop kind is the designer's EMBEDDED_SUBLOOP. A
 *  verifier step is a required verifier (the designer adds its `v-hard-checks` entry to the verification policy, and removes it with the step). */
export const STUDIO_KINDS = createKinds(CATEGORIES.map(([category, , label, id]) => (category === 'BOUNDED_SUBLOOP'
  ? { id, category, label, implementation: 'EMBEDDED_SUBLOOP', tip: 'A bounded subloop.', make: subloopNode }
  : { id, category, label, slotId: `studio.${id}`, tip: `${category.toLowerCase().replace(/_/g, ' ')} step.`, ...(category === 'VERIFIER' ? { verifier: true } : {}), ...(category === 'WAIT_EVENT_GATE' ? { make: waitNode } : {}) })));

/** A new loop: a passthrough start wired to a passthrough end. */
export function newDefinition(loopId = 'loop.new') {
  const marker = (id, name, x) => typedSlotNode({ id, category: 'DETERMINISTIC_TRANSFORMATION', slotId: 'studio.transform', name, explanation: `${name} marker.`, passthrough: true, x, y: 160 });
  return {
    loopId, semanticVersion: '0.1.0', objective: 'Describe what this loop is for.', documentationRef: null,
    inputSchema: { location: 'INLINE', inlineSchema: { type: 'object', properties: {} } }, outputSchema: { location: 'INLINE', inlineSchema: { type: 'string' } },
    startNodeId: 'start', terminalNodeIds: ['end'], nodes: [marker('start', 'Start', 60), marker('end', 'End', 560)],
    edges: [{ edgeId: 'e1', fromNodeId: 'start', toNodeId: 'end', label: null, gatewayId: null }], gateways: [],
    budgets: { steps: 12, wallClockSeconds: 300, tokens: 50000, cost: { amount: 1, currency: 'USD' }, toolCalls: 10 },
    bindingSlots: [], requiredCapabilities: [], executionTargetConstraints: { permittedTargetTypes: ['LOCAL_ANDROID'], preferredTargetTypes: ['LOCAL_ANDROID'], requiresAlwaysOnLocal: false },
    distributionConstraints: {}, minEngineVersion: '1.0.0', maxEngineVersion: null,
    verificationPolicy: { requireVerificationForSuccess: false, verifiers: [] }, terminalStateMapping: { unverifiedSuccessAllowed: true, nodeFailureEscalations: [] },
    provenance: { sourceLocation: 'loop-studio', projectRevision: 'n/a', initiatingPrincipal: 'user:local' }, licenseRef: { spdxId: 'NOASSERTION' },
  };
}

/** Import findings: one { code, severity, message, objectId, stage, loop } per reason a loop (or the whole file) was not taken. */
export function importFindings(rejected = []) {
  const out = [];
  for (const r of rejected) {
    const errs = (r.findings || []).filter((f) => f.severity === 'ERROR');
    if (errs.length) for (const f of errs) out.push({ code: f.code, severity: 'ERROR', message: f.message, objectId: f.objectId ?? null, objectType: f.objectType ?? null, stage: r.stage, loop: r.name });
    else for (const m of r.errors || []) out.push({ code: r.code || r.stage, severity: 'ERROR', message: m, objectId: null, objectType: null, stage: r.stage, loop: r.name });
  }
  return out;
}

/** What the studio says when a file holds no loops. */
export const EMPTY_IMPORT_NOTICE = 'nothing to import: this file holds no loops';

/** Read any loop file through the library's one door, `importAny` (async): a `.floop.json` package, BPMN 2.0 XML (`.bpmn`), a legacy
 *  Fonebrew BpmnGraph, or a loop file (a bare definition, an `asoc.loops` bundle or an array), then the import stages 1-5. Nothing is
 *  installed: the studio edits a copy. opts: { name (the file name, which helps routing), profile, limits, licenses }. Returns
 *  importAny's { loops, rejected, alreadyInstalled, format, notes, package } plus `findings` (the studio's rejection findings) and
 *  `packageFindings` (importAny's package and scan findings). */
export async function importStudioText(text, opts = {}) {
  const r = await importAny(text, opts.name || '', { profile: opts.profile ?? null, limits: opts.limits ?? null, licenses: opts.licenses ?? null });
  // a file that holds no loops at all (an empty `asoc.loops` bundle, an empty array) imports nothing: say so instead of nothing
  const empty = !r.loops.length && !(r.rejected || []).length && !(r.alreadyInstalled || []).length;
  return { ...r, packageFindings: r.findings || [], findings: importFindings(r.rejected), ...(empty ? { empty: true, notice: EMPTY_IMPORT_NOTICE } : {}) };
}
/** One loop (or several, as an `asoc.loops` bundle) out through the library's `exportAny` (async): { format, fileName, mediaType, text }.
 *  opts.format: 'loop-file' (default), 'floop-json' or 'bpmn' (EXPORT_FORMATS); the other options go to exportAny. */
export async function exportStudioFile(defs, opts = {}) { const { format = 'loop-file', ...rest } = opts; return exportAny(Array.isArray(defs) ? defs : [defs], format, rest); }
/** The text of exportStudioFile (async). */
export async function exportStudioText(defs, opts = {}) { return (await exportStudioFile(defs, opts)).text; }

/** FailureTerminalState (loop-definition.v2): what a step's failure may end the run as. */
export const FAILURE_STATES = Object.freeze(['FAILED_SAFE', 'FAILED_SIDE_EFFECTS_POSSIBLE', 'TARGET_STATE_UNKNOWN', 'STOPPED_POLICY', 'STOPPED_BUDGET', 'CANCELLED']);
/** A cost cap in minor units (owner decision D2): the cap the engine enforces (budgetCostOf), so when `amountMinor` and the
 *  legacy `amount` disagree the field shows the stricter (smaller) one; null when there is none or it cannot be read. */
export function costMinorOf(cost) {
  if (!cost || typeof cost !== 'object') return null;
  const m = budgetCostOf({ budgets: { cost } });
  return m ? m.amountMinor : null;
}

/** Node ids whose id, name, category or explanation contains `query` (case-insensitive). */
export function searchSteps(def, query) {
  const q = String(query || '').trim().toLowerCase(); if (!q) return [];
  return (def.nodes || []).filter((n) => [n.nodeId, n.config?.name, n.category, n.explanation].some((v) => v != null && String(v).toLowerCase().includes(q))).map((n) => n.nodeId);
}

/**
 * The editor without a DOM: a designer draft, its undo history and the import/export pipeline. `apply(op, ...args)` runs one designer
 * operation (DESIGNER_OPS) and returns { ok, changed, added?, draft } or { ok: false, refused: { code, message } } or, for a second
 * untested way out, { ok: false, needsCondition: true, pending: { from, to }, message } (nothing changes; ask for a test).
 */
export function createStudioModel({ definition, kinds = STUDIO_KINDS, limit = 100 } = {}) {
  let d0 = openDraft(definition ? clone(definition) : newDefinition(), kinds);
  if (d0.def.nodes.some((n) => !n.presentation)) d0 = DESIGNER_OPS.tidy(d0); // presentation only: never the semantic digest
  const history = createHistory(d0, limit);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const push = (next) => { const cur = history.current; if (next === cur || same(next.def, cur.def)) return false; history.push(next); return true; };
  const m = {
    kinds,
    get draft() { return history.current; },
    get def() { return history.current.def; },
    definition: () => toDefinition(history.current),
    apply(op, ...args) {
      const fn = DESIGNER_OPS[op]; if (!fn) return { ok: false, refused: { code: 'unknownOp', message: `"${op}" is not a designer operation` } };
      let r; try { r = fn(history.current, ...args); } catch (e) { return { ok: false, refused: { code: e.code || 'error', message: e.message } }; }
      if (r && r.needsCondition) return { ok: false, needsCondition: true, pending: r.pending, message: r.message };
      const added = r.added ?? null; const changed = push(r);
      return { ok: true, changed, added, draft: history.current };
    },
    /** Several operations as one undo entry (FB-RAT-PHN-006); { ok, diff } or { ok: false, refused }. */
    proposal(ops, label) { const r = applyProposal(history.current, ops, { label }); if (r.ok) push(r.draft); return r; },
    /** Open another definition as one undoable step. */
    open(def) { let n = openDraft(clone(def), kinds); if (n.def.nodes.some((x) => !x.presentation)) n = DESIGNER_OPS.tidy(n); push(n); return history.current; },
    undo: () => history.undo(), redo: () => history.redo(), canUndo: () => history.canUndo(), canRedo: () => history.canRedo(),
    /** Engine rules plus the designer's own (structured findings, `.errors`/`.warnings` string views). Foreign slots are not flagged:
     *  the studio runs any category on its mock executors. */
    validate: () => validateLoop(history.current.def, null),
    /** Import any loop file (async, importAny); the first loop that passes opens (undoable). Returns importStudioText's result. */
    async importText(text, opts) { const r = await importStudioText(text, opts); if (r.loops.length) m.open(r.loops[0]); return r; },
    /** The loop out through exportAny (async): opts.format 'loop-file' (default) | 'floop-json' | 'bpmn'. */
    exportFile: (opts) => exportStudioFile([history.current.def], opts),
    exportText: (opts) => exportStudioText([history.current.def], opts),
    search: (q) => searchSteps(history.current.def, q),
    wireOfEdge: (edgeId) => (history.current.wires.find((w) => w.edgeId === edgeId) || {}).id || null,
  };
  return m;
}

/* ================================================================== views (read-only helpers) */

export function exitsOf(def, nodeId) { return def.edges.filter((e) => e.fromNodeId === nodeId); }
export function nodeLabel(n) { return n.config?.name || n.nodeId; }

/** Mock output for a node on its Nth visit: `config.mock` is `a|b|c` cycling by round ({round} substituted), JSON ok. */
export function mockOutput(node, round) {
  const spec = node.config?.mock;
  const defaults = { VERIFIER: '{"passed":true}', HUMAN_DECISION: '{"decision":"approved"}', WAIT_EVENT_GATE: '{"event":"arrived"}' };
  const raw = spec != null && spec !== '' ? String(spec).split('|')[Math.min(round, String(spec).split('|').length) - 1] : defaults[node.category] ?? `${nodeLabel(node)} output, round ${round}`;
  const text = raw.replace(/\{round\}/g, String(round));
  if (/^\s*[{[]/.test(text)) { try { return JSON.parse(text); } catch { /* fall through to text */ } }
  return text;
}

/* ================================================================== DOM */

const CSS = `
.ls{position:absolute;inset:0;overflow:hidden;font:13px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--ink);background:var(--ground);color-scheme:dark;--ground:#0e1215;--ink:#d9e2e7;--muted:#8a979f;--accent:#8ff0c4;--warn:#ffb86b;--err:#ff7b7b;--glass:rgba(24,31,36,.62);--line:rgba(217,226,231,.5);--node:rgba(40,52,60,.9)}
.ls.light{color-scheme:light;--ground:#eef1f3;--ink:#1d2a31;--muted:#5d6b73;--accent:#11916a;--glass:rgba(255,255,255,.66);--line:rgba(29,42,49,.32);--node:rgba(255,255,255,.95)}
.ls *{box-sizing:border-box}
.ls svg.cv{position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:grab}
.ls svg.cv.pan{cursor:grabbing}
.ls .vg{position:absolute;inset:0;pointer-events:none;background:radial-gradient(ellipse at 50% 45%,transparent 55%,rgba(0,0,0,.35))}
.ls.light .vg{background:radial-gradient(ellipse at 50% 45%,transparent 60%,rgba(0,0,0,.08))}
.ls .gl{position:absolute;background:var(--glass);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border-radius:20px;padding:12px 14px}
.ls .lb{font:10.5px ui-monospace,SFMono-Regular,Menlo,monospace;text-transform:uppercase;letter-spacing:.14em;color:var(--muted)}
.ls .wm{left:16px;top:14px;display:flex;gap:10px;align-items:center;padding:8px 14px}.ls .wm b{color:var(--accent);font:600 11px ui-monospace,monospace;letter-spacing:.22em}
.ls .bar{left:50%;top:14px;transform:translateX(-50%);display:flex;gap:4px;padding:6px 8px;max-width:calc(100% - 330px);flex-wrap:wrap;justify-content:center}
.ls button{font:inherit;color:var(--ink);background:transparent;border:0;border-radius:12px;padding:8px 12px;min-height:40px;cursor:pointer;font:10.5px ui-monospace,monospace;text-transform:uppercase;letter-spacing:.12em}
.ls button:hover{background:rgba(143,240,196,.12)}.ls button.on{color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}.ls button:disabled{opacity:.35;cursor:default}
.ls .pal{left:16px;top:84px;width:150px;display:flex;flex-direction:column;gap:2px}.ls .pal button{text-align:left}
.ls .ins{right:16px;top:14px;bottom:14px;width:300px;overflow:auto}
.ls .dock{left:182px;right:332px;bottom:14px;height:260px;display:flex;flex-direction:column}
.ls .dock .body{overflow:auto;flex:1;margin-top:6px}
.ls .tabs{display:flex;gap:2px;align-items:center}
.ls label{display:block;margin:10px 0 3px}.ls label.inl{display:flex;gap:8px;align-items:center}
.ls input,.ls select,.ls textarea{width:100%;font:12px ui-monospace,monospace;color:var(--ink);background:rgba(127,140,148,.14);border:0;border-radius:10px;padding:8px 10px;min-height:36px}
.ls input[type=checkbox]{width:auto;min-height:0}.ls textarea{resize:vertical;min-height:60px}
.ls .row{display:flex;gap:8px}.ls .row>*{flex:1;min-width:0}
.ls .fd{padding:6px 8px;border-radius:10px;margin:3px 0;cursor:pointer;display:flex;gap:8px;align-items:baseline}.ls .fd:hover{background:rgba(127,140,148,.14)}
.ls .fd .c{font:10px ui-monospace,monospace;letter-spacing:.08em;white-space:nowrap}.ls .fd.ERROR .c{color:var(--err)}.ls .fd.WARNING .c{color:var(--warn)}
.ls .ok{color:var(--accent)}.ls .bad{color:var(--err)}
.ls .tr{font:12px ui-monospace,monospace;padding:3px 0;border-bottom:1px solid rgba(127,140,148,.12);white-space:pre-wrap;word-break:break-word}
.ls .tr .t{color:var(--muted);margin-right:8px}.ls .tr.st{color:var(--accent)}.ls .tr.gw{color:var(--warn)}
.ls .i{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;margin-left:6px;border-radius:50%;font:600 10px ui-monospace,monospace;background:rgba(127,140,148,.25);color:var(--muted);cursor:help;position:relative;vertical-align:middle;text-transform:none;letter-spacing:0}
.ls .tip{position:fixed;z-index:9;max-width:260px;background:var(--glass);backdrop-filter:blur(16px);padding:10px 12px;border-radius:14px;font:12px/1.4 system-ui,sans-serif;color:var(--ink);pointer-events:none;box-shadow:0 8px 30px rgba(0,0,0,.3)}
.ls .meter{height:4px;border-radius:2px;background:rgba(127,140,148,.2);overflow:hidden;margin:3px 0 8px}.ls .meter>i{display:block;height:100%;background:var(--accent)}
.ls .prompt{display:flex;gap:8px;align-items:center;padding:8px;border-radius:12px;box-shadow:inset 0 0 0 1px var(--warn);margin:6px 0}
.ls .gx{color:var(--muted);font-size:11px}
.ls .ro{font:12px ui-monospace,monospace;padding:8px 10px;color:var(--muted);word-break:break-all}
.ls .note{padding:8px 10px;border-radius:12px;box-shadow:inset 0 0 0 1px var(--err);margin-bottom:8px;font-size:12px}
.ls .pal{max-height:calc(100% - 240px);overflow:auto}
.ls .mini{left:16px;bottom:14px;width:150px;height:110px;padding:6px}.ls .mm{width:100%;height:100%;cursor:pointer}.ls .mm rect{fill:var(--line)}.ls .mm rect.on{fill:var(--accent)}.ls .mm rect.vw{fill:none;stroke:var(--accent);stroke-width:6}
@media (max-width:900px){
 .ls .ins{left:8px;right:8px;top:auto;bottom:226px;width:auto;height:34vh}
 .ls .dock{left:8px;right:8px;bottom:8px;height:210px}
 .ls .pal{left:8px;top:68px;width:auto;flex-direction:row;flex-wrap:wrap;max-width:calc(100% - 16px);padding:6px}
 .ls .bar{top:8px;max-width:calc(100% - 16px)}.ls .wm{display:none}
 .ls button{min-height:40px}
 .ls .mini,.ls .fnd{display:none}.ls .pal{max-height:none}
}
.ls .nd{cursor:move}.ls .nd text{pointer-events:none;fill:var(--ink)}.ls .nd .gl2{fill:var(--accent);font:600 10px ui-monospace,monospace;letter-spacing:.1em}
.ls .nd rect.b,.ls .nd circle.b{fill:var(--node);stroke:var(--line);stroke-width:1.2}.ls .nd.sel rect.b,.ls .nd.sel circle.b{stroke:var(--accent);stroke-width:2.4}
.ls .nd.act rect.b,.ls .nd.act circle.b{stroke:var(--accent);stroke-width:2.4;stroke-dasharray:6 3}
.ls .nd.err rect.b,.ls .nd.err circle.b{stroke:var(--err);stroke-width:2}.ls .nd.warn rect.b,.ls .nd.warn circle.b{stroke:var(--warn);stroke-width:2}
.ls .ed path{fill:none;stroke:var(--line);stroke-width:1.6}.ls .ed.sel path{stroke:var(--accent);stroke-width:2.4}.ls .ed.hit path.h{stroke:transparent;stroke-width:14}
.ls .ed text{fill:var(--muted);font:10px ui-monospace,monospace;letter-spacing:.06em;pointer-events:none}.ls .ed.gw path{stroke-dasharray:5 3}
.ls .port{fill:var(--accent);opacity:.0;cursor:crosshair}.ls .nd:hover .port,.ls .nd.sel .port{opacity:.9}
.ls .nd.found rect.b,.ls .nd.found circle.b{stroke:var(--accent);stroke-width:2;stroke-dasharray:2 2}
`;

const TIPS = {
  validate: 'Runs the same static validation the engine runs at preflight (JSON Schema plus the LOOP-* rules) and the designer\'s own checks.',
  run: 'Runs this definition on the engine with mock executors. Nothing leaves the browser.',
  mock: 'What the mock executor returns for this node. Separate rounds with |, e.g. needs work|APPROVE. {round} is the visit count. JSON is parsed.',
  gateway: 'Outcomes are tried by priority (lowest first). The first matching test wins; otherwise the default way out. Tests: a == "x", n >= 3 && ok, status in ["a","b"], approved.',
  budgets: 'Hard limits. Steps, wall clock, tokens, cost, tool calls. 0 for tokens, cost or tool calls means none permitted. Hitting one ends the run as STOPPED_BUDGET.',
  passthrough: 'A structural node: no executor, not a step, not counted in budgets. Start and end markers are usually this.',
  replay: 'Replays the last recorded run with no executors: same steps, same gateway choices, same end state.',
  connect: 'Drag from the dot on a node to another node. A second way out needs a test; the first stays the default.',
  readonly: 'The designer has no operation for this field, so the studio shows it and does not change it. The loop id is never rewritten.',
  rename: 'Renames the step id (renameStep): every wire, gateway outcome, verifier and escalation that names it follows.',
  import: 'Any loop file goes through the library\'s one door (importAny): a .floop.json package, BPMN 2.0 XML, a legacy Fonebrew graph or a loop file (one loop or an asoc.loops bundle); then size cap, safety scan, validation. Nothing is installed.',
  export: 'Writes the loop through the library (exportAny) as a loop file (.loop.json), a package (.floop.json, safety-scanned) or BPMN 2.0 XML.',
  search: 'Find steps by id, name, category or explanation. Enter selects the first match.',
};

export function mountStudio(root, options = {}) {
  const doc = root.ownerDocument; const win = doc.defaultView;
  if (!doc.getElementById('ls-css')) { const st = doc.createElement('style'); st.id = 'ls-css'; st.textContent = CSS; doc.head.appendChild(st); }
  root.classList.add('ls'); if (options.theme === 'light') root.classList.add('light');
  const M = createStudioModel({ definition: options.definition });
  const D = () => M.def;
  const S = {
    sel: null, // { kind: 'node' | 'edge', id }
    report: null, view: { x: 0, y: 0, k: 1 }, tab: 'findings', trace: [], handle: null, active: new Set(), usage: null,
    last: null, sound: options.sound ?? false, objective: options.objective ?? 'Improve the draft.', params: options.params ?? '{}', prompt: null,
    pending: null, notice: null, bundle: null, query: '', dragPos: null, exportFormat: 'loop-file',
  };
  const ns = 'http://www.w3.org/2000/svg';
  const h = (tag, attrs = {}, ...kids) => { const el = doc.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k === 'class') el.className = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v); } for (const kid of kids.flat()) el.append(kid?.nodeType ? kid : doc.createTextNode(kid ?? '')); return el; };
  const sv = (tag, attrs = {}, ...kids) => { const el = doc.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) { if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v); } for (const kid of kids.flat()) el.append(kid?.nodeType ? kid : doc.createTextNode(kid)); return el; };
  const tip = (key) => { const i = h('span', { class: 'i' }, 'i'); i.addEventListener('pointerenter', () => { const t = h('div', { class: 'tip' }, TIPS[key]); const r = i.getBoundingClientRect(); t.style.left = Math.min(r.left, win.innerWidth - 280) + 'px'; t.style.top = r.bottom + 6 + 'px'; root.append(t); i._t = t; }); i.addEventListener('pointerleave', () => i._t?.remove()); i.addEventListener('click', () => { i._t ? (i._t.remove(), (i._t = null)) : i.dispatchEvent(new win.Event('pointerenter')); }); return i; };

  let audio; const blip = (f = 660) => { if (!S.sound) return; try { audio = audio || new (win.AudioContext || win.webkitAudioContext)(); const o = audio.createOscillator(), g = audio.createGain(); o.type = 'square'; o.frequency.value = f; g.gain.value = 0.03; o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.05); } catch { /* no audio */ } };

  const changed = (label) => { S.report = null; S.notice = null; options.onChange?.(clone(D()), label); };
  /** Run one designer operation. A refusal is shown, never swallowed; a second untested way out asks for a test. */
  const act = (op, ...args) => {
    const r = M.apply(op, ...args);
    if (r.needsCondition) { S.pending = { ...r.pending, message: r.message, cond: '', label: '' }; S.notice = null; blip(300); render(); return r; }
    if (!r.ok) { S.notice = `${r.refused.code}: ${r.refused.message}`; blip(220); render(); return r; }
    if (r.changed) { blip(); changed(op); }
    render(); return r;
  };
  const doUndo = () => { if (M.canUndo()) { M.undo(); blip(440); changed('undo'); render(); } };
  const doRedo = () => { if (M.canRedo()) { M.redo(); blip(520); changed('redo'); render(); } };

  // ---- skeleton
  const svg = sv('svg', { class: 'cv' }); const gEdges = sv('g'), gNodes = sv('g'), gView = sv('g'); gView.append(gEdges, gNodes); svg.append(sv('defs', {}, sv('marker', { id: 'ar', viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' }, sv('path', { d: 'M0 0L10 5L0 10z', fill: 'currentColor' }))), gView);
  svg.style.color = 'var(--line)';
  const wm = h('div', { class: 'gl wm' }, h('b', {}, 'LOOP'), h('span', { class: 'lb' }, 'studio / designer'));
  const bar = h('div', { class: 'gl bar' }); const pal = h('div', { class: 'gl pal' }); const ins = h('div', { class: 'gl ins' }); const dock = h('div', { class: 'gl dock' });
  const mini = sv('svg', { class: 'mm' }); const miniBox = h('div', { class: 'gl mini' }, mini);
  root.append(svg, h('div', { class: 'vg' }), wm, bar, pal, ins, dock, miniBox);

  const applyView = () => gView.setAttribute('transform', `translate(${S.view.x} ${S.view.y}) scale(${S.view.k})`);
  const pt = (ev) => { const r = svg.getBoundingClientRect(); return { x: (ev.clientX - r.left - S.view.x) / S.view.k, y: (ev.clientY - r.top - S.view.y) / S.view.k }; };
  const NW = 124, NH = 56, PR = 26; // fits the designer's tidy() grid (136 apart)
  const isPass = (n) => !!n.config?.passthrough;
  const posOf = (n) => (S.dragPos && S.dragPos.id === n.nodeId ? { x: S.dragPos.x, y: S.dragPos.y } : { x: n.presentation?.x ?? 0, y: n.presentation?.y ?? 0 });
  const centre = (n) => { const p = posOf(n); return isPass(n) ? { x: p.x, y: p.y } : { x: p.x + NW / 2, y: p.y + NH / 2 }; };
  const edgePoint = (n, toward) => { const c = centre(n); const dx = toward.x - c.x, dy = toward.y - c.y; const d = Math.hypot(dx, dy) || 1; if (isPass(n)) return { x: c.x + (dx / d) * PR, y: c.y + (dy / d) * PR }; const sx = (NW / 2) / (Math.abs(dx) || 1e-6), sy = (NH / 2) / (Math.abs(dy) || 1e-6); const s = Math.min(sx, sy); return { x: c.x + dx * s, y: c.y + dy * s }; };

  const findingsByObj = () => { const m = new Map(); for (const f of S.report?.findings || []) if (f.objectId != null) { const a = m.get(f.objectId) || []; a.push(f); m.set(f.objectId, a); } return m; };

  function drawGraph() {
    gEdges.replaceChildren(); gNodes.replaceChildren();
    const def = D(); const fo = findingsByObj(); const byId = new Map(def.nodes.map((n) => [n.nodeId, n])); const hits = new Set(M.search(S.query));
    // parallel / reverse edges bend apart
    const key = (e) => [e.fromNodeId, e.toNodeId].sort().join('|'); const seen = new Map();
    for (const e of def.edges) {
      const a = byId.get(e.fromNodeId), b = byId.get(e.toNodeId); if (!a || !b) continue;
      const n = seen.get(key(e)) || 0; seen.set(key(e), n + 1);
      const ca = centre(a), cb = centre(b);
      const self = a === b;
      let d, lx, ly;
      if (self) { const p = posOf(a); d = `M ${p.x + NW - 20} ${p.y} C ${p.x + NW + 40} ${p.y - 60}, ${p.x + NW + 60} ${p.y + 10}, ${p.x + NW} ${p.y + NH / 2}`; lx = p.x + NW + 30; ly = p.y - 30; }
      else {
        const dx = cb.x - ca.x, dy = cb.y - ca.y, len = Math.hypot(dx, dy) || 1; const bend = (n % 2 ? 1 : -1) * Math.ceil(n / 2) * 34 + (def.edges.some((x) => x.fromNodeId === e.toNodeId && x.toNodeId === e.fromNodeId) ? 26 : 0);
        const mx = (ca.x + cb.x) / 2 + (-dy / len) * bend, my = (ca.y + cb.y) / 2 + (dx / len) * bend;
        const p1 = edgePoint(a, { x: mx, y: my }), p2 = edgePoint(b, { x: mx, y: my });
        d = `M ${p1.x} ${p1.y} Q ${mx} ${my} ${p2.x} ${p2.y}`; lx = (p1.x + 2 * mx + p2.x) / 4; ly = (p1.y + 2 * my + p2.y) / 4 - 5;
      }
      const sel = S.sel?.kind === 'edge' && S.sel.id === e.edgeId;
      const g = sv('g', { class: `ed hit${e.gatewayId ? ' gw' : ''}${sel ? ' sel' : ''}`, onpointerdown: (ev) => { ev.stopPropagation(); S.sel = { kind: 'edge', id: e.edgeId }; blip(560); render(); } },
        sv('path', { d, 'marker-end': 'url(#ar)', style: 'color:' + (sel ? 'var(--accent)' : 'var(--line)') }), sv('path', { class: 'h', d }));
      if (e.label) g.append(sv('text', { x: lx, y: ly, 'text-anchor': 'middle' }, e.label));
      gEdges.append(g);
    }
    for (const n of def.nodes) {
      const p = posOf(n); const sel = S.sel?.kind === 'node' && S.sel.id === n.nodeId; const f = fo.get(n.nodeId) || [];
      const cls = ['nd', sel && 'sel', hits.has(n.nodeId) && 'found', S.active.has(n.nodeId) && 'act', f.some((x) => x.severity === 'ERROR') ? 'err' : f.length && 'warn'].filter(Boolean).join(' ');
      const g = sv('g', { class: cls, 'data-id': n.nodeId });
      if (isPass(n)) {
        const term = def.terminalNodeIds.includes(n.nodeId), start = def.startNodeId === n.nodeId;
        g.append(sv('circle', { class: 'b', cx: p.x, cy: p.y, r: PR }));
        if (term) g.append(sv('circle', { class: 'b', cx: p.x, cy: p.y, r: PR - 6, style: 'fill:none' }));
        g.append(sv('text', { x: p.x, y: p.y + 4, 'text-anchor': 'middle', style: 'font:10px ui-monospace,monospace;letter-spacing:.08em' }, start ? 'START' : term ? 'END' : '·'));
        g.append(sv('text', { x: p.x, y: p.y + PR + 14, 'text-anchor': 'middle', style: 'font:10px ui-monospace,monospace;fill:var(--muted)' }, nodeLabel(n)));
        g.append(sv('circle', { class: 'port', cx: p.x + PR, cy: p.y, r: 5, 'data-port': n.nodeId }));
      } else {
        g.append(sv('rect', { class: 'b', x: p.x, y: p.y, width: NW, height: NH, rx: 14 }));
        g.append(sv('text', { class: 'gl2', x: p.x + 12, y: p.y + 21 }, glyphOf(n.category)));
        g.append(sv('text', { x: p.x + 38, y: p.y + 21, style: 'font:600 12px system-ui' }, nodeLabel(n).slice(0, 11)));
        g.append(sv('text', { x: p.x + 12, y: p.y + 41, style: 'font:9.5px ui-monospace,monospace;letter-spacing:.1em;fill:var(--muted)' }, n.category.replace(/_/g, ' ').toLowerCase().slice(0, 18)));
        if (def.startNodeId === n.nodeId) g.append(sv('text', { x: p.x + NW - 8, y: p.y + 15, 'text-anchor': 'end', style: 'font:9px ui-monospace,monospace;fill:var(--accent)' }, 'START'));
        else if (def.terminalNodeIds.includes(n.nodeId)) g.append(sv('text', { x: p.x + NW - 8, y: p.y + 15, 'text-anchor': 'end', style: 'font:9px ui-monospace,monospace;fill:var(--accent)' }, 'END'));
        if (f.length) g.append(sv('text', { x: p.x + NW - 8, y: p.y + 41, 'text-anchor': 'end', style: `font:700 11px ui-monospace,monospace;fill:var(${f.some((x) => x.severity === 'ERROR') ? '--err' : '--warn'})` }, f.some((x) => x.severity === 'ERROR') ? '! ' + f.length : '~ ' + f.length));
        g.append(sv('circle', { class: 'port', cx: p.x + NW, cy: p.y + NH / 2, r: 5, 'data-port': n.nodeId }));
      }
      g.addEventListener('pointerdown', (ev) => nodeDown(ev, n));
      gNodes.append(g);
    }
    applyView(); drawMini();
  }

  // ---- minimap: every step as a dot, the visible area as a frame; a tap centres the view there
  const bounds = () => { const ps = D().nodes.map(posOf); if (!ps.length) return { x: 0, y: 0, w: 1, h: 1 }; const x0 = Math.min(...ps.map((p) => p.x)) - 40, y0 = Math.min(...ps.map((p) => p.y)) - 40, x1 = Math.max(...ps.map((p) => p.x)) + NW + 40, y1 = Math.max(...ps.map((p) => p.y)) + NH + 40; return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }; };
  function drawMini() {
    const b = bounds(); const r = svg.getBoundingClientRect(); const vw = (r.width || 1000) / S.view.k, vh = (r.height || 700) / S.view.k, vx = -S.view.x / S.view.k, vy = -S.view.y / S.view.k;
    mini.setAttribute('viewBox', `${b.x} ${b.y} ${b.w} ${b.h}`); mini.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    mini.replaceChildren(...D().nodes.map((n) => { const p = posOf(n); return sv('rect', { x: p.x, y: p.y, width: isPass(n) ? 30 : NW, height: isPass(n) ? 30 : NH, rx: 10, class: S.sel?.id === n.nodeId ? 'on' : '' }); }), sv('rect', { class: 'vw', x: vx, y: vy, width: vw, height: vh }));
  }
  mini.addEventListener('pointerdown', (ev) => { const b = bounds(); const r = mini.getBoundingClientRect(); const s = Math.max(b.w / r.width, b.h / r.height); const ox = (r.width * s - b.w) / 2, oy = (r.height * s - b.h) / 2; const x = b.x + (ev.clientX - r.left) * s - ox, y = b.y + (ev.clientY - r.top) * s - oy; const sr = svg.getBoundingClientRect(); S.view.x = (sr.width || 1000) / 2 - x * S.view.k; S.view.y = (sr.height || 700) / 2 - y * S.view.k; applyView(); drawMini(); });

  // ---- pointer interaction: drag node, connect from port, pan, zoom
  let drag = null; let ghost = null;
  function nodeDown(ev, n) {
    ev.stopPropagation(); svg.setPointerCapture?.(ev.pointerId);
    const port = ev.target.getAttribute?.('data-port');
    S.sel = { kind: 'node', id: n.nodeId };
    if (port) { drag = { type: 'connect', from: n.nodeId }; ghost = sv('path', { d: '', style: 'stroke:var(--accent);fill:none;stroke-width:2;stroke-dasharray:4 3' }); gEdges.append(ghost); }
    else { const p = pt(ev); const pos = posOf(n); drag = { type: 'move', id: n.nodeId, dx: p.x - pos.x, dy: p.y - pos.y, moved: false }; }
    blip(600); renderPanels();
  }
  svg.addEventListener('pointerdown', (ev) => { if (ev.target === svg) { drag = { type: 'pan', sx: ev.clientX, sy: ev.clientY, vx: S.view.x, vy: S.view.y }; svg.classList.add('pan'); S.sel = null; render(); } });
  svg.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    if (drag.type === 'pan') { S.view.x = drag.vx + ev.clientX - drag.sx; S.view.y = drag.vy + ev.clientY - drag.sy; applyView(); drawMini(); }
    else if (drag.type === 'move') { const p = pt(ev); S.dragPos = { id: drag.id, x: Math.round(p.x - drag.dx), y: Math.round(p.y - drag.dy) }; drag.moved = true; drawGraph(); }
    else if (drag.type === 'connect') { const a = D().nodes.find((x) => x.nodeId === drag.from); const c = centre(a), p = pt(ev); ghost.setAttribute('d', `M ${c.x} ${c.y} L ${p.x} ${p.y}`); }
  });
  const up = (ev) => {
    if (!drag) return; const d = drag; drag = null; svg.classList.remove('pan');
    if (d.type === 'move' && d.moved) { const to = S.dragPos; S.dragPos = null; act('moveStep', d.id, to.x, to.y); }
    else if (d.type === 'connect') {
      ghost?.remove(); const el = doc.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('.nd'); const to = el?.getAttribute('data-id');
      if (to && to !== d.from) { const r = act('connect', d.from, to); if (r.ok && r.added) { const w = M.draft.wires.find((x) => x.id === r.added); if (w) S.sel = { kind: 'edge', id: w.edgeId }; render(); } }
    }
  };
  svg.addEventListener('pointerup', up); svg.addEventListener('pointercancel', up);
  svg.addEventListener('wheel', (ev) => { ev.preventDefault(); const r = svg.getBoundingClientRect(); const mx = ev.clientX - r.left, my = ev.clientY - r.top; const k2 = Math.min(2.5, Math.max(0.35, S.view.k * (ev.deltaY < 0 ? 1.1 : 0.9))); S.view.x = mx - ((mx - S.view.x) / S.view.k) * k2; S.view.y = my - ((my - S.view.y) / S.view.k) * k2; S.view.k = k2; applyView(); drawMini(); }, { passive: false });
  const onKey = (ev) => {
    if (/INPUT|TEXTAREA|SELECT/.test(ev.target.tagName)) return;
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'z') { ev.preventDefault(); ev.shiftKey ? doRedo() : doUndo(); }
    else if (ev.key === 'Delete' || ev.key === 'Backspace') deleteSelected();
  };
  win.addEventListener('keydown', onKey);

  function deleteSelected() {
    if (!S.sel) return;
    const r = S.sel.kind === 'node' ? act('removeStep', S.sel.id) : S.sel.kind === 'edge' ? act('disconnect', M.wireOfEdge(S.sel.id)) : null;
    if (r?.ok) { S.sel = null; render(); }
  }

  // ---- toolbar, palette (with search)
  const btn = (label, fn, extra = {}) => h('button', { onclick: fn, ...extra }, label);
  const fmtSelect = () => { const el = h('select', { 'aria-label': 'Export format' }, EXPORT_FORMATS.map((f) => h('option', { value: f }, f === 'loop-file' ? '.loop.json' : f === 'floop-json' ? '.floop.json' : '.bpmn'))); el.value = S.exportFormat; el.addEventListener('change', () => { S.exportFormat = el.value; }); return el; };
  function drawBar() {
    bar.replaceChildren(
      btn('Undo', doUndo, { disabled: !M.canUndo() }), btn('Redo', doRedo, { disabled: !M.canRedo() }),
      btn('Delete', deleteSelected, { disabled: !S.sel }), btn('Layout', () => act('tidy')),
      h('span', {}, btn('Validate', () => { validate(); S.tab = 'findings'; render(); }), tip('validate')),
      h('span', {}, btn(S.handle ? 'Stop' : 'Run', () => (S.handle ? S.handle.cancel() : run()), { class: S.handle ? 'on' : '' }), tip('run')),
      h('span', {}, btn('Export', () => exportFile(S.exportFormat)), fmtSelect(), tip('export')), h('span', {}, btn('Import', importFile), tip('import')), btn(S.sound ? 'Sound on' : 'Sound off', () => { S.sound = !S.sound; blip(); render(); }),
      btn(root.classList.contains('light') ? 'Dark' : 'Light', () => { root.classList.toggle('light'); render(); }),
    );
  }
  const centreOn = (id) => { const n = D().nodes.find((x) => x.nodeId === id); if (!n) return; const c = centre(n); const r = svg.getBoundingClientRect(); S.view.x = (r.width || 1000) / 2 - c.x * S.view.k; S.view.y = (r.height || 700) / 2 - c.y * S.view.k; };
  function drawPalette() {
    const q = h('input', { value: S.query, placeholder: 'Search steps', 'aria-label': 'Search steps' });
    q.addEventListener('input', () => { S.query = q.value; drawGraph(); });
    q.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { const [id] = M.search(S.query); if (id) { S.sel = { kind: 'node', id }; centreOn(id); render(); } } });
    const at = () => ({ x: Math.round((240 - S.view.x) / S.view.k + Math.random() * 60), y: Math.round((200 - S.view.y) / S.view.k + Math.random() * 60) });
    const add = (kindId) => { const r = kindId === 'subloop' ? act('addSubloop', SUBLOOP_DEFAULTS.ref, SUBLOOP_DEFAULTS.maxRecursionDepth, at()) : act('addStep', kindId, at()); if (r.ok && r.added) { S.sel = { kind: 'node', id: r.added }; render(); } };
    pal.replaceChildren(h('div', { class: 'lb fnd' }, 'Find', tip('search')), h('div', { class: 'fnd' }, q), h('div', { class: 'lb', style: 'margin-top:8px' }, 'Add', tip('connect')), ...CATEGORIES.map(([, g, name, kindId]) => btn(`${g} ${name}`, () => add(kindId))));
  }

  // ---- inspector
  const field = (label, value, onSet, { type = 'text', tipKey, ta } = {}) => {
    const el = ta ? h('textarea', { rows: 3 }) : h('input', { type }); el.value = value ?? '';
    el.addEventListener('change', () => onSet(type === 'number' ? (el.value === '' ? null : Number(el.value)) : el.value));
    return h('div', {}, h('label', { class: 'lb' }, label, tipKey ? tip(tipKey) : ''), el);
  };
  const shown = (label, value) => h('div', {}, h('label', { class: 'lb' }, label, tip('readonly')), h('div', { class: 'ro' }, value == null || value === '' ? '-' : String(value)));
  const select = (label, value, options, onSet) => { const el = h('select', {}, options.map((o) => h('option', { value: o }, o))); el.value = value ?? ''; el.addEventListener('change', () => onSet(el.value)); return h('div', {}, h('label', { class: 'lb' }, label), el); };
  const check = (label, value, onSet, tipKey) => { const el = h('input', { type: 'checkbox' }); el.checked = !!value; el.addEventListener('change', () => onSet(el.checked)); return h('label', { class: 'lb inl' }, el, label, tipKey ? tip(tipKey) : ''); };

  function pendingPanel() {
    const p = S.pending; if (!p) return [];
    const cond = h('input', { value: p.cond, placeholder: 'approved' }); const label = h('input', { value: p.label, placeholder: 'label (optional)' });
    const c = p.cond ? checkCondition(p.cond) : { ok: true };
    cond.addEventListener('change', () => { p.cond = cond.value; render(); }); label.addEventListener('change', () => { p.label = label.value; });
    return [h('div', { class: 'prompt', style: 'display:block' }, h('div', { class: 'lb' }, `${p.from} > ${p.to} needs a test`, tip('gateway')), h('div', { class: 'gx' }, p.message),
      h('label', { class: 'lb' }, 'Test'), cond, c.ok ? '' : h('div', { class: 'bad gx' }, c.error), h('label', { class: 'lb' }, 'Label'), label,
      h('div', { class: 'row' }, btn('Connect', () => { p.cond = cond.value; p.label = label.value; const r = act('connect', p.from, p.to, { cond: p.cond, label: p.label || undefined }); if (r.ok) { S.pending = null; render(); } }), btn('Cancel', () => { S.pending = null; render(); })))];
  }

  function drawInspector() {
    const d = D(); const kids = [];
    if (S.notice) kids.push(h('div', { class: 'note bad' }, S.notice, ' ', btn('Dismiss', () => { S.notice = null; render(); })));
    kids.push(...pendingPanel());
    if (S.sel?.kind === 'node') {
      const n = d.nodes.find((x) => x.nodeId === S.sel.id);
      if (n) {
        const cfg = (k, v) => act('setNodeField', n.nodeId, 'config', { [k]: v === '' || v === undefined ? null : v });
        const nf = (f, v) => act('setNodeField', n.nodeId, f, v);
        kids.push(h('div', { class: 'lb' }, 'Node'),
          field('Id', n.nodeId, (v) => { const r = act('renameStep', n.nodeId, v); if (r.ok && r.changed) { S.sel = { kind: 'node', id: String(v).trim() }; render(); } }, { tipKey: 'rename' }),
          field('Name', n.config?.name ?? '', (v) => cfg('name', v)),
          select('Category', n.category, CATEGORIES.map((c) => c[0]), (v) => act('setCategory', n.nodeId, v)),
          field('Explanation', n.explanation, (v) => nf('explanation', v), { ta: true }),
          check('Passthrough (structural)', n.config?.passthrough, (v) => cfg('passthrough', v || null), 'passthrough'),
          h('div', { class: 'row' }, d.startNodeId === n.nodeId ? h('div', { class: 'gx' }, 'Start step') : btn('Make start', () => act('setStart', n.nodeId)),
            check('End step', d.terminalNodeIds.includes(n.nodeId), (v) => act('setEnd', n.nodeId, v))));
        if (!isPass(n)) kids.push(
          field('Role', n.config?.role ?? '', (v) => cfg('role', v)), field('Model', n.config?.model ?? '', (v) => cfg('model', v)),
          field('System prompt', n.config?.systemPrompt ?? '', (v) => cfg('systemPrompt', v), { ta: true }),
          field('Mock output', n.config?.mock ?? '', (v) => cfg('mock', v), { tipKey: 'mock' }),
          h('div', { class: 'row' }, field('Retries', n.retryPolicy?.maxRetries ?? 0, (v) => nf('retryPolicy', { maxRetries: v ?? 0 }), { type: 'number' }), field('Timeout s', n.timeoutPolicy?.timeoutSeconds ?? '', (v) => nf('timeoutPolicy', { timeoutSeconds: v }), { type: 'number' })),
          select('Side effects', n.sideEffectClass, ['NONE', 'REVERSIBLE_LOCAL', 'PERSISTENT_LOCAL', 'EXTERNAL_VISIBLE', 'DESTRUCTIVE'], (v) => nf('sideEffectClass', v)),
          select('On failure', n.onFailureTerminalState, FAILURE_STATES, (v) => act('setOnFailure', n.nodeId, v)));
        if (n.category === 'BOUNDED_SUBLOOP') kids.push(field('Max recursion depth', n.maxRecursionDepth ?? '', (v) => nf('maxRecursionDepth', v), { type: 'number' }));
        const exits = exitsOf(d, n.nodeId);
        if (exits.length) kids.push(h('label', { class: 'lb' }, 'Exits'), ...exits.map((e) => h('div', { class: 'fd', onclick: () => { S.sel = { kind: 'edge', id: e.edgeId }; render(); } }, h('span', { class: 'c' }, e.gatewayId || 'plain'), `${e.label || ''} > ${e.toNodeId}`)));
        const g = exits.find((e) => e.gatewayId)?.gatewayId; if (g) kids.push(...gatewayEditor(g));
      }
    } else if (S.sel?.kind === 'edge') {
      const e = d.edges.find((x) => x.edgeId === S.sel.id); const w = M.wireOfEdge(S.sel.id);
      if (e && w) {
        kids.push(h('div', { class: 'lb' }, 'Edge ', e.edgeId), h('div', { class: 'gx' }, `${e.fromNodeId} > ${e.toNodeId}`),
          field('Label', e.label ?? '', (v) => act('setWire', w, { label: v })),
          select('Target', e.toNodeId, d.nodes.map((x) => x.nodeId), (v) => { const r = act('retarget', w, v); if (r.ok && r.changed) { const ne = D().edges.find((x) => x.fromNodeId === e.fromNodeId && x.toNodeId === v); if (ne) S.sel = { kind: 'edge', id: ne.edgeId }; render(); } }),
          btn('Delete edge', deleteSelected));
        if (e.gatewayId) kids.push(...gatewayEditor(e.gatewayId));
      }
    } else {
      const b = d.budgets || {};
      const bset = (dim, v) => act('setBudget', dim, v);
      kids.push(h('div', { class: 'lb' }, 'Loop'),
        shown('Loop id', d.loopId), shown('Version', d.semanticVersion),
        field('Name', d.name ?? '', (v) => act('setMeta', { name: v })), field('Objective', d.objective, (v) => act('setMeta', { objective: v }), { ta: true }),
        h('label', { class: 'lb' }, 'Budgets', tip('budgets')),
        h('div', { class: 'row' }, field('Steps', b.steps, (v) => bset('steps', v), { type: 'number' }), field('Wall s', b.wallClockSeconds, (v) => bset('wallClockSeconds', v), { type: 'number' })),
        h('div', { class: 'row' }, field('Tokens', b.tokens, (v) => bset('tokens', v), { type: 'number' }), field(`Cost ${b.cost?.currency || ''} minor units`.replace('  ', ' '), costMinorOf(b.cost), (v) => bset('cost', { amountMinor: v, currency: b.cost?.currency || 'USD' }), { type: 'number' })),
        field('Tool calls', b.toolCalls, (v) => bset('toolCalls', v), { type: 'number' }),
        check('Require verification for success', d.verificationPolicy?.requireVerificationForSuccess, (v) => act('setVerification', { requireVerificationForSuccess: v })),
        check('Allow unverified success', d.terminalStateMapping?.unverifiedSuccessAllowed, (v) => act('setVerification', { unverifiedSuccessAllowed: v })));
    }
    ins.replaceChildren(...kids);
  }

  function gatewayEditor(gid) {
    const view = M.draft.gateways.find((x) => x.gatewayId === gid); if (!view) return [];
    const wireById = new Map(M.draft.wires.map((w) => [w.id, w]));
    const out = [h('label', { class: 'lb' }, `Gateway ${gid}`, tip('gateway')), check('Exhaustive', view.exhaustive, (v) => act('setGateway', gid, { exhaustive: v }))];
    const row = (w, isDefault) => {
      const c = w.cond ? checkCondition(w.cond) : { ok: true };
      return h('div', { class: 'prompt', style: 'display:block;box-shadow:none;background:rgba(127,140,148,.1)' },
        h('div', { class: 'row' }, field('Label', w.outcomeLabel ?? '', (v) => act('setWire', w.id, { outcomeLabel: v })), isDefault ? h('div', {}) : field('Priority', w.priority ?? '', (v) => act('setWire', w.id, { priority: v }), { type: 'number' })),
        isDefault ? '' : field('Test', w.cond, (v) => act('setWire', w.id, { cond: v })),
        c.ok ? '' : h('div', { class: 'bad gx' }, c.error), select('Target', w.to, D().nodes.map((x) => x.nodeId), (v) => act('retarget', w.id, v)),
        h('div', { class: 'row' }, isDefault ? '' : btn('Make default', () => act('setGateway', gid, { defaultWire: w.id })), btn('Remove', () => act('disconnect', w.id))));
    };
    for (const id of view.outcomes) { const w = wireById.get(id); if (w) out.push(row(w, false)); }
    const dw = view.defaultWire && wireById.get(view.defaultWire); if (dw) out.push(h('div', { class: 'lb' }, 'Default way out'), row(dw, true));
    return out;
  }

  // ---- dock: findings + run
  function validate() { S.report = M.validate(); blip(S.report.ok ? 760 : 220); return S.report; }
  const count = (sev) => (S.report?.findings || []).filter((f) => f.severity === sev).length;
  function drawDock() {
    const tabs = h('div', { class: 'tabs' }, btn('Findings' + (S.report ? ` ${count('ERROR')}/${count('WARNING')}` : ''), () => { S.tab = 'findings'; render(); }, { class: S.tab === 'findings' ? 'on' : '' }), btn('Run', () => { S.tab = 'run'; render(); }, { class: S.tab === 'run' ? 'on' : '' }), h('span', { class: 'lb', style: 'margin-left:auto' }, S.handle ? S.handle.state : S.last?.run.runState || 'idle'));
    const body = h('div', { class: 'body' });
    if (S.bundle) body.append(h('div', { class: 'prompt', style: 'display:block' }, h('div', { class: 'lb' }, `The file had ${S.bundle.length} loops; open one`), h('div', { class: 'row', style: 'flex-wrap:wrap' }, ...S.bundle.map((L) => btn(L.loopId, () => { M.open(L); S.sel = null; changed('open'); fit(); render(); }))), btn('Close', () => { S.bundle = null; render(); })));
    if (S.tab === 'findings') {
      if (!S.report) body.append(h('div', { class: 'gx' }, 'Press Validate.'));
      else if (!S.report.findings.length) body.append(h('div', { class: 'ok lb' }, S.report.empty ? 'Nothing to import: this file holds no loops.' : S.report.source === 'import' ? 'Imported.' : 'Valid.'));
      else for (const f of S.report.findings) body.append(h('div', { class: `fd ${f.severity}`, onclick: () => { if (f.objectId != null) { const isNode = D().nodes.some((n) => n.nodeId === f.objectId); S.sel = isNode ? { kind: 'node', id: f.objectId } : f.objectType === 'edge' ? { kind: 'edge', id: f.objectId } : null; render(); } } }, h('span', { class: 'c' }, f.code), (f.stage ? `[${f.stage}${f.loop ? ' ' + f.loop : ''}] ` : '') + f.message));
    } else {
      const obj = h('input', { value: S.objective }); obj.addEventListener('change', () => { S.objective = obj.value; });
      const prm = h('input', { value: S.params, placeholder: '{"key":"value"}' }); prm.addEventListener('change', () => { S.params = prm.value; });
      body.append(h('div', { class: 'row' }, h('div', {}, h('label', { class: 'lb' }, 'Objective'), obj), h('div', {}, h('label', { class: 'lb' }, 'Params JSON'), prm)));
      if (S.last?.recording && !S.handle) body.append(h('div', {}, btn('Replay last run', replay), tip('replay')));
      if (S.usage) { const L = S.usage.limits; const bars = [['steps', S.usage.steps, L.steps], ['tokens', S.usage.tokens, L.tokens], ['cost', S.usage.cost, L.cost], ['tool calls', S.usage.toolCalls, L.toolCalls]]; for (const [name, used, lim] of bars) body.append(h('div', { class: 'lb' }, `${name} ${used}${lim != null ? ' / ' + lim : ''}`), h('div', { class: 'meter' }, h('i', { style: `width:${lim ? Math.min(100, (used / lim) * 100) : 0}%` }))); }
      if (S.prompt) body.append(h('div', { class: 'prompt' }, h('span', { class: 'lb' }, `${S.prompt.node.nodeId} needs a decision`), btn('Approve', () => S.prompt.answer({ decision: 'approved' })), btn('Reject', () => S.prompt.answer({ decision: 'rejected' }))));
      for (const t of S.trace) body.append(h('div', { class: `tr ${t.cls || ''}` }, h('span', { class: 't' }, t.t), t.text));
    }
    dock.replaceChildren(tabs, body);
  }

  const say = (text, cls) => { S.trace.push({ t: String(S.trace.length + 1).padStart(2, '0'), text, cls }); };
  function mockExecutors() {
    const ex = options.executors ? { ...options.executors } : {};
    const mk = (cat) => async (node, _input, ctx) => {
      await new Promise((r) => setTimeout(r, options.mockDelayMs ?? 180));
      if (cat === 'HUMAN_DECISION' && !options.autoDecide) return new Promise((res, rej) => { S.prompt = { node, answer: (v) => { S.prompt = null; res(v); } }; ctx.signal?.addEventListener('abort', () => { S.prompt = null; const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }); render(); });
      ctx.reportUsage?.({ tokensIn: cat === 'MODEL_INFERENCE' ? 120 : undefined, tokensOut: cat === 'MODEL_INFERENCE' ? 60 : undefined, estimated: true });
      return mockOutput(node, ctx.round);
    };
    for (const [cat] of CATEGORIES) if (!ex[cat]) ex[cat] = mk(cat);
    return ex;
  }
  function listen(handle) {
    handle.on('state', (e) => { say(`${e.from || '-'} > ${e.to}`, 'st'); render(); });
    handle.on('node:started', (e) => { S.active = new Set([e.nodeId]); say(`start ${e.nodeId} (round ${e.round})`); drawGraph(); });
    handle.on('node:finished', (e) => { const o = typeof e.step.output === 'string' ? e.step.output : JSON.stringify(e.step.output); say(`done  ${e.step.nodeId}: ${o.slice(0, 140)}`); S.active = new Set(); drawGraph(); });
    handle.on('gateway', (e) => say(`gateway ${e.gatewayId || e.nodeId}: took '${e.label}' (${e.via}) > ${e.toNodeId}`, 'gw'));
    handle.on('budget', (e) => { S.usage = e; drawDock(); });
    handle.on('verifier', (e) => say(`verifier ${e.nodeId}: ${e.passed ? 'pass' : 'fail'}`));
  }
  async function run() {
    let params; try { params = JSON.parse(S.params || '{}'); } catch { say('Params JSON is not valid.', 'gw'); S.tab = 'run'; render(); return; }
    S.trace = []; S.usage = null; S.tab = 'run';
    // the category mocks cost nothing: bind them on-device so WP-13's fail-closed money cap does not stop an unpriced
    // mock step; a host executor (options.executors) keeps the host's own pricing
    const driver = new LoopRunDriver({ executors: mockExecutors(), tierOf: (node) => (options.executors && (options.executors[node.nodeId] || options.executors[node.category]) ? null : 'on-device') });
    S.handle = driver.start(clone(D()), S.objective, { params, hardCap: options.hardCap ?? 40 }); listen(S.handle);
    render();
    const out = await S.handle.promise; S.handle = null; S.active = new Set(); S.last = { ...out, def: clone(D()) }; S.prompt = null;
    say(`${out.run.runState}: ${out.run.terminalReason?.category} - ${out.run.terminalReason?.detail}`, 'st'); options.onRun?.(out); render();
  }
  async function replay() {
    S.trace = []; S.tab = 'run';
    try { const out = await replayRun(S.last.def || D(), S.last.recording); S.last = { ...out, def: S.last.def }; say(`replay reproduced ${out.result.steps.length} steps; ${out.run.runState}`, 'st'); } catch (e) { say(`replay failed: ${e.message}`, 'gw'); }
    render();
  }
  /** Export through exportAny in the chosen format; a refusal (e.g. the package export scan) is shown, never swallowed. */
  async function exportFile(format = 'loop-file') {
    let f; try { f = await M.exportFile({ format }); } catch (e) { S.notice = `Export refused: ${e.code ? e.code + ': ' : ''}${e.message}`; blip(220); render(); return null; }
    const blob = new win.Blob([f.text], { type: f.mediaType }); const a = h('a', { href: win.URL.createObjectURL(blob), download: f.fileName }); a.click(); return f;
  }
  /** Import any loop file through importAny: the first loop opens (undoable), a bundle offers its other loops, rejections are findings. */
  async function importText(text, name = '') {
    const r = await M.importText(text, { name });
    S.report = { source: 'import', findings: r.findings, empty: !!r.empty }; S.tab = 'findings'; S.bundle = r.loops.length > 1 ? r.loops : null;
    if (r.loops.length) { S.sel = null; changed('import'); fit(); }
    blip(r.loops.length ? 760 : 220); render(); return r;
  }
  function importFile() { const i = h('input', { type: 'file', accept: '.json,.bpmn,.xml,application/json,application/xml,text/xml' }); i.addEventListener('change', async () => { try { await importText(await i.files[0].text(), i.files[0].name); } catch (e) { S.notice = 'Import failed: ' + e.message; render(); } }); i.click(); }

  function renderPanels() { drawBar(); drawPalette(); drawInspector(); drawDock(); }
  function render() { drawGraph(); renderPanels(); }
  const fit = () => { const xs = D().nodes.map((n) => posOf(n)); if (!xs.length) return; const minX = Math.min(...xs.map((p) => p.x)) - 40, maxX = Math.max(...xs.map((p) => p.x)) + NW + 40, minY = Math.min(...xs.map((p) => p.y)) - 40, maxY = Math.max(...xs.map((p) => p.y)) + NH + 40; const r = root.getBoundingClientRect(); const w = Math.max(300, (r.width || 1000) - 520), hgt = Math.max(200, (r.height || 700) - 260); const k = Math.min(1.2, w / (maxX - minX), hgt / (maxY - minY)); S.view = { k, x: 180 + (w - (maxX - minX) * k) / 2 - minX * k, y: 80 + (hgt - (maxY - minY) * k) / 2 - minY * k }; };
  fit(); render();

  return {
    getDefinition: () => clone(D()), setDefinition(d) { S.sel = null; M.open(d); changed('set'); fit(); render(); }, validate, run, replay, importText, exportFile, fit: () => { fit(); render(); },
    select: (kind, id) => { S.sel = { kind, id }; render(); }, undo: doUndo, redo: doRedo, model: M,
    getState: () => ({ sel: S.sel, report: S.report, trace: S.trace, last: S.last, pending: S.pending, notice: S.notice, bundle: S.bundle }),
    destroy() { win.removeEventListener('keydown', onKey); S.handle?.cancel(); root.replaceChildren(); root.classList.remove('ls', 'light'); },
  };
}

export { RUN_STATES, TERMINAL, effectiveLimits };

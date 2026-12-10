/* Static validation of a LoopDefinition v2 (LOOP_ENGINEERING_SPEC_V2.1 §7, §19).
   Layer 1: JSON Schema (schemas/loop-definition.v2.schema.json) through ./jsonschema.js.
   Layer 2: the semantic rules JSON Schema cannot express, each with its stable code from
   loop-validation-rules.v1.json (rulesetVersion fb-loop-validation-rules-1):
     LOOP-ID-001      duplicate node/edge/gateway/slot/verifier ids
     LOOP-GRAPH-001   missing start / terminal, dangling edge references, no terminal reachable
     LOOP-GRAPH-002   unreachable node (WARNING)
     LOOP-GRAPH-003   gateway gaps and ambiguous edges (non-exhaustive without default, bad/ill-typed condition,
                      outcome with no matching edge, duplicate/missing priorities, plain fan-out; WP-03: an outcome
                     with an empty or null condition (only the default path is unconditional), a conditionLanguage
                     other than fb-cond-1; WP-14, owner decision D7: an unknown gatewayType, and the fork/join
                     structure of a PARALLEL or INCLUSIVE gateway, see forkJoinRules)
     LOOP-GRAPH-004   cycle with no statically visible bound, or a cycle with no way out
     LOOP-SCHEMA-001  `${param}` used but not declared by the input schema
     LOOP-SCHEMA-002  inline schema that is not a plausible JSON Schema
     LOOP-CAP-001     requested capability not in options.availableCapabilities (only when supplied)
     LOOP-BUDGET-001  external-effect node while a minimum budget dimension is absent
     LOOP-BUDGET-002  recursive subloop without a depth limit
     LOOP-VERIFY-001  destructive node with no compensation and no non-compensability acknowledgement
     LOOP-VERIFY-002  verified success required, but no verifier can produce it
     LOOP-COMPAT-001  node permitted targets disjoint from the definition's permitted target types
     LOOP-PKG-003     a value anywhere in the definition that fb-loop-canon-1 forbids (a fractional, non-finite or
                      out-of-range number, a lone surrogate, keys equal after NFC); objectId is its JSON Pointer
   Schema-layer additions the copied schema (additionalProperties: true on TimeoutPolicy) does not state, reported as
   code SCHEMA (no new registry code is invented; owner decision D4 governs code names):
     timeoutPolicy.graceSeconds   optional number of whole seconds, 0..MAX_GRACE_SECONDS (60); ERROR otherwise
     idempotencyMode PURE on a node whose sideEffectClass is EXTERNAL (PERSISTENT_LOCAL, EXTERNAL_VISIBLE, DESTRUCTIVE):
                                  WARNING (a PURE node is retried freely, so its external effect may be repeated)
   The other package-level rules (PKG, TEST, LINEAGE, ID-002, COMPAT-002) concern packages, installs and updates, not
   a bare definition, and are out of scope here. Findings are sorted deterministically (§19). */

import { loopDefinitionSchema, validationRules } from './schemas.js';
import { validate as validateSchema } from './jsonschema.js';
import { check as checkCondition, isSupportedLanguage, CONDITION_LANGUAGES } from './conditions.js';
import { SUPPORTED_GATEWAY_TYPES, gatewayTypeOf, isForkGateway } from './gateway.js';
import { placeholdersIn } from './params.js';
import { canonicalizationIssues } from './digest.js';
import { moneyBudgetConflict } from './budget.js';

/** Upper bound on timeoutPolicy.graceSeconds (the runner clamps to the same value; graph-runner.js MAX_GRACE_SECONDS). */
export const MAX_GRACE_SECONDS = 60;

export const RULESET_VERSION = validationRules.rulesetVersion;
/** Codes proposed for the v1.1 rule registry (owner decision D4 ratifies new codes there; not in the frozen v1 file). */
export const PROPOSED_RULES = Object.freeze({
  // D2 rounding ruling (2026-12-09): both money fields given and disagreeing; the stricter (smaller) cap is enforced
  'LOOP-BUDGET-003': Object.freeze({ code: 'LOOP-BUDGET-003', severity: 'WARNING', remediation: 'Keep one money field: budgets.cost.amountMinor (D2). The engine enforces the smaller of the two caps.' }),
});
const RULES = { ...PROPOSED_RULES, ...Object.fromEntries(validationRules.rules.map((r) => [r.code, r])) };
const EXTERNAL_EFFECTS = new Set(['PERSISTENT_LOCAL', 'EXTERNAL_VISIBLE', 'DESTRUCTIVE']);
const SEV_ORDER = { ERROR: 0, WARNING: 1, INFO: 2 };

function finding(code, message, extra = {}) {
  const rule = RULES[code];
  return { code, severity: rule ? rule.severity : 'ERROR', message, remediation: rule ? rule.remediation : undefined, ...extra };
}

/** Every edge the runner can follow: plain edges plus gateway outcome targets. */
export function successors(def) {
  const map = new Map();
  const add = (a, b) => { if (!map.has(a)) map.set(a, new Set()); map.get(a).add(b); };
  for (const e of def.edges || []) add(e.fromNodeId, e.toNodeId);
  return map;
}

function reachableFrom(start, succ) {
  const seen = new Set();
  const stack = [start];
  while (stack.length) {
    const n = stack.pop();
    if (seen.has(n)) continue;
    seen.add(n);
    for (const m of succ.get(n) || []) stack.push(m);
  }
  return seen;
}

/** Tarjan SCCs; returns components that contain a cycle (size>1, or a self-loop). */
function cyclicComponents(nodeIds, succ) {
  let index = 0; const idx = new Map(), low = new Map(), on = new Set(), stack = [], out = [];
  function strong(v) {
    idx.set(v, index); low.set(v, index); index++; stack.push(v); on.add(v);
    for (const w of succ.get(v) || []) {
      if (!idx.has(w)) { strong(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do { w = stack.pop(); on.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1 || (succ.get(v) || new Set()).has(v)) out.push(comp.reverse());
    }
  }
  for (const v of nodeIds) if (!idx.has(v)) strong(v);
  return out;
}

/** LOOP-GRAPH-004 (runtime-01): a cycle made only of passthrough nodes executes no step, so no step budget or step cap
 *  bounds it; the runtime visit cap would stop it, but the definition is rejected statically. Gateways are attached to
 *  edges in v2, so "gateway hops" are the edges between passthrough nodes and are covered here. Own function so the
 *  gateway rules (WP-03) and this rule do not touch the same code. */
function passthroughOnlyCycles(def, succ, out) {
  const pass = new Set((def.nodes || []).filter((n) => n?.config?.passthrough).map((n) => n.nodeId));
  if (!pass.size) return;
  const sub = new Map();
  for (const [a, bs] of succ) if (pass.has(a)) sub.set(a, new Set([...bs].filter((b) => pass.has(b))));
  for (const comp of cyclicComponents([...pass], sub)) {
    const path = [...comp, comp[0]].join(' -> ');
    out.push(finding('LOOP-GRAPH-004', `Cycle ${path} is made only of passthrough nodes: it executes no step, so no step budget bounds it.`, { objectType: 'edge', objectId: comp[0] }));
  }
}

/** LOOP-GRAPH-003 gateway rules added by WP-03 (owner decision D1; parity-06, runtime-07). Own function so the cycle
 *  rule (WP-04) and the numeric rule (WP-02) do not touch the same code.
 *  - An entry of `outcomes` with a null, empty or blank conditionExpression: an outcome must test something; the only
 *    unconditional way on is defaultOrTerminalFailurePath. (The runner would otherwise take it in priority order and
 *    shadow every later outcome.)
 *    A PARALLEL gateway's outcomes are the exception: they are all taken, so they carry no condition (WP-14).
 *  - `gatewayType` other than EXCLUSIVE, PARALLEL or INCLUSIVE (owner decision D7); a PARALLEL or INCLUSIVE gateway is
 *    checked by forkJoinRules.
 *  - `def.conditionLanguage` set to a language this engine does not evaluate. */
function gatewayConditionRules(def, gateways, out, succ = null, edges = []) {
  if (def.conditionLanguage != null && !isSupportedLanguage(def.conditionLanguage)) {
    out.push(finding('LOOP-GRAPH-003', `Condition language '${def.conditionLanguage}' is not supported (this engine evaluates ${CONDITION_LANGUAGES.join(', ')}).`, { objectType: 'definition', objectId: 'conditionLanguage' }));
  }
  for (const g of gateways) {
    const oid = { objectType: 'gateway', objectId: g.gatewayId };
    const type = gatewayTypeOf(g);
    if (!SUPPORTED_GATEWAY_TYPES.includes(type)) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' has gatewayType '${type}': the types are ${SUPPORTED_GATEWAY_TYPES.join(', ')}.`, oid));
    for (const o of Array.isArray(g.outcomes) ? g.outcomes : []) {
      if (!o || typeof o !== 'object') continue;
      const c = o.conditionExpression;
      const blank = c == null || (typeof c === 'string' && c.trim() === '');
      if (type === 'PARALLEL') { if (!blank) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' is PARALLEL: every branch is taken, so outcome '${o.label}' must not have a condition (use INCLUSIVE to take the branches whose condition holds).`, oid)); }
      else if (blank) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' outcome '${o.label}' has no condition: only the default path may be unconditional.`, oid));
    }
    if (isForkGateway(g) && succ) forkJoinRules(def, g, out, succ, edges);
  }
}

/** LOOP-GRAPH-003 fork/join structure of a PARALLEL or INCLUSIVE gateway (WP-14, owner decision D7). The engine runs
 *  block-structured fork/join: every branch starts at an outcome's target and ends at the gateway's `joinNodeId`, where
 *  the token waits for all activated branches. So:
 *  - `joinNodeId` names a node other than the forking node;
 *  - every branch reaches the join, and no branch reaches a terminal node or loops back to the forking node without
 *    passing the join (a token must not leave its branch);
 *  - two branches of one gateway share no node before the join (each node runs in one branch, so its output and
 *    replay are unambiguous);
 *  - `maxParallel`, when present, is a whole number of at least 1.
 *  Every finding is reported on the gateway. A cycle inside a branch is allowed (it is bounded like any other). */
function forkJoinRules(def, g, out, succ, edges) {
  const oid = { objectType: 'gateway', objectId: g.gatewayId };
  const nodeIds = new Set((def.nodes || []).map((n) => n?.nodeId));
  const terminals = new Set(listOf(def.terminalNodeIds));
  const type = gatewayTypeOf(g);
  const src = edges.find((e) => e.gatewayId === g.gatewayId)?.fromNodeId ?? null;
  const join = g.joinNodeId;
  if ('maxParallel' in g && g.maxParallel != null && !(Number.isInteger(g.maxParallel) && g.maxParallel >= 1)) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' has maxParallel ${JSON.stringify(g.maxParallel)}: it must be a whole number of at least 1.`, oid));
  if (typeof join !== 'string' || !nodeIds.has(join)) {
    out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' is ${type} but declares no joinNodeId that is a node: the branches have nowhere to meet.`, oid));
    return;
  }
  if (join === src) { out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' joins at its own forking node '${join}'.`, oid)); return; }
  const branches = [...mapsOf(g.outcomes), ...(type === 'INCLUSIVE' && g.defaultOrTerminalFailurePath ? [g.defaultOrTerminalFailurePath] : [])].filter((o) => o && nodeIds.has(o.targetNodeId));
  const owner = new Map();
  for (const o of branches) {
    const region = new Set(); let reachesJoin = false; const stack = [o.targetNodeId];
    while (stack.length) {
      const id = stack.pop();
      if (id === join) { reachesJoin = true; continue; }
      if (region.has(id)) continue;
      region.add(id);
      for (const nx of succ.get(id) || []) stack.push(nx);
    }
    const label = `'${o.label}'`;
    if (!reachesJoin) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' branch ${label} never reaches its join '${join}'.`, oid));
    const term = [...region].find((id) => terminals.has(id));
    if (term) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' branch ${label} reaches terminal '${term}' before its join '${join}'.`, oid));
    if (src && region.has(src)) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' branch ${label} loops back to the forking node '${src}' without passing its join '${join}'.`, oid));
    for (const id of region) {
      if (owner.has(id) && owner.get(id) !== o.label) { out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' branches '${owner.get(id)}' and '${o.label}' share node '${id}' before the join.`, oid)); break; }
      owner.set(id, o.label);
    }
  }
}

/** The schema-layer additions listed in the header (graceSeconds bound, PURE on an EXTERNAL node). */
function schemaExtras(def, out) {
  def.nodes.forEach((n, i) => {
    if (!n || typeof n !== 'object') return;
    const tp = n.timeoutPolicy;
    if (tp && typeof tp === 'object' && 'graceSeconds' in tp && tp.graceSeconds !== null) {
      const g = tp.graceSeconds; const path = `/nodes/${i}/timeoutPolicy/graceSeconds`;
      if (typeof g !== 'number' || !Number.isFinite(g) || g < 0 || g > MAX_GRACE_SECONDS) {
        out.push({ code: 'SCHEMA', layer: 'schema', severity: 'ERROR', path, objectType: 'node', objectId: n.nodeId,
          message: `${path}: graceSeconds must be a number from 0 to ${MAX_GRACE_SECONDS} (got ${JSON.stringify(g)}); a long grace window delays a timed-out attempt's retry or stop.` });
      }
    }
    if (n.idempotencyMode === 'PURE' && EXTERNAL_EFFECTS.has(n.sideEffectClass)) {
      const path = `/nodes/${i}/idempotencyMode`;
      out.push({ code: 'SCHEMA', layer: 'schema', severity: 'WARNING', path, objectType: 'node', objectId: n.nodeId,
        message: `${path}: node '${n.nodeId}' declares idempotencyMode PURE but sideEffectClass ${n.sideEffectClass}; a PURE node is retried freely, so its external effect may be repeated. Use IDEMPOTENT_WITH_KEY or NOT_IDEMPOTENT.` });
    }
  });
}

function plausibleSchema(s, path, out) {
  if (s === true || s === false) return;
  if (!s || typeof s !== 'object' || Array.isArray(s)) { out.push(`${path}: not an object`); return; }
  const types = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];
  if (s.type !== undefined) {
    for (const t of Array.isArray(s.type) ? s.type : [s.type]) if (!types.includes(t)) out.push(`${path}/type: unknown type '${t}'`);
  }
  if (s.required !== undefined && !(Array.isArray(s.required) && s.required.every((x) => typeof x === 'string'))) out.push(`${path}/required: must be an array of strings`);
  if (s.properties !== undefined) {
    if (!s.properties || typeof s.properties !== 'object' || Array.isArray(s.properties)) out.push(`${path}/properties: must be an object`);
    else for (const [k, v] of Object.entries(s.properties)) plausibleSchema(v, `${path}/properties/${k}`, out);
  }
  if (s.items !== undefined) plausibleSchema(s.items, `${path}/items`, out);
}

// A field of the wrong type is a schema finding, never a throw: the rules read arrays the way Validate.kt reads them (`as? List`,
// `maps(...)`): not an array -> empty; an array of objects keeps only the objects (w2fix-b, verify:parity minor 2).
const listOf = (x) => (Array.isArray(x) ? x : []);
const mapsOf = (x) => listOf(x).filter((o) => o && typeof o === 'object' && !Array.isArray(o));

/**
 * @param {object} def  a LoopDefinition v2
 * @param {object} [options]
 * @param {Iterable<string>} [options.availableCapabilities]  enables LOOP-CAP-001
 * @param {boolean} [options.schemaOnly]
 * @returns {{ valid: boolean, rulesetVersion: string, findings: object[], errors: number, warnings: number }}
 */
export function validateDefinition(def, options = {}) {
  const findings = [];
  for (const e of validateSchema(loopDefinitionSchema, def)) {
    findings.push({ code: 'SCHEMA', layer: 'schema', severity: 'ERROR', message: `${e.path}: ${e.message}`, path: e.path });
  }
  const structurallyUsable = def && typeof def === 'object' && Array.isArray(def.nodes) && Array.isArray(def.edges ?? []);
  if (structurallyUsable) schemaExtras(def, findings);
  if (structurallyUsable && !options.schemaOnly) semantic(def, options, findings);
  if (!options.schemaOnly) numberPolicy(def, findings);

  findings.sort((a, b) =>
    (SEV_ORDER[a.severity] - SEV_ORDER[b.severity]) || String(a.code).localeCompare(String(b.code)) ||
    String(a.objectId ?? a.path ?? '').localeCompare(String(b.objectId ?? b.path ?? '')) || a.message.localeCompare(b.message));
  const errors = findings.filter((f) => f.severity === 'ERROR').length;
  return { valid: errors === 0, rulesetVersion: RULESET_VERSION, findings, errors, warnings: findings.filter((f) => f.severity === 'WARNING').length };
}

function semantic(def, options, out) {
  const nodes = mapsOf(def.nodes);
  const edges = mapsOf(def.edges);
  const gateways = mapsOf(def.gateways);
  const nodeIds = new Set(nodes.map((n) => n.nodeId));
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));

  // ---- LOOP-ID-001
  const dup = (items, key, objectType) => {
    const seen = new Set();
    for (const it of items) {
      const id = it?.[key];
      if (id == null) continue;
      if (seen.has(id)) out.push(finding('LOOP-ID-001', `Duplicate identity '${id}' used by more than one ${objectType}.`, { objectType, objectId: id }));
      seen.add(id);
    }
  };
  dup(nodes, 'nodeId', 'node'); dup(edges, 'edgeId', 'edge'); dup(gateways, 'gatewayId', 'gateway');
  dup(mapsOf(def.bindingSlots), 'slotId', 'slot'); dup(mapsOf(def.verificationPolicy?.verifiers), 'verifierId', 'verifier');

  // ---- LOOP-GRAPH-001 (start, terminals, dangling refs)
  let startOk = true;
  if (!nodeIds.has(def.startNodeId)) { startOk = false; out.push(finding('LOOP-GRAPH-001', `Missing explicit start node: startNodeId '${def.startNodeId}' is not a node.`, { objectType: 'definition', objectId: String(def.startNodeId) })); }
  const terminals = listOf(def.terminalNodeIds).filter((t) => typeof t === 'string');
  for (const t of terminals) if (!nodeIds.has(t)) out.push(finding('LOOP-GRAPH-001', `Terminal node '${t}' is not a node.`, { objectType: 'definition', objectId: t }));
  for (const e of edges) {
    if (!nodeIds.has(e.fromNodeId)) out.push(finding('LOOP-GRAPH-001', `Edge '${e.edgeId}' starts at unknown node '${e.fromNodeId}'.`, { objectType: 'edge', objectId: e.edgeId }));
    if (!nodeIds.has(e.toNodeId)) out.push(finding('LOOP-GRAPH-001', `Edge '${e.edgeId}' points at unknown node '${e.toNodeId}'.`, { objectType: 'edge', objectId: e.edgeId }));
  }
  const succ = successors({ edges });
  // gateway outcome targets also count as control flow
  for (const g of gateways) {
    const src = edges.find((e) => e.gatewayId === g.gatewayId)?.fromNodeId;
    if (src != null) for (const o of [...mapsOf(g.outcomes), g.defaultOrTerminalFailurePath].filter((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      if (!succ.has(src)) succ.set(src, new Set()); succ.get(src).add(o.targetNodeId);
    }
  }
  let reach = new Set();
  if (startOk) {
    reach = reachableFrom(def.startNodeId, succ);
    if (terminals.length && !terminals.some((t) => reach.has(t))) out.push(finding('LOOP-GRAPH-001', 'No terminal node is reachable from the start node.', { objectType: 'definition' }));
    // ---- LOOP-GRAPH-002
    for (const n of nodes) if (!reach.has(n.nodeId)) out.push(finding('LOOP-GRAPH-002', `Node '${n.nodeId}' is unreachable from the start node.`, { objectType: 'node', objectId: n.nodeId }));
  }

  // ---- LOOP-GRAPH-003 (gateways + ambiguity)
  const gwById = new Map(gateways.map((g) => [g.gatewayId, g]));
  const bySource = new Map();
  for (const e of edges) { if (!bySource.has(e.fromNodeId)) bySource.set(e.fromNodeId, []); bySource.get(e.fromNodeId).push(e); }
  for (const [src, es] of bySource) {
    const gated = es.filter((e) => e.gatewayId);
    const plain = es.filter((e) => !e.gatewayId);
    if (gated.length && plain.length) out.push(finding('LOOP-GRAPH-003', `Node '${src}' mixes gateway edges and plain edges: ambiguous exits.`, { objectType: 'node', objectId: src }));
    else if (plain.length > 1) out.push(finding('LOOP-GRAPH-003', `Node '${src}' has ${plain.length} plain outgoing edges with no gateway: ambiguous exits.`, { objectType: 'node', objectId: src }));
    const gids = [...new Set(gated.map((e) => e.gatewayId))];
    if (gids.length > 1) out.push(finding('LOOP-GRAPH-003', `Node '${src}' routes through more than one gateway (${gids.join(', ')}).`, { objectType: 'node', objectId: src }));
  }
  for (const e of edges) if (e.gatewayId && !gwById.has(e.gatewayId)) out.push(finding('LOOP-GRAPH-003', `Edge '${e.edgeId}' references undefined gateway '${e.gatewayId}'.`, { objectType: 'edge', objectId: e.edgeId }));
  for (const g of gateways) {
    const gEdges = edges.filter((e) => e.gatewayId === g.gatewayId);
    const sources = new Set(gEdges.map((e) => e.fromNodeId));
    const oid = { objectType: 'gateway', objectId: g.gatewayId };
    if (!gEdges.length) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' is not attached to any edge.`, oid));
    if (sources.size > 1) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' is attached to edges from more than one node.`, oid));
    if (g.exhaustive === false && !g.defaultOrTerminalFailurePath) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' is not exhaustive and declares no default or terminal-failure path.`, oid));
    const outs = mapsOf(g.outcomes);
    const all = [...outs, g.defaultOrTerminalFailurePath].filter(Boolean);
    const labels = new Set();
    for (const o of all) {
      if (labels.has(o.label)) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' has two outcomes labelled '${o.label}'.`, oid));
      labels.add(o.label);
      if (!nodeIds.has(o.targetNodeId)) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' outcome '${o.label}' targets unknown node '${o.targetNodeId}'.`, oid));
      else if (gEdges.length && !gEdges.some((e) => e.toNodeId === o.targetNodeId)) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' outcome '${o.label}' has no matching edge to '${o.targetNodeId}'.`, oid));
      if (o.conditionExpression != null && o.conditionExpression !== '') {
        const c = checkCondition(o.conditionExpression);
        if (!c.ok) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' outcome '${o.label}' has an invalid condition: ${c.error}.`, oid));
      }
    }
    if (outs.length > 1 && !isForkGateway(g)) { // a fork takes every (matching) branch: priority orders nothing (WP-14)
      const prios = outs.map((o) => o.priority);
      if (prios.some((p) => p == null)) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' has several outcomes but not all declare a priority: ambiguous order.`, oid));
      else if (new Set(prios).size !== prios.length) out.push(finding('LOOP-GRAPH-003', `Gateway '${g.gatewayId}' has outcomes sharing a priority: ambiguous order.`, oid));
    }
  }

  gatewayConditionRules(def, gateways, out, succ, edges); // WP-03, WP-14

  // ---- LOOP-GRAPH-004 (cycles)
  const comps = cyclicComponents([...nodeIds], succ);
  const stepsBound = Number.isInteger(def.budgets?.steps) && def.budgets.steps >= 1;
  const toTerminal = (from) => terminals.some((t) => reachableFrom(from, succ).has(t));
  for (const comp of comps) {
    const path = [...comp, comp[0]].join(' -> ');
    if (!stepsBound) out.push(finding('LOOP-GRAPH-004', `Cycle ${path} has no statically visible bound (budgets.steps is missing or invalid).`, { objectType: 'edge', objectId: comp[0] }));
    else if (!comp.some(toTerminal)) out.push(finding('LOOP-GRAPH-004', `Cycle ${path} has no way out: no node on it can reach a terminal node.`, { objectType: 'edge', objectId: comp[0] }));
  }
  passthroughOnlyCycles(def, succ, out);

  // ---- LOOP-SCHEMA-001 / 002
  const declared = def.inputSchema?.location === 'INLINE' && def.inputSchema.inlineSchema && typeof def.inputSchema.inlineSchema.properties === 'object'
    ? new Set(Object.keys(def.inputSchema.inlineSchema.properties)) : null;
  if (declared) {
    const used = [{ where: 'objective', text: def.objective }, ...nodes.map((n) => ({ where: `node ${n.nodeId}`, text: n.config?.systemPrompt }))];
    for (const u of used) for (const k of placeholdersIn(u.text)) {
      if (!declared.has(k)) out.push(finding('LOOP-SCHEMA-001', `Required parameter '${k}' is unbound at ${u.where}.`, { objectType: u.where === 'objective' ? 'definition' : 'node', objectId: k }));
    }
  }
  for (const key of ['inputSchema', 'outputSchema']) {
    const ref = def[key];
    if (ref?.location === 'INLINE' && ref.inlineSchema != null) {
      const probs = []; plausibleSchema(ref.inlineSchema, key, probs);
      for (const p of probs) out.push(finding('LOOP-SCHEMA-002', `Schema at '${p}' is not valid JSON Schema.`, { objectType: 'schema', objectId: key }));
    }
  }

  // ---- LOOP-CAP-001
  if (options.availableCapabilities) {
    const avail = new Set(options.availableCapabilities);
    for (const n of nodes) for (const c of n.requestedCapabilities || []) {
      if (!avail.has(c)) out.push(finding('LOOP-CAP-001', `Node '${n.nodeId}' requests capability '${c}', which is unavailable or prohibited on this target/flavor.`, { objectType: 'node', objectId: n.nodeId }));
    }
  }

  // ---- LOOP-BUDGET-001 / 002
  const b = def.budgets || {};
  const missingDims = [];
  if (!(Number.isInteger(b.steps) && b.steps >= 1)) missingDims.push('steps');
  if (typeof b.wallClockSeconds !== 'number') missingDims.push('wallClockSeconds');
  if (typeof b.tokens !== 'number') missingDims.push('tokens');
  if (!b.cost || !(Number.isSafeInteger(b.cost.amountMinor) || typeof b.cost.amount === 'number' || typeof b.cost.amount === 'string')) missingDims.push('cost'); // D2: amountMinor, or the legacy amount
  if (typeof b.toolCalls !== 'number') missingDims.push('toolCalls');
  for (const n of nodes) {
    if (EXTERNAL_EFFECTS.has(n.sideEffectClass) && missingDims.length) out.push(finding('LOOP-BUDGET-001', `External-effect node '${n.nodeId}' declares no budget dimension (missing: ${missingDims.join(', ')}).`, { objectType: 'node', objectId: n.nodeId }));
    if (n.category === 'BOUNDED_SUBLOOP' && !(Number.isInteger(n.maxRecursionDepth) && n.maxRecursionDepth >= 1)) out.push(finding('LOOP-BUDGET-002', `Recursive subloop at '${n.nodeId}' has no statically visible depth limit.`, { objectType: 'node', objectId: n.nodeId }));
  }

  // ---- LOOP-BUDGET-003 (proposed v1.1, D2): amountMinor and the legacy amount disagree; the stricter cap is enforced
  const conflict = moneyBudgetConflict(def);
  if (conflict) out.push(finding('LOOP-BUDGET-003', `budgets.cost declares amountMinor ${conflict.amountMinor} and amount ${def.budgets.cost.amount} (${conflict.amountAsMinor} minor units of ${conflict.currency}); they disagree, so the stricter cap of ${conflict.effective} is enforced.`, { objectType: 'definition', objectId: 'budgets' }));

  // ---- LOOP-VERIFY-001 / 002
  for (const n of nodes) {
    const c = n.compensation;
    if (n.sideEffectClass === 'DESTRUCTIVE' && !(c && (c.compensable === true || c.nonCompensabilityAcknowledged === true))) {
      out.push(finding('LOOP-VERIFY-001', `Destructive path through '${n.nodeId}' has no compensation behavior and no explicit non-compensability acknowledgement.`, { objectType: 'node', objectId: n.nodeId }));
    }
  }
  const vp = def.verificationPolicy;
  if (vp) {
    const verifierNodes = nodes.filter((n) => n.category === 'VERIFIER');
    const requiredRefs = mapsOf(vp.verifiers).filter((v) => v.requiredForSuccess);
    if (vp.requireVerificationForSuccess && !requiredRefs.length && !verifierNodes.some((n) => n.verificationRequirements?.requiredForSuccess)) {
      out.push(finding('LOOP-VERIFY-002', 'Verified success is required but no verifier is marked requiredForSuccess.', { objectType: 'definition', objectId: 'verificationPolicy' }));
    }
    for (const v of requiredRefs) {
      if (!verifierNodes.some((n) => verifierMatches(v, n))) out.push(finding('LOOP-VERIFY-002', `Verifier '${v.verifierId}' (requiredForSuccess=true) has no VERIFIER node that can produce a result for it.`, { objectType: 'definition', objectId: v.verifierId }));
    }
  }

  // ---- LOOP-COMPAT-001
  const list = (x) => (Array.isArray(x) ? x : []); // a malformed field is a schema finding, never a throw (as Validate.kt's `as? List`)
  const permitted = new Set(list(def.executionTargetConstraints?.permittedTargetTypes));
  if (permitted.size) for (const n of nodes) {
    const nt = list(n.permittedExecutionTargets);
    if (nt.length && !nt.some((t) => permitted.has(t))) out.push(finding('LOOP-COMPAT-001', `Target constraint at node '${n.nodeId}' cannot be satisfied by any declared execution target class.`, { objectType: 'node', objectId: n.nodeId }));
  }
  void byId;
}

/** LOOP-PKG-003 over the whole definition (canonicalization.v1.json numberPolicy: "a validator encountering a bare
 *  JSON number with a '.', 'e', or 'E' in it anywhere under definition.json MUST reject"). Excluded presentation keys
 *  are checked too: packageContentDigest canonicalizes definition.json whole. */
function numberPolicy(def, out) {
  for (const i of canonicalizationIssues(def)) {
    out.push(finding('LOOP-PKG-003', `Path or canonicalization error at '${i.path || '/'}': ${i.detail}.`, { objectType: 'definition', objectId: i.path || '/', path: i.path || '/' }));
  }
}

/** A VERIFIER node N can satisfy verifier reference V when N.nodeId == V.verifierId, N.nodeId ∈ V.appliesToNodeIds,
 *  or V.verifierId ∈ N.verificationRequirements.verifierIds. */
export function verifierMatches(v, node) {
  return node.nodeId === v.verifierId || listOf(v.appliesToNodeIds).includes(node.nodeId) ||
    listOf(node.verificationRequirements?.verifierIds).includes(v.verifierId);
}

/** Convenience used by tests and UIs: findings grouped by node/edge/gateway id for inspector badges. */
export function findingsByObject(report) {
  const map = new Map();
  for (const f of report.findings) { const k = f.objectId; if (k == null) continue; if (!map.has(k)) map.set(k, []); map.get(k).push(f); }
  return map;
}

/** Required-verifier evaluation for a run that reached a terminal node (§9 rows SUCCEEDED_*). */
export function evaluateVerification(def, verifierResults) {
  const nodes = new Map((def.nodes || []).map((n) => [n.nodeId, n]));
  const required = [];
  for (const v of mapsOf(def.verificationPolicy?.verifiers)) if (v.requiredForSuccess) {
    const matching = [...nodes.values()].filter((n) => n.category === 'VERIFIER' && verifierMatches(v, n));
    required.push({ id: v.verifierId, nodeIds: matching.map((n) => n.nodeId) });
  }
  for (const n of nodes.values()) if (n.category === 'VERIFIER' && n.verificationRequirements?.requiredForSuccess && !required.some((r) => r.nodeIds.includes(n.nodeId))) {
    required.push({ id: n.nodeId, nodeIds: [n.nodeId] });
  }
  const results = required.map((r) => ({ ...r, passed: r.nodeIds.length > 0 && r.nodeIds.some((id) => verifierResults[id]?.passed) }));
  return { required: results, allPassed: results.length > 0 && results.every((r) => r.passed) };
}

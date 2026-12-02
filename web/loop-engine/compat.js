/* compat.js: can THIS app run THIS loop? A loop is one format everywhere, but an app only has some of the things a loop may use: the steps
   (typed slots) it can run, the capabilities it provides, the node categories it supports, the engine it ships, and a model bound or not.
   `evaluateCompatibility` compares a LoopDefinition v2 with an app's PROFILE and answers with the outcome levels of LOOP_COMPATIBILITY_CONTRACT §3,
   per node, so a person sees what would not work and why instead of finding out mid-run.

   Covered here: the schema, engine, node-type, capability and model-binding parts of axes 1 to 5 of that contract. Not covered (the profile
   has no place for them yet): execution target, platform and distribution, device, resource and policy; a result from this module says
   `axes` so nothing reads as more than it is.

   MCP. Loops never name MCP servers: they ask for capability IDs (registry: fb.*; an app may add its own under fb.<app>., e.g. fb.forge.ops_apply). An app's
   profile says which capabilities it provides; `profileFromServers` derives that from the MCP servers (or any tool providers) the person has
   connected, using the capability IDs each server DECLARES it provides, so a connected server enables exactly what it declares and nothing is
   guessed from tool names. Connect a server, rebuild the profile, evaluate again.

   Profile: { app, engineVersion, categories: [category], slots: [slotId], capabilities: [id], models: { <bindingSlotId>: bool } | bool, loopSchemas: [2] } */

export const OUTCOMES = ['COMPATIBLE', 'COMPATIBLE_WITH_BINDINGS', 'DEGRADED', 'BLOCKED', 'UNSUPPORTED'];
export const AXES_COVERED = ['schema', 'engine', 'node-type', 'capability', 'model-class (binding presence only)'];
const semver = (s) => String(s || '0').split('.').map((x) => parseInt(x, 10) || 0);
const cmp = (a, b) => { const x = semver(a), y = semver(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1; } return 0; };

/** The profile's capabilities from connected providers: servers = [{ id, name?, provides: [capabilityId], tools?: [string] }]. */
export function profileFromServers({ app, engineVersion = '1.0.0', categories, slots, capabilities = [], models = false, servers = [], loopSchemas = [2] }) {
  const provided = new Set(capabilities); const byCap = {};
  for (const s of servers) for (const c of s.provides || []) { provided.add(c); (byCap[c] = byCap[c] || []).push(s.id); }
  return { app, engineVersion, categories: [...categories], slots: [...slots], capabilities: [...provided].sort(), models, loopSchemas, providers: byCap };
}

const finding = (code, severity, node, requirement, observed, remediation, extra = {}) => ({ code, severity, node, requirement, observed, remediation, ...extra });

/**
 * { outcome, findings, perNode: { nodeId: 'ok' | 'missing' | 'degraded' }, runnable: bool, axes } for a definition against a profile.
 * Optional nodes: `node.config.optional === true` means the loop is still meaningful without that node (and it has at most one way out: a
 * step that decides where the loop goes is never optional); a missing optional node makes the
 * outcome DEGRADED (see `withoutUnavailable` for the loop that would run) instead of BLOCKED or UNSUPPORTED.
 */
export function evaluateCompatibility(def, profile) {
  const findings = [], perNode = {}; const lvl = { unsupported: false, blocked: false, degraded: false, bindings: false };
  const has = (arr, v) => (arr || []).includes(v);
  // axis 1: schema
  const schemaOk = def && Array.isArray(def.nodes) && Array.isArray(def.edges);
  if (!schemaOk) return { outcome: 'UNSUPPORTED', findings: [finding('LOOP-COMPAT-SCHEMA', 'ERROR', null, 'a LoopDefinition v2', 'not a loop definition', 'ask for a loop file exported from an app', { remediationType: 'REBUILD_PACKAGE' })], perNode, runnable: false, axes: AXES_COVERED };
  // axis 2: engine
  if (def.minEngineVersion && cmp(def.minEngineVersion, profile.engineVersion) > 0) { lvl.unsupported = true; findings.push(finding('LOOP-COMPAT-ENGINE', 'ERROR', null, `engine ${def.minEngineVersion} or newer`, `this app has ${profile.engineVersion}`, 'update the app', { remediationType: 'UPDATE_APP' })); }
  if (def.maxEngineVersion && cmp(def.maxEngineVersion, profile.engineVersion) < 0) { lvl.unsupported = true; findings.push(finding('LOOP-COMPAT-ENGINE', 'ERROR', null, `engine up to ${def.maxEngineVersion}`, `this app has ${profile.engineVersion}`, 'ask the author for a version built for this engine', { remediationType: 'REBUILD_PACKAGE' })); }
  for (const n of def.nodes) {
    perNode[n.nodeId] = 'ok'; const fanOut = def.edges.filter((e) => e.fromNodeId === n.nodeId).length > 1; /* a step that decides where the loop goes cannot be left out */ const optional = !!(n.config && n.config.optional) && !fanOut, name = (n.config && n.config.name) || n.nodeId, slot = n.implementation && n.implementation.slotId;
    let missing = null;
    // axis 3: node type (category, then the typed slot the app has an executor for)
    if (!has(profile.categories, n.category)) missing = finding('LOOP-COMPAT-NODE', 'ERROR', n.nodeId, `node category ${n.category}`, `${profile.app} has no ${n.category} nodes`, 'use this loop in an app that has them', { remediationType: 'USE_OTHER_APP', unrecoverable: true });
    else if (n.implementation && n.implementation.kind === 'TYPED_SLOT' && !has(profile.slots, slot)) missing = finding('LOOP-COMPAT-NODE', 'ERROR', n.nodeId, `the step "${slot}" (${name})`, `${profile.app} cannot run that step`, 'the loop was made for another app; use it there', { remediationType: 'USE_OTHER_APP', unrecoverable: true });
    // axis 4: capabilities
    const lacking = (n.requestedCapabilities || []).filter((c) => !has(profile.capabilities, c));
    if (!missing && lacking.length) missing = finding('LOOP-COMPAT-CAPABILITY', 'ERROR', n.nodeId, `capabilities ${lacking.join(', ')} (${name})`, `${profile.app} does not provide ${lacking.length === 1 ? 'it' : 'them'}`, `connect a server or provider that provides ${lacking.join(', ')}`, { remediationType: 'CONNECT_PROVIDER', capabilities: lacking });
    if (missing) {
      if (optional) { lvl.degraded = true; perNode[n.nodeId] = 'degraded'; findings.push({ ...missing, severity: 'WARNING', degraded: true, remediation: `${name} is optional: the loop runs without it. ${missing.remediation}` }); }
      else { perNode[n.nodeId] = 'missing'; if (missing.unrecoverable) lvl.unsupported = true; else lvl.blocked = true; findings.push(missing); }
    }
  }
  for (const c of def.requiredCapabilities || []) if (!has(profile.capabilities, c)) { lvl.blocked = true; findings.push(finding('LOOP-COMPAT-CAPABILITY', 'ERROR', null, `capability ${c}`, `${profile.app} does not provide it`, `connect a server or provider that provides ${c}`, { remediationType: 'CONNECT_PROVIDER', capabilities: [c] })); }
  // axis 5 (presence only): a required MODEL binding slot with no model bound
  for (const b of def.bindingSlots || []) if (b.kind === 'MODEL' && b.required) {
    const bound = profile.models === true || (profile.models && profile.models[b.slotId]);
    if (!bound) { lvl.bindings = true; findings.push(finding('LOOP-COMPAT-BINDING', 'WARNING', null, `a model for "${b.slotId}"`, 'none is set up', 'pick a model in Settings (a key, a local server or the device model)', { remediationType: 'BIND_SLOT', slotId: b.slotId })); }
  }
  const outcome = lvl.unsupported ? 'UNSUPPORTED' : lvl.blocked ? 'BLOCKED' : lvl.degraded ? 'DEGRADED' : lvl.bindings ? 'COMPATIBLE_WITH_BINDINGS' : 'COMPATIBLE';
  return { outcome, findings, perNode, runnable: outcome === 'COMPATIBLE' || outcome === 'COMPATIBLE_WITH_BINDINGS' || outcome === 'DEGRADED', axes: AXES_COVERED };
}

/**
 * The loop that would actually run on this app: optional nodes the app cannot run are removed and the wires through them closed up
 * (what led in now leads to what it led to, keeping the entry's test). Throws when a required node is missing. The original is untouched.
 */
export function withoutUnavailable(def, report) {
  const out = JSON.parse(JSON.stringify(def));
  if (Object.values(report.perNode).includes('missing')) throw new Error('a required step is not available in this app');
  for (const [id, st] of Object.entries(report.perNode)) {
    if (st !== 'degraded') continue;
    const ins = out.edges.filter((e) => e.toNodeId === id), outs = out.edges.filter((e) => e.fromNodeId === id && e.toNodeId !== id);
    out.edges = out.edges.filter((e) => e.fromNodeId !== id && e.toNodeId !== id);
    for (const g of out.gateways || []) { // a gateway outcome that led to the removed node leads to what it led to
      const next = outs[0] && outs[0].toNodeId;
      for (const o of g.outcomes) if (o.targetNodeId === id && next) o.targetNodeId = next;
      if (g.defaultOrTerminalFailurePath && g.defaultOrTerminalFailurePath.targetNodeId === id && next) g.defaultOrTerminalFailurePath.targetNodeId = next;
    }
    for (const a of ins) for (const b of outs.slice(0, 1)) out.edges.push({ edgeId: `${a.edgeId}-${b.edgeId}`, fromNodeId: a.fromNodeId, toNodeId: b.toNodeId, label: a.label, gatewayId: a.gatewayId || null });
    out.nodes = out.nodes.filter((n) => n.nodeId !== id);
    const used = new Set(out.edges.map((e) => e.gatewayId).filter(Boolean)); out.gateways = (out.gateways || []).filter((g) => used.has(g.gatewayId));
  }
  return out;
}

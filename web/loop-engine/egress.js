/* Tool egress preflight (WP-17b; review findings runtime-16, parity-09). Port of Fonebrew's RunPlan / RunConfirmation
   and GraphRunner's call-time host re-check, reshaped as a capability-scoped TYPED_TOOL preflight on LoopDefinition v2.

   The engine never calls a tool and never touches the network itself: the host supplies a tool registry describing
   what each tool would do, and the user's confirmation of that plan. With a registry the run driver
     - at PREFLIGHT computes the plan (every TYPED_TOOL node, its tool, the hosts it would contact) and refuses to start
       when a tool is unknown (`unsupported in this version`), its arguments are invalid, or a tool or host is not
       covered by the confirmation (`egress not confirmed`): the run ends FAILED_SAFE before any step runs;
     - re-checks before every tool dispatch that the hosts that node is about to contact are confirmed, whatever path
       led there (defence in depth): a gap stops the run STOPPED_POLICY.
   Without a registry nothing changes (the host's executors own egress, as before). A registry with no confirmation is
   the Kotlin default: a loop with any tool node refuses to start.

   Host interfaces (plain objects; all synchronous and pure):
     registry   { find(toolId) -> Tool | null }            or a plain map { [toolId]: Tool }
     Tool       { sideEffect: 'NONE' | 'LOCAL' | 'NETWORK' | ..., hosts(args) -> string[], validate?(args) -> string | null,
                  summarize?(args) -> string }
     confirmation { toolIds: string[] | Set, hosts: string[] | Set }   (null = nothing confirmed)

   A node's tool id is `config.tool` (BpmnGraph-mapped tool nodes), else `implementation.capabilityId`, else the
   `implementation.slotId` without a `tool:` prefix, else the nodeId. Its arguments are `config.args` (string values)
   with `${param}`s substituted (params.js). */

import { substitute } from './params.js';

export const EGRESS_NOT_CONFIRMED = 'egress not confirmed';
export const UNSUPPORTED_TOOL = 'unsupported in this version';

/** True for a node the egress preflight covers. */
export const isToolNode = (node) => node?.category === 'TYPED_TOOL';

/** The tool id a TYPED_TOOL node names (see the header). */
export function toolIdOf(node) {
  const c = node?.config;
  if (c && typeof c.tool === 'string' && c.tool.trim()) return c.tool;
  const impl = node?.implementation || {};
  if (typeof impl.capabilityId === 'string' && impl.capabilityId) return impl.capabilityId;
  if (typeof impl.slotId === 'string' && impl.slotId) return impl.slotId.startsWith('tool:') ? impl.slotId.slice(5) : impl.slotId;
  return node?.nodeId ?? null;
}

/** The node's raw arguments (`config.args`), every value as a string. */
export function rawToolArgs(node) {
  const a = node?.config?.args;
  const out = {};
  if (a && typeof a === 'object' && !Array.isArray(a)) for (const [k, v] of Object.entries(a)) out[k] = v == null ? '' : String(v);
  return out;
}

/** The node's arguments with `${param}`s substituted. */
export function toolArgs(node, params = {}) {
  const out = {};
  for (const [k, v] of Object.entries(rawToolArgs(node))) out[k] = substitute(v, params);
  return out;
}

/** Looks a tool up in a registry ({find} or a plain map). */
export function findTool(registry, toolId) {
  if (!registry || toolId == null) return null;
  if (typeof registry.find === 'function') return registry.find(toolId) || null;
  return Object.prototype.hasOwnProperty.call(registry, toolId) ? registry[toolId] || null : null;
}

const hostsOf = (tool, args) => {
  const h = typeof tool.hosts === 'function' ? tool.hosts(args) : tool.hosts;
  return Array.isArray(h) ? h.map(String) : [];
};
const asSet = (x) => (x instanceof Set ? x : new Set(Array.isArray(x) ? x : []));
const uniq = (xs) => [...new Set(xs)];

/** RunPlan.of: what the run WOULD do beyond calling models, computed from the definition and params before any step.
 *  -> { toolUses: [{nodeId, nodeName, toolId, sideEffect, hosts, argsSummary}], unsupported: [{nodeId, toolId}],
 *       invalid: [{nodeId, message}], toolIds, hosts, usesNetwork, isEmpty } */
export function planRun(def, registry, params = {}) {
  const toolUses = []; const unsupported = []; const invalid = [];
  for (const n of def?.nodes || []) {
    if (!isToolNode(n)) continue;
    const toolId = toolIdOf(n);
    const tool = findTool(registry, toolId);
    if (!tool) { unsupported.push({ nodeId: n.nodeId, toolId }); continue; }
    const args = toolArgs(n, params);
    let err = null;
    try { err = typeof tool.validate === 'function' ? tool.validate(args) : null; } catch (e) { err = `arguments rejected (${e?.name || 'Error'})`; }
    if (err) { invalid.push({ nodeId: n.nodeId, message: String(err) }); continue; }
    toolUses.push({
      nodeId: n.nodeId, nodeName: (n.config?.name || '').trim() || n.nodeId, toolId, sideEffect: tool.sideEffect ?? 'NONE',
      hosts: hostsOf(tool, args), argsSummary: typeof tool.summarize === 'function' ? String(tool.summarize(args)) : '',
    });
  }
  const toolIds = uniq(toolUses.map((u) => u.toolId));
  const hosts = uniq(toolUses.flatMap((u) => u.hosts));
  return {
    toolUses, unsupported, invalid, toolIds, hosts,
    usesNetwork: toolUses.some((u) => u.sideEffect === 'NETWORK'),
    isEmpty: !toolUses.length && !unsupported.length && !invalid.length,
  };
}

/** RunPlan.uncovered: the reasons the plan is NOT covered by `confirmation` ('tool <id>', 'host <h>'); empty = covered. */
export function uncovered(plan, confirmation) {
  const ids = asSet(confirmation?.toolIds); const hs = asSet(confirmation?.hosts);
  return [...plan.toolIds.filter((t) => !ids.has(t)).map((t) => `tool ${t}`), ...plan.hosts.filter((h) => !hs.has(h)).map((h) => `host ${h}`)];
}

/** RunConfirmation.accepting: the confirmation a user gives by accepting exactly `plan`. */
export const accepting = (plan) => ({ toolIds: [...plan.toolIds], hosts: [...plan.hosts] });

/** The preflight verdict, in Kotlin's order: the first unsupported tool, then the first invalid node, then the uncovered
 *  egress. -> null (the run may start) | { code, reason, nodeId? } with code 'unsupported' | 'invalid' | 'unconfirmed'. */
export function preflightEgress(plan, confirmation) {
  const u = plan.unsupported[0];
  if (u) return { code: 'unsupported', nodeId: u.nodeId, reason: `${UNSUPPORTED_TOOL}: node "${u.nodeId}" uses tool "${u.toolId}"` };
  const i = plan.invalid[0];
  if (i) return { code: 'invalid', nodeId: i.nodeId, reason: `tool node "${i.nodeId}" is invalid: ${i.message}` };
  const gaps = uncovered(plan, confirmation);
  if (gaps.length) return { code: 'unconfirmed', reason: `${EGRESS_NOT_CONFIRMED}: ${gaps.join(', ')}` };
  return null;
}

/** The call-time re-check (GraphRunner, Kotlin): the hosts this node is about to contact and its tool must be confirmed.
 *  -> [] when covered, else the gaps (hosts first, then the tool id), or ['unsupported'] for a tool the registry lost. */
export function callTimeGaps(node, registry, confirmation, params = {}) {
  const toolId = toolIdOf(node);
  const tool = findTool(registry, toolId);
  if (!tool) return [`${UNSUPPORTED_TOOL}: tool ${toolId}`];
  const hs = asSet(confirmation?.hosts); const ids = asSet(confirmation?.toolIds);
  return [...hostsOf(tool, toolArgs(node, params)).filter((h) => !hs.has(h)), ...(ids.has(toolId) ? [] : [toolId])];
}

/** EgressNotice.of: the import review's informational notice, from the RAW (unsubstituted) arguments, so a tool this
 *  build does not know still shows up by id. -> { hosts, toolIds, present } */
export function egressNotice(def, registry) {
  const nodes = (def?.nodes || []).filter(isToolNode);
  const toolIds = uniq(nodes.map(toolIdOf));
  const hosts = [];
  for (const n of nodes) {
    const t = findTool(registry, toolIdOf(n));
    const raw = rawToolArgs(n);
    if (!t) { if (Object.prototype.hasOwnProperty.call(raw, 'url')) hosts.push('(unrecognised tool with a url)'); continue; }
    const h = hostsOf(t, raw);
    if (h.length) hosts.push(...h);
    else if (t.sideEffect === 'NETWORK') hosts.push('(host set by a parameter)');
  }
  return { hosts: uniq(hosts), toolIds, present: toolIds.length > 0 };
}

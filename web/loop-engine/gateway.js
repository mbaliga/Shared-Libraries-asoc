/* Gateway policies — ports of Kotlin GatewayPolicy / ConditionGatewayPolicy / RecordingGatewayPolicy, reshaped for
   the v2 definition model where a gateway is a first-class object (LOOP_ENGINEERING_SPEC_V2.1 §5):

     choose({ node, gateway, output, outgoing, scope, language? })  ->  { edge, outcome, via, reason } | null

   `outgoing` are the node's outgoing EdgeDefinitions; `gateway` the GatewayDefinition their `gatewayId` names (or
   null for a plain edge). `via` is 'single' | 'condition' | 'default' | 'replay'; `reason` is a human-readable account
   of the decision (Kotlin GatewayChoice.reason, parity-06). `language` is the definition's conditionLanguage (default
   fb-cond-1). A policy returning null means "no way on" and the run stops (FAILED_SAFE): there is no label sugar and
   no first-edge fallback, unlike Kotlin's BpmnGraph policy; only the declared default path is unconditional.
   Parallel and inclusive gateways (`gatewayType` PARALLEL / INCLUSIVE; owner decision D7, WP-14) are never run as an
   exclusive choice: `choose` throws GatewayEvaluationError at one, and the runner forks through `chooseAll` instead:

     chooseAll({ node, gateway, output, outgoing, scope, language?, branch? })  ->  { picks: [{ edge, outcome, index }], via, reason } | null

   PARALLEL takes every outcome; INCLUSIVE every outcome whose condition holds, else the default path alone. `picks` are
   in branch order (the outcome's declaration index, `index`; the default path is index outcomes.length). `branch` is
   the token's branch key ('' or absent at the top level, see branchKey); recording and replay keep one queue per
   branch, so a parallel run replays identically however its branches interleaved. */

import { evalCondition, makeScope, CondError, describe } from './conditions.js';

export class GatewayEvaluationError extends Error {
  constructor(msg) { super(msg); this.name = 'GatewayEvaluationError'; }
}

export class ReplayDivergenceError extends Error {
  constructor(msg) { super(msg); this.name = 'ReplayDivergenceError'; }
}

function edgeFor(outcome, gateway, outgoing, node) {
  return outgoing.find((e) => e.gatewayId === gateway.gatewayId && e.toNodeId === outcome.targetNodeId && (e.label == null || e.label === outcome.label)) ||
    outgoing.find((e) => e.toNodeId === outcome.targetNodeId) ||
    { edgeId: `${gateway.gatewayId}:${outcome.label}`, fromNodeId: node.nodeId, toNodeId: outcome.targetNodeId, label: outcome.label, gatewayId: gateway.gatewayId, synthetic: true };
}

/** Outcomes by ascending priority; a null priority sorts after every number; declaration order breaks ties. */
export function orderedOutcomes(gateway) {
  return (gateway.outcomes || []).map((o, i) => ({ o, i }))
    .sort((a, b) => ((a.o.priority ?? Infinity) - (b.o.priority ?? Infinity)) || (a.i - b.i)).map((x) => x.o);
}

/** Gateway kinds this engine runs (owner decision D7). `gatewayType` absent means EXCLUSIVE. */
export const SUPPORTED_GATEWAY_TYPES = Object.freeze(['EXCLUSIVE', 'PARALLEL', 'INCLUSIVE']);
/** Gateway kinds that split the token (fork/join, WP-14): they declare `joinNodeId`, where the branches meet. */
export const FORK_GATEWAY_TYPES = Object.freeze(['PARALLEL', 'INCLUSIVE']);
export const gatewayTypeOf = (gateway) => (gateway && gateway.gatewayType != null ? gateway.gatewayType : 'EXCLUSIVE');
export const isForkGateway = (gateway) => FORK_GATEWAY_TYPES.includes(gatewayTypeOf(gateway));

/** The key of one branch token: `<parent key>/<gatewayId>@<visit of the forking node>:<branch index>` ('' is the top
 *  level). Deterministic: the same run forks the same keys whatever the timing. */
export const branchKey = (parentKey, gatewayId, visit, index) => `${parentKey || ''}/${gatewayId}@${visit}:${index}`;

/** Orders branch keys: the top level first, then segment by segment (gateway id, visit, branch index), so records are
 *  grouped in branch order (WP-14 acceptance: a parallel recording is ordered by branch id). */
export function compareBranchKeys(a, b) {
  const sa = (a || '').split('/').filter(Boolean); const sb = (b || '').split('/').filter(Boolean);
  for (let i = 0; i < Math.min(sa.length, sb.length); i++) {
    const ma = /^(.*)@(\d+):(\d+)$/.exec(sa[i]); const mb = /^(.*)@(\d+):(\d+)$/.exec(sb[i]);
    if (!ma || !mb) { if (sa[i] !== sb[i]) return sa[i] < sb[i] ? -1 : 1; continue; }
    if (ma[1] !== mb[1]) return ma[1] < mb[1] ? -1 : 1;
    if (+ma[2] !== +mb[2]) return +ma[2] - +mb[2];
    if (+ma[3] !== +mb[3]) return +ma[3] - +mb[3];
  }
  return sa.length - sb.length;
}

function evalOutcome(o, gateway, sc, language) {
  if (o.conditionExpression == null || o.conditionExpression === '') return true;
  try { return evalCondition(o.conditionExpression, sc, language); }
  catch (e) {
    if (e instanceof CondError) throw new GatewayEvaluationError(`gateway '${gateway.gatewayId}' outcome '${o.label}': ${e.message}`);
    throw e;
  }
}

/** The fork decision of a PARALLEL or INCLUSIVE gateway (see the header). null = no branch activated and no default
 *  path (a gateway gap). An INCLUSIVE outcome with a null condition is taken (validation rejects it); a PARALLEL
 *  outcome's condition is never evaluated (validation rejects one that has a condition). */
export function chooseAllOutcomes({ node, gateway, output, outgoing, scope, language = null }) {
  const type = gatewayTypeOf(gateway);
  if (!FORK_GATEWAY_TYPES.includes(type)) throw new GatewayEvaluationError(`gateway '${gateway?.gatewayId}' is ${type}: only PARALLEL and INCLUSIVE gateways fork`);
  const outcomes = gateway.outcomes || [];
  if (type === 'PARALLEL') {
    if (!outcomes.length) return null;
    return { picks: outcomes.map((o, index) => ({ edge: edgeFor(o, gateway, outgoing, node), outcome: o, index })), via: 'parallel', reason: `parallel split: all ${outcomes.length} branches` };
  }
  const sc = scope || makeScope({ output });
  const picks = [];
  outcomes.forEach((o, index) => { if (evalOutcome(o, gateway, sc, language)) picks.push({ edge: edgeFor(o, gateway, outgoing, node), outcome: o, index }); });
  if (picks.length) return { picks, via: 'inclusive', reason: `inclusive split: ${picks.map((p) => `'${p.outcome.label}'`).join(', ')} matched` };
  const d = gateway.defaultOrTerminalFailurePath;
  if (d) return { picks: [{ edge: edgeFor(d, gateway, outgoing, node), outcome: d, index: outcomes.length }], via: 'default', reason: `no condition matched - default path '${d.label}'` };
  return null;
}

/** The default policy. Typed conditions (conditions.js) are evaluated against the source node's output; the first
 *  matching outcome by priority wins; otherwise the declared default path; otherwise null (no route). An outcome with
 *  a null or empty condition matches unconditionally where it stands in the order: validation rejects it
 *  (LOOP-GRAPH-003), so only a run that skipped validation (GraphRunner without the driver's preflight) meets one. */
export const conditionGatewayPolicy = {
  choose({ node, gateway, output, outgoing, scope, language = null }) {
    if (!outgoing.length) return null;
    if (!gateway) return outgoing.length === 1 ? { edge: outgoing[0], outcome: null, via: 'single', reason: 'only one outgoing edge' } : null;
    const type = gatewayTypeOf(gateway);
    if (type !== 'EXCLUSIVE') throw new GatewayEvaluationError(`gateway '${gateway.gatewayId}' is ${type}: ${FORK_GATEWAY_TYPES.includes(type) ? 'a parallel or inclusive gateway forks the token (chooseAll) and is never run as a single choice' : 'not a gateway type this engine runs'}`);
    if (outgoing.length === 1 && !(gateway.outcomes || []).length) return { edge: outgoing[0], outcome: null, via: 'single', reason: 'only one outgoing edge' };
    const sc = scope || makeScope({ output });
    for (const o of orderedOutcomes(gateway)) {
      let hit;
      const unconditional = o.conditionExpression == null || o.conditionExpression === '';
      if (unconditional) hit = true;
      else {
        try { hit = evalCondition(o.conditionExpression, sc, language); }
        catch (e) {
          if (e instanceof CondError) throw new GatewayEvaluationError(`gateway '${gateway.gatewayId}' outcome '${o.label}': ${e.message}`);
          throw e;
        }
      }
      if (hit) {
        const reason = unconditional ? `outcome '${o.label}' has no condition (unvalidated definition): taken unconditionally`
          : `outcome '${o.label}' matched: ${describe(o.conditionExpression)}`;
        return { edge: edgeFor(o, gateway, outgoing, node), outcome: o, via: 'condition', reason };
      }
    }
    const d = gateway.defaultOrTerminalFailurePath;
    if (d) return { edge: edgeFor(d, gateway, outgoing, node), outcome: d, via: 'default', reason: `no condition matched - default path '${d.label}'` };
    return null;
  },  chooseAll: chooseAllOutcomes,
};

/** The fork decision of `policy` (its own chooseAll, else the default evaluation: a host policy that predates fork/join
 *  never turns a parallel gateway into a single choice). */
export function chooseAllWith(policy, ctx) {
  return typeof policy?.chooseAll === 'function' ? policy.chooseAll(ctx) : chooseAllOutcomes(ctx);
}

const copyRecord = (r) => ({ ...r, alternativeRefs: [...r.alternativeRefs], ...(r.chosenEdgeRefs ? { chosenEdgeRefs: [...r.chosenEdgeRefs] } : {}) });

/** Wraps a policy and records every genuine "choose for me" decision: a node with more than one outgoing edge.
 *  A single-exit node is not a choice and is never recorded (Kotlin RecordingGatewayPolicy). Each record carries the
 *  policy's `reason` (null when an inner policy gives none). A fork (chooseAll) is recorded with `gatewayType`,
 *  `chosenEdgeRefs` (branch order) and `chosenEdgeRef: null`; a decision taken inside a branch carries `branch` (its
 *  branch key). `recorded` lists the top level first, then each branch in branch order (compareBranchKeys), each in
 *  the order it was decided: the same whatever the timing of concurrent branches. */
export class RecordingGatewayPolicy {
  constructor(inner = conditionGatewayPolicy) { this.inner = inner; this._recorded = []; }
  get recorded() {
    const out = this._recorded.map(copyRecord);
    if (out.some((r) => r.branch)) out.sort((a, b) => compareBranchKeys(a.branch, b.branch)); // stable: in-branch order kept
    return out;
  }
  choose(ctx) {
    const picked = this.inner.choose(ctx);
    if (!picked) return null;
    if (ctx.outgoing.length > 1) {
      this._recorded.push({
        nodeId: ctx.node.nodeId,
        gatewayId: ctx.gateway ? ctx.gateway.gatewayId : null,
        chosenEdgeRef: picked.edge.edgeId,
        alternativeRefs: ctx.outgoing.filter((e) => e.edgeId !== picked.edge.edgeId).map((e) => e.edgeId),
        reason: picked.reason ?? null,
        ...(ctx.branch ? { branch: ctx.branch } : {}),
      });
    }
    return picked;
  }
  chooseAll(ctx) {
    const picked = chooseAllWith(this.inner, ctx);
    if (!picked) return null;
    const chosen = picked.picks.map((p) => p.edge.edgeId);
    this._recorded.push({
      nodeId: ctx.node.nodeId, gatewayId: ctx.gateway.gatewayId, gatewayType: gatewayTypeOf(ctx.gateway),
      chosenEdgeRef: null, chosenEdgeRefs: chosen,
      alternativeRefs: ctx.outgoing.filter((e) => !chosen.includes(e.edgeId)).map((e) => e.edgeId),
      reason: picked.reason ?? null,
      ...(ctx.branch ? { branch: ctx.branch } : {}),
    });
    return picked;
  }
}

/** Deterministic replay: replays a recorded sequence of gateway decisions instead of evaluating conditions.
 *  Throws ReplayDivergenceError if the run reaches a different gateway than the recording, or the recorded edge is
 *  not available. Single-exit nodes are not recorded, so they fall through to the inner policy. Decisions are queued
 *  per branch (`branch`, '' at the top level), so concurrent branches replay in any interleaving. */
export class ReplayGatewayPolicy {
  constructor(recorded, inner = conditionGatewayPolicy) {
    this.queues = new Map();
    for (const r of recorded) { const k = r.branch || ''; if (!this.queues.has(k)) this.queues.set(k, []); this.queues.get(k).push(copyRecord(r)); }
    this.inner = inner; this.consumed = 0;
  }
  get queue() { return [...this.queues.values()].flat(); }
  get exhausted() { return [...this.queues.values()].every((q) => q.length === 0); }
  #next(ctx) {
    const next = this.queues.get(ctx.branch || '')?.shift();
    if (!next) throw new ReplayDivergenceError(`replay: unexpected gateway decision at '${ctx.node.nodeId}'${ctx.branch ? ` in branch '${ctx.branch}'` : ''} (recording exhausted)`);
    if (next.nodeId !== ctx.node.nodeId) throw new ReplayDivergenceError(`replay: expected gateway at '${next.nodeId}', run reached '${ctx.node.nodeId}'`);
    return next;
  }
  #outcomeOf(ctx, edge) {
    return ctx.gateway ? ([...(ctx.gateway.outcomes || []), ctx.gateway.defaultOrTerminalFailurePath].filter(Boolean)
      .find((o) => o.targetNodeId === edge.toNodeId && (edge.label == null || o.label === edge.label)) || null) : null;
  }
  choose(ctx) {
    if (ctx.outgoing.length <= 1) return this.inner.choose(ctx);
    const next = this.#next(ctx);
    if (next.chosenEdgeRefs) throw new ReplayDivergenceError(`replay: the recording forks at '${next.nodeId}', the run made a single choice`);
    const edge = ctx.outgoing.find((e) => e.edgeId === next.chosenEdgeRef);
    if (!edge) throw new ReplayDivergenceError(`replay: recorded edge '${next.chosenEdgeRef}' is not an exit of '${ctx.node.nodeId}'`);
    this.consumed++;
    return { edge, outcome: this.#outcomeOf(ctx, edge), via: 'replay', reason: next.reason ?? null }; // the recorded reason, so a replay records what the original did
  }
  chooseAll(ctx) {
    const next = this.#next(ctx);
    if (!Array.isArray(next.chosenEdgeRefs)) throw new ReplayDivergenceError(`replay: the run forks at '${ctx.node.nodeId}', the recording made a single choice`);
    const outcomes = ctx.gateway.outcomes || [];
    const picks = next.chosenEdgeRefs.map((ref) => {
      const edge = ctx.outgoing.find((e) => e.edgeId === ref);
      if (!edge) throw new ReplayDivergenceError(`replay: recorded branch edge '${ref}' is not an exit of '${ctx.node.nodeId}'`);
      const outcome = this.#outcomeOf(ctx, edge);
      const i = outcomes.indexOf(outcome);
      return { edge, outcome, index: i >= 0 ? i : outcomes.length };
    });
    this.consumed++;
    return { picks, via: 'replay', reason: next.reason ?? null };
  }
}

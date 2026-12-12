/* Bounded subloops (WP-14; runtime-11; LOOP_ENGINEERING_SPEC_V2.1 §17).

   A BOUNDED_SUBLOOP node runs a child loop inside the engine when the host can resolve the child definition
   (`resolveSubloop`, a run option of GraphRunner / LoopRunDriver):

     resolveSubloop(ref, { nodeId, kind, loopId, semanticVersion, packageDigest, depth })
       -> LoopDefinition | { definition, packageDigest? } | null

   `ref` is implementation.subloopDefinitionRef (EMBEDDED_SUBLOOP, a package-relative path) or
   implementation.referencedLoopId (REFERENCED_SUBLOOP). The engine never fetches anything itself.

   §17 asks that the child's input/output mapping, budget allocation, authority inheritance and terminal-state mapping
   be explicit. They are read from the node's optional `subloop` object (an additional property of NodeDefinition):

     subloop: {
       objective?:  string template (`${param}` from the parent's params); default: the parent's objective
       params?:     { childParam: template | value }; default: the parent's params
       output?:     'final' (default: the child's final output) | 'outputs' (the child's outputs by nodeId)
       budget?:     { steps, tokens, costMinor, toolCalls, wallClockSeconds }: the child's share, further capped by what
                    the parent has left (a child never gets more than the parent's remaining budget)
       terminalStateMapping?: { <child terminal state>: 'SUCCEEDED' | <failure terminal state> }
     }

   Rules the engine enforces whatever the definition says:
   - Depth. The top-level run is depth 0; a child runs at depth + 1. It fails (FAILED_SAFE by default, never retried)
     when that exceeds the node's maxRecursionDepth, any ancestor's, or MAX_SUBLOOP_DEPTH.
   - Budget. The child's limits are its own definition's, intersected with the carve above; its spend (tokens, money,
     tool calls, steps; every attempt, failed and retried ones included) is charged to the parent as the subloop
     step's usage, so the parent's caps, pool and ledger see it. A child whose cost is unknown makes the parent's cost
     unknown (fail closed under a money cap), and so does a subloop attempt that reported nothing at all (cut off by
     the wall clock or a cancel before its child finished: pricing.js resolveCost). A child whose money budget is in
     another currency than the parent's capped budget is refused (no exchange rate, D2).
   - Authority is not inherited (non-transitive). Every child node must stay within the subloop node's own request:
     its requestedCapabilities a subset, its authorityClass and sideEffectClass no higher. Each child node is still
     authorised on its own through the run's `authorize` hook; the parent node's authorisation is not reused.
   - Terminal states. A child success makes the node succeed. A child failure fails the node with the child's state,
     except FAILED_SAFE, which takes the node's own onFailureTerminalState. The mapping may turn a state into 'SUCCEEDED'
     or another failure state, but never hides possible side effects: FAILED_SIDE_EFFECTS_POSSIBLE and
     TARGET_STATE_UNKNOWN always map to themselves, and CANCELLED follows the parent's cancel.
   - A REFERENCED_SUBLOOP with referencedPackageDigest runs only when the resolver returns the same packageDigest.

   Without a resolver (or when it returns null) a host executor bound to the node runs it as before; ctx.subloopDepth
   tells it the depth it is at. */

import { validateDefinition, evaluateVerification } from './validate.js';
import { budgetCostOf } from './budget.js';
import * as Params from './params.js';

/** Engine ceiling on subloop nesting, whatever maxRecursionDepth says. */
export const MAX_SUBLOOP_DEPTH = 8;

const AUTHORITY_RUNGS = ['OBSERVE', 'READ', 'PROPOSE', 'MODIFY_DRAFT', 'EXECUTE_REVERSIBLE', 'EXECUTE_EXTERNAL', 'EXECUTE_DESTRUCTIVE', 'PUBLISH_OR_RELEASE'];
const SIDE_EFFECT_ORDER = ['NONE', 'REVERSIBLE_LOCAL', 'PERSISTENT_LOCAL', 'EXTERNAL_VISIBLE', 'DESTRUCTIVE'];
const FAILURE_STATES = new Set(['STOPPED_BUDGET', 'STOPPED_POLICY', 'FAILED_SAFE', 'FAILED_SIDE_EFFECTS_POSSIBLE', 'TARGET_STATE_UNKNOWN', 'CANCELLED']);
/** Child states the terminal-state mapping can never change. */
const UNMAPPABLE = new Set(['FAILED_SIDE_EFFECTS_POSSIBLE', 'TARGET_STATE_UNKNOWN', 'CANCELLED']);

/** A subloop node that cannot run (depth, resolution, digest, definition): never dispatched, never retried. `state` is
 *  the parent terminal state it maps to (null: the node's onFailureTerminalState). */
export class SubloopError extends Error {
  constructor(m, code, state = null) { super(m); this.name = 'SubloopError'; this.code = code; this.failureClass = code; this.state = state; this.notDispatched = true; }
}

/** The child ran and failed: the node fails with `state` (null: the node's own onFailureTerminalState); retryable under
 *  the node's retry policy, failure class SUBLOOP_FAILED. */
export class SubloopFailedError extends Error {
  constructor(m, state = null) { super(m); this.name = 'SubloopFailedError'; this.failureClass = 'SUBLOOP_FAILED'; this.state = state; }
}

export const isSubloopNode = (node) => node?.category === 'BOUNDED_SUBLOOP';

/** The reference the resolver is asked for: { ref, kind, loopId, semanticVersion, packageDigest }. */
export function subloopRefOf(node) {
  const impl = node?.implementation || {};
  const kind = impl.kind || null;
  const ref = kind === 'REFERENCED_SUBLOOP' ? (impl.referencedLoopId || impl.subloopDefinitionRef || null) : (impl.subloopDefinitionRef || impl.referencedLoopId || null);
  return { ref, kind, loopId: impl.referencedLoopId || null, semanticVersion: impl.referencedSemanticVersion || null, packageDigest: impl.referencedPackageDigest || null };
}

/** The depth limit that applies to a child started from `node` under `inherited` (the ancestors' limit). */
export function depthLimitFor(node, inherited = Infinity) {
  const own = Number.isInteger(node?.maxRecursionDepth) && node.maxRecursionDepth >= 1 ? node.maxRecursionDepth : MAX_SUBLOOP_DEPTH;
  return Math.min(own, inherited ?? Infinity, MAX_SUBLOOP_DEPTH);
}

/** Resolves the child definition; null when the resolver does not know it. Throws SubloopError on a digest mismatch. */
export async function resolveChild(resolver, node, depth) {
  const r = subloopRefOf(node);
  if (!resolver || !r.ref) return null;
  const got = await resolver(r.ref, { nodeId: node.nodeId, kind: r.kind, loopId: r.loopId, semanticVersion: r.semanticVersion, packageDigest: r.packageDigest, depth });
  if (!got) return null;
  const definition = got.definition && typeof got.definition === 'object' ? got.definition : got;
  if (!definition || typeof definition !== 'object' || !Array.isArray(definition.nodes)) throw new SubloopError(`subloop '${r.ref}' at '${node.nodeId}' did not resolve to a loop definition`, 'SUBLOOP_UNRESOLVED');
  if (r.kind === 'REFERENCED_SUBLOOP' && r.packageDigest) {
    const pd = got.definition ? got.packageDigest : null;
    if (pd !== r.packageDigest) {
      throw new SubloopError(`subloop '${r.ref}' at '${node.nodeId}' is pinned to ${r.packageDigest}, the resolver gave ${pd ?? 'no package digest'}`, 'SUBLOOP_DIGEST', 'STOPPED_POLICY');
    }
  }
  return { definition, ref: r.ref };
}

/** Static checks on the child before it runs: a valid definition, and no node that widens the subloop node's request. */
export function checkChild(node, child) {
  const report = validateDefinition(child);
  if (!report.valid) {
    const errs = report.findings.filter((f) => f.severity === 'ERROR').slice(0, 3).map((f) => `${f.code}: ${f.message}`);
    throw new SubloopError(`subloop at '${node.nodeId}' is not a valid loop definition: ${errs.join('; ')}`, 'SUBLOOP_INVALID');
  }
  const caps = new Set(node.requestedCapabilities || []);
  const rung = AUTHORITY_RUNGS.indexOf(node.authorityClass);
  const effect = SIDE_EFFECT_ORDER.indexOf(node.sideEffectClass || 'NONE');
  for (const n of child.nodes) {
    const extra = (n.requestedCapabilities || []).filter((c) => !caps.has(c));
    if (extra.length) throw new SubloopError(`subloop at '${node.nodeId}': child node '${n.nodeId}' requests ${extra.join(', ')}, which the subloop node does not (authority is not inherited)`, 'SUBLOOP_AUTHORITY', 'STOPPED_POLICY');
    if (rung >= 0 && AUTHORITY_RUNGS.indexOf(n.authorityClass) > rung) throw new SubloopError(`subloop at '${node.nodeId}': child node '${n.nodeId}' needs authority ${n.authorityClass}, above the subloop node's ${node.authorityClass}`, 'SUBLOOP_AUTHORITY', 'STOPPED_POLICY');
    if (SIDE_EFFECT_ORDER.indexOf(n.sideEffectClass || 'NONE') > effect) throw new SubloopError(`subloop at '${node.nodeId}': child node '${n.nodeId}' is ${n.sideEffectClass}, above the subloop node's ${node.sideEffectClass || 'NONE'}`, 'SUBLOOP_AUTHORITY', 'STOPPED_POLICY');
  }
}

const minN = (a, b) => (a == null ? b : b == null ? a : Math.min(a, b));

/**
 * The child's run budget (an effectiveLimits override): the node's declared share, capped by what the parent has left
 * (`remaining`, the parent's ctx.remaining, branch share included). Money is in the parent's currency; a child that
 * declares a money budget in another currency while the parent caps money is refused (fail closed).
 */
export function childBudget(node, child, remaining, parentCurrency) {
  const share = node.subloop?.budget || {};
  const childCurrency = budgetCostOf(child)?.currency ?? null;
  if (remaining.costMinor != null && childCurrency && parentCurrency && childCurrency !== parentCurrency) {
    return { refused: `the child's money budget is in ${childCurrency}, the parent's in ${parentCurrency}; there is no exchange rate` };
  }
  const wallShare = Number.isFinite(share.wallClockSeconds) && share.wallClockSeconds > 0 ? Math.floor(share.wallClockSeconds * 1000) : null;
  const o = {
    maxSteps: minN(Number.isInteger(share.steps) ? share.steps : null, remaining.steps),
    maxTokensTotal: minN(Number.isInteger(share.tokens) ? share.tokens : null, remaining.tokens),
    maxCostMinor: minN(Number.isSafeInteger(share.costMinor) ? share.costMinor : null, remaining.costMinor),
    maxToolCalls: minN(Number.isInteger(share.toolCalls) ? share.toolCalls : null, remaining.toolCalls),
    maxWallMs: minN(wallShare, remaining.wallMs == null ? null : Math.max(0, Math.floor(remaining.wallMs))), // whole ms: overrides are integers (rounded down, never loosened)
    currency: parentCurrency ?? undefined,
  };
  for (const k of Object.keys(o)) if (o[k] == null) delete o[k];
  return o;
}

/** The child's objective and params (input mapping). */
export function childInput(node, parentObjective, parentParams) {
  const m = node.subloop || {};
  const objective = typeof m.objective === 'string' ? Params.substitute(m.objective, parentParams) : parentObjective;
  let params = parentParams;
  if (m.params && typeof m.params === 'object') {
    params = {};
    for (const [k, v] of Object.entries(m.params)) params[k] = typeof v === 'string' ? Params.substitute(v, parentParams) : v;
  }
  return { objective, params };
}

/** The node's output from the child result (output mapping). */
export function childOutput(node, result) {
  return node.subloop?.output === 'outputs' ? { ...result.outputs } : result.finalOutput;
}

/** The §9 terminal state of a child GraphRunResult (the LoopRunDriver classification, without the event log). */
export function childTerminalState(def, result) {
  const stop = result.stop || {};
  switch (stop.kind) {
    case 'end': {
      const v = evaluateVerification(def, result.verifierResults || {});
      if (v.allPassed) return 'SUCCEEDED_VERIFIED';
      if (def.verificationPolicy?.requireVerificationForSuccess && def.terminalStateMapping?.unverifiedSuccessAllowed === false) return 'FAILED_SAFE';
      return 'SUCCEEDED_UNVERIFIED';
    }
    case 'budget': case 'cap': return 'STOPPED_BUDGET';
    case 'policy': return 'STOPPED_POLICY';
    case 'cancelled': return stop.inFlight && stop.inFlight.settled === false && ['PERSISTENT_LOCAL', 'EXTERNAL_VISIBLE', 'DESTRUCTIVE'].includes(stop.inFlight.sideEffectClass) ? 'TARGET_STATE_UNKNOWN' : 'CANCELLED';
    case 'failure': return stop.state || 'FAILED_SAFE';
    default: return 'FAILED_SAFE';
  }
}

/** What the child's terminal state means for the subloop node: 'SUCCEEDED' or a failure state (null = the node's own
 *  onFailureTerminalState). Unmappable states always map to themselves. */
export function mapChildState(node, state) {
  const success = state === 'SUCCEEDED_VERIFIED' || state === 'SUCCEEDED_UNVERIFIED';
  const m = node.subloop?.terminalStateMapping;
  const declared = m && typeof m === 'object' ? m[state] : undefined;
  if (!UNMAPPABLE.has(state) && (declared === 'SUCCEEDED' || FAILURE_STATES.has(declared))) return declared;
  if (success) return 'SUCCEEDED';
  if (state === 'FAILED_SAFE') return null;
  return state;
}

/** The usage the subloop step reports to the parent (ctx.reportUsage): the child's totals over EVERY attempt (its
 *  usage meter: failed and retried attempts included, review MAJOR 1), not only its completed steps. Money carries
 *  the exact micro-minor amount so the parent's ceiling is taken once, over the exact sum (D2 rounding ruling). */
export function childUsage(result) {
  const mu = result.usage || {};
  const u = { tokensIn: mu.tokensIn ?? result.totalTokensIn ?? undefined, tokensOut: mu.tokensOut ?? result.totalTokensOut ?? undefined, toolCalls: result.toolCalls || 0 };
  const split = result.usage?.tierSplit;
  if (split) {
    const used = ['cloud', 'on-device', 'unknown'].filter((t) => split[t]?.attempts > 0);
    if (used.length === 1 && used[0] !== 'unknown') u.tier = used[0];
  }
  if (result.usage?.tokensUnknown) u.usageInvalid = `subloop: ${result.usage.tokensUnknown}`;
  if (result.usage?.toolCallsUnknown) { u.toolCallsInvalid = `subloop: ${result.usage.toolCallsUnknown}`; if (!u.usageInvalid) u.usageInvalid = u.toolCallsInvalid; }
  if (result.costUnknown) u.costUnknown = `subloop cost unknown: ${result.costUnknown}`;
  else if (!(result.totalCostMinor > 0)) u.costKnownZero = true; // the child's meter knows it spent nothing (never free by default)
  else {
    const micro = Number.isSafeInteger(result.totalCostMicro) ? result.totalCostMicro : null;
    if (result.currency) u.cost = { amountMinor: result.totalCostMinor, currency: result.currency, ...(micro != null ? { microMinor: micro } : {}) };
    else u.costUnknown = 'subloop spent money with no currency';
  }
  return u;
}

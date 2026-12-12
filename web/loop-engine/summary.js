/* summary.js — LoopRunSummary (loop-run-summary.schema.json; LOOP_RESULT_SHARING_CONTRACT §3-§5, §8; analytics-11).

   A LoopRunSummary is the redacted, still-local, still-unbucketed middle stage between a terminal LoopRun and a
   LoopResultShare. It is built from the allowlist only (§4): release identity, engine version, terminal state and
   category, node-state counts, duration, retry total, aggregate cost and tokens, the local/cloud ratio and capability
   categories. Nothing on the §5 denylist can reach it: no prompt, output, objective, parameter, path, host or error
   text is read into it; the terminal-reason detail is a fixed sentence per category, never the run's own text.

   Rules this module fixes (versioned):
   - Node states (§4): totalNodeCount is the number of distinct nodes that were dispatched at least once;
     nodeOutcomeCounts counts each such node once, by the outcome of its last attempt (so the counts sum to the total,
     the cross-field rule loop-run-summary adversarial/02 says the schema cannot express). Node IDs are listed only when
     the host confirms the release is published (`isPublished(loopId, semanticVersion)`): a self-asserted flag is
     never enough (adversarial/01).
   - Local/cloud ratio (§8), RATIO_VERSION: charged attempts by tier; on-device = local, cloud = remote; attempts of
     unknown tier are left out of the denominator; ci is 0 (the web engine has no CI target). No known-tier attempt:
     computed false.
   - Money (owner decision D2: no exchange rate, ever): aggregateCostUsd is the run's measured spend in USD major
     units. A run whose spend is in another currency, or unknown, has no honest USD figure: summarize throws
     SummaryError COST_NOT_USD / COST_UNKNOWN instead of writing 0. aggregateCost carries the same spend as integer minor
     units { amountMinor, currency: 'USD' } (the D2 amendment to the summary schema copy, docs/loop-engine/AMENDMENTS-PROPOSED.md).
   - Bucketing (§4) happens only at the result-share stage; bucketSummary() gives those fields under BUCKETING_VERSION
     with the loop-result-share.schema.json range names, lower bounds inclusive. */

import { loopRunSummarySchema, capabilityIdsRegistry } from './schemas.js';
import { validate as validateJsonSchema } from './jsonschema.js';
import { canonicalize, packageContentDigest } from './digest.js';
import { TERMINAL } from './states.js';
import { ENGINE_VERSION } from './version.js';
import { retryCount } from './runs.js';

export const SUMMARY_SCHEMA_VERSION = '1.0.0';
export const RATIO_VERSION = 'asoc-loop-engine.attempt-tier.1';
export const BUCKETING_VERSION = 'asoc-loop-engine.share-ranges.1';

export class SummaryError extends Error { constructor(code, m) { super(m); this.name = 'SummaryError'; this.code = code; } }

/** Fixed, content-free detail per terminal category (the run's own detail text is diagnostic and stays local). */
export const SUMMARY_DETAIL = Object.freeze({
  VALIDATION_FAILURE: 'The run did not pass preflight.',
  CANCELLATION_REQUESTED: 'The run was cancelled.',
  CANCELLATION_TARGET_UNCONFIRMED: 'The run was cancelled; an in-flight side effect could not be confirmed stopped.',
  BUDGET_STEPS_EXHAUSTED: 'The step budget ran out.',
  BUDGET_WALL_CLOCK_EXHAUSTED: 'The wall-clock budget ran out.',
  BUDGET_TOKENS_EXHAUSTED: 'The token budget ran out.',
  BUDGET_COST_EXHAUSTED: 'The money budget ran out or the cost could not be known.',
  BUDGET_TOOL_CALLS_EXHAUSTED: 'The tool-call budget ran out.',
  POLICY_BOUNDARY: 'The run stopped at a policy boundary.',
  ALL_REQUIRED_VERIFIERS_PASSED: 'Every required verifier passed.',
  REQUIRED_VERIFIER_INCOMPLETE: 'The run ended without complete verification.',
  NODE_FAILURE_NO_SIDE_EFFECTS: 'A node failed; no side effects are possible.',
  NODE_FAILURE_SIDE_EFFECTS_POSSIBLE: 'A node failed after side effects may have been applied.',
  SIDE_EFFECT_OUTCOME_UNCONFIRMED: 'A side effect could not be confirmed.',
});

const CAPABILITY_CATEGORY = new Map((capabilityIdsRegistry.capabilities || []).map((c) => [c.id, c.category]));
const CATEGORY_ORDER = loopRunSummarySchema.$defs.CapabilityCategory.enum;
const TERMINALS = new Set(TERMINAL);
const msOf = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };

/** IntegrityRef of the package that carries `def` as its only semantic file (definition.json, canonical text). */
export async function definitionPackageDigest(def) {
  const d = await packageContentDigest([{ path: 'definition.json', content: canonicalize(def) }]);
  return { algorithm: d.algorithm, digestHex: d.digestHex, byteLength: d.byteLength };
}

/**
 * LoopRunSummary of a terminal run. `out` is an execute() result ({ run, result, ledger }); `def` its definition.
 * opts:
 *  - isPublished(loopId, semanticVersion) -> boolean: the host's answer from the actual listing state (default: not
 *    published); only `true` discloses node IDs;
 *  - packageContentDigest: IntegrityRef {algorithm, digestHex, byteLength} of the installed package (default: the
 *    single-file package of `def`);
 *  - summaryId, producedAtUtc (default now), engineVersion (default ENGINE_VERSION), scanState.
 * Throws SummaryError NOT_TERMINAL, NO_RELEASE_IDENTITY, COST_UNKNOWN or COST_NOT_USD; the result validates against
 * loop-run-summary.schema.json (checked; SCHEMA otherwise).
 */
export async function summarizeRun(out, def, opts = {}) {
  const run = out?.run; const res = out?.result || null;
  if (!run || !TERMINALS.has(run.runState)) throw new SummaryError('NOT_TERMINAL', `a LoopRunSummary needs a terminal run (state ${run?.runState ?? 'none'})`);
  if (!def?.loopId || !def?.semanticVersion) throw new SummaryError('NO_RELEASE_IDENTITY', 'the definition has no loopId / semanticVersion');
  const published = typeof opts.isPublished === 'function' ? (await opts.isPublished(def.loopId, def.semanticVersion)) === true : false;

  // node states: each dispatched node once, by its last attempt's outcome
  const last = new Map();
  for (const a of run.nodeAttempts || []) { if (last.has(a.nodeId)) last.delete(a.nodeId); last.set(a.nodeId, a.outcome); }
  const counts = new Map();
  for (const o of last.values()) counts.set(o, (counts.get(o) || 0) + 1);
  const ORDER = ['SUCCEEDED', 'FAILED', 'RETRIED', 'SKIPPED', 'TIMED_OUT'];
  const nodeOutcomeCounts = ORDER.filter((o) => counts.has(o)).map((o) => ({ outcome: o, count: counts.get(o) }));

  // money (D2): USD only, never converted, never an unknown written as 0
  const cost = run.usage?.cost ?? null;
  let aggregateCostUsd = 0;
  if (cost && cost.unknown) throw new SummaryError('COST_UNKNOWN', `the run's cost is unknown (${cost.reason ?? 'unmeasured'}): no honest aggregateCostUsd`);
  if (cost && cost.amountMinor) {
    if (cost.currency !== 'USD') throw new SummaryError('COST_NOT_USD', `the run spent ${cost.amountMinor} minor units of ${cost.currency ?? 'an unknown currency'}; aggregateCostUsd is never converted (owner decision D2)`);
    aggregateCostUsd = cost.amountMinor / 100;
  }
  // the same figure in integer minor units (D2 amendment): the authority; aggregateCostUsd is derived from it
  const aggregateCost = { amountMinor: cost && Number.isSafeInteger(cost.amountMinor) ? cost.amountMinor : 0, currency: 'USD' };
  const tokens = (run.usage?.tokensIn || 0) + (run.usage?.tokensOut || 0);

  // local/cloud ratio over charged attempts of known tier
  const ts = res?.usage?.tierSplit || run.usage?.tierSplit || null;
  const local = ts?.['on-device']?.attempts || 0; const remote = ts?.cloud?.attempts || 0;
  const localCloudRatio = local + remote > 0
    ? { computed: true, ratioVersion: RATIO_VERSION, localFraction: local / (local + remote), remoteFraction: 1 - local / (local + remote), ciFraction: 0 }
    : { computed: false, ratioVersion: RATIO_VERSION, localFraction: null, remoteFraction: null, ciFraction: null };

  // capability categories (never the ids): the definition's required capabilities and those of nodes that ran
  const ids = new Set(def.requiredCapabilities || []);
  const byId = new Map((def.nodes || []).map((n) => [n.nodeId, n]));
  for (const nodeId of last.keys()) for (const c of byId.get(nodeId)?.requestedCapabilities || []) ids.add(c);
  const cats = new Set([...ids].map((id) => CAPABILITY_CATEGORY.get(id)).filter(Boolean));

  const created = msOf(run.createdAtUtc); const updated = msOf(run.updatedAtUtc);
  const durationMs = res?.elapsedMs != null ? res.elapsedMs : created != null && updated != null ? updated - created : 0;
  const category = run.terminalReason?.category;
  const summary = {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    summaryId: opts.summaryId || `summary_${run.runId}`,
    sourceRunRef: { objectId: run.runId },
    releaseIdentity: { loopId: def.loopId, semanticVersion: def.semanticVersion, packageContentDigest: opts.packageContentDigest ? pickIntegrity(opts.packageContentDigest) : await definitionPackageDigest(def) },
    engineVersion: opts.engineVersion || ENGINE_VERSION,
    terminalState: run.runState,
    terminalReason: { category, detail: SUMMARY_DETAIL[category] || 'The run ended.' },
    nodeStateSummary: { publishedLoop: published, totalNodeCount: last.size, nodeOutcomeCounts, nodeIds: published ? [...last.keys()] : [] },
    durationSeconds: Math.max(0, durationMs) / 1000,
    retryCount: retryCount(out),
    aggregateCostUsd,
    aggregateCost,
    aggregateTokens: tokens,
    localCloudRatio,
    capabilityCategories: CATEGORY_ORDER.filter((c) => cats.has(c)),
    scanState: opts.scanState || 'NOT_YET_SCANNED',
    verificationClaim: null,
    producedAtUtc: opts.producedAtUtc || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
  const problems = checkSummary(summary, { isPublished: () => published });
  if (problems.length) throw new SummaryError('SCHEMA', 'summary failed its own checks: ' + problems.map((p) => `${p.code} ${p.path ?? ''} ${p.message}`).join('; '));
  return summary;
}
export { summarizeRun as summarize };

function pickIntegrity(d) {
  if (!d || typeof d !== 'object' || d.algorithm == null || typeof d.digestHex !== 'string' || !Number.isInteger(d.byteLength)) throw new SummaryError('NO_RELEASE_IDENTITY', 'packageContentDigest must be an IntegrityRef { algorithm, digestHex, byteLength }');
  return { algorithm: d.algorithm, digestHex: d.digestHex, byteLength: d.byteLength };
}

/**
 * Problems with a LoopRunSummary: schema validation (code 'schema'), plus the cross-field rules the schema cannot
 * express: node outcome counts above the node total ('node-counts-exceed-total', adversarial/02) and node IDs
 * disclosed for a release the host does not confirm as published ('published-claim-unconfirmed', adversarial/01;
 * checked only when `isPublished` is given). [] = clean.
 */
export function checkSummary(summary, { isPublished = null } = {}) {
  const out = validateJsonSchema(loopRunSummarySchema, summary).map((e) => ({ code: 'schema', path: e.path, message: e.message }));
  const ns = summary?.nodeStateSummary;
  if (ns && Array.isArray(ns.nodeOutcomeCounts)) {
    const sum = ns.nodeOutcomeCounts.reduce((a, x) => a + (Number.isInteger(x?.count) ? x.count : 0), 0);
    if (Number.isInteger(ns.totalNodeCount) && sum > ns.totalNodeCount) out.push({ code: 'node-counts-exceed-total', path: '/nodeStateSummary', message: `outcome counts sum to ${sum}, above totalNodeCount ${ns.totalNodeCount}` });
  }
  if (typeof isPublished === 'function' && ns?.publishedLoop === true) {
    const ri = summary.releaseIdentity || {};
    if (isPublished(ri.loopId, ri.semanticVersion) !== true) out.push({ code: 'published-claim-unconfirmed', path: '/nodeStateSummary/publishedLoop', message: `publishedLoop is true but ${ri.loopId}@${ri.semanticVersion} is not a published release; node IDs must not be disclosed` });
  }
  return out;
}

// ---- bucketing (result-share stage, §4)

const range = (x, bounds, names) => { for (let i = bounds.length - 1; i >= 0; i--) if (x >= bounds[i]) return names[i + 1]; return names[0]; };
const DURATION = { bounds: [10, 60, 300, 1800, 7200], names: ['UNDER_10_SECONDS', 'TEN_SECONDS_TO_ONE_MINUTE', 'ONE_TO_FIVE_MINUTES', 'FIVE_TO_THIRTY_MINUTES', 'THIRTY_MINUTES_TO_TWO_HOURS', 'OVER_TWO_HOURS'] };
/** Range names per loop-result-share.schema.json; lower bounds inclusive. */
export const bucketDuration = (seconds) => range(Math.max(0, seconds), DURATION.bounds, DURATION.names);
export const bucketRetries = (n) => (n <= 0 ? 'ZERO' : n <= 2 ? 'ONE_TO_TWO' : n <= 5 ? 'THREE_TO_FIVE' : n <= 10 ? 'SIX_TO_TEN' : 'OVER_TEN');
export const bucketNodeCount = (n) => (n <= 0 ? 'ZERO' : n <= 5 ? 'ONE_TO_FIVE' : n <= 20 ? 'SIX_TO_TWENTY' : n <= 50 ? 'TWENTY_ONE_TO_FIFTY' : 'OVER_FIFTY');
export const bucketTokens = (n) => (n <= 0 ? 'ZERO' : n < 1000 ? 'UNDER_ONE_THOUSAND' : n < 10000 ? 'ONE_THOUSAND_TO_TEN_THOUSAND' : n < 100000 ? 'TEN_THOUSAND_TO_ONE_HUNDRED_THOUSAND' : n < 1000000 ? 'ONE_HUNDRED_THOUSAND_TO_ONE_MILLION' : 'OVER_ONE_MILLION');
/** USD major units; compared in hundredths of a cent so binary fractions do not move a boundary. bucketCostMinor takes USD cents. */
export const bucketCostMinor = (cents) => bucketCostUsd(Math.max(0, cents) / 100);
export const bucketCostUsd = (usd) => {
  const m = Math.round(Math.max(0, usd) * 10000); // 1 = $0.0001
  return m === 0 ? 'ZERO' : m < 100 ? 'UNDER_ONE_CENT' : m < 1000 ? 'ONE_CENT_TO_TEN_CENTS' : m < 10000 ? 'TEN_CENTS_TO_ONE_DOLLAR' : m < 100000 ? 'ONE_TO_TEN_DOLLARS' : 'OVER_TEN_DOLLARS';
};

/** The bucketed fields a LoopResultShare carries for this summary (the share stage adds consent, signing, ratings). */
export function bucketSummary(summary) {
  const ns = summary.nodeStateSummary;
  return {
    bucketingVersion: BUCKETING_VERSION,
    durationBucket: bucketDuration(summary.durationSeconds),
    retryCountBucket: bucketRetries(summary.retryCount),
    aggregateCostBucket: summary.aggregateCost && Number.isSafeInteger(summary.aggregateCost.amountMinor) ? bucketCostMinor(summary.aggregateCost.amountMinor) : bucketCostUsd(summary.aggregateCostUsd),
    aggregateTokensBucket: bucketTokens(summary.aggregateTokens),
    nodeStateSummary: {
      publishedLoop: ns.publishedLoop, totalNodeCountBucket: bucketNodeCount(ns.totalNodeCount),
      nodeOutcomeCountBuckets: (ns.nodeOutcomeCounts || []).map((x) => ({ outcome: x.outcome, countBucket: bucketNodeCount(x.count) })),
      nodeIds: ns.publishedLoop ? [...ns.nodeIds] : [],
    },
  };
}

/* Run ledger and run log.
   - RunLedger: the append-only runtime record of everything a run did (state changes, node starts/finishes, gateway
     decisions, budget snapshots). Entries are frozen on append; the only operation is `append`. This is the web
     equivalent of the tamper-evident intent behind Kotlin's ledger; it is in-memory and the host persists it.
   - toLedgerEntries: port of Kotlin GraphRunLedger — one cost/usage entry per completed step, plus one per charged
     attempt that did not become a step (WP-13).
   - toTreeNodes: port of Kotlin GraphRunLog — a run as a detached sub-tree (objective root, one node per step). */

export class RunLedger {
  #entries = [];
  #now;
  constructor(now = Date.now) { this.#now = now; }
  append(type, data = {}) {
    const entry = Object.freeze({ seq: this.#entries.length, atMs: this.#now(), type, ...data });
    this.#entries.push(entry);
    return entry;
  }
  get length() { return this.#entries.length; }
  get entries() { return this.#entries.slice(); }
  ofType(type) { return this.#entries.filter((e) => e.type === type); }
  toJSON() { return this.#entries.slice(); }
}

// ---- pricing: pricing.js is the one pricing path (WP-13); re-exported here for existing importers
import { PricingBook, ON_DEVICE_PRICING, CONSERVATIVE_DEFAULT_PRICING, moneyMinor } from './pricing.js';
import { MICRO_PER_MINOR, microToMinor, costMicroOf } from './budget.js';
export { PricingBook, ON_DEVICE_PRICING, CONSERVATIVE_DEFAULT_PRICING, moneyMinor };

const TIER_OF_STEP = { cloud: 'CLOUD', 'on-device': 'ON_DEVICE' };

/**
 * One LedgerEntry per completed step, correlated 1:1 with `treeNodes` (objective root first, then one per step), then
 * one row per attempt that did not become a step (failed, retried, timed out, abandoned) and still reported usage, so
 * the ledger accounts for every charge the runner made (runtime-06).
 *
 * WP-13 (analytics-06/07, consumers-04):
 *  - tier comes from the step (the executor's or the host's declaration), never from `estimated`; a step with no
 *    declared tier is UNKNOWN, not ON_DEVICE;
 *  - `measuredCostMinor` is the runner's own resolved cost (the same value the budget enforced), so the ledger and the
 *    runner total agree; `estCostMinor` is that cost when known, else the book's estimate for a cloud step;
 *  - a price from the book's fallback is a placeholder: flagged `costSource: 'placeholder'` and never in
 *    measuredCostMinor (use measuredTotalMinor() to sum);
 *  - a typed-tool step is a tool row (Kotlin toolEntry): zero tokens and money, provider 'network' when it names
 *    hosts, model `tool:<id>@<hosts>`, so egress is auditable from the ledger.
 */
export function toLedgerEntries(result, treeNodes, { loopId = null, runId, projectId = null, timestampMillis = 0, pricingBook = new PricingBook(), resolveTokenizerId = (id) => id } = {}) {
  const stepNodes = treeNodes.slice(1);
  const currency = result.currency ?? null;
  const base = (nodeId) => ({ timestampMillis, projectId, chatId: runId, nodeId, surface: 'loop', loopId, currency });
  const rows = result.steps.map((step, i) => {
    const rowId = stepNodes[i]?.id ?? `${runId}:${step.index}`;
    if (step.category === 'TYPED_TOOL') {
      const hosts = Array.isArray(step.hosts) ? step.hosts : [];
      const measured = step.costState === 'priced' ? step.costMinor : 0;
      return {
        ...base(rowId), model: `tool:${step.toolId ?? step.nodeId}${hosts.length ? `@${hosts.join(',')}` : ''}`,
        provider: hosts.length ? 'network' : 'tool', tier: 'ON_DEVICE', inputTokens: 0, outputTokens: 0,
        estCostMinor: measured, measuredCostMinor: measured, ...(step.costState === 'priced' ? { measuredCostMicro: stepMicro(step) } : {}), costSource: step.costState === 'priced' ? 'measured' : 'free',
        latencyMs: Math.max(0, step.durationMs ?? 0), estimated: false, status: 'COMPLETE', attempt: step.attempt ?? 1,
      };
    }
    const tier = TIER_OF_STEP[step.tier] ?? 'UNKNOWN';
    let est = 0; let measured = 0; let costSource;
    if (step.costState === 'priced') { est = measured = step.costMinor; costSource = 'measured'; }
    else if (step.costState === 'free' || tier === 'ON_DEVICE') costSource = 'free';
    else if (tier === 'CLOUD') {
      const tid = resolveTokenizerId(step.model);
      const src = tid != null ? pricingBook.sourceFor(tid) : 'on-device';
      est = src === 'on-device' ? 0 : moneyMinor(step.tokensIn ?? 0, step.tokensOut ?? 0, pricingBook.priceFor(tid));
      costSource = src === 'explicit' ? 'explicit' : src === 'placeholder' ? 'placeholder' : 'unknown';
    } else costSource = 'unknown';
    return {
      ...base(rowId), model: step.model ?? step.role, provider: step.provider ?? (tier === 'ON_DEVICE' ? 'on-device' : tier === 'CLOUD' ? 'cloud' : 'unknown'), tier,
      inputTokens: Math.max(0, step.tokensIn ?? 0), outputTokens: Math.max(0, step.tokensOut ?? 0),
      estCostMinor: Math.max(0, est), measuredCostMinor: Math.max(0, measured), ...(step.costState === 'priced' ? { measuredCostMicro: stepMicro(step) } : {}), costSource,
      latencyMs: Math.max(0, step.durationMs ?? 0), estimated: step.estimated, status: 'COMPLETE', attempt: step.attempt ?? 1,
    };
  });
  for (const c of result.attemptCharges || []) {
    if (c.stepIndex != null) continue; // already a step row
    const priced = c.cost?.state === 'priced';
    const tier = TIER_OF_STEP[c.tier] ?? (c.category === 'TYPED_TOOL' ? 'ON_DEVICE' : 'UNKNOWN');
    rows.push({
      ...base(`${runId}:attempt:${c.nodeId}:${c.attemptNumber ?? 0}${c.late ? ':late' : ''}`), model: c.model ?? c.nodeId,
      provider: c.provider ?? (tier === 'ON_DEVICE' ? 'on-device' : tier === 'CLOUD' ? 'cloud' : 'unknown'), tier,
      inputTokens: Math.max(0, c.tokensIn ?? 0), outputTokens: Math.max(0, c.tokensOut ?? 0),
      estCostMinor: priced ? c.cost.minor : 0, measuredCostMinor: priced ? c.cost.minor : 0, ...(priced ? { measuredCostMicro: costMicroOf(c.cost) } : {}),
      costSource: priced ? 'measured' : c.cost?.state === 'free' ? 'free' : 'unknown',
      latencyMs: 0, estimated: null, status: c.outcome === 'RETRIED' ? 'RETRIED' : c.outcome === 'TIMED_OUT' ? 'TIMED_OUT' : 'FAILED', attempt: c.attemptNumber ?? null,
    });
  }
  return rows;
}

/** The exact micro-minor amount of a priced step (its costMicro, else its costMinor). */
function stepMicro(step) { return costMicroOf({ state: 'priced', minor: step.costMinor, micro: step.costMicro }); }

/** Measured money over ledger rows (placeholders and estimates excluded): the CEILING of the exact micro-minor sum
 *  (rows without measuredCostMicro count their measuredCostMinor), so it equals the runner's totalCostMinor (D2
 *  rounding ruling: a per-row ceiling summed would over-count, a per-row floor under-count). */
export function measuredTotalMinor(entries) {
  return microToMinor(entries.reduce((a, e) => a + (Number.isSafeInteger(e.measuredCostMicro) && microToMinor(e.measuredCostMicro) === (e.measuredCostMinor || 0) ? e.measuredCostMicro : (e.measuredCostMinor || 0) * MICRO_PER_MINOR), 0));
}

export const TAG = Object.freeze({ RUN: 'loopRunId', LOOP: 'loopId', ROLE: 'nodeRole', STEP: 'stepIndex', NODE: 'nodeId', STOPPED: 'stoppedBecause' });
/** Read aliases (owner decision D3: emit nodeId, read nodeId and Kotlin's bpmnNodeId). */
export const TAG_READ_ALIASES = Object.freeze({ [TAG.NODE]: ['nodeId', 'bpmnNodeId'] });
/** Reads a tag from tree-node metadata through its aliases (the emitted key first). */
export function readTag(metadata, tag) {
  if (!metadata) return undefined;
  for (const k of TAG_READ_ALIASES[tag] || [tag]) if (metadata[k] !== undefined) return metadata[k];
  return undefined;
}

/** Detached sub-tree: objective root (parentId null) then one assistant node per step, chained in order. */
export function toTreeNodes(objective, result, { loopRunId, loopId = null, now = 0, idGen }) {
  const tag = (role, extra = {}) => ({ [TAG.RUN]: loopRunId, ...(loopId != null ? { [TAG.LOOP]: loopId } : {}), [TAG.ROLE]: role, ...extra });
  const nodes = [];
  const root = { id: idGen(), parentId: null, role: 'user', content: objective, createdAt: now, metadata: tag('objective', { [TAG.STOPPED]: result.stoppedBecause }) };
  nodes.push(root);
  let parent = root.id;
  for (const step of result.steps) {
    const n = {
      id: idGen(), parentId: parent, role: 'assistant', content: typeof step.output === 'string' ? step.output : JSON.stringify(step.output),
      modelId: step.model, createdAt: now, metadata: tag(step.role, { [TAG.STEP]: String(step.index), [TAG.NODE]: step.nodeId }),
    };
    nodes.push(n); parent = n.id;
  }
  return nodes;
}

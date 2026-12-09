// The `ledger` kind (WP-13). Input forms:
//   { result, pricingBook?: {entries, fallback?, currency?}, tokenizerIds?: {model: tokenizerId} }
//       -> { rows: [...] , measuredTotalMinor }   toLedgerEntries over a GraphRunResult-shaped object
//   { op: 'readTag', metadata, tag }               -> { value }                 (owner decision D3 read aliases)
//   { op: 'treeTags', result }                     -> { keys: [metadata keys of the first step node] }
//   a scripted run (corpus README "Scripted runs") -> the run observation with `ledger` rows (observeLedger forced on)
import { toLedgerEntries, toTreeNodes, PricingBook, readTag, measuredTotalMinor } from '../../../index.js';
import { runScenario, ledgerRows, matchWithLedgerInvariant } from '../scenario-harness.js';

export const isolate = true;

export async function run(input) {
  if (input?.op === 'readTag') return { value: readTag(input.metadata, input.tag) ?? null };
  if (input?.op === 'treeTags') {
    let n = 0;
    const nodes = toTreeNodes('o', input.result, { loopRunId: 'run', idGen: () => `n${n++}` });
    return { keys: Object.keys(nodes[1]?.metadata || {}).sort() };
  }
  if (input?.result) {
    let n = 0;
    const r = input.result;
    const nodes = toTreeNodes('o', r, { loopRunId: 'run', idGen: () => `n${n++}` });
    const b = input.pricingBook;
    const book = b ? new PricingBook(b.entries || {}, b.fallback || undefined, { currency: b.currency || 'USD' }) : new PricingBook();
    const ids = input.tokenizerIds || null;
    const rows = toLedgerEntries(r, nodes, { runId: 'run', timestampMillis: 0, pricingBook: book, resolveTokenizerId: ids ? (m) => ids[m] ?? m : (m) => m });
    return { rows: ledgerRows(rows), measuredTotalMinor: measuredTotalMinor(rows) };
  }
  return runScenario({ ...input, observeLedger: true });
}

export const match = matchWithLedgerInvariant;

// The `budget` kind. Default input: a scripted run (../scenario-harness.js; corpus README "Scripted runs"), matched
// with the generic rules plus the WP-13 ledger invariant. WP-13 adds pure money and budget operations, by input.op:
//   toMinor     { amount, currency, rounding? }              -> { amountMinor } | { error: true }
//   limits      { definition, budget? }                      -> effectiveLimits(definition, budget) | { error: true, code } (MoneyError)
//   stopReason  { reason }                                   -> { stop: parseStopReason(reason) }  (alias table)
//   price       { isCloud, usage: {tokensIn, tokensOut} | null, tokenizerId, book: {entries, fallback?, currency?} }
//                                                            -> priceStep (Kotlin StepPricing.price)
//   resolveCost { usage | null, category, declaredTier?, book?, currency }
//                                                            -> resolveCost (the per-attempt StepCost the runner uses)
import { toMinor, effectiveLimits, parseStopReason, priceStep, resolveCost, PricingBook } from '../../../index.js';
import { runScenario, matchWithLedgerInvariant } from '../scenario-harness.js';

export const isolate = true;

const bookOf = (b) => (b ? new PricingBook(b.entries || {}, b.fallback || undefined, { currency: b.currency || 'USD' }) : null);

// limits / price / resolveCost: a MoneyError (a fractional override or pricing rate, w2fix-b) is { error: true, code, message }
const moneyErr = (f) => { try { return f(); } catch (e) { if (e && e.name === 'MoneyError') return { error: true, code: e.code, message: e.message }; throw e; } };

export async function run(input) {
  switch (input?.op) {
    case 'toMinor':
      try { return { amountMinor: toMinor(input.amount, input.currency, input.rounding ? { rounding: input.rounding } : {}) }; }
      catch (e) { return { error: true, message: e.message }; }
    case 'limits': return moneyErr(() => effectiveLimits(input.definition, input.budget ?? null));
    case 'stopReason': return { stop: parseStopReason(input.reason) };
    case 'price': return moneyErr(() => priceStep({ isCloud: input.isCloud, tokensIn: input.usage?.tokensIn ?? null, tokensOut: input.usage?.tokensOut ?? null, tokenizerId: input.tokenizerId ?? null, book: bookOf(input.book) }));
    case 'resolveCost': return moneyErr(() => resolveCost({ u: input.usage ?? null, category: input.category ?? null, declaredTier: input.declaredTier ?? null, book: bookOf(input.book), currency: input.currency ?? null }));
    default: return runScenario(input);
  }
}

export const match = matchWithLedgerInvariant;

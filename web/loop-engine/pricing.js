/* Pricing: the one path that turns reported usage into money (WP-13; analytics-05/06, parity-03, consumers-03/04).

   Port of Kotlin PricingBook / UsagePricing / StepPricing. Executors report usage, not money:
     ctx.reportUsage({ tokensIn, tokensOut, tier: 'cloud' | 'on-device', provider, model, measured, cost?, toolCalls })
   `measured` (default true when token counts are given) says the counts come from the provider, not an estimate.
   resolveCost() gives each attempt a StepCost:
     { state: 'priced', minor, micro, source: 'measured' | 'explicit-price' }   money known: `micro` is the exact
                                                                         amount in micro-minor units, `minor` its ceiling
     { state: 'free',   reason }                                         on-device model, or a non-model node
     { state: 'unknown', reason }                                        a cloud model whose price cannot be known
     { state: 'not-measured', reason }                                   nobody measured money for this model step
   The PricingBook's fallback rate is a labelled placeholder, never a quote: the budget never uses it, and the ledger
   flags it (costSource 'placeholder') and never sums it as measured. */

import { isMoney, currencyExponent, normalizeTier, microToMinor, costMicroOf, toMicroMinor, MoneyError, tokenCountIssue } from './budget.js';

export const ON_DEVICE_PRICING = Object.freeze({ centsPer1kInput: 0, centsPer1kOutput: 0 });
export const CONSERVATIVE_DEFAULT_PRICING = Object.freeze({ centsPer1kInput: 1, centsPer1kOutput: 3 });

/** A rate is a finite number of minor units per 1000 tokens, at least 0: a negative or non-number rate throws MoneyError
 *  LOOP-PRICING-RATE on every surface (w2fix-b, verify:parity minor 3). A fractional rate is allowed and read exactly to
 *  three decimals, rounded up beyond (the D2 rounding ruling, w2fix-a; it supersedes w2fix-b's whole-number rule). */
function checkRate(p) {
  for (const k of ['centsPer1kInput', 'centsPer1kOutput']) {
    const v = p ? p[k] : undefined;
    if (!(typeof v === 'number' && Number.isFinite(v) && v >= 0)) throw new MoneyError(`pricing ${k} must be a finite number of minor units per 1000 tokens, at least 0, got ${JSON.stringify(v)}`, 'LOOP-PRICING-RATE');
  }
}

/** Per-model rates in minor units of `currency` per 1000 tokens. Entries given to the constructor or with() are
 *  explicit; the fallback is a placeholder. */
export class PricingBook {
  constructor(byModel = {}, fallback = CONSERVATIVE_DEFAULT_PRICING, { currency = 'USD' } = {}) {
    for (const p of [...Object.values(byModel || {}), fallback]) checkRate(p);
    this.byModel = { ...byModel }; this.fallback = fallback; this.currency = currency;
  }
  /** An explicit entry, else ON_DEVICE for a non-`cloud:` id, else the fallback (placeholder). */
  priceFor(modelId) {
    if (Object.prototype.hasOwnProperty.call(this.byModel, modelId)) return this.byModel[modelId];
    return String(modelId).startsWith('cloud:') ? this.fallback : ON_DEVICE_PRICING;
  }
  isExplicit(modelId) { return modelId != null && Object.prototype.hasOwnProperty.call(this.byModel, modelId); }
  /** 'explicit' | 'placeholder' (the fallback for a cloud: id) | 'on-device' (any other unlisted id). */
  sourceFor(modelId) { return this.isExplicit(modelId) ? 'explicit' : String(modelId).startsWith('cloud:') ? 'placeholder' : 'on-device'; }
  with(modelId, pricing) { return new PricingBook({ ...this.byModel, [modelId]: pricing }, this.fallback, { currency: this.currency }); }
  without(modelId) { const m = { ...this.byModel }; delete m[modelId]; return new PricingBook(m, this.fallback, { currency: this.currency }); }
  withFallback(pricing) { return new PricingBook(this.byModel, pricing, { currency: this.currency }); }
  withCurrency(currency) { currencyExponent(currency); return new PricingBook(this.byModel, this.fallback, { currency }); }
}

/**
 * A rate in minor units per 1000 tokens as integer micro-minor units per token (rate x 1000), read through the rate's
 * shortest decimal text: exact for a rate with at most three decimals, rounded UP for a finer one (a price is never
 * under-counted). Throws on a negative or non-finite rate.
 */
export function rateMicroPerToken(rate) {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) throw new RangeError(`a price must be a finite non-negative number of minor units per 1000 tokens, got ${rate}`);
  // toMicroMinor with a 0-exponent currency gives the value x 10^6; a per-1000-token rate needs x 10^3
  const x6 = toMicroMinor(rate, 'XAF');
  return Math.ceil(x6 / 1000);
}

/** The exact price of a token count in micro-minor units (D2 rounding ruling: no per-direction or per-attempt floor). */
export function moneyMicro(tokensIn, tokensOut, pricing) {
  const m = (tokensIn || 0) * rateMicroPerToken(pricing.centsPer1kInput) + (tokensOut || 0) * rateMicroPerToken(pricing.centsPer1kOutput);
  if (!Number.isSafeInteger(m)) throw new RangeError('price too large to count exactly');
  return m;
}

/** Integer minor units: the CEILING of the exact price (22*300/1000 = 6.6 plus 6*1500/1000 = 9 is 15.6 -> 16). The
 *  former per-direction floor under-counted (review r2) and was dropped by the D2 rounding ruling. */
export function moneyMinor(tokensIn, tokensOut, pricing) {
  return microToMinor(moneyMicro(tokensIn, tokensOut, pricing));
}

/** The book key for a usage report: `pricingKey`, else `model` as given, else `${provider}:${model}`. */
export function pricingKeys(u) {
  const keys = [];
  if (u.pricingKey) keys.push(u.pricingKey);
  if (u.model) keys.push(u.model);
  if (u.provider && u.model) keys.push(`${u.provider}:${u.model}`);
  return keys;
}

/** Kotlin StepPricing.price: never a guess. `isCloud` is the executing engine's own tier, never inferred from tokens. */
export function priceStep({ isCloud, tokensIn = null, tokensOut = null, tokenizerId = null, book = null }) {
  if (!isCloud) return { state: 'free', reason: 'on-device' };
  // token counts are non-negative integers; anything else is never coerced ("10") or truncated (LOOP-USAGE-INVALID)
  for (const [k, v] of [['tokensIn', tokensIn], ['tokensOut', tokensOut]]) { const issue = tokenCountIssue(v); if (issue) return { state: 'not-measured', reason: `usage report rejected: ${k} is ${issue}` }; }
  const total = (tokensIn ?? 0) + (tokensOut ?? 0);
  if (tokensIn == null && tokensOut == null) return { state: 'unknown', reason: 'the provider reported no usage' };
  if (total <= 0) return { state: 'unknown', reason: 'the provider reported no usage' };
  if (tokenizerId == null || !book || !book.isExplicit(tokenizerId)) return { state: 'unknown', reason: 'no price is set for this model' };
  let micro;
  try { micro = moneyMicro(tokensIn ?? 0, tokensOut ?? 0, book.priceFor(tokenizerId)); } catch (e) { return { state: 'unknown', reason: `unreadable price: ${e.message}` }; }
  return { state: 'priced', minor: microToMinor(micro), micro, source: 'explicit-price' };
}

/**
 * The StepCost of one attempt from what its executor reported (`u`, accumulated reportUsage calls; null = nothing
 * reported), the node category, the host's tier declaration (`tierOf(node)`), the run's PricingBook and the budget
 * currency. Returns { cost, tier, deprecated? }.
 *  - `costUnknown` (a reason string; a subloop step whose child cost is unknown) is unknown;
 *  - a BOUNDED_SUBLOOP attempt that reported nothing is not-measured (its child may have spent; review MAJOR 2: a
 *    subloop cut off by the wall clock reports nothing and must not read as a known zero);
 *  - an explicit cost (Money, or a legacy number of major units in the budget currency: deprecated) is measured;
 *    a Money in another currency is unknown (no exchange rate);
 *  - an on-device tier is free;
 *  - a node that is not MODEL_INFERENCE and reports no cloud tier is free (tools, transforms, verifiers, humans:
 *    Kotlin prices tool steps at zero);
 *  - a model step is priced from measured provider usage and an explicit book entry; otherwise unknown, or
 *    not-measured when nothing at all was reported.
 */
export function resolveCost({ u = null, category = null, declaredTier = null, book = null, currency = null, dispatched = true }) {
  const tier = normalizeTier(u?.tier) ?? normalizeTier(declaredTier);
  // a rejected usage report (a token count that is not a non-negative integer, LOOP-USAGE-INVALID): nothing it says is
  // measured, so the attempt's money is not measured either, whatever tier or cost it claimed (fail closed)
  if (u && typeof u.usageInvalid === 'string' && u.usageInvalid) return { tier, cost: { state: 'not-measured', reason: `usage report rejected: ${u.usageInvalid}` } };
  // WP-14: a subloop step whose child run could not measure its money reports why; it is unknown, never free
  if (u && typeof u.costUnknown === 'string' && u.costUnknown) return { tier, cost: { state: 'unknown', reason: u.costUnknown } };
  if (u && u.cost != null) {
    if (isMoney(u.cost)) {
      if (currency && u.cost.currency !== currency) return { tier, cost: { state: 'unknown', reason: `cost reported in ${u.cost.currency}, budget is in ${currency}; there is no exchange rate` } };
      return { tier, cost: { state: 'priced', minor: u.cost.amountMinor, micro: costMicroOf(u.cost), source: 'measured' } };
    }
    if (typeof u.cost === 'number') {
      if (!currency) return { tier, deprecated: true, cost: { state: 'unknown', reason: 'a bare cost number has no currency' } };
      try { const micro = toMicroMinor(u.cost, currency); return { tier, deprecated: true, cost: { state: 'priced', minor: microToMinor(micro), micro, source: 'measured' } }; }
      catch (e) { return { tier, deprecated: true, cost: { state: 'unknown', reason: `unreadable cost: ${e.message}` } }; }
    }
    return { tier, cost: { state: 'unknown', reason: 'unreadable cost (expected { amountMinor, currency })' } };
  }
  if (tier === 'on-device') return { tier, cost: { state: 'free', reason: 'on-device' } };
  // a subloop (host-run or engine-run) bills whatever its child spent: it is free only when it says its child spent
  // nothing (costKnownZero, from subloop.js childUsage; the child's tokens are not priced again) or ran on-device; tokens
  // without a cost or a tier are not a known zero (verify:money wave-2 minor 1), and nothing reported is not either (review MAJOR 2)
  if (category === 'BOUNDED_SUBLOOP' && u?.costKnownZero === true) return { tier, cost: { state: 'free', reason: 'the subloop\'s child run spent no money' } };
  if (category === 'BOUNDED_SUBLOOP' && tier !== 'cloud') {
    if (u) return { tier, cost: { state: 'not-measured', reason: 'the subloop reported usage without a cost or a tier (its child run may have spent)' } };
    if (dispatched !== false) return { tier, cost: { state: 'not-measured', reason: 'the subloop reported no usage (its child run may have spent)' } };
  }
  if (category !== 'MODEL_INFERENCE' && tier !== 'cloud') return { tier, cost: { state: 'free', reason: `${category || 'node'} reports no spend` } };
  if (!u) return { tier, cost: { state: 'not-measured', reason: 'money was not measured for this step' } };
  if (u.measured === false || (u.measured == null && u.estimated === true)) return { tier, cost: { state: 'unknown', reason: 'usage is an estimate, not provider-reported' } };
  if (book && currency && book.currency && book.currency !== currency) return { tier, cost: { state: 'unknown', reason: `prices are in ${book.currency}, budget is in ${currency}; there is no exchange rate` } };
  const keys = pricingKeys(u);
  const key = keys.find((k) => book?.isExplicit(k)) ?? keys[0] ?? null;
  const p = priceStep({ isCloud: true, tokensIn: u.tokensIn ?? null, tokensOut: u.tokensOut ?? null, tokenizerId: key, book });
  return { tier: p.state === 'priced' ? tier ?? 'cloud' : tier, cost: p };
}

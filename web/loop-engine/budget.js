/* Money and budgets (WP-13; owner decision D2, approved 2026-12-09).

   Money is { amountMinor: integer, currency: ISO 4217 code }, in the currency's minor units (cents for USD, yen for
   JPY, fils for BHD). There is no exchange rate anywhere: a charge in a different currency from the budget is an
   unknown cost, never a converted one (Kotlin LoopBudget: "the currency label is the user's CurrencyPref, with no
   exchange rate ever").

   The definition's money budget is read from `budgets.cost.amountMinor` when present, else from the legacy
   `budgets.cost.amount`: an integer in major units or a decimal string ("0.05"), converted exactly by the currency's
   exponent. A legacy bare fraction (0.05, a LOOP-PKG-003 error under fb-loop-canon-1) is still read, through its
   shortest decimal form, so existing files keep loading.

   Rounding (orchestrator ruling under D2, 2026-12-09): money is never under-counted. A run accumulates its spend
   exactly, in integer micro-minor units (1/1,000,000 of a minor unit: MICRO_PER_MINOR), and every total, cap check
   and report is the CEILING of that exact sum in minor units. A single attempt's own minor amount (a step's costMinor,
   an estimate) is the ceiling of that attempt alone. Per-token prices with at most three decimals of a minor unit per
   1000 tokens are exact in micro-minor units; a finer rate is rounded up (pricing.js).

   Budget accounting lives in UsageMeter: every attempt's usage is charged whatever its outcome (runtime-06); limits
   are checked before dispatch ("is there room for another step?") and after every step receipt ("did the step that
   just finished overrun?", §18), and with a money cap an unknown or unmeasured cost stops the run (Kotlin StepCost
   semantics, runtime-05 / parity-03). */

/** ISO 4217 minor-unit exponents that differ from 2 (every other code uses 2). */
export const ISO4217_EXPONENTS = Object.freeze({
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0,
  XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  CLF: 4, UYW: 4,
});
const CURRENCY_RE = /^[A-Z]{3}$/;

export class MoneyError extends Error { constructor(m, code = 'LOOP-MONEY') { super(m); this.name = 'MoneyError'; this.code = code; } }

/** Minor-unit exponent of an ISO 4217 code (2 unless listed in ISO4217_EXPONENTS). */
export function currencyExponent(currency) {
  if (!CURRENCY_RE.test(String(currency ?? ''))) throw new MoneyError(`'${currency}' is not an ISO 4217 currency code`);
  return Object.prototype.hasOwnProperty.call(ISO4217_EXPONENTS, currency) ? ISO4217_EXPONENTS[currency] : 2;
}

export function money(amountMinor, currency) {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new MoneyError(`amountMinor must be a non-negative integer, got ${amountMinor}`);
  currencyExponent(currency);
  return { amountMinor, currency };
}

export function isMoney(x) {
  return !!x && typeof x === 'object' && Number.isSafeInteger(x.amountMinor) && x.amountMinor >= 0 && CURRENCY_RE.test(String(x.currency ?? ''));
}

const DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;

/**
 * Major units to integer minor units of `currency`. `amount` is an integer, a decimal string ("12.5", "0.05") or, for
 * legacy values only, a fractional number (read through its shortest decimal form, so 0.05 is exactly 5 cents).
 * `rounding` applies only when the value has more decimals than the currency allows: 'exact' (default) throws,
 * 'up' rounds a charge up (a spend is never under-counted), 'down' rounds a cap down (a cap is never loosened).
 */
export function toMinor(amount, currency, { rounding = 'exact' } = {}) {
  const exp = currencyExponent(currency);
  let text;
  if (typeof amount === 'number') {
    if (!Number.isFinite(amount) || amount < 0) throw new MoneyError(`money amount must be a finite non-negative number, got ${amount}`);
    text = Number.isInteger(amount) ? BigInt(amount).toString() : decimalText(amount);
  } else if (typeof amount === 'string') text = amount.trim();
  else throw new MoneyError(`money amount must be a number or a decimal string, got ${typeof amount}`);
  const m = DECIMAL_RE.exec(text);
  if (!m) throw new MoneyError(`'${amount}' is not a decimal amount`);
  const [, whole, frac = ''] = m;
  const kept = frac.slice(0, exp).padEnd(exp, '0');
  const dropped = frac.slice(exp);
  let minor = BigInt(whole) * 10n ** BigInt(exp) + BigInt(kept || '0');
  if (/[1-9]/.test(dropped)) {
    if (rounding === 'up') minor += 1n;
    else if (rounding !== 'down') throw new MoneyError(`${amount} ${currency} has more than ${exp} decimal places`);
  }
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new MoneyError(`${amount} ${currency} is too large`);
  return Number(minor);
}

/** Shortest round-tripping decimal text of a finite non-negative number, without exponent notation. */
function decimalText(n) {
  const s = String(n);
  if (!/e/i.test(s)) return s;
  const [mant, e] = s.split(/e/i);
  const exp = Number(e);
  const [i, f = ''] = mant.split('.');
  const digits = i + f;
  const point = i.length + exp;
  if (point <= 0) return '0.' + '0'.repeat(-point) + digits;
  if (point >= digits.length) return digits + '0'.repeat(point - digits.length);
  return digits.slice(0, point) + '.' + digits.slice(point);
}

/** Micro-minor units per minor unit: the exact unit a run accumulates money in (D2 rounding ruling). */
export const MICRO_PER_MINOR = 1_000_000;

/** The ceiling, in minor units, of an exact amount of micro-minor units (a charge is never under-counted). */
export function microToMinor(micro) { return micro <= 0 ? 0 : Math.ceil(micro / MICRO_PER_MINOR); }

/** The exact micro-minor amount of a StepCost or a Money (`micro` / `microMinor` when present and consistent with the
 *  minor amount, else the minor amount itself). 0 for anything that is not priced Money. */
export function costMicroOf(c) {
  if (!c) return 0;
  const minor = c.state === 'priced' ? c.minor : Number.isSafeInteger(c.amountMinor) ? c.amountMinor : null;
  if (!Number.isSafeInteger(minor) || minor < 0) return 0;
  const micro = c.state === 'priced' ? c.micro : c.microMinor;
  if (Number.isSafeInteger(micro) && micro >= 0 && microToMinor(micro) === minor) return micro;
  return minor * MICRO_PER_MINOR;
}

/**
 * Major units to integer micro-minor units of `currency`: exact up to six decimals beyond the currency's exponent,
 * rounded UP beyond that (a charge is never under-counted). Same inputs as toMinor.
 */
export function toMicroMinor(amount, currency) {
  const exp = currencyExponent(currency) + 6;
  let text;
  if (typeof amount === 'number') {
    if (!Number.isFinite(amount) || amount < 0) throw new MoneyError(`money amount must be a finite non-negative number, got ${amount}`);
    text = Number.isInteger(amount) ? BigInt(amount).toString() : decimalText(amount);
  } else if (typeof amount === 'string') text = amount.trim();
  else throw new MoneyError(`money amount must be a number or a decimal string, got ${typeof amount}`);
  const m = DECIMAL_RE.exec(text);
  if (!m) throw new MoneyError(`'${amount}' is not a decimal amount`);
  const [, whole, frac = ''] = m;
  let micro = BigInt(whole) * 10n ** BigInt(exp) + BigInt(frac.slice(0, exp).padEnd(exp, '0') || '0');
  if (/[1-9]/.test(frac.slice(exp))) micro += 1n;
  if (micro > BigInt(Number.MAX_SAFE_INTEGER)) throw new MoneyError(`${amount} ${currency} is too large`);
  return Number(micro);
}

/** Minor units to a major-unit number (display and the legacy `totalCost` field only; never used for arithmetic). */
export function toMajor(amountMinor, currency) {
  return amountMinor / 10 ** currencyExponent(currency);
}

/** The definition's money budget as Money, or null when it declares none (or an unreadable one: see moneyBudgetIssue).
 *  When both `amountMinor` and the legacy `amount` are given and disagree, the STRICTER (smaller) cap wins and
 *  validation reports LOOP-BUDGET-003 (moneyBudgetConflict). */
export function budgetCostOf(def) {
  const c = def?.budgets?.cost;
  if (!c || typeof c !== 'object') return null;
  let fromMinor = null; let fromAmount = null;
  try { if (c.amountMinor != null) fromMinor = money(c.amountMinor, c.currency); } catch { return null; }
  try { if (c.amount != null) fromAmount = money(toMinor(c.amount, c.currency, { rounding: 'down' }), c.currency); } catch { if (!fromMinor) return null; }
  if (fromMinor && fromAmount) return fromAmount.amountMinor < fromMinor.amountMinor ? fromAmount : fromMinor;
  return fromMinor || fromAmount;
}

/** Both `amountMinor` and the legacy `amount` given, readable, and different: { amountMinor, amountAsMinor, currency,
 *  effective } (effective = the stricter one, which budgetCostOf uses); else null. */
export function moneyBudgetConflict(def) {
  const c = def?.budgets?.cost;
  if (!c || typeof c !== 'object' || c.amountMinor == null || c.amount == null) return null;
  let a; let b;
  try { a = money(c.amountMinor, c.currency).amountMinor; b = toMinor(c.amount, c.currency, { rounding: 'down' }); } catch { return null; }
  return a === b ? null : { amountMinor: a, amountAsMinor: b, currency: c.currency, effective: Math.min(a, b) };
}

/** Why the definition's money budget cannot be read (null when it can, or when there is none). */
export function moneyBudgetIssue(def) {
  const c = def?.budgets?.cost;
  if (!c || typeof c !== 'object') return null;
  try {
    if (c.amountMinor != null) { money(c.amountMinor, c.currency); return null; }
    if (c.amount != null) { toMinor(c.amount, c.currency, { rounding: 'down' }); return null; }
  } catch (e) { return e.message; }
  return null;
}

/** The code of a rejected usage report (proposed v1.1 LOOP-USAGE-001). */
export const USAGE_INVALID_CODE = 'LOOP-USAGE-INVALID';

/** Why a reported token count is unusable, or null when it is absent (null/undefined) or a non-negative safe integer.
 *  A fractional, negative, string, boolean or non-finite count is rejected on every surface (Kotlin Budget.tokenCountIssue):
 *  the step's usage becomes not-measured and the run fails closed on money and tokens (owner decision D2: never under-count). */
export function tokenCountIssue(v) {
  if (v == null) return null;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return null;
  return typeof v === 'number' ? (Number.isFinite(v) ? (v < 0 ? 'negative' : 'not a whole number') : 'not finite') : `a ${typeof v}, not a number`;
}

/** Budget dimensions, in the order checks report them. `rounds` is the D2 amendment's cycle bound (budgets.rounds). */
export const BUDGET_DIMENSIONS = Object.freeze(['steps', 'wall', 'tokens', 'cost', 'toolCalls', 'rounds']);

/** The stop detail when a token cap cannot be enforced because a usage report was rejected (LOOP-USAGE-INVALID). */
export const UNKNOWN_TOKENS_STOP_REASON = 'token count unknown - cannot enforce the token budget';

/** The stop detail when a tool-call cap cannot be enforced because a tool-call count was rejected (LOOP-USAGE-INVALID). */
export const UNKNOWN_TOOL_CALLS_STOP_REASON = 'tool-call count unknown - cannot enforce the tool-call budget';

/** Kotlin StepPricing.UNKNOWN_STOP_REASON: the stop detail when a money cap cannot be enforced. */
export const UNKNOWN_COST_STOP_REASON = 'cost unknown - cannot enforce the money budget';

/** Legacy and cross-surface stop-reason strings -> the structured dimension (D2 stop-reason vocabulary). */
export const STOP_REASON_ALIASES = Object.freeze({
  'budget:steps': 'steps', 'budget:wall': 'wall', 'budget:tokens': 'tokens', 'budget:cost': 'cost',
  'budget:toolCalls': 'toolCalls', 'budget:rounds': 'rounds',
  'budget:spend': 'cost', // Kotlin LoopBudget.maxSpendMinor
  [UNKNOWN_COST_STOP_REASON]: 'cost', // Kotlin StepPricing.UNKNOWN_STOP_REASON
});

/** The structured budget stop for a stop-reason string: {kind:'budget', dimension, costUnknown?} or null. */
export function parseStopReason(reason) {
  const s = String(reason ?? '');
  if (Object.prototype.hasOwnProperty.call(STOP_REASON_ALIASES, s)) {
    return { kind: 'budget', dimension: STOP_REASON_ALIASES[s], ...(s === UNKNOWN_COST_STOP_REASON ? { costUnknown: true } : {}) };
  }
  return null;
}

/** The canonical stop-reason string the JS engine emits for a dimension. */
export const stopReasonFor = (dimension) => `budget:${dimension}`;

const nonNegInt = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : null);
const min = (a, c) => (a == null ? c : c == null ? a : Math.min(a, c));

/**
 * Limits from the definition's budgets, tightened by an optional per-run override. Override keys (Kotlin LoopBudget
 * names where they exist): maxSteps, maxWallMs, maxTokensTotal, maxToolCalls, maxRounds, and money as maxCostMinor or
 * maxSpendMinor (minor units of the budget currency) or the legacy maxCost (major units, deprecated).
 * 0 tokens / cost / toolCalls means "none permitted"; 0 wall-clock means "no wall-clock limit declared".
 * `cost` is the money cap in minor units; `costMajor` the same in major units (display only).
 */
/** Override keys that must be whole numbers (w2fix-b). */
export const OVERRIDE_INT_KEYS = Object.freeze(['maxSteps', 'maxWallMs', 'maxTokensTotal', 'maxToolCalls', 'maxCostMinor', 'maxSpendMinor', 'maxRounds']);
export function effectiveLimits(def, override) {
  const b = def?.budgets || {};
  const declared = budgetCostOf(def);
  const currency = declared?.currency ?? (CURRENCY_RE.test(String(override?.currency ?? '')) ? override.currency : null);
  // A per-run override (from a host, replay, an experiment or a subloop carve) is a whole number: a fractional or non-number value
  // throws MoneyError LOOP-BUDGET-OVERRIDE on every surface, never truncated (the JVM did) or kept (JS did), and never ignored (an
  // ignored cap fails open). w2fix-b, verify:parity minor 3. What a negative value means is unchanged (and the same on both surfaces).
  // The legacy maxCost (major units) is converted, rounding down.
  for (const k of OVERRIDE_INT_KEYS) {
    const v = override?.[k];
    if (v != null && !Number.isSafeInteger(v)) throw new MoneyError(`budget override ${k} must be a whole number, got ${JSON.stringify(v)}`, 'LOOP-BUDGET-OVERRIDE');
  }
  let overrideCost = override?.maxCostMinor ?? override?.maxSpendMinor ?? null;
  if (overrideCost == null && typeof override?.maxCost === 'number' && override.maxCost >= 0) {
    overrideCost = currency ? toMinor(override.maxCost, currency, { rounding: 'down' }) : null;
  }
  const cost = min(declared ? declared.amountMinor : null, nonNegInt(overrideCost));
  const limits = {
    steps: min(Number.isFinite(b.steps) ? b.steps : null, override?.maxSteps ?? null),
    wallMs: min(b.wallClockSeconds > 0 ? b.wallClockSeconds * 1000 : null, override?.maxWallMs ?? null),
    tokens: min(Number.isFinite(b.tokens) ? b.tokens : null, override?.maxTokensTotal ?? null),
    cost, currency,
    toolCalls: min(Number.isFinite(b.toolCalls) ? b.toolCalls : null, override?.maxToolCalls ?? null),
    rounds: min(Number.isSafeInteger(b.rounds) && b.rounds >= 1 ? b.rounds : null, Number.isSafeInteger(override?.maxRounds) && override.maxRounds >= 1 ? override.maxRounds : null),
  };
  limits.costMajor = cost != null && currency ? toMajor(cost, currency) : null;
  return limits;
}

const TIERS = new Set(['cloud', 'on-device']);
export const normalizeTier = (t) => (TIERS.has(t) ? t : t === 'ON_DEVICE' || t === 'onDevice' || t === 'local' ? 'on-device' : t === 'CLOUD' ? 'cloud' : null);

/**
 * Run-level usage and budget accounting. One instance per run; the runner charges every attempt through charge() and
 * asks exhausted() before dispatch ('pre'), after each step receipt ('post') and between retries ('pre').
 * A `pool` ({ reserve(estimate), charge(usage), remaining() }, all optional) is a shared budget above this run
 * (experiments, WP-15): it is charged with every attempt and consulted on every check.
 */
export class UsageMeter {
  constructor(limits, { pool = null, now = Date.now, runStart = now(), steps = () => 0 } = {}) {
    this.limits = limits; this.pool = pool; this.now = now; this.runStart = runStart; this.stepCount = steps;
    this.tokensIn = 0; this.tokensOut = 0; this.tokensCounted = false; this.unknownTokens = null; this.unknownToolCalls = null;
    this.costMicro = 0; this.unknownCost = null; this.unknownCostCount = 0;
    this.toolCalls = 0; this.rounds = 1; this.attempts = 0;
    this.tierSplit = { cloud: blankTier(), 'on-device': blankTier(), unknown: blankTier() };
    this.poolErrors = [];
  }
  get tokens() { return this.tokensIn + this.tokensOut; }
  /** Known spend in minor units: the ceiling of the exact micro-minor sum (D2 rounding ruling). */
  get costMinor() { return microToMinor(this.costMicro); }
  elapsed() { return this.now() - this.runStart; }

  /** Charges one resolved attempt (or a late report of one): { tokensIn, tokensOut, toolCalls, tier, cost:{state, minor, reason} }. */
  charge(c) {
    // a rejected usage report (LOOP-USAGE-INVALID): the token count is unknown, so a token cap can no longer be enforced
    // (a report whose only rejected field is toolCalls leaves the token count known: usageInvalid is then toolCallsInvalid)
    if (c.usageInvalid && c.usageInvalid !== c.toolCallsInvalid && this.unknownTokens == null) this.unknownTokens = String(c.usageInvalid);
    if (c.toolCallsInvalid && this.unknownToolCalls == null) this.unknownToolCalls = String(c.toolCallsInvalid);
    if (c.tokensIn != null) { this.tokensIn += c.tokensIn; this.tokensCounted = true; }
    if (c.tokensOut != null) { this.tokensOut += c.tokensOut; this.tokensCounted = true; }
    this.toolCalls += c.toolCalls || 0;
    const st = c.cost?.state;
    if (st === 'priced') {
      this.costMicro += costMicroOf(c.cost);
      // beyond 2^53 micro-minor units (about 9e9 minor units) the sum is no longer exact: fail closed
      if (!Number.isSafeInteger(this.costMicro)) { this.unknownCostCount++; if (this.unknownCost == null) this.unknownCost = 'spend too large to count exactly'; }
    } else if (st === 'unknown' || st === 'not-measured') { this.unknownCostCount++; if (this.unknownCost == null) this.unknownCost = c.cost.reason || 'cost unknown'; }
    const t = this.tierSplit[c.tier === 'cloud' || c.tier === 'on-device' ? c.tier : 'unknown'];
    t.attempts++; t.tokensIn += c.tokensIn || 0; t.tokensOut += c.tokensOut || 0;
    if (st === 'priced') { t.costMicro += costMicroOf(c.cost); t.costMinor = microToMinor(t.costMicro); }
    if (st === 'unknown' || st === 'not-measured') t.unknownCostAttempts++;
    if (this.pool?.charge) {
      try { this.pool.charge({ tokensIn: c.tokensIn ?? 0, tokensOut: c.tokensOut ?? 0, toolCalls: c.toolCalls || 0, tier: c.tier ?? null, cost: c.cost ? { ...c.cost } : null, currency: this.limits.currency }); }
      catch (e) { this.poolErrors.push(String(e?.message ?? e)); }
    }
  }

  /** The pool's remaining allowance ({tokens?, costMinor?, toolCalls?, steps?}); a throwing pool is exhausted (fail closed). */
  #poolRemaining() {
    if (!this.pool?.remaining) return null;
    try { return this.pool.remaining() || null; } catch (e) { this.poolErrors.push(String(e?.message ?? e)); return { tokens: 0, costMinor: 0, toolCalls: 0, steps: 0, failed: true }; }
  }

  /** What is left in each dimension (null = no limit), the pool included: passed to executors as ctx.remaining. */
  remaining() {
    const l = this.limits; const p = this.#poolRemaining() || {};
    const left = (lim, used) => (lim == null ? null : Math.max(0, lim - used));
    const out = {
      steps: min(left(l.steps, this.stepCount()), p.steps ?? null),
      wallMs: l.wallMs == null ? null : Math.max(0, l.wallMs - this.elapsed()),
      tokens: min(left(l.tokens, this.tokens), p.tokens ?? null),
      costMinor: min(left(l.cost, this.costMinor), p.costMinor ?? null),
      toolCalls: min(left(l.toolCalls, this.toolCalls), p.toolCalls ?? null),
      rounds: l.rounds == null ? null : Math.max(0, l.rounds - this.rounds),
      currency: l.currency, costKnown: this.unknownCost == null,
    };
    out.cost = out.costMinor != null && l.currency ? { amountMinor: out.costMinor, currency: l.currency } : null;
    return out;
  }

  /**
   * The exhausted dimension, or null. phase 'pre' (before a dispatch: is there room?) treats used >= limit as
   * exhausted and a 0 limit as blocking the node kinds that spend it; phase 'post' (after a receipt: did it overrun?)
   * treats used > limit as exhausted. With a money cap, a known overspend is reported ahead of an unknown cost, and an
   * unknown cost stops the run (fail closed). Returns { dimension, detail?, costUnknown? }.
   * `blocks` = { tokens, cost, toolCalls }: whether the node about to run spends that dimension (pre only).
   */
  exhausted(phase, blocks = {}) {
    const l = this.limits; const pre = phase === 'pre';
    const over = (lim, used, blocking) => (lim == null ? false : pre ? (lim === 0 ? used > 0 || !!blocking : used >= lim) : used > lim);
    if (pre && l.steps != null && this.stepCount() >= l.steps) return { dimension: 'steps' };
    if (l.wallMs != null && this.elapsed() >= l.wallMs) return { dimension: 'wall' };
    if (over(l.tokens, this.tokens, blocks.tokens)) return { dimension: 'tokens' };
    if (l.tokens != null && this.unknownTokens != null) return { dimension: 'tokens', tokensUnknown: true, detail: `${UNKNOWN_TOKENS_STOP_REASON} (${this.unknownTokens})` };
    if (l.cost != null) {
      if (over(l.cost, this.costMinor, blocks.cost)) return { dimension: 'cost' };
      if (this.unknownCost != null) return { dimension: 'cost', costUnknown: true, detail: `${UNKNOWN_COST_STOP_REASON} (${this.unknownCost})` };
    }
    if (over(l.toolCalls, this.toolCalls, blocks.toolCalls)) return { dimension: 'toolCalls' };
    if (l.toolCalls != null && this.unknownToolCalls != null) return { dimension: 'toolCalls', toolCallsUnknown: true, detail: `${UNKNOWN_TOOL_CALLS_STOP_REASON} (${this.unknownToolCalls})` };
    const p = this.#poolRemaining();
    if (p) {
      const pover = (left) => left != null && (pre ? left <= 0 : left < 0);
      for (const [k, dim] of [['steps', 'steps'], ['tokens', 'tokens'], ['costMinor', 'cost'], ['toolCalls', 'toolCalls']]) {
        if (k === 'steps' && !pre) continue;
        if (pover(p[k])) return { dimension: dim, pool: true, detail: p.failed ? 'the shared budget pool failed' : 'the shared budget pool is exhausted' };
      }
    }
    return null;
  }

  /** Before a dispatch: the pool may refuse the reservation. Returns null or { dimension, pool: true, detail }. */
  reserve(estimate) {
    if (!this.pool?.reserve) return null;
    let r;
    try { r = this.pool.reserve(estimate); } catch (e) { this.poolErrors.push(String(e?.message ?? e)); return { dimension: 'cost', pool: true, detail: `the shared budget pool failed: ${e?.message ?? e}` }; }
    if (r === false) return { dimension: 'cost', pool: true, detail: 'the shared budget pool refused the reservation' };
    if (r && typeof r === 'object' && r.ok === false) return { dimension: BUDGET_DIMENSIONS.includes(r.dimension) ? r.dimension : 'cost', pool: true, detail: r.reason || 'the shared budget pool refused the reservation' };
    return null;
  }

  /**
   * How far the run went past a limit (steps, tokens, cost, toolCalls), [] when it stayed within every one. A step
   * may overrun on receipt, and at a fork every branch may have one step in flight, so the overshoot is bounded by one
   * in-flight step per running branch; it is reported here, never hidden (WP-14 / D2).
   */
  overshoot() {
    const l = this.limits; const out = [];
    for (const [dim, lim, used] of [['steps', l.steps, this.stepCount()], ['tokens', l.tokens, this.tokens], ['cost', l.cost, this.costMinor], ['toolCalls', l.toolCalls, this.toolCalls]]) {
      if (lim != null && used > lim) out.push({ dimension: dim, limit: lim, used, by: used - lim });
    }
    return out;
  }

  /** LoopRun.usage / GraphRunResult.usage: { tokensIn, tokensOut, cost: Money | {unknown, reason, atLeast}, costMicroMinor,
   *  toolCalls, steps, rounds, tierSplit, overshoot }. cost is the ceiling of the exact costMicroMinor. */
  summary() {
    const cur = this.limits.currency;
    const known = cur ? { amountMinor: this.costMinor, currency: cur } : { amountMinor: this.costMinor, currency: null };
    const tierSplit = {};
    for (const [k, v] of Object.entries(this.tierSplit)) { const { costMicro, ...rest } = v; tierSplit[k] = rest; }
    return {
      tokensIn: this.tokensCounted ? this.tokensIn : null, tokensOut: this.tokensCounted ? this.tokensOut : null,
      cost: this.unknownCost == null ? known : { unknown: true, reason: this.unknownCost, atLeast: known },
      costMicroMinor: this.costMicro,
      toolCalls: this.toolCalls, steps: this.stepCount(), attempts: this.attempts, rounds: this.rounds,
      tierSplit, overshoot: this.overshoot(),
      ...(this.unknownTokens != null ? { tokensUnknown: this.unknownTokens } : {}),
      ...(this.unknownToolCalls != null ? { toolCallsUnknown: this.unknownToolCalls } : {}),
    };
  }
}

function blankTier() { return { attempts: 0, tokensIn: 0, tokensOut: 0, costMinor: 0, costMicro: 0, unknownCostAttempts: 0 }; }

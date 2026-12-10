/* Experiments (WP-15; owner decision D8, approved 2026-12-09; analytics-01/04/08).

   runExperiment runs N arms (variants of a loop, its parameters or its model binding) for a number of trials under ONE
   hard cap shared across every arm: the cap is not given to each arm in full (analytics-08: three variant runs with a
   cap of 1 each spent 3.60). It is enforced by a SharedBudgetPool handed to every run as its WP-13 `budgetPool`:

   - before each attempt the run reserves its estimated spend; the pool refuses when what has been spent, plus every
     outstanding reservation, plus this estimate would pass the cap, so the run stops STOPPED_BUDGET before spending;
   - every attempt's actual usage is charged to the pool (whatever its outcome), releasing its reservation;
   - a run is started only when the pool can still cover the arm's cheapest path; otherwise the arm's remaining trials
     are left unstarted and the arm ends CANCELLED with the BUDGET_* category of the exhausted dimension;
   - with a money cap an unknown or unmeasured cost stops the run (WP-13 fail-closed money) and the pool (the total
     can no longer be known, so the cap can no longer be guaranteed).

   The cap holds exactly when each attempt spends no more than its reserved estimate. Executors get ctx.remaining
   (the pool included) to clamp their own requests. An executor that overspends its estimate cannot be un-spent: the
   record then says withinCap false and by how much (never hidden).

   Pre-flight estimates each arm's cheapest run (one pass along the cheapest start-to-terminal path) and worst run (the
   step limit times the dearest step) from per-node estimates and explicit prices, and refuses to start when a capped
   dimension cannot be estimated, a currency differs from the cap's (there is no exchange rate), a definition is
   invalid, or the cap cannot cover what `preflight.require` asks for (default: one trial of every arm).

   The record (contracts/loops/loop-experiment.schema.json, PROPOSED for Fonebrew ratification under D8) keeps every
   run's real terminal state (never synthesised), per-arm statistics with 95% intervals, the ranking and the
   comparison: a clear winner only when the leader's interval clears every other arm's, otherwise "no clear winner"
   with the overlap that prevents one. No network, no keys, no telemetry: executors, pricing and storage are injected. */

import { LoopRunDriver } from './run-driver.js';
import { stopCategory } from './run-driver.js';
import { validateDefinition } from './validate.js';
import { semanticDigest, canonicalize, sha256Hex } from './digest.js';
import { effectiveLimits, budgetCostOf, isMoney, currencyExponent, normalizeTier, costMicroOf, microToMinor } from './budget.js';
import { moneyMinor } from './pricing.js';
import { ENGINE_VERSION } from './version.js';
import { experimentSchema } from './experiment-schema.js';
import { validate as validateJsonSchema } from './jsonschema.js';
import * as Params from './params.js';

export const EXPERIMENT_FORMAT = 'loop-experiment/1';
export const EXPERIMENT_SCHEMA_VERSION = '1.0.0';
const PREFLIGHT_REQUIRE = new Set(['any-run', 'one-trial-per-arm', 'all-trials']);
const STOP_RULES = new Set(['exhaust', 'early-winner']);
const POOL_DIMS = ['cost', 'tokens', 'toolCalls'];
const CATEGORY = { cost: 'BUDGET_COST_EXHAUSTED', tokens: 'BUDGET_TOKENS_EXHAUSTED', toolCalls: 'BUDGET_TOOL_CALLS_EXHAUSTED', wall: 'BUDGET_WALL_CLOCK_EXHAUSTED', steps: 'BUDGET_STEPS_EXHAUSTED' };
const iso = (ms) => new Date(ms).toISOString();
const nonNegInt = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : null);

// ------------------------------------------------------------------------------------------------ seeded schedule

/** mulberry32: a 32-bit seeded PRNG (the same algorithm on every surface; see the schema's Schedule). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The run order: for trial round r = 1..trials, the arm ids (sorted by UTF-16 code units) shuffled by Fisher-Yates
 *  with mulberry32(seed + r - 1). */
export function experimentSchedule(armIds, trials, seed = 0) {
  const sorted = [...armIds].sort(byCodeUnits);
  const out = [];
  for (let r = 1; r <= trials; r++) {
    const rand = mulberry32((seed + r - 1) >>> 0);
    const order = sorted.slice();
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    for (const armId of order) out.push({ armId, trial: r });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ statistics

/** Two-sided 95% Student t critical values for df 1..30 (df > 30 uses 1.96). */
const T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];
const Z95 = 1.96;
const round6 = (x) => (x == null ? null : Math.round(x * 1e6) / 1e6);

/** Wilson score interval (95%) of k successes in n trials: { value, low, high, n }. */
export function wilsonInterval(k, n) {
  if (!n) return { value: null, low: null, high: null, n: 0 };
  const p = k / n; const z2 = Z95 * Z95;
  const centre = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (Z95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return { value: round6(p), low: round6(Math.max(0, centre - half)), high: round6(Math.min(1, centre + half)), n };
}

/** Mean and 95% Student t interval: { value, low, high, n }; fewer than two observations leave the bounds null (unbounded). */
export function meanInterval(xs) {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x));
  const n = v.length;
  if (!n) return { value: null, low: null, high: null, n: 0 };
  const mean = v.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { value: round6(mean), low: null, high: null, n };
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  const half = (n - 1 <= 30 ? T95[n - 2] : Z95) * sd / Math.sqrt(n);
  return { value: round6(mean), low: round6(mean - half), high: round6(mean + half), n };
}

/** Nearest-rank percentile (p in 0..100) of a list of numbers, or null when empty. */
export function percentile(xs, p) {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.max(0, Math.ceil((p / 100) * v.length) - 1)];
}

// ------------------------------------------------------------------------------------------------ the shared pool

/**
 * One hard cap shared by every run of an experiment ({ cost: Money | null, tokens, toolCalls }, null = no cap), with
 * an optional per-arm cap inside it. view(armId, runKey, estimateFor) gives a run its WP-13 budgetPool hook.
 */
export class SharedBudgetPool {
  constructor(cap = {}, { perArm = null, currency = null } = {}) {
    this.cap = { costMinor: cap.cost ? cap.cost.amountMinor : null, tokens: nonNegInt(cap.tokens), toolCalls: nonNegInt(cap.toolCalls) };
    this.perArm = perArm ? { costMinor: perArm.cost ? perArm.cost.amountMinor : null, tokens: nonNegInt(perArm.tokens), toolCalls: nonNegInt(perArm.toolCalls) } : null;
    this.currency = cap.cost?.currency ?? currency ?? null;
    this.spent = blank(); this.unknownCount = 0; this.firstUnknown = null;
    // money is accumulated exactly in micro-minor units; spent.costMinor is its ceiling (D2 rounding ruling)
    this.spentMicro = 0; this.armSpentMicro = new Map();
    this.armSpent = new Map();
    this.leases = []; // { armId, runKey, est }
    this.overrun = null; this.lateCharges = 0; this.refusals = 0;
  }

  get costKnown() { return this.unknownCount === 0; }

  #reservedBy(pred) {
    const r = blank();
    for (const l of this.leases) if (pred(l)) for (const d of ['costMinor', 'tokens', 'toolCalls']) r[d] += l.est[d] ?? 0;
    return r;
  }

  /** What is left for `armId` (and run `runKey`, whose own reservations it may spend), per dimension: null = no cap. */
  remainingFor(armId = null, runKey = null) {
    const all = this.#reservedBy(() => true);
    const own = runKey == null ? blank() : this.#reservedBy((l) => l.runKey === runKey);
    const armRes = armId == null ? blank() : this.#reservedBy((l) => l.armId === armId);
    const as = this.armSpent.get(armId) || blank();
    const out = {};
    for (const d of ['costMinor', 'tokens', 'toolCalls']) {
      let left = this.cap[d] == null ? null : this.cap[d] - this.spent[d] - all[d] + own[d];
      if (this.perArm && this.perArm[d] != null && armId != null) {
        const a = this.perArm[d] - as[d] - armRes[d] + own[d];
        left = left == null ? a : Math.min(left, a);
      }
      out[d] = left;
    }
    // fail closed: with a money cap and an unknown cost somewhere, the total is unknown and nothing more may spend
    if (this.cap.costMinor != null && this.unknownCount > 0) out.costMinor = 0;
    return out;
  }

  /** Whether an estimate fits now: null, or { dimension, detail }. A null estimate in a capped dimension never fits. */
  admits(armId, est, runKey = null) {
    const left = this.remainingFor(armId, runKey);
    for (const [d, dim] of [['costMinor', 'cost'], ['tokens', 'tokens'], ['toolCalls', 'toolCalls']]) {
      if (left[d] == null) continue;
      if (est[d] == null) return { dimension: dim, detail: `no ${dim} estimate: the shared cap cannot be guaranteed` };
      if (dim === 'cost' && this.unknownCount > 0) return { dimension: 'cost', detail: `cost unknown (${this.firstUnknown}): the shared money cap can no longer be guaranteed` };
      if (est[d] > left[d]) return { dimension: dim, detail: `the shared cap cannot cover it (${dim} estimate ${est[d]}, left ${Math.max(0, left[d])})` };
    }
    return null;
  }

  #charge(armId, runKey, u) {
    // release this run's oldest reservation: each attempt reserves before it is dispatched and is charged once when it ends
    const i = this.leases.findIndex((l) => l.runKey === runKey);
    if (i >= 0) this.leases.splice(i, 1); else this.lateCharges++;
    const tokens = (u.tokensIn || 0) + (u.tokensOut || 0);
    let costMicro = 0;
    const st = u.cost?.state;
    if (st === 'priced') {
      if (this.currency == null && u.currency) this.currency = u.currency;
      if (u.currency && u.currency === this.currency) costMicro = costMicroOf(u.cost);
      else this.#unknown(`a cost in ${u.currency ?? 'no currency'} against a cap in ${this.currency}`);
    } else if (st === 'unknown' || st === 'not-measured') this.#unknown(u.cost.reason || 'cost unknown');
    const add = { tokens, toolCalls: u.toolCalls || 0 };
    const as = this.armSpent.get(armId) || blank();
    for (const d of ['tokens', 'toolCalls']) { this.spent[d] += add[d]; as[d] += add[d]; }
    this.spentMicro += costMicro; this.spent.costMinor = microToMinor(this.spentMicro);
    const am = (this.armSpentMicro.get(armId) || 0) + costMicro; this.armSpentMicro.set(armId, am); as.costMinor = microToMinor(am);
    this.armSpent.set(armId, as);
    for (const [d, dim] of [['costMinor', 'cost'], ['tokens', 'tokens'], ['toolCalls', 'toolCalls']]) {
      if (this.cap[d] != null && this.spent[d] > this.cap[d]) this.overrun = { dimension: dim, by: this.spent[d] - this.cap[d] };
    }
  }

  #unknown(reason) { this.unknownCount++; if (this.firstUnknown == null) this.firstUnknown = reason; }

  /** The WP-13 budgetPool hook for one run. estimateFor(req) -> { costMinor, tokens, toolCalls } for the attempt about to be dispatched. */
  view(armId, runKey, estimateFor) {
    const pool = this;
    return {
      reserve(req) {
        let est;
        try { est = estimateFor(req) || blank(); } catch (e) { pool.refusals++; return { ok: false, dimension: 'cost', reason: `estimate failed: ${e?.message ?? e}` }; }
        const no = pool.admits(armId, est, runKey);
        if (no) { pool.refusals++; return { ok: false, dimension: no.dimension, reason: no.detail }; }
        pool.leases.push({ armId, runKey, est: { costMinor: est.costMinor ?? 0, tokens: est.tokens ?? 0, toolCalls: est.toolCalls ?? 0 } });
        return true;
      },
      charge(u) { pool.#charge(armId, runKey, u || {}); },
      remaining() { return pool.remainingFor(armId, runKey); },
      /** Ends the run: reservations it never charged (an attempt that was never dispatched) are released. */
      close() { pool.leases = pool.leases.filter((l) => l.runKey !== runKey); },
    };
  }
}

function blank() { return { costMinor: 0, tokens: 0, toolCalls: 0 }; }

// ------------------------------------------------------------------------------------------------ estimates

/** Per-step spend estimate of a node in an arm: { costMinor, tokens, toolCalls }, null where it cannot be estimated. */
export function stepEstimate(node, { estimates = [], tierOf = null, pricingBook = null, currency = null } = {}) {
  if (!node || node.config?.passthrough) return { costMinor: 0, tokens: 0, toolCalls: 0 };
  let tier = null;
  try { tier = normalizeTier(tierOf ? tierOf(node) : null); } catch { tier = null; }
  const toolCalls = node.category === 'TYPED_TOOL' ? 1 : 0;
  // a node that can bill: a model, anything the host binds to the cloud, and a subloop (its child run may spend, review
  // MINOR 1); it is estimated from the given estimates (a default layer counts) or left unestimated, never assumed free
  const spends = node.category === 'MODEL_INFERENCE' || node.category === 'BOUNDED_SUBLOOP' || tier === 'cloud';
  if (!spends) return { costMinor: 0, tokens: 0, toolCalls };
  const e = pickEstimate(node.nodeId, estimates);
  const tokens = e ? (nonNegInt(e.tokens) ?? (e.tokensIn != null || e.tokensOut != null ? (nonNegInt(e.tokensIn) ?? 0) + (nonNegInt(e.tokensOut) ?? 0) : null)) : null;
  if (tier === 'on-device') return { costMinor: 0, tokens, toolCalls };
  if (e && nonNegInt(e.costMinor) != null) return { costMinor: e.costMinor, tokens, toolCalls };
  const key = e?.model ?? node.config?.model ?? null;
  if (e && tokens != null && key != null && pricingBook?.isExplicit?.(key) && (!currency || !pricingBook.currency || pricingBook.currency === currency)) {
    const p = pricingBook.priceFor(key);
    const tin = nonNegInt(e.tokensIn); const tout = nonNegInt(e.tokensOut);
    // an estimate rounds up (a reservation must not under-count); tokens without a split are priced at the dearer rate
    // the ceiling of the exact price (pricing.js moneyMinor, D2 rounding ruling)
    const costMinor = tin != null || tout != null
      ? moneyMinor(tin ?? 0, tout ?? 0, p)
      : moneyMinor(tokens, 0, { centsPer1kInput: Math.max(p.centsPer1kInput, p.centsPer1kOutput), centsPer1kOutput: 0 });
    return { costMinor, tokens, toolCalls };
  }
  return { costMinor: null, tokens, toolCalls };
}

function pickEstimate(nodeId, layers) {
  for (const l of layers) if (l?.nodes && Object.prototype.hasOwnProperty.call(l.nodes, nodeId)) return l.nodes[nodeId];
  for (const l of layers) if (l?.default) return l.default;
  return null;
}

/** Nodes reachable from the start node along edges. */
function reachable(def) {
  const out = new Map(); const byId = new Map((def.nodes || []).map((n) => [n.nodeId, n]));
  const stack = [def.startNodeId];
  while (stack.length) {
    const id = stack.pop();
    if (out.has(id) || !byId.has(id)) continue;
    out.set(id, byId.get(id));
    for (const e of def.edges || []) if (e.fromNodeId === id) stack.push(e.toNodeId);
  }
  return out;
}

/** The cheapest start-to-terminal path cost in one dimension (Dijkstra over node weights); null when no terminal is reachable or a node on the path has no estimate. */
function cheapestPath(def, weightOf) {
  const nodes = reachable(def); const terminals = new Set(def.terminalNodeIds || []);
  const dist = new Map([[def.startNodeId, { w: weightOf(def.startNodeId) ?? 0, unknown: weightOf(def.startNodeId) == null }]]);
  const done = new Set();
  for (;;) {
    let best = null;
    for (const [id, d] of dist) if (!done.has(id) && (best == null || d.w < dist.get(best).w)) best = id;
    if (best == null) return null;
    const d = dist.get(best);
    if (terminals.has(best)) return d.unknown ? null : d.w;
    done.add(best);
    for (const e of def.edges || []) {
      if (e.fromNodeId !== best || !nodes.has(e.toNodeId) || done.has(e.toNodeId)) continue;
      const w = weightOf(e.toNodeId);
      const cand = { w: d.w + (w ?? 0), unknown: d.unknown || w == null };
      const cur = dist.get(e.toNodeId);
      if (!cur || cand.w < cur.w) dist.set(e.toNodeId, cand);
    }
  }
}

// ------------------------------------------------------------------------------------------------ comparison

/** Arm order, best first: pass rate desc, mean score desc (absent last), mean known cost per run asc (absent last), armId. */
export function rankArms(arms) {
  const desc = (a, b) => (a == null && b == null ? 0 : a == null ? 1 : b == null ? -1 : b - a);
  const asc = (a, b) => (a == null && b == null ? 0 : a == null ? 1 : b == null ? -1 : a - b);
  return [...arms].sort((x, y) => {
    if (!!x.stats.n !== !!y.stats.n) return x.stats.n ? -1 : 1;
    return desc(x.stats.passRate.value, y.stats.passRate.value)
      || desc(x.stats.score.value, y.stats.score.value)
      || asc(knownCost(x).value, knownCost(y).value)
      || byCodeUnits(x.armId, y.armId);
  }).map((a) => a.armId);
}
const knownCost = (arm) => (arm.stats.cost.unknownCount ? { value: null, low: null, high: null, n: 0 } : arm.stats.cost.perRun);
const fmtI = (i) => (i.value == null ? 'none' : i.low == null ? `${i.value} (n=${i.n}, unbounded)` : `${i.value} [${i.low}, ${i.high}] (n=${i.n})`);
const ratesTie = (a, b) => a.stats.passed * b.stats.n === b.stats.passed * a.stats.n;

/** Does `L` clearly beat `O`? { decidedBy: 'passRate' | 'score' | 'cost' | null, why }. */
function beats(L, O) {
  const lp = L.stats.passRate, op = O.stats.passRate;
  if (!O.stats.n) return { decidedBy: null, why: `arm '${O.armId}' has no counted run, so it cannot be compared` };
  if (lp.low != null && op.high != null && lp.low > op.high) return { decidedBy: 'passRate', why: `pass rate ${fmtI(lp)} clears ${fmtI(op)}` };
  if (!ratesTie(L, O)) return { decidedBy: null, why: `pass rates overlap: '${L.armId}' ${fmtI(lp)} vs '${O.armId}' ${fmtI(op)}` };
  const ls = L.stats.score, os = O.stats.score;
  if (ls.value != null && os.value != null && ls.value !== os.value) {
    if (ls.low != null && os.high != null && ls.low > os.high) return { decidedBy: 'score', why: `pass rates tie; score ${fmtI(ls)} clears ${fmtI(os)}` };
    return { decidedBy: null, why: `pass rates tie; scores overlap: '${L.armId}' ${fmtI(ls)} vs '${O.armId}' ${fmtI(os)}` };
  }
  if ((ls.value == null) !== (os.value == null)) return { decidedBy: null, why: `pass rates tie; only one of '${L.armId}' and '${O.armId}' has a score` };
  // pass rate and score tie: cost decides, if both costs are known and their intervals do not overlap
  const lc = knownCost(L), oc = knownCost(O);
  if (L.stats.cost.unknownCount || O.stats.cost.unknownCount) return { decidedBy: null, why: `pass rate and score tie; a cost is unknown, so cost cannot decide` };
  if (lc.high != null && oc.low != null && lc.high < oc.low) return { decidedBy: 'cost', why: `pass rate and score tie; cost per run ${fmtI(lc)} is below ${fmtI(oc)}` };
  return { decidedBy: null, why: `pass rate and score tie; cost per run overlaps: '${L.armId}' ${fmtI(lc)} vs '${O.armId}' ${fmtI(oc)}` };
}

/** The verdict over arms with stats: { clear, winner, basis, reason, pairs }. */
export function compareArms(arms) {
  const ranking = rankArms(arms);
  const byId = new Map(arms.map((a) => [a.armId, a]));
  const counted = arms.filter((a) => a.stats.n > 0);
  if (arms.length < 2) return { ranking, comparison: { clear: false, winner: null, basis: null, reason: 'no clear winner: an experiment needs at least two arms', pairs: [] } };
  if (!counted.length) return { ranking, comparison: { clear: false, winner: null, basis: null, reason: 'no clear winner: no arm has a counted run', pairs: [] } };
  const L = byId.get(ranking[0]);
  const pairs = ranking.slice(1).map((id) => ({ leader: L.armId, other: id, ...beats(L, byId.get(id)) }));
  const undecided = pairs.find((p) => p.decidedBy == null);
  if (undecided) return { ranking, comparison: { clear: false, winner: null, basis: null, reason: `no clear winner: ${undecided.why}`, pairs } };
  const order = ['passRate', 'score', 'cost'];
  const basis = pairs.map((p) => p.decidedBy).sort((a, b) => order.indexOf(b) - order.indexOf(a))[0];
  return { ranking, comparison: { clear: true, winner: L.armId, basis, reason: `'${L.armId}' clearly beats every other arm: ${pairs.map((p) => `${p.other}: ${p.why}`).join('; ')}`, pairs } };
}

// ------------------------------------------------------------------------------------------------ the record

/** Schema problems of an experiment record ([] when valid). */
export function validateExperimentRecord(record) { return validateJsonSchema(experimentSchema, record); }

function scoreOf(metric, outcome) {
  if (metric == null) return null;
  let v;
  if (typeof metric === 'function') { try { v = metric(outcome); } catch { v = null; } }
  else if (typeof metric === 'string') {
    v = outcome;
    for (const k of metric.split('.')) v = v != null && typeof v === 'object' ? v[k] : undefined;
  }
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function armStats(arm, currency) {
  const runs = arm.runs.filter((r) => r.counted);
  const passed = runs.filter((r) => r.passed).length;
  const verified = runs.filter((r) => r.verified).length;
  const known = runs.filter((r) => isMoney(r.cost));
  const stats = {
    n: runs.length, passed,
    passRate: wilsonInterval(passed, runs.length),
    verifiedRate: wilsonInterval(verified, runs.length),
    score: meanInterval(runs.map((r) => r.score)),
    cost: {
      measuredMinor: arm.runs.reduce((a, r) => a + (isMoney(r.cost) ? r.cost.amountMinor : r.cost?.atLeast?.amountMinor ?? 0), 0),
      currency, unknownCount: runs.length - known.length,
      perRun: meanInterval(known.map((r) => r.cost.amountMinor)),
    },
    tokens: { in: arm.runs.reduce((a, r) => a + (r.tokensIn || 0), 0), out: arm.runs.reduce((a, r) => a + (r.tokensOut || 0), 0) },
    latencyMs: { p50: percentile(runs.map((r) => r.elapsedMs), 50), p95: percentile(runs.map((r) => r.elapsedMs), 95) },
  };
  return stats;
}

// ------------------------------------------------------------------------------------------------ runExperiment

/**
 * Runs an experiment. spec:
 *   experimentId?, label?, seed (default 0), objective (default 'go'), hardCap (default 24),
 *   arms: [{ armId, label?, definition | loopRef (+ digest), params?, objective?, budget? (a per-run override, WP-13
 *           keys), estimates?, binding?: { ref?, executors?, tierOf?, pricingBook? } }],
 *   trials (default 1), totalBudget: { cost?: Money, tokens?, toolCalls?, wallMs? } (required: at least one),
 *   perArmBudget?: { cost?, tokens?, toolCalls? }, concurrency (default 1), stopRule 'exhaust' | 'early-winner',
 *   minTrials (early-winner: rounds before a winner may stop it; default 2),
 *   metrics: { score?: (outcome) => number | 'output.score' (a dot path into {output, run, result}), passed?: (outcome) => bool },
 *   estimates?: { default?: {tokensIn, tokensOut, tokens, costMinor, model}, nodes?: { nodeId: ... } },
 *   preflight?: { require: 'any-run' | 'one-trial-per-arm' (default) | 'all-trials' }
 * opts: executors, pricingBook, tierOf (defaults for every arm), resolveLoop(ref) -> definition, now, sleep,
 *   cancelGraceMs, signal (cancels the experiment), store ({ put(record) }), onEvent(e).
 * Returns { record, runs: [{ armId, trial, runId, run, result, ledger, recording, counted }] }.
 */
export async function runExperiment(spec, opts = {}) {
  const now = opts.now || Date.now;
  const startedAt = now();
  const seed = Number.isSafeInteger(spec?.seed) && spec.seed >= 0 ? spec.seed : 0;
  const trials = Number.isSafeInteger(spec?.trials) && spec.trials >= 1 ? spec.trials : 1;
  const concurrency = Number.isSafeInteger(spec?.concurrency) && spec.concurrency >= 1 ? spec.concurrency : 1;
  const stopRule = spec?.stopRule ?? 'exhaust';
  const minTrials = Number.isSafeInteger(spec?.minTrials) && spec.minTrials >= 1 ? spec.minTrials : 2;
  const require = spec?.preflight?.require ?? 'one-trial-per-arm';
  const hardCap = spec?.hardCap ?? 24;
  const experimentId = spec?.experimentId || `exp_${globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 20) : `${startedAt.toString(36)}${seed}`}`;
  const emit = (type, data = {}) => { try { opts.onEvent?.({ type, experimentId, ...data }); } catch { /* an observer never breaks an experiment */ } };
  const reasons = []; const warnings = [];

  // ---- the cap
  const tb = spec?.totalBudget || {};
  let capCost = null;
  if (tb.cost != null) {
    try { currencyExponent(tb.cost.currency); if (!isMoney(tb.cost)) throw new Error('not Money'); capCost = { amountMinor: tb.cost.amountMinor, currency: tb.cost.currency }; }
    catch { reasons.push('totalBudget.cost must be Money { amountMinor: integer >= 0, currency: ISO 4217 } (owner decision D2)'); }
  }
  const cap = { cost: capCost, tokens: nonNegInt(tb.tokens), toolCalls: nonNegInt(tb.toolCalls), wallMs: nonNegInt(tb.wallMs) };
  const pab = spec?.perArmBudget || null;
  if (pab) cap.perArm = { cost: isMoney(pab.cost) ? { amountMinor: pab.cost.amountMinor, currency: pab.cost.currency } : null, tokens: nonNegInt(pab.tokens), toolCalls: nonNegInt(pab.toolCalls) };
  if (cap.cost == null && cap.tokens == null && cap.toolCalls == null && cap.wallMs == null && !reasons.length) reasons.push('an experiment needs a hard cap: totalBudget.cost, tokens, toolCalls or wallMs');
  if (cap.perArm?.cost && cap.cost && cap.perArm.cost.currency !== cap.cost.currency) reasons.push(`perArmBudget.cost is in ${cap.perArm.cost.currency}, the cap in ${cap.cost.currency}; there is no exchange rate`);
  const currency = cap.cost?.currency ?? spec?.currency ?? null;
  if (!STOP_RULES.has(stopRule)) reasons.push(`stopRule must be 'exhaust' or 'early-winner', got '${stopRule}'`);
  if (!PREFLIGHT_REQUIRE.has(require)) reasons.push(`preflight.require must be one of ${[...PREFLIGHT_REQUIRE].join(', ')}`);

  // ---- the arms
  const specArms = Array.isArray(spec?.arms) ? spec.arms : [];
  if (specArms.length < 2) reasons.push('an experiment needs at least two arms');
  const seen = new Set();
  const arms = [];
  for (const a of specArms) {
    const armId = typeof a?.armId === 'string' && a.armId ? a.armId : null;
    if (!armId) { reasons.push('every arm needs a non-empty armId'); continue; }
    if (seen.has(armId)) { reasons.push(`duplicate armId '${armId}'`); continue; }
    seen.add(armId);
    const arm = {
      spec: a, armId, label: a.label ?? null, loopRef: a.loopRef ?? null, bindingRef: a.binding?.ref ?? null,
      params: a.params || {}, objective: a.objective ?? spec.objective ?? 'go', def: null, digest: null, paramsHash: null,
      executors: { ...(opts.executors || {}), ...(a.binding?.executors || {}) },
      tierOf: a.binding?.tierOf ?? opts.tierOf ?? null, pricingBook: a.binding?.pricingBook ?? opts.pricingBook ?? null,
      runs: [], notStarted: 0, status: 'NOT_STARTED', stopCategory: null, stopDetail: null, closed: false,
    };
    try {
      arm.def = a.definition ?? (a.loopRef && opts.resolveLoop ? await opts.resolveLoop(a.loopRef) : null);
    } catch (e) { reasons.push(`arm '${armId}': loop '${a.loopRef}' could not be resolved: ${e?.message ?? e}`); }
    if (!arm.def) { if (!reasons.some((r) => r.startsWith(`arm '${armId}'`))) reasons.push(`arm '${armId}' has no definition${a.loopRef ? ` (loopRef '${a.loopRef}' did not resolve)` : ''}`); arms.push(arm); continue; }
    try { arm.digest = (await semanticDigest(arm.def)).digest; } catch (e) { reasons.push(`arm '${armId}': the definition has no semantic digest: ${e?.message ?? e}`); }
    if (a.digest && arm.digest && a.digest !== arm.digest) reasons.push(`arm '${armId}': the loop's digest ${arm.digest} is not the pinned ${a.digest}`);
    try { arm.paramsHash = 'sha256:' + (await sha256Hex(canonicalize(arm.params))); } catch { arm.paramsHash = null; }
    const report = validateDefinition(arm.def);
    if (!report.valid) reasons.push(`arm '${armId}': invalid definition (${[...new Set(report.findings.filter((f) => f.severity === 'ERROR').map((f) => f.code))].join(', ')})`);
    const missing = Params.missing(arm.def, arm.objective, arm.params);
    if (missing.length) reasons.push(`arm '${armId}': missing params ${missing.join(', ')}`);
    const declared = budgetCostOf(arm.def);
    if (currency && declared && declared.currency !== currency) reasons.push(`arm '${armId}': its budget is in ${declared.currency}, the cap in ${currency}; there is no exchange rate`);
    if (currency && arm.pricingBook?.currency && arm.pricingBook.currency !== currency) warnings.push(`arm '${armId}': prices are in ${arm.pricingBook.currency}, the cap in ${currency}; they are not used for estimates`);
    arms.push(arm);
  }

  // ---- pre-flight estimate
  const perArm = [];
  for (const arm of arms) {
    if (!arm.def) continue;
    const layers = [arm.spec.estimates, spec?.estimates];
    const ests = new Map();
    const estOf = (id) => {
      if (!ests.has(id)) ests.set(id, stepEstimate((arm.def.nodes || []).find((n) => n.nodeId === id), { estimates: layers, tierOf: arm.tierOf, pricingBook: arm.pricingBook, currency }));
      return ests.get(id);
    };
    arm.estOf = estOf;
    const nodes = [...reachable(arm.def).values()].filter((n) => !n.config?.passthrough);
    const unestimated = nodes.filter((n) => { const e = estOf(n.nodeId); return (cap.cost && e.costMinor == null) || (cap.tokens != null && e.tokens == null); }).map((n) => n.nodeId);
    const cheapest = {
      costMinor: cheapestPath(arm.def, (id) => estOf(id).costMinor),
      tokens: cheapestPath(arm.def, (id) => estOf(id).tokens),
      toolCalls: cheapestPath(arm.def, (id) => estOf(id).toolCalls),
    };
    const lim = effectiveLimits(arm.def, arm.spec.budget || null);
    const steps = Math.min(lim.steps ?? hardCap, hardCap);
    const dearest = (d) => { let m = 0; for (const n of nodes) { const v = estOf(n.nodeId)[d]; if (v == null) return null; m = Math.max(m, v); } return m; };
    const bound = (v, l) => (v == null ? null : l == null ? v : Math.min(v, l));
    const worst = {
      costMinor: bound(dearest('costMinor') == null ? null : dearest('costMinor') * steps, lim.currency === currency ? lim.cost : null),
      tokens: bound(dearest('tokens') == null ? null : dearest('tokens') * steps, lim.tokens),
      toolCalls: bound(dearest('toolCalls') * steps, lim.toolCalls),
    };
    arm.cheapest = cheapest;
    arm.ownLimits = lim;
    perArm.push({ armId: arm.armId, cheapestRun: cheapest, worstRun: worst, unestimated });
    if (unestimated.length) reasons.push(`arm '${arm.armId}': no ${cap.cost ? 'cost' : 'token'} estimate for node(s) ${unestimated.join(', ')} (give estimates, or explicit prices for their models): the shared cap cannot be guaranteed`);
    const capped = [['costMinor', cap.cost != null], ['tokens', cap.tokens != null], ['toolCalls', cap.toolCalls != null]];
    if (!unestimated.length && capped.some(([d, on]) => on && cheapest[d] == null)) reasons.push(`arm '${arm.armId}': no terminal node is reachable from the start, so no run can be estimated`);
  }
  const sum = (d, k = (x) => x) => (perArm.some((p) => k(p)[d] == null) ? null : perArm.reduce((a, p) => a + k(p)[d], 0));
  const cheapestTotal = { costMinor: sum('costMinor', (p) => p.cheapestRun), tokens: sum('tokens', (p) => p.cheapestRun), toolCalls: sum('toolCalls', (p) => p.cheapestRun) };
  const worstTotal = {};
  for (const d of ['costMinor', 'tokens', 'toolCalls']) { const s = sum(d, (p) => p.worstRun); worstTotal[d] = s == null ? null : s * trials; }
  if (!reasons.length) {
    const capOf = { costMinor: cap.cost?.amountMinor ?? null, tokens: cap.tokens, toolCalls: cap.toolCalls };
    const need = (d) => {
      const vals = perArm.map((p) => p.cheapestRun[d]);
      if (require === 'any-run') return Math.min(...vals);
      const one = vals.reduce((a, b) => a + b, 0);
      return require === 'all-trials' ? one * trials : one;
    };
    const what = { 'any-run': 'one run of the cheapest arm', 'one-trial-per-arm': 'one trial of every arm', 'all-trials': `all ${trials} trial(s) of every arm` }[require];
    for (const [d, dim] of [['costMinor', 'cost'], ['tokens', 'tokens'], ['toolCalls', 'toolCalls']]) {
      if (capOf[d] == null) continue;
      const n = need(d);
      if (n > capOf[d]) reasons.push(`the ${dim} cap ${capOf[d]} cannot cover ${what} (estimated ${n} along the cheapest paths)`);
      else if (worstTotal[d] != null && worstTotal[d] > capOf[d]) warnings.push(`the worst case (${dim} ${worstTotal[d]}) exceeds the cap ${capOf[d]}: the cap may stop the experiment before every trial runs`);
    }
    if (cap.perArm) for (const p of perArm) for (const [d, dim] of [['costMinor', 'cost'], ['tokens', 'tokens'], ['toolCalls', 'toolCalls']]) {
      const lim = d === 'costMinor' ? cap.perArm.cost?.amountMinor ?? null : cap.perArm[d];
      if (lim != null && p.cheapestRun[d] != null && p.cheapestRun[d] > lim) reasons.push(`arm '${p.armId}': the per-arm ${dim} cap ${lim} cannot cover one run (estimated ${p.cheapestRun[d]})`);
    }
  }
  const preflight = { ok: reasons.length === 0, reasons, warnings, currency, perArm, cheapestTotal, worstTotal };
  emit('preflight', { ok: preflight.ok, reasons: [...reasons] });

  const schedule = experimentSchedule(arms.map((a) => a.armId), trials, seed);
  const pool = new SharedBudgetPool({ cost: cap.cost, tokens: cap.tokens, toolCalls: cap.toolCalls }, { perArm: cap.perArm || null, currency });
  const outRuns = [];
  let stopped = null; // { kind, dimension?, category?, detail? }
  const byArm = new Map(arms.map((a) => [a.armId, a]));
  const deadline = cap.wallMs != null ? startedAt + cap.wallMs : null;

  const finishRecord = async (status) => {
    for (const arm of arms) arm.stats = armStats(arm, currency);
    const { ranking, comparison } = compareArms(arms);
    const record = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION, format: EXPERIMENT_FORMAT, experimentId, label: spec?.label ?? null, status,
      createdAtUtc: iso(startedAt), endedAtUtc: iso(now()), engineVersion: ENGINE_VERSION, seed,
      design: { trials, concurrency, stopRule, minTrials, confidence: 0.95, preflightRequire: require, metrics: describeMetrics(spec?.metrics) },
      cap: { cost: cap.cost, tokens: cap.tokens, toolCalls: cap.toolCalls, wallMs: cap.wallMs, perArm: cap.perArm ?? null },
      preflight,
      arms: arms.map((a) => ({
        armId: a.armId, label: a.label, loopId: a.def?.loopId ?? null, semanticVersion: a.def?.semanticVersion ?? null, definitionDigest: a.digest,
        loopRef: a.loopRef, paramsHash: a.paramsHash, bindingRef: a.bindingRef, status: a.status, stopCategory: a.stopCategory, stopDetail: a.stopDetail,
        runs: a.runs.map(({ counted, ...r }) => ({ ...r, counted })), notStarted: a.notStarted, stats: a.stats,
      })),
      schedule: schedule.map((s) => ({ ...s })),
      spend: {
        cost: { amountMinor: pool.spent.costMinor, currency: pool.currency ?? currency ?? 'XXX' }, costKnown: pool.costKnown, unknownCount: pool.unknownCount,
        tokens: pool.spent.tokens, toolCalls: pool.spent.toolCalls, elapsedMs: now() - startedAt,
        withinCap: !pool.overrun, overrun: pool.overrun,
      },
      ranking, comparison, stoppedBecause: stopped, warnings: [...warnings],
    };
    if (opts.store?.put) { try { await opts.store.put(record); } catch (e) { record.warnings.push(`the record store failed: ${e?.message ?? e}`); } }
    emit('done', { status });
    return { record, runs: outRuns };
  };

  if (!preflight.ok) {
    for (const s of schedule) s.started = false;
    for (const a of arms) { a.notStarted = trials; a.status = 'NOT_STARTED'; }
    return finishRecord('REFUSED');
  }

  // ---- run
  const inflight = new Set();
  let cancelled = false;
  const cancelAll = (why) => { for (const h of inflight) { try { h.cancel(why); } catch { /* ignore */ } } };
  if (opts.signal) {
    const onAbort = () => { cancelled = true; if (!stopped) stopped = { kind: 'cancelled', detail: 'the host cancelled the experiment' }; cancelAll('experiment cancelled'); };
    if (opts.signal.aborted) onAbort(); else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  const closeArm = (arm, status, category, detail) => { if (arm.closed) return; arm.closed = true; arm.status = status; arm.stopCategory = category; arm.stopDetail = detail; };
  const roundDone = new Map(); // trial -> finished count
  let earlyStop = false;

  const runOne = async (item) => {
    const arm = byArm.get(item.armId);
    if (arm.closed || earlyStop || cancelled) { item.started = false; return; }
    if (deadline != null && now() >= deadline) {
      item.started = false;
      if (!stopped) stopped = { kind: 'budget', dimension: 'wall', category: CATEGORY.wall, detail: 'the experiment wall-clock cap ran out' };
      closeArm(arm, 'CANCELLED', CATEGORY.wall, 'the experiment wall-clock cap ran out');
      return;
    }
    const no = pool.admits(arm.armId, arm.cheapest);
    if (no) {
      item.started = false;
      if (!stopped) stopped = { kind: 'budget', dimension: no.dimension, category: CATEGORY[no.dimension], detail: `arm '${arm.armId}': ${no.detail}` };
      closeArm(arm, 'CANCELLED', CATEGORY[no.dimension], `the shared cap cannot cover another run: ${no.detail}`);
      return;
    }
    item.started = true;
    const runId = `${experimentId}.${arm.armId}.t${item.trial}`;
    const runBudget = { ...(arm.spec.budget || {}) };
    if (currency) runBudget.currency = currency;
    // the whole cap bounds any single run too, so a run's own meter fails closed on an unknown cost under a money cap
    if (cap.cost) runBudget.maxCostMinor = Math.min(runBudget.maxCostMinor ?? Infinity, cap.cost.amountMinor);
    if (cap.tokens != null) runBudget.maxTokensTotal = Math.min(runBudget.maxTokensTotal ?? Infinity, cap.tokens);
    if (cap.toolCalls != null) runBudget.maxToolCalls = Math.min(runBudget.maxToolCalls ?? Infinity, cap.toolCalls);
    if (deadline != null) runBudget.maxWallMs = Math.min(runBudget.maxWallMs ?? Infinity, Math.max(1, Math.floor(deadline - now()))); // whole ms (overrides are integers)
    const view = pool.view(arm.armId, runId, (req) => arm.estOf(req.nodeId));
    const driver = new LoopRunDriver({ executors: arm.executors, now, sleep: opts.sleep ?? null, cancelGraceMs: opts.cancelGraceMs, pricingBook: arm.pricingBook, tierOf: arm.tierOf, idGenerator: () => runId });
    emit('run:started', { armId: arm.armId, trial: item.trial, runId });
    const h = driver.start(arm.def, arm.objective, { params: arm.params, budget: runBudget, hardCap, budgetPool: view });
    inflight.add(h);
    let out;
    try { out = await h.promise; } finally { inflight.delete(h); view.close(); }
    const { run, result } = out;
    const stop = result?.stop ?? null;
    const byPool = !!(stop && stop.kind === 'budget' && (stop.pool || stoppedByInjectedCap(stop, result, arm.ownLimits)));
    const byExperiment = run.runState === 'CANCELLED' && (earlyStop || cancelled);
    const outcome = { output: result?.finalOutput ?? null, run, result, armId: arm.armId, trial: item.trial };
    const passed = typeof spec?.metrics?.passed === 'function' ? !!safe(() => spec.metrics.passed(outcome)) : run.runState === 'SUCCEEDED_VERIFIED' || run.runState === 'SUCCEEDED_UNVERIFIED';
    const usage = run.usage || {};
    const summary = {
      runId: run.runId, trial: item.trial, runState: run.runState, terminalCategory: run.terminalReason?.category ?? null,
      stoppedByPool: byPool, passed, verified: run.runState === 'SUCCEEDED_VERIFIED', score: scoreOf(spec?.metrics?.score, outcome),
      cost: runCost(usage.cost, currency),
      tokensIn: usage.tokensIn ?? null, tokensOut: usage.tokensOut ?? null, toolCalls: usage.toolCalls ?? null, steps: result?.steps?.length ?? 0,
      elapsedMs: result?.elapsedMs ?? 0, definitionDigest: run.definitionDigest,
      // a run cut short by the shared cap or by the experiment itself says nothing about the arm: kept, not counted
      counted: !byPool && !byExperiment,
    };
    arm.runs.push(summary);
    outRuns.push({ armId: arm.armId, trial: item.trial, runId: run.runId, run, result, ledger: out.ledger, recording: out.recording, counted: summary.counted });
    emit('run:finished', { armId: arm.armId, trial: item.trial, runId: run.runId, runState: run.runState });
    if (byPool) {
      const dim = stop.dimension;
      const cat = stopCategory(stop);
      if (!stopped) stopped = { kind: 'budget', dimension: POOL_DIMS.includes(dim) || dim === 'wall' ? dim : 'cost', category: cat, detail: stop.detail || `budget:${dim}` };
      closeArm(arm, 'CANCELLED', cat, `run ${run.runId} was stopped by the shared cap (${stop.detail || dim})`);
    }
  };

  const queue = schedule.slice();
  const finishedInRound = (trial) => {
    roundDone.set(trial, (roundDone.get(trial) || 0) + 1);
    if (stopRule !== 'early-winner' || earlyStop || trial < minTrials) return;
    // a round is complete when every item of that round (and every earlier round) has been taken and finished
    const due = schedule.filter((s) => s.trial <= trial).length;
    const fin = [...roundDone.entries()].filter(([t]) => t <= trial).reduce((a, [, n]) => a + n, 0);
    if (fin < due) return;
    for (const a of arms) a.stats = armStats(a, currency);
    const { comparison } = compareArms(arms);
    if (comparison.clear) {
      earlyStop = true;
      stopped = { kind: 'early-winner', detail: `after round ${trial}: ${comparison.reason}` };
      cancelAll('experiment stopped early: clear winner');
    }
  };
  const worker = async () => {
    while (queue.length) {
      const item = queue.shift();
      try { await runOne(item); } catch (e) { warnings.push(`run of arm '${item.armId}' trial ${item.trial} failed to start: ${e?.message ?? e}`); item.started = item.started ?? false; }
      finishedInRound(item.trial);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, schedule.length) }, worker));

  // ---- close the arms
  for (const arm of arms) {
    arm.notStarted = schedule.filter((s) => s.armId === arm.armId && !s.started).length;
    if (arm.closed) continue;
    if (arm.notStarted === 0) { arm.status = 'COMPLETED'; continue; }
    if (cancelled) closeArm(arm, 'CANCELLED', 'CANCELLATION_REQUESTED', 'the host cancelled the experiment');
    else if (earlyStop) closeArm(arm, 'STOPPED_EARLY', null, 'a clear winner stopped the experiment early');
    else if (stopped?.kind === 'budget') closeArm(arm, 'CANCELLED', stopped.category, `the shared cap ran out: ${stopped.detail}`);
    else arm.status = 'COMPLETED';
  }
  if (pool.lateCharges) warnings.push(`${pool.lateCharges} charge(s) arrived after their run ended (late usage reports); they are in the spend`);
  if (pool.overrun) warnings.push(`spend passed the ${pool.overrun.dimension} cap by ${pool.overrun.by}: an executor spent more than its reserved estimate`);
  const status = cancelled ? 'CANCELLED' : earlyStop ? 'STOPPED_EARLY' : schedule.every((s) => s.started) && !arms.some((a) => a.runs.some((r) => r.stoppedByPool)) ? 'COMPLETED' : 'STOPPED_BUDGET';
  return finishRecord(status);
}

/** LoopRun.usage.cost as record Money (or the unknown form). 'XXX' is ISO 4217's "no currency" code, used only when
 *  neither the cap nor the definition names a currency. */
function runCost(c, currency) {
  if (c && c.unknown) return { unknown: true, reason: c.reason ?? null, atLeast: c.atLeast ? { amountMinor: c.atLeast.amountMinor ?? 0, currency: c.atLeast.currency ?? currency ?? 'XXX' } : null };
  if (c && Number.isSafeInteger(c.amountMinor)) return { amountMinor: c.amountMinor, currency: c.currency ?? currency ?? 'XXX' };
  return { amountMinor: 0, currency: currency ?? 'XXX' };
}

/** A run budget stop caused by a limit the experiment injected (the cap, or the experiment's wall-clock deadline)
 *  rather than by the arm's own budget: the arm's own limit in that dimension is absent or was not reached. An unknown
 *  cost is the arm's own failure to report, never the cap's. */
function stoppedByInjectedCap(stop, result, own) {
  if (stop.costUnknown) return false;
  const used = {
    cost: result?.totalCostMinor ?? 0, tokens: (result?.usage?.tokensIn ?? 0) + (result?.usage?.tokensOut ?? 0),
    toolCalls: result?.toolCalls ?? 0, wall: result?.elapsedMs ?? 0,
  };
  const lim = { cost: own?.cost ?? null, tokens: own?.tokens ?? null, toolCalls: own?.toolCalls ?? null, wall: own?.wallMs ?? null }[stop.dimension];
  if (!(stop.dimension in used)) return false;
  return lim == null || used[stop.dimension] < lim;
}

function safe(fn) { try { return fn(); } catch { return false; } }
function describeMetrics(m) {
  if (!m) return {};
  const d = (x) => (x == null ? null : typeof x === 'string' ? x : typeof x === 'function' ? 'host function' : null);
  return { score: d(m.score), passed: d(m.passed) ?? 'runState is SUCCEEDED_*' };
}

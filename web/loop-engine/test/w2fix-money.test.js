// Wave-2 money and runtime fixes (claude/loop-w2fix-a): the D2 rounding ruling, conflicting money fields, subloop
// usage, fork overshoot and per-branch rounds. The cross-surface behaviour is pinned by the w2fix-* corpus vectors;
// these tests cover the helpers and invariants behind them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toMicroMinor, microToMinor, costMicroOf, budgetCostOf, moneyBudgetConflict, UsageMeter, effectiveLimits } from '../budget.js';
import { moneyMicro, moneyMinor, rateMicroPerToken, priceStep, PricingBook, resolveCost } from '../pricing.js';
import { measuredTotalMinor } from '../ledger.js';
import { GraphRunner, mergeUsage } from '../graph-runner.js';
import { childUsage } from '../subloop.js';
import { baseDef, node, passthrough, edge, seqDef } from './helpers.js';

test('micro-minor helpers: exact below six extra decimals, rounded up beyond, ceiling to minor units', () => {
  assert.equal(toMicroMinor('0.05', 'USD'), 5_000_000);
  assert.equal(toMicroMinor('0.00000001', 'USD'), 1); // 0.000001 cent
  assert.equal(toMicroMinor('0.000000001', 'USD'), 1); // below a micro-cent: rounded up, never to 0
  assert.equal(toMicroMinor(3, 'JPY'), 3_000_000);
  assert.equal(microToMinor(0), 0); assert.equal(microToMinor(1), 1); assert.equal(microToMinor(1_000_000), 1); assert.equal(microToMinor(1_000_001), 2);
  assert.equal(costMicroOf({ state: 'priced', minor: 2, micro: 1_500_000 }), 1_500_000);
  assert.equal(costMicroOf({ state: 'priced', minor: 2, micro: 9 }), 2_000_000, 'an inconsistent micro is ignored');
  assert.equal(costMicroOf({ amountMinor: 3, currency: 'USD' }), 3_000_000);
});

test('pricing: the ceiling of the exact price, never a per-direction floor', () => {
  const p = { centsPer1kInput: 1, centsPer1kOutput: 3 };
  assert.equal(moneyMicro(999, 333, p), 1_998_000);
  assert.equal(moneyMinor(999, 333, p), 2);
  assert.equal(rateMicroPerToken(1.5), 1500);
  assert.equal(rateMicroPerToken(0.0001), 1, 'a rate finer than three decimals is rounded up');
  assert.throws(() => rateMicroPerToken(-1));
  const book = new PricingBook({ 'cloud:m': p });
  assert.deepEqual(priceStep({ isCloud: true, tokensIn: 999, tokensOut: 333, tokenizerId: 'cloud:m', book }), { state: 'priced', minor: 2, micro: 1_998_000, source: 'explicit-price' });
});

test('the meter enforces the ceiling of the exact sum, and the ledger sum agrees with it', () => {
  const m = new UsageMeter({ cost: 10, currency: 'USD' });
  const step = { state: 'priced', minor: 2, micro: 1_998_000 };
  for (let i = 0; i < 5; i++) m.charge({ tokensIn: 999, tokensOut: 333, cost: step, tier: 'cloud' });
  assert.equal(m.costMicro, 9_990_000);
  assert.equal(m.costMinor, 10, '9.99 cents is charged as 10 (the old per-attempt floor charged 0)');
  assert.deepEqual(m.exhausted('pre'), { dimension: 'cost' });
  const rows = Array.from({ length: 5 }, () => ({ measuredCostMinor: 2, measuredCostMicro: 1_998_000 }));
  assert.equal(measuredTotalMinor(rows), 10, 'rows sum exactly (9.99), then the ceiling');
  assert.equal(measuredTotalMinor([{ measuredCostMinor: 1, measuredCostMicro: 400_000 }, { measuredCostMinor: 1, measuredCostMicro: 400_000 }]), 1, '0.4 + 0.4 = 0.8 -> 1, not 1 + 1');
  assert.equal(measuredTotalMinor([{ measuredCostMinor: 3 }]), 3, 'rows without micro count their minor amount');
});

test('summed Money keeps the exact micro amount (mergeUsage, childUsage)', () => {
  const a = mergeUsage(null, { cost: { amountMinor: 1, currency: 'USD', microMinor: 400_000 } });
  const b = mergeUsage(a, { cost: { amountMinor: 1, currency: 'USD', microMinor: 400_000 } });
  assert.deepEqual(b.cost, { amountMinor: 1, currency: 'USD', microMinor: 800_000 });
  const u = childUsage({ usage: { tokensIn: 100, tokensOut: 5 }, totalTokensIn: 20, totalTokensOut: 1, toolCalls: 0, totalCostMinor: 1, totalCostMicro: 800_000, currency: 'USD' });
  assert.equal(u.tokensIn, 100, 'the usage meter (every attempt), not the completed steps');
  assert.equal(u.tokensOut, 5);
  assert.deepEqual(u.cost, { amountMinor: 1, currency: 'USD', microMinor: 800_000 });
  assert.equal(resolveCost({ u: { cost: u.cost }, category: 'BOUNDED_SUBLOOP', currency: 'USD' }).cost.micro, 800_000);
});

test('a subloop attempt that reported nothing is not measured; one that never dispatched is free', () => {
  assert.equal(resolveCost({ u: null, category: 'BOUNDED_SUBLOOP', currency: 'USD' }).cost.state, 'not-measured');
  assert.equal(resolveCost({ u: null, category: 'BOUNDED_SUBLOOP', currency: 'USD', dispatched: false }).cost.state, 'free');
  assert.equal(resolveCost({ u: null, category: 'BOUNDED_SUBLOOP', declaredTier: 'on-device', currency: 'USD' }).cost.state, 'free');
  // wave-2 fix (task item 4): a subloop report without a cost or a tier is not a known zero; a child that spent nothing says so
  // (subloop.js childUsage sets costKnownZero), and only that is free
  assert.equal(resolveCost({ u: {}, category: 'BOUNDED_SUBLOOP', currency: 'USD' }).cost.state, 'not-measured');
  assert.equal(resolveCost({ u: { costKnownZero: true }, category: 'BOUNDED_SUBLOOP', currency: 'USD' }).cost.state, 'free', 'a child that spent nothing says so');
});

test('conflicting amount and amountMinor: the stricter cap wins whichever is smaller', () => {
  const d = (cost) => seqDef(1, { over: { budgets: { steps: 10, wallClockSeconds: 0, tokens: 100, cost, toolCalls: 1 } } });
  assert.equal(budgetCostOf(d({ amount: 1, amountMinor: 100000, currency: 'USD' })).amountMinor, 100);
  assert.equal(budgetCostOf(d({ amount: 1000, amountMinor: 5, currency: 'USD' })).amountMinor, 5);
  assert.equal(budgetCostOf(d({ amount: 1, amountMinor: 100, currency: 'USD' })).amountMinor, 100);
  assert.equal(moneyBudgetConflict(d({ amount: 1, amountMinor: 100, currency: 'USD' })), null);
  assert.deepEqual(moneyBudgetConflict(d({ amount: 1, amountMinor: 7, currency: 'USD' })), { amountMinor: 7, amountAsMinor: 100, currency: 'USD', effective: 7 });
  assert.equal(effectiveLimits(d({ amount: 2, amountMinor: 150, currency: 'USD' })).cost, 150);
});

test('fork overshoot: a branch whose share is spent dispatches no further step; the overshoot is reported', async () => {
  // start > fork =PARALLEL=> p_i > q_i > join > end, 3 branches, cap 90 minor (a share of 30 each); each p spends 50
  const nodes = [passthrough('start'), passthrough('fork'), passthrough('join'), passthrough('end')];
  const edges = [edge('e_in', 'start', 'fork'), edge('e_out', 'join', 'end')];
  const outcomes = [];
  for (let i = 0; i < 3; i++) {
    nodes.push(node(`p${i}`, 'MODEL_INFERENCE', { implementation: { kind: 'TYPED_SLOT', slotId: 'p' } }), node(`q${i}`, 'MODEL_INFERENCE', { implementation: { kind: 'TYPED_SLOT', slotId: 'q' } }));
    edges.push(edge(`e_f${i}`, 'fork', `p${i}`, `p${i}`, 'gfork'), edge(`e_pq${i}`, `p${i}`, `q${i}`), edge(`e_j${i}`, `q${i}`, 'join'));
    outcomes.push({ label: `p${i}`, conditionExpression: null, priority: null, targetNodeId: `p${i}` });
  }
  const def = baseDef({ loopId: 'fork.overshoot', nodes, edges, gateways: [{ gatewayId: 'gfork', gatewayType: 'PARALLEL', exhaustive: true, joinNodeId: 'join', outcomes }],
    budgets: { steps: 100, wallClockSeconds: 0, tokens: 1e8, cost: { amount: '0.90', currency: 'USD' }, toolCalls: 10 } });
  let q = 0;
  const ex = {
    p: async (_n, _i, ctx) => { await new Promise((r) => setTimeout(r, 5)); ctx.reportUsage({ tier: 'cloud', cost: { amountMinor: 50, currency: 'USD' } }); return 'p'; },
    q: async (_n, _i, ctx) => { q++; ctx.reportUsage({ tier: 'cloud', cost: { amountMinor: 50, currency: 'USD' } }); return 'q'; },
  };
  const r = await new GraphRunner({ executors: ex }).run(def, 'go');
  assert.equal(r.stop.kind, 'budget'); assert.equal(r.stop.dimension, 'cost');
  assert.equal(q, 0, 'no branch dispatched a second step past its share');
  assert.equal(r.totalCostMinor, 150, 'one in-flight step per branch: 3 x 50');
  assert.deepEqual(r.usage.overshoot, [{ dimension: 'cost', limit: 90, used: 150, by: 60 }]);
});

test('rounds are counted per token: ctx.remaining.rounds is the branch\'s own allowance', async () => {
  const def = seqDef(1, { over: { budgets: { steps: 10, wallClockSeconds: 0, tokens: 100, cost: { amount: 1, currency: 'USD' }, toolCalls: 1, rounds: 3 } } });
  let seen = null;
  const r = await new GraphRunner({ executors: { MODEL_INFERENCE: async (_n, _i, ctx) => { seen = ctx.remaining.rounds; ctx.reportUsage({ tier: 'on-device' }); return 'x'; } } }).run(def, 'go');
  assert.equal(r.reachedEnd, true);
  assert.equal(seen, 2);
  assert.equal(r.usage.rounds, 1);
});

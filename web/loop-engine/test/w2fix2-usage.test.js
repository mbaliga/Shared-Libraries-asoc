// Wave-2 fix 2: usage inputs (verify:parity minors 1 and 2, verify:money minor 1). Token counts are non-negative integers on
// every surface: a fractional, negative, string or non-finite report is rejected (LOOP-USAGE-INVALID), the step's usage is not
// measured, the run fails closed on money and tokens, and a hook error is recorded. The conformance vectors in
// conformance/loops/budget/w2fix2-usage-inputs.json pin the JSON-expressible cases on js and jvm; NaN and Infinity cannot be
// written in JSON, so they are pinned here (and in the Kotlin UsageInputTest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphRunner, mergeUsage } from '../graph-runner.js';
import { tokenCountIssue, USAGE_INVALID_CODE } from '../budget.js';
import { resolveCost, priceStep, PricingBook } from '../pricing.js';
import { childUsage } from '../subloop.js';
import { seqDef } from './helpers.js';

function capped({ tokens = 500, cost = null } = {}) {
  const def = seqDef(3);
  def.budgets = { ...def.budgets, steps: 100, wallClockSeconds: 0, tokens, toolCalls: 10 };
  if (cost == null) delete def.budgets.cost; else def.budgets.cost = { amountMinor: cost, currency: 'USD' };
  for (const n of def.nodes) if (n.category === 'MODEL_INFERENCE') n.implementation = { kind: 'TYPED_SLOT', slotId: 'm' };
  return def;
}

test('tokenCountIssue: only absent or non-negative safe integers pass', () => {
  for (const ok of [undefined, null, 0, 1, 1000, Number.MAX_SAFE_INTEGER]) assert.equal(tokenCountIssue(ok), null, String(ok));
  for (const bad of [-1, 0.5, 10.5, '10', true, {}, NaN, Infinity, -Infinity, 2 ** 60]) assert.ok(tokenCountIssue(bad), String(bad));
  assert.equal(USAGE_INVALID_CODE, 'LOOP-USAGE-INVALID');
});

test('mergeUsage rejects bad counts instead of adding, truncating or dropping them', () => {
  const m = mergeUsage(mergeUsage(null, { tokensIn: 10, tokensOut: 5 }), { tokensIn: -3, tokensOut: '7' });
  assert.equal(m.tokensIn, 10); assert.equal(m.tokensOut, 5);
  assert.match(m.usageInvalid, /tokensIn -3 is negative; tokensOut "7" is a string/);
  assert.equal(resolveCost({ u: m, category: 'MODEL_INFERENCE', declaredTier: 'on-device', currency: 'USD' }).cost.state, 'not-measured', 'even an on-device step is not measured');
});

for (const [label, bad] of [['NaN', NaN], ['Infinity', Infinity], ['negative', -500], ['fractional', 0.4], ['string', '300']]) {
  test(`a ${label} token report under a token cap stops the run (fail closed) and records LOOP-USAGE-INVALID`, async () => {
    let i = 0;
    const ex = { m: async (_n, _i, ctx) => { i++; ctx.reportUsage({ tier: 'on-device', tokensIn: i === 1 ? bad : 100, tokensOut: 0 }); return 'ok'; } };
    const r = await new GraphRunner({ executors: ex }).run(capped(), 'q', {});
    assert.equal(r.stoppedBecause, 'budget:tokens');
    assert.equal(r.steps.length, 1);
    assert.ok(r.usage.tokensUnknown);
    assert.deepEqual(r.hookErrors.map((e) => e.code), ['LOOP-USAGE-INVALID']);
    assert.equal(r.attemptCharges[0].cost.state, 'not-measured');
  });
}

test('a non-finite report under a money cap stops the run on cost unknown', async () => {
  const def = capped({ tokens: 0, cost: 1000 });
  def.budgets.tokens = 100000000;
  const ex = { m: async (_n, _i, ctx) => { ctx.reportUsage({ tier: 'cloud', model: 'cloud:m', tokensIn: Infinity, tokensOut: 10 }); return 'ok'; } };
  const book = new PricingBook({ 'cloud:m': { centsPer1kInput: 1, centsPer1kOutput: 1 } });
  const r = await new GraphRunner({ executors: ex, pricingBook: book }).run(def, 'q', {});
  assert.equal(r.steps.length, 1);
  assert.match(r.costUnknown, /usage report rejected/);
  assert.match(r.stoppedBecause, /^budget:(tokens|cost)$/);
});

test("the host's token counter goes through the same check", async () => {
  const ex = { m: async () => 'ok' };
  const tokenCounter = async () => ({ inputTokens: 12.5, outputTokens: 3, estimated: false });
  const r = await new GraphRunner({ executors: ex, tokenCounter }).run(capped(), 'q', {});
  assert.equal(r.stoppedBecause, 'budget:tokens');
  assert.equal(r.steps[0].tokensIn, null, 'the rejected count is not recorded as the step\'s count');
  assert.deepEqual(r.hookErrors.map((e) => e.code), ['LOOP-USAGE-INVALID']);
});

test('priceStep never coerces or truncates a count', () => {
  const book = new PricingBook({ m: { centsPer1kInput: 1, centsPer1kOutput: 1 } });
  for (const bad of ['10', 10.5, -1, NaN, Infinity]) assert.equal(priceStep({ isCloud: true, tokensIn: bad, tokensOut: 10, tokenizerId: 'm', book }).state, 'not-measured', String(bad));
  assert.equal(priceStep({ isCloud: true, tokensIn: 1000, tokensOut: 0, tokenizerId: 'm', book }).state, 'priced');
});

test('a BOUNDED_SUBLOOP report with tokens and no cost or tier is not measured; a child that spent nothing says so', () => {
  assert.equal(resolveCost({ u: { tokensIn: 100000 }, category: 'BOUNDED_SUBLOOP', currency: 'USD' }).cost.state, 'not-measured');
  const zero = childUsage({ usage: { tokensIn: 40, tokensOut: 0, tierSplit: { cloud: { attempts: 0 }, 'on-device': { attempts: 1 }, unknown: { attempts: 2 } } }, toolCalls: 0, totalCostMinor: 0, currency: 'USD', costUnknown: null });
  assert.equal(zero.costKnownZero, true);
  assert.equal(resolveCost({ u: zero, category: 'BOUNDED_SUBLOOP', currency: 'USD' }).cost.state, 'free');
  const spent = childUsage({ usage: { tokensIn: 40 }, toolCalls: 0, totalCostMinor: 3, totalCostMicro: 3000000, currency: 'USD', costUnknown: null });
  assert.equal(spent.costKnownZero, undefined);
  assert.equal(resolveCost({ u: spent, category: 'BOUNDED_SUBLOOP', currency: 'USD' }).cost.state, 'priced');
  const bad = childUsage({ usage: { tokensIn: 0, tokensUnknown: 'tokensIn -1 is negative' }, toolCalls: 0, totalCostMinor: 0, currency: 'USD', costUnknown: 'usage report rejected' });
  assert.match(bad.usageInvalid, /subloop: tokensIn -1 is negative/);
});

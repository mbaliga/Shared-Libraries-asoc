// WP-13: money model, budgets, pricing and ledger (owner decision D2). The conformance vectors under
// conformance/loops/budget and conformance/loops/ledger pin the cross-surface behaviour; these tests cover the JS API.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GraphRunner, LoopRunDriver, PricingBook, toMinor, money, isMoney, currencyExponent, effectiveLimits, budgetCostOf,
  UsageMeter, mergeUsage, resolveCost, replayRun, validateJsonSchema, loopRunSchema, toLedgerEntries, toTreeNodes,
  measuredTotalMinor, parseStopReason, BUDGET_STOP_DIMENSIONS as BUDGET_DIMENSIONS,
} from '../index.js';
import { seqDef, refineDef, node, edge, passthrough, baseDef, allOnDevice } from './helpers.js';

const USD = (m) => ({ amountMinor: m, currency: 'USD' });
const withBudgets = (def, b) => ({ ...def, budgets: { ...def.budgets, ...b } });

test('money: integers are major units, decimal strings and legacy fractions convert exactly, excess precision throws', () => {
  assert.equal(toMinor(5, 'USD'), 500);
  assert.equal(toMinor('0.05', 'USD'), 5);
  assert.equal(toMinor(0.05, 'USD'), 5);
  assert.equal(toMinor(0.1 + 0.2, 'USD', { rounding: 'up' }), 31); // 0.30000000000000004: a charge is rounded up
  assert.equal(toMinor('19.999', 'USD', { rounding: 'down' }), 1999); // a cap is rounded down
  assert.equal(toMinor(1e-7, 'USD', { rounding: 'up' }), 1);
  assert.equal(toMinor(500, 'JPY'), 500);
  assert.equal(toMinor('1.234', 'BHD'), 1234);
  assert.throws(() => toMinor('0.001', 'USD'), /decimal places/);
  assert.throws(() => toMinor(-1, 'USD'));
  assert.throws(() => toMinor('1e3', 'USD'));
  assert.equal(currencyExponent('KWD'), 3);
  assert.deepEqual(money(5, 'EUR'), { amountMinor: 5, currency: 'EUR' });
  assert.throws(() => money(1.5, 'EUR'));
  assert.equal(isMoney(USD(0)), true); assert.equal(isMoney({ amount: 1, currency: 'USD' }), false);
});

test('the definition budget is read from amountMinor first, else legacy amount; overrides only tighten', () => {
  const def = seqDef(1);
  assert.deepEqual(budgetCostOf(def), USD(100000));
  assert.deepEqual(budgetCostOf(withBudgets(def, { cost: { amountMinor: 7, amount: 1000, currency: 'USD' } })), USD(7));
  const l = effectiveLimits(def, { maxCost: 2, maxRounds: 3 });
  assert.equal(l.cost, 200); assert.equal(l.costMajor, 2); assert.equal(l.currency, 'USD'); assert.equal(l.rounds, 3);
  assert.equal(effectiveLimits(def, { maxSpendMinor: 9 }).cost, 9);
  assert.equal(effectiveLimits(def, { maxCostMinor: 10 ** 9 }).cost, 100000);
});

test('mergeUsage adds counts and same-currency Money; mixed money kinds are unreadable, contradicting tiers unknown', () => {
  let u = mergeUsage(null, { tokensIn: 1, cost: USD(2), tier: 'cloud' });
  u = mergeUsage(u, { tokensIn: 2, tokensOut: 3, cost: USD(5) });
  assert.deepEqual([u.tokensIn, u.tokensOut, u.cost.amountMinor, u.tier], [3, 3, 7, 'cloud']);
  assert.equal(mergeUsage(u, { cost: { amountMinor: 1, currency: 'EUR' } }).cost.unreadable, true);
  assert.equal(mergeUsage(u, { tier: 'on-device' }).tier, 'mixed');
  assert.equal(resolveCost({ u: mergeUsage(u, { tier: 'on-device' }), category: 'MODEL_INFERENCE', currency: 'USD' }).tier, null);
});

test('ctx.remaining tells an executor what is left (so a host can clamp max_tokens)', async () => {
  const seen = [];
  const ex = { MODEL_INFERENCE: async (_n, _i, ctx) => { seen.push(ctx.remaining); ctx.reportUsage({ tokensIn: 100, tokensOut: 50, cost: USD(30) }); return 'x'; } };
  await new GraphRunner({ executors: ex }).run(seqDef(2), 'go', { budget: { maxTokensTotal: 1000, maxCostMinor: 100 } });
  assert.equal(seen[0].tokens, 1000); assert.deepEqual(seen[0].cost, USD(100)); assert.equal(seen[0].costKnown, true);
  assert.equal(seen[1].tokens, 850); assert.deepEqual(seen[1].cost, USD(70));
});

test('a budgetPool is charged with every attempt and can stop the run before a dispatch', async () => {
  let left = 50; const charges = []; const reserves = [];
  const pool = { reserve: (e) => { reserves.push(e.nodeId); return left > 0; }, charge: (u) => { charges.push(u.cost.minor); left -= u.cost.minor; }, remaining: () => ({ costMinor: left }) };
  const ex = { MODEL_INFERENCE: async (_n, _i, ctx) => { ctx.reportUsage({ cost: USD(20), tier: 'cloud' }); return 'x'; } };
  const r = await new GraphRunner({ executors: ex }).run(seqDef(5), 'go', { budgetPool: pool });
  // 20, 40, 60: after the third step the pool is overdrawn (-10) and the post-receipt check stops the run
  assert.deepEqual(charges, [20, 20, 20]);
  assert.equal(r.steps.length, 3); assert.equal(r.stop.dimension, 'cost'); assert.equal(r.stop.pool, true);
  assert.deepEqual(reserves, ['t1', 't2', 't3']);
  const refused = await new GraphRunner({ executors: ex }).run(seqDef(2), 'go', { budgetPool: { reserve: () => ({ ok: false, dimension: 'tokens', reason: 'experiment cap' }) } });
  assert.equal(refused.steps.length, 0); assert.equal(refused.stop.dimension, 'tokens'); assert.match(refused.stop.detail, /experiment cap/);
  const broken = await new GraphRunner({ executors: ex }).run(seqDef(2), 'go', { budgetPool: { remaining: () => { throw new Error('gone'); } } });
  assert.equal(broken.stoppedBecause.startsWith('budget:'), true); assert.equal(broken.steps.length, 0); // a failing pool fails closed
});

test('a legacy numeric cost is accepted with one usage:deprecated event per run', async () => {
  const events = [];
  const ex = { MODEL_INFERENCE: async (_n, _i, ctx) => { ctx.reportUsage({ cost: 0.25 }); return 'x'; } };
  const r = await new GraphRunner({ executors: ex }).run(seqDef(3), 'go', { emit: (t, d) => events.push([t, d]) });
  assert.equal(events.filter(([t]) => t === 'usage:deprecated').length, 1);
  assert.equal(r.totalCostMinor, 75); assert.equal(r.totalCost, 0.75); assert.deepEqual(r.steps.map((s) => s.costMinor), [25, 25, 25]);
});

test('a report from an attempt that was already charged (abandoned after a timeout) is still charged', async () => {
  const def = seqDef(1);
  def.nodes[1] = { ...def.nodes[1], timeoutPolicy: { timeoutSeconds: 1, onTimeout: 'RETRY' }, retryPolicy: { maxRetries: 1, backoff: 'NONE' } };
  let n = 0;
  const ex = { MODEL_INFERENCE: (_node, _i, ctx) => new Promise((res) => {
    n++;
    if (n === 1) setTimeout(() => { ctx.reportUsage({ cost: USD(9), tier: 'cloud' }); res('late'); }, 1100); // ignores its signal
    else { ctx.reportUsage({ cost: USD(1), tier: 'cloud' }); setTimeout(() => res('ok'), 300); }
  }) };
  // bound on-device so the timed-out attempt (which has reported nothing yet) is free, not an unknown cost that would
  // stop the retry under the money cap; its late report of a cost is charged when it arrives
  const r = await new GraphRunner({ executors: ex, cancelGraceMs: 10, tierOf: allOnDevice }).run(def, 'go');
  assert.equal(r.reachedEnd, true);
  assert.equal(r.totalCostMinor, 10, 'the first attempt reported 9 after its timeout; it is spend all the same');
  assert.equal(r.attemptCharges.filter((c) => c.late).length, 1);
});

test('LoopRun.usage and NodeAttempt.usage are recorded and the LoopRun stays schema-valid', async () => {
  const def = seqDef(2);
  def.nodes[1] = { ...def.nodes[1], retryPolicy: { maxRetries: 1, backoff: 'NONE' } };
  let k = 0;
  const ex = { MODEL_INFERENCE: async (_n, _i, ctx) => { k++; ctx.reportUsage({ tier: k === 3 ? 'on-device' : 'cloud', tokensIn: 10, tokensOut: 5, cost: k === 3 ? undefined : USD(4) }); if (k === 1) throw new Error('flaky'); return 'x'; } };
  const { run, result } = await new LoopRunDriver({ executors: ex }).execute(def, 'go');
  assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.deepEqual(validateJsonSchema(loopRunSchema, run), []);
  assert.deepEqual(run.usage.cost, USD(8));
  assert.equal(run.usage.tokensIn, 30); assert.equal(run.usage.attempts, 3); assert.equal(run.usage.steps, 2);
  assert.equal(run.usage.tierSplit.cloud.costMinor, 8); assert.equal(run.usage.tierSplit['on-device'].attempts, 1);
  assert.deepEqual(run.nodeAttempts.map((a) => a.usage.cost), [USD(4), USD(4), USD(0)]);
  assert.equal(result.totalCostMinor, 8);
});

test('a terminal step that overruns is STOPPED_BUDGET in the driver, with the dimension category and a usable detail', async () => {
  const ex = { MODEL_INFERENCE: async (_n, _i, ctx) => { ctx.reportUsage({ tier: 'cloud', tokensIn: 2000, tokensOut: 1000, model: 'cloud:m' }); return 'x'; } };
  const book = new PricingBook({ 'cloud:m': { centsPer1kInput: 10, centsPer1kOutput: 30 } });
  const priced = await new LoopRunDriver({ executors: ex, pricingBook: book }).run(seqDef(1), 'go', { budget: { maxCostMinor: 40 } });
  assert.equal(priced.runState, 'STOPPED_BUDGET'); assert.equal(priced.terminalReason.category, 'BUDGET_COST_EXHAUSTED');
  assert.deepEqual(priced.usage.cost, USD(50));
  const unpriced = await new LoopRunDriver({ executors: ex }).run(seqDef(1), 'go');
  assert.equal(unpriced.runState, 'STOPPED_BUDGET'); assert.match(unpriced.terminalReason.detail, /cost unknown - cannot enforce the money budget \(no price is set for this model\)/);
  assert.equal(unpriced.usage.cost.unknown, true);
});

test('replay reproduces a money stop from the recording (tier and measured Money are recorded)', async () => {
  let k = 0;
  const ex = { MODEL_INFERENCE: async (_n, _i, ctx) => { k++; ctx.reportUsage(k === 1 ? { tier: 'on-device' } : { cost: USD(60), tier: 'cloud' }); return `o${k}`; } };
  const def = seqDef(4);
  const out = await new LoopRunDriver({ executors: ex }).execute(def, 'go', { budget: { maxCostMinor: 100 } });
  assert.equal(out.result.stoppedBecause, 'budget:cost'); assert.equal(out.result.steps.length, 3);
  const rep = await replayRun(def, out.recording, { budget: { maxCostMinor: 100 } });
  assert.equal(rep.run.runState, 'STOPPED_BUDGET'); assert.equal(rep.result.totalCostMinor, 120);
});

test('budgets.rounds bounds back edges; forward edges into a revisited node are not new rounds', async () => {
  const def = withBudgets(refineDef(), { rounds: 3 });
  const ex = { crit: async () => 'nope', prop: async () => 'p' };
  const r = await new GraphRunner({ executors: ex, tierOf: allOnDevice }).run(def, 'go', { hardCap: 100 });
  assert.equal(r.stoppedBecause, 'budget:rounds'); assert.equal(r.steps.length, 6); assert.equal(r.usage.rounds, 3);
  const ok = await new GraphRunner({ executors: { crit: async () => 'APPROVE', prop: async () => 'p' }, tierOf: allOnDevice }).run(withBudgets(refineDef(), { rounds: 1 }), 'go');
  assert.equal(ok.reachedEnd, true);
});

test('the ledger accounts for every charge: runner total = ledger measured sum, tool rows audit hosts', async () => {
  const def = baseDef({
    nodes: [passthrough('start'), node('m'), node('fetch', 'TYPED_TOOL', { implementation: { kind: 'TYPED_SLOT', slotId: 'fetch-slot', capabilityId: 'http_request' } }), passthrough('end')],
    edges: [edge('e1', 'start', 'm'), edge('e2', 'm', 'fetch'), edge('e3', 'fetch', 'end')],
  });
  def.nodes[1] = { ...def.nodes[1], retryPolicy: { maxRetries: 1, backoff: 'NONE' } };
  let k = 0;
  const ex = {
    m: async (_n, _i, ctx) => { k++; ctx.reportUsage({ cost: USD(k * 10), tier: 'cloud', tokensIn: 5, tokensOut: 5 }); if (k === 1) throw new Error('x'); return 'ok'; },
    http_request: async (_n, _i, ctx) => { ctx.reportUsage({ hosts: ['a.example'] }); return 'r'; },
  };
  const r = await new GraphRunner({ executors: ex }).run(def, 'go');
  assert.equal(r.reachedEnd, true); assert.equal(r.totalCostMinor, 30);
  let n = 0;
  const rows = toLedgerEntries(r, toTreeNodes('go', r, { loopRunId: 'r', idGen: () => `n${n++}` }), { runId: 'r' });
  assert.equal(measuredTotalMinor(rows), r.totalCostMinor);
  assert.deepEqual(rows.map((x) => [x.status, x.measuredCostMinor]), [['COMPLETE', 20], ['COMPLETE', 0], ['RETRIED', 10]]);
  assert.equal(rows[1].model, 'tool:http_request@a.example'); assert.equal(rows[1].provider, 'network');
});

test('UsageMeter: pre-dispatch needs room, post-receipt needs an overrun; known overspend before unknown', () => {
  const m = new UsageMeter({ steps: null, wallMs: null, tokens: 100, cost: 50, currency: 'USD', toolCalls: null, rounds: null }, { now: () => 0 });
  m.charge({ tokensIn: 60, tokensOut: 40, cost: { state: 'priced', minor: 50 } });
  assert.equal(m.exhausted('pre').dimension, 'tokens'); assert.equal(m.exhausted('post'), null);
  m.charge({ cost: { state: 'unknown', reason: 'r' } });
  assert.deepEqual(m.exhausted('post'), { dimension: 'cost', costUnknown: true, detail: 'cost unknown - cannot enforce the money budget (r)' });
  m.charge({ cost: { state: 'priced', minor: 1 } });
  assert.deepEqual(m.exhausted('post'), { dimension: 'cost' });
  assert.deepEqual(BUDGET_DIMENSIONS, ['steps', 'wall', 'tokens', 'cost', 'toolCalls', 'rounds']);
  assert.deepEqual(parseStopReason('budget:spend'), { kind: 'budget', dimension: 'cost' });
});

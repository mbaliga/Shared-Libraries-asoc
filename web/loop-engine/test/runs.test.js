// Run records, stores, aggregations and exports (WP-16; analytics-10).
import test from 'node:test';
import assert from 'node:assert/strict';
import { LoopRunDriver, buildRunRecord, createMemoryRunStore, createStorageRunStore, localStorageAdapter, aggregateRuns, buildRunReport, exportRunsJson, exportRunsCsv, exportAggregateCsv, paramsHash, stableJson, csvCell, RUN_CSV_COLUMNS, percentile } from '../index.js';
import { seqDef } from './helpers.js';

async function runOnce(tier, { fail = false, cost = 2, experimentId = null, armId = null } = {}) {
  const def = seqDef(2);
  let n = 0;
  const out = await new LoopRunDriver({ tierOf: () => tier, executors: { MODEL_INFERENCE: async (_n, _i, ctx) => {
    n++; ctx.reportUsage({ tokensIn: 10, tokensOut: 5, measured: true, model: 'm' + n, ...(tier === 'cloud' ? { cost: { amountMinor: cost, currency: 'USD' } } : {}) });
    if (fail && n === 2) throw new Error('boom'); return 'secret output'; } } }).execute(def, 'secret objective', { params: { k: 'secret param' } });
  return { def, out, rec: await buildRunRecord(out, def, { experimentId, armId }) };
}

test('a record carries identity, provenance and per-step/attempt rows, never content', async () => {
  const { out, rec } = await runOnce('cloud');
  assert.equal(rec.runId, out.run.runId);
  assert.equal(rec.semanticDigest, out.run.definitionDigest);
  assert.equal(rec.paramsHash, await paramsHash({ k: 'secret param' }));
  assert.equal(rec.usage.cost.amountMinor, 4);
  assert.equal(rec.usage.cost.known, true);
  assert.deepEqual(rec.steps.map((s) => [s.nodeId, s.tier, s.tokenSource, s.costMinor]), [['t1', 'cloud', 'measured', 2], ['t2', 'cloud', 'measured', 2]]);
  assert.ok(!JSON.stringify(rec).includes('secret'), 'no objective, output or parameter text');
});

test('a failed attempt is a row with its spend; the record total equals the runner total', async () => {
  const { out, rec } = await runOnce('cloud', { fail: true });
  assert.equal(rec.runState, 'FAILED_SAFE');
  assert.deepEqual(rec.attempts.map((a) => [a.nodeId, a.outcome, a.costMinor]), [['t1', 'SUCCEEDED', 2], ['t2', 'FAILED', 2]]);
  assert.equal(rec.usage.cost.amountMinor, out.result.totalCostMinor);
});

test('stores: put replaces by runId, list filters, storage survives a reload and a broken storage', async () => {
  const a = (await runOnce('on-device', { experimentId: 'x', armId: 'A' })).rec;
  const b = (await runOnce('cloud')).rec;
  const mem = createMemoryRunStore({ max: 10 });
  mem.put(a); mem.put(b); mem.put(a);
  assert.deepEqual(mem.list().map((r) => r.runId), [b.runId, a.runId]);
  assert.deepEqual(mem.list({ armId: 'A' }).map((r) => r.runId), [a.runId]);
  assert.throws(() => mem.put({ runId: 'x' }), TypeError);
  const kv = new Map();
  const storage = { get: (k) => kv.get(k) ?? null, set: (k, v) => kv.set(k, v) };
  const s1 = createStorageRunStore({ storage, max: 1 });
  s1.put(a); s1.put(b);
  assert.deepEqual(createStorageRunStore({ storage }).list().map((r) => r.runId), [b.runId], 'max keeps the newest');
  const broken = createStorageRunStore({ storage: { get: () => '{not json', set: () => { throw new Error('quota'); } } });
  broken.put(a); assert.equal(broken.get(a.runId).runId, a.runId);
  const ls = localStorageAdapter({ getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
  assert.equal(ls.get('k'), null); ls.set('k', 'v');
});

test('migrate puts legacy rows once (idempotent) and before every record', async () => {
  const { rec } = await runOnce('on-device');
  const st = createMemoryRunStore(); st.put(rec);
  const rows = [{ at: 1, loopId: 'old', state: 'FAILED_SAFE', ok: false, tokens: 5, cost: 0.1 }];
  assert.equal(await st.migrate(rows), 1);
  assert.equal(await st.migrate(rows), 0);
  assert.deepEqual(st.list().map((r) => r.legacy), [true, false]);
});

test('aggregations: pass rate, cost per verified success, latency percentiles; the report and exports', async () => {
  const recs = [(await runOnce('cloud')).rec, (await runOnce('cloud', { fail: true })).rec];
  const [row] = aggregateRuns(recs, { by: 'loop' });
  assert.equal(row.runs, 2); assert.equal(row.passRate, 0.5); assert.equal(row.verified, 0);
  assert.equal(row.cost.amountMinor, 8);
  assert.equal(row.costPerVerifiedSuccessMinor, null, 'no verified success: no per-success cost');
  assert.equal(aggregateRuns(recs, { by: 'node' }).length, 2);
  assert.throws(() => aggregateRuns(recs, { by: 'colour' }), RangeError);
  const rep = buildRunReport(recs, { by: ['loop', 'node'] });
  assert.equal(rep.records, 2); assert.equal(rep.totals.runs, 2); assert.deepEqual(Object.keys(rep.groups), ['loop', 'node']);
  assert.equal(JSON.parse(exportRunsJson(recs)).records.length, 2);
  const csv = exportRunsCsv(recs).trimEnd().split('\r\n');
  assert.equal(csv.length, 3); assert.equal(csv[0], RUN_CSV_COLUMNS.join(','));
  assert.ok(exportAggregateCsv(aggregateRuns(recs)).startsWith('key,runs,'));
});

test('helpers: stable JSON, CSV cells, percentile', () => {
  assert.equal(stableJson({ b: 1, a: [{ d: 1, c: 2 }] }), '{"a":[{"c":2,"d":1}],"b":1}');
  assert.equal(csvCell('-1+1'), "'-1+1"); assert.equal(csvCell(-1), '-1'); assert.equal(csvCell('a,"b"'), '"a,""b"""'); assert.equal(csvCell(null), '');
  assert.equal(percentile([], 0.5), null); assert.equal(percentile([3], 0.95), 3); assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
});

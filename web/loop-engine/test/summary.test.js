// LoopRunSummary (WP-16; analytics-11): allowlist only, schema-valid, honest about money and publication.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LoopRunDriver, summarize, checkSummary, bucketSummary, SummaryError, loopRunSummarySchema, validateJsonSchema } from '../index.js';
import { seqDef } from './helpers.js';

const fx = new URL('../schemas/fixtures/loop-run-summary/', import.meta.url);
const read = (p) => JSON.parse(fs.readFileSync(new URL(p, fx), 'utf8'));

test('the vendored fixtures: valid pass, invalid fail the schema, adversarial fail the cross-field rules', () => {
  for (const f of ['valid/01-succeeded-verified-published-loop.json', 'valid/02-failed-safe-unpublished-loop-no-ratio.json']) assert.deepEqual(validateJsonSchema(loopRunSummarySchema, read(f)), [], f);
  for (const f of ['invalid/01-nonterminal-terminal-state-rejected.json', 'invalid/02-forbidden-field-present.json']) assert.ok(validateJsonSchema(loopRunSummarySchema, read(f)).length > 0, f);
  assert.deepEqual(checkSummary(read('adversarial/01-falsely-claims-published-loop-discloses-node-ids.adversarial.json'), { isPublished: () => false }).map((p) => p.code), ['published-claim-unconfirmed']);
  assert.deepEqual(checkSummary(read('adversarial/02-node-outcome-counts-exceed-total.adversarial.json')).map((p) => p.code), ['node-counts-exceed-total']);
});

test('a summary holds none of the run content, and validates', async () => {
  const def = seqDef(2);
  def.requiredCapabilities = ['fb.repo.read'];
  const out = await new LoopRunDriver({ tierOf: () => 'cloud', executors: { MODEL_INFERENCE: async (_n, _i, ctx) => { ctx.reportUsage({ tokensIn: 1, tokensOut: 1, measured: true, cost: { amountMinor: 1, currency: 'USD' } }); throw new Error('cannot read /home/alice/notes.txt'); } } }).execute(def, 'the secret objective', { params: { token: 'sk-secret' } });
  const s = await summarize(out, def, { producedAtUtc: '2026-12-09T00:00:00Z' });
  assert.deepEqual(checkSummary(s), []);
  const text = JSON.stringify(s);
  for (const bad of ['secret', 'alice', 'notes.txt', 'sk-']) assert.ok(!text.includes(bad), bad);
  assert.deepEqual(s.capabilityCategories, ['workspace']);
  assert.equal(s.aggregateCostUsd, 0.01);
  assert.deepEqual(s.aggregateCost, { amountMinor: 1, currency: 'USD' }, 'D2 amendment: the aggregate cost in integer minor units');
  assert.equal(s.terminalState, 'FAILED_SAFE');
});

test('node IDs only for a release the host confirms; an answer other than true is "no"', async () => {
  const def = seqDef(1);
  const out = await new LoopRunDriver({ tierOf: () => 'on-device', executors: { MODEL_INFERENCE: async () => 'x' } }).execute(def, 'go');
  assert.deepEqual((await summarize(out, def, { isPublished: () => true })).nodeStateSummary.nodeIds, ['t1']);
  assert.deepEqual((await summarize(out, def, { isPublished: () => 'yes' })).nodeStateSummary.nodeIds, []);
  assert.deepEqual((await summarize(out, def)).nodeStateSummary.nodeIds, []);
});

test('no summary for a non-terminal run or an unknown cost; a given package digest is used as is', async () => {
  await assert.rejects(summarize({ run: { runState: 'RUNNING' } }, seqDef(1)), (e) => e instanceof SummaryError && e.code === 'NOT_TERMINAL');
  const def = seqDef(1);
  const out = await new LoopRunDriver({ tierOf: () => 'cloud', executors: { MODEL_INFERENCE: async () => 'x' } }).execute(def, 'go');
  await assert.rejects(summarize(out, def), (e) => e.code === 'COST_UNKNOWN');
  const ok = await new LoopRunDriver({ tierOf: () => 'on-device', executors: { MODEL_INFERENCE: async () => 'x' } }).execute(def, 'go');
  const pkg = { algorithm: 'SHA-256', digestHex: 'f'.repeat(64), byteLength: 12 };
  assert.deepEqual((await summarize(ok, def, { packageContentDigest: pkg })).releaseIdentity.packageContentDigest, pkg);
  await assert.rejects(summarize(ok, def, { packageContentDigest: 'sha256:abc' }), (e) => e.code === 'NO_RELEASE_IDENTITY');
});

test('bucketing withholds node IDs of an unpublished loop even if the input lists them', () => {
  const s = read('adversarial/01-falsely-claims-published-loop-discloses-node-ids.adversarial.json');
  const b = bucketSummary({ ...s, nodeStateSummary: { ...s.nodeStateSummary, publishedLoop: false } });
  assert.deepEqual(b.nodeStateSummary.nodeIds, []);
});

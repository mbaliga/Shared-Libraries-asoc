// WP-17b: the TYPED_TOOL egress preflight (RunPlan / RunConfirmation / call-time re-check), runtime-16 and parity-09.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoopRunDriver, planToolRun, uncoveredEgress, acceptToolPlan, preflightEgress, egressCallTimeGaps, egressNotice, toolIdOf, toolArgs } from '../index.js';
import { node, passthrough, edge, baseDef, allOnDevice } from './helpers.js';

const toolNode = (id, tool, args, over = {}) => node(id, 'TYPED_TOOL', { implementation: { kind: 'TYPED_SLOT', slotId: `tool:${tool}` }, authorityClass: 'READ', config: { name: id, tool, args }, ...over });
const def = (...tools) => {
  const ids = ['start', ...tools.map((t) => t.nodeId), 'end'];
  return baseDef({ nodes: [passthrough('start'), ...tools, passthrough('end')], edges: ids.slice(1).map((to, i) => edge(`e${i}`, ids[i], to)) });
};
// a URL whose host is still a ${param} (raw arguments) has no host yet, as Fonebrew's http tool reads it
const hostOf = (url) => { const m = /^https?:\/\/([a-z0-9.-]+)(?=[/?#:]|$)/i.exec(url || ''); return m ? [m[1].toLowerCase()] : []; };
const http = { sideEffect: 'NETWORK', hosts: (a) => hostOf(a.url), validate: (a) => (/^https:/.test(a.url || '') ? null : 'url must be https'), summarize: (a) => `GET ${a.url}` };

test('a v2 tool node names its tool by config.tool, then capabilityId, then a tool: slot, then its id', () => {
  assert.equal(toolIdOf(toolNode('a', 'http.get', {})), 'http.get');
  assert.equal(toolIdOf(node('b', 'TYPED_TOOL', { implementation: { kind: 'CAPABILITY_BINDING', capabilityId: 'fb.repo.write_draft' } })), 'fb.repo.write_draft');
  assert.equal(toolIdOf(node('c', 'TYPED_TOOL', { implementation: { kind: 'TYPED_SLOT', slotId: 'tool:x.y' } })), 'x.y');
  assert.deepEqual(toolArgs(toolNode('a', 'http.get', { url: 'https://${h}/p', n: 3 }), { h: 'example.com' }), { url: 'https://example.com/p', n: '3' });
});

test('planRun lists tool uses, unsupported tools and invalid nodes in node order (Kotlin RunPlan.of)', () => {
  const d = def(toolNode('a', 'http.get', { url: 'https://${h}/p' }), toolNode('b', 'nope', {}), toolNode('c', 'http.get', { url: 'http://plain' }), toolNode('d', 'http.get', { url: 'https://two.example/' }));
  const plan = planToolRun(d, { 'http.get': http }, { h: 'one.example' });
  assert.deepEqual(plan.toolUses.map((u) => [u.nodeId, u.toolId, u.hosts, u.argsSummary]), [['a', 'http.get', ['one.example'], 'GET https://one.example/p'], ['d', 'http.get', ['two.example'], 'GET https://two.example/']]);
  assert.deepEqual(plan.unsupported, [{ nodeId: 'b', toolId: 'nope' }]);
  assert.deepEqual(plan.invalid, [{ nodeId: 'c', message: 'url must be https' }]);
  assert.deepEqual(plan.hosts, ['one.example', 'two.example']);
  assert.equal(plan.usesNetwork, true);
  assert.deepEqual(preflightEgress(plan, null), { code: 'unsupported', nodeId: 'b', reason: 'unsupported in this version: node "b" uses tool "nope"' });
  const clean = planToolRun(def(toolNode('a', 'http.get', { url: 'https://x.example/' })), { find: (id) => (id === 'http.get' ? http : null) });
  assert.deepEqual(uncoveredEgress(clean, null), ['tool http.get', 'host x.example']);
  assert.deepEqual(uncoveredEgress(clean, { toolIds: new Set(['http.get']), hosts: [] }), ['host x.example']);
  assert.equal(preflightEgress(clean, acceptToolPlan(clean)), null);
  assert.equal(planToolRun(def(), {}).isEmpty, true);
});

test('egressNotice reads raw arguments, so unknown tools and parameterised hosts still show (Kotlin EgressNotice.of)', () => {
  const d = def(toolNode('a', 'http.get', { url: 'https://${h}/p' }), toolNode('b', 'other', { url: 'https://z.example' }), toolNode('c', 'http.get', { url: 'https://k.example/' }));
  const n = egressNotice(d, { 'http.get': http });
  assert.deepEqual(n.toolIds, ['http.get', 'other']);
  assert.deepEqual(n.hosts, ['(host set by a parameter)', '(unrecognised tool with a url)', 'k.example']);
  assert.equal(n.present, true);
});

test('the call-time re-check stops a tool whose host changed after preflight, before it is dispatched (STOPPED_POLICY)', async () => {
  // A registry whose second answer differs from the first, as a redirect-following tool would: the preflight sees
  // a.example, the dispatch would contact b.example. The run must stop at the dispatch, not call the executor.
  let calls = 0;
  const shifty = { sideEffect: 'NETWORK', hosts: () => (++calls === 1 ? ['a.example'] : ['b.example']) };
  let ran = 0;
  const d = def(toolNode('fetch', 'http.get', {}));
  const driver = new LoopRunDriver({ executors: { fetch: async () => { ran++; return 'page'; } }, tierOf: allOnDevice });
  const { run } = await driver.execute(d, 'go', { toolPlan: { registry: { 'http.get': shifty }, confirmation: { toolIds: ['http.get'], hosts: ['a.example'] } } });
  assert.equal(run.runState, 'STOPPED_POLICY');
  assert.equal(run.terminalReason.category, 'POLICY_BOUNDARY');
  assert.match(run.terminalReason.detail, /egress not confirmed: b\.example/);
  assert.equal(ran, 0);
  assert.deepEqual(egressCallTimeGaps(d.nodes[1], { 'http.get': http }, { toolIds: [], hosts: [] }, {}), ['http.get']);
});

test('model nodes are untouched by the egress gate, and the host authorize hook still runs after it', async () => {
  const d = baseDef({ nodes: [passthrough('start'), node('m'), toolNode('t', 'http.get', { url: 'https://ok.example/' }), passthrough('end')], edges: [edge('e1', 'start', 'm'), edge('e2', 'm', 't'), edge('e3', 't', 'end')] });
  const seen = [];
  const driver = new LoopRunDriver({ executors: { m: async () => 'x', t: async () => 'y' }, tierOf: allOnDevice });
  const { run } = await driver.execute(d, 'go', {
    toolPlan: { registry: { 'http.get': http }, confirmation: { toolIds: ['http.get'], hosts: ['ok.example'] } },
    authorize: (n) => { seen.push(n.nodeId); return true; },
  });
  assert.equal(run.runState, 'SUCCEEDED_UNVERIFIED');
  assert.deepEqual(seen, ['m', 't']);
});

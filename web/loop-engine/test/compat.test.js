// Can this app run this loop? The outcome levels of LOOP_COMPATIBILITY_CONTRACT §3, per node, for two pretend apps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCompatibility, withoutUnavailable, profileFromServers, OUTCOMES, AXES_COVERED } from '../compat.js';
import { validateDefinition } from '../validate.js';
import { node, passthrough, edge, baseDef } from './helpers.js';

const cats = ['DETERMINISTIC_TRANSFORMATION', 'MODEL_INFERENCE', 'VERIFIER', 'HUMAN_DECISION', 'ARTIFACT_IMPORT_EXPORT'];
const slotNode = (id, category, slot, over = {}) => node(id, category, { implementation: { kind: 'TYPED_SLOT', slotId: slot }, ...over });
const loop = (nodes, extra = {}) => baseDef({ loopId: 'x.loop', nodes: [passthrough('start'), ...nodes, passthrough('end')], edges: [edge('e0', 'start', nodes[0].nodeId), ...nodes.slice(1).map((n, i) => edge('e' + (i + 1), nodes[i].nodeId, n.nodeId)), edge('eN', nodes[nodes.length - 1].nodeId, 'end')], ...extra });
const forge = profileFromServers({ app: 'forge', categories: cats, slots: ['t-start', 'forge-designer', 'forge-build', 'forge-check', 'forge-critic', 'forge-review'], capabilities: ['fb.forge.ops_propose', 'fb.forge.ops_apply', 'fb.forge.check_run'], models: true });
const ide = profileFromServers({ app: 'ide', categories: cats, slots: ['ide-plan', 'ide-edit'], capabilities: ['fb.repo.read', 'fb.repo.write_draft'], models: false });
const L = (nodes, extra) => { const d = loop(nodes, extra); for (const n of d.nodes) if (n.nodeId === 'start' || n.nodeId === 'end') n.implementation = { kind: 'TYPED_SLOT', slotId: 'std-passthrough' }; return d; };
forge.slots.push('std-passthrough'); ide.slots.push('std-passthrough');

test('the loops used here are valid engine loops, so every result below is about the app and not the loop', () => {
  assert.equal(validateDefinition(L([slotNode('a', 'MODEL_INFERENCE', 'forge-designer')])).valid, true);
});

test('a loop made for the app is COMPATIBLE; the outcome names exist and the axes covered are stated', () => {
  const r = evaluateCompatibility(L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer', { requestedCapabilities: ['fb.forge.ops_propose'] }), slotNode('c', 'VERIFIER', 'forge-check', { requestedCapabilities: ['fb.forge.check_run'] })]), forge);
  assert.equal(r.outcome, 'COMPATIBLE'); assert.ok(r.runnable); assert.deepEqual(r.findings, []); assert.ok(OUTCOMES.includes(r.outcome)); assert.ok(AXES_COVERED.includes('capability'));
});

test('a loop made for another app: its steps cannot run here (UNSUPPORTED), per node, with the way out', () => {
  const r = evaluateCompatibility(L([slotNode('p', 'MODEL_INFERENCE', 'ide-plan', { requestedCapabilities: ['fb.repo.read'] }), slotNode('e', 'MODEL_INFERENCE', 'ide-edit', { requestedCapabilities: ['fb.repo.write_draft'] })]), forge);
  assert.equal(r.outcome, 'UNSUPPORTED'); assert.equal(r.runnable, false); assert.deepEqual([r.perNode.p, r.perNode.e], ['missing', 'missing']);
  assert.equal(r.findings[0].code, 'LOOP-COMPAT-NODE'); assert.equal(r.findings[0].remediationType, 'USE_OTHER_APP'); assert.match(r.findings[0].observed, /forge cannot run/);
});

test('a step the app can run that asks for a capability it does not have: BLOCKED, and the remedy is to connect a provider', () => {
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer', { requestedCapabilities: ['fb.forge.ops_propose', 'fb.repo.read'] })]);
  const r = evaluateCompatibility(d, forge); assert.equal(r.outcome, 'BLOCKED'); assert.equal(r.findings[0].code, 'LOOP-COMPAT-CAPABILITY'); assert.deepEqual(r.findings[0].capabilities, ['fb.repo.read']); assert.equal(r.findings[0].remediationType, 'CONNECT_PROVIDER');
  // connect a server that DECLARES it provides that capability, and the same loop is compatible
  const withServer = profileFromServers({ ...forge, app: 'forge', categories: cats, slots: forge.slots, capabilities: forge.capabilities, models: true, servers: [{ id: 'git-mcp', provides: ['fb.repo.read'], tools: ['read_file'] }] });
  assert.equal(evaluateCompatibility(d, withServer).outcome, 'COMPATIBLE'); assert.deepEqual(withServer.providers['fb.repo.read'], ['git-mcp']);
  assert.equal(profileFromServers({ app: 'a', categories: cats, slots: [], servers: [{ id: 's', tools: ['fb.repo.read'] }] }).capabilities.includes('fb.repo.read'), false, 'tool names are never read as capabilities');
});

test('an optional step that is not available: DEGRADED, and the loop that would run has that step closed up and still validates', () => {
  const opt = slotNode('r', 'MODEL_INFERENCE', 'ide-review', { config: { name: 'Style review', optional: true, systemPrompt: 'x' } });
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer'), opt, slotNode('c', 'VERIFIER', 'forge-check')]);
  const r = evaluateCompatibility(d, forge); assert.equal(r.outcome, 'DEGRADED'); assert.ok(r.runnable); assert.equal(r.perNode.r, 'degraded'); assert.match(r.findings[0].remediation, /optional: the loop runs without it/);
  const run = withoutUnavailable(d, r); assert.ok(!run.nodes.some((n) => n.nodeId === 'r')); assert.ok(run.edges.some((e) => e.fromNodeId === 'd' && e.toNodeId === 'c')); assert.equal(validateDefinition(run).valid, true, JSON.stringify(validateDefinition(run).findings));
  assert.ok(d.nodes.some((n) => n.nodeId === 'r'), 'the original is untouched');
  assert.throws(() => withoutUnavailable(L([slotNode('p', 'MODEL_INFERENCE', 'ide-plan')]), evaluateCompatibility(L([slotNode('p', 'MODEL_INFERENCE', 'ide-plan')]), forge)), /required step/);
});

test('a step that decides where the loop goes is never optional, even when marked: leaving it out would leave the loop with no way back', () => {
  const gate = slotNode('g', 'MODEL_INFERENCE', 'ide-gate', { config: { name: 'Gate', optional: true, systemPrompt: 'x' } });
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer'), gate]); d.nodes.push(slotNode('z', 'MODEL_INFERENCE', 'forge-designer')); d.edges = d.edges.filter((e) => e.fromNodeId !== 'g'); d.edges.push(edge('x1', 'g', 'end', 'done', 'gw'), edge('x2', 'g', 'd', 'again', 'gw'));
  d.gateways = [{ gatewayId: 'gw', exhaustive: false, outcomes: [{ label: 'done', conditionExpression: 'ok', priority: 1, targetNodeId: 'end' }], defaultOrTerminalFailurePath: { label: 'again', conditionExpression: null, priority: null, targetNodeId: 'd' } }];
  const r = evaluateCompatibility(d, forge); assert.notEqual(r.outcome, 'DEGRADED'); assert.equal(r.perNode.g, 'missing');
});

test('no model set up for a required model slot: COMPATIBLE_WITH_BINDINGS, bind it and it is COMPATIBLE', () => {
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')], { bindingSlots: [{ slotId: 'designer-model', kind: 'MODEL', required: true }] });
  const r = evaluateCompatibility(d, { ...forge, models: false }); assert.equal(r.outcome, 'COMPATIBLE_WITH_BINDINGS'); assert.ok(r.runnable); assert.equal(r.findings[0].remediationType, 'BIND_SLOT');
  assert.equal(evaluateCompatibility(d, { ...forge, models: { 'designer-model': true } }).outcome, 'COMPATIBLE'); assert.equal(evaluateCompatibility(d, forge).outcome, 'COMPATIBLE');
});

// WP-07 (finding parity-14): an engine outside the loop's range was UNSUPPORTED here and BLOCKED on the phone; the plan ratifies BLOCKED
// (remediation UPDATE_APP, UPDATE_ENGINE in the §11 enum). Only an unreadable range, or a document that is not a loop, is UNSUPPORTED.
test('engine and schema: a loop that needs a newer engine is BLOCKED (update the app), one that is not a loop is UNSUPPORTED; precedence puts UNSUPPORTED over BLOCKED over DEGRADED', () => {
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')], { minEngineVersion: '99.0.0' }); const r = evaluateCompatibility(d, forge); assert.equal(r.outcome, 'BLOCKED'); assert.equal(r.findings[0].code, 'LOOP-COMPAT-ENGINE'); assert.equal(r.findings[0].remediationType, 'UPDATE_APP');
  assert.equal(evaluateCompatibility({ nodes: 1 }, forge).outcome, 'UNSUPPORTED'); assert.equal(evaluateCompatibility(L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')], { maxEngineVersion: '0.9.0' }), forge).outcome, 'BLOCKED');
  assert.equal(evaluateCompatibility(L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')], { minEngineVersion: '2.0' }), forge).outcome, 'UNSUPPORTED');
  const mixed = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer', { requestedCapabilities: ['fb.repo.read'] }), slotNode('o', 'MODEL_INFERENCE', 'zzz', { config: { optional: true, name: 'o' } })]); assert.equal(evaluateCompatibility(mixed, forge).outcome, 'BLOCKED');
  const bad = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer', { requestedCapabilities: ['fb.repo.read'] }), slotNode('x', 'MODEL_INFERENCE', 'ide-plan')]); assert.equal(evaluateCompatibility(bad, forge).outcome, 'UNSUPPORTED');
  const cat = L([slotNode('h', 'HUMAN_DECISION', 'forge-approve')]); assert.equal(evaluateCompatibility(cat, { ...forge, categories: ['MODEL_INFERENCE', 'DETERMINISTIC_TRANSFORMATION'] }).findings[0].requirement, 'node category HUMAN_DECISION');
  assert.equal(evaluateCompatibility(d, ide).outcome, 'UNSUPPORTED');
});

// ---- WP-07: the loop-compatibility-report.schema.json report, the engine range, the D4 codes
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compatibilityReport, parseEngineRange, satisfiesEngineRange, deviceOsProfileIssue, COMPAT_CODES, COMPAT_AXES, REMEDIATION_TYPES } from '../compat.js';
import { loopCompatibilityReportSchema } from '../schemas.js';
import { validate as validateSchema } from '../jsonschema.js';
import { ENGINE_VERSION } from '../version.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, '../schemas/fixtures/loop-compatibility-report');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const phone = { ...forge, authoritative: true, deviceOsProfile: 'arm64-v8a-android16', distributionFlavor: 'full' };

test('the copied report schema accepts the Fonebrew valid fixtures and rejects the invalid ones (contains/maxItems are enforced)', () => {
  for (const f of fs.readdirSync(path.join(fixtureDir, 'valid'))) assert.deepEqual(validateSchema(loopCompatibilityReportSchema, readJson(path.join(fixtureDir, 'valid', f))), [], f);
  const invalid = fs.readdirSync(path.join(fixtureDir, 'invalid'));
  assert.equal(invalid.length, 3);
  for (const f of invalid) assert.ok(validateSchema(loopCompatibilityReportSchema, readJson(path.join(fixtureDir, 'invalid', f))).length > 0, f);
  const nine = readJson(path.join(fixtureDir, 'invalid', 'only-9-axes-missing-policy.invalid.json'));
  assert.ok(validateSchema(loopCompatibilityReportSchema, nine).some((e) => e.keyword === 'minItems' || e.keyword === 'contains'));
  const eleven = readJson(path.join(fixtureDir, 'valid', 'all-compatible-valid.json')); eleven.axisOutcomes.push({ ...eleven.axisOutcomes[0] });
  assert.ok(validateSchema(loopCompatibilityReportSchema, eleven).some((e) => e.keyword === 'maxItems'), 'an eleventh axis is refused');
});

test('compatibilityReport emits the schema shape on a phone profile: ten axes, a cache key, digests, a deterministic reportId', async () => {
  const d = L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer', { requestedCapabilities: ['fb.repo.read'] }), slotNode('o', 'MODEL_INFERENCE', 'zzz', { config: { optional: true, name: 'o' } })], { bindingSlots: [{ slotId: 'm', kind: 'MODEL', required: true }] });
  const p = profileFromServers({ ...phone, models: false });
  const r = await compatibilityReport(d, p, { now: '2026-12-09T12:00:00Z' });
  assert.deepEqual(validateSchema(loopCompatibilityReportSchema, r), []);
  assert.deepEqual(r.axisOutcomes.map((a) => a.axis), COMPAT_AXES);
  assert.equal(r.overallOutcome, 'BLOCKED'); assert.equal(r.outcome, 'BLOCKED'); assert.equal(r.phoneAuthoritative, true); assert.equal(r.preview, undefined);
  for (const a of r.axisOutcomes) {
    assert.ok(a.reason.length > 1, a.axis);
    if (a.outcome !== 'COMPATIBLE') assert.ok(REMEDIATION_TYPES.includes(a.remediationType), a.axis);
    for (const f of a.findings) assert.match(f.code, /^LOOP-[A-Z]+-[0-9]{3}$/);
  }
  assert.equal(r.cacheKey.engineVersion, ENGINE_VERSION); assert.match(r.cacheKey.packageDigest.digestHex, /^[0-9a-f]{64}$/); assert.deepEqual(r.cacheKey.packageDigest, r.packageDigest);
  assert.equal(r.evaluatedAtUtc, '2026-12-09T12:00:00.000Z');
  const again = await compatibilityReport(d, p, { now: new Date('2026-12-09T12:00:00Z') });
  assert.equal(again.reportId, r.reportId); assert.match(r.reportId, /^compat_[0-9a-f]{32}$/);
  const capped = await compatibilityReport(d, profileFromServers({ ...phone, models: false, capabilities: [...phone.capabilities, 'fb.repo.read'] }), { now: '2026-12-09T12:00:00Z' });
  assert.notDeepEqual(capped.cacheKey.capabilityInventoryDigest, r.cacheKey.capabilityInventoryDigest, 'a new capability changes the cache key (§10)');
  assert.notEqual(capped.reportId, r.reportId);
  assert.deepEqual((await compatibilityReport(d, p, { now: 0, reportId: 'mine' })).reportId, 'mine');
});

test('a report from a non-phone profile is a preview: it says so and does not validate as an authoritative report (§6)', async () => {
  const r = await compatibilityReport(L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')]), forge, { now: 0 });
  assert.equal(r.phoneAuthoritative, false); assert.equal(r.preview, true);
  assert.deepEqual(validateSchema(loopCompatibilityReportSchema, r).map((e) => e.path), ['/phoneAuthoritative']);
  assert.equal(profileFromServers({ app: 'a', categories: [], slots: [] }).authoritative, false);
});

test('profileFromServers defaults the engine version to ENGINE_VERSION, not a literal (consumers-09)', () => {
  assert.equal(profileFromServers({ app: 'a', categories: [], slots: [] }).engineVersion, ENGINE_VERSION);
  assert.equal(evaluateCompatibility(L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')], { minEngineVersion: ENGINE_VERSION }), { ...forge, engineVersion: undefined }).outcome, 'COMPATIBLE');
  assert.throws(() => evaluateCompatibility(L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')]), { ...forge, engineVersion: '1.0' }), TypeError);
});

test('fb-engine-range-1: comparators joined by whitespace; the Kotlin >=A.B.C <D.E.F shapes parse; nothing else does', () => {
  assert.deepEqual(parseEngineRange('>=1.0.0 <2.0.0'), [{ op: '>=', version: [1, 0, 0] }, { op: '<', version: [2, 0, 0] }]);
  assert.deepEqual(parseEngineRange('>=1.0.0<2.0.0'), parseEngineRange(' >=1.0.0   <2.0.0 '));
  assert.deepEqual(parseEngineRange('1.2.3'), [{ op: '=', version: [1, 2, 3] }]);
  for (const bad of ['', ' ', '^1.0.0', '~1.0.0', '1.x', '1.0.0 || 2.0.0', '1.0.0 - 2.0.0', '>= 1.0.0', '1.0.0-beta', '1.0', 'v1.0.0', null, 7]) assert.equal(parseEngineRange(bad), null, String(bad));
  assert.equal(satisfiesEngineRange('1.5.0', parseEngineRange('>=1.0.0 <2.0.0')), true);
  assert.equal(satisfiesEngineRange('2.0.0', parseEngineRange('>=1.0.0 <2.0.0')), false);
  assert.equal(satisfiesEngineRange('1.10.0', parseEngineRange('>1.9.0')), true, 'numeric, not string, comparison');
});

test('deviceOsProfile must not re-identify one device (Fonebrew adversarial fixture, §8)', async () => {
  const adv = readJson(path.join(fixtureDir, 'adversarial', 'device-profile-looks-reidentifying.adversarial.json'));
  assert.ok(deviceOsProfileIssue(adv.cacheKey.deviceOsProfile));
  assert.equal(deviceOsProfileIssue('arm64-v8a-android16-highend-unified-ram'), null);
  await assert.rejects(compatibilityReport(L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer')]), { ...phone, deviceOsProfile: adv.cacheKey.deviceOsProfile }), TypeError);
});

test('D4: the ratified LOOP-COMPAT names map to numbered codes that agree with the proposed v1.1 registry fragment', () => {
  const reg = readJson(path.join(here, '../../../contracts/loops/loop-validation-rules.v1.1-compat.proposed.json'));
  assert.equal(reg.status, 'PROPOSED');
  assert.deepEqual(Object.fromEntries(reg.rules.filter((x) => x.namespace === 'LOOP-COMPAT').map((x) => [x.alias, x.code])), { ...COMPAT_CODES }); // the other v1.1 codes: codes-registry.test.js
  const v1 = readJson(path.join(here, '../schemas/registries/loop-validation-rules.v1.json'));
  for (const c of Object.values(COMPAT_CODES)) assert.ok(!v1.rules.some((x) => x.code === c), `${c} must not reuse a v1 code`);
  const r = evaluateCompatibility(L([slotNode('d', 'MODEL_INFERENCE', 'forge-designer', { requestedCapabilities: ['fb.repo.read'] })]), forge);
  assert.equal(r.findings[0].code, 'LOOP-COMPAT-CAPABILITY'); assert.equal(r.findings[0].registryCode, 'LOOP-COMPAT-006'); assert.equal(r.findings[0].axis, 'CAPABILITY');
  assert.deepEqual(r.axisOutcomes.find((a) => a.axis === 'CAPABILITY').findings.map((f) => [f.code, f.alias]), [['LOOP-COMPAT-006', 'LOOP-COMPAT-CAPABILITY']]);
});

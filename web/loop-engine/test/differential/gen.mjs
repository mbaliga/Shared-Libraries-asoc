#!/usr/bin/env node
/* Differential generator: JS vs JVM on randomized inputs for the kinds the Kotlin :loop-engine port added in WP-17
   (roundtrip codec ops and the library op, compat, progress, summary, experiment, replay).

   Usage: node test/differential/gen.mjs [--seed N] [--n N] [--kinds a,b]
   Writes one JSON object to stdout: { seed, n, cases: [{ id, kind, input, js }] } where `js` is the observation the
   JS kind handler (test/conformance/kinds/<kind>.js) gives for `input`, after a JSON round trip. The JVM side
   (loop-engine/src/test/.../DifferentialTest.kt) runs every case through its own handler and compares.

   Inputs are generated from a seeded mulberry32, so a seed always gives the same cases. Definitions are built from the
   schema-valid builders in test/helpers.js and then perturbed: random ids (NCName or not), strings with XML-special,
   CR/LF, tab, emoji, combining and Turkish dotted characters, gateways with fb-cond-1 conditions, presentation
   coordinates, unknown fields, capabilities, engine ranges and the occasional broken reference. Timing-free: scripted
   executors never wait, so every observation but the clock fields is deterministic. */
import { node, edge, baseDef, seqDef, refineDef, passthrough } from '../helpers.js';
import { encodePackage, toBpmn } from '../../index.js';
import { readFileSync } from 'node:fs';

const LEGACY_PACKAGE = JSON.parse(readFileSync(new URL('../../../../conformance/loops/roundtrip/wp12-decode.json', import.meta.url), 'utf8'))
  .find((v) => v.id === 'roundtrip/wp12-decode-legacy-localization-draft').input.text;

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const SEED = Number(args.seed ?? 1) >>> 0;
const N = Number(args.n ?? 12);
const ONLY = args.kinds ? new Set(String(args.kinds).split(',')) : null;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rnd = mulberry32(SEED);
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
const chance = (p) => rnd() < p;
const clone = (o) => JSON.parse(JSON.stringify(o));

const PIECES = ['plain', 'Write a <draft> & "check" it', "it's", 'line1\nline2', 'cr\r\nlf', 'tab\there', ']]>', 'emoji 😀', 'İstanbul', 'é', 'nbsp x', 'ß', '  padded  ', '', 'a/b', '<!-- c -->'];
const str = () => Array.from({ length: int(1, 3) }, () => pick(PIECES)).join(' ');
const IDS = ['a', 'b', 'step_1', 'x-y', 'n.1', '1st', 'a b', 'x:y', 'Ünï', 'end2'];
const CONDS = ['approved', '!approved', 'contains(ok)', 'contains-ci(OK)', 'equals(yes)', 'startsWith(A)', 'length>3', 'length<2', 'is-empty', 'is-not-empty', 'output.score > 2', 'approved && contains(x)', 'round > 1'];
const CATS = ['MODEL_INFERENCE', 'DETERMINISTIC_TRANSFORMATION', 'VERIFIER', 'TYPED_TOOL', 'HUMAN_DECISION', 'BOUNDED_SUBLOOP', 'WAIT_EVENT_GATE', 'ARTIFACT_IMPORT_EXPORT'];
const CAPS = ['fb.fs.read', 'fb.network.egress', 'fb.forge.ops_apply', 'fb.model.inference'];
const VERSIONS = ['1.0.0', '2.0.0', '0.9.0', '1.2.0', 'abc', null];

/** A random definition: a sequence, a refine loop or a branch, perturbed. `valid` keeps it schema-valid. */
function randDef({ valid = false } = {}) {
  let d;
  const shape = int(0, 2);
  if (shape === 0) d = seqDef(int(1, 4), { systemPrompt: chance(0.5) ? str() : '' });
  else if (shape === 1) d = refineDef();
  else {
    const ids = [...new Set(Array.from({ length: 3 }, () => pick(IDS)))];
    while (ids.length < 3) ids.push(`n${ids.length}`);
    const [a, b, c] = ids;
    d = baseDef({
      loopId: 'branch',
      nodes: [passthrough('start'), node(a, pick(CATS), { config: { name: str() } }), node(b, 'MODEL_INFERENCE'), node(c, 'MODEL_INFERENCE'), passthrough('end')],
      edges: [edge('e0', 'start', a), edge('e1', a, b, 'yes', 'g'), edge('e2', a, c, 'no', 'g'), edge('e3', b, 'end'), edge('e4', c, 'end')],
      gateways: [{ gatewayId: 'g', exhaustive: chance(0.5), outcomes: [
        { label: 'yes', conditionExpression: pick(CONDS), priority: 1, targetNodeId: b },
        { label: 'no', conditionExpression: pick(CONDS), priority: 2, targetNodeId: c },
      ], defaultOrTerminalFailurePath: chance(0.5) ? { label: 'default', conditionExpression: null, priority: null, targetNodeId: c } : null }],
    });
  }
  d.loopId = pick(['seq', 'refine', 'branch', 'rt.loop', 'user.x-1', 'a b']);
  if (valid) d.loopId = d.loopId.replace(' ', '-');
  d.name = chance(0.6) ? str() : undefined;
  if (d.name === undefined) delete d.name;
  if (chance(0.4)) d.objective = str();
  for (const n of d.nodes) {
    if (chance(0.4)) n.presentation = { x: valid || chance(0.5) ? int(0, 900) : int(0, 900) + 0.5, y: int(0, 400) };
    if (chance(0.3)) n.explanation = str();
    if (!valid && chance(0.15)) n.requestedCapabilities = [pick(CAPS)];
    if (chance(0.2) && n.category === 'MODEL_INFERENCE') n.config = { ...(n.config || {}), model: pick(['qwen', 'claude', 'cloud:big']), optional: chance(0.5) };
  }
  if (chance(0.3)) d.requiredCapabilities = [pick(CAPS)];
  if (chance(0.3)) d.notes = str();
  if (chance(0.2)) d.extraField = { nested: [1, valid ? 2 : 2.5, str()] };
  if (chance(0.3)) d.minEngineVersion = pick(VERSIONS.filter(Boolean));
  if (chance(0.3)) d.maxEngineVersion = pick(VERSIONS);
  if (chance(0.2)) d.distributionConstraints = { allowedDistFlavors: [pick(['full', 'play'])] };
  if (chance(0.2)) d.bindingSlots = [{ slotId: 'main', kind: 'MODEL', required: true }];
  if (chance(0.3)) d.budgets = { ...d.budgets, cost: chance(0.5) ? { amountMinor: int(0, 5000), currency: pick(['USD', 'EUR', 'JPY']) } : { amount: int(0, 50), currency: 'USD' } };
  if (!valid && chance(0.1)) d.edges.push(edge('dangling', d.nodes[0].nodeId, 'nowhere'));
  if (!valid && chance(0.05)) d.nodes[0].config = { ...(d.nodes[0].config || {}), name: 'bad \u0001 char' };
  if (!valid && chance(0.05)) d.budgets = { ...d.budgets, cost: { amount: 0.05, currency: 'USD' } };
  if (valid) { d.requiredCapabilities = d.requiredCapabilities.filter((c) => c !== 'fb.network.egress'); d.minEngineVersion = '1.0.0'; d.maxEngineVersion = null; d.budgets.cost = { amount: 1000, currency: 'USD' }; }
  return d;
}

/** Shapes a careless writer produces: numeric ids, labels that are not strings, outcomes without targets, extra arrays. */
function garble(d) {
  const g = clone(d);
  switch (int(0, 4)) {
    case 0: g.nodes[0].nodeId = int(0, 9); break;
    case 1: g.edges.forEach((e) => { e.label = pick([1, true, null, 'x']); }); break;
    case 2: if (g.gateways[0]) delete g.gateways[0].outcomes[0].targetNodeId; break;
    case 3: g.terminalNodeIds = [...g.terminalNodeIds, 'ghost', 7]; break;
    case 4: g.edges.push({ edgeId: 'dup', fromNodeId: g.startNodeId, toNodeId: g.startNodeId }); g.gateways.push({ gatewayId: 'lonely', exhaustive: false, outcomes: [] }); break;
  }
  return g;
}

function legacyBpmn(d) {
  const meta = (n) => `<bpmn:extensionElements><fonebrew:meta systemPrompt="${String(n.config?.systemPrompt ?? 'p').replace(/[<&"]/g, '')}" role="${n.nodeId.replace(/[<&" ]/g, '')}"/></bpmn:extensionElements>`;
  const id = (x) => String(x).replace(/[^A-Za-z0-9_]/g, '_');
  const els = d.nodes.map((n) => (n.nodeId === 'start' ? `<bpmn:startEvent id="start"/>` : n.nodeId === 'end' ? `<bpmn:endEvent id="end"/>` : `<bpmn:task id="n_${id(n.nodeId)}" name="${id(n.nodeId)}">${meta(n)}</bpmn:task>`)).join('');
  const ref = (x) => (x === 'start' || x === 'end' ? x : `n_${id(x)}`);
  const flows = d.edges.filter((e) => e.toNodeId !== 'nowhere').map((e) => `<bpmn:sequenceFlow id="f_${id(e.edgeId)}" sourceRef="${ref(e.fromNodeId)}" targetRef="${ref(e.toNodeId)}"${e.label ? ` name="${e.label}"` : ''}/>`).join('');
  return `<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:fonebrew="${pick(['https://fonebrew.dev/bpmn', 'https://aarso.dev/bpmn'])}"><bpmn:process id="p_${id(d.loopId)}">${els}${flows}</bpmn:process></bpmn:definitions>`;
}

async function tamper(text) {
  const doc = JSON.parse(text);
  if (!doc.manifest || !doc.files) return text;
  switch (int(0, 7)) {
    case 0: return text;
    case 1: doc.files['definition.json'] = doc.files['definition.json'].replace('"objective":"', '"objective":"X'); break;
    case 2: doc.manifest.packageInventory.pop(); break;
    case 3: doc.manifest.packageContentDigest.digestHex = '0'.repeat(64); break;
    case 4: doc.files['extra.txt'] = 'hello'; break;
    case 5: doc.manifest.schemaVersion = pick(['2.0.0', '1.1.0', 'x']); break;
    case 6: doc.manifest.packageIdentity.semanticVersion = '9.9.9'; break;
    case 7: if (doc.files['definition.bpmn']) doc.files['definition.bpmn'] = '<!DOCTYPE x><bpmn:definitions/>'; break;
  }
  return JSON.stringify(doc, null, pick([0, 2]));
}

const ex = (n, fail = 0, usage = null) => Array.from({ length: n }, (_, i) => (i < fail ? { throw: { message: `boom ${i}` }, ...(usage ? { usage } : {}) } : { return: pick(['ok', 'APPROVE', 'x'.repeat(int(1, 5))]), ...(usage ? { usage } : {}) }));
const usage = () => (chance(0.5) ? { tokensIn: int(0, 50), tokensOut: int(0, 50), measured: true } : { tier: 'on-device' });
const tiers = () => (chance(0.7) ? { MODEL_INFERENCE: 'on-device' } : {});

const GEN = {
  'roundtrip:bpmn': () => ({ kind: 'roundtrip', input: { op: 'bpmn', definition: chance(0.25) ? garble(randDef()) : randDef() } }),
  'roundtrip:legacyPackage': () => {
    const doc = JSON.parse(LEGACY_PACKAGE);
    switch (int(0, 6)) {
      case 0: break;
      case 1: doc.definition.nodes[1].name += ' x'; break;
      case 2: doc.readme = str(); break;
      case 3: doc.manifest.packageContentDigest.byteLength += 1; break;
      case 4: doc.definition.edges = doc.definition.edges.slice(1); break;
      case 5: doc.definitionBpmnXml = '<!DOCTYPE x>' + doc.definitionBpmnXml; break;
      case 6: doc.manifest.signatureRef = { path: 'signatures/s.sig', sha256: 'a'.repeat(64) }; break;
    }
    return { kind: 'roundtrip', input: chance(0.5) ? { op: 'decode', text: JSON.stringify(doc, null, 2) } : { op: 'importAny', text: JSON.stringify(doc), name: 'x.floop.json' } };
  },
  'roundtrip:bpmnRead': () => {
    const d = randDef();
    let xml;
    try { xml = chance(0.6) ? toBpmn(d) : legacyBpmn(d); } catch { xml = legacyBpmn(d); }
    if (chance(0.2)) xml = xml.replace('<bpmn:process', '<!DOCTYPE x><bpmn:process');
    if (chance(0.1)) xml = xml.replace('Write', 'W&unknown;');
    const ids = d.nodes.map((n) => n.nodeId);
    return { kind: 'roundtrip', input: { op: 'bpmnRead', xml, routes: Array.from({ length: int(0, 3) }, () => ({ nodeId: pick(ids), output: pick(['APPROVE', 'approved', 'no', '', 'ok yes', { score: int(0, 5) }]) })) } };
  },
  'roundtrip:package': () => ({ kind: 'roundtrip', input: { op: 'package', definition: randDef({ valid: chance(0.7) }), options: { ...(chance(0.4) ? { readme: str() } : {}), ...(chance(0.3) ? { licenseText: 'MIT ' + str() } : {}), ...(chance(0.2) ? { bpmn: false } : {}), createdAtUtc: chance(0.5) ? '2026-12-10T00:00:00Z' : null, ...(chance(0.2) ? { egressAllowlist: ['api.example.com'] } : {}) } } }),
  'roundtrip:decode': async () => {
    let text;
    try { text = (await encodePackage(randDef({ valid: true }), { readme: chance(0.5) ? str() : undefined })).text; } catch (e) { if (process.env.DIFF_DEBUG) console.error(e); text = '{}'; }
    return { kind: 'roundtrip', input: { op: 'decode', text: await tamper(text) } };
  },
  'roundtrip:importAny': async () => {
    const d = randDef({ valid: chance(0.6) });
    let text, name = '';
    switch (int(0, 4)) {
      case 0: try { text = (await encodePackage(d)).text; } catch { text = JSON.stringify(d); } name = 'x.floop.json'; break;
      case 1: try { text = toBpmn(d); } catch { text = legacyBpmn(d); } name = pick(['', 'loop.bpmn']); break;
      case 2: text = legacyBpmn(d); name = 'legacy.bpmn'; break;
      case 3: text = JSON.stringify(chance(0.5) ? d : { format: 'asoc.loops', formatVersion: 1, loops: [d, randDef({ valid: true })] }); name = 'l.loop.json'; break;
      default: text = JSON.stringify({ id: 'g', name: 'G', nodes: [{ id: 'start', kind: 'START_EVENT', name: '', x: 0, y: 0, width: 1, height: 1, ext: {} }, { id: 'a', kind: 'TASK', name: 'A', x: 1.6, y: 2, width: 1, height: 1, ext: { systemPrompt: str() } }, { id: 'end', kind: 'END_EVENT', name: '', x: 0, y: 0, width: 1, height: 1, ext: {} }], edges: [{ id: 'e1', sourceId: 'start', targetId: 'a', name: null, condition: null }, { id: 'e2', sourceId: 'a', targetId: 'end', name: pick([null, 'approve']), condition: pick([null, 'approved']) }] }); break;
    }
    return { kind: 'roundtrip', input: { op: 'importAny', text, name } };
  },
  'roundtrip:library': () => {
    const b = seqDef(int(1, 3), { over: { loopId: 'rt.seq' } });
    const imp = randDef({ valid: true }); imp.loopId = 'rt.imp';
    const steps = [];
    for (let i = 0; i < int(2, 6); i++) {
      steps.push(pick([
        { do: 'import', file: chance(0.7) ? imp : { ...imp, objective: 'changed' } },
        { do: 'fork', loopId: pick(['rt.seq', 'rt.imp', '$f']), as: 'f' },
        { do: 'trigger', loopId: pick(['rt.seq', '$f']) }, { do: 'retire', loopId: '$f' },
        { do: 'edit', loopId: pick(['rt.seq', 'rt.imp', '$f']), set: { objective: str() } },
        { do: 'entry', loopId: pick(['rt.seq', 'rt.imp', '$f', 'none']) }, { do: 'exportImport' },
      ]));
    }
    return { kind: 'roundtrip', input: { op: 'library', builtins: [b], ...(chance(0.5) ? { profile: { app: 'test', categories: ['MODEL_INFERENCE', 'DETERMINISTIC_TRANSFORMATION', 'VERIFIER'], slots: ['t1-slot', 't2-slot', 't3-slot', 'prop-slot', 'crit-slot'], models: true } } : {}), steps } };
  },
  compat: () => ({
    kind: 'compat',
    input: {
      definition: chance(0.05) ? { nodes: 'x' } : randDef(),
      profile: { app: pick(['forge', 'fonebrew', undefined]), engineVersion: pick(['1.2.0', '1.0.0', '2.0.0', undefined]), categories: CATS.filter(() => chance(0.7)), slots: ['t1-slot', 't2-slot', 'prop-slot', 'crit-slot', 'a-slot'].filter(() => chance(0.6)), capabilities: CAPS.filter(() => chance(0.4)), models: pick([true, false, { main: true }]), ...(chance(0.3) ? { distributionFlavor: pick(['full', 'play']) } : {}), ...(chance(0.2) ? { deviceOsProfile: pick(['arm64-v8a-android16', 'serial-123']) } : {}), ...(chance(0.2) ? { authoritative: true } : {}), servers: chance(0.3) ? [{ id: 's', provides: [pick(CAPS)] }] : [] },
      ...(chance(0.3) ? { manifest: { compatibilityDeclaration: { engineVersionRange: pick(['>=1.0.0 <2.0.0', '>=2.0.0', '^1.0.0', '=1.2.0', '<1.0.0']) } } } : {}),
      options: { now: '2026-12-10T00:00:00Z' },
    },
  }),
  'progress:codec': () => {
    const events = [
      { v: 1, t: int(0, 1e6), e: 'run_started', objective: str(), nodeCount: int(0, 9), hardCap: 24 },
      { v: 1, t: 2, e: 'node_entered', nodeId: pick(IDS), kind: pick(['task', 'startEvent', 'userTask']), viaEdgeId: pick([null, 'e1']) },
      { v: 1, t: 3, e: 'step_delta', stepIndex: int(0, 3), nodeId: 'a', text: str(), agentId: 'step-0' },
      { v: 1, t: 4, e: 'budget_snapshot', steps: 1, tokens: int(0, 99), costMinor: 0, currency: pick([null, 'USD']), costKnown: chance(0.5), toolCalls: 0, rounds: 1, elapsedMs: 3 },
      { v: 1, t: 5, e: 'run_finished', stoppedBecause: 'reached end', reachedEnd: true, stepCount: 1, elapsedMs: 9 },
    ];
    const lines = [...events.map((e) => JSON.stringify(e)), '', 'nope', '{"v":2,"t":1,"e":"wait_started","nodeId":"a"}', `{"v":1,"t":${pick(['1.5', '"x"', '3'])},"e":"edge_taken","edgeId":"e","from":"a","to":"b"}`];
    return { kind: 'progress', input: chance(0.5) ? { op: 'decode', lines } : { op: 'roundtrip', events } };
  },
  'progress:run': () => {
    const d = seqDef(int(1, 3));
    const keys = d.nodes.filter((n) => !n.config?.passthrough).map((n) => n.nodeId);
    const executors = Object.fromEntries(keys.map((k) => [k, [{ deltas: chance(0.5) ? [str(), str()] : [], usage: usage(), ...(chance(0.2) ? { throw: { message: 'fail' } } : { return: str() }) }, { return: 'second' }]]));
    if (chance(0.4)) for (const n of d.nodes) if (!n.config?.passthrough) n.retryPolicy = { maxRetries: 1, backoff: 'NONE' };
    return { kind: 'progress', input: { op: 'run', definition: d, options: { tiers: tiers() }, executors } };
  },
  'summary:run': () => {
    const d = seqDef(int(1, 3));
    const keys = d.nodes.filter((n) => !n.config?.passthrough).map((n) => n.nodeId);
    const run = { definition: d, options: { tiers: tiers() }, executors: Object.fromEntries(keys.map((k) => [k, ex(2, chance(0.3) ? 1 : 0, usage())])) };
    if (chance(0.5)) for (const n of d.nodes) if (!n.config?.passthrough) n.retryPolicy = { maxRetries: int(0, 2), backoff: 'NONE' };
    return { kind: 'summary', input: pick([{ op: 'summarize', run, isPublished: chance(0.5) }, { op: 'record', run, experimentId: pick([null, 'exp']), armId: pick([null, 'a']) }]) };
  },
  'summary:pure': () => {
    const rec = () => ({ format: 'loop-run-record/1', runId: `r${int(0, 99)}`, loopId: pick(['a', 'b', null]), semanticVersion: pick(['1.0.0', '1.1.0', null]), experimentId: pick([null, 'e']), armId: pick([null, 'x', 'y']), runState: pick(['SUCCEEDED_VERIFIED', 'SUCCEEDED_UNVERIFIED', 'FAILED_SAFE', null]), succeeded: chance(0.6), verified: chance(0.3), endedAtMs: chance(0.8) ? 1765324800000 + int(0, 3) * 86400000 : null, durationMs: pick([null, int(0, 9000)]), legacy: chance(0.1), usage: { tokens: pick([null, int(0, 900)]), steps: int(0, 4), attempts: int(0, 5), retries: int(0, 2), tokensIn: int(0, 9), tokensOut: int(0, 9), toolCalls: 0, rounds: 1, cost: { amountMinor: pick([null, int(0, 500)]), currency: pick(['USD', 'EUR', null]), known: chance(0.8), unknownAttempts: 0, ...(chance(0.1) ? { legacyMajor: 1.5 } : {}) } }, attempts: Array.from({ length: int(0, 3) }, () => ({ nodeId: pick(['t1', 't2']), outcome: pick(['SUCCEEDED', 'FAILED', 'RETRIED', 'TIMED_OUT']), latencyMs: int(0, 99), tokensIn: int(0, 9), tokensOut: int(0, 9), costMinor: pick([null, int(0, 9)]), costState: pick(['priced', 'free', 'unknown']), model: pick([null, 'qwen']) })) });
    const summary = { schemaVersion: '1.0.0', summaryId: 's', sourceRunRef: { objectId: 'r' }, releaseIdentity: { loopId: 'a', semanticVersion: '1.0.0', packageContentDigest: { algorithm: 'SHA-256', digestHex: 'a'.repeat(64), byteLength: 10 } }, engineVersion: '1.2.0', terminalState: pick(['SUCCEEDED_VERIFIED', 'RUNNING']), terminalReason: { category: 'ALL_REQUIRED_VERIFIERS_PASSED', detail: 'x' }, nodeStateSummary: { publishedLoop: chance(0.5), totalNodeCount: int(0, 3), nodeOutcomeCounts: [{ outcome: 'SUCCEEDED', count: int(0, 4) }], nodeIds: chance(0.5) ? ['a'] : [] }, durationSeconds: pick([0, 9.99, 10, 59.5, 7200]), retryCount: int(0, 12), aggregateCostUsd: pick([0, 0.004, 0.0099, 0.1, 9.99, 10]), aggregateTokens: pick([0, 999, 1000, 99999, 1e6]), localCloudRatio: { computed: false, ratioVersion: 'x', localFraction: null, remoteFraction: null, ciFraction: null }, capabilityCategories: [], scanState: 'NOT_YET_SCANNED', verificationClaim: null, producedAtUtc: '2026-12-09T00:00:00Z' };
    return { kind: 'summary', input: pick([
      { op: 'aggregate', records: Array.from({ length: int(0, 5) }, rec), by: pick(['loop', 'version', 'node', 'model', 'arm', 'day']) },
      { op: 'exportCsv', records: Array.from({ length: int(0, 3) }, rec).map((r) => ({ ...r, runId: pick([r.runId, '=cmd', 'a,"b"']), startedAtMs: 1765324800000 })) },
      { op: 'percentile', values: Array.from({ length: int(0, 6) }, () => pick([int(0, 99), 1.5, 'x', null])), q: pick([0.5, 0.95, 1, 0.01]) },
      { op: 'migrate', rows: Array.from({ length: int(0, 4) }, () => (chance(0.5) ? { at: 1765324800000 + int(0, 5000), loopId: pick(['a', 'b']), state: pick(['FAILED_SAFE', 'done']), ok: chance(0.5), rounds: 2, tokens: 5, cost: 0.5, goal: 'g' } : { id: `x${int(0, 9)}`, kind: pick(['run', 'saved']), loopId: 'a', startedAt: 1765324800000, endedAt: 1765324801000 + int(0, 5000), status: pick(['done', 'running', 'failed']), rounds: 1, tokens: 3, cost: 0.1 })) },
      { op: 'check', summary, ...(chance(0.5) ? { isPublished: chance(0.5) } : {}) },
      { op: 'bucket', summary },
    ]) };
  },
  'experiment:pure': () => {
    const arms = Array.from({ length: int(1, 3) }, (_, i) => ({ armId: `arm${i}`, passed: int(0, 5), n: 5, scores: Array.from({ length: int(0, 4) }, () => int(0, 10)), costs: Array.from({ length: int(0, 4) }, () => int(0, 100)), unknownCost: pick([0, 0, 1]) }));
    return { kind: 'experiment', input: pick([
      { op: 'schedule', armIds: ['b', 'a', 'c', 'Z'].slice(0, int(1, 4)), trials: int(1, 4), seed: int(0, 2 ** 32 + 5) },
      { op: 'interval', wilson: [int(0, 10), int(0, 10)] },
      { op: 'interval', mean: Array.from({ length: int(0, 40) }, () => rnd() * 100) },
      { op: 'interval', percentile: [Array.from({ length: int(0, 9) }, () => int(0, 50)), pick([0, 50, 95, 100])] },
      { op: 'compare', arms },
    ]) };
  },
  'experiment:run': () => {
    const mk = (id) => { const d = seqDef(int(1, 2)); d.loopId = id; return d; };
    const capKind = int(0, 2);
    const arm = (i) => ({ armId: `arm${i}`, definition: mk(`loop${i}`), executors: { MODEL_INFERENCE: ex(3, chance(0.2) ? 1 : 0, chance(0.5) ? { tokensIn: int(1, 20), tokensOut: int(1, 20), cost: { amountMinor: int(0, 30), currency: 'USD' } } : { tier: 'on-device' }) } });
    return { kind: 'experiment', input: { experiment: {
      experimentId: 'exp_diff', seed: int(0, 99), trials: int(1, 3), arms: Array.from({ length: int(2, 3) }, (_, i) => arm(i)),
      totalBudget: capKind === 0 ? { cost: { amountMinor: int(10, 400), currency: 'USD' } } : capKind === 1 ? { tokens: int(10, 400) } : { toolCalls: int(1, 9) },
      estimates: chance(0.8) ? { default: { tokensIn: 20, tokensOut: 20, costMinor: int(1, 30) } } : undefined,
      stopRule: pick(['exhaust', 'early-winner']), preflight: { require: pick(['any-run', 'one-trial-per-arm', 'all-trials']) },
    } } };
  },
  'experiment:whatIf': () => {
    const d = seqDef(int(1, 3));
    if (chance(0.5)) for (const n of d.nodes) if (!n.config?.passthrough) n.retryPolicy = { maxRetries: int(0, 2), backoff: 'NONE' };
    return { kind: 'experiment', input: { op: 'whatIf', definition: d, executors: { MODEL_INFERENCE: ex(4, int(0, 2), { tokensIn: int(1, 30), tokensOut: int(1, 30), cost: { amountMinor: int(1, 50), currency: 'USD' } }) }, whatIf: { budget: pick([{ maxCostMinor: int(1, 200) }, { maxTokensTotal: int(1, 200) }, { maxSteps: int(1, 4) }, {}]) } } };
  },
  replay: () => {
    const d = chance(0.5) ? seqDef(int(1, 3)) : refineDef();
    if (chance(0.6)) for (const n of d.nodes) if (!n.config?.passthrough) n.retryPolicy = { maxRetries: int(0, 2), backoff: 'NONE' };
    const keys = d.nodes.filter((n) => !n.config?.passthrough).map((n) => n.nodeId);
    const executors = Object.fromEntries(keys.map((k) => [k, ex(4, int(0, 2), usage())]));
    if (d.loopId === 'refine') executors.crit = [{ return: 'needs work' }, { return: 'APPROVE' }];
    return { kind: 'replay', input: { definition: d, options: { tiers: tiers(), ...(chance(0.3) ? { budget: { maxSteps: int(1, 4) } } : {}) }, executors, replay: true, settleMs: 2000, drainMs: 0 } };
  },
};

const KIND_OF = (g) => g.split(':')[0];
const handlers = {};
async function handler(kind) {
  if (!handlers[kind]) handlers[kind] = await import(`../conformance/kinds/${kind}.js`);
  return handlers[kind].run;
}

const cases = [];
for (const g of Object.keys(GEN)) {
  if (ONLY && !ONLY.has(g) && !ONLY.has(KIND_OF(g))) continue;
  for (let i = 0; i < N; i++) {
    const c = await GEN[g]();
    const input = JSON.parse(JSON.stringify(c.input));
    let js;
    try { js = JSON.parse(JSON.stringify((await (await handler(c.kind))(input)) ?? null)); } catch (e) { js = { thrown: e?.name || 'Error', message: String(e?.message ?? e) }; }
    cases.push({ id: `${g}#${i}`, kind: c.kind, input, js });
  }
}
process.stdout.write(JSON.stringify({ seed: SEED, n: N, cases }));

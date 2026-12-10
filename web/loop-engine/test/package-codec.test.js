// WP-12: the package codec (.floop.json), BPMN 2.0 XML, the legacy BpmnGraph mapper, the XML reader, and library importAny.
// The conformance vectors (conformance/loops/roundtrip/wp12-*.json) pin the observable contract; these tests cover the rest:
// every v2 definition in the repo round-trips through BPMN, the mapped Kotlin refine loop actually runs, the XML reader's edges.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  toBpmn, fromBpmn, encodePackage, decodePackage, importAny, exportPackage, importLoops, createLibrary, mapBpmnGraph, isBpmnGraph,
  parseXml, writeXml, XmlError, semanticDigest, validateDefinition, loopConfigToDefinition, expert, GraphRunner, canonicalize, sha256Hex,
} from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '..', '..', '..');
const corpus = path.join(repo, 'conformance', 'loops');
const fixtures = path.join(here, '..', 'schemas', 'fixtures', 'loop-definition.v2', 'valid');
const mem = () => { const m = new Map(); return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v) }; };
const refine = () => loopConfigToDefinition({ id: 'u.refine', name: 'Refine', objective: 'Improve it.', iterations: 2, proposer: expert('proposer', 'P', 'Write.\nTwo lines.'), critic: expert('critic', 'C', 'APPROVE or not.') });
const legacyVector = () => JSON.parse(fs.readFileSync(path.join(corpus, 'roundtrip', 'wp12-decode.json'), 'utf8')).find((v) => v.id === 'roundtrip/wp12-decode-legacy-localization-draft').input.text;

/** Every LoopDefinition v2 the repo carries: the schema fixtures plus every definition inside a conformance vector. */
function allDefinitions() {
  const out = [];
  for (const f of fs.readdirSync(fixtures)) out.push({ where: `fixture ${f}`, def: JSON.parse(fs.readFileSync(path.join(fixtures, f), 'utf8')) });
  const seen = new Set();
  const walk = (v, where) => {
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${where}[${i}]`)); return; }
    if (!v || typeof v !== 'object') return;
    if (typeof v.loopId === 'string' && Array.isArray(v.nodes) && Array.isArray(v.edges)) {
      const k = JSON.stringify(v);
      if (!seen.has(k)) { seen.add(k); out.push({ where, def: v }); }
      return;
    }
    for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`);
  };
  for (const kind of fs.readdirSync(corpus, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    for (const f of fs.readdirSync(path.join(corpus, kind.name)).filter((n) => n.endsWith('.json'))) walk(JSON.parse(fs.readFileSync(path.join(corpus, kind.name, f), 'utf8')), `${kind.name}/${f}`);
  }
  out.push({ where: 'loop-config refine', def: refine() });
  return out;
}

// ───────────────────────── BPMN

test('v2 -> BPMN -> v2 gives back the same definition, and the same semantic digest, for every definition in the repo', async () => {
  const defs = allDefinitions();
  assert.ok(defs.length > 40, `expected many definitions, found ${defs.length}`);
  let digested = 0;
  for (const { where, def } of defs) {
    const xml = toBpmn(def);
    const r = fromBpmn(xml);
    assert.equal(r.format, 'v2', where);
    assert.deepEqual(r.definition, def, where);
    assert.equal(JSON.stringify(r.definition), JSON.stringify(def), `${where}: member order`);
    let a = null; try { a = (await semanticDigest(def)).digest; } catch { /* fractional (D2) or otherwise not canonical */ }
    if (a) { digested++; assert.equal((await semanticDigest(r.definition)).digest, a, where); }
  }
  assert.ok(digested > 30, `digest compared for ${digested} definitions`);
});

test('the BPMN is ordinary BPMN: unique ids, every flow joins two elements, gateways carry default=, conditions are standard', () => {
  const def = refine();
  const { root } = parseXml(toBpmn(def));
  const proc = root.children.find((c) => c.local === 'process');
  const els = proc.children.filter((c) => c.type === 'element' && c.local !== 'extensionElements');
  const ids = els.map((e) => e.attrs.find((a) => a.local === 'id').value);
  assert.equal(new Set(ids).size, ids.length);
  for (const f of els.filter((e) => e.local === 'sequenceFlow')) {
    for (const k of ['sourceRef', 'targetRef']) assert.ok(ids.includes(f.attrs.find((a) => a.local === k).value), `${k} of a flow`);
  }
  assert.deepEqual(els.map((e) => e.local).filter((l) => /Event$|Gateway$/.test(l)), ['startEvent', 'exclusiveGateway', 'endEvent']);
  const gw = els.find((e) => e.local === 'exclusiveGateway');
  const dflt = gw.attrs.find((a) => a.local === 'default').value;
  assert.equal(els.find((e) => e.attrs.some((a) => a.local === 'id' && a.value === dflt)).attrs.find((a) => a.local === 'targetRef').value, 'proposer');
  const cond = els.flatMap((e) => e.children).find((c) => c.type === 'element' && c.local === 'conditionExpression');
  assert.equal(cond.children[0].value, 'approved');
});

test('a BPMN tool edit of a condition, a default flow or a shape position is what comes back', () => {
  const def = refine();
  let xml = toBpmn(def);
  xml = xml.replace('>approved</bpmn:conditionExpression>', '>contains(SHIP IT)</bpmn:conditionExpression>');
  xml = xml.replace(/(<bpmndi:BPMNShape id="proposer_di" bpmnElement="proposer">\s*<dc:Bounds )x="[^"]*"/, '$1x="999"');
  const r = fromBpmn(xml);
  assert.equal(r.definition.gateways[0].outcomes[0].conditionExpression, 'contains(SHIP IT)');
  assert.equal(r.definition.nodes.find((n) => n.nodeId === 'proposer').presentation.x, 999);
  // the gateway's default= moved to the approve flow: that flow is now the (unconditional) default path
  const moved = fromBpmn(toBpmn(def).replace(/default="e3"/, 'default="e4"'));
  assert.equal(moved.definition.gateways[0].defaultOrTerminalFailurePath.targetNodeId, 'end');
  assert.equal(moved.definition.gateways[0].defaultOrTerminalFailurePath.conditionExpression, null);
  assert.ok(moved.notes.some((x) => x.class === 'bpmn-default-condition-dropped'));
});

test('XML the writer cannot represent is refused, not written lossy', () => {
  const def = refine();
  def.gateways[0].outcomes[0].conditionExpression = 'contains(\u0001)';
  assert.throws(() => toBpmn(def), (e) => e instanceof XmlError && e.code === 'XML-CHAR');
});

// ───────────────────────── XML reader

test('xml: line ends, attribute normalization, character references, CDATA and comments', () => {
  const { root } = parseXml('<?xml version="1.0"?>\r\n<!-- c --><a x="1&#10;2\t3\n4" y=\'&lt;&amp;&#x41;&quot;\'>t\r\nu<![CDATA[<b>&amp;]]><?pi x?><!--z--></a>');
  assert.equal(root.attrs.find((a) => a.name === 'x').value, '1\n2 3 4');
  assert.equal(root.attrs.find((a) => a.name === 'y').value, '<&A"');
  assert.equal(root.children.map((c) => c.value).join(''), 't\nu<b>&amp;');
});

test('xml: namespaces resolve per scope; an unbound prefix and a duplicate expanded attribute are errors', () => {
  const { root } = parseXml('<r xmlns="urn:d" xmlns:p="urn:p"><p:a p:k="1" k="2"><b xmlns="urn:e"/></p:a></r>');
  assert.equal(root.ns, 'urn:d');
  const a = root.children[0];
  assert.equal(a.ns, 'urn:p');
  assert.deepEqual(a.attrs.map((x) => [x.local, x.ns]), [['k', 'urn:p'], ['k', null]]);
  assert.equal(a.children[0].ns, 'urn:e');
  assert.throws(() => parseXml('<q:r/>'), (e) => e.code === 'XML-NAMESPACE');
  assert.throws(() => parseXml('<r xmlns:p="urn:p" xmlns:q="urn:p" p:a="1" q:a="2"/>'), (e) => e.code === 'XML-NAMESPACE');
  assert.throws(() => parseXml('<r a="1" a="2"/>'), (e) => e.code === 'XML-SYNTAX');
});

test('xml: DOCTYPE, ENTITY, undefined entities, forbidden characters and limits are refused', () => {
  const laughs = '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;">]><lolz>&lol2;</lolz>';
  assert.throws(() => parseXml(laughs), (e) => e instanceof XmlError && e.code === 'XML-DOCTYPE');
  assert.throws(() => parseXml('<a>&ext;</a>'), (e) => e.code === 'XML-ENTITY');
  assert.throws(() => parseXml('<a>&#0;</a>'), (e) => e.code === 'XML-CHAR');
  assert.throws(() => parseXml('<a>\u0007</a>'), (e) => e.code === 'XML-CHAR');
  assert.throws(() => parseXml('<a/>', { maxBytes: 3 }), (e) => e.code === 'XML-LIMIT');
  assert.throws(() => parseXml('<a>'.repeat(10) + '</a>'.repeat(10), { maxDepth: 5 }), (e) => e.code === 'XML-LIMIT');
  assert.throws(() => parseXml('<a></b>'), (e) => e.code === 'XML-SYNTAX');
  assert.throws(() => parseXml('<a/><b/>'), (e) => e.code === 'XML-SYNTAX');
});

test('xml: the writer escapes what the reader would otherwise change', () => {
  const nasty = 'a\tb\nc\r\nd "q" <t> & ]]>  ';
  const xml = writeXml({ name: 'r', attrs: [['v', nasty]], children: [{ name: 't', children: [nasty] }] });
  const { root } = parseXml(xml);
  assert.equal(root.attrs[0].value, nasty);
  assert.equal(root.children.find((c) => c.type === 'element').children[0].value, nasty);
  assert.throws(() => writeXml({ name: 'a b' }), (e) => e.code === 'XML-NAME');
});

// ───────────────────────── package

test('export is deterministic: the same loop gives the same bytes whatever its member order', async () => {
  const def = refine();
  const reordered = Object.fromEntries(Object.entries(def).reverse());
  const [a, b] = [await encodePackage(def), await encodePackage(reordered)];
  assert.equal(a.text, b.text);
  assert.equal(a.document.files['definition.json'], canonicalize(def));
});

test('exportPackage names the file after the loop and imports back through importAny into a library', async () => {
  const lib = createLibrary({ storage: mem() });
  const out = await exportPackage(refine(), { readme: 'Read me.' });
  assert.equal(out.fileName, 'u.refine.floop.json');
  const r = await importAny(out.text, out.fileName, { library: lib });
  assert.equal(r.format, 'floop-json');
  assert.equal(r.loops.length, 1);
  assert.ok(lib.get('u.refine'));
});

test('decodePackage never throws, whatever it is given', async () => {
  for (const x of [null, 42, '', '[]', '<', '{"manifest":5,"files":{}}', '{"manifest":{},"files":[]}', { manifest: { schemaVersion: '1.0.0', packageInventory: 'x' }, files: {} }]) {
    const r = await decodePackage(x);
    assert.equal(r.ok, false, JSON.stringify(x));
    assert.ok(r.findings.length > 0, JSON.stringify(x));
  }
});

test('a legacy package written by Android org.json (every / escaped, insertion order) verifies too', async () => {
  // Built by hand the way Android's JSONStringer writes, independent of package.js's encoder.
  const graph = { id: 'g', name: 'G', objective: 'Say hi / bye.', nodes: [{ id: 'start', kind: 'START_EVENT', name: 'Start', x: 0, y: 0, width: 130, height: 64, ext: {} }, { id: 't', kind: 'TASK', name: 'T', x: 160, y: 0, width: 130, height: 64, ext: { systemPrompt: 'a/b' } }, { id: 'end', kind: 'END_EVENT', name: 'End', x: 320, y: 0, width: 130, height: 64, ext: {} }], edges: [{ id: 'e0', sourceId: 'start', targetId: 't', name: null, condition: null }, { id: 'e1', sourceId: 't', targetId: 'end', name: null, condition: null }] };
  const defBytes = JSON.stringify(graph).replace(/\//g, '\\/');
  const readme = 'Docs.';
  const inv = [{ path: 'definition.json', byteLength: new TextEncoder().encode(defBytes).length, sha256: await sha256Hex(defBytes), classification: 'semanticFile' }, { path: 'docs/README.md', byteLength: 5, sha256: await sha256Hex(readme), classification: 'semanticFile' }];
  const listText = JSON.stringify(inv.map(({ path: p, byteLength, sha256 }) => ({ path: p, byteLength, sha256 }))).replace(/\//g, '\\/');
  const manifest = { schemaVersion: '1.0.0', packageIdentity: { loopId: 'legacy.android', semanticVersion: '1.0.0' }, capabilityRequests: [], compatibilityDeclaration: { engineVersionRange: '>=1.0.0 <2.0.0' }, packageInventory: inv, packageContentDigest: { algorithm: 'SHA-256', digestHex: await sha256Hex(listText), byteLength: listText.length }, signatureRef: null, license: null, provenance: null };
  const r = await decodePackage({ packageFormat: 'fonebrew-loop-package-document', packageFormatVersion: '1.0.0', manifest, definition: graph, readme });
  assert.deepEqual(r.findings, []);
  assert.equal(r.ok, true);
  assert.equal(r.integrity.legacyDialect, 'android');
  assert.equal(validateDefinition(r.definition).valid, true);
});

// ───────────────────────── legacy imports through the library (the old code refused all of them)

test("Fonebrew's bundled template: importLoops refuses it, importAny installs a valid v2 loop", async () => {
  const text = legacyVector();
  const old = importLoops(text);
  assert.equal(old.loops.length, 0, 'the pre-WP-12 path still cannot read a package');
  const lib = createLibrary({ storage: mem() });
  const r = await importAny(text, 'localization-draft.floop.json', { library: lib });
  assert.equal(r.format, 'legacy-package');
  assert.deepEqual(r.rejected, []);
  const def = lib.get('fonebrew.oss.localization-draft');
  assert.ok(def);
  assert.equal(validateDefinition(def).valid, true);
  assert.match(def.nodes.find((n) => n.nodeId === 'translate').config.systemPrompt, /\n\nSource text:\n\$\{sourceText\}$/, 'the multi-line prompt keeps its line breaks');
  assert.deepEqual(Object.keys(def.inputSchema.inlineSchema.properties).sort(), ['fieldKey', 'locale', 'sourceText']);
  // and it travels on as a .floop.json carrying v2
  const out = await exportPackage(def);
  const back = await decodePackage(out.text);
  assert.equal(back.ok, true);
  assert.equal(back.semanticDigest, out.semanticDigest);
});

test('the mapped Kotlin refine loop runs on the shared runner the way GraphRunner ran it', async () => {
  const graph = { id: 'refine', name: 'Refine', objective: 'Tighten it.', nodes: [
    { id: 'start', kind: 'START_EVENT', name: 'Start', ext: {} }, { id: 'proposer', kind: 'TASK', name: 'Writer', ext: { role: 'proposer', prompt: 'Rewrite.' } },
    { id: 'critic', kind: 'TASK', name: 'Critic', ext: { role: 'critic', systemPrompt: 'APPROVE or not.' } }, { id: 'end', kind: 'END_EVENT', name: 'End', ext: {} }],
  edges: [{ id: 'e1', sourceId: 'start', targetId: 'proposer' }, { id: 'e2', sourceId: 'proposer', targetId: 'critic' }, { id: 'e3', sourceId: 'critic', targetId: 'proposer', name: 'refine' }, { id: 'e4', sourceId: 'critic', targetId: 'end', name: 'approve' }] };
  assert.equal(isBpmnGraph(graph), true);
  const { definition } = mapBpmnGraph(graph);
  assert.equal(validateDefinition(definition).valid, true);
  let n = 0;
  const executors = { 'proposer-model': async () => 'draft', 'critic-model': async () => (++n < 2 ? 'needs work' : 'APPROVE') };
  // WP-13 money is fail-closed: the mapped loop carries a money cap, so the host binds its model steps on-device.
  const r = await new GraphRunner({ executors, tierOf: () => 'on-device' }).run(definition, 'Tighten it.');
  assert.equal(r.reachedEnd, true);
  assert.deepEqual(r.steps.map((s) => s.role), ['proposer', 'critic', 'proposer', 'critic']);
  assert.equal(r.steps[0].role, 'proposer');
});

test('importAny routes by content before name, and refuses oversize input before parsing', async () => {
  const xml = toBpmn(refine());
  assert.equal((await importAny('﻿  ' + xml, 'misnamed.json')).format, 'bpmn');
  assert.equal((await importAny(JSON.stringify(refine()), 'x.bpmn.json')).format, 'loop-file');
  const big = await importAny('x'.repeat(100), 'a.json', { limits: { maxDocumentBytes: 10 } });
  assert.equal(big.loops.length, 0);
  assert.equal(big.findings[0].class, 'size-limit');
});

// w2fix-b: exportAny is importAny's counterpart; every format reads back to the same semantic digest, and malformed JSON is
// reported as the loop-file scan reports it.
import { semanticDigestSync } from '../lineage.js';
test('exportAny writes a loop file, a package and BPMN that importAny reads back unchanged', async () => {
  const { exportAny, EXPORT_FORMATS } = await import('../library.js');
  const def = refine();
  for (const format of EXPORT_FORMATS) {
    const f = await exportAny(def, format);
    const r = await importAny(f.text, f.fileName);
    assert.equal(r.loops.length, 1, `${format}: ${JSON.stringify(r.rejected)}`);
    assert.equal(semanticDigestSync(r.loops[0]), semanticDigestSync(def), format);
  }
  await assert.rejects(exportAny([def, def], 'bpmn'), TypeError);
  await assert.rejects(exportAny(def, 'docx'), TypeError);
  const bad = await importAny('{"loopId": nope', 'x.json');
  assert.equal(bad.rejected[0].stage, 'REJECTED_UNSAFE'); assert.ok(bad.rejected[0].findings.some((f) => f.code === 'LOOP-PKG-003'));
});

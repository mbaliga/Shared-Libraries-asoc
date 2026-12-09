// roundtrip codec ops (WP-12): package.js (.floop.json), bpmn.js (BPMN 2.0 XML), bpmngraph.js (legacy Fonebrew BpmnGraph) and
// library.js importAny. kinds/roundtrip.js dispatches `input.op` here (WP-11's library op lives beside these when both are merged).
// Each op's observation is documented in conformance/loops/README.md ("roundtrip codec ops").
import { encodePackage, decodePackage } from '../../package.js';
import { toBpmn, fromBpmn } from '../../bpmn.js';
import { mapBpmnGraph } from '../../bpmngraph.js';
import { importAny } from '../../library.js';
import { semanticDigest, canonicalize } from '../../digest.js';
import { validateDefinition } from '../../validate.js';
import { conditionGatewayPolicy } from '../../gateway.js';
import { makeScope } from '../../conditions.js';

const errOf = (e) => ({ code: e.code ?? null, name: e.name, findings: (e.findings || []).map((f) => ({ code: f.code, class: f.class })) });
const digestOrNull = async (d) => { try { return (await semanticDigest(d)).digest; } catch { return null; } };
const errorCodes = (d) => [...new Set(validateDefinition(d).findings.filter((f) => f.severity === 'ERROR').map((f) => f.code))].sort();
const noteClasses = (notes) => [...new Set((notes || []).map((n) => n.class))].sort();
const findingClasses = (fs) => (fs || []).filter((f) => f.severity === 'ERROR').map((f) => ({ code: f.code, class: f.class }));

/** The route the shared gateway policy takes out of `nodeId` for `output` (the target node id, or null: no route). */
function routeOf(def, nodeId, output) {
  const node = def.nodes.find((n) => n.nodeId === nodeId);
  const outgoing = def.edges.filter((e) => e.fromNodeId === nodeId);
  const gwId = outgoing.find((e) => e.gatewayId)?.gatewayId;
  const gateway = gwId ? def.gateways.find((g) => g.gatewayId === gwId) : null;
  const picked = conditionGatewayPolicy.choose({ node, gateway, output, outgoing, language: def.conditionLanguage ?? null, scope: makeScope({ output }) });
  return picked ? picked.edge.toNodeId : null;
}

export const CODEC_OPS = {
  /** input { definition, options? } -> export, decode, export again. */
  async package({ definition, options = {} }) {
    let first;
    try { first = await encodePackage(definition, options); } catch (e) { return { exported: false, error: errOf(e) }; }
    const back = await decodePackage(first.text);
    const out = {
      exported: true,
      inventory: first.manifest.packageInventory.map((e) => [e.path, e.classification]),
      decoded: back.ok, format: back.format, signatureState: back.signatureState, findings: findingClasses(back.findings), notes: noteClasses(back.notes),
      semanticDigest: first.semanticDigest,
      semanticDigestEqual: back.semanticDigest === first.semanticDigest,
    };
    if (!back.ok) return out;
    const again = await encodePackage(back.definition, options);
    out.definitionJsonIdentical = again.document.files['definition.json'] === first.document.files['definition.json'];
    out.packageContentDigestEqual = again.manifest.packageContentDigest.digestHex === first.manifest.packageContentDigest.digestHex && back.packageContentDigest.digestHex === first.manifest.packageContentDigest.digestHex;
    out.reexportIdentical = again.text === first.text;
    out.definitionEqualsCanonicalInput = canonicalize(back.definition) === canonicalize(definition);
    out.valid = validateDefinition(back.definition).valid;
    return out;
  },

  /** input { document | text, options? } -> decodePackage. */
  async decode({ document, text, options = {} }) {
    const r = await decodePackage(text !== undefined ? text : document, options);
    return {
      ok: r.ok, format: r.format, signatureState: r.signatureState, findings: findingClasses(r.findings), notes: noteClasses(r.notes),
      integrity: r.integrity, semanticDigest: r.semanticDigest, loopId: r.definition ? r.definition.loopId : null,
      errorCodes: r.definition ? errorCodes(r.definition) : null,
    };
  },

  /** input { definition } -> toBpmn then fromBpmn. */
  async bpmn({ definition }) {
    let xml;
    try { xml = toBpmn(definition); } catch (e) { return { written: false, error: errOf(e) }; }
    const r = fromBpmn(xml);
    const [a, b] = [await digestOrNull(definition), await digestOrNull(r.definition)];
    return { written: true, format: r.format, notes: noteClasses(r.notes), definitionsEqual: JSON.stringify(r.definition) === JSON.stringify(definition), semanticDigestEqual: a != null && a === b, semanticDigest: b };
  },

  /** input { xml, routes?: [{ nodeId, output }] } -> fromBpmn. */
  async bpmnRead({ xml, routes = [] }) {
    let r;
    try { r = fromBpmn(xml); } catch (e) { return { error: errOf(e) }; }
    const d = r.definition;
    return {
      format: r.format, notes: noteClasses(r.notes), loopId: d.loopId, startNodeId: d.startNodeId, terminalNodeIds: d.terminalNodeIds,
      nodes: d.nodes.map((n) => ({ nodeId: n.nodeId, category: n.category, config: n.config })), errorCodes: errorCodes(d),
      routes: routes.map((q) => routeOf(d, q.nodeId, q.output)),
    };
  },

  /** input { graph, options?, routes?: [{ nodeId, output }] } -> mapBpmnGraph. */
  async bpmngraph({ graph, options = {}, routes = [] }) {
    const { definition: d, notes } = mapBpmnGraph(graph, options);
    return {
      notes: noteClasses(notes), suggestions: notes.filter((n) => n.suggestion).map((n) => ({ class: n.class, objectId: n.objectId, ...n.suggestion })),
      startNodeId: d.startNodeId, terminalNodeIds: d.terminalNodeIds,
      nodes: d.nodes.map((n) => ({ nodeId: n.nodeId, category: n.category, config: n.config })),
      gateways: d.gateways, errorCodes: errorCodes(d), semanticDigest: await digestOrNull(d),
      routes: routes.map((q) => routeOf(d, q.nodeId, q.output)),
    };
  },

  /** input { text | document, name? } -> importAny into an empty library (importLoops). */
  async importAny({ text, document, name = '' }) {
    const r = await importAny(text !== undefined ? text : JSON.stringify(document), name);
    return {
      format: r.format, loops: r.loops.map((d) => `${d.loopId}@${d.semanticVersion}`), rejected: r.rejected.map((x) => ({ code: x.code ?? null })),
      notes: noteClasses(r.notes), findings: findingClasses(r.findings), signatureState: r.package ? r.package.signatureState : null,
    };
  },
};

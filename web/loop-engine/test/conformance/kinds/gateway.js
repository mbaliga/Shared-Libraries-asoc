// input { gateway, outgoing: [EdgeDefinition], output, params?, round?, usage?, nodeId?, language? }
//   ->  { edgeId, targetNodeId, via, reason } | { noRoute: true } | { evaluationError: true }
// `via` is 'single' | 'condition' | 'default'; `reason` is the policy's human-readable account of the decision (WP-03,
// parity-06). Vectors pin `via` exactly and `reason` only with $contains, since its wording is not a contract.
import { conditionGatewayPolicy, makeScope, GatewayEvaluationError } from '../../../index.js';

export async function run({ gateway, outgoing, output = '', params = {}, round = 0, usage = {}, nodeId = 'source', language = null }) {
  try {
    const picked = conditionGatewayPolicy.choose({ node: { nodeId }, gateway, output, outgoing, language, scope: makeScope({ output, params, round, usage }) });
    if (!picked) return { noRoute: true };
    const edge = picked.edge || {};
    return { edgeId: edge.edgeId ?? picked.edgeId ?? null, targetNodeId: edge.toNodeId ?? null, via: picked.via ?? null, reason: picked.reason ?? null };
  } catch (e) {
    if (e instanceof GatewayEvaluationError) return { evaluationError: true };
    throw e;
  }
}

// input { gateway, outgoing: [EdgeDefinition], output, params?, round?, usage?, nodeId? }
//   ->  { edgeId, targetNodeId } | { noRoute: true } | { evaluationError: true }
// The policy's reason (WP-03) is reported but only compared when a vector asks for it.
import { conditionGatewayPolicy, makeScope, GatewayEvaluationError } from '../../../index.js';

export async function run({ gateway, outgoing, output = '', params = {}, round = 0, usage = {}, nodeId = 'source' }) {
  try {
    const picked = conditionGatewayPolicy.choose({ node: { nodeId }, gateway, output, outgoing, scope: makeScope({ output, params, round, usage }) });
    if (!picked) return { noRoute: true };
    const edge = picked.edge || {};
    return { edgeId: edge.edgeId ?? picked.edgeId ?? null, targetNodeId: edge.toNodeId ?? null, ...(picked.reason ? { reason: picked.reason } : {}) };
  } catch (e) {
    if (e instanceof GatewayEvaluationError) return { evaluationError: true };
    throw e;
  }
}

// Builders for fork/join and subloop tests (WP-14). Definitions are schema-valid LoopDefinition v2 objects.
import { baseDef, node, passthrough, edge } from './helpers.js';

/** Distiller's fan-out-aggregate (MoA) topology as v2: start > fork =PARALLEL=> p0..pN-1 > join > agg > end; with
 *  rounds > 1, agg > more =EXCLUSIVE=> fork (another layer) | end. Proposers share the slot 'proposer'. */
export function moaDef(n = 3, { rounds = 1, maxParallel = null, over = {} } = {}) {
  const nodes = [passthrough('start'), passthrough('fork')];
  const edges = [edge('e_in', 'start', 'fork')];
  const outcomes = [];
  for (let i = 0; i < n; i++) {
    nodes.push(node(`p${i}`, 'MODEL_INFERENCE', { implementation: { kind: 'TYPED_SLOT', slotId: 'proposer' }, config: { role: `Proposer ${i + 1}`, systemPrompt: 'Answer the objective.' } }));
    edges.push(edge(`e_f${i}`, 'fork', `p${i}`, `p${i}`, 'gfork'), edge(`e_j${i}`, `p${i}`, 'join'));
    outcomes.push({ label: `p${i}`, conditionExpression: null, priority: null, targetNodeId: `p${i}` });
  }
  nodes.push(passthrough('join'), node('agg', 'MODEL_INFERENCE', { config: { role: 'Aggregator', systemPrompt: 'Synthesise the proposals.' } }));
  edges.push(edge('e_agg', 'join', 'agg'));
  const gateways = [{ gatewayId: 'gfork', gatewayType: 'PARALLEL', exhaustive: true, joinNodeId: 'join', outcomes, ...(maxParallel ? { maxParallel } : {}) }];
  if (rounds > 1) {
    nodes.push(passthrough('more'));
    edges.push(edge('e_more', 'agg', 'more'), edge('e_loop', 'more', 'fork', 'another layer', 'gmore'), edge('e_out', 'more', 'end', 'final', 'gmore'));
    gateways.push({ gatewayId: 'gmore', exhaustive: true, outcomes: [
      { label: 'another layer', conditionExpression: `round < ${rounds}`, priority: 1, targetNodeId: 'fork' },
      { label: 'final', conditionExpression: `round >= ${rounds}`, priority: 2, targetNodeId: 'end' },
    ] });
  } else edges.push(edge('e_out', 'agg', 'end'));
  nodes.push(passthrough('end'));
  return baseDef({ loopId: 'distilled.moa', nodes, edges, gateways, ...over });
}

/** Distiller's sample-vote topology as v2: start > fork =PARALLEL=> s0..sN-1 > join > vote (deterministic) > end. */
export function voteDef(n = 5) {
  const nodes = [passthrough('start'), passthrough('fork')];
  const edges = [edge('e_in', 'start', 'fork')];
  const outcomes = [];
  for (let i = 0; i < n; i++) {
    nodes.push(node(`s${i}`, 'MODEL_INFERENCE', { implementation: { kind: 'TYPED_SLOT', slotId: 'solver' }, config: { role: `Solver ${i + 1}`, note: 'sampled' } }));
    edges.push(edge(`e_f${i}`, 'fork', `s${i}`, `s${i}`, 'gfork'), edge(`e_j${i}`, `s${i}`, 'join'));
    outcomes.push({ label: `s${i}`, conditionExpression: null, priority: null, targetNodeId: `s${i}` });
  }
  nodes.push(passthrough('join'), node('vote', 'DETERMINISTIC_TRANSFORMATION', { implementation: { kind: 'TYPED_SLOT', slotId: 'vote' }, config: { aggregation: 'majority' } }), passthrough('end'));
  edges.push(edge('e_vote', 'join', 'vote'), edge('e_out', 'vote', 'end'));
  return baseDef({ loopId: 'distilled.vote', nodes, edges, gateways: [{ gatewayId: 'gfork', gatewayType: 'PARALLEL', exhaustive: true, joinNodeId: 'join', outcomes }] });
}

/** An inclusive split on the classifier's output: start > cls =INCLUSIVE=> a | b | c (else d) > join > end. */
export function inclusiveDef() {
  const nodes = [passthrough('start'), node('cls', 'MODEL_INFERENCE'), node('a'), node('b'), node('c'), node('d'), passthrough('join'), passthrough('end')];
  const edges = [edge('e0', 'start', 'cls'),
    edge('ea', 'cls', 'a', 'alpha', 'gi'), edge('eb', 'cls', 'b', 'beta', 'gi'), edge('ec', 'cls', 'c', 'gamma', 'gi'), edge('ed', 'cls', 'd', 'none', 'gi'),
    edge('ja', 'a', 'join'), edge('jb', 'b', 'join'), edge('jc', 'c', 'join'), edge('jd', 'd', 'join'), edge('eout', 'join', 'end')];
  return baseDef({ loopId: 'inclusive', nodes, edges, gateways: [{
    gatewayId: 'gi', gatewayType: 'INCLUSIVE', exhaustive: false, joinNodeId: 'join',
    outcomes: [
      { label: 'alpha', conditionExpression: 'contains(alpha)', priority: null, targetNodeId: 'a' },
      { label: 'beta', conditionExpression: 'contains(beta)', priority: null, targetNodeId: 'b' },
      { label: 'gamma', conditionExpression: 'contains(gamma)', priority: null, targetNodeId: 'c' },
    ],
    defaultOrTerminalFailurePath: { label: 'none', conditionExpression: null, priority: null, targetNodeId: 'd' },
  }] });
}

/** start > t1 (BOUNDED_SUBLOOP embedding `ref`) > end. */
export function subloopParentDef(ref = 'child.loop', { maxRecursionDepth = 2, subloop = null, over = {}, nodeOver = {} } = {}) {
  return baseDef({
    loopId: 'parent',
    nodes: [passthrough('start'), node('t1', 'BOUNDED_SUBLOOP', { implementation: { kind: 'EMBEDDED_SUBLOOP', subloopDefinitionRef: ref }, maxRecursionDepth, ...(subloop ? { subloop } : {}), ...nodeOver }), passthrough('end')],
    edges: [edge('e0', 'start', 't1'), edge('e1', 't1', 'end')],
    ...over,
  });
}

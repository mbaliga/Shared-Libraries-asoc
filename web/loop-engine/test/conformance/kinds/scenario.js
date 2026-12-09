// Scripted-executor run. Two input formats:
//   - the default (WP-01): ../scenario-harness.js, matched with the generic corpus rules;
//   - input.format "loop-scenario/1" (WP-04): ../scenario-v1.js, which has its own expected keys (detailIncludes,
//     maxElapsedMs, eventMetadata, sameIdempotencyKey, ledgerHas, ...) and also requires a schema-valid LoopRun with a
//     legal §9 event sequence. Both run in the runner's worker thread.
// The corpus README describes both.
import * as engine from '../../../index.js';
import { runScenario } from '../scenario-harness.js';
import { observeScenarioV1, checkScenarioV1 } from '../scenario-v1.js';
import { match as genericMatch } from '../match.js';

export const isolate = true;

export async function run(input) {
  if (input && input.format === 'loop-scenario/1') return observeScenarioV1(input, engine);
  return runScenario(input);
}

export function match(expected, actual, input) {
  if (input && input.format === 'loop-scenario/1') {
    if (actual && actual.format !== 'loop-scenario/1') return [`no loop-scenario/1 observation: ${JSON.stringify(actual).slice(0, 300)}`];
    const problems = checkScenarioV1(expected || {}, actual, input);
    return problems.length ? problems : null;
  }
  return genericMatch(expected, actual);
}

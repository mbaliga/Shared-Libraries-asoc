// input { expression, output, params?, round?, usage? }  ->  { value: boolean } | { rejected: true, error }
// A condition the static check refuses, or one that throws while evaluating, is `rejected`.
import { checkCondition, evalCondition, makeScope } from '../../../index.js';

export async function run({ expression, output = '', params = {}, round = 0, usage = {} }) {
  const c = checkCondition(expression);
  if (!c.ok) return { rejected: true, error: c.error };
  try { return { value: !!evalCondition(expression, makeScope({ output, params, round, usage })) }; }
  catch (e) { return { rejected: true, error: e.message }; }
}

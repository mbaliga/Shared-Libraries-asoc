// input { expression, output, params?, round?, usage?, language?, fields? }
//   ->  { value: boolean, warnings? } | { rejected: true, error }
// A condition the static check refuses, or one that throws while evaluating, is `rejected`. `language` is the
// definition's conditionLanguage (absent: fb-cond-1); `fields` the source node's known output fields, which turns on
// the unknown-identifier check and the reserved-root warnings (WP-03); `warnings` is reported only when `fields` is given.
import { checkCondition, evalCondition, makeScope } from '../../../index.js';

export async function run({ expression, output = '', params = {}, round = 0, usage = {}, language = null, fields = null }) {
  const c = checkCondition(expression, { language, fields });
  if (!c.ok) return { rejected: true, error: c.error };
  try {
    const value = !!evalCondition(expression, makeScope({ output, params, round, usage }), language);
    return Array.isArray(fields) ? { value, warnings: c.warnings } : { value };
  } catch (e) { return { rejected: true, error: e.message }; }
}

// input { definition, kinds?, ops }; expected has its own keys (digestEqualsInput, inputSemanticDigest, valid,
// errorCodes, refused, equals, findings, historyUndoToInput), described in ../edit-script.js (WP-06). The script is
// replayed in `match`, which needs `expected`; `run` only checks the input's shape.
import { runEditScript } from '../edit-script.js';

export async function run(input) {
  return { ops: Array.isArray(input && input.ops) ? input.ops.length : null };
}

export async function match(expected, _actual, input) {
  const r = await runEditScript({ input, expected: expected || {} });
  return r.ok ? null : r.problems;
}

// input { value } | { json }  ->  { canonical, digest } | { error: { code, path, name } }
// `json` is source text read with the strict fb-loop-canon-1 reader (canonicalizeJson: rejects 1.0, 1e3, duplicate
// members, unsafe integers); `value` is an already-parsed JSON value.
import { canonicalize, canonicalizeJson, sha256Hex } from '../../../index.js';

export async function run(input) {
  try {
    const canonical = 'json' in input ? canonicalizeJson(input.json) : canonicalize(input.value);
    return { canonical, digest: 'sha256:' + (await sha256Hex(canonical)) };
  } catch (e) {
    return { error: { code: e.code ?? null, path: e.path ?? null, name: e.name } };
  }
}

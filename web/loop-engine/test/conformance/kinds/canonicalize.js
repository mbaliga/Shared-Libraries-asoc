// input { value }  ->  { canonical, digest } | { error: { code } }
import { canonicalize, sha256Hex } from '../../../index.js';

export async function run({ value }) {
  try {
    const canonical = canonicalize(value);
    return { canonical, digest: 'sha256:' + (await sha256Hex(canonical)) };
  } catch (e) {
    return { error: { code: e.code ?? null, name: e.name } };
  }
}

// input { definition }  ->  { digest, version } | { error: { code } }
import { semanticDigest } from '../../../index.js';

export async function run({ definition }) {
  try {
    const r = await semanticDigest(definition);
    return { digest: r.digest, version: r.version };
  } catch (e) {
    return { error: { code: e.code ?? null, name: e.name } };
  }
}

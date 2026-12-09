// input { definition }  ->  { digest, version, canonicalizationVersion } | { error: { code, path, name } }
import { semanticDigest } from '../../../index.js';

export async function run({ definition }) {
  try {
    const r = await semanticDigest(definition);
    return { digest: r.digest, version: r.version, canonicalizationVersion: r.canonicalizationVersion };
  } catch (e) {
    return { error: { code: e.code ?? null, path: e.path ?? null, name: e.name } };
  }
}

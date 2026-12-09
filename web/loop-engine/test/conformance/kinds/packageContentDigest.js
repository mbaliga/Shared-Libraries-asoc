// input { files: [{ path, text }] }  ->  { algorithm, digestHex, byteLength, fileList } | { error: { code, path, name } }
// floop-container-format.v1 packageContentDigest over the semantic files (WP-02).
import { packageContentDigest } from '../../../index.js';

export async function run({ files }) {
  try {
    const r = await packageContentDigest(files.map((f) => ({ path: f.path, content: f.text })));
    return { algorithm: r.algorithm, digestHex: r.digestHex, byteLength: r.byteLength, fileList: r.fileList };
  } catch (e) {
    return { error: { code: e.code ?? null, path: e.path ?? null, name: e.name } };
  }
}

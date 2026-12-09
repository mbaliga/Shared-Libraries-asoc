// roundtrip: a loop through a codec (or the library) and back. Each input names its `op`; an unknown op throws, so the vector fails.
// WP-12 codec ops: package, decode, bpmn, bpmnRead, bpmngraph, importAny (../roundtrip-codec.js; conformance/loops/README.md).
// WP-11 adds op "library" here; when both are merged this file dispatches to both tables.
import { CODEC_OPS } from '../roundtrip-codec.js';

export async function run(input) {
  const op = CODEC_OPS[input.op];
  if (!op) throw new Error(`roundtrip: unknown op '${input.op}'`);
  return op(input);
}

// input { definition }  ->  { valid, findings: [{ code, severity, objectId }] }  (deduplicated, sorted by
// code|severity|objectId in UTF-16 order; message and the rest of a finding are not compared)
import { validateDefinition } from '../../../index.js';

const key = (f) => `${f.code}|${f.severity}|${f.objectId ?? ''}`;

export async function run({ definition }) {
  const r = validateDefinition(definition);
  const seen = new Map();
  for (const f of r.findings) {
    const k = { code: f.code, severity: f.severity, objectId: f.objectId ?? null };
    seen.set(JSON.stringify(k), k);
  }
  const findings = [...seen.values()].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return { valid: r.valid, findings };
}

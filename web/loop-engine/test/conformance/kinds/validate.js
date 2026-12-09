// input { definition }  ->  { valid, findings: [{ code, severity, objectId }] }  (deduplicated, sorted; message
// and the rest of a finding are not compared)
import { validateDefinition } from '../../../index.js';

export async function run({ definition }) {
  const r = validateDefinition(definition);
  const seen = new Map();
  for (const f of r.findings) {
    const k = { code: f.code, severity: f.severity, objectId: f.objectId ?? null };
    seen.set(JSON.stringify(k), k);
  }
  const findings = [...seen.values()].sort((a, b) => (a.code + a.objectId).localeCompare(b.code + b.objectId));
  return { valid: r.valid, findings };
}

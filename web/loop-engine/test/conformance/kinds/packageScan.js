// Two input shapes (both run package-scan.js):
//   { package: { manifest, files } } | { definition }
//       ->  { findings: [{ code, severity, nonDismissible }] }  deduplicated, sorted by code
//   { mode: 'package' | 'definition', document | text, limits? }   (WP-05: the exact scanner output)
//       ->  { ok, findings: [{ code, severity, path, nonDismissible, class }] }  in scanner order
import { scanDefinition, scanPackage } from '../../../package-scan.js';

export async function run(input) {
  if ('mode' in input || 'document' in input || 'text' in input) {
    const opts = input.limits ? { limits: input.limits } : {};
    const subject = 'text' in input ? input.text : input.document;
    const r = input.mode === 'definition' ? scanDefinition(subject, opts) : scanPackage(subject, opts);
    return { ok: r.ok, findings: r.findings.map(({ code, severity, path, nonDismissible, class: cls }) => ({ code, severity, path, nonDismissible, class: cls })) };
  }
  const raw = input.package ? scanPackage(input.package) : scanDefinition(input.definition);
  const list = Array.isArray(raw) ? raw : raw.findings || [];
  const seen = new Map();
  for (const f of list) {
    const k = { code: f.code, severity: f.severity, nonDismissible: !!f.nonDismissible };
    seen.set(JSON.stringify(k), k);
  }
  return { findings: [...seen.values()].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)) };
}

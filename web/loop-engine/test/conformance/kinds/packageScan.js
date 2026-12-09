// input { package: { manifest, files } }  ->  scanPackage(package)
//       { definition }                     ->  scanDefinition(definition)
// actual { findings: [{ code, severity, nonDismissible }] } (deduplicated, sorted). package-scan.js arrives with WP-05.
export async function run(input) {
  let mod;
  try { mod = await import('../../../package-scan.js'); }
  catch (e) { return { error: { code: 'NOT_IMPLEMENTED', name: 'package-scan.js is missing' } }; }
  const raw = input.package ? await mod.scanPackage(input.package) : await mod.scanDefinition(input.definition);
  const list = Array.isArray(raw) ? raw : raw.findings || [];
  const seen = new Map();
  for (const f of list) {
    const k = { code: f.code, severity: f.severity, nonDismissible: !!f.nonDismissible };
    seen.set(JSON.stringify(k), k);
  }
  return { findings: [...seen.values()].sort((a, b) => a.code.localeCompare(b.code)) };
}

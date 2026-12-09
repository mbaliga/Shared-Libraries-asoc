// compat (WP-07): a definition, an app profile and optionally a package manifest -> the compatibility outcome per axis.
// input { definition, profile, manifest?, options?: { now?, packageDigest?, files? } }
//   profile goes through profileFromServers (so an absent engineVersion is ENGINE_VERSION; `servers` may add capabilities).
// ->  { outcome, runnable, perNode, axes: {AXIS: outcome}, axisRemediation: {AXIS: §11 type | null}, evaluated: {AXIS: bool},
//       codes: [registry code, sorted, unique], findings: [{code, registryCode, axis, severity, node, remediationType}],
//       report: { schemaValid, schemaErrorPaths, phoneAuthoritative, preview, overallOutcome, packageDigestBasis, profileDefaults,
//                 cacheKey: {engineVersion, deviceOsProfile, distributionFlavor}, loopId, semanticVersion } }
//   or { error: { name, message } } when the engine refuses the input (a malformed profile engine version, a re-identifying
//   deviceOsProfile).
// schemaValid: the report validates against loop-compatibility-report.schema.json (a preview never does: phoneAuthoritative).
import { compatibilityReport, profileFromServers } from '../../../compat.js';
import { loopCompatibilityReportSchema } from '../../../schemas.js';
import { validate } from '../../../jsonschema.js';

export async function run({ definition, profile, manifest, options = {} }) {
  let r;
  try { r = await compatibilityReport(definition, profileFromServers(profile), { ...options, manifest }); }
  catch (e) { return { error: { name: e.name, message: e.message } }; }
  const by = (f) => Object.fromEntries(r.axisOutcomes.map((a) => [a.axis, f(a)]));
  const errs = validate(loopCompatibilityReportSchema, r);
  return {
    outcome: r.outcome, runnable: r.runnable, perNode: r.perNode,
    axes: by((a) => a.outcome), axisRemediation: by((a) => a.remediationType), evaluated: by((a) => a.evaluated),
    codes: [...new Set(r.findings.map((f) => f.registryCode))].sort(),
    findings: r.findings.map((f) => ({ code: f.code, registryCode: f.registryCode, axis: f.axis, severity: f.severity, node: f.node, remediationType: f.remediationType })),
    report: {
      schemaValid: errs.length === 0, schemaErrorPaths: [...new Set(errs.map((e) => e.path))].sort(), phoneAuthoritative: r.phoneAuthoritative, preview: r.preview === true,
      overallOutcome: r.overallOutcome, packageDigestBasis: r.packageDigestBasis, profileDefaults: r.profileDefaults,
      cacheKey: { engineVersion: r.cacheKey.engineVersion, deviceOsProfile: r.cacheKey.deviceOsProfile, distributionFlavor: r.cacheKey.distributionFlavor },
      loopId: r.loopId, semanticVersion: r.semanticVersion,
    },
  };
}

/* loop-engine — dependency-free ES-module port of Fonebrew's loop engine (domain/loop). See README.md. */
export * from './states.js';
export * from './params.js';
export { parse as parseCondition, check as checkCondition, evalCondition, makeScope, CondError } from './conditions.js';
export { validate as validateJsonSchema } from './jsonschema.js';
export { canonicalize, semanticDigest, sha256Hex } from './digest.js';
export { stripExcluded, canonicalizationIssues, parseCanonicalJson, canonicalizeJson, packageContentDigest, normalizePackagePath, classifyPackagePath, CanonicalizationError, CANONICALIZATION_VERSION, SEMANTIC_DIGEST_VERSION, EXCLUDED_KEYS } from './digest.js';
export { validateDefinition, findingsByObject, verifierMatches, RULESET_VERSION } from './validate.js';
export { conditionGatewayPolicy, RecordingGatewayPolicy, ReplayGatewayPolicy, ReplayDivergenceError, GatewayEvaluationError, orderedOutcomes } from './gateway.js';
export { RunLedger, PricingBook, moneyMinor, toLedgerEntries, toTreeNodes, ON_DEVICE_PRICING, CONSERVATIVE_DEFAULT_PRICING, TAG } from './ledger.js';
export { GraphRunner, PolicyBoundaryError, SideEffectsPossibleError, TargetStateUnknownError, TimeoutError, effectiveLimits, resolveExecutorKey } from './graph-runner.js';
export { LoopRunDriver, IllegalTransitionError, evaluateVerification } from './run-driver.js';
export { replayRun, compareRuns } from './replay.js';
export { loopConfigToDefinition, definitionToLoopConfig, expert } from './loop-config.js';
export { loopDefinitionSchema, loopRunSchema, validationRules } from './schemas.js';
export * from './designer.js';
export * from './library.js';
export * from './compat.js';
export { ENGINE_VERSION } from './version.js';
export { scanDefinition, scanPackage, scanText, pathIssues, forbiddenExtension, invisibleClasses, packageShape, LEGACY_PACKAGE_FORMAT, SCAN_PATTERNS, SCAN_PATTERNS_VERSION, DEFAULT_SCAN_LIMITS } from './package-scan.js';
export { NotDispatchedError, BudgetExhaustedError, EXTERNAL_SIDE_EFFECTS, YIELD_EVERY_HOPS, failureClassOf } from './graph-runner.js'; // WP-04
export { stopCategory } from './run-driver.js'; // WP-04
export { MAX_GRACE_SECONDS } from './validate.js'; // wave-1 integration
export { deriveSideEffectState } from './run-driver.js'; // wave-1 integration
export { loopCompatibilityReportSchema } from './schemas.js'; // WP-07 (compat.js exports come through `export * from './compat.js'`)
export { semanticDigestSync, definitionPackageDigest, releaseIdentity, integrityOfText, forkLineage, forkLineageIssues, installationIssues, lineageFindings, resolveLicenseRef, compareVersions, bumpVersion, LINEAGE_SCHEMA_VERSION, INSTALLATION_SCHEMA_VERSION, ACTOR_CLASSES } from './lineage.js'; // WP-11
export { createRegistryClient, REGISTRY_DISABLED } from './registry.js'; // WP-11 (owner decision D9: host-injected, off by default)
export { sha256HexSync } from './sha256.js'; // WP-11
export { loopForkLineageSchema, loopInstallationSchema } from './schemas.js'; // WP-11 (library.js exports come through `export * from './library.js'`)

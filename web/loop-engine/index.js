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
export { money, isMoney, toMinor, toMajor, currencyExponent, budgetCostOf, moneyBudgetIssue, UsageMeter, MoneyError, ISO4217_EXPONENTS, BUDGET_DIMENSIONS as BUDGET_STOP_DIMENSIONS, STOP_REASON_ALIASES, UNKNOWN_COST_STOP_REASON, parseStopReason, stopReasonFor, normalizeTier } from './budget.js'; // WP-13
export { priceStep, resolveCost, pricingKeys } from './pricing.js'; // WP-13
export { measuredTotalMinor, readTag, TAG_READ_ALIASES } from './ledger.js'; // WP-13
export { mergeUsage } from './graph-runner.js'; // WP-13
export { ReplayedAttemptError, errorRecord } from './graph-runner.js'; // WP-16 (runtime-12 replay)
export { PROGRESS_VERSION, ROOT_AGENT as PROGRESS_ROOT_AGENT, agentIdFor, BPMN_NODE_KINDS, CATEGORY_BPMN_KIND, KOTLIN_EVENTS as PROGRESS_KOTLIN_EVENTS, JS_EVENTS as PROGRESS_JS_EVENTS, PROGRESS_EVENTS, EMIT_TO_PROGRESS, progressEvent, encodeProgress, encodeAllProgress, decodeProgress, decodeAllProgress, createProgressMapper, progressFromLedger, observeProgress } from './progress.js'; // WP-16
export { RUN_RECORD_FORMAT, RUN_RECORDS_EXPORT_FORMAT, RUN_REPORT_FORMAT, AGGREGATE_DIMENSIONS, stableJson, paramsHash, retryCount, buildRunRecord, migrateLegacyRuns, createMemoryRunStore, createStorageRunStore, localStorageAdapter, percentile, aggregateRuns, buildRunReport, csvCell, toCsv, RUN_CSV_COLUMNS, exportRunsJson, exportRunsCsv, exportAggregateCsv } from './runs.js'; // WP-16
export { SUMMARY_SCHEMA_VERSION, RATIO_VERSION, BUCKETING_VERSION, SummaryError, SUMMARY_DETAIL, definitionPackageDigest, summarizeRun, summarize, checkSummary, bucketSummary, bucketDuration, bucketRetries, bucketNodeCount, bucketTokens, bucketCostUsd } from './summary.js'; // WP-16
export { loopRunSummarySchema, capabilityIdsRegistry } from './schemas.js'; // WP-16

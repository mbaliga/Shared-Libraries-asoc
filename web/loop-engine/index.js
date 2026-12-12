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
export { CONDITION_LANGUAGE, CONDITION_LANGUAGES, INPUT_CAP as CONDITION_INPUT_CAP, MAX_TEXT as CONDITION_MAX_TEXT, RESERVED_ROOTS as CONDITION_RESERVED_ROOTS, isSupportedLanguage as isSupportedConditionLanguage, describe as describeCondition, parseClosedSet } from './conditions.js'; // WP-03
export { SUPPORTED_GATEWAY_TYPES, gatewayTypeOf } from './gateway.js'; // WP-03
export { loopCompatibilityReportSchema } from './schemas.js'; // WP-07 (compat.js exports come through `export * from './compat.js'`)
export { money, isMoney, toMinor, toMajor, currencyExponent, budgetCostOf, moneyBudgetIssue, UsageMeter, MoneyError, ISO4217_EXPONENTS, BUDGET_DIMENSIONS as BUDGET_STOP_DIMENSIONS, STOP_REASON_ALIASES, UNKNOWN_COST_STOP_REASON, parseStopReason, stopReasonFor, normalizeTier } from './budget.js'; // WP-13
export { priceStep, resolveCost, pricingKeys } from './pricing.js'; // WP-13
export { measuredTotalMinor, readTag, TAG_READ_ALIASES } from './ledger.js'; // WP-13
export { mergeUsage } from './graph-runner.js'; // WP-13
export { MAX_SUBLOOP_DEPTH, SubloopError, SubloopFailedError, subloopRefOf, childTerminalState, mapChildState } from './subloop.js'; // WP-14
export { FORK_GATEWAY_TYPES, isForkGateway, chooseAllOutcomes, chooseAllWith, branchKey, compareBranchKeys } from './gateway.js'; // WP-14
export { DEFAULT_MAX_PARALLEL } from './graph-runner.js'; // WP-14
export { encodePackage, decodePackage, PackageError, PACKAGE_FORMAT, PACKAGE_FORMAT_VERSION, PACKAGE_FILE_EXTENSION, PACKAGE_MEDIA_TYPE, MANIFEST_SCHEMA_VERSION } from './package.js'; // WP-12
export { toBpmn, fromBpmn, BpmnError, LOOP_V2_NS, FONEBREW_BPMN_NS, LEGACY_AARSO_BPMN_NS } from './bpmn.js'; // WP-12
export { mapBpmnGraph, isBpmnGraph, LEGACY_DEFAULT_BUDGETS } from './bpmngraph.js'; // WP-12
export { parseXml, writeXml, XmlError } from './xml.js'; // WP-12 (library.js importAny and exportPackage come through `export * from './library.js'`)
export { semanticDigestSync, definitionPackageDigest, releaseIdentity, integrityOfText, forkLineage, forkLineageIssues, installationIssues, lineageFindings, resolveLicenseRef, compareVersions, bumpVersion, LINEAGE_SCHEMA_VERSION, INSTALLATION_SCHEMA_VERSION, ACTOR_CLASSES } from './lineage.js'; // WP-11
export { createRegistryClient, REGISTRY_DISABLED } from './registry.js'; // WP-11 (owner decision D9: host-injected, off by default)
export { sha256HexSync } from './sha256.js'; // WP-11
export { loopForkLineageSchema, loopInstallationSchema } from './schemas.js'; // WP-11 (library.js exports come through `export * from './library.js'`)
export { replayWhatIf } from './replay.js'; // WP-15
export { runExperiment, SharedBudgetPool, experimentSchedule, mulberry32, wilsonInterval, meanInterval, percentile as experimentPercentile, rankArms, compareArms, stepEstimate, validateExperimentRecord, EXPERIMENT_FORMAT, EXPERIMENT_SCHEMA_VERSION } from './experiment.js'; // WP-15 (experiment.js percentile takes p in 0..100; index `percentile` is runs.js's, q in 0..1)
export { experimentSchema } from './experiment-schema.js'; // WP-15
export { ReplayedAttemptError, errorRecord } from './graph-runner.js'; // WP-16 (runtime-12 replay)
export { PROGRESS_VERSION, ROOT_AGENT as PROGRESS_ROOT_AGENT, agentIdFor, BPMN_NODE_KINDS, CATEGORY_BPMN_KIND, KOTLIN_EVENTS as PROGRESS_KOTLIN_EVENTS, JS_EVENTS as PROGRESS_JS_EVENTS, PROGRESS_EVENTS, EMIT_TO_PROGRESS, progressEvent, encodeProgress, encodeAllProgress, decodeProgress, decodeAllProgress, createProgressMapper, progressFromLedger, observeProgress } from './progress.js'; // WP-16
export { RUN_RECORD_FORMAT, RUN_RECORDS_EXPORT_FORMAT, RUN_REPORT_FORMAT, AGGREGATE_DIMENSIONS, stableJson, paramsHash, retryCount, buildRunRecord, migrateLegacyRuns, createMemoryRunStore, createStorageRunStore, localStorageAdapter, percentile, aggregateRuns, buildRunReport, csvCell, toCsv, RUN_CSV_COLUMNS, exportRunsJson, exportRunsCsv, exportAggregateCsv } from './runs.js'; // WP-16
export { SUMMARY_SCHEMA_VERSION, RATIO_VERSION, BUCKETING_VERSION, SummaryError, SUMMARY_DETAIL, summarizeRun, summarize, checkSummary, bucketSummary, bucketDuration, bucketRetries, bucketNodeCount, bucketTokens, bucketCostUsd, bucketCostMinor } from './summary.js'; // WP-16 (definitionPackageDigest comes from lineage.js: same digest, synchronous)
export { loopRunSummarySchema, capabilityIdsRegistry } from './schemas.js'; // WP-16
export { planRun as planToolRun, uncovered as uncoveredEgress, accepting as acceptToolPlan, preflightEgress, callTimeGaps as egressCallTimeGaps, egressNotice, toolIdOf, toolArgs, rawToolArgs, findTool, isToolNode, EGRESS_NOT_CONFIRMED, UNSUPPORTED_TOOL } from './egress.js'; // WP-17b
export { SCHEMA_CODES, STAGE_PRESENTER_CODES, DESIGNER_CODES, LIBRARY_CODES, RUNTIME_CODES, V1_1_CODES, registryCodeOf } from './codes.js'; // w2fix-b: owner decision D4, the proposed v1.1 registry codes
export { simulateWhatIf, whatIfAnswer, WhatIfUnanswerableError, isTimelineRecording, RECORDING_VERSION } from './replay.js'; // wave-2 fix 4: timeline replay
export { VirtualClock, HALTED as CLOCK_HALTED, PRIO_EXEC, PRIO_ENGINE } from './clock.js'; // wave-2 fix 4
export { TurnGate } from './clock.js'; // wave-2 fix 5: engine turns and the run's event sequence

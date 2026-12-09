/* compat.js: can THIS app run THIS loop? A loop is one format everywhere, but an app only has some of the things a loop may use: the steps
   (typed slots) it can run, the capabilities it provides, the node categories it supports, the engine it ships, and a model bound or not.
   `evaluateCompatibility` compares a LoopDefinition v2 (and, when given, its package manifest) with an app's PROFILE and answers with the
   outcome levels of LOOP_COMPATIBILITY_CONTRACT §3, per node and per axis (§2), so a person sees what would not work and why instead of
   finding out mid-run. `compatibilityReport` wraps that result in the loop-compatibility-report.schema.json shape (reportId,
   packageDigest, axisOutcomes, cacheKey, evaluatedAtUtc).

   Axes evaluated here: SCHEMA (shape only: the importer validates rules separately), ENGINE, NODE_TYPE, CAPABILITY, MODEL_CLASS (binding
   presence only) and, when the profile names its distribution flavor, PLATFORM_DISTRIBUTION (§9). EXECUTION_TARGET, DEVICE, RESOURCE and
   POLICY are not evaluated (the profile has no inventory for them yet): the report must still carry all ten axes, so those say COMPATIBLE
   with `evaluated: false` and a reason that says so, and `axes` lists what was really checked, so nothing reads as more than it is.

   Engine (finding parity-14, plan WP-07). The loop's engine range comes from the definition (`minEngineVersion`, inclusive;
   `maxEngineVersion`, inclusive, null = no upper bound) and from the package manifest (`compatibilityDeclaration.engineVersionRange`, or a
   top-level `engineVersionRange`), and every declared range must hold. An engine outside a range is BLOCKED (remediation UPDATE_ENGINE when
   the engine is too old, CHOOSE_ALTERNATE_RELEASE when it is too new), as on the phone; a range this engine cannot parse is UNSUPPORTED
   (CONTACT_PUBLISHER). Range grammar (fb-engine-range-1): one or more comparators separated by whitespace, each an optional operator
   `>=`, `>`, `<=`, `<` or `=` followed directly by MAJOR.MINOR.PATCH (digits only); all must hold. Nothing else (`^`, `~`, `x`, `||`, hyphen
   ranges, pre-release tags) is accepted, so the Kotlin `>=A.B.C <D.E.F` reader is a subset of this one.

   Codes (owner decision D4: the invented LOOP-COMPAT-* names are ratified into a proposed loop-validation-rules v1.1). The report schema
   requires codes shaped LOOP-<NS>-<3 digits>, so each name is paired with a numbered code (COMPAT_CODES, mirrored in
   contracts/loops/loop-validation-rules.v1.1-compat.proposed.json). Flat `findings` keep the name in `code` (what apps already read) and
   carry `registryCode` and `axis`; `axisOutcomes[].findings[].code` is the numbered code, with the name in `alias`.

   Remediation. Flat findings keep the app-facing `remediationType` (UPDATE_APP, USE_OTHER_APP, CONNECT_PROVIDER, BIND_SLOT,
   REBUILD_PACKAGE, SELECT_REMOTE_TARGET); each axis outcome carries the closed §11 enum (`remediationType` there), required whenever the
   axis is not COMPATIBLE.

   Phone-authoritative (§6, FB-RAT-CMP-005). Only the installing phone's report is authoritative, and the schema pins
   `phoneAuthoritative: true`. A profile says `authoritative: true` only when the host is that phone; otherwise (a browser, Forge, a
   marketplace preview) the report says `phoneAuthoritative: false, preview: true`, which deliberately does not validate against the
   schema, so it cannot be cached or stored as an authoritative report.

   MCP. Loops never name MCP servers: they ask for capability IDs (registry: fb.*; an app may add its own under fb.<app>., e.g. fb.forge.ops_apply). An app's
   profile says which capabilities it provides; `profileFromServers` derives that from the MCP servers (or any tool providers) the person has
   connected, using the capability IDs each server DECLARES it provides, so a connected server enables exactly what it declares and nothing is
   guessed from tool names. Connect a server, rebuild the profile, evaluate again. The engine makes no network call here or anywhere.

   Profile: { app, engineVersion (default ENGINE_VERSION), categories: [category], slots: [slotId], capabilities: [id],
              models: { <bindingSlotId>: bool } | bool, loopSchemas: [2], authoritative?: bool, distributionFlavor?: 'full' | 'play',
              deviceOsProfile?: string, policy?: object, policyDigest?: IntegrityRef } */
import { ENGINE_VERSION } from './version.js';
import { canonicalize, sha256Hex, packageContentDigest } from './digest.js';

export const OUTCOMES = ['COMPATIBLE', 'COMPATIBLE_WITH_BINDINGS', 'DEGRADED', 'BLOCKED', 'UNSUPPORTED'];
/** LOOP_COMPATIBILITY_CONTRACT §2's ten axes, in the contract's order. */
export const COMPAT_AXES = ['SCHEMA', 'ENGINE', 'NODE_TYPE', 'CAPABILITY', 'MODEL_CLASS', 'EXECUTION_TARGET', 'PLATFORM_DISTRIBUTION', 'DEVICE', 'RESOURCE', 'POLICY'];
export const AXES_COVERED = ['schema', 'engine', 'node-type', 'capability', 'model-class (binding presence only)', 'platform-distribution (flavor only, when the profile names it)'];
/** §11's closed remediation enum (the axis-level `remediationType`). */
export const REMEDIATION_TYPES = ['BIND_RESOURCE', 'INSTALL_TRUSTED_CAPABILITY', 'CHOOSE_ALTERNATE_RELEASE', 'ENABLE_PERMISSION', 'SELECT_REMOTE_TARGET', 'LOWER_AUTHORITY', 'UPDATE_ENGINE', 'RUN_MIGRATION', 'CONTACT_PUBLISHER', 'ABANDON_IMPORT'];
/** D4: the ratified LOOP-COMPAT names and the numbered codes they take in the proposed loop-validation-rules v1.1. */
export const COMPAT_CODES = Object.freeze({
  'LOOP-COMPAT-SCHEMA': 'LOOP-COMPAT-003',
  'LOOP-COMPAT-ENGINE': 'LOOP-COMPAT-004',
  'LOOP-COMPAT-NODE': 'LOOP-COMPAT-005',
  'LOOP-COMPAT-CAPABILITY': 'LOOP-COMPAT-006',
  'LOOP-COMPAT-BINDING': 'LOOP-COMPAT-007',
  'LOOP-COMPAT-DISTRIBUTION': 'LOOP-COMPAT-008',
});
export const ENGINE_RANGE_GRAMMAR = 'fb-engine-range-1';
export const COMPAT_REPORT_SCHEMA_VERSION = '1.0.0';

const RANK = { COMPATIBLE: 0, COMPATIBLE_WITH_BINDINGS: 1, DEGRADED: 2, BLOCKED: 3, UNSUPPORTED: 4 };
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const parseVersion = (s) => { const m = typeof s === 'string' && VERSION_RE.exec(s.trim()); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
const cmpV = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; };
const holds = (v, { op, version: w }) => { const c = cmpV(v, w); return op === '>=' ? c >= 0 : op === '>' ? c > 0 : op === '<=' ? c <= 0 : op === '<' ? c < 0 : c === 0; };

/** fb-engine-range-1 (see the header): [{ op, version: [M, m, p] }] or null when `text` is not in the grammar. */
export function parseEngineRange(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const out = [], re = /\s*(>=|<=|>|<|=)?(\d+)\.(\d+)\.(\d+)(?=\s|$|[<>=])/y, s = text.trim();
  let at = 0;
  while (at < s.length) {
    re.lastIndex = at; const m = re.exec(s); if (!m) return null;
    out.push({ op: m[1] || '=', version: [Number(m[2]), Number(m[3]), Number(m[4])] }); at = re.lastIndex;
  }
  return out.length ? out : null;
}
/** Whether `version` (MAJOR.MINOR.PATCH) satisfies every comparator of a parsed range. */
export function satisfiesEngineRange(version, comparators) {
  const v = parseVersion(version); if (!v) throw new TypeError(`not a MAJOR.MINOR.PATCH version: ${version}`);
  return comparators.every((c) => holds(v, c));
}

/** The profile's capabilities from connected providers: servers = [{ id, name?, provides: [capabilityId], tools?: [string] }]. */
export function profileFromServers({ app, engineVersion = ENGINE_VERSION, categories, slots, capabilities = [], models = false, servers = [], loopSchemas = [2], authoritative = false, distributionFlavor, deviceOsProfile, policy, policyDigest }) {
  const provided = new Set(capabilities); const byCap = {};
  for (const s of servers) for (const c of s.provides || []) { provided.add(c); (byCap[c] = byCap[c] || []).push(s.id); }
  const p = { app, engineVersion, categories: [...categories], slots: [...slots], capabilities: [...provided].sort(), models, loopSchemas, providers: byCap, authoritative: authoritative === true };
  if (distributionFlavor !== undefined) p.distributionFlavor = distributionFlavor;
  if (deviceOsProfile !== undefined) p.deviceOsProfile = deviceOsProfile;
  if (policy !== undefined) p.policy = policy;
  if (policyDigest !== undefined) p.policyDigest = policyDigest;
  return p;
}

// One finding: the flat, app-facing view plus what the axis view needs (axis, level, §11 remediation).
const finding = (alias, severity, node, requirement, observed, remediation, extra) => ({ code: alias, registryCode: COMPAT_CODES[alias], severity, node, requirement, observed, remediation, ...extra });

/** The engine ranges a definition and a manifest declare: [{ source, text, comparators | null }]. */
function declaredEngineRanges(def, manifest) {
  const out = [];
  const bound = (source, value, op) => { const v = parseVersion(value); out.push({ source, text: String(value), comparators: v ? [{ op, version: v }] : null }); };
  if (def.minEngineVersion != null) bound('definition.minEngineVersion', def.minEngineVersion, '>=');
  if (def.maxEngineVersion != null) bound('definition.maxEngineVersion', def.maxEngineVersion, '<=');
  if (manifest && typeof manifest === 'object') {
    const cd = manifest.compatibilityDeclaration;
    if (cd && typeof cd === 'object' && cd.engineVersionRange !== undefined) out.push({ source: 'manifest.compatibilityDeclaration.engineVersionRange', text: String(cd.engineVersionRange), comparators: parseEngineRange(cd.engineVersionRange) });
    if (manifest.engineVersionRange !== undefined) out.push({ source: 'manifest.engineVersionRange', text: String(manifest.engineVersionRange), comparators: parseEngineRange(manifest.engineVersionRange) });
  }
  return out;
}

const PASS_REASON = {
  SCHEMA: () => 'the document is a LoopDefinition v2 (nodes and edges present); rule validation is a separate import step',
  NODE_TYPE: (p) => `every node category and typed step is one ${p.app || 'this app'} can run`,
  CAPABILITY: (p) => `every requested capability is provided by ${p.app || 'this app'} or a connected provider`,
  MODEL_CLASS: () => 'every required model binding slot has a model (presence only; model capability tags are not evaluated)',
};
const NOT_EVALUATED = {
  EXECUTION_TARGET: 'not evaluated: the profile has no execution-target inventory (the definition\'s own target constraints are checked by validateDefinition, LOOP-COMPAT-001)',
  PLATFORM_DISTRIBUTION: 'not evaluated: the profile does not name its distribution flavor',
  DEVICE: 'not evaluated: the profile has no device inventory',
  RESOURCE: 'not evaluated: the profile has no resource limits',
  POLICY: 'not evaluated: the profile has no policy or grant state; authority is reviewed at activation',
};

/**
 * { outcome, overallOutcome, axisOutcomes, findings, perNode: { nodeId: 'ok' | 'missing' | 'degraded' }, runnable, axes, engineVersion,
 * phoneAuthoritative } for a definition (and optionally its package manifest: `opts.manifest`) against a profile. Synchronous;
 * `compatibilityReport` adds the digests and identity of the schema report.
 * Optional nodes: `node.config.optional === true` means the loop is still meaningful without that node (and it has at most one way out: a
 * step that decides where the loop goes is never optional); a missing optional node makes the
 * outcome DEGRADED (see `withoutUnavailable` for the loop that would run) instead of BLOCKED or UNSUPPORTED.
 */
export function evaluateCompatibility(def, profile, opts = {}) {
  const engineVersion = profile.engineVersion === undefined ? ENGINE_VERSION : profile.engineVersion;
  const ev = parseVersion(engineVersion);
  if (!ev) throw new TypeError(`profile.engineVersion must be MAJOR.MINOR.PATCH, got ${JSON.stringify(engineVersion)}`);
  const findings = [], perNode = {};
  const has = (arr, v) => (arr || []).includes(v);
  const add = (f) => { findings.push(f); return f; };
  // axis 1: schema
  const schemaOk = !!def && typeof def === 'object' && Array.isArray(def.nodes) && Array.isArray(def.edges);
  if (!schemaOk) {
    add(finding('LOOP-COMPAT-SCHEMA', 'ERROR', null, 'a LoopDefinition v2', 'not a loop definition', 'ask for a loop file exported from an app', { remediationType: 'REBUILD_PACKAGE', axis: 'SCHEMA', level: 'UNSUPPORTED', axisRemediation: 'ABANDON_IMPORT' }));
    return assemble(findings, perNode, profile, { engineVersion, schemaOk, ranges: [] });
  }
  // axis 2: engine (every declared range must hold)
  const ranges = declaredEngineRanges(def, opts.manifest);
  for (const r of ranges) {
    if (!r.comparators) { add(finding('LOOP-COMPAT-ENGINE', 'ERROR', null, `an engine range this engine can read (${r.source} = "${r.text}")`, `"${r.text}" is not a MAJOR.MINOR.PATCH version or ${ENGINE_RANGE_GRAMMAR} range`, 'ask the author to declare the engine range as e.g. ">=1.0.0 <2.0.0"', { remediationType: 'REBUILD_PACKAGE', axis: 'ENGINE', level: 'UNSUPPORTED', axisRemediation: 'CONTACT_PUBLISHER', source: r.source })); continue; }
    const failing = r.comparators.filter((c) => !holds(ev, c));
    if (!failing.length) continue;
    // too old when a failing comparator needs a higher version (>=, >, or = above this engine); otherwise too new
    const tooOld = failing.some((c) => c.op === '>=' || c.op === '>' || (c.op === '=' && cmpV(ev, c.version) < 0));
    const need = r.source === 'definition.minEngineVersion' ? `engine ${r.text} or newer` : r.source === 'definition.maxEngineVersion' ? `engine up to ${r.text}` : `engine in ${r.text}`;
    add(tooOld
      ? finding('LOOP-COMPAT-ENGINE', 'ERROR', null, need, `this app has engine ${engineVersion}`, 'update the app', { remediationType: 'UPDATE_APP', axis: 'ENGINE', level: 'BLOCKED', axisRemediation: 'UPDATE_ENGINE', source: r.source })
      : finding('LOOP-COMPAT-ENGINE', 'ERROR', null, need, `this app has engine ${engineVersion}`, 'ask the author for a version built for this engine', { remediationType: 'REBUILD_PACKAGE', axis: 'ENGINE', level: 'BLOCKED', axisRemediation: 'CHOOSE_ALTERNATE_RELEASE', source: r.source }));
  }
  for (const n of def.nodes) {
    perNode[n.nodeId] = 'ok'; const fanOut = def.edges.filter((e) => e.fromNodeId === n.nodeId).length > 1; /* a step that decides where the loop goes cannot be left out */ const optional = !!(n.config && n.config.optional) && !fanOut, name = (n.config && n.config.name) || n.nodeId, slot = n.implementation && n.implementation.slotId;
    let missing = null;
    // axis 3: node type (category, then the typed slot the app has an executor for)
    if (!has(profile.categories, n.category)) missing = finding('LOOP-COMPAT-NODE', 'ERROR', n.nodeId, `node category ${n.category}`, `${profile.app} has no ${n.category} nodes`, 'use this loop in an app that has them', { remediationType: 'USE_OTHER_APP', unrecoverable: true, axis: 'NODE_TYPE', level: 'UNSUPPORTED', axisRemediation: 'ABANDON_IMPORT' });
    else if (n.implementation && n.implementation.kind === 'TYPED_SLOT' && !has(profile.slots, slot)) missing = finding('LOOP-COMPAT-NODE', 'ERROR', n.nodeId, `the step "${slot}" (${name})`, `${profile.app} cannot run that step`, 'the loop was made for another app; use it there', { remediationType: 'USE_OTHER_APP', unrecoverable: true, axis: 'NODE_TYPE', level: 'UNSUPPORTED', axisRemediation: 'ABANDON_IMPORT' });
    // axis 4: capabilities
    const lacking = (n.requestedCapabilities || []).filter((c) => !has(profile.capabilities, c));
    if (!missing && lacking.length) missing = finding('LOOP-COMPAT-CAPABILITY', 'ERROR', n.nodeId, `capabilities ${lacking.join(', ')} (${name})`, `${profile.app} does not provide ${lacking.length === 1 ? 'it' : 'them'}`, `connect a server or provider that provides ${lacking.join(', ')}`, { remediationType: 'CONNECT_PROVIDER', capabilities: lacking, axis: 'CAPABILITY', level: 'BLOCKED', axisRemediation: 'INSTALL_TRUSTED_CAPABILITY' });
    if (missing) {
      if (optional) { perNode[n.nodeId] = 'degraded'; add({ ...missing, severity: 'WARNING', degraded: true, level: 'DEGRADED', axisRemediation: missing.axis === 'NODE_TYPE' ? 'CHOOSE_ALTERNATE_RELEASE' : missing.axisRemediation, remediation: `${name} is optional: the loop runs without it. ${missing.remediation}` }); }
      else { perNode[n.nodeId] = 'missing'; add(missing); }
    }
  }
  for (const c of def.requiredCapabilities || []) if (!has(profile.capabilities, c)) add(finding('LOOP-COMPAT-CAPABILITY', 'ERROR', null, `capability ${c}`, `${profile.app} does not provide it`, `connect a server or provider that provides ${c}`, { remediationType: 'CONNECT_PROVIDER', capabilities: [c], axis: 'CAPABILITY', level: 'BLOCKED', axisRemediation: 'INSTALL_TRUSTED_CAPABILITY' }));
  // axis 5 (presence only): a required MODEL binding slot with no model bound
  for (const b of def.bindingSlots || []) if (b.kind === 'MODEL' && b.required) {
    const bound = profile.models === true || (profile.models && profile.models[b.slotId]);
    if (!bound) add(finding('LOOP-COMPAT-BINDING', 'WARNING', null, `a model for "${b.slotId}"`, 'none is set up', 'pick a model in Settings (a key, a local server or the device model)', { remediationType: 'BIND_SLOT', slotId: b.slotId, axis: 'MODEL_CLASS', level: 'COMPATIBLE_WITH_BINDINGS', axisRemediation: 'BIND_RESOURCE' }));
  }
  // axis 7 (flavor only, §9): the definition's allowed distribution flavors against the profile's, when the profile names one
  const allowed = def.distributionConstraints && Array.isArray(def.distributionConstraints.allowedDistFlavors) ? def.distributionConstraints.allowedDistFlavors : null;
  if (profile.distributionFlavor !== undefined && allowed && !allowed.includes(profile.distributionFlavor)) add(finding('LOOP-COMPAT-DISTRIBUTION', 'ERROR', null, `a ${allowed.join(' or ')} build`, `this app is the ${profile.distributionFlavor} build`, 'run the steps that need it on an explicit remote target, or use a build that allows it', { remediationType: 'SELECT_REMOTE_TARGET', axis: 'PLATFORM_DISTRIBUTION', level: 'BLOCKED', axisRemediation: 'SELECT_REMOTE_TARGET' }));
  return assemble(findings, perNode, profile, { engineVersion, schemaOk, ranges });
}

function assemble(findings, perNode, profile, { engineVersion, schemaOk, ranges }) {
  const axisOutcomes = COMPAT_AXES.map((axis) => {
    const fs = findings.filter((f) => f.axis === axis);
    if (!schemaOk && axis !== 'SCHEMA') return { axis, outcome: 'COMPATIBLE', reason: 'not evaluated: the document is not a loop definition (see the SCHEMA axis)', remediationType: null, findings: [], evaluated: false };
    const evaluated = axis === 'PLATFORM_DISTRIBUTION' ? profile.distributionFlavor !== undefined : !NOT_EVALUATED[axis];
    if (!fs.length) {
      let reason;
      if (axis === 'ENGINE') reason = ranges.length ? `engine ${engineVersion} is within every declared range (${ranges.map((r) => `${r.source} ${r.text}`).join('; ')})` : `the loop declares no engine range; engine ${engineVersion} accepted`;
      else if (axis === 'PLATFORM_DISTRIBUTION' && evaluated) reason = `the ${profile.distributionFlavor} build is allowed by the loop`;
      else reason = evaluated ? PASS_REASON[axis](profile) : NOT_EVALUATED[axis];
      return { axis, outcome: 'COMPATIBLE', reason, remediationType: null, findings: [], evaluated };
    }
    const worst = fs.reduce((a, f) => (RANK[f.level] > RANK[a.level] ? f : a), fs[0]);
    return {
      axis, outcome: worst.level, reason: fs.map((f) => `${f.node ? f.node + ': ' : ''}needs ${f.requirement}; ${f.observed}`).join('. '),
      remediationType: worst.axisRemediation, evaluated: true,
      findings: fs.map((f) => ({ code: f.registryCode, alias: f.code, severity: f.severity, message: `needs ${f.requirement}; ${f.observed}. ${f.remediation}`, objectId: f.node, remediationType: f.axisRemediation })),
    };
  });
  const outcome = axisOutcomes.reduce((a, x) => (RANK[x.outcome] > RANK[a] ? x.outcome : a), 'COMPATIBLE');
  const flat = findings.map(({ level, axisRemediation, ...f }) => f);
  return { outcome, overallOutcome: outcome, axisOutcomes, findings: flat, perNode, runnable: outcome === 'COMPATIBLE' || outcome === 'COMPATIBLE_WITH_BINDINGS' || outcome === 'DEGRADED', axes: AXES_COVERED, engineVersion, phoneAuthoritative: profile.authoritative === true };
}

/** §8/§10: `deviceOsProfile` is a family/board/OS classification, never something that re-identifies one device. Returns the reason a
 *  value is refused (it names a serial, IMEI, MEID, MAC or Android ID, or carries a run of 8+ digits or 12+ hex digits), or null. */
export function deviceOsProfileIssue(value) {
  if (typeof value !== 'string' || !value.trim()) return 'not a non-empty string';
  if (/serial|imei|meid|\bmac\b|android[_-]?id|uuid/i.test(value)) return 'names a device identifier';
  if (/\d{8,}/.test(value) || /[0-9a-f]{12,}/i.test(value)) return 'carries a long number that could identify one device';
  return null;
}

const enc = new TextEncoder();
async function integrityOf(text) { return { algorithm: 'SHA-256', digestHex: await sha256Hex(text), byteLength: enc.encode(text).length }; }
const isIntegrityRef = (x) => !!x && typeof x === 'object' && typeof x.algorithm === 'string' && typeof x.digestHex === 'string' && Number.isInteger(x.byteLength);
const integrityCopy = (x) => ({ algorithm: x.algorithm, digestHex: x.digestHex, byteLength: x.byteLength });
function isoOf(now) {
  const d = now === undefined ? new Date() : now instanceof Date ? now : new Date(now);
  if (Number.isNaN(d.getTime())) throw new TypeError(`opts.now is not a time: ${now}`);
  return d.toISOString();
}

/**
 * The loop-compatibility-report.schema.json report for a definition against a profile (async: it computes digests).
 * opts: { manifest?, files? (the package files, for packageContentDigest), packageDigest? (an IntegrityRef), now?, reportId? }.
 * Without `files` or `packageDigest`, `packageDigest` is the packageContentDigest of a package holding only the canonical definition.json
 * (`packageDigestBasis: 'definition-only'`); a definition fb-loop-canon-1 cannot canonicalize is hashed as plain JSON instead
 * (`packageDigestBasis: 'definition-noncanonical-json'`). The cache key is §10's six-field tuple; fields the profile does not supply are
 * listed in `profileDefaults`. The report keeps the flat view (`outcome`, `findings`, `perNode`, `runnable`, `axes`) beside the schema fields.
 */
export async function compatibilityReport(def, profile, opts = {}) {
  const r = evaluateCompatibility(def, profile, opts);
  let packageDigest, packageDigestBasis;
  if (isIntegrityRef(opts.packageDigest)) { packageDigest = integrityCopy(opts.packageDigest); packageDigestBasis = 'given'; }
  else if (opts.files) { packageDigest = integrityCopy(await packageContentDigest(opts.files)); packageDigestBasis = 'package-files'; }
  else {
    let text = null; try { text = canonicalize(def); } catch { /* not fb-loop-canon-1: hash plain JSON below */ }
    if (text !== null) { packageDigest = integrityCopy(await packageContentDigest({ 'definition.json': text })); packageDigestBasis = 'definition-only'; }
    else { packageDigest = await integrityOf(JSON.stringify(def) ?? 'null'); packageDigestBasis = 'definition-noncanonical-json'; }
  }
  const profileDefaults = [];
  const models = profile.models === true || profile.models === false ? profile.models : Object.keys(profile.models || {}).filter((k) => profile.models[k]).sort();
  const inventory = { categories: [...(profile.categories || [])].sort(), slots: [...(profile.slots || [])].sort(), capabilities: [...(profile.capabilities || [])].sort(), models };
  let policyDigest;
  if (isIntegrityRef(profile.policyDigest)) policyDigest = integrityCopy(profile.policyDigest);
  else { if (profile.policy === undefined) profileDefaults.push('policy'); policyDigest = await integrityOf(canonicalize(profile.policy === undefined ? {} : profile.policy)); }
  if (profile.deviceOsProfile === undefined) profileDefaults.push('deviceOsProfile');
  else { const issue = deviceOsProfileIssue(profile.deviceOsProfile); if (issue) throw new TypeError(`profile.deviceOsProfile is refused (${issue}): use a family/board/OS classification such as "arm64-v8a-android16"`); }
  if (profile.distributionFlavor === undefined) profileDefaults.push('distributionFlavor');
  const cacheKey = {
    packageDigest, engineVersion: r.engineVersion, capabilityInventoryDigest: await integrityOf(canonicalize(inventory)), policyDigest,
    deviceOsProfile: profile.deviceOsProfile === undefined ? 'unspecified' : String(profile.deviceOsProfile),
    distributionFlavor: profile.distributionFlavor === undefined ? 'full' : profile.distributionFlavor,
  };
  const evaluatedAtUtc = isoOf(opts.now);
  const loopId = def && typeof def.loopId === 'string' && def.loopId ? def.loopId : 'unknown';
  const semanticVersion = def && typeof def.semanticVersion === 'string' && /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(def.semanticVersion) ? def.semanticVersion : '0.0.0';
  const reportId = opts.reportId || 'compat_' + (await sha256Hex(canonicalize({ loopId, semanticVersion, cacheKey, evaluatedAtUtc }))).slice(0, 32);
  const report = {
    schemaVersion: COMPAT_REPORT_SCHEMA_VERSION, reportId, loopId, semanticVersion, packageDigest,
    phoneAuthoritative: r.phoneAuthoritative, axisOutcomes: r.axisOutcomes, overallOutcome: r.overallOutcome, cacheKey, evaluatedAtUtc,
    producer: { name: '@asoc/loop-engine', version: ENGINE_VERSION, instanceId: null }, unknownFields: {},
    packageDigestBasis, profileDefaults, engineRangeGrammar: ENGINE_RANGE_GRAMMAR,
    outcome: r.outcome, findings: r.findings, perNode: r.perNode, runnable: r.runnable, axes: r.axes,
  };
  if (!r.phoneAuthoritative) report.preview = true;
  return report;
}

/**
 * The loop that would actually run on this app: optional nodes the app cannot run are removed and the wires through them closed up
 * (what led in now leads to what it led to, keeping the entry's test). Throws when a required node is missing. The original is untouched.
 */
export function withoutUnavailable(def, report) {
  const out = JSON.parse(JSON.stringify(def));
  if (Object.values(report.perNode).includes('missing')) throw new Error('a required step is not available in this app');
  for (const [id, st] of Object.entries(report.perNode)) {
    if (st !== 'degraded') continue;
    const ins = out.edges.filter((e) => e.toNodeId === id), outs = out.edges.filter((e) => e.fromNodeId === id && e.toNodeId !== id);
    out.edges = out.edges.filter((e) => e.fromNodeId !== id && e.toNodeId !== id);
    for (const g of out.gateways || []) { // a gateway outcome that led to the removed node leads to what it led to
      const next = outs[0] && outs[0].toNodeId;
      for (const o of g.outcomes) if (o.targetNodeId === id && next) o.targetNodeId = next;
      if (g.defaultOrTerminalFailurePath && g.defaultOrTerminalFailurePath.targetNodeId === id && next) g.defaultOrTerminalFailurePath.targetNodeId = next;
    }
    for (const a of ins) for (const b of outs.slice(0, 1)) out.edges.push({ edgeId: `${a.edgeId}-${b.edgeId}`, fromNodeId: a.fromNodeId, toNodeId: b.toNodeId, label: a.label, gatewayId: a.gatewayId || null });
    out.nodes = out.nodes.filter((n) => n.nodeId !== id);
    const used = new Set(out.edges.map((e) => e.gatewayId).filter(Boolean)); out.gateways = (out.gateways || []).filter((g) => used.has(g.gatewayId));
  }
  return out;
}

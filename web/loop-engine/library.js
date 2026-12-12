/* library.js: the loops an app has (the ones it ships, the ones a person made, the ones a person imported) and the record of what has run,
   plus the file format loops travel in. No DOM, no network; storage is injected ({ get(key) -> string|null, set(key, string) }), so any
   app can keep it where it keeps its own settings. Loops are LoopDefinition v2 objects.

   FILE FORMAT. A loop file is either a bare LoopDefinition v2 (one loop) or the bundle
     { "format": "asoc.loops", "formatVersion": 1, "loops": [ LoopDefinition v2, ... ] }
   A bare array of definitions is also read. `.floop.json` packages and legacy Fonebrew packages go through importAny (WP-12).

   IMPORT (WP-11; LOOP_IMPORT_ACTIVATION_CONTRACT §3, FB-RAT-IMP-001..009). Every loop file goes through the same stages:
     1. parse, with the size cap (package-scan.js DEFAULT_SCAN_LIMITS.maxDocumentBytes);
     2. the content-safety scan of the whole file, all-or-nothing (LOOP-PKG-001/002/003/005/006; 008 is a warning) -> REJECTED_UNSAFE;
     3. schema and rule validation, without the host's step kinds -> REJECTED_POLICY;
     4. the compatibility evaluation against the app's profile (compat.js); BLOCKED or UNSUPPORTED -> BLOCKED_INCOMPATIBLE, DEGRADED is
        kept and offered `withoutUnavailable`;
     5. the preview (identity, objective, steps, side effects, compatibility, provenance, licence);
     6. install: the definition is stored byte-for-byte as it came (its provenance is never rewritten), with its semantic digest, package
        digest, a LoopInstallation record (schema-valid, INSTALLED) and an activation receipt; the importer is recorded as a contribution.
   The host's step-kind check runs when a loop is saved or run (save(), checkRun()), not at import (findings library-04, designer-06).

   IDENTITY (library-08). The same loopId + semanticVersion + semantic digest as a loop already here is "already installed" (nothing is
   added); the same loopId + version with another digest is refused with LOOP-ID-002; another version of an installed loop installs beside
   it; a loopId is never rewritten. A built-in's loopId belongs to the app: an import of any other release with that id is refused with
   LOOP-ID-002, a built-in id resolves only to the built-in, and remove() deletes a stored row that shares one (w2fix-b).

   EDITING (owner decision D6, library-02/03/06). Built-in and installed (imported) loops are read-only: save() refuses them with
   LOOP-ID-002, and editing starts from fork(), which writes a ForkLineage record (lineage.js) with the parent's full release identity and
   keeps the parent's attribution and licence. A person's own loops have the lifecycle UNUSED -> RUNNING -> RETIRED (Fonebrew's LoopState);
   only UNUSED loops are editable, and saving a changed loop bumps its patch version. Built-ins are never copied into storage (no seeding).

   REGISTRY (owner decision D9). Off by default: `registry` is a host-injected transport (registry.js); the library never fetches. */
import { validateLoop, nameOf, slug } from './designer.js';
import { evaluateCompatibility, compatibilityReport, withoutUnavailable, profileFromServers } from './compat.js';
import { scanPackage, DEFAULT_SCAN_LIMITS } from './package-scan.js';
import { canonicalize } from './digest.js';
import { RULESET_VERSION } from './validate.js';
import { ENGINE_VERSION } from './version.js';
import { releaseIdentity, integrityOfText, forkLineage, resolveLicenseRef, compareVersions, bumpVersion, INSTALLATION_SCHEMA_VERSION } from './lineage.js';
import { createRegistryClient } from './registry.js';
import { registryCodeOf } from './codes.js';

export const BUNDLE_FORMAT = 'asoc.loops';
export const BUNDLE_VERSION = 1;
export const LIBRARY_ENTRY_VERSION = 2;
export const LIFECYCLE_STATES = Object.freeze(['UNUSED', 'RUNNING', 'RETIRED']);
export const LIBRARY_SOURCES = Object.freeze(['built-in', 'yours', 'imported']);
/** Where a loop stops in the import machine (LOOP_IMPORT_ACTIVATION_CONTRACT §3 terminal states, plus INSTALLED and ALREADY_INSTALLED). */
export const IMPORT_OUTCOMES = Object.freeze(['INSTALLED', 'ALREADY_INSTALLED', 'REJECTED_UNSAFE', 'REJECTED_POLICY', 'BLOCKED_INCOMPATIBLE']);
const clone = (o) => JSON.parse(JSON.stringify(o));
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** An error with a rule code: LOOP-ID-002 (installed or built-in loop), LIBRARY-NOT-EDITABLE (lifecycle), LIBRARY-INVALID, LIBRARY-NO-SUCH-LOOP. */
export class LibraryError extends Error {
  constructor(code, message, extra = {}) { super(message); this.name = 'LibraryError'; this.code = code; this.registryCode = registryCodeOf(code); Object.assign(this, extra); }
}

/** Text of one loop (bare) or several (bundle). opts.licenses maps a dangling licenseFileRef to an SPDX/LicenseRef id (library-10). */
export function exportLoops(defs, { licenses = null } = {}) {
  const out = licenses ? defs.map((d) => embedLicense(d, licenses)) : defs;
  return JSON.stringify(out.length === 1 ? out[0] : { format: BUNDLE_FORMAT, formatVersion: BUNDLE_VERSION, loops: out }, null, 2);
}
function embedLicense(def, licenses) {
  const { licenseRef, issue } = resolveLicenseRef(def.licenseRef, licenses);
  if (issue || JSON.stringify(licenseRef) === JSON.stringify(def.licenseRef)) return def;
  return { ...def, licenseRef };
}

/** A profile for compatibility from the app's step kinds: their categories, slots and capabilities, with models available. */
export function profileFromKinds(kinds, extra = {}) {
  const list = kinds && Array.isArray(kinds.list) ? kinds.list : [];
  return profileFromServers({
    app: extra.app || 'this app', categories: [...new Set(list.map((k) => k.category).filter(Boolean))], slots: kinds && typeof kinds.slots === 'function' ? kinds.slots() : [],
    capabilities: [...new Set(list.flatMap((k) => k.capabilities || []))], models: extra.models === undefined ? true : extra.models, servers: extra.servers || [],
  });
}

// ───────────────────────── stages 1 and 2: parse with the cap, scan all-or-nothing

function readLoopFile(original, limits) {
  const fail = (stage, errors, findings = []) => ({ fatal: { name: 'file', stage, errors, findings } });
  // a leading UTF-8 byte-order mark is not part of the JSON (Kotlin MiniJson skips it too); the source digest still covers
  // the file as it was picked
  const input = typeof original === 'string' && original.charCodeAt(0) === 0xfeff ? original.slice(1) : original;
  const scan = scanPackage(input, limits ? { limits } : {});
  if (scan.shape === null) {
    if (typeof input === 'string' && scan.findings.some((f) => f.class === 'malformed-json')) { let msg = 'malformed'; try { JSON.parse(input); } catch (e) { msg = e.message; } return fail('REJECTED_UNSAFE', ['this is not JSON: ' + msg], scan.findings); }
    return fail('REJECTED_UNSAFE', [`the file is larger than ${(limits && limits.maxDocumentBytes) || DEFAULT_SCAN_LIMITS.maxDocumentBytes} bytes, or could not be read (${scan.findings.map((f) => f.code + (f.class ? ' ' + f.class : '')).join(', ')})`], scan.findings);
  }
  const j = typeof input === 'string' ? JSON.parse(input) : input;
  if (j && typeof j === 'object' && !Array.isArray(j) && j.format !== undefined && j.format !== BUNDLE_FORMAT) return fail('REJECTED_POLICY', [`this is a "${j.format}" file, not a loop file`]);
  if (j && j.formatVersion !== undefined && j.formatVersion > BUNDLE_VERSION) return fail('REJECTED_POLICY', [`this file is loop format version ${j.formatVersion}; this app reads up to ${BUNDLE_VERSION}`]);
  if (scan.shape === 'floop-json' || scan.shape === 'legacy-package') return fail('REJECTED_POLICY', ['this is a loop package (.floop.json); it is read by importAny, not as a loop file']);
  if (!scan.ok) {
    const errs = scan.findings.filter((f) => f.severity === 'ERROR');
    return fail('REJECTED_UNSAFE', [...new Set(errs.map((f) => `${f.code}${f.path ? ' at ' + f.path : ''}${f.class ? ' (' + f.class + ')' : ''}`))], scan.findings);
  }
  const list = Array.isArray(j) ? j : Array.isArray(j && j.loops) ? j.loops : [j];
  return { list, warnings: scan.findings.filter((f) => f.severity !== 'ERROR'), patternsVersion: scan.patternsVersion, sourceDigest: integrityOfText(typeof original === 'string' ? original : JSON.stringify(original)) };
}

// ───────────────────────── stages 3 to 5 for one definition

function compatErrors(c) {
  return c.findings.filter((f) => f.severity === 'ERROR').map((f) => (f.axis === 'NODE_TYPE' && f.node && /^the step "/.test(f.requirement)
    ? `step "${f.node}" is not a step this app can run (slot ${f.requirement.slice(10, f.requirement.indexOf('"', 10))})`
    : `${f.node ? `step "${f.node}": ` : ''}needs ${f.requirement}; ${f.observed}. ${f.remediation}`));
}

/** 'new' | 'update' | 'already-installed' | 'conflict' for a release against the installed ones ([{ loopId, semanticVersion, semanticDigest, source }]). */
export function identityStatus(id, installed) {
  const same = installed.filter((x) => x.loopId === id.loopId);
  if (!same.length) return 'new';
  const sameVersion = same.filter((x) => x.semanticVersion === id.semanticVersion);
  if (sameVersion.some((x) => x.semanticDigest && x.semanticDigest === id.semanticDigest)) return 'already-installed';
  if (sameVersion.length) return 'conflict';
  // a built-in's loopId belongs to the app: an import never installs beside it or takes it over (LOOP-ID-002)
  if (same.some((x) => x.source === 'built-in')) return 'conflict';
  if (same.some((x) => x.source === 'yours' || !x.semanticVersion)) return 'conflict';
  return 'update';
}

function previewOf(def, id, compat, status, warnings, licenses) {
  const nodes = def.nodes || [];
  return {
    loopId: def.loopId, semanticVersion: def.semanticVersion, name: nameOf(def), objective: def.objective || '',
    identity: status, semanticDigest: id.semanticDigest, packageDigest: id.packageDigest,
    publisher: (def.provenance && def.provenance.initiatingPrincipal) || null, provenance: def.provenance ? clone(def.provenance) : null,
    stages: nodes.map((n) => ({ nodeId: n.nodeId, name: (n.config && n.config.name) || n.nodeId, category: n.category, sideEffectClass: n.sideEffectClass || 'NONE', authorityClass: n.authorityClass || null })),
    sideEffects: nodes.filter((n) => n.sideEffectClass && n.sideEffectClass !== 'NONE').map((n) => ({ nodeId: n.nodeId, sideEffectClass: n.sideEffectClass })),
    capabilities: [...new Set([...(def.requiredCapabilities || []), ...nodes.flatMap((n) => n.requestedCapabilities || [])])].sort(),
    compatibility: compat ? { outcome: compat.outcome, runnable: compat.runnable, perNode: compat.perNode, findings: compat.findings, withoutUnavailable: compat.outcome === 'DEGRADED' } : null,
    license: resolveLicenseRef(def.licenseRef, licenses || {}),
    warnings: warnings.map((w) => `${w.code}${w.path ? ' at ' + w.path : ''}`),
  };
}

/**
 * Loops out of imported text (or a parsed object), through stages 1-5, without storing anything. Returns
 *   { loops, rejected: [{ name, stage, errors, code?, findings?, compat? }], alreadyInstalled: [{ loopId, semanticVersion }], candidates }
 * where `loops` are the definitions that would install (unchanged: provenance and loopId are never rewritten) and `candidates` carry, per
 * loop, { def, identity, compat, validation, preview, status }. opts: { installed: [{ loopId, semanticVersion, semanticDigest, source }],
 * existingIds (ids of unknown content: a clash is a conflict), profile (compatibility is not evaluated without one; `kinds` give a profile),
 * kinds, validate (replaces the rule validation), limits, licenses }.
 */
export function importLoops(input, opts = {}) {
  const { existingIds = [], kinds = null, validate = null, limits = null, licenses = null } = opts;
  const profile = opts.profile !== undefined ? opts.profile : kinds ? profileFromKinds(kinds) : null;
  const out = { loops: [], rejected: [], alreadyInstalled: [], candidates: [] };
  const file = readLoopFile(input, limits);
  if (file.fatal) { out.rejected.push(file.fatal); return out; }
  if (opts.sourceDigest) file.sourceDigest = { ...opts.sourceDigest }; // importAny: the digest of the file the person picked, not of the re-serialized definition
  const installed = [...(opts.installed || []), ...existingIds.map((loopId) => ({ loopId, semanticVersion: null, semanticDigest: null }))];
  const check = validate || ((d) => validateLoop(d, null));
  for (const raw of file.list) {
    const def = clone(raw ?? {}), nm = (def && (def.name || def.loopId)) || 'loop';
    const v = check(def);
    if (!v.ok) { out.rejected.push({ name: nm, stage: 'REJECTED_POLICY', errors: v.errors, findings: v.findings }); continue; }
    let id;
    try { id = releaseIdentity(def); } catch (e) { out.rejected.push({ name: nm, stage: 'REJECTED_POLICY', code: e.code || 'LOOP-PKG-003', errors: [`${e.code || 'LOOP-PKG-003'}: ${e.message}`] }); continue; }
    const compat = profile ? evaluateCompatibility(def, profile) : null;
    if (compat && (compat.outcome === 'BLOCKED' || compat.outcome === 'UNSUPPORTED')) { out.rejected.push({ name: nm, stage: 'BLOCKED_INCOMPATIBLE', errors: compatErrors(compat), compat }); continue; }
    const status = identityStatus(id, installed);
    if (status === 'already-installed') { out.alreadyInstalled.push({ loopId: id.loopId, semanticVersion: id.semanticVersion, semanticDigest: id.semanticDigest }); continue; }
    if (status === 'conflict' && installed.some((x) => x.loopId === id.loopId && x.source === 'built-in')) { out.rejected.push({ name: nm, stage: 'REJECTED_POLICY', code: 'LOOP-ID-002', errors: [`LOOP-ID-002: ${id.loopId} is the id of a loop built into this app; an imported loop can never take it over. Ask the author to publish it under its own loopId.`] }); continue; }
    if (status === 'conflict') { out.rejected.push({ name: nm, stage: 'REJECTED_POLICY', code: 'LOOP-ID-002', errors: [`LOOP-ID-002: ${id.loopId}@${id.semanticVersion} is already here with different content (package digest ${id.packageDigest.digestHex.slice(0, 12)}…); an installed release is never replaced in place. Ask the author for a new version.`] }); continue; }
    installed.push({ loopId: id.loopId, semanticVersion: id.semanticVersion, semanticDigest: id.semanticDigest, source: 'imported' });
    const preview = previewOf(def, id, compat, status, file.warnings, licenses);
    out.loops.push(clone(def));
    out.candidates.push({ def, identity: id, compat, validation: { rulesetVersion: RULESET_VERSION, findings: (v.findings || []).map((f) => ({ code: f.code, severity: f.severity, objectId: f.objectId ?? null })) }, preview, status, scan: { patternsVersion: file.patternsVersion, warnings: file.warnings }, sourceDigest: file.sourceDigest });
  }
  return out;
}

// ───────────────────────── the library

/**
 * A library over injected storage. opts: { storage, builtins (read-only definitions the app ships), kinds (the app's step kinds: checked
 * at save and run), validate, keys: { loops (the pre-WP-11 key, read once to migrate), entries, runs }, profile (for compatibility;
 * default: from kinds), licenses (licenseFileRef -> SPDX/LicenseRef id), principal (who acts here, default 'user:local'), now (() => ms),
 * registry (a host transport, registry.js; off when absent) }.
 */
export function createLibrary({ storage, builtins = [], kinds = null, validate = null, keys = {}, profile = undefined, licenses = null, principal = 'user:local', now = () => Date.now(), registry = null }) {
  const kLegacy = keys.loops || 'loops', kEntries = keys.entries || 'loops.v2', kRuns = keys.runs || 'looprun';
  const check = validate || ((d) => validateLoop(d, kinds));
  const prof = profile !== undefined ? profile : kinds ? profileFromKinds(kinds) : null;
  const read = (k, d) => { try { const v = JSON.parse(storage.get(k) || 'null'); return v == null ? d : v; } catch (_) { return d; } };
  const write = (k, v) => { try { storage.set(k, JSON.stringify(v)); } catch (_) { /* storage full or blocked: the library works for this visit */ } };
  let counter = 0;
  const newId = (prefix) => `${prefix}${now().toString(36)}${(counter++).toString(36)}`;
  const identityOr = (def) => { try { return releaseIdentity(def); } catch (_) { return null; } };
  const slim = (id) => id && { semanticDigest: id.semanticDigest, packageDigest: id.packageDigest };
  const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };
  // built-ins are copied once and frozen: nothing a caller does to a returned object (always a copy) can reach them
  const builtinRows = builtins.map((def) => { const d = deepFreeze(clone(def)); return deepFreeze({ source: 'built-in', def: d, identity: slim(identityOr(d)) }); });
  const builtinIds = new Set(builtins.map((l) => l.loopId));
  const pendingLineage = new Map();

  function installRecords(def, id, compat, { channel, description, sourceDigest, validation, warnings, at, scan = null }) {
    const installationId = newId('install_'), receiptId = newId('receipt_');
    const compatSummary = compat ? { outcome: compat.outcome, runnable: compat.runnable, perNode: compat.perNode, codes: compat.findings.map((f) => f.registryCode || f.code) } : { outcome: 'NOT_EVALUATED' };
    const bindingProfile = { profile: prof ? { app: prof.app, slots: [...(prof.slots || [])].sort(), models: prof.models === true } : null, bindings: [] };
    const compatRef = { objectId: 'compat_' + installationId.slice(8), digest: integrityOfText(canonicalize(compatSummary)) };
    const bindingRef = { objectId: 'binding_' + installationId.slice(8), digest: integrityOfText(canonicalize(bindingProfile)) };
    const pkg = id ? id.packageDigest : integrityOfText(JSON.stringify(def));
    const installation = {
      schemaVersion: INSTALLATION_SCHEMA_VERSION, installationId,
      releaseIdentity: { loopId: def.loopId, semanticVersion: def.semanticVersion, packageContentDigest: { ...pkg } },
      source: { transferChannel: channel, expectedMediaType: 'application/json', expectedDigest: { ...sourceDigest }, sourceDescription: description, initiatedByUser: true },
      signatureState: 'IMPORTED_UNSIGNED_NARROWED_GRANTS', compatibilityReportRef: compatRef, bindingProfileRef: bindingRef, authorityGrants: [],
      installationState: 'INSTALLED', receipts: [{ objectId: receiptId }], createdAtUtc: iso(at), updatedAtUtc: null, unknownFields: {},
    };
    const contribution = { contributorId: principal, contributionDescription: `imported ${def.loopId}@${def.semanticVersion} from ${description}` };
    const receipt = {
      receiptId, kind: 'loop-activation-receipt', release: { loopId: def.loopId, semanticVersion: def.semanticVersion, packageContentDigest: { ...pkg }, semanticDigest: id ? id.semanticDigest : null },
      source: { transferChannel: channel, description, digest: { ...sourceDigest } }, validation, scan,
      signature: 'UNSIGNED', compatibility: { ...compatSummary, reportRef: compatRef }, bindingProfileDigest: bindingRef.digest, authorityGrantIds: [],
      simulation: 'NOT_RUN', installedAtUtc: iso(at), engineVersion: ENGINE_VERSION, acknowledgedWarnings: warnings, contribution,
    };
    return { installation, receipt, contributions: [contribution] };
  }

  // Entries: { v, entryId, source: 'yours' | 'imported', def, identity: { semanticDigest, packageDigest }, lifecycle (yours), lineage,
  //            installation and receipt (imported), contributions, createdAt, updatedAt }
  function migrate(def) { // a library written before WP-11 stored bare definitions; imported ones carried provenance.imported
    const t = now(), id = identityOr(def), imported = !!(def.provenance && def.provenance.imported);
    const e = { v: LIBRARY_ENTRY_VERSION, entryId: newId('entry_'), source: imported ? 'imported' : 'yours', def, identity: slim(id), lineage: null, contributions: [], createdAt: t, updatedAt: t, migrated: true };
    if (imported) Object.assign(e, installRecords(def, id, prof ? evaluateCompatibility(def, prof) : null, { channel: 'FILE', description: 'a loop file imported before installation records existed', sourceDigest: id ? id.packageDigest : integrityOfText(JSON.stringify(def)), validation: { rulesetVersion: RULESET_VERSION, findings: [] }, warnings: [], at: t }));
    else e.lifecycle = 'UNUSED';
    return e;
  }
  let entries = read(kEntries, null);
  if (!Array.isArray(entries)) { entries = read(kLegacy, []).filter((d) => d && typeof d === 'object' && Array.isArray(d.nodes)).map(migrate); if (entries.length) write(kEntries, entries); }
  let runs = read(kRuns, []);
  const persist = () => write(kEntries, entries);

  const rowOf = (e) => ({ ...e, readOnly: e.source !== 'yours' || (e.lifecycle || 'UNUSED') !== 'UNUSED', state: e.source === 'yours' ? e.lifecycle || 'UNUSED' : null, ...(builtinIds.has(e.def.loopId) ? { shadowsBuiltin: true } : {}) });
  const allRows = () => [...builtinRows.map((r) => ({ ...r, readOnly: true, state: null, lineage: null })), ...entries.map(rowOf)];
  const newest = (rows) => rows.slice().sort((a, b) => compareVersions(b.def.semanticVersion, a.def.semanticVersion))[0] || null;
  // A built-in's id resolves only to the built-in, never to a stored row that shares it (one imported before LOOP-ID-002 covered
  // built-ins): such a row is listed (shadowsBuiltin) so it can be removed, and nothing else ever reads it.
  const rowFor = (id, version) => newest(allRows().filter((r) => r.def.loopId === id && (version == null || r.def.semanticVersion === version) && (!builtinIds.has(id) || r.source === 'built-in')));
  const installedList = () => allRows().map((r) => ({ loopId: r.def.loopId, semanticVersion: r.def.semanticVersion, semanticDigest: r.identity ? r.identity.semanticDigest : null, source: r.source }));
  const statsOf = (r) => { const d = r.identity && r.identity.semanticDigest, xs = runs.filter((e) => e.loopId === r.def.loopId && (!e.semanticDigest || !d || e.semanticDigest === d)); return { runs: xs.length, ok: xs.filter((e) => e.ok).length, last: xs.length ? xs[xs.length - 1] : null }; };
  const reg = createRegistryClient(registry);
  const noSuch = () => new LibraryError('LIBRARY-NO-SUCH-LOOP', 'no such loop');

  function readOnlyError(def, r) {
    if (builtinIds.has(def.loopId)) return new LibraryError('LOOP-ID-002', `built-in loops cannot be changed: duplicate it first (LOOP-ID-002: ${def.loopId} ships with the app)`, { loopId: def.loopId });
    const digest = r && r.identity ? r.identity.packageDigest.digestHex : 'unknown';
    return new LibraryError('LOOP-ID-002', `LOOP-ID-002: ${def.loopId}@${(r && r.def.semanticVersion) || def.semanticVersion} (digest ${digest}) is an installed release and cannot be changed: duplicate it first (fork to edit)`, { loopId: def.loopId });
  }

  function forkDef(id, { name, reason = null, version = null, actor = 'USER' } = {}) {
    const r = rowFor(id, version);
    if (!r) throw noSuch();
    const src = r.def, d = clone(src);
    d.name = name || nameOf(src) + ' copy';
    let loopId; do loopId = 'user.' + slug(d.name) + '-' + newId(''); while (rowFor(loopId));
    d.loopId = loopId;
    const parentId = r.identity;
    const forkedFrom = { loopId: src.loopId, semanticVersion: src.semanticVersion, packageDigest: parentId ? { ...parentId.packageDigest } : null };
    const p = src.provenance || {};
    // the parent's provenance is kept as it is (FB-RAT-LIN-002); only the required minimum is filled in when the parent lacked it
    d.provenance = { ...p, sourceLocation: p.sourceLocation || 'canvas', projectRevision: p.projectRevision || 'n/a', initiatingPrincipal: p.initiatingPrincipal || principal, copiedFrom: src.loopId, forkedFrom };
    if (parentId) pendingLineage.set(loopId, forkLineage({ loopId: src.loopId, semanticVersion: src.semanticVersion, packageDigest: parentId.packageDigest }, { now: now(), actor, principal, reason, parentLicenseRef: src.licenseRef, licenses: licenses || {}, parentContributions: (r.lineage && r.lineage.authorshipContributions) || r.contributions || [] }));
    return d;
  }

  function transition(id, from, to) {
    if (builtinIds.has(id)) throw new LibraryError('LOOP-ID-002', 'built-in loops have no lifecycle: duplicate one first');
    const e = entries.find((x) => x.source === 'yours' && x.def.loopId === id);
    if (!e) throw new LibraryError('LIBRARY-NO-SUCH-LOOP', 'no such loop of yours');
    const cur = e.lifecycle || 'UNUSED';
    if (cur !== from) throw new LibraryError('LIBRARY-NOT-EDITABLE', `only ${from === 'UNUSED' ? 'an Unused loop can be triggered' : 'a Running loop can retire'}; this one is ${cur}`, { state: cur });
    e.lifecycle = to; e.updatedAt = now(); persist(); return to;
  }

  const lib = {
    /** The registry client (registry.js): `{ enabled: false }` unless the host injected a transport (D9). */
    registry: reg,
    /** The profile compatibility is evaluated against (null when the library has neither a profile nor kinds). */
    profile: prof,
    /**
     * [{ def, source: 'built-in' | 'yours' | 'imported', state (yours: UNUSED | RUNNING | RETIRED, else null), readOnly, identity, lineage,
     * installation, receipt, stats: { runs, ok, last } (per version: a run recorded with another version's digest is not counted) }],
     * filtered by { query (name, loopId, objective), source (one or a list), state, category (a node category, or presentation.category),
     * fits (true: runnable with the library's profile; a profile object: runnable with it; an outcome or a list of outcomes) }. With
     * `fits`, rows carry `compat`.
     */
    list(filter = {}) {
      let rows = allRows();
      const { query, source, state, category, fits } = filter || {};
      if (query) { const q = String(query).toLowerCase(); rows = rows.filter((r) => [nameOf(r.def), r.def.loopId, r.def.objective].some((s) => String(s || '').toLowerCase().includes(q))); }
      if (source) { const ss = [].concat(source); rows = rows.filter((r) => ss.includes(r.source)); }
      if (state) { const ss = [].concat(state); rows = rows.filter((r) => ss.includes(r.state)); }
      if (category) rows = rows.filter((r) => (r.def.presentation && r.def.presentation.category === category) || (r.def.nodes || []).some((n) => n.category === category));
      if (fits !== undefined && fits !== null && fits !== false) {
        const byOutcome = typeof fits === 'string' || Array.isArray(fits), p = fits === true || byOutcome ? prof : fits;
        if (!p) throw new LibraryError('LIBRARY-NO-PROFILE', 'list({ fits }) needs a profile: pass one, or give the library a profile or kinds');
        rows = rows.map((r) => ({ ...r, compat: evaluateCompatibility(r.def, p) })).filter((r) => (byOutcome ? [].concat(fits).includes(r.compat.outcome) : r.compat.runnable));
      }
      return rows.map((r) => clone({ ...r, stats: statsOf(r) }));
    },
    /** The definition (the newest version unless `version` is given) or null. */
    get: (id, version) => { const r = rowFor(id, version); return r ? clone(r.def) : null; },
    /** The full row (source, state, readOnly, identity, lineage, installation, receipt, contributions) or null. */
    entry: (id, version) => { const r = rowFor(id, version); return r ? clone(r) : null; },
    isBuiltin: (id) => builtinIds.has(id),
    /** Built-ins, installed (imported) loops and a person's loops past UNUSED cannot be edited in place. */
    isReadOnly: (id, version) => { const r = rowFor(id, version); return !!(r && r.readOnly); },
    /**
     * Save a person's loop. Refuses built-in and installed loops (LOOP-ID-002: fork them first) and loops past UNUSED
     * (LIBRARY-NOT-EDITABLE), and checks the definition with the app's step kinds (LIBRARY-INVALID). A changed loop gets the next patch
     * version unless the caller already raised it. Returns the stored definition (the argument is not modified).
     */
    save(def) {
      const v = check(def); if (!v.ok) throw new LibraryError('LIBRARY-INVALID', v.errors[0], { errors: v.errors });
      if (builtinIds.has(def.loopId)) throw readOnlyError(def, rowFor(def.loopId));
      const imp = entries.find((e) => e.source === 'imported' && e.def.loopId === def.loopId);
      if (imp) throw readOnlyError(def, rowOf(imp));
      const i = entries.findIndex((e) => e.source === 'yours' && e.def.loopId === def.loopId), t = now(), d = clone(def);
      let id = identityOr(d);
      if (i >= 0) {
        const e = entries[i];
        if ((e.lifecycle || 'UNUSED') !== 'UNUSED') throw new LibraryError('LIBRARY-NOT-EDITABLE', `only an Unused loop can be edited; "${nameOf(e.def)}" is ${e.lifecycle.toLowerCase()}: duplicate it first`, { loopId: def.loopId, state: e.lifecycle });
        const changed = !e.identity || !id || id.semanticDigest !== e.identity.semanticDigest;
        if (changed && compareVersions(d.semanticVersion, e.def.semanticVersion) <= 0) { d.semanticVersion = bumpVersion(e.def.semanticVersion); id = identityOr(d); }
        entries[i] = { ...e, def: d, identity: slim(id), updatedAt: t };
      } else {
        let lineage = pendingLineage.get(d.loopId) || null;
        const from = d.provenance && d.provenance.forkedFrom;
        if (!lineage && from && from.loopId && from.semanticVersion && from.packageDigest) lineage = forkLineage(from, { now: t, principal, parentLicenseRef: d.licenseRef, licenses: licenses || {} });
        pendingLineage.delete(d.loopId);
        entries.push({ v: LIBRARY_ENTRY_VERSION, entryId: newId('entry_'), source: 'yours', def: d, identity: slim(id), lifecycle: 'UNUSED', lineage, contributions: lineage ? lineage.authorshipContributions : [{ contributorId: principal, contributionDescription: 'created' }], createdAt: t, updatedAt: t });
      }
      persist(); return clone(d);
    },
    /** A saved fork of any loop (built-in, installed or yours, in any state): a new id, UNUSED, with a ForkLineage record. opts: { name, reason, version, actor }. */
    fork(id, opts = {}) { return lib.save(forkDef(id, opts)); },
    duplicate(id, name) { return lib.fork(id, { name, reason: 'duplicate' }); },
    /** An unsaved fork to start a new loop from; its lineage is recorded when it is first saved. */
    draft(id, name = 'New loop') { return forkDef(id, { name, reason: 'new loop from ' + id }); },
    /** Lifecycle (D6): UNUSED -> RUNNING (the loop goes live; it is no longer editable). */
    trigger(id) { return transition(id, 'UNUSED', 'RUNNING'); },
    /** Lifecycle (D6): RUNNING -> RETIRED (it has run its course). */
    retire(id) { return transition(id, 'RUNNING', 'RETIRED'); },
    /** Remove a person's loop, or uninstall an imported one (every version, or one). Built-ins cannot be removed; a stored row that
     *  shares a built-in's id (imported before such imports were refused) is removed, and the built-in stays. */
    remove(id, version) {
      const hit = (e) => e.def.loopId === id && (version == null || e.def.semanticVersion === version);
      if (builtinIds.has(id) && !entries.some(hit)) throw new LibraryError('LOOP-ID-002', 'built-in loops cannot be removed');
      entries = entries.filter((e) => !hit(e)); persist();
    },
    /** Stages 1-5 for a loop file against this library: { loops, rejected, alreadyInstalled, candidates } (nothing is stored). */
    previewImport(text, opts = {}) { return importLoops(text, { installed: installedList(), profile: prof, validate: opts.validate || null, limits: opts.limits || null, licenses, sourceDigest: opts.sourceDigest || null }); },
    /**
     * Stage 6: install candidates from previewImport (identity is checked again). opts: { channel ('FILE' | 'SHARE_SHEET' | 'HTTPS_URL' |
     * 'QR' | 'GIT'), sourceName, acknowledgedWarnings }. Returns { installed: [definition], rejected }.
     */
    install(candidates, opts = {}) {
      const out = { installed: [], rejected: [] };
      for (const c0 of [].concat(candidates || [])) {
        // nothing in a candidate is trusted: the definition is copied, then scanned, validated and identified again here, so a
        // candidate (or its preview) changed after previewImport installs only what passes, under the identity of what is stored
        const def = clone((c0 && c0.def) ?? {}), nm = def.loopId || 'loop';
        const scan = scanPackage(def, opts.limits ? { limits: opts.limits } : {});
        if (!scan.ok) { out.rejected.push({ name: nm, stage: 'REJECTED_UNSAFE', code: (scan.findings.find((f) => f.severity === 'ERROR') || {}).code || null, errors: [...new Set(scan.findings.filter((f) => f.severity === 'ERROR').map((f) => `${f.code}${f.path ? ' at ' + f.path : ''}`))] }); continue; }
        const v = (opts.validate || ((d) => validateLoop(d, null)))(def);
        if (!v.ok) { out.rejected.push({ name: nm, stage: 'REJECTED_POLICY', errors: v.errors, findings: v.findings }); continue; }
        let identity; try { identity = releaseIdentity(def); } catch (e) { out.rejected.push({ name: nm, stage: 'REJECTED_POLICY', code: e.code || 'LOOP-PKG-003', errors: [`${e.code || 'LOOP-PKG-003'}: ${e.message}`] }); continue; }
        const compat = prof ? evaluateCompatibility(def, prof) : null;
        if (compat && (compat.outcome === 'BLOCKED' || compat.outcome === 'UNSUPPORTED')) { out.rejected.push({ name: nm, stage: 'BLOCKED_INCOMPATIBLE', errors: compatErrors(compat), compat }); continue; }
        const c = { ...c0, def, identity, compat, validation: { rulesetVersion: RULESET_VERSION, findings: (v.findings || []).map((f) => ({ code: f.code, severity: f.severity, objectId: f.objectId ?? null })) } };
        const st = identityStatus(c.identity, installedList());
        if (st === 'already-installed') continue;
        if (st === 'conflict') { out.rejected.push({ name: c.def.loopId, stage: 'REJECTED_POLICY', code: 'LOOP-ID-002', errors: [builtinIds.has(c.def.loopId) ? `LOOP-ID-002: ${c.def.loopId} is the id of a loop built into this app; an imported loop can never take it over` : `LOOP-ID-002: ${c.def.loopId}@${c.def.semanticVersion} is already here with different content`] }); continue; }
        const t = now();
        const recs = installRecords(c.def, c.identity, c.compat, { channel: opts.channel || 'FILE', description: String(opts.sourceName || 'a loop file'), sourceDigest: c.sourceDigest || c.identity.packageDigest, validation: c.validation, scan: { patternsVersion: scan.patternsVersion, warnings: scan.findings.filter((f) => f.severity !== 'ERROR').map((w) => w.code) }, warnings: opts.acknowledgedWarnings || (c.preview && Array.isArray(c.preview.warnings) ? [...c.preview.warnings] : []), at: t });
        entries.push({ v: LIBRARY_ENTRY_VERSION, entryId: newId('entry_'), source: 'imported', def: clone(c.def), identity: slim(c.identity), lineage: null, ...recs, createdAt: t, updatedAt: t });
        out.installed.push(clone(c.def));
      }
      if (out.installed.length) persist();
      return out;
    },
    /** Preview and install in one step: { loops (installed), rejected, alreadyInstalled, candidates }. */
    importText(text, opts = {}) {
      const p = lib.previewImport(text, opts), r = lib.install(p.candidates, opts);
      return { ...p, loops: r.installed, rejected: [...p.rejected, ...r.rejected] };
    },
    /** Fetch a release through the host's registry (off by default, D9) and import it like a file. */
    async installFromRegistry(identity, opts = {}) {
      const got = await reg.getPackage(identity);
      const stop = (stage, reason) => ({ loops: [], rejected: [{ name: identity && identity.loopId, stage, errors: [reason] }], alreadyInstalled: [], candidates: [] });
      if (!got.enabled) return stop('REJECTED_POLICY', got.reason);
      if (!got.ok) return stop(got.revoked ? 'REJECTED_UNSAFE' : 'REJECTED_POLICY', got.reason);
      return lib.importText(got.text, { ...opts, channel: opts.channel || 'HTTPS_URL', sourceName: got.sourceDescription });
    },
    /** Every loop that is not built-in, as one file (opts.licenses: see exportLoops; default: the library's). */
    exportMine: (opts = {}) => exportLoops(entries.map((e) => e.def), { licenses: opts.licenses || licenses }),
    /** How a loop fits now (the library's profile unless one is given). */
    compatibility(id, p = prof, version) { const r = rowFor(id, version); if (!r) throw noSuch(); if (!p) throw new LibraryError('LIBRARY-NO-PROFILE', 'no profile'); return evaluateCompatibility(r.def, p); },
    /** The loop-compatibility-report.schema.json report (async), keyed by the stored package digest. */
    async compatibilityReport(id, p = prof, opts = {}) { const r = rowFor(id, opts.version); if (!r) throw noSuch(); return compatibilityReport(r.def, p, { ...opts, packageDigest: r.identity ? r.identity.packageDigest : undefined }); },
    /**
     * The run-time check (the host-kind check moved here from import): { ok, def (the definition to run: without the unavailable optional
     * steps when DEGRADED), compat, errors, warnings, findings }.
     */
    checkRun(id, { profile: p = prof, version } = {}) {
      const r = rowFor(id, version); if (!r) throw noSuch();
      const compat = p ? evaluateCompatibility(r.def, p) : null;
      if (compat && !compat.runnable) return { ok: false, def: null, compat, errors: compatErrors(compat), warnings: [], findings: [] };
      const def = compat && compat.outcome === 'DEGRADED' ? withoutUnavailable(r.def, compat) : clone(r.def);
      const v = check(def);
      return { ok: v.ok, def: v.ok ? def : null, compat, errors: v.errors, warnings: v.warnings, findings: v.findings };
    },
    /** Record a finished run: a summary only (never the project); the last 100 are kept. Carries runId, semanticVersion and semanticDigest. */
    record(e) {
      const { loopId, goal, state, ok, rounds, score, tokens, cost, reason } = e; const r = rowFor(loopId);
      runs.push({ runId: e.runId ? String(e.runId) : newId('run_'), at: now(), loopId, semanticVersion: e.semanticVersion ?? (r ? r.def.semanticVersion : null), semanticDigest: e.semanticDigest ?? (r && r.identity ? r.identity.semanticDigest : null), goal: String(goal || '').slice(0, 200), state, ok: !!ok, rounds, score, tokens, cost, reason: String(reason || '').slice(0, 200) });
      runs = runs.slice(-100); write(kRuns, runs);
    },
    history: () => runs.slice().reverse(),
    clearHistory() { runs = []; write(kRuns, runs); },
  };
  return lib;
}

// ───────────────────────── WP-12: every loop file through one door, and the package export
// importAny reads whatever a person picks: a `.floop.json` package (or a legacy Fonebrew package document), BPMN 2.0 XML
// (`.bpmn`, including Fonebrew BpmnArchive files), a legacy Fonebrew BpmnGraph JSON, or a loop file (`.loop.json`, a bare
// LoopDefinition v2, an array, an `asoc.loops` bundle). It routes by content first and file name second, runs the package checks
// (package.js: safety scan, manifest, integrity, identity) or the BPMN reader (bpmn.js: no DOCTYPE, no entities), and hands the
// resulting LoopDefinition v2 to the ordinary loop-file import: `options.library.importText` when a library is given (so its own
// identity, lineage and installation rules apply), else importLoops with the same options. Nothing is installed when a check fails.
// Returns the import result plus { format, notes, findings, package }:
//   format    'floop-json' | 'legacy-package' | 'bpmn' | 'bpmn-legacy' | 'bpmngraph' | 'loop-file' | null (unreadable)
//   notes     mapping notes (bpmngraph.js / bpmn.js): where a legacy loop's routing differs from what Kotlin did, and why
//   findings  package-scan / package findings ({ code, severity, path, class, message })
//   package   { manifest, semanticDigest, packageContentDigest, signatureState, integrity } for a package, else null
import { decodePackage as decodeLoopPackage, encodePackage as encodeLoopPackage, PACKAGE_FILE_EXTENSION as LOOP_PACKAGE_EXTENSION, PackageError as LoopPackageError } from './package.js';
import { fromBpmn as loopFromBpmn, toBpmn as loopToBpmn } from './bpmn.js';
import { isBpmnGraph as looksLikeBpmnGraph, mapBpmnGraph as mapLegacyGraph } from './bpmngraph.js';
import { scanDefinition as scanLoopDefinition, packageShape as loopPackageShape, DEFAULT_SCAN_LIMITS as LOOP_SCAN_LIMITS } from './package-scan.js';

export async function importAny(text, name = '', options = {}) {
  const fileName = String(name || '');
  const base = { format: null, notes: [], findings: [], package: null };
  const refuse = (format, errors, findings = [], notes = []) => ({ loops: [], rejected: [{ name: fileName || 'file', stage: 'package', code: (findings.find((f) => f.severity === 'ERROR') || {}).code || null, errors }], alreadyInstalled: [], ...base, format, findings, notes });
  const hand = (def, extra) => {
    const r = options.library ? options.library.importText(JSON.stringify(def), libraryOpts) : importLoops(def, { ...options, sourceDigest: options.sourceDigest || sourceDigest });
    return { alreadyInstalled: [], ...r, ...base, ...extra };
  };
  const input = typeof text === 'string' ? text : JSON.stringify(text);
  // with a library, the person's options (channel, sourceName, limits, validate, acknowledgedWarnings) reach its import, and the
  // installation's source digest covers the file they picked (not the re-serialized definition)
  const sourceDigest = integrityOfText(input);
  const { library: _lib, ...rest } = options;
  const libraryOpts = { ...rest, sourceName: options.sourceName || fileName || undefined, sourceDigest: options.sourceDigest || sourceDigest };
  const limit = ((options.limits || {}).maxDocumentBytes) ?? LOOP_SCAN_LIMITS.maxDocumentBytes;
  if (new TextEncoder().encode(input).length > limit) return refuse(null, [`this file is larger than ${limit} bytes`], [{ code: 'LOOP-PKG-003', severity: 'ERROR', path: '', nonDismissible: false, class: 'size-limit', message: `The file is larger than the ${limit}-byte safety limit.` }]);
  const scanOrRefuse = (format, def, notes) => {
    const scan = scanLoopDefinition(def, { limits: options.limits });
    if (!scan.ok) return refuse(format, scan.findings.filter((f) => f.severity === 'ERROR').map((f) => `${f.code}: ${f.message}`), scan.findings, notes);
    return null;
  };

  const trimmed = input.replace(/^﻿/, '').trimStart();
  if (trimmed.startsWith('<') || /\.(bpmn|bpmn20\.xml|xml)$/i.test(fileName)) {
    let read;
    try { read = loopFromBpmn(input, { ...options, maxBytes: limit }); } catch (e) {
      return refuse('bpmn', [`this BPMN file cannot be read: ${e.message}`], [{ code: 'LOOP-PKG-003', severity: 'ERROR', path: '', nonDismissible: false, class: e.code || 'bpmn-unreadable', message: e.message }]);
    }
    const format = read.format === 'v2' ? 'bpmn' : 'bpmn-legacy';
    return scanOrRefuse(format, read.definition, read.notes) || hand(read.definition, { format, notes: read.notes });
  }
  let doc;
  // not JSON (and not XML): the loop-file door reports it as the scan does, REJECTED_UNSAFE with LOOP-PKG-003 (malformed-json)
  const unmarked = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input; // a UTF-8 BOM is not part of the JSON
  try { doc = JSON.parse(unmarked); } catch (e) { return { alreadyInstalled: [], ...(options.library ? options.library.importText(input, libraryOpts) : importLoops(input, options)), ...base, format: null }; }
  const shape = loopPackageShape(doc);
  if (shape === 'floop-json' || shape === 'legacy-package') {
    const r = await decodeLoopPackage(unmarked, options);
    const pkg = { manifest: r.manifest, semanticDigest: r.semanticDigest, packageContentDigest: r.packageContentDigest, signatureState: r.signatureState, integrity: r.integrity };
    if (!r.ok) return { ...refuse(r.format, r.findings.filter((f) => f.severity === 'ERROR').map((f) => `${f.code}: ${f.message}`), r.findings, r.notes), package: pkg };
    return hand(r.definition, { format: r.format, notes: r.notes, findings: r.findings, package: pkg });
  }
  if (shape === 'definition' && looksLikeBpmnGraph(doc)) {
    const { definition, notes } = mapLegacyGraph(doc, { initiatingPrincipal: options.initiatingPrincipal });
    return scanOrRefuse('bpmngraph', definition, notes) || hand(definition, { format: 'bpmngraph', notes });
  }
  return { alreadyInstalled: [], ...(options.library ? options.library.importText(input, libraryOpts) : importLoops(input, options)), ...base, format: 'loop-file' };
}

/** A `.floop.json` package for one loop: { fileName, text, manifest, semanticDigest, packageContentDigest }. Options as
 *  package.js encodePackage (readme, licenseText, license, producer, createdAtUtc, capabilityRequests, egressAllowlist, bpmn).
 *  Throws PackageError when the loop fails the export scan or cannot be written canonically. */
export async function exportPackage(def, options = {}) {
  const r = await encodeLoopPackage(def, options);
  const stem = String(def.loopId || 'loop').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'loop';
  return { fileName: `${stem}${LOOP_PACKAGE_EXTENSION}`, text: r.text, manifest: r.manifest, semanticDigest: r.semanticDigest, packageContentDigest: r.packageContentDigest };
}

/** The export formats exportAny writes (w2fix-b; the counterpart of importAny's door). */
export const EXPORT_FORMATS = Object.freeze(['loop-file', 'floop-json', 'bpmn']);
/**
 * Any loop out through one door: { format, fileName, mediaType, text }. `defs` is one definition or a list; format
 *   'loop-file'   a bare LoopDefinition v2 (`.loop.json`), or an `asoc.loops` bundle for several (options.licenses as exportLoops);
 *   'floop-json'  a `.floop.json` package (one loop; options as exportPackage; throws PackageError when the export scan refuses it);
 *   'bpmn'        BPMN 2.0 XML (one loop; bpmn.js toBpmn).
 * Every format reads back through importAny, and every format is scanned first (package-scan.js): a loop the scan refuses
 * throws PackageError with the findings.
 */
export async function exportAny(defs, format = 'loop-file', options = {}) {
  const list = Array.isArray(defs) ? defs : [defs];
  if (!EXPORT_FORMATS.includes(format)) throw new TypeError(`exportAny: unknown format "${format}" (${EXPORT_FORMATS.join(', ')})`);
  if (!list.length) throw new TypeError('exportAny: nothing to export');
  const one = () => { if (list.length !== 1) throw new TypeError(`exportAny: a ${format} file holds one loop, got ${list.length}`); return list[0]; };
  const stemOf = (d) => String((d && d.loopId) || 'loop').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'loop';
  if (format === 'floop-json') { const r = await exportPackage(one(), options); return { format, fileName: r.fileName, mediaType: 'application/json', text: r.text }; }
  // every format is scanned on the way out, as the package export is (export is scanned like import, designer-10): a loop
  // file or BPMN file carrying a secret or a hidden instruction is refused, never written
  const scanErrors = list.flatMap((d) => scanLoopDefinition(d, { limits: options.limits }).findings.filter((f) => f.severity === 'ERROR'));
  if (scanErrors.length) throw new LoopPackageError(`the loop failed the export safety scan (${[...new Set(scanErrors.map((f) => f.code))].join(', ')})`, scanErrors);
  if (format === 'bpmn') { const d = one(); return { format, fileName: `${stemOf(d)}.bpmn`, mediaType: 'application/xml', text: loopToBpmn(d) }; }
  return { format, fileName: list.length === 1 ? `${stemOf(list[0])}.loop.json` : 'loops.loop.json', mediaType: 'application/json', text: exportLoops(list, { licenses: options.licenses || null }) };
}

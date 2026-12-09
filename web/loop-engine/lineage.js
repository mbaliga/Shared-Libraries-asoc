/* lineage.js: release identity and fork lineage for the loop library (WP-11).
   - Identity (LOOP_PACKAGE_SPEC §4/§8, LOOP_IMPORT_ACTIVATION_CONTRACT §8-§9): a release is loopId + semanticVersion + digest. The
     semantic digest is fb-semantic-digest-1 (digest.js); the package digest of a bare definition is the floop-container-format.v1
     packageContentDigest of a package that holds only its canonical definition.json. Both are computed synchronously here (sha256.js) so
     the library can decide identity inside save() and importText(); they equal digest.js's async results (test/lineage.test.js).
   - ForkLineage (LOOP_FORK_LINEAGE_CONTRACT §3, FB-RAT-LIN-001/002; schemas/loop-fork-lineage.schema.json): who forked which release,
     when, why, and the attribution and licence carried over unchanged. The semantic diff and the LOOP-LINEAGE-002 licence check are WP-22.
   No network, no clock or randomness unless the caller passes none (then Date.now and a counter). */
import { canonicalize, stripExcluded, SEMANTIC_DIGEST_VERSION, CANONICALIZATION_VERSION } from './digest.js';
import { sha256HexSync } from './sha256.js';
import { validate as validateJsonSchema } from './jsonschema.js';
import { loopForkLineageSchema, loopInstallationSchema } from './schemas.js';

export const LINEAGE_SCHEMA_VERSION = '1.0.0';
export const INSTALLATION_SCHEMA_VERSION = '1.0.0';
export const ACTOR_CLASSES = Object.freeze(['USER', 'DISTILLER', 'AI_PROPOSAL', 'IMPORT_MIGRATION', 'UPSTREAM_APPLY']);
const enc = new TextEncoder();
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** IntegrityRef { algorithm: 'SHA-256', digestHex, byteLength } of UTF-8 text. */
export function integrityOfText(text) { return { algorithm: 'SHA-256', digestHex: sha256HexSync(text), byteLength: enc.encode(text).length }; }

/** 'sha256:<hex>' fb-semantic-digest-1 of a definition, synchronously. Throws CanonicalizationError (LOOP-PKG-003) like semanticDigest. */
export function semanticDigestSync(def) { return 'sha256:' + sha256HexSync(canonicalize(stripExcluded(def))); }

/** The packageContentDigest (IntegrityRef) of a package holding only `definition.json` = the canonical definition. */
export function definitionPackageDigest(def) {
  const text = canonicalize(def), bytes = enc.encode(text);
  const list = canonicalize([['definition.json', bytes.length, sha256HexSync(bytes)]]);
  return { algorithm: 'SHA-256', digestHex: sha256HexSync(list), byteLength: enc.encode(list).length };
}

/** { loopId, semanticVersion, semanticDigest, packageDigest, digestVersion } of a definition. Throws LOOP-PKG-003 on a non-canonical one. */
export function releaseIdentity(def) {
  return { loopId: def.loopId, semanticVersion: def.semanticVersion, semanticDigest: semanticDigestSync(def), packageDigest: definitionPackageDigest(def), digestVersion: SEMANTIC_DIGEST_VERSION, canonicalizationVersion: CANONICALIZATION_VERSION };
}

/** Semantic versions compared by MAJOR.MINOR.PATCH, then a release above its pre-releases. Unparseable versions sort first. */
export function compareVersions(a, b) {
  const pa = SEMVER.exec(String(a || '')), pb = SEMVER.exec(String(b || ''));
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 1; i <= 3; i++) { const d = Number(pa[i]) - Number(pb[i]); if (d) return d < 0 ? -1 : 1; }
  if (!pa[4] !== !pb[4]) return pa[4] ? -1 : 1;
  return pa[4] === pb[4] ? 0 : pa[4] < pb[4] ? -1 : 1;
}

/** The next version: 'patch' (default), 'minor' or 'major'. A pre-release or build suffix is dropped. */
export function bumpVersion(v, part = 'patch') {
  const m = SEMVER.exec(String(v || ''));
  if (!m) return '1.0.0';
  const [maj, min, pat] = [1, 2, 3].map((i) => Number(m[i]));
  return part === 'major' ? `${maj + 1}.0.0` : part === 'minor' ? `${maj}.${min + 1}.0` : `${maj}.${min}.${pat + 1}`;
}

// ───────────────────────── licence

const SPDX_ID = /^(?:LicenseRef-[A-Za-z0-9.-]+|[A-Za-z0-9][A-Za-z0-9.+-]*)(?:\s+(?:AND|OR|WITH)\s+(?:LicenseRef-[A-Za-z0-9.-]+|[A-Za-z0-9][A-Za-z0-9.+-]*))*$/;

/**
 * A licenceRef that still means something outside the repo it came from (library-10). An `spdxId` (an SPDX expression or a
 * `LicenseRef-…` id) is kept. A `licenseFileRef` that points outside the package ('../', an absolute path or a URL) dangles once the loop
 * is exported, so it is replaced through `licenses` (the host's map from that file ref to an SPDX/LicenseRef id, or to { spdxId } or
 * { customLicenseText }). Returns { licenseRef, issue }: `issue` names what could not be resolved (the ref is then returned unchanged).
 */
export function resolveLicenseRef(ref, licenses = {}) {
  if (!ref || typeof ref !== 'object') return { licenseRef: { spdxId: 'NOASSERTION' }, issue: 'the loop declares no licence' };
  if (typeof ref.spdxId === 'string' && ref.spdxId.trim()) return { licenseRef: { spdxId: ref.spdxId.trim() }, issue: SPDX_ID.test(ref.spdxId.trim()) ? null : `"${ref.spdxId}" is not an SPDX expression or LicenseRef id` };
  if (typeof ref.customLicenseText === 'string' && ref.customLicenseText.trim()) return { licenseRef: { customLicenseText: ref.customLicenseText }, issue: null };
  const file = typeof ref.licenseFileRef === 'string' ? ref.licenseFileRef : null;
  if (file) {
    const mapped = Object.prototype.hasOwnProperty.call(licenses, file) ? licenses[file] : null;
    if (typeof mapped === 'string') return { licenseRef: { spdxId: mapped }, issue: null };
    if (mapped && typeof mapped === 'object' && (mapped.spdxId || mapped.customLicenseText)) return { licenseRef: mapped.spdxId ? { spdxId: mapped.spdxId } : { customLicenseText: mapped.customLicenseText }, issue: null };
    const dangling = file.startsWith('../') || file.startsWith('/') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(file);
    return { licenseRef: { licenseFileRef: file }, issue: dangling ? `licenseFileRef "${file}" points outside the package; map it to an SPDX or LicenseRef id` : null };
  }
  return { licenseRef: { spdxId: 'NOASSERTION' }, issue: 'the loop declares no licence' };
}

// ───────────────────────── fork lineage

let seq = 0;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * A ForkLineage record (loop-fork-lineage.schema.json) for a fork of `parent` (a release identity: loopId, semanticVersion and the parent's
 * packageDigest IntegrityRef). The parent's attribution (`parentContributions`, [{ contributorId, contributionDescription }]) is carried
 * over unchanged and the forker is appended (FB-RAT-LIN-002); the licence is the parent's (resolved with `licenses`).
 * opts: { forkId, actor ('USER'…), principal (the forker's id), reason, now (ms), parentLicenseRef, licenses, parentContributions }.
 */
export function forkLineage(parent, opts = {}) {
  const now = opts.now ?? Date.now(), actor = opts.actor || 'USER';
  if (!ACTOR_CLASSES.includes(actor)) throw new TypeError(`actor must be one of ${ACTOR_CLASSES.join(', ')}`);
  const forkId = opts.forkId || `fork_${now.toString(36)}_${(++seq).toString(36)}`;
  const contributions = (opts.parentContributions || []).filter((c) => c && c.contributorId && c.contributionDescription).map((c) => ({ ...c }));
  contributions.push({ contributorId: opts.principal || 'user:local', contributionDescription: `forked ${parent.loopId}@${parent.semanticVersion}${opts.reason ? ': ' + opts.reason : ''}` });
  const { licenseRef } = resolveLicenseRef(opts.parentLicenseRef, opts.licenses);
  return {
    schemaVersion: LINEAGE_SCHEMA_VERSION, forkId,
    parentReleaseRef: { loopId: parent.loopId, semanticVersion: parent.semanticVersion, packageDigest: { ...parent.packageDigest } },
    forkReason: opts.reason == null ? null : String(opts.reason), initiatingActor: actor, createdAtUtc: iso(now),
    authorshipContributions: contributions, licenseRef, attributionRequired: true, upstreamRelationship: 'TRACKING',
    lastComparedAgainstUpstream: null, authorityDiffSinceFork: null, appliedUpstreamOperations: [],
    lineageEvents: [{ eventId: forkId + '-created', eventType: 'FORK_CREATED', occurredAtUtc: iso(now), actor }],
    licenseCompatibilityFinding: null, publication: null, unknownFields: {},
  };
}

/** Schema errors of a ForkLineage record ([] when valid). */
export function forkLineageIssues(rec) { return validateJsonSchema(loopForkLineageSchema, rec); }
/** Schema errors of a LoopInstallation record ([] when valid). */
export function installationIssues(rec) { return validateJsonSchema(loopInstallationSchema, rec); }

/**
 * LOOP-LINEAGE-001 (WARNING): a definition that says it was forked (provenance.forkedFrom or copiedFrom) without the parent's full
 * release identity (loopId, semanticVersion, packageDigest). Returns [] or one finding.
 */
export function lineageFindings(def, lineage = null) {
  const p = def && def.provenance, from = p && (p.forkedFrom || (p.copiedFrom ? { loopId: p.copiedFrom } : null));
  if (!from) return [];
  const ref = lineage ? lineage.parentReleaseRef : from;
  const ok = ref && ref.loopId && ref.semanticVersion && ref.packageDigest && ref.packageDigest.digestHex;
  return ok ? [] : [{ code: 'LOOP-LINEAGE-001', severity: 'WARNING', objectId: def.loopId || null, objectType: 'definition', message: `Fork of '${from.loopId}'@${(ref && ref.packageDigest && ref.packageDigest.digestHex) || 'unknown'} is missing parent attribution.` }];
}

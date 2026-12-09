/* package.js: the loop package codec, `.floop.json` (review findings library-01, designer-02, designer-03, parity-01, consumers-01).

   FORMAT  A `.floop.json` file is the JSON-document form of the frozen `.floop` container (floop-container-format.v1): the same
   manifest and the same files, with the ZIP replaced by one JSON object.
     {
       "packageFormat": "floop-json", "packageFormatVersion": 1,
       "manifest": LoopPackageManifest (loop-package-manifest.schema.json),
       "files": { "definition.json": "<fb-loop-canon-1 text of the LoopDefinition v2>",
                  "definition.bpmn": "<BPMN 2.0 XML, derived>", "docs/README.md": "...", "LICENSE": "...", ... }
     }
   Every file value is the file's text (its bytes are the UTF-8 encoding). A reader also accepts a parsed JSON value for a `.json`
   path and takes its fb-loop-canon-1 canonical text as the file. The manifest's packageInventory lists every file with byteLength,
   sha256 and classification; packageContentDigest is floop-container-format.v1's digest over the semanticFile list (digest.js).
   definition.bpmn is a derivedFile: outside the digest, regenerable, and never the source of the loop.

   encodePackage(def, options) -> { text, document, manifest, semanticDigest, packageContentDigest }
     scans the definition first (package-scan.js: export is scanned like import, designer-10), refuses a definition the canonical
     profile cannot write (LOOP-PKG-003) and a network-egress request with no host allowlist (LOOP-PKG-007). No clock is read:
     createdAtUtc is whatever the caller passes (default null), so the same input gives the same bytes.

   decodePackage(input, options) -> { ok, format, definition, manifest, findings, notes, integrity, signatureState,
                                      semanticDigest, packageContentDigest }
     input is the file text or a parsed object, either a `.floop.json` document or a legacy Fonebrew package document
     ({ packageFormat: 'fonebrew-loop-package-document', manifest, definition: <BpmnGraph>, definitionBpmnXml, readme, licenseText }).
     Steps, all before anything is installed (LOOP_IMPORT_ACTIVATION_CONTRACT IMP-001/003); any ERROR rejects the whole package:
       1. the content-safety scan (scanPackage: size, paths, payloads, secrets, invisible Unicode, prompt risk), all-or-nothing;
       2. the manifest: present, schemaVersion major 1, identity, inventory entries, digest shape, egress allowlist (LOOP-PKG-007);
       3. integrity (designer-03): every inventoried file is present and every present file inventoried; each file's byteLength and
          sha256 are recomputed from the bytes carried; each classification is the one the container format gives its path; the
          packageContentDigest is recomputed. A mismatch is LOOP-PKG-003 'declared-digest-mismatch' / 'declared-length-mismatch'.
       4. the definition: definition.json read with the strict fb-loop-canon-1 reader; its loopId and semanticVersion must equal the
          manifest's packageIdentity; definition.bpmn, when present, must be safe XML (no DOCTYPE or ENTITY), and when it disagrees
          with definition.json a `derived-bpmn-stale` note says so (definition.json wins).
       5. the signature: nothing here verifies publisher signatures, so a package that carries a signatureRef is reported as
          SIGNED_UNVERIFIED, never as verified (designer-03); one without is UNSIGNED.
     Legacy packages: definition.json was never carried as bytes (Kotlin embedded the parsed object), so its sha256 is checked
     against the exact bytes Kotlin's org.json wrote (compact, the document's member order, org.json string escaping; both the
     JVM and the Android org.json dialects are tried), and the content digest against Kotlin's computeContentDigest (a compact
     JSON array of {path, sha256, byteLength} objects in org.json member order). The BpmnGraph is then mapped to v2 by
     bpmngraph.js, whose notes say where routing differs from Kotlin.
   Findings use package-scan.js's shape: { code, severity, path, nonDismissible, class, message }.

   Pure and local: no network, no storage, no clock. Nothing here executes package content (LOOP-PKG-004). */
import { canonicalize, parseCanonicalJson, packageContentDigest, classifyPackagePath, semanticDigest, sha256Hex, CanonicalizationError } from './digest.js';
import { scanPackage, scanDefinition, scanText, packageShape, LEGACY_PACKAGE_FORMAT } from './package-scan.js';
import { toBpmn, fromBpmn } from './bpmn.js';
import { mapBpmnGraph } from './bpmngraph.js';
import { ENGINE_VERSION } from './version.js';

export const PACKAGE_FORMAT = 'floop-json';
export const PACKAGE_FORMAT_VERSION = 1;
export const PACKAGE_FILE_EXTENSION = '.floop.json';
export const PACKAGE_MEDIA_TYPE = 'application/vnd.fonebrew.loop-package+json';
export const MANIFEST_SCHEMA_VERSION = '1.0.0';
export const DEFAULT_ENGINE_VERSION_RANGE = `>=${ENGINE_VERSION.split('.')[0]}.0.0 <${Number(ENGINE_VERSION.split('.')[0]) + 1}.0.0`;
const EGRESS = 'fb.network.egress';
const enc = new TextEncoder();

export class PackageError extends Error {
  constructor(message, findings = []) { super(message); this.name = 'PackageError'; this.code = findings[0] ? findings[0].code : 'LOOP-PKG-003'; this.findings = findings; }
}

const ptrEscape = (k) => String(k).replace(/~/g, '~0').replace(/\//g, '~1');
const MESSAGES = {
  'manifest-missing': (d) => `The package has no manifest object${d ? ` (${d})` : ''}.`,
  'manifest-invalid': (d) => `The manifest is not a valid LoopPackageManifest: ${d}.`,
  'unknown-schema-major': (d) => `Manifest schemaVersion '${d}' has a major version this engine does not read (1.x only).`,
  'definition-missing': () => 'The package has no definition.json.',
  'definition-unreadable': (d) => `definition.json cannot be read: ${d}.`,
  'file-not-text': (d) => `File '${d}' is neither text nor a JSON value.`,
  'file-not-in-inventory': (d) => `File '${d}' is carried but not listed in the manifest inventory.`,
  'inventory-file-missing': (d) => `The inventory lists '${d}', which the package does not carry.`,
  'declared-length-mismatch': (d) => `The inventory's byteLength for '${d}' is not the length of the bytes carried.`,
  'declared-digest-mismatch': (d) => `The inventory's sha256 for '${d}' is not the digest of the bytes carried.`,
  'classification-mismatch': (d) => `The inventory classifies '${d}' differently from the container format.`,
  'content-digest-mismatch': () => "The manifest's packageContentDigest is not the digest of the package's semantic files.",
  'identity-mismatch': (d) => `The manifest's packageIdentity does not match definition.json (${d}).`,
  'signature-ref-mismatch': (d) => `signatureRef '${d}' does not match a carried signature file.`,
  'derived-bpmn-unreadable': (d) => `definition.bpmn is not safe, readable BPMN: ${d}.`,
  'egress-allowlist-missing': (d) => `Capability request '${d}' asks for network egress without a destination host allowlist.`,
  'not-a-package': () => 'This is not a loop package (.floop.json).',
};

function collector() {
  const findings = [];
  return {
    findings,
    add(code, cls, path, detail) {
      const severity = code === 'LOOP-PKG-008' ? 'WARNING' : 'ERROR';
      findings.push({ code, severity, path, nonDismissible: code === 'LOOP-PKG-006', class: cls, message: (MESSAGES[cls] || (() => cls))(detail) });
    },
    get ok() { return !findings.some((f) => f.severity === 'ERROR'); },
  };
}

// ───────────────────────── manifest

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** Structural checks of a LoopPackageManifest (loop-package-manifest.schema.json plus LOOP-PKG-007), into the collector. */
function checkManifest(m, col) {
  if (!isObj(m)) { col.add('LOOP-PKG-003', 'manifest-missing', '/manifest'); return false; }
  const sv = typeof m.schemaVersion === 'string' ? m.schemaVersion : null;
  if (!sv || !/^\d+\.\d+\.\d+$/.test(sv)) { col.add('LOOP-PKG-003', 'manifest-invalid', '/manifest/schemaVersion', 'schemaVersion must be a x.y.z string'); return false; }
  if (sv.split('.')[0] !== '1') { col.add('LOOP-PKG-003', 'unknown-schema-major', '/manifest/schemaVersion', sv); return false; }
  const pi = m.packageIdentity;
  if (!isObj(pi) || typeof pi.loopId !== 'string' || !pi.loopId || typeof pi.semanticVersion !== 'string' || !SEMVER.test(pi.semanticVersion)) col.add('LOOP-PKG-003', 'manifest-invalid', '/manifest/packageIdentity', 'packageIdentity needs a loopId and a SemVer semanticVersion');
  if (!isObj(m.compatibilityDeclaration) || typeof m.compatibilityDeclaration.engineVersionRange !== 'string' || !m.compatibilityDeclaration.engineVersionRange) col.add('LOOP-PKG-003', 'manifest-invalid', '/manifest/compatibilityDeclaration', 'compatibilityDeclaration.engineVersionRange is required');
  if (!Array.isArray(m.capabilityRequests)) col.add('LOOP-PKG-003', 'manifest-invalid', '/manifest/capabilityRequests', 'capabilityRequests must be an array');
  else m.capabilityRequests.forEach((c, i) => {
    if (!isObj(c) || typeof c.capabilityId !== 'string') { col.add('LOOP-PKG-003', 'manifest-invalid', `/manifest/capabilityRequests/${i}`, 'a capability request needs a capabilityId'); return; }
    if (c.capabilityId === EGRESS && !(Array.isArray(c.egressAllowlist) && c.egressAllowlist.length && c.egressAllowlist.every((h) => typeof h === 'string' && h))) col.add('LOOP-PKG-007', 'egress-allowlist-missing', `/manifest/capabilityRequests/${i}`, c.capabilityId);
  });
  if (!Array.isArray(m.packageInventory) || !m.packageInventory.length) { col.add('LOOP-PKG-003', 'manifest-invalid', '/manifest/packageInventory', 'packageInventory must list the files'); return false; }
  let shapeOk = true;
  m.packageInventory.forEach((e, i) => {
    if (!isObj(e) || typeof e.path !== 'string' || !Number.isInteger(e.byteLength) || e.byteLength < 0 || typeof e.sha256 !== 'string' || !HEX64.test(e.sha256) || !['semanticFile', 'derivedFile', 'signatureFile'].includes(e.classification)) {
      col.add('LOOP-PKG-003', 'manifest-invalid', `/manifest/packageInventory/${i}`, 'an inventory entry needs path, byteLength, a lowercase hex sha256 and a classification'); shapeOk = false;
    }
  });
  const d = m.packageContentDigest;
  if (!isObj(d) || d.algorithm !== 'SHA-256' || typeof d.digestHex !== 'string' || !HEX64.test(d.digestHex) || !Number.isInteger(d.byteLength)) { col.add('LOOP-PKG-003', 'manifest-invalid', '/manifest/packageContentDigest', 'packageContentDigest must be a SHA-256 IntegrityRef'); shapeOk = false; }
  if (m.signatureRef != null && !(isObj(m.signatureRef) && typeof m.signatureRef.path === 'string' && m.signatureRef.path.startsWith('signatures/') && HEX64.test(String(m.signatureRef.sha256)))) col.add('LOOP-PKG-003', 'manifest-invalid', '/manifest/signatureRef', 'signatureRef needs a signatures/ path and a sha256');
  return shapeOk;
}

const bytesOf = (s) => enc.encode(s);
async function fileFacts(text) { const b = bytesOf(text); return { byteLength: b.length, sha256: await sha256Hex(b) }; }

/** Checks the inventory against the files actually carried. `files` is Map(path -> candidate texts[]): several candidates when the
 *  exact bytes have to be reconstructed (legacy definition.json); the first that matches the declared digest is taken. */
async function checkInventory(manifest, files, col, { verifyClassification = true } = {}) {
  const facts = new Map();
  const inv = manifest.packageInventory;
  const listed = new Set();
  for (let i = 0; i < inv.length; i++) {
    const e = inv[i], at = `/manifest/packageInventory/${i}`;
    listed.add(e.path);
    if (e.path === 'manifest.json') continue; // the manifest cannot carry its own digest
    if (verifyClassification && e.classification !== classifyPackagePath(e.path)) col.add('LOOP-PKG-003', 'classification-mismatch', at, e.path);
    const cands = files.get(e.path);
    if (!cands) { col.add('LOOP-PKG-003', 'inventory-file-missing', at, e.path); continue; }
    let hit = null, lenOk = false;
    for (const t of cands) {
      const f = await fileFacts(t);
      if (f.byteLength === e.byteLength) lenOk = true;
      if (f.sha256 === e.sha256 && f.byteLength === e.byteLength) { hit = { ...f, text: t }; break; }
    }
    if (!hit) {
      col.add('LOOP-PKG-003', lenOk ? 'declared-digest-mismatch' : 'declared-length-mismatch', at, e.path);
      continue;
    }
    facts.set(e.path, hit);
  }
  for (const p of files.keys()) if (!listed.has(p)) col.add('LOOP-PKG-003', 'file-not-in-inventory', `/files/${ptrEscape(p)}`, p);
  return facts;
}

function signatureState(manifest, facts, col) {
  if (manifest.signatureRef == null) return 'UNSIGNED';
  const f = facts.get(manifest.signatureRef.path);
  if (!f || f.sha256 !== manifest.signatureRef.sha256) col.add('LOOP-PKG-003', 'signature-ref-mismatch', '/manifest/signatureRef', manifest.signatureRef.path);
  return 'SIGNED_UNVERIFIED';
}

// ───────────────────────── encode

/**
 * Build a `.floop.json` package for a LoopDefinition v2.
 * options: { readme, licenseText, license (SPDX id or null), producer: { name, version, instanceId? }, createdAtUtc (ISO string
 *   or null), sourceDraftRevision, capabilityRequests ([{ capabilityId, justification?, egressAllowlist? }]; default: one request per
 *   def.requiredCapabilities), egressAllowlist (hosts for an fb.network.egress request the default list creates),
 *   engineVersionRange, bpmn (default true: include the derived definition.bpmn), limits (scan limits) }
 * Throws PackageError (with findings) when the scan finds an ERROR, the definition breaks fb-loop-canon-1, or egress has no allowlist.
 */
export async function encodePackage(def, options = {}) {
  if (!isObj(def) || !Array.isArray(def.nodes)) throw new PackageError('encodePackage needs a LoopDefinition v2', [{ code: 'LOOP-PKG-003', severity: 'ERROR', path: '', nonDismissible: false, class: 'not-a-loop', message: 'This is not a loop definition.' }]);
  const scan = scanDefinition(def, { limits: options.limits, basePath: `/files/${ptrEscape('definition.json')}` });
  const extraScans = [];
  if (options.readme) extraScans.push(...scanText(options.readme, `/files/${ptrEscape('docs/README.md')}`).findings);
  if (options.licenseText) extraScans.push(...scanText(options.licenseText, '/files/LICENSE').findings);
  const scanErrors = [...scan.findings, ...extraScans].filter((f) => f.severity === 'ERROR');
  if (scanErrors.length) throw new PackageError(`the loop failed the export safety scan (${scanErrors.map((f) => f.code).join(', ')})`, scanErrors);
  let definitionText;
  try { definitionText = canonicalize(def); } catch (e) {
    if (e instanceof CanonicalizationError) throw new PackageError(e.message, [{ code: e.code, severity: 'ERROR', path: `/files/${ptrEscape('definition.json')}${e.path || ''}`, nonDismissible: false, class: 'canonicalization', message: e.message }]);
    throw e;
  }
  const files = { 'definition.json': definitionText };
  // from the canonical text, so the derived file depends only on the loop, not on the member order of the object passed in
  if (options.bpmn !== false) files['definition.bpmn'] = toBpmn(parseCanonicalJson(definitionText));
  if (options.readme && String(options.readme).trim()) files['docs/README.md'] = String(options.readme);
  if (options.licenseText && String(options.licenseText).trim()) files.LICENSE = String(options.licenseText);

  const inventory = [];
  for (const path of Object.keys(files)) inventory.push({ path, ...(await fileFacts(files[path])), classification: classifyPackagePath(path) });
  const pcd = await packageContentDigest(inventory.map((e) => ({ path: e.path, content: files[e.path], classification: e.classification })));
  const caps = Array.isArray(options.capabilityRequests) ? options.capabilityRequests.map((c) => ({ ...c }))
    : (Array.isArray(def.requiredCapabilities) ? def.requiredCapabilities : []).map((id) => ({ capabilityId: id, justification: null, egressAllowlist: id === EGRESS ? [...(options.egressAllowlist || [])] : [] }));
  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    packageIdentity: { loopId: def.loopId, semanticVersion: def.semanticVersion },
    capabilityRequests: caps,
    compatibilityDeclaration: { engineVersionRange: options.engineVersionRange || DEFAULT_ENGINE_VERSION_RANGE },
    packageInventory: inventory,
    packageContentDigest: { algorithm: pcd.algorithm, digestHex: pcd.digestHex, byteLength: pcd.byteLength },
    signatureRef: null,
    license: options.license ?? (def.licenseRef && typeof def.licenseRef.spdxId === 'string' && def.licenseRef.spdxId !== 'NOASSERTION' ? def.licenseRef.spdxId : null),
    provenance: {
      producer: { name: (options.producer && options.producer.name) || 'asoc-loop-engine', version: (options.producer && options.producer.version) || ENGINE_VERSION, instanceId: (options.producer && options.producer.instanceId) ?? null },
      sourceDraftRevision: options.sourceDraftRevision ?? null,
      createdAtUtc: options.createdAtUtc ?? null,
    },
  };
  const col = collector();
  checkManifest(manifest, col);
  if (!col.ok) throw new PackageError(col.findings.map((f) => f.message).join(' '), col.findings);
  const document = { packageFormat: PACKAGE_FORMAT, packageFormatVersion: PACKAGE_FORMAT_VERSION, manifest, files };
  return { text: JSON.stringify(document, null, 2) + '\n', document, manifest, semanticDigest: (await semanticDigest(def)).digest, packageContentDigest: manifest.packageContentDigest };
}

// ───────────────────────── decode

function parseInput(input, col) {
  if (typeof input !== 'string') return input;
  try { return JSON.parse(input); } catch (e) { col.add('LOOP-PKG-003', 'not-a-package', '', e.message); return null; }
}

/** Read a `.floop.json` or legacy Fonebrew package. Never throws for bad input; see the header for the result. */
export async function decodePackage(input, options = {}) {
  const result = { ok: false, format: null, definition: null, manifest: null, findings: [], notes: [], integrity: null, signatureState: null, semanticDigest: null, packageContentDigest: null };
  const scan = scanPackage(input, { limits: options.limits });
  result.findings.push(...scan.findings);
  if (!scan.ok) return result;
  const col = collector();
  const doc = parseInput(input, col);
  const shape = doc == null ? null : packageShape(doc);
  if (shape !== 'floop-json' && shape !== 'legacy-package') {
    col.add('LOOP-PKG-003', 'not-a-package', '');
    result.findings.push(...col.findings);
    return result;
  }
  result.format = shape === 'legacy-package' ? 'legacy-package' : PACKAGE_FORMAT;
  result.manifest = doc.manifest ?? null;
  const manifestOk = checkManifest(doc.manifest, col);
  if (shape === 'floop-json') await decodeFloopJson(doc, col, result, manifestOk);
  else await decodeLegacy(doc, col, result, manifestOk, options);
  result.findings.push(...col.findings);
  result.ok = !result.findings.some((f) => f.severity === 'ERROR') && result.definition != null;
  if (!result.ok) result.definition = null;
  return result;
}

async function decodeFloopJson(doc, col, result, manifestOk) {
  if (doc.packageFormatVersion != null && doc.packageFormatVersion !== PACKAGE_FORMAT_VERSION) { col.add('LOOP-PKG-003', 'manifest-invalid', '/packageFormatVersion', `packageFormatVersion ${doc.packageFormatVersion} is not ${PACKAGE_FORMAT_VERSION}`); return; }
  if (!isObj(doc.files)) { col.add('LOOP-PKG-003', 'definition-missing', '/files'); return; }
  const files = new Map();
  for (const [path, v] of Object.entries(doc.files)) {
    if (typeof v === 'string') files.set(path, [v]);
    else if (path.endsWith('.json') && v !== undefined) {
      try { files.set(path, [canonicalize(v)]); } catch (e) { col.add('LOOP-PKG-003', 'definition-unreadable', `/files/${ptrEscape(path)}${e.path || ''}`, e.message); }
    } else col.add('LOOP-PKG-003', 'file-not-text', `/files/${ptrEscape(path)}`, path);
  }
  if (!files.has('definition.json')) { col.add('LOOP-PKG-003', 'definition-missing', '/files'); return; }
  if (!manifestOk) return;
  const facts = await checkInventory(doc.manifest, files, col);
  if (!doc.manifest.packageInventory.some((e) => e.path === 'definition.json' && e.classification === 'semanticFile')) col.add('LOOP-PKG-003', 'manifest-invalid', '/manifest/packageInventory', 'the inventory must list definition.json as a semanticFile');
  let pcd = null;
  try {
    pcd = await packageContentDigest(doc.manifest.packageInventory.filter((e) => e.path !== 'manifest.json' && files.has(e.path)).map((e) => ({ path: e.path, content: files.get(e.path)[0], classification: e.classification })));
  } catch (e) { col.add('LOOP-PKG-003', 'content-digest-mismatch', '/manifest/packageInventory', e.message); }
  const declared = doc.manifest.packageContentDigest;
  if (pcd && (pcd.digestHex !== declared.digestHex || pcd.byteLength !== declared.byteLength)) col.add('LOOP-PKG-003', 'content-digest-mismatch', '/manifest/packageContentDigest');
  result.packageContentDigest = pcd ? { algorithm: pcd.algorithm, digestHex: pcd.digestHex, byteLength: pcd.byteLength } : null;
  result.integrity = { inventory: [...facts.keys()].sort(), verified: true, contentDigest: !!pcd && pcd.digestHex === declared.digestHex };
  result.signatureState = signatureState(doc.manifest, facts, col);
  let def;
  try { def = parseCanonicalJson(files.get('definition.json')[0]); } catch (e) {
    col.add('LOOP-PKG-003', 'definition-unreadable', `/files/${ptrEscape('definition.json')}${e.path || ''}`, e.message); return;
  }
  if (!isObj(def)) { col.add('LOOP-PKG-003', 'definition-unreadable', `/files/${ptrEscape('definition.json')}`, 'not a JSON object'); return; }
  checkIdentity(doc.manifest, def, col);
  if (files.has('definition.bpmn')) {
    try {
      const back = fromBpmn(files.get('definition.bpmn')[0]);
      let same = false;
      try { same = (await semanticDigest(back.definition)).digest === (await semanticDigest(def)).digest; } catch { same = false; }
      if (!same) result.notes.push({ class: 'derived-bpmn-stale', objectId: 'definition.bpmn', message: 'definition.bpmn does not describe the same loop as definition.json; definition.json is the loop (the BPMN is derived and is regenerated on export).' });
    } catch (e) {
      col.add('LOOP-PKG-003', 'derived-bpmn-unreadable', `/files/${ptrEscape('definition.bpmn')}`, e.message);
    }
  }
  try { result.semanticDigest = (await semanticDigest(def)).digest; } catch (e) { col.add('LOOP-PKG-003', 'definition-unreadable', `/files/${ptrEscape('definition.json')}${e.path || ''}`, e.message); return; }
  result.definition = def;
}

function checkIdentity(manifest, def, col) {
  const pi = manifest.packageIdentity || {};
  const diffs = [];
  if (pi.loopId !== def.loopId) diffs.push(`loopId '${pi.loopId}' vs '${def.loopId}'`);
  if (pi.semanticVersion !== def.semanticVersion) diffs.push(`semanticVersion '${pi.semanticVersion}' vs '${def.semanticVersion}'`);
  if (diffs.length) col.add('LOOP-PKG-003', 'identity-mismatch', '/manifest/packageIdentity', diffs.join(', '));
}

// ───────────────────────── legacy Fonebrew package document (read only)

const hex4 = (c) => c.toString(16).padStart(4, '0');
/** org.json string quoting. 'jvm': org.json's JSONObject.quote (escapes '/' only after '<', and U+0080-U+009F, U+2000-U+20FF);
 *  'android': Android's JSONStringer (escapes every '/', and only C0 controls besides the named escapes). */
function orgQuote(s, dialect) {
  let out = '"', prev = '';
  for (const c of String(s)) {
    const code = c.codePointAt(0);
    if (c === '"' || c === '\\') out += '\\' + c;
    else if (c === '/') out += dialect === 'android' || prev === '<' ? '\\/' : '/';
    else if (c === '\b') out += '\\b';
    else if (c === '\t') out += '\\t';
    else if (c === '\n') out += '\\n';
    else if (c === '\f') out += '\\f';
    else if (c === '\r') out += '\\r';
    else if (code < 0x20) out += '\\u' + hex4(code);
    else if (dialect === 'jvm' && ((code >= 0x80 && code < 0xA0) || (code >= 0x2000 && code < 0x2100))) out += '\\u' + hex4(code);
    else out += c;
    prev = c;
  }
  return out + '"';
}
/** org.json writes a whole double without its '.0' (both dialects); other numbers as the shortest round-trip text, which is what
 *  Double.toString gives for the coordinates and counts these documents hold (it differs only in exponent notation). */
const orgNumber = (n) => String(n);
/** Compact org.json text of a parsed value, members in the order given (the document's own order, which is the order org.json
 *  wrote both the pretty document and the compact definition.json in). `keyOrder(keys)` may reorder an object's members. */
function orgJson(v, dialect, keyOrder = (ks) => ks) {
  if (v === null) return 'null';
  if (typeof v === 'string') return orgQuote(v, dialect);
  if (typeof v === 'number') return orgNumber(v);
  if (typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return '[' + v.map((x) => orgJson(x, dialect, keyOrder)).join(',') + ']';
  return '{' + keyOrder(Object.keys(v)).map((k) => orgQuote(k, dialect) + ':' + orgJson(v[k], dialect, keyOrder)).join(',') + '}';
}

/** Kotlin LoopPackageCodec.computeContentDigest over semanticFile entries, in the two org.json member orders seen in the wild
 *  (JVM HashMap: path, sha256, byteLength; Android LinkedHashMap: insertion order path, byteLength, sha256). */
async function legacyContentDigests(inventory) {
  const semantic = inventory.filter((e) => e.classification === 'semanticFile').slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const out = [];
  for (const [dialect, order] of [['jvm', ['path', 'sha256', 'byteLength']], ['android', ['path', 'byteLength', 'sha256']]]) {
    const text = '[' + semantic.map((e) => '{' + order.map((k) => orgQuote(k, dialect) + ':' + orgJson(e[k], dialect)).join(',') + '}').join(',') + ']';
    out.push({ dialect, digestHex: await sha256Hex(text), byteLength: bytesOf(text).length });
  }
  return out;
}

async function decodeLegacy(doc, col, result, manifestOk, options) {
  const g = doc.definition;
  if (!isObj(g)) { col.add('LOOP-PKG-003', 'definition-missing', '/definition'); return; }
  if (!manifestOk) return;
  const files = new Map();
  files.set('definition.json', [orgJson(g, 'jvm'), orgJson(g, 'android')]);
  if (typeof doc.definitionBpmnXml === 'string') files.set('definition.bpmn', [doc.definitionBpmnXml]);
  if (typeof doc.readme === 'string' && doc.readme.trim()) files.set('docs/README.md', [doc.readme]);
  if (typeof doc.licenseText === 'string' && doc.licenseText.trim()) files.set('LICENSE', [doc.licenseText]);
  const facts = await checkInventory(doc.manifest, files, col);
  const declared = doc.manifest.packageContentDigest;
  const cands = await legacyContentDigests(doc.manifest.packageInventory);
  const hit = cands.find((c) => c.digestHex === declared.digestHex && c.byteLength === declared.byteLength);
  if (!hit) col.add('LOOP-PKG-003', 'content-digest-mismatch', '/manifest/packageContentDigest');
  result.packageContentDigest = { algorithm: 'SHA-256', digestHex: declared.digestHex, byteLength: declared.byteLength };
  result.integrity = { inventory: [...facts.keys()].sort(), verified: true, contentDigest: !!hit, legacyDialect: hit ? hit.dialect : null };
  result.signatureState = signatureState(doc.manifest, facts, col);
  if (files.has('definition.bpmn')) {
    try { fromBpmn(doc.definitionBpmnXml); } catch (e) { col.add('LOOP-PKG-003', 'derived-bpmn-unreadable', '/definitionBpmnXml', e.message); }
  }
  if (!Array.isArray(g.nodes) || !Array.isArray(g.edges ?? [])) { col.add('LOOP-PKG-003', 'definition-unreadable', '/definition', 'not a BpmnGraph'); return; }
  const pi = doc.manifest.packageIdentity;
  const { definition, notes } = mapBpmnGraph(g, {
    objective: g.objective, loopId: pi.loopId, semanticVersion: pi.semanticVersion, license: doc.manifest.license || null,
    sourceLocation: 'legacy-floop-json', initiatingPrincipal: options.initiatingPrincipal,
  });
  result.notes.push(...notes);
  try { result.semanticDigest = (await semanticDigest(definition)).digest; } catch (e) { col.add('LOOP-PKG-003', 'definition-unreadable', '/definition', e.message); return; }
  result.definition = definition;
}

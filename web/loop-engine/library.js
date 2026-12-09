/* library.js: the loops an app has (the ones it ships, the ones a person made or imported) and the record of what has run, plus the one
   file format loops travel in. No DOM; storage is injected ({ get(key) -> string|null, set(key, string) }), so any app can keep it where it
   keeps its own settings. Loops are LoopDefinition v2 objects; nothing here changes their shape.

   FILE FORMAT. A loop file is either a bare LoopDefinition v2 (one loop) or the bundle
     { "format": "asoc.loops", "formatVersion": 1, "loops": [ LoopDefinition v2, ... ] }
   A bare array of definitions is also read. Anything else is refused with the reason. */
import { validateLoop, nameOf, slug } from './designer.js';

export const BUNDLE_FORMAT = 'asoc.loops';
export const BUNDLE_VERSION = 1;
const clone = (o) => JSON.parse(JSON.stringify(o));

/** Text of one loop (bare) or several (bundle). */
export function exportLoops(defs) { return JSON.stringify(defs.length === 1 ? defs[0] : { format: BUNDLE_FORMAT, formatVersion: BUNDLE_VERSION, loops: defs }, null, 2); }

/**
 * Loops out of imported text or an object. Every loop is validated with `validate(def)` (default: validateLoop with `kinds`); ones that fail
 * are returned in `rejected` with the reasons and left out. An id that clashes with `existingIds` gets "-2", "-3". Imported loops are
 * marked `provenance.imported` and are never "built-in". Returns { loops, rejected: [{ name, errors }] }.
 */
export function importLoops(input, { existingIds = [], kinds = null, validate = null } = {}) {
  let j; try { j = typeof input === 'string' ? JSON.parse(input) : input; } catch (e) { return { loops: [], rejected: [{ name: 'file', errors: ['this is not JSON: ' + e.message] }] }; }
  if (j && typeof j === 'object' && !Array.isArray(j) && j.format !== undefined && j.format !== BUNDLE_FORMAT) return { loops: [], rejected: [{ name: 'file', errors: [`this is a "${j.format}" file, not a loop file`] }] };
  if (j && j.formatVersion !== undefined && j.formatVersion > BUNDLE_VERSION) return { loops: [], rejected: [{ name: 'file', errors: [`this file is loop format version ${j.formatVersion}; this app reads up to ${BUNDLE_VERSION}`] }] };
  const list = Array.isArray(j) ? j : Array.isArray(j && j.loops) ? j.loops : [j];
  const used = new Set(existingIds), loops = [], rejected = [], check = validate || ((d) => validateLoop(d, kinds));
  for (const raw of list) {
    const def = clone(raw || {}), nm = (def && (def.name || def.loopId)) || 'loop', v = check(def);
    if (!v.ok) { rejected.push({ name: nm, errors: v.errors }); continue; }
    let id = String(def.loopId || 'imported.' + slug(nm)).slice(0, 80), n = 2; const root = id; while (used.has(id)) id = `${root}-${n++}`;
    def.loopId = id; used.add(id); def.provenance = { ...(def.provenance || {}), imported: true, initiatingPrincipal: 'user:local' }; loops.push(def);
  }
  return { loops, rejected };
}

/** A library over injected storage. `builtins` are definitions the app ships (read-only). */
export function createLibrary({ storage, builtins = [], kinds = null, validate = null, keys = {} }) {
  const kLoops = keys.loops || 'loops', kRuns = keys.runs || 'looprun', check = validate || ((d) => validateLoop(d, kinds));
  const read = (k, d) => { try { const v = JSON.parse(storage.get(k) || 'null'); return v == null ? d : v; } catch (_) { return d; } };
  const write = (k, v) => { try { storage.set(k, JSON.stringify(v)); } catch (_) { /* storage full or blocked: the library works for this visit */ } };
  let mine = read(kLoops, []), runs = read(kRuns, []);
  const builtinIds = new Set(builtins.map((l) => l.loopId));
  const lib = {
    /** [{ def, source: 'built-in' | 'yours' | 'imported', stats: { runs, ok, last } }] */
    list() {
      const all = [...builtins.map((def) => ({ def, source: 'built-in' })), ...mine.map((def) => ({ def, source: def.provenance && def.provenance.imported ? 'imported' : 'yours' }))];
      return all.map((x) => { const r = runs.filter((e) => e.loopId === x.def.loopId); return { ...x, stats: { runs: r.length, ok: r.filter((e) => e.ok).length, last: r.length ? r[r.length - 1] : null } }; });
    },
    get: (id) => [...builtins, ...mine].find((l) => l.loopId === id) || null,
    isBuiltin: (id) => builtinIds.has(id),
    save(def) { const v = check(def); if (!v.ok) throw new Error(v.errors[0]); if (builtinIds.has(def.loopId)) throw new Error('built-in loops cannot be changed: duplicate it first'); const i = mine.findIndex((l) => l.loopId === def.loopId); if (i >= 0) mine[i] = clone(def); else mine.push(clone(def)); write(kLoops, mine); return def; },
    duplicate(id, name) { const src = lib.get(id); if (!src) throw new Error('no such loop'); const d = clone(src); d.name = name || nameOf(src) + ' copy'; d.loopId = 'user.' + slug(d.name) + '-' + Date.now().toString(36); d.provenance = { ...(d.provenance || {}), imported: false, copiedFrom: id, initiatingPrincipal: 'user:local' }; return lib.save(d); },
    /** An unsaved copy to start a new loop from. */
    draft(id, name = 'New loop') { const src = lib.get(id); if (!src) throw new Error('no such loop'); const d = clone(src); d.name = name; d.loopId = 'user.' + slug(name) + '-' + Date.now().toString(36); d.provenance = { sourceLocation: 'canvas', projectRevision: 'n/a', initiatingPrincipal: 'user:local', copiedFrom: id }; return d; },
    remove(id) { if (builtinIds.has(id)) throw new Error('built-in loops cannot be removed'); mine = mine.filter((l) => l.loopId !== id); write(kLoops, mine); },
    importText(text) { const r = importLoops(text, { existingIds: [...builtinIds, ...mine.map((l) => l.loopId)], kinds, validate }); mine.push(...r.loops); if (r.loops.length) write(kLoops, mine); return r; },
    exportMine: () => exportLoops(mine),
    /** Record a finished run: a summary only (never the project); the last 100 are kept. */
    record(e) { const { loopId, goal, state, ok, rounds, score, tokens, cost, reason } = e; runs.push({ at: Date.now(), loopId, goal: String(goal || '').slice(0, 200), state, ok: !!ok, rounds, score, tokens, cost, reason: String(reason || '').slice(0, 200) }); runs = runs.slice(-100); write(kRuns, runs); },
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
import { decodePackage as decodeLoopPackage, encodePackage as encodeLoopPackage, PACKAGE_FILE_EXTENSION as LOOP_PACKAGE_EXTENSION } from './package.js';
import { fromBpmn as loopFromBpmn } from './bpmn.js';
import { isBpmnGraph as looksLikeBpmnGraph, mapBpmnGraph as mapLegacyGraph } from './bpmngraph.js';
import { scanDefinition as scanLoopDefinition, packageShape as loopPackageShape, DEFAULT_SCAN_LIMITS as LOOP_SCAN_LIMITS } from './package-scan.js';

export async function importAny(text, name = '', options = {}) {
  const fileName = String(name || '');
  const base = { format: null, notes: [], findings: [], package: null };
  const refuse = (format, errors, findings = [], notes = []) => ({ loops: [], rejected: [{ name: fileName || 'file', stage: 'package', code: (findings.find((f) => f.severity === 'ERROR') || {}).code || null, errors }], alreadyInstalled: [], ...base, format, findings, notes });
  const hand = (def, extra) => {
    const r = options.library ? options.library.importText(JSON.stringify(def)) : importLoops(def, options);
    return { alreadyInstalled: [], ...r, ...base, ...extra };
  };
  const input = typeof text === 'string' ? text : JSON.stringify(text);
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
  try { doc = JSON.parse(input); } catch (e) { return refuse(null, ['this is neither JSON nor BPMN XML: ' + e.message]); }
  const shape = loopPackageShape(doc);
  if (shape === 'floop-json' || shape === 'legacy-package') {
    const r = await decodeLoopPackage(input, options);
    const pkg = { manifest: r.manifest, semanticDigest: r.semanticDigest, packageContentDigest: r.packageContentDigest, signatureState: r.signatureState, integrity: r.integrity };
    if (!r.ok) return { ...refuse(r.format, r.findings.filter((f) => f.severity === 'ERROR').map((f) => `${f.code}: ${f.message}`), r.findings, r.notes), package: pkg };
    return hand(r.definition, { format: r.format, notes: r.notes, findings: r.findings, package: pkg });
  }
  if (shape === 'definition' && looksLikeBpmnGraph(doc)) {
    const { definition, notes } = mapLegacyGraph(doc, { initiatingPrincipal: options.initiatingPrincipal });
    return scanOrRefuse('bpmngraph', definition, notes) || hand(definition, { format: 'bpmngraph', notes });
  }
  return { alreadyInstalled: [], ...(options.library ? options.library.importText(input) : importLoops(input, options)), ...base, format: 'loop-file' };
}

/** A `.floop.json` package for one loop: { fileName, text, manifest, semanticDigest, packageContentDigest }. Options as
 *  package.js encodePackage (readme, licenseText, license, producer, createdAtUtc, capabilityRequests, egressAllowlist, bpmn).
 *  Throws PackageError when the loop fails the export scan or cannot be written canonically. */
export async function exportPackage(def, options = {}) {
  const r = await encodeLoopPackage(def, options);
  const stem = String(def.loopId || 'loop').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'loop';
  return { fileName: `${stem}${LOOP_PACKAGE_EXTENSION}`, text: r.text, manifest: r.manifest, semanticDigest: r.semanticDigest, packageContentDigest: r.packageContentDigest };
}

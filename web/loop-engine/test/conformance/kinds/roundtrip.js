// roundtrip: a loop through the library or a codec and back. Each input names its `op`; an unknown op throws (the vector fails).
//
// op "library" (WP-11): a script of library steps against a fresh in-memory library.
//   input { op: 'library', builtins?: [LoopDefinition v2], profile?: profileFromServers input (no profile: compatibility is not
//           evaluated), principal?, steps: [step] }
//   steps (a loopId written "$name" is the id a previous fork step stored with `as: "name"`):
//     { do: 'import', file: <parsed loop file> | text: <string> }      -> { loops: ['id@ver'], rejected: [{ stage, code }], alreadyInstalled: ['id@ver'] }
//     { do: 'edit', loopId, set: { field: value } }                  -> save the stored definition with top-level fields replaced:
//                                                                       { saved: 'id@ver' } or { error: code }
//     { do: 'fork', loopId, reason?, as? }                           -> { parent: 'id@ver', parentDigestMatches, lineageSchemaValid, source, state, readOnly }
//     { do: 'trigger' | 'retire', loopId }                           -> { state } or { error: code }
//     { do: 'entry', loopId, version? }                              -> { source, state, readOnly, version, installationSchemaValid } or { missing: true }
//     { do: 'checkRun', loopId }                                     -> { ok, outcome, nodes: [nodeId] }
//     { do: 'remove', loopId, version? }                            -> { removed: true } or { error: code }
//     { do: 'get', loopId, version? }                                -> { version, objective, builtin } or { missing: true }
//     { do: 'mutateReturned', loopId }                               -> mutates what get() and list() return, then
//                                                                       { unchanged } (the library's own copy is untouched)
//     { do: 'installEdited', file, set }                             -> previewImport(file), then the candidate's definition (and the
//                                                                       preview's copy) get the top-level fields in `set`, then install():
//                                                                       { loops: ['id@ver'], rejected: [{ stage, code }], storedDigestIsOwn }
//     { do: 'exportImport' }                                         -> exports every non-built-in loop and imports the file into a fresh
//                                                                       library with the same built-ins and profile:
//                                                                       { loops: ['id@ver'], semanticDigestsEqual, definitionsEqual }
//   ->  { steps: [observation per step] }
// ops package, decode, bpmn, bpmnRead, bpmngraph, importAny (WP-12): the codec table in ../roundtrip-codec.js.
import { createLibrary, exportLoops } from '../../../library.js';
import { profileFromServers } from '../../../compat.js';
import { forkLineageIssues, installationIssues, releaseIdentity } from '../../../lineage.js';
import { CODEC_OPS } from '../roundtrip-codec.js';

const mem = () => { const m = new Map(); return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v) }; };
const tag = (d) => `${d.loopId}@${d.semanticVersion}`;
const clock = () => { let t = Date.UTC(2026, 0, 1); return () => (t += 1000); };

// input.stored (optional): library entries already in storage (key 'loops.v2') before the library opens, e.g. rows written by an
// older library; their `identity` is computed here when absent.
function libraryScript({ builtins = [], profile, principal, steps = [], stored = null }) {
  const storage = () => { const m = mem(); if (stored) m.set('loops.v2', JSON.stringify(stored.map((e) => ({ v: 2, entryId: 'entry_' + e.def.loopId, lineage: null, contributions: [], createdAt: 0, updatedAt: 0, ...e })))); return m; };
  let first = true;
  const make = () => createLibrary({ storage: first ? (first = false, storage()) : mem(), builtins, profile: profile ? profileFromServers(profile) : null, principal, now: clock() });
  const lib = make(), alias = {};
  const id = (x) => (typeof x === 'string' && x.startsWith('$') ? alias[x.slice(1)] : x);
  const err = (f) => { try { return f(); } catch (e) { return { error: e.code || e.name }; } };
  const out = [];
  for (const s of steps) {
    switch (s.do) {
      case 'import': {
        const r = lib.importText(s.text !== undefined ? s.text : JSON.stringify(s.file));
        out.push({ loops: r.loops.map(tag), rejected: r.rejected.map((x) => ({ stage: x.stage, code: x.code || null })), alreadyInstalled: r.alreadyInstalled.map(tag) });
        break;
      }
      case 'edit': out.push(err(() => ({ saved: tag(lib.save({ ...lib.get(id(s.loopId)), ...s.set })) }))); break;
      case 'fork': {
        const d = lib.fork(id(s.loopId), { reason: s.reason }); if (s.as) alias[s.as] = d.loopId;
        const e = lib.entry(d.loopId), parent = lib.entry(id(s.loopId), d.provenance.forkedFrom.semanticVersion);
        out.push({ parent: `${d.provenance.forkedFrom.loopId}@${d.provenance.forkedFrom.semanticVersion}`, parentDigestMatches: !!parent && JSON.stringify(parent.identity.packageDigest) === JSON.stringify(e.lineage.parentReleaseRef.packageDigest), lineageSchemaValid: forkLineageIssues(e.lineage).length === 0, source: e.source, state: e.state, readOnly: e.readOnly });
        break;
      }
      case 'trigger': case 'retire': out.push(err(() => ({ state: lib[s.do](id(s.loopId)) }))); break;
      case 'entry': {
        const e = lib.entry(id(s.loopId), s.version);
        out.push(e ? { source: e.source, state: e.state, readOnly: e.readOnly, version: e.def.semanticVersion, installationSchemaValid: e.installation ? installationIssues(e.installation).length === 0 : null } : { missing: true });
        break;
      }
      case 'checkRun': { const r = lib.checkRun(id(s.loopId)); out.push({ ok: r.ok, outcome: r.compat ? r.compat.outcome : null, nodes: r.def ? r.def.nodes.map((n) => n.nodeId) : [] }); break; }
      case 'exportImport': {
        const mine = lib.list({ source: ['yours', 'imported'] }), other = make(), r = other.importText(exportLoops(mine.map((x) => x.def)));
        out.push({
          loops: r.loops.map(tag),
          semanticDigestsEqual: mine.every((x) => { const y = other.entry(x.def.loopId, x.def.semanticVersion); return !!y && y.identity.semanticDigest === x.identity.semanticDigest; }),
          definitionsEqual: mine.every((x) => JSON.stringify(other.get(x.def.loopId, x.def.semanticVersion)) === JSON.stringify(x.def)),
        });
        break;
      }
      case 'remove': out.push(err(() => { lib.remove(id(s.loopId), s.version); return { removed: true }; })); break;
      case 'get': { const d = lib.get(id(s.loopId), s.version); out.push(d ? { version: d.semanticVersion, objective: d.objective, builtin: lib.isBuiltin(id(s.loopId)) } : { missing: true }); break; }
      case 'mutateReturned': {
        const before = JSON.stringify(lib.get(id(s.loopId)));
        try { const d = lib.get(id(s.loopId)); d.objective = 'MUTATED'; d.nodes.length = 0; } catch (_) { /* a frozen copy is fine too */ }
        try { for (const r of lib.list()) if (r.def.loopId === id(s.loopId)) { r.def.objective = 'MUTATED'; r.def.nodes.length = 0; } } catch (_) { /* idem */ }
        out.push({ unchanged: JSON.stringify(lib.get(id(s.loopId))) === before });
        break;
      }
      case 'installEdited': {
        const p = lib.previewImport(JSON.stringify(s.file));
        for (const c of p.candidates) Object.assign(c.def, s.set);
        for (const d of p.loops) Object.assign(d, s.set);
        const r = lib.install(p.candidates);
        out.push({ loops: r.installed.map(tag), rejected: r.rejected.map((x) => ({ stage: x.stage, code: x.code || null })),
          storedDigestIsOwn: r.installed.every((d) => { const e = lib.entry(d.loopId, d.semanticVersion); return !!e && e.identity.semanticDigest === releaseIdentity(e.def).semanticDigest; }) });
        break;
      }
      default: throw new Error(`roundtrip library: unknown step "${s.do}"`);
    }
  }
  return { steps: out };
}

export async function run(input) {
  if (input.op === 'library') return libraryScript(input);
  const op = CODEC_OPS[input.op];
  if (!op) throw new Error(`roundtrip: unknown op "${input.op}"`);
  return op(input);
}

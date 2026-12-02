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

// Designs as data: how one is written as files Git can compare line by line, what differs between two, and how two that grew from one
// come together. An app describes its design as sets of things with ids; everything here works on that and knows nothing of what they are.
//   model: { setName: Map(id, thing) }. A plain group of settings is a set with one thing, ''.
//   app.sets: { setName: { whole: true } } when a thing is one value and never merged field by field.
const sorted = (v) => { if (Array.isArray(v)) return v.map(sorted); if (v && typeof v === 'object') { const o = {}, k = Object.keys(v).sort(), first = ['id', 'type', 'op', 'name'].filter((x) => x in v); for (const x of [...first, ...k.filter((y) => !first.includes(y))]) if (v[x] !== undefined) o[x] = sorted(v[x]); return o; } return v; };
/** The same data always gives the same text: keys in one order, id and type first. */
export const line = (v) => JSON.stringify(sorted(v)) ?? 'null';
export const same = (a, b) => a === b || line(a) === line(b);
/** A list with one thing to a line, so that one changed thing is one changed line. The comma leads, or a thing added at the end would touch the line above it too. */
export const rows = (list) => (list.length ? '[\n ' + list.map(line).join('\n,') + '\n]\n' : '[]\n');
/** Settings with one key to a line. */
export const lines = (o) => { const s = sorted(o), k = Object.keys(s); return k.length ? '{\n' + k.map((x) => `${JSON.stringify(x)}: ${JSON.stringify(s[x])}`).join(',\n') + '\n}\n' : '{}\n'; };

/** What differs from a to b: [{ set, id, kind: added | removed | changed, a, b, keys }]. */
export function differ(a, b) {
  const out = []; for (const set of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const A = a[set] || new Map(), B = b[set] || new Map();
    for (const [id, x] of A) { const y = B.get(id); if (y === undefined) out.push({ set, id, kind: 'removed', a: x }); else if (!same(x, y)) out.push({ set, id, kind: 'changed', a: x, b: y, keys: keysOf(x, y).filter((k) => !same(x[k], y[k])) }); }
    for (const [id, y] of B) if (!A.has(id)) out.push({ set, id, kind: 'added', b: y });
  } return out;
}
const plain = (x) => x && typeof x === 'object' && !Array.isArray(x), keysOf = (...l) => [...new Set(l.flatMap((x) => (plain(x) ? Object.keys(x) : [])))];

/**
 * Brings `theirs` into `ours`; both came from `base`. A change on one side is taken, the same change on both is one change, and two
 * different changes to one thing are a clash the person decides: { key, set, id, field, ours, theirs }, `ours` until picks[key] says 'theirs'.
 * Things both sides added under one id are two things: theirs gets a new id first (app.rename(model, set, id) returns it), unless there can be only one of
 * them: then app.twin(model, set, id, ours, base) puts theirs under the id ours has, returns that id, and which one stays is one question. A field's own rule
 * gets ask(more) to put its question; what has the same key is asked once, with every id it is about.
 * Returns { model, theirs, clashes, notes, renamed: [[set, from, to]] }, `theirs` with the ids it has here, and changes none of its inputs.
 */
export function merge(base, ours, theirs, app, picks = {}) {
  const T = Object.fromEntries(Object.entries(theirs).map(([k, m]) => [k, new Map(m)])), renamed = [], clashes = [], notes = [], out = {}, twins = new Set();
  for (const set of Object.keys(T)) if (app.twin) for (const id of [...T[set].keys()]) if (!base[set]?.has(id) && T[set].has(id)) { const to = app.twin(T, set, id, ours, base, renamed); if (to) { twins.add(`${set}/${to}`); if (to !== id) renamed.push([set, id, to]); } }
  for (const set of Object.keys(T)) if (app.rename) for (const [id, t] of [...T[set]]) { const o = ours[set]?.get(id); if (o !== undefined && !base[set]?.has(id) && !same(o, t) && !twins.has(`${set}/${id}`)) { const to = app.rename(T, set, id, ours, base); if (to) renamed.push([set, id, to]); } }
  const pick = (c) => { const had = clashes.find((x) => x.key === c.key); if (!had) clashes.push(c); else if (c.id !== had.id) had.also = [...new Set([...(had.also || []), c.id])]; return picks[c.key] === 'theirs' ? c.theirs : c.ours; };
  for (const set of new Set([...Object.keys(ours), ...Object.keys(T)])) {
    const B = base[set] || new Map(), O = ours[set] || new Map(), H = T[set] || new Map(), rule = app.sets?.[set] || {}, M = (out[set] = new Map());
    for (const id of new Set([...O.keys(), ...H.keys()])) {
      const b = B.get(id), o = O.get(id), t = H.get(id), key = `${set}/${id}`; let v;
      if (same(o, t) || same(b, t)) v = o; else if (same(b, o)) v = t; else if (o === undefined || t === undefined || rule.whole || !plain(o) || !plain(t) || twins.has(key)) v = pick({ key, set, id, field: null, base: b, ours: o, theirs: t, ...(twins.has(key) ? { twin: true } : {}) });
      else { v = {}; for (const k of keysOf(o, t)) { const x = o[k], y = t[k], w = b?.[k], ask = (more) => pick({ key: `${key}/${k}`, set, id, field: k, base: w, ours: x, theirs: y, thing: o, ...more }); v[k] = same(x, y) || same(w, y) ? x : same(w, x) ? y : rule.fields?.[k] ? rule.fields[k]({ base: w, ours: x, theirs: y, id, out, set, model: { base, ours, theirs: T }, thing: t, notes, ask }) : ask(); if (v[k] === undefined) delete v[k]; } }
      if (v !== undefined && !M.has(id)) M.set(id, v);
    }
  }
  return { model: out, theirs: T, clashes, renamed, notes };
}

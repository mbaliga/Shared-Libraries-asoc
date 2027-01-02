// The picture of a history: which lane each version sits in and which lines join them. Versions the app kept by itself fold into one row.
/**
 * list: versions newest first ({ sha, parents, kind, names, branches, time }). open: names of folds the person has opened.
 * Returns rows: { v } or { fold: id, count, time }, each with { lane, lines: [[from, to]] } from this row's height to the next.
 */
export function rows(list, open = new Set(), keep = () => false) {
  const by = new Map(list.map((v) => [v.sha, v])), kids = new Map(); for (const v of list) for (const p of v.parents) kids.set(p, (kids.get(p) || 0) + 1);
  const dull = (v) => v.kind === 'auto' && !v.names.length && !v.branches.length && v.parents.length === 1 && kids.get(v.sha) === 1 && !keep(v), nodes = [], held = new Set();
  for (const v of list) {
    if (held.has(v.sha)) continue; const run = []; for (let q = v; q && dull(q) && !held.has(q.sha); q = by.get(q.parents[0])) run.push(q);
    if (run.length > 1) { const id = run.at(-1).sha; if (open.has(id)) { for (const q of run) { held.add(q.sha); nodes.push({ id: q.sha, parents: q.parents, v: q, inside: id }); } } else { for (const q of run) held.add(q.sha); nodes.push({ id: v.sha, parents: run.at(-1).parents, fold: id, count: run.length, time: v.time, last: run.at(-1).time }); } } else nodes.push({ id: v.sha, parents: v.parents, v });
  }
  let lanes = []; const first = (id) => lanes.indexOf(id), out = [];
  for (const n of nodes) {
    let lane = first(n.id); if (lane < 0) { lane = lanes.indexOf(null); if (lane < 0) lane = lanes.length; } const top = [...lanes]; top[lane] = n.id; const next = top.map((x) => (x === n.id ? null : x)), lines = [], ps = n.parents.filter((p) => by.has(p));
    ps.forEach((p, i) => { let to = next.indexOf(p); if (i === 0 && to > lane && next[lane] === null) { next[to] = null; next[lane] = p; to = lane; } if (to < 0) { to = i === 0 && next[lane] === null ? lane : next.indexOf(null); if (to < 0) to = next.length; next[to] = p; } lines.push([lane, to]); }); top.forEach((x, i) => { if (x && x !== n.id) lines.push([i, next.indexOf(x)]); });
    while (next.length && next.at(-1) === null) next.pop(); lanes = next.map((x) => x ?? null); out.push({ ...n, lane, lines });
  } return out;
}
export function ago(t, now = Date.now()) {
  const s = Math.max(0, now / 1000 - t), d = new Date(t * 1000), day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(), gap = Math.round((day(new Date(now)) - day(d)) / 864e5), clock = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (s < 50) return 'just now'; if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`; if (gap === 0) return clock; if (gap === 1) return `yesterday, ${clock}`; return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(gap > 300 ? { year: 'numeric' } : {}) }) + (gap < 7 ? `, ${clock}` : '');
}

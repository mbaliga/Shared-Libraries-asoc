// The graph of versions: objects in and out of a store, a set of files to a tree and back, who came from whom.
import { text, utf8 } from './bytes.js';
import { nameOf, pack1, unpack1, treeBytes, readTree, readHeaded } from './objects.js';

export class Graph {
  constructor(store) { this.store = store; this.seen = new Map(); this.blobs = new Map(); }
  /** One object: { type, data }, or null when it is not here. Commits, tags and trees are kept read. */
  async read(sha) { let o = this.seen.get(sha); if (o) return o; const b = await this.store.get(sha); if (!b) return null; o = await unpack1(b); if (o.type !== 'blob') { if (this.seen.size > 20000) this.seen.clear(); this.seen.set(sha, o); } return o; }
  async must(sha, type) { const o = await this.read(sha); if (!o || (type && o.type !== type)) throw new Error('Part of this history is missing on this device.'); return o; }
  async commit(sha) { const o = await this.must(sha, 'commit'); return (o.read = o.read || { sha, ...readHeaded(o.data) }); }
  async tag(sha) { const o = await this.must(sha); return o.type === 'tag' ? (o.read = o.read || { sha, ...readHeaded(o.data) }) : null; }
  /** The commit a ref stands for (a tag may be an object of its own). */
  async peel(sha) { for (let i = 0; i < 5; i++) { const t = await this.tag(sha); if (!t) return sha; sha = t.object; } return sha; }
  async tree(sha) { const o = await this.must(sha, 'tree'); return (o.read = o.read || readTree(o.data)); }
  async compress(list) { return Promise.all(list.map(async (o) => [o.sha, await pack1(o.type, o.data)])); }

  /** Files (Map of path to text or bytes, or { sha } for one that is here already) to { tree, objects } with only the objects not seen before. */
  async snapshot(files) {
    const made = new Map(), root = { dirs: new Map(), list: [] }, add = (type, data) => { const sha = nameOf(type, data); made.set(sha, () => ({ sha, type, data })); return sha; }, bytes = (v) => (typeof v === 'string' ? utf8(v) : v);
    for (const [path, v] of files) {
      const p = path.split('/'), name = p.pop(); let d = root, sha = v.sha; for (const k of p) { if (!d.dirs.has(k)) d.dirs.set(k, { dirs: new Map(), list: [] }); d = d.dirs.get(k); }
      if (!sha) { const was = this.blobs.get(path); if (was && was.v === v) { sha = was.sha; made.set(sha, () => ({ sha, type: 'blob', data: bytes(v) })); } else { sha = add('blob', bytes(v)); this.blobs.set(path, { v, sha }); if (this.blobs.size > 600) this.blobs.delete(this.blobs.keys().next().value); } }
      d.list.push({ name, mode: v.mode || '100644', sha });
    }
    const put = (d) => add('tree', treeBytes([...d.list, ...[...d.dirs].map(([name, q]) => ({ name, mode: '40000', sha: put(q) }))])), tree = put(root);
    const have = await this.store.has([...made.keys()]); return { tree, objects: [...made].filter(([s]) => !have.has(s)).map(([, f]) => f()) };
  }
  /** Every file of a version: Map of path to { sha, mode }. */
  async listing(commit) { const out = new Map(), walk = async (sha, pre) => { for (const e of await this.tree(sha)) if (e.mode === '40000') await walk(e.sha, pre + e.name + '/'); else out.set(pre + e.name, { sha: e.sha, mode: e.mode }); }; await walk((await this.commit(commit)).tree, ''); return out; }
  async textOf(sha) { return text((await this.must(sha, 'blob')).data); }

  /** Versions reachable from the tips, newest first, a child always before its parents. Stops at `limit`. */
  async log(tips, limit = Infinity) {
    const all = new Map(), kids = new Map(), q = [...new Set(tips)]; while (q.length) { const s = q.pop(); if (all.has(s)) continue; const c = await this.commit(s); all.set(s, c); for (const p of c.parents) { kids.set(p, (kids.get(p) || 0) + 1); q.push(p); } }
    const ready = [...all.values()].filter((c) => !kids.get(c.sha)), out = []; while (ready.length && out.length < limit) { let k = 0; for (let i = 1; i < ready.length; i++) if (ready[i].committer.time > ready[k].committer.time) k = i; const [c] = ready.splice(k, 1); out.push(c); for (const p of c.parents) { kids.set(p, kids.get(p) - 1); if (!kids.get(p)) ready.push(all.get(p)); } } return out;
  }
  async ancestors(tip) { const out = new Set(), q = [tip]; while (q.length) { const s = q.pop(); if (out.has(s)) continue; out.add(s); q.push(...(await this.commit(s)).parents); } return out; }
  /** The version two lines last had in common: the newest shared one that is not behind another shared one. */
  async base(a, b) { const A = await this.ancestors(a), both = []; for (const s of await this.ancestors(b)) if (A.has(s)) both.push(s); if (!both.length) return null; const behind = new Set(); for (const s of both) for (const p of (await this.commit(s)).parents) behind.add(p); const top = both.filter((s) => !behind.has(s)); let best = null; for (const s of top) { const c = await this.commit(s); if (!best || c.committer.time > best.committer.time) best = c; } return best.sha; }
  async isBehind(a, b) { return (await this.ancestors(b)).has(a); }

  /** Names of every object that hangs from the given refs and not from `stop` (commits the other side has), parents and contents first. */
  async reach(tips, stop = []) {
    const out = [], had = new Set(), mark = async (sha) => { if (had.has(sha)) return; had.add(sha); for (const e of await this.tree(sha)) if (e.mode === '40000') await mark(e.sha); else had.add(e.sha); };
    const halt = new Set(); for (const s of stop) for (const c of await this.ancestors(s)) halt.add(c); const tags = [], list = []; for (let s of tips) { for (let t; (t = await this.tag(s)); s = t.object) tags.push(s); list.push(s); }
    const order = (await this.log(list)).filter((c) => !halt.has(c.sha)).reverse(); for (const c of order) for (const p of c.parents) if (halt.has(p)) await mark((await this.commit(p)).tree);
    const trees = async (sha) => { if (had.has(sha)) return; had.add(sha); for (const e of await this.tree(sha)) if (e.mode === '40000') await trees(e.sha); else if (!had.has(e.sha) && e.mode !== '160000') { had.add(e.sha); out.push(e.sha); } out.push(sha); };
    for (const c of order) { await trees(c.tree); out.push(c.sha); } return [...out, ...new Set(tags)];
  }
}

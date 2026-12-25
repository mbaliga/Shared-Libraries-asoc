// Where a history lives on the device: Git objects by name, and one record for each design (its branches, tags, connection and the steps
// not yet in a version). Objects are shared by every design in the browser, so a clone takes no room. Two stores with the same methods:
// the browser's database, and memory for tests and private windows.
//   get(sha) bytes or null / has(shas) a Set of those present / write({ objects: [[sha, bytes]], repo, expect }) all or nothing: `expect` is
//   held(record) as the caller last saw it, and false comes back when another tab moved, added or removed a branch, a name or the connection since / repos() / repo(id) / forget(id) / tidy(keep)
import { lines } from './doc.js';
/** What more than one window may have changed in a record: its branches and names, and the connection to Git. */
export const held = (r) => lines({ refs: r.refs || {}, remote: r.remote || {}, seen: r.seen || {} });
const moved = (was, expect) => expect !== undefined && (!was || held(was) !== expect);

export function memoryStore() {
  const o = new Map(), r = new Map();
  return {
    kind: 'memory', async get(s) { return o.get(s) || null; }, async has(l) { return new Set(l.filter((s) => o.has(s))); },
    async write({ objects = [], repo, expect }) { if (repo && moved(r.get(repo.id), expect)) return false; for (const [s, b] of objects) if (!o.has(s)) o.set(s, b); if (repo) r.set(repo.id, structuredClone(repo)); return true; },
    async repos() { return structuredClone([...r.values()]); }, async repo(id) { return structuredClone(r.get(id)) || null; }, async forget(id) { r.delete(id); }, async tidy(keep) { let n = 0; for (const k of [...o.keys()]) if (!keep.has(k)) { o.delete(k); n++; } return n; }, async size() { let n = 0; for (const b of o.values()) n += b.length; return n; },
  };
}

const ask = (q) => new Promise((ok, no) => { q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
const done = (t) => new Promise((ok, no) => { t.oncomplete = () => ok(true); t.onerror = () => no(t.error); t.onabort = () => no(t.error || new Error('stopped')); });
export async function browserStore(name = 'version-history', idb = globalThis.indexedDB) {
  if (!idb) return memoryStore(); let db;
  try { const q = idb.open(name, 1); q.onupgradeneeded = () => { q.result.createObjectStore('objects'); q.result.createObjectStore('repos', { keyPath: 'id' }); }; db = await ask(q); } catch { return memoryStore(); } // a private window may refuse
  db.onversionchange = () => db.close();
  const read = (s) => db.transaction(s).objectStore(s);
  return {
    kind: 'browser', async get(s) { return (await ask(read('objects').get(s))) || null; },
    async has(l) { const st = read('objects'), out = new Set(); await Promise.all(l.map(async (s) => { if (await ask(st.count(s))) out.add(s); })); return out; },
    async write({ objects = [], repo, expect }) {
      const t = db.transaction(['objects', 'repos'], 'readwrite'), end = done(t); let ok = true;
      const go = () => { const st = t.objectStore('objects'); for (const [s, b] of objects) st.put(b, s); if (repo) t.objectStore('repos').put(repo); };
      if (repo && expect) { const q = t.objectStore('repos').get(repo.id); q.onsuccess = () => { if (moved(q.result, expect)) { ok = false; t.abort(); } else go(); }; } else go();
      try { await end; } catch (e) { if (!ok) return false; if (e?.name === 'QuotaExceededError') throw new Error('This browser has no room left for more history. Save the history as a file, or remove something you no longer need.'); throw e; } return true;
    },
    async repos() { return ask(read('repos').getAll()); }, async repo(id) { return (await ask(read('repos').get(id))) || null; }, async forget(id) { const t = db.transaction('repos', 'readwrite'); t.objectStore('repos').delete(id); await done(t); },
    async tidy(keep) { const keys = await ask(read('objects').getAllKeys()), t = db.transaction('objects', 'readwrite'), st = t.objectStore('objects'); let n = 0; for (const k of keys) if (!keep.has(k)) { st.delete(k); n++; } await done(t); return n; },
    async size() { let n = 0; await new Promise((ok, no) => { const q = read('objects').openCursor(); q.onsuccess = () => { const c = q.result; if (!c) return ok(); n += c.value.length; c.continue(); }; q.onerror = () => no(q.error); }); return n; },
  };
}

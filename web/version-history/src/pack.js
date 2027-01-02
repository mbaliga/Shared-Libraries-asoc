// Packs, the form in which Git sends many objects at once. Written without deltas (every Git reads that); read with them, since servers
// and Git's own housekeeping use them.
import { concat, utf8, text, sha1, hex, deflate, inflateAt } from './bytes.js';
import { TYPES, nameOf } from './objects.js';

const u32 = (n) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]);
/** objects: [{ type, data }] to one pack. */
export async function writePack(objects) {
  const parts = [utf8('PACK'), u32(2), u32(objects.length)];
  for (const { type, data } of objects) { const h = []; let n = data.length, c = (TYPES.indexOf(type) << 4) | (n & 15); n = Math.floor(n / 16); while (n) { h.push(c | 128); c = n & 127; n = Math.floor(n / 128); } h.push(c); parts.push(new Uint8Array(h), await deflate(data)); }
  const body = concat(parts); return concat([body, sha1(body)]);
}
/** One pack to [{ sha, type, data }]. `base(sha)` finds an object a delta leans on that is not in the pack itself. */
export async function readPack(b, base = async () => null) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength); if (b.length < 32 || text(b.subarray(0, 4)) !== 'PACK' || hex(sha1(b.subarray(0, -20))) !== hex(b.subarray(-20))) throw new Error('This Git data is damaged.');
  const n = v.getUint32(8), at = new Map(), list = []; let p = 12;
  for (let i = 0; i < n; i++) {
    const start = p; let c = b[p++], type = (c >> 4) & 7, size = c & 15, k = 16; while (c & 128) { c = b[p++]; size += (c & 127) * k; k *= 128; } const e = { start, type };
    if (type === 6) { c = b[p++]; let o = c & 127; while (c & 128) { c = b[p++]; o = (o + 1) * 128 + (c & 127); } e.from = start - o; } else if (type === 7) { e.ref = hex(b.subarray(p, p + 20)); p += 20; }
    const r = inflateAt(b, p, size); e.data = r.data; p = r.end; at.set(start, e); list.push(e);
  }
  const byName = new Map(), done = (e) => { e.sha = nameOf(e.kind, e.data); byName.set(e.sha, e); return true; }; for (const e of list) if (e.type < 5) { e.kind = TYPES[e.type]; done(e); }
  for (let left = list.filter((e) => !e.kind); left.length;) {
    const next = []; for (const e of left) { const q = e.from != null ? at.get(e.from) : byName.get(e.ref); if (q?.kind) { e.data = delta(q.data, e.data); e.kind = q.kind; done(e); } else next.push(e); }
    if (next.length === left.length) { let any = false; for (const e of next) if (e.ref && !byName.has(e.ref)) { const q = await base(e.ref); if (q) { byName.set(e.ref, { kind: q.type, data: q.data }); any = true; } } if (!any) throw new Error('This Git data is incomplete.'); } left = next;
  }
  return list.map((e) => ({ sha: e.sha, type: e.kind, data: e.data }));
}
function delta(src, d) {
  let p = 0; const size = () => { let r = 0, k = 1, c; do { c = d[p++]; r += (c & 127) * k; k *= 128; } while (c & 128); return r; }; if (size() !== src.length) throw new Error('This Git data is damaged.');
  const out = new Uint8Array(size()); let o = 0;
  while (p < d.length) { const c = d[p++]; if (c & 128) { let at = 0, n = 0; for (let i = 0; i < 4; i++) if (c & (1 << i)) at += d[p++] * 2 ** (8 * i); for (let i = 0; i < 3; i++) if (c & (16 << i)) n += d[p++] * 2 ** (8 * i); if (!n) n = 65536; out.set(src.subarray(at, at + n), o); o += n; } else { out.set(d.subarray(p, p + c), o); p += c; o += c; } }
  if (o !== out.length) throw new Error('This Git data is damaged.'); return out;
}
/** A bundle: one file that holds branches and their whole history. `git clone file.bundle` opens it. */
export async function writeBundle(refs, objects) { return concat([utf8('# v2 git bundle\n' + Object.entries(refs).map(([r, s]) => `${s} ${r}\n`).join('') + '\n'), await writePack(objects)]); }
export function readBundle(b) {
  let p = 0; const line = () => { const e = b.indexOf(10, p), s = text(b.subarray(p, e)); p = e + 1; return s; }; if (!/^# v[23] git bundle$/.test(line())) throw new Error('This is not a Git bundle.'); const refs = {};
  for (let s = line(); s; s = line()) { if (s[0] === '-') throw new Error('This bundle holds only part of a history. Make one with the whole history.'); if (s[0] === '@') { if (/object-format=(?!sha1)/.test(s)) throw new Error('This bundle uses a kind of Git history that cannot be read here (SHA-256).'); continue; } refs[s.slice(41)] = s.slice(0, 40); } return { refs, pack: b.slice(p) };
}

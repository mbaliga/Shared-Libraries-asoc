// Git objects. Blobs, trees, commits and tags in the exact bytes Git writes, so any Git tool reads this history and gives each object the
// same name. Commits are written in UTC and with no newline at the end of the message: GitHub's web interface drops both when it hands a
// commit back, and this way nothing is lost.
import { utf8, text, concat, hex, unhex, sha1, deflate, inflate } from './bytes.js';

export const TYPES = ['', 'commit', 'tree', 'blob', 'tag'];
export const nameOf = (type, data) => hex(sha1(utf8(`${type} ${data.length}\0`), data));
/** An object as Git keeps it on disk: header and data, compressed. This is also how it lies in the browser's database. */
export const pack1 = (type, data) => deflate(concat([utf8(`${type} ${data.length}\0`), data]));
export async function unpack1(bytes) { const b = await inflate(bytes), z = b.indexOf(0), [type, n] = text(b.subarray(0, z)).split(' '), data = b.slice(z + 1); if (data.length !== Number(n)) throw new Error('This history is damaged.'); return { type, data }; }

/** entries: [{ name, mode, sha }]. Git sorts a folder as if its name ended in a slash. */
export function treeBytes(entries) {
  const key = (e) => utf8(e.name + (e.mode === '40000' ? '/' : '')), cmp = (a, b) => { const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i]; return a.length - b.length; };
  return concat(entries.map((e) => [key(e), e]).sort((a, b) => cmp(a[0], b[0])).flatMap(([, e]) => [utf8(`${e.mode} ${e.name}\0`), unhex(e.sha)]));
}
export function readTree(b) { const out = []; for (let p = 0; p < b.length;) { const s = b.indexOf(32, p), z = b.indexOf(0, s); out.push({ mode: text(b.subarray(p, s)), name: text(b.subarray(s + 1, z)), sha: hex(b.subarray(z + 1, z + 21)) }); p = z + 21; } return out; }

const clean = (s) => String(s).replace(/[<>\n\r\0]/g, '').trim();
export const stamp = (who) => `${clean(who.name) || 'Someone'} <${clean(who.email || '')}> ${Math.floor(who.time)} ${who.zone || '+0000'}`;
const person = (s) => { const m = /^(.*?) ?<([^>]*)> (-?\d+) ([+-]\d{4})$/.exec(s); return m ? { name: m[1], email: m[2], time: Number(m[3]), zone: m[4] } : { name: s, email: '', time: 0, zone: '+0000' }; };
export const commitBytes = (c) => utf8([`tree ${c.tree}`, ...c.parents.map((p) => `parent ${p}`), `author ${stamp(c.author)}`, `committer ${stamp(c.committer || c.author)}`, '', c.message].join('\n'));
export const tagBytes = (t) => utf8([`object ${t.object}`, `type ${t.type || 'commit'}`, `tag ${t.tag}`, `tagger ${stamp(t.tagger)}`, '', t.message].join('\n'));
/** A commit or a tag read back: its headers by name (parent as a list) and its message. */
export function readHeaded(b) {
  const s = text(b), cut = s.indexOf('\n\n'), head = cut < 0 ? s : s.slice(0, cut), o = { parents: [], message: cut < 0 ? '' : s.slice(cut + 2) };
  for (const l of head.replace(/\n /g, '\u0001').split('\n')) { const i = l.indexOf(' '), k = l.slice(0, i), v = l.slice(i + 1); if (k === 'parent') o.parents.push(v); else if (k === 'author' || k === 'committer' || k === 'tagger') o[k] = person(v); else o[k] = v; }
  return o;
}

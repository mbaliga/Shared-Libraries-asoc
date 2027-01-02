// A tiny app for the tests: notes with an id, a title and a place.
import { execFileSync } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { rows, lines } from '../src/doc.js'; import { Session } from '../src/session.js'; import { memoryStore } from '../src/store.js';
export const app = {
  id: 'toy', name: 'Toy', version: 1, sets: {}, owns: (p) => ['notes.json', 'about.json'].includes(p), titleOf: (d) => d.title, withTitle: (d, title) => ({ ...d, title }),
  toFiles: (d) => new Map([['about.json', lines({ title: d.title, scale: d.scale })], ['notes.json', rows(d.notes)]]), fromFiles: (m) => ({ ...JSON.parse(m.get('about.json')), notes: JSON.parse(m.get('notes.json')) }),
  model: (d) => ({ about: new Map([['', { title: d.title, scale: d.scale }]]), notes: new Map(d.notes.map((n) => [n.id, n])) }), design: (m) => ({ design: { ...m.about.get(''), notes: [...m.notes.values()] } }),
  rename(T, set, id, ours, base) { if (set !== 'notes') return null; let n = 1; while ([T, ours, base].some((m) => m.notes.has('n' + n))) n++; const x = T.notes.get(id); T.notes.delete(id); T.notes.set('n' + n, { ...x, id: 'n' + n }); return 'n' + n; },
  check(d) { if (d.notes.filter((n) => n.at === 13).length) throw new Error('Nothing can stand at 13'); return []; },
  describe: (c) => ({ group: c.set, text: `${(c.b || c.a).id || 'about'} ${c.kind}${c.keys ? ' ' + c.keys : ''}`, ids: [c.id] }), clash: (c) => ({ text: `${c.id} ${c.field || ''}`.trim(), ours: String(c.ours?.text ?? c.ours), theirs: String(c.theirs?.text ?? c.theirs) }),
};
export function open(store = memoryStore(), first = { title: 'Sketch', scale: 1, notes: [] }) {
  const h = { doc: first, said: [], shown: null }, s = new Session({ app, store, host: { get: () => h.doc, set: (d, why) => { h.doc = d; h.why = why; }, show: (d, on) => { h.shown = on ? d : null; }, changed() {}, say: (t) => h.said.push(t), who: () => h.who } });
  h.s = s; h.put = (n, by) => { h.doc = { ...h.doc, notes: [...h.doc.notes.filter((x) => x.id !== n.id), n].sort((a, b) => (a.id < b.id ? -1 : 1)) }; s.step(`Put ${n.id}`, by); }; h.drop = (id) => { h.doc = { ...h.doc, notes: h.doc.notes.filter((x) => x.id !== id) }; s.step(`Took ${id} away`); }; return h;
}
export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'version-history-'));
export const git = (cwd, args, input) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], { cwd, input, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'] });
export const out = (cwd, ...args) => git(cwd, args).toString().trim();

// Versions, branches, clones and bringing branches together, on a toy design and a store in memory.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import { app as toy, open, tmp, git, out } from './toy.mjs'; import { memoryStore } from '../src/store.js'; import { Session } from '../src/session.js';
const names = async (s, ...a) => (await s.versions(...a)).map((v) => v.name);

test('versions carry the steps made since the last one, undo takes a step out, and an unchanged design makes no version', async () => {
  const h = open(), { s } = h; await s.open(); h.put({ id: 'n1', at: 1 }); h.put({ id: 'n2', at: 2 }); const two = h.doc; h.put({ id: 'n3', at: 3 }); h.doc = two; s.back(); await s.save('First idea');
  const [v] = await s.versions(); assert.equal(v.name, 'First idea'); assert.equal(v.kind, 'version'); assert.deepEqual(v.steps.map((x) => x.text), ['Put n1', 'Put n2']); assert.equal(await s.save(), null); assert.deepEqual(await names(s), ['First idea', 'Start']);
  h.put({ id: 'n3', at: 3 }); h.doc = two; s.back(); s.again(); assert.equal(s.steps.length, 1); s.back(); await s.save(); assert.equal((await s.versions()).length, 2);
  h.put({ id: 'n1', at: 5 }, 'ai'); await s.save(); assert.deepEqual((await s.versions())[0].steps, [{ text: 'Put n1', by: 'ai' }]); assert.equal((await s.versions())[0].kind, 'auto');
});
test('a name given to a design that has not changed since the last version names that version, and an old version can be named later', async () => {
  const h = open(), { s } = h; await s.open(); h.put({ id: 'n1', at: 1 }); await s.save(); const sha = s.tip; await s.save('Sent to client'); assert.equal(s.tip, sha); assert.deepEqual((await s.versions())[0].names, ['Sent to client']); const first = (await s.versions()).at(-1).sha; await s.name(first, 'Sent to client'); assert.deepEqual((await s.versions()).at(-1).names, ['Sent to client']); assert.equal(Object.keys(s.rec.refs).filter((r) => r.startsWith('refs/tags/')).length, 2);
});
test('looking at an old version changes nothing; going back to it keeps what was there', async () => {
  const h = open(), { s } = h; await s.open(); h.put({ id: 'n1', at: 1 }); const a = await s.save('A'); h.put({ id: 'n1', at: 2 }); await s.save('B'); h.put({ id: 'n1', at: 3 }); const now = h.doc; await s.look(a); assert.equal(h.shown.notes[0].at, 1); assert.equal(h.doc, now); await s.look(null); assert.equal(h.shown, null);
  await s.restore(a); assert.equal(h.doc.notes[0].at, 1); assert.deepEqual(await names(s), ['Back to A', 'Put n1', 'B', 'A', 'Start']); assert.equal((await s.compare(a)).length, 0);
});
test('branches go their own way, come together, and a thing added on both under one id stays two things', async () => {
  const h = open(), { s } = h; await s.open(); h.put({ id: 'n1', at: 1, text: 'x' }); await s.save('Base'); await s.start('Courtyard scheme'); assert.equal(s.rec.head, 'refs/heads/courtyard-scheme'); assert.equal(s.branch, 'Courtyard scheme'); h.put({ id: 'n2', at: 7 }); h.put({ id: 'n1', at: 1, text: 'y' });
  await s.go('refs/heads/main'); assert.equal(h.doc.notes.length, 1); assert.equal(h.doc.notes[0].text, 'x'); h.put({ id: 'n2', at: 8 }); h.put({ id: 'n1', at: 4, text: 'x' });
  const p = await s.weigh('refs/heads/courtyard-scheme'); assert.deepEqual(p.clashes, []); await s.bring(p); assert.deepEqual(h.doc.notes, [{ at: 4, id: 'n1', text: 'y' }, { at: 8, id: 'n2' }, { at: 7, id: 'n3' }]); assert.equal((await s.versions())[0].parents.length, 2); assert.deepEqual((await s.weigh('refs/heads/courtyard-scheme')).nothing, true);
  await s.go('refs/heads/courtyard-scheme'); const f = await s.weigh('refs/heads/main'); assert.ok(f.follow); await s.bring(f); assert.equal(s.tip, s.rec.refs['refs/heads/main']); assert.equal(await s.safe('refs/heads/main'), true);
});
test('what was undone past the last version stays undone when a branch comes in, and is kept by itself', async () => {
  const h = open(), { s } = h; await s.open(); h.put({ id: 'n1', at: 1 }); await s.save('Base'); await s.start('b'); h.put({ id: 'n5', at: 5 }); await s.go('refs/heads/main'); const was = h.doc; h.put({ id: 'n2', at: 2 }); await s.save('With n2'); assert.equal(await s.settled(), true); h.doc = was; s.back(); assert.equal(s.steps.length, 0); assert.equal(await s.settled(), false);
  const p = await s.weigh('refs/heads/b'); assert.deepEqual(p.design.notes.map((n) => n.id), ['n1', 'n5']); assert.equal((await s.versions())[0].name, 'Steps taken back'); h.doc = { ...h.doc, notes: [] }; await assert.rejects(s.bring(p), /changed meanwhile/); await s.bring(await s.weigh('refs/heads/b')); assert.deepEqual(h.doc.notes.map((n) => n.id), ['n5']);
  const last = h.doc; h.put({ id: 'n7', at: 7 }); await s.save(); h.doc = last; s.back(); s.last -= 11 * 60e3; s.touched -= 60e3; assert.ok(await s.tick()); assert.equal((await s.design(s.tip)).notes.length, 1);
});
test('one thing changed two ways is asked about, either answer holds, and a result that cannot stand is refused', async () => {
  const h = open(), { s } = h; await s.open(); h.put({ id: 'n1', at: 1 }); h.put({ id: 'n2', at: 1 }); await s.save('Base'); await s.start('b'); h.put({ id: 'n1', at: 2 }); h.drop('n2'); await s.go('refs/heads/main'); h.put({ id: 'n1', at: 3 }); h.put({ id: 'n2', at: 9 });
  let p = await s.weigh('refs/heads/b'); assert.deepEqual(p.clashes.map((c) => c.key), ['notes/n1/at', 'notes/n2']); assert.deepEqual(p.design.notes.map((n) => n.at), [3, 9]); p = await s.weigh('refs/heads/b', { 'notes/n1/at': 'theirs', 'notes/n2': 'theirs' }); assert.deepEqual(p.design.notes, [{ at: 2, id: 'n1' }]);
  h.put({ id: 'n4', at: 4 }); await assert.rejects(s.bring(p), /changed meanwhile/); await s.go('refs/heads/b'); h.put({ id: 'n5', at: 13 }); await s.go('refs/heads/main'); p = await s.weigh('refs/heads/b'); assert.match(p.wrong, /13/); await assert.rejects(s.bring(p), /13/);
});
test('a clone shares the past, takes almost no room and goes its own way; removing a design leaves the other whole', async () => {
  const store = memoryStore(), h = open(store), { s } = h; await s.open(); for (let i = 0; i < 30; i++) { h.put({ id: 'n' + i, at: i }); await s.save(); } const one = s.rec.id, before = await store.size(); await s.clone('Sketch for the other site'); assert.ok(await store.size() < before * 1.1); assert.equal(h.doc.title, 'Sketch for the other site'); assert.equal((await s.versions()).length, 32);
  h.put({ id: 'n1', at: 99 }); await s.visit(one); assert.equal(h.doc.notes.find((n) => n.id === 'n1').at, 1); assert.equal((await s.designs()).length, 2); const other = (await s.designs()).find((d) => !d.here).id; await assert.rejects(s.discard(one)); const n = await store.size(); await s.discard(other); assert.ok(await store.size() < n); assert.equal((await s.versions()).length, 31); assert.equal((await s.design(s.tip)).notes.length, 30);
});
test('work from before there was a history stays when something else is opened, and only an untouched sample leaves no trace', async () => {
  const old = { title: 'Work of a year', scale: 1, notes: [{ id: 'n1', at: 1 }] }, sample = { title: 'Sample', scale: 1, notes: [] }, titles = async (s) => (await s.designs()).map((d) => d.title).sort(); for (const id of [undefined, 'an id whose history is gone']) {
    const h = open(memoryStore(), old), { s } = h, one = await s.open(id), begin = (d) => { const before = h.doc; h.doc = d; return s.begin(before); }; await begin(sample); assert.deepEqual(await titles(s), ['Sample', 'Work of a year']); await begin({ ...sample, title: 'Another' }); assert.deepEqual(await titles(s), ['Another', 'Work of a year']); await s.visit(one); assert.deepEqual(h.doc, old);
  }
  const h = open(memoryStore(), sample), { s } = h; await s.open(null, false); h.doc = old; await s.begin(sample); assert.deepEqual(await titles(s), ['Work of a year']);
});
test('a change made the moment a design is opened, before its history is ready, is a change to it and not where it started', async () => {
  const h = open(), { s } = h; await s.open(null, false); const before = h.doc; h.doc = { title: 'Site A', scale: 1, notes: [] }; const ready = s.begin(before); h.put({ id: 'n1', at: 1 }); await ready; assert.equal((await s.design(s.tip)).notes.length, 0);
  const a = h.doc; h.doc = { title: 'Site B', scale: 1, notes: [] }; await s.begin(a); assert.deepEqual((await s.designs()).map((d) => d.title).sort(), ['Site A', 'Site B']);
});
test('a step made while the last design is still being put away belongs to the new one, whenever it comes', async () => {
  for (let k = 0; k < 60; k += 3) { const h = open(), { s } = h; await s.open(null, false); const before = h.doc; h.doc = { title: 'Site A', scale: 1, notes: [] }; const ready = s.begin(before); for (let i = 0; i < k; i++) await null; h.put({ id: 'n1', at: 1 }); h.put({ id: 'n2', at: 1 }); s.back(); await ready; assert.deepEqual(s.steps.map((x) => x.text), ['Put n1'], `after ${k}`); assert.deepEqual((await s.designs()).map((d) => d.title), ['Site A'], 'and the untouched one leaves no trace'); }
});
test('two windows on one design never write over each other', async () => {
  const store = memoryStore(), a = open(store), id = await a.s.open(); a.put({ id: 'n1', at: 1 }); await a.s.save('A'); const b = open(store, structuredClone(a.doc)); await b.s.open(id); a.put({ id: 'n2', at: 2 }); await a.s.save('From A'); b.put({ id: 'n3', at: 3 }); await b.s.save('From B');
  const refs = (await store.repo(id)).refs; assert.equal(Object.keys(refs).length, 2); assert.equal(b.said.length, 1); assert.deepEqual(await names(a.s), ['From A', 'A', 'Start']); assert.deepEqual(await names(b.s), ['From B', 'A', 'Start']);
});
test('a window left open does not undo what the other one keeps: versions, branches, names, or the whole design', async () => {
  const store = memoryStore(), a = open(store), id = await a.s.open(); a.put({ id: 'n1', at: 1 }); await a.s.save('A'); const b = open(store, structuredClone(a.doc)); await b.s.open(id); const rec = () => store.repo(id);
  a.put({ id: 'n2', at: 2 }); const tip = await a.s.save('From A'); b.s.step('Moved n1'); await b.s.keep(); assert.equal((await rec()).refs['refs/heads/main'], tip); assert.equal(b.said.length, 0); // no branch for a window that only sits there
  await a.s.start('Side'); a.put({ id: 'n4', at: 4 }); const side = await a.s.save('On the side'); await b.s.start('Mine'); const refs = (await rec()).refs; assert.equal(refs['refs/heads/side'], side); assert.equal(refs['refs/heads/main'], tip); assert.ok(refs['refs/heads/mine']);
  await a.s.name(tip, 'Sent'); assert.ok((await rec()).refs['refs/heads/mine']); await b.s.save(); assert.ok((await rec()).refs['refs/tags/sent']); assert.deepEqual(await names(a.s), ['On the side', 'From A', 'A', 'Start']);
  await a.s.begin(a.doc); await a.s.discard(id); b.put({ id: 'n5', at: 5 }); await b.s.save('Still here'); assert.ok((await store.repo(id))); assert.equal((await b.s.design(b.s.tip)).notes.find((n) => n.id === 'n5').at, 5);
});
test('a design set aside for another is never taken for an untouched one', async () => { const h = open(), { s } = h; await s.open(null, false); const before = h.doc; await s.park(); h.doc = { title: 'Another', scale: 1, notes: [] }; await s.begin(before); assert.deepEqual((await s.designs()).map((d) => d.title).sort(), ['Another', 'Sketch']); });
test('a version is kept by itself after a quiet while or many steps, and steps outlive a reload', async () => {
  const store = memoryStore(), h = open(store), id = await h.s.open(); h.put({ id: 'n1', at: 1 }); assert.equal(h.s.tick(), undefined); h.s.last -= 11 * 60e3; assert.equal(h.s.tick(), undefined); h.s.touched -= 60e3; await h.s.tick(); assert.equal((await h.s.versions())[0].kind, 'auto'); for (let i = 0; i < 80; i++) h.put({ id: 'n2', at: i }); assert.ok(await h.s.tick()); assert.match((await h.s.versions())[0].name, /and 79 more/);
  h.put({ id: 'n9', at: 9 }); await h.s.turn(() => h.s.keep()); const again = open(store, h.doc); await again.s.open(id); assert.equal(again.s.steps.length, 1); await again.s.save('After'); assert.equal((await again.s.versions())[0].steps[0].text, 'Put n9');
});
test('what a model did is a version of its own, with the request as its name', async () => { const h = open(), { s } = h; await s.open(); h.put({ id: 'n1', at: 1 }); await s.before(); h.put({ id: 'n2', at: 1 }, 'ai'); await s.asked('add a second note'); const [ai, mine] = await s.versions(); assert.equal(ai.name, 'add a second note'); assert.equal(ai.kind, 'ai'); assert.equal(ai.steps[0].by, 'ai'); assert.equal(mine.steps[0].text, 'Put n1'); });

test('the history is a real Git repository: git clones the file, checks it and shows one line for one change', async () => {
  const h = open(), { s } = h; h.who = { name: 'Asha <x>', email: 'a@b.c' }; await s.open(); h.put({ id: 'n1', at: 1, text: 'ü' }); h.put({ id: 'n2', at: 2 }); await s.save('First idea'); await s.name(s.tip, 'Issue A'); await s.start('Low roof'); h.put({ id: 'n1', at: 5, text: 'ü' }); const d = tmp(); fs.writeFileSync(d + '/x.bundle', await s.bundle());
  git(d, ['clone', '-q', 'x.bundle', 'r']); const r = d + '/r'; assert.equal(out(r, 'fsck', '--strict', '--full'), ''); assert.equal(out(r, 'rev-parse', '--abbrev-ref', 'HEAD'), 'low-roof'); assert.equal(out(r, 'log', '--format=%s|%an', 'origin/main'), 'First idea|Asha x\nStart|Asha x'); assert.equal(out(r, 'tag'), 'issue-a'); assert.equal(out(r, 'diff', '--numstat', 'HEAD~1'), '1\t1\tnotes.json'); assert.equal(JSON.parse(fs.readFileSync(r + '/notes.json'))[0].text, 'ü');
  // and back: work done with Git comes home, with a file of its own that is kept
  git(r, ['checkout', '-q', '-b', 'by-hand']); fs.writeFileSync(r + '/brief.md', '# Brief\n'); fs.writeFileSync(r + '/notes.json', fs.readFileSync(r + '/notes.json', 'utf8').replace('"at":2', '"at":20')); git(r, ['add', '.']); git(r, ['commit', '-q', '-m', 'Moved a note by hand']); git(r, ['bundle', 'create', '-q', 'back.bundle', '--branches']);
  await s.takeBundle(new Uint8Array(fs.readFileSync(r + '/back.bundle'))); assert.equal((await s.designs()).length, 2); await s.go('refs/heads/by-hand'); assert.equal(h.doc.notes[1].at, 20); h.put({ id: 'n7', at: 7 }); await s.save('More'); assert.ok((await s.g.listing(s.tip)).has('brief.md')); assert.equal((await s.versions())[1].who, 'T');
  await assert.rejects(s.takeBundle(new Uint8Array(20)), /not a Git bundle/); const e = tmp(); git(e, ['init', '-q']); fs.writeFileSync(e + '/a', 'a'); git(e, ['add', '.']); git(e, ['commit', '-q', '-m', 'x']); git(e, ['bundle', 'create', '-q', 'b', '--all']); const was = s.rec.id; await assert.rejects(s.takeBundle(new Uint8Array(fs.readFileSync(e + '/b'))), /was made with Toy/); assert.equal(s.rec.id, was); assert.equal((await s.designs()).length, 2);
});

// ── the saved format (FORMAT.md)
test('the names in a repository: one marker the package writes, one trailer Git itself can read', async () => {
  const h = open(), { s } = h; await s.open(); h.put({ id: 'n1', at: 1 }); await s.save('First idea', 'For the client'); h.put({ id: 'n1', at: 2 }, 'ai'); await s.asked('move it'); const d = tmp(); fs.writeFileSync(d + '/x.bundle', await s.bundle()); git(d, ['clone', '-q', 'x.bundle', 'r']); const r = d + '/r';
  assert.equal(fs.readFileSync(r + '/made-with.json', 'utf8'), '{\n"name": "Toy",\n"app": "toy",\n"version": 1\n}\n'); assert.equal(out(r, 'log', '--format=%s|%(trailers:key=Version-Kind,valueonly,separator=)'), 'move it|ai\nFirst idea|version\nStart|start');
  assert.equal(out(r, 'log', '-1', '--skip=1', '--format=%B'), 'First idea\n\nFor the client\n\n- Put n1\n\nVersion-Kind: version');
});
test('a history another program wrote with nothing but Git opens: a marker, the app’s files, any commit message', async () => {
  const d = tmp(); git(d, ['init', '-q']); const put = (f, t) => fs.writeFileSync(`${d}/${f}`, t), keep = (m) => { git(d, ['add', '.']); git(d, ['commit', '-q', '-m', m]); }; put('made-with.json', '{"app":"toy","name":"Toy","version":1}'); put('about.json', '{"title":"From a phone","scale":1}'); put('notes.json', '[{"id":"n1","at":1}]'); keep('First'); put('notes.json', '[{"id":"n1","at":4}]'); put('photo.txt', 'x'); keep('Moved it\n\n- Moved n1\n\nVersion-Kind: something-new'); git(d, ['tag', '-a', 'issue-a', '-m', 'Issue A']); git(d, ['bundle', 'create', '-q', 'b', '--all']);
  const h = open(), { s } = h; await s.open(); await s.takeBundle(new Uint8Array(fs.readFileSync(d + '/b'))); assert.equal(h.doc.title, 'From a phone'); assert.equal(h.doc.notes[0].at, 4); const [v, first] = await s.versions(); assert.deepEqual([v.name, v.kind, v.names, v.steps.map((x) => x.text), first.kind], ['Moved it', 'version', ['Issue A'], ['Moved n1'], 'version']);
  h.put({ id: 'n2', at: 2 }); await s.save('Here'); fs.writeFileSync(d + '/back', await s.bundle()); git(d, ['fetch', '-q', 'back', `${s.rec.head}:back`]); assert.equal(out(d, 'show', 'back:photo.txt'), 'x'); assert.equal(out(d, 'merge-base', 'back', 'HEAD'), out(d, 'rev-parse', 'HEAD'));
});
test('a history of another app, or of a newer one, is turned away by name, with no list of apps here', async () => {
  const other = async (app) => { const a = new Session({ app: { ...toy, ...app }, store: memoryStore(), host: { get: () => ({ title: 'x', scale: 1, notes: [] }), set() {}, show() {}, changed() {} } }); await a.open(); return a.bundle(); }, { s } = open(); await s.open();
  await assert.rejects(s.takeBundle(await other({ id: 'some-editor', name: 'Some Editor' })), /^Error: This was made with Some Editor\. Open it there\.$/); await assert.rejects(s.takeBundle(await other({ version: 9 })), /made with a newer version of Toy/); assert.equal((await s.designs()).length, 1);
});
test('an app hands in its own words', async () => { const s = new Session({ app: { ...toy, words: { one: 'image', many: 'images', a: 'an image' } }, store: memoryStore(), host: { get: () => ({ title: 'x', scale: 1, notes: [] }), set() {}, show() {}, changed() {} } }); await s.open(); await assert.rejects(s.visit('nothing'), /That image is no longer here/); assert.equal(open().s.words.a, 'a design'); });
test('the package stands alone: nothing outside it is imported', () => { const src = new URL('../src/', import.meta.url); for (const f of fs.readdirSync(src)) { const t = fs.readFileSync(new URL(f, src), 'utf8'); for (const [, from] of t.matchAll(/from '([^']+)'/g)) assert.match(from, /^\.\/[\w-]+\.js$/, f); } });
test('an app puts one question about several things, and one about a thing of which there can be only one', async () => {
  const { merge } = await import('../src/doc.js'), S = (o) => ({ notes: new Map(Object.entries(o).map(([k, v]) => [k, { id: k, ...v }])) }), base = S({ a: { at: 1 }, b: { at: 1 } }), ours = S({ a: { at: 2 }, b: { at: 2 }, n1: { top: true, text: 'red' } }), theirs = S({ a: { at: 3 }, b: { at: 3 }, n1: { text: 'x' }, n2: { top: true, text: 'blue' } });
  const rename = (T, set, id, to = 'n9') => { const x = T.notes.get(id); T.notes.delete(id); T.notes.set(to, { ...x, id: to }); return to; }, app = { sets: { notes: { fields: { at: ({ ask }) => ask({ key: 'moved' }) } } }, rename, twin(T, set, id, o, b, renamed) { if (!T.notes.get(id).top) return null; if (T.notes.has('n1')) renamed.push([set, 'n1', rename(T, set, 'n1')]); return rename(T, set, id, 'n1'); } };
  const r = merge(base, ours, theirs, app, { moved: 'theirs' }); assert.deepEqual(r.clashes.map((c) => [c.key, c.id, c.also, c.twin]), [['moved', 'a', ['b'], undefined], ['notes/n1', 'n1', undefined, true]]); assert.deepEqual([...r.model.notes.values()].map((x) => [x.id, x.at ?? x.text]), [['a', 3], ['b', 3], ['n1', 'red'], ['n9', 'x']]); assert.deepEqual(r.renamed, [['notes', 'n1', 'n9'], ['notes', 'n2', 'n1']]);
  assert.equal(merge(base, ours, theirs, app, { 'notes/n1': 'theirs' }).model.notes.get('n1').text, 'blue'); assert.deepEqual([...theirs.notes.keys()], ['a', 'b', 'n1', 'n2'], 'and changes none of its inputs');
});
/** One design open in two windows, a and b, with a version in it. */
async function two() { const store = memoryStore(), a = open(store), id = await a.s.open(); a.put({ id: 'n1', at: 1 }); await a.s.save('A'); const b = open(store, structuredClone(a.doc)); await b.s.open(id); return { store, a, b, id, rec: () => store.repo(id), hide: (w) => w.s.turn(() => w.s.keep()) }; }
test('a window left open does not undo the connection to Git, the open branch or the steps of the other one', async () => {
  const { a, b, id, rec, hide } = await two(), git = { kind: 'github', label: 'me/repo' }; await a.s.connect(git); await hide(b); assert.deepEqual((await rec()).remote, git); b.put({ id: 'n2', at: 2 }); await b.s.save('B'); assert.deepEqual((await rec()).remote, git); assert.deepEqual(b.s.rec.remote, git);
  await a.s.open(id); await a.s.disconnect(); await hide(b); assert.equal((await rec()).remote, null); await b.s.name(b.s.tip, 'Sent'); assert.equal((await rec()).remote, null);
  await a.s.open(id); await a.s.start('Side'); await b.s.open(id); await a.s.go('refs/heads/main'); a.s.step('Moved n1'); await hide(a); await hide(b); assert.equal((await rec()).head, 'refs/heads/main'); assert.equal((await rec()).steps.length, 1);
});
test('what a sync saw in one window is still there after the other one keeps something', async () => {
  const { a, b, rec } = await two(); await a.s.connect({ kind: 'github', label: 'me/repo' }); await b.s.open(a.s.rec.id); const there = { 'refs/heads/main': a.s.tip }; await a.s.sync({ list: async () => ({ refs: there }) }); b.put({ id: 'n2', at: 2 }); await b.s.save('B'); assert.deepEqual((await rec()).seen, there); assert.equal(b.s.there, there['refs/heads/main']);
});
test('opening something else in a window where nothing was done leaves the design the other window works on', async () => {
  const store = memoryStore(), a = open(store), id = await a.s.open(null, false), b = open(store, structuredClone(a.doc)); await b.s.open(id); b.put({ id: 'n1', at: 1 }); const tip = await b.s.save('An hour of work');
  const before = a.doc; a.doc = { title: 'Another', scale: 1, notes: [] }; await a.s.begin(before); assert.equal((await store.repo(id)).refs['refs/heads/main'], tip);
  const c = open(store), idle = await c.s.open(null, false); const was = c.doc; c.doc = { title: 'Third', scale: 1, notes: [] }; await c.s.begin(was); assert.equal(await store.repo(idle), null); // and one nobody touched still leaves no trace
});
test('one name given in two windows to two versions stays on both', async () => {
  const { a, b, rec } = await two(), all = await a.s.versions(); await a.s.name(all[0].sha, 'Sent'); await b.s.name(all[1].sha, 'Sent'); assert.equal(Object.keys((await rec()).refs).filter((r) => r.startsWith('refs/tags/')).length, 2); assert.deepEqual((await b.s.versions()).map((v) => v.names), [['Sent'], ['Sent']]);
});

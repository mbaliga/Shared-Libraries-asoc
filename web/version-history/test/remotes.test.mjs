// The three connections, against Git's own server program, a stand-in for GitHub and a real folder.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import { open, tmp, git, out } from './toy.mjs'; import { bare, gitServer, hub, handle } from './hosts.mjs'; import { server, github, folder, repoName, rebuilt } from '../src/remotes.js';
const M = 'refs/heads/main', design = async (title = 'Sketch') => { const h = open(undefined, { title, scale: 1, notes: [] }); await h.s.open(); h.put({ id: 'n1', at: 1, text: 'é' }); await h.s.save('First idea'); await h.s.name(h.s.tip, 'Issue A'); await h.s.start('Low roof'); h.put({ id: 'n2', at: 2 }); await h.s.save('Lower'); await h.s.go(M); return h; };
/** Someone else's work, with ordinary Git: a clone, a change, a push. */
const other = (url, f, msg = 'By hand') => { const d = tmp(); git(d, ['clone', '-q', url, 'c']); const c = d + '/c'; git(c, ['checkout', '-q', 'main']); f(c); git(c, ['add', '.']); git(c, ['commit', '-q', '-m', msg]); git(c, ['push', '-q', 'origin', 'HEAD']); return c; };
const edit = (from, to) => (c) => fs.writeFileSync(c + '/notes.json', fs.readFileSync(c + '/notes.json', 'utf8').replace(from, to));
const sound = (d) => out(d, 'fsck', '--strict', '--full').replace(/^(dangling|notice).*$/gm, '').trim();
/** What every connection has to do. */
async function round(h, port, bareDir, url) {
  const { s } = h; assert.deepEqual(await s.sync(port), { got: 0, sent: 3, merge: null, later: [] }); assert.equal(sound(bareDir), ''); assert.equal(out(bareDir, 'log', '--format=%s', 'main'), 'First idea\nStart'); assert.equal(out(bareDir, 'rev-parse', 'main'), s.tip); assert.equal(out(bareDir, 'rev-parse', 'low-roof^{commit}'), s.rec.refs['refs/heads/low-roof']); assert.match(out(bareDir, 'tag', '-n1'), /issue-a\s+Issue A/); assert.deepEqual(await s.sync(port), { got: 0, sent: 0, merge: null, later: [] });
  other(url, edit('"at":1', '"at":10')); assert.equal((await s.sync(port)).got, 1); assert.equal(h.doc.notes[0].at, 10); assert.equal((await s.versions())[0].name, 'By hand'); // theirs only
  other(url, edit('"text":"é"', '"text":"e"')); h.put({ id: 'n5', at: 5 }); const r = await s.sync(port); assert.equal(r.merge, M); assert.equal(h.doc.notes[0].text, 'é'); const p = await s.weigh(s.there, {}, 'the one on Git'); assert.deepEqual(p.clashes, []); await s.bring(p); assert.deepEqual(h.doc.notes.map((n) => [n.id, n.text]), [['n1', 'e'], ['n5', undefined]]); assert.equal((await s.sync(port)).sent, 1); assert.equal(out(bareDir, 'rev-parse', 'main'), s.tip); assert.equal(sound(bareDir), '');
  const b = open(); await b.s.open(); const { refs, head } = await port.list(), objects = await port.get(Object.values(refs), [], async () => false, null, null); await b.s.take({ refs, objects, head }); assert.deepEqual(b.doc, h.doc); assert.equal(b.s.tip, s.tip); assert.equal((await b.s.versions('refs/heads/low-roof'))[0].name, 'Lower'); // a clone from there
}

test('a Git server: first send, their work, both at once, a clone', async () => {
  const root = bare(), g = await gitServer(root, 'secret'), port = server({ url: g.url + '/r.git', token: 'secret' }); try {
    await round(await design(), port, root + '/r.git', root + '/r.git'); await assert.rejects(server({ url: g.url + '/r.git', token: 'wrong' }).list(), /did not accept the token/); await assert.rejects(server({ url: g.url + '/r.git' }).list(), /Add a token/); await assert.rejects(server({ url: g.url + '/nothing.git', token: 'secret' }).list(), /no repository/i);
    const x = await design('Another'); /* a title of its own: two equal designs begun in one second have the same first version */ await assert.rejects(x.s.sync(port), /holds something else already/); assert.throws(() => server({ url: 'http://git.example.com/r.git', token: 'x' }), /https/); await assert.rejects(server({ url: 'http://127.0.0.1:1/r' }).list(), /did not answer this page/);
  } finally { await g.close(); }
});
test('a push that races another is refused by the server and nothing there is written over', async () => {
  const root = bare(), g = await gitServer(root), port = server({ url: g.url + '/r.git' }); try { const h = await design(); await h.s.sync(port); h.put({ id: 'n9', at: 9 }); const slow = { ...port, put: async (...a) => { other(root + '/r.git', edit('"at":1', '"at":11')); return port.put(...a); } }; const err = await h.s.sync(slow).catch((e) => e); assert.match(err.message, /Someone sent a version a moment ago/); assert.equal(out(root + '/r.git', 'log', '-1', '--format=%s', 'main'), 'By hand'); assert.equal((await h.s.sync(port)).merge, M); } finally { await g.close(); }
});
test('GitHub: first send into an empty repository, their work, both at once, a clone', async () => {
  const root = bare(), g = await hub(root), port = github({ repo: 'me/r', token: 't0k', api: g.url }); try {
    assert.deepEqual(await port.about(), { isPublic: false, canWrite: true, branch: 'main', name: 'me/r' }); await round(await design(), port, g.dir, g.dir); assert.equal(g.log.filter((l) => l === 'forced').length, 1); // only over its own placeholder
    await assert.rejects(github({ repo: 'me/r', token: 'no', api: g.url }).list(), /did not accept the token/); await assert.rejects(github({ repo: 'me/r', api: g.url }).list(), /private. Add a token/);
  } finally { await g.close(); }
});
test('GitHub: work made with other time zones, a merge and a signature is read in its exact bytes', async () => {
  const root = bare(), g = await hub(root), port = github({ repo: 'me/r', token: 't0k', api: g.url }), h = await design(); try {
    await h.s.sync(port); const c = other(g.dir, edit('"at":1', '"at":4')); for (const [a, k] of [['+0530', '+0530'], ['-0330', '+0100'], ['+0000', '-0800']]) { edit(/"at":\d+/, `"at":${20 + Number(k.slice(1, 3))}`)(c); git(c, ['add', '.']); const e = process.env.GIT_AUTHOR_DATE; process.env.GIT_AUTHOR_DATE = `1798100000 ${a}`; process.env.GIT_COMMITTER_DATE = `1798101000 ${k}`; git(c, ['commit', '-q', '-m', `Zone ${k}\n\nwith a body`]); delete process.env.GIT_AUTHOR_DATE; delete process.env.GIT_COMMITTER_DATE; if (e) process.env.GIT_AUTHOR_DATE = e; }
    git(c, ['merge', '-q', '--no-ff', '-X', 'theirs', '-m', 'Both', 'origin/low-roof']); const tree = out(c, 'rev-parse', 'HEAD^{tree}'), signed = git(c, ['hash-object', '-t', 'commit', '-w', '--stdin'], `tree ${tree}\nparent ${out(c, 'rev-parse', 'HEAD')}\nauthor T <t@example.com> 1798102000 +0530\ncommitter GitHub <noreply@github.com> 1798102000 +0530\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n wsFc\n =ab\n -----END PGP SIGNATURE-----\n \n\nMerged on the web`).toString().trim(); git(c, ['push', '-q', 'origin', `${signed}:refs/heads/main`]);
    assert.equal((await h.s.sync(port)).got, 1); assert.equal(h.s.tip, signed); assert.equal(h.doc.notes.length, 2); assert.equal((await h.s.versions()).length, 9); h.put({ id: 'n8', at: 8 }); assert.equal((await h.s.sync(port)).sent, 1); assert.equal(out(g.dir, 'fsck', '--full').replace(/^(dangling|notice|warning).*$/gm, '').trim(), '');
  } finally { await g.close(); }
});
test('GitHub: when it asks to wait, what went through is kept and the next sync goes on from there; when it keeps a version differently, nothing moves', async () => {
  const root = bare(), g = await hub(root, { limit: 30 }), h = await design(); for (let i = 0; i < 20; i++) { h.put({ id: 'm' + i, at: i }); await h.s.save(); } const p1 = github({ repo: 'me/r', token: 't0k', api: g.url }); try {
    await assert.rejects(h.s.sync(p1), /asks to wait/); assert.ok(p1.done.size > 20); g.st.limit = Infinity; const was = g.log.length, p2 = github({ repo: 'me/r', token: 't0k', api: g.url, sent: [...p1.done] }); await h.s.sync(p2); assert.ok(g.log.length - was < 45); assert.equal(out(g.dir, 'rev-parse', 'main'), h.s.tip);
    g.st.twist = true; h.put({ id: 'z', at: 1 }); const at = out(g.dir, 'rev-parse', 'main'); await assert.rejects(h.s.sync(p2), /nothing was changed there/); assert.equal(out(g.dir, 'rev-parse', 'main'), at);
  } finally { await g.close(); }
});
test('a real answer from GitHub: a signed version of this library comes out in its exact bytes', () => { const j = JSON.parse(fs.readFileSync(new URL('./fixtures/github-commits.json', import.meta.url))); assert.ok(j.length > 1); for (const c of j) assert.ok(rebuilt('commit', c), c.sha); });
test('a folder: an ordinary repository appears, Git finds it clean, and work done there comes back', async () => {
  const d = tmp(), port = folder({ dir: handle(d) }), h = await design(); await h.s.sync(port); assert.equal(out(d, 'status', '--porcelain'), ''); assert.equal(out(d, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main'); assert.equal(out(d, 'fsck', '--strict', '--full'), ''); assert.equal(JSON.parse(fs.readFileSync(d + '/notes.json'))[0].text, 'é');
  edit('"at":1', '"at":3')(d); h.put({ id: 'n3', at: 3 }); await assert.rejects(h.s.sync(port), /notes.json was changed in the folder/); assert.equal(out(d, 'log', '-1', '--format=%s'), 'First idea'); git(d, ['checkout', '-q', '-b', 'side']); fs.writeFileSync(d + '/brief.md', '# Brief'); git(d, ['add', '.']); git(d, ['commit', '-q', '-m', 'In the folder']); git(d, ['gc', '-q']); git(d, ['tag', 'light']);
  await h.s.sync(port); assert.equal(out(d, 'status', '--porcelain'), ''); assert.equal(out(d, 'log', '-1', '--format=%s', 'main'), 'Put n3'); assert.deepEqual(h.s.away().map((b) => b.name), ['Side']); await h.s.go('refs/heads/side'); assert.equal(h.doc.notes[0].at, 3); h.put({ id: 'n4', at: 4 }); await h.s.sync(port); assert.equal(out(d, 'status', '--porcelain'), ''); assert.ok(fs.existsSync(d + '/brief.md')); assert.equal(JSON.parse(fs.readFileSync(d + '/notes.json')).length, 2); assert.equal(out(d, 'fsck', '--strict', '--full'), '');
  const e = tmp(); fs.writeFileSync(e + '/holiday.jpg', 'x'); await assert.rejects(folder({ dir: handle(e) }).list(), /other files in it/);
});
test('names of repositories as people paste them', () => { for (const s of ['me/house', 'https://github.com/me/house', 'github.com/me/house.git', 'git@github.com:me/house.git'.replace('git@', ''), ' https://www.github.com/me/house/ ']) assert.equal(repoName(s), 'me/house', s); for (const s of ['house', 'https://gitlab.com/me/house', 'a/b/c', '']) assert.equal(repoName(s), null, s); });

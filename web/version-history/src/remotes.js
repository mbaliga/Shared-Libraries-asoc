// Places a history can be kept outside the browser. Each is a port with three calls, so the session never knows which one it has:
//   list() { refs: { name: sha }, head }                                    what is there
//   get(want, have, has(sha), tell, read(sha)) [{ sha, type, data }]        objects that are missing here
//   put([{ ref, from, to }], names, object(sha), tell) refs or nothing      objects, then the names that point to them; never by force
// server: any Git server over https that lets web pages in. github: GitHub's web interface, since github.com itself does not let web
// pages speak Git. folder: a folder on the computer, written as an ordinary repository that every Git tool opens.
import { utf8, text, concat, base64, sha1, unhex } from './bytes.js';
import { nameOf, commitBytes, tagBytes, treeBytes, readTree, readHeaded, unpack1, pack1 } from './objects.js';
import { writePack, readPack } from './pack.js';
import { MARK } from './names.js';

const say = (m, why) => Object.assign(new Error(m), { why });
const reach = async (f, where) => { try { return await f(); } catch (e) { if (e instanceof TypeError) throw say(`${where} did not answer this page. Either there is no connection, or it does not let web pages in.`, 'closed'); throw e; } };

// ── a Git server over https (the "smart" protocol, version 0)
const pkt = (s) => { const b = typeof s === 'string' ? utf8(s) : s; return concat([utf8((b.length + 4).toString(16).padStart(4, '0')), b]); }, FLUSH = utf8('0000');
function* pkts(b) { for (let p = 0; p + 4 <= b.length;) { const n = parseInt(text(b.subarray(p, p + 4)), 16); if (!(n >= 0) || p + n > b.length) throw new Error('The server’s answer was cut short. Try again.'); if (n < 4) { p += 4; yield null; } else { yield b.subarray(p + 4, p + n); p += n; } } }
export function server({ url, user = '', token = '' }, go = fetch) {
  const at = String(url).trim().replace(/\/+$/, ''), host = (() => { try { return new URL(at).host; } catch { throw new Error('That is not a web address.'); } })(), auth = token ? { authorization: 'Basic ' + base64(utf8(`${user || 'git'}:${token}`)) } : {};
  if (token && !/^https:|^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(at)) throw new Error('Use an https address, so that nobody can read the token on its way.');
  const call = (path, o = {}) => reach(async () => { const r = await go(at + path, { ...o, credentials: 'omit', headers: { ...auth, ...(o.headers || {}) } }); if (r.status === 401 || r.status === 403) throw say(token ? 'The server did not accept the token.' : 'The server asks who you are. Add a token.', 'auth'); if (r.status === 404) throw say('There is no repository at that address, or the token may not see it.', 'missing'); if (!r.ok) throw say(`The server answered ${r.status}.`); return new Uint8Array(await r.arrayBuffer()); }, host);
  const refsOf = async (service) => { const refs = {}, l = [...pkts(await call(`/info/refs?service=${service}`))]; let caps = '', head = null; if (!l[0] || !text(l[0]).startsWith('# service=')) throw say('There is no Git repository at that address.', 'missing'); for (const p of l.slice(1)) { if (!p) continue; let s = text(p).replace(/\n$/, ''); const z = s.indexOf('\0'); if (z >= 0) { caps = s.slice(z + 1); s = s.slice(0, z); } const [sha, ref] = s.split(' '); if (/^0+$/.test(sha) || ref.endsWith('^{}')) continue; if (ref !== 'HEAD') refs[ref] = sha; } const m = /symref=HEAD:(\S+)/.exec(caps); if (m) head = m[1]; return { refs, head, caps }; };
  return {
    list: () => refsOf('git-upload-pack'),
    async get(want, have) {
      const body = concat([...want.map((s, i) => pkt(`want ${s}${i ? '' : ' side-band-64k ofs-delta no-progress'}\n`)), FLUSH, ...have.slice(0, 256).map((s) => pkt(`have ${s}\n`)), pkt('done\n')]), b = await call('/git-upload-pack', { method: 'POST', body, headers: { 'content-type': 'application/x-git-upload-pack-request' } }), parts = [];
      for (const p of pkts(b)) { if (!p) continue; if (p[0] === 1) parts.push(p.subarray(1)); else if (p[0] === 3) throw new Error(`The server stopped: ${text(p.subarray(1)).trim()}`); } return readPack(concat(parts));
    },
    async put(moves, names, object) {
      const { caps } = await refsOf('git-receive-pack'), zero = '0'.repeat(40), list = []; for (const s of names) list.push(await object(s)); const body = concat([...moves.map((m, i) => pkt(`${m.from || zero} ${m.to} ${m.ref}${i ? '' : `\0report-status${/\batomic\b/.test(caps) ? ' atomic' : ''}`}\n`)), FLUSH, await writePack(list)]);
      const b = await call('/git-receive-pack', { method: 'POST', body, headers: { 'content-type': 'application/x-git-receive-pack-request' } }), l = [...pkts(b)].filter(Boolean).map((p) => text(p).trim()); if (l[0] !== 'unpack ok') throw new Error(`The server did not take the versions: ${(l[0] || 'no answer').replace(/^unpack /, '')}`); const no = l.find((x) => x.startsWith('ng ')); if (no) throw say(/atomic|fetch first|non-fast-forward|stale|cannot lock|failed to update|reference already exists/.test(no) ? 'Someone sent a version a moment ago. Sync again to get it first.' : `The server did not take the versions: ${no.split(' ').slice(2).join(' ')}`, 'moved');
    },
  };
}

// ── GitHub, through the web interface it opens to web pages
/** A commit or tag as GitHub describes it, in Git's exact bytes. GitHub leaves out the time zone and the last line break unless it is signed, so those are tried until the name fits. */
export function rebuilt(kind, j) {
  const v = j.verification, fits = (b) => (nameOf(kind, b) === j.sha ? b : null);
  if (v?.payload && v.signature) { const [h, ...m] = v.payload.split('\n\n'), sig = v.signature.replace(/\n$/, '').split('\n').join('\n '); for (const p of kind === 'tag' ? [`${v.payload}${v.signature}`, `${v.payload}${v.signature}\n`] : [`${h}\ngpgsig ${sig}\n\n${m.join('\n\n')}`, `${h}\ngpgsig ${sig}\n \n\n${m.join('\n\n')}`]) { const b = fits(utf8(p)); if (b) return b; } }
  const sec = (p) => Math.floor(Date.parse(p.date) / 1000), who = (p, zone) => ({ name: p.name, email: p.email, time: sec(p), zone }), zones = ['+0000']; for (let q = -48; q <= 56; q++) if (q) zones.push(`${q < 0 ? '-' : '+'}${String(Math.floor(Math.abs(q) / 4)).padStart(2, '0')}${String((Math.abs(q) % 4) * 15).padStart(2, '0')}`);
  const make = (za, zc, end) => (kind === 'tag' ? tagBytes({ object: j.object.sha, type: j.object.type, tag: j.tag, tagger: who(j.tagger, za), message: j.message + end }) : commitBytes({ tree: j.tree.sha, parents: j.parents.map((p) => p.sha), author: who(j.author, za), committer: who(j.committer, zc), message: j.message + end }));
  for (const end of ['', '\n']) { for (const z of zones) { const b = fits(make(z, z, end)); if (b) return b; } } if (kind === 'commit') for (const end of ['\n', '']) for (const a of zones) for (const c of zones) { const b = a !== c && fits(make(a, c, end)); if (b) return b; } return null;
}
export const repoName = (s) => { const m = /^(?:https?:\/\/)?(?:www\.)?(?:github\.com[/:])?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(s).trim()); return m ? `${m[1]}/${m[2]}` : null; };
export function github({ repo, token = '', api = 'https://api.github.com', sent = [] }, go = fetch) {
  const done = new Set(sent), call = (path, o = {}) => reach(async () => {
    const r = await go(`${api}/repos/${repo}${path}`, { method: o.method || (o.body ? 'POST' : 'GET'), credentials: 'omit', cache: 'no-store', headers: { accept: o.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...(o.body ? { 'content-type': 'application/json' } : {}) }, body: o.body ? JSON.stringify(o.body) : undefined });
    if (r.ok) return o.raw ? new Uint8Array(await r.arrayBuffer()) : r.status === 204 ? null : r.json(); const j = await r.json().catch(() => ({})), m = j.message || '';
    if (r.status === 429 || (r.status === 403 && (/rate limit|abuse/i.test(m) || r.headers.get('x-ratelimit-remaining') === '0'))) throw say('GitHub asks to wait a while. What went through is kept, so sync again later to go on from there.', 'wait'); if (r.status === 401) throw say('GitHub did not accept the token. It may have run out.', 'auth'); if (o.maybe?.includes(r.status)) return { status: r.status, message: m }; if (r.status === 403) throw say('This token may not write to that repository. It needs “Contents: read and write”.', 'auth'); if (r.status === 404) throw say(token ? 'There is no such repository, or the token was not given it.' : 'There is no such repository, or it is private. Add a token.', 'missing'); throw say(`GitHub answered ${r.status}${m ? ': ' + m : ''}`);
  }, 'GitHub');
  const many = async (path) => { const out = []; for (let p = 1; ; p++) { const l = await call(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${p}`, { maybe: [409] }); if (!Array.isArray(l)) return out; out.push(...l); if (l.length < 100) return out; } };
  let empty = false, hold = null; const HOLD = 'About to send a history here'; const check = (want, got) => { if (want !== got.sha) throw new Error('GitHub kept a version differently from how it was sent, so nothing was changed there. Use a folder or a file instead, and please report this.'); done.add(want); };
  return {
    done, about: () => call('').then((r) => ({ isPublic: !r.private, canWrite: !!r.permissions?.push, branch: r.default_branch, name: r.full_name })),
    async list() { const refs = {}; for (const k of ['heads', 'tags']) for (const r of await many(`/git/matching-refs/${k}/`)) refs[r.ref] = r.object.sha; empty = !Object.keys(refs).length; hold = null; const only = Object.entries(refs); if (only.length === 1) { const c = await call(`/git/commits/${only[0][1]}`, { maybe: [404] }); if (c.message === HOLD) { hold = c.sha; return { refs: {}, head: null }; } } const { branch } = await this.about(); return { refs, head: refs['refs/heads/' + branch] ? 'refs/heads/' + branch : null }; },
    async get(want, _have, has, tell) {
      const out = [], got = new Set(), blobs = []; let n = 0; const mine = async (s) => got.has(s) || has(s), keep = (sha, type, data) => { if (!data || nameOf(type, data) !== sha) throw new Error('A version on GitHub could not be read exactly, so none were taken. Use “git bundle” or a folder for this repository.'); got.add(sha); out.push({ sha, type, data }); };
      const trees = async (sha) => { if (await mine(sha)) return; const j = await call(`/git/trees/${sha}`); if (j.truncated) throw new Error('A folder in that repository is too large to read this way.'); const e = j.tree.map((x) => ({ mode: x.mode.replace(/^0/, ''), name: x.path, sha: x.sha, type: x.type })); keep(sha, 'tree', treeBytes(e)); for (const x of e) if (x.type === 'tree') await trees(x.sha); else if (x.type === 'blob' && !(await mine(x.sha))) { got.add(x.sha); blobs.push(x.sha); } };
      const q = []; for (let s of want) { for (let i = 0; i < 5 && !(await mine(s)); i++) { const t = await call(`/git/tags/${s}`, { maybe: [404] }); if (t.status === 404) break; keep(s, 'tag', rebuilt('tag', t)); s = t.object.sha; } q.push(s); }
      while (q.length) { const s = q.pop(); if (await mine(s)) continue; const j = await call(`/git/commits/${s}`); keep(s, 'commit', rebuilt('commit', j)); tell?.(`Getting versions, ${++n}`); await trees(j.tree.sha); q.push(...j.parents.map((p) => p.sha)); }
      for (let i = 0; i < blobs.length; i += 6) await Promise.all(blobs.slice(i, i + 6).map(async (s) => { const data = await call(`/git/blobs/${s}`, { raw: true }); keep(s, 'blob', data); })); return out;
    },
    async put(moves, names, object, tell) {
      if (!token) throw say('Sending needs a token.', 'auth'); if (empty) { hold = (await call(`/contents/${MARK}`, { method: 'PUT', body: { message: HOLD, content: base64(utf8('{}\n')) } })).commit.sha; empty = false; } // GitHub takes no objects into a repository with nothing in it, so one placeholder goes first and our own first branch replaces it. One left by a send that was cut short is known by its message
      const kids = new Set(names), commits = [], tags = []; for (const s of names) { const o = await object(s); if (o.type === 'commit') commits.push(s); else if (o.type === 'tag') tags.push(s); } let n = 0;
      const treeUp = async (sha) => { if (!kids.has(sha) || done.has(sha)) return; const tree = []; for (const e of readTree((await object(sha)).data)) { if (e.mode === '40000') await treeUp(e.sha); else if (kids.has(e.sha) && !done.has(e.sha)) { const { data } = await object(e.sha); let s = null; if (data.length < 400000) { s = text(data); if (nameOf('blob', utf8(s)) !== e.sha) s = null; } if (s != null) { tree.push({ path: e.name, mode: e.mode, type: 'blob', content: s, sent: e.sha }); continue; } check(e.sha, await call('/git/blobs', { body: { content: base64(data), encoding: 'base64' } })); } tree.push({ path: e.name, mode: e.mode === '40000' ? '040000' : e.mode, type: e.mode === '40000' ? 'tree' : 'blob', sha: e.sha }); } const own = tree.map((t) => t.sent).filter(Boolean); check(sha, await call('/git/trees', { body: { tree: tree.map(({ sent, ...t }) => t) } })); for (const s of own) done.add(s); };
      const iso = (p) => new Date(p.time * 1000).toISOString().replace('.000', ''), who = (p) => ({ name: p.name, email: p.email, date: iso(p) });
      for (const s of commits) { tell?.(`Sending versions, ${++n} of ${commits.length}`); if (done.has(s)) continue; const c = readHeaded((await object(s)).data); await treeUp(c.tree); if (c.gpgsig || c.author.zone !== '+0000') { const there = await call(`/git/commits/${s}`, { maybe: [404] }); if (there.sha === s) { done.add(s); continue; } if (c.gpgsig) throw new Error('This branch holds a signed version made with another Git tool. Send it with that tool once, and it syncs from then on.'); } check(s, await call('/git/commits', { body: { message: c.message, tree: c.tree, parents: c.parents, author: who(c.author), committer: who(c.committer) } })); }
      for (const s of tags) if (!done.has(s)) { const t = readHeaded((await object(s)).data); check(s, await call('/git/tags', { body: { tag: t.tag, message: t.message, object: t.object, type: t.type, tagger: who(t.tagger) } })); }
      for (const m of moves) { const over = hold && (await call(`/git/${m.ref}`, { maybe: [404] })).object?.sha === hold, r = m.from || over ? await call(`/git/${m.ref}`, { method: 'PATCH', body: { sha: m.to, force: !!over }, maybe: [422] }) : await call('/git/refs', { body: { ref: m.ref, sha: m.to }, maybe: [422] }); if (r.status === 422) throw say('Someone sent a version a moment ago. Sync again to get it first.', 'moved'); }
    },
  };
}

// ── a folder on this computer (Chrome and Edge let a page keep one the person picked)
const NO = (e) => e?.name === 'NotFoundError' || e?.name === 'TypeMismatchError';
export function folder({ dir }) {
  const into = async (path, create) => { const p = path.split('/'), f = p.pop(); let d = dir; for (const k of p) d = await d.getDirectoryHandle(k, { create }); return [d, f]; };
  const bytes = async (path) => { try { const [d, f] = await into(path); return new Uint8Array(await (await (await d.getFileHandle(f)).getFile()).arrayBuffer()); } catch (e) { if (NO(e)) return null; throw e; } }, str = async (path) => { const b = await bytes(path); return b && text(b); };
  const write = async (path, v) => { const [d, f] = await into(path, true), w = await (await d.getFileHandle(f, { create: true })).createWritable(); await w.write(v); await w.close(); }, gone = async (path) => { try { const [d, f] = await into(path); await d.removeEntry(f); } catch (e) { if (!NO(e)) throw e; } };
  const files = async (path) => { const out = [], walk = async (d, pre) => { for await (const [n, h] of d.entries()) if (h.kind === 'directory') await walk(h, pre + n + '/'); else out.push(pre + n); }; try { let d = dir; for (const k of path.split('/')) d = await d.getDirectoryHandle(k); await walk(d, ''); } catch (e) { if (!NO(e)) throw e; } return out; };
  let packs = null; const packed = async () => { if (packs) return packs; packs = new Map(); const loose = async (s) => { const b = await bytes(`.git/objects/${s.slice(0, 2)}/${s.slice(2)}`); return b && unpack1(b); }; for (const f of await files('.git/objects/pack')) if (f.endsWith('.pack')) for (const o of await readPack(await bytes('.git/objects/pack/' + f), async (s) => packs.get(s) || loose(s))) packs.set(o.sha, o); return packs; };
  const object = async (s) => { const b = await bytes(`.git/objects/${s.slice(0, 2)}/${s.slice(2)}`); return b ? unpack1(b) : (await packed()).get(s) || null; };
  const refs = async () => { const out = {}; for (const l of ((await str('.git/packed-refs')) || '').split('\n')) { const m = /^([0-9a-f]{40}) (refs\/\S+)$/.exec(l); if (m) out[m[2]] = m[1]; } for (const f of await files('.git/refs')) { const s = ((await str('.git/refs/' + f)) || '').trim(); if (/^[0-9a-f]{40}$/.test(s)) out['refs/' + f] = s; } return out; };
  const headRef = async () => /^ref: (\S+)/.exec((await str('.git/HEAD')) || '')?.[1] || null;
  const listing = async (commit) => { const out = new Map(), walk = async (sha, pre) => { for (const e of readTree((await object(sha)).data)) if (e.mode === '40000') await walk(e.sha, pre + e.name + '/'); else out.set(pre + e.name, e); }; await walk(readHeaded((await object(commit)).data).tree, ''); return out; };
  return {
    list: async () => { packs = null; const all = await refs(); if (!Object.keys(all).length && !(await str('.git/HEAD'))) { for await (const [n] of dir.entries()) if (!n.startsWith('.')) throw say('That folder has other files in it. Pick an empty one, or one that holds this history already.', 'busy'); } return { refs: all, head: await headRef() }; },
    async get(want, _have, has) { const out = [], seen = new Set(), q = [...want]; while (q.length) { const s = q.pop(); if (seen.has(s) || (await has(s))) continue; seen.add(s); const o = await object(s); if (!o) throw new Error('Part of the history in that folder is missing.'); out.push({ sha: s, ...o }); if (o.type === 'tree') q.push(...readTree(o.data).filter((e) => e.mode !== '160000').map((e) => e.sha)); else if (o.type !== 'blob') { const h = readHeaded(o.data); q.push(...(o.type === 'tag' ? [h.object] : [h.tree, ...h.parents])); } } return out; },
    async put(moves, names, get, tell, { show } = {}) {
      if ((await str('.git/config')) == null) { await write('.git/config', '[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n'); await write('.git/objects/info/.keep', ''); await gone('.git/objects/info/.keep'); } const first = (await str('.git/HEAD')) == null, open = first ? show || moves.find((m) => m.ref.startsWith('refs/heads/')).ref : await headRef(), here = moves.find((m) => m.ref === open), now = await refs();
      for (const m of moves) if ((now[m.ref] || null) !== m.from) throw say('The folder changed a moment ago. Sync again to get that first.', 'moved'); if ((await str('.git/index.lock')) != null) throw say('Another Git program is working in that folder. Try again when it is done.', 'busy');
      let n = 0; for (const s of names) { const o = await get(s); await write(`.git/objects/${s.slice(0, 2)}/${s.slice(2)}`, await pack1(o.type, o.data)); if (++n % 20 === 0) tell?.(`Writing, ${n} of ${names.length}`); }
      if (here) { // the files you see in the folder follow the branch that is open there, unless someone has changed one without keeping it
        const was = here.from ? await listing(here.from) : new Map(), next = await listing(here.to), index = []; for (const [p, e] of was) { const b = await bytes(p); if (b && nameOf('blob', b) !== e.sha && nameOf('blob', b) !== next.get(p)?.sha) throw say(`${p} was changed in the folder and is not in a version yet. Commit or undo that there, then sync again.`, 'dirty'); }
        for (const [p, e] of next) { const { data } = await object(e.sha); if (was.get(p)?.sha !== e.sha || !(await bytes(p))) await write(p, data); index.push([p, e, data.length]); } for (const p of was.keys()) if (!next.has(p)) await gone(p); await write('.git/index', indexBytes(index));
      }
      for (const m of moves) await write('.git/' + m.ref, m.to + '\n'); if (first) await write('.git/HEAD', `ref: ${open}\n`);
    },
  };
}
/** Git's list of the files it follows, so that a Git tool finds a clean folder. Times and sizes on disk are left blank and Git looks once itself. */
function indexBytes(list) {
  const u32 = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255], parts = [concat([utf8('DIRC'), new Uint8Array([...u32(2), ...u32(list.length)])])], cmp = (a, b) => { const x = utf8(a[0]), y = utf8(b[0]); for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return x.length - y.length; };
  for (const [p, e] of [...list].sort(cmp)) { const name = utf8(p), n = 62 + name.length, pad = 8 - (n % 8); parts.push(concat([new Uint8Array(24), new Uint8Array(u32(parseInt(e.mode, 8))), new Uint8Array(12), unhex(e.sha), new Uint8Array([Math.min(name.length, 4095) >> 8, Math.min(name.length, 4095) & 255]), name, new Uint8Array(pad)])); }
  const b = concat(parts); return concat([b, sha1(b)]);
}
export const port = (r, go) => ({ server, github, folder })[r.kind](r, go);

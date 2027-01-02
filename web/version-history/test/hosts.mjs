// Stand-ins for Git hosts, over real bare repositories on this machine: Git's own server program behind a token, and the parts of GitHub's
// web interface that remotes.js uses, with the habits seen in GitHub's real answers (no time zone, no last line break, a signed version's
// exact text in `payload`, nothing taken into an empty repository). Any origin may ask, and only the headers GitHub's documents list.
import http from 'node:http'; import { spawn, execFileSync } from 'node:child_process'; import fs from 'node:fs';
import { git, out, tmp } from './toy.mjs';
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE', 'access-control-allow-headers': 'Authorization, Content-Type, If-Match, If-Modified-Since, If-None-Match, If-Unmodified-Since, X-Requested-With', 'access-control-expose-headers': 'ETag, Link, X-RateLimit-Remaining' };
const listen = (f) => new Promise((ok) => { const s = http.createServer(async (q, r) => { const parts = []; for await (const c of q) parts.push(c); if (q.method === 'OPTIONS') { r.writeHead(204, CORS); return r.end(); } f(q, r, Buffer.concat(parts)); }); s.keepAliveTimeout = 0; /* the tests block this process while Git runs, and a line dropped meanwhile would look like a dead host */ s.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((d) => { s.closeAllConnections(); s.close(d); }) })); });
export function bare() { const d = tmp(); git(d, ['init', '-q', '--bare', 'r.git']); git(d + '/r.git', ['config', 'http.receivepack', 'true']); return d; }

export async function gitServer(root, token) {
  const bin = out(root, '--exec-path') + '/git-http-backend', seen = [];
  const s = await listen((q, r, body) => {
    const u = new URL(q.url, 'http://x'); seen.push(q.method + ' ' + u.pathname); if (token && q.headers.authorization !== 'Basic ' + Buffer.from('git:' + token).toString('base64')) { r.writeHead(401, { ...CORS, 'www-authenticate': 'Basic' }); return r.end(); }
    const p = spawn(bin, { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: q.method, CONTENT_TYPE: q.headers['content-type'] || '', CONTENT_LENGTH: String(body.length), REMOTE_ADDR: '127.0.0.1' } }), o = []; p.stdout.on('data', (c) => o.push(c)); p.stdin.on('error', () => {}); p.stdin.end(body);
    // (Git may answer without reading what it was sent, which is no error here)
    p.on('close', () => { const b = Buffer.concat(o), i = b.indexOf('\r\n\r\n'), h = Object.fromEntries(b.subarray(0, i).toString().split('\r\n').map((l) => l.split(': '))); const code = parseInt(h.Status) || 200; delete h.Status; r.writeHead(code, { ...CORS, ...h }); r.end(b.subarray(i + 4)); });
  }); return { ...s, seen };
}

export async function hub(root, { token = 't0k', limit = Infinity, isPrivate = true } = {}) {
  const d = root + '/r.git', log = []; let writes = 0; const st = { limit, twist: false };
  const cat = (sha) => { try { return { type: out(d, 'cat-file', '-t', sha), data: git(d, ['cat-file', out(d, 'cat-file', '-t', sha), sha]) }; } catch { return null; } }, person = (l) => { const m = /^\w+ (.*) <(.*)> (\d+) [+-]\d{4}$/.exec(l); return { name: m[1], email: m[2], date: new Date(m[3] * 1000).toISOString().replace('.000', '') }; };
  const describe = (sha, data) => { const t = data.toString(), i = t.indexOf('\n\n'), h = t.slice(0, i).split('\n'), get = (k) => h.filter((l) => l.startsWith(k + ' ')), sig = /\ngpgsig ((?:.*\n )*.*)/.exec(t.slice(0, i)); return { sha, message: t.slice(i + 2).trimEnd(), v: sig ? { verified: true, signature: sig[1].replace(/\n /g, '\n'), payload: t.replace(sig[0], '') } : { verified: false, signature: null, payload: null }, get }; };
  const say = (p) => { const s = Math.floor(Date.parse(p.date) / 1000); return `${p.name} <${p.email}> ${s} +0000`; }, store = (type, data) => git(d, ['hash-object', '-t', type, '-w', '--stdin'], data).toString().trim();
  const s = await listen((q, r, raw) => {
    const send = (code, j) => { r.writeHead(code, { ...CORS, 'content-type': 'application/json' }); r.end(j === undefined ? '' : JSON.stringify(j)); }, u = new URL(q.url, 'http://x'), path = u.pathname.replace('/repos/me/r', ''), body = raw.length ? JSON.parse(raw) : null, page = Number(u.searchParams.get('page') || 1), m = q.method; log.push(`${m} ${path}`);
    const known = q.headers.authorization === 'Bearer ' + token; if (q.headers.authorization && !known) return send(401, { message: 'Bad credentials' }); if (isPrivate && !known) return send(404, { message: 'Not Found' }); if (path === '') return send(200, { full_name: 'me/r', private: isPrivate, default_branch: 'main', permissions: { push: known } });
    const empty = !out(d, 'for-each-ref'); let x; if (m !== 'GET') { if (!known) return send(404, { message: 'Not Found' }); if (++writes > st.limit) return send(403, { message: 'You have exceeded a secondary rate limit.' }); if (empty && !path.startsWith('/contents/')) return send(409, { message: 'Git Repository is empty.' }); }
    if (m === 'PUT' && path.startsWith('/contents/')) { const blob = store('blob', Buffer.from(body.content, 'base64')), tree = git(d, ['mktree'], `100644 blob ${blob}\t${path.slice(10)}\n`).toString().trim(), c = git(d, ['commit-tree', tree, '-m', body.message]).toString().trim(); git(d, ['update-ref', 'refs/heads/main', c]); return send(201, { commit: { sha: c } }); }
    if ((x = /^\/git\/matching-refs\/(\w+)\/$/.exec(path))) { if (empty) return send(409, { message: 'Git Repository is empty.' }); const l = out(d, 'for-each-ref', '--format=%(refname) %(objectname) %(objecttype)', `refs/${x[1]}/`).split('\n').filter(Boolean).map((l) => { const [ref, sha, type] = l.split(' '); return { ref, object: { sha, type } }; }); return send(200, l.slice((page - 1) * 100, page * 100)); }
    if (m === 'GET' && (x = /^\/git\/(tags|commits|trees|blobs)\/(\w{40})$/.exec(path))) {
      const o = cat(x[2]), kind = x[1].slice(0, -1); if (o?.type !== kind) return send(404, { message: 'Not Found' }); if (kind === 'blob') { r.writeHead(200, CORS); return r.end(o.data); }
      if (kind === 'tree') return send(200, { sha: x[2], truncated: false, tree: git(d, ['ls-tree', '-z', x[2]]).toString().split('\0').filter(Boolean).map((l) => { const [a, p] = l.split('\t'), [mode, type, sha] = a.split(' '); return { path: p, mode, type, sha }; }) }); const j = describe(x[2], o.data);
      if (kind === 'commit') return send(200, { sha: j.sha, message: j.message, tree: { sha: j.get('tree')[0].slice(5) }, parents: j.get('parent').map((l) => ({ sha: l.slice(7) })), author: person(j.get('author')[0]), committer: person(j.get('committer')[0]), verification: j.v }); return send(200, { sha: j.sha, tag: j.get('tag')[0].slice(4), message: j.message, object: { sha: j.get('object')[0].slice(7), type: j.get('type')[0].slice(5) }, tagger: person(j.get('tagger')[0]), verification: j.v });
    }
    if (m === 'GET' && (x = /^\/git\/(refs\/.+)$/.exec(path))) { try { return send(200, { ref: x[1], object: { sha: out(d, 'rev-parse', '--verify', x[1]) } }); } catch { return send(404, { message: 'Not Found' }); } }
    if (path === '/git/blobs') return send(201, { sha: store('blob', Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8')) });
    if (path === '/git/trees') { const l = body.tree.map((t) => { const sha = t.sha || store('blob', t.content); if (!cat(sha)) throw new Error('missing ' + sha); return `${t.mode} ${t.type} ${sha}\t${t.path}`; }); return send(201, { sha: git(d, ['mktree'], l.join('\n') + '\n').toString().trim() }); }
    if (path === '/git/commits') { if (st.twist) body.message += ' '; return send(201, { sha: store('commit', [`tree ${body.tree}`, ...body.parents.map((p) => `parent ${p}`), `author ${say(body.author)}`, `committer ${say(body.committer)}`, '', body.message].join('\n')) }); }
    if (path === '/git/tags') return send(201, { sha: store('tag', [`object ${body.object}`, `type ${body.type}`, `tag ${body.tag}`, `tagger ${say(body.tagger)}`, '', body.message].join('\n')) });
    if (m === 'POST' && path === '/git/refs') { try { out(d, 'rev-parse', '--verify', body.ref); return send(422, { message: 'Reference already exists' }); } catch { git(d, ['update-ref', body.ref, body.sha]); return send(201, { ref: body.ref }); } }
    if (m === 'PATCH' && (x = /^\/git\/(refs\/.+)$/.exec(path))) { const was = out(d, 'rev-parse', x[1]); let ff = true; try { git(d, ['merge-base', '--is-ancestor', was, body.sha]); } catch { ff = false; } log.push(body.force ? 'forced' : 'followed'); if (!ff && !body.force) return send(422, { message: 'Update is not a fast forward' }); git(d, ['update-ref', x[1], body.sha]); return send(200, { ref: x[1] }); }
    send(404, { message: 'Not Found' });
  }); return { ...s, log, st, dir: d };
}

/** A folder handle as Chrome gives one, over a real folder. */
export function handle(dir) {
  const err = (n) => Object.assign(new Error(n), { name: n }), kind = (p) => { try { return fs.statSync(p).isDirectory() ? 'directory' : 'file'; } catch { return null; } };
  return { kind: 'directory', async getDirectoryHandle(n, o = {}) { const p = dir + '/' + n, k = kind(p); if (!k) { if (!o.create) throw err('NotFoundError'); fs.mkdirSync(p); } else if (k === 'file') throw err('TypeMismatchError'); return handle(p); }, async removeEntry(n) { if (!kind(dir + '/' + n)) throw err('NotFoundError'); fs.rmSync(dir + '/' + n); }, async *entries() { for (const n of fs.readdirSync(dir)) yield [n, kind(dir + '/' + n) === 'directory' ? handle(dir + '/' + n) : { kind: 'file' }]; },
    async getFileHandle(n, o = {}) { const p = dir + '/' + n, k = kind(p); if (!k && !o.create) throw err('NotFoundError'); if (k === 'directory') throw err('TypeMismatchError'); if (!k) fs.writeFileSync(p, ''); return { getFile: async () => new Blob([fs.readFileSync(p)]), createWritable: async () => { const l = []; return { write: async (v) => { l.push(Buffer.from(v)); }, close: async () => fs.writeFileSync(p, Buffer.concat(l)) }; } }; } };
}
export { execFileSync };

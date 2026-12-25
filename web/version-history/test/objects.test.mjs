// The Git formats, checked against Git itself.
import test from 'node:test'; import assert from 'node:assert/strict'; import { execFileSync } from 'node:child_process'; import crypto from 'node:crypto'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { sha1, hex, utf8, deflate, inflateAt, concat, base64, unbase64 } from '../src/bytes.js';
import { nameOf, treeBytes, readTree, commitBytes, readHeaded } from '../src/objects.js';
import { writePack, readPack, readBundle } from '../src/pack.js';

export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'version-history-'));
export const git = (cwd, args, input) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], { cwd, input, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'] });

test('sha1 and base64 agree with Node at every length around a block, and on a large input', () => {
  for (const n of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000, 3000001]) { const b = new Uint8Array(crypto.randomBytes(n)); assert.equal(hex(sha1(b)), crypto.createHash('sha1').update(b).digest('hex'), String(n)); if (n < 1e5) assert.deepEqual(unbase64(base64(b)), b); }
});
test('the second inflate finds where a stream ends: stored, fixed and dynamic blocks', async () => {
  const zlib = await import('node:zlib'), inputs = [utf8(''), utf8('a'), utf8('hello hello hello hello'), new Uint8Array(crypto.randomBytes(200000)), utf8('{"id":"n1","type":"note"}\n'.repeat(20000)), utf8(Array.from({ length: 30000 }, (_, i) => (i * 7919) % 1013).join())];
  for (const d of inputs) for (const o of [{ level: 0 }, { level: 1 }, { level: 9 }, { strategy: zlib.constants.Z_FIXED }, { strategy: zlib.constants.Z_HUFFMAN_ONLY }]) { const z = new Uint8Array(zlib.deflateSync(d, o)), r = inflateAt(concat([utf8('xx'), z, utf8('tail')]), 2, d.length); assert.equal(r.end, 2 + z.length); assert.equal(Buffer.compare(r.data, d), 0); }
  const z = await deflate(utf8('abc')); assert.throws(() => inflateAt(z, 0, 2)); assert.throws(() => inflateAt(z.slice(0, 5), 0, 3));
});
test('objects get the names Git gives them', () => {
  const d = tmp(); git(d, ['init']); fs.writeFileSync(d + '/a.txt', 'one\n'); fs.mkdirSync(d + '/a'); fs.writeFileSync(d + '/a/ü.json', '{}'); fs.writeFileSync(d + '/a-b', 'x'); git(d, ['add', '.']); git(d, ['commit', '-m', 'First\n\nBody']);
  const sha = (r) => git(d, ['rev-parse', r]).toString().trim(), raw = (t, r) => new Uint8Array(git(d, ['cat-file', t, r])); assert.equal(nameOf('blob', utf8('one\n')), sha('HEAD:a.txt'));
  const t = raw('tree', 'HEAD^{tree}'); assert.deepEqual(treeBytes(readTree(t).reverse()), t); const c = readHeaded(raw('commit', 'HEAD')); assert.equal(c.author.name, 'T'); assert.equal(c.message, 'First\n\nBody\n'); assert.equal(nameOf('commit', commitBytes(c)), sha('HEAD'));
});
test('a pack we write passes git index-pack --strict, and a pack Git writes with deltas reads back whole', async () => {
  const d = tmp(); git(d, ['init']); const body = Array.from({ length: 4000 }, (_, i) => `{"id":"w${i}","x":${i * 37 % 991}}`);
  for (let i = 0; i < 6; i++) { body[i * 500] = `{"id":"w${i * 500}","x":-${i}}`; fs.writeFileSync(d + '/e.json', body.join('\n')); git(d, ['add', '.']); git(d, ['commit', '-m', 'v' + i]); }
  for (const args of [['--delta-base-offset'], []]) { const p = new Uint8Array(git(d, ['pack-objects', '--stdout', '--revs', '--all', ...args], '')); const list = await readPack(p); assert.equal(list.length, 18); for (const o of list) assert.equal(git(d, ['cat-file', '-t', o.sha]).toString().trim(), o.type);
    const e = tmp(); git(e, ['init']); fs.writeFileSync(e + '/p.pack', await writePack(list)); git(e, ['index-pack', '--strict', '--stdin'], fs.readFileSync(e + '/p.pack')); assert.equal(git(e, ['cat-file', '-p', git(d, ['rev-parse', 'HEAD:e.json']).toString().trim()]).toString(), body.join('\n')); }
  const thin = new Uint8Array(git(d, ['pack-objects', '--stdout', '--thin', '--revs'], 'HEAD\n^HEAD~1\n')), get = async (s) => { const type = git(d, ['cat-file', '-t', s]).toString().trim(); return { type, data: new Uint8Array(git(d, ['cat-file', type, s])) }; }; assert.equal((await readPack(thin, get)).length, 3); await assert.rejects(readPack(thin)); const bad = thin.slice(); bad[40] ^= 1; await assert.rejects(readPack(bad, get));
  git(d, ['bundle', 'create', 'x.bundle', '--all']); const b = readBundle(new Uint8Array(fs.readFileSync(d + '/x.bundle'))); assert.equal(b.refs['refs/heads/main'], git(d, ['rev-parse', 'HEAD']).toString().trim()); assert.equal((await readPack(b.pack)).length, 18);
});

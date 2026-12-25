import test from 'node:test'; import assert from 'node:assert/strict'; import { rows, ago } from '../src/graph.js';
const v = (sha, parents, o = {}) => ({ sha, parents, kind: 'version', names: [], branches: [], time: 0, ...o }), auto = (sha, p) => v(sha, [p], { kind: 'auto' });
test('one line of work is one lane, and versions kept by themselves fold until they are opened', () => {
  const l = [v('e', ['d']), auto('d', 'c'), auto('c', 'b'), auto('b', 'a'), v('a', [])], r = rows(l); assert.deepEqual(r.map((x) => [x.lane, x.count || x.v.sha]), [[0, 'e'], [0, 3], [0, 'a']]); assert.deepEqual(r[1].lines, [[0, 0]]); assert.deepEqual(r[2].lines, []); assert.equal(rows(l, new Set([r[1].fold])).length, 5); assert.equal(rows([v('c', ['b']), auto('b', 'a'), v('a', [])]).length, 3);
});
test('a branch and its return: two lanes that part and meet, and every version is drawn once', () => {
  const l = [v('m', ['x', 'y']), v('y', ['b']), v('x', ['b']), v('b', ['a']), v('a', [])], r = rows(l); assert.deepEqual(r.map((x) => x.lane), [0, 1, 0, 0, 0]); assert.deepEqual(r[0].lines, [[0, 0], [0, 1]]); assert.deepEqual(r[2].lines, [[0, 0], [1, 0]]); assert.equal(new Set(r.map((x) => x.id)).size, 5); const last = r.at(-1); assert.deepEqual(last.lines, []);
  for (let i = 0; i + 1 < r.length; i++) for (const [, to] of r[i].lines) assert.ok(to >= 0); // every line goes somewhere
});
test('times read like a person says them', () => { const n = new Date(2026, 11, 24, 15, 0).getTime(), s = (h) => n / 1000 - h * 3600; assert.equal(ago(s(0), n), 'just now'); assert.equal(ago(s(0.2), n), '12 min ago'); assert.match(ago(s(5), n), /10:00/); assert.match(ago(s(24), n), /^yesterday/); assert.match(ago(s(24 * 20), n), /^\S+ \S+$/); });

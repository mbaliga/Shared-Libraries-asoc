import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkSites, distanceM, judgeLocation } from '../fence.js';

const v = JSON.parse(readFileSync(new URL('./vectors/location.json', import.meta.url)));
for (const c of v.cases) {
  test(`location: ${c.name}`, () => {
    const got = judgeLocation(c.reading, [...v.sites, ...(c.extraSites ?? [])], { siteId: c.siteId, previous: c.previous, onProblem: c.onProblem, nowMs: v.nowMs });
    assert.deepEqual([got.action, got.flags, got.siteId], [c.action, c.flags, c.site]);
  });
}
test('distance is about right', () => assert.ok(Math.abs(distanceM({ lat: 0, lng: 0 }, { lat: 1, lng: 0 }) - 111195) < 100));
test('a bad site is an error, not a silent outside', () => {
  assert.throws(() => checkSites([]));
  assert.throws(() => checkSites([{ id: 'a', fence: { type: 'circle', lat: 91, lng: 0, radiusM: 5 } }]));
  assert.throws(() => checkSites([{ id: 'a', outside: 'warn', fence: { type: 'circle', lat: 1, lng: 1, radiusM: 5 } }]));
  assert.throws(() => judgeLocation({ error: 'denied' }, v.sites, { siteId: 'nowhere' }));
});

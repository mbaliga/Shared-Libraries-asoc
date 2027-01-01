import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVault, memoryStore } from '../vault.js';
import { MODELS } from '../match.js';

const m = MODELS.face.id;
const samples = [[0.1, 0.2, 0.3]];
const consent = { noticeVersion: '1', purpose: 'Sign in' };
const make = (extra = {}) => {
  let t = 1_000_000;
  const store = memoryStore();
  return { store, vault: createVault({ store, now: () => t, ...extra }), pass: (ms) => { t += ms; } };
};

test('nothing is saved without consent, and withdrawing deletes at once', async () => {
  const { vault, store } = make();
  await assert.rejects(vault.save('p1', 'face', m, samples), { code: 'no-consent' });
  await vault.grantConsent('p1', 'face', consent);
  await vault.save('p1', 'face', m, samples);
  assert.deepEqual(await vault.load('p1', 'face', m), samples);
  await vault.withdrawConsent('p1', 'face');
  assert.equal(await vault.load('p1', 'face', m), null);
  assert.ok(!(await store.keys()).some((k) => k.startsWith('template:')));
  assert.ok((await vault.consentOf('p1', 'face')).withdrawnAt);
  await vault.erase('p1');
  assert.equal(await vault.consentOf('p1', 'face'), undefined);
});
test('what is stored is sealed, and cannot be moved to another person', async () => {
  const { vault, store } = make();
  for (const p of ['p1', 'p2']) await vault.grantConsent(p, 'face', consent);
  await vault.save('p1', 'face', m, samples);
  const record = await store.get('template:face:p1');
  assert.ok(!record.sealed.includes('0.1'));
  await store.set('template:face:p2', record);
  assert.equal(await vault.load('p2', 'face', m), null);
});
test('another model or long disuse means enrol again', async () => {
  const { vault, pass } = make({ retainDays: 30 });
  await vault.grantConsent('p1', 'face', consent);
  await vault.save('p1', 'face', m, samples);
  assert.equal(await vault.load('p1', 'face', 'other-model'), null);
  pass(31 * 86_400_000);
  assert.equal(await vault.purge(), 1);
  assert.equal(await vault.load('p1', 'face', m), null);
});
test('five wrong tries lock for a while', async () => {
  const { vault, pass } = make();
  for (let i = 0; i < 4; i++) await vault.recordTry('p1', 'face', false);
  assert.equal(await vault.lockedUntil('p1', 'face'), null);
  await vault.recordTry('p1', 'face', false);
  assert.ok(await vault.lockedUntil('p1', 'face'));
  pass(16 * 60_000);
  assert.equal(await vault.lockedUntil('p1', 'face'), null);
});

test('a save or a try already under way cannot undo a withdrawal', async () => {
  for (const race of [
    (v) => v.save('p', 'face', m, samples),
    (v) => v.recordTry('p', 'face', true),
  ]) {
    const { vault, store } = make();
    await vault.grantConsent('p', 'face', consent);
    await vault.save('p', 'face', m, samples);
    await Promise.allSettled([race(vault), vault.withdrawConsent('p', 'face')]);
    assert.ok(!(await store.keys()).includes('template:face:p'));
  }
});
test('a left-over template without consent is purged and never revived', async () => {
  const { vault, store } = make();
  await vault.grantConsent('p', 'face', consent);
  await vault.save('p', 'face', m, samples);
  const record = await store.get('template:face:p');
  await vault.withdrawConsent('p', 'face');
  await store.set('template:face:p', record);
  assert.equal(await vault.purge(), 1);
  await store.set('template:face:p', record);
  await vault.grantConsent('p', 'face', consent);
  assert.equal(await vault.load('p', 'face', m), null);
});
test('two vaults on one store settle on one key', async () => {
  const store = memoryStore();
  const a = createVault({ store });
  const b = createVault({ store });
  await Promise.all(['p1', 'p2'].map((p) => a.grantConsent(p, 'face', consent)));
  await Promise.all([a.save('p1', 'face', m, samples), b.save('p2', 'face', m, samples)]);
  const c = createVault({ store });
  assert.deepEqual([await c.load('p1', 'face', m), await c.load('p2', 'face', m)], [samples, samples]);
});

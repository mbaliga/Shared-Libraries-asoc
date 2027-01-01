import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, defineGate } from '../policy.js';
import { runGate } from '../gate.js';

const sites = [{ id: 'a', outside: 'block', fence: { type: 'circle', lat: 1, lng: 1, radiusM: 50 } }];
const pass = { status: 'pass' };

test('face or voice needs the device unlock beside it', () => {
  assert.throws(() => defineGate({ require: ['face'] }));
  assert.throws(() => defineGate({ oneOf: ['face', 'voice'] }));
  assert.ok(defineGate({ require: ['face'], biometricAlone: true }));
  assert.ok(defineGate({ require: ['device', 'face'] }));
});
test('a gate with nothing in it, or an unknown or doubled check, is refused', () => {
  for (const bad of [{}, { require: ['retina'] }, { require: ['device'], oneOf: ['device'] }, { require: ['location'] }, { oneOf: ['location', 'device'], sites }]) {
    assert.throws(() => defineGate(bad));
  }
});
test('one of face or voice', () => {
  const gate = defineGate({ require: ['device'], oneOf: ['face', 'voice'] });
  assert.equal(decide(gate, { device: pass, voice: pass, face: { status: 'fail' } }).decision, 'allow');
  assert.equal(decide(gate, { device: pass, face: { status: 'fail' } }).decision, 'block');
});
test('declined goes to a person when the app has that fallback, but a location block does not', () => {
  const gate = defineGate({ require: ['location', 'device'], sites, fallback: 'approval' });
  assert.equal(decide(gate, { location: { action: 'allow', flags: [] }, device: { status: 'declined' } }).decision, 'ask-approval');
  assert.equal(decide(gate, { location: { action: 'block', flags: ['OUTSIDE_FENCE'] }, device: pass }).decision, 'block');
});
test('assurance says how far the result can be trusted', () => {
  const gate = defineGate({ require: ['device'] });
  assert.equal(decide(gate, { device: { status: 'pass', serverVerifiable: true } }).assurance, 'server-verifiable');
  assert.equal(decide(gate, { device: pass }).assurance, 'device');
});
const here = () => ({ fix: { lat: 1, lng: 1, accuracyM: 5, atMs: Date.now() } });
const away = () => ({ fix: { lat: 2, lng: 2, accuracyM: 5, atMs: Date.now() } });

test('the camera is not opened when location blocks, or the unlock fails', async () => {
  const opened = [];
  const runners = (location, device) => ({
    location: async () => location,
    device: async () => device,
    face: async () => { opened.push('face'); return pass; },
  });
  const gate = defineGate({ require: ['location', 'device', 'face'], sites });
  await runGate(gate, runners(away(), pass));
  await runGate(gate, runners(here(), { status: 'fail' }));
  assert.deepEqual(opened, []);
  assert.equal((await runGate(gate, runners(here(), pass))).decision, 'allow');
});
test('a runner that throws or is missing never passes', async () => {
  const gate = defineGate({ require: ['location', 'device'], sites });
  assert.equal((await runGate(gate, { location: async () => { throw new Error('x'); } })).decision, 'block');
  assert.equal((await runGate(gate, {})).decision, 'block');
  assert.equal((await runGate(defineGate({ require: ['device'] }), {})).decision, 'block');
  // a made-up "already judged" answer is not a reading
  assert.equal((await runGate(gate, { location: async () => ({ action: 'allow', flags: [] }), device: async () => pass })).decision, 'block');
  assert.equal(decide(gate, { location: { flags: [] }, device: pass }).decision, 'block');
});
test('the gate applies its own onProblem, and a typo is an error', async () => {
  const soft = [{ ...sites[0], outside: 'flag' }];
  const mocked = { fix: { ...here().fix, mock: true } };
  const gate = defineGate({ require: ['location'], sites: soft, onProblem: { MOCK_LOCATION: 'block' } });
  assert.equal((await runGate(gate, { location: async () => mocked })).decision, 'block');
  assert.throws(() => defineGate({ require: ['location'], sites, onProblem: { MOCK_LOCATION: 'Block' } }));
  assert.throws(() => defineGate({ require: ['location'], sites, onProblem: { MOCKED: 'block' } }));
});

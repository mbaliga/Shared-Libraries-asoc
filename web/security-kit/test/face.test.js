import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, similarity, targets } from '../align.js';
import { createLiveness } from '../liveness.js';
import { capture, createFaceCheck } from '../face.js';
import { createVault, memoryStore } from '../vault.js';
import { observe } from '../face-adapters.js';

const neutral = { faces: 1, yaw: 0, blink: 0, jawOpen: 0, smile: 0, points: [] };
const acted = { blink: { blink: 0.9 }, turnLeft: { yaw: 0.4 }, turnRight: { yaw: -0.4 }, openMouth: { jawOpen: 0.8 }, smile: { smile: 0.9 } };

test('alignment recovers a turned, scaled and shifted face', () => {
  const moved = targets().map(([x, y]) => [2 * (x * Math.cos(0.3) - y * Math.sin(0.3)) + 40, 2 * (x * Math.sin(0.3) + y * Math.cos(0.3)) - 7]);
  const t = similarity(moved, targets());
  moved.forEach((p, i) => apply(t, p).forEach((v, j) => assert.ok(Math.abs(v - targets()[i][j]) < 1e-6)));
});
test('liveness needs each action to start from a still face', () => {
  const l = createLiveness({ actions: ['smile'] });
  assert.equal(l.see({ ...neutral, smile: 0.9, atMs: 0 }).state, 'running'); // already smiling: not armed
  assert.equal(l.see({ ...neutral, smile: 0.9, atMs: 100 }).state, 'running');
  l.see({ ...neutral, atMs: 200 });
  assert.equal(l.see({ ...neutral, smile: 0.9, atMs: 300 }).state, 'passed');
});
test('a still picture times out; two faces or a lost face fail', () => {
  const still = createLiveness({ actions: ['blink'], stepTimeoutMs: 1000 });
  still.see({ ...neutral, atMs: 0 });
  assert.equal(still.see({ ...neutral, atMs: 1200 }).reason, 'too-slow');
  assert.equal(createLiveness({ actions: ['blink'] }).see({ ...neutral, faces: 2, atMs: 0 }).reason, 'more-than-one-face');
  const gone = createLiveness({ actions: ['blink'] });
  gone.see({ ...neutral, atMs: 0 });
  assert.equal(gone.see({ faces: 0, atMs: 2000 }).reason, 'face-lost');
});

const vector = (seed) => Array.from({ length: 128 }, (_, i) => Math.sin(seed * 7 + i) / 8);
/** A camera that does whatever the current prompt asks, showing the person `who()` says. */
function actor(who, { obey = true } = {}) {
  let prompt = '';
  let at = 0;
  const words = { Blink: 'blink', 'Turn your head to your left': 'turnLeft', 'Turn your head to your right': 'turnRight', 'Open your mouth': 'openMouth', Smile: 'smile' };
  return {
    now: () => at,
    frames: async function* () { while (at < 100_000) { at += 300; yield {}; } },
    detect: async () => ({ ...neutral, points: [1], ...(obey ? acted[words[prompt]] ?? {} : {}) }),
    embed: async () => vector(who(at)),
    onPrompt: (p) => { prompt = p; },
  };
}

test('enrol, then the same face passes and another does not', async () => {
  const vault = createVault({ store: memoryStore() });
  let person = 1;
  const camera = actor(() => person);
  const face = createFaceCheck({ vault, ...camera, captureOptions: { now: camera.now } });
  assert.equal((await face.enrol('p', { onPrompt: camera.onPrompt })).status, 'no-consent');
  await vault.grantConsent('p', 'face', { noticeVersion: '1', purpose: 'Sign in' });
  assert.equal((await face.enrol('p', { onPrompt: camera.onPrompt })).status, 'pass');
  assert.equal((await face.verify('p', { onPrompt: camera.onPrompt })).status, 'pass');
  person = 2;
  assert.deepEqual(await face.verify('p', { onPrompt: camera.onPrompt }), { status: 'fail', reason: 'no-match' });
  await vault.withdrawConsent('p', 'face');
  assert.equal((await face.enrol('p')).status, 'no-consent'); // the camera is not opened after withdrawal
});
test('swapping the face half way through is caught', async () => {
  const camera = actor((at) => (at < 1000 ? 1 : 2));
  const got = await capture({ ...camera });
  assert.deepEqual(got, { ok: false, reason: 'face-changed' });
});
test('a refused camera is unavailable, and does not count as a wrong try', async () => {
  const vault = createVault({ store: memoryStore(), maxTries: 1 });
  await vault.grantConsent('p', 'face', { noticeVersion: '1', purpose: 'Sign in' });
  await vault.save('p', 'face', 'dlib-resnet-v1', [vector(1)]);
  const face = createFaceCheck({ vault, frames: async function* () { throw Object.assign(new Error('no'), { name: 'NotAllowedError' }); }, detect: async () => neutral, embed: async () => vector(1) });
  assert.deepEqual(await face.verify('p'), { status: 'unavailable', reason: 'camera-refused' });
  assert.equal(await vault.lockedUntil('p', 'face'), null);
});
test('the turn direction: nose towards the right of the picture is the person turning to their left', () => {
  const marks = [];
  const put = (i, x, y) => { marks[i] = { x, y }; };
  put(263, 0.7, 0.4); put(362, 0.6, 0.4); put(33, 0.3, 0.4); put(133, 0.4, 0.4); put(2, 0.62, 0.6);
  assert.ok(observe({ faceLandmarks: [marks] }, 640, 480).yaw > 0.24);
});

test('a photo shown for the match while someone else does the actions is caught', async () => {
  // The owner's picture at the start and the end; another person's face from the moment an action is asked.
  let acting = false;
  const camera = actor(() => (acting ? 2 : 1));
  const got = await capture({ ...camera, onPrompt: (p) => { camera.onPrompt(p); if (p !== 'Look straight at the camera') acting = true; else if (acting) acting = false; } });
  assert.deepEqual(got, { ok: false, reason: 'face-changed' });
});
test('a face that vanishes or jumps ends the check', async () => {
  const marks = (x) => [[x + 100, 100], [x + 70, 100], [x, 100], [x + 30, 100], [x + 50, 150]];
  for (const [change, reason] of [[{ faces: 0, points: null }, 'face-lost'], [{ points: marks(400) }, 'face-jumped']]) {
    const camera = actor(() => 1);
    let n = 0;
    const got = await capture({ ...camera, detect: async () => ({ ...neutral, points: marks(0), ...(++n > 2 ? change : {}) }) });
    assert.deepEqual(got, { ok: false, reason });
  }
});
test('a camera that never sends a picture does not hang the check', async () => {
  let stopped = false;
  const got = await capture({
    frames: async function* ({ signal }) { await new Promise((done) => signal.addEventListener('abort', done)); stopped = true; },
    detect: async () => neutral, embed: async () => vector(1), timeoutMs: 30,
  });
  assert.deepEqual(got, { ok: false, reason: 'camera-stopped' });
  assert.equal(stopped, true);
});
test('someone already enrolled is not replaced without the device unlock; a lock blocks enrolment', async () => {
  const vault = createVault({ store: memoryStore(), maxTries: 1 });
  await vault.grantConsent('p', 'face', { noticeVersion: '1', purpose: 'Sign in' });
  await vault.save('p', 'face', 'dlib-resnet-v1', [vector(1)]);
  const camera = actor(() => 2);
  const parts = { vault, ...camera, captureOptions: { now: camera.now } };
  assert.deepEqual(await createFaceCheck(parts).enrol('p'), { status: 'fail', reason: 'already-enrolled' });
  assert.equal((await createFaceCheck({ ...parts, authorise: async () => false }).enrol('p')).status, 'declined');
  assert.equal((await createFaceCheck({ ...parts, authorise: async () => true }).enrol('p', { onPrompt: camera.onPrompt })).status, 'pass');
  await vault.recordTry('p', 'face', false);
  await vault.withdrawConsent('p', 'face');
  await vault.grantConsent('p', 'face', { noticeVersion: '1', purpose: 'Sign in' });
  assert.equal((await createFaceCheck(parts).enrol('p')).status, 'locked');
});

test('a slow phone is not a missing face', async () => {
  const camera = actor(() => 1);
  let slow = 0;
  const got = await capture({ ...camera, now: () => camera.now() + slow, embed: async () => { slow += 2000; return vector(1); }, timeoutMs: 600_000 });
  assert.equal(got.ok, true);
});

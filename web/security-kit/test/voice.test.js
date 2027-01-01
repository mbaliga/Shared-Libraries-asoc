import { test } from 'node:test';
import assert from 'node:assert/strict';
import { melFilters, melSpectrogram, resample, trimSilence } from '../audio.js';
import { createVoiceCheck, digitsHeard } from '../voice.js';
import { pieceStarts, readWeights } from '../voice-model.js';
import { createVault, memoryStore } from '../vault.js';

const tone = (seconds, rate = 16000) => Float32Array.from({ length: seconds * rate }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 300 * i) / rate));

test('mel frames have the expected shape and the filters cover the bands', () => {
  assert.equal(melSpectrogram(tone(1)).length, 101);
  assert.equal(melFilters().length, 40);
  assert.ok(melFilters().every((f) => f.some((v) => v > 0)));
});
test('resampling keeps length and loudness', () => {
  const out = resample(tone(1, 48000), 48000);
  assert.equal(out.length, 16000);
  assert.ok(Math.abs(Math.max(...out.slice(200, -200)) - 0.3) < 0.01);
});
test('silence is cut and speech is counted', () => {
  const x = new Float32Array(16000 * 3);
  x.set(tone(1), 16000);
  const t = trimSilence(x);
  assert.ok(Math.abs(t.speechSeconds - 1) < 0.1);
  assert.ok(t.samples.length < 16000 * 1.4);
});
test('pieces', () => { assert.deepEqual(pieceStarts(16000), [0]); assert.ok(pieceStarts(16000 * 5).length > 3); });
test('a wrong weights file is refused', () => assert.throws(() => readWeights(new ArrayBuffer(16))));
test('spoken digits are read from words or figures', () => assert.equal(digitsHeard('four 2, nine one'), '4291'));

test('voice: enrol, match, and the digits when a transcriber is given', async () => {
  const vault = createVault({ store: memoryStore() });
  let who = 0;
  let say = (asked) => asked;
  let asked = '';
  const check = createVoiceCheck({
    vault,
    record: async () => ({ samples: tone(5), rate: 16000 }),
    embed: async () => Array.from({ length: 256 }, (_, i) => (i % 2 === who ? 1 : 0)),
    transcribe: async () => say(asked),
    onPrompt: (p) => { asked = p.match(/(\d ){5}\d/)?.[0] ?? ''; },
  });
  await vault.grantConsent('p', 'voice', { noticeVersion: '1', purpose: 'Sign in' });
  assert.equal((await check.enrol('p')).status, 'pass');
  assert.deepEqual(await check.verify('p'), { status: 'pass', liveness: 'passed' });
  say = () => 'nothing like it';
  assert.deepEqual(await check.verify('p'), { status: 'fail', reason: 'wrong-words', liveness: 'failed' });
  say = (a) => a;
  who = 1;
  assert.equal((await check.verify('p')).reason, 'no-match');
  who = 0;
  for (const broken of [() => null, () => { throw new Error('offline'); }]) {
    say = broken;
    assert.deepEqual(await check.verify('p'), { status: 'unavailable', reason: 'could-not-check-words', liveness: 'not-checked' });
  }
  assert.deepEqual(await check.enrol('p'), { status: 'fail', reason: 'already-enrolled' });
});

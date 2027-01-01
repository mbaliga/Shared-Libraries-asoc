// Voice enrolment and voice match, on the device. The recording is thrown away; only the numbers are kept,
// sealed, and only with consent.
//
// A recording of the person passes this check. To make that harder, pass `transcribe`: the person is then asked
// for random digits and must have said them. Without it the result says liveness: 'not-checked'.
//
//   record({ seconds }) -> { samples: Float32Array, rate }   (voice-adapters.js)
//   embed(samples16k)   -> numbers                           (voiceEmbedder below)
import { melSpectrogram, normaliseVolume, RATE, resample, trimSilence } from './audio.js';
import { mayEnrol } from './enrol.js';
import { consistent, matches, MODELS } from './match.js';
import { embedPiece, PARTIAL, pieceStarts, readWeights } from './voice-model.js';

export function voiceEmbedder(weightsBuffer) {
  const weights = readWeights(weightsBuffer);
  return async (samples) => {
    const starts = pieceStarts(samples.length);
    const padded = new Float32Array(Math.max(samples.length, (starts.at(-1) + PARTIAL) * 160));
    padded.set(samples);
    const mel = melSpectrogram(padded);
    const sum = new Array(256).fill(0);
    for (const at of starts) {
      embedPiece(weights, mel.slice(at, at + PARTIAL)).forEach((v, i) => { sum[i] += v / starts.length; });
      await new Promise((next) => setTimeout(next)); // let the screen move between pieces
    }
    const length = Math.hypot(...sum) || 1;
    return sum.map((v) => v / length);
  };
}

export function digits(count = 6) {
  const out = new Uint32Array(count);
  crypto.getRandomValues(out);
  return Array.from(out, (n) => n % 10).join(' ');
}

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
export const digitsHeard = (text) => (String(text).toLowerCase().match(/\d|zero|one|two|three|four|five|six|seven|eight|nine/g) ?? [])
  .map((d) => (d.length === 1 ? d : WORDS.indexOf(d))).join('');

export function createVoiceCheck({ vault, record, embed, transcribe = null, authorise = null, transcribeMs = 10_000, model = MODELS.voice, maxDistance = model.maxDistance, seconds = 6, minSpeechSeconds = 2.5, onPrompt = () => {} }) {
  async function take(text) {
    onPrompt(text);
    let heard;
    try {
      heard = await record({ seconds });
    } catch (e) {
      return { ok: false, unusable: true, reason: e?.name === 'NotAllowedError' ? 'microphone-refused' : 'microphone' };
    }
    const at16k = resample(heard.samples, heard.rate);
    const trimmed = trimSilence(normaliseVolume(at16k));
    if (trimmed.speechSeconds < minSpeechSeconds) return { ok: false, reason: 'too-little-speech', unusable: true };
    return { ok: true, audio: at16k, print: await embed(trimmed.samples) };
  }
  return {
    async enrol(subject, { texts = ['Please read: the quick brown fox jumps over the lazy dog near the old river bank.', 'Please read: on a clear morning we walk to the market and buy fresh bread and oranges.', 'Please count slowly from one to twelve.'] } = {}) {
      if (!(await vault.hasConsent(subject, 'voice'))) return { status: 'no-consent' };
      const refused = await mayEnrol({ vault, subject, kind: 'voice', modelId: model.id, authorise });
      if (refused) return refused;
      const prints = [];
      for (const text of texts) {
        const got = await take(text);
        if (!got.ok) return { status: got.unusable ? 'unavailable' : 'fail', reason: got.reason };
        prints.push(got.print);
      }
      // Different sentences sit further apart than repeats of one, so enrolment allows a little more.
      if (!consistent(model, prints, maxDistance * 1.2)) return { status: 'fail', reason: 'voices-differ' };
      await vault.save(subject, 'voice', model.id, prints);
      return { status: 'pass' };
    },
    async verify(subject) {
      if (await vault.lockedUntil(subject, 'voice')) return { status: 'locked' };
      const templates = await vault.load(subject, 'voice', model.id);
      if (!templates) return { status: 'unavailable', reason: 'not-enrolled' };
      const asked = digits(6);
      const got = await take(`Say these digits, then your full name: ${asked}`);
      if (!got.ok) return { status: 'unavailable', reason: got.reason };
      let liveness = 'not-checked';
      if (transcribe) {
        // The app asked for the digits to be checked. If they cannot be, that is not a pass.
        let timer;
        let text = null;
        try {
          text = await Promise.race([transcribe(got.audio, RATE), new Promise((_, no) => { timer = setTimeout(no, transcribeMs); })]);
        } catch { /* text stays null */ } finally { clearTimeout(timer); }
        if (typeof text !== 'string') return { status: 'unavailable', reason: 'could-not-check-words', liveness };
        liveness = digitsHeard(text).includes(asked.replace(/ /g, '')) ? 'passed' : 'failed';
      }
      const ok = liveness !== 'failed' && matches(model, templates, got.print, maxDistance);
      await vault.recordTry(subject, 'voice', ok);
      return ok ? { status: 'pass', liveness } : { status: 'fail', reason: liveness === 'failed' ? 'wrong-words' : 'no-match', liveness };
    },
  };
}

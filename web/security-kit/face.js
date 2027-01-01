// Face enrolment and face match, on the device. Pictures are looked at and thrown away; only the numbers the
// model makes are kept, sealed, and only with consent.
//
// The camera and the models are handed in, so this file has no dependencies:
//   frames()              async iterator of camera frames
//   detect(frame, atMs)   -> { faces, yaw, blink, jawOpen, smile, points: five [x, y] | null }
//   embed(frame, points)  -> 128 numbers
// face-adapters.js makes detect and embed from MediaPipe and face-api.
import { createLiveness, isNeutral, pickActions } from './liveness.js';
import { consistent, matches, MODELS } from './match.js';

/**
 * Runs the liveness actions and collects templates from neutral frames before and after them.
 * All of them must be the same face, so the face cannot be swapped between the actions and the match.
 */
export async function capture({ frames, detect, embed, model = MODELS.face, liveness = createLiveness({ actions: pickActions(2) }), samples = 3, gapMs = 250, timeoutMs = 45_000, onPrompt = () => {}, now = () => performance.now() }) {
  const before = [];
  const after = [];
  let lastSample = -Infinity;
  const start = now();
  let shown = null;
  for await (const frame of frames()) {
    const atMs = now();
    if (atMs - start > timeoutMs) return { ok: false, reason: 'too-slow' };
    const seen = { ...(await detect(frame, atMs)), atMs };
    if (seen.faces > 1) return { ok: false, reason: 'more-than-one-face' };
    const sample = async (into) => {
      if (isNeutral(seen) && seen.points && atMs - lastSample >= gapMs) {
        into.push(Array.from(await embed(frame, seen.points)));
        lastSample = atMs;
      }
    };
    let prompt = 'Look straight at the camera';
    if (before.length < 1) await sample(before);
    else {
      const view = liveness.see(seen);
      if (view.state === 'failed') return { ok: false, reason: view.reason };
      if (view.state === 'running') prompt = view.prompt;
      else {
        await sample(after);
        if (after.length >= samples) break;
      }
    }
    if (prompt !== shown) onPrompt((shown = prompt));
  }
  if (after.length < samples) return { ok: false, reason: 'camera-stopped' };
  const all = [...before, ...after];
  if (!consistent(model, all)) return { ok: false, reason: 'face-changed' };
  return { ok: true, templates: all };
}

export function createFaceCheck({ vault, frames, detect, embed, model = MODELS.face, maxDistance = model.maxDistance, captureOptions = {} }) {
  // No camera, or permission refused, is not a failed check.
  const take = async (extra) => {
    try {
      return await capture({ frames, detect, embed, model, ...captureOptions, ...extra });
    } catch (e) {
      return { ok: false, unusable: true, reason: e?.name === 'NotAllowedError' ? 'camera-refused' : 'camera-or-model' };
    }
  };
  return {
    async enrol(subject, { onPrompt } = {}) {
      if (!(await vault.hasConsent(subject, 'face'))) return { status: 'no-consent' };
      const got = await take({ onPrompt, samples: 4, liveness: createLiveness({ actions: pickActions(3) }) });
      if (!got.ok) return { status: got.unusable ? 'unavailable' : 'fail', reason: got.reason };
      await vault.save(subject, 'face', model.id, got.templates);
      return { status: 'pass' };
    },
    /** 'unavailable' when the person has no usable template: offer the fallback, then enrol again. */
    async verify(subject, { onPrompt } = {}) {
      if (await vault.lockedUntil(subject, 'face')) return { status: 'locked' };
      const templates = await vault.load(subject, 'face', model.id);
      if (!templates) return { status: 'unavailable', reason: 'not-enrolled' };
      const got = await take({ onPrompt, samples: 2 });
      // A refused camera or a stopped stream is not a wrong face and does not count against the person.
      if (!got.ok && (got.unusable || got.reason === 'camera-stopped')) return { status: 'unavailable', reason: got.reason };
      const ok = got.ok && got.templates.every((t) => matches(model, templates, t, maxDistance));
      await vault.recordTry(subject, 'face', ok);
      return ok ? { status: 'pass' } : { status: 'fail', reason: got.ok ? 'no-match' : got.reason };
    },
  };
}

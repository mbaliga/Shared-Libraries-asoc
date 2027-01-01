// Face enrolment and face match, on the device. Pictures are looked at and thrown away; only the numbers the
// model makes are kept, sealed, and only with consent.
//
// The camera and the models are handed in, so this file has no dependencies:
//   frames({ signal })    async iterator of camera frames, which stops the camera when the signal fires
//   detect(frame, atMs)   -> { faces, yaw, blink, jawOpen, smile, points: five [x, y] | null }
//   embed(frame, points)  -> 128 numbers
// face-adapters.js makes detect and embed from MediaPipe and face-api.
import { createLiveness, isNeutral, pickActions } from './liveness.js';
import { mayEnrol } from './enrol.js';
import { consistent, matches, MODELS } from './match.js';

/** A face that moves or grows this much between two pictures is not one head moving. */
function jumped(a, b) {
  if (!a?.[2] || !b?.[2]) return false;
  const width = (p) => Math.hypot(p[0][0] - p[2][0], p[0][1] - p[2][1]);
  const middle = (p) => [(p[0][0] + p[2][0]) / 2, (p[0][1] + p[2][1]) / 2];
  const [x1, y1] = middle(a);
  const [x2, y2] = middle(b);
  const size = width(b) / (width(a) || 1);
  return Math.hypot(x2 - x1, y2 - y1) > width(a) || size > 1.5 || size < 1 / 1.5;
}

/**
 * Runs the liveness actions and matches the face all the way through, not only at the two ends: when each action
 * starts, when it is done, and a few times a second in between. Pictures taken mid-action are turned or pulling a
 * face, so they may sit a little further off (`looseDistance`). A face that jumps or goes missing ends it. This is
 * to stop someone doing the actions while showing another person's photo for the match.
 *
 * `frames({ signal })` should stop the camera when the signal fires: the time limit does not wait for a frame.
 */
export async function capture({ frames, detect, embed, model = MODELS.face, looseDistance = 0.6, liveness = createLiveness({ actions: pickActions(2) }), samples = 3, gapMs = 250, watchMs = 400, lostMs = 500, timeoutMs = 45_000, onPrompt = () => {}, now = () => performance.now() }) {
  const before = [];
  const during = [];
  const after = [];
  let lastSample = -Infinity;
  let lastLook = -Infinity;
  let lastFace = null;
  let sawFrame = false;
  let lostSince = null;
  let shown = null;
  const start = now();
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  const halted = new Promise((resolve) => stop.signal.addEventListener('abort', () => resolve({ halted: true }), { once: true }));
  const iterator = frames({ signal: stop.signal })[Symbol.asyncIterator]();
  const late = () => ({ ok: false, reason: sawFrame ? 'too-slow' : 'camera-stopped' });
  try {
    for (;;) {
      const next = iterator.next();
      next.catch(() => {}); // it may fail after we have stopped listening
      const step = await Promise.race([next, halted]);
      if (step.halted) return late();
      if (step.done) break;
      sawFrame = true;
      const frame = step.value;
      const atMs = now();
      if (atMs - start > timeoutMs) return late();
      const seen = { ...(await detect(frame, atMs)), atMs };
      if (seen.faces > 1) return { ok: false, reason: 'more-than-one-face' };
      let back = false;
      if (before.length) {
        // Time gone is counted only from a picture with no face, so a slow phone is not a missing person.
        if (seen.faces !== 1) {
          lostSince ??= atMs;
          if (atMs - lostSince > lostMs) return { ok: false, reason: 'face-lost' };
        } else {
          if (jumped(lastFace.points, seen.points)) return { ok: false, reason: 'face-jumped' };
          back = lostSince !== null;
          lostSince = null;
        }
      }
      const look = async (into) => {
        into.push(Array.from(await embed(frame, seen.points)));
        lastLook = atMs;
      };
      let prompt = 'Look straight at the camera';
      if (!before.length) {
        if (isNeutral(seen) && seen.points) { await look(before); lastSample = atMs; lastFace = seen; }
      } else {
        if (seen.faces === 1) lastFace = seen;
        const was = liveness.see(seen);
        if (was.state === 'failed') return { ok: false, reason: was.reason };
        const turned = was.action !== shown?.action;
        shown = { ...shown, action: was.action };
        if (was.state === 'running') {
          prompt = was.prompt;
          const armedNow = was.armed && !shown.armed;
          shown.armed = was.armed;
          if (seen.faces === 1 && seen.points && (back || armedNow || turned || atMs - lastLook >= watchMs)) await look(during);
        } else if (seen.faces === 1 && seen.points) {
          if (turned || back) await look(during);
          if (isNeutral(seen) && atMs - lastSample >= gapMs) { await look(after); lastSample = atMs; }
          if (after.length >= samples) break;
        }
      }
      if (prompt !== shown?.prompt) { shown = { ...shown, prompt }; onPrompt(prompt); }
    }
  } finally {
    clearTimeout(timer);
    stop.abort();
    iterator.return?.().catch(() => {});
  }
  if (after.length < samples) return late().reason === 'too-slow' && after.length ? late() : { ok: false, reason: 'camera-stopped' };
  const ends = [...before, ...after];
  if (!consistent(model, ends) || !during.every((d) => matches(model, ends, d, looseDistance))) return { ok: false, reason: 'face-changed' };
  return { ok: true, templates: ends, during };
}

/**
 * `authorise` should ask for the device unlock and return true. Without it a person who is already enrolled cannot
 * be enrolled again, so whoever holds the phone cannot put their own face under another's name.
 */
export function createFaceCheck({ vault, frames, detect, embed, authorise = null, model = MODELS.face, maxDistance = model.maxDistance, captureOptions = {} }) {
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
      const refused = await mayEnrol({ vault, subject, kind: 'face', modelId: model.id, authorise });
      if (refused) return refused;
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

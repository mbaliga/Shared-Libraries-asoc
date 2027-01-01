// Asks the person to do two or three things in a random order, and watches the camera for them.
// This stops a printed or on-screen still photo. It does NOT stop a video of the person doing the asked thing,
// a live deepfake, or a camera that a changed phone has replaced.
//
// An observation is { faces, yaw, blink, jawOpen, smile, atMs }; yaw is the nose's sideways offset from the
// middle of the eyes, in eye-widths, positive when the person turns to their own left (unmirrored picture).

export const ACTIONS = {
  blink: { prompt: 'Blink', done: (o) => o.blink > 0.5 },
  turnLeft: { prompt: 'Turn your head to your left', done: (o) => o.yaw > 0.24 },
  turnRight: { prompt: 'Turn your head to your right', done: (o) => o.yaw < -0.24 },
  openMouth: { prompt: 'Open your mouth', done: (o) => o.jawOpen > 0.45 },
  smile: { prompt: 'Smile', done: (o) => o.smile > 0.6 },
};

/** Looking at the camera with a still face. Also the only frames used for matching. */
export const isNeutral = (o) => o.faces === 1 && Math.abs(o.yaw) < 0.12 && o.blink < 0.3 && o.jawOpen < 0.2 && o.smile < 0.35;

const randomBelow = (n) => {
  const limit = Math.floor(0x100000000 / n) * n;
  const one = new Uint32Array(1);
  do crypto.getRandomValues(one); while (one[0] >= limit);
  return one[0] % n;
};

export function pickActions(count = 2, pool = Object.keys(ACTIONS)) {
  const left = [...pool];
  const out = [];
  while (out.length < count && left.length) out.push(left.splice(randomBelow(left.length), 1)[0]);
  return out;
}

/**
 * Feed it observations; it answers { state: 'running'|'passed'|'failed', prompt, action, reason? }.
 * Every action must start from a neutral face, so a still picture of someone already smiling passes nothing.
 */
export function createLiveness({ actions = pickActions(), stepTimeoutMs = 8000, lostMs = 1500 } = {}) {
  let step = 0;
  let armed = false;
  let stepStart = null;
  let lastSeen = null;
  let state = 'running';
  let reason;
  const view = () => ({
    state,
    reason,
    action: state === 'running' ? actions[step] : null,
    prompt: state !== 'running' ? '' : armed ? ACTIONS[actions[step]].prompt : 'Look straight at the camera',
  });
  const fail = (why) => { state = 'failed'; reason = why; return view(); };
  return {
    actions,
    see(o) {
      if (state !== 'running') return view();
      stepStart ??= o.atMs;
      lastSeen ??= o.atMs;
      if (o.faces > 1) return fail('more-than-one-face');
      if (o.atMs - stepStart > stepTimeoutMs) return fail('too-slow');
      if (o.faces !== 1) return o.atMs - lastSeen > lostMs ? fail('face-lost') : view();
      if (o.atMs - lastSeen > lostMs) return fail('face-lost');
      lastSeen = o.atMs;
      if (!armed) armed = isNeutral(o);
      else if (ACTIONS[actions[step]].done(o)) {
        step++;
        armed = false;
        stepStart = o.atMs;
        if (step === actions.length) state = 'passed';
      }
      return view();
    },
  };
}

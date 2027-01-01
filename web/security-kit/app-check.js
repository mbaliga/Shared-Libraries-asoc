// One call for an app to make before a moment that matters, such as signing in or clocking in:
//
//   const security = createAppCheck({ moments: { 'clock-in': gate }, runners });
//   const checked = await security.check('clock-in');   // { ok, method, reason?, flagged, needsApproval, outcome }
//
// `ok` is true for allow and flag (record `outcome.reasons` when flagged). `method` names what passed, e.g.
// 'device+face'. A moment with no gate is an error, so a misspelt one cannot pass unchecked.
import { runGate } from './gate.js';

const SAY = {
  'location:OUTSIDE_FENCE': 'You are not at one of the allowed places.',
  'location:DENIED': 'Location is switched off for this app.',
  'location:MOCK_LOCATION': 'The phone is reporting a pretend location.',
  'device:declined': 'The phone unlock was cancelled.',
  'device:unavailable': 'This device has no screen lock the app can use.',
  'device:lost': 'Set up the phone unlock again.',
  'face:locked': 'Too many tries with your face. Wait a little.',
  'voice:locked': 'Too many tries with your voice. Wait a little.',
};
const FALLBACK = { location: 'Your location could not be confirmed.', device: 'The phone unlock did not work.', face: 'Your face was not recognised.', voice: 'Your voice was not recognised.' };

export function reasonFor(outcome) {
  const known = outcome.reasons.find((r) => SAY[r]);
  if (known) return SAY[known];
  const failed = outcome.reasons.find((r) => !r.endsWith(':not-run'));
  return FALLBACK[failed?.split(':')[0]] ?? 'The check did not pass.';
}

export function createAppCheck({ moments, runners }) {
  return {
    connected: true,
    async check(moment) {
      if (!Object.hasOwn(moments, moment)) throw new Error(`No security rule for "${moment}".`);
      const gate = moments[moment];
      const outcome = await runGate(gate, runners);
      const ok = outcome.decision === 'allow' || outcome.decision === 'flag';
      const method = ['device', 'face', 'voice'].filter((c) => outcome.results[c]?.status === 'pass').join('+') || null;
      return {
        ok,
        method,
        reason: ok ? undefined : reasonFor(outcome),
        flagged: outcome.decision === 'flag',
        needsApproval: outcome.decision === 'ask-approval',
        outcome,
      };
    },
  };
}

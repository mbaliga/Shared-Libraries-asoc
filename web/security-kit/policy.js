// Which checks an app wants, and what the results add up to.
//
// Face and voice can be fooled by a good enough photo, recording or fake camera, so a rule that uses either one
// must also ask for the device unlock, unless the app says `biometricAlone: true` and accepts that.
import { checkProblems, checkSites } from './fence.js';

export const CHECKS = ['location', 'device', 'face', 'voice'];

export function defineGate({ require: all = [], oneOf = [], sites, onProblem, fallback = null, biometricAlone = false } = {}) {
  const used = [...all, ...oneOf];
  for (const c of used) if (!CHECKS.includes(c)) throw new Error(`Unknown check ${c}.`);
  if (new Set(used).size !== used.length) throw new Error('A check is listed twice.');
  if (used.length === 0) throw new Error('A gate with no checks lets everyone in.');
  if (oneOf.includes('location')) throw new Error('Location cannot be one of a choice; require it.');
  if (used.includes('location')) {
    checkSites(sites);
    checkProblems(onProblem);
  }
  const camera = used.some((c) => c === 'face' || c === 'voice');
  if (camera && !all.includes('device') && !biometricAlone) {
    throw new Error('Face and voice need the device unlock beside them. Set biometricAlone: true to accept the risk.');
  }
  if (fallback !== null && fallback !== 'approval') throw new Error('The only fallback is "approval" by a person.');
  return Object.freeze({ require: [...all], oneOf: [...oneOf], sites, onProblem, fallback, biometricAlone });
}

/**
 * `results` is { location: judgeLocation(…), device: {status, serverVerifiable}, face: {status}, voice: {status} }.
 * status: 'pass' | 'fail' | 'declined' | 'unavailable' | 'lost' | 'locked'.
 *
 * Returns { decision: 'allow'|'flag'|'block'|'ask-approval', reasons, assurance }.
 * assurance: 'server-verifiable' (a signature a server can check), 'device' (the phone vouched, on the phone
 * only), 'camera' (face or voice alone) or 'none'.
 * Even 'server-verifiable' covers the device unlock only. Face, voice and location stay claims made by the app.
 */
export function decide(gate, results) {
  const reasons = [];
  let blocked = false;
  let flagged = false;
  let failedHard = false;
  const passed = (c) => results[c]?.status === 'pass';
  // Declined, unavailable and lost mean the check could not be made; a person may approve instead. A failed
  // check may also be approved, but is recorded as failed. A location block is never overridden by approval.
  const why = (c) => `${c}:${results[c]?.status ?? 'not-run'}`;

  for (const c of gate.require) {
    if (c === 'location') {
      const r = results.location;
      if (!r) { blocked = failedHard = true; reasons.push('location:not-run'); continue; }
      reasons.push(...(r.flags ?? []).map((f) => `location:${f}`));
      // Anything that does not clearly say allow or flag blocks.
      if (r.action !== 'allow' && r.action !== 'flag') blocked = failedHard = true;
      if (r.action === 'flag') flagged = true;
    } else if (!passed(c)) {
      blocked = true;
      reasons.push(why(c));
    }
  }
  if (gate.oneOf.length && !gate.oneOf.some(passed)) {
    blocked = true;
    reasons.push(...gate.oneOf.map(why));
  }

  const assurance = passed('device')
    ? results.device.serverVerifiable ? 'server-verifiable' : 'device'
    : passed('face') || passed('voice') ? 'camera' : 'none';

  let decision = blocked ? 'block' : flagged ? 'flag' : 'allow';
  if (blocked && !failedHard && gate.fallback === 'approval') decision = 'ask-approval';
  return { decision, reasons, assurance };
}

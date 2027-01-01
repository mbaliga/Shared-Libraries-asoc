// Runs the checks a gate asks for, cheapest and least intrusive first, and stops before the camera when the
// location already blocks. A runner that throws or is missing counts as unavailable.
//
// The location runner returns what readLocation() gives (it may add siteId, previous and serverNowMs). The gate
// judges it against its own sites and onProblem, so the two cannot differ.
import { judgeLocation } from './fence.js';
import { CHECKS, decide } from './policy.js';

export async function runGate(gate, runners) {
  const results = {};
  const safe = async (c) => {
    let got;
    try { got = await runners[c]?.(); } catch { got = undefined; }
    if (c !== 'location') return got ?? { status: 'unavailable' };
    return judgeLocation(got ?? { error: 'unavailable' }, gate.sites, { siteId: got?.siteId, previous: got?.previous, serverNowMs: got?.serverNowMs, nowMs: got?.nowMs, onProblem: gate.onProblem });
  };
  for (const c of CHECKS) {
    const wanted = gate.require.includes(c) || (gate.oneOf.includes(c) && !gate.oneOf.some((x) => results[x]?.status === 'pass'));
    if (!wanted) continue;
    results[c] = await safe(c);
    if (c === 'location' && results[c].action === 'block') break;
    // A required unlock that did not pass ends it: no reason to record a face or a voice.
    if (gate.require.includes(c) && c !== 'location' && results[c].status !== 'pass') break;
  }
  return { ...decide(gate, results), results };
}

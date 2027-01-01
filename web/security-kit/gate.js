// Runs the checks a gate asks for, cheapest and least intrusive first, and stops before the camera when the
// location already blocks. Each runner returns what decide() expects; a runner that throws counts as unavailable.
import { CHECKS, decide } from './policy.js';

export async function runGate(gate, runners) {
  const results = {};
  const safe = async (c) => {
    try {
      return (await runners[c]?.()) ?? { status: 'unavailable' };
    } catch {
      return c === 'location' ? { action: 'block', flags: ['UNAVAILABLE'] } : { status: 'unavailable' };
    }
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

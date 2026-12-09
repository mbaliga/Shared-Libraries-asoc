// RunProgress v1 (WP-16): web/loop-engine/progress.js. Input forms (see conformance/loops/README.md):
//   { op: 'decode', lines: [string] }                 -> { events: [event | null] }
//   { op: 'roundtrip', events: [event] }               -> { identical, events: decode(encode(e)) }
//   { op: 'map', mode?, emits: [{ type, data }] }      -> { events }  (engine emit names -> RunProgress, atMs = t)
//   { op: 'run', ...scripted run (scripted-driver.js) } -> { runState, types: [e], events: [event without t] }
import { decodeProgress, encodeProgress, createProgressMapper, progressFromLedger, stableJson } from '../../../index.js';
import { scriptedRun } from '../scripted-driver.js';

const withoutT = (e) => { const { t, ...rest } = e; void t; return rest; };

export async function run(input) {
  switch (input.op) {
    case 'decode': return { events: input.lines.map(decodeProgress) };
    case 'roundtrip': {
      const events = input.events.map((e) => decodeProgress(encodeProgress(e)));
      return { identical: stableJson(events) === stableJson(input.events), events };
    }
    case 'map': {
      const m = createProgressMapper({ mode: input.mode || 'driver', now: () => 0 });
      return { events: input.emits.flatMap((x) => m.push(x.type, { ...(x.data || {}), atMs: x.atMs ?? 0 })) };
    }
    case 'run': {
      const out = await scriptedRun(input);
      const events = progressFromLedger(out.ledger);
      const lines = events.map(encodeProgress);
      return {
        runState: out.run.runState, types: events.map((e) => e.e), events: events.map(withoutT),
        codecIdentity: stableJson(lines.map(decodeProgress)) === stableJson(events),
      };
    }
    default: return { harnessError: `unknown progress op '${input.op}'` };
  }
}

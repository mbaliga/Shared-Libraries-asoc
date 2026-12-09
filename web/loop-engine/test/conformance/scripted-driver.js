/* A small scripted LoopRunDriver run for the `progress` and `summary` kinds (WP-16): no timers, no delays, so the
   observation is deterministic apart from clock values, which those kinds never compare.

   input: { definition, objective?, params?, options?: { tiers, budget, hardCap },
            executors: { key: [attempt, ...] } }   key resolved like an engine executor key; attempt n uses entry n,
            the last repeats. An attempt is { deltas?: [text], usage?, return? | throw: {message, name?} }. */
import { LoopRunDriver } from '../../index.js';
import { tierOfFrom } from './scenario-harness.js';

export async function scriptedRun(input) {
  const executors = {}; const n = {};
  for (const [key, script] of Object.entries(input.executors || {})) {
    executors[key] = async (_node, _in, ctx) => {
      const i = n[key] = (n[key] || 0) + 1;
      const a = script[Math.min(i - 1, script.length - 1)] || {};
      for (const d of a.deltas || []) ctx.delta(d);
      if (a.usage) ctx.reportUsage(a.usage);
      if (a.throw) { const e = new Error(a.throw.message || 'scripted failure'); if (a.throw.name) e.name = a.throw.name; throw e; }
      return a.return === undefined ? 'ok' : a.return;
    };
  }
  const o = input.options || {};
  const opts = { params: input.params || {} };
  if (o.tiers) opts.tierOf = tierOfFrom(o.tiers);
  if (o.budget) opts.budget = o.budget;
  if (o.hardCap != null) opts.hardCap = o.hardCap;
  const driver = new LoopRunDriver({ executors, idGenerator: () => 'run_vector' });
  return driver.execute(input.definition, input.objective ?? 'go', opts);
}

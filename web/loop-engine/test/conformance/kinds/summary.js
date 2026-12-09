// LoopRunSummary, run records and aggregations (WP-16): web/loop-engine/summary.js and runs.js. Input forms (see
// conformance/loops/README.md):
//   { op: 'check', summary, isPublished? }                     -> { problems: [code] }  (schema + cross-field rules)
//   { op: 'summarize', run: <scripted run>, isPublished?, producedAtUtc? }
//                                                              -> { summary, problems } | { error: code }
//   { op: 'bucket', summary }                                  -> bucketSummary(summary)
//   { op: 'aggregate', records, by }                           -> { rows }
//   { op: 'record', run: <scripted run>, experimentId?, armId? } -> the RunRecord (runId 'run_vector')
//   { op: 'migrate', rows }                                    -> { records }
//   { op: 'exportCsv', records }                               -> { csv }
//   { op: 'percentile', values, q }                            -> { value }
import { summarizeRun, checkSummary, bucketSummary, aggregateRuns, buildRunRecord, migrateLegacyRuns, exportRunsCsv, percentile } from '../../../index.js';
import { scriptedRun } from '../scripted-driver.js';

export async function run(input) {
  switch (input.op) {
    case 'check': return { problems: checkSummary(input.summary, input.isPublished == null ? {} : { isPublished: () => input.isPublished }).map((p) => p.code) };
    case 'summarize': {
      const out = await scriptedRun(input.run);
      try {
        const summary = await summarizeRun(out, input.run.definition, { isPublished: () => input.isPublished === true, producedAtUtc: input.producedAtUtc || '2026-12-09T00:00:00Z' });
        return { summary, problems: checkSummary(summary).map((p) => p.code) };
      } catch (e) { return { error: e.code || e.name }; }
    }
    case 'bucket': return bucketSummary(input.summary);
    case 'aggregate': return { rows: aggregateRuns(input.records, { by: input.by }) };
    case 'record': return JSON.parse(JSON.stringify(await buildRunRecord(await scriptedRun(input.run), input.run.definition, { experimentId: input.experimentId ?? null, armId: input.armId ?? null })));
    case 'migrate': return { records: await migrateLegacyRuns(input.rows) };
    case 'exportCsv': return { csv: exportRunsCsv(input.records) };
    case 'percentile': return { value: percentile(input.values, input.q) };
    default: return { harnessError: `unknown summary op '${input.op}'` };
  }
}

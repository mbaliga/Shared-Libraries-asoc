// Scripted-executor run; input and observation are described in ../scenario-harness.js and the corpus README.
// The match adds the WP-13 ledger invariant (runner total = ledger measured sum) to the generic rules.
export const isolate = true;
export { runScenario as run, matchWithLedgerInvariant as match } from '../scenario-harness.js';

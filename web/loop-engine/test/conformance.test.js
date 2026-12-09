// Runs the shared conformance corpus (conformance/loops at the repo root) against this engine: every vector, every
// kind. Status 'pass' must meet `expected`; 'xfail:<owner>' must not (an unexpected pass fails, so the owner flips
// the status). A kind with no handler in ./conformance/kinds fails. See conformance/loops/README.md.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCorpus, loadHandlers, runVector } from './conformance/runner.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CORPUS = path.resolve(here, '../../../conformance/loops');
const corpus = loadCorpus(CORPUS);
const handlers = await loadHandlers(path.join(here, 'conformance/kinds'));
const tally = { pass: 0, xfail: 0, fail: 0 };

describe(`conformance/loops ${corpus.version} (surface js)`, { concurrency: 4 }, () => {
  after(() => console.log(`# conformance corpus ${corpus.version}: ${corpus.vectors.length} vectors; ${tally.pass} pass, ${tally.xfail} xfail, ${tally.fail} fail`));

  it('every corpus file is a well-formed vector file', () => {
    assert.deepEqual(corpus.problems, []);
    assert.ok(corpus.vectors.length > 0, 'the corpus is empty');
  });

  for (const v of corpus.vectors) {
    it(`${v.id} [${typeof v.status === 'string' ? v.status : v.status.js}]`, async (t) => {
      const r = await runVector(v, handlers, 'js');
      if (r.verdict === 'xfail') { tally.xfail++; t.diagnostic(`xfail (${r.status.slice(6)}): ${r.diffs[0]}`); return; }
      if (r.ok) { tally.pass++; return; }
      tally.fail++;
      assert.fail(`${v.id} (${v.file}) ${r.verdict}:\n  ${r.diffs.join('\n  ')}\n  actual: ${JSON.stringify(r.actual).slice(0, 2000)}`);
    });
  }
});

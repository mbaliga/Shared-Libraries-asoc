/* The JS conformance runner for conformance/loops (README.md there is the normative description).
   - loadCorpus(dir): reads VERSION, validates every corpus file against vector.schema.json, returns the vectors.
   - loadHandlers(dir): the kind -> handler registry, one module per kind in ./kinds/<kind>.js exporting
     `run(input) -> actual` (and `isolate = true` to run in a worker thread with a hard timeout). A kind whose input
     format carries its own comparison rules may also export `match(expected, actual, input) -> null | [diff, ...]`
     (sync or async); it replaces the generic matcher for that kind and is called in the main thread.
   - runVector(vector, handlers, surface): runs one vector and returns { ok, status, verdict, diffs, actual }.
   A vector whose kind has no handler always fails, whatever its status ("an unknown kind fails the run"). */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { validate as validateJsonSchema } from '../../jsonschema.js';
import { match, materialize } from './match.js';

export const SURFACES = ['js', 'jvm', 'forge'];

export function statusFor(vector, surface) {
  const s = vector.status;
  const obj = typeof s === 'string' ? { js: s } : (s || {});
  if (obj[surface]) return obj[surface];
  if (surface === 'forge') return obj.js;
  if (surface === 'jvm') return ['canonicalize', 'semanticDigest'].includes(vector.kind) ? 'xfail:WP-10' : 'xfail:WP-17';
  return 'pass';
}

export function loadCorpus(dir) {
  const version = fs.readFileSync(path.join(dir, 'VERSION'), 'utf8').trim();
  const schema = JSON.parse(fs.readFileSync(path.join(dir, 'vector.schema.json'), 'utf8'));
  const kinds = schema.$defs.kind.enum;
  const vectors = []; const problems = []; const ids = new Map();
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory()) continue;
    const kindDir = ent.name;
    if (!kinds.includes(kindDir)) { problems.push(`${kindDir}/: not a kind listed in vector.schema.json`); continue; }
    for (const f of fs.readdirSync(path.join(dir, kindDir)).filter((n) => n.endsWith('.json')).sort()) {
      const rel = `${kindDir}/${f}`;
      let doc;
      try { doc = JSON.parse(fs.readFileSync(path.join(dir, kindDir, f), 'utf8')); }
      catch (e) { problems.push(`${rel}: not JSON (${e.message})`); continue; }
      const errs = validateJsonSchema(schema, doc);
      if (errs.length) { problems.push(`${rel}: ${errs.slice(0, 3).map((e) => `${e.path} ${e.message}`).join('; ')}`); continue; }
      for (const v of Array.isArray(doc) ? doc : [doc]) {
        if (v.kind !== kindDir) problems.push(`${rel}: vector ${v.id} has kind '${v.kind}' but lives in ${kindDir}/`);
        else if (!v.id.startsWith(`${v.kind}/`)) problems.push(`${rel}: vector id ${v.id} must start with '${v.kind}/'`);
        else if (ids.has(v.id)) problems.push(`${rel}: duplicate vector id ${v.id} (also in ${ids.get(v.id)})`);
        else { ids.set(v.id, rel); vectors.push({ ...v, file: rel }); }
      }
    }
  }
  return { version, kinds, vectors, problems };
}

export async function loadHandlers(dir) {
  const handlers = new Map();
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js')).sort()) {
    const url = pathToFileURL(path.join(dir, f)).href;
    const mod = await import(url);
    handlers.set(f.slice(0, -3), { ...mod, url });
  }
  return handlers;
}

function inWorker(handler, input) {
  const limit = input && typeof input.timeoutMs === 'number' ? input.timeoutMs : 10000;
  return new Promise((resolve) => {
    const w = new Worker(new URL('./worker.js', import.meta.url), { workerData: { handlerUrl: handler.url, input }, resourceLimits: { maxOldGenerationSizeMb: 512 } });
    let finished = false;
    const end = (actual) => { if (finished) return; finished = true; clearTimeout(t); w.terminate().finally(() => resolve(actual)); };
    const t = setTimeout(() => end({ settled: false, terminated: true, note: `no answer within ${limit} ms; worker terminated` }), limit);
    w.once('message', (m) => end(m.actual));
    w.once('error', (e) => end({ harnessError: `${e.name}: ${e.message}` }));
    w.once('exit', (code) => end({ harnessError: `worker exited with code ${code}` }));
  });
}

export async function runVector(vector, handlers, surface = 'js') {
  const status = statusFor(vector, surface);
  const handler = handlers.get(vector.kind);
  if (!handler || typeof handler.run !== 'function') {
    return { ok: false, status, verdict: 'unknown-kind', diffs: [`no handler for kind '${vector.kind}' (add test/conformance/kinds/${vector.kind}.js)`], actual: undefined };
  }
  const input = materialize(vector.input);
  let actual;
  try { actual = handler.isolate ? await inWorker(handler, input) : await handler.run(input); }
  catch (e) { actual = { harnessError: `${e && e.name}: ${e && e.message}` }; }
  let diffs;
  try { diffs = typeof handler.match === 'function' ? await handler.match(vector.expected, actual, input) : match(vector.expected, actual); }
  catch (e) { diffs = [`matcher error: ${e && e.name}: ${e && e.message}`]; }
  if (Array.isArray(diffs) && diffs.length === 0) diffs = null;
  const met = diffs === null;
  if (status === 'pass') return { ok: met, status, verdict: met ? 'pass' : 'fail', diffs, actual };
  return met
    ? { ok: false, status, verdict: 'unexpected-pass', diffs: [`unexpected pass: ${vector.id} now meets its expected value; flip status.${surface} from '${status}' to 'pass'`], actual }
    : { ok: true, status, verdict: 'xfail', diffs, actual };
}

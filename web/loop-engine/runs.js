/* runs.js — run records, the run store, aggregations and exportable reports (WP-16; analytics-10).

   A RunRecord is what an app keeps about one finished run: the loop's identity (loopId, semanticVersion, semantic
   digest), a hash of the parameters (never the parameters), the limits that bound it, how it ended, what it used in
   each budget dimension with provenance flags, and one row per step and per attempt (node, tier, tokens, cost and
   where the cost came from, latency, attempt number). It never holds prompts, outputs, the objective or the project.

     const out = await driver.execute(def, objective, opts);
     const rec = await buildRunRecord(out, def, { experimentId, armId });
     store.put(rec);
     aggregateRuns(store.list({ loopId }), { by: 'node' });

   Stores are injected, like the library: createMemoryRunStore(), or createStorageRunStore({ storage }) over any
   { get(key) -> string|null, set(key, string) } (localStorageAdapter(window.localStorage) in a browser). Money is
   integer minor units with a currency (owner decision D2): sums never mix currencies and an unknown cost is counted,
   never summed as zero. Legacy rows (library.record() history and Forge's activity log) migrate as `legacy: true`
   records whose cost stays a display-only major-unit number with no currency. */

import { sha256Hex } from './digest.js';
import { TERMINAL } from './states.js';

export const RUN_RECORD_FORMAT = 'loop-run-record/1';
export const RUN_RECORDS_EXPORT_FORMAT = 'loop-run-records/1';
export const RUN_REPORT_FORMAT = 'loop-run-report/1';
export const AGGREGATE_DIMENSIONS = Object.freeze(['loop', 'version', 'node', 'model', 'arm', 'day']);

const SUCCEEDED = new Set(['SUCCEEDED_VERIFIED', 'SUCCEEDED_UNVERIFIED']);
const FAILED_OUTCOMES = new Set(['FAILED', 'TIMED_OUT']);
const msOf = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };
const intOrNull = (x) => (Number.isSafeInteger(x) ? x : null);

/** Stable JSON (object keys sorted, recursively): the input of paramsHash. */
export function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}
/** 'sha256:<hex>' of the stable JSON of the run parameters: groups runs by inputs without storing them. */
export async function paramsHash(params) { return 'sha256:' + await sha256Hex(stableJson(params || {})); }

/** Retries of a run: the runner's 'node:retry' events when the ledger is at hand, else the attempts that were retried
 *  (outcome RETRIED, or TIMED_OUT and followed by the same visit's next attempt). */
export function retryCount(out) {
  const entries = out?.ledger?.entries ?? (Array.isArray(out?.ledger) ? out.ledger : null);
  if (Array.isArray(entries)) return entries.filter((e) => e.type === 'node:retry').length;
  const as = out?.result?.attempts || [];
  return as.filter((a, i) => a.outcome === 'RETRIED' || (a.outcome === 'TIMED_OUT' && as[i + 1]?.nodeId === a.nodeId && as[i + 1]?.attemptNumber === a.attemptNumber + 1)).length;
}

function costOfCharge(c) {
  const st = c?.cost?.state ?? null;
  return { costMinor: st === 'priced' ? c.cost.minor : st === 'free' ? 0 : null, costState: st, costSource: c?.cost?.source ?? null };
}

/**
 * The RunRecord of one execute() result ({ run, result, ledger }) of `def`.
 * opts: experimentId, armId (WP-15 experiments), ledgerRows (toLedgerEntries rows, to count placeholder-priced spend).
 */
export async function buildRunRecord(out, def, { experimentId = null, armId = null, ledgerRows = null } = {}) {
  const run = out?.run; const res = out?.result || null;
  if (!run || !run.runId) throw new TypeError('buildRunRecord needs an execute() result with a LoopRun');
  const startedAtMs = msOf(run.createdAtUtc); const endedAtMs = msOf(run.updatedAtUtc);
  const steps = (res?.steps || []).map((s) => ({
    index: s.index, nodeId: s.nodeId, category: s.category ?? null, round: s.round ?? null, attempt: s.attempt ?? 1,
    tier: s.tier ?? null, provider: s.provider ?? null, model: s.model ?? null,
    tokensIn: intOrNull(s.tokensIn), tokensOut: intOrNull(s.tokensOut), tokenSource: s.tokensIn == null && s.tokensOut == null ? 'unreported' : s.estimated ? 'estimated' : 'measured',
    costMinor: s.costMinor ?? null, costState: s.costState ?? null, costSource: s.costSource ?? null, latencyMs: Math.max(0, Math.round(s.durationMs ?? 0)),
  }));
  const charges = res?.attemptCharges || [];
  const attempts = (res?.attempts || []).map((a) => {
    const c = a.charge || charges.find((x) => x.nodeId === a.nodeId && x.attemptNumber === a.attemptNumber) || null;
    return {
      nodeId: a.nodeId, attemptNumber: a.attemptNumber, category: a.nodeCategory ?? null, outcome: a.outcome ?? null,
      latencyMs: a.endedAtMs != null && a.startedAtMs != null ? Math.max(0, Math.round(a.endedAtMs - a.startedAtMs)) : null,
      tier: c?.tier ?? null, model: c?.model ?? null, tokensIn: intOrNull(c?.tokensIn), tokensOut: intOrNull(c?.tokensOut), ...costOfCharge(c),
    };
  });
  const u = res?.usage || null;
  const currency = res?.currency ?? null;
  const unknownAttempts = attempts.filter((a) => a.costState === 'unknown' || a.costState === 'not-measured').length;
  const placeholderMinor = Array.isArray(ledgerRows) ? ledgerRows.filter((r) => r.costSource === 'placeholder').reduce((a, r) => a + (r.estCostMinor || 0), 0) : null;
  const lim = res?.limits || null;
  return {
    format: RUN_RECORD_FORMAT, runId: run.runId, legacy: false,
    loopId: def?.loopId ?? null, semanticVersion: def?.semanticVersion ?? null, semanticDigest: run.definitionDigest ?? null,
    paramsHash: await paramsHash(run.parameters), experimentId, armId,
    limits: lim ? { steps: lim.steps ?? null, wallMs: lim.wallMs ?? null, tokens: lim.tokens ?? null, costMinor: lim.cost ?? null, currency: lim.currency ?? null, toolCalls: lim.toolCalls ?? null, rounds: lim.rounds ?? null } : null,
    runState: run.runState, category: run.terminalReason?.category ?? null, stoppedBecause: res?.stoppedBecause ?? null,
    succeeded: SUCCEEDED.has(run.runState), verified: run.runState === 'SUCCEEDED_VERIFIED',
    startedAtMs, endedAtMs, durationMs: res?.elapsedMs != null ? Math.round(res.elapsedMs) : startedAtMs != null && endedAtMs != null ? endedAtMs - startedAtMs : null,
    usage: {
      tokensIn: u?.tokensIn ?? null, tokensOut: u?.tokensOut ?? null,
      tokens: u && (u.tokensIn != null || u.tokensOut != null) ? (u.tokensIn || 0) + (u.tokensOut || 0) : null,
      tokenSteps: { measured: steps.filter((s) => s.tokenSource === 'measured').length, estimated: steps.filter((s) => s.tokenSource === 'estimated').length, unreported: steps.filter((s) => s.tokenSource === 'unreported').length },
      cost: {
        amountMinor: res ? (res.totalCostMinor ?? 0) : null, currency, known: res ? res.costUnknown == null : false,
        unknownReason: res?.costUnknown ?? null, unknownAttempts, placeholderMinor,
      },
      toolCalls: u?.toolCalls ?? 0, steps: steps.length, attempts: attempts.length, retries: retryCount(out),
      rounds: u?.rounds ?? null, tierSplit: u?.tierSplit ?? null,
    },
    steps, attempts,
  };
}

// ---- legacy migration

const RUN_STATES = new Set(TERMINAL);
/**
 * RunRecords from legacy rows: library.record() history ({at, loopId, goal, state, ok, rounds, score, tokens, cost,
 * reason}) and Forge's activity log ('loopact': {id, kind, loopId, startedAt, endedAt, state, status, rounds, tokens,
 * cost, ...}). Saved-loop and still-running rows are skipped. A library row and an activity row for the same loop that
 * ended within 3 s of each other are one run (the rule Forge's list used); the activity row wins. Record ids are
 * derived from the row, so migrating twice puts the same records. The goal and free-text reason are not kept.
 */
export async function migrateLegacyRuns(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r === 'object' && r.kind !== 'saved' && r.status !== 'running' && typeof r.loopId === 'string');
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const isAct = (r) => 'endedAt' in r || 'startedAt' in r || 'id' in r;
  const acts = list.filter(isAct); const hist = list.filter((r) => !isAct(r));
  const covered = (h) => acts.some((a) => a.loopId === h.loopId && num(a.endedAt) != null && num(h.at) != null && Math.abs(a.endedAt - h.at) < 3000);
  const out = [];
  for (const r of [...hist.filter((h) => !covered(h)), ...acts]) {
    const endedAtMs = num(r.endedAt) ?? num(r.at); const startedAtMs = num(r.startedAt);
    const state = RUN_STATES.has(r.state) ? r.state : null;
    out.push({
      format: RUN_RECORD_FORMAT, runId: 'legacy:' + (await sha256Hex(stableJson(r))).slice(0, 24), legacy: true,
      loopId: r.loopId, semanticVersion: null, semanticDigest: null, paramsHash: null, experimentId: null, armId: null, limits: null,
      runState: state, category: null, stoppedBecause: null,
      succeeded: state ? SUCCEEDED.has(state) : !!r.ok || r.status === 'done', verified: state === 'SUCCEEDED_VERIFIED',
      startedAtMs, endedAtMs, durationMs: startedAtMs != null && endedAtMs != null ? endedAtMs - startedAtMs : null,
      usage: {
        tokensIn: null, tokensOut: null, tokens: num(r.tokens), tokenSteps: null,
        // a legacy cost is a display number of unknown currency and provenance: kept, never summed as measured money
        cost: { amountMinor: null, currency: null, known: false, unknownReason: 'legacy row: currency and provenance unknown', unknownAttempts: null, placeholderMinor: null, legacyMajor: num(r.cost) },
        toolCalls: null, steps: null, attempts: null, retries: null, rounds: num(r.rounds), tierSplit: null,
      },
      steps: [], attempts: [],
    });
  }
  return out;
}

// ---- stores

function matches(r, f = {}) {
  if (f.loopId != null && r.loopId !== f.loopId) return false;
  if (f.semanticVersion != null && r.semanticVersion !== f.semanticVersion) return false;
  if (f.semanticDigest != null && r.semanticDigest !== f.semanticDigest) return false;
  if (f.experimentId != null && r.experimentId !== f.experimentId) return false;
  if (f.armId != null && r.armId !== f.armId) return false;
  if (f.runState != null && r.runState !== f.runState) return false;
  if (f.legacy != null && !!r.legacy !== !!f.legacy) return false;
  if (f.since != null && !(r.endedAtMs != null && r.endedAtMs >= f.since)) return false;
  if (f.until != null && !(r.endedAtMs != null && r.endedAtMs < f.until)) return false;
  return true;
}
const validRecord = (r) => r && typeof r === 'object' && r.format === RUN_RECORD_FORMAT && typeof r.runId === 'string' && r.runId;
const clone = (o) => JSON.parse(JSON.stringify(o));

/** The RunStore contract: put(record) (replaces a record with the same runId), get(runId), list(filter) (stored order,
 *  oldest first), remove(runId), clear(), migrate(legacyRows) -> number of records added. `max` keeps the newest. */
function makeStore(load, save, max) {
  let recs = load();
  const persist = () => { if (recs.length > max) recs = recs.slice(recs.length - max); save(recs); };
  return {
    put(record) {
      if (!validRecord(record)) throw new TypeError(`not a ${RUN_RECORD_FORMAT} record`);
      const i = recs.findIndex((r) => r.runId === record.runId);
      if (i >= 0) recs.splice(i, 1);
      recs.push(clone(record)); persist(); return record.runId;
    },
    get: (runId) => { const r = recs.find((x) => x.runId === runId); return r ? clone(r) : null; },
    list: (filter = {}) => recs.filter((r) => matches(r, filter)).map(clone),
    remove(runId) { const n = recs.length; recs = recs.filter((r) => r.runId !== runId); if (recs.length !== n) persist(); return recs.length !== n; },
    clear() { recs = []; persist(); },
    async migrate(legacyRows) {
      const add = await migrateLegacyRuns(legacyRows);
      let n = 0;
      for (const r of add) if (!recs.some((x) => x.runId === r.runId)) { recs.splice(0, 0, r); n++; } // legacy runs predate every record
      if (n) persist();
      return n;
    },
    get size() { return recs.length; },
  };
}
export function createMemoryRunStore({ max = 1000 } = {}) { return makeStore(() => [], () => {}, max); }
/** A store over injected string storage ({ get, set }); unreadable or blocked storage gives an empty store that still
 *  works for this visit. */
export function createStorageRunStore({ storage, key = 'loop-run-records', max = 500 }) {
  const load = () => { try { const v = JSON.parse(storage.get(key) || '[]'); return Array.isArray(v) ? v.filter(validRecord) : []; } catch { return []; } };
  const save = (recs) => { try { storage.set(key, JSON.stringify(recs)); } catch { /* storage full or blocked */ } };
  return makeStore(load, save, max);
}
/** window.localStorage (or any Storage) as { get, set }. */
export const localStorageAdapter = (ls) => ({ get: (k) => { try { return ls.getItem(k); } catch { return null; } }, set: (k, v) => { try { ls.setItem(k, v); } catch { /* blocked */ } } });

// ---- aggregations

/** Nearest-rank percentile (q in (0,1]) of numbers; null for none. */
export function percentile(values, q) {
  const xs = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!xs.length) return null;
  return xs[Math.min(xs.length, Math.max(1, Math.ceil(q * xs.length))) - 1];
}
const latency = (xs) => ({ p50: percentile(xs, 0.5), p95: percentile(xs, 0.95), n: xs.filter((x) => typeof x === 'number').length });

/** Money totals over items with { costMinor|amountMinor, currency, known }: summed per currency, unknowns counted. */
function moneyOf(items) {
  const byCurrency = {}; let unknown = 0; let legacyMajor = 0; let legacy = 0;
  for (const it of items) {
    if (it.legacyMajor != null) { legacy++; legacyMajor += it.legacyMajor; }
    if (!it.known) { unknown++; continue; }
    if (it.amountMinor == null) continue;
    const c = it.currency ?? 'none';
    byCurrency[c] = (byCurrency[c] || 0) + it.amountMinor;
  }
  const curs = Object.keys(byCurrency).filter((c) => c !== 'none' || byCurrency.none !== 0);
  const single = curs.length <= 1;
  return {
    amountMinor: single ? (curs.length ? byCurrency[curs[0]] : 0) : null, currency: single ? (curs[0] && curs[0] !== 'none' ? curs[0] : null) : null,
    byCurrency, unknown, complete: unknown === 0 && single, ...(legacy ? { legacyRuns: legacy, legacyMajor } : {}),
  };
}

function runGroup(key, recs, extra = {}) {
  const runs = recs.length; const succeeded = recs.filter((r) => r.succeeded).length; const verified = recs.filter((r) => r.verified).length;
  const cost = moneyOf(recs.map((r) => ({ amountMinor: r.usage?.cost?.amountMinor ?? null, currency: r.usage?.cost?.currency ?? null, known: !!r.usage?.cost?.known, legacyMajor: r.usage?.cost?.legacyMajor ?? null })));
  const tokens = recs.reduce((a, r) => a + (r.usage?.tokens || 0), 0);
  const states = {}; for (const r of recs) if (r.runState) states[r.runState] = (states[r.runState] || 0) + 1;
  return {
    key, ...extra, runs, succeeded, verified,
    passRate: runs ? succeeded / runs : null, verifiedRate: runs ? verified / runs : null,
    states, latencyMs: latency(recs.map((r) => r.durationMs)), tokens, cost,
    // cost per verified success: the whole group's spend (failures included) over its verified successes, in minor
    // units of the one currency; null when nothing verified, a cost is unknown, or currencies are mixed
    costPerVerifiedSuccessMinor: verified && cost.complete ? Math.round(cost.amountMinor / verified) : null,
  };
}

function itemGroup(key, items, extra = {}) {
  const failures = items.filter((a) => FAILED_OUTCOMES.has(a.outcome)).length;
  const cost = moneyOf(items.map((a) => ({ amountMinor: a.costMinor, currency: a.currency, known: a.costState === 'priced' || a.costState === 'free' })));
  return {
    key, ...extra, runs: new Set(items.map((a) => a.runId)).size, attempts: items.length,
    succeeded: items.filter((a) => a.outcome === 'SUCCEEDED').length, failures, retries: items.filter((a) => a.outcome === 'RETRIED').length,
    latencyMs: latency(items.map((a) => a.latencyMs)),
    tokensIn: items.reduce((x, a) => x + (a.tokensIn || 0), 0), tokensOut: items.reduce((x, a) => x + (a.tokensOut || 0), 0), cost,
  };
}

const dayOf = (ms) => (ms == null ? 'unknown' : new Date(ms).toISOString().slice(0, 10));
const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
function groupBy(xs, keyOf) { const m = new Map(); for (const x of xs) { const k = keyOf(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; }

/**
 * Aggregate rows over records, sorted by key. `by`:
 *  - 'loop' (loopId), 'version' (loopId@semanticVersion), 'arm' (experimentId/armId), 'day' (UTC date of the end):
 *    run-level rows { key, runs, succeeded, verified, passRate, verifiedRate, states, latencyMs {p50, p95, n},
 *    tokens, cost {amountMinor, currency, byCurrency, unknown, complete}, costPerVerifiedSuccessMinor };
 *  - 'node' (loopId#nodeId) and 'model' (model, from the attempt's charge): attempt-level rows { key, runs, attempts,
 *    succeeded, failures, retries, latencyMs, tokensIn, tokensOut, cost }.
 * Percentiles are nearest-rank. Legacy records count in run-level rows (their cost only as legacyMajor) and have no
 * attempts.
 */
export function aggregateRuns(records, { by = 'loop' } = {}) {
  const recs = (records || []).filter(Boolean);
  if (by === 'node' || by === 'model') {
    const items = recs.flatMap((r) => (r.attempts || []).map((a) => ({ ...a, runId: r.runId, loopId: r.loopId, currency: r.usage?.cost?.currency ?? null })));
    const m = groupBy(items, (a) => (by === 'node' ? `${a.loopId}#${a.nodeId}` : a.model ?? '(unknown model)'));
    return [...m].map(([k, xs]) => itemGroup(k, xs, by === 'node' ? { loopId: xs[0].loopId, nodeId: xs[0].nodeId } : { model: xs[0].model ?? null })).sort(byKey);
  }
  const keyOf = {
    loop: (r) => r.loopId ?? '(unknown loop)',
    version: (r) => `${r.loopId ?? '(unknown loop)'}@${r.semanticVersion ?? '?'}`,
    arm: (r) => `${r.experimentId ?? '(none)'}/${r.armId ?? '(none)'}`,
    day: (r) => dayOf(r.endedAtMs),
  }[by];
  if (!keyOf) throw new RangeError(`aggregateRuns: unknown dimension '${by}' (one of ${AGGREGATE_DIMENSIONS.join(', ')})`);
  const m = groupBy(recs, keyOf);
  return [...m].map(([k, xs]) => runGroup(k, xs, by === 'version' ? { loopId: xs[0].loopId, semanticVersion: xs[0].semanticVersion } : by === 'arm' ? { experimentId: xs[0].experimentId, armId: xs[0].armId } : {})).sort(byKey);
}

/** A report over records: totals plus one aggregate table per requested dimension. Deterministic for the same input
 *  (generatedAtUtc only when given). */
export function buildRunReport(records, { by = ['loop', 'version', 'node', 'model'], generatedAtUtc = null } = {}) {
  const recs = (records || []).filter(Boolean);
  const totals = runGroup('all', recs);
  delete totals.key;
  return { format: RUN_REPORT_FORMAT, ...(generatedAtUtc ? { generatedAtUtc } : {}), records: recs.length, totals, groups: Object.fromEntries(by.map((d) => [d, aggregateRuns(recs, { by: d })])) };
}

// ---- export

/** One CSV cell (RFC 4180 quoting). Text that a spreadsheet would run as a formula (= + - @, tab, CR) is prefixed
 *  with an apostrophe; numbers are written as numbers. */
export function csvCell(v) {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
export const toCsv = (header, rows) => [header.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n') + '\r\n';

export const RUN_CSV_COLUMNS = Object.freeze(['runId', 'loopId', 'semanticVersion', 'semanticDigest', 'paramsHash', 'experimentId', 'armId', 'runState', 'category', 'succeeded', 'verified', 'startedAtUtc', 'endedAtUtc', 'durationMs', 'steps', 'attempts', 'retries', 'tokensIn', 'tokensOut', 'tokens', 'costMinor', 'currency', 'costKnown', 'unknownCostAttempts', 'toolCalls', 'rounds', 'legacy', 'legacyCostMajor']);
const isoOrNull = (ms) => (ms == null ? null : new Date(ms).toISOString());

/** Records as JSON text ({ format, records }). */
export const exportRunsJson = (records, { generatedAtUtc = null } = {}) => JSON.stringify({ format: RUN_RECORDS_EXPORT_FORMAT, ...(generatedAtUtc ? { generatedAtUtc } : {}), records: records || [] }, null, 2);
/** Records as CSV, one row per run (RUN_CSV_COLUMNS). */
export function exportRunsCsv(records) {
  return toCsv(RUN_CSV_COLUMNS, (records || []).map((r) => {
    const u = r.usage || {}; const c = u.cost || {};
    return [r.runId, r.loopId, r.semanticVersion, r.semanticDigest, r.paramsHash, r.experimentId, r.armId, r.runState, r.category, r.succeeded, r.verified,
      isoOrNull(r.startedAtMs), isoOrNull(r.endedAtMs), r.durationMs, u.steps, u.attempts, u.retries, u.tokensIn, u.tokensOut, u.tokens,
      c.amountMinor, c.currency, c.known, c.unknownAttempts, u.toolCalls, u.rounds, !!r.legacy, c.legacyMajor ?? null];
  }));
}
/** One aggregate table (aggregateRuns rows) as CSV; nested values are flattened (latencyMs.p50, cost.amountMinor ...). */
export function exportAggregateCsv(rows) {
  const flat = (o, p = '', out = {}) => { for (const [k, v] of Object.entries(o)) { if (v && typeof v === 'object' && !Array.isArray(v)) flat(v, p + k + '.', out); else out[p + k] = v; } return out; };
  const fr = (rows || []).map((r) => flat(r));
  const header = [...new Set(fr.flatMap((r) => Object.keys(r)))];
  return toCsv(header, fr.map((r) => header.map((h) => r[h] ?? null)));
}

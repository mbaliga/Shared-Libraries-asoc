#!/usr/bin/env node
/* Differential what-if fuzzer (wave-2 fix 4): replayWhatIf against a LIVE run under the same budget.

   For each seeded case it builds a random definition (sequences, forks of 2-4 branches with a maxParallel bound,
   retries with backoff, timeouts, bounded subloops, typed tool nodes, a refine loop), deterministic scripted
   executors that report usage at scripted times on an injected VirtualClock (clock.js), and a pricing book and tier
   binding. It then
     1. runs the case live under a loose budget (the definition's own, or for half of the seeds a cap at a fraction of
        what the unbounded run spent, so that looser budgets run past the recording), and records it;
     2. replays the recording (replayRun): the replay must reproduce the live run exactly (fingerprint below);
     3. for many tighter budgets (steps, wall clock, tokens, money, tool calls, alone and combined) runs the case LIVE
        under that budget and asks replayWhatIf on the loose recording: the answer must equal the answer the live run
        gives (whatIfAnswer) and the what-if's re-executed run must equal the live run (fingerprint). A what-if that
        answers beyondRecording must not contradict the live run up to the point it names; one that refuses
        (WhatIfUnanswerableError) is counted, not compared.

   Usage: node test/differential/whatif-fuzz.mjs [--seed N] [--n CASES] [--json] [--only i,j]
     --json writes { seed, n, cases: [{ id, input, js }] } for the JVM counterpart (WhatIfFuzzTest.kt), where `input`
     is the case (definition, children, script, pricing, tiers, options, budgets) and `js` what this surface observed.
   Without --json it prints counts and every disagreement, and exits 1 on any. */
import { LoopRunDriver, VirtualClock, PricingBook, replayRun, simulateWhatIf, whatIfAnswer, WhatIfUnanswerableError, PRIO_EXEC } from '../../index.js';
import { node, edge, passthrough, baseDef } from '../helpers.js';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** A random case from a seed: { definition, children, script, pricing, tiers, options }. */
export function genCase(seed) {
  const rnd = mulberry32(seed);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const chance = (p) => rnd() < p;
  const nodes = [passthrough('start')];
  const edges = [];
  const gateways = [];
  const children = {};
  const script = {};
  const tiers = {};
  let prev = 'start'; let eN = 0;
  const link = (a, b, label = null, gw = null) => edges.push(edge(`e${eN++}`, a, b, label, gw));
  const cloud = chance(0.7);
  const usageFor = (category) => {
    const reps = [];
    const k = category === 'TYPED_TOOL' ? int(0, 2) : int(1, 2);
    for (let i = 0; i < k; i++) {
      if (category === 'TYPED_TOOL') { reps.push({ toolCalls: chance(0.1) ? pick([-1, 0.5, '2']) : int(0, 3), ...(chance(0.3) ? { tier: 'cloud', cost: { amountMinor: int(1, 40), currency: 'USD' } } : {}) }); continue; }
      const r = chance(0.04) ? pick(['bad-tokens', 'estimate']) : chance(0.3) ? 'book' : 'money';
      if (r === 'bad-tokens') reps.push({ tokensIn: pick([-3, 1.5, '7']), tokensOut: int(0, 50), tier: 'cloud' });
      else if (r === 'estimate') reps.push({ tokensIn: int(1, 50), tokensOut: int(1, 50), tier: 'cloud', measured: false });
      else if (r === 'book') reps.push({ tokensIn: int(0, 400), tokensOut: int(0, 400), tier: 'cloud', model: 'm1', measured: true });
      else reps.push({ tokensIn: int(0, 200), tokensOut: int(0, 200), tier: cloud ? 'cloud' : 'on-device', ...(cloud ? { cost: { amountMinor: int(1, 60), currency: 'USD' } } : {}) });
    }
    return reps;
  };
  const attempts = (id, category, { outputs = null, failFirst = 0, hang = false } = {}) => {
    const n = int(1, 3);
    const out = [];
    for (let i = 0; i < Math.max(n, failFirst + 1); i++) {
      const dur = int(1, 1500) * 2 + 1; // odd: an attempt end never meets a whole-second timeout or backoff exactly
      const reports = usageFor(category).map((u) => ({ at: chance(0.5) ? dur : int(0, dur), usage: u }));
      reports.sort((a, b) => a.at - b.at);
      const fail = i < failFirst;
      out.push({ dur, reports, ...(hang && i === 0 ? { hang: true } : {}), ...(fail ? { throw: { message: `boom ${id} ${i}`, ...(chance(0.3) ? { failureClass: 'TRANSIENT' } : {}) } } : { return: outputs ? outputs[Math.min(i, outputs.length - 1)] : `${id} out ${i}` }) });
    }
    script[id] = out;
  };
  const policies = (nd, { allowTimeout = true } = {}) => {
    if (chance(0.5)) nd.retryPolicy = { maxRetries: int(1, 2), backoff: pick(['NONE', 'FIXED', 'EXPONENTIAL']), baseDelaySeconds: pick([0, 1]), ...(chance(0.2) ? { retryableFailureClasses: ['TRANSIENT'] } : {}) };
    if (allowTimeout && chance(0.3)) nd.timeoutPolicy = { timeoutSeconds: int(1, 2), onTimeout: pick(['FAIL_SAFE', 'RETRY']), graceSeconds: pick([0, 1]) };
    return nd;
  };
  const work = (id) => {
    const category = chance(0.25) ? 'TYPED_TOOL' : 'MODEL_INFERENCE';
    const nd = policies(node(id, category, { implementation: { kind: 'TYPED_SLOT', slotId: `${id}-slot` } }));
    nodes.push(nd);
    tiers[id] = category === 'MODEL_INFERENCE' ? (cloud ? 'cloud' : pick(['on-device', null])) : null;
    const fails = nd.retryPolicy?.maxRetries ? int(0, nd.retryPolicy.maxRetries + (chance(0.2) ? 1 : 0)) : (chance(0.08) ? 1 : 0);
    attempts(id, category, { failFirst: fails, hang: !!nd.timeoutPolicy?.timeoutSeconds && chance(0.4) });
    return id;
  };
  const segs = int(1, 4);
  for (let sI = 0; sI < segs; sI++) {
    const kind = pick(['work', 'work', 'fork', 'fork', 'sub', 'loop']);
    if (kind === 'work') { const id = work(`w${sI}`); link(prev, id); prev = id; continue; }
    if (kind === 'fork') {
      const f = `f${sI}`; const j = `j${sI}`; const g = `gf${sI}`;
      nodes.push(passthrough(f)); link(prev, f);
      const k = int(2, 4);
      const outcomes = [];
      for (let b = 0; b < k; b++) {
        const len = int(1, 2);
        let last = null;
        for (let x = 0; x < len; x++) {
          const id = work(`b${sI}_${b}_${x}`);
          if (x === 0) { link(f, id, `br${b}`, g); outcomes.push({ label: `br${b}`, conditionExpression: null, priority: null, targetNodeId: id }); }
          else link(last, id);
          last = id;
        }
        link(last, j);
      }
      nodes.push(passthrough(j));
      gateways.push({ gatewayId: g, gatewayType: 'PARALLEL', exhaustive: true, joinNodeId: j, outcomes, ...(chance(0.5) ? { maxParallel: int(1, k) } : {}) });
      prev = j; continue;
    }
    if (kind === 'sub') {
      const id = `s${sI}`; const ref = `child.${sI}`;
      const cn = [passthrough('start')]; const ce = [];
      let cp = 'start';
      const len = int(1, 2);
      for (let x = 0; x < len; x++) {
        const cid = `c${sI}_${x}`;
        cn.push(policies(node(cid, 'MODEL_INFERENCE', { implementation: { kind: 'TYPED_SLOT', slotId: `${cid}-slot` } }), { allowTimeout: false }));
        tiers[cid] = cloud ? 'cloud' : null;
        attempts(cid, 'MODEL_INFERENCE', { failFirst: chance(0.15) ? 1 : 0 });
        ce.push(edge(`ce${x}`, cp, cid)); cp = cid;
      }
      cn.push(passthrough('end')); ce.push(edge('ceend', cp, 'end'));
      children[ref] = baseDef({ loopId: `child.${sI}`, nodes: cn, edges: ce });
      const nd = node(id, 'BOUNDED_SUBLOOP', { implementation: { kind: 'EMBEDDED_SUBLOOP', subloopDefinitionRef: ref }, maxRecursionDepth: 2 });
      if (chance(0.3)) nd.retryPolicy = { maxRetries: 1, backoff: 'NONE' };
      nodes.push(nd); link(prev, id); prev = id; continue;
    }
    // loop: r -> q =EXCLUSIVE=> r (again) | next (done)
    const r = `r${sI}`; const q = `q${sI}`; const g = `gl${sI}`;
    const nd = policies(node(r, 'MODEL_INFERENCE', { implementation: { kind: 'TYPED_SLOT', slotId: `${r}-slot` } }));
    nodes.push(nd); tiers[r] = cloud ? 'cloud' : null;
    const rounds = int(1, 3);
    attempts(r, 'MODEL_INFERENCE', { outputs: [...Array(rounds - 1).fill('again'), 'done'] });
    script[r] = Array.from({ length: rounds }, (_, i) => ({ ...script[r][Math.min(i, script[r].length - 1)], return: i < rounds - 1 ? 'again' : 'done' })).concat(script[r].slice(rounds));
    nodes.push(passthrough(q)); link(prev, r); link(r, q);
    const next = `n${sI}`; nodes.push(passthrough(next));
    link(q, r, 'again', g); link(q, next, 'done', g);
    gateways.push({ gatewayId: g, exhaustive: true, outcomes: [
      { label: 'again', conditionExpression: 'contains(again)', priority: 1, targetNodeId: r },
      { label: 'done', conditionExpression: '!contains(again)', priority: 2, targetNodeId: next },
    ] });
    prev = next;
  }
  nodes.push(passthrough('end')); link(prev, 'end');
  const definition = baseDef({ loopId: `fuzz.${seed}`, nodes, edges, gateways, budgets: { steps: 1000, wallClockSeconds: 0, tokens: 100000000, cost: { amountMinor: 100000000, currency: 'USD' }, toolCalls: 1000 } });
  const pricing = { byModel: { m1: { centsPer1kInput: pick([1, 2.5, 10]), centsPer1kOutput: pick([3, 7.25, 30]) } }, fallback: { centsPer1kInput: 1, centsPer1kOutput: 3 }, currency: 'USD' };
  const options = { hardCap: 60, maxParallel: chance(0.3) ? int(1, 3) : null, cancelGraceMs: pick([25, 300]) };
  return { definition, children, script, pricing, tiers, options };
}

/** Scripted executors on `clock`: the k-th call of a node plays the k-th attempt of its script (the last repeats).
 *  An attempt reports at its scripted times and ends after its duration; like a provider call it does not stop when
 *  aborted (it keeps reporting and ends when it would have), so the engine's grace window decides what counts. */
export function scriptedExecutors(c, clock) {
  const calls = {};
  const ex = {};
  for (const [id, steps] of Object.entries(c.script)) {
    ex[id] = (_node, _input, ctx) => {
      const n = calls[id] = (calls[id] || 0) + 1;
      const a = steps[Math.min(n - 1, steps.length - 1)];
      const t0 = clock.now();
      return new Promise((resolve, reject) => {
        const tag = `exec:${id}:${n}`;
        for (const r of a.reports) clock.timerAt(t0 + r.at, () => ctx.reportUsage(r.usage), { prio: PRIO_EXEC, tag });
        if (a.hang) return;
        clock.timerAt(t0 + a.dur, () => {
          if (a.throw) { const e = new Error(a.throw.message); if (a.throw.failureClass) e.failureClass = a.throw.failureClass; reject(e); }
          else resolve(a.return);
        }, { prio: PRIO_EXEC, tag });
      });
    };
  }
  return ex;
}

/** A live run of the case on a fresh VirtualClock under `budget`. */
export async function liveRun(c, budget) {
  const clock = new VirtualClock();
  const book = new PricingBook(c.pricing.byModel, c.pricing.fallback, { currency: c.pricing.currency });
  const drv = new LoopRunDriver({ executors: scriptedExecutors(c, clock), clock, idGenerator: () => 'run_live', pricingBook: book, tierOf: (n) => c.tiers[n.nodeId] ?? null, cancelGraceMs: c.options.cancelGraceMs });
  const out = await clock.run(() => drv.execute(c.definition, 'go', {
    budget, hardCap: c.options.hardCap, maxParallel: c.options.maxParallel ?? undefined,
    resolveSubloop: async (ref) => c.children[ref] ?? null,
  }));
  return { out, ties: clock.ties };
}

const pickKeys = (o, ks) => Object.fromEntries(ks.map((k) => [k, o?.[k] ?? null]));
/** What a run did, as compared between a live run and its replay or what-if. */
export function fingerprint(out) {
  const r = out.result;
  if (!r) return { runState: out.run.runState, terminalReason: out.run.terminalReason, result: null };
  const base = r.runStartMs ?? 0;
  return {
    runState: out.run.runState, terminalReason: out.run.terminalReason, sideEffectState: out.run.sideEffectState,
    stop: pickKeys(r.stop, ['kind', 'reason', 'dimension', 'nodeId', 'detail', 'branch', 'state', 'message']),
    steps: r.steps.map((s) => [s.nodeId, s.branch ?? null, s.output, s.tokensIn, s.tokensOut, s.toolCalls, s.costMinor, s.costState, s.tier, s.durationMs, s.attempt, s.round, s.usageInvalid ?? null, s.subloop?.steps ?? null]),
    usage: r.usage, totalCostMinor: r.totalCostMinor, totalCostMicro: r.totalCostMicro, costUnknown: r.costUnknown, toolCalls: r.toolCalls, elapsedMs: r.elapsedMs,
    attempts: r.attempts.map((a) => [a.nodeId, a.branch ?? null, a.attemptNumber, a.outcome, a.startedAtMs - base, a.endedAtMs == null ? null : a.endedAtMs - base, a.settled !== false, a.endedBy ?? null,
      a.charge ? [a.charge.tokensIn, a.charge.tokensOut, a.charge.toolCalls, a.charge.cost?.state, a.charge.cost?.minor ?? null, a.charge.tier] : null]),
    hookErrors: (r.hookErrors || []).map((e) => e.code ?? e.hook),
  };
}

/** Budgets to ask about, from what the loose run spent: every dimension at 0, 1, fractions of the spend, spend-1, spend. */
export function budgetsFor(seed, live) {
  const rnd = mulberry32(seed ^ 0x9e3779b9);
  const r = live.result;
  const u = r?.usage || {};
  const spent = { steps: u.steps ?? 0, wall: r?.elapsedMs ?? 0, tokens: (u.tokensIn ?? 0) + (u.tokensOut ?? 0), cost: r?.totalCostMinor ?? 0, toolCalls: r?.toolCalls ?? 0 };
  const key = { steps: 'maxSteps', wall: 'maxWallMs', tokens: 'maxTokensTotal', cost: 'maxCostMinor', toolCalls: 'maxToolCalls' };
  const vals = (x) => {
    const v = new Set([0, 1, Math.floor(x / 4), Math.floor(x / 2), Math.floor((3 * x) / 4), x - 1, x, Math.floor(rnd() * (x + 1))]);
    return [...v].filter((y) => y >= 0);
  };
  const out = [];
  for (const d of Object.keys(key)) for (const v of vals(spent[d])) if (d !== 'wall' || v > 0) out.push({ [key[d]]: v });
  for (let i = 0; i < 4; i++) {
    const a = pick2(rnd, Object.keys(key));
    const b = {};
    for (const d of a) b[key[d]] = Math.floor(rnd() * (spent[d] + 1)) || (d === 'wall' ? 1 : 0);
    out.push(b);
  }
  return out;
}
/** For half of the seeds, a cap in one dimension at a fraction of what the unbounded run spent (null otherwise). */
export function looseBudgetFor(seed, live) {
  const rnd = mulberry32(seed ^ 0x51ed27);
  if (rnd() < 0.5) return null;
  const r = live.result; const u = r?.usage || {};
  const opts = [['maxCostMinor', r?.totalCostMinor ?? 0], ['maxTokensTotal', (u.tokensIn ?? 0) + (u.tokensOut ?? 0)], ['maxToolCalls', r?.toolCalls ?? 0], ['maxSteps', u.steps ?? 0], ['maxWallMs', r?.elapsedMs ?? 0]];
  const [k, spent] = opts[Math.floor(rnd() * opts.length)];
  const v = Math.floor(spent * (0.3 + rnd() * 0.5));
  return k === 'maxWallMs' && v <= 0 ? null : { [k]: v };
}
function pick2(rnd, xs) { const a = xs[Math.floor(rnd() * xs.length)]; let b = xs[Math.floor(rnd() * xs.length)]; if (b === a) b = xs[(xs.indexOf(a) + 1) % xs.length]; return [a, b]; }

const json = (x) => JSON.parse(JSON.stringify(x));

/** Runs one case; returns { id, input, observed, problems, counts } (observed: what this surface saw, for the JVM). */
export async function runCase(seed) {
  const c = genCase(seed);
  const problems = [];
  const counts = { budgets: 0, compared: 0, refused: 0, beyond: 0, ties: 0 };
  // half of the cases record the run under a cap of their own, so looser budgets run past the recording (beyondRecording)
  const unbounded = await liveRun(c, null);
  const looseBudget = looseBudgetFor(seed, unbounded.out);
  const loose = looseBudget ? await liveRun(c, looseBudget) : unbounded;
  counts.ties += loose.ties;
  const recording = json(loose.out.recording);
  if (!recording) { problems.push('the loose run made no recording'); return { id: seed, problems, counts }; }
  const observed = { loose: json(fingerprint(loose.out)), replay: null, whatIfs: [] };
  try {
    const rr = await replayRun(c.definition, recording);
    observed.replay = json(fingerprint(rr));
    if (JSON.stringify(observed.replay) !== JSON.stringify(observed.loose)) problems.push(`replayRun differs from the live run: ${firstDiff(observed.loose, observed.replay)}`);
  } catch (e) { observed.replay = { error: e?.name, message: e?.message }; problems.push(`replayRun threw ${e?.name}: ${e?.message}`); }
  const budgets = budgetsFor(seed, loose.out);
  if (looseBudget) budgets.push({}, ...Object.entries(looseBudget).map(([k, v]) => ({ [k]: v * 2 + 1 })));
  for (const budget of budgets) {
    counts.budgets++;
    const live = await liveRun(c, budget);
    counts.ties += live.ties;
    const liveAnswer = json(whatIfAnswer(recording, live.out));
    const liveFp = json(fingerprint(live.out));
    let wi = null; let err = null;
    try { wi = await simulateWhatIf(c.definition, recording, { budget }); } catch (e) { err = e; }
    const obs = { budget, live: liveAnswer, liveFp };
    if (err) {
      obs.whatIf = { error: err.name, code: err.code ?? null, message: err.message };
      if (err instanceof WhatIfUnanswerableError) counts.refused++;
      else problems.push(`budget ${JSON.stringify(budget)}: what-if threw ${err.name}: ${err.message}`);
    } else if (wi.answer.beyondRecording) {
      counts.beyond++;
      obs.whatIf = json(wi.answer);
      // no contradiction up to the point it names: the live run was still running there
      const lr = live.out.result;
      if (!lr || lr.elapsedMs < wi.answer.beyondAt.atMs) problems.push(`budget ${JSON.stringify(budget)}: what-if says the run is still going at ${wi.answer.beyondAt.atMs} ms, the live run ended at ${lr?.elapsedMs} ms (${live.out.run.runState})`);
    } else {
      counts.compared++;
      obs.whatIf = json(wi.answer);
      obs.whatIfFp = json(fingerprint(wi.out));
      if (JSON.stringify(obs.whatIf) !== JSON.stringify(liveAnswer)) problems.push(`budget ${JSON.stringify(budget)}: answer differs from the live run: ${firstDiff(liveAnswer, obs.whatIf)}`);
      else if (JSON.stringify(obs.whatIfFp) !== JSON.stringify(liveFp)) problems.push(`budget ${JSON.stringify(budget)}: the what-if run differs from the live run: ${firstDiff(liveFp, obs.whatIfFp)}`);
    }
    observed.whatIfs.push(obs);
  }
  return { id: seed, input: { ...c, budgets, looseBudget }, observed, problems, counts };
}

export function firstDiff(a, b, path = '') {
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])]) { const d = firstDiff(a[k], b[k], `${path}/${k}`); if (d) return d; }
    return null;
  }
  return JSON.stringify(a) === JSON.stringify(b) ? null : `${path}: ${JSON.stringify(a)?.slice(0, 200)} vs ${JSON.stringify(b)?.slice(0, 200)}`;
}

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).reduce((acc, x, i, all) => (x.startsWith('--') ? [...acc, [x.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []));
  const seed = Number(args.seed ?? 1) >>> 0;
  const n = Number(args.n ?? 50);
  const only = args.only ? String(args.only).split(',').map(Number) : null;
  const ids = only || Array.from({ length: n }, (_, i) => seed * 100000 + i);
  const total = { cases: 0, budgets: 0, compared: 0, refused: 0, beyond: 0, ties: 0, problems: 0 };
  const cases = [];
  for (const id of ids) {
    const r = await runCase(id);
    total.cases++;
    for (const k of Object.keys(r.counts)) total[k] += r.counts[k];
    total.problems += r.problems.length;
    if (args.json) cases.push({ id, input: r.input, js: r.observed, problems: r.problems });
    else for (const p of r.problems) console.log(`case ${id}: ${p}`);
  }
  if (args.json) process.stdout.write(JSON.stringify({ seed, n: ids.length, total, cases }));
  else console.log(JSON.stringify(total));
  if (!args.json && total.problems) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) await main();

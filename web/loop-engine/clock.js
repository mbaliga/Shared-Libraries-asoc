/* Clocks for the engine (replay redesign, wave-2 fix 4).

   Everything in a run that waits on time goes through one clock: the attempt timeout, the wall-clock deadline, retry
   backoff, grace windows and the runner's periodic yield. The default is the real clock (Date.now and timers); a
   VirtualClock is a discrete-event timeline: time only moves when nothing else can run, and it moves straight to the
   next timer. On a VirtualClock a run is a deterministic simulation, which is what replay and the what-if use
   (replay.js): recorded attempts end at their recorded times, and the budget logic of the live engine decides what
   happens at every check point. Tests use it too, so "live" runs with scripted executors are deterministic.

   Ordering on a VirtualClock: timers fire in (time, priority, registration) order, one at a time, and every
   microtask a timer starts runs before the next one fires. Priority 0 is an executor event (an attempt's report, its
   end), priority 1 an engine timer (timeout, wall deadline, a cancel, a yield): at the same millisecond, what an
   executor did comes first, so an attempt that ended at the deadline is not cut by it. endOfInstant() callbacks run
   once every timer of the current millisecond has fired, before time moves on.

   Turns (wave-2 fix 5). An engine continuation runs in a turn of its own (TurnGate below): whatever resumes the engine
   after a wait (an executor settling, a usage report charged late, a timer, an abort, a decision, an asynchronous host
   hook) is observed through the run's gate, which runs it at once when no engine work runs in the current turn, else in
   a later turn, first come first served. Engine work is then a sequence of turns whose order does not depend on how many
   microtask hops an executor's promise takes, and a recording can say exactly in which order they ran: every turn and
   every executor event is logged with a per-run sequence number. A VirtualClock runs deferred turns (immediate())
   before its next timer; a replay places each recorded turn and executor event at its recorded (time, sequence) with a
   keyed timer, so events at the same millisecond happen in recorded order (timerAt's `key`). */

/** Executor events (reports, attempt ends) before engine timers at the same instant. */
export const PRIO_EXEC = 0;
export const PRIO_ENGINE = 1;

const flush = typeof setImmediate === 'function'
  ? () => new Promise((res) => setImmediate(res))
  : typeof MessageChannel === 'function'
    ? () => new Promise((res) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); res(); }; c.port2.postMessage(0); })
    : () => new Promise((res) => setTimeout(res, 0));

/** The value VirtualClock.run resolves to when the simulation was halted (halt()) before the run finished. */
export const HALTED = Symbol('loop-engine.clock.halted');

export class VirtualClock {
  constructor({ start = 0 } = {}) {
    this.t = start; this.seq = 0; this.q = []; this.eoi = []; this.imm = []; this.halted = false;
    /** The key of the timer firing now (keyed timers, see timerAt), null for an unkeyed one. */
    this.curKey = null;
    /** Instants at which tagged timers of two or more sources (tags) and the same priority fired together: their order is
     *  registration order, which another engine (the JVM) need not share. */
    this.ties = 0;
    this.now = () => this.t;
    this.sleep = (ms, signal = null, o = {}) => this.sleepFor(ms, signal, o);
  }

  /** Calls fn at absolute time `at` (never earlier than now). Returns a cancel function. At the same time and priority,
   *  keyed timers fire in key order (a replay keys recorded events by their sequence number), before unkeyed ones,
   *  which fire in registration order. */
  timerAt(at, fn, { prio = PRIO_ENGINE, tag = null, key = null } = {}) {
    if (typeof at !== 'number' || Number.isNaN(at) || at === Infinity) return () => {};
    const e = { at: Math.max(at, this.t), prio, key: typeof key === 'number' ? key : Infinity, seq: this.seq++, fn, tag, live: true };
    let i = this.q.length;
    while (i > 0 && cmp(this.q[i - 1], e) > 0) i--;
    this.q.splice(i, 0, e);
    return () => { e.live = false; };
  }
  /** Calls fn after `ms` (a non-finite delay never fires). */
  timer(fn, ms, o = {}) { return this.timerAt(this.t + (ms > 0 ? ms : 0), fn, o); }
  /** Resolves after `ms`, or when `signal` aborts; at once for a delay that is not positive. */
  sleepFor(ms, signal = null, o = {}) {
    return new Promise((res) => {
      if (!(ms > 0) || signal?.aborted) { res(); return; }
      const cancel = this.timer(res, ms, o);
      signal?.addEventListener('abort', () => { cancel(); res(); }, { once: true });
    });
  }
  sleepUntil(at, signal = null, o = {}) { return this.sleepFor(at - this.t, signal, o); }
  /** A turn of the timeline without moving time (the runner's periodic yield). */
  yield() { return new Promise((res) => { this.timer(res, 0); }); }
  /** Moves time forward to `at` at once, inside the current turn, when no timer is due before it (none earlier than
   *  `at`, none at `at` keyed before `key`). Returns whether it did (a replay moves time where the recorded run's clock
   *  moved inside a turn). */
  advanceTo(at, key = Infinity) {
    if (!(typeof at === 'number' && at > this.t)) return at === this.t;
    for (const e of this.q) if (e.live && (e.at < at || (e.at === at && e.key < key))) return false;
    this.t = at;
    return true;
  }
  /** fn runs in a turn of its own before the next timer fires (first come first served): a deferred engine turn. */
  immediate(fn) { this.imm.push(fn); }
  /** fn runs once every timer of the current instant has fired. */
  endOfInstant(fn) { this.eoi.push(fn); }
  /** Stops the simulation: run() resolves HALTED instead of waiting for the run. */
  halt() { this.halted = true; }

  /** Runs fn() (a promise-returning function) to completion on this timeline and returns its value (or HALTED). */
  async run(fn) {
    let done = false; let failed = false; let value; let error; let idle = 0;
    Promise.resolve().then(fn).then((v) => { done = true; value = v; }, (e) => { done = true; failed = true; error = e; });
    for (;;) {
      await flush();
      if (done) break;
      if (this.halted) return HALTED;
      if (this.imm.length) { this.curKey = null; this.imm.shift()(); continue; }
      while (this.q.length && !this.q[0].live) this.q.shift();
      const next = this.q[0];
      if (next && next.at <= this.t) { this.q.shift(); this.curKey = next.key === Infinity ? null : next.key; next.fn(); continue; }
      if (this.eoi.length) { this.curKey = null; this.eoi.shift()(); continue; }
      if (!next) {
        // nothing is scheduled: give real asynchronous work (a host hook that is not on this clock) a few turns first
        if (++idle <= 20) { await new Promise((r) => setTimeout(r, 0)); continue; }
        throw new Error('virtual clock stalled: the run waits for something that never happens on this timeline');
      }
      idle = 0;
      const same = new Set(this.q.filter((e) => e.live && e.at === next.at && e.prio === next.prio && e.key === Infinity && e.tag != null).map((e) => e.tag));
      if (same.size > 1) this.ties++;
      this.t = next.at;
      this.q.shift(); this.curKey = next.key === Infinity ? null : next.key; next.fn();
    }
    if (failed) throw error;
    return value;
  }
}

function cmp(a, b) { return a.at - b.at || a.prio - b.prio || (a.key === b.key ? 0 : a.key < b.key ? -1 : 1) || a.seq - b.seq; }

const realMacro = typeof setImmediate === 'function'
  ? (fn) => { setImmediate(fn); }
  : typeof MessageChannel === 'function'
    ? (fn) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); fn(); }; c.port2.postMessage(0); }
    : (fn) => { setTimeout(fn, 0); };

/**
 * The turns of a run (wave-2 fix 5). Engine work runs one continuation per turn: observe(id, fn) runs fn now when no
 * engine work has run in the current turn (claiming it), else queues it for a later turn (first come first served).
 * A turn is released by a macrotask (setImmediate on the real clock, VirtualClock.immediate on a virtual one), which
 * also starts the next queued continuation. Every turn is logged ({ id, atMs, seq }), and seq() numbers every other
 * recorded event of the run (usage reports, executor ends, check points, decisions, a cancel) on the same counter, so a
 * recording orders events that share a millisecond. A replay hook (`placer`) can place a turn itself: it returns true
 * when it has scheduled `run` (at the recorded time and sequence number) and false to leave it to the rule above.
 */
export class TurnGate {
  constructor({ clock = null, now = null } = {}) {
    this.clock = clock;
    this.now = now || (clock ? clock.now : Date.now);
    this.macro = clock ? (fn) => clock.immediate(fn) : realMacro;
    this.claimed = false; this.q = []; this.n = 0; this.log = []; this.placer = null;
  }
  /** The next number of the run's event sequence. */
  seq() { return ++this.n; }
  /** Marks the current turn as running engine work (released by the next macrotask). */
  claim() { if (this.claimed) return; this.claimed = true; this.macro(() => this.release()); }
  release() { this.claimed = false; const next = this.q.shift(); if (next) { this.claim(); next(); } }
  /** Runs fn as the engine turn `id`: now, or in a later turn (see the class comment). */
  observe(id, fn, { timer = false } = {}) {
    // (timer: the turn is an engine timer firing, as opposed to something it observed)
    const run = () => { this.log.push({ id, atMs: this.now(), seq: this.seq(), ...(timer ? { timer: true } : {}) }); fn(); };
    if (this.placer && this.placer(id, run)) return;
    if (!this.claimed) { this.claim(); run(); } else this.q.push(run);
  }
  /** Queues `run` (a turn) behind the turns already waiting. */
  enqueue(run) { this.q.push(run); if (!this.claimed) this.claim(); }
  /** A promise that resolves in the turn `id` (a deferred continuation). */
  turn(id) { return new Promise((res) => this.observe(id, res)); }
  /** `p` (a promise or value), its result observed as the turn `id` when `p` is a promise. */
  gated(p, id) {
    if (!p || typeof p.then !== 'function') return p;
    return new Promise((res, rej) => p.then((v) => this.observe(id, () => res(v)), (e) => this.observe(id, () => rej(e))));
  }
}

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
   once every timer of the current millisecond has fired, before time moves on. */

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
    this.t = start; this.seq = 0; this.q = []; this.eoi = []; this.halted = false;
    /** Instants at which tagged timers of two or more sources (tags) and the same priority fired together: their order is
     *  registration order, which another engine (the JVM) need not share. */
    this.ties = 0;
    this.now = () => this.t;
    this.sleep = (ms, signal = null, o = {}) => this.sleepFor(ms, signal, o);
  }

  /** Calls fn at absolute time `at` (never earlier than now). Returns a cancel function. */
  timerAt(at, fn, { prio = PRIO_ENGINE, tag = null } = {}) {
    if (typeof at !== 'number' || Number.isNaN(at) || at === Infinity) return () => {};
    const e = { at: Math.max(at, this.t), prio, seq: this.seq++, fn, tag, live: true };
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
      while (this.q.length && !this.q[0].live) this.q.shift();
      const next = this.q[0];
      if (next && next.at <= this.t) { this.q.shift(); next.fn(); continue; }
      if (this.eoi.length) { this.eoi.shift()(); continue; }
      if (!next) {
        // nothing is scheduled: give real asynchronous work (a host hook that is not on this clock) a few turns first
        if (++idle <= 20) { await new Promise((r) => setTimeout(r, 0)); continue; }
        throw new Error('virtual clock stalled: the run waits for something that never happens on this timeline');
      }
      idle = 0;
      const same = new Set(this.q.filter((e) => e.live && e.at === next.at && e.prio === next.prio && e.tag != null).map((e) => e.tag));
      if (same.size > 1) this.ties++;
      this.t = next.at;
      this.q.shift(); next.fn();
    }
    if (failed) throw error;
    return value;
  }
}

function cmp(a, b) { return a.at - b.at || a.prio - b.prio || a.seq - b.seq; }

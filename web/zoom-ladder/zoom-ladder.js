// zoom-ladder — the constellation's one pinch-zoom model, on the web.
//
// A dependency-free port of the Kotlin module :zoom-ladder (com.asystemofcells.zoomladder):
// same constants, same signs, same closed-end rule, same test cases. Keep the two in step.
//
// DIRECTION. Every signed number here counts ZOOM-OUT steps: fingers moving TOGETHER (scale < 1)
// is positive and moves towards the overview end of a ladder (denser grid, then the list); fingers
// moving APART (scale > 1) is negative and moves towards detail. Index 0 of a ladder is the most
// zoomed-in rung.

/** Accumulated ln(scale) per step: a ~25% change in finger spread. Shared by Fylz and Fotoz. */
export const PINCH_STEP_THRESHOLD = 0.22;

/** A spread (mean distance of the fingers from their centroid) under this is not trusted, px. */
export const MIN_PINCH_SPREAD_PX = 8;

/** The owner's order, most zoomed-in first. */
export const RUNG_KINDS = Object.freeze(['DETAIL', 'BESPOKE', 'GRID', 'LIST']);

function requireScale(scaleFactor) {
  if (!(typeof scaleFactor === 'number' && scaleFactor > 0 && Number.isFinite(scaleFactor))) {
    throw new RangeError(`scaleFactor must be positive and finite, was ${scaleFactor}`);
  }
}
function requireThreshold(threshold) {
  if (!(typeof threshold === 'number' && threshold > 0 && Number.isFinite(threshold))) {
    throw new RangeError(`threshold must be positive and finite, was ${threshold}`);
  }
}
function requireResidual(residual) {
  if (!(typeof residual === 'number' && Number.isFinite(residual))) {
    throw new RangeError(`residual must be finite, was ${residual}`);
  }
}

/**
 * One frame folded into whole zoom-out steps plus the unspent rest. Ladder-free: no ends.
 * |residual| < threshold on return.
 * @returns {{ steps: number, residual: number }}
 */
export function accumulatePinch(residual, scaleFactor, threshold = PINCH_STEP_THRESHOLD) {
  requireScale(scaleFactor);
  requireThreshold(threshold);
  requireResidual(residual);
  let acc = residual - Math.log(scaleFactor);
  let steps = Math.trunc(acc / threshold);
  acc -= steps * threshold;
  while (acc >= threshold) { steps += 1; acc -= threshold; }
  while (acc <= -threshold) { steps -= 1; acc += threshold; }
  return { steps: steps === 0 ? 0 : steps, residual: acc };
}

/**
 * A whole gesture's accumulated ln(scale) as 'together' (zooms out), 'apart' (zooms in) or null.
 * Exactly the threshold counts. (Fotoz's viewer calls these IN and OUT.)
 */
export function resolvePinchDirection(accumulatedLogScale, threshold = PINCH_STEP_THRESHOLD) {
  requireThreshold(threshold);
  if (accumulatedLogScale <= -threshold) return 'together';
  if (accumulatedLogScale >= threshold) return 'apart';
  return null;
}

/** Ladder-free stepper with its own residual. feed() returns signed zoom-out steps. */
export class PinchStepper {
  constructor(threshold = PINCH_STEP_THRESHOLD) {
    requireThreshold(threshold);
    this.threshold = threshold;
    this.residual = 0;
  }
  feed(scaleFactor) {
    const r = accumulatePinch(this.residual, scaleFactor, this.threshold);
    this.residual = r.residual;
    return r.steps;
  }
  reset() { this.residual = 0; }
}

/**
 * A ladder of host-defined rungs, most zoomed-in first, with two closed ends.
 * @param {Array<{ key: string, kind: 'DETAIL'|'BESPOKE'|'GRID'|'LIST', payload?: any, label?: string }>} rungs
 * Every stepping method takes an optional `range` `[first, last]` (inclusive) that narrows the
 * reachable rungs; it is clamped into the ladder, and an index outside it is first pulled inside.
 */
export function createLadder(rungs) {
  if (!Array.isArray(rungs) || rungs.length === 0) throw new RangeError('a ladder needs at least one rung');
  const seen = new Set();
  const list = rungs.map((r) => {
    if (!r || typeof r.key !== 'string') throw new TypeError('every rung needs a string key');
    if (!RUNG_KINDS.includes(r.kind)) throw new TypeError(`unknown rung kind ${r.kind} (one of ${RUNG_KINDS.join(', ')})`);
    if (seen.has(r.key)) throw new RangeError(`rung keys must be unique, repeated: ${r.key}`);
    seen.add(r.key);
    return Object.freeze({ key: r.key, kind: r.kind, payload: r.payload, label: r.label ?? r.key });
  });
  const lastIndex = list.length - 1;
  const bounded = (range) => {
    const [a, b] = range ?? [0, lastIndex];
    const first = Math.min(Math.max(a, 0), lastIndex);
    const last = Math.min(Math.max(b, first), lastIndex);
    return [first, last];
  };
  const clampTo = (index, first, last) => Math.min(Math.max(index, first), last);

  const ladder = {
    rungs: Object.freeze(list),
    size: list.length,
    lastIndex,
    kindsInCanonicalOrder: list.every((r, i) => i === 0 || RUNG_KINDS.indexOf(list[i - 1].kind) <= RUNG_KINDS.indexOf(r.kind)),
    clamp(index, range) { const [f, l] = bounded(range); return clampTo(index, f, l); },
    rungAt(index) { return list[ladder.clamp(index)]; },
    indexOfKey(key) { return list.findIndex((r) => r.key === key); },
    indexOfKeyOr(key, fallback) {
      const i = key == null ? -1 : ladder.indexOfKey(key);
      return i >= 0 ? i : ladder.clamp(fallback);
    },
    indexOfPayload(payload) { return list.findIndex((r) => Object.is(r.payload, payload)); },
    indexWhere(predicate) { return list.findIndex(predicate); },
    isMostZoomedIn(index, range) { return ladder.clamp(index, range) === bounded(range)[0]; },
    isMostZoomedOut(index, range) { return ladder.clamp(index, range) === bounded(range)[1]; },
    /** index moved delta rungs (positive = out), clamped. */
    step(index, delta, range) {
      const [f, l] = bounded(range);
      return clampTo(clampTo(index, f, l) + delta, f, l);
    },
    /** One rung out, wrapping from the last back to the first: a density button. */
    wrapOut(index, range) {
      const [f, l] = bounded(range);
      return index >= l ? f : Math.max(index, f) + 1;
    },
    /**
     * One pinch frame along the ladder. Motion pushed against a closed end is discarded.
     * @returns {{ index: number, residual: number, moved: number }}
     */
    pinch(index, residual, scaleFactor, range, threshold = PINCH_STEP_THRESHOLD) {
      requireScale(scaleFactor);
      requireThreshold(threshold);
      requireResidual(residual);
      const [f, l] = bounded(range);
      const start = clampTo(index, f, l);
      let current = start;
      let acc = residual - Math.log(scaleFactor);
      while (acc >= threshold && current < l) { current += 1; acc -= threshold; }
      while (acc <= -threshold && current > f) { current -= 1; acc += threshold; }
      if (current === f && acc < 0) acc = 0;
      if (current === l && acc > 0) acc = 0;
      return { index: current, residual: acc, moved: current - start };
    },
  };
  return Object.freeze(ladder);
}

/** The live index on a ladder plus the unspent pinch. Mirrors Kotlin's ZoomCursor. */
export class ZoomCursor {
  constructor(ladder, { startIndex = 0, range, threshold = PINCH_STEP_THRESHOLD } = {}) {
    requireThreshold(threshold);
    this.ladder = ladder;
    this.threshold = threshold;
    this._range = range;
    this.index = ladder.clamp(startIndex, range);
    this.residual = 0;
  }
  get range() { return this._range; }
  /** Narrowing the range pulls the index inside it. */
  set range(value) { this._range = value; this.index = this.ladder.clamp(this.index, value); }
  get rung() { return this.ladder.rungs[this.index]; }
  /** One pinch frame; returns the rungs moved (signed, positive = out; usually 0). */
  onScale(scaleFactor) {
    const r = this.ladder.pinch(this.index, this.residual, scaleFactor, this._range, this.threshold);
    this.index = r.index;
    this.residual = r.residual;
    return r.moved;
  }
  /** Gesture over: drop the residual; returns the index to persist. */
  endGesture() { this.residual = 0; return this.index; }
  step(delta) {
    const before = this.index;
    this.index = this.ladder.step(this.index, delta, this._range);
    this.residual = 0;
    return this.index - before;
  }
  wrapOut() { this.index = this.ladder.wrapOut(this.index, this._range); this.residual = 0; return this.index; }
  jumpTo(target) { this.index = this.ladder.clamp(target, this._range); this.residual = 0; }
}

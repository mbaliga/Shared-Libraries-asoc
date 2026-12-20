// attachPinchLadder — the two-finger pinch detector for the web, the twin of :cell-shell's
// Modifier.pinchLadderGestures. Pointer events only; no dependencies.
import { MIN_PINCH_SPREAD_PX, PINCH_STEP_THRESHOLD, PinchStepper } from './zoom-ladder.js';

/** ln(scale) per wheel pixel. Chrome/Edge/Firefox report a trackpad pinch as ctrl+wheel with
 * deltaY ≈ -100·ln(scale), so 0.01 turns that back into the real pinch. */
export const WHEEL_LOG_PER_PIXEL = 0.01;

/** A wheel has no "fingers up": this long without a tick ends its gesture (Fotoz's 250 ms). */
export const WHEEL_SETTLE_MS = 250;

/**
 * Listens on `el` for two-finger pinches (pointer events) and ctrl+wheel (desktop trackpad pinch,
 * or Ctrl + mouse wheel) and turns them into ladder steps.
 *
 * - Tracks every pointer down on `el`; a frame counts only while two or more are down.
 * - Calls `preventDefault()` only on those two-pointer frames (once a spread baseline of at least
 *   `minSpread` px exists) and on ctrl+wheel events, so one-finger scrolling, taps and plain wheel
 *   scrolling pass through untouched.
 * - When fewer than two pointers remain the baseline is dropped, and if the pinch had reported
 *   anything the gesture ends: the residual resets and `onEnd` fires.
 *
 * @param {Element} el
 * @param {object} options
 * @param {(delta: number, info: { centroid: {x:number,y:number}, index?: number, source: 'touch'|'wheel' }) => void} options.onStep
 *   Called when a frame crosses one or more steps; `delta` is signed, positive = zoom OUT (fingers
 *   together / wheel down), and can exceed 1 on a fast pinch. With `cursor`, it is the rungs the
 *   cursor actually moved (0-move frames at an end are not reported) and `info.index` is the new index.
 * @param {(scaleFactor: number, centroid: {x:number,y:number}) => void} [options.onScale] every raw frame.
 * @param {(info: { index?: number }) => void} [options.onEnd] the gesture ended (persist here).
 * @param {import('./zoom-ladder.js').ZoomCursor} [options.cursor] drive a ladder cursor (closed ends);
 *   without one a ladder-free stepper is used.
 * @param {number} [options.threshold=PINCH_STEP_THRESHOLD] for the ladder-free stepper.
 * @param {number} [options.minSpread=MIN_PINCH_SPREAD_PX]
 * @param {boolean} [options.wheel=true] treat ctrl+wheel as a pinch.
 * @param {number} [options.wheelSensitivity=WHEEL_LOG_PER_PIXEL]
 * @param {number} [options.wheelMaxLog=threshold] a wheel event whose ln(scale) reaches this is a
 *   NOTCH and moves exactly one rung (a mouse notch is ~100 px, which would otherwise be four
 *   rungs); smaller events (trackpad pinch frames) accumulate like fingers.
 * @param {number} [options.settleMs=WHEEL_SETTLE_MS]
 * @param {string|null} [options.touchAction='pan-x pan-y'] set on `el` while attached so the
 *   browser scrolls with one finger but leaves pinch-zoom to us; null leaves the CSS alone.
 * @returns {() => void} detach
 */
export function attachPinchLadder(el, options = {}) {
  const {
    onStep = () => {},
    onScale,
    onEnd,
    cursor,
    threshold = PINCH_STEP_THRESHOLD,
    minSpread = MIN_PINCH_SPREAD_PX,
    wheel = true,
    wheelSensitivity = WHEEL_LOG_PER_PIXEL,
    wheelMaxLog = cursor ? cursor.threshold : threshold,
    settleMs = WHEEL_SETTLE_MS,
    touchAction = 'pan-x pan-y',
  } = options;
  const stepper = cursor ? null : new PinchStepper(threshold);
  const pointers = new Map();
  let previousSpread = null;
  let pinching = false;
  let wheelTimer = null;

  const local = (x, y) => {
    const box = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    return box ? { x: x - box.left, y: y - box.top } : { x, y };
  };

  const feed = (scale, centroid, source) => {
    if (onScale) onScale(scale, centroid);
    if (cursor) {
      const moved = cursor.onScale(scale);
      if (moved !== 0) onStep(moved, { centroid, index: cursor.index, source });
    } else {
      const steps = stepper.feed(scale);
      if (steps !== 0) onStep(steps, { centroid, source });
    }
  };

  const notch = (direction, centroid) => {
    if (onScale) onScale(Math.exp(-direction * wheelMaxLog), centroid);
    if (cursor) {
      const moved = cursor.step(direction);
      if (moved !== 0) onStep(moved, { centroid, index: cursor.index, source: 'wheel' });
    } else {
      stepper.reset();
      onStep(direction, { centroid, source: 'wheel' });
    }
  };

  const end = () => {
    const info = {};
    if (cursor) info.index = cursor.endGesture();
    else stepper.reset();
    if (onEnd) onEnd(info);
  };

  const frame = (event) => {
    if (pointers.size < 2) return;
    let cx = 0; let cy = 0;
    for (const p of pointers.values()) { cx += p.x; cy += p.y; }
    cx /= pointers.size; cy /= pointers.size;
    let spread = 0;
    for (const p of pointers.values()) spread += Math.hypot(p.x - cx, p.y - cy);
    spread /= pointers.size;
    const previous = previousSpread;
    if (previous != null && previous > minSpread && spread > 0) {
      event.preventDefault();
      pinching = true;
      feed(spread / previous, local(cx, cy), 'touch');
    }
    previousSpread = spread;
  };

  const onDown = (e) => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    // A new finger changes the centroid: re-baseline rather than read the jump as a zoom.
    previousSpread = null;
    if (pointers.size >= 2) frame(e);
  };
  const onMove = (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX; p.y = e.clientY;
    frame(e);
  };
  const onUp = (e) => {
    if (!pointers.delete(e.pointerId)) return;
    if (pointers.size < 2) {
      previousSpread = null;
      if (pinching) { pinching = false; end(); }
    } else {
      previousSpread = null;
    }
  };
  const onWheel = (e) => {
    if (!wheel || !e.ctrlKey) return;
    e.preventDefault();
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16; // lines
    else if (e.deltaMode === 2) dy *= el.clientHeight || 800; // pages
    if (dy === 0) return;
    const log = -dy * wheelSensitivity;
    const centroid = local(e.clientX ?? 0, e.clientY ?? 0);
    if (Math.abs(log) >= wheelMaxLog) {
      // A mouse notch (or a very fast trackpad frame): exactly one rung, nothing banked. Folding
      // a clamped notch through the accumulator instead leaves a reversal landing exactly on the
      // threshold, where float rounding would decide whether it steps.
      notch(log < 0 ? 1 : -1, centroid);
    } else {
      feed(Math.exp(log), centroid, 'wheel');
    }
    if (wheelTimer != null) clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => { wheelTimer = null; end(); }, settleMs);
  };

  const previousTouchAction = el.style ? el.style.touchAction : undefined;
  if (touchAction != null && el.style) el.style.touchAction = touchAction;

  const opts = { passive: false };
  // A finger lifted outside `el` still has to end the pinch, so ups are heard on the window when
  // there is one (an up inside `el` bubbles there too). No pointer capture: it would retarget
  // the children's own pointer events.
  const upTarget = (el.ownerDocument && el.ownerDocument.defaultView) || el;
  el.addEventListener('pointerdown', onDown, opts);
  el.addEventListener('pointermove', onMove, opts);
  upTarget.addEventListener('pointerup', onUp, opts);
  upTarget.addEventListener('pointercancel', onUp, opts);
  el.addEventListener('wheel', onWheel, opts);

  return function detach() {
    el.removeEventListener('pointerdown', onDown, opts);
    el.removeEventListener('pointermove', onMove, opts);
    upTarget.removeEventListener('pointerup', onUp, opts);
    upTarget.removeEventListener('pointercancel', onUp, opts);
    el.removeEventListener('wheel', onWheel, opts);
    if (wheelTimer != null) { clearTimeout(wheelTimer); wheelTimer = null; }
    if (touchAction != null && el.style) el.style.touchAction = previousTouchAction;
    pointers.clear();
  };
}

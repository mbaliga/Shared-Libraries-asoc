# zoom-ladder — the pinch-zoom ladder, on the web

A dependency-free ES-module twin of the Kotlin module `:zoom-ladder` and of `:cell-shell`'s
`Modifier.pinchLadderGestures`. One model for every app in the constellation: from a bespoke view, pinch
the fingers together to zoom out to a grid, further out to a list; spread them to zoom in to a detail
view. No runtime dependencies, no bundler, no network. Consumed by copying, like the other `web/` modules.

```js
import { createLadder, ZoomCursor, attachPinchLadder } from './zoom-ladder/index.js';

// Most zoomed-in first. Kinds: DETAIL, BESPOKE, GRID, LIST. Payload is yours.
const ladder = createLadder([
  { key: 'disc',     kind: 'DETAIL' },
  { key: 'carousel', kind: 'BESPOKE' },
  { key: 'grid-3',   kind: 'GRID', payload: { columns: 3 } },
  { key: 'grid-5',   kind: 'GRID', payload: { columns: 5 } },
  { key: 'list',     kind: 'LIST' },
]);
const cursor = new ZoomCursor(ladder, { startIndex: ladder.indexOfKeyOr(localStorage.zoom, 1) });

const detach = attachPinchLadder(shelf, {
  cursor,
  onStep: (moved, { index, centroid }) => render(ladder.rungs[index], centroid), // moved > 0: zoomed out
  onEnd: ({ index }) => { localStorage.zoom = ladder.rungs[index].key; },        // persist on settle
});
```

## Direction

Every signed number counts **zoom-out** steps. Fingers **together** (scale < 1, ctrl+wheel down) is positive and
moves towards the overview end (higher index); fingers **apart** (scale > 1) is negative and moves towards detail
(index 0). "Pinch in" and "pinch out" are not used as names because people use both for both motions.

## Files

| File | What it is | Kotlin counterpart |
|---|---|---|
| `index.js` | Public surface (re-exports the two files below). | — |
| `zoom-ladder.js` | `PINCH_STEP_THRESHOLD` (0.22), `MIN_PINCH_SPREAD_PX` (8), `RUNG_KINDS`, `accumulatePinch`, `resolvePinchDirection`, `PinchStepper`, `createLadder`, `ZoomCursor`. | `com.asystemofcells.zoomladder` (`Pinch.kt`, `ZoomLadder.kt`, `ZoomCursor.kt`) |
| `pinch-dom.js` | `attachPinchLadder(el, { onStep, onScale, onEnd, cursor, … })` → `detach()`; `WHEEL_LOG_PER_PIXEL`, `WHEEL_SETTLE_MS`. | `com.asystemofcells.cellshell.PinchLadderGestures` |

## The rules (identical to Kotlin)

- **Log scale, one threshold.** Each frame adds `-ln(scale)`; a step costs `0.22` (a ~25% change in finger spread).
  Many small frames add up exactly as one large frame does.
- **Residual carry.** Motion short of a step is kept for the next frame and dropped when the gesture ends.
- **Closed ends.** `ladder.pinch` / `ZoomCursor` never step past either end, and motion pushed against an end is
  discarded, so reversing moves at once. `wrapOut` (a density button) is the only thing that wraps.
- **Ranges.** Every stepping call takes an optional `[first, last]` that narrows the reachable rungs (a grid with no
  stamps, a screen with no detail rung).

## The detector

- Tracks pointers on `el`; a frame counts only while two or more are down. A finger landing or lifting re-baselines
  the spread rather than reading the jump as a zoom (the Compose detector does not do this for a third finger).
- `preventDefault()` only on two-pointer frames with a trusted baseline (spread ≥ 8 px) and on ctrl+wheel, so a
  one-finger scroll, taps and a plain wheel pass through.
- Below two pointers the baseline and residual reset, and `onEnd` fires if the pinch had reported anything. Pointer
  ups are heard on the window, so a finger lifted outside `el` still ends the pinch.
- **ctrl+wheel** is the desktop pinch. Browsers report a trackpad pinch as ctrl+wheel with `deltaY ≈ -100·ln(scale)`,
  so small events accumulate like fingers; an event of a whole step or more (a mouse notch) moves exactly one rung.
  The wheel's gesture ends 250 ms after its last tick.
- Sets `touch-action: pan-x pan-y` on `el` while attached (restored by `detach`) so the browser keeps one-finger
  scrolling but leaves pinch-zoom to the page. Pass `touchAction: null` to manage the CSS yourself.

## Tests

`npm test` (or `node --test test/*.test.js`, Node 20+) runs 30 tests: the Kotlin module's cases (which port Fotoz's
`GridZoomTest`/`PinchDirectionTest` and Fylz's `DetailLevelLadderTest`) and the detector against a stand-in element.
**Not covered:** a real browser. Touch arbitration (whether a native pan cancels the pointers first, iOS Safari's own
gesture events) is a device check that has not been done.

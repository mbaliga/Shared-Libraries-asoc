# :zoom-ladder

The constellation's one pinch-zoom model, pure JVM (no Android, no Compose, no coroutines). From a bespoke view,
fingers together zoom out to a grid, further out to a list; fingers apart zoom in to a detail view. The host defines
the rungs; this module owns the arithmetic every app must agree on so a pinch feels the same in Fylz, Fotoz and the
music player.

```kotlin
val ladder = ZoomLadder.of(                       // most zoomed-in first
    Rung("disc", RungKind.DETAIL, Unit),
    Rung("carousel", RungKind.BESPOKE, Unit),
    Rung("grid-3", RungKind.GRID, 3, "3 columns"),
    Rung("grid-5", RungKind.GRID, 5, "5 columns"),
    Rung("list", RungKind.LIST, Unit),
)
val cursor = ZoomCursor(ladder, startIndex = ladder.indexOfKeyOr(storedKey, fallback = 1))
cursor.onScale(0.8f)          // one pinch frame: returns rungs moved, positive = out
val persist = cursor.endGesture()
```

| API | What it does |
|---|---|
| `Rung<T>(key, kind, payload, label)`, `RungKind` | A rung: stable key (persist this), DETAIL/BESPOKE/GRID/LIST, the host's own payload (Fylz `DensityMode`, a Fotoz column count). |
| `ZoomLadder<T>` | Ordered rungs, index 0 most zoomed-in. `clamp`, `rungAt`, `indexOfKey`/`indexOfKeyOr`/`indexOfPayload`/`indexOfFirst`, `step` (clamped), `wrapOut` (button), `pinch` (one frame along the ladder), `isMostZoomedIn/Out`, `kindsInCanonicalOrder`. Every stepping call takes an optional `IntRange`. |
| `ZoomCursor<T>` | The live index + residual: `onScale`, `endGesture`, `step`, `wrapOut`, `jumpTo`, a settable `range`. |
| `accumulatePinch`, `PinchStepper` | Ladder-free accumulation into signed whole steps, for hosts that emit discrete events. |
| `resolvePinchDirection` → `PinchDirection.TOGETHER/APART` | A whole gesture's net log scale as a direction, or null. |
| `PINCH_STEP_THRESHOLD` 0.22, `MIN_PINCH_SPREAD_PX` 8, `SCROLL_ZOOM_SENSITIVITY` 0.02, `SCROLL_ZOOM_SETTLE_MILLIS` 250, `wheelScaleFactor` | The shared constants. |

**Direction.** Signed numbers count zoom-OUT steps: fingers together (scale < 1) positive, apart negative (Fotoz's
sign; Fylz's old `stepPinch` was the opposite). **Closed ends.** Motion pushed against an end is discarded, so a
reversal moves at once. **Residual.** Inside the ladder it is always under one threshold.

The Compose detector is `:cell-shell`'s `Modifier.pinchLadderGestures`; the web twin is
[`web/zoom-ladder/`](../web/zoom-ladder/README.md). Adoption: [MIGRATION-zoom-ladder.md](../MIGRATION-zoom-ladder.md).

```bash
./gradlew :zoom-ladder:test
```

Not claimed: nothing here has run on a device; the tests are JVM arithmetic only.

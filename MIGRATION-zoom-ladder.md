# Migrating Fylz and Fotoz to the shared zoom ladder

`com.asystemofcells:zoom-ladder` 0.1.0 (pure JVM) and `com.asystemofcells:cell-shell` 0.2.0 (`Modifier.pinchLadderGestures`)
replace the two apps' own copies of the same pinch model. Both apps already composite this repo and depend on
`:cell-shell`, so adopting it adds no new `includeBuild` and no new AGP constraint. **Nothing in either app repo has
been changed**; this note is the plan. Neither the Compose detector nor either app was built in the authoring
container (no Android SDK).

## The shared model

- A ladder of host-defined rungs, **index 0 most zoomed-in**. Kinds in the owner's order: DETAIL, BESPOKE, GRID,
  LIST. The payload is the app's own type.
- Every signed number counts **zoom-out** steps: fingers **together** positive, **apart** negative.
- `ln`-scale accumulation, threshold 0.22, residual carried between frames and dropped when the gesture ends.
- Closed ends; motion pushed against an end is discarded (Fotoz's rule). `wrapOut` only for a density button.
- Detector: Initial pass, consumes only frames with two or more fingers (after a baseline spread of 8 px) and
  Ctrl+wheel ticks; baseline dropped and gesture ended whenever fewer than two fingers are down; wheel settles after
  250 ms. Same as both apps' detectors, plus one guard: a frame with a spread of exactly zero is skipped (both
  originals would have thrown on the zero scale factor).

## Fotoz (`mbaliga/foto-xplorr`, main)

Bump the `shared-libraries` submodule to the commit that carries this, and `cell-shell` to `0.2.0` in
`app/build.gradle.kts`.

| Fotoz today | Replaced by |
|---|---|
| `adaptive/GridZoom.kt`: `PINCH_STEP_THRESHOLD`, `ZoomStep`, `pinchStep`, `stepRung`, `wrapRung` | `ZoomLadder` built once from rungs `columns-1` … `columns-6` (GRID, payload = column count) and `stamps` (GRID); `ladder.pinch` / `step` / `wrapOut`, or a `ZoomCursor`. `maxRung = ZOOM_RUNG_LAST_GRID` becomes `range = 0..5`. |
| `GridZoom.kt`: `ZOOM_RUNG_*`, `DEFAULT_ZOOM_RUNG`, `stampAcross`, `columnsAcross`, `isStampRung`, `pickerColumnsFor`, `zoomRungFromLegacyColumns`, `zoomRungLabel`/`Value` | **Stay** in Fotoz (stamp geometry and labels are Fotoz's own). Labels can move into `Rung.label`. |
| `gallery/GalleryContent.kt`: `gridZoomGestures`, `MIN_PINCH_SPREAD_PX`, `SCROLL_ZOOM_SENSITIVITY`, `SCROLL_ZOOM_SETTLE_MILLIS` | `Modifier.pinchLadderGestures(bridge)`. `GridChromeBridge.onZoom`/`onZoomEnd` become a `PinchLadderBridge` (or keep `GridChromeBridge` and forward its two fields from the shared bridge). |
| `GalleryScreen.kt` `zoomRung` + `zoomResidual` + the three bridge lambdas | A remembered `ZoomCursor` and `bridge.driveCursor(cursor, onMoved = { _, _ -> zoomRung = cursor.index + 1 }, onSettled = { persist(it + 1) })`; `onZoomStep` → `cursor.step(delta)`. |
| `viewer/ViewerScreen.kt`: `PinchDirection { IN, OUT }`, `resolvePinchDirection` | The shared `resolvePinchDirection`: Fotoz `IN` (fingers together) is `TOGETHER`, `OUT` is `APART`. |
| Tests `adaptive/GridZoomTest.kt` (pinch/step/wrap half), `viewer/PinchDirectionTest.kt` | Ported into `:zoom-ladder`'s `ZoomLadderTest` and `PinchTest`; keep only the stamp/label/legacy cases in Fotoz. |

**Parity.** Identical: threshold, sign, end discard, wrap, range clamping, detector, wheel. **Storage:** keep the stored
`gridZoomRung` Int (1..7) and map `index = rung - 1`, so no preference migration; storing `Rung.key` instead is optional
and would need one. **One grid** (Fotoz `docs/TRAPS.md`, the zoom-rungs note): keep `pinchLadderGestures` on `ZoomGrid`'s root, every rung inside it.

## Fylz (`mbaliga/fyl-manager`, branch `claude/fylz-fotoz-complete-y60pfw`)

Prerequisite unrelated to this module: that branch still names `dev.aarso:*` coordinates; it has to take the
2026-11 `com.asystemofcells` rename first. Then `cell-shell` `0.2.0`.

| Fylz today | Replaced by |
|---|---|
| `ui/actions/DetailLevelLadder.kt`: `PinchAccumulation`, `PINCH_STEP_THRESHOLD`, `stepPinch` | `accumulatePinch` / `PinchStepper` (note the sign flip below). |
| `DetailLevelLadder.kt`: `DetailLevel`, `DetailLevelLadder` (`rungOf`, `levelAt`, `stepped`) | A `ZoomLadder<DensityMode?>` (null payload for the list) with `indexOfPayload`, `rungAt`, `step`. `DetailLevel` may stay as the payload type if callers prefer it. |
| `ui/actions/PinchGestureFlow.kt`: `PinchGestureBridge`, `pinchDetailGesture` | `PinchLadderBridge` + `Modifier.pinchLadderGestures`; `bridge.driveSteps(PinchStepper()) { d -> dispatcher.gesture(if (d > 0) PINCH_IN else PINCH_OUT, …) }` at the `FylzV1App.kt` call site. |
| `ui/actions/PinchSettingsStore.kt`, `PinchInBehavior` (Go up vs Detail level) | **Stay**: an app setting, not ladder maths. |
| Test `DetailLevelLadderTest.kt` | Ported into `ZoomLadderTest` (lookup/step) and `PinchTest` (accumulator, signs flipped). |

**Sign flip.** Fylz's `stepPinch` returned positive for fingers apart (`PINCH_OUT`). Shared steps are positive for
fingers together. So a shared `+1` is Fylz's `PINCH_IN` and `-1` is `PINCH_OUT`; the `GestureId` names keep their
meaning (`PINCH_IN` = fingers together), only the number flips.

**Behaviour change that needs the owner's yes: where the list sits.** Fylz's shipped ladder runs COMPACT → COMFORTABLE
→ DETAILED → List with fingers **apart** moving towards the list (list = "most said about each item"). The owner's
model (2026-12-20: "zoom out further for a list view") puts the list at the zoomed-**out** end. In the owner's order the
Fylz ladder is `DETAILED, COMFORTABLE, COMPACT, LIST`: fingers together go denser and then to the list; apart go back
to the sparsest grid. The grid densities move the same way as before; only the list changes ends. For strict parity
until the owner decides, build the ladder as `LIST, DETAILED, COMFORTABLE, COMPACT` (it works; `kindsInCanonicalOrder`
reports false).

**Residual at the ends.** Fylz's ladder-free accumulator could keep up to just under one threshold banked at an end;
on the ladder, the shared rule discards it. A reversal at an end now moves after one full threshold, never sooner. If
Fylz keeps discrete `PINCH_IN/OUT` events (`driveSteps`) the old behaviour is unchanged.

## Other hosts

The music player (disc carousel, cassette stack, tuner) and any web surface take the same ladder:
`DETAIL, BESPOKE, GRID…, LIST`, with `pinchLadderGestures` on Android and `web/zoom-ladder`'s `attachPinchLadder` in a
browser. The web detector's one difference: a mouse-wheel notch moves exactly one rung, because browsers report ~100 px
per notch.

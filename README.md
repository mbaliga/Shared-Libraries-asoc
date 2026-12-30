# Shared Libraries — a system of cells

> **Coordinate change (2026-11):** every module in this repo moved from the `dev.aarso` group to `com.asystemofcells` (Maven group *and* Kotlin package root), e.g. `com.asystemofcells:crash-recovery` is now `com.asystemofcells:crash-recovery`. *Aarso* is a separate, distinct module of the constellation and is not a namespace for shared libraries. Consumers update the substitution rule in their `settings.gradle.kts` and their imports; there is no compatibility shim.

Cross-app libraries for the constellation. Each module is an independent Maven coordinate under
`com.asystemofcells`, consumed the same way Hyle is: a **git submodule pinned by the consumer** plus
`includeBuild(...)` (Personal-Tracker `DECISIONS.md` D-A).

| Module | Coordinate | Platform | What it is |
|---|---|---|---|
| `:search-core` | `com.asystemofcells:search-core` | pure JVM | On-device search: query language, facet evaluation, ranking. No Android, no storage engine, no coroutines. |
| `:search-testkit` | `com.asystemofcells:search-testkit` | pure JVM | Conformance fixtures and golden-corpus helpers for anything implementing the search contracts. |
| `:crash-recovery` | `com.asystemofcells:crash-recovery` | Android library | Capture an uncaught crash to a file; show a recovery screen on the next launch instead of bricking. Zero Hyle dependency. |
| `:cell-shell` | `com.asystemofcells:cell-shell` | Android library (Compose) | The constellation's shared navigation and motion shell — spatial layout (nav-bar-aware edge zones, optional two-stage bottom room), edge timeline scrubber, shake-to-refresh. |
| `:feedback` | `com.asystemofcells:feedback` | Android library | Opt-in feedback for experimental features: a fully user-readable draft, delivered only by a share/mail chooser the user launches. No telemetry, no network, ever. |
| `:evidence-schema` | `com.asystemofcells:evidence-schema` | pure JVM/resources | Versioned portable JSON schemas for evidence/event exchange across Baseline, Crocodyl, and Ebbflow. |
| `:diagnostics-core` | `com.asystemofcells:diagnostics-core` | pure JVM | On-device evidence: percentiles, verdicts, invariants, redaction, and Markdown report rendering — the source-agnostic engine every app-type profile shares. |
| `:diagnostics-android` | `com.asystemofcells:diagnostics-android` | Android library | MetricSource plugins, session lifecycle, export, crash link, ADB trigger. No network permission, ever — verifiable in the merged manifest. |
| `:diagnostics-overlay` | `com.asystemofcells:diagnostics-overlay` | Android library | The profile-aware floating bubble/panel. Plain Views, zero Compose/Material — same reasoning as `:crash-recovery`. |
| `:diagnostics-noop` | `com.asystemofcells:diagnostics-noop` | Android library | Release-variant substitute with an identical API surface to `:diagnostics-android`, every call a no-op. Parity enforced by `scripts/check-noop-parity.py`. |
| `:interaction-mode` | `com.asystemofcells:interaction-mode` | Android library | The shared "Regular" vs "asoc" interaction-mode choice — `InteractionMode`, `InteractionModeStore` + `PrefsInteractionModeStore`, and the pure `ModeDefaults` policy. No UI — the picker lives in Hyle. |
| `:modelbench` | `com.asystemofcells:modelbench` | pure JVM | Local-model benchmarking domain: TTFT, prompt/decode tok/s, RSS delta, thermal hooks, `modelbench-report.v1` schema. No native code (engine adapters live with the engines). |
| `:modelbench-ui` | `com.asystemofcells:modelbench-ui` | Android library | Two host-agnostic Compose screens (run list, run detail) over `:modelbench` reports. No material3, no navigation, no mode-reading — the embedding host owns all chrome. No consumer is wired yet. |
| `:cell-shell-core` | `com.asystemofcells:cell-shell-core` | pure JVM | The platform-neutral maths and state behind `:cell-shell`, for hosts that are not Android. `:cell-shell` does not use it yet. |
| `:loop-engine` | `com.asystemofcells:loop-engine` | pure JVM | The loop engine's JVM implementation, written against the shared golden vectors in `conformance/loops/` (JS reference: `web/loop-engine`). It has the loop contracts (LoopDefinition v2, the 17-state `RunState`, `LoopRun`), fb-loop-canon-1 and the digests, and the WP-17 port onto v2: conditions (fb-cond-1), gateways, validation, budgets and money, pricing, the package scan, the ledger, the tool egress preflight, the graph runner and run driver (fork/join, subloops), and the legacy BpmnGraph mapper. Not yet ported: the `.floop.json`/BPMN codec, compatibility, experiments, run summaries and progress (their corpus vectors are `xfail:WP-17` on the JVM). Coroutines is its only dependency. See [its README](loop-engine/README.md). |
| `kmp-conventions/` | n/a | data + harness | The two ruled Kotlin/Compose pin catalogs and a standalone harness. Nothing applies them yet; see its README. |
| `packaging/` | n/a | templates | Per-OS packaging templates (Linux, Windows, macOS, iOS/iPadOS, Ubuntu Touch) with a lint script (`python3 -I packaging/lint.py`). Templates only: none is known to build an installer. |

CI lanes `desktop-linux.yml`, `desktop-macos.yml` and `desktop-windows.yml` run the pure-JVM tests on hosted VMs. That is CI (hosted VM) evidence, not device evidence.

Multi-platform porting plan (Ubuntu Touch, Linux, iOS/iPadOS, macOS, Windows; a plan only, nothing built): [PORTING_PLAN.md](PORTING_PLAN.md). Device checklists: [`checklists/`](checklists/) (main's templates) and [`docs/device-checklists/`](docs/device-checklists/README.md).

**Web modules** live under [`web/orrery-kit/`](web/orrery-kit/README.md): dependency-free browser files
(`cells`, `sfx`, `rose`, `brands`, `Graph`, `gantt`) carved out of Orrery so that no app draws the same thing twice.
They are consumed by copying or submodule, with no bundler assumed.

[`web/viz-kit/`](web/viz-kit/README.md) holds `viz.js` and `viz-charts.js` (`ASOC.viz`): thirty-five charts whose
categories are textures rather than hues, in one ink on any ground — comparison, time, distribution, relationship,
hierarchy and flow — plus the orrery-kit graph (with arrangements, switches and a control row), rose and gantt drawn
in that language, so one kit covers every chart the constellation has.

[`web/loop-engine/`](web/loop-engine/README.md) is a dependency-free ES-module loop engine modelled on Fonebrew's
(`domain/loop`), not a line-for-line port of it: LoopDefinition v2 validation, a graph runner over host-supplied executors, the §9 17-state run
machine, budgets, an append-only ledger and deterministic replay. [`web/loop-studio/`](web/loop-studio/README.md) is a
minimal browser editor that runs on it. [`conformance/loops/`](conformance/loops/README.md) is the shared conformance
corpus every loop-engine implementation runs. [`MIGRATION-loop-engine.md`](MIGRATION-loop-engine.md) is an earlier,
superseded plan for moving the Kotlin original into a pure-JVM `:loop-engine` module here. The current plan for completing
and unifying the loop engine (work packages, waves, owner decisions D1-D10) is
[`docs/loop-engine/PLAN.md`](docs/loop-engine/PLAN.md), with each package's status; the owner decisions, approved on
2026-12-09, are recorded in [`docs/loop-engine/DECISIONS.md`](docs/loop-engine/DECISIONS.md).

`local-session-core` is the reserved home for Bocal's local multiplayer/session transport. It is
not scaffolded here: the concurrent Bocal session remains authoritative, and its implementation
should land once rather than be duplicated by a placeholder.

| Web module | Where | What it is |
|---|---|---|
| orrery-kit | [`web/orrery-kit/`](web/orrery-kit/README.md) | `cells`, `sfx`, `rose`, `brands`, `Graph`, `gantt`, `ambience` — plain `<script>` files on `window.ASOC`. |
| viz-kit | [`web/viz-kit/`](web/viz-kit/README.md) | `ASOC.viz`: thirty-five charts in one ink. |
| loop-engine | [`web/loop-engine/`](web/loop-engine/README.md) | ES modules, no dependencies: loop definition validation, runner, run state machine, ledger, replay, and the **designer core** (step kinds, drafts, edits with undo, library, one loop file format, compatibility against an app profile; [DESIGNER.md](web/loop-engine/DESIGNER.md)). `npm test` (unit tests plus the conformance corpus; CI `web-loop-engine.yml`). |
| loop-studio | [`web/loop-studio/`](web/loop-studio/README.md) | ES module + demo: graph editor, inspector, validation and a mock-run panel over loop-engine. |
| docket-kit | [`web/docket-kit/`](web/docket-kit/README.md) | ES modules, no dependencies: forms filled from saved answers, answers read off a page, tenders or competitions matched to rules, and dockets. The web version of `:form-core`, `:reading-core` and `:docket-core`. |

One shared unit here is **not** a Gradle module and has no coordinate:

| Package | Platform | What it is |
|---|---|---|
| [`word-graph/`](word-graph/) | assets only (JS + data) | Offline word-relationship graph — an ego-network of synonyms/antonyms/hypernyms rendered with vendored AntV G6 over WordNet-derived TSVs. Consumed as an **asset source-set directory**, not `includeBuild`, so it carries no AGP constraint. See [its README](word-graph/README.md). |
| [`multilang-dict/`](multilang-dict/) | assets only (data) | Bundled, offline dictionary data for multilingual lookup and stroke-order display (German, French, Italian, Spanish, Japanese, Korean, Chinese Simplified, Arabic, plus KanjiVG geometry). Same asset-source-set consumption as `word-graph/`. See [its README](multilang-dict/README.md). |
| [`stickers/`](stickers/) | assets only (images + manifest) | Die-cut sticker artwork — Bao (104 stickers, five categories), Fauna (10), Flora (reserved). `android-assets/` is a generated, pngquant-optimised copy laid out for consumption; the pack folders are the source of truth. Same asset-source-set consumption as `word-graph/`. See [its README](stickers/README.md). |

## Why this repo exists

Hyle-Design-System is the *design system*. Things that are shared but are **not** design-system
adoption were ending up there for want of anywhere else — which forced apps that must never
depend on Hyle (D-L: Animalcules, Clackpad) to carry the entire Hyle submodule to reach a module
that has nothing to do with Hyle. This is the neutral home for that category.

`:crash-recovery` moved here from Hyle-Design-System. See [MIGRATION.md](MIGRATION.md).

`:diagnostics-*` landed here directly (not relocated) for the same D-L reason `:crash-recovery`
moved: it is deliberately zero-Compose/zero-Material, so it belongs in the neutral repo, not in
the design system. See [docs/DIAGNOSTICS_MODULE_SPEC.md](docs/DIAGNOSTICS_MODULE_SPEC.md) for the
full design rationale and [docs/samples/](docs/samples/) for one example report per profile.

## `:interaction-mode`

The constellation-wide choice between two top-level interaction patterns (2026-09-15 ruling: the
rooms model remains somewhat experimental while it's being perfected, so every app offers the
choice rather than forcing everyone onto whichever is newest). UI-facing naming is exactly
**"Regular"** and **"asoc"** (lowercase) — do not use other casing or a synonym at the UI layer.

- **`InteractionMode.REGULAR`** — conventional navigation chrome: a traditional layout with
  visible tabs, buttons and menus. A screen may still offer gestures, but only as a supplement;
  everything reachable by gesture must also be reachable through a visible control.
- **`InteractionMode.ASOC`** — the spatial-rooms layout and its gesture grammar (edge scrub,
  word-wheel rail, room transitions, …). Experimental and evolving — expect its shape to shift
  between releases in ways `REGULAR` deliberately does not.

**Defaults policy** (`ModeDefaults`, pure and exhaustively tested): a fresh install with no
explicit choice and no legacy signal defaults to `REGULAR`. An app may pass `legacySignal = true`
to `PrefsInteractionModeStore` when an install predates the Regular/asoc bifurcation — i.e. the
user was already living in the rooms model without ever having "chosen" it — so that install
continues into `ASOC` instead of silently dropping an existing rooms user into an unfamiliar
layout. What counts as "predates the bifurcation" is entirely the calling app's judgment (e.g.
its own pre-existing first-run marker); `ModeDefaults` only encodes what to do with that answer,
and a legacy signal can never override an explicit choice the user has since made.

`InteractionModeStore` (interface) + `PrefsInteractionModeStore` (the `SharedPreferences`-backed
implementation, no other dependency) is the whole surface. **This module is deliberately
UI-free** — no Compose, no Views, no picker screen. The affordance that actually lets a user
choose "Regular" vs "asoc" lives in Hyle (`com.asystemofcells.hyle`) and calls through this interface.

### Adoption boundary (decision record, 2026-09-15)

The mode is a property of a **host app's top-level chrome** — it belongs to whatever owns
navigation, and nowhere else:

- **Libraries never read the mode themselves.** A shared UI module that silently changed shape
  from a preference it read behind the host's back would be the exact anti-pattern this module
  exists to avoid. Hosts read the store once and pass anything relevant down. (`:modelbench-ui`
  is the worked example: two navigation-free screens, host owns all chrome — mode N/A inside it.)
- **An app with one interaction style does not get a fake toggle.** Assay's Android console is
  Regular-only by its own information architecture (one activity, conventional taps, a planned
  conventional five-destination v2) — offering Regular/asoc there would switch between one
  option. Recorded: assay defers adoption until its v2 Settings surface exists, if ever; the
  AGP lockstep (this repo pins 8.9.1; assay is on 9.3.0) makes premature adoption doubly wrong.
- **Adopters today:** Fonebrew core (both shells real) and, through core's shell, Studio.

## Consuming a module

```kotlin
// settings.gradle.kts
includeBuild("shared-libraries")
```

```kotlin
// app/build.gradle.kts
implementation("com.asystemofcells:search-core:0.2.0")
implementation("com.asystemofcells:crash-recovery:1.8.0")

// diagnostics: debug-only collector + overlay, release-only no-op, plus the safety guard that
// fails a release build if it ever resolves a real collector instead of the no-op.
debugImplementation("com.asystemofcells:diagnostics-android:0.2.0")
debugImplementation("com.asystemofcells:diagnostics-overlay:0.2.0")
releaseImplementation("com.asystemofcells:diagnostics-noop:0.2.0")
apply(from = "$rootDir/gradle/release-safety.gradle.kts")
implementation("com.asystemofcells:interaction-mode:0.1.0")
```

Gradle substitutes any `com.asystemofcells:<name>` dependency with the matching project in the included
build, so no Maven registry is involved.

```bash
git submodule add https://github.com/mbaliga/Shared-Libraries-asoc.git shared-libraries
git submodule update --init    # a plain clone will not populate it
```

## The AGP lockstep — read before adding a consumer

This build contains Android library modules, so its AGP version participates in every consumer's
composite build graph. **Consumers must pin the same AGP** (currently **8.9.1**) or Gradle
hard-fails with *"Using multiple versions of the Android Gradle plugin ... is not allowed"*
(D-Q). The Gradle wrapper must meet that AGP's floor — currently **8.14.3**.

This is the same constraint `hyle-design-system` already imposes, so an app that already
composites Hyle takes on nothing new. An app that does not will need its AGP and wrapper aligned
first. Known state at time of writing:

| Repo | AGP | Kotlin | Wrapper | Ready? |
|---|---|---|---|---|
| Android-IDE-core | 8.9.1 | 2.1.0 | 8.14.3 | ✅ |
| Foto-Xplorr | 8.9.1 | 2.1.0 | 8.14.3 | ✅ |
| Fyl-Manager | 8.9.1 | **2.1.20** | **none** | ⚠️ no wrapper checked in |
| BOS_launcher | **8.7.3** | 2.1.0 | **8.11.1** | ❌ needs alignment |
| hnm_playground | **8.7.3** | **2.1.21** | 8.14.3 | ❌ needs alignment |

## Versioning

Each module versions independently — they are separate coordinates with separate consumers, and
a search change must not force a crash-recovery bump. Versions are declared in each module's
`build.gradle.kts`.

Because composite-build substitution matches on `group:name` and **ignores the version**, the
declared version is documentation, not enforcement: consumers compile against whatever the
submodule pin contains. Keep the pin and the declared version honest with each other.

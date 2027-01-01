pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}
plugins {
    id("org.gradle.toolchains.foojay-resolver-convention") version "0.8.0"
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

// Shared libraries for the "a system of cells" constellation.
//
// Consumed exactly like Hyle (Personal-Tracker DECISIONS.md D-A): a git submodule pinned by
// the consumer + `includeBuild("shared-libraries")`. Gradle substitutes any `com.asystemofcells:<name>`
// dependency with the matching project here, so consumers never need a Maven registry.
//
// AGP LOCKSTEP (D-Q): this build contains Android library modules, so its AGP version
// participates in every consumer's composite build graph. Consumers MUST pin the same AGP
// (currently 8.9.1) or Gradle hard-fails with "Using multiple versions of the Android Gradle
// plugin ... is not allowed". That is the same constraint hyle-design-system already imposes,
// so a consumer that already composites Hyle takes on nothing new here.
rootProject.name = "AsocSharedLibraries"

// Search + indexing. :search-core is deliberately plain `kotlin("jvm")` — no Android, no
// coroutines, no storage engine — so it is testable on the JVM and reusable by any host.
include(":search-core")
include(":search-testkit")

// The constellation's navigation + motion shell: the fonebrew spatial pattern, the
// word-wheel rail and the edge scrubber, so every app moves the same way rather than each
// re-deriving it (owner: "the navigation pattern of fonebrew ... followed everywhere").
include(":cell-shell")

// Reliability. Relocated from mbaliga/Hyle-Design-System, where D-O originally placed it, so
// that apps forbidden from depending on Hyle (D-L: Animalcules, Clackpad) no longer have to
// carry the entire Hyle submodule to get a utility that has zero Hyle dependency by design.
include(":crash-recovery")

// On-device evidence collection across all seven app types in the constellation (ui / ime /
// wallpaper / audio / vision-pipeline / stream / service) — timing, memory, thermal, start-up,
// environment facts, and structural invariants, exported to one shareable Markdown report. Same
// zero-Compose, zero-Material posture as :crash-recovery, for the same reason (D-L apps).
// See docs/DIAGNOSTICS_MODULE_SPEC.md.
include(":diagnostics-core")
include(":diagnostics-android")
include(":diagnostics-overlay")
include(":diagnostics-noop")

// v1 scaffolding for local-model benchmarking: EngineAdapter seam + BenchmarkSuite metrics +
// the modelbench-report.v1 JSON grammar, so the constellation's apps (Fonebrew, Studio, the
// future asystemofmodels router) can pick models per device. Pure `kotlin("jvm")` — no
// llama.cpp, no native code; that lands with the asystemofmodels router, in that repo.
include(":modelbench")

// Minimal Compose UI over :modelbench's report model (run list + run detail). Same
// "no runnable app module in this repo" posture as :cell-shell/:diagnostics-* — a host app
// embeds these composables rather than this repo shipping one of its own.
include(":modelbench-ui")

// The shared Regular/asoc interaction-mode choice (2026-09-15 ruling): a small,
// dependency-free API — InteractionMode enum, InteractionModeStore + PrefsInteractionModeStore,
// and the pure ModeDefaults policy — that every constellation app reads/writes the same way.
// Same posture as :crash-recovery: plain android.content.SharedPreferences, no other deps, and
// deliberately no UI — the mode-picker itself lives in Hyle (com.asystemofcells.hyle).
include(":interaction-mode")
// The opt-in feedback utility for experimental features. No backend and no telemetry exist in
// this constellation, so it composes a user-readable draft and hands delivery to a chooser the
// user launches — it cannot send anything itself. Zero Hyle dependency, no Compose: each app
// renders its own prompt.
include(":feedback")

// Portable JSON schemas shared by Baseline, Crocodyl and Ebbflow. Pure JVM/resources;
// implementations remain in their owning products.
include(":evidence-schema")

// NOTE: `word-graph/`, `multilang-dict/` and `stickers/` are intentionally absent from this
// file.
//
// Each is a plain asset package — graph.html + vendored AntV G6 + WordNet-derived TSVs;
// bundled multilingual dictionary + KanjiVG data; die-cut sticker PNGs + manifest.json —
// not a Gradle project, and consumers take each by pointing an asset source-set at its
// directory rather than by `includeBuild` + a com.asystemofcells coordinate. That is deliberate: an
// Android library module would put THIS build's AGP into every consumer's composite build
// graph and force the lockstep above (currently 8.9.1). Clackpad, their first consumer, is
// pinned to AGP 8.13.2 — the floor for compileSdk 36, which Play requires for updates from
// 2026-08-31 — so under the lockstep it could not take any of these at all. Shipping no
// plugin sidesteps the whole constraint. See word-graph/README.md for the full reasoning,
// which applies unchanged to the other two.

// Platform-neutral cell-shell maths, extracted so non-Android hosts can reuse it. Pure JVM, no
// android.* imports; :cell-shell does not depend on it yet (see cell-shell-core/MIGRATION.md).
include(":cell-shell-core")

// The pieces an HR system takes from the migrant-worker welfare platform, with that domain taken out: roles and
// removal rules, check-in rules, the hash-chained audit log, and the graph of linked records. Pure `kotlin("jvm")`, no
// dependencies.
include(":access-core")
include(":presence-core")
include(":audit-chain")
include(":graph-core")

// Which checks an app wants (location, device unlock, face, voice), fencing over several sites, consent and sealed
// templates; and the Android side of it. The web twin is web/security-kit, the Capacitor bridge security-capacitor/.
include(":security-core")
include(":security-android")

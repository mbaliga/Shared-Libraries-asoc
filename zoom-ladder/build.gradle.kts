// :zoom-ladder -- the constellation's one pinch-zoom model.
//
// Owner direction (2026-12-20): from a bespoke view, pinch to zoom out to a grid, further out to a
// list; zoom in to a detail view -- "shared by Fylz, and should be used for Fotoz as well, and I
// guess that makes it belong to the shared libraries ASOC repo". Fylz (ui/actions/
// DetailLevelLadder.kt) and Fotoz (adaptive/GridZoom.kt) each carried their own copy of the same
// arithmetic; this module is the one copy both move to (MIGRATION-zoom-ladder.md).
//
// Plain `kotlin("jvm")`, exactly like :search-core and :cell-shell-core: no Android, no Compose,
// no coroutines, so every rule a pinch obeys is checked on a bare JDK. The Compose pointer-input
// half (the two-finger detector) lives in :cell-shell, which both apps already composite, and
// depends on this module. A dependency-free web twin lives in web/zoom-ladder/.
plugins {
    alias(libs.plugins.kotlin.jvm)
    `maven-publish`
}

val zoomLadderGroup = "com.asystemofcells"
val zoomLadderArtifact = "zoom-ladder"
val zoomLadderVersion = "0.1.0"

// Project coordinate -- required for composite-build (`includeBuild`) substitution.
group = zoomLadderGroup
version = zoomLadderVersion

kotlin { jvmToolchain(17) }

java { withSourcesJar() }

publishing {
    publications {
        create<MavenPublication>("maven") {
            from(components["java"])
            groupId = zoomLadderGroup
            artifactId = zoomLadderArtifact
            version = zoomLadderVersion
        }
    }
}

dependencies {
    testImplementation(libs.junit)
}

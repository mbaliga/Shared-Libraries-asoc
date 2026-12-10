import java.time.Duration

// :loop-engine — the JVM implementation of the shared loop engine (com.asystemofcells:loop-engine).
//
// Plain `kotlin("jvm")`, like :search-core, so it builds and tests on a normal JVM with no Android SDK.
// The only runtime dependency is kotlinx-coroutines-core (loop-engine completion plan §2.2); JSON is read
// with the in-module MiniJson so the main code carries no JSON library (org.json is Android-only).
//
// The conformance corpus lives at the repository root (conformance/loops/), shared with the JS reference
// implementation in web/loop-engine. ConformanceTest reads it from there; point it elsewhere with
// `-Ploop.conformance.dir=<dir>` (used to try a corpus from another branch before it lands).
plugins {
    alias(libs.plugins.kotlin.jvm)
    `maven-publish`
}

val loopEngineGroup = "com.asystemofcells"
val loopEngineArtifact = "loop-engine"
// Kept equal to web/loop-engine's package.json version and ENGINE_VERSION (plan §2.3; web/loop-engine/CHANGELOG.md).
val loopEngineVersion = "2.0.0"

group = loopEngineGroup
version = loopEngineVersion

kotlin {
    jvmToolchain(17)
}

java {
    withSourcesJar()
}

publishing {
    publications {
        create<MavenPublication>("maven") {
            from(components["java"])
            groupId = loopEngineGroup
            artifactId = loopEngineArtifact
            version = loopEngineVersion
        }
    }
}

// The contract files the engine reads at run time (the LoopDefinition v2, LoopRun, compatibility-report, run-summary,
// lineage, installation and experiment schemas and the frozen registries)
// come from the single copy in web/loop-engine/schemas, so the two implementations cannot drift apart. They are packed
// into the jar under loop-contracts/.
val loopContracts = tasks.register<Sync>("loopContracts") {
    from(rootProject.file("web/loop-engine/schemas")) {
        include("*.schema.json", "registries/*.json")
        into("loop-contracts")
    }
    // the experiment record contract (owner decision D8) is authored in contracts/loops
    from(rootProject.file("contracts/loops")) {
        include("loop-experiment.schema.json")
        into("loop-contracts")
    }
    into(layout.buildDirectory.dir("generated/loop-contracts"))
}
sourceSets.main { resources.srcDir(loopContracts) }

dependencies {
    implementation(libs.kotlinx.coroutines.core)
    testImplementation(libs.junit)
}

val conformanceDir: File = (findProperty("loop.conformance.dir") as String?)
    ?.let { file(it) }
    ?: rootProject.file("conformance/loops")

tasks.test {
    systemProperty("loop.conformance.dir", conformanceDir.absolutePath)
    // Re-run when a vector changes, not only when Kotlin changes.
    if (conformanceDir.isDirectory) inputs.dir(conformanceDir).withPathSensitivity(PathSensitivity.RELATIVE)
    // DigestTest compares the exclusion list with the registry copies in the repository
    // (contracts/loops/registries once WP-01 moves them, web/loop-engine/schemas/registries today).
    systemProperty("loop.repo.root", rootDir.absolutePath)
    // DifferentialTest runs web/loop-engine (the JS reference) through node: a JS change re-runs it
    val jsEngine = rootProject.file("web/loop-engine")
    if (jsEngine.isDirectory) inputs.files(fileTree(jsEngine) { include("**/*.js", "**/*.mjs", "**/*.json") }).withPathSensitivity(PathSensitivity.RELATIVE)
    for (k in listOf("LOOP_DIFF_SEEDS", "LOOP_DIFF_N", "LOOP_NODE", "LOOP_DIFF_REQUIRED", "LOOP_WHATIF_SEEDS", "LOOP_WHATIF_N", "LOOP_WHATIF_VERBOSE")) System.getenv(k)?.let { inputs.property(k, it); environment(k, it) }
    // LOOP_CONFORMANCE_VERBOSE=1 prints why each xfail vector still fails
    System.getenv("LOOP_CONFORMANCE_VERBOSE")?.let { environment("LOOP_CONFORMANCE_VERBOSE", it) }
    for (k in listOf("LOOP_WHATIF_VARIANTS")) System.getenv(k)?.let { inputs.property(k, it); environment(k, it) }
    // wave-2 fix 5: a hang fails the build instead of blocking it (the suite takes a few minutes; LOOP_TEST_TIMEOUT_MIN
    // raises the bound for larger fuzz runs)
    timeout.set(Duration.ofMinutes((System.getenv("LOOP_TEST_TIMEOUT_MIN") ?: "40").toLong()))
    testLogging {
        events("failed")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
        showStandardStreams = true
    }
}

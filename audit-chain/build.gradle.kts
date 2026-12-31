// :audit-chain — Append-only, hash-chained audit entries and their verification. No storage engine.
// Plain kotlin("jvm") with no dependencies, the same posture as :search-core.
plugins {
    alias(libs.plugins.kotlin.jvm)
    `maven-publish`
}

group = "com.asystemofcells"
version = "0.1.0"

kotlin { jvmToolchain(17) }

java { withSourcesJar() }

publishing {
    publications {
        create<MavenPublication>("maven") {
            from(components["java"])
        }
    }
}

dependencies { testImplementation(libs.junit) }
tasks.test { useJUnit() }

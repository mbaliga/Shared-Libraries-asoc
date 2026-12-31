// :graph-core — A graph of linked records that is filtered for the viewer before anything walks it.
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

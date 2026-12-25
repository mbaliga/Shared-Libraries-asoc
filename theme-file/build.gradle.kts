// :theme-file reads the one colour file every asoc app accepts (https://asystemofcells.dev/themes/).
//
// Plain `kotlin("jvm")` with no dependencies on purpose: no Android types, no org.json, no
// kotlinx.serialization. An app on another AGP can take this directory as a source folder and add
// nothing to its build. The browser twin is web/theme-file; both run the same test cases.
plugins {
    alias(libs.plugins.kotlin.jvm)
    `maven-publish`
}

val themeFileGroup = "com.asystemofcells"
val themeFileArtifact = "theme-file"
val themeFileVersion = "0.1.0"

// Project coordinate — required for Gradle composite-build (`includeBuild`) dependency
// substitution, which is how every consumer resolves this module.
group = themeFileGroup
version = themeFileVersion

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
            groupId = themeFileGroup
            artifactId = themeFileArtifact
            version = themeFileVersion
        }
    }
}

dependencies {
    testImplementation(libs.junit)
}

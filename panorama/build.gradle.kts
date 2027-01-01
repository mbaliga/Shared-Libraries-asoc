// :panorama — sideways panorama stitching in plain Kotlin: align, plan, blend, crop.
//
// `kotlin("jvm")`: no Android and no native code, so it runs the same on a phone and in a JVM test. A host supplies
// decoded pixels (PanoSource) and a place to draw (PanoCanvas); files, permissions and screens stay in the app.
plugins {
    alias(libs.plugins.kotlin.jvm)
    // src/testFixtures: drawn scenes with known answers, shared with hosts that test their own screens and files.
    `java-test-fixtures`
    `maven-publish`
}

group = "com.asystemofcells"
version = "0.1.0"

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
        }
    }
}

dependencies {
    implementation(libs.kotlinx.coroutines.core)
    testFixturesImplementation(libs.kotlinx.coroutines.core)
    testImplementation(libs.junit)
}

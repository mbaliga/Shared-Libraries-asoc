// :security-core — which checks an app wants, location fencing over several sites, template matching, consent and
// try limits. Plain kotlin("jvm"): no Android, so it runs on a server too. The web twin is web/security-kit.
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

dependencies {
    api(project(":presence-core"))
    testImplementation(libs.junit)
    testImplementation("org.json:json:20240303")
}

tasks.test {
    useJUnit()
    // The same cases the web module runs, so the two cannot drift apart unnoticed.
    inputs.file(rootProject.file("web/security-kit/test/vectors/location.json"))
    systemProperty("locationVectors", rootProject.file("web/security-kit/test/vectors/location.json").absolutePath)
}

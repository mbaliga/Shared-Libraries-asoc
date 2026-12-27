// :docket-core - keeps tenders or competitions, matches them to rules, and says what a docket still lacks.
// Pure Kotlin on the JVM: no Android, no network, no storage, no dependency outside this repo.
plugins { alias(libs.plugins.kotlin.jvm) }

group = "com.asystemofcells"
version = "0.1.0"

kotlin { jvmToolchain(17) }

dependencies {
    testImplementation(libs.junit)
}

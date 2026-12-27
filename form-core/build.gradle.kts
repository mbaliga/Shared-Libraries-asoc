// :form-core - describes a form, fills it from saved answers, and remembers where each answer came from.
// Pure Kotlin on the JVM: no Android, no network, no storage, no dependency outside this repo.
plugins { alias(libs.plugins.kotlin.jvm) }

group = "com.asystemofcells"
version = "0.1.0"

kotlin { jvmToolchain(17) }

dependencies {
    testImplementation(libs.junit)
}

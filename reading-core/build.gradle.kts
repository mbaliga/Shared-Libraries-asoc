// :reading-core - turns the words a reader found on a page into answers, by label or by box.
// Pure Kotlin on the JVM: no Android, no network, no storage, no dependency outside this repo.
plugins { alias(libs.plugins.kotlin.jvm) }

group = "com.asystemofcells"
version = "0.1.0"

kotlin { jvmToolchain(17) }

dependencies {
    api(project(":form-core"))
    testImplementation(libs.junit)
}

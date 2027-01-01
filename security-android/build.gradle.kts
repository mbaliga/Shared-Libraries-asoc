// :security-android — device unlock with a key in the Android Keystore, one location reading that says whether
// it was mocked, and a Keystore sealer for :security-core's vault. The app declares the location permissions.
plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
    `maven-publish`
}

group = "com.asystemofcells"
version = "0.1.0"

android {
    namespace = "com.asystemofcells.security.android"
    compileSdk = 36
    defaultConfig { minSdk = 26 }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    publishing { singleVariant("release") { withSourcesJar() } }
    // src/platform holds the parts with no dependency on :security-core; security-capacitor compiles them too.
    sourceSets.getByName("main").java.srcDir("src/platform/kotlin")
}

kotlin { jvmToolchain(17) }

afterEvaluate {
    publishing {
        publications {
            create<MavenPublication>("release") {
                from(components["release"])
                groupId = "com.asystemofcells"
                artifactId = "security-android"
                version = "0.1.0"
            }
        }
    }
}

dependencies {
    api(project(":security-core"))
    api("androidx.biometric:biometric:1.1.0")
    implementation(libs.androidx.core.ktx)
}

// :key-safe keeps an AI key or another small secret, sealed under a key that stays in the Android
// Keystore. Same posture as :crash-recovery: nothing but the Android SDK, no Compose, no Hyle and no
// screen of its own, so Clackpad can take the directory as a subproject the way it takes that one.
//
// The Keystore only exists on a device. Everything else (sealing, storage, what happens to a
// damaged value) runs in plain JVM tests with an ordinary AES key in its place.
plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
    `maven-publish`
}

val keySafeGroup = "com.asystemofcells"
val keySafeArtifact = "key-safe"
val keySafeVersion = "0.1.0"

// Project coordinate — required for Gradle composite-build (`includeBuild`) dependency
// substitution, which is how every consumer resolves this module.
group = keySafeGroup
version = keySafeVersion

android {
    namespace = "com.asystemofcells.keysafe"
    compileSdk = 36

    defaultConfig {
        // java.util.Base64 needs 26. Every app that keeps a key today is on 26 or later except
        // Orrery (24), whose safe is Java inside a web shell.
        minSdk = 26
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    publishing {
        singleVariant("release") {
            withSourcesJar()
        }
    }
}

kotlin {
    jvmToolchain(17)
}

afterEvaluate {
    publishing {
        publications {
            create<MavenPublication>("release") {
                from(components["release"])
                groupId = keySafeGroup
                artifactId = keySafeArtifact
                version = keySafeVersion
            }
        }
    }
}

dependencies {
    testImplementation(libs.junit)
}

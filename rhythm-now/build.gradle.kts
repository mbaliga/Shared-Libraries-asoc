// :rhythm-now — what Ebbflow's headset reading says at this moment, for the apps the person switched on inside
// Ebbflow. The live sibling of :rhythm-feed. Plain Java over android.content and android.database: no Compose, no
// Kotlin runtime, no network. Apps may depend on it or copy its four Java files; the contract is docs/RHYTHM_NOW.md.
// network. Apps may depend on it or copy its three Java files; the contract is docs/RHYTHM_FEED.md.
plugins {
    alias(libs.plugins.android.library)
    `maven-publish`
}

group = "com.asystemofcells"
version = "0.1.0"

android {
    namespace = "com.asystemofcells.rhythmnow"
    compileSdk = 36

    defaultConfig {
        minSdk = 24
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }

    publishing {
        singleVariant("release") {
            withSourcesJar()
        }
    }
}

dependencies {
    testImplementation(libs.junit)
}

afterEvaluate {
    publishing {
        publications {
            create<MavenPublication>("release") {
                from(components["release"])
                groupId = "com.asystemofcells"
                artifactId = "rhythm-now"
                version = "0.1.0"
            }
        }
    }
}

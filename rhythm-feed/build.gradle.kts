// :rhythm-feed — the on-device feed that lets one app share its own activity with Ebbflow (and any
// other reader the person allows), as rows of the personal-data-repo envelope. Plain Java, plain
// android.database and android.content: no Compose, no Kotlin runtime needed by a consumer, no
// network. Apps may depend on it or copy its three Java files; the contract is docs/RHYTHM_FEED.md.
plugins {
    alias(libs.plugins.android.library)
    `maven-publish`
}

group = "com.asystemofcells"
version = "0.1.0"

android {
    namespace = "com.asystemofcells.rhythmfeed"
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
                artifactId = "rhythm-feed"
                version = "0.1.0"
            }
        }
    }
}

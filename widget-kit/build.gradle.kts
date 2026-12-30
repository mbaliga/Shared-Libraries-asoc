// :widget-kit draws home screen widgets with the platform's own RemoteViews. Plain Java, no dependency of any kind, no Hyle
// module: apps that never take Hyle, and Capacitor apps that copy these files into a generated project, can both use it.
plugins {
    alias(libs.plugins.android.library)
    `maven-publish`
}

group = "com.asystemofcells"
version = "0.1.0"

android {
    namespace = "com.asystemofcells.widgetkit"
    compileSdk = 36
    defaultConfig { minSdk = 24 }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    publishing { singleVariant("release") { withSourcesJar() } }
}

afterEvaluate {
    publishing {
        publications {
            create<MavenPublication>("release") {
                from(components["release"])
                groupId = "com.asystemofcells"
                artifactId = "widget-kit"
                version = "0.1.0"
            }
        }
    }
}

dependencies { testImplementation(libs.junit) }

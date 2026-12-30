// A test launcher, not a library: its own small build, so no app that takes a module from this repository ever sees it.
pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement { repositories { google(); mavenCentral() } }
rootProject.name = "WidgetBench"
include(":app")

/**
 * Fails a build that would ship a library which reports on people. Apply it in the app module:
 *
 *     apply(from = "$rootDir/shared-libraries/gradle/no-tracking.gradle.kts")
 *
 * Then `./gradlew checkNoTracking` checks it, and so do `check` and every release build. It looks at
 * what each build that is not a debug or test build resolves to, so a tracker that some other library
 * brings along is found too, together with the library that brought it.
 *
 * What it can't see, how to take a reporter out and how to allow one: docs/NO_TRACKING.md.
 */

abstract class CheckNoTracking : DefaultTask() {

    /** Classpath name, to each library on it (`group:name:version`), to how it got there. */
    @get:Input
    abstract val libraries: MapProperty<String, Map<String, String>>

    /** `group:name` of a library that stays, to the reason why. */
    @get:Input
    abstract val allowed: MapProperty<String, String>

    @TaskAction
    fun check() {
        val classpaths = libraries.get()
        val allow = allowed.get()
        val problems = mutableListOf<String>()

        allow.filterValues { it.isBlank() }.keys.forEach { problems += "$it is allowed without a reason. Write down why it stays." }

        // A check that looked at nothing must not say that all is well.
        if (classpaths.values.all { it.isEmpty() }) {
            problems += "Found no libraries to check. Apply this in the app module, after its plugins block."
        }

        val found = sortedMapOf<String, MutableSet<String>>()
        classpaths.forEach { (classpath, contents) ->
            contents.forEach { (library, path) ->
                val why = if (path == UNRESOLVED) "could not be found, so nobody can say what it does" else reasonAgainst(library)
                if (why != null && library.substringBeforeLast(':') !in allow) {
                    val broughtIn = if (path.isEmpty() || path == UNRESOLVED) "" else "\n      brought in by $path"
                    found.getOrPut("$library\n      $why$broughtIn") { sortedSetOf() } += classpath
                }
            }
        }
        found.forEach { (what, where) -> problems += "$what\n      in ${where.joinToString(", ")}" }

        val present = classpaths.values.flatMap { it.keys }.map { it.substringBeforeLast(':') }.toSet()
        allow.forEach { (library, reason) ->
            if (library in present) logger.lifecycle("checkNoTracking: $library is allowed. $reason")
            else logger.warn("checkNoTracking: $library is allowed but no longer used. Take it off the list.")
        }

        if (problems.isNotEmpty()) {
            throw GradleException(
                "This build would ship something that can report on people:\n\n" +
                    problems.joinToString("\n\n") { "  - $it" } +
                    "\n\nHow to take it out, or allow it with a reason: docs/NO_TRACKING.md in Shared-Libraries-asoc.",
            )
        }
        logger.lifecycle("checkNoTracking: ${present.size} libraries checked, no known trackers.")
    }

    companion object {
        const val UNRESOLVED = "?"

        /** `group` covers the group and those below it. `group:name` is one library. A * ends an open name. */
        private val REPORTERS = listOf(
            // ML Kit and MediaPipe both hand their usage reports to this pair.
            "com.google.android.datatransport:transport-runtime" to "queues usage reports for Google",
            "com.google.android.datatransport:transport-backend-cct" to "sends usage reports to Google",
            "com.google.android.gms:play-services-analytics*" to "Google Analytics",
            "com.google.android.gms:play-services-measurement*" to "Google Analytics",
            "com.google.android.gms:play-services-clearcut" to "sends usage reports to Google",
            "com.google.android.gms:play-services-tagmanager*" to "Google Tag Manager",
            "com.google.android.gms:play-services-ads*" to "Google ads, or the advertising id",
            "com.google.android.ump" to "asks for ad consent, so ads are close by",
            "com.google.firebase" to "Firebase gives each install an id and reports to Google",
            "com.crashlytics" to "crash reports to a company",
            "com.facebook.android" to "Facebook's SDK reports app events",
            "io.sentry" to "crash and usage reports",
            "com.bugsnag" to "crash reports to a company",
            "com.instabug" to "crash and usage reports",
            "io.embrace" to "crash and usage reports",
            "com.microsoft.appcenter" to "crash and usage reports",
            "com.microsoft.clarity" to "records what people do on screen",
            "com.smartlook" to "records what people do on screen",
            "com.uxcam" to "records what people do on screen",
            "com.datadoghq" to "usage reports",
            "com.newrelic" to "usage reports",
            "com.amplitude" to "product analytics",
            "com.mixpanel" to "product analytics",
            "com.segment" to "product analytics",
            "com.posthog" to "product analytics",
            "com.heapanalytics" to "product analytics",
            "com.flurry" to "product analytics",
            "com.umeng" to "product analytics",
            "io.appmetrica" to "product analytics",
            "ly.count" to "product analytics",
            "org.matomo" to "product analytics",
            "com.clevertap" to "marketing analytics",
            "com.onesignal" to "marketing messages and analytics",
            "io.branch" to "tracks where an install came from",
            "com.appsflyer" to "tracks where an install came from",
            "com.adjust" to "tracks where an install came from",
            "com.kochava" to "tracks where an install came from",
            "com.singular" to "tracks where an install came from",
            "com.applovin" to "ads",
            "com.ironsource" to "ads",
            "com.unity3d.ads" to "ads",
        )

        /** Small helpers in the Firebase group that ML Kit needs. They hold no id and send nothing. */
        private val HARMLESS = listOf(
            "com.google.firebase:firebase-annotations",
            "com.google.firebase:firebase-components",
            "com.google.firebase:firebase-encoders*",
        )

        fun reasonAgainst(library: String): String? {
            val (group, name) = library.split(':')
            fun matches(rule: String): Boolean {
                val ruleGroup = rule.substringBefore(':')
                val ruleName = rule.substringAfter(':', "")
                return when {
                    ruleName.isEmpty() -> group == ruleGroup || group.startsWith("$ruleGroup.")
                    ruleName.endsWith("*") -> group == ruleGroup && name.startsWith(ruleName.dropLast(1))
                    else -> group == ruleGroup && name == ruleName
                }
            }
            if (HARMLESS.any(::matches)) return null
            return REPORTERS.firstOrNull { matches(it.first) }?.second
        }

        /** Every outside library under [root], with the shortest way to it. */
        fun walk(root: ResolvedComponentResult): Map<String, String> {
            val out = sortedMapOf<String, String>()
            val seen = mutableSetOf(root.id)
            val queue = ArrayDeque(listOf(root to emptyList<String>()))
            while (queue.isNotEmpty()) {
                val (at, path) = queue.removeFirst()
                for (link in at.dependencies) {
                    if (link is UnresolvedDependencyResult) {
                        val wanted = link.attempted.displayName
                        out[if (wanted.count { it == ':' } == 2) wanted else "$wanted::"] = UNRESOLVED
                    } else if (link is ResolvedDependencyResult && seen.add(link.selected.id)) {
                        val id = link.selected.id
                        if (id is ModuleComponentIdentifier) {
                            out["${id.group}:${id.module}:${id.version}"] = path.joinToString(" > ")
                        }
                        queue += link.selected to path + id.displayName.substringBeforeLast(":").ifEmpty { id.displayName }
                    }
                }
            }
            return out
        }
    }
}

val checkNoTracking = tasks.register<CheckNoTracking>("checkNoTracking") {
    group = "verification"
    description = "Fails when a build that ships contains a library known to report on people."

    val notShipped = Regex("(?i)debug|UnitTest|AndroidTest|TestFixtures|^test")
    configurations
        .filter { it.isCanBeResolved && it.name.endsWith("untimeClasspath") && !notShipped.containsMatchIn(it.name) }
        .forEach { libraries.put(it.name, it.incoming.resolutionResult.rootComponent.map(CheckNoTracking::walk)) }

    @Suppress("UNCHECKED_CAST")
    allowed.set(provider { (project.findProperty("noTrackingAllow") as Map<String, String>?).orEmpty() })
}

tasks.matching { it.name == "check" || Regex("(assemble|bundle).*Release").matches(it.name) }
    .configureEach { dependsOn(checkNoTracking) }

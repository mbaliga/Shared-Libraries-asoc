# Checking that an app ships no tracker

The ground rule is no telemetry. A library can break it without anyone choosing to: ML Kit and MediaPipe, for example,
both bring a small Google library along that sends usage reports. `gradle/no-tracking.gradle.kts` fails the build when
that happens, and names the library that brought it.

In the app module's build script, after the plugins block:

```kotlin
apply(from = "$rootDir/shared-libraries/gradle/no-tracking.gradle.kts")
```

`./gradlew checkNoTracking` runs it alone. `check` and every release build run it too. It needs no other module from this
repo and no matching Android Gradle Plugin, so Clackpad and Liftoff can apply it as well.

## When it fails

```
- com.google.android.datatransport:transport-backend-cct:3.1.8
    sends usage reports to Google
    brought in by com.google.mlkit:text-recognition > com.google.mlkit:common
    in releaseRuntimeClasspath
```

Pick the first of these that works.

1. **Drop the library that brought it**, if the app can do without.
2. **Take the reporter out and keep the rest.** Crocodyl does this for MediaPipe:

   ```kotlin
   configurations.configureEach {
       exclude(group = "com.google.android.datatransport", module = "transport-runtime")
       exclude(group = "com.google.android.datatransport", module = "transport-backend-cct")
   }
   ```

   MediaPipe still calls the missing library, so Crocodyl adds an empty `TransportRuntime` class of its own that throws every
   report away, and a test that proves it. Copy both. ML Kit may call other parts of it, so try the real feature on
   a phone before release.
3. **Allow it, with the reason.** The reason is printed on every run, and an empty one is refused:

   ```kotlin
   extra["noTrackingAllow"] = mapOf(
       "com.google.android.datatransport:transport-runtime" to "The manifest removes the service that sends reports.",
   )
   ```

   An app that allows one should also say so in its privacy text.

## What a pass means

A pass means that no library **known to this list** is in the app. It does not mean that nothing leaves the phone. It can't
see:

- what the app's own code sends;
- an `.aar` or `.jar` file copied into the app, since a file has no name to look up;
- a tracker that is not on the list yet. Add one to `REPORTERS` in the script, with a line on what it does;
- scripts inside a web view.

A library that can't be found fails the check, and so does a build with no libraries at all, because a check that looked
at nothing must not pass.

## Tests

`python3 scripts/test-no-tracking.py` runs the check against twelve small made-up apps. Every library in them is an empty
stand-in, so no tracker is downloaded.

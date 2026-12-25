#!/usr/bin/env python3
"""Tests gradle/no-tracking.gradle.kts against small made-up apps.

Every library here is an empty stand-in in a folder on this computer, so the test needs no Android
SDK and downloads no tracker. Run it from anywhere: python3 scripts/test-no-tracking.py
"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "gradle" / "no-tracking.gradle.kts"
# GRADLE lets a computer that can't download the wrapper use the Gradle it has.
GRADLE = os.environ.get("GRADLE") or str(REPO / ("gradlew.bat" if os.name == "nt" else "gradlew"))

DATATRANSPORT = "com.google.android.datatransport"
# library -> what it depends on
LIBRARIES = {
    "org.example:plain:1.0": [],
    "org.example:sentryless:1.0": [],
    "com.facebookresearch:other:1.0": [],
    f"{DATATRANSPORT}:transport-api:3.0.0": [],
    f"{DATATRANSPORT}:transport-runtime:3.1.8": [f"{DATATRANSPORT}:transport-api:3.0.0"],
    f"{DATATRANSPORT}:transport-backend-cct:3.1.8": [f"{DATATRANSPORT}:transport-runtime:3.1.8"],
    "com.google.firebase:firebase-components:16.1.0": [],
    "com.google.firebase:firebase-encoders-json:17.1.0": [],
    "com.google.firebase:firebase-common:20.0.0": [],
    "com.google.mlkit:common:18.9.0": [
        f"{DATATRANSPORT}:transport-backend-cct:3.1.8",
        "com.google.firebase:firebase-components:16.1.0",
        "com.google.firebase:firebase-encoders-json:17.1.0",
    ],
    "com.google.mlkit:text-recognition:16.0.0": ["com.google.mlkit:common:18.9.0"],
    "com.google.android.gms:play-services-base:18.0.0": [],
    "com.google.android.gms:play-services-measurement-api:21.0.0": [],
    "io.sentry:sentry-android:7.0.0": [],
    "com.adjust.sdk:adjust-android:4.0.0": [],
}
TAKE_OUT = f"""
configurations.configureEach {{
    exclude(group = "{DATATRANSPORT}", module = "transport-runtime")
    exclude(group = "{DATATRANSPORT}", module = "transport-backend-cct")
}}
"""


def deps(*names, on="implementation"):
    return "dependencies {\n" + "".join(f'    "{on}"("{n}")\n' for n in names) + "}\n"


# name, extra build script, task, should it pass, what the output must say, what it must not say
CASES = [
    ("a clean app passes", deps("org.example:plain:1.0", "org.example:sentryless:1.0", "com.facebookresearch:other:1.0",
                                "com.google.android.gms:play-services-base:18.0.0"),
     "checkNoTracking", True, ["4 libraries checked, no known trackers"], []),
    ("ML Kit's reporter is found through ML Kit", deps("com.google.mlkit:text-recognition:16.0.0"),
     "checkNoTracking", False,
     ["transport-backend-cct:3.1.8", "transport-runtime:3.1.8", "sends usage reports to Google",
      "brought in by com.google.mlkit:text-recognition > com.google.mlkit:common"],
     ["firebase", "transport-api:"]),
    ("ML Kit passes once the reporter is taken out", TAKE_OUT + deps("com.google.mlkit:text-recognition:16.0.0"),
     "checkNoTracking", True, ["4 libraries checked, no known trackers"], []),
    ("known trackers are found by group and by name",
     deps("io.sentry:sentry-android:7.0.0", "com.adjust.sdk:adjust-android:4.0.0",
          "com.google.android.gms:play-services-measurement-api:21.0.0", "com.google.firebase:firebase-common:20.0.0"),
     "checkNoTracking", False, ["io.sentry", "com.adjust.sdk", "play-services-measurement-api", "firebase-common"], []),
    ("an allowed library passes and says why each time",
     'extra["noTrackingAllow"] = mapOf("io.sentry:sentry-android" to "Only in the build for testers.")\n'
     + deps("io.sentry:sentry-android:7.0.0"),
     "checkNoTracking", True, ["io.sentry:sentry-android is allowed. Only in the build for testers."], []),
    ("allowing one library allows no other",
     'extra["noTrackingAllow"] = mapOf("io.sentry:sentry-android" to "Testers.")\n'
     + deps("io.sentry:sentry-android:7.0.0", "com.adjust.sdk:adjust-android:4.0.0"),
     "checkNoTracking", False, ["com.adjust.sdk"], ["  - io.sentry"]),
    ("an empty reason is refused",
     'extra["noTrackingAllow"] = mapOf("io.sentry:sentry-android" to " ")\n' + deps("io.sentry:sentry-android:7.0.0"),
     "checkNoTracking", False, ["allowed without a reason"], []),
    ("an old exception is pointed out",
     'extra["noTrackingAllow"] = mapOf("io.sentry:sentry-android" to "Testers.")\n' + deps("org.example:plain:1.0"),
     "checkNoTracking", True, ["no longer used"], []),
    ("a library that can't be found fails", deps("org.example:missing:1.0"),
     "checkNoTracking", False, ["org.example:missing:1.0", "could not be found"], []),
    ("an app with nothing to check fails", "", "checkNoTracking", False, ["Found no libraries to check"], []),
    ("check runs it", deps("io.sentry:sentry-android:7.0.0"), "check", False, ["io.sentry"], []),
    ("a flavour's release build runs it, and debug and test libraries don't count",
     """
     listOf("fossReleaseRuntimeClasspath", "playReleaseRuntimeClasspath", "playDebugRuntimeClasspath",
            "playReleaseUnitTestRuntimeClasspath").forEach { name ->
         configurations.create(name) { isCanBeResolved = true; isCanBeConsumed = false }
     }
     tasks.register("assemblePlayRelease")
     """ + deps("com.adjust.sdk:adjust-android:4.0.0", on="playReleaseRuntimeClasspath")
     + deps("org.example:plain:1.0", on="fossReleaseRuntimeClasspath")
     + deps("io.sentry:sentry-android:7.0.0", on="playDebugRuntimeClasspath")
     + deps("io.sentry:sentry-android:7.0.0", on="playReleaseUnitTestRuntimeClasspath")
     + deps("io.sentry:sentry-android:7.0.0", on="testImplementation"),
     "assemblePlayRelease", False, ["com.adjust.sdk", "in playReleaseRuntimeClasspath"], ["io.sentry", "foss"]),
]


def write_libraries(root):
    for library, needs in LIBRARIES.items():
        group, name, version = library.split(":")
        folder = root / group.replace(".", "/") / name / version
        folder.mkdir(parents=True)
        wanted = "".join(
            "<dependency><groupId>{}</groupId><artifactId>{}</artifactId><version>{}</version></dependency>".format(*n.split(":"))
            for n in needs)
        (folder / f"{name}-{version}.pom").write_text(
            f"<project><modelVersion>4.0.0</modelVersion><groupId>{group}</groupId><artifactId>{name}</artifactId>"
            f"<version>{version}</version><packaging>pom</packaging><dependencies>{wanted}</dependencies></project>")


def main():
    failed = 0
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        write_libraries(tmp / "libraries")
        app = tmp / "app"
        app.mkdir()
        (app / "settings.gradle.kts").write_text('rootProject.name = "app"\n')
        for name, build, task, passes, says, never_says in CASES:
            (app / "build.gradle.kts").write_text(
                "plugins { java }\n"
                f'repositories {{ maven {{ url = uri("{(tmp / "libraries").as_uri()}") }} }}\n'
                f'apply(from = "{SCRIPT.as_posix()}")\n{build}')
            # The configuration cache is on because it refuses scripts that hold on to the build.
            run = subprocess.run(
                [GRADLE, "--offline", "--configuration-cache", "--console=plain", "-p", str(app), task],
                cwd=REPO, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            wrong = []
            if (run.returncode == 0) != passes:
                wrong.append(f"expected it to {'pass' if passes else 'fail'}")
            wrong += [f"did not say: {s}" for s in says if s not in run.stdout]
            wrong += [f"should not say: {s}" for s in never_says if s in run.stdout]
            print(("FAIL  " if wrong else "ok    ") + name)
            if wrong:
                failed += 1
                print("\n".join("      " + w for w in wrong) + "\n" + run.stdout)
    print(f"{len(CASES) - failed} of {len(CASES)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())

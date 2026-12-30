#!/usr/bin/env bash
# Builds the offline debug app and runs its widget tests, which lay every widget out at every size and font size.
# A failing test does not stop the pictures: its message is in build.log and the test's own drawings are in renders/.
set -e
./gradlew --no-daemon :app:assembleOfflineDebug
./gradlew --no-daemon :app:testOfflineDebugUnitTest --tests "com.fotoxplorr.app.widget.*" --continue || echo "WIDGET TESTS FAILED"
python3 - <<'PY'
import glob, xml.etree.ElementTree as E
for f in sorted(glob.glob("app/build/test-results/testOfflineDebugUnitTest/TEST-*.xml")):
    r = E.parse(f).getroot()
    print("TESTS", r.get("name"), r.get("tests"), "failed", r.get("failures"), "errors", r.get("errors"))
    for c in r.iter("testcase"):
        for x in list(c.findall("failure")) + list(c.findall("error")):
            print("FAILED", c.get("name"), "\n", (x.get("message") or x.text or "")[:20000])
PY
mkdir -p "$GITHUB_WORKSPACE/out/renders" && cp app/build/renders/widgets/*.png "$GITHUB_WORKSPACE/out/renders/" || true

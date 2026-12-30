#!/usr/bin/env bash
# Crocodyl: its widget tests first, so what they say lands in build.log beside the pictures, then the debug app.
set -uo pipefail
./gradlew --no-daemon :app-android:testDebugUnitTest -PwithAndroid --tests '*.app.widget.*' > /tmp/tests.log 2>&1 && echo "UNIT TESTS: pass" || { echo "UNIT TESTS: fail"; grep -v "^> Task" /tmp/tests.log | grep -E "^e: |FAILED|error|What went wrong|Cut on|needs" | head -60; }
python3 - <<'PY'
import glob, re, html
for f in sorted(glob.glob("app-android/build/test-results/testDebugUnitTest/*.xml")):
    s = open(f, errors="replace").read()
    print("tests", re.search(r"<testsuite [^>]*?errors=\"\d+\"", s).group(0)[:160])
    for name, body in re.findall(r"<testcase name=\"([^\"]+)\"[^>]*>\s*<failure[^>]*>(.*?)</failure>", s, re.S): print("FAILED", name, html.unescape(body)[:3500])
PY
./gradlew --no-daemon :app-android:assembleDebug -PwithAndroid

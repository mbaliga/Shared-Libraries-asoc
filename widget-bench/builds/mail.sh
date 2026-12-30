#!/usr/bin/env bash
# You've got Mail: its widget tests first, so what they say lands in build.log beside the pictures, then the debug app.
set -uo pipefail
./gradlew --no-daemon :app:testDebugUnitTest > /tmp/tests.log 2>&1 && echo "UNIT TESTS: pass" || { echo "UNIT TESTS: fail"; grep -v "^> Task" /tmp/tests.log | tail -60; }
python3 - <<'PY'
import glob, re, html
for f in sorted(glob.glob("app/build/test-results/testDebugUnitTest/*.xml")):
    s = open(f, errors="replace").read()
    print("tests", re.search(r"<testsuite [^>]*?errors=\"\d+\"", s).group(0)[:160])
    for name, body in re.findall(r"<testcase name=\"([^\"]+)\"[^>]*>\s*<failure[^>]*>(.*?)</failure>", s, re.S): print("FAILED", name, html.unescape(body)[:1500])
PY
./gradlew --no-daemon :app:assembleDebug

#!/usr/bin/env bash
# Assay's console, then its own tests and lint. Those can't stop the pictures; their results are at the end of build.log.
set -euo pipefail
G="$PWD/../tools/widget-bench/gradlew"
"$G" --no-daemon -p android-console :app:assembleDebug
ok="CHECKS FAILED"
for n in 1 2 3 4; do
  if "$G" --no-daemon -p android-console --continue :app:testDebugUnitTest :app:lintDebug > ../checks.log 2>&1; then ok="CHECKS PASSED"; break; fi
  # Robolectric fetches its Android from Maven Central, which sometimes refuses. Only that is worth another try.
  grep -rqs "Failed to fetch maven artifact" android-console/app/build/test-results || break
  sleep 90
done
echo "$ok"
python3 - <<'P'
import glob, xml.etree.ElementTree as E
n = bad = 0
for f in glob.glob("android-console/app/build/test-results/testDebugUnitTest/*.xml"):
    for c in E.parse(f).getroot().iter("testcase"):
        n += 1
        for x in list(c.findall("failure")) + list(c.findall("error")):
            bad += 1; print("TEST FAILED", c.get("classname"), "|", c.get("name"), "|", (x.text or "")[:700])
print("TESTS", n, "FAILED", bad)
for f in glob.glob("android-console/app/build/reports/lint-results-debug.xml"):
    r = E.parse(f).getroot().findall("issue"); print("LINT", len(r))
    for i in r: print("LINT", i.get("id"), i.get("message"), [(l.get("file"), l.get("line")) for l in i.findall("location")][:1])
P
grep -E "^e: |^w: |What went wrong|error:" -A3 ../checks.log | head -60 || true

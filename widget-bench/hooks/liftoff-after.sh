#!/usr/bin/env bash
# Liftoff as the home app, holding other apps' widgets: what it draws, tells them, and does when their app comes and goes.
[ -f "$GITHUB_WORKSPACE/runout.apk" ] && adb install -r -g "$GITHUB_WORKSPACE/runout.apk"
SEEDS="$(cd "$(dirname "$0")/.." && pwd)/seeds/runout"
(cd "$SEEDS" && find . -type f) | while read -r f; do f=${f#./}
  adb shell "run-as com.runout.app mkdir -p $(dirname "$f")" < /dev/null; adb shell "run-as com.runout.app sh -c 'cat > $f'" < "$SEEDS/$f"; done
exec python3 "$(dirname "$0")/liftoff_hosting.py"

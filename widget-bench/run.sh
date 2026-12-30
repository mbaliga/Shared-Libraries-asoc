#!/usr/bin/env bash
# One app, one running emulator: install, photograph every widget four ways, collect. Usage: run.sh <app.apk> <bench.apk> <outdir> [seed dir]
set -u
APK=$1; BENCH=$2; OUT=$3; SEED=${4:-}
mkdir -p "$OUT"
AAPT=$(ls -d "$ANDROID_HOME"/build-tools/*/aapt2 | sort -V | tail -1)
PKG=$("$AAPT" dump packagename "$APK")
HOST=com.asystemofcells.widgetbench
echo "app package: $PKG" | tee "$OUT/run.log"
adb install -r -g "$BENCH" >> "$OUT/run.log" 2>&1
adb install -r -g "$APK" >> "$OUT/run.log" 2>&1 || { tail -3 "$OUT/run.log"; exit 1; }
adb shell appwidget grantbind --package $HOST --user 0
adb shell settings put global stay_on_while_plugged_in 7
adb shell input keyevent KEYCODE_WAKEUP; adb shell wm dismiss-keyguard

if [ -n "$SEED" ] && [ -d "$SEED" ]; then
  # Debug builds let the shell write the app's own files, so the pictures can show real-looking content.
  (cd "$SEED" && find . -type f) | while read -r f; do
    f=${f#./}
    adb shell "run-as $PKG mkdir -p $(dirname "$f")" < /dev/null
    adb shell "run-as $PKG sh -c 'cat > $f'" < "$SEED/$f"
  done
fi

# Optional per-app steps, named after the app: what the app needs before its pictures, and what to try after them.
NAME=$(basename "${SEED:-none}"); HOOKS=$(cd "$(dirname "$0")" && pwd)/hooks
export PKG HOST OUT
[ -f "$HOOKS/$NAME.env" ] && . "$HOOKS/$NAME.env"
[ -f "$HOOKS/$NAME-before.sh" ] && bash "$HOOKS/$NAME-before.sh" >> "$OUT/run.log" 2>&1

shoot() { # tag
  [ -z "${SKIP_SHOTS:-}" ] || return 0
  adb shell "run-as $HOST rm -f files/shots/done-$1"
  adb shell am force-stop $HOST
  adb shell am start -W -n $HOST/.BenchActivity --es pkg "$PKG" --es tag "$1" ${BENCH_EXTRAS:-} >> "$OUT/run.log" 2>&1
  for _ in $(seq 1 80); do
    sleep 3
    adb shell "run-as $HOST ls files/shots" 2>/dev/null | grep -q "done-$1" && return 0
  done
  echo "timed out: $1" | tee -a "$OUT/run.log"
}
adb logcat -c
adb shell cmd uimode night no;  shoot light
adb shell cmd uimode night yes; shoot dark
adb shell cmd uimode night no
adb shell settings put system font_scale 1.5; sleep 3; shoot text150
adb shell settings put system font_scale 1.0
adb exec-out "run-as $HOST tar -cf - -C files shots" | tar -xf - -C "$OUT" --strip-components=1
adb logcat -d -v threadtime | grep -E "AndroidRuntime|FATAL|AppWidget|RemoteViews|WidgetBench|$PKG" | tail -400 > "$OUT/logcat.txt"
[ -f "$HOOKS/$NAME-after.sh" ] && timeout 900 bash "$HOOKS/$NAME-after.sh" 2>&1 | tee "$OUT/after.log"
ls "$OUT" | wc -l

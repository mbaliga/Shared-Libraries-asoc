#!/usr/bin/env bash
# Liftoff. "hosting": also build Runout, whose widgets Liftoff hosts in hooks/liftoff-after.sh. "tests": also run the unit tests near the widgets.
set -euo pipefail
./gradlew --no-daemon :app:assembleDebug
OUT="$GITHUB_WORKSPACE/out"
case "${1:-}" in
  hosting)
    if [ ! -f "$GITHUB_WORKSPACE/runout.apk" ]; then
      ( set -e
        rm -rf ../runout && git clone -q --depth 1 -b claude/widgets https://github.com/mbaliga/music_player ../runout
        cd ../runout && JAVA_HOME="$JAVA_HOME_21_X64" bash ../tools/widget-bench/builds/runout.sh > "$OUT/runout-build.txt" 2>&1
        cp android/app/build/outputs/apk/debug/*.apk "$GITHUB_WORKSPACE/runout.apk" ) || echo "Runout did not build; hosting is checked with the emulator's own apps"
      [ -f "$OUT/runout-build.txt" ] && tail -c 4000 "$OUT/runout-build.txt" > "$OUT/r" && mv "$OUT/r" "$OUT/runout-build.txt" || true
    fi ;;
  tests)
    timeout 1500 ./gradlew --no-daemon --continue :feature-homewidgets:testDebugUnitTest :core-quality:test :core-design:testDebugUnitTest :core-data:testDebugUnitTest :core-catalog:testDebugUnitTest \
      :feature-launchpad:testDebugUnitTest --tests "*DigestWidget*" > "$OUT/tests-1.txt" 2>&1 || true
    timeout 1200 ./gradlew --no-daemon --continue :feature-grid:testDebugUnitTest --tests "*Widget*" --tests "*PageEditor*" --tests "*AddCarousel*" --tests "*Edit*" \
      :app:testDebugUnitTest --tests "*EditIntegrate*" --tests "*HomeLandingItems*" --tests "*Startup*" --tests "*Smoke*" > "$OUT/tests-2.txt" 2>&1 || true
    python3 ../tools/widget-bench/builds/junit-summary.py . > "$OUT/tests.txt" || true
    for f in "$OUT"/tests-?.txt; do tail -c 15000 "$f" > "$f.t" && mv "$f.t" "$f"; done ;;
esac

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
    # Two screen tests of the app fail now and then: are they as shaky without this branch? Three goes each, here and on the branch it starts from.
    git clone -q --depth 1 -b claude/clever-mccarthy-804ej7 https://github.com/mbaliga/liftoff_launcher ../base && cp local.properties ../base/ 2>/dev/null || true
    for d in . ../base; do for k in 1 2 3; do
      ( cd "$d" && rm -rf app/build/test-results && timeout 600 ./gradlew --no-daemon :app:testDebugUnitTest --rerun --tests "*TourRecreateSmokeTest" --tests "*EditIntegrateW47AppTest" > /tmp/again.txt 2>&1 || true
        echo "again $d $k: $(git rev-parse --short HEAD) $(grep -h -o "tests=\"[0-9]*\" skipped=\"[0-9]*\" failures=\"[0-9]*\"" app/build/test-results/testDebugUnitTest/*.xml | tr '\n' ' ') $(grep -h ' FAILED$' /tmp/again.txt | grep ' > ' | tr '\n' ' ')" ) >> "$OUT/tests.txt" || true
    done; done
    for f in "$OUT"/tests-?.txt; do tail -c 15000 "$f" > "$f.t" && mv "$f.t" "$f"; done ;;
esac

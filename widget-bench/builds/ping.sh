#!/usr/bin/env bash
# Builds Ping and runs its widget tests. A failing test does not stop the pictures: its message is in build.log.
set -e
./gradlew --no-daemon :app:assembleDebug
./gradlew --no-daemon :app:testDebugUnitTest --tests "com.asoc.ping.widget.*" --continue || echo "WIDGET TESTS FAILED"
python3 ../tools/widget-bench/builds/junit-summary.py app/build/test-results/testDebugUnitTest

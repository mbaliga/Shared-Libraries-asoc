#!/usr/bin/env bash
# Builds Nooz and runs its widget tests. A failing test does not stop the pictures: its message is in build.log.
set -e
./gradlew --no-daemon :app:assembleFossDebug
./gradlew --no-daemon :core:model:test --tests "*Widget*" :app:testFossDebugUnitTest --tests "xyz.mdhv.riverwip.widget.*" --continue || echo "WIDGET TESTS FAILED"
python3 ../tools/widget-bench/builds/junit-summary.py .

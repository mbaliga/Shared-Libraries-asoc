#!/usr/bin/env bash
# Builds Fonebrew and runs its widget tests. A failing test does not stop the pictures: its message is in build.log.
set -e
./gradlew --no-daemon -Pfonebrew.smokeAbi=x86_64 :app:assembleFullDebug
./gradlew --no-daemon -Pfonebrew.smokeAbi=x86_64 :core-engine:testFullDebugUnitTest --tests "dev.fonebrew.widget.*" --continue || echo "WIDGET TESTS FAILED"
python3 ../tools/widget-bench/builds/junit-summary.py .

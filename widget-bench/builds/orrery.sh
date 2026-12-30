#!/usr/bin/env bash
# Orrery is a Capacitor app with its Android project in the repository: build the page, stage it, sync, then Gradle.
set -euo pipefail
(cd web/fonts && npm install --no-audit --no-fund --no-package-lock)
cd mobile
npm ci --no-audit --no-fund
node scripts/stage-web.mjs
npx cap sync android
cd android && chmod +x gradlew
./gradlew --no-daemon :app:assembleDebug --console=plain
# lint, the unit tests and the emulator tests' own compile: reported in the log, not a reason to miss the pictures
./gradlew --no-daemon :app:testDebugUnitTest :app:lintDebug :app:assembleDebugAndroidTest --continue --console=plain || echo "CHECKS FAILED"
cat app/build/reports/lint-results-debug.txt 2>/dev/null | tail -60 || true

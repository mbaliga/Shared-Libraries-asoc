#!/usr/bin/env bash
# Runout is a Capacitor app: its Android project is generated, then patched, exactly as its own android.yml does.
set -euo pipefail
npm ci --no-audit --no-fund
npm run build:web
[ -d android ] || npx --no-install cap add android
pip install --quiet pillow 2>/dev/null || pip install --quiet --break-system-packages pillow
python3 scripts/apply-icon.py
for s in plugins display rhythm-feed playback network signals callin asom securestore widgets isolation signing; do node "scripts/apply-android-$s.mjs" android; done
npx --no-install cap sync android
cd android && chmod +x gradlew && ./gradlew --no-daemon assembleDebug

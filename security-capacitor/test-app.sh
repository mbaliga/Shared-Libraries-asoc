#!/usr/bin/env bash
# Makes a throwaway Capacitor app that uses the plugin, so CI can compile it. ./test-app.sh <empty folder> android|ios
set -euo pipefail
plugin="$(cd "$(dirname "$0")" && pwd)"
app="${1:?a folder for the app}"
platform="${2:?android or ios}"
mkdir -p "$app/www"
cd "$app"
echo '<!doctype html><title>t</title>' > www/index.html
echo '{ "appId": "app.asoc.securitytest", "appName": "SecurityTest", "webDir": "www" }' > capacitor.config.json
cat > package.json <<JSON
{
  "name": "security-test-app",
  "private": true,
  "dependencies": {
    "@capacitor/android": "9.2.1",
    "@capacitor/cli": "9.2.1",
    "@capacitor/core": "9.2.1",
    "@capacitor/ios": "9.2.1",
    "asoc-security": "file:$plugin"
  }
}
JSON
npm install --no-audit --no-fund
npx cap add "$platform"

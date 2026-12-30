# Helpers for the "-full" hooks: `put <file> <path in the app's data folder>`, and no network, so nothing made up is ever asked of a real server.
put() { adb shell "run-as $PKG mkdir -p $(dirname "$2")" < /dev/null; adb shell "run-as $PKG sh -c 'cat > $2'" < "$1"; }
adb shell cmd connectivity airplane-mode enable < /dev/null
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT

#!/usr/bin/env bash
# asom with something to show. Usage: asom_seed.sh full|other. "full" also presses Start, which only the app itself or root may do.
set -u
HERE=$(cd "$(dirname "$0")" && pwd); D=$(mktemp -d)
python3 "$HERE/asom_seed.py" "$1" "$D"
adb shell "run-as $PKG mkdir -p databases files/models/qwen3-0.6b"
for f in asom-ledger.db asom-pairing.db asom-storage.db; do adb shell "run-as $PKG sh -c 'cat > databases/$f'" < "$D/$f"; done
adb shell "run-as $PKG truncate -s 639446688 files/models/qwen3-0.6b/weights.gguf"
if [ "$1" = full ]; then
  adb root; sleep 4; adb wait-for-device
  adb shell am start -W -n $PKG/xyz.mdhv.asom.widget.WidgetActionActivity --es xyz.mdhv.asom.widget.extra.ACTION start; sleep 8
  adb unroot; sleep 4; adb wait-for-device; adb shell input keyevent KEYCODE_HOME
fi

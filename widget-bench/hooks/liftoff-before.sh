#!/usr/bin/env bash
# Liftoff with something to show: six apps on its pads, notification access, a few notifications, a digest.
set -u
PREFS=$(mktemp)
adb shell cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER > /tmp/apps.txt
python3 - /tmp/apps.txt "$PREFS" <<'PY'
import re, sys
seen = {}
for l in open(sys.argv[1]):
    m = re.search(r"([\w.]+)/([\w.$]+)", l)
    if m: seen.setdefault(m[1], m[1] + "/" + (m[1] + m[2] if m[2].startswith(".") else m[2]))
want = ["dialer", "messaging", "calendar", "deskclock", "photos", "maps", "contacts", "camera", "settings", "chrome"]
picked = [c for w in want for p, c in seen.items() if w in p][:6]
print("pads:", picked)
pads = "|".join(["1"] + [c + "#0" for c in picked])
out = ["<?xml version='1.0' encoding='utf-8' standalone='yes' ?>", "<map>"]
for i in range(1, 400):
    out.append(f'<string name="pads.{i}">{pads}</string>')
    if 7 <= i % 100 <= 13: out += [f'<boolean name="track.{i}" value="true" />', f'<boolean name="digest.{i}" value="true" />']   # the dark pictures: details turned on
open(sys.argv[2], "w").write("\n".join(out + ["</map>"]))
PY
put() { adb shell "run-as $PKG mkdir -p shared_prefs && run-as $PKG sh -c 'cat > shared_prefs/$2'" < "$1"; }
put "$PREFS" home_widgets.xml
python3 - > "$PREFS" <<'PY'
import json, html
every_minute = list(range(1440))
pol = [{"pkg": p, "mode": "Digest", "times": every_minute} for p in ("com.asystemofcells.widgetbench", "com.android.shell")]
print("<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map><string name=\"policies\">" + html.escape(json.dumps(pol)) + "</string></map>")
PY
put "$PREFS" launchpad_rules.xml
adb shell cmd notification allow_listener $PKG/com.bos.sphere.core.data.SphereNotificationListener
for i in 1 2 3; do adb shell "cmd notification post -t 'Ferry $i' tag$i 'Daryavadi harbour'"; done
adb shell am start -W -n $HOST/.BenchActivity --ez stage true --ez only_stage true; sleep 75   # a digest is released on the next minute

"""Adds an app's widgets by hand on the emulator's own home app: hold the home screen, Widgets, the app, Add. Pictures only; nothing here fails the run."""
import os, re, subprocess, sys, time, xml.etree.ElementTree as ET

PKG, OUT = os.environ["PKG"], os.environ["OUT"]
LABEL, WANT = sys.argv[1], sys.argv[2:]
n = 0
def sh(cmd, t=60):
    try: return subprocess.run(["adb", "shell", cmd], capture_output=True, text=True, timeout=t).stdout
    except subprocess.TimeoutExpired: return ""
def shot(name):
    global n; n += 1
    with open(f"{OUT}/stock-{n:02d}-{name}.png", "wb") as f: f.write(subprocess.run(["adb", "exec-out", "screencap", "-p"], capture_output=True).stdout)
def nodes():
    for _ in range(3):
        sh("rm -f /sdcard/u.xml; uiautomator dump /sdcard/u.xml", 40); x = sh("cat /sdcard/u.xml")
        try: root = ET.fromstring(x[x.index("<?xml"):])
        except Exception: time.sleep(2); continue
        return [(e.get("text") or "", e.get("content-desc") or "", list(map(int, re.findall(r"-?\d+", e.get("bounds")))), e.get("resource-id") or "") for e in root.iter("node")]
    return []
def find(p, last=False):
    hits = [e for e in nodes() if re.search(p, e[0]) or re.search(p, e[1])]
    return (hits[-1] if last else hits[0]) if hits else None
def mid(b): return (b[0] + b[2]) // 2, (b[1] + b[3]) // 2
def tap(p, wait=3, last=False):
    e = find(p, last)
    if not e: print(f"FAIL  no '{p}'; there is:", " | ".join(dict.fromkeys(a or b for a, b, *_ in nodes() if a or b))[:700]); return False
    sh("input tap %d %d" % mid(e[2])); time.sleep(wait); return True

w, h = map(int, re.findall(r"\d+", sh("wm size"))[-2:])
print("home app:", sh("cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.HOME").split()[-1:])
for want in WANT:
    want = "^" + want
    sh("input keyevent KEYCODE_HOME"); time.sleep(4)
    x, y = w // 2, h * 45 // 100
    sh(f"input swipe {x} {y} {x} {y} 1500"); time.sleep(3); shot("held")
    if not tap("(?i)^widgets$", 5): continue
    if find("(?i)search"): tap("(?i)search", 2); sh(f"input text '{LABEL.split()[-1]}'"); time.sleep(3); sh("input keyevent KEYCODE_BACK"); time.sleep(1)
    shot("list")
    if not find(want): tap("^" + LABEL + "$", 3, last=True)   # the search box says the same word
    for _ in range(6):
        if find(want): break
        sh(f"input swipe {w//2} {h*80//100} {w//2} {h*55//100} 400"); time.sleep(1.5)
    shot("choose")
    e = find(want)
    if not e: print("FAIL  not listed:", want); continue
    if tap(want, 2) and find("(?i)^add$"): tap("(?i)^add$", 4)
    else:
        cx, cy = mid(e[2]); cy -= h // 12   # the picture sits above its name: pick it up and drop it on the page
        sh(f"input draganddrop {cx} {cy} {w//2} {h//2} 3000"); time.sleep(4)
    sh("input keyevent KEYCODE_HOME"); time.sleep(4); shot("placed")
    ids = re.findall(r"provider=.*?(" + re.escape(PKG) + r"[^\s})]*)", sh("dumpsys appwidget"))
    print("asked for:", want, "| known to Android:", sorted(set(ids))[:12])
d = sh("dumpsys appwidget"); part = d[d.find("\nWidgets:"):]
for b in re.split(r"\n\s*\[\d+\] ", part):
    if PKG in b and "launcher" in b: print("OK    placed on the home app:", " ".join(b.split())[:300])

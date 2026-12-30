"""Drives Liftoff on the emulator. Every step prints OK / FAIL / NOTE and leaves a picture host-NN-*.png; nothing here stops the run."""
import html, os, re, subprocess, time, xml.etree.ElementTree as ET

PKG, OUT = os.environ["PKG"], os.environ["OUT"]
RUNOUT = "com.runout.app"
APK = os.path.join(os.environ.get("GITHUB_WORKSPACE", "."), "runout.apk")
n = 0

def sh(cmd, stdin=None, t=60):
    try: return subprocess.run(["adb", "shell", cmd], input=stdin, capture_output=True, text=True, timeout=t).stdout
    except subprocess.TimeoutExpired: return ""
def say(ok, what): print(("OK    " if ok is True else "FAIL  " if ok is False else "NOTE  ") + what, flush=True)
def shot(name):
    global n; n += 1
    with open(f"{OUT}/host-{n:02d}-{name}.png", "wb") as f: f.write(subprocess.run(["adb", "exec-out", "screencap", "-p"], capture_output=True).stdout)
def nodes():
    for _ in range(3):
        sh("uiautomator dump /sdcard/u.xml", t=40)
        x = sh("cat /sdcard/u.xml")
        try: root = ET.fromstring(x[x.index("<?xml"):]) if "<?xml" in x else ET.fromstring(x)
        except Exception: time.sleep(2); continue
        out = []
        for e in root.iter("node"):
            b = list(map(int, re.findall(r"-?\d+", e.get("bounds", "[0,0][0,0]"))))
            out.append((e.get("text") or "", e.get("content-desc") or "", b, e.get("package"), e.get("resource-id") or ""))
        return out
    return []
def find(pattern):
    for node in nodes():
        if re.search(pattern, node[0]) or re.search(pattern, node[1]): return node
def tap(pattern, wait=2.5):
    node = find(pattern)
    if not node: say(False, f"no '{pattern}' on screen; there is: " + " | ".join(dict.fromkeys((a or b) for a, b, *_ in nodes() if a or b))[:900]); return False
    x0, y0, x1, y1 = node[2]; sh(f"input tap {(x0+x1)//2} {(y0+y1)//2}"); time.sleep(wait); return True
def put(path, text): subprocess.run(["adb", "shell", f"run-as {PKG} sh -c 'cat > {path}'"], input=text, text=True)
def prefs(name, body): put(f"shared_prefs/{name}.xml", "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>" + body + "</map>")
def home(wait=6): sh("input keyevent KEYCODE_HOME"); time.sleep(wait)
LISTENER = f"{PKG}/com.bos.sphere.core.data.SphereNotificationListener"
def stop():
    """Notification access restarts Liftoff the moment it is stopped, and it then writes its old settings back: take that away first."""
    sh(f"cmd notification disallow_listener {LISTENER}"); sh(f"am force-stop {PKG}"); time.sleep(2); sh(f"am force-stop {PKG}")
def past_welcome():
    if find("^Skip$"): say(None, "the welcome screen was showing; skipped"); tap("^Skip$", 6)
def widgets():
    """Liftoff's bound widgets from the system's own list: id -> (provider, options)."""
    d = sh("dumpsys appwidget"); part = d[d.find("\nWidgets:"):]
    found = {}
    for block in re.split(r"\n\s*\[\d+\] ", part):
        m = re.search(r"id=(\d+)", block)
        if m and re.search(r"host(Id)?.*" + re.escape(PKG), block, re.S):
            p = re.search(r"provider.*?([\w.]+/[\w.$]+)", block, re.S)
            found[int(m[1])] = (p[1] if p else "?", " ".join(re.findall(r"appWidget(?:Min|Max)(?:Width|Height)=\d+", block)) + " " + " ".join(re.findall(r"appWidgetSizes=\[[^\]]*\]", block)))
    return found

providers = sorted(set(re.findall(r"ComponentInfo\{([\w.]+/[\w.$]+)\}", sh("dumpsys appwidget"))))
full = lambda c: c.split("/")[0] + "/" + (c.split("/")[0] + c.split("/")[1] if c.split("/")[1].startswith(".") else c.split("/")[1])
print("widgets on this phone:", *providers, sep="\n  ")
mine = lambda *words: [full(p) for w in words for p in providers if re.search(w, p, re.I)][:1]
picked = mine(RUNOUT.replace(".", r"\.") + ".*NowPlaying", RUNOUT.replace(".", r"\.")) + mine("deskclock.*Digital", "deskclock", "calendar.*Month", "calendar") + mine(PKG.replace(".", r"\.") + ".*Battery")
print("placed from a saved home:", picked)

# 1. A saved home whose widgets have lost their ids (as after a reboot that dropped them): Liftoff binds them again by itself.
stop(); sh(f"appwidget grantbind --package {PKG} --user 0")
sh(f"cmd package set-home-activity {PKG}/.MainActivity"); sh(f"cmd role add-role-holder --user 0 android.app.role.HOME {PKG}")
prefs("launcher_prefs", '<boolean name="onboardingDone" value="true" /><string name="style">Grid</string><string name="homePages">Paginated</string><boolean name="glanceEnabled" value="false" />')
spans = [(4, 2), (4, 1), (2, 2)]
lines = [f"I\twidget:-{1001+i}\tWidget\t{p.split('/')[1].split('.')[-1]}\t{p}\t0\nW\twidget:-{1001+i}\t{spans[i][0]}\t{spans[i][1]}\n" for i, p in enumerate(picked[:3])]
esc = lambda s: html.escape(s).replace("\t", "&#9;").replace("\n", "&#10;")
prefs("home_extras", f'<string name="extras">{esc("".join(lines))}</string>')
home(14); past_welcome(); shot("saved-home")
w = widgets(); say(len(w) >= len(picked), f"widgets whose ids were lost are bound again: {w}")
say(None, "Android's own list doesn't print the size a widget was told; the pictures show whether each one fits its place")
texts = [a or b for a, b, *_ in nodes() if a or b]; print("on screen:", texts[:40])

# 2. Turning the phone and coming back.
sh("settings put system accelerometer_rotation 0"); sh("settings put system user_rotation 1"); time.sleep(5); shot("sideways"); print("sideways:", widgets())
sh("settings put system user_rotation 0"); time.sleep(4)

# 3. The home app restarts: same ids, still there.
before = set(widgets()); stop(); home(8); shot("after-restart")
say(set(widgets()) == before, f"the same widgets after a restart: {sorted(widgets())}")

# 4. An app is removed and comes back while its widget is on the home screen.
if os.path.exists(APK):
    subprocess.run(["adb", "uninstall", RUNOUT], capture_output=True); time.sleep(5); shot("app-removed")
    say(bool(find("Not available|Tap to restore")), "a removed app's widget says it is not available")
    subprocess.run(["adb", "install", "-r", "-g", APK], capture_output=True); time.sleep(12); shot("app-back")
    say(any(RUNOUT in p for p, _ in widgets().values()) and not find("Not available"), f"it comes back with its app: {widgets()}")

# 5. Adding one by hand, with Android's question and the app's own settings screen.
stop(); sh(f"appwidget revokebind --package {PKG} --user 0")
prefs("home_extras", ""); prefs("home_layout", ""); home(8); past_welcome(); shot("empty-home")
size = list(map(int, re.findall(r"\d+", sh("wm size"))[-2:]))
sh(f"input swipe {size[0]//2} {size[1]//2} {size[0]//2} {size[1]//2} 1200"); time.sleep(4); shot("editor")
if tap("^Widgets$", 6):
    shot("widget-list")
    cards = [b for _, b, *_ in nodes() if b.startswith("Add widget:")]; print("cards:", *cards, sep="\n  ")
    say(bool(cards), "the widgets are listed with size and description")
    if find("Search widgets"):
        tap("Search widgets", 2); sh("input text needs"); time.sleep(4); sh("input keyevent KEYCODE_BACK"); time.sleep(2); shot("widget-search")
    if tap("Add widget: Needs you", 5):
        shot("bind-question"); q = find("(?i)^(create|allow|add)")
        say(q is not None, "Android asks before the first widget"); 
        if q: tap("(?i)^(create|allow|add)( |$)", 6)
        shot("added"); say(any("NeedsYou" in p for p, _ in widgets().values()), f"it is placed: {widgets()}")
        # 6. Resizing: hold it, pick Resize if the menu has it, and look.
        node = find("(?i)needs you|all quiet|waiting|access")
        if node:
            x0, y0, x1, y1 = node[2]; cx, cy = (x0+x1)//2, (y0+y1)//2
            sh(f"input swipe {cx} {cy} {cx} {cy} 1200"); time.sleep(3); shot("held")
            print("menu:", [a or b for a, b, *_ in nodes() if a or b][:40])
            if find("(?i)resize|bigger|wider|taller"): 
                tap("(?i)resize|bigger|wider|taller", 4); shot("resizing")
                knobs = [e for e in nodes() if "resize-handle" in e[4]]; print("handles:", [(e[4], e[2]) for e in knobs])
                low = max(knobs, key=lambda e: e[2][3], default=None)
                if low: hx, hy = (low[2][0]+low[2][2])//2, (low[2][1]+low[2][3])//2; sh(f"input swipe {hx} {hy} {hx} {hy+400} 900"); time.sleep(3)
                shot("resized")
                print("after:", [a or b for a, b, *_ in nodes() if a or b][:40])
sh("dumpsys appwidget > /sdcard/aw.txt"); open(f"{OUT}/appwidget.txt", "w").write(sh("cat /sdcard/aw.txt")[-30000:])
crash = subprocess.run(["adb", "logcat", "-d", "-v", "brief", "AndroidRuntime:E", "*:S"], capture_output=True, text=True).stdout
say(PKG not in crash, "no crash of Liftoff" + ("" if PKG not in crash else ": " + crash[-3000:]))

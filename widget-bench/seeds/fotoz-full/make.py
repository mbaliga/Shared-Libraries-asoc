"""Fotoz's catalogue and stores, made up. make.py <out dir, holding ids.txt> <pictures>"""
import datetime, html, os, re, sqlite3, struct, sys, time
out, pics = sys.argv[1:3]; now = int(time.time() * 1000); H = 3_600_000; D = 24 * H
for d in ("databases", "no_backup", "shared_prefs"): os.makedirs(f"{out}/{d}")
ids = {m[3]: (int(m[1]), int(m[2])) for m in re.finditer(r"_id=(\d+), _size=(\d+), _display_name=(.+)", open(out + "/ids.txt").read())}
print("in the phone's library:", ids)
def size(path):
    b = open(path, "rb").read(); i = 2
    while b[i + 1] not in (0xC0, 0xC2): i += 2 + struct.unpack(">H", b[i + 2:i + 4])[0]
    h, w = struct.unpack(">HH", b[i + 5:i + 9]); return w, h
today = datetime.datetime.now(datetime.timezone.utc)
ago = lambda years: int(datetime.datetime(today.year - years, today.month, today.day, 9, 30, tzinfo=datetime.timezone.utc).timestamp() * 1000)
taken = {f"daryavadi-{i:02}.jpg": t for i, t in enumerate([ago(1), ago(2), ago(3), ago(5), ago(8), now - 3 * H, now - 5 * H, now - 26 * H, now - 3 * D, now - 9 * D, now - 40 * D, now - 75 * D])}
taken.update({"daryavadi-ferry.mp4": now - 4 * H, "Screenshot_daryavadi.jpg": now - H, "daryavadi-card.jpg": now - 2 * H, "daryavadi-private.jpg": now - 90 * 60_000, "daryavadi-put-away.jpg": now - 100 * 60_000})
c = sqlite3.connect(out + "/databases/foto_xplorr_catalogue.db"); r = sqlite3.connect(out + "/databases/foto_xplorr_recognition.db"); m = sqlite3.connect(out + "/databases/foto_xplorr_moments.db")
c.executescript("""CREATE TABLE media (id INTEGER PRIMARY KEY, content_uri TEXT NOT NULL, display_name TEXT NOT NULL, mime_type TEXT NOT NULL, bucket_name TEXT, bucket_id INTEGER, date_taken INTEGER NOT NULL, date_modified INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, size_bytes INTEGER NOT NULL, duration_millis INTEGER NOT NULL DEFAULT 0, relative_path TEXT, is_favorite INTEGER NOT NULL, is_trashed INTEGER NOT NULL);
CREATE INDEX media_order_idx ON media(date_taken DESC, date_modified DESC); PRAGMA user_version = 3;""")
r.executescript("""CREATE TABLE asset_recognition (media_id INTEGER PRIMARY KEY, source_revision INTEGER NOT NULL, face_count INTEGER NOT NULL, pet_verdict TEXT NOT NULL, identity_verdict TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '', categories TEXT NOT NULL DEFAULT '', caption TEXT NOT NULL DEFAULT '', hashtags TEXT NOT NULL DEFAULT '');
CREATE TABLE face_descriptor (media_id INTEGER NOT NULL, face_index INTEGER NOT NULL, relative_area REAL NOT NULL, vector BLOB NOT NULL, box_left REAL NOT NULL DEFAULT -1, box_top REAL NOT NULL DEFAULT -1, box_right REAL NOT NULL DEFAULT -1, box_bottom REAL NOT NULL DEFAULT -1, frame_aspect REAL NOT NULL DEFAULT 0, PRIMARY KEY (media_id, face_index));
CREATE TABLE asset_text_block (media_id INTEGER NOT NULL, block_index INTEGER NOT NULL, text TEXT NOT NULL, left REAL NOT NULL, top REAL NOT NULL, right REAL NOT NULL, bottom REAL NOT NULL, PRIMARY KEY (media_id, block_index)); CREATE INDEX asset_text_block_media ON asset_text_block (media_id);
CREATE TABLE recognition_failure (media_id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, attempts INTEGER NOT NULL, last_attempt_ms INTEGER NOT NULL);
CREATE TABLE asset_palette (media_id INTEGER NOT NULL, swatch_index INTEGER NOT NULL, argb INTEGER NOT NULL, proportion REAL NOT NULL, PRIMARY KEY (media_id, swatch_index));
CREATE TABLE person_record (person_id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '', hidden INTEGER NOT NULL DEFAULT 0, merged_into INTEGER NOT NULL DEFAULT 0, witnesses TEXT NOT NULL DEFAULT '');
CREATE TABLE person_exclusion (person_id INTEGER NOT NULL, media_id INTEGER NOT NULL, PRIMARY KEY (person_id, media_id)); PRAGMA user_version = 6;""")
m.executescript("""CREATE TABLE video_moment (media_id INTEGER NOT NULL, position_ms INTEGER NOT NULL, source TEXT NOT NULL, confidence REAL NOT NULL, label TEXT NOT NULL, PRIMARY KEY (media_id, position_ms));
CREATE TABLE video_scanned (media_id INTEGER PRIMARY KEY); CREATE TABLE moment_feedback (media_id INTEGER NOT NULL, position_ms INTEGER NOT NULL, verdict TEXT NOT NULL, PRIMARY KEY (media_id, position_ms)); PRAGMA user_version = 2;""")
def add(i, name, at, w, h, size, folder, video=False, read=True, card=False):
    mod = at // 1000
    c.execute("INSERT INTO media VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,0)", (i, f"content://media/external/{'video' if video else 'images'}/media/{i}", name, "video/mp4" if video else "image/jpeg", folder, abs(hash(folder)) % 10**9, at, mod, w, h, size, 2000 if video else 0, f"DCIM/{folder}/"))
    if video: read and m.execute("INSERT INTO video_scanned VALUES (?)", (i,))
    elif read: r.execute("INSERT INTO asset_recognition (media_id,source_revision,face_count,pet_verdict,identity_verdict) VALUES (?,?,0,'NONE',?)", (i, (mod << 19) ^ size ^ (w << 11) ^ h, "DOCUMENT" if card else "NONE"))
for name, at in taken.items():
    if name not in ids: print("missing from the phone's library:", name); continue
    i, n = ids[name]; w, h = (1080, 2400) if name.endswith("mp4") else size(f"{pics}/{name}")
    add(i, name, at, w, h, n, "Screenshots" if name.startswith("Screen") else "Camera", name.endswith("mp4"), True, "card" in name)
# A library's worth of older items, for real-sized counts. They have no file, are months old and are never on today's date.
for k in range(4312):
    at = now - (100 + k // 4) * D + (k % 4) * H; t = datetime.datetime.fromtimestamp(at / 1000, datetime.timezone.utc)
    if (t.month, t.day) == (today.month, today.day): at += 2 * D
    add(900_000 + k, f"older-{k}.jpg", at, 4000, 3000, 3_000_000 + k, ["Camera", "Harbour walks", "Market"][k % 3], k % 23 == 0, k % 4 != 0)
for d in (c, r, m): d.commit(); d.close()
open(out + "/no_backup/widget_library_read_at", "w").write(str(now - 22 * 60_000))
pic = lambda *n: [ids[x][0] for x in (f"daryavadi-{i}.jpg" if isinstance(i, str) else f"daryavadi-{i:02}.jpg" for i in n) if x in ids]
def prefs(name, sets, **v):
    s = "".join(f'<set name="{k}">' + "".join(f"<string>{html.escape(str(x))}</string>" for x in xs) + "</set>" for k, xs in sets.items())
    s += "".join(f'<long name="{k}" value="{x}" />' if isinstance(x, int) else f'<string name="{k}">{html.escape(x)}</string>' for k, x in v.items())
    open(f"{out}/shared_prefs/{name}.xml", "w").write("<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>" + s + "</map>")
prefs("foto_xplorr_favorites", {"favorite_media_ids": pic(0, 5, 6, 8, "private", "put-away", "card")})
prefs("foto_xplorr_sensitive", {"sensitive_media_ids": pic("private")})
cols = {"a": pic(5, 6, 1), "b": pic(0, 10), "c": pic(3, 9), "d": pic(11), "e": pic(7, 2, "private"), "f": pic(4, 8), "g": pic("private", "put-away")}
prefs("foto_xplorr_library", {"collection_ids": list(cols), "archived_ids": pic("put-away"), **{f"collection_media:{k}": v for k, v in cols.items()}}, **{x: y for k in cols for x, y in ((f"collection_name:{k}", f"LEAK {k}"), (f"collection_created:{k}", now - D))})

"""Nooz's database (Room version 4) and two settings files, made up. make.py <out dir>"""
import datetime, json, sqlite3, sys, time
out = sys.argv[1]; now = int(time.time() * 1000); M = 60_000; H = 60 * M; D = 24 * H
s = sqlite3.connect(out + "/river.db")
s.executescript("""
CREATE TABLE IF NOT EXISTS `sources` (`id` TEXT NOT NULL, `kind` TEXT NOT NULL, `url` TEXT NOT NULL, `title` TEXT NOT NULL, `tier` TEXT NOT NULL, `enabled` INTEGER NOT NULL, `addedAt` INTEGER NOT NULL, `etag` TEXT, `lastModified` TEXT, `lastFetchAt` INTEGER, `lastError` TEXT, `consecutiveFailures` INTEGER NOT NULL, PRIMARY KEY(`id`));
CREATE INDEX IF NOT EXISTS `index_sources_url` ON `sources` (`url`);
CREATE TABLE IF NOT EXISTS `items` (`id` TEXT NOT NULL, `sourceId` TEXT NOT NULL, `canonicalUrl` TEXT NOT NULL, `title` TEXT NOT NULL, `author` TEXT, `publishedAt` INTEGER NOT NULL, `fetchedAt` INTEGER NOT NULL, `summary` TEXT, `fullTextCached` INTEGER NOT NULL, `topicsJson` TEXT NOT NULL, `simhash` INTEGER NOT NULL, `imageUrl` TEXT, `declaredNsfw` INTEGER NOT NULL, PRIMARY KEY(`id`));
CREATE UNIQUE INDEX IF NOT EXISTS `index_items_canonicalUrl` ON `items` (`canonicalUrl`);
CREATE INDEX IF NOT EXISTS `index_items_sourceId` ON `items` (`sourceId`);
CREATE INDEX IF NOT EXISTS `index_items_publishedAt` ON `items` (`publishedAt`);
CREATE TABLE IF NOT EXISTS `read_events` (`id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, `itemId` TEXT NOT NULL, `openedAt` INTEGER NOT NULL, `dwellBucket` TEXT NOT NULL, `viaRiver` INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS `index_read_events_itemId` ON `read_events` (`itemId`);
CREATE INDEX IF NOT EXISTS `index_read_events_openedAt` ON `read_events` (`openedAt`);
CREATE TABLE IF NOT EXISTS `weekly_aggregates` (`weekStart` INTEGER NOT NULL, `streamCountsByTopicJson` TEXT NOT NULL, `readCountsByTopicJson` TEXT NOT NULL, `sourceCountsJson` TEXT NOT NULL, PRIMARY KEY(`weekStart`));
CREATE TABLE IF NOT EXISTS `clippings` (`itemId` TEXT NOT NULL, `title` TEXT NOT NULL, `sourceId` TEXT NOT NULL, `sourceTitle` TEXT, `author` TEXT, `canonicalUrl` TEXT NOT NULL, `topicKey` TEXT NOT NULL, `publishedAt` INTEGER NOT NULL, `savedAt` INTEGER NOT NULL, `excerpt` TEXT, PRIMARY KEY(`itemId`));
CREATE INDEX IF NOT EXISTS `index_clippings_savedAt` ON `clippings` (`savedAt`);
CREATE VIRTUAL TABLE IF NOT EXISTS `article_text` USING FTS4(`itemId` TEXT NOT NULL, `body` TEXT NOT NULL, tokenize=unicode61);
CREATE TABLE IF NOT EXISTS room_master_table (id INTEGER PRIMARY KEY,identity_hash TEXT);
INSERT OR REPLACE INTO room_master_table (id,identity_hash) VALUES(42, 'dc7c8e3bd7b27e49edc44d114204e312');
CREATE TABLE IF NOT EXISTS android_metadata (locale TEXT); INSERT INTO android_metadata VALUES ('en_US');
PRAGMA user_version = 4;
""")
names = ["Daryavadi Herald", "The Harbour Post", "Quay Radio", "Salt & Tide", "The Daryavadi and Outer Islands Weekly Record", "Ferry Notices", "Lamp Room Letters", "Market Square", "Boatyard Science Review", "Net Menders' Monthly", "Coast Weather Desk", "Old Town Football", "Fog Signal"]
for i, n in enumerate(names):
    at, err, fails = now - 11 * M, None, 0
    if i == 9: at, err, fails = now - 3 * H, "HTTP 404", 3
    if i == 4: at, err, fails = now - 40 * M, "HTTP 429 Too Many Requests", 1
    if i == 10: at = now - 5 * D
    if i == 11: at = None
    s.execute("INSERT INTO sources VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", (f"s{i}", "rss", f"https://s{i}.daryavadi.invalid/feed", n, "user", int(i != 12), now - 60 * D, None, None, at, err, fails))
heads = [
    (0, "Morning ferry returns to the north quay after nine weeks of repairs, and the harbour office says the timetable will hold through spring", 0),
    (3, "Tide wall holds", 0), (4, "Council votes 6 to 5 to keep the fish market open on Sundays", 0),
    (12, "LEAK from a source that is off", 0), (1, "LEAK declared explicit by its feed", 1),
    (7, "Lamp keeper Ismat Pereira retires at eighty-one", 0), (8, "Why the bay glows in December: a short guide to the plankton under the pier", 0), (2, "Fog until noon", 0)]
for i, (src, t, x) in enumerate(heads):
    s.execute("INSERT INTO items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", (f"n{i}", f"s{src}", f"https://s{src}.daryavadi.invalid/{i}", t, None, now - (i * 47 + 12) * M, now - 11 * M, None, 0, "[]", i, None, x))
clips = [("Why the bay glows in December: a short guide to the plankton under the pier", "Boatyard Science Review"), ("How to read a tide table", "Coast Weather Desk"), ("The last net shed on Rope Lane, and the four sisters who still work in it", "The Daryavadi and Outer Islands Weekly Record"), ("Fog signal, explained", None), ("A map of every lighthouse", "Lamp Room Letters"), ("Bread at five", "Market Square"), ("Tide wall holds", "Salt & Tide")]
for i, (t, src) in enumerate(clips):
    s.execute("INSERT INTO clippings VALUES (?,?,?,?,?,?,?,?,?,?)", (f"c{i}", t, "s8", src, None, f"https://clip.daryavadi.invalid/{i}", "science", now - (i + 2) * D, now - i * 31 * H - H, "LEAK excerpt"))
today = datetime.datetime.now(datetime.timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
week = int((today - datetime.timedelta(days=today.weekday())).timestamp() * 1000)
flow = dict(politics=96, conflict=31, business=58, tech=44, science=22, climate=27, health=19, culture=35, sport=71, other=12)
read = dict(politics=5, science=9, climate=4, culture=3, tech=2)
for back in (0, 1):
    s.execute("INSERT INTO weekly_aggregates VALUES (?,?,?,?)", (week - back * 7 * D, json.dumps(flow), json.dumps(read), json.dumps({f"s{i}": 30 for i in range(12)})))
s.commit(); s.close()

def varint(n):
    b = b""
    while n > 127: b += bytes([n & 127 | 128]); n >>= 7
    return b + bytes([n])
field = lambda n, b: varint(n << 3 | 2) + varint(len(b)) + b
def prefs(name, values):      # androidx DataStore's preferences file: a map of name to value
    body = b""
    for k, v in values.items():
        val = varint(1 << 3) + varint(int(v)) if isinstance(v, bool) else field(5, v.encode())
        body += field(1, field(1, k.encode()) + field(2, val))
    open(f"{out}/{name}.preferences_pb", "wb").write(body)
prefs("display_settings", {"today_in_history_enabled": True})
events = [(1612, "The first stone of the north quay at Daryavadi is laid."), (1789, "A storm carries the harbour bell two miles inland, where it is found in an orchard and kept there for eleven years."), (1868, "Lighthouse lit for the first time."), (1931, "Fishing crews and rope makers agree the Sunday market, which has been held every week since except for one winter."), (1974, "The last steam ferry makes its final crossing.")]
prefs("today_in_history", {"cached_date": today.date().isoformat(), "cached_events": json.dumps([{"year": y, "text": t} for y, t in events])})

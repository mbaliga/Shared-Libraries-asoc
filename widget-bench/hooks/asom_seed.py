"""Made-up content for asom's widgets, dated today: three small databases with Room's own tables. Room checks them and adds its own mark."""
import datetime, sqlite3, sys, os
kind, out = sys.argv[1:3]
now = int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
day = now - now % 86_400_000
MIN = 60_000

def db(name, version, sql):
    p = os.path.join(out, name)
    c = sqlite3.connect(p)
    c.execute(f"PRAGMA user_version = {version}")
    for s in sql: c.execute(s)
    return c

EXTRA = ("requestId TEXT, attemptId TEXT, phase TEXT, attemptIndex INTEGER, reach TEXT, terminal INTEGER, servedClass TEXT, peerNode TEXT, "
         "peerAlias TEXT, peerPath TEXT, meshKind TEXT, bytesIn INTEGER, meshCode TEXT, destAddr TEXT, addrSource TEXT, routeReason TEXT, "
         "routeDetail TEXT, droppedFields TEXT, overheadBytes INTEGER, overheadBasis TEXT, sessionId TEXT, failover TEXT, adviceCode TEXT, adviceDetail TEXT")
led = db("asom-ledger.db", 2, [
    "CREATE TABLE route_log (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, ts INTEGER NOT NULL, callerPkg TEXT NOT NULL, requestedModel TEXT NOT NULL, "
    "servedProvider TEXT, servedModel TEXT, egress TEXT NOT NULL, bytesOut INTEGER NOT NULL, tokensIn INTEGER, tokensOut INTEGER, costEst REAL, "
    "costBasis TEXT NOT NULL, latencyMs INTEGER NOT NULL, status INTEGER NOT NULL, " + EXTRA + ")",
    "CREATE TABLE verbose_log (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, ts INTEGER NOT NULL, callerPkg TEXT NOT NULL, requestBody TEXT NOT NULL, responseBody TEXT NOT NULL)"])

def row(ago, model, provider, served, egress, out_, tin, tout, cost, ms, status, **more):
    ts = max(now - ago * MIN, day + (600 - ago) * 1000) if ago < 600 else now - ago * MIN
    f = dict(ts=ts, callerPkg="town.daryavadi.tides", requestedModel=model, servedProvider=provider, servedModel=served, egress=egress, bytesOut=out_,
             tokensIn=tin, tokensOut=tout, costEst=cost, costBasis="usage" if cost else "none", latencyMs=ms, status=status, **more)
    led.execute(f"INSERT INTO route_log ({','.join(f)}) VALUES ({','.join('?' * len(f))})", list(f.values()))

if kind == "full":
    row(3, "auto-fast", "openrouter", "meta-llama/llama-3.3-70b-instruct", "cloud", 18_420, 4_120, 612, 0.0031, 2_140, 200)
    row(9, "auto-fast", "groq", "llama-3.3-70b-versatile", "cloud", 18_420, None, None, None, 180, 429)
    row(41, "qwen3-1.7b", "local", "qwen3-1.7b", "local", 0, 210, 96, None, 5_300, 200)
    row(58, "gpt-oss-120b", None, None, "peer", 6_020, 1_310, 420, None, 3_900, 200, reach="peer", servedClass="peer", peerAlias="harbour-tablet", peerNode="n1", terminal=1)
    led.execute("UPDATE route_log SET servedModel='qwen3-8b' WHERE peerAlias='harbour-tablet'")
    row(58, "gpt-oss-120b", None, "qwen3-8b", "peer", 6_020, 1_310, 420, None, 3_900, 200, peerAlias="harbour-tablet", meshKind="INFER_SENT", phase="OUTCOME", terminal=0)
    row(75, "local-only", None, None, "local", 0, None, None, None, 4, 501)
    for i in range(14): row(100 + i * 7, "auto-cheap", "mistral", "mistral-small-latest", "cloud", 9_800 + i * 310, 1_900, 260, 0.0004 if i % 3 else None, 900, 200)
    row(231, "-", None, None, "download", 640, None, None, None, 300, 200)
else:
    row(12, "auto-fast", "groq", "llama-3.3-70b-versatile", "cloud", 18_420, None, None, None, 180, 429)
    row(1_900, "qwen3-1.7b", "local", "qwen3-1.7b", "local", 0, 210, 96, None, 5_300, 200)
    row(3_300, "auto-fast", None, None, "cloud", 0, None, None, None, 9_000, 502)
led.commit()

pair = db("asom-pairing.db", 1, ["CREATE TABLE pairings (packageName TEXT NOT NULL, certHash TEXT NOT NULL, label TEXT NOT NULL, tokenHash TEXT, status INTEGER NOT NULL, "
                                 "createdAt INTEGER NOT NULL, approvedAt INTEGER, PRIMARY KEY(packageName, certHash))"])
apps = [("Tide Notes", 2), ("Ferry Times", 2), ("Harbour Log", 2), ("Net Mender", 1), ("Old Lantern", 3)] if kind == "full" else [("Tide Notes", 2)] * 1
for i, (label, status) in enumerate(apps):
    at = now - (i + 1) * 900 * MIN
    pair.execute("INSERT INTO pairings VALUES (?,?,?,?,?,?,?)", (f"town.daryavadi.app{i}", f"{i:064x}", label, None if status == 1 else f"{i + 100:064x}", status, at, None if status == 1 else at))
pair.commit()

store = db("asom-storage.db", 1, ["CREATE TABLE model_download_state (modelId TEXT PRIMARY KEY NOT NULL, status TEXT NOT NULL, bytesDownloaded INTEGER NOT NULL, bytesTotal INTEGER NOT NULL, "
                                  "pinned INTEGER NOT NULL, error TEXT, updatedAt INTEGER NOT NULL)"])
models = ([("qwen2.5-0.5b-instruct-q4km", "DOWNLOADING", 206_388_013, 491_400_032), ("qwen3-1.7b", "QUEUED", 0, 1_834_426_016), ("qwen3-0.6b", "VERIFIED", 639_446_688, 639_446_688), ("qwen3-4b", "FAILED", 0, 2_497_280_256)]
          if kind == "full" else [("qwen3-0.6b", "VERIFIED", 639_446_688, 639_446_688), ("qwen3-1.7b", "VERIFIED", 1_834_426_016, 1_834_426_016)])
for i, (m, s, a, b) in enumerate(models): store.execute("INSERT INTO model_download_state VALUES (?,?,?,?,0,NULL,?)", (m, s, a, b, now - i * MIN))
store.commit()

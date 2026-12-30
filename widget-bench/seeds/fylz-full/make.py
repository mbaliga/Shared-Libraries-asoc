"""Fylz's stores, made up. make.py <out dir> full|calm. Names a home screen must never show start with LEAK."""
import datetime, html, json, os, sys, time
out, state = sys.argv[1:3]; calm = state == "calm"; now = int(time.time() * 1000); M = 60_000; H = 60 * M; D = 24 * H; MB = 1_000_000
for d in ("shared_prefs", "files/backup-state", "files/local-index"): os.makedirs(f"{out}/{d}")
def dump(path, value): json.dump(value, open(f"{out}/{path}", "w"))
def prefs(name, **v): open(f"{out}/shared_prefs/{name}.xml", "w").write("<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>" + "".join(f'<string name="{k}">{html.escape(x)}</string>' for k, x in v.items()) + "</map>")
uri = lambda n: "content://town.daryavadi.invalid/document/LEAK-" + n
plan = lambda i, daily, media: dict(id=i, name=f"LEAK plan {i}", sourceTreeUri=uri(i), destinationTreeUri=uri(i + "to"), enabled=True, retentionCount=5, createdAtMillis=now - 40 * D, updatedAtMillis=now - 9 * D,
    schedule=dict(dailyEnabled=daily, dailyHour=2, dailyMinute=0, mediaCountEnabled=media, mediaThreshold=25, mediaScanIntervalMinutes=60), conditions=dict(network="NONE"))
dump("files/backup-state/plans.json", [plan("a", True, False), plan("b", False, True), plan("c", True, True)])
def run(i, p, st, start, end=None): return dict(id=i, planId=p, trigger="DAILY_WINDOW", status=st, startedAtMillis=start, completedAtMillis=end, message="LEAK message", snapshotId=None)
night = int(datetime.datetime.now(datetime.timezone.utc).replace(hour=2, minute=0, second=0, microsecond=0).timestamp() * 1000)
if night > now: night -= D
runs = [run("1", "a", "SUCCEEDED", night, night + 4 * M), run("2", "c", "SUCCEEDED", night - D, night - D + 9 * M)]
if not calm: runs += [run("3", "b", "RUNNING", now - 3 * M), run("4", "c", "FAILED", night + M, night + 2 * M)]
dump("files/backup-state/runs.json", runs)
dump("files/backup-state/media-state.json", {p: dict(initialized=True, knownMediaUris=[], pendingNewMedia=n, lastScanAtMillis=now - 20 * M) for p, n in (("b", 12), ("c", 3))})
item = lambda i, st, done, total, err=None: {k: v for k, v in dict(id=f"i{i}", source=uri(f"file{i}"), displayName=f"LEAK file {i}.jpg", expectedBytes=total, completedBytes=done, state=st, errorCode=err).items() if v is not None}
op = lambda i, kind, st, n, at, err=None: dict(id=i, type=kind, conflictPolicy="KEEP_BOTH", state=st, createdAtMillis=at - 2 * M, updatedAtMillis=at, items=[item(f"{i}{k}", st, 48 * MB, 48 * MB, err) for k in range(n)])
ops = [op("x", "COPY", "SUCCEEDED", 214, now - 26 * M), op("y", "ARCHIVE", "SUCCEEDED", 12, now - 3 * D)]
if not calm: ops += [op("z", "MOVE", "NEEDS_ATTENTION", 37, now - 2 * H, "MOVE_SOURCE_DELETE_PENDING"), op("w", "EXTRACT", "NEEDS_ATTENTION", 1, now - 5 * H, "PROCESS_INTERRUPTED")]
prefs("fylz_operation_journal", operations=json.dumps(ops))
prefs("fylz_recycle_manifest", records=json.dumps([dict(itemId=f"r{i}", originalUri=uri(f"r{i}"), recycledUri=uri(f"b{i}"), originalDisplayName=f"LEAK recycled {i}.pdf", sizeBytes=(i + 3) * 37 * MB, recycledAtMillis=now - (i * 3 + 1) * D) for i in range(18)]))
n = 48213
dump("files/local-index/files.json", [])
dump("files/local-index/scopes.json", [dict(rootUri=uri(f"s{i}"), displayName=f"LEAK folder {i}", enabled=True) for i in range(4)])
dump("files/local-index/collections.json", [dict(id=f"c{i}", name=f"LEAK collection {i}", join="ALL", createdAtMillis=now, updatedAtMillis=now, rules=[dict(field="NAME", operator="CONTAINS", value="LEAK", negate=False)]) for i in range(3)])
dump("files/local-index/state.json", dict(paused=False, lastStartedAtMillis=night + 10 * M, lastCompletedAtMillis=night + 14 * M, lastError=None, indexedFiles=n, truncated=not calm))

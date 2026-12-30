"""Fonebrew's database and settings, made up. make.py <out dir> <the app's exported Room schema> true|false (show names)"""
import html, json, os, sqlite3, sys, time
out, schema, show = sys.argv[1:4]; now = int(time.time() * 1000); M = 60_000; H = 60 * M; D = 24 * H
d = json.load(open(schema))["database"]; s = sqlite3.connect(out + "/fonebrew.db")
for e in d["entities"]:
    for q in [e["createSql"]] + [i["createSql"] for i in e.get("indices") or []]: s.execute(q.replace("${TABLE_NAME}", e["tableName"]))
for q in d["setupQueries"]: s.execute(q)
s.execute("CREATE TABLE IF NOT EXISTS android_metadata (locale TEXT)"); s.execute("INSERT INTO android_metadata VALUES ('en_US')"); s.execute(f"PRAGMA user_version = {d['version']}")
def add(table, **v): s.execute(f"INSERT INTO {table} ({','.join(v)}) VALUES ({','.join('?' * len(v))})", list(v.values()))
for i, (t, st, due, src) in enumerate([
    ("Send the tide tables to the harbour office before the morning ferry leaves", "TODO", -5 * H, "MANUAL"),
    ("Order rope", "DOING", 40 * M, "MANUAL"), ("LEAK said in a chat", "TODO", 9 * H, "CHAT"),
    ("Fix the lamp room timetable page so that two boats can share one quay", "BLOCKED", 3 * D + H, "MANUAL"),
    ("Ask Leela about the net shed", "TODO", 12 * D + H, "MANUAL"), ("Paint the notice board", "TODO", None, "MANUAL"),
    ("Buy bread", "DONE", None, "MANUAL"), ("Read the quay plans", "TODO", None, "MANUAL")]):
    add("tasks", id=f"task-{i}", title=t, notes="LEAK notes", state=st, orderKey=float(i), dueAt=None if due is None else now + due, dependsOn="[]", tags="[]", source=src, createdAt=now - 3 * D, updatedAt=now - 2 * H)
loops = [("ferry", "Check the ferry timetable against the tide tables every morning"), ("tides", "Tide report"), ("shed", "Tidy the net shed list")]
for i, (loop, stop, step, cost, tier, est) in enumerate([
    ("tides", "reached end", "Write the summary", 0, "ON_DEVICE", 1), ("ferry", "budget: spent", "Compare both timetables line by line", 1240, "CLOUD", 1),
    ("shed", "cancelled", "Read the list", None, "", 0), ("gone", "no outgoing edge", "Ask first", 3, "CLOUD", 0), ("tides", "reached end", "Write the summary", 0, "ON_DEVICE", 1), ("ferry", "reached end", "Send", 12, "CLOUD", 0)]):
    at = now - (i * 9 + 1) * H
    add("message_nodes", id=f"r{i}", role="system", content="LEAK run", createdAt=at, metadataJson=json.dumps(dict(loopRunId=f"run{i}", loopId=loop, stoppedBecause=stop)))
    add("message_nodes", id=f"r{i}s", parentId=f"r{i}", role="assistant", content="LEAK output", createdAt=at + M, metadataJson=json.dumps(dict(loopRunId=f"run{i}", nodeRole=step)))
    if cost is not None:
        add("ledger_entries", timestampMillis=at, chatId=f"run{i}", nodeId=f"r{i}s", model="made-up", provider="made-up", provenance="LOCAL" if tier == "ON_DEVICE" else "CLOUD", interactionModel="SINGLE", inputTokens=900, outputTokens=200, estCostMinor=cost, latencyMs=1200, tier=tier, status="COMPLETE", estimated=est, surface="loop", loopId=loop)
s.commit(); s.close()
os.makedirs(out + "/shared_prefs")
def prefs(name, **v):
    rows = [f'<boolean name="{k}" value="{x}" />' if x in ("true", "false") else f'<string name="{k}">{html.escape(x)}</string>' for k, x in v.items()]
    open(f"{out}/shared_prefs/{name}.xml", "w").write("<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>" + "".join(rows) + "</map>")
prefs("aarso.widget.privacy", show_task_titles=show, show_loop_names=show)
prefs("fonebrew.loops", **{"loops.v1": json.dumps([dict(id=i, name=n, bpmn=None, state="LIVE", createdAt=now - 9 * D, updatedAt=now - D, lastRunAt=now - H) for i, n in loops])})
prefs("fonebrew.git", configs=json.dumps([dict(id="h1", displayName="LEAK host", kind="GITEA", baseUrl="https://git.daryavadi.invalid", owner="LEAK owner", repo="LEAK repo", branch="main", authorName="", authorEmail="")]), token_h1="made-up")

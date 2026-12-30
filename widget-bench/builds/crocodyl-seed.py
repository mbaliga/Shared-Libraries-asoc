"""Made-up content for Crocodyl's widgets: python3 crocodyl-seed.py <13.json> <out.db> full|long
Everyone and everything in it is invented (port town Daryavadi). Times are UTC, around 30 Dec 2026."""
import json, sqlite3, sys, os
from datetime import datetime, timezone
schema, out, kind = sys.argv[1:4]
long = kind == "long"
db = json.load(open(schema))["database"]
if os.path.exists(out): os.remove(out)
c = sqlite3.connect(out)
cols = {}
for e in db["entities"]:
    t = e["tableName"]
    c.execute(e["createSql"].replace("${TABLE_NAME}", t))
    for i in e.get("indices", []): c.execute(i["createSql"].replace("${TABLE_NAME}", t))
    cols[t] = e["fields"]
for q in db["setupQueries"]: c.execute(q)
c.execute(f"PRAGMA user_version={db['version']}")
def ms(d, h=12, m=0, mon=12, y=2026): return int(datetime(y, mon, d, h, m, tzinfo=timezone.utc).timestamp() * 1000)
def put(t, **v):
    row = {}
    for f in cols[t]:
        n = f["columnName"]
        if n in v: row[n] = v.pop(n)
        elif f.get("notNull"): row[n] = {"TEXT": "", "INTEGER": 0, "REAL": 0.0}[f["affinity"]]
    assert not v, (t, v)
    c.execute(f"INSERT INTO {t} ({','.join(row)}) VALUES ({','.join('?' * len(row))})", list(row.values()))
A = "ath-1"
put("athletes", id=A, displayName="Meenal Sawantrao", bodyMassKg=61.0, handedness="RH", drawLengthMm=705, avatarSeed=7, club="Daryavadi Harbour Archers")
arrow = dict(spine=700, lengthMm=724.0, pointGrains=100.0, totalMassGrains=312.0, balancePointMm=458.0)
if long:
    put("rig", id="rig-1", athleteId=A, name="Harbour club outdoor competition barebow, winter tune", bowType="BAREBOW", active=1, createdAt=ms(1),
        tuningJson=json.dumps(dict(otfLbs=42.0, braceHeightMm=222.0, tillerTopMm=181.0, tillerBottomMm=177.0, arrow=arrow)))
else:
    put("rig", id="rig-1", athleteId=A, name="Indoor recurve", bowType="RECURVE", active=1, createdAt=ms(1),
        tuningJson=json.dumps(dict(markedLbs=36.0, riserLengthIn=25.0, braceHeightMm=222.0, tillerTopMm=181.0, tillerBottomMm=177.0, arrow=arrow)))
n = 0
def capture(d, arrows, mon=12):
    global n; n += 1
    put("sessions", id=f"cap-{n}", athleteId=A, startedAtEpochMs=ms(d, 10, 0, mon), drawWeightLbs=36.0, distanceMeters=18, rigId="rig-1", durationAutoS=4200, durationS=4200, arrowsActual=arrows)
for d, a in [(18, 60), (20, 72), (22, 48), (25, 66), (27, 60), (29, 54)]: capture(d, a, 11)
for d, a in [(2, 60), (4, 72), (6, 60), (9, 54), (11, 66), (13, 72), (16, 60), (18, 48), (20, 72), (23, 60), (26, 54)]: capture(d, a)
def card(i, d, name, rid, dist, per, ends, total, xs, shot, done=True, complete=True):
    put("score_session", id=i, athleteId=A, rigId="rig-1", roundId=rid, roundName=name, distanceMeters=dist, targetFaceCm=122, arrowsPerEnd=per, endCount=ends,
        scoringKind="QUALIFICATION", faceLayout="SINGLE", startedAt=ms(d, 9), updatedAt=ms(d, 11), completedAt=ms(d, 11) if done else None,
        status="FINISHED" if done else "ACTIVE", roundComplete=int(done and complete), total=total, xCount=xs, privacyClass="PERFORMANCE")
    for k in range(shot):
        put("score_arrow", id=f"{i}-{k}", scoreSessionId=i, endIndex=k // per, arrowIndex=k % per, points=8, source="MANUAL", authority="ATHLETE", resolution="CONFIRMED", createdAt=ms(d, 9, k % 60), active=1)
R70 = ("WA Recurve 70 m · 72 arrows", "wa.recurve.70m.72.v1", 70, 6, 12)
R18 = ("WA Recurve Indoor 18 m · 60 arrows · triple face", "wa.recurve.18m.60.v1", 18, 3, 20)
card("sc-1", 8, *R70, 624, 17, 72)
if long:
    card("sc-2", 28, *R18, 547, 21, 58, complete=False)
    card("sc-3", 30, *R18, 288, 9, 36, done=False)
    capture(27, 210); capture(29, 180)
else:
    card("sc-2", 28, *R70, 612, 14, 72)
    card("sc-3", 30, *R70, 302, 6, 36, done=False)
    capture(27, 48); capture(29, 94)
put("training_plan", id="tp-1", athleteId=A, title="Winter base before the Daryavadi harbour open" if long else "Winter base", phase="BASE", focus="VOLUME", startDate="2026-12-07",
    weeklyArrowTarget=400 if long else 300, intensity="MODERATE", state="ACTIVE", createdAtMs=ms(7), updatedAtMs=ms(7))
put("checkin", id="ck-1", athleteId=A, ts=ms(30, 6, 45), kind="MORNING", skipped=0, energy=1 if long else 4, sleep=2 if long else 3)
for r in (["shoulder_r", "forearm_l", "upper_back", "neck"] if long else ["forearm_l"]): put("soreness", checkinId="ck-1", regionId=r)
days = [["WED"], ["WED"], ["WED"]] if long else [["TUE", "FRI"], ["FRI"]]
for i, s in enumerate(days):
    put("physio_plan", id=f"pp-{i}", athleteId=A, title="Rotator cuff, Dr Ketaki Nadkarni", targetRegionsJson='["shoulder_r"]', scheduleJson=json.dumps(s), startDate="2026-12-01", source="CLINICIAN")
    for k in range(4 if long else 3): put("physio_exercise", id=f"pe-{i}-{k}", planId=f"pp-{i}", name=f"Band work {k + 1}", sets=3, reps=12)
    for d in ([2, 9, 16, 30] if long else [4, 11, 18, 29]): put("physio_session", id=f"ps-{i}-{d}", planId=f"pp-{i}", ts=ms(d, 7), completedJson="[]")
c.commit(); c.execute("VACUUM"); c.close(); print(out, os.path.getsize(out))

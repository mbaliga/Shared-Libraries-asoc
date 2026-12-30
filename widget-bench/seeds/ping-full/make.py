"""Ping's database (Room version 4) and sync record, made up. make.py <out dir> ok|stale
Text that must never reach a home screen starts with LEAK, or is a person's name or address: look for them in report-*.json."""
import json, sqlite3, sys, time
out, state = sys.argv[1:3]
now = int(time.time() * 1000); M = 60_000; H = 60 * M; D = 24 * H
day = now - now % D                                   # the emulator keeps UTC
today = lambda i: max(day + 1000 * i, now - i * 37 * M)
s = sqlite3.connect(out + "/csapp.db")
s.executescript("""
CREATE TABLE IF NOT EXISTS `signals` (`id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, `sourceKey` TEXT NOT NULL, `type` TEXT NOT NULL, `title` TEXT NOT NULL, `body` TEXT NOT NULL, `authorName` TEXT, `rating` INTEGER, `createdAt` INTEGER NOT NULL, `sourceUpdatedAt` INTEGER NOT NULL, `ingestedAt` INTEGER NOT NULL, `editedAt` INTEGER, `originalBodyHash` TEXT, `incidentId` TEXT, `replyState` TEXT NOT NULL, `replyDraft` TEXT, `repliedAt` INTEGER, `metadataJson` TEXT, `projectId` TEXT NOT NULL DEFAULT 'default', `sentReplyText` TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS `index_signals_sourceKey` ON `signals` (`sourceKey`);
CREATE INDEX IF NOT EXISTS `index_signals_incidentId` ON `signals` (`incidentId`);
CREATE INDEX IF NOT EXISTS `index_signals_type` ON `signals` (`type`);
CREATE INDEX IF NOT EXISTS `index_signals_projectId` ON `signals` (`projectId`);
CREATE TABLE IF NOT EXISTS `incidents` (`id` TEXT NOT NULL, `title` TEXT NOT NULL, `summary` TEXT NOT NULL, `severity` TEXT NOT NULL, `status` TEXT NOT NULL, `isManual` INTEGER NOT NULL, `isRecurringOf` TEXT, `mergedInto` TEXT, `createdAt` INTEGER NOT NULL, `updatedAt` INTEGER NOT NULL, `projectId` TEXT NOT NULL DEFAULT 'default', PRIMARY KEY(`id`));
CREATE INDEX IF NOT EXISTS `index_incidents_projectId` ON `incidents` (`projectId`);
CREATE TABLE IF NOT EXISTS `github_checkpoints` (`repoFullName` TEXT NOT NULL, `sinceMillis` INTEGER NOT NULL, `lastEtag` TEXT, `lastSeenIssueNumber` INTEGER NOT NULL, `updatedAt` INTEGER NOT NULL, PRIMARY KEY(`repoFullName`));
CREATE TABLE IF NOT EXISTS `play_checkpoints` (`packageName` TEXT NOT NULL, `lastSeenReviewSubmitMillis` INTEGER NOT NULL, `lastPollAt` INTEGER NOT NULL, `lastBackfillMonth` TEXT, PRIMARY KEY(`packageName`));
CREATE TABLE IF NOT EXISTS `projects` (`id` TEXT NOT NULL, `name` TEXT NOT NULL, `externalId` TEXT NOT NULL, `createdAt` INTEGER NOT NULL, `archived` INTEGER NOT NULL, PRIMARY KEY(`id`));
CREATE TABLE IF NOT EXISTS `project_sources` (`id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, `projectId` TEXT NOT NULL, `kind` TEXT NOT NULL, `value` TEXT NOT NULL, `enabled` INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS `index_project_sources_projectId` ON `project_sources` (`projectId`);
CREATE TABLE IF NOT EXISTS `mailboxes` (`id` TEXT NOT NULL, `label` TEXT NOT NULL, `kind` TEXT NOT NULL, `host` TEXT NOT NULL, `port` INTEGER NOT NULL, `username` TEXT NOT NULL, `folder` TEXT NOT NULL, `enabled` INTEGER NOT NULL, PRIMARY KEY(`id`));
CREATE TABLE IF NOT EXISTS `mail_checkpoints` (`key` TEXT NOT NULL, `uidValidity` INTEGER NOT NULL, `lastUid` INTEGER NOT NULL, `lastPollAt` INTEGER NOT NULL, PRIMARY KEY(`key`));
CREATE TABLE IF NOT EXISTS `reply_log` (`id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, `signalSourceKey` TEXT NOT NULL, `textSent` TEXT NOT NULL, `sentAt` INTEGER NOT NULL, `outcome` TEXT NOT NULL, `httpStatus` INTEGER, `destination` TEXT);
CREATE INDEX IF NOT EXISTS `index_reply_log_signalSourceKey` ON `reply_log` (`signalSourceKey`);
CREATE TABLE IF NOT EXISTS `quota_buckets` (`bucketKey` TEXT NOT NULL, `windowStart` INTEGER NOT NULL, `count` INTEGER NOT NULL, PRIMARY KEY(`bucketKey`));
CREATE TABLE IF NOT EXISTS `suggestions` (`id` TEXT NOT NULL, `targetType` TEXT NOT NULL, `targetId` TEXT NOT NULL, `kind` TEXT NOT NULL, `payloadJson` TEXT NOT NULL, `provenance` TEXT NOT NULL, `model` TEXT NOT NULL, `promptVersion` TEXT NOT NULL, `createdAt` INTEGER NOT NULL, `state` TEXT NOT NULL, PRIMARY KEY(`id`));
CREATE INDEX IF NOT EXISTS `index_suggestions_targetId` ON `suggestions` (`targetId`);
CREATE INDEX IF NOT EXISTS `index_suggestions_state` ON `suggestions` (`state`);
CREATE TABLE IF NOT EXISTS `source_health` (`sourceKey` TEXT NOT NULL, `lastSuccessAt` INTEGER, `lastErrorAt` INTEGER, `lastError` TEXT, PRIMARY KEY(`sourceKey`));
CREATE TABLE IF NOT EXISTS room_master_table (id INTEGER PRIMARY KEY,identity_hash TEXT);
INSERT OR REPLACE INTO room_master_table (id,identity_hash) VALUES(42, 'efffb0441077721ce91bcf33baec2edb');
PRAGMA user_version = 4;
CREATE TABLE IF NOT EXISTS android_metadata (locale TEXT); INSERT INTO android_metadata VALUES ('en_US');
""")
for i, (p, n, a) in enumerate([("ferry", "Ferry Times", 0), ("tides", "Daryavadi Tide Tables and Small Boat Weather", 0), ("market", "Old Quay Market", 0), ("nets", "Net Shed", 0), ("lamps", "Lighthouse Lamps", 0), ("old", "Salt Ledger (closed)", 1)]):
    s.execute("INSERT INTO projects VALUES (?,?,?,?,?)", (p, n, "town.daryavadi." + p, now - (90 - i) * D, a))
    for k, v in (("PLAY_PACKAGE", "town.daryavadi." + p), ("GITHUB_REPO", "daryavadi-made-up/" + p)):
        s.execute("INSERT INTO project_sources (projectId,kind,value,enabled) VALUES (?,?,?,?)", (p, k, v, 1 - a))
for m in ("support", "harbour"):
    s.execute("INSERT INTO mailboxes VALUES (?,?,?,?,?,?,?,?)", (m, m.title(), "IMAP", "mail.daryavadi.invalid", 993, m + "@daryavadi.invalid", "INBOX", 1))
# id, title, severity, status, manual, recurring, days old, project
for r in [
    ("i1", "Ferry times show yesterday's date after midnight, so the first boat of the morning is missing", "CRITICAL", "OPEN", 0, None, 2, "ferry"),
    ("i2", "Tide chart is upside down since the update", "HIGH", "OPEN", 0, "i0", 1, "tides"),                # a review's own words: hidden
    ("i3", "Refund for Ismat Pereira, order 4471", "HIGH", "ACKNOWLEDGED", 0, None, 1, "market"),            # a mail's subject: hidden
    ("i4", "Payment page goes blank on tablets", "HIGH", "ACKNOWLEDGED", 1, None, 4, "market"),
    ("i5", "2★ review", "MEDIUM", "OPEN", 0, None, 1, "nets"),
    ("i6", "Lamp colours swap in dark mode", "MEDIUM", "OPEN", 0, None, 6, "lamps"),
    ("i7", "Write to leela@daryavadi.invalid about the notice board", "LOW", "OPEN", 1, None, 3, "ferry"),   # an address: hidden
    ("i0", "Tide chart is wrong", "HIGH", "RESOLVED", 1, None, 40, "tides"),
    ("i9", "Ledger total is off by one", "CRITICAL", "OPEN", 1, None, 50, "old"),                            # archived project: not counted
]:
    s.execute("INSERT INTO incidents VALUES (?,?,?,?,?,?,?,NULL,?,?,?)", (r[0], r[1], "LEAK summary text", *r[2:4], r[4], r[5], now - r[6] * D, now - 25 * M, r[7]))
n = 0
def sig(kind, title, body, who, project, inc=None, rating=None, at=None, reply="NONE", draft=None):
    global n; n += 1
    at = now - 30 * H - n * 53 * M if at is None else at
    key = {"PLAY_REVIEW": f"play:made-up-{n}", "GITHUB_ISSUE": f"github:daryavadi-made-up/{project}#{n}", "EMAIL": f"mail:support:{n}", "MANUAL": f"manual:{n}"}[kind]
    s.execute("INSERT INTO signals (sourceKey,type,title,body,authorName,rating,createdAt,sourceUpdatedAt,ingestedAt,incidentId,replyState,replyDraft,metadataJson,projectId) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
              (key, kind, title, body, who, rating, at, at, at, inc, reply, draft, '{"note":"LEAK metadata"}', project))
    return key
sig("GITHUB_ISSUE", "Ferry times show yesterday's date after midnight, so the first boat of the morning is missing", "LEAK body", "Noor Castellan", "ferry", "i1")
sig("PLAY_REVIEW", "1★ review", "LEAK missed my boat twice", "Wendeline Achterberg-Oyelaran", "ferry", "i1", 1, today(1), "FAILED", "LEAK draft: sorry about the boat")
sig("PLAY_REVIEW", "1★ review", "LEAK no morning boat", "Tomas Abreu", "ferry", "i1", 1, today(2))
sig("EMAIL", "First boat missing", "LEAK mail body", "ismat@daryavadi.invalid", "ferry", "i1", at=today(3))
sig("PLAY_REVIEW", "Tide chart is upside down since the update", "LEAK please turn it round", "Bibi Lund", "tides", "i2", 2, today(4), "DRAFTED", "LEAK draft: fixed in the next one")
sig("GITHUB_ISSUE", "Chart axis flipped on Android 15", "LEAK body", "Oskar Dube", "tides", "i2", at=today(5))
sig("EMAIL", "Refund for Ismat Pereira, order 4471", "LEAK mail body two", "Ismat Pereira", "market", "i3", at=today(6))
sig("MANUAL", "Payment page goes blank on tablets", "LEAK note", None, "market", "i4")
sig("PLAY_REVIEW", "2★ review", "LEAK knots page is empty", "Jun Haverkamp", "nets", "i5", 2, today(7), "SEND_CONFIRMED", "LEAK draft: on its way")
sig("PLAY_REVIEW", "3★ review", "LEAK colours odd", "Marisol Teague", "lamps", "i6", 3, None, "DRAFTED", "LEAK draft: thank you")
sig("PLAY_REVIEW", "4★ review", "LEAK nice", "Pia Varga", "ferry", None, 4, today(8), "DRAFTED", "LEAK draft: thanks")
sig("PLAY_REVIEW", "5★ review", "LEAK lovely", "Rafe Quill", "tides", None, 5, today(9), "DRAFTED", "LEAK draft: glad")
sig("GITHUB_ISSUE", "Add a bigger font", "LEAK body", "Noor Castellan", "tides", None, at=today(10))
a = sig("PLAY_REVIEW", "4★ review", "LEAK handy", "Hattie Osei", "market", None, 4)
b = sig("PLAY_REVIEW", "2★ review", "LEAK slow", "Dov Winterbourne", "market", None, 2)
sug = lambda i, tt, t, k, p, st: s.execute("INSERT INTO suggestions VALUES (?,?,?,?,?,'LOCAL','made-up','1',?,?)", (i, tt, t, k, json.dumps(p), now - H, st))
sug("s1", "INCIDENT", "i6", "TRIAGE", {"title": "Lamp colours swap in dark mode", "severity": "MEDIUM"}, "ACCEPTED")
sug("s2", "SIGNAL", a, "REPLY_DRAFT", {"text": "LEAK AI draft"}, "PENDING"); sug("s3", "SIGNAL", b, "REPLY_DRAFT", {"text": "LEAK AI draft"}, "PENDING")
s.commit(); s.close()
back = 2 * D + 3 * H if state == "stale" else 0
at = now - 6 * M - back
json.dump({"channels": {
    "GITHUB": {"lastAttemptAt": at, "attempted": 5, "failed": 0, "lastAllOkAt": at},
    "PLAY": {"lastAttemptAt": at, "attempted": 5, "failed": 0, "lastAllOkAt": at},
    "MAIL": {"lastAttemptAt": at, "attempted": 2, "failed": 1, "lastAllOkAt": at - 20 * M}}}, open(out + "/poll_health.json", "w"))

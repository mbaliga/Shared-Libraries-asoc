# rhythm-feed/1: sharing your own activity with Ebbflow, on the phone

Status: draft, 22 December 2026. Module: `:rhythm-feed` (plain Java, Android library).

## Why

Ebbflow keeps one record of a person's rhythm. Other apps in the constellation see parts of that
rhythm that Ebbflow cannot: Liftoff sees how often you go back to the home screen, Runout how much you
listen, Bocal how much you practise. This contract lets each of them hand that to Ebbflow **without a
server, an account or the network**, and only when the person says so.

The case for cognitive sovereignty, in mechanics:

1. **On the phone only.** A ContentProvider. No producer or reader needs the internet for it.
2. **The person grants each reader, per app.** Each producer defines its own *dangerous* permission;
   Android asks the person in a system dialog, and the person can take it back in Settings at any time.
3. **Aggregates of the person's own behaviour, not content.** Minutes, counts and sessions. No song
   titles, no app names, no recordings, nothing about another person.
4. **Final rows only.** A row is served once it can no longer change, so what a reader stored is true.
5. **Nothing deleted.** A withdrawn row is marked `retracted`; readers drop it and keep the history.
6. **Portable.** Rows are the personal-data-repo envelope, so a reader can write them straight into the
   person's repo export.

## Producer: what to declare

```xml
<permission
    android:name="${applicationId}.permission.READ_RHYTHM_FEED"
    android:protectionLevel="dangerous"
    android:label="@string/rhythm_feed_permission_label"
    android:description="@string/rhythm_feed_permission_description" />

<application>
    <provider
        android:name="com.asystemofcells.rhythmfeed.RhythmFeedProvider"
        android:authorities="${applicationId}.rhythmfeed"
        android:exported="true"
        android:readPermission="${applicationId}.permission.READ_RHYTHM_FEED">
        <meta-data android:name="com.asystemofcells.rhythm_feed" android:value="1" />
    </provider>
</application>
```

Suggested strings: label "read your activity in <App>", description "Lets an app you choose, such as
Ebbflow, read how much you used <App> and when. Only totals: no titles or content."

Each producer names the permission after its own package, so no two apps ever define the same
permission (Android refuses an install that redefines another app's permission).

## Producer: what to write

```java
RhythmFeedStore feed = RhythmFeedStore.get(context);
feed.defineSignal("bocal.practice.minutes", "Practice", "min", "practice", "sum");
feed.addMinutesAcrossHours("bocal.practice.minutes", sessionStart, sessionEnd);
```

- `addToHour(key, at, delta, unit)`: a counter for the clock hour that holds `at`.
- `addMinutesAcrossHours(key, start, end)`: minutes split into the hours they fell in.
- `recordSpan(key, start, end, value, unit)`: one finished session.
- `recordPoint(key, at, value, unit)`: one reading at a moment.
- `retract(id, at)`: withdraw a row.

Keys start with the producer's short name: `liftoff.`, `runout.`, `bocal.`
(`RhythmFeedContract.isValidKey`).

## Reader: how to read

1. Know the producer's package; check `PackageManager.resolveContentProvider(authority, 0)`.
   Declare `<queries><provider android:authorities="<package>.rhythmfeed" /></queries>` and
   `<uses-permission android:name="<package>.permission.READ_RHYTHM_FEED" />` for each producer.
2. Ask for the permission at runtime when the person chooses to connect that app.
3. Query `content://<package>.rhythmfeed/signals` once for labels, then
   `content://<package>.rhythmfeed/observations?since=<ms>&limit=5000`, oldest first, paging by the last
   `at` until fewer rows than the limit come back.
4. Store each row with `src = app:<package>`. Ids are stable (`stableId(key, at, until)`), so reading
   the same rows twice keeps one copy.

## Columns

`/observations`: `id, key, at, until, value, unit, res, zone, class, algo, retracted, supersedes`.
`at`, `until` and `retracted` are epoch milliseconds; `until` is null for a point. `res` is `sample`,
`session` or `day`. `class` is `private` unless the producer knows better.

`/signals`: `key, label, unit, category, rollup`. Categories: activity, heart, sleep, mind, device,
practice, context, other. Roll-ups: sum, mean, last.

## Known producers (December 2026)

| App | Package | Keys |
|---|---|---|
| Liftoff | `com.bos.sphere` | `liftoff.home.returns`, `liftoff.launches`, `liftoff.searches` |
| Runout | `com.runout.app` | `runout.listening.minutes`, `runout.sessions` |
| Bocal | `com.asoc.bocal` | `bocal.practice.minutes`, `bocal.sessions` |

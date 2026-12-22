package com.asystemofcells.rhythmfeed;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import java.util.TimeZone;

/**
 * The producer's side of rhythm-feed/1: a small SQLite file in the app's own storage that holds the
 * rows its provider serves. The app writes with {@link #addToHour}, {@link #recordSpan} or
 * {@link #recordPoint}; nothing here reads the network or leaves the app except through the
 * permission-guarded provider.
 *
 * <p>Hourly counters stay open while their hour runs and are served only once it has ended, so a
 * reader never sees a value that later changes. Nothing is deleted: {@link #retract} marks a row
 * withdrawn and readers filter it.
 */
public final class RhythmFeedStore extends SQLiteOpenHelper {
    private static final String DB = "rhythm_feed.db";
    private static final int VERSION = 1;
    private static final long HOUR_MS = 3_600_000L;

    private static volatile RhythmFeedStore instance;

    public static RhythmFeedStore get(Context context) {
        RhythmFeedStore s = instance;
        if (s == null) {
            synchronized (RhythmFeedStore.class) {
                s = instance;
                if (s == null) instance = s = new RhythmFeedStore(context.getApplicationContext());
            }
        }
        return s;
    }

    private RhythmFeedStore(Context context) {
        super(context, DB, null, VERSION);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE observations (id TEXT PRIMARY KEY, key TEXT NOT NULL, at INTEGER NOT NULL, "
            + "until INTEGER, value REAL NOT NULL, unit TEXT NOT NULL, res TEXT NOT NULL, zone TEXT NOT NULL, "
            + "class TEXT NOT NULL, algo TEXT, retracted INTEGER, supersedes TEXT)");
        db.execSQL("CREATE INDEX observations_at ON observations (at)");
        db.execSQL("CREATE TABLE signals (key TEXT PRIMARY KEY, label TEXT NOT NULL, unit TEXT NOT NULL, "
            + "category TEXT NOT NULL, rollup TEXT NOT NULL)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        // Version 1 only. A later version migrates; it never drops the record.
    }

    /** Describes a key once, so readers can label and group it. Safe to call on every start. */
    public synchronized void defineSignal(String key, String label, String unit, String category, String rollup) {
        ContentValues v = new ContentValues();
        v.put("key", key);
        v.put("label", label);
        v.put("unit", unit);
        v.put("category", category);
        v.put("rollup", rollup);
        getWritableDatabase().insertWithOnConflict("signals", null, v, SQLiteDatabase.CONFLICT_REPLACE);
    }

    /**
     * Adds {@code delta} to the clock-hour bucket that holds {@code atMs} (a counter such as minutes
     * practised or apps launched). The bucket is served once its hour has ended.
     */
    public synchronized void addToHour(String key, long atMs, double delta, String unit) {
        TimeZone zone = TimeZone.getDefault();
        long start = RhythmFeedContract.hourStart(atMs, zone);
        long end = start + HOUR_MS;
        String id = RhythmFeedContract.stableId(key, start, end);
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            db.execSQL("UPDATE observations SET value = value + ? WHERE id = ? AND retracted IS NULL",
                new Object[] { delta, id });
            ContentValues v = row(id, key, start, end, delta, unit, RhythmFeedContract.RES_SAMPLE, zone.getID(), "hourly-counter/1");
            db.insertWithOnConflict("observations", null, v, SQLiteDatabase.CONFLICT_IGNORE);
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    /**
     * Adds minutes from {@code startMs} to {@code endMs} to each hour bucket they fall in, so a
     * 50-minute session that crosses 18:00 counts on both hours.
     */
    public synchronized void addMinutesAcrossHours(String key, long startMs, long endMs) {
        TimeZone zone = TimeZone.getDefault();
        long t = startMs;
        while (t < endMs) {
            long hourEnd = RhythmFeedContract.hourStart(t, zone) + HOUR_MS;
            long until = Math.min(endMs, hourEnd);
            addToHour(key, t, (until - t) / 60_000.0, "min");
            t = until;
        }
    }

    /** A finished session as one row, from start to end (served at once: it has ended). */
    public synchronized String recordSpan(String key, long startMs, long endMs, double value, String unit) {
        if (endMs < startMs) throw new IllegalArgumentException("end before start");
        String id = RhythmFeedContract.stableId(key, startMs, endMs);
        getWritableDatabase().insertWithOnConflict("observations", null,
            row(id, key, startMs, endMs, value, unit, RhythmFeedContract.RES_SESSION, TimeZone.getDefault().getID(), "span/1"),
            SQLiteDatabase.CONFLICT_IGNORE);
        return id;
    }

    /** A single reading at one moment. */
    public synchronized String recordPoint(String key, long atMs, double value, String unit) {
        String id = RhythmFeedContract.stableId(key, atMs, null);
        getWritableDatabase().insertWithOnConflict("observations", null,
            row(id, key, atMs, null, value, unit, RhythmFeedContract.RES_SAMPLE, TimeZone.getDefault().getID(), "point/1"),
            SQLiteDatabase.CONFLICT_IGNORE);
        return id;
    }

    /** Withdraws a row. It stays in the file, marked, and readers drop it. */
    public synchronized void retract(String id, long atMs) {
        getWritableDatabase().execSQL("UPDATE observations SET retracted = ? WHERE id = ? AND retracted IS NULL",
            new Object[] { atMs, id });
    }

    /** Rows a reader may see: at or after {@code since}, and final by {@code nowMs}. Oldest first. */
    public Cursor observations(long since, long nowMs, int limit) {
        return getReadableDatabase().query("observations", RhythmFeedContract.OBSERVATION_COLUMNS,
            "at >= ? AND (until IS NULL OR until <= ?)",
            new String[] { Long.toString(since), Long.toString(nowMs) },
            null, null, "at ASC, id ASC", Integer.toString(Math.max(1, limit)));
    }

    public Cursor signals() {
        Cursor c = getReadableDatabase().query("signals", RhythmFeedContract.SIGNAL_COLUMNS,
            null, null, null, null, "key ASC");
        return c != null ? c : new MatrixCursor(RhythmFeedContract.SIGNAL_COLUMNS);
    }

    private static ContentValues row(String id, String key, long at, Long until, double value, String unit,
                                     String res, String zone, String algo) {
        ContentValues v = new ContentValues();
        v.put("id", id);
        v.put("key", key);
        v.put("at", at);
        if (until != null) v.put("until", until); else v.putNull("until");
        v.put("value", value);
        v.put("unit", unit);
        v.put("res", res);
        v.put("zone", zone);
        v.put("class", RhythmFeedContract.CLASS_PRIVATE);
        v.put("algo", algo);
        v.putNull("retracted");
        v.putNull("supersedes");
        return v;
    }
}

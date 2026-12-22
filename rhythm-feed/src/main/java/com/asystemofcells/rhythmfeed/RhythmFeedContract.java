package com.asystemofcells.rhythmfeed;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.regex.Pattern;

/**
 * rhythm-feed/1: how an app shares its own activity, on the phone, with a reader the person allows.
 *
 * <p>The producing app serves a read-only ContentProvider at {@code <its package>.rhythmfeed},
 * guarded by {@code <its package>.permission.READ_RHYTHM_FEED}, a dangerous permission it defines
 * itself. A reader (Ebbflow) can read only after the person grants that permission to it in a system
 * dialog, and the person can take it back in Settings. Nothing crosses the network: there is no
 * server, account or sync in this contract.
 *
 * <p>Rows are observations in the personal-data-repo envelope: a signal key, a time or a time span,
 * one value and its unit. They are final when served: a span is served only once it has ended, so a
 * row's value never changes after a reader has seen it. Corrections are new rows that supersede, and
 * withdrawals set {@code retracted}; nothing is deleted.
 *
 * <p>Full text: docs/RHYTHM_FEED.md in mbaliga/Shared-Libraries-asoc.
 */
public final class RhythmFeedContract {
    private RhythmFeedContract() {}

    public static final String SCHEMA = "rhythm-feed/1";

    /** Manifest meta-data on the provider, so a reader can tell a rhythm feed from any other provider. */
    public static final String META_DATA = "com.asystemofcells.rhythm_feed";

    public static final String AUTHORITY_SUFFIX = ".rhythmfeed";
    public static final String PERMISSION_SUFFIX = ".permission.READ_RHYTHM_FEED";

    public static final String PATH_OBSERVATIONS = "observations";
    public static final String PATH_SIGNALS = "signals";

    /** Query parameter: only rows with {@code at >= since} (epoch ms). */
    public static final String PARAM_SINCE = "since";
    /** Query parameter: at most this many rows, oldest first. Readers page by the last {@code at}. */
    public static final String PARAM_LIMIT = "limit";
    public static final int DEFAULT_LIMIT = 5000;

    /** Columns of {@code /observations}, in this order. */
    public static final String COL_ID = "id";
    public static final String COL_KEY = "key";
    public static final String COL_AT = "at";
    public static final String COL_UNTIL = "until";
    public static final String COL_VALUE = "value";
    public static final String COL_UNIT = "unit";
    public static final String COL_RES = "res";
    public static final String COL_ZONE = "zone";
    public static final String COL_CLASS = "class";
    public static final String COL_ALGO = "algo";
    public static final String COL_RETRACTED = "retracted";
    public static final String COL_SUPERSEDES = "supersedes";

    public static final String[] OBSERVATION_COLUMNS = {
        COL_ID, COL_KEY, COL_AT, COL_UNTIL, COL_VALUE, COL_UNIT, COL_RES, COL_ZONE, COL_CLASS, COL_ALGO,
        COL_RETRACTED, COL_SUPERSEDES,
    };

    /** Columns of {@code /signals}: what each key means, so a reader can label and group it. */
    public static final String COL_LABEL = "label";
    public static final String COL_CATEGORY = "category";
    public static final String COL_ROLLUP = "rollup";

    public static final String[] SIGNAL_COLUMNS = { COL_KEY, COL_LABEL, COL_UNIT, COL_CATEGORY, COL_ROLLUP };

    /** Resolutions, coarse never promotes to fine. */
    public static final String RES_SAMPLE = "sample";
    public static final String RES_SESSION = "session";
    public static final String RES_DAY = "day";

    /** Privacy classes. A producer that cannot tell writes private. */
    public static final String CLASS_PRIVATE = "private";
    public static final String CLASS_OPEN = "open";

    /** Categories a reader groups by. */
    public static final String[] CATEGORIES = {
        "activity", "heart", "sleep", "mind", "device", "practice", "context", "other",
    };

    /** How a day's rows become the day's value. */
    public static final String ROLLUP_SUM = "sum";
    public static final String ROLLUP_MEAN = "mean";
    public static final String ROLLUP_LAST = "last";

    private static final Pattern KEY = Pattern.compile("^[a-z0-9]+([._:-][a-z0-9]+)*$");

    public static String authority(String packageName) {
        return packageName + AUTHORITY_SUFFIX;
    }

    public static String permission(String packageName) {
        return packageName + PERMISSION_SUFFIX;
    }

    /** A signal key: lower-case dotted words, starting with the producer's own short name. */
    public static boolean isValidKey(String key, String producerPrefix) {
        return key != null && KEY.matcher(key).matches() && key.startsWith(producerPrefix + ".");
    }

    /** The id a row gets from what it is, so the same reading written twice is one row. */
    public static String stableId(String key, long atMs, Long untilMs) {
        String text = key + "|" + atMs + "|" + (untilMs == null ? "" : untilMs);
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder();
            for (int i = 0; i < 10; i++) out.append(String.format("%02x", digest[i]));
            return out.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    /** Start of the clock hour that holds {@code atMs}, in the device's zone offset at that moment. */
    public static long hourStart(long atMs, java.util.TimeZone zone) {
        long offset = zone.getOffset(atMs);
        long local = atMs + offset;
        return local - Math.floorMod(local, 3_600_000L) - offset;
    }
}

package com.asystemofcells.rhythmnow;

/**
 * rhythm-now/1: one live, derived state, read on the phone from Ebbflow by the apps the person switched on there.
 *
 * <p>Ebbflow serves one row at {@code content://xyz.mdhv.ebbflow.rhythmnow/now}. It holds a word, a number from 0 to
 * 100 and how long they are good for. It never holds a brain signal, a band, a channel or a history.
 *
 * <p>Holding {@link #PERMISSION} only makes an app show up in Ebbflow's list. Every question is answered against that
 * list, by the package Android itself says is asking. An app that is not on it gets {@link #WHY_NOT_ALLOWED} and
 * nothing else.
 *
 * <p>Full text: docs/RHYTHM_NOW.md in mbaliga/Shared-Libraries-asoc.
 */
public final class RhythmNowContract {
    private RhythmNowContract() {}

    public static final String SCHEMA = "rhythm-now/1";

    /** The one producer. */
    public static final String PRODUCER = "xyz.mdhv.ebbflow";
    public static final String AUTHORITY = PRODUCER + ".rhythmnow";
    public static final String PATH_NOW = "now";
    /** An install-time permission: it lists a reader, and allows it nothing. */
    public static final String PERMISSION = PRODUCER + ".permission.READ_RHYTHM_NOW";
    /** Opens the page in Ebbflow where the person switches apps on. */
    public static final String ACTION_ALLOW = "com.asystemofcells.rhythmnow.ALLOW";

    /** Columns of the one row, in this order. */
    public static final String COL_STATE = "state";
    /** 0 = like the person's own rest, 100 = like their own concentrating. Null while the state is unknown. */
    public static final String COL_LEVEL = "level";
    /** Why the state is unknown. Empty when it is known. */
    public static final String COL_WHY = "why";
    /** How long the state has held, in milliseconds. */
    public static final String COL_HELD = "held_ms";
    /** How much longer this row may be used, in milliseconds. After that it is unknown. */
    public static final String COL_VALID = "valid_ms";
    /** 1 when a made-up headset is speaking. Say so wherever it shows. */
    public static final String COL_SAMPLE = "sample";
    /** How it was worked out, with its version. */
    public static final String COL_ALGO = "algo";

    static final String[] COLUMNS = { COL_STATE, COL_LEVEL, COL_WHY, COL_HELD, COL_VALID, COL_SAMPLE, COL_ALGO };

    public static final String STATE_CONCENTRATING = "concentrating";
    public static final String STATE_BETWEEN = "between";
    public static final String STATE_RESTING = "resting";
    public static final String STATE_UNKNOWN = "unknown";

    /** Nothing is recording. */
    public static final String WHY_OFF = "off";
    /** The person has not taught Ebbflow their own rest and concentrating yet, or the two looked alike. */
    public static final String WHY_UNTAUGHT = "untaught";
    /** The first half minute, which finds today's rest. */
    public static final String WHY_SETTLING = "settling";
    /** Poor contact, movement or a tight jaw. */
    public static final String WHY_SIGNAL = "signal";
    /** The person has not switched this app on in Ebbflow. */
    public static final String WHY_NOT_ALLOWED = "not_allowed";
    /** Said by the reader itself: there is no Ebbflow here that can answer. */
    public static final String WHY_MISSING = "missing";
    /** Said by the reader itself: Ebbflow went quiet and its last row ran out. */
    public static final String WHY_STOPPED = "stopped";

    /** The longest a row may claim to be good for, whatever it says. */
    static final long MAX_VALID_MS = 60_000L;
}

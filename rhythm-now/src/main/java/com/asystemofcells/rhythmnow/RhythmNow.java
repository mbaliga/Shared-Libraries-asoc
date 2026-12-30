package com.asystemofcells.rhythmnow;

/** One reading: what it says, and until when. Immutable. */
public final class RhythmNow {
    public final String state;
    /** 0..100, or -1 while unknown. */
    public final int level;
    public final String why;
    public final long heldMs;
    public final long validMs;
    public final boolean sample;
    public final String algo;

    private RhythmNow(String state, int level, String why, long heldMs, long validMs, boolean sample, String algo) {
        this.state = state;
        this.level = level;
        this.why = why;
        this.heldMs = heldMs;
        this.validMs = validMs;
        this.sample = sample;
        this.algo = algo;
    }

    /** Anything that doesn't add up becomes unknown, so a reader never acts on half a row. */
    public static RhythmNow of(String state, Integer level, String why, long heldMs, long validMs, boolean sample, String algo) {
        boolean known = RhythmNowContract.STATE_CONCENTRATING.equals(state) || RhythmNowContract.STATE_BETWEEN.equals(state)
            || RhythmNowContract.STATE_RESTING.equals(state);
        if (!known || level == null || level < 0 || level > 100 || validMs <= 0) {
            return unknown(why == null || why.isEmpty() ? RhythmNowContract.WHY_STOPPED : why, sample);
        }
        return new RhythmNow(state, level, "", Math.max(0L, heldMs), Math.min(validMs, RhythmNowContract.MAX_VALID_MS),
            sample, algo == null ? "" : algo);
    }

    public static RhythmNow unknown(String why, boolean sample) {
        return new RhythmNow(RhythmNowContract.STATE_UNKNOWN, -1, why, 0L, 0L, sample, "");
    }

    public boolean known() {
        return level >= 0;
    }

    /** The level as 0..1, or {@code otherwise} while unknown. */
    public float levelOr(float otherwise) {
        return known() ? level / 100f : otherwise;
    }

    /** The same thing to act on: held and valid times move all the time and don't count. */
    public boolean saysTheSameAs(RhythmNow o) {
        return o != null && state.equals(o.state) && level == o.level && why.equals(o.why) && sample == o.sample;
    }
}

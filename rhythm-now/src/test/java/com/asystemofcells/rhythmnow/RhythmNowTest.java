package com.asystemofcells.rhythmnow;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class RhythmNowTest {
    private static RhythmNow row(String state, Integer level, long valid) {
        return RhythmNow.of(state, level, "", 1000L, valid, false, "own-rest/1");
    }

    @Test public void aWholeRowIsKnown() {
        RhythmNow n = row(RhythmNowContract.STATE_CONCENTRATING, 82, 15_000L);
        assertTrue(n.known());
        assertEquals(0.82f, n.levelOr(0f), 1e-6f);
        assertEquals("", n.why);
    }

    @Test public void halfARowIsUnknown() {
        assertFalse(row(RhythmNowContract.STATE_CONCENTRATING, null, 15_000L).known());
        assertFalse(row(RhythmNowContract.STATE_CONCENTRATING, 101, 15_000L).known());
        assertFalse(row(RhythmNowContract.STATE_CONCENTRATING, -1, 15_000L).known());
        assertFalse(row(RhythmNowContract.STATE_RESTING, 10, 0L).known());
        assertFalse(row("asleep", 10, 15_000L).known());
        assertFalse(row(null, 10, 15_000L).known());
    }

    @Test public void unknownKeepsItsReasonAndNoLevel() {
        RhythmNow n = RhythmNow.of(RhythmNowContract.STATE_UNKNOWN, 70, RhythmNowContract.WHY_SIGNAL, 0L, 15_000L, true, "");
        assertFalse(n.known());
        assertEquals(RhythmNowContract.WHY_SIGNAL, n.why);
        assertEquals(0.5f, n.levelOr(0.5f), 0f);
        assertTrue(n.sample);
    }

    @Test public void noRowIsGoodForLongerThanAMinute() {
        assertEquals(60_000L, row(RhythmNowContract.STATE_BETWEEN, 50, 86_400_000L).validMs);
    }

    @Test public void onlyWhatCanBeActedOnCountsAsNew() {
        RhythmNow a = row(RhythmNowContract.STATE_BETWEEN, 50, 15_000L);
        assertTrue(a.saysTheSameAs(RhythmNow.of(RhythmNowContract.STATE_BETWEEN, 50, "", 9000L, 9000L, false, "x")));
        assertFalse(a.saysTheSameAs(row(RhythmNowContract.STATE_BETWEEN, 51, 15_000L)));
        assertFalse(a.saysTheSameAs(RhythmNow.of(RhythmNowContract.STATE_BETWEEN, 50, "", 1000L, 15_000L, true, "")));
        assertFalse(a.saysTheSameAs(null));
    }
}

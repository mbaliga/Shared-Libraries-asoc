package com.asystemofcells.rhythmfeed;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import java.util.TimeZone;
import org.junit.Test;

public class RhythmFeedContractTest {
    @Test public void authorityAndPermissionAreThePackagesOwn() {
        assertEquals("com.asoc.bocal.rhythmfeed", RhythmFeedContract.authority("com.asoc.bocal"));
        assertEquals("com.asoc.bocal.permission.READ_RHYTHM_FEED", RhythmFeedContract.permission("com.asoc.bocal"));
    }

    @Test public void keysAreNamespacedByTheProducer() {
        assertTrue(RhythmFeedContract.isValidKey("bocal.practice.minutes", "bocal"));
        assertFalse(RhythmFeedContract.isValidKey("practice.minutes", "bocal"));
        assertFalse(RhythmFeedContract.isValidKey("bocal.Practice", "bocal"));
        assertFalse(RhythmFeedContract.isValidKey("runout.listening.minutes", "bocal"));
    }

    @Test public void stableIdsDependOnlyOnWhatTheRowIs() {
        assertEquals(RhythmFeedContract.stableId("a.b", 1000L, 2000L), RhythmFeedContract.stableId("a.b", 1000L, 2000L));
        assertNotEquals(RhythmFeedContract.stableId("a.b", 1000L, 2000L), RhythmFeedContract.stableId("a.b", 1000L, null));
        assertEquals(20, RhythmFeedContract.stableId("a.b", 1L, null).length());
    }

    @Test public void hourStartFollowsTheLocalClock() {
        TimeZone kolkata = TimeZone.getTimeZone("Asia/Kolkata");
        // 2026-12-23 18:45 in Kolkata is 13:15 UTC; its hour starts at 18:00 local, 12:30 UTC.
        long at = 1_798_031_700_000L;
        assertEquals(at - 45 * 60_000L, RhythmFeedContract.hourStart(at, kolkata));
        TimeZone utc = TimeZone.getTimeZone("UTC");
        assertEquals(at - 15 * 60_000L, RhythmFeedContract.hourStart(at, utc));
    }
}

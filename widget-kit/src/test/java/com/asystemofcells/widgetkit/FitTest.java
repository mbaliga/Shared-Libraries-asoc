package com.asystemofcells.widgetkit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class FitTest {
    private static final float[] TEXT = {1f, 1.15f, 1.3f, 1.5f, 2f};

    private static float used(Fit f, float t, boolean subs, boolean taps) {
        return (f.head ? Fit.HEAD * t : 0) + (f.value ? Fit.VALUE * t : 0) + (f.title ? Fit.TITLE * t * f.titleLines : 0) + (f.bar ? Fit.BAR : 0)
            + f.rows * Fit.rowHeight(t, subs, taps) + f.bodyLines * Fit.LINE * t + (f.foot ? Fit.FOOT * t : 0)
            + (f.pads ? (f.padNames ? Fit.PADS_NAMED : Fit.PADS) : 0) + (f.artAbove ? f.artH : 0);
    }

    @Test public void nothingChosenEverOutgrowsTheWidget() {
        for (int w : Fit.WIDTHS) for (int h : Fit.HEIGHTS) for (float t : TEXT) for (int mask = 0; mask < 256; mask++) {
            boolean subs = (mask & 64) != 0, taps = (mask & 128) != 0;
            Fit f = Fit.of(w, h, t, (mask & 1) != 0, (mask & 2) != 0, (mask & 4) != 0, (mask & 8) != 0, true,
                (mask & 16) != 0 ? 6 : 0, subs, taps, (mask & 32) != 0 ? 4 : 0, (mask & 3) == 3, false, 1f);
            if (f.low) continue;
            assertTrue(w + "x" + h + " at " + t + " mask " + mask + " uses " + used(f, t, subs, taps), used(f, t, subs, taps) <= h - 2 * Fit.PAD + 1);
        }
    }

    @Test public void moreRoomNeverShowsFewerRows() {
        for (float t : TEXT) {
            int before = 0;
            for (int h : Fit.HEIGHTS) {
                int rows = Fit.of(258, h, t, false, false, false, false, true, 9, true, true, 0, false, false, 1f).rows;
                assertTrue(rows >= before);
                before = rows;
            }
        }
    }

    @Test public void aRowYouCanPressIsAlwaysAFullTarget() {
        assertEquals(48f, Fit.rowHeight(1f, false, true), 0f);
        assertTrue(Fit.rowHeight(2f, true, true) >= 48f);
    }

    @Test public void padsKeepTheirFullSize() {
        for (int w : Fit.WIDTHS) {
            Fit f = Fit.of(w, 130, 1f, false, false, false, false, false, 0, false, false, 6, false, false, 1f);
            assertTrue(f.pads);
            assertTrue((w - 2 * Fit.PAD) / f.padCount >= Fit.TARGET - 4);
        }
    }

    @Test public void theSmallestSizeIsOneLine() {
        assertTrue(Fit.of(100, 40, 1f, true, true, true, true, true, 3, true, true, 3, true, true, 1f).low);
        assertFalse(Fit.of(100, 40, 1f, true, true, true, true, true, 3, true, true, 3, true, true, 1f).lowTwoLines);
    }

    @Test public void theLauncherTakesAtMostSixteenSizes() {
        assertTrue(Fit.WIDTHS.length * Fit.HEIGHTS.length <= 16);
    }
}

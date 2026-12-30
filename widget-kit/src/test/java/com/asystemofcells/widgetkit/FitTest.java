package com.asystemofcells.widgetkit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class FitTest {
    private static final float[] TEXT = {1f, 1.15f, 1.3f, 1.5f, 2f};

    private static Fit.Has has(int rows, int pads) { Fit.Has h = new Fit.Has(); h.rows = rows; h.pads = pads; return h; }

    private static float used(Fit f, float t, Fit.Has h) {
        return (f.head ? Fit.HEAD * t : 0) + (f.value ? Fit.VALUE * t : 0) + (f.title ? Fit.TITLE * t * f.titleLines : 0) + (f.bar ? Fit.BAR : 0)
            + f.rows * Fit.rowHeight(t, h.rowSubs, h.rowTaps) + f.bodyLines * Fit.LINE * t + (f.foot ? Fit.FOOT * t : 0)
            + (f.pads ? (f.padNames ? Fit.named(t) : Fit.PADS) : 0) + (f.artAbove ? f.artH : 0);
    }

    @Test public void nothingChosenEverOutgrowsTheWidget() {
        for (int w : Fit.WIDTHS) for (int h : Fit.HEIGHTS) for (float t : TEXT) for (int mask = 0; mask < 1024; mask++) {
            Fit.Has has = has((mask & 16) != 0 ? 6 : 0, (mask & 32) != 0 ? 4 : 0);
            has.value = (mask & 1) != 0; has.title = (mask & 2) != 0; has.body = (mask & 4) != 0; has.bar = (mask & 8) != 0;
            has.rowSubs = (mask & 64) != 0; has.rowTaps = (mask & 128) != 0; has.foot = (mask & 256) != 0; has.more = (mask & 512) != 0; has.art = (mask & 3) == 3;
            Fit f = Fit.of(w, h, t, has);
            if (f.low || f.gridCols > 0) continue;
            assertTrue(w + "x" + h + " at " + t + " mask " + mask + " uses " + used(f, t, has), used(f, t, has) <= h - 2 * Fit.PAD + 1);
        }
    }

    @Test public void moreRoomNeverShowsFewerRows() {
        for (float t : TEXT) {
            int before = 0;
            for (int h : Fit.HEIGHTS) {
                Fit.Has has = has(9, 0); has.more = has.rowSubs = has.rowTaps = true;
                int rows = Fit.of(258, h, t, has).rows;
                assertTrue(rows >= before);
                before = rows;
            }
        }
    }

    @Test public void theCountOfTheRestNeverCostsARow() {
        Fit.Has has = has(4, 0); has.more = has.rowSubs = has.rowTaps = true;
        Fit f = Fit.of(258, 200, 1f, has);
        assertEquals(3, f.rows, 0f);
        assertTrue(f.moreInHead && !f.foot);
        has.rows = has.rowsInAll = 3;
        f = Fit.of(258, 200, 1f, has);
        assertTrue(!f.moreInHead && !f.foot);
    }

    @Test public void aRowYouCanPressIsAlwaysAFullTarget() {
        assertEquals(48f, Fit.rowHeight(1f, false, true), 0f);
        assertTrue(Fit.rowHeight(2f, true, true) >= 48f);
    }

    @Test public void keysAloneFillTheWidgetAndKeepTheirFullSize() {
        for (int w : Fit.WIDTHS) for (int h : Fit.HEIGHTS) for (float t : TEXT) for (int n = 1; n <= 6; n++) {
            Fit f = Fit.of(w, h, t, has(0, n));
            if (h < 76) { assertTrue(f.low); continue; }
            assertTrue(f.pads && f.gridCols > 0 && f.padCount > 0);
            assertTrue((w - 2 * Fit.PAD) / f.gridCols >= Fit.TARGET - 2);
            float left = h - 2 * Fit.PAD - (f.head ? Fit.HEAD * t : 0);
            assertTrue(w + "x" + h + " " + n + " at " + t, left / f.gridRows >= Fit.TARGET);
        }
        Fit four = Fit.of(258, 200, 1f, has(0, 4));
        assertTrue(four.gridCols == 2 && four.gridRows == 2 && four.padNames);
        assertEquals(4, Fit.of(258, 76, 1f, has(0, 4)).gridCols, 0f);
    }

    @Test public void theMainKeyIsTheLastToGo() {
        assertEquals(1, Fit.keep(3, 1, 1)[0], 0f);
        int[] two = Fit.keep(3, 1, 2);
        assertTrue(two[0] == 1 && two[1] == 2);
        int[] all = Fit.keep(3, 1, 5);
        assertTrue(all.length == 3 && all[0] == 0);
        assertTrue(Fit.keep(2, 1, 2)[0] == 0 && Fit.keep(0, -1, 2).length == 0);
        assertEquals(0, Fit.keep(2, -1, 1)[0], 0f);
    }

    @Test public void oneRowSaysOneThingWithItsKeysBeside() {
        Fit.Has has = has(3, 3); has.value = has.title = has.body = has.bar = has.foot = has.rowTaps = true;
        Fit tiny = Fit.of(100, 40, 1f, has), row = Fit.of(258, 76, 1f, has), narrow = Fit.of(100, 76, 1f, has);
        assertTrue(tiny.low && !tiny.lowSecond && tiny.padCount == 0 && tiny.titleLines == 1);
        assertTrue(row.low && row.lowSecond && row.padCount == 2 && row.titleLines == 2);
        assertTrue(narrow.low && narrow.padCount == 0 && narrow.titleLines == 2);
        for (float t : TEXT) { Fit f = Fit.of(100, 76, t, has); assertTrue((Fit.TITLE * f.titleLines + (f.lowSecond ? Fit.LINE : 0)) * t <= 76); }
    }

    @Test public void aRealSizeFindsItsLayout() {
        assertEquals(100, Fit.under(Fit.WIDTHS, 130), 0f);
        assertEquals(258, Fit.under(Fit.WIDTHS, 257.4f), 0f);
        assertEquals(40, Fit.under(Fit.HEIGHTS, 20), 0f);
    }

    @Test public void theLauncherTakesAtMostSixteenSizes() {
        assertTrue(Fit.WIDTHS.length * Fit.HEIGHTS.length <= 16);
    }
}

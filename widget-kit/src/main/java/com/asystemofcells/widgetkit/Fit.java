package com.asystemofcells.widgetkit;

/**
 * What fits in a given size: arithmetic only, so it is tested without a phone.
 * All sizes are dp. Text heights grow with the reader's text size, so larger text means fewer lines, never cut ones.
 */
final class Fit {
    static final int PAD = 14;
    static final int HEAD = 22, FOOT = 20, VALUE = 42, TITLE = 23, LINE = 18, BAR = 16, PADS = 56, PADS_NAMED = 72, GAP = 6;
    static final int ROW_ONE = 26, ROW_TWO = 42, TARGET = 48;
    /** Under this height there is one line and one press. */
    static final int LOW = 76;

    /** The widths and heights a layout is made for. The launcher takes the largest that fits. At most 16 pairs are allowed. */
    static final int[] WIDTHS = {100, 190, 258};
    static final int[] HEIGHTS = {40, LOW, 130, 200, 300};

    boolean low, head, foot, value, title, bar, pads, padNames, artBeside, artAbove, artFills;
    boolean lowTwoLines;
    int bodyLines, titleLines, rows, padCount, artW, artH;

    static int min(int a, int b) { return Math.min(a, b); }

    static Fit of(int w, int h, float text, boolean hasValue, boolean hasTitle, boolean hasBody, boolean hasBar, boolean hasFoot,
                  int rows, boolean rowSubs, boolean rowTaps, int pads, boolean hasArt, boolean artFills, float artAspect) {
        Fit f = new Fit();
        float t = Math.max(1f, text);
        if (hasArt && artFills && h >= WidgetKit.ART_MIN_H && w >= 100) {
            f.artFills = true;
            f.artW = w; f.artH = h;
            return f;
        }
        if (h < LOW) {
            f.low = true;
            f.lowTwoLines = h - 8 >= (TITLE + LINE) * t;
            return f;
        }
        float left = h - 2 * PAD;
        int inner = w - 2 * PAD;
        f.head = left >= HEAD * t + min(hasTitle || hasValue || rows > 0 ? TITLE : PADS, PADS);
        if (f.head) left -= HEAD * t;

        if (hasArt && w >= 190) {
            f.artH = h - 2 * PAD - (f.head ? (int) (HEAD * t) : 0);
            f.artW = min((int) (f.artH * artAspect), (int) (inner * 0.44f));
            f.artBeside = f.artH >= 40;
            if (f.artBeside) inner -= f.artW + 12;
        }
        if (pads > 0) {
            int fits = Math.max(1, (inner + GAP) / (TARGET + GAP));
            int need = PADS;
            if (left >= need) {
                f.pads = true;
                f.padCount = min(pads, fits);
                boolean onlyPads = !hasValue && !hasTitle && rows == 0;
                boolean wide = inner / Math.max(1, f.padCount) >= 62;
                if (wide && left >= PADS_NAMED + (onlyPads ? 0 : TITLE * t) && t <= 1.3f) { f.padNames = true; need = PADS_NAMED; }
                left -= need;
            }
        }
        if (hasValue && left >= VALUE * t) { f.value = true; left -= VALUE * t; }
        if (hasTitle && left >= TITLE * t) { f.title = true; f.titleLines = 1; left -= TITLE * t; }
        if (hasBar && left >= BAR) { f.bar = true; left -= BAR; }
        boolean keepFoot = hasFoot && left >= (FOOT + (rows > 0 ? ROW_ONE : 0)) * t;
        if (keepFoot) left -= FOOT * t;
        if (rows > 0) {
            float rowH = rowHeight(t, rowSubs, rowTaps);
            f.rows = min(rows, (int) (left / rowH));
            left -= f.rows * rowH;
        }
        if (hasArt && !f.artBeside && w < 190 && left >= 56) {
            f.artAbove = true;
            f.artH = (int) left - 4;
            f.artW = min(inner, (int) (f.artH * artAspect));
            left = 0;
        }
        if (f.title && rows == 0 && left >= TITLE * t) { f.titleLines = 2; left -= TITLE * t; }
        if (hasBody) f.bodyLines = min(4, (int) (left / (LINE * t)));
        f.foot = keepFoot;
        return f;
    }

    static float rowHeight(float text, boolean subs, boolean taps) {
        float h = (subs ? ROW_TWO : ROW_ONE) * Math.max(1f, text);
        return taps ? Math.max(TARGET, h) : h;
    }

    /** How tall a layout must really be, so the launcher never picks one whose words no longer fit. */
    static int[] heights() { return HEIGHTS; }
}

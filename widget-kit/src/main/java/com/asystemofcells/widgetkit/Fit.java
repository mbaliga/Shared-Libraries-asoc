package com.asystemofcells.widgetkit;

/**
 * What fits in a given size: arithmetic only, so it is tested without a phone.
 * All sizes are dp. Text heights grow with the reader's text size, so larger text means fewer lines, never cut ones.
 */
final class Fit {
    static final int PAD = 14;
    static final int HEAD = 22, FOOT = 20, VALUE = 42, TITLE = 23, LINE = 18, BAR = 16, PADS = 56, GAP = 6;
    static final int ROW_ONE = 26, ROW_TWO = 42, TARGET = 48;
    /** Under this height there is one thing to say, in a line or two, with the keys beside it. */
    static final int LOW = 130;

    /** The widths and heights a layout is made for. The launcher takes the largest that fits. At most 16 pairs are allowed. */
    static final int[] WIDTHS = {100, 190, 258};
    static final int[] HEIGHTS = {40, 76, 130, 200, 300};

    /** What a face has, without a word of it. */
    static final class Has {
        boolean value, title, body, bar, foot, more, rowSubs, rowTaps, art, artFills;
        int rows, rowsInAll, pads;
        float artAspect = 1f;
    }

    boolean low, head, foot, moreInHead, value, title, bar, pads, padNames, artBeside, artAbove, artFills;
    boolean lowSecond;
    int bodyLines, titleLines, rows, padCount, artW, artH;
    /** Keys alone: how they are laid out. 0 columns when there is something else to say. */
    int gridCols, gridRows;

    /** The largest step that fits in {@code room}, or the smallest step. */
    static int under(int[] steps, float room) {
        int best = steps[0];
        for (int s : steps) if (s <= room + 1) best = s;
        return best;
    }

    static int min(int a, int b) { return Math.min(a, b); }

    static Fit of(int w, int h, float text, Has has) {
        Fit f = new Fit();
        float t = Math.max(1f, text);
        if (has.art && has.artFills && h >= WidgetKit.ART_MIN_H && w >= 100) {
            f.artFills = true;
            f.artW = w; f.artH = h;
            return f;
        }
        int inner = w - 2 * PAD;
        boolean onlyPads = has.pads > 0 && !has.value && !has.title && !has.body && has.rows == 0 && !has.art && !has.bar;
        if (onlyPads && h >= TARGET + 2 * PAD) return grid(f, inner, h - 2 * PAD, t, has.pads);
        if (h < LOW) {
            f.low = true;
            f.titleLines = h - 12 >= (2 * TITLE + LINE) * t ? 2 : 1;
            f.lowSecond = h - 8 >= (TITLE + LINE) * t;
            // A key takes 48dp of the line; the words keep at least 100.
            f.padCount = min(has.pads, w < 190 ? 0 : Math.max(1, (inner - 130) / TARGET));
            return f;
        }
        float left = h - 2 * PAD;
        f.head = left >= HEAD * t + min(has.title || has.value || has.rows > 0 ? TITLE : PADS, PADS);
        if (f.head) left -= HEAD * t;

        if (has.art && !has.artFills && w >= 190) {
            f.artH = h - 2 * PAD - (f.head ? (int) (HEAD * t) : 0);
            f.artW = min((int) (f.artH * has.artAspect), (int) (inner * 0.44f));
            f.artBeside = f.artH >= 40;
            if (f.artBeside) inner -= f.artW + 12;
        }
        if (has.pads > 0 && left >= PADS) {
            f.pads = true;
            f.padCount = min(has.pads, Math.max(1, (inner + GAP) / (TARGET + GAP)));
            int named = named(t);
            f.padNames = inner / f.padCount >= 62 && t <= 1.3f && left >= named + TITLE * t;
            left -= f.padNames ? named : PADS;
        }
        if (has.value && left >= VALUE * t) { f.value = true; left -= VALUE * t; }
        if (has.title && left >= TITLE * t) { f.title = true; f.titleLines = 1; left -= TITLE * t; }
        if (has.bar && left >= BAR) { f.bar = true; left -= BAR; }
        float rowH = rowHeight(t, has.rowSubs, has.rowTaps);
        f.foot = has.foot && left >= FOOT * t + (has.rows > 0 ? rowH : 0);
        if (f.foot) left -= FOOT * t;
        if (has.rows > 0) {
            f.rows = min(has.rows, (int) (left / rowH));
            if (has.more && !f.foot && f.rows > 0 && f.rows < Math.max(has.rows, has.rowsInAll)) {
                // "+3 more" gets a line only when that line would not have held another row.
                if (left - f.rows * rowH >= FOOT * t) { f.foot = true; left -= FOOT * t; }
                else f.moreInHead = f.head && w >= 190;
            }
            left -= f.rows * rowH;
        }
        if (has.art && !has.artFills && w < 190) {
            float words = has.body && !f.title && !f.value ? LINE * t : 0;
            if (left - words >= 48) {
                f.artAbove = true;
                f.artH = (int) (left - words) - 4;
                f.artW = min(inner, (int) (f.artH * has.artAspect));
                left = words;
            }
        }
        if (f.title && has.rows == 0 && left >= TITLE * t) { f.titleLines = 2; left -= TITLE * t; }
        if (has.body) f.bodyLines = min(4, (int) (left / (LINE * t)));
        return f;
    }

    /** Keys and nothing else fill the widget: as few across as leaves every one a full target. */
    private static Fit grid(Fit f, int inner, float left, float t, int pads) {
        if (left >= HEAD * t + 2 * 60) { f.head = true; left -= HEAD * t; }
        int across = Math.max(1, (inner + GAP) / (TARGET + GAP)), down = Math.max(1, (int) ((left + GAP) / (64 + GAP)));
        int cols = 1;
        while (cols < across && (pads + cols - 1) / cols > down) cols++;
        f.pads = true;
        f.gridCols = min(cols, pads);
        f.gridRows = min(down, (pads + cols - 1) / cols);
        f.padCount = min(pads, f.gridCols * f.gridRows);
        f.padNames = inner / f.gridCols >= 62 && t <= 1.5f && (left - (f.gridRows - 1) * GAP) / f.gridRows >= 32 + 16 * t;
        return f;
    }

    static int named(float t) { return Math.max(PADS, (int) Math.ceil(39 + 17 * t)); }

    static float rowHeight(float text, boolean subs, boolean taps) {
        float h = (subs ? ROW_TWO : ROW_ONE) * Math.max(1f, text);
        return taps ? Math.max(TARGET, h) : h;
    }

    /**
     * Which keys stay when they don't all fit: the main one, then those after it, then those before it. In their own order.
     * @param main the main key's place, or -1
     */
    static int[] keep(int all, int main, int count) {
        count = min(all, count);
        boolean[] on = new boolean[all];
        int from = Math.max(0, main), left = count;
        for (int i = from; i < all && left > 0; i++, left--) on[i] = true;
        for (int i = from - 1; i >= 0 && left > 0; i--, left--) on[i] = true;
        int[] out = new int[count];
        for (int i = 0, n = 0; i < all; i++) if (on[i]) out[n++] = i;
        return out;
    }
}

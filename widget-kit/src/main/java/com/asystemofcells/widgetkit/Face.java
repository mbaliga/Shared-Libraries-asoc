package com.asystemofcells.widgetkit;

import android.app.PendingIntent;
import java.util.ArrayList;
import java.util.List;

/**
 * What one widget has to say, with no thought of size. {@link WidgetKit} decides what fits.
 * Every field is optional except {@link #label}. Text is shown as given, so it comes from the app's own string resources.
 */
public final class Face {
    /** The quiet name at the top: what this widget is. */
    public String label = "";
    /** When this was true, such as "14:05". Shown at every size that has a top line. */
    public String asOf = "";
    /** One large figure, and the few words that follow it. */
    public String value = "";
    public String unit = "";
    /** One line that matters most, then up to a few lines under it. */
    public String title = "";
    /** The title opens with a number, as in "6 unread": where there is room the number is drawn large. See {@link #figure}. */
    public boolean figure;
    public String body = "";
    /** A closing line, shown only when there is room. */
    public String foot = "";
    /** A drawable shown beside the words at the smallest size. 0 for none. */
    public int glyph;
    /** 0 to 100, or -1 for no bar. */
    public int progress = -1;
    public final List<Row> rows = new ArrayList<>();
    public final List<Pad> pads = new ArrayList<>();
    /** How many rows exist in all, when the app passes fewer than it has. */
    public int rowsInAll;
    /** "+%d more", used when rows don't all fit. */
    public String moreFormat = "";
    /** A drawing. It is never the only carrier of a fact: {@link #says} speaks for it. */
    public Art art;
    /** True: the drawing is the widget, edge to edge, from {@link WidgetKit#ART_MIN_H} dp tall. */
    public boolean artFills;
    /** What a screen reader says for the whole widget. Left empty, it is made from the words above. */
    public String says = "";
    /** Where a press on anything that isn't a row or a pad goes. */
    public PendingIntent tap;

    public Face label(String s) { label = nn(s); return this; }
    public Face asOf(String s) { asOf = nn(s); return this; }
    public Face value(String v, String u) { value = nn(v); unit = nn(u); return this; }
    public Face title(String s) { title = nn(s); return this; }
    /** Draw the number that opens the title large. For counts and lengths, never for a name someone else chose. */
    public Face figure() { figure = true; return this; }
    public Face body(String s) { body = nn(s); return this; }
    public Face foot(String s) { foot = nn(s); return this; }
    public Face glyph(int id) { glyph = id; return this; }
    public Face progress(int p) { progress = Math.max(-1, Math.min(100, p)); return this; }
    public Face row(Row r) { rows.add(r); return this; }
    public Face pad(Pad p) { pads.add(p); return this; }
    public Face more(int inAll, String format) { rowsInAll = inAll; moreFormat = nn(format); return this; }
    public Face art(Art a) { art = a; return this; }
    public Face fill(Art a) { art = a; artFills = true; return this; }
    public Face says(String s) { says = nn(s); return this; }
    public Face tap(PendingIntent p) { tap = p; return this; }

    String spoken() {
        if (!says.isEmpty()) return says;
        StringBuilder b = new StringBuilder(label);
        for (String s : new String[] {value.isEmpty() ? "" : (value + " " + unit).trim(), title, body, foot, asOf}) {
            if (!s.isEmpty()) b.append(b.length() == 0 ? "" : ". ").append(s);
        }
        return b.toString();
    }

    /** "1,284 blocked" as {"1,284", "blocked"}, or null when it doesn't open with a number or is only a number. */
    static String[] split(String s) {
        int i = 0;
        while (i < s.length() && (Character.isDigit(s.charAt(i)) || (i > 0 && ".,'".indexOf(s.charAt(i)) >= 0 && i + 1 < s.length() && Character.isDigit(s.charAt(i + 1))))) i++;
        if (i == 0 || i >= s.length() || !Character.isWhitespace(s.charAt(i)) && !Character.isSpaceChar(s.charAt(i))) return null;
        return new String[] {s.substring(0, i), s.substring(i + 1).trim()};
    }

    static String nn(String s) { return s == null ? "" : s; }

    /** One line of a list. */
    public static final class Row {
        public final String title;
        public final String sub;
        public final String trail;
        /** A drawable, tinted like the text, that carries state by its shape. 0 for none. */
        public final int glyph;
        public final PendingIntent tap;

        public Row(String title, String sub, String trail, int glyph, PendingIntent tap) {
            this.title = nn(title); this.sub = nn(sub); this.trail = nn(trail); this.glyph = glyph; this.tap = tap;
        }
    }

    /** One button: a picture and its name. The name is shown when there is room and always spoken. */
    public static final class Pad {
        public final int icon;
        public final String name;
        public final PendingIntent tap;
        /** The one press this widget is for: it takes the accent. */
        public final boolean main;

        public Pad(int icon, String name, boolean main, PendingIntent tap) {
            this.icon = icon; this.name = nn(name); this.main = main; this.tap = tap;
        }
        public Pad(int icon, String name, PendingIntent tap) { this(icon, name, false, tap); }
    }
}

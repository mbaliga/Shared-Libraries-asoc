package com.asystemofcells.widgetkit;

import android.app.Activity;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.ComponentCallbacks;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.format.DateFormat;
import android.util.SizeF;
import android.view.Gravity;
import android.view.View;
import android.widget.RemoteViews;
import java.util.Calendar;
import java.util.Date;
import java.util.HashMap;
import java.util.Map;

/** Turns a {@link Face} into views any launcher can show, at every size, in light and dark. */
public final class WidgetKit {
    /** A drawing that is the whole widget takes over from this height. Under it, the words do the work. */
    public static final int ART_MIN_H = 96;
    private static final int SIDE_W = 60;

    private WidgetKit() { }

    /** Draw {@code face} for one placed widget. */
    public static RemoteViews render(Context c, Face face, Bundle options) {
        if (Build.VERSION.SDK_INT >= 31) {
            Map<SizeF, RemoteViews> all = new HashMap<>();
            Paints paints = new Paints(c);
            paints.real(options);
            for (int w : Fit.WIDTHS) for (int h : Fit.HEIGHTS) all.put(new SizeF(w, h), one(c, face, w, h, paints));
            return new RemoteViews(all);
        }
        // Older phones ask for one size at a time. A portrait phone shows the narrow width and the tall height.
        int w = options == null ? 0 : options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH);
        int h = options == null ? 0 : options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT);
        return one(c, face, w > 0 ? w : 258, h > 0 ? h : 130, new Paints(c));
    }

    private static RemoteViews one(Context c, Face f, int w, int h, Paints paints) {
        float text = c.getResources().getConfiguration().fontScale;
        // On a narrow widget "as of" has no place at the top, so it closes the widget instead.
        String closing = f.foot.isEmpty() && w < 190 ? f.asOf : f.foot;
        // On a narrow widget a long number would push its words out, so it stays a title.
        String[] figure = f.figure && f.value.isEmpty() && (w >= 190 || f.title.length() <= 11) ? Face.split(f.title) : null;
        String value = figure == null ? f.value : figure[0], unit = figure == null ? f.unit : figure[1], title = figure == null ? f.title : "";
        Fit.Has has = new Fit.Has();
        has.value = !value.isEmpty(); has.title = !title.isEmpty(); has.body = !f.body.isEmpty(); has.bar = f.progress >= 0;
        has.foot = !closing.isEmpty(); has.more = !f.moreFormat.isEmpty();
        has.rows = f.rows.size(); has.rowsInAll = f.rowsInAll; has.pads = f.pads.size();
        for (Face.Row r : f.rows) { has.rowSubs |= !r.sub.isEmpty(); has.rowTaps |= r.tap != null; }
        has.art = f.art != null; has.artFills = f.artFills; has.artAspect = f.art == null ? 1f : f.art.aspect();
        Fit fit = Fit.of(w, h, text, has);
        if (figure != null && !fit.low && !fit.value) {      // no room for a large number: say it as a title
            value = unit = ""; title = f.title; has.value = false; has.title = true;
            fit = Fit.of(w, h, text, has);
        }
        int main = -1;
        for (int i = 0; i < f.pads.size() && main < 0; i++) if (f.pads.get(i).main) main = i;
        int[] keys = Fit.keep(f.pads.size(), main, fit.padCount);
        String pkg = c.getPackageName();

        if (fit.artFills) {
            RemoteViews v = new RemoteViews(pkg, R.layout.wk_fill);
            boolean side = !f.pads.isEmpty() && h >= 130 && w >= 190;
            // Drawn at the shape the launcher really gives it, when it has said so. Otherwise cropped a little, never stretched.
            int[] real = paints.shape(w, h);
            paints.put(v, R.id.wk_art, f.art, real[0] - (side ? SIDE_W : 0), real[1]);
            finish(v, f);
            v.removeAllViews(R.id.wk_side);
            if (side) for (Face.Pad p : f.pads) v.addView(R.id.wk_side, pad(pkg, p, R.layout.wk_pad_side, false));
            v.setViewVisibility(R.id.wk_side, side ? View.VISIBLE : View.GONE);
            return v;
        }
        if (fit.low) {
            RemoteViews v = new RemoteViews(pkg, R.layout.wk_low);
            String first = firstOf((f.value + " " + f.unit).trim(), f.title, f.rows.isEmpty() ? "" : f.rows.get(0).title, f.label);
            int others = f.value.isEmpty() && f.title.isEmpty() && !f.rows.isEmpty() ? Math.max(f.rowsInAll, f.rows.size()) - 1 : 0;
            String after = others > 0 && has.more ? String.format(f.moreFormat, others) : f.asOf;
            String second = first.equals(f.label) ? firstOf(f.body, f.asOf) : after.isEmpty() || w < 190 ? f.label : f.label + " · " + after;
            v.setTextViewText(R.id.wk_title, first);
            v.setInt(R.id.wk_title, "setMaxLines", fit.titleLines);
            text(v, R.id.wk_text, fit.lowSecond ? second : "");
            if (f.glyph != 0 && w >= 190) v.setImageViewResource(R.id.wk_glyph, f.glyph); else v.setViewVisibility(R.id.wk_glyph, View.GONE);
            v.removeAllViews(R.id.wk_end);
            v.setViewVisibility(R.id.wk_end, keys.length > 0 ? View.VISIBLE : View.GONE);
            for (int i : keys) v.addView(R.id.wk_end, pad(pkg, f.pads.get(i), R.layout.wk_pad_end, false));
            finish(v, f);
            return v;
        }
        if (fit.gridCols > 0) {
            RemoteViews v = new RemoteViews(pkg, R.layout.wk_keys);
            text(v, R.id.wk_label, fit.head ? f.label : "");
            v.removeAllViews(R.id.wk_grid);
            for (int r = 0; r < fit.gridRows; r++) {
                RemoteViews line = new RemoteViews(pkg, R.layout.wk_keys_row);
                for (int k = r * fit.gridCols; k < Math.min(keys.length, (r + 1) * fit.gridCols); k++) {
                    line.addView(R.id.wk_keys_row, pad(pkg, f.pads.get(keys[k]), (k + r) % 2 == 0 ? R.layout.wk_pad_a_tall : R.layout.wk_pad_b_tall, fit.padNames));
                }
                v.addView(R.id.wk_grid, line);
            }
            finish(v, f);
            return v;
        }

        RemoteViews v = new RemoteViews(pkg, R.layout.wk_root);
        int hidden = Math.max(f.rowsInAll, f.rows.size()) - fit.rows;
        String more = hidden > 0 && fit.rows > 0 && has.more ? String.format(f.moreFormat, hidden) : "";
        v.setViewVisibility(R.id.wk_head, fit.head ? View.VISIBLE : View.GONE);
        v.setTextViewText(R.id.wk_label, f.label);
        text(v, R.id.wk_asof, w < 190 ? "" : !f.asOf.isEmpty() ? f.asOf : fit.moreInHead ? more : "");
        v.removeAllViews(R.id.wk_stack);
        // A list starts at the top; anything else rests in the middle.
        v.setInt(R.id.wk_stack, "setGravity", fit.rows > 0 ? Gravity.TOP : Gravity.CENTER_VERTICAL);
        if (fit.artBeside) paints.put(v, R.id.wk_art, f.art, fit.artW, fit.artH);
        else v.setViewVisibility(R.id.wk_art, View.GONE);
        if (fit.artAbove) {
            RemoteViews a = new RemoteViews(pkg, R.layout.wk_part_art);
            paints.put(a, R.id.wk_art_above, f.art, fit.artW, fit.artH);
            v.addView(R.id.wk_stack, a);
        }
        if (fit.value) {
            RemoteViews p = new RemoteViews(pkg, R.layout.wk_part_value);
            p.setTextViewText(R.id.wk_value, value);
            text(p, R.id.wk_unit, unit);
            v.addView(R.id.wk_stack, p);
        }
        if (fit.title) {
            RemoteViews p = new RemoteViews(pkg, R.layout.wk_part_title);
            p.setTextViewText(R.id.wk_title, title);
            p.setInt(R.id.wk_title, "setMaxLines", fit.titleLines);
            v.addView(R.id.wk_stack, p);
        }
        if (fit.bar) {
            RemoteViews p = new RemoteViews(pkg, R.layout.wk_part_bar);
            p.setProgressBar(R.id.wk_bar, 100, f.progress, false);
            v.addView(R.id.wk_stack, p);
        }
        for (int i = 0; i < fit.rows; i++) v.addView(R.id.wk_stack, row(pkg, f.rows.get(i), has.rowTaps, has.rowSubs, w < 190));
        if (fit.bodyLines > 0) {
            RemoteViews p = new RemoteViews(pkg, R.layout.wk_part_text);
            p.setTextViewText(R.id.wk_text, f.body);
            p.setInt(R.id.wk_text, "setMaxLines", fit.bodyLines);
            v.addView(R.id.wk_stack, p);
        }
        v.removeAllViews(R.id.wk_pads);
        v.setViewVisibility(R.id.wk_pads, fit.pads ? View.VISIBLE : View.GONE);
        for (int i = 0; i < keys.length; i++) v.addView(R.id.wk_pads, pad(pkg, f.pads.get(keys[i]), i % 2 == 0 ? R.layout.wk_pad_a : R.layout.wk_pad_b, fit.padNames));
        text(v, R.id.wk_foot, !fit.foot ? "" : firstOf(closing, more));
        finish(v, f);
        return v;
    }

    private static RemoteViews row(String pkg, Face.Row r, boolean target, boolean subs, boolean narrow) {
        RemoteViews v = new RemoteViews(pkg, target ? R.layout.wk_part_row_tap : R.layout.wk_part_row);
        v.setTextViewText(R.id.wk_row_title, r.title);
        text(v, R.id.wk_row_sub, subs ? r.sub : "");
        // On a narrow list the name comes first; the ending is still spoken.
        text(v, R.id.wk_row_trail, narrow && !r.sub.isEmpty() && r.title.length() + r.trail.length() > 10 ? "" : r.trail);
        if (r.glyph != 0) v.setImageViewResource(R.id.wk_row_glyph, r.glyph); else v.setViewVisibility(R.id.wk_row_glyph, View.GONE);
        if (r.tap != null) {
            v.setOnClickPendingIntent(R.id.wk_row, r.tap);
            v.setContentDescription(R.id.wk_row, r.title + (r.sub.isEmpty() ? "" : ", " + r.sub) + (r.trail.isEmpty() ? "" : ", " + r.trail));
        }
        return v;
    }

    private static RemoteViews pad(String pkg, Face.Pad p, int layout, boolean named) {
        RemoteViews v = new RemoteViews(pkg, layout);
        v.setImageViewResource(R.id.wk_pad_icon, p.icon);
        v.setContentDescription(R.id.wk_pad, p.name);
        // The round keys carry their disc on the picture; the box around it is only the 48dp a finger needs.
        if (layout == R.layout.wk_pad_side) {
            if (p.main) v.setInt(R.id.wk_pad_icon, "setBackgroundResource", R.drawable.wk_round_main);
        } else if (layout == R.layout.wk_pad_end) {
            if (p.main) { v.setInt(R.id.wk_pad_icon, "setBackgroundResource", R.drawable.wk_end_main); v.setInt(R.id.wk_pad_icon, "setColorFilter", 0xFF07070A); }
        } else {
            text(v, R.id.wk_pad_name, named ? p.name : "");
            if (p.main) {
                v.setInt(R.id.wk_pad, "setBackgroundResource", R.drawable.wk_pad_main);
                v.setTextColor(R.id.wk_pad_name, 0xFF07070A);
                v.setInt(R.id.wk_pad_icon, "setColorFilter", 0xFF07070A);
            }
        }
        if (p.tap != null) v.setOnClickPendingIntent(R.id.wk_pad, p.tap);
        return v;
    }

    private static void finish(RemoteViews v, Face f) {
        v.setContentDescription(android.R.id.background, f.spoken());
        if (f.tap != null) v.setOnClickPendingIntent(android.R.id.background, f.tap);
    }

    private static void text(RemoteViews v, int id, String s) {
        v.setTextViewText(id, s);
        v.setViewVisibility(id, s.isEmpty() ? View.GONE : View.VISIBLE);
    }

    private static String firstOf(String... all) {
        for (String s : all) if (s != null && !s.isEmpty()) return s;
        return "";
    }

    /** Draws each picture once per shape and shares it between sizes, so a widget stays far under the system's memory limit. */
    private static final class Paints {
        private final float dp;
        private final Map<String, Bitmap> made = new HashMap<>();
        private final boolean nightNow;
        private java.util.List<SizeF> sizes = java.util.Collections.emptyList();

        /** The sizes the launcher holds this widget at: usually one upright and one held sideways. */
        void real(Bundle options) {
            java.util.List<SizeF> l = options == null ? null : options.getParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES);
            if (l != null) sizes = l;
        }

        /** The real size that will use the layout made for {@code w} by {@code h}, or that size itself. */
        int[] shape(int w, int h) {
            for (SizeF s : sizes) if (Fit.under(Fit.WIDTHS, s.getWidth()) == w && Fit.under(Fit.HEIGHTS, s.getHeight()) == h) return new int[] {Math.round(s.getWidth()), Math.round(s.getHeight())};
            return new int[] {w, h};
        }

        Paints(Context c) {
            // Two pixels a dp is sharp enough for a widget and a third of the memory of a dense screen.
            dp = Math.min(2f, c.getResources().getDisplayMetrics().density);
            nightNow = isNight(c);
        }

        void put(RemoteViews v, int id, Art art, int w, int h) {
            v.setViewVisibility(id, View.VISIBLE);
            if (Build.VERSION.SDK_INT >= 31 && art.differsAtNight()) {
                v.setIcon(id, "setImageIcon", Icon.createWithBitmap(make(art, w, h, false)), Icon.createWithBitmap(make(art, w, h, true)));
            } else v.setImageViewBitmap(id, make(art, w, h, art.differsAtNight() && nightNow));
        }

        private Bitmap make(Art art, int w, int h, boolean night) {
            // Rounded to steps of 24dp, so near sizes share one picture.
            int sh = Math.max(24, Math.round(h / 24f) * 24), sw = Math.max(24, Math.round(w * (sh / (float) h)));
            String key = sw + "x" + sh + night;
            Bitmap b = made.get(key);
            if (b == null) {
                b = Bitmap.createBitmap(Math.round(sw * dp), Math.round(sh * dp), Bitmap.Config.ARGB_8888);
                art.draw(new Canvas(b), b.getWidth(), b.getHeight(), dp, night);
                made.put(key, b);
            }
            return b;
        }
    }

    public static boolean isNight(Context c) {
        return (c.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    /** "Tue 14:05" this week, "3 Nov" before that. The day is always there: a widget can stand unchanged past midnight. */
    public static String when(Context c, long at) {
        if (at <= 0) return "";
        Calendar then = Calendar.getInstance();
        then.setTimeInMillis(at);
        long days = (System.currentTimeMillis() - at) / 86400000L;
        if (days >= 0 && days < 6) return DateFormat.format("EEE", then) + " " + DateFormat.getTimeFormat(c).format(new Date(at));
        return DateFormat.format(DateFormat.getBestDateTimePattern(c.getResources().getConfiguration().getLocales().get(0), "dMMM"), then).toString();
    }

    /** Opens a screen of the app. {@code what} tells two presses apart and reaches the screen as the extra "widget_open". */
    public static PendingIntent open(Context c, Class<? extends Activity> screen, String what) {
        Intent i = new Intent(c, screen).setAction(Intent.ACTION_VIEW).setData(Uri.fromParts("widget", what, null))
            .putExtra(EXTRA_OPEN, what).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(c, what.hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
    public static final String EXTRA_OPEN = "widget_open";

    /** What a widget press asked this screen for, or null. Reopening the app from the recent apps list repeats the old intent, so that is not a press. */
    public static String opened(Intent i) {
        if (i == null || !Intent.ACTION_VIEW.equals(i.getAction()) || (i.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return null;
        return i.getStringExtra(EXTRA_OPEN);
    }

    /** Redraw every placed widget of these kinds. Cheap when none is placed: nothing is read or drawn. */
    @SafeVarargs
    public static void refresh(Context c, Class<? extends KitWidget>... kinds) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        if (m == null) return;
        for (Class<? extends KitWidget> k : kinds) {
            int[] ids = m.getAppWidgetIds(new ComponentName(c, k));
            if (ids != null && ids.length > 0) {
                c.sendBroadcast(new Intent(c, k).setAction(AppWidgetManager.ACTION_APPWIDGET_UPDATE).putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids));
            }
        }
    }

    /**
     * Android 15 and later: hand the launcher a live picture of each widget for its widget list, once per app version.
     * Call off the main thread when the app starts. Older phones use the picture in the info file.
     */
    @SafeVarargs
    public static void offerPreviews(Context c, Class<? extends KitWidget>... kinds) {
        if (Build.VERSION.SDK_INT < 35) return;
        try {
            long version = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).getLongVersionCode();
            android.content.SharedPreferences p = c.getSharedPreferences("widget_kit_previews", Context.MODE_PRIVATE);
            if (p.getLong("version", -1) == version) return;
            AppWidgetManager m = AppWidgetManager.getInstance(c);
            // By name, so an app that still compiles against an older Android can use this file.
            java.lang.reflect.Method set = AppWidgetManager.class.getMethod("setWidgetPreview", ComponentName.class, int.class, RemoteViews.class);
            boolean all = true;
            for (Class<? extends KitWidget> k : kinds) {
                Face f = k.getDeclaredConstructor().newInstance().sample(c);
                if (f != null) all &= Boolean.TRUE.equals(set.invoke(m, new ComponentName(c, k), android.appwidget.AppWidgetProviderInfo.WIDGET_CATEGORY_HOME_SCREEN, render(c, f, null)));
            }
            if (all) p.edit().putLong("version", version).apply();      // the system limits how often this may be called; try again next start
        } catch (Exception e) { android.util.Log.w("widget-kit", "no live previews", e); }
    }

    /** Is any widget of these kinds on a home screen? Ask before doing work only a widget needs. */
    @SafeVarargs
    public static boolean placed(Context c, Class<? extends KitWidget>... kinds) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        if (m == null) return false;
        for (Class<? extends KitWidget> k : kinds) {
            int[] ids = m.getAppWidgetIds(new ComponentName(c, k));
            if (ids != null && ids.length > 0) return true;
        }
        return false;
    }

    /** Call once from the Application: redraws when the reader changes their text size, which moves what fits. */
    @SafeVarargs
    public static void followTextSize(Context app, Class<? extends KitWidget>... kinds) {
        final float[] last = {app.getResources().getConfiguration().fontScale};
        app.registerComponentCallbacks(new ComponentCallbacks() {
            @Override public void onConfigurationChanged(Configuration now) {
                if (now.fontScale != last[0]) { last[0] = now.fontScale; refresh(app, kinds); }
            }
            @Override public void onLowMemory() { }
        });
    }
}

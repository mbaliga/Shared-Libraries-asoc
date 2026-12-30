package com.asystemofcells.widgetkit;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * A widget. Say what it shows in {@link #face} and nothing else: drawing, sizes, threads and errors are handled here.
 * The app calls {@link WidgetKit#refresh} when its data changes. There is no timer and no alarm.
 */
public abstract class KitWidget extends AppWidgetProvider {
    private static final ExecutorService DRAW = Executors.newSingleThreadExecutor(r -> new Thread(r, "widget-kit"));

    /** Off the main thread. Read only what the app has already stored: a broadcast has about ten seconds. */
    protected abstract Face face(Context c, int widgetId);

    /** The same widget with made-up content, for the launcher's widget list. Null keeps the picture named in the info file. */
    protected Face sample(Context c) { return null; }

    /** What to say when {@link #face} fails. */
    protected abstract Face trouble(Context c);

    @Override public void onReceive(Context c, Intent i) {
        String a = i.getAction();
        if (Intent.ACTION_LOCALE_CHANGED.equals(a) || Intent.ACTION_TIMEZONE_CHANGED.equals(a) || Intent.ACTION_TIME_CHANGED.equals(a) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)) {
            AppWidgetManager m = AppWidgetManager.getInstance(c);
            onUpdate(c, m, m.getAppWidgetIds(new ComponentName(c, getClass())));
        } else super.onReceive(c, i);
    }

    @Override public void onUpdate(Context c, AppWidgetManager m, int[] ids) {
        if (ids == null || ids.length == 0) return;
        final PendingResult done = goAsync();
        final Context app = c.getApplicationContext();
        DRAW.execute(() -> {
            try {
                // Any app can send this broadcast, so draw only widgets that are really this kind.
                ComponentName me = new ComponentName(app, getClass());
                for (int id : ids) {
                    android.appwidget.AppWidgetProviderInfo info = m.getAppWidgetInfo(id);
                    if (info != null && me.equals(info.provider)) draw(app, m, id);
                }
            } finally { if (done != null) done.finish(); }
        });
    }

    private void draw(Context c, AppWidgetManager m, int id) {
        Bundle size = m.getAppWidgetOptions(id);
        try {
            m.updateAppWidget(id, WidgetKit.render(c, face(c, id), size));
        } catch (Exception e) {
            Log.w("widget-kit", getClass().getSimpleName() + " could not draw", e);
            try { m.updateAppWidget(id, WidgetKit.render(c, trouble(c), size)); } catch (Exception ignored) { }
        }
    }

    @Override public void onAppWidgetOptionsChanged(Context c, AppWidgetManager m, int id, Bundle options) {
        if (Build.VERSION.SDK_INT < 31) onUpdate(c, m, new int[] {id});      // from 31 the launcher already holds every size
    }

    @Override public void onDeleted(Context c, int[] ids) { WidgetSwitch.forget(c, ids); }
}

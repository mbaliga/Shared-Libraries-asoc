package com.asystemofcells.widgetkit;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProviderInfo;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;

/**
 * One on or off choice kept by one placed widget, such as "show the titles". Off until pressed, because a home screen is
 * seen by whoever holds the phone. The file "widget_kit" holds only widget numbers, so leave it out of backups.
 */
public final class WidgetSwitch extends BroadcastReceiver {
    private static final String FILE = "widget_kit";

    public static boolean on(Context c, int id, String key) { return prefs(c).getBoolean(id + ":" + key, false); }

    /** A press that turns {@code key} on or off for this widget and redraws it. */
    public static PendingIntent press(Context c, int id, String key) {
        Intent i = new Intent(c, WidgetSwitch.class).setData(Uri.fromParts("widget", id + ":" + key, null)).putExtra("id", id).putExtra("key", key);
        return PendingIntent.getBroadcast(c, id, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static void forget(Context c, int[] ids) {
        SharedPreferences p = prefs(c);
        SharedPreferences.Editor e = p.edit();
        for (String k : p.getAll().keySet()) for (int id : ids) if (k.startsWith(id + ":")) e.remove(k);
        e.apply();
    }

    @Override public void onReceive(Context c, Intent i) {
        int id = i.getIntExtra("id", 0);
        String key = i.getStringExtra("key");
        if (id == 0 || key == null) return;
        prefs(c).edit().putBoolean(id + ":" + key, !on(c, id, key)).commit();
        AppWidgetProviderInfo info = AppWidgetManager.getInstance(c).getAppWidgetInfo(id);
        if (info != null) c.sendBroadcast(new Intent(AppWidgetManager.ACTION_APPWIDGET_UPDATE).setComponent(info.provider).putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, new int[] {id}));
    }

    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences(FILE, Context.MODE_PRIVATE); }
}

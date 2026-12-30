package com.asystemofcells.widgetkit;

import android.content.Context;
import android.util.AtomicFile;
import android.util.Log;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * The few facts an app leaves for its widgets, for apps whose data a broadcast can't reach (a web page's storage, a locked
 * database). One small file, kept on this phone and out of backups. It holds what a widget shows and nothing more.
 */
public final class Snapshot {
    static final int MOST = 64 * 1024;

    private Snapshot() { }

    /** False when the text is too long or isn't JSON; the last good file stays. */
    public static boolean write(Context c, String name, String json) {
        byte[] b = json.getBytes(StandardCharsets.UTF_8);
        if (b.length > MOST) return false;
        AtomicFile f = file(c, name);
        FileOutputStream out = null;
        try {
            new JSONObject(json);
            out = f.startWrite();
            out.write(b);
            f.finishWrite(out);
            return true;
        } catch (Exception e) {
            if (out != null) f.failWrite(out);
            Log.w("widget-kit", "snapshot " + name + " not kept", e);
            return false;
        }
    }

    /** Null when the app has never written one. */
    public static JSONObject read(Context c, String name) {
        try { return new JSONObject(new String(file(c, name).readFully(), StandardCharsets.UTF_8)); } catch (Exception e) { return null; }
    }

    public static void forget(Context c, String name) { file(c, name).delete(); }

    private static AtomicFile file(Context c, String name) {
        File dir = new File(c.getNoBackupFilesDir(), "widgets");
        dir.mkdirs();
        return new AtomicFile(new File(dir, name + ".json"));
    }
}

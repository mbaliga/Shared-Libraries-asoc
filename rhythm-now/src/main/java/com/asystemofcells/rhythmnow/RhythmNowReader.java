package com.asystemofcells.rhythmnow;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.ContentObserver;
import android.database.Cursor;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;

/**
 * A reader's side. Between {@link #start} and {@link #stop} the listener hears, on the main thread, every reading that
 * says something new. It always ends in an unknown one: when the person switches the app off in Ebbflow, when Ebbflow
 * stops, is removed or crashes, and when it was never there. Nothing here throws, and nothing wakes Ebbflow on a timer.
 *
 * <p>Call every method on the main thread.
 */
public final class RhythmNowReader {
    public interface Listener {
        void onNow(RhythmNow now);
    }

    private final Context app;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());
    private HandlerThread thread;
    private Handler work;
    private ContentObserver observer;
    private RhythmNow last;
    /** Counts starts, so an answer that was under way when the reader stopped is dropped. */
    private int turn;
    private final Runnable ranOut = () -> tell(RhythmNow.unknown(RhythmNowContract.WHY_STOPPED, false));

    public RhythmNowReader(Context context, Listener listener) {
        this.app = context.getApplicationContext();
        this.listener = listener;
    }

    /** Whether there is an Ebbflow on this phone that can answer. */
    public static boolean available(Context context) {
        return context.getPackageManager().resolveContentProvider(RhythmNowContract.AUTHORITY, 0) != null;
    }

    /** Opens the page in Ebbflow where the person switches this app on, or null when nothing can. */
    public static Intent allowIntent(Context context) {
        Intent i = new Intent(RhythmNowContract.ACTION_ALLOW).setPackage(RhythmNowContract.PRODUCER)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PackageManager pm = context.getPackageManager();
        return i.resolveActivity(pm) == null ? null : i;
    }

    public void start() {
        if (thread != null) return;
        turn++;
        last = null;
        thread = new HandlerThread("rhythm-now");
        thread.start();
        work = new Handler(thread.getLooper());
        observe();
        look();
    }

    public void stop() {
        if (thread == null) return;
        turn++;
        main.removeCallbacks(ranOut);
        if (observer != null) app.getContentResolver().unregisterContentObserver(observer);
        observer = null;
        thread.quitSafely();
        thread = null;
        work = null;
    }

    /** Look again, for example when the app comes back to the front: Ebbflow may have been installed meanwhile. */
    public void look() {
        if (thread == null) return;
        if (observer == null) observe();
        final int mine = turn;
        work.post(() -> {
            RhythmNow n = read(app);
            main.post(() -> { if (mine == turn) heard(n); });
        });
    }

    private void observe() {
        ContentObserver o = new ContentObserver(main) {
            @Override public void onChange(boolean self) {
                look();
            }
        };
        try {
            app.getContentResolver().registerContentObserver(RhythmNowProvider.uri(), false, o);
            observer = o;
        } catch (RuntimeException e) {
            observer = null; // Not there, or not visible to this app yet.
        }
    }

    private void heard(RhythmNow n) {
        main.removeCallbacks(ranOut);
        if (n.known()) main.postDelayed(ranOut, n.validMs);
        tell(n);
    }

    private void tell(RhythmNow n) {
        if (n.saysTheSameAs(last)) return;
        last = n;
        listener.onNow(n);
    }

    /** One look, on the calling thread. */
    static RhythmNow read(Context context) {
        try (Cursor c = context.getContentResolver().query(RhythmNowProvider.uri(), null, null, null, null)) {
            if (c == null || !c.moveToFirst()) return RhythmNow.unknown(RhythmNowContract.WHY_MISSING, false);
            int level = c.getColumnIndexOrThrow(RhythmNowContract.COL_LEVEL);
            return RhythmNow.of(text(c, RhythmNowContract.COL_STATE), c.isNull(level) ? null : c.getInt(level),
                text(c, RhythmNowContract.COL_WHY), number(c, RhythmNowContract.COL_HELD), number(c, RhythmNowContract.COL_VALID),
                number(c, RhythmNowContract.COL_SAMPLE) == 1, text(c, RhythmNowContract.COL_ALGO));
        } catch (SecurityException e) {
            return RhythmNow.unknown(RhythmNowContract.WHY_NOT_ALLOWED, false);
        } catch (RuntimeException e) {
            return RhythmNow.unknown(RhythmNowContract.WHY_MISSING, false);
        }
    }

    private static String text(Cursor c, String column) {
        return c.getString(c.getColumnIndexOrThrow(column));
    }

    private static long number(Cursor c, String column) {
        return c.getLong(c.getColumnIndexOrThrow(column));
    }
}

package com.asystemofcells.rhythmnow;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;

/** Ebbflow's side: one read-only row, and the person's list asked every time. Ebbflow fills in the two questions. */
public abstract class RhythmNowProvider extends ContentProvider {
    /** Whether the person switched this app on, asked for every single read. */
    protected abstract boolean allowed(String packageName);

    /** What the reading says at this moment. Never null. */
    protected abstract RhythmNow now();

    /** Tell the readers to look again. */
    public static void changed(Context context) {
        context.getContentResolver().notifyChange(uri(), null);
    }

    static Uri uri() {
        return new Uri.Builder().scheme("content").authority(RhythmNowContract.AUTHORITY)
            .appendPath(RhythmNowContract.PATH_NOW).build();
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        if (!RhythmNowContract.PATH_NOW.equals(uri.getLastPathSegment())) return null;
        // The name Android vouches for, not one the caller writes down.
        String who = getCallingPackage();
        RhythmNow n = who != null && allowed(who) ? now() : RhythmNow.unknown(RhythmNowContract.WHY_NOT_ALLOWED, false);
        MatrixCursor out = new MatrixCursor(RhythmNowContract.COLUMNS, 1);
        out.addRow(new Object[] { n.state, n.known() ? n.level : null, n.why, n.heldMs, n.validMs, n.sample ? 1 : 0, n.algo });
        return out;
    }

    @Override
    public String getType(Uri uri) {
        return "vnd.android.cursor.item/vnd.asystemofcells.rhythmnow";
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("rhythm-now is read-only");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("rhythm-now is read-only");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("rhythm-now is read-only");
    }
}

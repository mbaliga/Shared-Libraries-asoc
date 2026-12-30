package com.asystemofcells.widgetbench

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.appwidget.AppWidgetHost
import android.appwidget.AppWidgetHostView
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProviderInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Rect
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.SizeF
import android.view.PixelCopy
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.RemoteViews
import android.widget.TextView
import java.io.File
import kotlin.math.roundToInt
import org.json.JSONArray
import org.json.JSONObject

/**
 * Binds every widget one app offers, exactly as a launcher does, then photographs and measures each at every size.
 *
 *     adb shell appwidget grantbind --package com.asystemofcells.widgetbench --user 0
 *     adb shell am start -n com.asystemofcells.widgetbench/.BenchActivity --es pkg com.asoc.bocal --es tag light
 *
 * Pictures and `report-<tag>.json` land in files/shots; `done-<tag>` appears last.
 */
class BenchActivity : Activity() {

    private class Size(val name: String, val w: Int, val h: Int)

    /** Portrait cells on a common phone, (73n - 16) x (118m - 16) dp, and one row held sideways. */
    private val sizes = listOf(
        Size("4x2", 276, 220),
        Size("2x1", 130, 102),
        Size("2x2", 130, 220),
        Size("4x1", 276, 102),
        Size("4x3", 276, 338),
        Size("land1", 269, 51),
    )

    private val ui = Handler(Looper.getMainLooper())
    private lateinit var host: AppWidgetHost
    private lateinit var stage: FrameLayout
    private lateinit var out: File
    private lateinit var tag: String
    private val report = JSONArray()
    private val density get() = resources.displayMetrics.density

    override fun onCreate(state: Bundle?) {
        requestWindowFeature(android.view.Window.FEATURE_NO_TITLE)   // a title bar would cover the pictures
        super.onCreate(state)
        stage = FrameLayout(this)
        setContentView(stage)
        window.insetsController?.hide(WindowInsets.Type.systemBars())
        val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        stage.setBackgroundColor(if (night) 0xFF23222E.toInt() else 0xFFCFCBDD.toInt())
        tag = intent.getStringExtra("tag") ?: "shot"
        out = File(filesDir, "shots").apply { mkdirs() }
        host = AppWidgetHost(this, HOST_ID)
        host.deleteHost()
        host.startListening()
        if (intent.getBooleanExtra("stage", false)) props()
        if (intent.getBooleanExtra("only_stage", false)) return finish()
        val pkg = intent.getStringExtra("pkg").orEmpty()
        val only = intent.getStringExtra("only")
        val manager = AppWidgetManager.getInstance(this)
        begin(manager, pkg, only, 20)
    }

    private var session: MediaSession? = null

    /** Something for widgets that show media or notifications: a made-up song and three made-up notices. */
    private fun props() {
        session = MediaSession(this, "bench").apply {
            setMetadata(MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, "Harbour lights").putString(MediaMetadata.METADATA_KEY_ARTIST, "The Daryavadi Four").build())
            val can = PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS
            setPlaybackState(PlaybackState.Builder().setActions(can).setState(PlaybackState.STATE_PLAYING, 0, 1f).build())
            isActive = true
        }
        val notes = getSystemService(NotificationManager::class.java)
        notes.createNotificationChannel(NotificationChannel("bench", "Bench", NotificationManager.IMPORTANCE_DEFAULT))
        listOf("Tide table for tomorrow", "Library book due Friday", "Market opens at nine").forEachIndexed { i, t ->
            notes.notify(i, Notification.Builder(this, "bench").setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle(t).setContentText("Daryavadi").setGroup("g$i").setOnlyAlertOnce(true).setWhen(1).build())
        }
    }

    /** Android learns of a freshly installed app's widgets a moment after the install returns. */
    private fun begin(manager: AppWidgetManager, pkg: String, only: String?, tries: Int) {
        val providers = manager.installedProviders
            .filter { it.provider.packageName == pkg }
            .filter { only == null || it.provider.className.endsWith(only) }
        if (providers.isEmpty() && tries > 0) { ui.postDelayed({ begin(manager, pkg, only, tries - 1) }, 1000); return }
        Log.i(TAG, "$pkg offers ${providers.size}")
        ui.postDelayed({ next(manager, providers, 0) }, 800)
    }

    private fun next(manager: AppWidgetManager, all: List<AppWidgetProviderInfo>, i: Int) {
        if (i >= all.size) return finishRun(all.size)
        val info = all[i]
        val name = info.provider.className.substringAfterLast('.')
        val row = JSONObject().put("widget", name).put("label", info.loadLabel(packageManager))
            .put("description", info.loadDescription(this)?.toString() ?: JSONObject.NULL)
            .put("resizeMode", info.resizeMode).put("category", info.widgetCategory)
            .put("hasPreviewLayout", info.previewLayout != 0).put("hasPreviewImage", info.previewImage != 0)
            .put("updatePeriodMillis", info.updatePeriodMillis)
            .put("cells", "${info.targetCellWidth}x${info.targetCellHeight}")
        val shots = JSONArray()
        row.put("shots", shots)
        report.put(row)
        val id = host.allocateAppWidgetId()
        if (!manager.bindAppWidgetIdIfAllowed(id, info.provider, options(sizes[0]))) {
            row.put("error", "bind refused")
            return next(manager, all, i + 1)
        }
        val view = host.createView(this, id, info)
        view.setPadding(0, 0, 0, 0)
        stage.removeAllViews()
        stage.addView(view)
        place(view, sizes[0])
        // The first draw happens in the app's own process, often from a cold start.
        ui.postDelayed({ shoot(view, name, shots, 0) { preview(info, name, shots) { host.deleteAppWidgetId(id); next(manager, all, i + 1) } } }, if (i == 0) FIRST_MS * 3 else FIRST_MS)
    }

    private fun shoot(view: AppWidgetHostView, name: String, shots: JSONArray, s: Int, then: () -> Unit) {
        if (s >= sizes.size) return then()
        val size = sizes[s]
        place(view, size)
        ui.postDelayed({
            capture(view, "$name-${size.name}-$tag.png") { file ->
                shots.put(JSONObject().put("size", size.name).put("file", file).put("faults", audit(view)).put("texts", texts(view)))
                shoot(view, name, shots, s + 1, then)
            }
        }, SETTLE_MS)
    }

    private fun preview(info: AppWidgetProviderInfo, name: String, shots: JSONArray, then: () -> Unit) {
        if (info.previewLayout == 0) return then()
        val size = sizes.firstOrNull { it.name == "${info.targetCellWidth}x${info.targetCellHeight}" } ?: sizes[0]
        stage.removeAllViews()
        val v = try {
            RemoteViews(info.provider.packageName, info.previewLayout).apply(this, stage)
        } catch (e: Exception) {
            shots.put(JSONObject().put("size", "preview").put("error", e.toString()))
            return then()
        }
        stage.addView(v, FrameLayout.LayoutParams(px(size.w), px(size.h)).also { it.leftMargin = px(24); it.topMargin = px(48) })
        ui.postDelayed({
            capture(v, "$name-preview-$tag.png") { file ->
                shots.put(JSONObject().put("size", "preview").put("file", file).put("faults", audit(v)))
                then()
            }
        }, SETTLE_MS)
    }

    private fun options(size: Size) = Bundle().apply {
        putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, size.w)
        putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, size.w)
        putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, size.h)
        putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, size.h)
        putParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES, arrayListOf(SizeF(size.w.toFloat(), size.h.toFloat())))
    }

    private fun place(view: AppWidgetHostView, size: Size) {
        view.setPadding(0, 0, 0, 0)      // the system puts its own margin back whenever the app updates its widget list
        view.layoutParams = FrameLayout.LayoutParams(px(size.w), px(size.h)).also { it.leftMargin = px(24); it.topMargin = px(48) }
        view.updateAppWidgetSize(options(size), listOf(SizeF(size.w.toFloat(), size.h.toFloat())))
    }

    private fun capture(view: View, file: String, then: (String) -> Unit) {
        val at = IntArray(2)
        view.getLocationInWindow(at)
        val edge = px(8)
        val rect = Rect(at[0] - edge, at[1] - edge, at[0] + view.width + edge, at[1] + view.height + edge)
        val bitmap = Bitmap.createBitmap(rect.width(), rect.height(), Bitmap.Config.ARGB_8888)
        PixelCopy.request(window, rect, bitmap, { result ->
            if (result == PixelCopy.SUCCESS) File(out, file).outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
            else Log.w(TAG, "PixelCopy $result for $file")
            then(file)
        }, ui)
    }

    /** What a person would trip over: cut text, small targets, unnamed pictures you can press, the system's error box. */
    private fun audit(root: View): JSONArray {
        val faults = JSONArray()
        val frame = Rect().also { root.getGlobalVisibleRect(it) }
        walk(root) { v ->
            val r = Rect()
            v.getGlobalVisibleRect(r)
            if (v is TextView && v.text.isNotEmpty()) {
                val l = v.layout
                val room = v.height - v.totalPaddingTop - v.totalPaddingBottom
                if (l != null) {
                    if (l.height > room + 2) faults.put("cut: \"${v.text}\" needs ${dp(l.height)}dp, has ${dp(room)}dp")
                    if (l.lineCount > 0 && l.getEllipsisCount(l.lineCount - 1) > 0) faults.put("ellipsis: \"${v.text}\"")
                }
                val sp = v.textSize / resources.displayMetrics.scaledDensity
                if (sp < 11.5f) faults.put("small text ${sp.roundToInt()}sp: \"${v.text}\"")
                if (v.text.contains("Problem loading widget") || v.text.contains("Can't load widget")) faults.put("ERROR: system error box")
            }
            if (v.height > 0 && r.height() < v.height - 2 && v !== root) faults.put("outside the widget: ${label(v)}")
            if (v !== root && v.hasOnClickListeners() && v.isShown) {
                val smallW = v.width < px(48) - 2 && v.width < frame.width() - px(2)
                val smallH = v.height < px(48) - 2 && v.height < frame.height() - px(2)
                if (smallW || smallH) faults.put("small target ${dp(v.width)}x${dp(v.height)}dp: ${label(v)}")
                if (v is ImageView && v.contentDescription.isNullOrBlank()) faults.put("no spoken name: ${label(v)}")
            }
        }
        return faults
    }

    private fun texts(root: View) = JSONArray().also { a ->
        walk(root) { v ->
            if (v is TextView && v.text.isNotEmpty()) a.put(v.text.toString())
            v.contentDescription?.takeIf { it.isNotBlank() }?.let { a.put("[says] $it") }
        }
    }

    private fun walk(v: View, f: (View) -> Unit) {
        if (v.visibility != View.VISIBLE) return
        f(v)
        if (v is ViewGroup) for (i in 0 until v.childCount) walk(v.getChildAt(i), f)
    }

    private fun label(v: View): String {
        val id = try { v.resources.getResourceEntryName(v.id) } catch (e: Exception) { v.javaClass.simpleName }
        return v.contentDescription?.let { "$id \"$it\"" } ?: id
    }

    private fun finishRun(count: Int) {
        File(out, "report-$tag.json").writeText(JSONObject().put("count", count).put("tag", tag).put("widgets", report).toString(1))
        File(out, "done-$tag").writeText("$count")
        Log.i(TAG, "done $tag")
        finish()
    }

    override fun onDestroy() {
        host.stopListening()
        session?.release()
        super.onDestroy()
    }

    private fun px(dp: Int) = (dp * density).roundToInt()
    private fun dp(px: Int) = (px / density).roundToInt()

    private companion object {
        const val TAG = "WidgetBench"
        const val HOST_ID = 4242
        const val FIRST_MS = 5000L
        const val SETTLE_MS = 700L
    }
}

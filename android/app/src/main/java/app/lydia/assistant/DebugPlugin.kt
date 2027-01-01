package app.lydia.assistant

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.FileOutputStream

/**
 * Debug bridge ("LydiaDebug"): screen recording (ScreenRecordService),
 * one-shot screenshots, saved captures and log-file sharing for the
 * Debug panel (src/DebugPanel.tsx -> src/debugCapture.ts).
 *
 * Every screen capture asks Android for consent first (MediaProjection
 * prompt). Captures are saved in cacheDir/debug and stay on the phone
 * until the user taps Share, which opens Android's share sheet through
 * the app's existing FileProvider.
 */
@CapacitorPlugin(name = "LydiaDebug")
class DebugPlugin : Plugin() {

    private val mainHandler = Handler(Looper.getMainLooper())

    /* ---------------- Screen recording ---------------- */

    @PluginMethod
    fun startRecording(call: PluginCall) {
        if (ScreenRecordService.isRecording()) {
            call.resolve(JSObject().put("started", true))
            return
        }
        val mpm = context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        try {
            startActivityForResult(call, mpm.createScreenCaptureIntent(), "recordingConsent")
        } catch (e: Exception) {
            call.reject("Could not open the screen-capture prompt: ${e.message}", "NO_ACTIVITY")
        }
    }

    @ActivityCallback
    fun recordingConsent(call: PluginCall, result: ActivityResult) {
        if (result.resultCode != Activity.RESULT_OK || result.data == null) {
            call.resolve(JSObject().put("started", false).put("reason", "Screen capture was cancelled."))
            return
        }
        try {
            ScreenRecordService.start(context, result.resultCode, result.data!!)
            call.resolve(JSObject().put("started", true))
        } catch (e: Exception) {
            call.reject("Could not start screen recording: ${e.message}", "START_FAILED")
        }
    }

    @PluginMethod
    fun stopRecording(call: PluginCall) {
        val wasRunning = ScreenRecordService.stop()
        // The encoder needs a moment to finish the MP4 after stop().
        mainHandler.postDelayed({
            val path = ScreenRecordService.lastPath
            val file = path?.let { File(it) }
            if (wasRunning && file != null && file.exists() && file.length() > 0) {
                call.resolve(
                    JSObject()
                        .put("stopped", true)
                        .put("name", file.name)
                        .put("size", file.length()),
                )
            } else if (file != null && file.exists() && file.length() > 0) {
                call.resolve(
                    JSObject()
                        .put("stopped", true)
                        .put("name", file.name)
                        .put("size", file.length()),
                )
            } else {
                call.resolve(JSObject().put("stopped", false))
            }
        }, 400)
    }

    @PluginMethod
    fun recordingState(call: PluginCall) {
        val recording = ScreenRecordService.isRecording()
        call.resolve(
            JSObject()
                .put("recording", recording)
                .put("name", ScreenRecordService.currentName() ?: "")
                .put("autoStopped", ScreenRecordService.lastAutoStopped),
        )
    }

    /* ---------------- Screenshot ---------------- */

    @PluginMethod
    fun takeScreenshot(call: PluginCall) {
        val mpm = context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        try {
            startActivityForResult(call, mpm.createScreenCaptureIntent(), "screenshotConsent")
        } catch (e: Exception) {
            call.reject("Could not open the screen-capture prompt: ${e.message}", "NO_ACTIVITY")
        }
    }

    @ActivityCallback
    fun screenshotConsent(call: PluginCall, result: ActivityResult) {
        if (result.resultCode != Activity.RESULT_OK || result.data == null) {
            call.reject("Screen capture was cancelled.", "CANCELLED")
            return
        }
        captureOnce(call, result.resultCode, result.data!!)
    }

    private fun captureOnce(call: PluginCall, resultCode: Int, data: Intent) {
        val mpm = context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        val projection: MediaProjection = try {
            mpm.getMediaProjection(resultCode, data)
                ?: throw IllegalStateException("No screen projection")
        } catch (e: Exception) {
            call.reject("Could not start screen capture: ${e.message}", "NO_PROJECTION")
            return
        }
        val dm = context.resources.displayMetrics
        val width = dm.widthPixels
        val height = dm.heightPixels
        val dpi = dm.densityDpi
        val reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
        val handler = mainHandler
        var finished = false
        var display: VirtualDisplay? = null

        fun cleanup() {
            runCatching { display?.release() }
            display = null
            runCatching { reader.close() }
            runCatching { projection.stop() }
        }

        projection.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                if (!finished) {
                    finished = true
                    cleanup()
                    call.reject("Screen capture stopped.", "STOPPED")
                }
            }
        }, handler)

        reader.setOnImageAvailableListener({ r ->
            val image = r.acquireLatestImage()
            if (image == null || finished) {
                image?.close()
                return@setOnImageAvailableListener
            }
            finished = true
            try {
                val plane = image.planes[0]
                val buffer = plane.buffer
                val rowStride = plane.rowStride
                val pixelStride = plane.pixelStride
                val rowPadding = rowStride - pixelStride * width
                val padded = Bitmap.createBitmap(
                    width + rowPadding / pixelStride,
                    height,
                    Bitmap.Config.ARGB_8888,
                )
                padded.copyPixelsFromBuffer(buffer)
                val shot = Bitmap.createBitmap(padded, 0, 0, width, height)
                image.close()
                val dir = File(context.cacheDir, "debug").apply { mkdirs() }
                val file = File(dir, "shot-${System.currentTimeMillis()}.png")
                FileOutputStream(file).use { out -> shot.compress(Bitmap.CompressFormat.PNG, 100, out) }
                padded.recycle()
                shot.recycle()
                cleanup()
                call.resolve(JSObject().put("name", file.name).put("size", file.length()))
            } catch (e: Exception) {
                runCatching { image.close() }
                cleanup()
                call.reject("Could not save the screenshot: ${e.message}", "SAVE_FAILED")
            }
        }, handler)

        try {
            display = projection.createVirtualDisplay(
                "LydiaDebugShot",
                width,
                height,
                dpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                reader.surface,
                null,
                handler,
            )
        } catch (e: Exception) {
            cleanup()
            call.reject("Could not start screen capture: ${e.message}", "DISPLAY_FAILED")
            return
        }
        handler.postDelayed({
            if (!finished) {
                finished = true
                cleanup()
                call.reject("The screen did not send a frame in time.", "TIMEOUT")
            }
        }, 4000)
    }

    /* ---------------- Saved captures ---------------- */

    private fun debugDir(): File = File(context.cacheDir, "debug")

    private fun isSafeName(name: String?): Boolean {
        if (name.isNullOrBlank()) return false
        return !name.contains('/') && !name.contains('\\') && !name.contains("..")
    }

    private fun captureFile(name: String?): File? {
        if (!isSafeName(name)) return null
        val file = File(debugDir(), name!!)
        return if (file.isFile) file else null
    }

    @PluginMethod
    fun listCaptures(call: PluginCall) {
        val files = (debugDir().listFiles() ?: emptyArray())
            .filter { it.isFile && (it.extension.lowercase() == "mp4" || it.extension.lowercase() == "png") }
            .sortedByDescending { it.lastModified() }
            .take(50)
        val out = JSArray()
        for (f in files) {
            out.put(
                JSObject()
                    .put("name", f.name)
                    .put("size", f.length())
                    .put("time", f.lastModified())
                    .put("kind", if (f.extension.lowercase() == "mp4") "video" else "image"),
            )
        }
        call.resolve(JSObject().put("captures", out))
    }

    @PluginMethod
    fun deleteCapture(call: PluginCall) {
        val file = captureFile(call.getString("name"))
            ?: return call.reject("No such capture.", "NOT_FOUND")
        call.resolve(JSObject().put("ok", file.delete()))
    }

    @PluginMethod
    fun shareCapture(call: PluginCall) {
        val file = captureFile(call.getString("name"))
            ?: return call.reject("No such capture.", "NOT_FOUND")
        try {
            shareFile(file)
            call.resolve(JSObject().put("ok", true).put("name", file.name))
        } catch (e: Exception) {
            call.reject("Could not share that file: ${e.message}", "SHARE_FAILED")
        }
    }

    /* ---------------- Logs ---------------- */

    private fun writeLogFile(call: PluginCall): File {
        val name = call.getString("name")?.takeIf { isSafeName(it) } ?: "lydia-logs.txt"
        val text = call.getString("text") ?: ""
        val dir = debugDir().apply { mkdirs() }
        val file = File(dir, name)
        file.writeText(text, Charsets.UTF_8)
        return file
    }

    @PluginMethod
    fun saveLogs(call: PluginCall) {
        try {
            val file = writeLogFile(call)
            call.resolve(JSObject().put("ok", true).put("name", file.name).put("size", file.length()))
        } catch (e: Exception) {
            call.reject("Could not save logs: ${e.message}", "SAVE_FAILED")
        }
    }

    @PluginMethod
    fun shareLogs(call: PluginCall) {
        try {
            val file = writeLogFile(call)
            shareFile(file)
            call.resolve(JSObject().put("ok", true).put("name", file.name))
        } catch (e: Exception) {
            call.reject("Could not share logs: ${e.message}", "SHARE_FAILED")
        }
    }

    /* ---------------- Sharing ---------------- */

    private fun shareFile(file: File) {
        val uri: Uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            file,
        )
        val mime = when (file.extension.lowercase()) {
            "mp4" -> "video/mp4"
            "png" -> "image/png"
            "txt" -> "text/plain"
            else -> "*/*"
        }
        val send = Intent(Intent.ACTION_SEND).apply {
            type = mime
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(send, "Share Lydia debug file").apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val act = activity
        if (act != null) act.startActivity(chooser) else context.startActivity(chooser)
    }
}

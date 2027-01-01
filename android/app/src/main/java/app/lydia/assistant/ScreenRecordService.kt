package app.lydia.assistant

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import java.io.File
import kotlin.math.min

/**
 * Foreground service that records the screen for the Debug panel.
 *
 * Started only after the user accepts Android's screen-capture consent
 * dialog (DebugPlugin). Video only (no audio), H.264/MP4, scaled to at
 * most 480 px wide so files stay small. The recording stops by itself
 * near MAX_BYTES (4.8 MB) so the video stays small enough to share in
 * chat. Saves to cacheDir/debug and stops when the user taps Stop (in
 * the panel or the notification) or when Android revokes the projection.
 */
class ScreenRecordService : Service() {

    private var cachedProjection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var recorder: MediaRecorder? = null
    private var outputFile: File? = null
    private var recording = false
    private val mainHandler = Handler(Looper.getMainLooper())
    private var sizeCheck: Runnable? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action != ACTION_START) {
            stopNow()
            return START_NOT_STICKY
        }
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0)
        val data: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(EXTRA_RESULT_DATA)
        }
        if (data == null) {
            stopNow()
            return START_NOT_STICKY
        }
        begin(resultCode, data)
        return START_NOT_STICKY
    }

    private fun even(v: Int): Int = if (v % 2 == 0) v else v + 1

    private fun begin(resultCode: Int, data: Intent) {
        try {
            val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            val mp = mpm.getMediaProjection(resultCode, data)
                ?: throw IllegalStateException("No screen projection")
            cachedProjection = mp
            // Required on Android 14+ before creating a virtual display.
            mp.registerCallback(object : MediaProjection.Callback() {
                override fun onStop() {
                    stopNow()
                }
            }, Handler(Looper.getMainLooper()))

            val dm = resources.displayMetrics
            val scale = min(1f, MAX_WIDTH / dm.widthPixels.coerceAtLeast(1))
            val w = even((dm.widthPixels * scale).toInt()).coerceAtLeast(2)
            val h = even((dm.heightPixels * scale).toInt()).coerceAtLeast(2)
            val dpi = (dm.densityDpi * scale).toInt().coerceAtLeast(120)

            val dir = File(cacheDir, "debug").apply { mkdirs() }
            val file = File(dir, "rec-${System.currentTimeMillis()}.mp4")
            val rec = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                MediaRecorder(this)
            } else {
                @Suppress("DEPRECATION")
                MediaRecorder()
            }
            rec.setVideoSource(MediaRecorder.VideoSource.SURFACE)
            rec.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            rec.setVideoEncoder(MediaRecorder.VideoEncoder.H264)
            rec.setVideoSize(w, h)
            rec.setVideoFrameRate(10)
            rec.setVideoEncodingBitRate(400_000)
            rec.setOutputFile(file.absolutePath)
            rec.prepare()
            recorder = rec
            outputFile = file
            virtualDisplay = mp.createVirtualDisplay(
                "LydiaDebugRec",
                w,
                h,
                dpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                rec.surface,
                null,
                Handler(Looper.getMainLooper()),
            )
            rec.start()
            recording = true
            scheduleSizeCheck(file)
        } catch (e: Exception) {
            stopNow()
        }
    }

    /** Stop the recording when the file reaches MAX_BYTES. */
    private fun scheduleSizeCheck(file: File) {
        cancelSizeCheck()
        val tick = object : Runnable {
            override fun run() {
                if (!recording) return
                if (file.exists() && file.length() >= MAX_BYTES) {
                    lastAutoStopped = true
                    stopNow()
                    return
                }
                mainHandler.postDelayed(this, 1000)
            }
        }
        sizeCheck = tick
        mainHandler.postDelayed(tick, 1000)
    }

    private fun cancelSizeCheck() {
        sizeCheck?.let { mainHandler.removeCallbacks(it) }
        sizeCheck = null
    }

    /** Stop recording, release everything, and keep the file if it has data. */
    fun stopNow() {
        cancelSizeCheck()
        val wasRecording = recording
        recording = false
        val rec = recorder
        recorder = null
        val vd = virtualDisplay
        virtualDisplay = null
        val mp = cachedProjection
        cachedProjection = null
        val file = outputFile
        outputFile = null
        if (wasRecording) {
            runCatching { rec?.stop() }.onFailure { runCatching { rec?.reset() } }
        }
        runCatching { rec?.release() }
        runCatching { vd?.release() }
        runCatching { mp?.stop() }
        if (file != null && file.exists() && file.length() > 0) lastPath = file.absolutePath
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        stopSelf()
    }

    private fun buildNotification(): android.app.Notification {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Screen recording",
                NotificationManager.IMPORTANCE_LOW,
            ).apply { description = "Shown while Lydia records the screen for debugging" }
            nm.createNotificationChannel(channel)
        }
        val open = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val pi = PendingIntent.getActivity(
            this,
            0,
            open,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Lydia is recording the screen")
            .setContentText("Open Lydia to stop. Debug recording stays on this phone until you share it.")
            .setSmallIcon(android.R.drawable.ic_menu_camera)
            .setOngoing(true)
            .setContentIntent(pi)
            .build()
    }

    companion object {
        private const val CHANNEL_ID = "debug-recording"
        private const val NOTIFICATION_ID = 4788
        const val MAX_WIDTH = 480f
        const val MAX_BYTES = 4_800_000L
        const val ACTION_START = "app.lydia.assistant.action.DEBUG_REC_START"
        private const val EXTRA_RESULT_CODE = "resultCode"
        private const val EXTRA_RESULT_DATA = "resultData"

        @Volatile
        private var instance: ScreenRecordService? = null

        @Volatile
        var lastPath: String? = null
            private set

        /** True when the last recording stopped because it reached MAX_BYTES. */
        @Volatile
        var lastAutoStopped: Boolean = false
            private set

        /** Start the recording service with the consent result from the system dialog. */
        fun start(context: Context, resultCode: Int, data: Intent) {
            lastAutoStopped = false
            val app = context.applicationContext
            val intent = Intent(app, ScreenRecordService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_RESULT_CODE, resultCode)
                putExtra(EXTRA_RESULT_DATA, data)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                app.startForegroundService(intent)
            } else {
                app.startService(intent)
            }
        }

        fun isRecording(): Boolean = instance?.recording == true

        fun currentName(): String? = instance?.outputFile?.name

        fun stop(): Boolean {
            val svc = instance ?: return false
            svc.stopNow()
            return true
        }
    }
}

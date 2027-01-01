package app.lydia.assistant

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import com.k2fsa.sherpa.onnx.KeywordSpotter
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineStream
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Phase 3: "Hey Lydia" wake word.
 *
 * A microphone foreground service running sherpa-onnx open-vocabulary
 * keyword spotting (the same bundled AAR the local voices use — verified:
 * com.k2fsa.sherpa.onnx.KeywordSpotter is in sherpa-onnx v1.13.8) with the
 * English zipformer KWS model. The model is NOT bundled in the APK; it
 * downloads on demand (~17.6 MB) from the official sherpa-onnx GitHub
 * release into app-private storage, exactly like the TTS voice packs.
 *
 * Voice matching gates the call handoff. The recorder waits while the call
 * or dictation owns the mic, then resumes without a JavaScript callback.
 *
 * Everything degrades gracefully: no model / no mic permission / spotter
 * fails to load -> state + lastError are set, the service stops itself,
 * nothing crashes. AssistantPlugin.wakeWordStatus() reports the truth.
 */
class WakeWordService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopListening()
                return START_NOT_STICKY
            }
            ACTION_PAUSE -> {
                paused.set(true)
                if (running.get()) refreshNotification()
                return START_STICKY
            }
            ACTION_RESUME -> {
                paused.set(false)
                if (running.get()) {
                    refreshNotification()
                    return START_STICKY
                }
                // Not running (e.g. process was killed): fall through to start.
            }
        }
        startListening()
        return START_STICKY
    }

    override fun onDestroy() {
        running.set(false)
        paused.set(false)
        if (state == STATE_LISTENING || state == STATE_PAUSED) state = STATE_STOPPED
        super.onDestroy()
    }

    private fun startListening() {
        // Foreground first: Android gives a started FGS only a few seconds
        // to call startForeground before it kills the process.
        try {
            val notification = buildNotification()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                startForeground(
                    NOTIFICATION_ID, notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (e: Exception) {
            // Android 14+ refuses a mic FGS started from the background
            // (unless an exemption applies, e.g. default-assistant role).
            fail("Could not start the microphone service: ${e.message}")
            return
        }

        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            fail("Microphone permission is not granted.")
            return
        }
        if (!modelReady(applicationContext)) {
            fail("Wake-word model is not downloaded yet.")
            return
        }
        if (running.get()) {
            paused.set(false)
            refreshNotification()
            return
        }
        running.set(true)
        paused.set(false)
        lastError = null
        state = STATE_LISTENING
        refreshNotification()
        Thread({ listenLoop() }, "lydia-wake-word").apply { isDaemon = true }.start()
    }

    private fun stopListening() {
        running.set(false)
        paused.set(false)
        state = STATE_STOPPED
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun fail(message: String) {
        Log.w(TAG, message)
        lastError = message
        state = STATE_ERROR
        running.set(false)
        paused.set(false)
        try {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        stopSelf()
    }

    /**
     * Owns the AudioRecord + spotter for its whole life (never touch the
     * native spotter from another thread — freeing under a running decode
     * is a native use-after-free, same lesson as LocalTtsPlugin).
     * Pause/resume/stop are flags this loop polls.
     */
    private fun listenLoop() {
        var reload = false
        var recorder: AudioRecord? = null
        var spotter: KeywordSpotter? = null
        var stream: OnlineStream? = null
        try {
            val level = sensitivity(this)
            writeKeywordsFile(applicationContext)
            val dir = modelDir(applicationContext)
            spotter = KeywordSpotter(
                assetManager = null,
                config = KeywordSpotterConfig(
                    modelConfig = OnlineModelConfig(
                        transducer = OnlineTransducerModelConfig(
                            encoder = File(dir, ENCODER).absolutePath,
                            decoder = File(dir, DECODER).absolutePath,
                            joiner = File(dir, JOINER).absolutePath,
                        ),
                        tokens = File(dir, TOKENS).absolutePath,
                        numThreads = 2,
                        debug = false,
                        provider = "cpu",
                        modelType = "zipformer2",
                    ),
                    maxActivePaths = 4,
                    keywordsFile = keywordsFile(applicationContext).absolutePath,
                    keywordsScore = 1.5f,
                    keywordsThreshold = 0.15f,
                    numTrailingBlanks = 2,
                ),
            )
            stream = spotter.createStream()

            val minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minBuf <= 0) throw IllegalStateException("Microphone is unavailable.")
            recorder = AudioRecord(
                MediaRecorder.AudioSource.MIC,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                maxOf(minBuf, SAMPLE_RATE), // >= 0.5 s of 16-bit mono
            )
            if (recorder.state != AudioRecord.STATE_INITIALIZED) {
                throw IllegalStateException("Microphone could not be opened.")
            }
            recorder.startRecording()

            val pcm = ShortArray(CHUNK_SAMPLES)
            val floats = FloatArray(CHUNK_SAMPLES)
            var recording = true
            var lastDetectMs = 0L
            val history = FloatArray(2 * SAMPLE_RATE)
            var cursor = 0

            while (running.get()) {
                if (sensitivity(this) != level) {
                    reload = true
                    break
                }
                if (paused.get() || held()) {
                    if (recording) {
                        try { recorder.stop() } catch (_: Exception) {}
                        recording = false
                        state = STATE_PAUSED
                        refreshNotification()
                    }
                    Thread.sleep(60)
                    continue
                }
                if (!recording) {
                    recorder.startRecording()
                    recording = true
                    state = STATE_LISTENING
                    refreshNotification()
                    // Drop audio buffered across the pause so a stale
                    // half-phrase can't trigger a phantom detection.
                    spotter.reset(stream)
                    history.fill(0f)
                }
                val n = recorder.read(pcm, 0, pcm.size)
                if (n <= 0) {
                    // Mic yanked (another app grabbed it, route change…).
                    // Brief back-off instead of a hot error loop.
                    Thread.sleep(200)
                    continue
                }
                for (i in 0 until n) {
                    val sample = pcm[i] / 32768f
                    history[cursor] = sample
                    cursor = (cursor + 1) % history.size
                    floats[i] = (sample * 1.8f).coerceIn(-1f, 1f)
                }
                stream.acceptWaveform(
                    if (n == floats.size) floats else floats.copyOf(n),
                    SAMPLE_RATE,
                )
                while (spotter.isReady(stream)) {
                    spotter.decode(stream)
                    val result = spotter.getResult(stream)
                    if (result.keyword.isNotEmpty()) {
                        val now = System.currentTimeMillis()
                        spotter.reset(stream)
                        if (now - lastDetectMs >= DETECT_COOLDOWN_MS) {
                            lastDetectMs = now
                            val recent = FloatArray(history.size) { history[(cursor + it) % history.size] }
                            val matched = runCatching { WakeVoice.matches(this, recent) }
                                .onFailure { lastError = "Voice verification failed. Re-enroll your voice." }
                                .getOrDefault(false)
                            if (matched && running.get() && !paused.get() && !held()) {
                                lastError = null
                                onDetected(result.keyword)
                            }
                            break
                        }
                    }
                }
            }
        } catch (e: Exception) {
            if (running.get()) {
                Log.w(TAG, "wake-word loop failed", e)
                lastError = e.message ?: "Wake word stopped unexpectedly."
                state = STATE_ERROR
            }
        } finally {
            try { recorder?.stop() } catch (_: Exception) {}
            try { recorder?.release() } catch (_: Exception) {}
            try { stream?.release() } catch (_: Exception) {}
            try { spotter?.release() } catch (_: Exception) {}
            if (reload && running.get()) {
                Thread({ listenLoop() }, "lydia-wake-word").start()
                return
            }
            running.set(false)
            if (state == STATE_LISTENING || state == STATE_PAUSED) state = STATE_STOPPED
            // If we died on our own (error), don't leave a zombie FGS.
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            } catch (_: Exception) {
            }
        }
    }

    private fun onDetected(keyword: String) {
        Log.i(TAG, "wake word detected: $keyword")
        lastDetectedAtMs = System.currentTimeMillis()
        lastKeyword = keyword
        // Android can deny a background launch without throwing. Release
        // the microphone lease automatically even if no Activity ever starts.
        handoffUntil = android.os.SystemClock.elapsedRealtime() + 5000L
        refreshNotification()
        android.os.Handler(mainLooper).post {
            val assistant = AssistantService.current
            if (assistant != null && runCatching {
                assistant.showSession(android.os.Bundle().apply { putBoolean("wake", true) }, 0)
            }.isSuccess) return@post
            runCatching { startActivity(CallActivity.intent(this, "local")) }
                .onFailure { lastError = "Open Lydia to start the call." }
        }
    }

    private fun refreshNotification() {
        val nm = getSystemService(NotificationManager::class.java) ?: return
        ensureChannel(nm)
        nm.notify(NOTIFICATION_ID, buildNotification())
    }

    private fun buildNotification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm != null) ensureChannel(nm)
        val isPaused = paused.get()
        val busy = held()
        val openIntent = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        fun serviceAction(action: String, requestCode: Int): PendingIntent =
            PendingIntent.getService(
                this, requestCode,
                Intent(this, WakeWordService::class.java).setAction(action),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(
                if (isPaused) "Lydia wake word paused" else if (busy) "Lydia is using the microphone" else "Listening for Lydia or Hey Lydia"
            )
            .setContentText(
                if (isPaused) "Tap Resume to listen again"
                else if (busy) "Wake detection resumes automatically" else "On-device wake detection · enrolled voice only"
            )
            .setContentIntent(openIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
        if (isPaused) {
            builder.addAction(0, "Resume", serviceAction(ACTION_RESUME, 1))
        } else {
            builder.addAction(0, "Pause", serviceAction(ACTION_PAUSE, 2))
        }
        builder.addAction(0, "Stop", serviceAction(ACTION_STOP, 3))
        return builder.build()
    }

    companion object {
        private const val TAG = "LydiaWakeWord"
        private const val CHANNEL_ID = "wake-word"
        private const val NOTIFICATION_ID = 4713

        const val ACTION_START = "app.lydia.assistant.action.WAKE_START"
        const val ACTION_STOP = "app.lydia.assistant.action.WAKE_STOP"
        const val ACTION_PAUSE = "app.lydia.assistant.action.WAKE_PAUSE"
        const val ACTION_RESUME = "app.lydia.assistant.action.WAKE_RESUME"

        const val STATE_STOPPED = "stopped"
        const val STATE_LISTENING = "listening"
        const val STATE_PAUSED = "paused"
        const val STATE_ERROR = "error"

        const val SAMPLE_RATE = 16000
        private const val CHUNK_SAMPLES = 1600 // 0.1 s at 16 kHz
        private const val DETECT_COOLDOWN_MS = 3000L

        // English zipformer KWS (int8 files used; fp32 + test wavs in the
        // archive are skipped on extract to save ~40 MB on disk).
        const val MODEL_URL =
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/" +
                "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2"
        const val MODEL_ARCHIVE_BYTES = 17_626_723L
        private const val ENCODER = "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
        private const val DECODER = "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
        private const val JOINER = "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
        private const val TOKENS = "tokens.txt"
        private val REQUIRED = listOf(ENCODER, DECODER, JOINER, TOKENS)
        private val KEEP = REQUIRED + "bpe.model"

        fun sensitivity(context: Context) =
            context.getSharedPreferences("wake", 0).getInt("sensitivity", 65)

        @Volatile private var handoffUntil = 0L
        @Volatile var dictating = false
        private fun held() = dictating || CallActivity.current != null ||
            android.os.SystemClock.elapsedRealtime() < handoffUntil

        fun endHandoff() { handoffUntil = 0L }

        private val running = AtomicBoolean(false)
        private val paused = AtomicBoolean(false)

        @Volatile var state: String = STATE_STOPPED
        @Volatile var lastError: String? = null
        @Volatile var lastDetectedAtMs: Long = 0L
        @Volatile var lastKeyword: String? = null
        @Volatile var downloading: Boolean = false
        @Volatile var downloadPercent: Int = 0

        fun isRunning(): Boolean = running.get()
        fun isPaused(): Boolean = paused.get() || held()

        fun modelDir(context: Context) = File(context.filesDir, "wake-word/kws")
        private fun archiveFile(context: Context) =
            File(context.filesDir, "wake-word/kws.tar.bz2")
        private fun partFile(context: Context) =
            File(context.filesDir, "wake-word/kws.tar.bz2.part")
        fun keywordsFile(context: Context) = File(context.filesDir, "wake-word/keywords.txt")

        fun modelReady(context: Context): Boolean {
            val dir = modelDir(context)
            return REQUIRED.all { File(dir, it).length() > 0 }
        }

        fun writeKeywordsFile(context: Context) {
            val source = WakeVoice.keywords(sensitivity(context))
            val f = keywordsFile(context)
            f.parentFile?.mkdirs()
            if (!f.exists() || f.readText() != source) {
                f.writeText(source)
            }
        }

        fun start(context: Context) {
            val app = context.applicationContext
            val intent = Intent(app, WakeWordService::class.java).setAction(ACTION_START)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                app.startForegroundService(intent)
            } else {
                app.startService(intent)
            }
        }

        fun stop(context: Context) {
            val app = context.applicationContext
            try {
                app.startService(
                    Intent(app, WakeWordService::class.java).setAction(ACTION_STOP)
                )
            } catch (_: Exception) {
                // Service not running / background start refused: nothing to stop.
                running.set(false)
                paused.set(false)
                state = STATE_STOPPED
            }
        }

        fun pause(context: Context) {
            if (!running.get()) return
            paused.set(true)
            try {
                context.applicationContext.startService(
                    Intent(context, WakeWordService::class.java).setAction(ACTION_PAUSE)
                )
            } catch (_: Exception) {
                // Flag is set; the loop honours it even if the intent didn't land.
            }
        }

        fun resume(context: Context) {
            if (running.get()) {
                paused.set(false)
                try {
                    context.applicationContext.startService(
                        Intent(context, WakeWordService::class.java).setAction(ACTION_RESUME)
                    )
                } catch (_: Exception) {
                }
            } else {
                start(context)
            }
        }

        /**
         * Download + extract the KWS model if missing. Blocking — call on a
         * background thread. Progress 0-100 via [onProgress]; also mirrored
         * into DownloadService's notification so it survives backgrounding.
         * Throws with a user-readable message on failure; a partial .part
         * file is kept so the next attempt resumes.
         */
        @Synchronized
        fun ensureModel(context: Context, onProgress: (Int) -> Unit = {}) {
            val app = context.applicationContext
            if (modelReady(app)) {
                writeKeywordsFile(app)
                return
            }
            downloading = true
            downloadPercent = 0
            DownloadService.begin(app, "wake-word", "Hey Lydia wake word")
            try {
                downloadArchive(app) { pct ->
                    // Download is ~90% of the work; extraction the rest.
                    val overall = (pct * 9) / 10
                    downloadPercent = overall
                    DownloadService.update(app, "wake-word", overall, "downloading")
                    onProgress(overall)
                }
                DownloadService.update(app, "wake-word", 95, "extracting")
                onProgress(95)
                extractArchive(app)
                if (!modelReady(app)) {
                    throw IllegalStateException(
                        "Wake-word model unpacked incompletely — try downloading again."
                    )
                }
                writeKeywordsFile(app)
                downloadPercent = 100
                onProgress(100)
            } finally {
                downloading = false
                DownloadService.finish(app, "wake-word")
            }
        }

        private fun downloadArchive(context: Context, onProgress: (Int) -> Unit) {
            val part = partFile(context)
            part.parentFile?.mkdirs()
            var existing = if (part.exists()) part.length() else 0L
            if (existing > MODEL_ARCHIVE_BYTES) {
                part.delete()
                existing = 0
            }
            if (existing == MODEL_ARCHIVE_BYTES) {
                moveIntoPlace(part, archiveFile(context))
                onProgress(100)
                return
            }
            // Follow redirects by hand so the Range header survives
            // (same approach as LocalTtsPlugin.downloadToFile).
            var url = MODEL_URL
            var conn: HttpURLConnection
            var redirects = 0
            while (true) {
                conn = URL(url).openConnection() as HttpURLConnection
                conn.instanceFollowRedirects = false
                conn.connectTimeout = 30_000
                conn.readTimeout = 60_000
                if (existing > 0) conn.setRequestProperty("Range", "bytes=$existing-")
                conn.connect()
                val location = conn.getHeaderField("Location")
                if (conn.responseCode in 300..399 && location != null && redirects < 5) {
                    url = location
                    redirects++
                    conn.disconnect()
                    continue
                }
                break
            }
            val code = conn.responseCode
            if (code != HttpURLConnection.HTTP_OK && code != HttpURLConnection.HTTP_PARTIAL) {
                throw IllegalStateException(
                    "Wake-word model download failed (HTTP $code). " +
                        "Check your connection and try again."
                )
            }
            if (code == HttpURLConnection.HTTP_OK && existing > 0) existing = 0
            BufferedInputStream(conn.inputStream).use { input ->
                FileOutputStream(part, existing > 0).use { out ->
                    val buf = ByteArray(64 * 1024)
                    var done = existing
                    var lastReport = 0L
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        done += n
                        if (done - lastReport > 256 * 1024) {
                            lastReport = done
                            onProgress(
                                ((done * 100) / MODEL_ARCHIVE_BYTES).toInt().coerceIn(0, 100)
                            )
                        }
                    }
                }
            }
            if (part.length() < MODEL_ARCHIVE_BYTES / 2) {
                throw IllegalStateException(
                    "Wake-word model download came up short — tap again to resume it."
                )
            }
            moveIntoPlace(part, archiveFile(context))
            onProgress(100)
        }

        private fun moveIntoPlace(part: File, dest: File) {
            dest.delete()
            if (!part.renameTo(dest)) {
                part.copyTo(dest, overwrite = true)
                part.delete()
            }
        }

        /** Unpack only the files the spotter needs, stripping the
         *  archive's single top-level folder. */
        private fun extractArchive(context: Context) {
            val dest = modelDir(context)
            dest.deleteRecursively()
            dest.mkdirs()
            val destCanonical = dest.canonicalPath
            TarArchiveInputStream(
                BZip2CompressorInputStream(
                    BufferedInputStream(FileInputStream(archiveFile(context)))
                )
            ).use { tar ->
                var entry = tar.nextEntry
                while (entry != null) {
                    val rel = entry.name.substringAfter('/', "")
                    if (rel in KEEP && !entry.isDirectory) {
                        val outFile = File(dest, rel)
                        // Zip-slip guard: never write outside the model folder.
                        if (outFile.canonicalPath.startsWith(destCanonical)) {
                            outFile.parentFile?.mkdirs()
                            FileOutputStream(outFile).use { tar.copyTo(it) }
                        }
                    }
                    entry = tar.nextEntry
                }
            }
            archiveFile(context).delete()
        }

        private fun ensureChannel(nm: NotificationManager) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            if (nm.getNotificationChannel(CHANNEL_ID) != null) return
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Wake word",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "Shown while Lydia listens for \"Hey Lydia\""
                    setShowBadge(false)
                }
            )
        }
    }
}

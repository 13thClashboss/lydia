package app.lydia.assistant

import android.Manifest
import android.app.Activity
import android.app.role.RoleManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractor
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractorConfig
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import kotlin.math.sqrt

/**
 * Phase 2+3 bridge ("Assistant" plugin):
 *
 *  - Default-assistant role: isDefaultAssistant / requestAssistantRole
 *    (RoleManager ROLE_ASSISTANT, settings-screen fallback).
 *  - Assist launches: `assistLaunch` event + getPendingAssist() — fired
 *    when the system assist gesture or "Hey Lydia" opens the app, so JS
 *    can jump straight into a local call.
 *  - Wake word: startWakeWord (downloads the ~17.6 MB KWS model on first
 *    use) / stopWakeWord / pauseWakeWord / resumeWakeWord / wakeWordStatus.
 *  - Speaker enrollment/verification (Phase 3 voiceprint): enrollSpeaker
 *    records ~3 s natively, computes a sherpa-onnx speaker embedding
 *    (3D-Speaker ERes2Net, ~39.6 MB model downloaded on demand), stores
 *    embedding + WAV in app-private storage; verifySpeaker records again
 *    and cosine-compares. If the model can't download, the WAV is still
 *    stored and the result says so honestly (enrolled=false) — no crash,
 *    no fake voiceprint.
 *
 * Integrator: registerPlugin(AssistantPlugin.class) in MainActivity and
 * declare the services/permissions — see /tmp/phase23-notes.md.
 */
@CapacitorPlugin(
    name = "Assistant",
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone"),
    ],
)
class AssistantPlugin : Plugin() {

    /** Serializes mic + model work: enrollment, verification, downloads. */
    private val ioExecutor = Executors.newSingleThreadExecutor()

    private var pendingAssist: JSObject? = null

    @Volatile private var speakerDownloading = false
    @Volatile private var speakerDownloadPercent = 0

    override fun load() {
        super.load()
        if (activity is AssistantPanelActivity) return
        activity?.intent?.let { captureAssist(it) }
        AssistantLaunch.consumePending()?.let { recordPending(it) }
    }

    override fun handleOnNewIntent(intent: Intent) {
        super.handleOnNewIntent(intent)
        if (activity is AssistantPanelActivity) return
        captureAssist(intent)
        AssistantLaunch.consumePending()?.let { recordPending(it) }
    }

    override fun handleOnDestroy() {
        ioExecutor.shutdownNow()
        super.handleOnDestroy()
    }

    // ------------------------------------------------------------------
    // Assist launches
    // ------------------------------------------------------------------

    private fun captureAssist(intent: Intent) {
        val isAssist = intent.getBooleanExtra(AssistantLaunch.EXTRA_ASSIST, false) ||
            intent.action == Intent.ACTION_ASSIST ||
            intent.action == Intent.ACTION_VOICE_COMMAND
        if (!isAssist) return
        recordPending(
            AssistantLaunch.Pending(
                source = intent.getStringExtra(AssistantLaunch.EXTRA_SOURCE)
                    ?: AssistantLaunch.SOURCE_VOICE_INTERACTION,
                keyword = intent.getStringExtra(AssistantLaunch.EXTRA_KEYWORD),
                startLocalCall = intent.getBooleanExtra(
                    AssistantLaunch.EXTRA_START_LOCAL_CALL, true
                ),
                atMs = System.currentTimeMillis(),
            )
        )
    }

    private fun recordPending(p: AssistantLaunch.Pending) {
        val data = JSObject()
            .put("source", p.source)
            .put("keyword", p.keyword ?: "")
            .put("startLocalCall", p.startLocalCall)
            .put("atMs", p.atMs)
        pendingAssist = data
        notifyListeners("assistLaunch", data, true)
    }

    /** JS calls this on startup/foreground; returns {source:""} if none. */
    @PluginMethod
    fun getPendingAssist(call: PluginCall) {
        val data = pendingAssist
        pendingAssist = null
        call.resolve(data ?: JSObject().put("source", ""))
    }

    // ------------------------------------------------------------------
    // Default-assistant role
    // ------------------------------------------------------------------

    private fun roleManager(): RoleManager? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            context.getSystemService(RoleManager::class.java)
        } else {
            null
        }

    private fun isDefaultAssistantNow(): Boolean {
        val rm = roleManager()
        if (rm != null && rm.isRoleAvailable(RoleManager.ROLE_ASSISTANT)) {
            return rm.isRoleHeld(RoleManager.ROLE_ASSISTANT)
        }
        // Pre-Android-10 / no RoleManager: the secure setting names the
        // voice-interaction component, e.g. "pkg/pkg.AssistantService".
        val current = Settings.Secure.getString(
            context.contentResolver, "voice_interaction_service"
        ) ?: Settings.Secure.getString(context.contentResolver, "assistant")
        return current != null &&
            ComponentName.unflattenFromString(current)?.packageName == context.packageName
    }

    @PluginMethod
    fun isDefaultAssistant(call: PluginCall) {
        val rm = roleManager()
        val current = Settings.Secure.getString(
            context.contentResolver, "voice_interaction_service"
        ) ?: ""
        call.resolve(
            JSObject()
                .put("isDefault", isDefaultAssistantNow())
                .put(
                    "roleAvailable",
                    rm?.isRoleAvailable(RoleManager.ROLE_ASSISTANT) == true
                )
                .put("currentAssistant", current)
        )
    }

    /**
     * Ask for the assistant role. Resolves {granted, method} where method
     * is "already" | "role" | "settings". The settings path only means the
     * settings screen opened — JS should re-check isDefaultAssistant when
     * the app next foregrounds.
     */
    @PluginMethod
    fun requestAssistantRole(call: PluginCall) {
        if (isDefaultAssistantNow()) {
            call.resolve(JSObject().put("granted", true).put("method", "already"))
            return
        }
        val rm = roleManager()
        if (rm != null && rm.isRoleAvailable(RoleManager.ROLE_ASSISTANT)) {
            try {
                val intent = rm.createRequestRoleIntent(RoleManager.ROLE_ASSISTANT)
                startActivityForResult(call, intent, "assistantRoleResult")
                return
            } catch (e: Exception) {
                Log.w(TAG, "role request failed, falling back to settings: ${e.message}")
            }
        }
        openAssistantSettingsInternal(call)
    }

    @ActivityCallback
    fun assistantRoleResult(call: PluginCall, result: ActivityResult) {
        // Trust the role state, not just the result code (some OEMs return
        // CANCELED even after granting).
        val granted = isDefaultAssistantNow() ||
            result.resultCode == Activity.RESULT_OK
        call.resolve(JSObject().put("granted", granted).put("method", "role"))
    }

    @PluginMethod
    fun openAssistantSettings(call: PluginCall) {
        openAssistantSettingsInternal(call)
    }

    private fun openAssistantSettingsInternal(call: PluginCall) {
        val candidates = listOf(
            Intent(Settings.ACTION_VOICE_INPUT_SETTINGS),
            Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS),
            Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:${context.packageName}"),
            ),
        )
        for (intent in candidates) {
            try {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(intent)
                call.resolve(
                    JSObject()
                        .put("granted", isDefaultAssistantNow())
                        .put("method", "settings")
                )
                return
            } catch (_: ActivityNotFoundException) {
                // Try the next screen.
            } catch (e: Exception) {
                Log.w(TAG, "settings intent failed: ${e.message}")
            }
        }
        call.reject("Could not open the assistant settings screen on this phone.")
    }

    // ------------------------------------------------------------------
    // Wake word
    // ------------------------------------------------------------------

    private fun wakeStatus(): JSObject = JSObject()
        .put("running", WakeWordService.isRunning())
        .put("paused", WakeWordService.isPaused())
        .put("state", WakeWordService.state)
        .put("modelDownloaded", WakeWordService.modelReady(context))
        .put("modelSizeBytes", WakeWordService.MODEL_ARCHIVE_BYTES)
        .put("downloading", WakeWordService.downloading)
        .put("downloadPercent", WakeWordService.downloadPercent)
        .put("lastError", WakeWordService.lastError ?: "")
        .put("lastDetectedAtMs", WakeWordService.lastDetectedAtMs)
        .put("lastKeyword", WakeWordService.lastKeyword ?: "")
        .put(
            "micPermission",
            context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
        )

    @PluginMethod
    fun wakeWordStatus(call: PluginCall) {
        call.resolve(wakeStatus())
    }

    /** Download the KWS model without starting to listen (Settings button). */
    @PluginMethod
    fun downloadWakeWordModel(call: PluginCall) {
        ioExecutor.execute {
            try {
                WakeWordService.ensureModel(context) { pct ->
                    notifyListeners(
                        "wakeWordDownloadProgress",
                        JSObject().put("percent", pct),
                    )
                }
                call.resolve(wakeStatus())
            } catch (e: Exception) {
                call.reject(e.message ?: "Wake-word model download failed.")
            }
        }
    }

    /**
     * Start listening for "Hey Lydia". Downloads the model first if needed
     * (opts.downloadIfMissing, default true; progress via
     * wakeWordDownloadProgress events). Asks for mic permission if needed.
     * Must be called while the app is in the foreground (Android 14+ mic
     * foreground-service rule) — which a Settings toggle naturally is.
     */
    @PluginMethod
    fun startWakeWord(call: PluginCall) {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissionForAlias("microphone", call, "wakeWordMicPermission")
            return
        }
        startWakeWordInternal(call)
    }

    @PermissionCallback
    fun wakeWordMicPermission(call: PluginCall) {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            startWakeWordInternal(call)
        } else {
            call.reject("Microphone permission is needed for the wake word.")
        }
    }

    private fun startWakeWordInternal(call: PluginCall) {
        val downloadIfMissing = call.getBoolean("downloadIfMissing", true) ?: true
        requestNotificationPermission(activity)
        ioExecutor.execute {
            try {
                if (!WakeWordService.modelReady(context)) {
                    if (!downloadIfMissing) {
                        call.reject("Wake-word model is not downloaded yet.")
                        return@execute
                    }
                    WakeWordService.ensureModel(context) { pct ->
                        notifyListeners(
                            "wakeWordDownloadProgress",
                            JSObject().put("percent", pct),
                        )
                    }
                }
                WakeWordService.start(context)
                // Give the service a beat to flip state / fail honestly.
                Thread.sleep(400)
                val status = wakeStatus()
                if (WakeWordService.state == WakeWordService.STATE_ERROR) {
                    call.reject(
                        WakeWordService.lastError
                            ?: "Wake word could not start."
                    )
                } else {
                    call.resolve(status)
                }
            } catch (e: Exception) {
                call.reject(e.message ?: "Wake word could not start.")
            }
        }
    }

    @PluginMethod
    fun stopWakeWord(call: PluginCall) {
        WakeWordService.stop(context)
        call.resolve(wakeStatus())
    }

    @PluginMethod
    fun pauseWakeWord(call: PluginCall) {
        WakeWordService.pause(context)
        call.resolve(wakeStatus())
    }

    /** Resume after a wake-triggered call ends (or start if not running). */
    @PluginMethod
    fun resumeWakeWord(call: PluginCall) {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            call.reject("Microphone permission is needed for the wake word.")
            return
        }
        if (!WakeWordService.modelReady(context)) {
            call.reject("Wake-word model is not downloaded yet.")
            return
        }
        WakeWordService.resume(context)
        call.resolve(wakeStatus())
    }

    // ------------------------------------------------------------------
    // Speaker enrollment / verification
    // ------------------------------------------------------------------

    private fun speakerDir() = File(context.filesDir, "speaker")
    private fun speakerModelFile() = File(speakerDir(), SPEAKER_MODEL_NAME)
    private fun enrollmentFile() = File(speakerDir(), "enrollment.json")
    private fun enrollWavFile() = File(speakerDir(), "enroll.wav")

    private fun speakerModelReady(): Boolean = speakerModelFile().length() > 1_000_000

    private fun readEnrollment(): JSONObject? {
        val f = enrollmentFile()
        if (!f.exists()) return null
        return try {
            JSONObject(f.readText())
        } catch (_: Exception) {
            null
        }
    }

    @PluginMethod
    fun speakerStatus(call: PluginCall) {
        val enrollment = readEnrollment()
        call.resolve(
            JSObject()
                .put("enrolled", enrollment != null)
                .put("name", enrollment?.optString("name") ?: "")
                .put("dim", enrollment?.optInt("dim") ?: 0)
                .put("enrolledAtMs", enrollment?.optLong("enrolledAtMs") ?: 0L)
                .put("wavStored", enrollWavFile().length() > 44)
                .put("modelDownloaded", speakerModelReady())
                .put("modelSizeBytes", SPEAKER_MODEL_BYTES)
                .put("downloading", speakerDownloading)
                .put("downloadPercent", speakerDownloadPercent)
        )
    }

    /** Download the speaker-embedding model without recording. */
    @PluginMethod
    fun downloadSpeakerModel(call: PluginCall) {
        ioExecutor.execute {
            try {
                ensureSpeakerModel { pct ->
                    notifyListeners(
                        "speakerModelProgress",
                        JSObject().put("percent", pct),
                    )
                }
                call.resolve(JSObject().put("modelDownloaded", true))
            } catch (e: Exception) {
                call.reject(e.message ?: "Speaker model download failed.")
            }
        }
    }

    /**
     * Record opts.seconds (default 3, clamped 1-10) and enroll the voice.
     * Resolves {enrolled, dim, seconds, rms, wavStored, error?}. If the
     * model download fails the WAV is kept and enrolled=false with the
     * reason — JS can offer a retry that reuses the stored WAV via
     * enrollSpeaker({fromStoredWav:true}) once back online.
     */
    @PluginMethod
    fun enrollSpeaker(call: PluginCall) {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissionForAlias("microphone", call, "enrollMicPermission")
            return
        }
        enrollSpeakerInternal(call)
    }

    @PermissionCallback
    fun enrollMicPermission(call: PluginCall) {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            enrollSpeakerInternal(call)
        } else {
            call.reject("Microphone permission is needed to enroll your voice.")
        }
    }

    private fun enrollSpeakerInternal(call: PluginCall) {
        val seconds = (call.getInt("seconds") ?: 3).coerceIn(1, 10)
        val name = call.getString("name")?.takeIf { it.isNotBlank() } ?: "Owner"
        val fromStoredWav = call.getBoolean("fromStoredWav", false) ?: false
        ioExecutor.execute {
            try {
                val samples: FloatArray
                val rms: Double
                if (fromStoredWav && enrollWavFile().length() > 44) {
                    samples = readWavSamples(enrollWavFile())
                    rms = rmsOf(samples)
                } else {
                    val recorded = recordWithWakePaused(seconds)
                    samples = recorded
                    rms = rmsOf(samples)
                    speakerDir().mkdirs()
                    writeWav(enrollWavFile(), samples)
                }
                if (rms < QUIET_RMS) {
                    call.reject(
                        "That was too quiet to enroll — hold the phone closer " +
                            "and speak normally for the full $seconds seconds."
                    )
                    return@execute
                }
                try {
                    ensureSpeakerModel { pct ->
                        notifyListeners(
                            "speakerModelProgress",
                            JSObject().put("percent", pct),
                        )
                    }
                } catch (e: Exception) {
                    // Honest degrade: WAV stored, no voiceprint yet.
                    call.resolve(
                        JSObject()
                            .put("enrolled", false)
                            .put("wavStored", true)
                            .put("seconds", seconds)
                            .put("rms", rms)
                            .put(
                                "error",
                                e.message
                                    ?: "Speaker model could not download."
                            )
                    )
                    return@execute
                }
                val embedding = computeEmbedding(samples)
                val json = JSONObject()
                    .put("name", name)
                    .put("dim", embedding.size)
                    .put("enrolledAtMs", System.currentTimeMillis())
                    .put("model", SPEAKER_MODEL_NAME)
                    .put("embedding", JSONArray(embedding.map { it.toDouble() }))
                speakerDir().mkdirs()
                enrollmentFile().writeText(json.toString())
                call.resolve(
                    JSObject()
                        .put("enrolled", true)
                        .put("name", name)
                        .put("dim", embedding.size)
                        .put("seconds", seconds)
                        .put("rms", rms)
                        .put("wavStored", true)
                )
            } catch (e: Exception) {
                call.reject(e.message ?: "Speaker enrollment failed.")
            }
        }
    }

    /**
     * Record opts.seconds (default 3) and compare against the enrollment.
     * Resolves {match, score, threshold, quiet}. Threshold default 0.5 —
     * same-speaker ERes2Net cosine usually lands well above it, different
     * speakers below; JS can pass its own after on-device calibration.
     */
    @PluginMethod
    fun verifySpeaker(call: PluginCall) {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissionForAlias("microphone", call, "verifyMicPermission")
            return
        }
        verifySpeakerInternal(call)
    }

    @PermissionCallback
    fun verifyMicPermission(call: PluginCall) {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            verifySpeakerInternal(call)
        } else {
            call.reject("Microphone permission is needed to verify your voice.")
        }
    }

    private fun verifySpeakerInternal(call: PluginCall) {
        val seconds = (call.getInt("seconds") ?: 3).coerceIn(1, 10)
        val threshold = call.getDouble("threshold") ?: DEFAULT_THRESHOLD
        ioExecutor.execute {
            try {
                val enrollment = readEnrollment()
                    ?: throw IllegalStateException(
                        "No voice enrolled yet — enroll first, then verify."
                    )
                val stored = enrollment.optJSONArray("embedding")
                    ?: throw IllegalStateException("Stored voiceprint is unreadable.")
                val enrolled = FloatArray(stored.length()) {
                    stored.optDouble(it).toFloat()
                }
                if (!speakerModelReady()) {
                    ensureSpeakerModel { pct ->
                        notifyListeners(
                            "speakerModelProgress",
                            JSObject().put("percent", pct),
                        )
                    }
                }
                val samples = recordWithWakePaused(seconds)
                val rms = rmsOf(samples)
                if (rms < QUIET_RMS) {
                    call.resolve(
                        JSObject()
                            .put("match", false)
                            .put("score", 0.0)
                            .put("threshold", threshold)
                            .put("quiet", true)
                    )
                    return@execute
                }
                val probe = computeEmbedding(samples)
                val score = cosine(enrolled, probe)
                call.resolve(
                    JSObject()
                        .put("match", score >= threshold)
                        .put("score", score)
                        .put("threshold", threshold)
                        .put("quiet", false)
                )
            } catch (e: Exception) {
                call.reject(e.message ?: "Speaker verification failed.")
            }
        }
    }

    @PluginMethod
    fun deleteSpeakerEnrollment(call: PluginCall) {
        ioExecutor.execute {
            enrollmentFile().delete()
            enrollWavFile().delete()
            call.resolve(JSObject().put("enrolled", false))
        }
    }

    // ------------------------------------------------------------------
    // Recording + embedding internals
    // ------------------------------------------------------------------

    /** Pause wake-word listening while we record (one mic at a time),
     *  resume afterwards if it was listening. */
    private fun recordWithWakePaused(seconds: Int): FloatArray {
        val wasListening = WakeWordService.isRunning() && !WakeWordService.isPaused()
        if (wasListening) {
            WakeWordService.pause(context)
            Thread.sleep(350) // let the loop stop its recorder
        }
        try {
            return recordSeconds(seconds)
        } finally {
            if (wasListening) WakeWordService.resume(context)
        }
    }

    private fun recordSeconds(seconds: Int): FloatArray {
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuf <= 0) throw IllegalStateException("Microphone is unavailable.")
        val recorder = AudioRecord(
            MediaRecorder.AudioSource.MIC,
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minBuf, SAMPLE_RATE),
        )
        try {
            if (recorder.state != AudioRecord.STATE_INITIALIZED) {
                throw IllegalStateException("Microphone could not be opened.")
            }
            val total = SAMPLE_RATE * seconds
            val pcm = ShortArray(total)
            recorder.startRecording()
            var filled = 0
            while (filled < total) {
                val n = recorder.read(pcm, filled, total - filled)
                if (n <= 0) throw IllegalStateException("Microphone stopped mid-recording.")
                filled += n
            }
            return FloatArray(total) { pcm[it] / 32768f }
        } finally {
            try { recorder.stop() } catch (_: Exception) {}
            recorder.release()
        }
    }

    private fun computeEmbedding(samples: FloatArray): FloatArray {
        val extractor = SpeakerEmbeddingExtractor(
            assetManager = null,
            config = SpeakerEmbeddingExtractorConfig(
                model = speakerModelFile().absolutePath,
                numThreads = 2,
                debug = false,
            ),
        )
        val stream = extractor.createStream()
        try {
            stream.acceptWaveform(samples, SAMPLE_RATE)
            stream.inputFinished()
            if (!extractor.isReady(stream)) {
                throw IllegalStateException(
                    "Recording was too short to compute a voiceprint."
                )
            }
            val embedding = extractor.compute(stream)
            if (embedding.isEmpty()) {
                throw IllegalStateException("Voiceprint computation returned nothing.")
            }
            return embedding
        } finally {
            try { stream.release() } catch (_: Exception) {}
            try { extractor.release() } catch (_: Exception) {}
        }
    }

    private fun cosine(a: FloatArray, b: FloatArray): Double {
        val n = minOf(a.size, b.size)
        if (n == 0) return 0.0
        var dot = 0.0
        var normA = 0.0
        var normB = 0.0
        for (i in 0 until n) {
            dot += a[i].toDouble() * b[i]
            normA += a[i].toDouble() * a[i]
            normB += b[i].toDouble() * b[i]
        }
        if (normA <= 0 || normB <= 0) return 0.0
        return dot / (sqrt(normA) * sqrt(normB))
    }

    private fun rmsOf(samples: FloatArray): Double {
        if (samples.isEmpty()) return 0.0
        var sum = 0.0
        for (s in samples) sum += s.toDouble() * s
        return sqrt(sum / samples.size)
    }

    /** 16 kHz mono PCM16 WAV (44-byte header) — same shape sherpa expects. */
    private fun writeWav(file: File, samples: FloatArray) {
        val dataBytes = samples.size * 2
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
        header.put("RIFF".toByteArray(Charsets.US_ASCII))
        header.putInt(36 + dataBytes)
        header.put("WAVE".toByteArray(Charsets.US_ASCII))
        header.put("fmt ".toByteArray(Charsets.US_ASCII))
        header.putInt(16) // PCM fmt chunk size
        header.putShort(1) // PCM
        header.putShort(1) // mono
        header.putInt(SAMPLE_RATE)
        header.putInt(SAMPLE_RATE * 2) // byte rate
        header.putShort(2) // block align
        header.putShort(16) // bits per sample
        header.put("data".toByteArray(Charsets.US_ASCII))
        header.putInt(dataBytes)
        FileOutputStream(file).use { out ->
            out.write(header.array())
            val buf = ByteBuffer.allocate(dataBytes).order(ByteOrder.LITTLE_ENDIAN)
            for (s in samples) {
                buf.putShort((s.coerceIn(-1f, 1f) * 32767f).toInt().toShort())
            }
            out.write(buf.array())
        }
    }

    /** Read back a WAV written by [writeWav] (fixed 44-byte header). */
    private fun readWavSamples(file: File): FloatArray {
        val bytes = file.readBytes()
        if (bytes.size <= 44) throw IllegalStateException("Stored recording is empty.")
        val buf = ByteBuffer.wrap(bytes, 44, bytes.size - 44)
            .order(ByteOrder.LITTLE_ENDIAN)
        val count = (bytes.size - 44) / 2
        return FloatArray(count) { buf.getShort(it * 2) / 32768f }
    }

    /** Blocking download of the speaker model; resumes via .part + Range. */
    @Synchronized
    private fun ensureSpeakerModel(onProgress: (Int) -> Unit = {}) {
        if (speakerModelReady()) return
        speakerDir().mkdirs()
        val part = File(speakerDir(), "$SPEAKER_MODEL_NAME.part")
        var existing = if (part.exists()) part.length() else 0L
        if (existing > SPEAKER_MODEL_BYTES) {
            part.delete()
            existing = 0
        }
        speakerDownloading = true
        speakerDownloadPercent = 0
        DownloadService.begin(context, "speaker-model", "Voiceprint model")
        try {
            if (existing < SPEAKER_MODEL_BYTES) {
                var url = SPEAKER_MODEL_URL
                var conn: HttpURLConnection
                var redirects = 0
                while (true) {
                    conn = URL(url).openConnection() as HttpURLConnection
                    conn.instanceFollowRedirects = false
                    conn.connectTimeout = 30_000
                    conn.readTimeout = 60_000
                    if (existing > 0) {
                        conn.setRequestProperty("Range", "bytes=$existing-")
                    }
                    conn.connect()
                    val location = conn.getHeaderField("Location")
                    if (conn.responseCode in 300..399 && location != null &&
                        redirects < 5
                    ) {
                        url = location
                        redirects++
                        conn.disconnect()
                        continue
                    }
                    break
                }
                val code = conn.responseCode
                if (code != HttpURLConnection.HTTP_OK &&
                    code != HttpURLConnection.HTTP_PARTIAL
                ) {
                    throw IllegalStateException(
                        "Speaker model download failed (HTTP $code). " +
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
                            if (done - lastReport > 512 * 1024) {
                                lastReport = done
                                val pct = ((done * 100) / SPEAKER_MODEL_BYTES)
                                    .toInt().coerceIn(0, 100)
                                speakerDownloadPercent = pct
                                DownloadService.update(
                                    context, "speaker-model", pct, "downloading"
                                )
                                onProgress(pct)
                            }
                        }
                    }
                }
            }
            if (part.length() < SPEAKER_MODEL_BYTES / 2) {
                throw IllegalStateException(
                    "Speaker model download came up short — tap again to resume it."
                )
            }
            val dest = speakerModelFile()
            dest.delete()
            if (!part.renameTo(dest)) {
                part.copyTo(dest, overwrite = true)
                part.delete()
            }
            speakerDownloadPercent = 100
            onProgress(100)
        } finally {
            speakerDownloading = false
            DownloadService.finish(context, "speaker-model")
        }
    }

    private companion object {
        const val TAG = "LydiaAssistant"
        const val SAMPLE_RATE = 16000
        const val QUIET_RMS = 0.005
        const val DEFAULT_THRESHOLD = 0.5

        // 3D-Speaker ERes2Net base (512-dim embedding, 16 kHz). Note the
        // upstream release tag really is spelled "speaker-recongition".
        const val SPEAKER_MODEL_NAME =
            "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"
        const val SPEAKER_MODEL_URL =
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/" +
                "speaker-recongition-models/" + SPEAKER_MODEL_NAME
        const val SPEAKER_MODEL_BYTES = 39_593_762L
    }
}

package app.lydia.assistant

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.KeyguardManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import com.k2fsa.sherpa.onnx.KeywordSpotter
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineStream
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractor
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractorConfig
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.json.JSONObject
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.sqrt

/**
 * Phase 3: "Lydia" / "Hey Lydia" wake word, always-on.
 *
 * A microphone foreground service running sherpa-onnx open-vocabulary
 * keyword spotting (the same bundled AAR the local voices use — verified:
 * com.k2fsa.sherpa.onnx.KeywordSpotter is in sherpa-onnx v1.13.8) with the
 * English zipformer KWS model. The model is NOT bundled in the APK; it
 * downloads on demand (~17.6 MB) from the official sherpa-onnx GitHub
 * release into app-private storage, exactly like the TTS voice packs.
 *
 * On detection the app is launched with the assist extra (local call
 * requested) and listening PAUSES — the local call needs the mic, and two
 * recorders fighting over it helps nobody. Listening then AUTO-REARMS on
 * its own: JS resuming when the call ends is only the fast path. A native
 * watchdog also rearms after a grace period once no other recorder and no
 * call audio (TTS/music stream) has been active for a few seconds, so a
 * call that ends with no turns, a launch that never lands, or a JS resume
 * that never fires can no longer leave the wake word dead until a manual
 * tap. While listening, if another recorder grabs the mic (the call's
 * speech recognizer restarting, enrollment, another app) the service
 * yields the mic the same way and rearms when it frees up. Only an
 * explicit Pause on the notification (or Stop) stays paused.
 *
 * Sensitivity is a 0-100 slider setting (default 70 = normal speaking
 * volume; 50 reproduces the old fixed tuning). It maps onto the sherpa
 * keyword boost/threshold and is persisted natively, so it survives
 * process death; changing it live recreates the spotter in place.
 *
 * Enrolled-voice gate: when a voiceprint is enrolled (AssistantPlugin
 * speaker enrollment) the wake utterance itself is embedded with the
 * same sherpa speaker model and must cosine-match the enrollment before
 * anything launches. No enrollment = gate open (any voice), matching the
 * "only my voice once enrolled" promise; enrollment present but model /
 * embedding unreadable = fail closed and keep listening.
 *
 * Lock screen: a detection while locked / screen-off posts a
 * full-screen-intent alert notification and tries a direct launch.
 * Showing over the keyguard additionally needs MainActivity
 * showWhenLocked/turnScreenOn + USE_FULL_SCREEN_INTENT/WAKE_LOCK in the
 * manifest (integrator-owned); without them this degrades to a
 * lock-screen heads-up the user taps, never a crash.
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
                setEnabled(applicationContext, false)
                stopListening()
                return START_NOT_STICKY
            }
            ACTION_PAUSE -> {
                // Notification Pause is the one pause that must NOT
                // auto-rearm — the user asked for quiet.
                if (!running.get()) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                enterPause(PAUSE_MANUAL, rearmDelayMs = 0L)
                return START_STICKY
            }
            ACTION_SET_SENSITIVITY -> {
                val value = intent.getIntExtra(EXTRA_SENSITIVITY, sensitivity)
                applySensitivity(applicationContext, value)
                if (!running.get()) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                refreshNotification()
                return START_STICKY
            }
            ACTION_RESUME -> {
                clearPause()
                if (running.get()) {
                    refreshNotification()
                    return START_STICKY
                }
                // Not running (e.g. process was killed): fall through to start.
            }
        }
        // ACTION_START, or a null intent from a START_STICKY restart after
        // the process was killed: if the user left the wake word on, come
        // back listening without waiting for the app to be opened.
        startListening()
        return START_STICKY
    }

    override fun onDestroy() {
        running.set(false)
        clearPause()
        if (state == STATE_LISTENING || state == STATE_PAUSED) state = STATE_STOPPED
        super.onDestroy()
    }

    /** Pause with a reason; [rearmDelayMs] > 0 arms the auto-rearm watchdog. */
    private fun enterPause(reason: String, rearmDelayMs: Long) {
        val now = System.currentTimeMillis()
        pauseReason = reason
        pausedSinceMs = now
        lastMicActivityMs = now
        autoRearmAtMs = if (rearmDelayMs > 0) now + rearmDelayMs else 0L
        paused.set(true)
        state = STATE_PAUSED
        refreshNotification()
    }

    private fun clearPause() {
        paused.set(false)
        pauseReason = PAUSE_NONE
        autoRearmAtMs = 0L
        pausedSinceMs = 0L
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
        loadPersistedSettings(applicationContext)
        setEnabled(applicationContext, true)
        if (running.get()) {
            clearPause()
            refreshNotification()
            return
        }
        running.set(true)
        clearPause()
        lastError = null
        state = STATE_LISTENING
        refreshNotification()
        Thread({ listenLoop() }, "lydia-wake-word").apply { isDaemon = true }.start()
    }

    private fun stopListening() {
        running.set(false)
        clearPause()
        state = STATE_STOPPED
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun fail(message: String) {
        Log.w(TAG, message)
        lastError = message
        state = STATE_ERROR
        running.set(false)
        clearPause()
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
     * Pause/resume/stop/sensitivity are flags this loop polls; a
     * sensitivity change bumps [configGeneration] and the loop recreates
     * the spotter with fresh keywords without dropping the service.
     * Transient failures (mic yanked, route change) retry with backoff
     * instead of dying: always-on means always-on. Only repeated failure
     * or a revoked mic permission stops the service, with state=error.
     */
    private fun listenLoop() {
        var failures = 0
        var lastDetectMs = 0L
        val ring = RingBuffer(RING_SAMPLES)
        try {
            while (running.get()) {
                val generation = configGeneration
                var recorder: AudioRecord? = null
                var spotter: KeywordSpotter? = null
                var stream: OnlineStream? = null
                try {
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
                            keywordsScore = boostFor(sensitivity),
                            keywordsThreshold = thresholdFor(sensitivity),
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
                        // >= 2 s of 16-bit mono: headroom so the voice-gate
                        // embedding compute can't overflow the mic buffer.
                        maxOf(minBuf, SAMPLE_RATE * 4),
                    )
                    if (recorder.state != AudioRecord.STATE_INITIALIZED) {
                        throw IllegalStateException("Microphone could not be opened.")
                    }
                    // A session recreated while paused (sensitivity
                    // change, failure retry) must not grab the mic from
                    // the call it yielded to.
                    var recording = false
                    if (!paused.get()) {
                        recorder.startRecording()
                        recording = true
                    }
                    ring.clear()

                    val pcm = ShortArray(CHUNK_SAMPLES)
                    val floats = FloatArray(CHUNK_SAMPLES)
                    var readErrors = 0
                    var lastYieldCheckMs = 0L
                    if (!paused.get()) {
                        state = STATE_LISTENING
                        refreshNotification()
                    }

                    while (running.get() && generation == configGeneration) {
                        if (paused.get() || held()) {
                            if (recording) {
                                try { recorder.stop() } catch (_: Exception) {}
                                recording = false
                                state = STATE_PAUSED
                                refreshNotification()
                            }
                            // Dictation/call holding the mic (held) is
                            // not a pause: resume the moment it frees.
                            if (paused.get()) maybeAutoRearm()
                            Thread.sleep(if (held()) 60 else 200)
                            continue
                        }
                        if (!recording) {
                            // Another recorder may have grabbed the mic
                            // while we were paused (call recognizer
                            // restarting): yield instead of fighting it.
                            if (otherRecordingActive(ownSessionId = -1)) {
                                enterPause(PAUSE_MIC_YIELD, MIC_YIELD_QUIET_MS)
                                continue
                            }
                            recorder.startRecording()
                            recording = true
                            state = STATE_LISTENING
                            refreshNotification()
                            // Drop audio buffered across the pause so a
                            // stale half-phrase can't trigger a phantom
                            // detection (or pollute the voice gate).
                            spotter.reset(stream)
                            ring.clear()
                        }
                        val n = recorder.read(pcm, 0, pcm.size)
                        if (n <= 0) {
                            // Mic yanked (another app grabbed it, route
                            // change…). Brief back-off, then recreate the
                            // session if it keeps failing.
                            if (++readErrors > MAX_READ_ERRORS) {
                                throw IllegalStateException("Microphone stopped delivering audio.")
                            }
                            Thread.sleep(200)
                            continue
                        }
                        readErrors = 0
                        failures = 0
                        for (i in 0 until n) floats[i] = pcm[i] / 32768f
                        ring.push(floats, n)
                        // Mic gain for the spotter only (quiet voices);
                        // the voice gate keeps raw audio.
                        for (i in 0 until n) {
                            floats[i] = (floats[i] * 1.8f).coerceIn(-1f, 1f)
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
                                    val launched =
                                        onDetected(result.keyword, ring.snapshot(GATE_SAMPLES))
                                    // A gate-blocked utterance must not
                                    // contaminate the next attempt's window.
                                    if (!launched) ring.clear()
                                }
                            }
                        }
                        // Mic arbitration: if the call's recognizer (or
                        // any other recorder) started while we listen,
                        // yield promptly so it gets clean audio, then
                        // auto-rearm once it frees the mic.
                        val nowMs = System.currentTimeMillis()
                        if (nowMs - lastYieldCheckMs >= YIELD_CHECK_MS) {
                            lastYieldCheckMs = nowMs
                            if (!held() && otherRecordingActive(recorder.audioSessionId)) {
                                Log.i(TAG, "another recorder is active — yielding the mic")
                                enterPause(PAUSE_MIC_YIELD, MIC_YIELD_QUIET_MS)
                            }
                        }
                    }
                    // Sensitivity changed: fall out and recreate the
                    // spotter with the new keywords, still listening.
                } catch (e: Exception) {
                    if (!running.get()) break
                    failures++
                    Log.w(TAG, "wake-word loop failed (attempt $failures)", e)
                    lastError = e.message ?: "Wake word stopped unexpectedly."
                    val micGone = checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
                        PackageManager.PERMISSION_GRANTED
                    if (micGone || failures >= MAX_FAILURES) {
                        state = STATE_ERROR
                        running.set(false)
                        break
                    }
                    state = STATE_PAUSED
                    refreshNotification()
                    // Back off, but stay responsive to Stop.
                    var waited = 0L
                    val backoff = minOf(30_000L, 2_000L * failures)
                    while (running.get() && waited < backoff) {
                        Thread.sleep(200)
                        waited += 200
                    }
                } finally {
                    try { recorder?.stop() } catch (_: Exception) {}
                    try { recorder?.release() } catch (_: Exception) {}
                    try { stream?.release() } catch (_: Exception) {}
                    try { spotter?.release() } catch (_: Exception) {}
                    releaseGateExtractor()
                }
            }
        } finally {
            running.set(false)
            clearPause()
            if (state == STATE_LISTENING || state == STATE_PAUSED) state = STATE_STOPPED
            // If we died on our own (error), don't leave a zombie FGS.
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            } catch (_: Exception) {
            }
        }
    }

    /** True when some recorder other than ours is capturing. */
    private fun otherRecordingActive(ownSessionId: Int): Boolean {
        val am = getSystemService(AudioManager::class.java) ?: return false
        return try {
            am.activeRecordingConfigurations.any { it.clientAudioSessionId != ownSessionId }
        } catch (_: Exception) {
            false
        }
    }

    /**
     * The auto-rearm watchdog, polled while paused. Rearms when the
     * pause's grace deadline has passed AND the mic/call audio has been
     * quiet for [REARM_QUIET_MS] — i.e. the call really is over (or never
     * started), not just between recognition turns. Manual pause never
     * rearms. A hard cap stops music/TTS activity from pinning the wake
     * word off forever after a trigger.
     */
    private fun maybeAutoRearm() {
        if (pauseReason == PAUSE_MANUAL || autoRearmAtMs == 0L) return
        val now = System.currentTimeMillis()
        val am = getSystemService(AudioManager::class.java)
        val micBusy = otherRecordingActive(ownSessionId = -1)
        // Call audio (her TTS reply) rides the music stream; only the
        // post-trigger call pause waits for it — a mic-yield pause must
        // rearm even while music plays.
        val callAudioBusy = pauseReason == PAUSE_CALL && am?.isMusicActive == true
        if (micBusy || callAudioBusy) lastMicActivityMs = now
        if (now < autoRearmAtMs) return
        val capped = pausedSinceMs > 0 && now - pausedSinceMs >= MAX_AUTO_PAUSE_MS
        val quietMs = if (pauseReason == PAUSE_MIC_YIELD) MIC_YIELD_QUIET_MS
            else REARM_QUIET_MS
        if (!micBusy && (capped || now - lastMicActivityMs >= quietMs)) {
            Log.i(TAG, "auto-rearming wake word after $pauseReason pause")
            clearPause()
            // The loop's resume path flips state/notification and resets
            // the spotter; nothing else to do here.
        }
    }

    /**
     * Keyword heard. Runs the enrolled-voice gate first; only a pass
     * pauses listening and launches the call. Returns true if launched.
     * A blocked detection keeps listening (that IS the rearm) — someone
     * else saying "Lydia" must not wake her or kill the listener.
     */
    private fun onDetected(keyword: String, gateAudio: FloatArray): Boolean {
        Log.i(TAG, "wake word detected: $keyword")
        lastDetectedAtMs = System.currentTimeMillis()
        lastKeyword = keyword
        // A call/dictation already owns the mic: never stack a launch.
        if (held()) return false
        if (!voiceGateAllows(gateAudio)) {
            Log.i(TAG, "wake word blocked by voice gate: $lastGateResult score=$lastGateScore")
            return false
        }
        // Pause BEFORE launching so the local call gets a free mic. The
        // watchdog rearms even if JS never resumes (empty call, launch
        // blocked, app killed mid-call).
        enterPause(PAUSE_CALL, CALL_REARM_GRACE_MS)
        launchWakeApp(keyword)
        return true
    }

    // ------------------------------------------------------------------
    // Enrolled-voice gate (same files AssistantPlugin enrollment writes)
    // ------------------------------------------------------------------

    private var gateExtractor: SpeakerEmbeddingExtractor? = null
    private var gateEnrollment: FloatArray? = null
    private var gateEnrollmentMtime: Long = -1L

    private fun speakerDir() = File(filesDir, "speaker")
    private fun enrollmentFile() = File(speakerDir(), "enrollment.json")
    private fun speakerModelFile() = File(speakerDir(), SPEAKER_MODEL_NAME)

    private fun releaseGateExtractor() {
        try { gateExtractor?.release() } catch (_: Exception) {}
        gateExtractor = null
    }

    private fun voiceGateAllows(audio: FloatArray): Boolean {
        lastGateAtMs = System.currentTimeMillis()
        if (!voiceGateEnabled) {
            lastGateResult = GATE_DISABLED
            lastGateScore = -1.0
            return true
        }
        val enroll = enrollmentFile()
        if (!enroll.exists()) {
            // Nobody enrolled: any voice may wake her, as before.
            lastGateResult = GATE_NO_ENROLLMENT
            lastGateScore = -1.0
            gateEnrollment = null
            gateEnrollmentMtime = -1L
            return true
        }
        return try {
            if (speakerModelFile().length() <= 1_000_000) {
                throw IllegalStateException("Voiceprint model is missing.")
            }
            // Reload on re-enrollment while listening.
            if (gateEnrollment == null || enroll.lastModified() != gateEnrollmentMtime) {
                val arr = JSONObject(enroll.readText()).optJSONArray("embedding")
                    ?: throw IllegalStateException("Stored voiceprint is unreadable.")
                gateEnrollment = FloatArray(arr.length()) { arr.optDouble(it).toFloat() }
                gateEnrollmentMtime = enroll.lastModified()
            }
            val enrolled = gateEnrollment!!
            val extractor = gateExtractor ?: SpeakerEmbeddingExtractor(
                assetManager = null,
                config = SpeakerEmbeddingExtractorConfig(
                    model = speakerModelFile().absolutePath,
                    numThreads = 2,
                    debug = false,
                ),
            ).also { gateExtractor = it }
            val stream = extractor.createStream()
            val probe = try {
                stream.acceptWaveform(audio, SAMPLE_RATE)
                stream.inputFinished()
                if (!extractor.isReady(stream)) {
                    throw IllegalStateException("Wake utterance too short for the voice gate.")
                }
                extractor.compute(stream)
            } finally {
                try { stream.release() } catch (_: Exception) {}
            }
            val score = cosine(enrolled, probe)
            lastGateScore = score
            val ok = score >= VOICE_GATE_THRESHOLD
            lastGateResult = if (ok) GATE_MATCH else GATE_NO_MATCH
            ok
        } catch (e: Exception) {
            // Enrolled but unverifiable: fail closed, keep listening, and
            // say why in the status instead of silently waking for anyone.
            Log.w(TAG, "voice gate failed closed", e)
            lastGateResult = GATE_ERROR
            lastGateScore = -1.0
            lastGateError = e.message ?: "Voice gate could not verify."
            releaseGateExtractor()
            false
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

    /** Last-seconds audio ring for the voice gate. Loop-thread only. */
    private class RingBuffer(private val capacity: Int) {
        private val buf = FloatArray(capacity)
        private var writePos = 0
        private var filled = 0

        fun clear() {
            writePos = 0
            filled = 0
        }

        fun push(samples: FloatArray, count: Int) {
            for (i in 0 until count) {
                buf[writePos] = samples[i]
                writePos = (writePos + 1) % capacity
                if (filled < capacity) filled++
            }
        }

        /** The most recent [count] samples, oldest first. */
        fun snapshot(count: Int): FloatArray {
            val n = minOf(count, filled)
            val out = FloatArray(n)
            var pos = (writePos - n + capacity) % capacity
            for (i in 0 until n) {
                out[i] = buf[pos]
                pos = (pos + 1) % capacity
            }
            return out
        }
    }

    // ------------------------------------------------------------------
    // Launch, including from the lock screen / screen off
    // ------------------------------------------------------------------

    private fun launchWakeApp(keyword: String) {
        val keyguard = getSystemService(KeyguardManager::class.java)
        val power = getSystemService(PowerManager::class.java)
        val locked = keyguard?.isKeyguardLocked == true
        val screenOff = power?.isInteractive == false
        // Mic handoff lease: Android can deny a background launch
        // without throwing, so hold the mic briefly even if no
        // Activity ever starts; CallActivity ends the lease on create.
        handoffUntil = android.os.SystemClock.elapsedRealtime() + 5000L
        refreshNotification()
        if (!locked && !screenOff) {
            Handler(Looper.getMainLooper()).post {
                val assistant = AssistantService.current
                if (assistant != null && runCatching {
                    assistant.showSession(
                        android.os.Bundle().apply { putBoolean("wake", true) }, 0,
                    )
                }.isSuccess) return@post
                runCatching { startActivity(CallActivity.intent(this, "local")) }
                    .onFailure { lastError = "Open Lydia to start the call." }
            }
            return
        }
        // Locked or screen off: wake the screen if we're allowed, post
        // a full-screen-intent alert (the Android-sanctioned way to
        // surface over the keyguard), and also try the direct launch —
        // as default assistant it may be exempt from background-launch
        // limits. CallActivity shows over the keyguard / turns the
        // screen on itself.
        try {
            @Suppress("DEPRECATION")
            power?.newWakeLock(
                PowerManager.SCREEN_BRIGHT_WAKE_LOCK or
                    PowerManager.ACQUIRE_CAUSES_WAKEUP,
                "lydia:wake-word",
            )?.acquire(10_000L)
        } catch (_: Exception) {
            // WAKE_LOCK permission not declared yet (integrator-owned
            // manifest); the full-screen intent below still surfaces.
        }
        val intent = CallActivity.intent(this, "local")
            .putExtra("keyword", keyword)
        val pending = PendingIntent.getActivity(
            this, ALERT_REQUEST_CODE, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val nm = getSystemService(NotificationManager::class.java)
        if (nm != null) {
            ensureAlertChannel(nm)
            val alert = NotificationCompat.Builder(this, ALERT_CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("Lydia")
                .setContentText("Listening…")
                .setContentIntent(pending)
                .setFullScreenIntent(pending, true)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setTimeoutAfter(ALERT_TIMEOUT_MS)
                .build()
            try {
                nm.notify(ALERT_NOTIFICATION_ID, alert)
            } catch (e: Exception) {
                Log.w(TAG, "wake alert notification failed: ${e.message}")
            }
            // Don't leave a stale "Listening…" alert hanging around once
            // the call is up (or clearly isn't coming).
            Handler(Looper.getMainLooper()).postDelayed(
                { try { nm.cancel(ALERT_NOTIFICATION_ID) } catch (_: Exception) {} },
                ALERT_TIMEOUT_MS,
            )
        }
        try {
            startActivity(intent)
        } catch (e: Exception) {
            Log.w(TAG, "locked wake launch blocked, alert stands: ${e.message}")
        }
    }

    private fun ensureAlertChannel(nm: NotificationManager) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        if (nm.getNotificationChannel(ALERT_CHANNEL_ID) != null) return
        nm.createNotificationChannel(
            NotificationChannel(
                ALERT_CHANNEL_ID,
                "Wake word alerts",
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = "Shown when Lydia wakes the app from the lock screen"
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
        )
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
                when {
                    isPaused -> "Lydia wake word paused"
                    busy -> "Lydia is using the microphone"
                    else -> "Listening for \"Lydia\" / \"Hey Lydia\""
                }
            )
            .setContentText(
                when {
                    isPaused && pauseReason == PAUSE_MANUAL ->
                        "Tap Resume to listen again"
                    isPaused && pauseReason == PAUSE_CALL ->
                        "In a call — listening again automatically when it ends"
                    isPaused -> "Mic in use — listening again automatically"
                    busy -> "Wake detection resumes automatically"
                    else -> "On-device only — audio never leaves this phone"
                }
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
        private const val ALERT_CHANNEL_ID = "wake-word-alert"
        private const val NOTIFICATION_ID = 4713
        private const val ALERT_NOTIFICATION_ID = 4714
        private const val ALERT_REQUEST_CODE = 4714
        private const val ALERT_TIMEOUT_MS = 15_000L

        const val ACTION_START = "app.lydia.assistant.action.WAKE_START"
        const val ACTION_STOP = "app.lydia.assistant.action.WAKE_STOP"
        const val ACTION_PAUSE = "app.lydia.assistant.action.WAKE_PAUSE"
        const val ACTION_RESUME = "app.lydia.assistant.action.WAKE_RESUME"
        const val ACTION_SET_SENSITIVITY =
            "app.lydia.assistant.action.WAKE_SET_SENSITIVITY"
        const val EXTRA_SENSITIVITY = "app.lydia.assistant.extra.WAKE_SENSITIVITY"

        // Why listening is paused. Only MANUAL never auto-rearms.
        const val PAUSE_NONE = "none"
        const val PAUSE_MANUAL = "manual"
        const val PAUSE_CALL = "call"
        const val PAUSE_MIC_YIELD = "mic_yield"
        const val PAUSE_TEMP = "temp"

        // Voice-gate outcomes, surfaced in the status for calibration.
        const val GATE_DISABLED = "disabled"
        const val GATE_NO_ENROLLMENT = "allowed_no_enrollment"
        const val GATE_MATCH = "allowed_match"
        const val GATE_NO_MATCH = "blocked_no_match"
        const val GATE_ERROR = "blocked_error"

        const val STATE_STOPPED = "stopped"
        const val STATE_LISTENING = "listening"
        const val STATE_PAUSED = "paused"
        const val STATE_ERROR = "error"

        const val SAMPLE_RATE = 16000
        private const val CHUNK_SAMPLES = 1600 // 0.1 s at 16 kHz
        private const val DETECT_COOLDOWN_MS = 3000L
        private const val MAX_READ_ERRORS = 50
        private const val MAX_FAILURES = 5
        private const val YIELD_CHECK_MS = 300L

        // Auto-rearm timing. Post-trigger: give the launch + call time to
        // take the mic, then rearm once mic/call-audio has been quiet a
        // few seconds. Mic-yield: rearm after a shorter quiet gap (the
        // call recognizer restarts within ~0.3 s between turns, so this
        // only fires when it really let go). Temp pause (enrollment /
        // verification recording): generous, explicit resume is normal.
        private const val CALL_REARM_GRACE_MS = 30_000L
        private const val MIC_YIELD_QUIET_MS = 5_000L
        private const val TEMP_PAUSE_MS = 25_000L
        private const val REARM_QUIET_MS = 8_000L
        private const val MAX_AUTO_PAUSE_MS = 10 * 60_000L

        // Voice gate: last 2.5 s of audio (the wake phrase plus context)
        // embedded and cosine-matched. 0.35, not the 0.5 used for 3 s
        // verification recordings — a short phrase scores lower for the
        // same speaker; lastGateScore in the status allows calibration.
        private const val RING_SAMPLES = SAMPLE_RATE * 3
        private const val GATE_SAMPLES = SAMPLE_RATE * 5 / 2
        const val VOICE_GATE_THRESHOLD = 0.35
        // Must match AssistantPlugin's speaker model file name.
        private const val SPEAKER_MODEL_NAME =
            "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"

        /**
         * Sensitivity slider 0-100. Default 70 hears a normal speaking
         * voice (the old fixed tuning needed a loud one); 50 reproduces
         * that old tuning exactly, 0 is strictest, 100 most eager.
         */
        const val DEFAULT_SENSITIVITY = 70
        const val DEFAULT_VOICE_GATE_ENABLED = true

        /** Sherpa trigger threshold for "Hey Lydia" at [sensitivity]. */
        fun thresholdFor(sensitivity: Int): Float {
            val s = sensitivity.coerceIn(0, 100) / 100f
            return 0.40f + (0.08f - 0.40f) * s
        }

        /** Sherpa keyword boosting score at [sensitivity]. */
        fun boostFor(sensitivity: Int): Float {
            val s = sensitivity.coerceIn(0, 100) / 100f
            return 1.0f + (3.0f - 1.0f) * s
        }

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

        /**
         * "HEY LYDIA" and bare "LYDIA" in this model's BPE tokens,
         * encoded with the archive's own bpe.model (verified 2026-12-31):
         *   HEY LYDIA -> ▁HE Y ▁ LY D IA
         * Each phrase gets a second line with the other segmentation
         * (LY DI A) for recall. Format per sherpa-onnx KWS docs: tokens,
         * then :boosting-score #trigger-threshold @tag. Bare "Lydia" is
         * a shorter, commoner word, so it triggers at a slightly stricter
         * threshold than "Hey Lydia" at the same slider position.
         */
        fun keywordsText(sensitivity: Int): String {
            val boost = boostFor(sensitivity)
            val heyThreshold = thresholdFor(sensitivity)
            val bareThreshold = minOf(0.50f, heyThreshold + 0.05f)
            fun line(tokens: String, threshold: Float, tag: String) = String.format(
                Locale.US, "%s :%.2f #%.3f @%s\n", tokens, boost, threshold, tag,
            )
            return line("▁HE Y ▁ LY D IA", heyThreshold, "HEY_LYDIA") +
                line("▁HE Y ▁ LY DI A", heyThreshold, "HEY_LYDIA") +
                line("▁ LY D IA", bareThreshold, "LYDIA") +
                line("▁ LY DI A", bareThreshold, "LYDIA")
        }

        /** Keywords at the default sensitivity (kept for reference/tests). */
        val KEYWORDS_TEXT: String = keywordsText(DEFAULT_SENSITIVITY)

        /** Persisted sensitivity, reloading native settings first. */
        fun sensitivity(context: Context): Int {
            loadPersistedSettings(context)
            return sensitivity
        }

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

        // Live settings + auto-rearm / voice-gate status. AssistantPlugin
        // surfaces these in wakeWordStatus(); JS mirrors the setting
        // values in Settings (wakeWordSensitivity / wakeWordVoiceGate).
        @Volatile var sensitivity: Int = DEFAULT_SENSITIVITY
        @Volatile var voiceGateEnabled: Boolean = DEFAULT_VOICE_GATE_ENABLED
        @Volatile var pauseReason: String = PAUSE_NONE
        @Volatile var autoRearmAtMs: Long = 0L
        @Volatile var lastGateResult: String = ""
        @Volatile var lastGateScore: Double = -1.0
        @Volatile var lastGateAtMs: Long = 0L
        @Volatile var lastGateError: String? = null

        @Volatile private var pausedSinceMs: Long = 0L
        @Volatile private var lastMicActivityMs: Long = 0L
        @Volatile private var configGeneration: Int = 0

        fun isRunning(): Boolean = running.get()
        fun isPaused(): Boolean = paused.get() || held()

        // Persisted natively so sensitivity / gate / on-off survive
        // process death and a START_STICKY restart — JS localStorage is
        // not readable from the service.
        private const val PREFS = "lydia-wake-word"
        private const val PREF_ENABLED = "enabled"
        private const val PREF_SENSITIVITY = "sensitivity"
        private const val PREF_VOICE_GATE = "voiceGateEnabled"

        private fun prefs(context: Context) =
            context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

        fun isEnabled(context: Context): Boolean =
            prefs(context).getBoolean(PREF_ENABLED, false)

        fun setEnabled(context: Context, enabled: Boolean) {
            prefs(context).edit().putBoolean(PREF_ENABLED, enabled).apply()
        }

        fun loadPersistedSettings(context: Context) {
            val p = prefs(context)
            // Migrate the older "wake" prefs file if it is the only
            // place a sensitivity was ever stored.
            val legacy = context.applicationContext
                .getSharedPreferences("wake", Context.MODE_PRIVATE)
            sensitivity = when {
                p.contains(PREF_SENSITIVITY) ->
                    p.getInt(PREF_SENSITIVITY, DEFAULT_SENSITIVITY)
                legacy.contains(PREF_SENSITIVITY) ->
                    legacy.getInt(PREF_SENSITIVITY, DEFAULT_SENSITIVITY)
                else -> DEFAULT_SENSITIVITY
            }.coerceIn(0, 100)
            voiceGateEnabled =
                p.getBoolean(PREF_VOICE_GATE, DEFAULT_VOICE_GATE_ENABLED)
        }

        /**
         * Apply a slider change: persist, and if listening, recreate the
         * spotter in place with the new keywords (loop polls the
         * generation counter). Safe to call while stopped.
         */
        fun applySensitivity(context: Context, value: Int) {
            val clamped = value.coerceIn(0, 100)
            prefs(context).edit().putInt(PREF_SENSITIVITY, clamped).apply()
            // Keep the older "wake" prefs in sync for any reader of it.
            context.applicationContext
                .getSharedPreferences("wake", Context.MODE_PRIVATE)
                .edit().putInt(PREF_SENSITIVITY, clamped).apply()
            if (clamped != sensitivity) {
                sensitivity = clamped
                configGeneration++
            }
        }

        fun applyVoiceGateEnabled(context: Context, enabled: Boolean) {
            prefs(context).edit().putBoolean(PREF_VOICE_GATE, enabled).apply()
            voiceGateEnabled = enabled
        }

        /** One call for the plugin to push both JS settings through. */
        fun applySettings(
            context: Context,
            sensitivity: Int? = null,
            voiceGateEnabled: Boolean? = null,
        ) {
            if (sensitivity != null) applySensitivity(context, sensitivity)
            if (voiceGateEnabled != null) applyVoiceGateEnabled(context, voiceGateEnabled)
        }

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
            loadPersistedSettings(context)
            val text = keywordsText(sensitivity)
            val f = keywordsFile(context)
            f.parentFile?.mkdirs()
            if (!f.exists() || f.readText() != text) {
                f.writeText(text)
            }
        }

        fun start(
            context: Context,
            sensitivity: Int? = null,
            voiceGateEnabled: Boolean? = null,
        ) {
            applySettings(context, sensitivity, voiceGateEnabled)
            setEnabled(context, true)
            val app = context.applicationContext
            val intent = Intent(app, WakeWordService::class.java).setAction(ACTION_START)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                app.startForegroundService(intent)
            } else {
                app.startService(intent)
            }
        }

        fun stop(context: Context) {
            setEnabled(context, false)
            val app = context.applicationContext
            try {
                app.startService(
                    Intent(app, WakeWordService::class.java).setAction(ACTION_STOP)
                )
            } catch (_: Exception) {
                // Service not running / background start refused: nothing to stop.
                running.set(false)
                paused.set(false)
                pauseReason = PAUSE_NONE
                autoRearmAtMs = 0L
                state = STATE_STOPPED
            }
        }

        /**
         * Temporary pause for enrollment/verification recording (the
         * plugin resumes explicitly afterwards). NOT the notification's
         * manual pause: if that resume never comes, the watchdog rearms
         * on its own. Flags only — the loop polls them and refreshes the
         * notification; sending ACTION_PAUSE here would mean manual.
         */
        fun pause(context: Context) {
            if (!running.get()) return
            val now = System.currentTimeMillis()
            pauseReason = PAUSE_TEMP
            pausedSinceMs = now
            lastMicActivityMs = now
            autoRearmAtMs = now + TEMP_PAUSE_MS
            paused.set(true)
        }

        fun resume(context: Context) {
            if (running.get()) {
                paused.set(false)
                pauseReason = PAUSE_NONE
                autoRearmAtMs = 0L
                pausedSinceMs = 0L
                try {
                    context.applicationContext.startService(
                        Intent(context, WakeWordService::class.java).setAction(ACTION_RESUME)
                    )
                } catch (_: Exception) {
                    // Flags are cleared; the loop honours them directly.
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
            DownloadService.begin(app, "wake-word", "Lydia wake word")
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
                    description = "Shown while Lydia listens for \"Lydia\" / \"Hey Lydia\""
                    setShowBadge(false)
                }
            )
        }
    }
}

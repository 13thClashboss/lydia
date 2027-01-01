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
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Log
import androidx.core.app.NotificationCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

/**
 * Voice-call foreground service + native speech recognition bridge.
 *
 * Why this exists:
 *  - The Android WebView has no speech recognition, so the local call's
 *    ears are Android's own SpeechRecognizer, streamed to JS as partial
 *    transcripts (recognitionPartial) plus a final result
 *    (recognitionFinal) — the Wispr-style live text in the call UI and
 *    the chat mic. JS side: src/deviceVoice.ts.
 *  - A call must keep going when the app is backgrounded, the screen is
 *    off, or the task is swiped out of Recents. CallService is a
 *    microphone + media-playback foreground service with
 *    stopWithTask=false, a partial wake lock, and audio focus, so
 *    Android keeps the process (and with it the WebView call loop, mic,
 *    and speaker) alive. The ongoing notification shows call state and
 *    offers Return / End call; End reaches JS as callEndRequested so
 *    the transcript is saved through the normal hang-up path.
 *
 * Honest limit: if Android destroys the Activity/WebView anyway (heavy
 * memory pressure), the JS loop dies with it — the service then just
 * holds the notification until End is tapped or the app returns. JS
 * checkpoints call turns to localStorage as they happen (LocalCall).
 *
 * Integrator: registerPlugin(CallPlugin.class) in MainActivity, and the
 * .CallService entry + FOREGROUND_SERVICE_MEDIA_PLAYBACK / WAKE_LOCK
 * permissions in AndroidManifest.xml (already declared).
 */
class CallService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private var audioFocusRequest: AudioFocusRequest? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                shutdown()
                return START_NOT_STICKY
            }
            ACTION_END -> {
                // Notification "End call": let JS hang up properly (saves
                // the transcript); if JS is gone, stop the service here.
                if (!CallPlugin.notifyEndRequested()) shutdown()
                return START_NOT_STICKY
            }
            ACTION_UPDATE -> {
                intent.getStringExtra(EXTRA_STATUS)?.let { status = it }
                if (running) refreshNotification()
                return START_NOT_STICKY
            }
        }
        // ACTION_START (or a system restart with a null intent).
        intent?.getStringExtra(EXTRA_TITLE)?.let { title = it }
        intent?.getStringExtra(EXTRA_STATUS)?.let { status = it }
        if (!running) {
            startedAtMs = System.currentTimeMillis()
            if (!goForeground()) {
                shutdown()
                return START_NOT_STICKY
            }
            running = true
            acquireWakeLock()
            requestAudioFocus()
        } else {
            refreshNotification()
        }
        // If the system kills us mid-call, don't resurrect a zombie
        // notification with no call behind it.
        return START_NOT_STICKY
    }

    /**
     * The Recents-swipe case: the task is gone but the call is not.
     * stopWithTask=false keeps the service; we simply stay foreground.
     */
    override fun onTaskRemoved(rootIntent: Intent?) {
        Log.i(TAG, "Task removed during call — call service staying up")
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        releaseWakeLock()
        abandonAudioFocus()
        running = false
        super.onDestroy()
    }

    private fun shutdown() {
        running = false
        releaseWakeLock()
        abandonAudioFocus()
        try {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        stopSelf()
    }

    private fun goForeground(): Boolean {
        val notification = buildNotification()
        // Microphone type needs RECORD_AUDIO granted (Android 14+);
        // degrade to media-playback-only rather than losing the call.
        val attempts: List<Int?> = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> listOf(
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
            )
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> listOf(
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
            )
            else -> listOf(null)
        }
        for (type in attempts) {
            try {
                if (type == null) {
                    startForeground(NOTIFICATION_ID, notification)
                } else {
                    startForeground(NOTIFICATION_ID, notification, type)
                }
                return true
            } catch (e: Exception) {
                Log.w(TAG, "startForeground(type=$type) refused: ${e.message}")
            }
        }
        return false
    }

    private fun acquireWakeLock() {
        try {
            val pm = getSystemService(PowerManager::class.java) ?: return
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lydia:call").apply {
                setReferenceCounted(false)
                // Safety cap: a forgotten call must not drain the battery
                // forever; JS stop / End call releases it long before.
                acquire(2 * 60 * 60 * 1000L)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Wake lock refused: ${e.message}")
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
        }
        wakeLock = null
    }

    private fun requestAudioFocus() {
        try {
            val am = getSystemService(AudioManager::class.java) ?: return
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener { change ->
                    if (change == AudioManager.AUDIOFOCUS_LOSS ||
                        change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
                    ) {
                        // e.g. a real phone call came in: JS pauses Lydia.
                        CallPlugin.notifyAudioFocusLost()
                    }
                }
                .build()
            audioFocusRequest = request
            am.requestAudioFocus(request)
        } catch (e: Exception) {
            Log.w(TAG, "Audio focus refused: ${e.message}")
        }
    }

    private fun abandonAudioFocus() {
        try {
            val am = getSystemService(AudioManager::class.java)
            audioFocusRequest?.let { am?.abandonAudioFocusRequest(it) }
        } catch (_: Exception) {
        }
        audioFocusRequest = null
    }

    private fun refreshNotification() {
        val nm = getSystemService(NotificationManager::class.java) ?: return
        ensureChannel(nm)
        nm.notify(NOTIFICATION_ID, buildNotification())
    }

    private fun buildNotification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm != null) ensureChannel(nm)
        // Return to the call's own task when CallActivity is alive (the
        // merged main-branch call UI); the launcher task is a different
        // WebView and would not show the live call.
        val openIntent = PendingIntent.getActivity(
            this, 0,
            CallActivity.current?.intent ?: Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val endIntent = PendingIntent.getService(
            this, 1,
            Intent(this, CallService::class.java).setAction(ACTION_END),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(title)
            .setContentText(status)
            .setContentIntent(openIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setUsesChronometer(true)
            .setWhen(startedAtMs)
            .setShowWhen(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, "Return to call", openIntent)
            .addAction(0, "End call", endIntent)
            .build()
    }

    companion object {
        private const val TAG = "LydiaCall"
        private const val CHANNEL_ID = "voice-call"
        private const val NOTIFICATION_ID = 4714

        const val ACTION_START = "app.lydia.assistant.action.CALL_START"
        const val ACTION_UPDATE = "app.lydia.assistant.action.CALL_UPDATE"
        const val ACTION_STOP = "app.lydia.assistant.action.CALL_STOP"
        const val ACTION_END = "app.lydia.assistant.action.CALL_END"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_STATUS = "status"

        @Volatile var running: Boolean = false
        @Volatile private var title: String = "Lydia call"
        @Volatile private var status: String = "On a call"
        @Volatile private var startedAtMs: Long = 0L

        fun start(context: Context, callTitle: String, callStatus: String) {
            val app = context.applicationContext
            val intent = Intent(app, CallService::class.java)
                .setAction(ACTION_START)
                .putExtra(EXTRA_TITLE, callTitle)
                .putExtra(EXTRA_STATUS, callStatus)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                app.startForegroundService(intent)
            } else {
                app.startService(intent)
            }
        }

        fun update(context: Context, callStatus: String) {
            if (!running) return
            status = callStatus
            try {
                context.applicationContext.startService(
                    Intent(context, CallService::class.java)
                        .setAction(ACTION_UPDATE)
                        .putExtra(EXTRA_STATUS, callStatus)
                )
            } catch (_: Exception) {
                // Background start refused: status text is best-effort.
            }
        }

        fun stop(context: Context) {
            val app = context.applicationContext
            try {
                app.startService(
                    Intent(app, CallService::class.java).setAction(ACTION_STOP)
                )
            } catch (_: Exception) {
                running = false
            }
        }

        private fun ensureChannel(nm: NotificationManager) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            if (nm.getNotificationChannel(CHANNEL_ID) != null) return
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Voice calls",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "Shown while you're on a call with Lydia"
                    setShowBadge(false)
                }
            )
        }
    }
}

/**
 * Capacitor bridge for CallService + streaming SpeechRecognizer.
 * JS: startCall / updateCall / stopCall, startRecognition({sessionId})
 * with recognitionPartial / recognitionFinal / recognitionError events,
 * stopRecognition / cancelRecognition, callEndRequested and
 * callAudioFocusLost events. See src/deviceVoice.ts.
 */
@CapacitorPlugin(
    name = "LydiaCall",
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone"),
    ],
)
class CallPlugin : Plugin() {

    private val mainHandler = Handler(Looper.getMainLooper())
    private var recognizer: SpeechRecognizer? = null
    private var activeSessionId: String? = null
    private var pendingRecognitionSessionId: String? = null

    override fun load() {
        super.load()
        instance = this
    }

    override fun handleOnDestroy() {
        mainHandler.post { destroyRecognizer() }
        if (instance === this) instance = null
        super.handleOnDestroy()
    }

    /* ---------------- Call foreground service ---------------- */

    @PluginMethod
    fun startCall(call: PluginCall) {
        if (!hasMicPermission()) {
            // Mic live on invoke: ask now, start the service (whose
            // microphone type needs the grant) once the user answers.
            requestPermissionForAlias("microphone", call, "callMicPermission")
            return
        }
        startCallInternal(call)
    }

    @PermissionCallback
    fun callMicPermission(call: PluginCall) {
        if (hasMicPermission()) {
            startCallInternal(call)
        } else {
            call.reject("Microphone permission is needed for a voice call.")
        }
    }

    private fun startCallInternal(call: PluginCall) {
        requestNotificationPermission(activity)
        try {
            CallService.start(
                context,
                call.getString("title") ?: "Lydia call",
                call.getString("status") ?: "On a call",
            )
            call.resolve()
        } catch (e: Exception) {
            call.reject("Could not start the call service: ${e.message}")
        }
    }

    @PluginMethod
    fun updateCall(call: PluginCall) {
        CallService.update(context, call.getString("status") ?: "On a call")
        call.resolve()
    }

    @PluginMethod
    fun stopCall(call: PluginCall) {
        CallService.stop(context)
        call.resolve()
    }

    /* ---------------- Streaming speech recognition ---------------- */

    @PluginMethod
    fun startRecognition(call: PluginCall) {
        val sessionId = call.getString("sessionId") ?: "rec"
        if (!hasMicPermission()) {
            pendingRecognitionSessionId = sessionId
            requestPermissionForAlias("microphone", call, "recognitionMicPermission")
            return
        }
        startRecognitionInternal(call, sessionId)
    }

    @PermissionCallback
    fun recognitionMicPermission(call: PluginCall) {
        val sessionId = pendingRecognitionSessionId ?: call.getString("sessionId") ?: "rec"
        pendingRecognitionSessionId = null
        if (hasMicPermission()) {
            startRecognitionInternal(call, sessionId)
        } else {
            emitError(sessionId, "Microphone permission is needed so Lydia can hear you.")
            call.reject("Microphone permission is needed so Lydia can hear you.")
        }
    }

    private fun startRecognitionInternal(call: PluginCall, sessionId: String) {
        mainHandler.post {
            if (!SpeechRecognizer.isRecognitionAvailable(context)) {
                emitError(
                    sessionId,
                    "This phone has no speech recognition service, so Lydia can't hear you here.",
                )
                call.reject("No speech recognition service on this phone.")
                return@post
            }
            // One recognizer at a time: a new session supersedes the old
            // (its JS promise resolves via the error/end event).
            activeSessionId?.let { old ->
                if (old != sessionId) emitError(old, "")
            }
            destroyRecognizer()
            val rec = SpeechRecognizer.createSpeechRecognizer(context)
            recognizer = rec
            activeSessionId = sessionId
            rec.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {}
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onEvent(eventType: Int, params: Bundle?) {}

                override fun onPartialResults(partialResults: Bundle?) {
                    if (activeSessionId != sessionId) return
                    val text = firstResult(partialResults) ?: return
                    if (text.isNotBlank()) {
                        notifyListeners(
                            "recognitionPartial",
                            JSObject().put("sessionId", sessionId).put("text", text),
                        )
                    }
                }

                override fun onResults(results: Bundle?) {
                    if (activeSessionId != sessionId) return
                    val text = firstResult(results) ?: ""
                    activeSessionId = null
                    notifyListeners(
                        "recognitionFinal",
                        JSObject().put("sessionId", sessionId).put("text", text),
                    )
                }

                override fun onError(error: Int) {
                    if (activeSessionId != sessionId) return
                    activeSessionId = null
                    // No-match / speech-timeout just mean "nothing heard"
                    // (empty message -> JS resolves null quietly); the
                    // rest are real failures worth surfacing.
                    val message = when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH,
                        SpeechRecognizer.ERROR_SPEECH_TIMEOUT,
                        SpeechRecognizer.ERROR_CLIENT,
                        -> ""
                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS ->
                            "Microphone permission is needed so Lydia can hear you."
                        SpeechRecognizer.ERROR_NETWORK,
                        SpeechRecognizer.ERROR_NETWORK_TIMEOUT,
                        SpeechRecognizer.ERROR_SERVER,
                        -> "Speech recognition lost its connection — check your internet and try again."
                        SpeechRecognizer.ERROR_RECOGNIZER_BUSY ->
                            "Speech recognition is busy — try again in a moment."
                        SpeechRecognizer.ERROR_AUDIO ->
                            "The microphone could not be opened for speech recognition."
                        else -> "Speech recognition failed (error $error)."
                    }
                    emitError(sessionId, message)
                }
            })
            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(
                    RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                    RecognizerIntent.LANGUAGE_MODEL_FREE_FORM,
                )
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, "en-US")
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
                putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
                // Endpointing tuned for conversation: finish the turn
                // after ~1.1 s of silence instead of the multi-second
                // default, so replies don't lag behind the user.
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1100)
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 700)
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 0)
            }
            try {
                rec.startListening(intent)
                call.resolve()
            } catch (e: Exception) {
                activeSessionId = null
                emitError(sessionId, "Speech recognition could not start: ${e.message}")
                call.reject("Speech recognition could not start: ${e.message}")
            }
        }
    }

    @PluginMethod
    fun stopRecognition(call: PluginCall) {
        val sessionId = call.getString("sessionId")
        mainHandler.post {
            if (activeSessionId == sessionId) {
                // stopListening delivers onResults with what was heard.
                try {
                    recognizer?.stopListening()
                } catch (_: Exception) {
                }
            }
            call.resolve()
        }
    }

    @PluginMethod
    fun cancelRecognition(call: PluginCall) {
        val sessionId = call.getString("sessionId")
        mainHandler.post {
            if (activeSessionId == sessionId) {
                activeSessionId = null
                try {
                    recognizer?.cancel()
                } catch (_: Exception) {
                }
            }
            call.resolve()
        }
    }

    private fun destroyRecognizer() {
        try {
            recognizer?.cancel()
        } catch (_: Exception) {
        }
        try {
            recognizer?.destroy()
        } catch (_: Exception) {
        }
        recognizer = null
    }

    private fun firstResult(bundle: Bundle?): String? =
        bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()

    private fun emitError(sessionId: String, message: String) {
        notifyListeners(
            "recognitionError",
            JSObject().put("sessionId", sessionId).put("message", message),
        )
    }

    private fun hasMicPermission(): Boolean =
        context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    companion object {
        @Volatile private var instance: CallPlugin? = null

        /** True if a live JS side received the notification End tap. */
        fun notifyEndRequested(): Boolean {
            val plugin = instance ?: return false
            plugin.notifyListeners("callEndRequested", JSObject())
            return true
        }

        fun notifyAudioFocusLost() {
            instance?.notifyListeners("callAudioFocusLost", JSObject())
        }
    }
}

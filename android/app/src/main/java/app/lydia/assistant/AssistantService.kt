package app.lydia.assistant

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.speech.RecognitionService
import android.speech.SpeechRecognizer
import android.util.Log

object AssistantLaunch {
    const val EXTRA_ASSIST = "app.lydia.assistant.extra.ASSIST"
    const val EXTRA_SOURCE = "app.lydia.assistant.extra.SOURCE"
    const val EXTRA_KEYWORD = "app.lydia.assistant.extra.KEYWORD"
    const val EXTRA_START_LOCAL_CALL = "app.lydia.assistant.extra.START_LOCAL_CALL"

    const val SOURCE_VOICE_INTERACTION = "voice_interaction"
    const val SOURCE_WAKE_WORD = "wake_word"
    const val SOURCE_RECOGNITION = "recognition"

    /** One pending launch, kept process-wide so a cold start (plugin not
     *  loaded yet when the intent arrives) is not lost. AssistantPlugin
     *  consumes it in load()/handleOnNewIntent(). */
    data class Pending(
        val source: String,
        val keyword: String?,
        val startLocalCall: Boolean,
        val atMs: Long,
    )

    @Volatile
    private var pending: Pending? = null

    fun intent(
        context: Context,
        source: String,
        keyword: String? = null,
        startLocalCall: Boolean = true,
    ): Intent = Intent(context, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        putExtra(EXTRA_ASSIST, true)
        putExtra(EXTRA_SOURCE, source)
        if (keyword != null) putExtra(EXTRA_KEYWORD, keyword)
        putExtra(EXTRA_START_LOCAL_CALL, startLocalCall)
    }

    /** Record + launch. Used by the wake-word service and recognition stub,
     *  which have no Activity of their own. */
    fun launch(
        context: Context,
        source: String,
        keyword: String? = null,
        startLocalCall: Boolean = true,
    ) {
        pending = Pending(source, keyword, startLocalCall, System.currentTimeMillis())
        try {
            context.startActivity(intent(context, source, keyword, startLocalCall))
        } catch (e: Exception) {
            // Background-activity-launch restrictions can bite on some OEM
            // builds; the pending record + wake notification tap still get
            // the user in, and JS picks the launch up on next foreground.
            Log.w(TAG, "assist launch blocked: ${e.message}")
        }
    }

    /** Record without launching (the voice session launches via
     *  startVoiceActivity, which has the right privileges). */
    fun record(source: String, keyword: String? = null, startLocalCall: Boolean = true) {
        pending = Pending(source, keyword, startLocalCall, System.currentTimeMillis())
    }

    @Synchronized
    fun consumePending(): Pending? {
        val p = pending
        pending = null
        return p
    }

    private const val TAG = "LydiaAssistant"
}

/** Entry point the system binds to when Lydia is the default assistant. */
class AssistantService : VoiceInteractionService() {
    companion object {
        @Volatile var current: AssistantService? = null
            private set
    }

    override fun onShutdown() {
        if (current === this) current = null
        super.onShutdown()
    }
    override fun onLaunchVoiceAssistFromKeyguard() {
        showSession(Bundle(), 0)
    }

    override fun onReady() {
        super.onReady()
        current = this
        Log.i("LydiaAssistant", "VoiceInteractionService ready")
    }
}

/** Creates a session per assist invocation. Declared in
 *  res/xml/voice_interaction.xml (android:sessionService). */
class AssistantSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle?): VoiceInteractionSession =
        AssistantSession(this)
}

// Use the system-authorized launch while the session is visible. The panel
// owns its own task so dismissing it returns to the previously visible app.
class AssistantSession(context: Context) : VoiceInteractionSession(context) {
    override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        // Control mode: every voice invocation (wake word, power-button
        // hold / default assistant) opens the always-listening call with
        // the edge glow, so follow-ups need no wake word again.
        val target = when {
            CallActivity.current != null -> CallActivity.current!!.intent
            else -> CallActivity.intent(context, "local")
        }
        try {
            startAssistantActivity(target)
        } catch (e: RuntimeException) {
            Log.w("LydiaAssistant", "Assistant launch failed", e)
            try {
                context.startActivity(target
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (blocked: RuntimeException) {
                Log.w("LydiaAssistant", "Panel launch blocked", blocked)
            }
        } finally {
            finish()
        }
    }
}

/**
 * RecognitionService stub. A voice-interaction service must name a
 * recognition service in voice_interaction.xml; Lydia's real listening
 * happens in-app (local call), so this
 * reports a clean error to whoever asked, instead of pretending to listen.
 */
class AssistantRecognitionService : RecognitionService() {

    override fun onStartListening(recognizerIntent: Intent, listener: Callback) {
        try {
            listener.error(SpeechRecognizer.ERROR_CLIENT)
        } catch (_: Exception) {
            // Caller already gone.
        }
    }

    override fun onCancel(listener: Callback) {
        // Nothing in flight to cancel.
    }

    override fun onStopListening(listener: Callback) {
        try {
            listener.error(SpeechRecognizer.ERROR_CLIENT)
        } catch (_: Exception) {
        }
    }
}

/** Only Android’s bound voice session opens the auto-listening panel. */
class VoicePanelActivity : AssistantPanelActivity()

package app.lydia.assistant

import android.app.assist.AssistContent
import android.app.assist.AssistStructure
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.speech.RecognitionService
import android.speech.SpeechRecognizer
import android.util.Log

/**
 * Phase 2: Lydia as the phone's default assistant.
 *
 * When Lydia holds the assistant role, long-pressing Home / swiping from a
 * corner / the power-button gesture lands here instead of Gemini. There is
 * no separate native UI: the session immediately hands off to MainActivity
 * with an "assist" extra, and AssistantPlugin surfaces that to JS (event
 * `assistLaunch` + `getPendingAssist()`) so the web layer can open straight
 * into a local voice call.
 *
 * Manifest wiring (integrator): see /tmp/phase23-notes.md — this file only
 * provides the classes; nothing here runs until the services are declared.
 */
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
    override fun onReady() {
        super.onReady()
        Log.i("LydiaAssistant", "VoiceInteractionService ready")
    }
}

/** Creates a session per assist invocation. Declared in
 *  res/xml/voice_interaction.xml (android:sessionService). */
class AssistantSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle): VoiceInteractionSession =
        AssistantSession(this)
}

/**
 * One assist invocation. No native UI of our own: open Lydia (assist extra
 * set, local call requested) and finish the session so the system assist
 * layer dismisses cleanly behind the app.
 */
class AssistantSession(context: Context) : VoiceInteractionSession(context) {

    private var launched = false

    override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        launchApp()
    }

    // The single-arg onHandleAssist(Bundle) was removed from the SDK;
    // this 3-arg form (deprecated in API 29 in favour of AssistState)
    // still exists in the stub and the framework forwards AssistState
    // to it on API 29+, so it covers minSdk 26 and up. onShow above
    // normally launches first; the `launched` flag dedupes.
    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onHandleAssist(
        data: Bundle?,
        structure: AssistStructure?,
        content: AssistContent?,
    ) {
        super.onHandleAssist(data, structure, content)
        launchApp()
    }

    private fun launchApp() {
        if (launched) return
        launched = true
        AssistantLaunch.record(AssistantLaunch.SOURCE_VOICE_INTERACTION)
        val intent = AssistantLaunch.intent(
            context,
            AssistantLaunch.SOURCE_VOICE_INTERACTION,
        ).apply {
            // startVoiceActivity supplies its own task handling; NEW_TASK
            // would fight it, so drop that flag for this path.
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        try {
            startVoiceActivity(intent)
        } catch (e: Exception) {
            Log.w("LydiaAssistant", "startVoiceActivity failed, falling back: ${e.message}")
            try {
                context.startActivity(
                    AssistantLaunch.intent(context, AssistantLaunch.SOURCE_VOICE_INTERACTION)
                )
            } catch (e2: Exception) {
                Log.w("LydiaAssistant", "assist fallback launch failed: ${e2.message}")
            }
        }
        finish()
    }
}

/**
 * RecognitionService stub. A voice-interaction service must name a
 * recognition service in voice_interaction.xml; Lydia's real listening
 * happens in-app (local call), so this just hands off to the app and
 * reports a clean error to whoever asked, instead of pretending to listen.
 */
class AssistantRecognitionService : RecognitionService() {

    override fun onStartListening(recognizerIntent: Intent, listener: Callback) {
        AssistantLaunch.launch(this, AssistantLaunch.SOURCE_RECOGNITION)
        try {
            listener.error(SpeechRecognizer.ERROR_CLIENT)
        } catch (_: Exception) {
            // Caller already gone; the app launch above is the real result.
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

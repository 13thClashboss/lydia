package app.lydia.assistant

import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.Locale
import java.util.UUID

/**
 * Native device text-to-speech (Google Speech Services voices — free,
 * offline, no quota). The Android WebView's speechSynthesis is missing or
 * silent on many phones, so the app speaks through this instead.
 */
@CapacitorPlugin(name = "DeviceTts")
class DeviceTtsPlugin : Plugin() {

    private var tts: TextToSpeech? = null
    private var ready = false
    private var initFailed = false
    private val pending = mutableListOf<PluginCall>()
    private val speaking = mutableMapOf<String, PluginCall>()

    private fun ensureTts() {
        if (tts != null) return
        tts = TextToSpeech(context) { status ->
            if (status == TextToSpeech.SUCCESS) {
                ready = true
                tts?.language = Locale.US
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {}
                    override fun onDone(utteranceId: String?) {
                        speaking.remove(utteranceId)?.resolve()
                    }
                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) {
                        speaking.remove(utteranceId)?.reject("Device voice failed to speak.")
                    }
                    override fun onError(utteranceId: String?, errorCode: Int) {
                        speaking.remove(utteranceId)?.reject("Device voice failed to speak ($errorCode).")
                    }
                })
                val queued = pending.toList()
                pending.clear()
                queued.forEach { speakNow(it) }
            } else {
                initFailed = true
                val queued = pending.toList()
                pending.clear()
                queued.forEach { it.reject("No text-to-speech engine on this phone.") }
            }
        }
    }

    private fun speakNow(call: PluginCall) {
        val engine = tts
        if (engine == null || !ready) {
            call.reject("Device voice is not ready.")
            return
        }
        val text = call.getString("text")?.trim().orEmpty()
        if (text.isEmpty()) {
            call.resolve()
            return
        }
        engine.setSpeechRate(((call.getDouble("rate") ?: 1.0).toFloat()).coerceIn(0.5f, 2f))
        engine.setPitch(((call.getDouble("pitch") ?: 1.0).toFloat()).coerceIn(0.5f, 2f))
        val voiceName = call.getString("voiceName")
        if (!voiceName.isNullOrBlank()) {
            engine.voices?.firstOrNull { it.name == voiceName }?.let { engine.voice = it }
        }
        val id = UUID.randomUUID().toString()
        speaking[id] = call
        val result = engine.speak(text, TextToSpeech.QUEUE_FLUSH, Bundle(), id)
        if (result == TextToSpeech.ERROR) {
            speaking.remove(id)
            call.reject("Device voice failed to speak.")
        }
    }

    @PluginMethod
    fun speak(call: PluginCall) {
        if (initFailed) {
            call.reject("No text-to-speech engine on this phone.")
            return
        }
        ensureTts()
        if (ready) speakNow(call) else pending.add(call)
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        tts?.stop()
        // Resolve anything mid-speech so the UI doesn't hang waiting.
        val calls = speaking.values.toList()
        speaking.clear()
        calls.forEach { it.resolve() }
        call.resolve()
    }

    override fun handleOnDestroy() {
        tts?.stop()
        tts?.shutdown()
        tts = null
        ready = false
        super.handleOnDestroy()
    }
}

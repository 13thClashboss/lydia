package app.lydia.assistant

import android.Manifest
import android.content.Intent
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

@CapacitorPlugin(name = "Dictation", permissions = [
    Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "mic")
])
class DictationPlugin : Plugin() {
    private var recognizer: SpeechRecognizer? = null
    private var pending: PluginCall? = null

    @PluginMethod
    fun listen(call: PluginCall) {
        if (getPermissionState("mic") != PermissionState.GRANTED) {
            requestPermissionForAlias("mic", call, "begin")
        } else begin(call)
    }

    @PermissionCallback
    fun begin(call: PluginCall) {
        activity.runOnUiThread {
            if (getPermissionState("mic") != PermissionState.GRANTED ||
                !SpeechRecognizer.isRecognitionAvailable(context)) {
                call.reject("Enable microphone access and a speech recognition service.")
                return@runOnUiThread
            }
            complete(null)
            pending = call
            try {
                val engine = SpeechRecognizer.createSpeechRecognizer(context)
                recognizer = engine
                engine.setRecognitionListener(object : RecognitionListener {
                    override fun onResults(results: Bundle) {
                        if (pending === call) complete(results.getStringArrayList(
                            SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull())
                    }
                    override fun onError(error: Int) {
                        if (pending !== call) return
                        val silence = error == SpeechRecognizer.ERROR_NO_MATCH ||
                            error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT
                        complete(null, if (silence) null else "Speech recognition failed ($error).")
                    }
                    override fun onReadyForSpeech(params: Bundle?) {}
                    override fun onBeginningOfSpeech() {}
                    override fun onRmsChanged(rmsdB: Float) {}
                    override fun onBufferReceived(buffer: ByteArray?) {}
                    override fun onEndOfSpeech() {}
                    override fun onPartialResults(results: Bundle?) {}
                    override fun onEvent(eventType: Int, params: Bundle?) {}
                })
                engine.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                    .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM))
            } catch (e: RuntimeException) {
                complete(null, "Could not start speech recognition.")
            }
        }
    }

    private fun complete(text: String?, error: String? = null) {
        val call = pending
        pending = null
        recognizer?.destroy()
        recognizer = null
        if (error != null) call?.reject(error)
        else call?.resolve(JSObject().apply { put("text", text.orEmpty()) })
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        activity.runOnUiThread {
            recognizer?.stopListening()
            call.resolve()
        }
    }

    override fun handleOnStop() {
        complete(null)
        super.handleOnStop()
    }

    override fun handleOnDestroy() {
        complete(null)
        super.handleOnDestroy()
    }
}

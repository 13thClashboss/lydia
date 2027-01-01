package app.lydia.assistant

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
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
    private var offlineFailed = false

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
            WakeWordService.dictating = true
            val offline = !offlineFailed && android.os.Build.VERSION.SDK_INT >= 31 &&
                SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
            try {
                val engine = if (offline && android.os.Build.VERSION.SDK_INT >= 31)
                    SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
                else {
                    val configured = android.provider.Settings.Secure.getString(
                        context.contentResolver, "voice_recognition_service")
                    if (configured?.substringBefore('/') == context.packageName) {
                        val service = context.packageManager.queryIntentServices(
                            Intent("android.speech.RecognitionService"), PackageManager.MATCH_SYSTEM_ONLY
                        ).map { it.serviceInfo }.firstOrNull { it.packageName != context.packageName }
                            ?: throw IllegalStateException("No system recognizer available.")
                        SpeechRecognizer.createSpeechRecognizer(context,
                            android.content.ComponentName(service.packageName, service.name))
                    } else SpeechRecognizer.createSpeechRecognizer(context)
                }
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
                        if (!silence && offline) {
                            offlineFailed = true
                            pending = null
                            activity.window.decorView.post { if (pending == null && !activity.isFinishing) begin(call) else call.resolve() }
                            return
                        }
                        complete(null, if (silence) null else "Speech recognition failed ($error).")
                    }
                    override fun onReadyForSpeech(params: Bundle?) {}
                    override fun onBeginningOfSpeech() {}
                    override fun onRmsChanged(rmsdB: Float) {}
                    override fun onBufferReceived(buffer: ByteArray?) {}
                    override fun onEndOfSpeech() {}
                    override fun onPartialResults(results: Bundle?) {
                        if (pending !== call) return
                        val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: return
                        notifyListeners("partial", JSObject().put("text", text))
                    }
                    override fun onEvent(eventType: Int, params: Bundle?) {}
                })
                engine.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                    .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                    .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                    .apply {
                        if (android.os.Build.VERSION.SDK_INT >= 33)
                            putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_LATENCY)
                    })
            } catch (e: RuntimeException) {
                if (offline) {
                    offlineFailed = true
                    pending = null
                    begin(call)
                } else complete(null, "Could not start speech recognition.")
            }
        }
    }

    private fun complete(text: String?, error: String? = null) {
        val call = pending
        pending = null
        if (recognizer != null || call != null) WakeWordService.dictating = false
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
        if (activity !is CallActivity) complete(null)
        super.handleOnStop()
    }

    override fun handleOnDestroy() {
        complete(null)
        super.handleOnDestroy()
    }
}

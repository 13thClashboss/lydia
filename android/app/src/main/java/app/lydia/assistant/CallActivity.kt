package app.lydia.assistant

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import com.getcapacitor.CapConfig

/** The call WebView has its own task. Removing the launcher task must not
 * destroy the WebSocket, the speech recognizer or the transcript.
 * The foreground service is CallService in CallService.kt (with the
 * LydiaCall plugin); beginService() starts it with no action, which it
 * treats as ACTION_START. */
class CallActivity : MainActivity() {
    companion object {
        @Volatile var current: CallActivity? = null
            private set

        @JvmStatic
        fun intent(context: Context, engine: String) = Intent(context, CallActivity::class.java)
            .putExtra("engine", engine)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }

    private var originalSpeaker: Boolean? = null
    private var originalMode: Int? = null
    private var ending = false
    private var started = false

    override fun onCreate(state: Bundle?) {
        current = this
        WakeWordService.endHandoff()
        val engine = if (intent.getStringExtra("engine") == "gemini") "gemini" else "local"
        // Control mode: the call runs as a compact, transparent voice layer
        // over whatever app is on screen, with the native edge glow.
        config = CapConfig.Builder(this).setStartPath("/?call=$engine&control=1").setBackgroundColor("#00000000").create()
        super.onCreate(state)
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(android.graphics.Color.TRANSPARENT))
        bridge?.webView?.setBackgroundColor(android.graphics.Color.TRANSPARENT)
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }

    override fun onResume() {
        super.onResume()
        // Control mode edge glow wraps the screen for the whole session.
        ControlOverlay.show(this)
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            beginService()
        } else requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 871)
    }

    override fun onPause() {
        super.onPause()
        // Keep the glow while the call continues (e.g. the user switches
        // apps in Control mode); it is removed when the call ends.
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, permissions, results)
        if (code == 871 && results.firstOrNull() == PackageManager.PERMISSION_GRANTED) beginService()
        else if (code == 871) finish()
    }

    private fun beginService() {
        if (ending || started) return
        started = true
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 872)
        }
        try {
            startForegroundService(Intent(this, CallService::class.java))
        } catch (e: RuntimeException) {
            android.widget.Toast.makeText(this, "Android blocked background microphone access.", android.widget.Toast.LENGTH_LONG).show()
            finish()
        }
    }

    @Suppress("DEPRECATION")
    fun speaker(enabled: Boolean): Boolean {
        val audio = getSystemService(AudioManager::class.java)
        if (Build.VERSION.SDK_INT >= 31) {
            val type = if (enabled) android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
                else android.media.AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
            val output = audio.availableCommunicationDevices.firstOrNull { it.type == type } ?: return false
            if (originalMode == null) originalMode = audio.mode
            audio.mode = AudioManager.MODE_IN_COMMUNICATION
            return audio.setCommunicationDevice(output)
        }
        if (originalSpeaker == null) originalSpeaker = audio.isSpeakerphoneOn
        audio.isSpeakerphoneOn = enabled
        return true
    }

    fun hangUp() {
        if (ending) return
        ending = true
        bridge?.webView?.evaluateJavascript("window.dispatchEvent(new Event('lydia-hangup'))", null)
        // If Android suspended the renderer, the notification must still stop capture.
        window.decorView.postDelayed({ if (!isFinishing) finishAndRemoveTask() }, 900)
    }

    override fun onDestroy() {
        if (current === this) {
            ControlOverlay.hide()
            if (Build.VERSION.SDK_INT >= 31) originalMode?.let {
                val audio = getSystemService(AudioManager::class.java)
                audio.clearCommunicationDevice()
                audio.mode = it
            }
            originalSpeaker?.let { speaker(it) }
            current = null
            stopService(Intent(this, CallService::class.java))
        }
        super.onDestroy()
    }
}

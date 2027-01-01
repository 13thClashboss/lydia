package app.lydia.assistant

import android.Manifest
import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import com.getcapacitor.CapConfig

/** The call WebView has its own task. Removing the launcher task must not
 * destroy the WebSocket, the speech recognizer or the transcript. */
class CallActivity : MainActivity() {
    companion object {
        @Volatile var current: CallActivity? = null
            private set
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
        config = CapConfig.Builder(this).setStartPath("/?call=$engine").setBackgroundColor("#000000").create()
        super.onCreate(state)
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
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            beginService()
        } else requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 871)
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

class CallService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val owner = CallActivity.current
        if (intent?.action == "hangup" || owner == null) {
            owner?.hangUp()
            stopSelf()
            return START_NOT_STICKY
        }
        val id = "lydia-calls"
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(id, "Voice calls", NotificationManager.IMPORTANCE_LOW))
        val pending = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val open = PendingIntent.getActivity(this, 870, owner.intent, pending)
        val stop = PendingIntent.getService(this, 871, Intent(this, CallService::class.java).setAction("hangup"), pending)
        val notification = NotificationCompat.Builder(this, id)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Lydia call in progress").setContentText("Tap to return to the call")
            .setOngoing(true).setUsesChronometer(true).setOnlyAlertOnce(true)
            .setContentIntent(open).addAction(0, "Hang up", stop).build()
        if (Build.VERSION.SDK_INT >= 30) startForeground(4716, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        else startForeground(4716, notification)
        return START_NOT_STICKY
    }
}

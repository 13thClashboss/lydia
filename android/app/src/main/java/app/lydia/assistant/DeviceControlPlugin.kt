package app.lydia.assistant

import android.content.Intent
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.provider.AlarmClock
import android.provider.Settings
import android.view.KeyEvent
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Jarvis device tools (Phase 1): open apps by name, media keys, volume,
 * flashlight, timers/alarms, settings panels, call/text intents, and the
 * share target (ACTION_SEND text lands in chat). No scary permissions:
 * calls use the dialer (user taps call), texts open the SMS app pre-filled.
 */
@CapacitorPlugin(name = "DeviceControl")
class DeviceControlPlugin : Plugin() {

    private var torchOn = false
    private var torchCameraId: String? = null
    private var pendingSharedText: String? = null

    override fun load() {
        super.load()
        activity?.intent?.let { captureShare(it) }
        val cm = context.getSystemService(CameraManager::class.java)
        cm?.registerTorchCallback(object : CameraManager.TorchCallback() {
            override fun onTorchModeChanged(cameraId: String, enabled: Boolean) {
                if (cameraId == torchCameraId) torchOn = enabled
            }
        }, null)
    }

    override fun handleOnNewIntent(intent: Intent) {
        super.handleOnNewIntent(intent)
        captureShare(intent)
    }

    private fun captureShare(intent: Intent) {
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_PROCESS_TEXT) return
        val text = intent.getStringExtra(Intent.EXTRA_TEXT)
            ?: intent.getStringExtra(Intent.EXTRA_PROCESS_TEXT)
            ?: return
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
        val combined = listOfNotNull(subject?.takeIf { it.isNotBlank() }, text.takeIf { it.isNotBlank() })
            .joinToString("\n")
        if (combined.isBlank()) return
        pendingSharedText = combined
        val data = JSObject().put("text", combined)
        notifyListeners("sharedText", data, true)
    }

    @PluginMethod
    fun getPendingShare(call: PluginCall) {
        val text = pendingSharedText
        pendingSharedText = null
        call.resolve(JSObject().put("text", text ?: ""))
    }

    private data class AppEntry(val label: String, val packageName: String)

    private fun launcherApps(): List<AppEntry> {
        val pm = context.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.queryIntentActivities(intent, android.content.pm.PackageManager.ResolveInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.queryIntentActivities(intent, 0)
        }
        return resolved
            .map { AppEntry(it.loadLabel(pm).toString(), it.activityInfo.packageName) }
            .filter { it.packageName != context.packageName }
            .distinctBy { it.packageName }
            .sortedBy { it.label.lowercase() }
    }

    @PluginMethod
    fun listApps(call: PluginCall) {
        val arr = JSArray()
        launcherApps().forEach {
            arr.put(JSObject().put("label", it.label).put("packageName", it.packageName))
        }
        call.resolve(JSObject().put("apps", arr))
    }

    private fun normalize(s: String): String =
        s.lowercase().replace(Regex("[^a-z0-9 ]"), " ").replace(Regex("\\s+"), " ").trim()

    /** Exact > prefix > contains > all-words-present fuzzy match. */
    private fun matchApp(query: String): AppEntry? {
        val q = normalize(query)
        if (q.isEmpty()) return null
        val apps = launcherApps()
        apps.firstOrNull { normalize(it.label) == q }?.let { return it }
        apps.firstOrNull { normalize(it.label).startsWith(q) }?.let { return it }
        apps.firstOrNull { normalize(it.label).contains(q) }?.let { return it }
        val words = q.split(" ")
        return apps.firstOrNull { app ->
            val label = normalize(app.label)
            words.all { label.contains(it) }
        }
    }

    /** Closest label matches for a failed lookup, best first. */
    private fun suggestions(query: String): List<String> {
        val q = normalize(query)
        if (q.isEmpty()) return emptyList()
        fun lev(a: String, b: String): Int {
            val dp = IntArray(b.length + 1) { it }
            for (i in 1..a.length) {
                var prev = dp[0]; dp[0] = i
                for (j in 1..b.length) {
                    val tmp = dp[j]
                    dp[j] = minOf(dp[j] + 1, dp[j - 1] + 1, prev + if (a[i - 1] == b[j - 1]) 0 else 1)
                    prev = tmp
                }
            }
            return dp[b.length]
        }
        return launcherApps()
            .map { app ->
                val label = normalize(app.label)
                val score = when {
                    label.contains(q) || q.contains(label) -> 0
                    label.split(" ").any { it.startsWith(q) || q.startsWith(it) } -> 1
                    else -> 2 + lev(q, label)
                }
                app.label to score
            }
            .sortedBy { it.second }
            .take(3)
            .map { it.first }
    }

    private fun noMatchMessage(name: String): String {
        val close = suggestions(name)
        return if (close.isEmpty()) "No app matching \"$name\" found on this phone."
        else "No app matching \"$name\" found. Closest matches: ${close.joinToString(", ")}. Say one of those, or check Settings, Device control for the full list."
    }

    @PluginMethod
    fun resolveApp(call: PluginCall) {
        val name = call.getString("name").orEmpty()
        val app = matchApp(name)
        if (app == null) return call.reject(noMatchMessage(name))
        call.resolve(JSObject().put("label", app.label).put("packageName", app.packageName))
    }

    @PluginMethod
    fun openRandomApp(call: PluginCall) {
        val apps = launcherApps() // already excludes Lydia itself
        if (apps.isEmpty()) return call.reject("No launchable apps found.")
        val app = apps.random()
        val launch = context.packageManager.getLaunchIntentForPackage(app.packageName)
            ?: return call.reject("${app.label} can't be opened directly.")
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(launch)
        call.resolve(JSObject().put("label", app.label).put("packageName", app.packageName))
    }

    @PluginMethod
    fun openUrl(call: PluginCall) {
        val url = call.getString("url").orEmpty()
        if (!url.startsWith("http://") && !url.startsWith("https://"))
            return call.reject("Only web links can be opened.")
        try {
            context.startActivity(
                Intent(Intent.ACTION_VIEW, Uri.parse(url))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
            call.resolve(JSObject().put("url", url))
        } catch (e: Exception) {
            call.reject("No browser app found on this phone.")
        }
    }

    @PluginMethod
    fun openApp(call: PluginCall) {
        val name = call.getString("name").orEmpty()
        val pkg = call.getString("packageName")
        val app = if (!pkg.isNullOrBlank()) {
            launcherApps().firstOrNull { it.packageName == pkg }
        } else {
            matchApp(name)
        }
        if (app == null) {
            call.reject(noMatchMessage(name))
            return
        }
        val launch = context.packageManager.getLaunchIntentForPackage(app.packageName)
        if (launch == null) {
            call.reject("${app.label} can't be opened directly.")
            return
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(launch)
        call.resolve(JSObject().put("label", app.label).put("packageName", app.packageName))
    }

    @PluginMethod
    fun media(call: PluginCall) {
        val action = call.getString("action").orEmpty()
        val audio = context.getSystemService(AudioManager::class.java)
            ?: return call.reject("Audio service unavailable.")
        val keyCode = when (action) {
            "play" -> KeyEvent.KEYCODE_MEDIA_PLAY
            "pause" -> KeyEvent.KEYCODE_MEDIA_PAUSE
            "playPause" -> KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
            "next" -> KeyEvent.KEYCODE_MEDIA_NEXT
            "previous" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS
            // Restart approximation: previous-track key restarts the
            // current song in most players. Exact seek needs a media
            // session (notification listener / accessibility, Phase 5).
            "restart" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS
            "rewind" -> KeyEvent.KEYCODE_MEDIA_REWIND
            "fastForward" -> KeyEvent.KEYCODE_MEDIA_FAST_FORWARD
            "stop" -> KeyEvent.KEYCODE_MEDIA_STOP
            else -> null
        }
        when {
            keyCode != null -> {
                audio.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, keyCode))
                audio.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, keyCode))
            }
            action == "volumeUp" -> audio.adjustStreamVolume(
                AudioManager.STREAM_MUSIC, AudioManager.ADJUST_RAISE, AudioManager.FLAG_SHOW_UI,
            )
            action == "volumeDown" -> audio.adjustStreamVolume(
                AudioManager.STREAM_MUSIC, AudioManager.ADJUST_LOWER, AudioManager.FLAG_SHOW_UI,
            )
            action == "mute" -> audio.adjustStreamVolume(
                AudioManager.STREAM_MUSIC, AudioManager.ADJUST_MUTE, AudioManager.FLAG_SHOW_UI,
            )
            action == "unmute" -> audio.adjustStreamVolume(
                AudioManager.STREAM_MUSIC, AudioManager.ADJUST_UNMUTE, AudioManager.FLAG_SHOW_UI,
            )
            action == "setVolume" -> {
                val percent = (call.getInt("percent") ?: 50).coerceIn(0, 100)
                val max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                audio.setStreamVolume(
                    AudioManager.STREAM_MUSIC,
                    Math.round(max * percent / 100f),
                    AudioManager.FLAG_SHOW_UI,
                )
            }
            else -> return call.reject("Unknown media action: $action")
        }
        val max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        val current = audio.getStreamVolume(AudioManager.STREAM_MUSIC)
        val percent = if (max > 0) Math.round(current * 100f / max) else 0
        call.resolve(JSObject().put("action", action).put("volumePercent", percent))
    }

    private fun findTorchCamera(): String? {
        if (torchCameraId != null) return torchCameraId
        val cm = context.getSystemService(CameraManager::class.java) ?: return null
        for (id in cm.cameraIdList) {
            val chars = cm.getCameraCharacteristics(id)
            val hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            val isBack = chars.get(CameraCharacteristics.LENS_FACING) ==
                CameraCharacteristics.LENS_FACING_BACK
            if (hasFlash && isBack) {
                torchCameraId = id
                return id
            }
        }
        return null
    }

    @PluginMethod
    fun flashlight(call: PluginCall) {
        val mode = call.getString("mode") ?: "toggle"
        val cm = context.getSystemService(CameraManager::class.java)
            ?: return call.reject("Camera service unavailable.")
        val id = findTorchCamera()
            ?: return call.reject("This phone has no flashlight Lydia can reach.")
        val target = when (mode) {
            "on" -> true
            "off" -> false
            else -> !torchOn
        }
        try {
            cm.setTorchMode(id, target)
            torchOn = target
            call.resolve(JSObject().put("on", target))
        } catch (e: Exception) {
            call.reject("Flashlight failed: ${e.message}")
        }
    }

    @PluginMethod
    fun setTimer(call: PluginCall) {
        val seconds = call.getInt("seconds") ?: 0
        if (seconds <= 0) return call.reject("Timer needs a length.")
        val intent = Intent(AlarmClock.ACTION_SET_TIMER)
            .putExtra(AlarmClock.EXTRA_LENGTH, seconds)
            .putExtra(AlarmClock.EXTRA_MESSAGE, call.getString("label") ?: "Lydia timer")
            .putExtra(AlarmClock.EXTRA_SKIP_UI, false)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
            call.resolve(JSObject().put("seconds", seconds))
        } catch (e: Exception) {
            call.reject("No clock app found to set a timer.")
        }
    }

    @PluginMethod
    fun setAlarm(call: PluginCall) {
        val hour = call.getInt("hour") ?: return call.reject("Alarm needs an hour.")
        val minute = call.getInt("minute") ?: 0
        val intent = Intent(AlarmClock.ACTION_SET_ALARM)
            .putExtra(AlarmClock.EXTRA_HOUR, hour)
            .putExtra(AlarmClock.EXTRA_MINUTES, minute)
            .putExtra(AlarmClock.EXTRA_MESSAGE, call.getString("label") ?: "Lydia alarm")
            .putExtra(AlarmClock.EXTRA_SKIP_UI, false)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
            call.resolve(JSObject().put("hour", hour).put("minute", minute))
        } catch (e: Exception) {
            call.reject("No clock app found to set an alarm.")
        }
    }

    @PluginMethod
    fun openSettings(call: PluginCall) {
        val panel = call.getString("panel") ?: "main"
        val action = when (panel) {
            "wifi" -> Settings.ACTION_WIFI_SETTINGS
            "bluetooth" -> Settings.ACTION_BLUETOOTH_SETTINGS
            "display" -> Settings.ACTION_DISPLAY_SETTINGS
            "sound" -> Settings.ACTION_SOUND_SETTINGS
            "battery" -> Settings.ACTION_BATTERY_SAVER_SETTINGS
            "apps" -> Settings.ACTION_APPLICATION_SETTINGS
            "accessibility" -> Settings.ACTION_ACCESSIBILITY_SETTINGS
            "notifications" -> Settings.ACTION_APP_NOTIFICATION_SETTINGS
            "location" -> Settings.ACTION_LOCATION_SOURCE_SETTINGS
            "date" -> Settings.ACTION_DATE_SETTINGS
            else -> Settings.ACTION_SETTINGS
        }
        val intent = Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (panel == "notifications") {
            intent.putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        }
        try {
            context.startActivity(intent)
            call.resolve(JSObject().put("panel", panel))
        } catch (e: Exception) {
            try {
                context.startActivity(
                    Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
                call.resolve(JSObject().put("panel", "main"))
            } catch (e2: Exception) {
                call.reject("Couldn't open Settings.")
            }
        }
    }

    /** Opens the dialer pre-filled — the user taps call. No CALL_PHONE permission. */
    @PluginMethod
    fun callNumber(call: PluginCall) {
        val target = call.getString("target").orEmpty().trim()
        if (target.isEmpty()) return call.reject("Who should I call?")
        val digits = target.filter { it.isDigit() || it == '+' }
        val uri = if (digits.length >= 3 && digits.length >= target.replace(" ", "").length - 2) {
            Uri.parse("tel:${Uri.encode(digits)}")
        } else {
            // Name: hand it to the dialer search via a tel: URI won't work,
            // so open the dialer and let the user pick — report honestly.
            null
        }
        val intent = if (uri != null) {
            Intent(Intent.ACTION_DIAL, uri)
        } else {
            Intent(Intent.ACTION_DIAL)
        }.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
            call.resolve(JSObject().put("target", target).put("dialed", uri != null))
        } catch (e: Exception) {
            call.reject("No phone app found.")
        }
    }

    /** Opens the SMS app pre-filled — the user taps send. No SMS permission. */
    @PluginMethod
    fun textNumber(call: PluginCall) {
        val target = call.getString("target").orEmpty().trim()
        val body = call.getString("body").orEmpty()
        val digits = target.filter { it.isDigit() || it == '+' }
        val uri = if (digits.length >= 3) Uri.parse("smsto:${Uri.encode(digits)}")
        else Uri.parse("smsto:")
        val intent = Intent(Intent.ACTION_SENDTO, uri)
            .putExtra("sms_body", body)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
            call.resolve(JSObject().put("target", target))
        } catch (e: Exception) {
            call.reject("No messaging app found.")
        }
    }

    // Only explicit, user-facing Android intents. Calendar and email stay
    // drafts until the user saves or sends in the receiving app.
    @PluginMethod
    fun utility(call: PluginCall) {
        val value = call.getString("value").orEmpty().trim()
        val intent = when (call.getString("action")) {
            "battery" -> {
                val battery = context.getSystemService(android.os.BatteryManager::class.java)
                val level = battery.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY)
                if (level !in 0..100) return call.reject("Battery level unavailable.")
                return call.resolve(JSObject().put("message", "Battery at $level%." +
                    if (battery.isCharging) " Charging." else ""))
            }
            "camera" -> Intent(android.provider.MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA)
            "directions" -> Intent(Intent.ACTION_VIEW, Uri.parse(
                "https://www.google.com/maps/dir/?api=1&destination=" + Uri.encode(value)))
            "calendar" -> Intent(Intent.ACTION_INSERT, android.provider.CalendarContract.Events.CONTENT_URI)
                .putExtra(android.provider.CalendarContract.Events.TITLE, value)
            "email" -> Intent(Intent.ACTION_SENDTO, Uri.fromParts("mailto", value, null))
            else -> return call.reject("Unknown phone action.")
        }
        try {
            activity.startActivity(intent)
            call.resolve(JSObject())
        } catch (e: RuntimeException) {
            call.reject("Android could not open a compatible app.", e)
        }
    }

    @PluginMethod
    fun capabilities(call: PluginCall) {
        val audio = context.getSystemService(AudioManager::class.java)
        val max = audio?.getStreamMaxVolume(AudioManager.STREAM_MUSIC) ?: 0
        val current = audio?.getStreamVolume(AudioManager.STREAM_MUSIC) ?: 0
        call.resolve(
            JSObject()
                .put("native", true)
                .put("appCount", launcherApps().size)
                .put("hasFlashlight", findTorchCamera() != null)
                .put("flashlightOn", torchOn)
                .put("volumePercent", if (max > 0) Math.round(current * 100f / max) else 0),
        )
    }
}

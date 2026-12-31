package app.lydia.assistant

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat

/**
 * Foreground service that keeps model downloads alive when the user leaves
 * the page or backgrounds/swipes away the app. The download work itself runs
 * on the plugins' process-wide executors; this service's job is to keep the
 * process in the foreground state (so Android doesn't kill it) and to show
 * honest progress in a notification.
 *
 * Downloads register themselves with [begin]/[update]/[finish]; the service
 * runs while at least one download is active and stops itself when the last
 * one finishes. State lives in the companion object so it survives the
 * Activity (and Capacitor plugin instances) being destroyed and recreated.
 */
class DownloadService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notification = buildNotification(applicationContext)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        // Download finished before the service even started: don't linger.
        if (snapshot().isEmpty()) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
        // If the system kills us anyway, don't restart with no work to do:
        // partial files resume on the next user-initiated download.
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        instance = null
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL_ID = "model-downloads"
        private const val NOTIFICATION_ID = 4711

        data class Active(val label: String, val percent: Int, val phase: String)

        private val active = LinkedHashMap<String, Active>()
        @Volatile private var instance: DownloadService? = null

        @Synchronized
        fun begin(context: Context, id: String, label: String) {
            active[id] = Active(label, 0, "downloading")
            val app = context.applicationContext
            val intent = Intent(app, DownloadService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                app.startForegroundService(intent)
            } else {
                app.startService(intent)
            }
            refreshNotification(app)
        }

        @Synchronized
        fun update(context: Context, id: String, percent: Int, phase: String) {
            val current = active[id] ?: return
            val clamped = percent.coerceIn(0, 100)
            if (current.percent == clamped && current.phase == phase) return
            active[id] = current.copy(percent = clamped, phase = phase)
            refreshNotification(context.applicationContext)
        }

        @Synchronized
        fun finish(context: Context, id: String) {
            active.remove(id)
            val app = context.applicationContext
            if (active.isEmpty()) {
                instance?.stopForeground(Service.STOP_FOREGROUND_REMOVE)
                instance?.stopSelf()
                instance = null
                val nm = app.getSystemService(NotificationManager::class.java)
                nm?.cancel(NOTIFICATION_ID)
            } else {
                refreshNotification(app)
            }
        }

        @Synchronized
        fun snapshot(): Map<String, Active> = LinkedHashMap(active)

        private fun refreshNotification(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            ensureChannel(nm)
            nm.notify(NOTIFICATION_ID, buildNotification(context))
        }

        private fun ensureChannel(nm: NotificationManager) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            if (nm.getNotificationChannel(CHANNEL_ID) != null) return
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Model downloads",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "Progress while Lydia downloads on-device models and voices"
                    setShowBadge(false)
                }
            )
        }

        private fun buildNotification(context: Context): Notification {
            val nm = context.getSystemService(NotificationManager::class.java)
            if (nm != null) ensureChannel(nm)
            val items = synchronized(this) { active.values.toList() }
            val title = when {
                items.isEmpty() -> "Lydia"
                items.size == 1 -> "Downloading ${items[0].label}"
                else -> "Downloading ${items.size} models"
            }
            val first = items.firstOrNull()
            val text = when {
                first == null -> ""
                first.phase == "extracting" -> "Unpacking…"
                else -> "${first.percent}% — you can leave the app, this keeps going"
            }
            val openIntent = PendingIntent.getActivity(
                context,
                0,
                Intent(context, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            return NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(openIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setProgress(100, first?.percent ?: 0, first == null)
                .setCategory(NotificationCompat.CATEGORY_PROGRESS)
                .build()
        }
    }
}

/** Ask for notification permission (Android 13+) so download progress is visible. */
fun requestNotificationPermission(activity: android.app.Activity?) {
    if (activity == null || Build.VERSION.SDK_INT < 33) return
    val granted = activity.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
        android.content.pm.PackageManager.PERMISSION_GRANTED
    if (!granted) {
        activity.requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 4712)
    }
}

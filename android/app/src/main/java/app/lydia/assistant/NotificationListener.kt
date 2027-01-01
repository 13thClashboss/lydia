package app.lydia.assistant

import android.app.Notification
import android.app.RemoteInput
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONArray
import org.json.JSONObject

/**
 * Phase 5: reads the user's notifications so Lydia can summarize them and
 * reply through a notification's own reply action (RemoteInput) — the same
 * mechanism Android Auto / Wear use. The user grants this in Android
 * Settings (Notification access); the plugin only opens that screen.
 *
 * Storage: the last [MAX_STORED] notifications (title/text truncated) in
 * app-private SharedPreferences, so "what did I miss?" works even after
 * the listener was disconnected. Lydia's own notifications and group
 * summaries are skipped. While the kill switch is engaged, nothing new is
 * stored and replies are refused. Removed notifications stay in history
 * flagged active=false until they age out of the cap.
 */
class NotificationListener : NotificationListenerService() {

    companion object {
        const val MAX_STORED = 50
        private const val MAX_TEXT_CHARS = 500

        @Volatile
        var instance: NotificationListener? = null
            private set

        /**
         * Set by AutomationPlugin while it is loaded so new notifications
         * can be pushed to JS as a "notification" event. Cleared on
         * plugin destroy; storing to prefs happens either way.
         */
        @Volatile
        var onPosted: ((JSONObject) -> Unit)? = null

        fun isConnected(): Boolean = instance != null

        /** True when the user granted Notification access in Settings. */
        fun isAccessGranted(context: Context): Boolean {
            val enabled = Settings.Secure.getString(
                context.contentResolver,
                "enabled_notification_listeners",
            ) ?: return false
            val mine = ComponentName(context, NotificationListener::class.java)
            return enabled.split(':').any { entry ->
                ComponentName.unflattenFromString(entry) == mine
            }
        }

        /** Stored history, newest first. Works while disconnected. */
        fun readStored(context: Context): JSONArray {
            val raw = AutomationStore.prefs(context)
                .getString(AutomationStore.KEY_NOTIFICATIONS, null)
                ?: return JSONArray()
            return try {
                JSONArray(raw)
            } catch (e: Exception) {
                JSONArray()
            }
        }
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        instance = this
        // Seed history with whatever is already in the shade.
        try {
            activeNotifications?.forEach { store(it, notifyJs = false) }
        } catch (e: Exception) {
            // Shade may be unavailable during early bind; posted events follow.
        }
    }

    override fun onListenerDisconnected() {
        if (instance === this) instance = null
        super.onListenerDisconnected()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn != null) store(sbn, notifyJs = true)
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {
        if (sbn == null) return
        synchronized(AutomationStore.lock) {
            val list = readStored(this)
            var changed = false
            for (i in 0 until list.length()) {
                val item = list.optJSONObject(i) ?: continue
                if (item.optString("key") == sbn.key && item.optBoolean("active", true)) {
                    item.put("active", false)
                    changed = true
                }
            }
            if (changed) writeStored(list)
        }
    }

    private fun store(sbn: StatusBarNotification, notifyJs: Boolean) {
        if (sbn.packageName == packageName) return
        if (sbn.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0) return
        if (AutomationStore.isKillSwitchEngaged(this)) return
        val json = toJson(sbn)
        synchronized(AutomationStore.lock) {
            val existing = readStored(this)
            val merged = JSONArray()
            merged.put(json)
            for (i in 0 until existing.length()) {
                val item = existing.optJSONObject(i) ?: continue
                if (item.optString("key") != sbn.key) merged.put(item)
                if (merged.length() >= MAX_STORED) break
            }
            writeStored(merged)
        }
        if (notifyJs) onPosted?.invoke(json)
    }

    private fun writeStored(list: JSONArray) {
        AutomationStore.prefs(this).edit()
            .putString(AutomationStore.KEY_NOTIFICATIONS, list.toString())
            .apply()
    }

    private fun toJson(sbn: StatusBarNotification): JSONObject {
        val extras = sbn.notification.extras
        val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""
        val text = extras?.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
            ?: extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString()
            ?: ""
        val actions = JSONArray()
        var hasReply = false
        sbn.notification.actions?.forEach { action ->
            val isReply = action.remoteInputs?.isNotEmpty() == true
            if (isReply) hasReply = true
            actions.put(
                JSONObject()
                    .put("title", action.title?.toString() ?: "")
                    .put("isReply", isReply),
            )
        }
        return JSONObject()
            .put("key", sbn.key)
            .put("packageName", sbn.packageName)
            .put("appLabel", appLabel(sbn.packageName))
            .put("title", title.take(MAX_TEXT_CHARS))
            .put("text", text.take(MAX_TEXT_CHARS))
            .put("subText", extras?.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()?.take(MAX_TEXT_CHARS) ?: "")
            .put("category", sbn.notification.category ?: "")
            .put("postTime", sbn.postTime)
            .put("ongoing", sbn.isOngoing)
            .put("clearable", sbn.isClearable)
            .put("active", true)
            .put("hasReplyAction", hasReply)
            .put("actions", actions)
    }

    private fun appLabel(pkg: String): String = try {
        val pm = packageManager
        pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
    } catch (e: Exception) {
        pkg
    }

    /**
     * Reply through the notification's RemoteInput action. Tier 2: the
     * plugin refuses without user confirmation before calling this.
     */
    fun reply(key: String, text: String) {
        if (AutomationStore.isKillSwitchEngaged(this)) {
            throw AutomationException(
                "KILL_SWITCH",
                "Automation is paused by the kill switch, so Lydia cannot reply right now.",
            )
        }
        val sbn = try {
            activeNotifications?.firstOrNull { it.key == key }
        } catch (e: Exception) {
            null
        } ?: throw AutomationException(
            "NOTIFICATION_GONE",
            "That notification is no longer active, so there is nothing to reply through.",
        )
        val action = sbn.notification.actions?.firstOrNull {
            it.remoteInputs?.isNotEmpty() == true
        } ?: throw AutomationException(
            "NO_REPLY_ACTION",
            "That notification does not offer a reply action.",
        )
        // getRemoteInputs() is a platform type and can return null even
        // though the action was selected for having reply inputs.
        val remoteInputs = action.remoteInputs?.takeIf { it.isNotEmpty() }
            ?: throw AutomationException(
                "NO_REPLY_ACTION",
                "That notification does not offer a reply action.",
            )
        val intent = Intent()
        val results = Bundle()
        remoteInputs.forEach { input -> results.putCharSequence(input.resultKey, text) }
        RemoteInput.addResultsToIntent(remoteInputs, intent, results)
        try {
            action.actionIntent.send(this, 0, intent)
        } catch (e: Exception) {
            throw AutomationException(
                "ACTION_FAILED",
                "The reply could not be sent: ${e.message ?: "the app rejected it"}.",
            )
        }
    }
}

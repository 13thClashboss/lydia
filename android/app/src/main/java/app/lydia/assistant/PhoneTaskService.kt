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
import java.security.MessageDigest
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/**
 * Phone-control task state, message drafts, the controller that ties the
 * overlay pill + foreground service + JS loop together, and the
 * foreground service itself.
 *
 * State machine (status):
 *   idle -> running <-> paused / takeover / awaitingApproval
 *        -> done | stopped | error
 * Pause/takeover/stop are user brakes: they are enforced in
 * LydiaAccessibilityService.act (TASK_PAUSED / TASK_STOPPED), so even a
 * buggy JS loop or a model that keeps issuing actions cannot act while
 * the user has paused or taken over. JS progress reports can never
 * un-pause a task; only the user's Resume (pill, notification, or in-app
 * button) can.
 *
 * Drafts are the only path to sending a message: a draft starts
 * "pending", becomes "approved" only through an explicit user approval
 * (overlay card, in-app button, or a voice confirmation the JS side
 * collected), and is consumed ("sent") by the one Send tap it
 * authorized. Editing the body resets it to pending. There is no
 * auto-send path anywhere in this file.
 */
object PhoneTaskStore {

    data class TaskState(
        val taskId: String = "",
        val goal: String = "",
        val status: String = "idle",
        val step: Int = 0,
        val statusText: String = "",
        val overlayShown: Boolean = false,
        val updatedAt: Long = 0L,
        /**
         * After Stop, native actions stay refused until this time so a
         * loop that has not noticed yet cannot squeeze in one more tap.
         * Time-boxed so ordinary automation is not bricked forever by a
         * finished task; the kill switch is the permanent brake.
         */
        val brakeUntil: Long = 0L,
    ) {
        fun toJson(): JSONObject = JSONObject()
            .put("taskId", taskId)
            .put("goal", goal)
            .put("status", status)
            .put("step", step)
            .put("statusText", statusText)
            .put("overlayShown", overlayShown)
            .put("updatedAt", updatedAt)

        val isActive: Boolean
            get() = status in setOf("running", "paused", "takeover", "awaitingApproval")

        /** True while the user brake is on: native actions are refused. */
        val blocksActions: Boolean
            get() = status in setOf("paused", "takeover", "awaitingApproval") ||
                (status == "stopped" && System.currentTimeMillis() < brakeUntil)
    }

    @Volatile
    var state: TaskState = TaskState()
        private set

    /** Set by PhoneControlPlugin; receives every state change for JS. */
    @Volatile
    var onChanged: ((TaskState) -> Unit)? = null

    @Synchronized
    fun update(transform: (TaskState) -> TaskState): TaskState {
        state = transform(state).copy(updatedAt = System.currentTimeMillis())
        runCatching { onChanged?.invoke(state) }
        return state
    }
}

/** Persisted message drafts (app-private prefs, same file as automation). */
object PhoneDraftStore {
    private const val KEY_DRAFTS = "phone_drafts_json"
    private const val MAX_DRAFTS = 50

    fun hashOf(recipientAddress: String, recipientName: String, body: String): String {
        val raw = "${recipientAddress.trim().lowercase()}|${recipientName.trim().lowercase()}|$body"
        val digest = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    private fun readAll(context: Context): JSONArray =
        AutomationStore.readArray(context, KEY_DRAFTS)

    private fun writeAll(context: Context, drafts: JSONArray) =
        AutomationStore.writeArray(context, KEY_DRAFTS, drafts)

    @Synchronized
    fun create(
        context: Context,
        channel: String,
        recipientName: String,
        recipientAddress: String,
        contactId: String,
        body: String,
    ): JSONObject {
        val now = System.currentTimeMillis()
        val draft = JSONObject()
            .put("id", UUID.randomUUID().toString())
            .put("channel", channel)
            .put("recipientName", recipientName)
            .put("recipientAddress", recipientAddress)
            .put("contactId", contactId)
            .put("body", body)
            .put("status", "pending")
            .put("approvalSource", "")
            .put("hash", hashOf(recipientAddress, recipientName, body))
            .put("createdAt", now)
            .put("updatedAt", now)
        synchronized(AutomationStore.lock) {
            val all = readAll(context)
            val out = JSONArray()
            // Keep the newest MAX_DRAFTS-1, then append.
            val start = maxOf(0, all.length() - (MAX_DRAFTS - 1))
            for (i in start until all.length()) all.optJSONObject(i)?.let { out.put(it) }
            out.put(draft)
            writeAll(context, out)
        }
        return draft
    }

    @Synchronized
    fun get(context: Context, id: String): JSONObject? {
        val all = readAll(context)
        for (i in 0 until all.length()) {
            val draft = all.optJSONObject(i) ?: continue
            if (draft.optString("id") == id) return draft
        }
        return null
    }

    @Synchronized
    fun list(context: Context): JSONArray = readAll(context)

    /**
     * Apply [mutate] to one draft and persist. Returns the updated draft,
     * or null when the id is unknown.
     */
    @Synchronized
    fun update(context: Context, id: String, mutate: (JSONObject) -> Unit): JSONObject? {
        var updated: JSONObject? = null
        synchronized(AutomationStore.lock) {
            val all = readAll(context)
            val out = JSONArray()
            for (i in 0 until all.length()) {
                val draft = all.optJSONObject(i) ?: continue
                if (draft.optString("id") == id) {
                    mutate(draft)
                    draft.put("updatedAt", System.currentTimeMillis())
                    updated = draft
                }
                out.put(draft)
            }
            if (updated != null) writeAll(context, out)
        }
        return updated
    }
}

/**
 * Single coordination point for task lifecycle. The plugin (JS), the
 * overlay pill, and the notification actions all call into here so the
 * three surfaces can never disagree about whether a task is paused.
 */
object PhoneTaskController {

    private const val STOP_BRAKE_MS = 120_000L

    @Volatile
    private var appContext: Context? = null

    /** Set by PhoneControlPlugin; receives draft changes for JS. */
    @Volatile
    var onDraftChanged: ((JSONObject) -> Unit)? = null

    fun init(context: Context) {
        appContext = context.applicationContext
        TaskOverlay.onPause = { pause("overlay") }
        TaskOverlay.onResume = { resume("overlay") }
        TaskOverlay.onTakeover = { takeover("overlay") }
        TaskOverlay.onStop = { stop("overlay") }
        TaskOverlay.onApproveDraft = { id -> approveDraft(id, "overlay") }
        TaskOverlay.onDiscardDraft = { id -> discardDraft(id) }
    }

    private fun ctx(): Context? = appContext

    /* ---------------- Lifecycle ---------------- */

    fun start(context: Context, goal: String): PhoneTaskStore.TaskState {
        init(context)
        val state = PhoneTaskStore.update {
            PhoneTaskStore.TaskState(
                taskId = UUID.randomUUID().toString(),
                goal = goal.take(300),
                status = "running",
                step = 0,
                statusText = "Starting…",
            )
        }
        PhoneTaskService.start(context)
        val overlayShown = TaskOverlay.showPill(context, "Lydia: ${goal.take(40)}", paused = false)
        return PhoneTaskStore.update { it.copy(overlayShown = overlayShown) }
    }

    /**
     * JS loop progress. Never overrides a user brake: while paused /
     * takeover / stopped the status is left exactly as the user set it,
     * and the returned state tells the loop to wait or quit.
     */
    fun reportProgress(step: Int, statusText: String): PhoneTaskStore.TaskState {
        val state = PhoneTaskStore.update { current ->
            if (current.status in setOf("paused", "takeover", "stopped")) {
                current.copy(step = step)
            } else {
                current.copy(step = step, statusText = statusText.take(200))
            }
        }
        refreshSurfaces(state)
        return state
    }

    fun pause(source: String): PhoneTaskStore.TaskState =
        setStatus("paused", "Paused by you ($source). Tap Resume when ready.")

    fun takeover(source: String): PhoneTaskStore.TaskState =
        setStatus("takeover", "You took over ($source). Lydia is hands-off until you resume.")

    fun resume(source: String): PhoneTaskStore.TaskState {
        val current = PhoneTaskStore.state
        if (current.status !in setOf("paused", "takeover", "awaitingApproval")) return current
        return setStatus("running", "Resumed ($source).")
    }

    fun stop(source: String): PhoneTaskStore.TaskState {
        val state = PhoneTaskStore.update {
            it.copy(
                status = "stopped",
                statusText = "Stopped by you ($source).",
                brakeUntil = System.currentTimeMillis() + STOP_BRAKE_MS,
            )
        }
        teardownSurfaces()
        return state
    }

    /** Terminal report from the JS loop (done / error). */
    fun finish(status: String, statusText: String): PhoneTaskStore.TaskState {
        val state = PhoneTaskStore.update {
            // A user stop always wins over a late loop report.
            if (it.status == "stopped") it
            else it.copy(status = status, statusText = statusText.take(300))
        }
        teardownSurfaces()
        return state
    }

    /**
     * Kill switch: stop the task, drop the surfaces, and engage the
     * shared automation kill switch so snapshot/act/screenshot are all
     * refused until the user turns it back off in Settings.
     */
    fun engageKillSwitch(context: Context): PhoneTaskStore.TaskState {
        init(context)
        AutomationStore.prefs(context).edit()
            .putBoolean(AutomationStore.KEY_KILL_SWITCH, true)
            .apply()
        val state = PhoneTaskStore.update {
            it.copy(
                status = "stopped",
                statusText = "Kill switch engaged. Automation is off.",
                brakeUntil = System.currentTimeMillis() + STOP_BRAKE_MS,
            )
        }
        teardownSurfaces()
        return state
    }

    fun disengageKillSwitch(context: Context) {
        init(context)
        AutomationStore.prefs(context).edit()
            .putBoolean(AutomationStore.KEY_KILL_SWITCH, false)
            .apply()
        // Deliberately does not resume any task: the user starts fresh.
    }

    private fun setStatus(status: String, text: String): PhoneTaskStore.TaskState {
        val current = PhoneTaskStore.state
        if (!current.isActive && status != "stopped") return current
        val state = PhoneTaskStore.update { it.copy(status = status, statusText = text) }
        refreshSurfaces(state)
        return state
    }

    private fun refreshSurfaces(state: PhoneTaskStore.TaskState) {
        val context = ctx() ?: return
        if (state.isActive) {
            PhoneTaskService.refresh(context)
            TaskOverlay.updatePill(
                "Lydia: ${state.statusText.ifBlank { state.goal }}",
                paused = state.status != "running",
            )
        }
    }

    private fun teardownSurfaces() {
        val context = ctx() ?: return
        TaskOverlay.hidePill(context)
        TaskOverlay.hideApproval(context)
        PhoneTaskService.stop(context)
    }

    /* ---------------- Drafts ---------------- */

    fun createDraft(
        context: Context,
        channel: String,
        recipientName: String,
        recipientAddress: String,
        contactId: String,
        body: String,
    ): JSONObject {
        init(context)
        val draft = PhoneDraftStore.create(
            context, channel, recipientName, recipientAddress, contactId, body,
        )
        presentDraftForApproval(context, draft)
        runCatching { onDraftChanged?.invoke(draft) }
        return draft
    }

    /** Show the approval card and park the task in awaitingApproval. */
    fun presentDraftForApproval(context: Context, draft: JSONObject) {
        init(context)
        if (PhoneTaskStore.state.isActive) {
            val state = PhoneTaskStore.update {
                it.copy(
                    status = "awaitingApproval",
                    statusText = "Waiting for your approval to message " +
                        draft.optString("recipientName") + ".",
                )
            }
            refreshSurfaces(state)
        }
        TaskOverlay.showApproval(
            context,
            draft.optString("id"),
            draft.optString("recipientName"),
            draft.optString("channel"),
            draft.optString("body"),
        )
    }

    /**
     * Record the user's approval. [source] is "overlay" (card button),
     * "manual" (in-app button), or "voice" (JS collected a spoken yes to
     * the exact recipient+body readback). Native code cannot verify a
     * voice yes itself — that trust boundary is documented for the JS
     * caller, which must only pass "voice" after an explicit confirmation.
     */
    fun approveDraft(id: String, source: String): JSONObject? {
        val context = ctx() ?: return null
        val draft = PhoneDraftStore.update(context, id) {
            if (it.optString("status") == "pending") {
                it.put("status", "approved")
                it.put("approvalSource", source)
                // Recompute so approval is bound to the exact current text.
                it.put(
                    "hash",
                    PhoneDraftStore.hashOf(
                        it.optString("recipientAddress"),
                        it.optString("recipientName"),
                        it.optString("body"),
                    ),
                )
            }
        } ?: return null
        TaskOverlay.hideApproval(context)
        if (PhoneTaskStore.state.status == "awaitingApproval") {
            setStatus("running", "Approved. Sending exactly what you OK'd.")
        }
        runCatching { onDraftChanged?.invoke(draft) }
        return draft
    }

    fun discardDraft(id: String): JSONObject? {
        val context = ctx() ?: return null
        val draft = PhoneDraftStore.update(context, id) {
            if (it.optString("status") in setOf("pending", "approved")) {
                it.put("status", "discarded")
                it.put("approvalSource", "")
            }
        } ?: return null
        TaskOverlay.hideApproval(context)
        if (PhoneTaskStore.state.status == "awaitingApproval") {
            setStatus("paused", "Draft discarded. Nothing was sent.")
        }
        runCatching { onDraftChanged?.invoke(draft) }
        return draft
    }

    /** Editing a draft always voids any earlier approval. */
    fun editDraft(context: Context, id: String, body: String): JSONObject? {
        init(context)
        val draft = PhoneDraftStore.update(context, id) {
            it.put("body", body)
            it.put("status", "pending")
            it.put("approvalSource", "")
            it.put(
                "hash",
                PhoneDraftStore.hashOf(
                    it.optString("recipientAddress"),
                    it.optString("recipientName"),
                    body,
                ),
            )
        } ?: return null
        presentDraftForApproval(context, draft)
        runCatching { onDraftChanged?.invoke(draft) }
        return draft
    }

    /**
     * The gate the Send tap must pass: draft exists, is approved, and its
     * stored hash still matches its recipient+body (i.e. nobody edited it
     * after approval). Returns an error message, or null when clear.
     */
    fun draftSendBlocker(context: Context, id: String): String? {
        val draft = PhoneDraftStore.get(context, id)
            ?: return "That message draft no longer exists. Create and approve a fresh draft."
        return when (draft.optString("status")) {
            "approved" -> {
                val expected = PhoneDraftStore.hashOf(
                    draft.optString("recipientAddress"),
                    draft.optString("recipientName"),
                    draft.optString("body"),
                )
                if (expected != draft.optString("hash")) {
                    "The draft changed after approval, so it needs a fresh approval."
                } else {
                    null
                }
            }
            "pending" -> "That message has not been approved yet. Lydia never sends without your OK."
            "sent" -> "That draft was already sent. Approvals are single-use."
            else -> "That draft was discarded. Create a new one if you still want to send it."
        }
    }

    /** Consume the approval after the Send tap it authorized. */
    fun markDraftSent(context: Context, id: String): JSONObject? {
        val draft = PhoneDraftStore.update(context, id) {
            it.put("status", "sent")
            it.put("sentAt", System.currentTimeMillis())
        }
        if (draft != null) runCatching { onDraftChanged?.invoke(draft) }
        return draft
    }
}

/**
 * Foreground service for a running phone-control task: keeps the process
 * alive while Lydia operates other apps and carries the persistent
 * notification with Pause/Resume, Take over, and Stop. It does no work
 * itself beyond surfaces — the JS agent loop drives, native guards veto.
 *
 * Type "specialUse" (Android 14+): a user-requested, user-visible
 * automation task with its own stop controls does not fit dataSync /
 * mediaPlayback / etc. The manifest declares the subtype justification.
 * Started only from the plugin while the app is in the foreground (the
 * user just asked for the task), so Android 12+ background-FGS-start
 * restrictions do not apply.
 */
class PhoneTaskService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        PhoneTaskController.init(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PAUSE -> PhoneTaskController.pause("notification")
            ACTION_RESUME -> PhoneTaskController.resume("notification")
            ACTION_TAKEOVER -> PhoneTaskController.takeover("notification")
            ACTION_STOP -> {
                PhoneTaskController.stop("notification")
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
        }
        val notification = buildNotification(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        if (!PhoneTaskStore.state.isActive) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL_ID = "phone-control-task"
        private const val NOTIFICATION_ID = 4712
        const val ACTION_PAUSE = "app.lydia.assistant.phone.PAUSE"
        const val ACTION_RESUME = "app.lydia.assistant.phone.RESUME"
        const val ACTION_TAKEOVER = "app.lydia.assistant.phone.TAKEOVER"
        const val ACTION_STOP = "app.lydia.assistant.phone.STOP"

        @Volatile
        private var instance: PhoneTaskService? = null

        fun start(context: Context) {
            val app = context.applicationContext
            val intent = Intent(app, PhoneTaskService::class.java)
            runCatching {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    app.startForegroundService(intent)
                } else {
                    app.startService(intent)
                }
            }
        }

        fun refresh(context: Context) {
            val app = context.applicationContext
            if (!PhoneTaskStore.state.isActive) return
            val nm = app.getSystemService(NotificationManager::class.java) ?: return
            ensureChannel(nm)
            runCatching { nm.notify(NOTIFICATION_ID, buildNotification(app)) }
        }

        fun stop(context: Context) {
            val app = context.applicationContext
            instance?.stopForeground(STOP_FOREGROUND_REMOVE)
            instance?.stopSelf()
            instance = null
            runCatching {
                app.getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
            }
            runCatching { app.stopService(Intent(app, PhoneTaskService::class.java)) }
        }

        private fun ensureChannel(nm: NotificationManager) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            if (nm.getNotificationChannel(CHANNEL_ID) != null) return
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Phone control task",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "Shows while Lydia is operating your phone for a task you asked for, with pause and stop controls."
                    setShowBadge(false)
                },
            )
        }

        private fun actionIntent(context: Context, action: String, code: Int): PendingIntent =
            PendingIntent.getService(
                context,
                code,
                Intent(context, PhoneTaskService::class.java).setAction(action),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

        private fun buildNotification(context: Context): Notification {
            val state = PhoneTaskStore.state
            val nm = context.getSystemService(NotificationManager::class.java)
            if (nm != null) ensureChannel(nm)
            val openApp = PendingIntent.getActivity(
                context,
                0,
                Intent(context, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val paused = state.status != "running"
            val builder = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("Lydia is controlling your phone")
                .setContentText(
                    state.statusText.ifBlank { state.goal }.take(120),
                )
                .setSubText("Step ${state.step} · ${state.status}")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                // Goal text can be private; lock screen gets the generic version.
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(
                    NotificationCompat.Builder(context, CHANNEL_ID)
                        .setSmallIcon(android.R.drawable.ic_dialog_info)
                        .setContentTitle("Lydia task running")
                        .setContentText("Open Lydia to pause or stop it.")
                        .build(),
                )
                .setContentIntent(openApp)
            if (paused) {
                builder.addAction(0, "Resume", actionIntent(context, ACTION_RESUME, 1))
            } else {
                builder.addAction(0, "Pause", actionIntent(context, ACTION_PAUSE, 2))
                builder.addAction(0, "Take over", actionIntent(context, ACTION_TAKEOVER, 3))
            }
            builder.addAction(0, "Stop", actionIntent(context, ACTION_STOP, 4))
            return builder.build()
        }
    }
}

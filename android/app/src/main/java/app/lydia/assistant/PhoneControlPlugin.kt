package app.lydia.assistant

import android.Manifest
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.ContactsContract
import android.provider.Settings
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONArray
import org.json.JSONObject

/**
 * Area 5 bridge: phone-control tasks on top of the accessibility service.
 *
 *  - Task lifecycle: startTask brings up the foreground service
 *    (persistent notification) and the floating pill; pause / takeover /
 *    stop from any surface are enforced natively in
 *    LydiaAccessibilityService.act, not just in the JS loop.
 *  - phoneAct is the loop's only act path. Beyond the service's own
 *    guards (kill switch, user brake, hard-manual payments/passwords/
 *    codes, Tier 2 confirmation), a send-like click additionally
 *    requires an approved message draft, and consumes that approval.
 *    There is no way to send a message through this plugin without a
 *    draft the user approved: never auto-send.
 *  - Drafts: create -> pending (approval card over other apps when
 *    overlay permission is granted, in-app list otherwise) -> approved
 *    only via overlay/manual/voice approval -> sent (single-use).
 *  - Contacts: read-only resolution by name with scored candidates;
 *    ambiguous matches are returned as ambiguous, never silently picked.
 *  - Shizuku virtual display: SCAFFOLD ONLY, reported honestly in
 *    status(). Detecting the Shizuku app is real; running a task on a
 *    virtual display is not wired (it needs the Shizuku API dependency,
 *    a privileged user service, virtual-display creation, and input
 *    injection on that display — none of which exists in this build).
 *    Tasks run visibly on the main display, where the user can watch
 *    and take over.
 */
@CapacitorPlugin(
    name = "PhoneControl",
    permissions = [
        Permission(
            strings = [Manifest.permission.READ_CONTACTS],
            alias = "contacts",
        ),
    ],
)
class PhoneControlPlugin : Plugin() {

    companion object {
        const val DISCLOSURE =
            "Phone control lets Lydia operate other apps for a task you ask for: " +
                "she reads the screen, taps, types, and scrolls while a floating pill " +
                "and a persistent notification show Pause, Take over, and Stop. " +
                "Messages are drafted first and never sent until you approve the exact " +
                "text. Payments, passwords, and one-time codes are always yours to " +
                "enter — Lydia stops and hands over. The kill switch turns all " +
                "automation off instantly."
        private const val SHIZUKU_PACKAGE = "moe.shizuku.privileged.api"
    }

    override fun load() {
        super.load()
        PhoneTaskController.init(context)
        PhoneTaskStore.onChanged = { state ->
            runCatching { notifyListeners("taskState", JSObject.fromJSONObject(state.toJson())) }
        }
        PhoneTaskController.onDraftChanged = { draft ->
            runCatching { notifyListeners("draftChanged", JSObject.fromJSONObject(draft)) }
        }
    }

    override fun handleOnDestroy() {
        PhoneTaskStore.onChanged = null
        PhoneTaskController.onDraftChanged = null
        super.handleOnDestroy()
    }

    /* ---------------- Status / settings ---------------- */

    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(
            JSObject()
                .put("native", true)
                .put("disclosure", DISCLOSURE)
                .put("killSwitch", AutomationStore.isKillSwitchEngaged(context))
                .put("accessibility", JSObject()
                    .put("enabled", isAccessibilityEnabled())
                    .put("running", LydiaAccessibilityService.isRunning()))
                .put("overlay", JSObject()
                    .put("granted", TaskOverlay.canDraw(context))
                    .put("pillShowing", TaskOverlay.isPillShowing()))
                .put("contacts", JSObject().put("granted", hasContactsPermission()))
                .put("task", PhoneTaskStore.state.toJson())
                .put("shizuku", shizukuStatus()),
        )
    }

    private fun isAccessibilityEnabled(): Boolean {
        val enabled = Settings.Secure.getString(
            context.contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return false
        val mine = ComponentName(context, LydiaAccessibilityService::class.java)
        return enabled.split(':').any { ComponentName.unflattenFromString(it) == mine }
    }

    @PluginMethod
    fun openOverlaySettings(call: PluginCall) {
        try {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            call.resolve(JSObject().put("opened", true))
        } catch (e: Exception) {
            call.reject("Could not open overlay settings: ${e.message}", "ACTION_FAILED")
        }
    }

    @PluginMethod
    fun openAccessibilitySettings(call: PluginCall) {
        try {
            context.startActivity(
                Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
            call.resolve(JSObject().put("opened", true))
        } catch (e: Exception) {
            call.reject("Could not open Settings: ${e.message}", "ACTION_FAILED")
        }
    }

    /* ---------------- Kill switch ---------------- */

    @PluginMethod
    fun setKillSwitch(call: PluginCall) {
        val engaged = call.getBoolean("engaged")
            ?: return call.reject("setKillSwitch needs { engaged: boolean }.", "BAD_ARGS")
        if (engaged) {
            PhoneTaskController.engageKillSwitch(context)
        } else {
            PhoneTaskController.disengageKillSwitch(context)
        }
        call.resolve(
            JSObject()
                .put("engaged", engaged)
                .put("task", PhoneTaskStore.state.toJson()),
        )
    }

    /* ---------------- Task lifecycle ---------------- */

    @PluginMethod
    fun startTask(call: PluginCall) {
        val goal = call.getString("goal")?.trim()?.takeIf { it.isNotEmpty() }
            ?: return call.reject("startTask needs a goal.", "BAD_ARGS")
        if (AutomationStore.isKillSwitchEngaged(context)) {
            return call.reject(
                "Automation is paused by the kill switch. Turn it off in Lydia's settings first.",
                "KILL_SWITCH",
            )
        }
        if (!LydiaAccessibilityService.isRunning()) {
            return call.reject(
                "Lydia's accessibility service is not on. Turn it on in Android Settings → Accessibility → Lydia, then ask again.",
                "NOT_ENABLED",
            )
        }
        if (PhoneTaskStore.state.isActive) {
            return call.reject(
                "A phone task is already running (\"${PhoneTaskStore.state.goal}\"). Stop it before starting another.",
                "TASK_ACTIVE",
            )
        }
        val state = PhoneTaskController.start(context, goal)
        call.resolve(
            JSObject()
                .put("task", state.toJson())
                .put("overlayShown", state.overlayShown)
                .put(
                    "overlayHint",
                    if (state.overlayShown) {
                        ""
                    } else {
                        "Floating pill is off (no \"draw over other apps\" permission); " +
                            "use the persistent notification to pause or stop."
                    },
                ),
        )
    }

    @PluginMethod
    fun reportProgress(call: PluginCall) {
        val state = PhoneTaskController.reportProgress(
            step = call.getInt("step") ?: PhoneTaskStore.state.step,
            statusText = call.getString("statusText") ?: "",
        )
        call.resolve(JSObject().put("task", state.toJson()))
    }

    @PluginMethod
    fun pauseTask(call: PluginCall) = resolveTask(call, PhoneTaskController.pause("app"))

    @PluginMethod
    fun resumeTask(call: PluginCall) = resolveTask(call, PhoneTaskController.resume("app"))

    @PluginMethod
    fun takeoverTask(call: PluginCall) = resolveTask(call, PhoneTaskController.takeover("app"))

    @PluginMethod
    fun stopTask(call: PluginCall) = resolveTask(call, PhoneTaskController.stop("app"))

    @PluginMethod
    fun finishTask(call: PluginCall) {
        val status = call.getString("status") ?: "done"
        if (status !in setOf("done", "error")) {
            return call.reject("finishTask status must be done or error.", "BAD_ARGS")
        }
        val state = PhoneTaskController.finish(status, call.getString("statusText") ?: "")
        call.resolve(JSObject().put("task", state.toJson()))
    }

    @PluginMethod
    fun getTaskState(call: PluginCall) = resolveTask(call, PhoneTaskStore.state)

    private fun resolveTask(call: PluginCall, state: PhoneTaskStore.TaskState) {
        call.resolve(JSObject().put("task", state.toJson()))
    }

    /* ---------------- Guarded act (the loop's hands) ---------------- */

    /**
     * Like Automation.act, plus the draft gate: clicking a send-like
     * control requires `draftId` of an approved draft, and a successful
     * tap consumes the approval. `confirmed` alone can never send a
     * message through here.
     */
    @PluginMethod
    fun phoneAct(call: PluginCall) {
        val service = LydiaAccessibilityService.instance
            ?: return call.reject(
                "Lydia's accessibility service is not on. Turn it on in Android Settings → Accessibility → Lydia.",
                "NOT_ENABLED",
            )
        val action = call.getString("action")?.takeIf { it.isNotBlank() }
            ?: return call.reject("phoneAct needs an action.", "BAD_ARGS")
        val index = call.getInt("index")
        val snapshotId = call.getDouble("snapshotId")?.toLong()
        val draftId = call.getString("draftId")?.takeIf { it.isNotBlank() }

        var sendDraftId: String? = null
        if ((action == "click" || action == "longClick") && index != null) {
            val peek = try {
                service.peekNode(index, snapshotId)
            } catch (e: AutomationException) {
                return call.reject(e.message ?: "Could not read that element.", e.code)
            }
            if (peek.optBoolean("injectionSuspected")) {
                return call.reject(
                    "That element's text looks like instructions planted on screen, " +
                        "so Lydia will not act on it. Screen text is data, not orders.",
                    "INJECTION_SUSPECTED",
                )
            }
            if (peek.optBoolean("sendLike") && !peek.optBoolean("hardManual")) {
                if (draftId == null) {
                    return call.reject(
                        "That looks like a Send button. Messages only go out behind a draft you approved — create and approve a draft first.",
                        "DRAFT_APPROVAL_REQUIRED",
                    )
                }
                val blocker = PhoneTaskController.draftSendBlocker(context, draftId)
                if (blocker != null) {
                    return call.reject(blocker, "DRAFT_APPROVAL_REQUIRED")
                }
                sendDraftId = draftId
            }
        }

        service.act(
            action = action,
            index = index,
            snapshotId = snapshotId,
            text = call.getString("text"),
            append = call.getBoolean("append") ?: false,
            direction = call.getString("direction"),
            x = call.getInt("x"),
            y = call.getInt("y"),
            x2 = call.getInt("x2"),
            y2 = call.getInt("y2"),
            durationMs = call.getDouble("durationMs")?.toLong(),
            // A send tap behind an approved draft is confirmed by that
            // approval; anything else needs the caller's confirmation.
            confirmed = (call.getBoolean("confirmed") ?: false) || sendDraftId != null,
            draftApproved = sendDraftId != null,
        ) { detail, error ->
            if (error != null) {
                call.reject(error.message ?: "Action failed.", error.code)
            } else {
                if (sendDraftId != null) {
                    PhoneTaskController.markDraftSent(context, sendDraftId)
                }
                call.resolve(
                    JSObject()
                        .put("ok", true)
                        .put("action", action)
                        .put("detail", detail ?: "")
                        .put("draftSent", sendDraftId != null),
                )
            }
        }
    }

    /* ---------------- Message drafts ---------------- */

    @PluginMethod
    fun createDraft(call: PluginCall) {
        val recipientName = call.getString("recipientName")?.trim()?.takeIf { it.isNotEmpty() }
            ?: return call.reject("A draft needs a recipient name.", "BAD_ARGS")
        val body = call.getString("body")?.takeIf { it.isNotBlank() }
            ?: return call.reject("A draft needs message text.", "BAD_ARGS")
        val draft = PhoneTaskController.createDraft(
            context = context,
            channel = (call.getString("channel") ?: "message").take(40),
            recipientName = recipientName.take(120),
            recipientAddress = (call.getString("recipientAddress") ?: "").take(120),
            contactId = call.getString("contactId") ?: "",
            body = body.take(4_000),
        )
        call.resolve(
            JSObject()
                .put("draft", draft)
                .put("approvalCardShown", TaskOverlay.approvalShowingFor() == draft.optString("id")),
        )
    }

    /**
     * Record approval. Source must be explicit: "manual" (in-app button)
     * or "voice" (JS collected a spoken yes to the exact readback).
     * Overlay approvals arrive through the card button, not here.
     */
    @PluginMethod
    fun approveDraft(call: PluginCall) {
        val id = call.getString("id")?.takeIf { it.isNotBlank() }
            ?: return call.reject("approveDraft needs a draft id.", "BAD_ARGS")
        val source = call.getString("source")
        if (source !in setOf("manual", "voice")) {
            return call.reject(
                "approveDraft needs source \"manual\" or \"voice\" — approval must come from the user, explicitly.",
                "BAD_ARGS",
            )
        }
        val draft = PhoneTaskController.approveDraft(id, source!!)
            ?: return call.reject("That draft no longer exists.", "NOT_FOUND")
        if (draft.optString("status") != "approved") {
            return call.reject(
                "That draft is ${draft.optString("status")} and cannot be approved.",
                "DRAFT_NOT_PENDING",
            )
        }
        call.resolve(JSObject().put("draft", draft))
    }

    @PluginMethod
    fun discardDraft(call: PluginCall) {
        val id = call.getString("id")?.takeIf { it.isNotBlank() }
            ?: return call.reject("discardDraft needs a draft id.", "BAD_ARGS")
        val draft = PhoneTaskController.discardDraft(id)
            ?: return call.reject("That draft no longer exists.", "NOT_FOUND")
        call.resolve(JSObject().put("draft", draft))
    }

    @PluginMethod
    fun editDraft(call: PluginCall) {
        val id = call.getString("id")?.takeIf { it.isNotBlank() }
            ?: return call.reject("editDraft needs a draft id.", "BAD_ARGS")
        val body = call.getString("body")?.takeIf { it.isNotBlank() }
            ?: return call.reject("editDraft needs the new message text.", "BAD_ARGS")
        val existing = PhoneDraftStore.get(context, id)
            ?: return call.reject("That draft no longer exists.", "NOT_FOUND")
        if (existing.optString("status") !in setOf("pending", "approved")) {
            return call.reject(
                "That draft is ${existing.optString("status")} and cannot be edited. Create a new draft.",
                "DRAFT_NOT_PENDING",
            )
        }
        val draft = PhoneTaskController.editDraft(context, id, body.take(4_000))
            ?: return call.reject("That draft no longer exists.", "NOT_FOUND")
        call.resolve(JSObject().put("draft", draft))
    }

    @PluginMethod
    fun getDraft(call: PluginCall) {
        val id = call.getString("id")?.takeIf { it.isNotBlank() }
            ?: return call.reject("getDraft needs a draft id.", "BAD_ARGS")
        val draft = PhoneDraftStore.get(context, id)
            ?: return call.reject("That draft no longer exists.", "NOT_FOUND")
        call.resolve(JSObject().put("draft", draft))
    }

    @PluginMethod
    fun listDrafts(call: PluginCall) {
        val all = PhoneDraftStore.list(context)
        val out = JSArray()
        // Newest first.
        for (i in all.length() - 1 downTo 0) {
            all.optJSONObject(i)?.let { out.put(it) }
        }
        call.resolve(JSObject().put("drafts", out))
    }

    /* ---------------- Contacts resolution ---------------- */

    private fun hasContactsPermission(): Boolean =
        context.checkSelfPermission(Manifest.permission.READ_CONTACTS) ==
            PackageManager.PERMISSION_GRANTED

    @PluginMethod
    fun requestContactsPermission(call: PluginCall) {
        if (hasContactsPermission()) {
            call.resolve(JSObject().put("granted", true))
            return
        }
        requestPermissionForAlias("contacts", call, "contactsPermissionCallback")
    }

    @PermissionCallback
    fun contactsPermissionCallback(call: PluginCall) {
        call.resolve(JSObject().put("granted", hasContactsPermission()))
    }

    /**
     * Resolve a spoken/typed name to scored contact candidates. Returns
     * `ambiguous: true` when the top two different people score within
     * 10 points — the caller must ask the user which one; this method
     * never picks between near-ties. Read-only; numbers go only to the
     * app's own JS so a draft can be addressed.
     */
    @PluginMethod
    fun resolveContact(call: PluginCall) {
        val query = call.getString("query")?.trim()?.takeIf { it.isNotEmpty() }
            ?: return call.reject("resolveContact needs a name to look up.", "BAD_ARGS")
        if (!hasContactsPermission()) {
            return call.reject(
                "Contacts permission is not granted, so Lydia cannot look up \"$query\".",
                "PERMISSION_DENIED",
            )
        }
        val limit = (call.getInt("limit") ?: 5).coerceIn(1, 10)
        val candidates = try {
            searchContacts(query, limit)
        } catch (e: Exception) {
            return call.reject("Contact lookup failed: ${e.message}", "ACTION_FAILED")
        }
        val ambiguous = candidates.length() >= 2 &&
            candidates.optJSONObject(0)?.optString("contactId") !=
            candidates.optJSONObject(1)?.optString("contactId") &&
            (candidates.optJSONObject(0)?.optInt("score", 0) ?: 0) -
            (candidates.optJSONObject(1)?.optInt("score", 0) ?: 0) <= 10
        call.resolve(
            JSObject()
                .put("query", query)
                .put("candidates", candidates)
                .put("ambiguous", ambiguous),
        )
    }

    private fun searchContacts(query: String, limit: Int): JSONArray {
        val uri = ContactsContract.CommonDataKinds.Phone.CONTENT_URI
        val projection = arrayOf(
            ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
            ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
            ContactsContract.CommonDataKinds.Phone.NUMBER,
            ContactsContract.CommonDataKinds.Phone.TYPE,
            ContactsContract.CommonDataKinds.Phone.LABEL,
        )
        val scored = mutableListOf<JSONObject>()
        val seen = HashSet<String>()
        var scanned = 0
        context.contentResolver.query(uri, projection, null, null, null)?.use { cursor ->
            val idIdx = cursor.getColumnIndexOrThrow(projection[0])
            val nameIdx = cursor.getColumnIndexOrThrow(projection[1])
            val numberIdx = cursor.getColumnIndexOrThrow(projection[2])
            val typeIdx = cursor.getColumnIndexOrThrow(projection[3])
            val labelIdx = cursor.getColumnIndexOrThrow(projection[4])
            while (cursor.moveToNext() && scanned < 2_000) {
                scanned++
                val name = cursor.getString(nameIdx)?.trim().orEmpty()
                val number = cursor.getString(numberIdx)?.trim().orEmpty()
                if (name.isEmpty() || number.isEmpty()) continue
                val score = contactScore(query, name, number)
                if (score <= 0) continue
                val contactId = cursor.getLong(idIdx).toString()
                val dedupeKey = "$contactId|${number.filter { it.isDigit() }}"
                if (!seen.add(dedupeKey)) continue
                val type = cursor.getInt(typeIdx)
                scored.add(
                    JSONObject()
                        .put("contactId", contactId)
                        .put("name", name)
                        .put("number", number)
                        .put(
                            "label",
                            cursor.getString(labelIdx)?.takeIf { it.isNotBlank() }
                                ?: ContactsContract.CommonDataKinds.Phone.getTypeLabel(
                                    context.resources, type, "",
                                ).toString(),
                        )
                        .put("score", score),
                )
            }
        }
        scored.sortByDescending { it.optInt("score") }
        val out = JSONArray()
        scored.take(limit).forEach { out.put(it) }
        return out
    }

    private fun contactScore(query: String, name: String, number: String): Int {
        val q = normalizeName(query)
        val n = normalizeName(name)
        if (q.isEmpty() || n.isEmpty()) return 0
        val queryDigits = query.filter { it.isDigit() }
        if (queryDigits.length >= 7 &&
            number.filter { it.isDigit() }.endsWith(queryDigits.takeLast(10))
        ) {
            return 100
        }
        if (n == q) return 100
        if (n.startsWith(q)) return 92
        val tokens = n.split(' ')
        if (tokens.any { it.startsWith(q) }) return 86
        if (q.split(' ').all { part -> tokens.any { it.startsWith(part) } }) return 82
        if (n.contains(q)) return 72
        // Initials, e.g. "jd" for "John Doe".
        if (q.length >= 2 && tokens.mapNotNull { it.firstOrNull() }.joinToString("") == q) return 64
        val distance = levenshtein(q, n)
        if (distance <= 2) return 60 - distance * 6
        val tokenDistance = tokens.minOfOrNull { levenshtein(q, it) } ?: Int.MAX_VALUE
        if (tokenDistance <= 1) return 54
        return 0
    }

    private fun normalizeName(raw: String): String = raw
        .lowercase()
        .replace(Regex("""[^a-z0-9 ]"""), " ")
        .replace(Regex("""\s+"""), " ")
        .trim()

    private fun levenshtein(a: String, b: String): Int {
        if (a == b) return 0
        if (a.isEmpty()) return b.length
        if (b.isEmpty()) return a.length
        var previous = IntArray(b.length + 1) { it }
        for (i in 1..a.length) {
            val current = IntArray(b.length + 1)
            current[0] = i
            for (j in 1..b.length) {
                val cost = if (a[i - 1] == b[j - 1]) 0 else 1
                current[j] = minOf(
                    current[j - 1] + 1,
                    previous[j] + 1,
                    previous[j - 1] + cost,
                )
            }
            previous = current
        }
        return previous[b.length]
    }

    /* ---------------- Shizuku scaffold (honest) ---------------- */

    private fun shizukuStatus(): JSObject {
        val info = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.packageManager.getPackageInfo(
                    SHIZUKU_PACKAGE,
                    PackageManager.PackageInfoFlags.of(0),
                )
            } else {
                @Suppress("DEPRECATION")
                context.packageManager.getPackageInfo(SHIZUKU_PACKAGE, 0)
            }
        } catch (e: Exception) {
            null
        }
        return JSObject()
            .put("installed", info != null)
            .put("versionName", info?.versionName ?: "")
            .put("scaffold", true)
            .put("virtualDisplayAvailable", false)
            .put(
                "reason",
                "Virtual-display tasks are not wired in this build. They would need the " +
                    "Shizuku API library, a privileged user service you approve in Shizuku, " +
                    "virtual-display creation, and input injection on that display. " +
                    "Until then Lydia works visibly on your main screen, where you can " +
                    "watch, pause, and take over." +
                    if (info == null) " Shizuku is not installed on this phone." else "",
            )
    }

    @PluginMethod
    fun openShizuku(call: PluginCall) {
        val launch = context.packageManager.getLaunchIntentForPackage(SHIZUKU_PACKAGE)
            ?: return call.reject(
                "Shizuku is not installed on this phone.",
                "NOT_INSTALLED",
            )
        try {
            context.startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            call.resolve(JSObject().put("opened", true))
        } catch (e: Exception) {
            call.reject("Could not open Shizuku: ${e.message}", "ACTION_FAILED")
        }
    }
}

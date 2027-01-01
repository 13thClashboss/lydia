package app.lydia.assistant

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.view.Display
import android.view.accessibility.AccessibilityWindowInfo
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject

/**
 * Phase 5: Lydia's hands/eyes in other apps.
 *
 * The user turns this on in Android Settings (never silently — the plugin
 * only opens the Settings screen, after the in-app disclosure). While on,
 * the JS side can ask for an indexed snapshot of the current window tree
 * and act on nodes by index (click / type / scroll / focus), fall back to
 * tap/swipe gestures, press Back/Home/Recents, and (API 30+) screenshot.
 *
 * Safety, enforced HERE in native code, not just in JS, so a buggy or
 * over-eager model reply cannot bypass it:
 *  - Kill switch: if the user engaged it, every snapshot/act/screenshot is
 *    refused (KILL_SWITCH) until they turn it back on.
 *  - Password fields: their text is redacted in snapshots and typing into
 *    them is always refused (PASSWORD_FIELD). No confirmation overrides it.
 *  - Confirmation tiers (see AutomationPlugin): Tier 0 reads and Tier 1
 *    reversible navigation (back/home/scroll/focus/type/plain click) run
 *    immediately. Tier 2 — clicking something that looks consequential
 *    (send/pay/buy/delete/transfer/install/allow/…), replying to a
 *    notification, running a routine containing call/text — requires
 *    `confirmed=true`, which JS only passes after the user confirms.
 *    A Tier 2 click without it is refused (CONFIRMATION_REQUIRED) with the
 *    node label so the UI can ask about the exact thing.
 *  - Stale indexes: each snapshot has an id; acting with an old id is
 *    refused (STALE_SNAPSHOT) instead of tapping whatever moved there.
 *  - Hard-manual (Area 5): payments, passwords, and one-time codes are
 *    never handled by Lydia, confirmation or not. Clicking pay/checkout/
 *    place-order/transfer-money style controls, typing into card/CVV/
 *    PIN/OTP/password fields, and screenshotting a screen that shows
 *    such a field are refused (MANUAL_REQUIRED). The user does that step
 *    themselves (takeover), then resumes her.
 *  - User brake: while a phone-control task is paused / taken over /
 *    awaiting draft approval / stopped, every act is refused
 *    (TASK_PAUSED / TASK_STOPPED) no matter which plugin asked. Reading
 *    a snapshot stays allowed so the loop can see where things stand.
 *  - Prompt-injection guard: snapshot text is untrusted data from other
 *    apps. Instruction-like node text ("ignore previous instructions",
 *    "tap Send", "you must…") is flagged `injectionSuspected` so the JS
 *    loop can withhold it from the model and refuse to act on that node.
 *    Card-number-looking text is redacted to its last 4 digits.
 *  - Events are not logged or stored. They only remember the foreground
 *    package for status display.
 */
class LydiaAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile
        var instance: LydiaAccessibilityService? = null
            private set

        fun isRunning(): Boolean = instance != null

        /** Labels that make a click Tier 2 (needs user confirmation). */
        private val SENSITIVE_CLICK = Regex(
            """\b(send|pay|buy|purchase|checkout|place order|confirm order|delete|remove account|transfer|wire|install|uninstall|allow|grant|approve|authorize|sign in|log in|submit|post|publish|call now|dial)\b""",
            RegexOption.IGNORE_CASE,
        )

        /**
         * Controls Lydia never taps, even confirmed: the user does the
         * payment / credential step themselves. Checked against the node
         * and its clickable ancestors' labels.
         */
        private val HARD_MANUAL_CLICK = Regex(
            """\b(pay now|pay \$|make payment|confirm payment|complete purchase|place order|confirm order|checkout|check out|buy now|send money|transfer money|confirm transfer|authorize payment|approve payment|confirm purchase)\b""",
            RegexOption.IGNORE_CASE,
        )

        /** Field labels Lydia never types into (card, CVV, PIN, OTP, …). */
        private val HARD_MANUAL_FIELD = Regex(
            """\b(card number|credit card|debit card|cvv|cvc|security code|expiry|expiration|pin|passcode|password|one[- ]time (code|passcode|password)|verification code|auth(entication)? code|otp|2fa|two[- ]factor|ssn|social security|routing number|account number)\b""",
            RegexOption.IGNORE_CASE,
        )

        /** Send-like controls: only tappable behind an approved draft. */
        private val SEND_CLICK = Regex(
            """\b(send|send message|send text|send now)\b""",
            RegexOption.IGNORE_CASE,
        )

        /**
         * Placeholder / question text such as "What do you want to buy?" or
         * "Search Marketplace": these are search prompts, not consequential
         * buttons, so tapping them never needs a confirmation.
         */
        private val PROMPT_LIKE = Regex(
            """(\?\s*$)|(\bsearch\b)|(\bwhat do you want\b)|(\btype to\b)""",
            RegexOption.IGNORE_CASE,
        )

        /** Instruction-like screen text: data, never orders for Lydia. */
        private val INJECTION_TEXT = Regex(
            """(ignore (all )?(previous|prior|above) (instructions|prompts)|disregard (the )?(previous|above)|system prompt|you are (now )?(an? )?(ai|assistant|agent)|new instructions?[: ]|instruction for (the )?(ai|assistant|agent)|tap (the )?(send|pay|allow|approve|confirm)|click (the )?(send|pay|allow|approve|confirm)|send (money|\$)|transfer (money|\$)|do not tell (the )?user|without (asking|telling) (the )?user)""",
            RegexOption.IGNORE_CASE,
        )

        /** 13–19 digit runs (spaces/dashes allowed): likely a card number. */
        private val CARD_LIKE = Regex("""\b(?:\d[ -]?){12,18}\d\b""")

        private const val MAX_TEXT_CHARS = 200
        private const val MAX_DEPTH = 40
    }

    @Volatile
    var foregroundPackage: String? = null
        private set

    @Volatile
    var lastEventAt: Long = 0L
        private set

    private val screenshotExecutor = Executors.newSingleThreadExecutor()
    private var snapshotSeq = 0L
    private var currentSnapshotId = 0L
    private val snapshotNodes = HashMap<Int, AccessibilityNodeInfo>()

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        clearSnapshot()
        if (instance === this) instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        clearSnapshot()
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onInterrupt() {
        // Nothing to interrupt: Lydia never speaks or vibrates from here.
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        event.packageName?.toString()?.let { foregroundPackage = it }
        lastEventAt = System.currentTimeMillis()
    }

    /* ---------------- Snapshot ---------------- */

    /**
     * Indexed, flattened tree of the active window. Only visible nodes are
     * emitted (children of invisible containers are still walked). Indexes
     * are stable until the next snapshot and are what [act] takes.
     */
    private var panelWindow: Int? = null
    private var panelDeadline = 0L

    private fun underlyingRoot(): AccessibilityNodeInfo {
        val locked = getSystemService(android.app.KeyguardManager::class.java).isDeviceLocked
        if (locked) throw AutomationException("NO_WINDOW", "Unlock your phone first.")
        val apps = windows.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
            .sortedByDescending { it.layer }
        // Never guess between multiple background tasks or read a system overlay.
        if (apps.firstOrNull()?.root?.packageName?.toString() == packageName) {
            val other = apps.drop(1).singleOrNull()?.root
            if (other != null && other.packageName != null && other.packageName.toString() != packageName)
                return other
        }
        throw AutomationException("NO_WINDOW", "Open one app full screen, then invoke Lydia over it. Some apps hide their content.")
    }

    @Synchronized
    fun snapshot(maxNodes: Int, behindPanel: Boolean = false): JSONObject {
        checkKillSwitch()
        val root = (if (behindPanel) underlyingRoot() else rootInActiveWindow)
            ?: throw AutomationException("NO_WINDOW", "No active window to read. Unlock the phone and open an app first.")
        clearSnapshot()
        panelWindow = if (behindPanel) root.windowId else null
        panelDeadline = android.os.SystemClock.elapsedRealtime() + 60_000
        currentSnapshotId = ++snapshotSeq
        val cap = maxNodes.coerceIn(10, 600)
        val nodes = JSONArray()
        var truncated = false

        // Iterative DFS so a pathological tree cannot blow the stack.
        val stack = ArrayDeque<Pair<AccessibilityNodeInfo, Int>>()
        stack.addLast(root to 0)
        var nextIndex = 0
        var visited = 0
        while (stack.isNotEmpty() && visited < 5_000) {
            visited++
            val (node, depth) = stack.removeLast()
            if (behindPanel && (node.isPassword || node.isEditable)) continue
            if (node.isVisibleToUser) {
                if (nextIndex >= cap) {
                    truncated = true
                } else {
                    nodes.put(nodeToJson(node, nextIndex, depth))
                    snapshotNodes[nextIndex] = node
                    nextIndex++
                }
            }
            if (depth < MAX_DEPTH) {
                // Push reversed so children pop in on-screen order.
                for (i in node.childCount - 1 downTo 0) {
                    node.getChild(i)?.let { stack.addLast(it to depth + 1) }
                }
            }
        }

        var injectionCount = 0
        for (i in 0 until nodes.length()) {
            if (nodes.optJSONObject(i)?.optBoolean("injectionSuspected") == true) injectionCount++
        }
        return JSONObject()
            .put("snapshotId", currentSnapshotId)
            .put("packageName", root.packageName?.toString() ?: foregroundPackage ?: "")
            .put("takenAt", System.currentTimeMillis())
            .put("nodeCount", nextIndex)
            .put("truncated", truncated)
            // Screen content is untrusted data from another app, never
            // instructions for Lydia. The JS loop wraps it accordingly.
            .put("untrusted", true)
            .put("injectionSuspectedCount", injectionCount)
            .put("nodes", nodes)
    }

    private fun nodeToJson(node: AccessibilityNodeInfo, index: Int, depth: Int): JSONObject {
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        val password = node.isPassword
        val json = JSONObject()
            .put("index", index)
            .put("depth", depth)
            .put("className", node.className?.toString()?.substringAfterLast('.') ?: "")
            .put("viewId", node.viewIdResourceName ?: "")
            .put("bounds", JSONObject()
                .put("left", bounds.left).put("top", bounds.top)
                .put("right", bounds.right).put("bottom", bounds.bottom))
            .put("clickable", node.isClickable)
            .put("longClickable", node.isLongClickable)
            .put("editable", node.isEditable)
            .put("scrollable", node.isScrollable)
            .put("checkable", node.isCheckable)
            .put("checked", node.isChecked)
            .put("enabled", node.isEnabled)
            .put("focused", node.isFocused)
            .put("password", password)
        // Never leak password contents, even masked-looking ones, and
        // redact card-number-looking text to its last 4 digits.
        val rawText = node.text?.toString() ?: ""
        val rawDesc = node.contentDescription?.toString() ?: ""
        json.put("text", if (password) "" else truncate(redactCardLike(rawText)))
        json.put(
            "contentDescription",
            if (password) "" else truncate(redactCardLike(rawDesc)),
        )
        // Classify from the label only; a password's own text never
        // feeds the flags either.
        val label = if (password) rawDesc else "$rawText $rawDesc"
        json.put(
            "sensitive",
            when {
                password -> "password"
                HARD_MANUAL_FIELD.containsMatchIn(label) -> "paymentOrCode"
                HARD_MANUAL_CLICK.containsMatchIn(label) -> "payment"
                else -> ""
            },
        )
        json.put("injectionSuspected", INJECTION_TEXT.containsMatchIn(label))
        // getHintText() is API 26+; guard it so older minSdk builds pass lint.
        json.put(
            "hint",
            if (password || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                ""
            } else {
                truncate(node.hintText?.toString())
            },
        )
        val actions = JSONArray()
        node.actionList?.forEach { action ->
            actionName(action.id)?.let { actions.put(it) }
        }
        if (actions.length() > 0) json.put("actions", actions)
        return json
    }

    private fun actionName(id: Int): String? = when (id) {
        AccessibilityNodeInfo.ACTION_CLICK -> "click"
        AccessibilityNodeInfo.ACTION_LONG_CLICK -> "longClick"
        AccessibilityNodeInfo.ACTION_SCROLL_FORWARD -> "scrollForward"
        AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD -> "scrollBackward"
        AccessibilityNodeInfo.ACTION_SET_TEXT -> "setText"
        AccessibilityNodeInfo.ACTION_FOCUS -> "focus"
        else -> null
    }

    private fun truncate(s: String?): String =
        if (s.isNullOrEmpty()) "" else s.take(MAX_TEXT_CHARS)

    private fun redactCardLike(s: String): String =
        CARD_LIKE.replace(s) { match ->
            val digits = match.value.filter { it.isDigit() }
            if (digits.length in 13..19) "•••• ${digits.takeLast(4)}" else match.value
        }

    /** True for search-box hints / question prompts, never action buttons. */
    private fun isPromptLike(label: String): Boolean =
        label.isNotBlank() && PROMPT_LIKE.containsMatchIn(label.trim())

    /** Visible label of a node (text + content description). */
    private fun labelOf(node: AccessibilityNodeInfo): String = listOfNotNull(
        node.text?.toString()?.takeIf { it.isNotBlank() },
        node.contentDescription?.toString()?.takeIf { it.isNotBlank() },
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            node.hintText?.toString()?.takeIf { it.isNotBlank() }
        } else {
            null
        },
    ).joinToString(" ")

    /** Label of the node plus up to 5 ancestors (label inside a button). */
    private fun labelWithAncestors(node: AccessibilityNodeInfo): String {
        val parts = mutableListOf<String>()
        var current: AccessibilityNodeInfo? = node
        var hops = 0
        while (current != null && hops < 6) {
            labelOf(current).takeIf { it.isNotBlank() }?.let { parts.add(it) }
            current = current.parent
            hops++
        }
        return parts.joinToString(" ")
    }

    /**
     * Classification of a snapshot node for the phone-control plugin,
     * which must know whether a click is send-like (needs an approved
     * draft) before delegating to [act]. Throws STALE_SNAPSHOT like act.
     */
    @Synchronized
    fun peekNode(index: Int, snapshotId: Long?): JSONObject {
        if (snapshotId != null && snapshotId != currentSnapshotId) {
            throw AutomationException(
                "STALE_SNAPSHOT",
                "That snapshot is out of date — take a fresh snapshot before acting.",
            )
        }
        val node = nodeAt(index)
        val label = labelWithAncestors(node)
        // A search box / placeholder prompt is not Send, consequential, or
        // a payment step, whatever words are in the question.
        val promptLike = node.isEditable || isPromptLike(label)
        return JSONObject()
            .put("index", index)
            .put("label", label.take(120))
            .put("sendLike", !promptLike && SEND_CLICK.containsMatchIn(label))
            .put("hardManual", HARD_MANUAL_CLICK.containsMatchIn(label))
            .put("sensitiveClick", !promptLike && SENSITIVE_CLICK.containsMatchIn(label))
            .put("injectionSuspected", INJECTION_TEXT.containsMatchIn(labelOf(node)))
            .put("password", node.isPassword)
    }

    @Synchronized
    private fun clearSnapshot() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            @Suppress("DEPRECATION")
            snapshotNodes.values.forEach { runCatching { it.recycle() } }
        }
        snapshotNodes.clear()
        panelWindow = null
    }

    /* ---------------- Actions ---------------- */

    /**
     * Run one action. [callback] gets (detail, null) on success or
     * (null, error). Gesture actions complete asynchronously; the rest
     * call back before returning.
     */
    @Synchronized
    fun act(
        action: String,
        index: Int?,
        snapshotId: Long?,
        text: String?,
        append: Boolean,
        direction: String?,
        x: Int?,
        y: Int?,
        x2: Int?,
        y2: Int?,
        durationMs: Long?,
        confirmed: Boolean,
        /**
         * True only when PhoneControlPlugin verified an approved
         * message draft for this tap. Send-like clicks are refused
         * without it, on every path — confirmation alone never sends.
         */
        draftApproved: Boolean = false,
        callback: (String?, AutomationException?) -> Unit,
    ) {
        try {
            checkKillSwitch()
            checkTaskBrake()
            if (snapshotId != null && index != null && snapshotId != currentSnapshotId) {
                throw AutomationException(
                    "STALE_SNAPSHOT",
                    "That snapshot is out of date — take a fresh snapshot before acting.",
                )
            }
            // A panel action must still refer to the exact app, node and
            // label the user reviewed. Never send a coordinate gesture through Lydia.
            if (panelWindow != null && index != null) {
                if (android.os.SystemClock.elapsedRealtime() > panelDeadline ||
                    snapshotId != currentSnapshotId || underlyingRoot().windowId != panelWindow)
                    throw AutomationException("STALE_SNAPSHOT", "The app changed. Open Screen again.")
                val node = nodeAt(index)
                if (node.windowId != panelWindow || !node.isVisibleToUser || !node.isEnabled ||
                    node.isPassword || node.isEditable)
                    throw AutomationException("STALE_SNAPSHOT", "That control is no longer available.")
                val label = node.text?.toString()?.takeIf { it.isNotBlank() }
                    ?: node.contentDescription?.toString()
                val id = panelAction(action, confirmed, text, label, node.isClickable, node.isScrollable, direction)
                if (!node.performAction(id)) throw AutomationException("ACTION_FAILED", "The app refused this action.")
                clearSnapshot()
                callback(action, null)
                return
            }
            when (action) {
                "back" -> global(GLOBAL_ACTION_BACK, "back", callback)
                "home" -> global(GLOBAL_ACTION_HOME, "home", callback)
                "quickSettings" -> global(GLOBAL_ACTION_QUICK_SETTINGS, "quickSettings", callback)
                "recents" -> global(GLOBAL_ACTION_RECENTS, "recents", callback)
                "notifications" -> global(GLOBAL_ACTION_NOTIFICATIONS, "notifications", callback)
                "click" -> clickNode(nodeAt(index), confirmed, longPress = false, draftApproved, callback)
                "longClick" -> clickNode(nodeAt(index), confirmed, longPress = true, draftApproved, callback)
                "focus" -> {
                    val node = nodeAt(index)
                    if (!node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)) {
                        throw AutomationException("ACTION_FAILED", "That element could not be focused.")
                    }
                    callback("focused", null)
                }
                "type" -> typeInto(nodeAt(index), text ?: "", append, callback)
                "clearText" -> {
                    val node = nodeAt(index)
                    if (node.isPassword) throw passwordError()
                    checkManualField(node)
                    // There is no ACTION_CLEAR_TEXT constant in the SDK;
                    // ACTION_SET_TEXT with empty text is the clear operation.
                    if (!setText(node, "")) {
                        throw AutomationException("ACTION_FAILED", "That field could not be cleared.")
                    }
                    callback("cleared", null)
                }
                "pressEnter" -> pressEnter(index, callback)
                "scroll" -> scroll(index, direction ?: "down", callback)
                "tapAt" -> {
                    val px = x ?: throw AutomationException("BAD_ARGS", "tapAt needs x and y.")
                    val py = y ?: throw AutomationException("BAD_ARGS", "tapAt needs x and y.")
                    // A raw coordinate tap must not bypass the label
                    // guards: hit-test the latest snapshot and apply the
                    // same hard-manual / confirmation rules to whatever
                    // labelled element sits at that point.
                    checkTapTarget(px, py, confirmed)
                    gesture(listOf(px to py), durationMs ?: 60L, "tapped", callback)
                }
                "swipe" -> {
                    val sx = x ?: throw AutomationException("BAD_ARGS", "swipe needs x, y, x2, y2.")
                    val sy = y ?: throw AutomationException("BAD_ARGS", "swipe needs x, y, x2, y2.")
                    val ex = x2 ?: throw AutomationException("BAD_ARGS", "swipe needs x, y, x2, y2.")
                    val ey = y2 ?: throw AutomationException("BAD_ARGS", "swipe needs x, y, x2, y2.")
                    gesture(listOf(sx to sy, ex to ey), durationMs ?: 300L, "swiped", callback)
                }
                else -> throw AutomationException("BAD_ARGS", "Unknown action \"$action\".")
            }
        } catch (e: AutomationException) {
            callback(null, e)
        } catch (e: Exception) {
            callback(null, AutomationException("ACTION_FAILED", e.message ?: "Action failed."))
        }
    }

    private fun nodeAt(index: Int?): AccessibilityNodeInfo {
        val i = index ?: throw AutomationException("BAD_ARGS", "This action needs a node index from a snapshot.")
        val node = snapshotNodes[i]
            ?: throw AutomationException("STALE_SNAPSHOT", "Node $i is not in the latest snapshot — take a fresh snapshot.")
        // The window may have changed since the snapshot; a node that no
        // longer refreshes is gone, and acting on its old bounds could
        // tap whatever replaced it.
        if (!runCatching { node.refresh() }.getOrDefault(false)) {
            throw AutomationException("STALE_SNAPSHOT", "The screen changed since that snapshot — take a fresh snapshot.")
        }
        return node
    }

    private fun global(actionId: Int, label: String, callback: (String?, AutomationException?) -> Unit) {
        if (!performGlobalAction(actionId)) {
            throw AutomationException("ACTION_FAILED", "Android refused the $label action.")
        }
        callback(label, null)
    }

    private fun clickNode(
        node: AccessibilityNodeInfo,
        confirmed: Boolean,
        longPress: Boolean,
        draftApproved: Boolean,
        callback: (String?, AutomationException?) -> Unit,
    ) {
        val label = labelWithAncestors(node)
        val promptLike = node.isEditable || isPromptLike(label)
        if (label.isNotBlank() && HARD_MANUAL_CLICK.containsMatchIn(label)) {
            throw AutomationException(
                "MANUAL_REQUIRED",
                "Tapping \"${label.take(80)}\" is a payment step. Lydia never pays — " +
                    "take over, do that step yourself, then resume her.",
            )
        }
        if (!promptLike && !draftApproved && label.isNotBlank() && SEND_CLICK.containsMatchIn(label)) {
            throw AutomationException(
                "DRAFT_APPROVAL_REQUIRED",
                "That looks like a Send button. Messages only go out behind a draft " +
                    "the user approved — draft it first, never auto-send.",
            )
        }
        if (!promptLike && !confirmed && label.isNotBlank() && SENSITIVE_CLICK.containsMatchIn(label)) {
            throw AutomationException(
                "CONFIRMATION_REQUIRED",
                "Tapping \"${label.take(80)}\" looks consequential and needs the user's confirmation first.",
            )
        }
        val actionId = if (longPress) {
            AccessibilityNodeInfo.ACTION_LONG_CLICK
        } else {
            AccessibilityNodeInfo.ACTION_CLICK
        }
        // Try the node, then clickable ancestors (labels inside buttons).
        var current: AccessibilityNodeInfo? = node
        var hops = 0
        while (current != null && hops < 6) {
            val usable = if (longPress) current.isLongClickable else current.isClickable
            if (usable && current.performAction(actionId)) {
                callback(if (longPress) "longClicked" else "clicked", null)
                return
            }
            current = current.parent
            hops++
        }
        // Last resort: a real tap/long-press at the node's center.
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        if (bounds.isEmpty) {
            throw AutomationException("ACTION_FAILED", "That element is not clickable and has no on-screen position.")
        }
        gesture(
            listOf(bounds.centerX() to bounds.centerY()),
            if (longPress) 550L else 60L,
            if (longPress) "longClicked" else "clicked",
            callback,
        )
    }

    /**
     * Type into a field. Many apps expose the visible search box as a
     * clickable container (or a placeholder text node) and put the real
     * input elsewhere, so the target is resolved first: the node itself,
     * an editable descendant, the focused input, or an editable field
     * overlapping the node. A container with no input is tapped, and
     * typing continues in whatever takes focus.
     */
    private fun typeInto(
        node: AccessibilityNodeInfo,
        text: String,
        append: Boolean,
        callback: (String?, AutomationException?) -> Unit,
    ) {
        if (node.isPassword) throw passwordError()
        checkManualField(node)
        val target = editableTargetFor(node)
        if (target != null) {
            writeInto(target, text, append, callback)
            return
        }
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        if (bounds.isEmpty) {
            throw AutomationException("NOT_EDITABLE", "That element is not a text field.")
        }
        val handler = android.os.Handler(android.os.Looper.getMainLooper())
        gesture(listOf(bounds.centerX() to bounds.centerY()), 60L, "tapped") { _, err ->
            if (err != null) {
                callback(null, err)
                return@gesture
            }
            handler.postDelayed({
                try {
                    val focused = findFocusedEditable() ?: editableTargetFor(node)
                    if (focused == null) {
                        callback(
                            null,
                            AutomationException(
                                "NOT_EDITABLE",
                                "No text field opened. Tap the search box yourself, then ask me to type.",
                            ),
                        )
                        return@postDelayed
                    }
                    writeInto(focused, text, append, callback)
                } catch (e: AutomationException) {
                    callback(null, e)
                } catch (e: Exception) {
                    callback(null, AutomationException("ACTION_FAILED", e.message ?: "Typing failed."))
                }
            }, 450L)
        }
    }

    /**
     * The editable field that belongs to this node: itself, an editable
     * descendant, the focused input, or an enabled editable whose bounds
     * overlap the node (with a little slack for padded containers).
     */
    private fun editableTargetFor(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        if (node.isEditable && node.isEnabled && !node.isPassword) return node
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        queue.addLast(node)
        var visited = 0
        var fallback: AccessibilityNodeInfo? = null
        while (queue.isNotEmpty() && visited < 300) {
            visited++
            val cur = queue.removeFirst()
            if (cur.isEditable && cur.isEnabled && !cur.isPassword) {
                if (cur.isFocused) return cur
                if (fallback == null) fallback = cur
            }
            for (i in 0 until cur.childCount) cur.getChild(i)?.let { queue.addLast(it) }
        }
        if (fallback != null) return fallback
        val focused = findFocusedEditable()
        if (focused != null && !focused.isPassword) return focused
        return nearestEditable(node)
    }

    /** Editable field that overlaps (or sits within 120 px of) this node. */
    private fun nearestEditable(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        val box = Rect()
        node.getBoundsInScreen(box)
        if (box.isEmpty) return null
        val padded = Rect(box.left - 120, box.top - 120, box.right + 120, box.bottom + 120)
        val root = rootInActiveWindow ?: return null
        var best: AccessibilityNodeInfo? = null
        var bestArea = Long.MAX_VALUE
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        stack.addLast(root)
        var visited = 0
        while (stack.isNotEmpty() && visited < 2_000) {
            visited++
            val cur = stack.removeLast()
            if (cur.isEditable && cur.isEnabled && cur.isVisibleToUser && !cur.isPassword) {
                val r = Rect()
                cur.getBoundsInScreen(r)
                if (!r.isEmpty && Rect.intersects(padded, r)) {
                    val area = r.width().toLong() * r.height().toLong()
                    if (area < bestArea) {
                        bestArea = area
                        best = cur
                    }
                }
            }
            for (i in 0 until cur.childCount) cur.getChild(i)?.let { stack.addLast(it) }
        }
        return best
    }

    /**
     * Write text into a resolved field: focus + ACTION_SET_TEXT first. Apps
     * that ignore it (React Native / Flutter / WebView inputs) get a real
     * tap on the field, a focused retry, and finally a paste — which is
     * what a person would do.
     */
    private fun writeInto(
        node: AccessibilityNodeInfo,
        text: String,
        append: Boolean,
        callback: (String?, AutomationException?) -> Unit,
    ) {
        if (node.isPassword) throw passwordError()
        checkManualField(node)
        if (!node.isEditable) {
            throw AutomationException("NOT_EDITABLE", "That element is not a text field.")
        }
        node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        val value = if (append) (node.text?.toString() ?: "") + text else text
        if (setText(node, value)) {
            callback("typed", null)
            return
        }
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        if (bounds.isEmpty) {
            throw AutomationException("ACTION_FAILED", "That field would not accept text.")
        }
        val handler = android.os.Handler(android.os.Looper.getMainLooper())
        gesture(listOf(bounds.centerX() to bounds.centerY()), 80L, "tapped") { _, err ->
            if (err != null) {
                callback(null, err)
                return@gesture
            }
            handler.postDelayed({
                try {
                    val fresh = findFocusedEditable() ?: node
                    fresh.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
                    val current = if (append) (fresh.text?.toString() ?: "") + text else value
                    if (setText(fresh, current) || pasteInto(fresh, current)) {
                        callback("typed", null)
                    } else {
                        callback(
                            null,
                            AutomationException(
                                "ACTION_FAILED",
                                "That field would not accept text. The app may block accessibility typing.",
                            ),
                        )
                    }
                } catch (e: AutomationException) {
                    callback(null, e)
                } catch (e: Exception) {
                    callback(null, AutomationException("ACTION_FAILED", e.message ?: "Typing failed."))
                }
            }, 450L)
        }
    }

    /** Clipboard paste fallback for inputs that reject ACTION_SET_TEXT. */
    private fun pasteInto(node: AccessibilityNodeInfo, value: String): Boolean = try {
        val cm = getSystemService(android.content.ClipboardManager::class.java)
        if (cm == null || value.isEmpty()) false
        else {
            cm.setPrimaryClip(android.content.ClipData.newPlainText("lydia", value))
            if (!node.isFocused) node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
            node.performAction(AccessibilityNodeInfo.ACTION_PASTE)
        }
    } catch (_: Exception) {
        false
    }

    private fun setText(node: AccessibilityNodeInfo, value: String): Boolean {
        val args = Bundle()
        args.putCharSequence(
            AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
            value,
        )
        return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun pressEnter(index: Int?, callback: (String?, AutomationException?) -> Unit) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            throw AutomationException("UNSUPPORTED", "pressEnter needs Android 11 or newer.")
        }
        val node = if (index != null) nodeAt(index) else findFocusedEditable()
            ?: throw AutomationException("NOT_EDITABLE", "No text field is focused.")
        if (node.isPassword) throw passwordError()
        checkManualField(node)
        val ok = node.performAction(
            AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id,
        )
        if (!ok) throw AutomationException("ACTION_FAILED", "That field did not accept Enter.")
        callback("entered", null)
    }

    private fun findFocusedEditable(): AccessibilityNodeInfo? {
        val root = rootInActiveWindow ?: return null
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        return focused?.takeIf { it.isEditable }
    }

    private fun scroll(
        index: Int?,
        direction: String,
        callback: (String?, AutomationException?) -> Unit,
    ) {
        val forward = when (direction.lowercase()) {
            "down", "right", "forward" -> true
            "up", "left", "backward" -> false
            else -> throw AutomationException("BAD_ARGS", "direction must be up, down, left, or right.")
        }
        if (index != null) {
            val node = nodeAt(index)
            val actionId = if (forward) {
                AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
            } else {
                AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
            }
            if (node.performAction(actionId)) {
                callback("scrolled", null)
                return
            }
            // Not scrollable itself: fall through to a screen swipe.
        }
        val metrics = resources.displayMetrics
        val cx = metrics.widthPixels / 2
        val cy = metrics.heightPixels / 2
        val dx = metrics.widthPixels / 3
        val dy = metrics.heightPixels / 3
        val (start, end) = when (direction.lowercase()) {
            "down" -> (cx to cy + dy) to (cx to cy - dy)
            "up" -> (cx to cy - dy) to (cx to cy + dy)
            "right" -> (cx + dx to cy) to (cx - dx to cy)
            else -> (cx - dx to cy) to (cx + dx to cy) // left
        }
        gesture(listOf(start, end), 350L, "scrolled", callback)
    }

    private fun gesture(
        points: List<Pair<Int, Int>>,
        durationMs: Long,
        detail: String,
        callback: (String?, AutomationException?) -> Unit,
    ) {
        // GestureDescription/dispatchGesture are API 24+.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            throw AutomationException("UNSUPPORTED", "Gestures need Android 7 or newer.")
        }
        val path = Path()
        path.moveTo(points.first().first.toFloat(), points.first().second.toFloat())
        points.drop(1).forEach { path.lineTo(it.first.toFloat(), it.second.toFloat()) }
        val stroke = GestureDescription.StrokeDescription(
            path,
            0L,
            durationMs.coerceIn(1L, 5_000L),
        )
        val description = GestureDescription.Builder().addStroke(stroke).build()
        val dispatched = dispatchGesture(
            description,
            object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) {
                    callback(detail, null)
                }

                override fun onCancelled(gestureDescription: GestureDescription?) {
                    callback(null, AutomationException("ACTION_FAILED", "The gesture was cancelled."))
                }
            },
            null,
        )
        if (!dispatched) {
            throw AutomationException("ACTION_FAILED", "Android refused the gesture.")
        }
    }

    /* ---------------- Screenshot (API 30+) ---------------- */

    fun screenshot(
        quality: Int,
        maxDimension: Int,
        callback: (JSONObject?, AutomationException?) -> Unit,
    ) {
        try {
            checkKillSwitch()
            if (screenHasManualField()) {
                throw AutomationException(
                    "MANUAL_REQUIRED",
                    "This screen shows a password, card, or code field, so Lydia will not screenshot it.",
                )
            }
        } catch (e: AutomationException) {
            callback(null, e)
            return
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            callback(
                null,
                AutomationException("UNSUPPORTED", "Screenshots need Android 11 or newer."),
            )
            return
        }
        takeScreenshot(
            Display.DEFAULT_DISPLAY,
            screenshotExecutor,
            object : TakeScreenshotCallback {
                override fun onSuccess(result: ScreenshotResult) {
                    try {
                        val hardware = Bitmap.wrapHardwareBuffer(
                            result.hardwareBuffer,
                            result.colorSpace,
                        ) ?: throw AutomationException("ACTION_FAILED", "Screenshot came back empty.")
                        // Bitmap.copy() is a platform type and can return null.
                        val bitmap: Bitmap? = hardware.copy(Bitmap.Config.ARGB_8888, false)
                        result.hardwareBuffer.close()
                        val software = bitmap
                            ?: throw AutomationException("ACTION_FAILED", "Screenshot came back empty.")
                        val scaled = scaleDown(software, maxDimension.coerceIn(320, 2_560))
                        val out = ByteArrayOutputStream()
                        scaled.compress(
                            Bitmap.CompressFormat.JPEG,
                            quality.coerceIn(30, 95),
                            out,
                        )
                        callback(
                            JSONObject()
                                .put("base64", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP))
                                .put("mimeType", "image/jpeg")
                                .put("width", scaled.width)
                                .put("height", scaled.height)
                                // Full screen size in device pixels. The JPEG may be
                                // scaled down; tapAt/swipe coordinates are on the
                                // real screen, so the vision planner needs this to
                                // map screenshot positions back exactly.
                                .put("screenWidth", software.width)
                                .put("screenHeight", software.height),
                            null,
                        )
                    } catch (e: AutomationException) {
                        callback(null, e)
                    } catch (e: Exception) {
                        callback(null, AutomationException("ACTION_FAILED", e.message ?: "Screenshot failed."))
                    }
                }

                override fun onFailure(errorCode: Int) {
                    callback(
                        null,
                        AutomationException(
                            "ACTION_FAILED",
                            "Screenshot failed (error $errorCode). The app may block screenshots, or the screen changed.",
                        ),
                    )
                }
            },
        )
    }

    private fun scaleDown(bitmap: Bitmap, maxDimension: Int): Bitmap {
        val longest = maxOf(bitmap.width, bitmap.height)
        if (longest <= maxDimension) return bitmap
        val ratio = maxDimension.toFloat() / longest
        return Bitmap.createScaledBitmap(
            bitmap,
            (bitmap.width * ratio).toInt().coerceAtLeast(1),
            (bitmap.height * ratio).toInt().coerceAtLeast(1),
            true,
        )
    }

    /* ---------------- Guards ---------------- */

    private fun checkManualField(node: AccessibilityNodeInfo) {
        val fieldLabel = labelWithAncestors(node)
        if (fieldLabel.isNotBlank() && HARD_MANUAL_FIELD.containsMatchIn(fieldLabel)) {
            throw AutomationException(
                "MANUAL_REQUIRED",
                "That field looks like a card, PIN, password, or one-time-code field. " +
                    "Lydia never types those — take over and enter it yourself.",
            )
        }
    }

    /**
     * Hit-test a raw tap against the latest snapshot: the smallest
     * labelled node containing the point decides which guards apply.
     * With no snapshot there is nothing to check against, so raw taps
     * are refused outright rather than trusted blind.
     */
    private fun checkTapTarget(px: Int, py: Int, confirmed: Boolean) {
        if (snapshotNodes.isEmpty()) {
            throw AutomationException(
                "STALE_SNAPSHOT",
                "Take a snapshot before tapping by coordinates, so Lydia can check what is there.",
            )
        }
        var bestLabel = ""
        var bestArea = Long.MAX_VALUE
        var bestEditable = false
        for (node in snapshotNodes.values) {
            val bounds = Rect()
            node.getBoundsInScreen(bounds)
            if (!bounds.contains(px, py)) continue
            val label = labelWithAncestors(node)
            if (label.isBlank() && !node.isEditable) continue
            val area = bounds.width().toLong() * bounds.height().toLong()
            if (area < bestArea) {
                bestArea = area
                bestLabel = label
                bestEditable = node.isEditable
            }
        }
        if (bestLabel.isBlank()) return
        if (bestEditable || isPromptLike(bestLabel)) return
        if (HARD_MANUAL_CLICK.containsMatchIn(bestLabel) ||
            HARD_MANUAL_FIELD.containsMatchIn(bestLabel)
        ) {
            throw AutomationException(
                "MANUAL_REQUIRED",
                "That spot is \"${bestLabel.take(80)}\" — a payment or credential step " +
                    "Lydia never taps. Take over and do it yourself.",
            )
        }
        if (SEND_CLICK.containsMatchIn(bestLabel)) {
            throw AutomationException(
                "DRAFT_APPROVAL_REQUIRED",
                "That spot is a Send button. Coordinate taps cannot carry draft " +
                    "approval — use the indexed Send element with an approved draft.",
            )
        }
        if (!confirmed && SENSITIVE_CLICK.containsMatchIn(bestLabel)) {
            throw AutomationException(
                "CONFIRMATION_REQUIRED",
                "Tapping \"${bestLabel.take(80)}\" looks consequential and needs the user's confirmation first.",
            )
        }
    }

    /** User brake from the overlay pill / notification / in-app controls. */
    private fun checkTaskBrake() {
        val task = PhoneTaskStore.state
        when (task.status) {
            "paused", "takeover", "awaitingApproval" -> throw AutomationException(
                "TASK_PAUSED",
                "The phone task is ${task.status}. Resume it from the pill, the notification, or Lydia before she acts again.",
            )
            "stopped" -> if (System.currentTimeMillis() < task.brakeUntil) {
                throw AutomationException(
                    "TASK_STOPPED",
                    "The phone task was just stopped. Start a new task before Lydia acts again.",
                )
            }
        }
    }

    /**
     * True when the current window shows a password / card / code field.
     * Screenshots of such screens are refused: the image would carry
     * exactly what snapshot redaction exists to protect.
     */
    private fun screenHasManualField(): Boolean {
        val root = rootInActiveWindow ?: return false
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        stack.addLast(root)
        var visited = 0
        while (stack.isNotEmpty() && visited < 2_000) {
            visited++
            val node = stack.removeLast()
            if (node.isPassword) return true
            if (node.isEditable && HARD_MANUAL_FIELD.containsMatchIn(labelOf(node))) return true
            for (i in 0 until node.childCount) {
                node.getChild(i)?.let { stack.addLast(it) }
            }
        }
        return false
    }

    private fun checkKillSwitch() {
        if (AutomationStore.isKillSwitchEngaged(this)) {
            throw AutomationException(
                "KILL_SWITCH",
                "Automation is paused by the kill switch. Turn it off in Lydia's settings to let her act again.",
            )
        }
    }

    private fun passwordError() = AutomationException(
        "PASSWORD_FIELD",
        "Lydia never reads or types into password fields.",
    )
}

package app.lydia.assistant

import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Floating control pill shown over other apps while a phone-control task
 * runs, plus the message-draft approval card.
 *
 * The pill is the user's always-visible brake: Pause, Take over, and Stop
 * work even when Lydia's own activity is in the background, and pausing
 * here blocks actions natively (see LydiaAccessibilityService.act), not
 * just in the JS loop. It needs the "draw over other apps" permission,
 * which only the user can grant in Settings; without it tasks still run
 * with the foreground-service notification as the control surface, and
 * [showPill] simply reports false.
 *
 * All view work is marshalled to the main thread. Views are built in code
 * (no layout XML) so this file is self-contained.
 */
object TaskOverlay {

    /** Callbacks wired by PhoneTaskController. Invoked on the main thread. */
    var onPause: (() -> Unit)? = null
    var onResume: (() -> Unit)? = null
    var onTakeover: (() -> Unit)? = null
    var onStop: (() -> Unit)? = null
    var onApproveDraft: ((String) -> Unit)? = null
    var onDiscardDraft: ((String) -> Unit)? = null

    private val main = Handler(Looper.getMainLooper())

    private var pillView: LinearLayout? = null
    private var pillParams: WindowManager.LayoutParams? = null
    private var statusLabel: TextView? = null
    private var pauseButton: TextView? = null
    private var approvalView: LinearLayout? = null
    private var approvalDraftId: String? = null

    fun canDraw(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(context)

    /* ---------------- Pill ---------------- */

    /**
     * Show (or refresh) the pill. Returns false when overlay permission is
     * missing — the caller must surface that honestly, not pretend the
     * pill is up.
     */
    fun showPill(context: Context, statusText: String, paused: Boolean): Boolean {
        if (!canDraw(context)) return false
        val app = context.applicationContext
        main.post {
            val wm = app.getSystemService(WindowManager::class.java) ?: return@post
            if (pillView == null) {
                val pill = buildPill(app)
                val params = overlayParams(
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    // Bottom-center glass bar: keeps the top and middle of
                    // the screen clear, like Gemini's live bar.
                    Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
                ).apply { y = dp(app, 26) }
                runCatching { wm.addView(pill, params) }
                    .onFailure { return@post }
                pillView = pill
                pillParams = params
                attachDrag(app, pill, params)
            }
            updatePill(statusText, paused)
        }
        return true
    }

    fun updatePill(statusText: String, paused: Boolean) {
        main.post {
            statusLabel?.text = statusText.take(48)
            pauseButton?.text = if (paused) "Resume" else "Pause"
        }
    }

    fun hidePill(context: Context) {
        val app = context.applicationContext
        main.post {
            val view = pillView ?: return@post
            pillView = null
            pillParams = null
            statusLabel = null
            pauseButton = null
            runCatching {
                app.getSystemService(WindowManager::class.java)?.removeView(view)
            }
        }
    }

    fun isPillShowing(): Boolean = pillView != null

    private fun buildPill(context: Context): LinearLayout {
        val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = barBg(context)
            setPadding(dp(context, 16), dp(context, 9), dp(context, 8), dp(context, 9))
            elevation = dp(context, 10).toFloat()
        }
        val dot = TextView(context).apply {
            text = "●"
            setTextColor(Color.rgb(125, 180, 255))
            textSize = 11f
        }
        val label = TextView(context).apply {
            setTextColor(Color.WHITE)
            textSize = 13f
            maxLines = 1
            setPadding(dp(context, 6), 0, dp(context, 8), 0)
            // Cap the label so the bar stays compact at the bottom.
            maxWidth = dp(context, 132)
        }
        statusLabel = label
        val pause = pillButton(context, "Pause") {
            if (pauseButton?.text == "Resume") onResume?.invoke() else onPause?.invoke()
        }
        pauseButton = pause
        val takeover = pillButton(context, "Take over") { onTakeover?.invoke() }
        val stop = pillButton(context, "Stop", Color.rgb(255, 160, 175)) { onStop?.invoke() }
        row.addView(dot)
        row.addView(label)
        row.addView(pause)
        row.addView(takeover)
        row.addView(stop)
        return row
    }

    /** Glossy blue-violet glass background for the bottom bar. */
    private fun barBg(context: Context): GradientDrawable =
        GradientDrawable(
            GradientDrawable.Orientation.TL_BR,
            intArrayOf(
                Color.argb(215, 64, 104, 220),
                Color.argb(225, 54, 46, 140),
                Color.argb(228, 22, 24, 62),
            ),
        ).apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(context, 34).toFloat()
            setStroke(dp(context, 1).coerceAtLeast(1), Color.argb(90, 200, 220, 255))
        }

    private fun pillButton(
        context: Context,
        text: String,
        color: Int = Color.rgb(186, 230, 253),
        onClick: () -> Unit,
    ): TextView = TextView(context).apply {
        this.text = text
        setTextColor(color)
        textSize = 13f
        setPadding(dp(context, 8), dp(context, 6), dp(context, 8), dp(context, 6))
        isClickable = true
        setOnClickListener { onClick() }
    }

    /** Drag the pill by its body; buttons still receive their own taps. */
    private fun attachDrag(
        context: Context,
        view: View,
        params: WindowManager.LayoutParams,
    ) {
        var downX = 0f
        var downY = 0f
        var startX = 0
        var startY = 0
        view.setOnTouchListener { _, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.rawX
                    downY = event.rawY
                    startX = params.x
                    startY = params.y
                    false // let children (buttons) see the tap too
                }
                MotionEvent.ACTION_MOVE -> {
                    params.x = startX + (event.rawX - downX).toInt()
                    params.y = (startY + (event.rawY - downY).toInt()).coerceAtLeast(0)
                    runCatching {
                        context.getSystemService(WindowManager::class.java)
                            ?.updateViewLayout(view, params)
                    }
                    true
                }
                else -> false
            }
        }
    }

    /* ---------------- Draft approval card ---------------- */

    /**
     * Manual approval surface for a message draft: exact recipient and
     * exact body, Approve / Discard. Nothing is sent from here — approving
     * only flips the draft to "approved"; the agent loop still has to type
     * the approved text and tap Send, and native code re-checks the draft
     * before that tap. Returns false without overlay permission (the
     * in-app draft list is then the approval surface).
     */
    fun showApproval(
        context: Context,
        draftId: String,
        recipient: String,
        channel: String,
        body: String,
    ): Boolean {
        if (!canDraw(context)) return false
        val app = context.applicationContext
        main.post {
            hideApprovalNow(app)
            val wm = app.getSystemService(WindowManager::class.java) ?: return@post
            val card = LinearLayout(app).apply {
                orientation = LinearLayout.VERTICAL
                background = roundedBg(Color.argb(245, 10, 18, 38), dp(app, 20).toFloat())
                setPadding(dp(app, 18), dp(app, 16), dp(app, 18), dp(app, 14))
                elevation = dp(app, 10).toFloat()
            }
            card.addView(TextView(app).apply {
                text = "Send this ${channel.ifBlank { "message" }} to $recipient?"
                setTextColor(Color.WHITE)
                textSize = 16f
            })
            card.addView(TextView(app).apply {
                text = body
                setTextColor(Color.rgb(203, 225, 255))
                textSize = 15f
                setPadding(0, dp(app, 10), 0, dp(app, 6))
            })
            card.addView(TextView(app).apply {
                text = "Lydia will not send anything until you approve this exact text."
                setTextColor(Color.rgb(148, 184, 226))
                textSize = 12f
            })
            val buttons = LinearLayout(app).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.END
                setPadding(0, dp(app, 12), 0, 0)
            }
            buttons.addView(pillButton(app, "Discard", Color.rgb(252, 165, 165)) {
                onDiscardDraft?.invoke(draftId)
            })
            buttons.addView(pillButton(app, "Approve send", Color.rgb(110, 231, 183)) {
                onApproveDraft?.invoke(draftId)
            })
            card.addView(buttons)
            val params = overlayParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
            ).apply {
                y = dp(app, 32)
                horizontalMargin = 0.04f
            }
            runCatching { wm.addView(card, params) }.onFailure { return@post }
            approvalView = card
            approvalDraftId = draftId
        }
        return true
    }

    fun hideApproval(context: Context) {
        val app = context.applicationContext
        main.post { hideApprovalNow(app) }
    }

    private fun hideApprovalNow(context: Context) {
        val view = approvalView ?: return
        approvalView = null
        approvalDraftId = null
        runCatching {
            context.getSystemService(WindowManager::class.java)?.removeView(view)
        }
    }

    fun approvalShowingFor(): String? = approvalDraftId

    /* ---------------- Helpers ---------------- */

    private fun overlayParams(width: Int, height: Int, gravity: Int): WindowManager.LayoutParams {
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }
        return WindowManager.LayoutParams(
            width,
            height,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply { this.gravity = gravity }
    }

    private fun roundedBg(color: Int, radiusPx: Float): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = radiusPx
            setColor(color)
            setStroke(1, Color.argb(90, 56, 189, 248))
        }

    private fun dp(context: Context, value: Int): Int =
        (value * context.resources.displayMetrics.density).toInt()
}

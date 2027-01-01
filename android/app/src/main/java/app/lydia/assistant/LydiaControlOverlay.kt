package app.lydia.assistant

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.SweepGradient
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.WindowManager

/**
 * Control mode edge glow.
 *
 * A see-through system overlay that wraps a blended, moving multi-color
 * glow around the four edges of the screen. The middle is not drawn and
 * not touchable, so the screen underneath stays visible and usable while
 * Control mode listens. Shown for the life of a Control mode session
 * (wake word, power-button assist, or a live call) and removed when it
 * ends. Requires the "draw over other apps" permission; without it the
 * call still works and only the glow is skipped.
 */
object ControlOverlay {
    private var glow: GlowView? = null

    fun canDraw(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(context)

    fun isShowing(): Boolean = glow != null

    @Synchronized
    fun show(context: Context) {
        if (glow != null) return
        if (!canDraw(context)) return
        val app = context.applicationContext
        val wm = app.getSystemService(WindowManager::class.java) ?: return
        val view = GlowView(app)
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED,
            android.graphics.PixelFormat.TRANSLUCENT,
        )
        params.gravity = Gravity.TOP or Gravity.START
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            params.layoutInDisplayCutoutMode =
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        }
        try {
            wm.addView(view, params)
            glow = view
            view.start()
        } catch (_: Exception) {
            // Overlay refused (permission revoked, OEM limit): call still works.
        }
    }

    @Synchronized
    fun hide() {
        val view = glow ?: return
        glow = null
        view.stop()
        try {
            val wm = view.context.getSystemService(WindowManager::class.java)
            wm?.removeView(view)
        } catch (_: Exception) {
        }
    }
}

private class GlowView(context: Context) : View(context) {
    private var phase = 0f
    private val handler = Handler(Looper.getMainLooper())
    private var running = false

    private val colors = intArrayOf(
        Color.parseColor("#FF5F6D"), // coral
        Color.parseColor("#FFC371"), // peach
        Color.parseColor("#7CF5C4"), // mint
        Color.parseColor("#4CC9F0"), // sky
        Color.parseColor("#8E7CFF"), // violet
        Color.parseColor("#FF5F6D"), // back to coral (seamless sweep)
    )
    private val blend = intArrayOf(
        Color.parseColor("#6688FF"),
        Color.parseColor("#FF66D9"),
        Color.parseColor("#66FFD9"),
    )

    private val tick = object : Runnable {
        override fun run() {
            if (!running) return
            phase = (phase + 1.6f) % 360f
            invalidate()
            handler.postDelayed(this, 33L)
        }
    }

    fun start() {
        if (running) return
        running = true
        handler.post(tick)
    }

    fun stop() {
        running = false
        handler.removeCallbacks(tick)
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val w = width.toFloat()
        val h = height.toFloat()
        if (w <= 0f || h <= 0f) return
        val d = resources.displayMetrics.density
        val corner = 30f * d
        // Inset so the widest glow stroke sits fully on screen.
        val inset = 34f * d
        val rect = RectF(inset, inset, w - inset, h - inset)

        // Rotating sweep = all four edges in continuously blending colors.
        val sweep = SweepGradient(
            w / 2f,
            h / 2f,
            colors,
            floatArrayOf(0f, 0.2f, 0.4f, 0.6f, 0.8f, 1f),
        )
        sweep.setLocalMatrix(Matrix().apply { postRotate(phase, w / 2f, h / 2f) })

        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            shader = sweep
        }
        val widths = floatArrayOf(64f * d, 40f * d, 22f * d, 10f * d)
        val alphas = intArrayOf(22, 48, 110, 240)
        for (i in widths.indices) {
            paint.strokeWidth = widths[i]
            paint.alpha = alphas[i]
            canvas.drawRoundRect(rect, corner, corner, paint)
        }

        // Diagonal blended sheen adds depth and a second color mix on top.
        val sheen = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 16f * d
            alpha = 78
            shader = LinearGradient(
                0f,
                0f,
                w,
                h,
                blend,
                null,
                Shader.TileMode.CLAMP,
            )
        }
        canvas.drawRoundRect(rect, corner, corner, sheen)
    }
}

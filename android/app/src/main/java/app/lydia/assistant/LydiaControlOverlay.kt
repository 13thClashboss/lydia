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
 * Control mode screen glow.
 *
 * A see-through system overlay that wraps a glossy blue-and-purple glow
 * around the whole edge of the screen, like Gemini's live frame. The middle
 * is not drawn and not touchable, so the screen underneath stays fully
 * visible and usable while Control mode listens. Shown for the life of a
 * Control mode session (wake word, power-button assist, or a live call) and
 * removed when it ends. Requires the "draw over other apps" permission;
 * without it the call still works and only the glow is skipped.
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
    private var pulse = 0f
    private val handler = Handler(Looper.getMainLooper())
    private var running = false

    // Blue -> cyan -> indigo -> violet -> orchid, then back to blue so the
    // sweep is seamless all the way around the screen.
    private val sweepColors = intArrayOf(
        Color.parseColor("#3D7BFF"), // azure
        Color.parseColor("#47C4FF"), // sky
        Color.parseColor("#5B6CFF"), // indigo
        Color.parseColor("#8E5BFF"), // violet
        Color.parseColor("#C56BFF"), // orchid
        Color.parseColor("#3D7BFF"), // back to azure
    )
    private val sweepStops = floatArrayOf(0f, 0.2f, 0.4f, 0.6f, 0.8f, 1f)
    private val rimColors = intArrayOf(
        Color.parseColor("#DCEBFF"),
        Color.parseColor("#9DB7FF"),
        Color.parseColor("#C9A6FF"),
        Color.parseColor("#BFE3FF"),
    )

    private val tick = object : Runnable {
        override fun run() {
            if (!running) return
            phase = (phase + 0.8f) % 360f
            pulse = (pulse + 0.06f) % (Math.PI * 2.0).toFloat()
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
        val corner = 34f * d
        // Hug the screen edge closely so the glow sits right at the border.
        val inset = 3f * d
        val rect = RectF(inset, inset, w - inset, h - inset)

        // Slowly rotating blue/purple sweep = every edge blends into the next.
        val sweep = SweepGradient(w / 2f, h / 2f, sweepColors, sweepStops)
        sweep.setLocalMatrix(Matrix().apply { postRotate(phase, w / 2f, h / 2f) })

        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            shader = sweep
        }
        // Soft outer halo, wide at the edge and fading inward.
        val widths = floatArrayOf(84f * d, 60f * d, 42f * d, 28f * d, 18f * d)
        val alphas = intArrayOf(18, 34, 58, 96, 150)
        val breathe = 0.88f + 0.12f * ((Math.sin(pulse.toDouble()) + 1.0) / 2.0).toFloat()
        for (i in widths.indices) {
            paint.strokeWidth = widths[i]
            paint.alpha = (alphas[i] * breathe).toInt().coerceIn(0, 255)
            canvas.drawRoundRect(rect, corner, corner, paint)
        }

        // Bright glass rim: a thin white-blue-violet highlight on the edge.
        val rim = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 5.5f * d
            shader = LinearGradient(
                0f, 0f, w, h,
                rimColors, null, Shader.TileMode.CLAMP,
            )
            alpha = (225 * breathe).toInt().coerceIn(0, 255)
        }
        canvas.drawRoundRect(rect, corner, corner, rim)

        // Glossy top-light sheen across the rim (strongest at the top edge).
        val sheen = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 2.5f * d
            shader = LinearGradient(
                0f, 0f, 0f, h,
                intArrayOf(
                    Color.argb(210, 255, 255, 255),
                    Color.argb(70, 210, 230, 255),
                    Color.argb(0, 255, 255, 255),
                    Color.argb(50, 200, 190, 255),
                ),
                floatArrayOf(0f, 0.25f, 0.6f, 1f),
                Shader.TileMode.CLAMP,
            )
        }
        canvas.drawRoundRect(rect, corner, corner, sheen)
    }
}

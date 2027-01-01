package app.lydia.assistant

import android.view.accessibility.AccessibilityNodeInfo

/** Select a single accessibility action. Never fall back to coordinates. */
internal fun panelAction(
    action: String,
    confirmed: Boolean,
    expectedLabel: String?,
    currentLabel: String?,
    clickable: Boolean,
    scrollable: Boolean,
    direction: String?,
): Int = when (action) {
    "click" -> {
        if (!confirmed || !clickable || currentLabel.isNullOrBlank() || currentLabel != expectedLabel)
            throw AutomationException("CONFIRMATION_REQUIRED", "Review the control again.")
        AccessibilityNodeInfo.ACTION_CLICK
    }
    "scroll" -> {
        if (!scrollable) throw AutomationException("STALE_SNAPSHOT", "The visible area changed.")
        when (direction) {
            "up" -> AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
            "down" -> AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
            else -> throw AutomationException("BAD_ARGS", "Choose up or down.")
        }
    }
    else -> throw AutomationException("UNSUPPORTED", "Unsupported panel action.")
}

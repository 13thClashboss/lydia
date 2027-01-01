package app.lydia.assistant

import android.view.accessibility.AccessibilityNodeInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class PanelActionsTest {
    private fun tap(confirmed: Boolean, label: String?, clickable: Boolean = true) =
        panelAction("click", confirmed, "Next", label, clickable, false, null)

    @Test fun confirmedTapMatchesExactly() {
        assertEquals(AccessibilityNodeInfo.ACTION_CLICK, tap(true, "Next"))
    }

    @Test fun confirmationCannotBeSkipped() {
        assertEquals("CONFIRMATION_REQUIRED", assertThrows(AutomationException::class.java) {
            tap(false, "Next")
        }.code)
    }

    @Test fun changedOrUnavailableControlsAreRejected() {
        for (label in listOf("Delete", null, "", "Next item"))
            assertThrows(AutomationException::class.java) { tap(true, label) }
        assertThrows(AutomationException::class.java) { tap(true, "Next", false) }
    }

    @Test fun scrollRequiresAnExplicitDirectionAndScrollableNode() {
        fun scroll(direction: String?, enabled: Boolean = true) =
            panelAction("scroll", false, null, null, false, enabled, direction)
        assertEquals(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD, scroll("down"))
        assertEquals(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD, scroll("up"))
        assertThrows(AutomationException::class.java) { scroll(null) }
        assertThrows(AutomationException::class.java) { scroll("down", false) }
    }

    @Test fun panelNeverFallsBackToCoordinates() {
        assertThrows(AutomationException::class.java) {
            panelAction("tapAt", true, "Next", "Next", true, false, null)
        }
    }
}

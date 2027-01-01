package app.lydia.assistant

import org.junit.Assert.*
import org.junit.Test

class WakeVoiceTest {
    @Test fun sensitivityOnlyChangesKeywordThreshold() {
        val quiet = WakeVoice.keywords(100)
        assertEquals(quiet, WakeVoice.keywords(101))
        assertEquals(WakeVoice.keywords(0), WakeVoice.keywords(-1))
        assertTrue(quiet.contains("#0.05 @HEY_LYDIA"))
        assertTrue(quiet.contains("#0.05 @LYDIA"))
        assertTrue(WakeVoice.keywords(0).contains("#0.32 @LYDIA"))
    }

    @Test fun voiceComparisonRejectsMissingAndUnrelatedVectors() {
        val ref = floatArrayOf(1f, 2f)
        for (other in listOf(floatArrayOf(), floatArrayOf(0f,0f), floatArrayOf(-2f,1f),floatArrayOf(1f)))
            assertFalse(WakeVoice.cosine(ref, other) >= WakeVoice.MATCH)
        assertEquals(1.0, WakeVoice.cosine(ref,floatArrayOf(3f,6f)), 0.00001)
    }
}

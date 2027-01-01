package app.lydia.assistant

import android.content.Context
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractor
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractorConfig
import java.io.File
import kotlin.math.sqrt
import org.json.JSONObject

internal object WakeVoice {
    const val SAMPLE_RATE = 16000
    const val MATCH = 0.5
    const val MODEL = "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"

    fun matches(context: Context, samples: FloatArray): Boolean {
        val dir = File(context.filesDir, "speaker")
        val saved = JSONObject(File(dir, "enrollment.json").readText())
        if (saved.getString("model") != MODEL) return false
        val vector = saved.getJSONArray("embedding")
        val reference = FloatArray(vector.length()) { vector.getDouble(it).toFloat() }
        return cosine(reference, computeEmbedding(File(dir, MODEL), samples)) >= MATCH
    }

    fun keywords(sensitivity: Int): String {
        val threshold = (320 - sensitivity.coerceIn(0, 100) * 2.7).toInt() / 1000.0
        return listOf("▁ LY D IA", "▁ LY DI A").joinToString("") { name ->
            "▁HE Y $name :2.0 #$threshold @HEY_LYDIA\n$name :1.8 #$threshold @LYDIA\n"
        }
    }

    fun computeEmbedding(model: File, samples: FloatArray): FloatArray {
        val extractor = SpeakerEmbeddingExtractor(
            assetManager = null,
            config = SpeakerEmbeddingExtractorConfig(
                model = model.absolutePath,
                numThreads = 2,
                debug = false,
            ),
        )
        val stream = extractor.createStream()
        try {
            stream.acceptWaveform(samples, SAMPLE_RATE)
            stream.inputFinished()
            if (!extractor.isReady(stream)) {
                throw IllegalStateException(
                    "Recording was too short to compute a voiceprint."
                )
            }
            val embedding = extractor.compute(stream)
            if (embedding.isEmpty()) {
                throw IllegalStateException("Voiceprint computation returned nothing.")
            }
            return embedding
        } finally {
            try { stream.release() } catch (_: Exception) {}
            try { extractor.release() } catch (_: Exception) {}
        }
    }

    fun cosine(a: FloatArray, b: FloatArray): Double {
        if (a.size != b.size) return 0.0
        val n = a.size
        if (n == 0) return 0.0
        var dot = 0.0
        var normA = 0.0
        var normB = 0.0
        for (i in 0 until n) {
            dot += a[i].toDouble() * b[i]
            normA += a[i].toDouble() * a[i]
            normB += b[i].toDouble() * b[i]
        }
        if (normA <= 0 || normB <= 0) return 0.0
        return dot / (sqrt(normA) * sqrt(normB))
    }

}

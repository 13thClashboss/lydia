package app.lydia.assistant

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.util.Log
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.k2fsa.sherpa.onnx.GenerationConfig
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsKokoroModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsSupertonicModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsZipVoiceModelConfig
import android.util.Base64
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.json.JSONArray
import org.json.JSONObject
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Local neural voices (Kokoro-82M + Piper + Supertonic 3 + ZipVoice
 * voice cloning) via sherpa-onnx — free, unlimited,
 * offline, no key and no quota. Models are downloaded on demand from the
 * official sherpa-onnx GitHub releases (never bundled in the APK), extracted
 * into app-private storage, and spoken sentence-by-sentence through an
 * AudioTrack so Kokoro starts talking fast instead of generating the whole
 * reply first.
 */
@CapacitorPlugin(name = "LocalTts")
class LocalTtsPlugin : Plugin() {

    /** A loose model file downloaded alongside the archive (ZipVoice's vocoder). */
    private data class ExtraFile(val name: String, val url: String, val bytes: Long)

    private data class EngineSpec(
        val id: String,
        val label: String,
        val url: String,
        val archiveBytes: Long,
        /** Files that must exist after extraction for the model to count as ready. */
        val required: List<String>,
        val extraFiles: List<ExtraFile> = emptyList(),
    ) {
        /** Archive + loose files: what the user actually downloads. */
        val totalBytes: Long get() = archiveBytes + extraFiles.sumOf { it.bytes }
    }

    private val engines = mapOf(
        "piper" to EngineSpec(
            id = "piper",
            label = "Piper (fast, small)",
            url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-lessac-medium.tar.bz2",
            archiveBytes = 67_230_653L,
            required = listOf("en_US-lessac-medium.onnx", "tokens.txt", "espeak-ng-data"),
        ),
        // Full-precision (fp32) Kokoro. The int8 pack used before adds an
        // audible ringing/scratchiness on Android/ARM (sherpa-onnx#3754);
        // fp32 is clean and faster, just a bigger one-time download.
        "kokoro" to EngineSpec(
            id = "kokoro",
            label = "Kokoro (best quality, full)",
            url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-en-v0_19.tar.bz2",
            archiveBytes = 319_625_534L,
            required = listOf("model.onnx", "voices.bin", "tokens.txt", "espeak-ng-data"),
        ),
        "supertonic" to EngineSpec(
            id = "supertonic",
            label = "Supertonic (clean, fast)",
            url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2",
            archiveBytes = 128_774_318L,
            required = listOf(
                "duration_predictor.int8.onnx", "text_encoder.int8.onnx",
                "vector_estimator.int8.onnx", "vocoder.int8.onnx",
                "tts.json", "unicode_indexer.bin", "voice.bin",
            ),
        ),
        // ZipVoice (distilled int8, zh+en): zero-shot cloning that
        // conditions on the reference audio AND its transcript. The archive
        // has no vocoder — vocos_24khz.onnx is a separate sherpa-onnx
        // release file, downloaded alongside (54 MB). Int8 distill chosen
        // over fp32 (478 MB) / full (635 MB): sandbox synthesis was clean.
        "zipvoice" to EngineSpec(
            id = "zipvoice",
            label = "ZipVoice (clone a voice)",
            url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-zipvoice-distill-int8-zh-en-emilia.tar.bz2",
            archiveBytes = 109_162_785L,
            required = listOf(
                "encoder.int8.onnx", "decoder.int8.onnx", "tokens.txt",
                "lexicon.txt", "espeak-ng-data", "vocos_24khz.onnx",
            ),
            extraFiles = listOf(
                ExtraFile(
                    name = "vocos_24khz.onnx",
                    url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos_24khz.onnx",
                    bytes = 54_157_409L,
                )
            ),
        ),
    )

    // Kokoro v0.19 English speakers (sid -> friendly name), per sherpa-onnx docs.
    private val kokoroVoices = listOf(
        0 to "Bella + Sarah mix (American female)",
        1 to "Bella (warm American female)",
        2 to "Nicole (American female)",
        3 to "Sarah (American female)",
        4 to "Sky (American female)",
        5 to "Adam (American male)",
        6 to "Michael (American male)",
        7 to "Emma (British female)",
        8 to "Isabella (British female)",
        9 to "George (British male)",
        10 to "Lewis (British male)",
    )

    // Supertonic 3 speakers: voice.bin holds F1-F5 then M1-M5.
    private val supertonicVoices = listOf(
        0 to "F1 (female)", 1 to "F2 (female)", 2 to "F3 (female)",
        3 to "F4 (female)", 4 to "F5 (female)", 5 to "M1 (male)",
        6 to "M2 (male)", 7 to "M3 (male)", 8 to "M4 (male)", 9 to "M5 (male)",
    )

    private val speakExecutor = Executors.newSingleThreadExecutor()

    // Download state is process-wide (companion), not per plugin instance:
    // leaving the page or swiping the app away destroys the Activity and
    // this plugin, but the download — kept alive by DownloadService — must
    // continue, and a recreated plugin must report its true state.
    private companion object {
        val ioExecutor = Executors.newSingleThreadExecutor()
        val downloadCancelled = AtomicBoolean(false)
        @Volatile var activeDownloadEngine: String? = null
        @Volatile var activeDownloadPercent: Int = 0
        @Volatile var activeDownloadPhase: String = ""
    }
    private val speakGeneration = AtomicInteger(0)
    @Volatile private var speaking = false
    @Volatile private var audioTrack: AudioTrack? = null

    // One loaded engine at a time; switching frees the previous model.
    private var loadedEngine: String? = null
    private var tts: OfflineTts? = null

    /**
     * Serializes EVERY touch of the native engine (create / generate / free).
     * Freeing sherpa-onnx while another thread is inside generate() is a
     * native use-after-free that kills the whole app with no catchable
     * exception — that was the crash when testing/switching voices quickly.
     */
    private val synthLock = ReentrantLock()

    private fun modelDir(engine: String) = File(context.filesDir, "local-tts/$engine")
    private fun archiveFile(engine: String) = File(context.filesDir, "local-tts/$engine.tar.bz2")
    private fun partFile(engine: String) = File(context.filesDir, "local-tts/$engine.tar.bz2.part")

    private fun isDownloaded(spec: EngineSpec): Boolean {
        val dir = modelDir(spec.id)
        // Existence is not enough: a half-extracted model (empty .onnx, or an
        // espeak-ng-data folder missing its phoneme tables) makes sherpa-onnx
        // abort natively instead of throwing. Require real, non-empty files.
        val filesOk = spec.required.all { name ->
            val f = File(dir, name)
            if (f.isDirectory) (f.list()?.isNotEmpty() == true) else f.length() > 0
        }
        if ("espeak-ng-data" !in spec.required) return filesOk
        val espeak = File(dir, "espeak-ng-data")
        val espeakOk = File(espeak, "phondata").length() > 0 &&
            File(espeak, "phonindex").length() > 0
        return filesOk && espeakOk
    }

    /**
     * The old compressed Kokoro (model.int8.onnx, scratchy on Android) is
     * still on disk. It does not count as downloaded anymore; the UI prompts
     * a re-download of the full-quality pack, which deletes these files.
     */
    private fun isOutdated(spec: EngineSpec): Boolean =
        spec.id == "kokoro" &&
            File(modelDir(spec.id), "model.int8.onnx").length() > 0 &&
            !isDownloaded(spec)

    private fun dirBytes(dir: File): Long =
        if (!dir.exists()) 0 else dir.walkTopDown().filter { it.isFile }.sumOf { it.length() }

    @PluginMethod
    fun listModels(call: PluginCall) {
        val arr = JSArray()
        for (spec in engines.values) {
            val o = JSObject()
            o.put("engine", spec.id)
            o.put("label", spec.label)
            o.put("downloaded", isDownloaded(spec))
            o.put("outdated", isOutdated(spec))
            o.put("downloadedBytes", dirBytes(modelDir(spec.id)) + partFile(spec.id).length())
            o.put("sizeBytes", spec.totalBytes)
            o.put("downloading", activeDownloadEngine == spec.id)
            o.put("downloadPercent", if (activeDownloadEngine == spec.id) activeDownloadPercent else 0)
            o.put("downloadPhase", if (activeDownloadEngine == spec.id) activeDownloadPhase else "")
            arr.put(o)
        }
        val ret = JSObject()
        ret.put("models", arr)
        ret.put("speaking", speaking)
        call.resolve(ret)
    }

    @PluginMethod
    fun listVoices(call: PluginCall) {
        val engine = call.getString("engine") ?: "kokoro"
        val arr = JSArray()
        if (engine == "zipvoice") {
            for (clone in readClones()) {
                val o = JSObject()
                o.put("id", clone.optString("id"))
                o.put("name", clone.optString("name"))
                arr.put(o)
            }
            val ret = JSObject()
            ret.put("voices", arr)
            call.resolve(ret)
            return
        }
        val voices = when (engine) {
            "kokoro" -> kokoroVoices
            "supertonic" -> supertonicVoices
            else -> null
        }
        if (voices != null) {
            for ((sid, name) in voices) {
                val o = JSObject()
                o.put("id", sid.toString())
                o.put("name", name)
                arr.put(o)
            }
        } else {
            val o = JSObject()
            o.put("id", "")
            o.put("name", "Lessac (American female)")
            arr.put(o)
        }
        val ret = JSObject()
        ret.put("voices", arr)
        call.resolve(ret)
    }

    private fun progress(engine: String, phase: String, done: Long, total: Long) {
        val o = JSObject()
        o.put("engine", engine)
        o.put("phase", phase)
        o.put("downloadedBytes", done)
        o.put("totalBytes", total)
        val percent = if (total > 0) ((done * 100) / total).toInt().coerceIn(0, 100) else 0
        o.put("percent", percent)
        if (activeDownloadEngine == engine) {
            activeDownloadPercent = percent
            activeDownloadPhase = phase
        }
        DownloadService.update(context, "tts-$engine", percent, phase)
        notifyListeners("downloadProgress", o)
    }

    @PluginMethod
    fun downloadModel(call: PluginCall) {
        val spec = engines[call.getString("engine")]
        if (spec == null) {
            call.reject("Unknown voice engine.")
            return
        }
        if (isDownloaded(spec)) {
            val ret = JSObject()
            ret.put("engine", spec.id)
            ret.put("alreadyDownloaded", true)
            call.resolve(ret)
            return
        }
        if (activeDownloadEngine != null) {
            call.reject("A voice download is already running — it keeps going in the background.")
            return
        }
        if (isOutdated(spec)) {
            // Migration off the scratchy int8 Kokoro: its files and any
            // partial archive are for a different pack — remove them so the
            // fp32 download starts clean instead of resuming wrong bytes.
            modelDir(spec.id).deleteRecursively()
            archiveFile(spec.id).delete()
            partFile(spec.id).delete()
        }
        downloadCancelled.set(false)
        activeDownloadEngine = spec.id
        activeDownloadPercent = 0
        activeDownloadPhase = "downloading"
        requestNotificationPermission(activity)
        DownloadService.begin(context, "tts-${spec.id}", spec.label)
        val appContext = context.applicationContext
        ioExecutor.execute {
            try {
                downloadToFile(
                    spec, spec.url, spec.archiveBytes,
                    partFile(spec.id), archiveFile(spec.id), progressOffset = 0,
                )
                if (downloadCancelled.get()) {
                    call.reject("Download cancelled — tap download to resume where it left off.")
                    return@execute
                }
                progress(spec.id, "extracting", spec.archiveBytes, spec.totalBytes)
                extractArchive(spec)
                archiveFile(spec.id).delete()
                // Loose files that ship outside the archive (ZipVoice's
                // vocoder). Downloaded after extraction, because extraction
                // wipes the model folder first. Each resumes independently.
                var offset = spec.archiveBytes
                for (extra in spec.extraFiles) {
                    val dest = File(modelDir(spec.id), extra.name)
                    if (dest.length() != extra.bytes) {
                        downloadToFile(
                            spec, extra.url, extra.bytes,
                            File(modelDir(spec.id), extra.name + ".part"), dest,
                            progressOffset = offset,
                        )
                        if (downloadCancelled.get()) {
                            call.reject("Download cancelled — tap download to resume where it left off.")
                            return@execute
                        }
                    }
                    offset += extra.bytes
                }
                if (!isDownloaded(spec)) {
                    throw IllegalStateException("The voice files didn't unpack correctly. Delete it and download again.")
                }
                progress(spec.id, "done", spec.totalBytes, spec.totalBytes)
                val ret = JSObject()
                ret.put("engine", spec.id)
                ret.put("alreadyDownloaded", false)
                call.resolve(ret)
            } catch (e: Throwable) {
                call.reject(e.message ?: "Voice download failed.")
            } finally {
                activeDownloadEngine = null
                activeDownloadPercent = 0
                activeDownloadPhase = ""
                DownloadService.finish(appContext, "tts-${spec.id}")
            }
        }
    }

    /**
     * Download one file with HTTP Range resume into a .part file, then
     * rename to its destination. Progress is reported against the engine's
     * TOTAL bytes (archive + loose files) via [progressOffset], so the bar
     * never jumps backwards between files.
     */
    private fun downloadToFile(
        spec: EngineSpec,
        fileUrl: String,
        expectedBytes: Long,
        part: File,
        dest: File,
        progressOffset: Long,
    ) {
        part.parentFile?.mkdirs()
        var existing = if (part.exists()) part.length() else 0L
        if (existing > expectedBytes) {
            // Leftover from a different (older) pack — never resume it.
            part.delete()
            existing = 0
        }
        if (existing == expectedBytes) {
            dest.delete()
            if (!part.renameTo(dest)) {
                part.copyTo(dest, overwrite = true)
                part.delete()
            }
            return
        }
        // Follow redirects by hand: HttpURLConnection drops the Range header
        // on auto-redirect, which would silently restart a resumed download.
        var url = fileUrl
        var conn: HttpURLConnection
        var redirects = 0
        while (true) {
            conn = URL(url).openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 30_000
            conn.readTimeout = 60_000
            if (existing > 0) conn.setRequestProperty("Range", "bytes=$existing-")
            conn.connect()
            val location = conn.getHeaderField("Location")
            if (conn.responseCode in 300..399 && location != null && redirects < 5) {
                url = location
                redirects++
                conn.disconnect()
                continue
            }
            break
        }
        val code = conn.responseCode
        if (code != HttpURLConnection.HTTP_OK && code != HttpURLConnection.HTTP_PARTIAL) {
            throw IllegalStateException("Download failed (HTTP $code). Check your connection and try again.")
        }
        if (code == HttpURLConnection.HTTP_OK && existing > 0) existing = 0 // server ignored Range
        BufferedInputStream(conn.inputStream).use { input ->
            FileOutputStream(part, existing > 0).use { out ->
                val buf = ByteArray(64 * 1024)
                var done = existing
                var lastReport = 0L
                while (true) {
                    if (downloadCancelled.get()) return
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    done += n
                    if (done - lastReport > 512 * 1024) {
                        lastReport = done
                        progress(spec.id, "downloading", progressOffset + done, spec.totalBytes)
                    }
                }
                progress(spec.id, "downloading", progressOffset + done, spec.totalBytes)
            }
        }
        if (part.length() < expectedBytes / 2) {
            throw IllegalStateException("Download came up short — tap download to resume it.")
        }
        dest.delete()
        if (!part.renameTo(dest)) {
            part.copyTo(dest, overwrite = true)
            part.delete()
        }
    }

    /** Unpack the .tar.bz2, stripping the single top-level folder. */
    private fun extractArchive(spec: EngineSpec) {
        val dest = modelDir(spec.id)
        dest.deleteRecursively()
        dest.mkdirs()
        val destCanonical = dest.canonicalPath
        TarArchiveInputStream(
            BZip2CompressorInputStream(BufferedInputStream(FileInputStream(archiveFile(spec.id))))
        ).use { tar ->
            var entry = tar.nextEntry
            while (entry != null) {
                // Strip the archive's top-level folder (e.g. kokoro-en-v0_19/).
                val rel = entry.name.substringAfter('/', "")
                if (rel.isNotEmpty()) {
                    val outFile = File(dest, rel)
                    // Zip-slip guard: never write outside the model folder.
                    if (outFile.canonicalPath.startsWith(destCanonical)) {
                        if (entry.isDirectory) {
                            outFile.mkdirs()
                        } else {
                            outFile.parentFile?.mkdirs()
                            FileOutputStream(outFile).use { tar.copyTo(it) }
                        }
                    }
                }
                entry = tar.nextEntry
            }
        }
    }

    @PluginMethod
    fun cancelDownload(call: PluginCall) {
        downloadCancelled.set(true)
        call.resolve()
    }

    @PluginMethod
    fun deleteModel(call: PluginCall) {
        val spec = engines[call.getString("engine")]
        if (spec == null) {
            call.reject("Unknown voice engine.")
            return
        }
        ioExecutor.execute {
            stopSpeakingInternal()
            // Wait for any in-flight speak() to finish generating before
            // freeing/deleting — never free under a running generate().
            synthLock.withLock {
                if (loadedEngine == spec.id) {
                    try { tts?.free() } catch (_: Throwable) {}
                    tts = null
                    loadedEngine = null
                }
                modelDir(spec.id).deleteRecursively()
                archiveFile(spec.id).delete()
                partFile(spec.id).delete()
            }
            call.resolve()
        }
    }

    /** Caller must hold synthLock. */
    private fun ensureEngine(engine: String): OfflineTts {
        val spec = engines[engine] ?: throw IllegalArgumentException("Unknown voice engine.")
        if (!isDownloaded(spec)) {
            throw IllegalStateException(
                if (isOutdated(spec))
                    "Kokoro was upgraded to the full-quality voice — re-download it in Settings → Models & Voice → Local voices (the old one sounded scratchy)."
                else
                    "${spec.label} isn't downloaded yet — get it in Settings → Models & Voice → Local voices."
            )
        }
        if (loadedEngine == engine && tts != null) return tts!!
        try { tts?.free() } catch (_: Throwable) {}
        tts = null
        loadedEngine = null
        val dir = modelDir(engine).absolutePath
        val config = when (engine) {
            "kokoro" -> OfflineTtsConfig(
                model = OfflineTtsModelConfig(
                    kokoro = OfflineTtsKokoroModelConfig(
                        model = "$dir/model.onnx",
                        voices = "$dir/voices.bin",
                        tokens = "$dir/tokens.txt",
                        dataDir = "$dir/espeak-ng-data",
                    ),
                    numThreads = 4,
                    provider = "cpu",
                )
            )
            "supertonic" -> OfflineTtsConfig(
                model = OfflineTtsModelConfig(
                    supertonic = OfflineTtsSupertonicModelConfig(
                        durationPredictor = "$dir/duration_predictor.int8.onnx",
                        textEncoder = "$dir/text_encoder.int8.onnx",
                        vectorEstimator = "$dir/vector_estimator.int8.onnx",
                        vocoder = "$dir/vocoder.int8.onnx",
                        ttsJson = "$dir/tts.json",
                        unicodeIndexer = "$dir/unicode_indexer.bin",
                        voiceStyle = "$dir/voice.bin",
                    ),
                    numThreads = 4,
                    provider = "cpu",
                )
            )
            "zipvoice" -> OfflineTtsConfig(
                model = OfflineTtsModelConfig(
                    zipvoice = OfflineTtsZipVoiceModelConfig(
                        tokens = "$dir/tokens.txt",
                        encoder = "$dir/encoder.int8.onnx",
                        decoder = "$dir/decoder.int8.onnx",
                        vocoder = "$dir/vocos_24khz.onnx",
                        dataDir = "$dir/espeak-ng-data",
                        lexicon = "$dir/lexicon.txt",
                    ),
                    // Sandbox benchmark (sherpa 1.13.8, Lydia reference,
                    // test sentence, int8 distill): 2 threads generated in
                    // 4.6-4.9s vs 7.8s at 4 threads and 10.9s at 1 (steps=4
                    // run) — ORT intra-op scaling saturates and extra
                    // threads just contend with the producer/UI. 2 is the
                    // fastest sensible setting, not 4.
                    numThreads = 2,
                    provider = "cpu",
                )
            )
            else -> OfflineTtsConfig(
                model = OfflineTtsModelConfig(
                    vits = OfflineTtsVitsModelConfig(
                        model = "$dir/en_US-lessac-medium.onnx",
                        tokens = "$dir/tokens.txt",
                        dataDir = "$dir/espeak-ng-data",
                    ),
                    numThreads = 2,
                    provider = "cpu",
                )
            )
        }
        val created = try {
            OfflineTts(config = config)
        } catch (e: Throwable) {
            // Native creation failures (bad/incomplete model files) must
            // surface as a friendly error, never take the app down.
            throw IllegalStateException(
                "The ${spec.label} voice files look damaged. Delete it in " +
                    "Settings → Models & Voice → Local voices and download it again. (${e.message})"
            )
        }
        tts = created
        loadedEngine = engine
        return created
    }

    private fun splitSentences(text: String): List<String> {
        val parts = text.split(Regex("(?<=[.!?…])\\s+"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        // Keep chunks modest so the first audio starts quickly, splitting
        // long sentences at clause/word boundaries — never mid-word, which
        // garbles pronunciation and can swallow the tail of a chunk.
        val out = mutableListOf<String>()
        for (part in parts) {
            var rest = part
            while (rest.length > 220) {
                val window = rest.substring(0, 220)
                val cut = maxOf(
                    window.lastIndexOf(", "), window.lastIndexOf("; "),
                    window.lastIndexOf(" — "), window.lastIndexOf(' '),
                )
                if (cut < 80) break
                out.add(rest.substring(0, cut + 1).trim())
                rest = rest.substring(cut + 1).trim()
            }
            if (rest.isNotEmpty()) out.add(rest)
        }
        return if (out.isEmpty()) listOf(text) else out
    }

    /**
     * ZipVoice generates slower than real-time and NO sound plays until a
     * whole chunk finishes generating, so time-to-first-sound is the first
     * chunk's generation time. The first chunk is therefore the FIRST
     * SENTENCE ONLY (capped ~90 chars at a clause boundary) — sandbox:
     * generation time tracks chunk length, so a short first chunk is the
     * difference between sound in a few seconds and a long silent wait
     * that looks stuck. Later chunks merge up to ~160 chars; the producer
     * generates them while earlier audio plays.
     */
    private fun splitForZipVoice(text: String): List<String> {
        val sentences = splitSentences(text)
        if (sentences.isEmpty()) return listOf(text)
        val out = mutableListOf<String>()
        var first = sentences.first()
        if (first.length > 90) {
            val window = first.substring(0, 90)
            val cut = maxOf(
                window.lastIndexOf(", "), window.lastIndexOf("; "),
                window.lastIndexOf(" — "), window.lastIndexOf(' '),
            )
            if (cut >= 30) {
                out.add(first.substring(0, cut + 1).trim())
                first = first.substring(cut + 1).trim()
            }
        }
        if (first.isNotEmpty()) out.add(first)
        var cur = ""
        for (part in sentences.drop(1)) {
            cur = when {
                cur.isEmpty() -> part
                cur.length + 1 + part.length <= 160 -> "$cur $part"
                else -> { out.add(cur); part }
            }
        }
        if (cur.isNotEmpty()) out.add(cur)
        return if (out.isEmpty()) listOf(text) else out
    }

    private fun setSpeaking(value: Boolean, engine: String) {
        speaking = value
        val o = JSObject()
        o.put("speaking", value)
        o.put("engine", engine)
        notifyListeners("speakingState", o)
    }

    /**
     * Progress while a (slow) engine generates: phase "generating" per
     * chunk, then "playing" at first sound. The UI shows this with an
     * elapsed timer so a multi-second ZipVoice generation never looks
     * like a hang, and the JS inactivity timeout resets on each event.
     */
    private fun emitProgress(engine: String, phase: String, chunk: Int, chunks: Int, startedAtMs: Long) {
        val o = JSObject()
        o.put("speaking", true)
        o.put("engine", engine)
        o.put("phase", phase)
        o.put("chunk", chunk)
        o.put("chunks", chunks)
        o.put("elapsedMs", System.currentTimeMillis() - startedAtMs)
        notifyListeners("speakingState", o)
    }

    @PluginMethod
    fun speak(call: PluginCall) {
        val engine = call.getString("engine") ?: "piper"
        val text = call.getString("text")?.trim().orEmpty()
        val voice = call.getString("voice") ?: ""
        val speed = ((call.getDouble("speed") ?: 1.0).toFloat()).coerceIn(0.5f, 2f)
        if (text.isEmpty()) {
            call.resolve()
            return
        }
        val generation = speakGeneration.incrementAndGet()
        // The JS promise must settle promptly on cancel/timeout even though
        // a native generate() already running cannot be interrupted: the
        // consumer settles the call, then joins the producer in the
        // background (still holding synthLock, so no engine switch/delete
        // can free the model under it). Guard against double-settling.
        val callSettled = AtomicBoolean(false)
        fun settleResolve() { if (callSettled.compareAndSet(false, true)) call.resolve() }
        fun settleReject(msg: String) { if (callSettled.compareAndSet(false, true)) call.reject(msg) }
        val startedAtMs = System.currentTimeMillis()
        speakExecutor.execute {
            // Hold synthLock for the WHOLE speak (create + every generate +
            // playback). Engine switches, deletes and destroy wait their
            // turn instead of freeing the model mid-generate (native crash).
            synthLock.withLock {
                var track: AudioTrack? = null
                var producer: Thread? = null
                try {
                    // Queued behind a previous speak and already superseded
                    // (Stop / a newer speak): settle immediately instead of
                    // generating speech nobody will hear.
                    if (speakGeneration.get() != generation) {
                        settleResolve()
                        return@withLock
                    }
                    val synth = ensureEngine(engine)
                    // Cloning engines condition on the reference recording
                    // every utterance; load it once per speak, before
                    // generating. ZipVoice also needs the transcript.
                    val isCloneEngine = engine == "zipvoice"
                    val cloneRef = if (isCloneEngine) loadCloneReference(voice) else null
                    if (engine == "zipvoice" && cloneRef!!.third.isBlank()) {
                        throw IllegalStateException(
                            "ZipVoice needs the exact transcript of that recording — " +
                                "re-save the clone with what was said, word for word."
                        )
                    }
                    var sid = voice.toIntOrNull() ?: if (engine == "kokoro") 1 else 0
                    val speakers = try { synth.numSpeakers() } catch (_: Throwable) { 0 }
                    if (speakers > 0) sid = sid.coerceIn(0, speakers - 1) else sid = 0
                    val sampleRate = synth.sampleRate()
                    if (sampleRate !in 8000..96000) {
                        throw IllegalStateException("The local voice reported a bad sample rate ($sampleRate).")
                    }
                    val minBuf = AudioTrack.getMinBufferSize(
                        sampleRate,
                        AudioFormat.CHANNEL_OUT_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                    )
                    if (minBuf <= 0) throw IllegalStateException("Audio output isn't available right now.")
                    track = AudioTrack.Builder()
                        .setAudioAttributes(
                            AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                .build()
                        )
                        .setAudioFormat(
                            AudioFormat.Builder()
                                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                .setSampleRate(sampleRate)
                                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                                .build()
                        )
                        .setBufferSizeInBytes(maxOf(minBuf, sampleRate * 2 * if (isCloneEngine) 6 else 2)) // 6s cloning / 2s others: prebuffer headroom, underrun cushion
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .build()
                    if (track.state != AudioTrack.STATE_INITIALIZED) {
                        throw IllegalStateException("Audio output couldn't start.")
                    }
                    audioTrack = track
                    setSpeaking(true, engine)
                    val chunks = if (isCloneEngine) splitForZipVoice(text) else splitSentences(text)
                    emitProgress(engine, "generating", 1, chunks.size, startedAtMs)

                    // Producer synthesizes sentence N+1 while the player
                    // writes N. It is ALWAYS joined before this lock is
                    // released, even when interrupted.
                    // LinkedBlockingQueue FORBIDS null elements: put(null) throws NPE.
                    // That NPE escaped the producer thread uncaught and Android
                    // killed the whole app every time a local voice finished
                    // generating. Use an empty-array sentinel instead.
                    val queue = LinkedBlockingQueue<ShortArray>(4)
                    val doneSentinel = ShortArray(0)
                    val producerError = arrayOfNulls<Throwable>(1)
                    // Set when the consumer stops reading (write error /
                    // interrupt) so the producer never parks on a full
                    // queue while the consumer waits in join() — deadlock.
                    val consumerDone = AtomicBoolean(false)
                    producer = Thread {
                        try {
                            for ((chunkIndex, sentence) in chunks.withIndex()) {
                                if (speakGeneration.get() != generation) break
                                emitProgress(engine, "generating", chunkIndex + 1, chunks.size, startedAtMs)
                                val chunkStartedMs = System.currentTimeMillis()
                                val audio = if (engine == "zipvoice" && cloneRef != null) {
                                    // ZipVoice conditions on BOTH the
                                    // reference audio and its exact
                                    // transcript (sandbox: a mismatched
                                    // transcript truncated output to
                                    // 2.8s vs 6-7s matched). numSteps=3:
                                    // sandbox t2/ref9.6/test-sentence
                                    // generated in 6.1s vs 8.1s at the
                                    // example's 4 and 4.7s at 2, with
                                    // RMS/HF quality proxies close to 4
                                    // (2 was audibly thinner on paper:
                                    // RMS 0.100 vs 0.156). 3 is the
                                    // lowest step count that keeps the
                                    // voice full.
                                    synth.generateWithConfig(
                                        sentence,
                                        GenerationConfig(
                                            speed = speed,
                                            referenceAudio = cloneRef.first,
                                            referenceSampleRate = cloneRef.second,
                                            referenceText = cloneRef.third,
                                            numSteps = 3,
                                        ),
                                    )
                                } else if (engine == "supertonic") {
                                    // Supertonic takes its language via
                                    // GenerationConfig.extra.
                                    synth.generateWithConfig(
                                        sentence,
                                        GenerationConfig(
                                            speed = speed,
                                            sid = sid,
                                            numSteps = 5,
                                            extra = mapOf("lang" to "en"),
                                        ),
                                    )
                                } else {
                                    synth.generate(sentence, sid, speed)
                                }
                                Log.i(
                                    "LocalTts",
                                    "$engine chunk ${chunkIndex + 1}/${chunks.size} generated in " +
                                        "${System.currentTimeMillis() - chunkStartedMs}ms " +
                                        "(${(audio.samples.size * 1000L) / maxOf(1, audio.sampleRate)}ms audio)",
                                )
                                if (audio.samples.isEmpty()) {
                                    throw IllegalStateException(
                                        "ZipVoice generated no audio — the recording and its " +
                                            "transcript may not match. Re-import with the exact words."
                                    )
                                }
                                val pcm = ShortArray(audio.samples.size)
                                for (i in audio.samples.indices) {
                                    val v = audio.samples[i].coerceIn(-1f, 1f)
                                    pcm[i] = (v * 32767f).toInt().toShort()
                                }
                                // Offer with timeout so Stop can never
                                // leave the producer parked on a full queue.
                                while (pcm.isNotEmpty() &&
                                    speakGeneration.get() == generation &&
                                    !consumerDone.get() &&
                                    !queue.offer(pcm, 200, TimeUnit.MILLISECONDS)
                                ) { /* wait for consumer / interrupt */ }
                            }
                        } catch (e: Throwable) {
                            producerError[0] = e
                        } finally {
                            // Sentinel must always land while the consumer
                            // is still reading, even if the queue is full:
                            // make room rather than block forever. If the
                            // consumer already stopped, nobody needs it.
                            while (!consumerDone.get() &&
                                !queue.offer(doneSentinel, 200, TimeUnit.MILLISECONDS)
                            ) queue.poll()
                        }
                    }
                    producer.setUncaughtExceptionHandler { _, e ->
                        Log.e("LocalTts", "producer thread failed", e)
                        producerError[0] = e
                    }
                    producer.start()

                    // Consumer: write every produced frame to the track.
                    // write() returns once samples are COPIED INTO the
                    // track buffer, not when they have been heard — so
                    // finishing here does not mean the speech is done.
                    // framesWritten is the contract the drain-wait below
                    // holds the track to.
                    //
                    // Playback starts on the FIRST generated chunk. The
                    // old 3s prebuffer added its whole wait on top of a
                    // slow ZipVoice generation before any sound; with the
                    // first chunk now one short sentence, playing it as
                    // soon as it exists is the fastest first sound, and
                    // the producer generates chunk N+1 while N plays.
                    //
                    // Writes are NON-BLOCKING: a blocking MODE_STREAM
                    // write() on a full/paused track can park forever
                    // (Stop pauses the track), which no generation check
                    // can interrupt. Non-blocking + poll keeps cancel and
                    // the stall timeout below always reachable.
                    var framesWritten = 0L
                    var writeError: String? = null
                    var playing = false
                    var timedOut = false
                    var lastChunkAtMs = System.currentTimeMillis()
                    // Generation stall limits: no first chunk in 45s (or
                    // no next chunk in 75s once speaking) means something
                    // is wedged — reject with a friendly error so the
                    // voice chain falls through to the next lane instead
                    // of "generating" for minutes. Sandbox generation is
                    // single-digit seconds per chunk; these limits are
                    // generous headroom, not the expected path.
                    val firstChunkTimeoutMs = 45_000L
                    val nextChunkTimeoutMs = 75_000L

                    fun writeChunk(pcm: ShortArray): Boolean {
                        var offset = 0
                        while (offset < pcm.size && speakGeneration.get() == generation) {
                            val written = track.write(
                                pcm, offset, pcm.size - offset,
                                AudioTrack.WRITE_NON_BLOCKING,
                            )
                            when {
                                written > 0 -> {
                                    offset += written
                                    framesWritten += written
                                }
                                written == 0 -> Thread.sleep(10) // buffer full; playback drains it
                                else -> {
                                    // Never silently drop the rest of a sentence.
                                    writeError = "Audio output stopped (code $written)."
                                    return false
                                }
                            }
                        }
                        return speakGeneration.get() == generation
                    }

                    while (speakGeneration.get() == generation) {
                        // Poll (not take) so Stop interrupts promptly even
                        // while the engine is still generating chunk one.
                        val pcm = queue.poll(200, TimeUnit.MILLISECONDS)
                        if (pcm == null) {
                            val stallMs = System.currentTimeMillis() - lastChunkAtMs
                            val limit = if (framesWritten == 0L) firstChunkTimeoutMs else nextChunkTimeoutMs
                            if (stallMs > limit) {
                                timedOut = true
                                break
                            }
                            continue
                        }
                        if (pcm.isEmpty()) break // done sentinel: producer finished
                        lastChunkAtMs = System.currentTimeMillis()
                        if (!playing) {
                            track.play()
                            playing = true
                            emitProgress(engine, "playing", 1, chunks.size, startedAtMs)
                        }
                        if (!writeChunk(pcm)) break
                        if (writeError != null) break
                    }
                    // Consumer is done reading (finished, interrupted, or
                    // write error): release the producer from any queue
                    // wait before joining it.
                    consumerDone.set(true)
                    val interrupted = speakGeneration.get() != generation
                    if (timedOut || interrupted || writeError != null) {
                        // Settle the JS promise NOW: a native generate()
                        // already running cannot be interrupted, and making
                        // the UI wait for producer.join() is exactly how
                        // cancel/timeout used to hang for minutes. The
                        // producer is still joined below, before the lock
                        // is released, so the model is never freed or
                        // reused under a running generate().
                        when {
                            timedOut -> settleReject(
                                "The cloned voice is taking too long to generate on this " +
                                    "phone, so I stopped it and switched voices. Try again, " +
                                    "or pick Kokoro/Supertonic for everyday replies."
                            )
                            interrupted -> settleResolve() // stopped on purpose
                            else -> settleReject(writeError!!)
                        }
                        if (timedOut) {
                            // Stop the producer after its current chunk and
                            // silence anything buffered.
                            speakGeneration.incrementAndGet()
                            try { track.pause() } catch (_: Throwable) {}
                            try { track.flush() } catch (_: Throwable) {}
                        }
                    }
                    // Never release the lock (or the track) while generate()
                    // may still be running in the producer.
                    producer.join()

                    if (!callSettled.get() && writeError == null && framesWritten > 0) {
                        // Drain: wait until the playback head has actually
                        // played every written frame. Releasing/flushing
                        // before this point discards whatever is still in
                        // the buffer — that was the cut-off ending. If the
                        // head stops advancing (track wedged/paused by the
                        // system), give up instead of waiting forever.
                        var lastHead = -1L
                        var headStalledSinceMs = System.currentTimeMillis()
                        while (speakGeneration.get() == generation &&
                            track.playbackHeadPosition.toLong() < framesWritten
                        ) {
                            val head = track.playbackHeadPosition.toLong()
                            if (head != lastHead) {
                                lastHead = head
                                headStalledSinceMs = System.currentTimeMillis()
                            } else if (System.currentTimeMillis() - headStalledSinceMs > 3_000) {
                                writeError = "Audio output stalled."
                                break
                            }
                            Thread.sleep(20)
                        }
                    }

                    when {
                        callSettled.get() -> Unit // cancel/timeout/write-error already settled above
                        speakGeneration.get() != generation -> settleResolve() // interrupted during drain
                        framesWritten == 0L -> {
                            val why = producerError[0]?.message
                            settleReject(
                                if (why.isNullOrBlank()) "The local voice couldn't generate speech."
                                else "The local voice couldn't generate speech: $why"
                            )
                        }
                        writeError != null -> settleReject(writeError!!)
                        else -> settleResolve()
                    }
                } catch (e: Throwable) {
                    settleReject(e.message ?: "Local voice failed.")
                    try { producer?.join() } catch (_: Throwable) {}
                } finally {
                    setSpeaking(false, engine)
                    // Flush ONLY on explicit interrupt: flushing after a
                    // natural finish throws away buffered, unplayed audio.
                    if (speakGeneration.get() != generation) {
                        try { track?.pause() } catch (_: Throwable) {}
                        try { track?.flush() } catch (_: Throwable) {}
                    } else {
                        try { track?.stop() } catch (_: Throwable) {}
                    }
                    try { track?.release() } catch (_: Throwable) {}
                    if (audioTrack === track) audioTrack = null
                }
            }
        }
    }


    /* ---------------- Voice clones (ZipVoice) ----------------
     * A clone is a reference WAV + transcript stored app-private under
     * local-tts/clones/. The recording never leaves the phone; ZipVoice
     * conditions on it at generate time. Index is clones.json. */

    private fun clonesDir() = File(context.filesDir, "local-tts/clones")
    private fun clonesIndex() = File(clonesDir(), "clones.json")

    @Synchronized
    private fun readClones(): List<JSONObject> {
        val f = clonesIndex()
        if (!f.exists()) return emptyList()
        return try {
            val arr = JSONArray(f.readText())
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                // Drop index entries whose recording is gone.
                if (File(clonesDir(), "${o.optString("id")}.wav").length() > 0) o else null
            }
        } catch (_: Throwable) {
            emptyList()
        }
    }

    @Synchronized
    private fun writeClones(clones: List<JSONObject>) {
        clonesDir().mkdirs()
        val arr = JSONArray()
        clones.forEach { arr.put(it) }
        clonesIndex().writeText(arr.toString())
    }

    private fun cloneToJs(o: JSONObject): JSObject {
        val ret = JSObject()
        ret.put("id", o.optString("id"))
        ret.put("name", o.optString("name"))
        ret.put("transcript", o.optString("transcript"))
        ret.put("durationSec", o.optDouble("durationSec", 0.0))
        ret.put("createdAt", o.optLong("createdAt", 0L))
        return ret
    }

    @PluginMethod
    fun listClones(call: PluginCall) {
        val arr = JSArray()
        readClones().forEach { arr.put(cloneToJs(it)) }
        val ret = JSObject()
        ret.put("clones", arr)
        call.resolve(ret)
    }

    @PluginMethod
    fun saveClone(call: PluginCall) {
        val name = call.getString("name")?.trim().orEmpty()
        val transcript = call.getString("transcript")?.trim().orEmpty()
        val wavBase64 = call.getString("wavBase64").orEmpty()
        if (name.isEmpty()) { call.reject("Give the cloned voice a name first."); return }
        if (wavBase64.isEmpty()) { call.reject("No recording to save — record the voice first."); return }
        ioExecutor.execute {
            try {
                val bytes = Base64.decode(wavBase64, Base64.DEFAULT)
                // Validate before saving: a corrupt/short reference makes
                // ZipVoice produce garbage or fail natively.
                val (samples, sampleRate) = parseWav(bytes)
                val durationSec = samples.size.toDouble() / sampleRate
                if (durationSec < 4.0) {
                    call.reject("That recording is too short (${"%.1f".format(durationSec)}s) — record at least 5 seconds of clear speech.")
                    return@execute
                }
                if (durationSec > 35.0) {
                    call.reject("That recording is too long — keep clones to 30 seconds or less.")
                    return@execute
                }
                val id = "clone-" + System.currentTimeMillis().toString(36)
                clonesDir().mkdirs()
                File(clonesDir(), "$id.wav").writeBytes(bytes)
                val entry = JSONObject()
                entry.put("id", id)
                entry.put("name", name.take(60))
                entry.put("transcript", transcript.take(1000))
                entry.put("durationSec", durationSec)
                entry.put("createdAt", System.currentTimeMillis())
                writeClones(readClones() + entry)
                val ret = JSObject()
                ret.put("clone", cloneToJs(entry))
                call.resolve(ret)
            } catch (e: Throwable) {
                call.reject(e.message ?: "Couldn't save that voice clone.")
            }
        }
    }

    @PluginMethod
    fun deleteClone(call: PluginCall) {
        val id = call.getString("id").orEmpty()
        ioExecutor.execute {
            File(clonesDir(), "$id.wav").delete()
            writeClones(readClones().filter { it.optString("id") != id })
            call.resolve()
        }
    }

    /**
     * Parse a PCM16 WAV (mono or stereo) into mono float samples in [-1, 1]
     * plus its sample rate — the shape ZipVoice's referenceAudio wants.
     * Throws with a plain message on anything else.
     */
    private fun parseWav(bytes: ByteArray): Pair<FloatArray, Int> {
        if (bytes.size < 44) throw IllegalArgumentException("That recording file is too small to be audio.")
        val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        fun tag(off: Int) = String(bytes, off, 4, Charsets.US_ASCII)
        if (tag(0) != "RIFF" || tag(8) != "WAVE") {
            throw IllegalArgumentException("That recording isn't a WAV file.")
        }
        var channels = 0
        var sampleRate = 0
        var bitsPerSample = 0
        var audioFormat = 0
        var dataOff = -1
        var dataLen = 0
        var off = 12
        while (off + 8 <= bytes.size) {
            val chunkId = tag(off)
            val chunkSize = buf.getInt(off + 4)
            if (chunkSize < 0 || off + 8 + chunkSize > bytes.size + 1) break
            when (chunkId) {
                "fmt " -> {
                    audioFormat = buf.getShort(off + 8).toInt()
                    channels = buf.getShort(off + 10).toInt()
                    sampleRate = buf.getInt(off + 12)
                    bitsPerSample = buf.getShort(off + 22).toInt()
                }
                "data" -> {
                    dataOff = off + 8
                    dataLen = minOf(chunkSize, bytes.size - dataOff)
                }
            }
            off += 8 + chunkSize + (chunkSize % 2)
        }
        if (dataOff < 0 || channels !in 1..2 || sampleRate !in 8000..96000 ||
            bitsPerSample != 16 || audioFormat != 1
        ) {
            throw IllegalArgumentException("That recording isn't supported audio (need 16-bit WAV).")
        }
        val frames = dataLen / (2 * channels)
        val samples = FloatArray(frames)
        for (i in 0 until frames) {
            var sum = 0
            for (ch in 0 until channels) {
                sum += buf.getShort(dataOff + (i * channels + ch) * 2).toInt()
            }
            samples[i] = (sum.toFloat() / channels) / 32768f
        }
        return samples to sampleRate
    }

    /**
     * Load a saved clone's reference audio + transcript for ZipVoice.
     * The audio must match the transcript word for word, so NO window
     * trim — only peak normalization, which doesn't change what was said
     * (a quiet reference otherwise produces quiet, rough output).
     */
    private fun loadCloneReference(cloneId: String): Triple<FloatArray, Int, String> {
        val entry = readClones().firstOrNull { it.optString("id") == cloneId }
            ?: throw IllegalStateException(
                "No cloned voice picked yet — record one in Settings → Models & Voice → Local voices."
            )
        val wav = File(clonesDir(), "$cloneId.wav")
        if (wav.length() == 0L) {
            throw IllegalStateException("That cloned voice's recording is missing — record it again.")
        }
        val (samples, sampleRate) = parseWav(wav.readBytes())
        var peak = 0f
        for (v in samples) peak = maxOf(peak, kotlin.math.abs(v))
        val normalized = if (peak in 0.001f..0.89f) {
            val gain = minOf(0.89f / peak, 4f)
            FloatArray(samples.size) { (samples[it] * gain).coerceIn(-1f, 1f) }
        } else samples
        val (prepared, transcript) = trimReferenceForZipVoice(
            normalized, sampleRate, entry.optString("transcript")
        )
        return Triple(prepared, sampleRate, transcript)
    }

    /**
     * ZipVoice re-processes the whole reference for EVERY chunk, and no
     * audio exists until a chunk finishes generating — sandbox-measured
     * (sherpa-onnx 1.13.8, Lydia reference): a 28.5s reference took
     * 27-44s of silence before the first sound; ~9.6s took ~6-10s and a
     * 6s reference 8.5s at steps=4 (less at steps=3), same output
     * quality. That dead silence is why the clone test "didn't work" and
     * then looked stuck. So cap long references at ~8s, cut in the
     * silence gap nearest 8s (a sentence boundary), and trim the
     * transcript to the matching whole sentences. Short references pass
     * through untouched. Runs at speak time, so existing clones get
     * faster without re-importing.
     */
    private fun trimReferenceForZipVoice(
        samples: FloatArray,
        sampleRate: Int,
        transcript: String,
    ): Pair<FloatArray, String> {
        val durationSec = samples.size.toDouble() / sampleRate
        if (durationSec <= 10.0 || transcript.isBlank()) return samples to transcript

        // Find the silence gap (>=250ms) whose centre is nearest the 8s
        // target within 5-11s: a sentence boundary near the cap. (Nearest,
        // not longest — the longest gap in the old 6-14s window kept
        // ~10s+ references and the extra seconds are re-processed on
        // every chunk.)
        val frame = maxOf(1, sampleRate / 50) // 20ms frames
        var bestCut = -1
        var bestDistance = Double.MAX_VALUE
        var gapStart = -1
        var i = 0
        while (i + frame <= samples.size) {
            var sumSq = 0.0
            for (j in i until i + frame) {
                val v = samples[j].toDouble()
                sumSq += v * v
            }
            val rms = kotlin.math.sqrt(sumSq / frame)
            if (rms < 0.01) {
                if (gapStart < 0) gapStart = i
            } else {
                if (gapStart >= 0) {
                    val gapLen = i - gapStart
                    val centreSec = (gapStart + gapLen / 2).toDouble() / sampleRate
                    val distance = kotlin.math.abs(centreSec - 8.0)
                    if (gapLen >= sampleRate / 4 && centreSec in 5.0..11.0 && distance < bestDistance) {
                        bestDistance = distance
                        bestCut = gapStart + gapLen / 2
                    }
                    gapStart = -1
                }
            }
            i += frame
        }
        val cut = if (bestCut > 0) bestCut else minOf(samples.size, sampleRate * 8)
        val cutFraction = cut.toDouble() / samples.size

        // Keep the whole sentences whose share of the transcript best
        // matches the share of audio kept (speaking rate is roughly
        // uniform; the silence cut keeps both sides sentence-aligned).
        val sentences = transcript.split(Regex("(?<=[.!?…])\\s+"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        if (sentences.size < 2) return samples.copyOfRange(0, cut) to transcript
        val totalChars = sentences.sumOf { it.length }.toDouble()
        var bestCount = 1
        var bestDiff = Double.MAX_VALUE
        var cumChars = 0
        for (k in 1 until sentences.size) {
            cumChars += sentences[k - 1].length
            val diff = kotlin.math.abs(cumChars / totalChars - cutFraction)
            if (diff < bestDiff) {
                bestDiff = diff
                bestCount = k
            }
        }
        return samples.copyOfRange(0, cut) to sentences.take(bestCount).joinToString(" ")
    }

    private fun stopSpeakingInternal() {
        speakGeneration.incrementAndGet()
        try {
            audioTrack?.pause()
            audioTrack?.flush()
        } catch (_: Exception) {
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        stopSpeakingInternal()
        call.resolve()
    }

    override fun handleOnDestroy() {
        stopSpeakingInternal()
        // Only free if no speak() is mid-generate; otherwise the process is
        // going away anyway and freeing under generate() would crash it.
        if (synthLock.tryLock()) {
            try {
                try { tts?.free() } catch (_: Throwable) {}
                tts = null
                loadedEngine = null
            } finally {
                synthLock.unlock()
            }
        }
        super.handleOnDestroy()
    }
}

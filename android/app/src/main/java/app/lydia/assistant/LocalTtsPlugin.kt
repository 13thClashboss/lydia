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
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsKokoroModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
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
 * Local neural voices (Kokoro-82M + Piper) via sherpa-onnx — free, unlimited,
 * offline, no key and no quota. Models are downloaded on demand from the
 * official sherpa-onnx GitHub releases (never bundled in the APK), extracted
 * into app-private storage, and spoken sentence-by-sentence through an
 * AudioTrack so Kokoro starts talking fast instead of generating the whole
 * reply first.
 */
@CapacitorPlugin(name = "LocalTts")
class LocalTtsPlugin : Plugin() {

    private data class EngineSpec(
        val id: String,
        val label: String,
        val url: String,
        val archiveBytes: Long,
        /** Files that must exist after extraction for the model to count as ready. */
        val required: List<String>,
    )

    private val engines = mapOf(
        "piper" to EngineSpec(
            id = "piper",
            label = "Piper (fast, small)",
            url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-lessac-medium.tar.bz2",
            archiveBytes = 67_230_653L,
            required = listOf("en_US-lessac-medium.onnx", "tokens.txt", "espeak-ng-data"),
        ),
        "kokoro" to EngineSpec(
            id = "kokoro",
            label = "Kokoro (best quality)",
            url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-en-v0_19.tar.bz2",
            archiveBytes = 103_248_205L,
            required = listOf("model.int8.onnx", "voices.bin", "tokens.txt", "espeak-ng-data"),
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

    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val speakExecutor = Executors.newSingleThreadExecutor()
    private val downloadCancelled = AtomicBoolean(false)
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
        val espeak = File(dir, "espeak-ng-data")
        val espeakOk = File(espeak, "phondata").length() > 0 &&
            File(espeak, "phonindex").length() > 0
        return filesOk && espeakOk
    }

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
            o.put("downloadedBytes", dirBytes(modelDir(spec.id)) + partFile(spec.id).length())
            o.put("sizeBytes", spec.archiveBytes)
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
        if (engine == "kokoro") {
            for ((sid, name) in kokoroVoices) {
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
        o.put("percent", if (total > 0) ((done * 100) / total).toInt().coerceIn(0, 100) else 0)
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
        downloadCancelled.set(false)
        ioExecutor.execute {
            try {
                downloadArchive(spec)
                if (downloadCancelled.get()) {
                    call.reject("Download cancelled — tap download to resume where it left off.")
                    return@execute
                }
                progress(spec.id, "extracting", spec.archiveBytes, spec.archiveBytes)
                extractArchive(spec)
                archiveFile(spec.id).delete()
                if (!isDownloaded(spec)) {
                    throw IllegalStateException("The voice files didn't unpack correctly. Delete it and download again.")
                }
                progress(spec.id, "done", spec.archiveBytes, spec.archiveBytes)
                val ret = JSObject()
                ret.put("engine", spec.id)
                ret.put("alreadyDownloaded", false)
                call.resolve(ret)
            } catch (e: Throwable) {
                call.reject(e.message ?: "Voice download failed.")
            }
        }
    }

    /** Download with HTTP Range resume into a .part file, then rename. */
    private fun downloadArchive(spec: EngineSpec) {
        val part = partFile(spec.id)
        part.parentFile?.mkdirs()
        var existing = if (part.exists()) part.length() else 0L
        if (existing >= spec.archiveBytes) {
            part.renameTo(archiveFile(spec.id))
            return
        }
        // Follow redirects by hand: HttpURLConnection drops the Range header
        // on auto-redirect, which would silently restart a resumed download.
        var url = spec.url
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
        val total = if (conn.contentLengthLong > 0) existing + conn.contentLengthLong else spec.archiveBytes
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
                        progress(spec.id, "downloading", done, total)
                    }
                }
                progress(spec.id, "downloading", done, total)
            }
        }
        if (part.length() < spec.archiveBytes / 2) {
            throw IllegalStateException("Download came up short — tap download to resume it.")
        }
        val archive = archiveFile(spec.id)
        archive.delete()
        if (!part.renameTo(archive)) {
            part.copyTo(archive, overwrite = true)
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
                // Strip the archive's top-level folder (e.g. kokoro-int8-en-v0_19/).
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
            throw IllegalStateException("${spec.label} isn't downloaded yet — get it in Settings → Models & Voice → Local voices.")
        }
        if (loadedEngine == engine && tts != null) return tts!!
        try { tts?.free() } catch (_: Throwable) {}
        tts = null
        loadedEngine = null
        val dir = modelDir(engine).absolutePath
        val config = if (engine == "kokoro") {
            OfflineTtsConfig(
                model = OfflineTtsModelConfig(
                    kokoro = OfflineTtsKokoroModelConfig(
                        model = "$dir/model.int8.onnx",
                        voices = "$dir/voices.bin",
                        tokens = "$dir/tokens.txt",
                        dataDir = "$dir/espeak-ng-data",
                    ),
                    numThreads = 4,
                    provider = "cpu",
                )
            )
        } else {
            OfflineTtsConfig(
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
        // Keep chunks modest so the first audio starts quickly.
        val out = mutableListOf<String>()
        for (part in parts) {
            if (part.length <= 220) out.add(part)
            else part.chunked(220).forEach { out.add(it) }
        }
        return if (out.isEmpty()) listOf(text) else out
    }

    private fun setSpeaking(value: Boolean, engine: String) {
        speaking = value
        val o = JSObject()
        o.put("speaking", value)
        o.put("engine", engine)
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
        speakExecutor.execute {
            // Hold synthLock for the WHOLE speak (create + every generate +
            // playback). Engine switches, deletes and destroy wait their
            // turn instead of freeing the model mid-generate (native crash).
            synthLock.withLock {
                var track: AudioTrack? = null
                var producer: Thread? = null
                try {
                    val synth = ensureEngine(engine)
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
                        .setBufferSizeInBytes(maxOf(minBuf, sampleRate))
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .build()
                    if (track.state != AudioTrack.STATE_INITIALIZED) {
                        throw IllegalStateException("Audio output couldn't start.")
                    }
                    audioTrack = track
                    track.play()
                    setSpeaking(true, engine)

                    // Producer synthesizes sentence N+1 while the player
                    // writes N. It is ALWAYS joined before this lock is
                    // released, even when interrupted.
                    // LinkedBlockingQueue FORBIDS null elements: put(null) throws NPE.
                    // That NPE escaped the producer thread uncaught and Android
                    // killed the whole app every time a local voice finished
                    // generating. Use an empty-array sentinel instead.
                    val queue = LinkedBlockingQueue<ShortArray>()
                    val doneSentinel = ShortArray(0)
                    val producerError = arrayOfNulls<Throwable>(1)
                    producer = Thread {
                        try {
                            for (sentence in splitSentences(text)) {
                                if (speakGeneration.get() != generation) break
                                val audio = synth.generate(sentence, sid, speed)
                                val pcm = ShortArray(audio.samples.size)
                                for (i in audio.samples.indices) {
                                    val v = audio.samples[i].coerceIn(-1f, 1f)
                                    pcm[i] = (v * 32767f).toInt().toShort()
                                }
                                if (pcm.isNotEmpty()) queue.put(pcm)
                            }
                        } catch (e: Throwable) {
                            producerError[0] = e
                        } finally {
                            queue.put(doneSentinel)
                        }
                    }
                    producer.setUncaughtExceptionHandler { _, e ->
                        Log.e("LocalTts", "producer thread failed", e)
                        producerError[0] = e
                    }
                    producer.start()

                    var producedAny = false
                    while (true) {
                        if (speakGeneration.get() != generation) break
                        // Poll (not take) so Stop interrupts promptly even
                        // while Kokoro is still generating sentence one.
                        val pcm = queue.poll(200, TimeUnit.MILLISECONDS)
                        if (pcm == null) {
                            if (!producer.isAlive && queue.isEmpty()) break
                            continue
                        }
                        if (pcm.isEmpty()) break // done sentinel
                        producedAny = true
                        var offset = 0
                        while (offset < pcm.size && speakGeneration.get() == generation) {
                            val written = track.write(pcm, offset, pcm.size - offset)
                            if (written <= 0) break
                            offset += written
                        }
                    }
                    // Never release the lock (or the track) while generate()
                    // may still be running in the producer.
                    producer.join()
                    if (!producedAny && speakGeneration.get() == generation) {
                        val why = producerError[0]?.message
                        call.reject(
                            if (why.isNullOrBlank()) "The local voice couldn't generate speech."
                            else "The local voice couldn't generate speech: $why"
                        )
                    } else {
                        call.resolve()
                    }
                } catch (e: Throwable) {
                    try { producer?.join() } catch (_: Throwable) {}
                    call.reject(e.message ?: "Local voice failed.")
                } finally {
                    setSpeaking(false, engine)
                    try { track?.pause() } catch (_: Throwable) {}
                    try { track?.flush() } catch (_: Throwable) {}
                    try { track?.release() } catch (_: Throwable) {}
                    if (audioTrack === track) audioTrack = null
                }
            }
        }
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

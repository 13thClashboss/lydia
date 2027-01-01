package app.lydia.assistant

import android.util.Base64
import android.util.Log
import com.getcapacitor.Plugin
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineWhisperModelConfig
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * On-device Whisper voice-in (Wispr Flow style) via sherpa-onnx.
 *
 * The app already ships sherpa-onnx for local voices, so the same native
 * runtime runs Whisper tiny.en completely offline, with no key, no quota
 * and no audio leaving the phone. The model is downloaded on demand from
 * the official sherpa-onnx release (never bundled in the APK) and unpacked
 * into app-private storage. JS captures 16 kHz mono PCM through the mic and
 * sends it here; the transcripts get the same Wispr cleanup as every other
 * voice surface.
 */
@CapacitorPlugin(name = "Whisper")
class WhisperPlugin : Plugin() {

    companion object {
        private const val TAG = "Whisper"
        private const val ID = "whisper"
        private const val URL =
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.en.tar.bz2"
        private const val ARCHIVE_BYTES = 118_071_777L
        private const val LABEL = "Whisper voice-in (on-device)"
        private val REQUIRED = listOf(
            "tiny.en-encoder.int8.onnx",
            "tiny.en-decoder.int8.onnx",
            "tiny.en-tokens.txt",
        )
        val ioExecutor = Executors.newSingleThreadExecutor()
        val downloadCancelled = AtomicBoolean(false)
        @Volatile var downloading = false
        @Volatile var downloadPercent = 0
        @Volatile var downloadPhase = ""
    }

    /** Serializes engine load / decode / free (native use-after-free guard). */
    private val lock = Any()
    private var recognizer: OfflineRecognizer? = null

    private fun modelDir() = File(context.filesDir, "whisper/model")
    private fun archiveFile() = File(context.filesDir, "whisper/model.tar.bz2")
    private fun partFile() = File(context.filesDir, "whisper/model.tar.bz2.part")

    private fun isDownloaded(): Boolean = REQUIRED.all { name ->
        val f = File(modelDir(), name)
        f.isFile && f.length() > 0
    }

    private fun ensureRecognizer(): OfflineRecognizer {
        synchronized(lock) {
            recognizer?.let { return it }
            if (!isDownloaded()) {
                throw IllegalStateException(
                    "The Whisper voice-in model is not downloaded yet. " +
                        "Download it in Settings → Models & Voice → Voice in (one time, free)."
                )
            }
            val dir = modelDir()
            val config = OfflineRecognizerConfig(
                featConfig = FeatureConfig(sampleRate = 16000, featureDim = 80),
                modelConfig = OfflineModelConfig(
                    whisper = OfflineWhisperModelConfig(
                        encoder = File(dir, "tiny.en-encoder.int8.onnx").absolutePath,
                        decoder = File(dir, "tiny.en-decoder.int8.onnx").absolutePath,
                        language = "en",
                        task = "transcribe",
                    ),
                    tokens = File(dir, "tiny.en-tokens.txt").absolutePath,
                    numThreads = 2,
                    provider = "cpu",
                    debug = false,
                ),
                decodingMethod = "greedy_search",
            )
            val created = try {
                OfflineRecognizer(config = config)
            } catch (e: Throwable) {
                throw IllegalStateException(
                    "The Whisper model files look damaged. Delete it in Settings and download it again. (${e.message})"
                )
            }
            recognizer = created
            return created
        }
    }

    private fun releaseRecognizer() {
        synchronized(lock) {
            try {
                recognizer?.release()
            } catch (_: Throwable) {
            }
            recognizer = null
        }
    }

    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(
            JSObject()
                .put("ready", isDownloaded())
                .put("downloading", downloading)
                .put("percent", if (downloading) downloadPercent else 0)
                .put("phase", if (downloading) downloadPhase else "")
                .put("sizeBytes", ARCHIVE_BYTES)
                .put("requiresDownload", !isDownloaded()),
        )
    }

    @PluginMethod
    fun download(call: PluginCall) {
        if (isDownloaded()) {
            call.resolve(JSObject().put("ready", true).put("alreadyDownloaded", true))
            return
        }
        if (downloading) {
            call.reject("A Whisper download is already running — it keeps going in the background.")
            return
        }
        downloadCancelled.set(false)
        downloading = true
        downloadPercent = 0
        downloadPhase = "downloading"
        val appContext = context.applicationContext
        DownloadService.begin(appContext, ID, LABEL)
        ioExecutor.execute {
            try {
                downloadToFile()
                if (downloadCancelled.get()) {
                    call.reject("Download cancelled — tap download to resume.")
                    return@execute
                }
                downloadPhase = "extracting"
                DownloadService.update(appContext, ID, 96, "extracting")
                extractArchive()
                archiveFile().delete()
                if (!isDownloaded()) {
                    throw IllegalStateException("The Whisper files didn't unpack correctly. Delete and try again.")
                }
                downloadPhase = "done"
                downloadPercent = 100
                call.resolve(JSObject().put("ready", true).put("alreadyDownloaded", false))
            } catch (e: Throwable) {
                call.reject(e.message ?: "Whisper download failed.")
            } finally {
                downloading = false
                downloadPhase = ""
                DownloadService.finish(appContext, ID)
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
        ioExecutor.execute {
            releaseRecognizer()
            modelDir().deleteRecursively()
            archiveFile().delete()
            partFile().delete()
            call.resolve(JSObject().put("ready", false))
        }
    }

    /**
     * Transcribe one utterance. `pcm` is base64 of 16-bit little-endian mono
     * PCM (16000 Hz from the mic). Returns "" for silence.
     */
    @PluginMethod
    fun transcribe(call: PluginCall) {
        val b64 = call.getString("pcm")?.takeIf { it.isNotBlank() }
            ?: return call.reject("transcribe needs pcm audio.")
        val sampleRate = (call.getInt("sampleRate") ?: 16000).coerceIn(8000, 48000)
        ioExecutor.execute {
            try {
                val bytes = Base64.decode(b64, Base64.DEFAULT)
                val count = bytes.size / 2
                if (count < 800) {
                    call.resolve(JSObject().put("text", ""))
                    return@execute
                }
                val samples = FloatArray(count)
                for (i in 0 until count) {
                    val lo = bytes[i * 2].toInt() and 0xff
                    val hi = bytes[i * 2 + 1].toInt()
                    samples[i] = (((hi shl 8) or lo).toShort()).toFloat() / 32768f
                }
                val text = synchronized(lock) {
                    val rec = ensureRecognizer()
                    val stream = rec.createStream()
                    try {
                        stream.acceptWaveform(samples, sampleRate)
                        rec.decode(stream)
                        rec.getResult(stream).text.trim()
                    } finally {
                        try {
                            stream.release()
                        } catch (_: Throwable) {
                        }
                    }
                }
                call.resolve(JSObject().put("text", text))
            } catch (e: Throwable) {
                Log.w(TAG, "transcribe failed: ${e.message}")
                call.reject("Whisper transcription failed: ${e.message}")
            }
        }
    }

    /* ---------------- Download / unpack ---------------- */

    private fun progress(phase: String, done: Long) {
        val percent = ((done.coerceAtMost(ARCHIVE_BYTES) * 100) / ARCHIVE_BYTES).toInt().coerceIn(0, 100)
        downloadPercent = percent
        downloadPhase = phase
        DownloadService.update(context.applicationContext, ID, percent, phase)
    }

    private fun downloadToFile() {
        val part = partFile()
        val dest = archiveFile()
        part.parentFile?.mkdirs()
        var existing = if (part.exists()) part.length() else 0L
        if (existing > ARCHIVE_BYTES) {
            part.delete()
            existing = 0
        }
        if (existing == ARCHIVE_BYTES) {
            dest.delete()
            if (!part.renameTo(dest)) {
                part.copyTo(dest, overwrite = true)
                part.delete()
            }
            return
        }
        var url = URL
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
        if (code == HttpURLConnection.HTTP_OK && existing > 0) existing = 0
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
                        progress("downloading", done)
                    }
                }
                progress("downloading", done)
            }
        }
        if (part.length() < ARCHIVE_BYTES / 2) {
            throw IllegalStateException("Download came up short — tap download to resume it.")
        }
        dest.delete()
        if (!part.renameTo(dest)) {
            part.copyTo(dest, overwrite = true)
            part.delete()
        }
    }

    /** Unpack the .tar.bz2, stripping the single top-level folder. */
    private fun extractArchive() {
        val dest = modelDir()
        dest.deleteRecursively()
        dest.mkdirs()
        val destCanonical = dest.canonicalPath
        TarArchiveInputStream(
            BZip2CompressorInputStream(BufferedInputStream(FileInputStream(archiveFile())))
        ).use { tar ->
            var entry = tar.nextEntry
            while (entry != null) {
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
        // Keep only what the recognizer needs; drop the fp32 copies and test
        // recordings so the model does not waste hundreds of MB.
        File(dest, "test_wavs").deleteRecursively()
        File(dest, "tiny.en-encoder.onnx").delete()
        File(dest, "tiny.en-decoder.onnx").delete()
    }
}

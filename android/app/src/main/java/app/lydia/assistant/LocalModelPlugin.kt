package app.lydia.assistant

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.Conversation
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.Message
import com.google.ai.edge.litertlm.SamplerConfig
import com.google.ai.edge.litertlm.SpeculativeDecodingConfig
import com.google.ai.edge.litertlm.SpeculativeDecodingMode
import com.google.ai.edge.litertlm.ThinkingConfig
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * On-device LLM via LiteRT-LM. Models are downloaded once (user's choice of
 * tier) into filesDir/models and then run fully offline — no key, no account.
 *
 * Threading: a single-thread executor owns Engine/Conversation (they are not
 * thread-safe). Downloads run on a separate IO scope so they never block chat.
 */
@CapacitorPlugin(name = "LocalModel")
class LocalModelPlugin : Plugin() {

    private data class Tier(
        val id: String,
        val label: String,
        val modelName: String,
        val fileName: String,
        val url: String,
        val expectedBytes: Long,
        val blurb: String,
    )

    private companion object {
        // Download scope/state are process-wide: leaving the page or
        // swiping the app away destroys the Activity and this plugin, but
        // the download (kept alive by DownloadService) must continue, and
        // a recreated plugin must report its true state.
        val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val downloading = AtomicBoolean(false)
        @Volatile var downloadCancelled = false
        @Volatile var activeTier: String? = null
        @Volatile var activePercent: Int = 0

        val TIERS = listOf(
            Tier(
                id = "low",
                label = "Light",
                modelName = "Qwen3 0.6B",
                fileName = "Qwen3-0.6B_dynamic_wi4b32_afp32.litertlm",
                url = "https://huggingface.co/litert-community/Qwen3-0.6B/resolve/main/Qwen3-0.6B_dynamic_wi4b32_afp32.litertlm",
                expectedBytes = 343_490_560L,
                blurb = "Smallest download (~330 MB). Fast chat and simple commands on older phones (4-6 GB RAM).",
            ),
            Tier(
                id = "mid",
                label = "Balanced",
                modelName = "Gemma 4 E2B",
                fileName = "gemma-4-E2B-it.litertlm",
                url = "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm",
                expectedBytes = 2_481_831_936L,
                blurb = "Best all-rounder (~2.3 GB) and the fastest smart choice. Smarter chat, understands images and audio. For phones with 8 GB RAM or more.",
            ),
            Tier(
                id = "high",
                label = "Powerful",
                modelName = "Gemma 4 E4B",
                fileName = "gemma-4-E4B-it.litertlm",
                url = "https://huggingface.co/litert-community/gemma-4-E4B-it-litert-lm/resolve/main/gemma-4-E4B-it.litertlm",
                expectedBytes = 3_486_040_064L,
                blurb = "Smartest on-device brain (~3.2 GB), but the slowest. Choose Balanced if replies feel slow. For flagship phones with 12 GB RAM or more.",
            ),
        )
    }

    private val engineExecutor = Executors.newSingleThreadExecutor()
    private val engineScope = CoroutineScope(SupervisorJob() + engineExecutor.asCoroutineDispatcher())


    @Volatile private var engine: Engine? = null
    @Volatile private var loadedTier: String? = null
    @Volatile private var loadedBackend: String? = null
    @Volatile private var chatJob: Job? = null

    private fun modelsDir(): File =
        File(context.filesDir, "models").apply { mkdirs() }

    private fun tierById(id: String?): Tier? = TIERS.firstOrNull { it.id == id }

    private fun modelFile(tier: Tier): File = File(modelsDir(), tier.fileName)

    private fun isDownloaded(tier: Tier): Boolean {
        val f = modelFile(tier)
        // Size sanity: a finished download matches the known size (allow tiny drift
        // if upstream re-uploads). Partial files use a .part suffix, so any file
        // under the real name should be complete.
        return f.exists() && f.length() > tier.expectedBytes * 9 / 10
    }

    /* ---------------- Info ---------------- */

    @PluginMethod
    fun deviceInfo(call: PluginCall) {
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val info = ActivityManager.MemoryInfo()
        am.getMemoryInfo(info)
        val totalGb = info.totalMem.toDouble() / (1024.0 * 1024.0 * 1024.0)
        val ret = JSObject()
        ret.put("totalRamGB", Math.round(totalGb * 10) / 10.0)
        ret.put("model", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
        ret.put("androidVersion", Build.VERSION.RELEASE ?: "")
        ret.put("recommendedTier", when {
            totalGb >= 11.0 -> "high"
            totalGb >= 7.0 -> "mid"
            else -> "low"
        })
        call.resolve(ret)
    }

    @PluginMethod
    fun listModels(call: PluginCall) {
        val arr = JSArray()
        for (tier in TIERS) {
            val f = modelFile(tier)
            val part = File(modelsDir(), tier.fileName + ".part")
            val o = JSObject()
            o.put("tier", tier.id)
            o.put("label", tier.label)
            o.put("modelName", tier.modelName)
            o.put("blurb", tier.blurb)
            o.put("sizeBytes", tier.expectedBytes)
            o.put("downloaded", isDownloaded(tier))
            o.put("downloadedBytes", if (f.exists()) f.length() else if (part.exists()) part.length() else 0L)
            o.put("downloading", activeTier == tier.id)
            o.put("downloadPercent", if (activeTier == tier.id) activePercent else 0)
            o.put("loaded", loadedTier == tier.id && engine != null)
            o.put("backend", if (loadedTier == tier.id) loadedBackend else null)
            arr.put(o)
        }
        val ret = JSObject()
        ret.put("models", arr)
        ret.put("loadedTier", loadedTier)
        ret.put("backend", loadedBackend)
        call.resolve(ret)
    }

    /* ---------------- Download ---------------- */

    @PluginMethod
    fun downloadModel(call: PluginCall) {
        val tier = tierById(call.getString("tier"))
            ?: return call.reject("Unknown model tier.")
        if (isDownloaded(tier)) {
            val ret = JSObject(); ret.put("tier", tier.id); ret.put("alreadyDownloaded", true)
            return call.resolve(ret)
        }
        if (!downloading.compareAndSet(false, true)) {
            return call.reject("Another model download is already running.")
        }
        downloadCancelled = false
        activeTier = tier.id
        activePercent = 0
        requestNotificationPermission(activity)
        DownloadService.begin(context, "model-${tier.id}", "${tier.modelName} brain")
        val appContext = context.applicationContext
        ioScope.launch {
            try {
                downloadTier(tier)
                val ret = JSObject(); ret.put("tier", tier.id); ret.put("alreadyDownloaded", false)
                call.resolve(ret)
            } catch (e: Exception) {
                call.reject(e.message ?: "Download failed. Check your connection and try again.")
            } finally {
                downloading.set(false)
                activeTier = null
                activePercent = 0
                DownloadService.finish(appContext, "model-${tier.id}")
            }
        }
    }

    @PluginMethod
    fun cancelDownload(call: PluginCall) {
        downloadCancelled = true
        call.resolve()
    }

    private fun downloadTier(tier: Tier) {
        val dest = modelFile(tier)
        val part = File(modelsDir(), tier.fileName + ".part")
        var existing = if (part.exists()) part.length() else 0L
        if (existing >= tier.expectedBytes) {
            // Stale/oversized partial — start clean.
            part.delete(); existing = 0L
        }

        var url = URL(tier.url)
        var redirects = 0
        while (true) {
            val conn = url.openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 30_000
            conn.readTimeout = 60_000
            if (existing > 0) conn.setRequestProperty("Range", "bytes=$existing-")
            val code = conn.responseCode
            if (code in 300..399) {
                val loc = conn.getHeaderField("Location")
                    ?: throw Exception("Download failed (redirect with no address).")
                conn.disconnect()
                if (++redirects > 8) throw Exception("Download failed (too many redirects).")
                url = URL(url, loc)
                continue
            }
            if (code != 200 && code != 206) {
                conn.disconnect()
                throw Exception("Download failed (server said $code). Try again on Wi-Fi.")
            }
            val append = code == 206 && existing > 0
            if (!append) existing = 0L
            val total = tier.expectedBytes
            var done = existing
            var lastEmit = 0L
            conn.inputStream.use { input ->
                FileOutputStream(part, append).use { out ->
                    val buf = ByteArray(256 * 1024)
                    while (true) {
                        if (downloadCancelled) throw Exception("Download cancelled. You can resume it anytime.")
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        done += n
                        val now = System.currentTimeMillis()
                        if (now - lastEmit > 250) {
                            lastEmit = now
                            emitProgress(tier.id, done, total)
                        }
                    }
                }
            }
            conn.disconnect()
            break
        }

        if (part.length() < tier.expectedBytes * 9 / 10) {
            throw Exception("Download looks incomplete (${part.length() / 1_000_000} MB). Tap download to resume.")
        }
        if (dest.exists()) dest.delete()
        if (!part.renameTo(dest)) {
            part.copyTo(dest, overwrite = true)
            part.delete()
        }
        emitProgress(tier.id, dest.length(), tier.expectedBytes)
    }

    private fun emitProgress(tier: String, done: Long, total: Long) {
        val percent = if (total > 0) (done * 100 / total).toInt().coerceIn(0, 100) else 0
        if (activeTier == tier) activePercent = percent
        DownloadService.update(context, "model-$tier", percent, "downloading")
        val o = JSObject()
        o.put("tier", tier)
        o.put("downloadedBytes", done)
        o.put("totalBytes", total)
        o.put("percent", percent)
        notifyListeners("downloadProgress", o)
    }

    @PluginMethod
    fun deleteModel(call: PluginCall) {
        val tier = tierById(call.getString("tier"))
            ?: return call.reject("Unknown model tier.")
        engineScope.launch {
            try {
                if (loadedTier == tier.id) closeEngineLocked()
                modelFile(tier).delete()
                File(modelsDir(), tier.fileName + ".part").delete()
                call.resolve()
            } catch (e: Exception) {
                call.reject(e.message ?: "Could not delete the model.")
            }
        }
    }

    /* ---------------- Engine lifecycle ---------------- */

    @PluginMethod
    fun loadModel(call: PluginCall) {
        val tier = tierById(call.getString("tier"))
            ?: return call.reject("Unknown model tier.")
        if (!isDownloaded(tier)) {
            return call.reject("${tier.modelName} isn't downloaded yet. Download it first (Wi-Fi recommended).")
        }
        val wantGpu = (call.getString("backend") ?: "gpu") != "cpu"
        engineScope.launch {
            try {
                if (loadedTier == tier.id && engine != null) {
                    val ret = JSObject()
                    ret.put("tier", tier.id); ret.put("backend", loadedBackend)
                    call.resolve(ret); return@launch
                }
                closeEngineLocked()
                val path = modelFile(tier).absolutePath
                var backendUsed = "cpu"
                var lastError: Exception? = null
                val attempts = if (wantGpu) listOf("gpu", "cpu") else listOf("cpu")
                outer@ for (attempt in attempts) {
                    // Speculative decoding (MTP) speeds up supported Gemma 4
                    // models; if a model or backend does not support it, start
                    // the same backend without it instead of failing.
                    for (useSpec in listOf(true, false)) {
                        try {
                            val config = EngineConfig(
                                modelPath = path,
                                backend = if (attempt == "gpu") Backend.GPU() else Backend.CPU(),
                                // Room for the full tool prompt plus history and
                                // reply. Too small a window cuts the prompt and
                                // makes small models skip rules or return empty.
                                maxNumTokens = 8192,
                                cacheDir = context.cacheDir.absolutePath,
                                speculativeDecodingConfig = if (useSpec)
                                    SpeculativeDecodingConfig(mode = SpeculativeDecodingMode.ADAPTIVE)
                                else null,
                            )
                            val e = Engine(config)
                            try {
                                e.initialize()
                            } catch (initError: Exception) {
                                try { e.close() } catch (_: Exception) {}
                                throw initError
                            }
                            engine = e
                            backendUsed = attempt
                            lastError = null
                            break@outer
                        } catch (e: Exception) {
                            lastError = e
                        }
                    }
                }
                if (engine == null) {
                    throw Exception(
                        "The on-device model couldn't start on this phone" +
                            (lastError?.message?.let { " ($it)" } ?: "") +
                            ". Try the Light tier, or keep using a cloud provider."
                    )
                }
                loadedTier = tier.id
                loadedBackend = backendUsed
                val ret = JSObject()
                ret.put("tier", tier.id); ret.put("backend", backendUsed)
                call.resolve(ret)
            } catch (e: Exception) {
                call.reject(e.message ?: "Could not load the on-device model.")
            }
        }
    }

    @PluginMethod
    fun unloadModel(call: PluginCall) {
        engineScope.launch {
            closeEngineLocked()
            call.resolve()
        }
    }

    /** Must only run on the engine executor. Safe to call when nothing is loaded. */
    private fun closeEngineLocked() {
        chatJob?.cancel()
        chatJob = null
        val e = engine
        engine = null
        loadedTier = null
        loadedBackend = null
        if (e != null) {
            try { e.close() } catch (_: Exception) { /* already closed */ }
        }
    }

    /* ---------------- Chat ---------------- */

    @PluginMethod
    fun chat(call: PluginCall) {
        val system = call.getString("system") ?: ""
        val messagesJson: JSONArray = call.getArray("messages") ?: JSONArray()
        engineScope.launch {
            val e = engine
            if (e == null) {
                call.reject("The on-device model isn't loaded. Open Settings → On-device model and load it.")
                return@launch
            }
            try {
                // Rebuild history each turn: last user message is the prompt,
                // everything before it becomes initial messages.
                val turns = mutableListOf<Pair<String, String>>()
                for (i in 0 until messagesJson.length()) {
                    val m: JSONObject = messagesJson.optJSONObject(i) ?: continue
                    val role = m.optString("role")
                    val content = m.optString("content")
                    if (content.isNotBlank() && (role == "user" || role == "assistant")) {
                        turns.add(role to content)
                    }
                }
                if (turns.isEmpty() || turns.last().first != "user") {
                    call.reject("Nothing to send to the on-device model.")
                    return@launch
                }
                val prompt = turns.last().second
                val history = turns.dropLast(1).takeLast(20).map { (role, content) ->
                    if (role == "user") Message.user(content) else Message.model(content)
                }
                val config = ConversationConfig(
                    systemInstruction = if (system.isNotBlank()) Contents.of(system) else null,
                    initialMessages = history,
                    // No long thinking pass and a bounded reply keep spoken
                    // answers and tool markers fast; low temperature makes
                    // small models follow the marker format more reliably.
                    thinkingConfig = ThinkingConfig(enableThinking = false),
                    maxOutputToken = 1024,
                    samplerConfig = SamplerConfig(topK = 40, topP = 0.9, temperature = 0.3, seed = 0),
                )
                val conversation: Conversation = e.createConversation(config)
                val full = StringBuilder()
                chatJob = engineScope.launch {
                    try {
                        conversation.sendMessageAsync(prompt)
                            .catch { err ->
                                emitToken("", done = true, error = err.message)
                            }
                            .collect { message ->
                                val piece = message.toString()
                                if (piece.isNotEmpty()) {
                                    full.append(piece)
                                    emitToken(piece, done = false, error = null)
                                }
                            }
                        emitToken("", done = true, error = null)
                        val ret = JSObject()
                        ret.put("text", full.toString())
                        call.resolve(ret)
                    } catch (err: Exception) {
                        // Cancellation (stop button / unload) lands here.
                        emitToken("", done = true, error = null)
                        val ret = JSObject()
                        ret.put("text", full.toString())
                        ret.put("cancelled", true)
                        call.resolve(ret)
                    } finally {
                        try { conversation.close() } catch (_: Exception) {}
                    }
                }
            } catch (err: Exception) {
                call.reject(err.message ?: "The on-device model hit a problem.")
            }
        }
    }

    private fun emitToken(text: String, done: Boolean, error: String?) {
        val o = JSObject()
        o.put("text", text)
        o.put("done", done)
        if (error != null) o.put("error", error)
        notifyListeners("token", o)
    }

    @PluginMethod
    fun cancelChat(call: PluginCall) {
        chatJob?.cancel()
        call.resolve()
    }

    override fun handleOnDestroy() {
        engineScope.launch { closeEngineLocked() }
        // Deliberately NOT cancelling the download scope: a background
        // download outlives this Activity/plugin instance by design.
        super.handleOnDestroy()
    }
}

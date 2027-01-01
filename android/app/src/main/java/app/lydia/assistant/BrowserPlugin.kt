package app.lydia.assistant

import android.content.Intent
import android.os.Handler
import android.os.Looper
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject

/**
 * Phase 4 — Capacitor bridge to the visible browser (BrowserActivity).
 * JS side: src/browserAgent.ts (registerPlugin 'LydiaBrowser').
 *
 * Registration (MainActivity, done by the integrator — see phase4 notes):
 *   registerPlugin(BrowserPlugin::class.java)
 * Manifest: BrowserActivity must be declared (see phase4 notes).
 */
@CapacitorPlugin(name = "LydiaBrowser")
class BrowserPlugin : Plugin() {

    private val mainHandler = Handler(Looper.getMainLooper())

    override fun load() {
        super.load()
        BrowserSession.listener = { type, activity, message ->
            val data = stateObject(activity)
            data.put("type", type)
            if (!message.isNullOrEmpty()) data.put("message", message)
            notifyListeners("browserEvent", data)
        }
    }

    /* ---------------- State ---------------- */

    private fun stateObject(activity: BrowserActivity?): JSObject {
        val opening = BrowserSession.openingUrl
        return JSObject().apply {
            put("open", activity != null || opening != null)
            put("url", activity?.currentUrl?.ifEmpty { opening ?: "" } ?: (opening ?: ""))
            put("title", activity?.pageTitle ?: "")
            put("loading", activity?.loading ?: (opening != null))
            put("canGoBack", activity?.canGoBack() ?: false)
            put("canGoForward", activity?.canGoForward() ?: false)
            put("takeover", activity?.takeover ?: false)
            put("agentPaused", activity?.agentPaused ?: false)
        }
    }

    private fun resolveState(call: PluginCall) {
        // Small delay so just-issued navigation flips loading/url first.
        mainHandler.postDelayed({ call.resolve(stateObject(BrowserSession.activity)) }, 120)
    }

    private fun launchBrowser(url: String?, query: String?) {
        val target = when {
            !url.isNullOrBlank() -> BrowserActivity.normalizeInput(url)
            !query.isNullOrBlank() -> BrowserActivity.searchUrl(query)
            else -> null
        }
        if (BrowserSession.activity == null && target != null) {
            BrowserSession.openingUrl = target
        }
        val intent = Intent(context, BrowserActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
            if (!url.isNullOrBlank()) putExtra(BrowserActivity.EXTRA_URL, url)
            if (!query.isNullOrBlank()) putExtra(BrowserActivity.EXTRA_QUERY, query)
        }
        context.startActivity(intent)
    }

    /* ---------------- Methods ---------------- */

    /** Open, or bring the existing browser to front. No url/query = no reload. */
    @PluginMethod
    fun open(call: PluginCall) {
        launchBrowser(call.getString("url"), call.getString("query"))
        resolveState(call)
    }

    @PluginMethod
    fun close(call: PluginCall) {
        val activity = BrowserSession.activity
        BrowserSession.openingUrl = null
        if (activity == null) {
            call.resolve(stateObject(null))
            return
        }
        activity.runOnUiThread { activity.finish() }
        mainHandler.postDelayed({ call.resolve(stateObject(null)) }, 200)
    }

    /** Navigate; auto-opens the browser if it is closed. */
    @PluginMethod
    fun navigate(call: PluginCall) {
        val url = call.getString("url").orEmpty()
        if (url.isBlank()) return call.reject("navigate needs a url.")
        val activity = BrowserSession.activity
        if (activity == null) launchBrowser(url, null) else activity.navigate(url)
        resolveState(call)
    }

    /** Search; auto-opens the browser if it is closed. */
    @PluginMethod
    fun search(call: PluginCall) {
        val query = call.getString("query").orEmpty()
        if (query.isBlank()) return call.reject("search needs a query.")
        val activity = BrowserSession.activity
        if (activity == null) launchBrowser(null, query)
        else activity.navigate(BrowserActivity.searchUrl(query))
        resolveState(call)
    }

    @PluginMethod
    fun back(call: PluginCall) {
        BrowserSession.activity?.goBack()
        resolveState(call)
    }

    @PluginMethod
    fun forward(call: PluginCall) {
        BrowserSession.activity?.goForward()
        resolveState(call)
    }

    @PluginMethod
    fun reload(call: PluginCall) {
        BrowserSession.activity?.reloadPage()
        resolveState(call)
    }

    @PluginMethod
    fun getState(call: PluginCall) {
        call.resolve(stateObject(BrowserSession.activity))
    }

    /**
     * DOM snapshot: URL/title/page text + indexed clickable elements.
     * Waits briefly for a just-launched Activity instead of failing the race.
     */
    @PluginMethod
    fun getDomSnapshot(call: PluginCall) {
        snapshotAttempt(call, attemptsLeft = 25)
    }

    private fun snapshotAttempt(call: PluginCall, attemptsLeft: Int) {
        val activity = BrowserSession.activity
        if (activity == null) {
            if (BrowserSession.openingUrl != null && attemptsLeft > 0) {
                mainHandler.postDelayed({ snapshotAttempt(call, attemptsLeft - 1) }, 200)
            } else {
                call.reject("Browser is not open. Open it or search first.")
            }
            return
        }
        activity.domSnapshot { raw ->
            if (raw.isNullOrEmpty()) {
                call.reject("Could not read the page yet. Wait for it to load and retry.")
                return@domSnapshot
            }
            try {
                val obj = JSONObject(raw)
                obj.put("loading", activity.loading)
                obj.put("canGoBack", activity.canGoBack())
                obj.put("canGoForward", activity.canGoForward())
                obj.put("takeover", activity.takeover || activity.agentPaused)
                obj.put("ts", System.currentTimeMillis())
                if (!obj.has("elements")) obj.put("elements", org.json.JSONArray())
                call.resolve(JSObject.fromJSONObject(obj))
            } catch (e: Exception) {
                call.reject("Could not read the page: ${e.message}")
            }
        }
    }

    @PluginMethod
    fun clickIndex(call: PluginCall) {
        val activity = BrowserSession.activity
            ?: return call.reject("Browser is not open.")
        val index = call.getInt("index") ?: return call.reject("clickIndex needs an index.")
        activity.clickIndex(index) { ok, error ->
            if (ok) resolveState(call)
            else call.reject(error ?: "Click failed.")
        }
    }

    @PluginMethod
    fun typeInto(call: PluginCall) {
        val activity = BrowserSession.activity
            ?: return call.reject("Browser is not open.")
        val index = call.getInt("index") ?: return call.reject("typeInto needs an index.")
        val text = call.getString("text") ?: return call.reject("typeInto needs text.")
        val submit = call.getBoolean("submit") ?: false
        activity.typeInto(index, text, submit) { ok, error ->
            if (ok) resolveState(call)
            else call.reject(error ?: "Typing failed.")
        }
    }

    @PluginMethod
    fun scroll(call: PluginCall) {
        val activity = BrowserSession.activity
            ?: return call.reject("Browser is not open.")
        activity.scrollPage(call.getString("direction") ?: "down")
        resolveState(call)
    }

    @PluginMethod
    fun screenshot(call: PluginCall) {
        val activity = BrowserSession.activity
            ?: return call.reject("Browser is not open.")
        activity.screenshot { dataUrl, width, height ->
            if (dataUrl == null) call.reject("Screenshot failed — is the page visible?")
            else call.resolve(
                JSObject().put("dataUrl", dataUrl).put("width", width).put("height", height),
            )
        }
    }

    /** paused=false resumes the agent and clears takeover. */
    @PluginMethod
    fun setAgentPaused(call: PluginCall) {
        val paused = call.getBoolean("paused") ?: true
        BrowserSession.activity?.setAgentPaused(paused)
        resolveState(call)
    }
}

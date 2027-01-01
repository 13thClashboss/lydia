package app.lydia.assistant

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Message
import android.util.Base64
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.webkit.CookieManager
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayOutputStream
import java.net.URLEncoder

/**
 * Phase 4 — visible in-app browser.
 *
 * A dedicated Activity hosting a real WebView the user can see and touch.
 * Cookies/logins persist in the default WebView storage (separate from
 * Chrome, survives app restarts; cleared only by clearing app data).
 * Any user touch on the page (or manual chrome use) flips [takeover] on:
 * the agent pauses and a banner offers "Resume agent". Agent actions come
 * in through BrowserPlugin and never count as takeover.
 *
 * DOM access is evaluateJavascript only — no JS bridge object is exposed
 * to pages, so sites cannot call into the app.
 */
object BrowserSession {
    @Volatile var activity: BrowserActivity? = null
    /** Set by the plugin between startActivity and onCreate so getState
     *  reports open+loading instead of a racy "closed". */
    @Volatile var openingUrl: String? = null
    /** (type, activity-or-null, message) — wired by BrowserPlugin.load(). */
    @Volatile var listener: ((String, BrowserActivity?, String?) -> Unit)? = null

    fun emit(type: String, activity: BrowserActivity?, message: String? = null) {
        try {
            listener?.invoke(type, activity, message)
        } catch (_: Exception) {
            // Event delivery must never crash browsing.
        }
    }
}

class BrowserActivity : AppCompatActivity() {

    lateinit var webView: WebView
        private set

    @Volatile var loading: Boolean = false
        private set
    @Volatile var takeover: Boolean = false
        private set
    @Volatile var agentPaused: Boolean = false
        private set
    @Volatile var pageTitle: String = ""
        private set

    private lateinit var addressBar: EditText
    private lateinit var banner: LinearLayout
    private lateinit var progress: ProgressBar
    private lateinit var backButton: Button
    private lateinit var forwardButton: Button
    private var addressEditing = false

    val currentUrl: String get() = if (::webView.isInitialized) webView.url.orEmpty() else ""

    fun canGoBack(): Boolean = ::webView.isInitialized && webView.canGoBack()
    fun canGoForward(): Boolean = ::webView.isInitialized && webView.canGoForward()

    companion object {
        const val EXTRA_URL = "lydia.browser.URL"
        const val EXTRA_QUERY = "lydia.browser.QUERY"
        const val HOME_URL = "https://duckduckgo.com/"

        fun searchUrl(query: String): String =
            "https://duckduckgo.com/?q=" + URLEncoder.encode(query.trim(), "UTF-8")

        /** Bare host -> https, free text -> search, http(s) passes through. */
        fun normalizeInput(input: String): String {
            val t = input.trim()
            if (t.isEmpty()) return HOME_URL
            if (t.startsWith("http://", true) || t.startsWith("https://", true)) return t
            if (t.equals("about:blank", true)) return "about:blank"
            val hostLike = !t.contains(' ') &&
                Regex("""^[^\s]+\.[a-zA-Z]{2,}([/?#:].*)?$""").matches(t)
            return if (hostLike) "https://$t" else searchUrl(t)
        }
    }

    /* ---------------- Lifecycle ---------------- */

    @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        BrowserSession.activity = this
        BrowserSession.openingUrl = null
        buildUi()
        configureWebView()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    markTakeover()
                    webView.goBack()
                } else {
                    finish()
                }
            }
        })

        val restored = savedInstanceState?.let { webView.restoreState(it) } != null
        if (!restored) {
            val target = intentTarget(intent) ?: HOME_URL
            loading = true
            webView.loadUrl(target)
        }
        BrowserSession.emit("opened", this)
        refreshChrome()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        // No target = "bring to front" only; don't reload the current page.
        intentTarget(intent)?.let { navigate(it) }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::webView.isInitialized) webView.saveState(outState)
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
        if (::webView.isInitialized) webView.onPause()
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) webView.onResume()
    }

    override fun onDestroy() {
        if (BrowserSession.activity === this) BrowserSession.activity = null
        BrowserSession.emit("closed", null)
        if (::webView.isInitialized) {
            (webView.parent as? LinearLayout)?.removeView(webView)
            webView.stopLoading()
            webView.destroy()
        }
        CookieManager.getInstance().flush()
        super.onDestroy()
    }

    private fun intentTarget(intent: Intent?): String? {
        val url = intent?.getStringExtra(EXTRA_URL)?.trim().orEmpty()
        if (url.isNotEmpty()) return normalizeInput(url)
        val query = intent?.getStringExtra(EXTRA_QUERY)?.trim().orEmpty()
        if (query.isNotEmpty()) return searchUrl(query)
        return null
    }

    /* ---------------- UI (programmatic; no layout XML to keep in sync) ---------------- */

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun chromeButton(label: String, desc: String, onClick: () -> Unit): Button =
        Button(this).apply {
            text = label
            contentDescription = desc
            isAllCaps = false
            textSize = 14f
            setTextColor(Color.parseColor("#E6EDF7"))
            setBackgroundColor(Color.TRANSPARENT)
            minWidth = dp(44)
            minimumWidth = dp(44)
            setPadding(dp(6), 0, dp(6), 0)
            setOnClickListener { onClick() }
        }

    @SuppressLint("SetTextI18n", "ClickableViewAccessibility")
    private fun buildUi() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#070D1D"))
        }

        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(4), dp(6), dp(4), dp(6))
        }
        backButton = chromeButton("<", "Back") {
            if (webView.canGoBack()) { markTakeover(); webView.goBack() }
        }
        forwardButton = chromeButton(">", "Forward") {
            if (webView.canGoForward()) { markTakeover(); webView.goForward() }
        }
        val reloadButton = chromeButton("Reload", "Reload") { markTakeover(); webView.reload() }
        addressBar = EditText(this).apply {
            hint = "Search or type a web address"
            textSize = 14f
            setTextColor(Color.parseColor("#E6EDF7"))
            setHintTextColor(Color.parseColor("#64748B"))
            setBackgroundColor(Color.parseColor("#0E1832"))
            setPadding(dp(14), dp(8), dp(14), dp(8))
            isSingleLine = true
            imeOptions = EditorInfo.IME_ACTION_GO
            inputType = android.text.InputType.TYPE_CLASS_TEXT or
                android.text.InputType.TYPE_TEXT_VARIATION_URI
            setOnFocusChangeListener { _, hasFocus ->
                addressEditing = hasFocus
                if (hasFocus) markTakeover()
            }
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_GO) {
                    markTakeover()
                    navigate(normalizeInput(text.toString()))
                    clearFocus()
                    true
                } else false
            }
        }
        val closeButton = chromeButton("X", "Close browser") { finish() }
        bar.addView(backButton)
        bar.addView(forwardButton)
        bar.addView(reloadButton)
        bar.addView(
            addressBar,
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
        )
        bar.addView(closeButton)
        root.addView(bar)

        banner = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#3A2A08"))
            setPadding(dp(14), dp(8), dp(8), dp(8))
            visibility = View.GONE
        }
        val bannerText = TextView(this).apply {
            text = "You took over — agent paused. Logins stay saved in this browser."
            textSize = 13f
            setTextColor(Color.parseColor("#FDE68A"))
        }
        val resumeButton = Button(this).apply {
            text = "Resume agent"
            isAllCaps = false
            textSize = 13f
            setTextColor(Color.parseColor("#070D1D"))
            setBackgroundColor(Color.parseColor("#FBBF24"))
            setOnClickListener { setAgentPaused(false) }
        }
        banner.addView(
            bannerText,
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
        )
        banner.addView(resumeButton)
        root.addView(banner)

        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            visibility = View.GONE
        }
        root.addView(progress, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(3),
        ))

        webView = WebView(this)
        // User touch = takeover. Agent clicks are JS el.click(), never touches.
        webView.setOnTouchListener { _, event ->
            if (event.actionMasked == MotionEvent.ACTION_DOWN) markTakeover()
            false // never consume; the page still gets the touch
        }
        root.addView(
            webView,
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f),
        )
        setContentView(root)
    }

    private fun refreshChrome() {
        runOnUiThread {
            if (!::addressBar.isInitialized) return@runOnUiThread
            if (!addressEditing && currentUrl.isNotEmpty()) addressBar.setText(currentUrl)
            backButton.isEnabled = ::webView.isInitialized && webView.canGoBack()
            forwardButton.isEnabled = ::webView.isInitialized && webView.canGoForward()
            backButton.alpha = if (backButton.isEnabled) 1f else 0.35f
            forwardButton.alpha = if (forwardButton.isEnabled) 1f else 0.35f
            banner.visibility = if (takeover || agentPaused) View.VISIBLE else View.GONE
            progress.visibility = if (loading) View.VISIBLE else View.GONE
        }
    }

    /* ---------------- Takeover / pause ---------------- */

    /** User grabbed the browser: pause the agent until Resume. */
    fun markTakeover() {
        if (!takeover) {
            takeover = true
            refreshChrome()
            BrowserSession.emit("takeover", this)
        }
    }

    /** paused=false is Resume: clears both takeover and agentPaused. */
    fun setAgentPaused(paused: Boolean) {
        agentPaused = paused
        if (!paused) takeover = false
        refreshChrome()
        BrowserSession.emit(if (paused) "takeover" else "resumed", this)
    }

    /* ---------------- WebView setup ---------------- */

    @SuppressLint("SetJavaScriptEnabled")
    @Suppress("DEPRECATION")
    private fun configureWebView() {
        val cookies = CookieManager.getInstance()
        cookies.setAcceptCookie(true)
        cookies.setAcceptThirdPartyCookies(webView, true)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            // No databaseEnabled: deprecated in API 35 (WebSQL removed,
            // setting is a no-op) and a removal candidate at compileSdk 37.
            loadWithOverviewMode = true
            useWideViewPort = true
            builtInZoomControls = true
            displayZoomControls = false
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = true
            mediaPlaybackRequiresUserGesture = true
            allowFileAccess = false
            allowContentAccess = false
            // No allowFileAccessFromFileURLs/allowUniversalAccessFromFileURLs:
            // deprecated in API 30, default false at this targetSdk, and
            // removal candidates at compileSdk 37.
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                val url = request.url.toString()
                if (url.startsWith("http://") || url.startsWith("https://") ||
                    url == "about:blank"
                ) return false // load in this WebView
                // tel:, mailto:, intent:, app deep links… hand to the OS.
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    true
                } catch (_: Exception) {
                    BrowserSession.emit("error", this@BrowserActivity, "No app can open that link.")
                    true
                }
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                loading = true
                refreshChrome()
                BrowserSession.emit("loading", this@BrowserActivity)
            }

            override fun onPageFinished(view: WebView, url: String) {
                loading = false
                pageTitle = view.title.orEmpty()
                CookieManager.getInstance().flush()
                refreshChrome()
                BrowserSession.emit("navigation", this@BrowserActivity)
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                if (request.isForMainFrame) {
                    loading = false
                    refreshChrome()
                    BrowserSession.emit(
                        "error", this@BrowserActivity,
                        "Page failed to load: ${error.description}",
                    )
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.progress = newProgress
                if (newProgress >= 100 && loading) {
                    // onPageFinished normally clears this; don't stick on SPA loads.
                    progress.visibility = View.GONE
                }
            }

            override fun onReceivedTitle(view: WebView, title: String?) {
                pageTitle = title.orEmpty()
                BrowserSession.emit("navigation", this@BrowserActivity)
            }

            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message,
            ): Boolean {
                // target=_blank / window.open: load the URL in this same WebView.
                val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
                val popup = WebView(this@BrowserActivity)
                popup.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        v: WebView,
                        request: WebResourceRequest,
                    ): Boolean {
                        navigate(request.url.toString())
                        return true
                    }
                }
                transport.webView = popup
                resultMsg.sendToTarget()
                return true
            }

            override fun onJsAlert(
                view: WebView, url: String, message: String, result: JsResult,
            ): Boolean {
                AlertDialog.Builder(this@BrowserActivity)
                    .setMessage(message)
                    .setPositiveButton("OK") { _, _ -> result.confirm() }
                    .setOnCancelListener { result.cancel() }
                    .show()
                return true
            }

            override fun onJsConfirm(
                view: WebView, url: String, message: String, result: JsResult,
            ): Boolean {
                AlertDialog.Builder(this@BrowserActivity)
                    .setMessage(message)
                    .setPositiveButton("OK") { _, _ -> result.confirm() }
                    .setNegativeButton("Cancel") { _, _ -> result.cancel() }
                    .setOnCancelListener { result.cancel() }
                    .show()
                return true
            }

            override fun onJsPrompt(
                view: WebView, url: String, message: String,
                defaultValue: String?, result: JsPromptResult,
            ): Boolean {
                val input = EditText(this@BrowserActivity).apply { setText(defaultValue ?: "") }
                AlertDialog.Builder(this@BrowserActivity)
                    .setMessage(message)
                    .setView(input)
                    .setPositiveButton("OK") { _, _ -> result.confirm(input.text.toString()) }
                    .setNegativeButton("Cancel") { _, _ -> result.cancel() }
                    .setOnCancelListener { result.cancel() }
                    .show()
                return true
            }
        }

        webView.setDownloadListener { url, _, _, _, _ ->
            try {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            } catch (_: Exception) {
                BrowserSession.emit("error", this, "No app can download that file.")
            }
        }
    }

    /* ---------------- Agent operations (called by BrowserPlugin) ---------------- */

    fun navigate(url: String) {
        runOnUiThread {
            loading = true
            webView.loadUrl(normalizeInput(url))
            refreshChrome()
        }
    }

    fun goBack() = runOnUiThread { if (webView.canGoBack()) webView.goBack() }
    fun goForward() = runOnUiThread { if (webView.canGoForward()) webView.goForward() }
    fun reloadPage() = runOnUiThread { loading = true; webView.reload(); refreshChrome() }

    fun scrollPage(direction: String) {
        val sign = if (direction == "up") -1 else 1
        evalJs("window.scrollBy(0, Math.round(window.innerHeight * 0.85) * $sign); 'ok'") {}
    }

    /** JSON snapshot string, or null if the page gave nothing back. */
    fun domSnapshot(callback: (String?) -> Unit) = evalJs(SNAPSHOT_JS, callback)

    fun clickIndex(index: Int, callback: (ok: Boolean, error: String?) -> Unit) {
        evalJs(clickJs(index)) { raw -> callbackResult(raw, callback) }
    }

    fun typeInto(index: Int, text: String, submit: Boolean, callback: (Boolean, String?) -> Unit) {
        evalJs(typeJs(index, text, submit)) { raw -> callbackResult(raw, callback) }
    }

    private fun callbackResult(raw: String?, callback: (Boolean, String?) -> Unit) {
        try {
            val obj = JSONObject(raw ?: "{}")
            callback(obj.optBoolean("ok", false), obj.optString("error").ifEmpty { null })
        } catch (_: Exception) {
            callback(false, "Page did not respond. Take a fresh snapshot and retry.")
        }
    }

    /** JPEG data URL of the visible WebView, scaled to max 1080px wide. */
    fun screenshot(callback: (dataUrl: String?, width: Int, height: Int) -> Unit) {
        runOnUiThread {
            try {
                val w = webView.width
                val h = webView.height
                if (w <= 0 || h <= 0) {
                    callback(null, 0, 0)
                    return@runOnUiThread
                }
                val scale = if (w > 1080) 1080f / w else 1f
                val bitmap = Bitmap.createBitmap(
                    (w * scale).toInt().coerceAtLeast(1),
                    (h * scale).toInt().coerceAtLeast(1),
                    Bitmap.Config.ARGB_8888,
                )
                val canvas = Canvas(bitmap)
                canvas.scale(scale, scale)
                webView.draw(canvas)
                val out = ByteArrayOutputStream()
                bitmap.compress(Bitmap.CompressFormat.JPEG, 70, out)
                val bw = bitmap.width
                val bh = bitmap.height
                bitmap.recycle()
                val b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
                callback("data:image/jpeg;base64,$b64", bw, bh)
            } catch (_: Exception) {
                callback(null, 0, 0)
            }
        }
    }

    private fun evalJs(script: String, callback: (String?) -> Unit) {
        runOnUiThread {
            try {
                webView.evaluateJavascript(script) { value ->
                    // evaluateJavascript returns a JSON-encoded value.
                    val decoded = try {
                        when (val v = JSONTokener(value ?: "null").nextValue()) {
                            is String -> v
                            JSONObject.NULL -> null
                            else -> v.toString()
                        }
                    } catch (_: Exception) {
                        null
                    }
                    callback(decoded)
                }
            } catch (_: Exception) {
                callback(null)
            }
        }
    }
}

/* ---------------- Injected DOM scripts ----------------
 * Snapshot indexes clickable/typeable elements into window.__lydiaEls;
 * click/type reuse those exact element refs. Indexes go stale after
 * navigation or big DOM changes — the agent re-snapshots every step.
 * Shadow DOM and cross-origin iframes are not traversed (v1 limit).
 */

private val SNAPSHOT_JS = """
(function () {
  var clean = function (s, n) {
    return String(s || '').replace(/\s+/g, ' ').trim().slice(0, n || 160);
  };
  var sel = 'a[href],button,input,textarea,select,summary,label[for],' +
    '[role="button"],[role="link"],[role="checkbox"],[role="radio"],' +
    '[role="tab"],[role="menuitem"],[role="option"],[onclick],' +
    '[contenteditable="true"]';
  var nodes = Array.prototype.slice.call(document.querySelectorAll(sel));
  var els = [];
  var out = [];
  for (var i = 0; i < nodes.length && out.length < 120; i++) {
    var el = nodes[i];
    var r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    var st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
    var type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'hidden') continue;
    var label = clean(el.getAttribute('aria-label') || el.getAttribute('title') || '');
    if (!label && el.id) {
      var lab = document.querySelector('label[for="' + el.id + '"]');
      if (lab) label = clean(lab.innerText);
    }
    if (!label && el.labels && el.labels.length) label = clean(el.labels[0].innerText);
    var text = clean(el.innerText || el.getAttribute('alt') || '');
    if (!text && (type === 'submit' || type === 'button')) text = clean(el.value);
    var index = els.length;
    els.push(el);
    out.push({
      index: index,
      tag: el.tagName.toLowerCase(),
      type: type,
      role: el.getAttribute('role') || '',
      text: text,
      label: label,
      href: el.href ? String(el.href).slice(0, 300) : '',
      placeholder: clean(el.getAttribute('placeholder') || ''),
      value: type === 'password' ? '' : clean(el.value || '', 120),
      disabled: !!el.disabled,
      rect: {
        x: Math.round(r.x), y: Math.round(r.y),
        w: Math.round(r.width), h: Math.round(r.height)
      }
    });
  }
  window.__lydiaEls = els;
  var bodyText = document.body ? clean(document.body.innerText, 6000) : '';
  return JSON.stringify({
    url: location.href,
    title: document.title || '',
    text: bodyText,
    elements: out
  });
})()
""".trimIndent()

private fun clickJs(index: Int): String = """
(function () {
  var els = window.__lydiaEls || [];
  var el = els[$index];
  if (!el || !document.contains(el)) {
    return JSON.stringify({ ok: false, error: 'Element $index is stale. Take a fresh snapshot.' });
  }
  try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) {}
  try { el.focus(); } catch (e) {}
  el.click();
  return JSON.stringify({ ok: true });
})()
""".trimIndent()

private fun typeJs(index: Int, text: String, submit: Boolean): String {
    val quoted = JSONObject.quote(text)
    return """
(function () {
  var els = window.__lydiaEls || [];
  var el = els[$index];
  if (!el || !document.contains(el)) {
    return JSON.stringify({ ok: false, error: 'Element $index is stale. Take a fresh snapshot.' });
  }
  var type = (el.getAttribute('type') || '').toLowerCase();
  if (type === 'password') {
    return JSON.stringify({ ok: false, error: 'Password field: the user must take over and type it.' });
  }
  var editable = el.isContentEditable ||
    el.tagName === 'TEXTAREA' ||
    (el.tagName === 'INPUT' &&
      ['text','search','email','url','tel','number',''].indexOf(type) >= 0);
  if (!editable) {
    return JSON.stringify({ ok: false, error: 'Element $index is not a text field.' });
  }
  try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) {}
  el.focus();
  if (el.isContentEditable) {
    el.textContent = $quoted;
  } else {
    var proto = el.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, $quoted);
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  if ($submit) {
    var form = el.form || (el.closest ? el.closest('form') : null);
    var enter = new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true
    });
    el.dispatchEvent(enter);
    if (form) {
      if (form.requestSubmit) form.requestSubmit();
      else form.submit();
    }
  }
  return JSON.stringify({ ok: true });
})()
""".trimIndent()
}

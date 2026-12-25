package net.gobes.billing.ui.tech

import android.annotation.SuppressLint
import android.graphics.Color
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebResourceResponse
import android.webkit.WebViewClient
import net.gobes.billing.util.WebViewPolicy
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/**
 * Mode TV NOC teknisi: WebView halaman web /noc persis (keputusan
 * Imam), bukan panel ringkas buatan APK sendiri. Fullscreen
 * landscape, layar tetap menyala, /noc?tv=1 memaksa lebar desain TV
 * di server agar tidak terpotong/layout HP.
 */
class TechTvActivity : AppCompatActivity() {
    // Tulisan Besar APK berlaku juga di layar TV ini (native +
    // textZoom WebView NOC di bawah).
    override fun attachBaseContext(newBase: android.content.Context) {
        super.attachBaseContext(
            net.gobes.billing.util.ThemeManager.wrapFontScale(newBase))
    }

    private var webView: WebView? = null
    private var activeUrl: String = ""
    private var rendererRecreateCount = 0
    private var lastMainFrameMethod: String = "GET"
    private var loadBase: String = ""
    private var loadScope: String = ""
    private var rootRef: FrameLayout? = null
    private lateinit var statusBar: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var progress: ProgressBar
    private var retryBtn: Button? = null
    private var closeBtn: Button? = null

    /** Warna native (latar/status/tombol) ikut tema APK
     * Gelap/Redup/Terang, sama seperti NOC web di dalamnya. */
    private fun applyNativeTheme() {
        val pal = net.gobes.billing.util.ThemeManager.palette(this)
        rootRef?.setBackgroundColor(pal.bg)
        webView?.setBackgroundColor(pal.bg)
        if (::statusBar.isInitialized) statusBar.setBackgroundColor(pal.bg2)
        if (::statusText.isInitialized) {
            statusText.setTextColor(
                Color.parseColor(if (pal.isLight) "#991B1B" else "#FCA5A5"))
        }
        retryBtn?.apply {
            setTextColor(Color.WHITE)
            backgroundTintList = android.content.res.ColorStateList
                .valueOf(Color.parseColor("#2563EB"))
        }
        closeBtn?.apply {
            setTextColor(pal.text)
            backgroundTintList =
                android.content.res.ColorStateList.valueOf(pal.bg3)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        setTheme(net.gobes.billing.util.ThemeManager.windowStyleRes(this))
        super.onCreate(savedInstanceState)
        net.gobes.billing.util.ThemeManager.applyToActivity(this)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        hideSystemBars()

        val pal = net.gobes.billing.util.ThemeManager.palette(this)
        val root = FrameLayout(this).apply { setBackgroundColor(pal.bg) }
        rootRef = root
        val wv = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(pal.bg)
        }
        webView = wv
        with(wv.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
            setSupportZoom(false)
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false)
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                safeBrowsingEnabled = true
            }
            // Penanda TV agar server memakai lebar desain wallboard.
            if (!(userAgentString ?: "").contains("GobesNetNocTV")) {
                userAgentString = (userAgentString ?: "") + " GobesNetNocTV"
            }
        }
        // Tema + tulisan Besar APK diteruskan ke NOC web.
        net.gobes.billing.util.ThemeManager.applyToWebView(wv)
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, false)

        statusBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(pal.bg2)
            setPadding(dp(16), dp(10), dp(16), dp(10))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP
            )
            visibility = View.GONE
        }
        statusText = TextView(this).apply {
            textSize = 15f; setTextColor(Color.parseColor(if (pal.isLight) "#991B1B" else "#FCA5A5"))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val retry = Button(this).apply {
            text = "🔄 Coba Lagi"; textSize = 14f; setTextColor(Color.WHITE)
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#2563EB"))
            setOnClickListener { loadNoc() }
        }
        val close = Button(this).apply {
            text = "✕ Tutup"; textSize = 14f; setTextColor(pal.text)
            backgroundTintList = android.content.res.ColorStateList.valueOf(pal.bg3)
            setOnClickListener { finish() }
        }
        retryBtn = retry
        closeBtn = close
        statusBar.addView(statusText)
        statusBar.addView(retry)
        statusBar.addView(close)
        applyNativeTheme()

        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(4), Gravity.TOP
            )
        }

        try { wv.removeJavascriptInterface("AndroidPrinter") } catch (_: Exception) {}
        wv.setDownloadListener { _, _, _, _, _ ->
            statusText.text = "Unduhan tidak tersedia di Mode TV NOC."
            statusBar.visibility = View.VISIBLE
        }
        wv.webChromeClient = object : WebChromeClient() {
            override fun onCreateWindow(
                view: WebView?, isDialog: Boolean, isUserGesture: Boolean,
                resultMsg: android.os.Message?
            ): Boolean = false

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: android.webkit.ValueCallback<Array<android.net.Uri>>?,
                fileChooserParams: WebChromeClient.FileChooserParams?
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                return true
            }

            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: android.webkit.GeolocationPermissions.Callback?
            ) {
                // TV NOC tidak memakai lokasi web.
                callback?.invoke(origin, false, false)
            }
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                progress.progress = newProgress
                progress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }
        }
        wv.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                statusBar.visibility = View.GONE
            }
            override fun onPageFinished(view: WebView?, url: String?) {
                progress.visibility = View.GONE
                hideSystemBars()
                if (!url.isNullOrBlank() && WebViewPolicy.isSameOrigin(
                        url, TechOpsApi.baseUrl())) {
                    activeUrl = url
                    view?.let {
                        net.gobes.billing.util.ThemeManager.applyToWebView(it)
                    }
                }
            }
            override fun doUpdateVisitedHistory(
                view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                if (!url.isNullOrBlank() && WebViewPolicy.isSameOrigin(
                        url, TechOpsApi.baseUrl())) activeUrl = url
            }
            override fun onReceivedError(
                view: WebView?, request: WebResourceRequest?, error: WebResourceError?
            ) {
                if (request?.isForMainFrame == true) {
                    val sebab = when (error?.errorCode) {
                        WebViewClient.ERROR_HOST_LOOKUP -> "alamat server tidak ditemukan"
                        WebViewClient.ERROR_CONNECT, WebViewClient.ERROR_TIMEOUT ->
                            "server tidak menjawab"
                        WebViewClient.ERROR_FAILED_SSL_HANDSHAKE ->
                            "koneksi aman (SSL) ke server gagal"
                        else -> "koneksi ke server terputus"
                    }
                    statusText.text = "⚠️ NOC web gagal dimuat: $sebab. Periksa koneksi ke server, lalu coba lagi."
                    statusBar.visibility = View.VISIBLE
                }
            }
            override fun onReceivedHttpError(
                view: WebView?, request: WebResourceRequest?,
                errorResponse: WebResourceResponse?
            ) {
                if (request?.isForMainFrame == true) {
                    progress.visibility = View.GONE
                    val code = errorResponse?.statusCode ?: 0
                    statusText.text = "Server menjawab kode $code; " +
                        "halaman NOC ditampilkan apa adanya."
                    statusBar.visibility = View.VISIBLE
                }
            }
            override fun onRenderProcessGone(
                view: WebView?, detail: android.webkit.RenderProcessGoneDetail?
            ): Boolean {
                // Renderer mati: buat ulang layar TV (WebView baru)
                // + muat NOC lagi, bukan layar kosong/crash.
                runOnUiThread {
                    rendererRecreateCount++
                    if (rendererRecreateCount > 3) {
                        statusText.text = "⚠️ Tampilan NOC berhenti berulang. " +
                            "Tutup lalu buka lagi Mode TV."
                        statusBar.visibility = View.VISIBLE
                    } else {
                        statusText.text = "⚠️ Tampilan NOC dibuat ulang. Memuat lagi..."
                        statusBar.visibility = View.VISIBLE
                        recreate()
                    }
                }
                return true
            }
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                if (request?.isForMainFrame == true) {
                    lastMainFrameMethod = request.method.uppercase()
                }
                // TV NOC hanya memuat origin server sendiri persis
                // (bukan startsWith yang bisa ditipu host mirip);
                // tautan luar/skema/iframe eksternal diblokir, tidak
                // membuka browser lain di TV.
                val uri = request?.url ?: return true
                if (!request.method.equals("GET", true) &&
                    !WebViewPolicy.isSameOrigin(
                        uri.toString(), TechOpsApi.baseUrl())) return true
                return WebViewPolicy.classify(
                    uri.toString(), TechOpsApi.baseUrl(),
                    request.isForMainFrame, request.hasGesture()
                ) != WebViewPolicy.Action.ALLOW
            }

            override fun shouldInterceptRequest(
                view: WebView?, request: WebResourceRequest?
            ): WebResourceResponse? {
                val uri = request?.url ?: return null
                if (!WebViewPolicy.shouldBlockIntercept(
                        uri.toString(), TechOpsApi.baseUrl(),
                        request.isForMainFrame, request.requestHeaders)) {
                    return null
                }
                val html = "<!doctype html><html><head><meta charset=\"utf-8\">" +
                    "</head><body style=\"font-family:sans-serif;padding:24px\">" +
                    "<h3>Diblokir demi keamanan</h3></body></html>"
                return WebResourceResponse(
                    "text/html", "utf-8", 403, "Forbidden",
                    mapOf("Cache-Control" to "no-store"),
                    html.byteInputStream(Charsets.UTF_8))
            }
        }

        root.addView(wv)
        root.addView(progress)
        root.addView(statusBar)
        setContentView(root)
        // Recreate: pulihkan URL/scroll hanya scope+origin sama,
        // tanpa kredensial di bundle (audit 15).
        val savedScope = savedInstanceState?.getString("tv_scope") ?: ""
        val savedUrl = savedInstanceState?.getString("tv_url") ?: ""
        if (savedScope.isNotBlank() && savedUrl.isNotBlank() &&
            savedScope == net.gobes.billing.CustomerApplication
                .sessionManager.accountScopeKey() &&
            WebViewPolicy.isSameOrigin(savedUrl, TechOpsApi.baseUrl())) {
            activeUrl = savedUrl
            lastMainFrameMethod =
                savedInstanceState?.getString("tv_method") ?: "GET"
            val scrollY = savedInstanceState?.getInt("tv_scroll_y", 0) ?: 0
            if (scrollY > 0) wv.post { wv.scrollTo(0, scrollY) }
        }
        loadNoc()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("tv_url", activeUrl)
        outState.putString("tv_scope", loadScope)
        outState.putString("tv_method", lastMainFrameMethod)
        outState.putInt("tv_scroll_y", webView?.scrollY ?: 0)
    }

    private fun loadNoc() {
        val base = TechOpsApi.baseUrl()
        loadBase = base
        loadScope = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
        if (base.isBlank()) {
            statusText.text = "⚠️ Alamat server belum diatur. Atur server dulu, lalu buka Mode TV lagi."
            statusBar.visibility = View.VISIBLE
            return
        }
        statusBar.visibility = View.GONE
        // /noc?tv=1 = tampilan web wallboard persis, lebar desain TV.
        if (lastMainFrameMethod != "GET" && lastMainFrameMethod != "HEAD" &&
            activeUrl.isNotBlank()) {
            statusText.text = "⚠️ Kiriman terakhir bukan GET dan tidak diulang otomatis agar tidak dobel. Memuat NOC dari awal."
            statusBar.visibility = View.VISIBLE
            activeUrl = ""
        }
        val target = if (activeUrl.isNotBlank() &&
            WebViewPolicy.isSameOrigin(activeUrl, base) &&
            net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey() == loadScope) activeUrl
            else "$base/noc?tv=1"
        lastMainFrameMethod = "GET"
        webView?.loadUrl(target)
    }

    private fun hideSystemBars() {
        try {
            WindowCompat.setDecorFitsSystemWindows(window, false)
            val controller = WindowInsetsControllerCompat(window, window.decorView)
            controller.hide(WindowInsetsCompat.Type.systemBars())
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        } catch (_: Exception) {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                )
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    override fun onResume() {
        super.onResume()
        // Tema Ikut HP bisa berubah selama TV ditinggal:
        // native + WebView NOC disegarkan, tanpa reload.
        net.gobes.billing.util.ThemeManager.applyToActivity(this)
        applyNativeTheme()
        webView?.let {
            net.gobes.billing.util.ThemeManager.applyToWebView(it)
        }
        webView?.onResume()
        hideSystemBars()
    }

    override fun onPause() {
        webView?.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        webView?.apply {
            stopLoading()
            webChromeClient = null
            webViewClient = WebViewClient()
            removeAllViews()
            destroy()
        }
        webView = null
        super.onDestroy()
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()
}

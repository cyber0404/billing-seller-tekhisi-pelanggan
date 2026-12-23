package net.gobes.nocdisplay

import android.graphics.Color
import android.net.http.SslError
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import net.gobes.nocdisplay.databinding.ActivityMainBinding
import net.gobes.nocdisplay.net.NocLoadingLogic
import net.gobes.nocdisplay.net.NocServerLogic
import net.gobes.nocdisplay.net.NocTls
import net.gobes.nocdisplay.settings.AppSettings
import net.gobes.nocdisplay.update.NocUpdateHelper

/**
 * GobesNet NOC TV v1.0.8: WebView saja.
 *
 * Buka langsung wallboard lokal http://192.168.4.53:3001/noc,
 * cadangan https://www.gobes.my.id/noc. Tanpa login, tanpa input
 * MikroTik (IP/port/username/password/interface), tanpa pengaturan
 * rumit. Tombol MENU remote hanya membuka menu sederhana:
 * Muat Ulang / Ganti Tema / Cek Update / Tutup.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var appSettings: AppSettings

    private var retryJob: Job? = null
    private var hasWebError = false
    private var activeServerUrl: String = NocServerLogic.LOCAL_URL
    private var candidateIndex = 0
    private var loadGeneration = 0
    private var retryAttempt = 0
    private var loadingStartedAt = 0L
    private var loadingWatchdogJob: Job? = null
    private var loadingElapsedJob: Job? = null
    private var updateCheckScheduled = false
    private var wallboardReady = false
    private var lastLoadStartedAt = 0L
    private var pageFinishedGeneration = -1

    private val webThemes = listOf("cyberpunk", "matrix", "sapphire", "amoled", "amber")

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        hideSystemUI()
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        appSettings = AppSettings(this)
        setupButtons()
        setupWebView()
        loadNocWeb(force = true)
    }

    override fun onResume() {
        super.onResume()
        hideSystemUI()
        binding.webViewNoc.onResume()
        binding.webViewNoc.resumeTimers()
        // Sesudah izin "pasang aplikasi" diberikan di Pengaturan TV,
        // tawarkan installer untuk APK yang sudah terunduh.
        NocUpdateHelper.resumePendingInstall(this)
    }

    override fun onPause() {
        binding.webViewNoc.onPause()
        binding.webViewNoc.pauseTimers()
        super.onPause()
    }

    override fun onDestroy() {
        loadGeneration += 1
        hideLoading()
        cancelRetryTimer()
        super.onDestroy()
        (binding.webViewNoc.parent as? android.view.ViewGroup)
            ?.removeView(binding.webViewNoc)
        binding.webViewNoc.destroy()
    }

    private fun hideSystemUI() {
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_FULLSCREEN
            )
    }

    private fun setupButtons() {
        binding.btnRetryNow.setOnClickListener { loadNocWeb() }
        binding.btnLoadingRetry.setOnClickListener { loadNocWeb() }
        binding.btnLoadingUpdate.setOnClickListener { checkUpdateManual() }
        binding.btnUpdateFromOffline.setOnClickListener { checkUpdateManual() }
        binding.btnMenuReload.setOnClickListener {
            hideMenuBar()
            loadNocWeb()
        }
        binding.btnMenuTheme.setOnClickListener { cycleTheme() }
        binding.btnMenuUpdate.setOnClickListener {
            hideMenuBar()
            checkUpdateManual()
        }
        binding.btnMenuClose.setOnClickListener { hideMenuBar() }
    }

    private fun checkUpdateManual() {
        NocUpdateHelper.checkForUpdate(this, manual = true)
    }

    private fun toggleMenuBar() {
        if (binding.menuBar.visibility == View.VISIBLE) hideMenuBar() else showMenuBar()
    }

    private fun showMenuBar() {
        binding.menuBar.visibility = View.VISIBLE
        binding.menuBar.bringToFront()
        binding.btnMenuReload.requestFocus()
    }

    private fun hideMenuBar() {
        binding.menuBar.visibility = View.GONE
        binding.webViewNoc.requestFocus()
    }

    private fun cycleTheme() {
        val current = webThemes.indexOf(appSettings.webTheme).coerceAtLeast(0)
        val next = webThemes[(current + 1) % webThemes.size]
        applyWebTheme(next)
        Toast.makeText(this, "Tema: $next", Toast.LENGTH_SHORT).show()
    }

    private fun applyWebTheme(theme: String) {
        appSettings.webTheme = theme
        binding.webViewNoc.evaluateJavascript(
            "if (typeof switchTheme === 'function') switchTheme('$theme');",
            null
        )
    }

    private fun setupWebView() {
        binding.webViewNoc.apply {
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                @Suppress("DEPRECATION")
                databaseEnabled = true
                useWideViewPort = true
                loadWithOverviewMode = true
                setSupportZoom(false)
                builtInZoomControls = false
                mediaPlaybackRequiresUserGesture = false
                cacheMode = WebSettings.LOAD_DEFAULT
                allowFileAccess = false
                allowContentAccess = false
                loadsImagesAutomatically = true
                blockNetworkImage = false
                blockNetworkLoads = false
                setGeolocationEnabled(false)
                setSupportMultipleWindows(false)
                javaScriptCanOpenWindowsAutomatically = false
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.LOLLIPOP) {
                    mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                }
                userAgentString = "GobesNetNocTV/1.0.9 (Android TV Leanback)"
                textZoom = 100
            }
            setBackgroundColor(Color.parseColor("#050B14"))
            setLayerType(View.LAYER_TYPE_HARDWARE, null)
            isFocusable = true
            isFocusableInTouchMode = true

            webViewClient = object : WebViewClient() {
                /**
                 * WebView Android 6 tidak bisa memakai root CA bundel.
                 * Permintaan GET ke www.gobes.my.id diproksi lewat
                 * HttpURLConnection dengan trust store gabungan
                 * (sistem + root bundel), validasi sertifikat penuh.
                 * Bukan proceed semua SSL error.
                 */
                override fun shouldInterceptRequest(
                    view: WebView?,
                    request: WebResourceRequest?
                ): WebResourceResponse? {
                    val url = request?.url?.toString() ?: return null
                    if (request.method != "GET" || !NocServerLogic.isProxiableHttps(url)) return null
                    return try {
                        val conn = NocTls.apply(
                            this@MainActivity,
                            java.net.URL(url).openConnection() as java.net.HttpURLConnection
                        ).apply {
                            connectTimeout = 10_000
                            readTimeout = 20_000
                            instanceFollowRedirects = true
                            setRequestProperty("User-Agent", "GobesNetNocTV/1.0.8")
                            request.requestHeaders?.forEach { (k, v) ->
                                if (!k.equals("Host", true) &&
                                    !k.equals("Accept-Encoding", true) &&
                                    !k.equals("Connection", true)
                                ) {
                                    setRequestProperty(k, v)
                                }
                            }
                        }
                        val code = conn.responseCode
                        val type = conn.contentType ?: "text/html"
                        val mime = type.substringBefore(';').trim().ifEmpty { "text/html" }
                        val encoding = type.split(';')
                            .map { it.trim() }
                            .firstOrNull { it.startsWith("charset=", true) }
                            ?.substringAfter('=')?.trim()?.trim('"')
                            ?.ifEmpty { "UTF-8" } ?: "UTF-8"
                        val stream = when {
                            code == 204 || code == 304 -> java.io.ByteArrayInputStream(ByteArray(0))
                            code in 200..399 -> conn.inputStream
                            else -> conn.errorStream
                                ?: java.io.ByteArrayInputStream(ByteArray(0))
                        }
                        val drop = setOf(
                            "content-encoding", "content-length",
                            "transfer-encoding", "connection",
                            "keep-alive", "set-cookie"
                        )
                        val headers = conn.headerFields
                            .filterKeys { it != null && it.lowercase() !in drop }
                            .mapValues { it.value.joinToString(",") }
                            .toMutableMap()
                        val cacheSeconds = NocLoadingLogic.staticCacheSeconds(url)
                        if (code in 200..299 && cacheSeconds > 0 &&
                            headers.keys.none { it.equals("Cache-Control", true) }
                        ) {
                            headers["Cache-Control"] = "public, max-age=$cacheSeconds"
                        }
                        val reason = (conn.responseMessage ?: "OK")
                            .filter { it.code in 32..126 }.trim().ifEmpty { "OK" }
                        WebResourceResponse(mime, encoding, code, reason, headers, stream)
                    } catch (_: Exception) {
                        null
                    }
                }

                override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                    super.onPageStarted(view, url, favicon)
                    if (!wallboardReady) {
                        showLoading(step = 2, detail = NocServerLogic.label(activeServerUrl))
                    }
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    if (!url.isNullOrBlank() &&
                        !NocServerLogic.sameEndpoint(url, activeServerUrl)
                    ) return
                    if (!hasWebError) {
                        pageFinishedGeneration = loadGeneration
                        binding.offlineOverlay.visibility = View.GONE
                        binding.webViewNoc.visibility = View.VISIBLE
                        showLoading(step = 3, detail = "Data pertama sedang diambil dari server")
                        waitForWallboardData(loadGeneration)
                    }
                }

                override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                    super.onReceivedError(view, request, error)
                    if (request?.isForMainFrame == true) {
                        if (!tryNextCandidate("Server tidak terjangkau")) {
                            hasWebError = true
                            showOfflineOverlay(
                                title = "Koneksi ke Server NOC Terputus",
                                subtitle = "Dicoba: ${NocServerLogic.candidates().joinToString(" lalu ")}"
                            )
                            scheduleAutoRetry()
                        }
                    }
                }

                override fun onReceivedHttpError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    errorResponse: WebResourceResponse?
                ) {
                    super.onReceivedHttpError(view, request, errorResponse)
                    if (request?.isForMainFrame == true &&
                        (errorResponse?.statusCode ?: 0) >= 400 &&
                        !tryNextCandidate("Server menjawab HTTP ${errorResponse?.statusCode}")
                    ) {
                        hasWebError = true
                        showOfflineOverlay(
                            title = "Server NOC Menjawab HTTP ${errorResponse?.statusCode}",
                            subtitle = "Target: $activeServerUrl"
                        )
                        scheduleAutoRetry()
                    }
                }

                override fun onReceivedSslError(
                    view: WebView?,
                    handler: SslErrorHandler?,
                    error: SslError?
                ) {
                    handler?.cancel()
                    if (!tryNextCandidate("Sertifikat server tidak dikenali TV ini")) {
                        hasWebError = true
                        showOfflineOverlay(
                            title = "Sertifikat Server NOC Tidak Dikenali TV Ini",
                            subtitle = "Target: $activeServerUrl. Periksa server lokal 192.168.4.53."
                        )
                        scheduleAutoRetry()
                    }
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(view: WebView?, newProgress: Int) {
                    super.onProgressChanged(view, newProgress)
                    if (!wallboardReady) {
                        val progress = NocLoadingLogic.progressPercent(newProgress)
                        binding.loadingProgress.isIndeterminate = progress <= 0
                        binding.loadingProgress.progress = progress
                        if (progress in 1..99) {
                            binding.tvLoadingDetail.text =
                                "${NocServerLogic.label(activeServerUrl)} • $progress%"
                        }
                    }
                }
            }
        }
    }

    private fun showLoading(step: Int, detail: String, showActions: Boolean = false) {
        binding.loadingOverlay.visibility = View.VISIBLE
        binding.loadingOverlay.bringToFront()
        binding.tvLoadingStatus.text =
            NocLoadingLogic.stepLabel(step, NocServerLogic.label(activeServerUrl))
        binding.tvLoadingDetail.text = detail
        binding.loadingActions.visibility = if (showActions) View.VISIBLE else View.GONE
        if (showActions) binding.btnLoadingRetry.requestFocus()
    }

    private fun hideLoading() {
        loadingWatchdogJob?.cancel()
        loadingWatchdogJob = null
        loadingElapsedJob?.cancel()
        loadingElapsedJob = null
        binding.loadingOverlay.visibility = View.GONE
    }

    private fun startLoadingElapsed(generation: Int) {
        loadingStartedAt = System.currentTimeMillis()
        loadingElapsedJob?.cancel()
        loadingElapsedJob = lifecycleScope.launch {
            while (isActive && generation == loadGeneration && !wallboardReady) {
                delay(1_000L)
                val seconds = ((System.currentTimeMillis() - loadingStartedAt) / 1000L)
                    .coerceAtLeast(0L)
                if (seconds >= 8L && binding.loadingActions.visibility != View.VISIBLE) {
                    binding.loadingActions.visibility = View.VISIBLE
                    binding.tvLoadingDetail.text =
                        "Masih memuat ${seconds} detik. Server lambat atau belum terjangkau."
                    binding.btnLoadingRetry.requestFocus()
                }
            }
        }
    }

    private fun scheduleUpdateCheckAfterReady(dataConfirmed: Boolean) {
        if (!dataConfirmed || updateCheckScheduled) return
        updateCheckScheduled = true
        lifecycleScope.launch {
            delay(20_000L)
            // Wallboard menyala 24/7: cek ulang tiap 6 jam, bukan
            // hanya sekali per proses.
            while (!isFinishing && !isDestroyed) {
                if (wallboardReady) {
                    NocUpdateHelper.checkForUpdate(this@MainActivity, manual = false)
                }
                delay(6 * 60 * 60 * 1000L)
            }
            updateCheckScheduled = false
        }
    }

    private fun markWallboardReady(dataConfirmed: Boolean) {
        val firstReady = !wallboardReady
        wallboardReady = true
        if (dataConfirmed) retryAttempt = 0
        hasWebError = false
        cancelRetryTimer()
        hideLoading()
        binding.offlineOverlay.visibility = View.GONE
        binding.webViewNoc.visibility = View.VISIBLE
        // Terapkan tema pilihan terakhir Imam.
        applyWebTheme(appSettings.webTheme)
        if (firstReady || dataConfirmed) {
            scheduleUpdateCheckAfterReady(dataConfirmed)
        }
    }

    private fun waitForWallboardData(generation: Int) {
        lifecycleScope.launch {
            val startedAt = System.currentTimeMillis()
            var loadingReleased = false
            while (isActive && generation == loadGeneration && !hasWebError) {
                val elapsed = System.currentTimeMillis() - startedAt
                if (elapsed >= NocLoadingLogic.DATA_CONFIRM_TIMEOUT_MS) break
                val ready = withTimeoutOrNull(1_200L) {
                    suspendCancellableCoroutine<Boolean> { cont ->
                        binding.webViewNoc.evaluateJavascript(
                            "(function(){var o=document.getElementById('loading-overlay');" +
                                "var p=document.getElementById('header-pulse-text');" +
                                "return (!o || o.style.opacity==='0' || " +
                                "getComputedStyle(o).opacity==='0') && p && " +
                                "p.textContent.trim()!=='' && " +
                                "p.textContent.trim()!=='MEMUAT';})()"
                        ) { value ->
                            if (cont.isActive) cont.resumeWith(Result.success(value == "true"))
                        }
                    }
                } ?: false
                if (ready) {
                    markWallboardReady(dataConfirmed = true)
                    return@launch
                }
                if (!loadingReleased &&
                    elapsed >= NocLoadingLogic.DATA_READY_TIMEOUT_MS
                ) {
                    loadingReleased = true
                    markWallboardReady(dataConfirmed = false)
                }
                delay(500L)
            }
        }
    }

    private fun loadNocWeb(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && !NocLoadingLogic.manualRetryAllowed(lastLoadStartedAt, now)) {
            return
        }
        lastLoadStartedAt = now
        val generation = ++loadGeneration
        pageFinishedGeneration = -1
        wallboardReady = false
        hasWebError = false
        cancelRetryTimer()
        candidateIndex = 0
        val candidates = NocServerLogic.candidates()
        activeServerUrl = candidates.first()
        binding.offlineOverlay.visibility = View.GONE
        binding.webViewNoc.visibility = View.VISIBLE
        binding.loadingProgress.isIndeterminate = true
        binding.loadingProgress.progress = 0
        showLoading(step = 1, detail = "Server lokal dicoba lebih dulu")
        startLoadingElapsed(generation)

        lifecycleScope.launch {
            var chosen: String? = null
            for ((index, candidate) in candidates.withIndex()) {
                if (generation != loadGeneration) return@launch
                activeServerUrl = candidate
                candidateIndex = index
                showLoading(
                    step = 1,
                    detail = if (index == 0) "Mencoba server lokal lebih dulu"
                    else "Server lokal belum menjawab, mencoba server publik"
                )
                if (probeWithTimeout(candidate)) {
                    chosen = candidate
                    break
                }
            }
            if (generation != loadGeneration) return@launch
            if (chosen == null) {
                hasWebError = true
                showLoading(
                    step = 1,
                    detail = "Semua server belum menjawab. Periksa kabel/jaringan STB.",
                    showActions = true
                )
                scheduleAutoRetry()
                return@launch
            }
            activeServerUrl = chosen
            showLoading(step = 2, detail = NocServerLogic.label(chosen))
            startPageWatchdog(generation)
            binding.webViewNoc.loadUrl(chosen)
        }
    }

    private fun startPageWatchdog(generation: Int) {
        loadingWatchdogJob?.cancel()
        loadingWatchdogJob = lifecycleScope.launch {
            delay(NocLoadingLogic.PAGE_TIMEOUT_MS)
            if (generation != loadGeneration || wallboardReady || hasWebError ||
                pageFinishedGeneration == generation
            ) return@launch
            if (!tryNextCandidate("Wallboard terlalu lama memuat")) {
                hasWebError = true
                showLoading(
                    step = 2,
                    detail = "Batas waktu 20 detik tercapai. Tekan Coba Lagi.",
                    showActions = true
                )
                scheduleAutoRetry()
            }
        }
    }

    private suspend fun probeWithTimeout(serverUrl: String): Boolean =
        withTimeoutOrNull(NocLoadingLogic.probeTimeoutMs(serverUrl) + 2_000L) {
            withContext(Dispatchers.IO) { probeServer(serverUrl) }
        } ?: false

    private fun probeServer(serverUrl: String): Boolean {
        val endpoint = NocLoadingLogic.endpoint(serverUrl) ?: return false
        return try {
            java.net.Socket().use { socket ->
                socket.connect(
                    java.net.InetSocketAddress(endpoint.host, endpoint.port),
                    NocLoadingLogic.probeTimeoutMs(serverUrl)
                )
                socket.isConnected
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun tryNextCandidate(reason: String): Boolean {
        val candidates = NocServerLogic.candidates()
        val next = candidateIndex + 1
        if (next >= candidates.size) return false
        candidateIndex = next
        activeServerUrl = candidates[next]
        hasWebError = false
        wallboardReady = false
        val generation = ++loadGeneration
        pageFinishedGeneration = -1
        showLoading(step = 1, detail = "$reason. Mencoba server publik…")
        startLoadingElapsed(generation)
        lifecycleScope.launch {
            val reachable = probeWithTimeout(activeServerUrl)
            if (generation != loadGeneration) return@launch
            if (!reachable) {
                if (!tryNextCandidate(reason)) {
                    hasWebError = true
                    showLoading(
                        step = 1,
                        detail = "Server publik belum menjawab.",
                        showActions = true
                    )
                    scheduleAutoRetry()
                }
                return@launch
            }
            showLoading(step = 2, detail = NocServerLogic.label(activeServerUrl))
            startPageWatchdog(generation)
            binding.webViewNoc.loadUrl(activeServerUrl)
        }
        return true
    }

    private fun showOfflineOverlay(title: String, subtitle: String) {
        hideLoading()
        binding.webViewNoc.visibility = View.GONE
        binding.offlineOverlay.visibility = View.VISIBLE
        binding.tvOfflineTitle.text = title
        binding.tvOfflineSubtitle.text = subtitle
        binding.btnRetryNow.requestFocus()
    }

    private fun scheduleAutoRetry() {
        cancelRetryTimer()
        retryJob = lifecycleScope.launch {
            retryAttempt += 1
            var seconds = NocLoadingLogic.retryDelaySeconds(retryAttempt)
            while (isActive && seconds > 0) {
                val text = "Mencoba menghubungkan kembali dalam ${seconds} detik..."
                binding.tvRetryCountdown.text = text
                if (binding.loadingOverlay.visibility == View.VISIBLE &&
                    binding.loadingActions.visibility == View.VISIBLE
                ) {
                    binding.tvLoadingDetail.text = text
                }
                delay(1000L)
                seconds--
            }
            if (isActive && !wallboardReady) {
                binding.tvRetryCountdown.text = "Sedang menghubungkan..."
                loadNocWeb(force = true)
            }
        }
    }

    private fun cancelRetryTimer() {
        retryJob?.cancel()
        retryJob = null
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        return when (keyCode) {
            KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_SETTINGS -> {
                toggleMenuBar()
                true
            }
            KeyEvent.KEYCODE_0, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                hideMenuBar()
                loadNocWeb()
                Toast.makeText(this, "Memuat ulang NOC...", Toast.LENGTH_SHORT).show()
                true
            }
            KeyEvent.KEYCODE_1 -> { applyWebTheme("cyberpunk"); true }
            KeyEvent.KEYCODE_2 -> { applyWebTheme("matrix"); true }
            KeyEvent.KEYCODE_3 -> { applyWebTheme("sapphire"); true }
            KeyEvent.KEYCODE_4 -> { applyWebTheme("amoled"); true }
            KeyEvent.KEYCODE_5 -> { applyWebTheme("amber"); true }
            KeyEvent.KEYCODE_BACK -> {
                when {
                    binding.menuBar.visibility == View.VISIBLE -> {
                        hideMenuBar()
                        true
                    }
                    binding.webViewNoc.canGoBack() -> {
                        binding.webViewNoc.goBack()
                        true
                    }
                    else -> super.onKeyDown(keyCode, event)
                }
            }
            else -> super.onKeyDown(keyCode, event)
        }
    }
}

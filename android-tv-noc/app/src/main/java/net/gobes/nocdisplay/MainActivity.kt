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
import net.gobes.nocdisplay.voice.NocVoiceLogic

/**
 * GobesNet NOC TV v1.1.1: WebView saja.
 *
 * Buka langsung wallboard domain https://www.gobes.my.id/noc?tv=1
 * dari mana saja, persis tampilan web. Sertifikat domain dibenarkan
 * root CA bundel (NocTls) agar Android 6 mengenali rantai Cloudflare.
 * Tanpa login, tanpa input MikroTik, tanpa pengaturan rumit.
 * Remote: OK = muat ulang, BACK = keluar, MENU = menu sederhana
 * (Muat Ulang / Tema / Suara / Update / Tutup), MUTE = bisu.
 * Server/WiFi putus: banner kecil label data terakhir, pulih sendiri.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var appSettings: AppSettings

    private var retryJob: Job? = null
    private var hasWebError = false
    private var activeServerUrl: String = NocServerLogic.PUBLIC_URL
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
    private var lastDataConfirmedAt = 0L
    private var healthJob: Job? = null
    private var healthFailures = 0
    private var connectionLost = false
    private var voiceJob: Job? = null
    private var popupJob: Job? = null
    private val speechQueue = ArrayDeque<String>()
    private var speechPlaying = false
    private var mediaPlayer: android.media.MediaPlayer? = null
    private var speechContinuation: kotlinx.coroutines.CancellableContinuation<Boolean>? = null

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
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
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

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemUI()
    }

    override fun onDestroy() {
        loadGeneration += 1
        hideLoading()
        cancelRetryTimer()
        healthJob?.cancel()
        healthJob = null
        voiceJob?.cancel()
        voiceJob = null
        popupJob?.cancel()
        try { mediaPlayer?.release() } catch (_: Exception) {}
        mediaPlayer = null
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
        binding.btnMenuSound.setOnClickListener { toggleMute() }
        updateSoundButton()
        binding.btnMenuUpdate.setOnClickListener {
            hideMenuBar()
            checkUpdateManual()
        }
        binding.btnMenuClose.setOnClickListener { hideMenuBar() }
    }

    private fun checkUpdateManual() {
        NocUpdateHelper.checkForUpdate(this, manual = true)
    }

    private fun updateSoundButton() {
        binding.btnMenuSound.text = if (appSettings.muted) "SUARA: BISU" else "SUARA: HIDUP"
    }

    /**
     * Bisu/hidup suara wallboard dari remote. Suara web sendiri
     * bawaan mati (hanya bunyi kritis bila Imam mengaktifkan Audio /
     * Suara AI di web); bisu mematikan keduanya + media/TTS yang
     * sedang bunyi, tanpa popup yang menutupi wallboard.
     */
    private fun toggleMute() {
        appSettings.muted = !appSettings.muted
        if (appSettings.muted) {
            speechQueue.clear()
            try { mediaPlayer?.stop() } catch (_: Exception) {}
            speechContinuation?.let {
                if (it.isActive) it.resumeWith(Result.success(true))
            }
            speechContinuation = null
        }
        updateSoundButton()
        applyMuteToPage()
        Toast.makeText(
            this,
            if (appSettings.muted) "Suara wallboard dibisukan" else "Suara wallboard dihidupkan",
            Toast.LENGTH_SHORT
        ).show()
    }

    private fun applyMuteToPage() {
        val muted = appSettings.muted
        val js = if (muted) {
            "(function(){try{if(typeof toggleNocVoice==='function')toggleNocVoice(false);}catch(e){}" +
                "try{if(typeof isAudioAlertEnabled!=='undefined'&&isAudioAlertEnabled&&" +
                "typeof toggleAudioAlert==='function')toggleAudioAlert();}catch(e){}" +
                "try{document.querySelectorAll('audio,video').forEach(function(m){m.muted=true;m.pause();});}catch(e){}" +
                "try{if(window.speechSynthesis)speechSynthesis.cancel();}catch(e){}})()"
        } else {
            "(function(){try{document.querySelectorAll('audio,video')" +
                ".forEach(function(m){m.muted=false;});}catch(e){}})()"
        }
        binding.webViewNoc.evaluateJavascript(js, null)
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
                userAgentString = "GobesNetNocTV/1.1.1 (Android TV Leanback)"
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
                            setRequestProperty("User-Agent", "GobesNetNocTV/1.1.1")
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

                /** Wallboard tidak boleh tersesat keluar server NOC. */
                @Deprecated("Deprecated in Java")
                override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean =
                    !NocServerLogic.isAllowedNavigation(url)

                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean = !NocServerLogic.isAllowedNavigation(request?.url?.toString())

                /** Renderer WebView mati (RAM STB kecil): muat ulang sendiri. */
                override fun onRenderProcessGone(
                    view: WebView?,
                    detail: android.webkit.RenderProcessGoneDetail?
                ): Boolean {
                    wallboardReady = false
                    hasWebError = false
                    loadNocWeb(force = true)
                    return true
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
                        // Sebab persis dari Android, bukan tebakan:
                        // tanggal TV salah adalah penyebab tersering
                        // di STB (sertifikat ditolak belum/sudah lewat
                        // masa berlaku), beda dari CA tidak dikenal.
                        val sebab = when (error?.primaryError) {
                            SslError.SSL_DATE_INVALID, SslError.SSL_EXPIRED,
                            SslError.SSL_NOTYETVALID ->
                                "Jam/tanggal TV ini salah sehingga sertifikat ditolak. " +
                                    "Atur Pengaturan TV > Tanggal & waktu > otomatis, lalu Coba Lagi."
                            SslError.SSL_IDMISMATCH ->
                                "Nama domain sertifikat tidak cocok. Periksa internet TV, lalu Coba Lagi."
                            else ->
                                "Periksa jam/tanggal TV dan internetnya, lalu Coba Lagi. " +
                                    "Bila tetap, pencet CEK UPDATE."
                        }
                        showOfflineOverlay(
                            title = "Sertifikat Server NOC Tidak Dikenali TV Ini",
                            subtitle = "Target: $activeServerUrl. $sebab"
                        )
                        scheduleAutoRetry()
                    }
                }
            }

            webChromeClient = object : WebChromeClient() {
                /** Mic/kamera tidak pernah diizinkan di wallboard TV. */
                override fun onPermissionRequest(request: android.webkit.PermissionRequest?) {
                    request?.deny()
                }

                override fun onGeolocationPermissionsShowPrompt(
                    origin: String?,
                    callback: android.webkit.GeolocationPermissions.Callback?
                ) {
                    callback?.invoke(origin, false, false)
                }

                /** Dialog JS tidak boleh menutupi wallboard. */
                override fun onJsAlert(
                    view: WebView?, url: String?, message: String?,
                    result: android.webkit.JsResult?
                ): Boolean {
                    result?.cancel()
                    return true
                }

                override fun onJsConfirm(
                    view: WebView?, url: String?, message: String?,
                    result: android.webkit.JsResult?
                ): Boolean {
                    result?.cancel()
                    return true
                }

                override fun onJsPrompt(
                    view: WebView?, url: String?, message: String?, defaultValue: String?,
                    result: android.webkit.JsPromptResult?
                ): Boolean {
                    result?.cancel()
                    return true
                }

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

    /** Audit46 splash TV: overlay loading baru hilang sesudah
     * frame wallboard benar-benar terlukis (postVisualState),
     * bukan kilatan latar kosong di antaranya. Gagal/timeout
     * visual-state tetap menyembunyikan overlay. */
    private fun hideLoadingAfterPaint() {
        if (binding.loadingOverlay.visibility != View.VISIBLE) {
            hideLoading(); return
        }
        var done = false
        val finish = {
            if (!done) { done = true; hideLoading() }
        }
        try {
            binding.webViewNoc.postVisualStateCallback(
                System.nanoTime(),
                object : WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) {
                        runOnUiThread { finish() }
                    }
                }
            )
            binding.loadingOverlay.postDelayed({ finish() }, 1500)
        } catch (_: Exception) {
            finish()
        }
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
                if (seconds >= 8L && !hasWebError) {
                    if (binding.loadingActions.visibility != View.VISIBLE) {
                        binding.loadingActions.visibility = View.VISIBLE
                        binding.btnLoadingRetry.requestFocus()
                    }
                    binding.tvLoadingDetail.text =
                        "Masih memuat ${seconds} detik. Server lambat atau belum terjangkau."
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
        if (dataConfirmed) {
            retryAttempt = 0
            lastDataConfirmedAt = System.currentTimeMillis()
            healthFailures = 0
            connectionLost = false
            binding.tvConnectionBanner.visibility = View.GONE
        }
        applyMuteToPage()
        startHealthWatchdog()
        startVoiceWatchdog()
        hasWebError = false
        cancelRetryTimer()
        hideLoadingAfterPaint()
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
            // Halaman tampil tetapi data tidak terkonfirmasi 90 detik:
            // jangan diam di wallboard basi, coba server cadangan /
            // muat ulang dengan jeda anti-spam.
            if (isActive && generation == loadGeneration && !hasWebError &&
                lastDataConfirmedAt < startedAt
            ) {
                if (!tryNextCandidate("Data jaringan belum masuk")) {
                    hasWebError = true
                    wallboardReady = false
                    showLoading(
                        step = 3,
                        detail = "Data jaringan belum masuk. Mencoba lagi otomatis.",
                        showActions = true
                    )
                    scheduleAutoRetry()
                }
            }
        }
    }

    /**
     * Sesudah wallboard siap, periksa berkala server aktif + data
     * halaman. Putus: banner kecil (tidak menutupi) berisi jam data
     * terakhir; sambung lagi: muat ulang sendiri sekali.
     */
    private fun startHealthWatchdog() {
        if (healthJob?.isActive == true) return
        healthJob = lifecycleScope.launch {
            while (isActive && !isFinishing && !isDestroyed) {
                delay(30_000L)
                if (!wallboardReady || hasWebError) continue
                val reachable = probeWithTimeout(activeServerUrl)
                if (reachable) {
                    val dataOk = withTimeoutOrNull(1_200L) {
                        suspendCancellableCoroutine<Boolean> { cont ->
                            binding.webViewNoc.evaluateJavascript(
                                "(function(){var p=document.getElementById('header-pulse-text');" +
                                    "return !!(p&&p.textContent.trim()!==''&&" +
                                    "p.textContent.trim()!=='MEMUAT');})()"
                            ) { value ->
                                if (cont.isActive) {
                                    cont.resumeWith(Result.success(value == "true"))
                                }
                            }
                        }
                    } ?: false
                    if (dataOk) {
                        lastDataConfirmedAt = System.currentTimeMillis()
                        healthFailures = 0
                        if (connectionLost) {
                            connectionLost = false
                            binding.tvConnectionBanner.visibility = View.GONE
                            loadNocWeb(force = true)
                        }
                        continue
                    }
                }
                healthFailures += 1
                if (healthFailures >= 2 && !connectionLost) {
                    connectionLost = true
                    val last = if (lastDataConfirmedAt > 0L) {
                        java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale("id", "ID"))
                            .apply {
                                timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta")
                            }.format(java.util.Date(lastDataConfirmedAt)) + " WIB"
                    } else {
                        "belum terkonfirmasi"
                    }
                    binding.tvConnectionBanner.text =
                        "Koneksi ke server NOC terputus • data terakhir $last • " +
                            "mencoba pulih otomatis, tekan OK untuk muat ulang"
                    binding.tvConnectionBanner.visibility = View.VISIBLE
                    binding.tvConnectionBanner.bringToFront()
                }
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
        showLoading(step = 1, detail = "Menghubungkan www.gobes.my.id")
        startLoadingElapsed(generation)

        lifecycleScope.launch {
            var chosen: String? = null
            for ((index, candidate) in candidates.withIndex()) {
                if (generation != loadGeneration) return@launch
                activeServerUrl = candidate
                candidateIndex = index
                showLoading(
                    step = 1,
                    detail = "Menghubungkan www.gobes.my.id"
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

    private suspend fun probeWithTimeout(serverUrl: String): Boolean {
        // Timeout keras: resolusi DNS yang menggantung (WiFi putus)
        // adalah blocking IO yang tidak bisa dibatalkan coroutine,
        // jadi probe dijalankan di thread terpisah dan ditinggalkan
        // bila melewati batas, bukan ditunggu.
        val timeoutMs = NocLoadingLogic.probeTimeoutMs(serverUrl) + 1_500L
        return withContext(Dispatchers.IO) {
            val executor = java.util.concurrent.Executors.newSingleThreadExecutor()
            try {
                executor.submit<Boolean> { probeServer(serverUrl) }
                    .get(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS)
            } catch (_: Exception) {
                false
            } finally {
                executor.shutdownNow()
            }
        }
    }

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
        showLoading(step = 1, detail = "$reason. Mencoba lagi…")
        startLoadingElapsed(generation)
        lifecycleScope.launch {
            val reachable = probeWithTimeout(activeServerUrl)
            if (generation != loadGeneration) return@launch
            if (!reachable) {
                if (!tryNextCandidate(reason)) {
                    hasWebError = true
                    showLoading(
                        step = 1,
                        detail = "Server www.gobes.my.id belum menjawab.",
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

    /**
     * Suara NOC TV kontrak GET /api/noc/voice-data?afterId=&limit= :
     * pembayaran PPPoE lunas (id stabil) bunyi + popup nama+nominal
     * tepat sekali, laporan summary per jam. Hormati speak server
     * (segar + jam tenang 21-06), id terakhir persisten anti-dobel,
     * remote mute membisukan suara (popup tetap tampil).
     */
    private fun startVoiceWatchdog() {
        if (voiceJob?.isActive == true) return
        voiceJob = lifecycleScope.launch {
            while (isActive && !isFinishing && !isDestroyed) {
                if (wallboardReady && !hasWebError) {
                    try {
                        pollVoiceData()
                    } catch (_: Exception) {
                        // Server/WiFi putus: banner kesehatan yang
                        // memberi label, suara diam sampai pulih.
                    }
                }
                delay(10_000L)
            }
        }
    }

    private fun serverBaseUrl(): String =
        activeServerUrl.substringBefore("/noc")

    private suspend fun fetchText(url: String, maxBytes: Int): String? =
        withContext(Dispatchers.IO) {
            try {
                val conn = NocTls.apply(
                    this@MainActivity,
                    java.net.URL(url).openConnection() as java.net.HttpURLConnection
                ).apply {
                    connectTimeout = 5_000
                    readTimeout = 15_000
                    setRequestProperty("User-Agent", "GobesNetNocTV/1.1.1")
                    setRequestProperty("Cache-Control", "no-cache")
                }
                try {
                    if (conn.responseCode !in 200..299) return@withContext null
                    conn.inputStream.use { input ->
                        val out = java.io.ByteArrayOutputStream()
                        val buf = ByteArray(16 * 1024)
                        while (true) {
                            val read = input.read(buf)
                            if (read <= 0) break
                            out.write(buf, 0, read)
                            if (out.size() > maxBytes) return@withContext null
                        }
                        out.toString("UTF-8")
                    }
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {
                null
            }
        }

    private suspend fun pollVoiceData() {
        val afterId = appSettings.lastVoicePaymentId
        val url = serverBaseUrl() + "/api/noc/voice-data?afterId=" +
            java.net.URLEncoder.encode(afterId, "UTF-8") + "&limit=10"
        val body = fetchText(url, 512 * 1024) ?: return
        val root = org.json.JSONObject(body)
        if (!root.optBoolean("ok", false)) return
        val speechAllowed = root.optBoolean("speechAllowed", false)

        val payments = root.optJSONArray("payments")
        if (afterId.isEmpty()) {
            // Baseline: pembayaran lama tidak dibunyikan susulan.
            val latest = root.optString("latestPaymentId", "")
            if (latest.isNotEmpty()) appSettings.lastVoicePaymentId = latest
        } else if (payments != null) {
            for (i in 0 until payments.length()) {
                val p = payments.optJSONObject(i) ?: continue
                val id = p.optString("id", "")
                if (id.isEmpty() || id == appSettings.lastVoicePaymentId) continue
                // Simpan id dulu: tepat sekali walau suara gagal.
                appSettings.lastVoicePaymentId = id
                if (p.optBoolean("speak", false) && p.optBoolean("fresh", false)) {
                    showPaymentPopup(
                        p.optString("customerName", "Pelanggan"),
                        p.optLong("amount", 0L)
                    )
                    enqueueSpeech(p.optString("speechText", ""))
                }
            }
        }

        val summary = root.optJSONObject("summary") ?: return
        val summaryId = summary.optString("id", "")
        if (summaryId.isEmpty() || summaryId == appSettings.lastSummaryId) return
        appSettings.lastSummaryId = summaryId
        val cal = java.util.Calendar.getInstance(
            java.util.TimeZone.getTimeZone("Asia/Jakarta")
        )
        val minuteWib = cal.get(java.util.Calendar.MINUTE)
        // Laporan hanya di awal jam; summary yang baru terlihat di
        // tengah jam tidak dibunyikan terlambat.
        if (summary.optBoolean("speak", false) && speechAllowed && minuteWib < 5) {
            val text = summary.optString("speechText", "")
            showReportPopup(text)
            enqueueSpeech(text)
        }
    }

    private fun showPaymentPopup(name: String, amount: Long) {
        binding.tvPaymentTitle.text = "PEMBAYARAN PPPoE LUNAS"
        binding.tvPaymentName.textSize = 28f
        binding.tvPaymentName.text = NocVoiceLogic.cleanName(name)
        binding.tvPaymentAmount.visibility = View.VISIBLE
        binding.tvPaymentAmount.text = NocVoiceLogic.rupiahPopup(amount)
        showPopupFor(12_000L)
    }

    private fun showReportPopup(text: String) {
        binding.tvPaymentTitle.text = "LAPORAN JARINGAN"
        binding.tvPaymentName.textSize = 16f
        binding.tvPaymentName.text = text
        binding.tvPaymentAmount.visibility = View.GONE
        showPopupFor(20_000L)
    }

    private fun showPopupFor(ms: Long) {
        binding.paymentPopup.visibility = View.VISIBLE
        binding.paymentPopup.bringToFront()
        popupJob?.cancel()
        popupJob = lifecycleScope.launch {
            delay(ms)
            binding.paymentPopup.visibility = View.GONE
        }
    }

    /** Antrean suara satu-satu; mute remote = tidak bunyi. */
    private fun enqueueSpeech(rawText: String) {
        val text = NocVoiceLogic.sanitizeSpeech(rawText)
        if (text.isEmpty() || appSettings.muted) return
        speechQueue.addLast(text.take(600))
        playNextSpeech()
    }

    private fun playNextSpeech() {
        if (speechPlaying || speechQueue.isEmpty()) return
        if (appSettings.muted) {
            speechQueue.clear()
            return
        }
        val text = speechQueue.removeFirst()
        speechPlaying = true
        lifecycleScope.launch {
            val played = try {
                playServerTts(text)
            } catch (_: Exception) {
                false
            }
            if (!played) playAndroidTts(text)
            speechPlaying = false
            playNextSpeech()
        }
    }

    /** Suara Cindy dari server (TTS Indonesia), bukan TTS TV lama. */
    private suspend fun playServerTts(text: String): Boolean {
        val url = serverBaseUrl() + "/api/noc/ai-voice/tts?text=" +
            java.net.URLEncoder.encode(text, "UTF-8")
        val file = withContext(Dispatchers.IO) {
            try {
                val conn = NocTls.apply(
                    this@MainActivity,
                    java.net.URL(url).openConnection() as java.net.HttpURLConnection
                ).apply {
                    connectTimeout = 5_000
                    readTimeout = 30_000
                    setRequestProperty("User-Agent", "GobesNetNocTV/1.1.1")
                }
                try {
                    if (conn.responseCode !in 200..299) return@withContext null
                    val out = java.io.File(cacheDir, "noc-voice.mp3")
                    conn.inputStream.use { input ->
                        java.io.FileOutputStream(out).use { input.copyTo(it) }
                    }
                    if (out.length() > 0) out else null
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {
                null
            }
        } ?: return false
        return suspendCancellableCoroutine { cont ->
            speechContinuation = cont
            try {
                mediaPlayer?.release()
                val player = android.media.MediaPlayer()
                mediaPlayer = player
                player.setDataSource(file.absolutePath)
                player.setOnCompletionListener {
                    if (cont.isActive) cont.resumeWith(Result.success(true))
                }
                player.setOnErrorListener { _, _, _ ->
                    if (cont.isActive) cont.resumeWith(Result.success(false))
                    true
                }
                player.prepare()
                player.start()
            } catch (_: Exception) {
                if (cont.isActive) cont.resumeWith(Result.success(false))
            }
        }
    }

    private suspend fun playAndroidTts(text: String) {
        withTimeoutOrNull(30_000L) {
            suspendCancellableCoroutine<Boolean> { cont ->
                var tts: android.speech.tts.TextToSpeech? = null
                tts = android.speech.tts.TextToSpeech(this@MainActivity) { status ->
                    if (status != android.speech.tts.TextToSpeech.SUCCESS) {
                        if (cont.isActive) cont.resumeWith(Result.success(false))
                        return@TextToSpeech
                    }
                    val engine = tts ?: return@TextToSpeech
                    engine.language = java.util.Locale("id", "ID")
                    engine.setOnUtteranceProgressListener(
                        object : android.speech.tts.UtteranceProgressListener() {
                            override fun onStart(id: String?) {}
                            override fun onDone(id: String?) {
                                engine.shutdown()
                                if (cont.isActive) {
                                    cont.resumeWith(Result.success(true))
                                }
                            }
                            @Deprecated("Deprecated in Java")
                            override fun onError(id: String?) {
                                engine.shutdown()
                                if (cont.isActive) {
                                    cont.resumeWith(Result.success(false))
                                }
                            }
                        }
                    )
                    engine.speak(
                        text,
                        android.speech.tts.TextToSpeech.QUEUE_FLUSH,
                        null,
                        "gobes-noc-voice"
                    )
                }
            }
        }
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
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER,
            KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                // OK = muat ulang, kecuali menu/loading/offline tampil
                // (di sana OK menekan tombol yang terfokus).
                if (binding.menuBar.visibility == View.VISIBLE ||
                    binding.loadingOverlay.visibility == View.VISIBLE ||
                    binding.offlineOverlay.visibility == View.VISIBLE
                ) {
                    super.onKeyDown(keyCode, event)
                } else {
                    loadNocWeb()
                    Toast.makeText(this, "Memuat ulang NOC...", Toast.LENGTH_SHORT).show()
                    true
                }
            }
            KeyEvent.KEYCODE_VOLUME_MUTE, KeyEvent.KEYCODE_M -> {
                toggleMute()
                true
            }
            KeyEvent.KEYCODE_1 -> { applyWebTheme("cyberpunk"); true }
            KeyEvent.KEYCODE_2 -> { applyWebTheme("matrix"); true }
            KeyEvent.KEYCODE_3 -> { applyWebTheme("sapphire"); true }
            KeyEvent.KEYCODE_4 -> { applyWebTheme("amoled"); true }
            KeyEvent.KEYCODE_5 -> { applyWebTheme("amber"); true }
            KeyEvent.KEYCODE_BACK -> {
                // BACK = tutup menu, atau keluar aplikasi.
                if (binding.menuBar.visibility == View.VISIBLE) {
                    hideMenuBar()
                } else {
                    finish()
                }
                true
            }
            else -> super.onKeyDown(keyCode, event)
        }
    }
}

package net.gobes.nocdisplay

import android.graphics.Color
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.net.http.SslError
import android.webkit.SslErrorHandler
import android.webkit.WebResourceResponse
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.withContext
import net.gobes.nocdisplay.databinding.ActivityMainBinding
import net.gobes.nocdisplay.mikrotik.MikrotikRepository
import net.gobes.nocdisplay.model.NocSnapshot
import net.gobes.nocdisplay.net.NocLoadingLogic
import net.gobes.nocdisplay.net.NocServerLogic
import net.gobes.nocdisplay.net.NocTls
import net.gobes.nocdisplay.settings.AppSettings
import net.gobes.nocdisplay.ui.SettingsDialog
import net.gobes.nocdisplay.update.NocUpdateHelper
import net.gobes.nocdisplay.ui.theme.NocTheme
import net.gobes.nocdisplay.ui.theme.ThemeMode
import net.gobes.nocdisplay.ui.views.InterfaceMatrixAdapter
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var appSettings: AppSettings
    private lateinit var repository: MikrotikRepository
    private lateinit var interfaceAdapter: InterfaceMatrixAdapter

    private var pollerJob: Job? = null
    private var clockJob: Job? = null
    private var retryJob: Job? = null
    private var hasWebError = false
    private var settingsDialog: SettingsDialog? = null
    private var webThemeIndex = 0
    private var activeServerUrl: String = AppSettings.DEFAULT_SERVER_URL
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

    private val timeFormat = SimpleDateFormat("HH:mm:ss 'WIB'", Locale("id", "ID"))
    private val dateFormat = SimpleDateFormat("EEEE, dd MMM yyyy", Locale("id", "ID"))

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        hideSystemUI()

        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        appSettings = AppSettings(this)
        repository = MikrotikRepository(appSettings)

        setupUI()
        setupEngineMode()
        // Cek update dijadwalkan sesudah wallboard benar-benar siap,
        // bukan 8 detik saat STB masih memuat halaman/data.
    }

    override fun onResume() {
        super.onResume()
        hideSystemUI()
        if (appSettings.useWebEngine) {
            binding.webViewNoc.onResume()
            binding.webViewNoc.resumeTimers()
        }
        // Sesudah izin "pasang aplikasi" diberikan di Pengaturan TV,
        // tawarkan installer untuk APK yang sudah terunduh.
        NocUpdateHelper.resumePendingInstall(this)
    }

    private fun hideSystemUI() {
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_FULLSCREEN
        )
    }

    private fun setupUI() {
        // Native UI setup
        interfaceAdapter = InterfaceMatrixAdapter()
        binding.rvInterfaces.apply {
            layoutManager = LinearLayoutManager(this@MainActivity, LinearLayoutManager.HORIZONTAL, false)
            adapter = interfaceAdapter
        }

        binding.btnOpenSettings.setOnClickListener {
            openSettingsDialog()
        }

        binding.btnQuickTheme.setOnClickListener {
            cycleTheme()
        }

        // Offline overlay buttons
        binding.btnRetryNow.setOnClickListener {
            loadNocWeb()
        }

        binding.btnSettingsFromOffline.setOnClickListener {
            openSettingsDialog()
        }
        binding.btnLoadingRetry.setOnClickListener { loadNocWeb() }
        binding.btnLoadingSettings.setOnClickListener { openSettingsDialog() }

        // WebView configuration for TV Leanback
        setupWebView()
    }

    private fun setupWebView() {
        binding.webViewNoc.apply {
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                useWideViewPort = true
                loadWithOverviewMode = true
                setSupportZoom(false)
                builtInZoomControls = false
                mediaPlaybackRequiresUserGesture = false
                // Cache HTTP bawaan WebView: aset statis dari cache,
                // halaman/API tetap divalidasi server (LOAD_DEFAULT).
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
                userAgentString = "GobesNetNocTV/1.0.7 (Android TV Leanback; Mobile Safari)"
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
                            setRequestProperty("User-Agent", "GobesNetNocTV/1.0.7")
                            request.requestHeaders?.forEach { (k, v) ->
                                if (!k.equals("Host", true) &&
                                    !k.equals("Accept-Encoding", true) &&
                                    !k.equals("Connection", true)) {
                                    setRequestProperty(k, v)
                                }
                            }
                            // Accept-Encoding TIDAK dipasang manual: bila
                            // HttpURLConnection yang memasangnya, ia juga
                            // membuka gzip otomatis sehingga stream ke
                            // WebView sudah polos.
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
                        // Header hop-by-hop dan hasil dekompresi tidak
                        // boleh diteruskan apa adanya ke WebView.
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
                            headers.keys.none { it.equals("Cache-Control", true) }) {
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
                    if (appSettings.useWebEngine && !wallboardReady) {
                        showLoading(
                            step = 2,
                            detail = NocServerLogic.label(activeServerUrl)
                        )
                    }
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    // Callback halaman lama (gagal/fallback) tidak boleh
                    // menandai server baru sebagai siap.
                    if (!url.isNullOrBlank() &&
                        !NocServerLogic.sameEndpoint(url, activeServerUrl)) return
                    if (!hasWebError && appSettings.useWebEngine) {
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
                                subtitle = "Dicoba: ${NocServerLogic.candidates(appSettings.serverUrl).joinToString(" lalu ")}"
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
                    // Server menjawab 404/500: jangan tampilkan halaman
                    // error mentah di TV, tampilkan overlay + retry.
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
                    // Jangan lanjutkan koneksi tidak aman diam-diam.
                    // Sertifikat tidak dikenal TV lama: coba server
                    // berikutnya (lokal LAN) otomatis.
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

    private fun setupEngineMode() {
        if (appSettings.useWebEngine) {
            // Mode 1: High-Performance Web Engine (Identik 100% noc.ejs)
            stopNativePoller()
            binding.nativeContainer.visibility = View.GONE
            loadNocWeb(force = true)
        } else {
            // Mode 2: Standalone Native Socket MikroTik
            binding.webViewNoc.visibility = View.GONE
            binding.offlineOverlay.visibility = View.GONE
            hideLoading()
            wallboardReady = true
            scheduleUpdateCheckAfterReady(dataConfirmed = true)
            binding.nativeContainer.visibility = View.VISIBLE
            applyTheme(appSettings.themeMode)
            startClock()
            startTelemetryPoller()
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
                    if (settingsDialog?.isShowing != true) {
                        binding.btnLoadingRetry.requestFocus()
                    }
                }
            }
        }
    }

    private fun scheduleUpdateCheckAfterReady(dataConfirmed: Boolean) {
        // Cek update hanya sesudah data wallboard benar-benar tampil,
        // bukan sekadar halaman termuat.
        if (!dataConfirmed || updateCheckScheduled) return
        updateCheckScheduled = true
        lifecycleScope.launch {
            delay(20_000L)
            if (!isFinishing && !isDestroyed && wallboardReady) {
                NocUpdateHelper.checkForUpdate(this@MainActivity, manual = false)
            } else {
                // Wallboard dimuat ulang di tengah jalan: izinkan
                // penjadwalan ulang sesudah siap lagi.
                updateCheckScheduled = false
            }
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
                // Callback evaluateJavascript yang tidak pernah kembali
                // tidak boleh menggantung coroutine selamanya.
                val ready = withTimeoutOrNull(1_200L) {
                    kotlinx.coroutines.suspendCancellableCoroutine<Boolean> { cont ->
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
                    elapsed >= NocLoadingLogic.DATA_READY_TIMEOUT_MS) {
                    // Halaman sudah termuat: jangan kunci TV di loading
                    // native. Overlay data bawaan wallboard tetap memberi
                    // status jujur; cek update menunggu data terkonfirmasi.
                    loadingReleased = true
                    markWallboardReady(dataConfirmed = false)
                }
                delay(500L)
            }
        }
    }

    private fun loadNocWeb(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force &&
            !NocLoadingLogic.manualRetryAllowed(lastLoadStartedAt, now)) {
            return
        }
        lastLoadStartedAt = now
        val generation = ++loadGeneration
        pageFinishedGeneration = -1
        wallboardReady = false
        hasWebError = false
        cancelRetryTimer()
        candidateIndex = 0
        val candidates = NocServerLogic.candidates(appSettings.serverUrl)
        activeServerUrl = candidates.first()
        binding.offlineOverlay.visibility = View.GONE
        binding.webViewNoc.visibility = View.VISIBLE
        binding.loadingProgress.isIndeterminate = true
        binding.loadingProgress.progress = 0
        showLoading(step = 1, detail = "Server lokal dicoba lebih dulu")
        startLoadingElapsed(generation)

        lifecycleScope.launch {
            // Probe TCP ringan saja. Dulu probe memanggil /api/noc/data
            // yang berat, lalu wallboard memanggil API yang sama lagi.
            var chosen: String? = null
            for ((index, candidate) in candidates.withIndex()) {
                if (generation != loadGeneration) return@launch
                activeServerUrl = candidate
                candidateIndex = index
                showLoading(
                    step = 1,
                    detail = if (index == 0) "Mencoba jalur tercepat lebih dulu"
                    else "Jalur sebelumnya belum menjawab, mencoba cadangan"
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
            // Halaman sudah selesai dimuat = fase data, bukan timeout
            // halaman; jangan pindah server hanya karena data lambat.
            if (generation != loadGeneration || wallboardReady || hasWebError ||
                pageFinishedGeneration == generation) return@launch
            if (!tryNextCandidate("Wallboard terlalu lama memuat")) {
                hasWebError = true
                showLoading(
                    step = 2,
                    detail = "Batas waktu 20 detik tercapai. Tekan Coba Lagi atau Pengaturan.",
                    showActions = true
                )
                scheduleAutoRetry()
            }
        }
    }

    /**
     * Probe dibatasi total (termasuk DNS yang tidak tunduk timeout
     * socket): UI tidak pernah menggantung menunggu resolver.
     */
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
        val candidates = NocServerLogic.candidates(appSettings.serverUrl)
        val next = candidateIndex + 1
        if (next >= candidates.size) return false
        candidateIndex = next
        activeServerUrl = candidates[next]
        hasWebError = false
        wallboardReady = false
        val generation = ++loadGeneration
        pageFinishedGeneration = -1
        showLoading(step = 1, detail = "$reason. Mencoba jalur cadangan…")
        startLoadingElapsed(generation)
        lifecycleScope.launch {
            val reachable = probeWithTimeout(activeServerUrl)
            if (generation != loadGeneration) return@launch
            if (!reachable) {
                if (!tryNextCandidate(reason)) {
                    hasWebError = true
                    showLoading(step = 1, detail = "Server cadangan belum menjawab.", showActions = true)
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

    private fun scheduleAutoRetry(incrementAttempt: Boolean = true) {
        cancelRetryTimer()
        retryJob = lifecycleScope.launch {
            if (incrementAttempt) retryAttempt += 1
            var seconds = NocLoadingLogic.retryDelaySeconds(retryAttempt)
            while (isActive && seconds > 0) {
                val text = "Mencoba menghubungkan kembali dalam ${seconds}s..."
                binding.tvRetryCountdown.text = text
                if (binding.loadingOverlay.visibility == View.VISIBLE &&
                    binding.loadingActions.visibility == View.VISIBLE) {
                    binding.tvLoadingDetail.text = text
                }
                delay(1000L)
                seconds--
            }
            if (isActive && !wallboardReady) {
                binding.tvRetryCountdown.text = "Sedang menghubungkan..."
                if (settingsDialog?.isShowing == true) {
                    // Jangan hilang diam-diam saat Pengaturan terbuka.
                    scheduleAutoRetry(incrementAttempt = false)
                } else {
                    loadNocWeb(force = true)
                }
            }
        }
    }

    private fun cancelRetryTimer() {
        retryJob?.cancel()
        retryJob = null
    }

    private fun openSettingsDialog() {
        // Tombol MENU berulang tidak boleh menumpuk dialog.
        if (settingsDialog?.isShowing == true) return
        val dialog = SettingsDialog(this, appSettings, repository) { configChanged ->
            if (configChanged) {
                setupEngineMode()
            }
        }
        settingsDialog = dialog
        dialog.setOnDismissListener { if (settingsDialog === dialog) settingsDialog = null }
        dialog.show()
    }

    private fun cycleTheme() {
        if (appSettings.useWebEngine) {
            // Web wallboard menyediakan switchTheme(nama), bukan
            // toggleTheme(); tombol tema lama mati di mode web.
            val webThemes = listOf("cyberpunk", "matrix", "sapphire", "amoled", "amber")
            webThemeIndex = (webThemeIndex + 1) % webThemes.size
            binding.webViewNoc.evaluateJavascript(
                "if (typeof switchTheme === 'function') switchTheme('${webThemes[webThemeIndex]}');",
                null
            )
            Toast.makeText(this, "Tema: ${webThemes[webThemeIndex]}", Toast.LENGTH_SHORT).show()
            return
        }
        val modes = ThemeMode.values()
        val nextIdx = (appSettings.themeMode.ordinal + 1) % modes.size
        val nextTheme = modes[nextIdx]
        appSettings.themeMode = nextTheme
        applyTheme(nextTheme)
        Toast.makeText(this, "Tema: ${nextTheme.title}", Toast.LENGTH_SHORT).show()
    }

    private fun applyTheme(mode: ThemeMode) {
        val palette = NocTheme.getPalette(mode)
        binding.rootContainer.setBackgroundColor(palette.bg)
        binding.tvAppTitle.setTextColor(palette.primaryRx)
        binding.btnQuickTheme.setTextColor(palette.primaryRx)

        binding.gaugeCpu.setThemeColors(
            primary = palette.primaryRx,
            secondary = palette.secondaryTx,
            track = palette.gaugeTrack,
            textPrimary = palette.textPrimary,
            textMuted = palette.textMuted
        )

        binding.gaugeRam.setThemeColors(
            primary = palette.secondaryTx,
            secondary = palette.primaryRx,
            track = palette.gaugeTrack,
            textPrimary = palette.textPrimary,
            textMuted = palette.textMuted
        )

        binding.waveChart.setThemeColors(
            rxColor = palette.primaryRx,
            txColor = palette.secondaryTx,
            gridColor = palette.gridLine,
            textPrimary = palette.textPrimary,
            textMuted = palette.textMuted
        )
    }

    private fun startClock() {
        clockJob?.cancel()
        clockJob = lifecycleScope.launch {
            while (isActive) {
                val now = Date()
                binding.tvDigitalClock.text = timeFormat.format(now)
                binding.tvDateDisplay.text = dateFormat.format(now)
                delay(1000L)
            }
        }
    }

    private fun startTelemetryPoller() {
        pollerJob?.cancel()
        pollerJob = lifecycleScope.launch {
            while (isActive) {
                val snapshot = repository.fetchSnapshot()
                withContext(Dispatchers.Main) {
                    renderSnapshot(snapshot)
                }
                delay(appSettings.refreshIntervalMs)
            }
        }
    }

    private fun stopNativePoller() {
        pollerJob?.cancel()
        pollerJob = null
        clockJob?.cancel()
        clockJob = null
        repository.close()
    }

    private fun renderSnapshot(s: NocSnapshot) {
        if (!s.isConnected) {
            binding.dotStatus.setBackgroundResource(R.drawable.shape_dot_red)
            binding.tvStatusText.setTextColor(Color.parseColor("#EF4444"))
            binding.tvStatusText.text = "OFFLINE (${s.routerIp})"
            binding.tvUptime.text = s.connectionError ?: "Koneksi terputus"
            return
        }

        binding.dotStatus.setBackgroundResource(R.drawable.shape_dot_green)
        binding.tvStatusText.setTextColor(Color.parseColor("#10B981"))
        binding.tvStatusText.text = "ONLINE (${s.routerIp})"

        val r = s.resource
        binding.tvRouterBoard.text = "${r.boardName} (v${r.version})"
        binding.tvUptime.text = "Uptime: ${r.uptime} • Cores: ${r.cpuCount} @ ${r.cpuFrequency}MHz"

        binding.tvKpiWanRx.text = String.format(Locale.US, "%.1f Mbps", s.wanRxMbps)
        binding.tvKpiWanTx.text = String.format(Locale.US, "%.1f Mbps", s.wanTxMbps)

        binding.tvKpiPppoe.text = "${s.pppoeCount} Sesi"
        binding.tvKpiHotspot.text = "${s.hotspotCount} User"

        val h = s.health
        binding.tvHealthTemp.text = if (h.temperature != null) "Temp: ${h.temperature.toInt()}°C" else "Temp: --"
        binding.tvHealthVolt.text = if (h.voltage != null) String.format(Locale.US, "Volt: %.1fV", h.voltage) else "Volt: --"

        val cpuPct = r.cpuLoad.coerceIn(0, 100)
        binding.gaugeCpu.setGaugeData(
            value = cpuPct.toFloat(),
            title = "CPU LOAD",
            subtitle = "$cpuPct%",
            max = 100f
        )

        val totalMb = r.totalMemory / (1024 * 1024)
        val freeMb = r.freeMemory / (1024 * 1024)
        val usedMb = (totalMb - freeMb).coerceAtLeast(0)
        val ramPct = if (totalMb > 0) ((usedMb.toDouble() / totalMb.toDouble()) * 100).toInt() else 0

        binding.gaugeRam.setGaugeData(
            value = ramPct.toFloat(),
            title = "RAM",
            subtitle = "$ramPct% ($usedMb/$totalMb MB)",
            max = 100f
        )

        binding.waveChart.addTrafficSample(s.wanRxMbps, s.wanTxMbps)
        interfaceAdapter.submitList(s.interfaces)
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        return when (keyCode) {
            KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_SETTINGS -> {
                openSettingsDialog()
                true
            }
            KeyEvent.KEYCODE_0, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                if (appSettings.useWebEngine) {
                    loadNocWeb()
                    Toast.makeText(this, "Memuat ulang NOC...", Toast.LENGTH_SHORT).show()
                } else {
                    startTelemetryPoller()
                }
                true
            }
            KeyEvent.KEYCODE_1 -> {
                if (appSettings.useWebEngine) {
                    binding.webViewNoc.evaluateJavascript("if (typeof switchTheme === 'function') switchTheme('cyberpunk');", null)
                } else {
                    appSettings.themeMode = ThemeMode.CYBERPUNK_NEON
                    applyTheme(ThemeMode.CYBERPUNK_NEON)
                }
                true
            }
            KeyEvent.KEYCODE_2 -> {
                if (appSettings.useWebEngine) {
                    binding.webViewNoc.evaluateJavascript("if (typeof switchTheme === 'function') switchTheme('matrix');", null)
                } else {
                    appSettings.themeMode = ThemeMode.EMERALD_MATRIX
                    applyTheme(ThemeMode.EMERALD_MATRIX)
                }
                true
            }
            KeyEvent.KEYCODE_3 -> {
                if (appSettings.useWebEngine) {
                    binding.webViewNoc.evaluateJavascript("if (typeof switchTheme === 'function') switchTheme('sapphire');", null)
                } else {
                    appSettings.themeMode = ThemeMode.SAPPHIRE_BLUE
                    applyTheme(ThemeMode.SAPPHIRE_BLUE)
                }
                true
            }
            KeyEvent.KEYCODE_4 -> {
                if (appSettings.useWebEngine) {
                    binding.webViewNoc.evaluateJavascript("if (typeof switchTheme === 'function') switchTheme('amoled');", null)
                } else {
                    appSettings.themeMode = ThemeMode.AMOLED_DARK
                    applyTheme(ThemeMode.AMOLED_DARK)
                }
                true
            }
            KeyEvent.KEYCODE_5 -> {
                if (appSettings.useWebEngine) {
                    binding.webViewNoc.evaluateJavascript("if (typeof switchTheme === 'function') switchTheme('amber');", null)
                } else {
                    appSettings.themeMode = ThemeMode.AMBER_SUNSET
                    applyTheme(ThemeMode.AMBER_SUNSET)
                }
                true
            }
            KeyEvent.KEYCODE_BACK -> {
                if (appSettings.useWebEngine && binding.webViewNoc.canGoBack()) {
                    binding.webViewNoc.goBack()
                    true
                } else {
                    super.onKeyDown(keyCode, event)
                }
            }
            else -> super.onKeyDown(keyCode, event)
        }
    }

    override fun onPause() {
        if (appSettings.useWebEngine) {
            binding.webViewNoc.onPause()
            binding.webViewNoc.pauseTimers()
        }
        super.onPause()
    }

    override fun onDestroy() {
        loadGeneration += 1
        hideLoading()
        settingsDialog?.dismiss()
        settingsDialog = null
        super.onDestroy()
        stopNativePoller()
        cancelRetryTimer()
        (binding.webViewNoc.parent as? android.view.ViewGroup)
            ?.removeView(binding.webViewNoc)
        binding.webViewNoc.destroy()
    }
}

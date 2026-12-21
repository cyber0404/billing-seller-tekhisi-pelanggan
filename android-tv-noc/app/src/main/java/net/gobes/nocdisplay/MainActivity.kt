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
import kotlinx.coroutines.withContext
import net.gobes.nocdisplay.databinding.ActivityMainBinding
import net.gobes.nocdisplay.mikrotik.MikrotikRepository
import net.gobes.nocdisplay.model.NocSnapshot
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

        // Cek update online sekali saat aplikasi dibuka, tertunda agar
        // wallboard tampil dulu. Gagal/offline diam saja, popup hanya
        // bila ada versi lebih baru (pola APK Billing, tidak paksa).
        lifecycleScope.launch {
            delay(8_000L)
            if (!isFinishing && !isDestroyed) {
                NocUpdateHelper.checkForUpdate(this@MainActivity, manual = false)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        hideSystemUI()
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
                cacheMode = WebSettings.LOAD_DEFAULT
                userAgentString = "GobesNetNocTV/1.0.6 (Android TV Leanback; Mobile Safari)"
            }
            setBackgroundColor(Color.parseColor("#050B14"))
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
                            setRequestProperty("User-Agent", "GobesNetNocTV/1.0.6")
                            request.requestHeaders?.forEach { (k, v) ->
                                if (!k.equals("Host", true)) setRequestProperty(k, v)
                            }
                        }
                        val code = conn.responseCode
                        val type = conn.contentType ?: "text/html"
                        val mime = type.substringBefore(';').trim().ifEmpty { "text/html" }
                        val encoding = type.substringAfter("charset=", "UTF-8").trim()
                        val stream = if (code in 200..399) conn.inputStream else conn.errorStream
                        WebResourceResponse(mime, encoding, code, conn.responseMessage ?: "OK", conn.headerFields.filterKeys { it != null }.mapValues { it.value.joinToString(",") }, stream)
                    } catch (_: Exception) {
                        null
                    }
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    if (!hasWebError) {
                        binding.offlineOverlay.visibility = View.GONE
                        binding.webViewNoc.visibility = View.VISIBLE
                        cancelRetryTimer()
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
                        (errorResponse?.statusCode ?: 0) >= 400
                    ) {
                        hasWebError = true
                        showOfflineOverlay(
                            title = "Server NOC Menjawab HTTP ${errorResponse?.statusCode}",
                            subtitle = "Target: ${appSettings.serverUrl}"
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

            webChromeClient = WebChromeClient()
        }
    }

    private fun setupEngineMode() {
        if (appSettings.useWebEngine) {
            // Mode 1: High-Performance Web Engine (Identik 100% noc.ejs)
            stopNativePoller()
            binding.nativeContainer.visibility = View.GONE
            loadNocWeb()
        } else {
            // Mode 2: Standalone Native Socket MikroTik
            binding.webViewNoc.visibility = View.GONE
            binding.offlineOverlay.visibility = View.GONE
            binding.nativeContainer.visibility = View.VISIBLE
            applyTheme(appSettings.themeMode)
            startClock()
            startTelemetryPoller()
        }
    }

    private fun loadNocWeb() {
        hasWebError = false
        cancelRetryTimer()
        candidateIndex = 0
        val candidates = NocServerLogic.candidates(appSettings.serverUrl)
        binding.offlineOverlay.visibility = View.GONE
        binding.webViewNoc.visibility = View.VISIBLE
        // Probe berurutan: lokal LAN dulu untuk preset bawaan, agar
        // STB Android 6 langsung jalan tanpa edit URL manual.
        lifecycleScope.launch {
            val chosen = withContext(Dispatchers.IO) {
                candidates.firstOrNull { probeServer(it) } ?: candidates.first()
            }
            candidateIndex = candidates.indexOf(chosen).coerceAtLeast(0)
            activeServerUrl = chosen
            if (!NocServerLogic.isLocal(chosen) || candidates.size > 1) {
                Toast.makeText(
                    this@MainActivity,
                    "Server NOC: " + NocServerLogic.label(chosen),
                    Toast.LENGTH_SHORT
                ).show()
            }
            binding.webViewNoc.loadUrl(chosen)
        }
    }

    private fun probeServer(serverUrl: String): Boolean = try {
        val conn = NocTls.apply(
            this,
            java.net.URL(NocServerLogic.apiDataUrl(serverUrl)).openConnection()
                as java.net.HttpURLConnection
        ).apply {
            connectTimeout = 4_000
            readTimeout = 6_000
            requestMethod = "GET"
            setRequestProperty("User-Agent", "GobesNetNocTV/1.0.6")
        }
        try {
            // 500/503 JSON dari server asli tetap membuktikan server hidup.
            conn.responseCode in 200..399 || conn.responseCode in listOf(500, 503)
        } finally {
            conn.disconnect()
        }
    } catch (_: Exception) {
        false
    }

    private fun tryNextCandidate(reason: String): Boolean {
        val candidates = NocServerLogic.candidates(appSettings.serverUrl)
        val next = candidateIndex + 1
        if (next >= candidates.size) return false
        candidateIndex = next
        activeServerUrl = candidates[next]
        hasWebError = false
        Toast.makeText(
            this,
            "$reason. Mencoba " + NocServerLogic.label(activeServerUrl) + "...",
            Toast.LENGTH_LONG
        ).show()
        binding.offlineOverlay.visibility = View.GONE
        binding.webViewNoc.visibility = View.VISIBLE
        binding.webViewNoc.loadUrl(activeServerUrl)
        return true
    }

    private fun showOfflineOverlay(title: String, subtitle: String) {
        binding.webViewNoc.visibility = View.GONE
        binding.offlineOverlay.visibility = View.VISIBLE
        binding.tvOfflineTitle.text = title
        binding.tvOfflineSubtitle.text = subtitle
        binding.btnRetryNow.requestFocus()
    }

    private fun scheduleAutoRetry() {
        cancelRetryTimer()
        retryJob = lifecycleScope.launch {
            var seconds = 5
            while (isActive && seconds > 0) {
                binding.tvRetryCountdown.text = "Mencoba menghubungkan kembali dalam ${seconds}s..."
                delay(1000L)
                seconds--
            }
            if (isActive) {
                binding.tvRetryCountdown.text = "Sedang menghubungkan..."
                loadNocWeb()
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

    override fun onDestroy() {
        settingsDialog?.dismiss()
        settingsDialog = null
        super.onDestroy()
        stopNativePoller()
        cancelRetryTimer()
        binding.webViewNoc.destroy()
    }
}

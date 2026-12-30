package net.gobes.billing.ui.map

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import android.widget.Button
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.fragment.app.Fragment
import net.gobes.billing.CustomerApplication
import net.gobes.billing.util.WebViewPolicy
import net.gobes.billing.util.dpPx
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setPaddingDp

class NetworkMapFragment : Fragment() {
    companion object {
        fun newInstance(type: String): NetworkMapFragment = NetworkMapFragment().apply {
            arguments = Bundle().apply { putString("map_type", if (type == "voucher") "voucher" else "pppoe") }
        }
    }
    private val mapType: String get() = if (arguments?.getString("map_type") == "voucher") "voucher" else "pppoe"

    private var webView: WebView? = null
    private var rootLayoutRef: LinearLayout? = null
    private var progressBar: ProgressBar? = null
    private var errorBox: LinearLayout? = null
    private var errorText: TextView? = null
    private var topBar: LinearLayout? = null
    private var mapFullscreen = false
    private var mapLoading = false
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    @Volatile private var activeMapUrl = ""
    private var rendererRecreateTimes = mutableListOf<Long>()
    private var currentMapUrl: String = ""
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var fileChooserOrigin: String = ""
    private var webViewGeneration = 0
    // Dicatat dari shouldInterceptRequest (utas latar, audit 19 #8).
    @Volatile private var lastMainFrameMethod: String = "GET"
    private var loadScope: String = ""
    private var loadBase: String = ""
    private var loadToken: String = ""

    private val filePickerLauncher = registerForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == android.app.Activity.RESULT_OK &&
            fileChooserOrigin == currentMapUrl &&
            WebViewPolicy.isSameOrigin(currentMapUrl, getBaseUrl())) {
            val data = result.data
            val results: Array<Uri>? = when {
                data?.data != null -> arrayOf(data.data!!)
                data?.clipData != null -> {
                    val clipData = data.clipData!!
                    Array(clipData.itemCount) { i -> clipData.getItemAt(i).uri }
                }
                else -> null
            }
            fileChooserCallback?.onReceiveValue(results)
        } else {
            fileChooserCallback?.onReceiveValue(null)
        }
        fileChooserCallback = null
        fileChooserOrigin = ""
    }

    /** Keluar layar penuh saja (peta tetap terbuka), status bar pulih. */
    private fun setFullscreen(full: Boolean) {
        mapFullscreen = full
        topBar?.visibility = if (full) View.GONE else View.VISIBLE
        // Audit38 R5: progress + banner tidak mengambil strip
        // layar penuh; keluar hanya memulihkan yang memang aktif.
        progressBar?.visibility =
            if (!full && mapLoading) View.VISIBLE else View.GONE
        view?.let {
            net.gobes.billing.ui.admin.MaintenanceBanner.setSuppressed(it, full)
        }
        // Chrome aplikasi (bar atas + navigasi bawah + mic) ikut
        // sembunyi: layar penuh peta benar-benar penuh.
        (activity as? net.gobes.billing.ui.main.MainActivity)?.setChromeFullscreen(full)
        try {
            val act = activity ?: return
            @Suppress("DEPRECATION")
            act.window.decorView.systemUiVisibility = if (full)
                (View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY)
            else View.SYSTEM_UI_FLAG_VISIBLE
            if (!full) {
                // Pulihkan warna status bar sesuai tema aplikasi.
                net.gobes.billing.util.ThemeManager.applyToActivity(act)
            }
        } catch (_: Exception) {}
    }

    /** Audit38 R5: satu pintu progress peta. */
    private fun showMapProgress(value: Int) {
        mapLoading = true
        val clamped = value.coerceIn(0, 100)
        progressBar?.apply {
            progress = clamped
            contentDescription = "Memuat peta $clamped%"
            visibility = if (mapFullscreen) View.GONE else View.VISIBLE
        }
    }

    private fun hideMapProgress() {
        mapLoading = false
        progressBar?.visibility = View.GONE
    }

    private fun showMapError(message: String) {
        hideMapProgress()
        errorText?.text = message
        errorBox?.visibility = View.VISIBLE
    }

    private fun hideMapError() {
        errorBox?.visibility = View.GONE
    }

    private fun getBaseUrl(): String {
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (base.endsWith("/")) base.dropLast(1) else base
    }

    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreateView(
        inflater: LayoutInflater,
        container: ViewGroup?,
        savedInstanceState: Bundle?
    ): View {
        val ctx = requireContext()

        val rootLayout = LinearLayout(ctx).apply {
            rootLayoutRef = this
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0F172A"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        // 1. Top Bar
        val topBar = LinearLayout(ctx).apply {
            this@NetworkMapFragment.topBar = this
            orientation = LinearLayout.HORIZONTAL
            setBackgroundColor(Color.parseColor("#1E293B"))
            setPaddingDp(16, 16, 16, 16)
            gravity = android.view.Gravity.CENTER_VERTICAL
            elevation = dpPxF(8f)
        }

        val btnBack = ImageButton(ctx).apply {
            minimumWidth = (48 * resources.displayMetrics.density).toInt()
            minimumHeight = (48 * resources.displayMetrics.density).toInt()
            setImageResource(android.R.drawable.ic_menu_revert)
            setBackgroundColor(Color.TRANSPARENT)
            setColorFilter(Color.WHITE)
            setPaddingDp(12, 12, 12, 12)
            contentDescription = "Kembali"
            setOnClickListener {
                if (parentFragmentManager.backStackEntryCount > 0) {
                    parentFragmentManager.popBackStack()
                } else {
                    activity?.onBackPressedDispatcher?.onBackPressed()
                }
            }
        }
        topBar.addView(btnBack)

        val textLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginStart = dpPx(12)
            }
        }

        val tvTitle = TextView(ctx).apply {
            text = if (mapType == "voucher") "Peta Voucher" else "Peta PPPoE"
            setTextColor(Color.WHITE)
            textSize = 16f
            setTypeface(null, android.graphics.Typeface.BOLD)
        }

        val tvSubtitle = TextView(ctx).apply {
            text = if (mapType == "voucher") "Server • OLT • ODP • AP Voucher • Ubah Kabel" else "Server • OLT • ODP • Pelanggan • Ubah Kabel"
            setTextColor(Color.parseColor("#94A3B8"))
            textSize = 11.5f
        }

        textLayout.addView(tvTitle)
        textLayout.addView(tvSubtitle)
        topBar.addView(textLayout)

        val btnRefresh = ImageButton(ctx).apply {
            minimumWidth = (48 * resources.displayMetrics.density).toInt()
            minimumHeight = (48 * resources.displayMetrics.density).toInt()
            setImageResource(android.R.drawable.ic_menu_rotate)
            setBackgroundColor(Color.TRANSPARENT)
            setColorFilter(Color.parseColor("#38BDF8"))
            setPaddingDp(12, 12, 12, 12)
            contentDescription = "Muat Ulang Peta"
            setOnClickListener {
                reloadMap()
                Toast.makeText(ctx, "Memuat ulang peta...", Toast.LENGTH_SHORT).show()
            }
        }
        topBar.addView(btnRefresh)

        // Fullscreen peta: sembunyikan bar atas + status/nav bar HP.
        val btnFullscreen = ImageButton(ctx).apply {
            minimumWidth = (48 * resources.displayMetrics.density).toInt()
            minimumHeight = (48 * resources.displayMetrics.density).toInt()
            setImageResource(android.R.drawable.ic_menu_crop)
            setBackgroundColor(Color.TRANSPARENT)
            setColorFilter(Color.parseColor("#38BDF8"))
            setPaddingDp(12, 12, 12, 12)
            contentDescription = "Peta Layar Penuh"
            setOnClickListener {
                setFullscreen(!mapFullscreen)
                if (mapFullscreen) Toast.makeText(ctx,
                    "Layar penuh. Tekan Kembali untuk keluar dari layar penuh (peta tetap terbuka).",
                    Toast.LENGTH_SHORT).show()
            }
        }
        topBar.addView(btnFullscreen)

        rootLayout.addView(topBar)

        // 2. Progress Bar
        progressBar = ProgressBar(ctx, null, android.R.attr.progressBarStyleHorizontal).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpPx(6)
            )
            isIndeterminate = false
            max = 100
            progress = 0
            contentDescription = "Memuat peta 0%"
            visibility = View.VISIBLE
        }
        rootLayout.addView(progressBar)

        // 3. Layar error jelas (SSL/gagal muat) + coba lagi
        errorBox = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER
            setBackgroundColor(Color.parseColor("#7F1D1D"))
            setPaddingDp(24, 24, 24, 24)
            visibility = View.GONE
        }
        errorText = TextView(ctx).apply {
            text = "Peta gagal dimuat."
            setTextColor(Color.WHITE); textSize = 14f
            gravity = android.view.Gravity.CENTER
        }
        errorBox?.addView(errorText)
        errorBox?.addView(Button(ctx).apply {
            text = "🔄 Coba Lagi"
            minHeight = (48 * resources.displayMetrics.density).toInt()
            setOnClickListener { hideMapError(); loadMapUrl() }
        })
        rootLayout.addView(errorBox)

        // 4. WebView
        webView = WebView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            setBackgroundColor(Color.parseColor("#0B1120"))
        }

        setupWebView(webView!!)
        rootLayout.addView(webView)

        loadMapUrl()

        return rootLayout
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        // v188: layar kerja teknisi terkunci sebelum absen
        // masuk hari ini, dari pintu mana pun dibuka.
        if ((activity as? net.gobes.billing.ui.main.MainActivity)
                ?.guardTechAttendancePublic() == false) return
        super.onViewCreated(view, savedInstanceState)
        // Audit38 S1: banner pemeliharaan juga di layar ini
        // (admin/kasir saja; peran lain tidak fetch/polling).
        net.gobes.billing.ui.admin.MaintenanceBanner.attach(this)
        requireActivity().onBackPressedDispatcher.addCallback(
            viewLifecycleOwner,
            object : androidx.activity.OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (customView != null) {
                        hideCustomView()
                    } else if (mapFullscreen) {
                        setFullscreen(false)
                    } else if (webView?.canGoBack() == true) {
                        webView?.goBack()
                    } else {
                        isEnabled = false
                        requireActivity().onBackPressedDispatcher.onBackPressed()
                    }
                }
            }
        )
    }

    override fun onPause() {
        // Jangan tinggalkan status bar tersembunyi untuk layar lain.
        if (mapFullscreen) setFullscreen(false)
        super.onPause()
    }

    // Audit 18 #9: callback WebView peta lama tidak menyentuh
    // UI/kepercayaan unduhan sesudah recreate/destroy view.
    private fun isCurrentWebView(view: WebView?, gen: Int): Boolean =
        gen == webViewGeneration && view != null && view === webView &&
            isAdded && getView() != null

    private fun destroyWebViewFully(web: WebView) {
        try { web.stopLoading() } catch (_: Exception) {}
        try { web.setDownloadListener(null) } catch (_: Exception) {}
        try { web.webChromeClient = null } catch (_: Exception) {}
        try { web.webViewClient = android.webkit.WebViewClient() } catch (_: Exception) {}
        try { (web.parent as? android.view.ViewGroup)?.removeView(web) }
        catch (_: Exception) {}
        try { web.destroy() } catch (_: Exception) {}
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView(wv: WebView) {
        val myGeneration = ++webViewGeneration
        val s = wv.settings
        s.javaScriptEnabled = true
        s.domStorageEnabled = true
        s.allowFileAccess = false
        s.allowContentAccess = false
        @Suppress("DEPRECATION")
        s.allowFileAccessFromFileURLs = false
        @Suppress("DEPRECATION")
        s.allowUniversalAccessFromFileURLs = false
        s.setSupportZoom(true)
        s.builtInZoomControls = false
        s.displayZoomControls = false
        s.useWideViewPort = true
        s.loadWithOverviewMode = true
        s.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        s.setGeolocationEnabled(true)
        s.cacheMode = WebSettings.LOAD_DEFAULT
        s.setSupportMultipleWindows(false)
        s.javaScriptCanOpenWindowsAutomatically = false
        s.mediaPlaybackRequiresUserGesture = true
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            s.safeBrowsingEnabled = true
        }
        // Tema + tulisan Besar APK berlaku juga di peta web.
        net.gobes.billing.util.ThemeManager.applyToWebView(wv)
        // Peta tidak punya bridge native sama sekali.
        try { wv.removeJavascriptInterface("AndroidPrinter") } catch (_: Exception) {}

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(wv, false)

        wv.webChromeClient = object : WebChromeClient() {
            // Tombol "Layar Penuh" di halaman peta web: tampilkan
            // elemen peta memenuhi layar HP (sebelumnya tidak ada
            // penangan, jadi tidak terjadi apa-apa di WebView).
            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                if (!isCurrentWebView(wv, myGeneration)) {
                    callback?.onCustomViewHidden(); return
                }
                if (view == null) { callback?.onCustomViewHidden(); return }
                hideCustomView()
                customView = view; customViewCallback = callback
                val decor = activity?.window?.decorView as? android.view.ViewGroup
                decor?.addView(view, android.view.ViewGroup.LayoutParams(
                    android.view.ViewGroup.LayoutParams.MATCH_PARENT,
                    android.view.ViewGroup.LayoutParams.MATCH_PARENT))
                setFullscreen(true)
            }
            override fun onHideCustomView() {
                if (isCurrentWebView(wv, myGeneration)) hideCustomView()
            }
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (!isCurrentWebView(view, myGeneration)) return
                if (newProgress >= 100) hideMapProgress()
                else showMapProgress(newProgress)
            }

            override fun onCreateWindow(
                view: WebView?, isDialog: Boolean, isUserGesture: Boolean,
                resultMsg: android.os.Message?
            ): Boolean = false

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                if (!isCurrentWebView(webView, myGeneration)) {
                    filePathCallback?.onReceiveValue(null); return true
                }
                // Foto ODP dsb hanya untuk halaman peta origin server;
                // iframe eksternal sudah diblokir navigasinya.
                if (!WebViewPolicy.fileChooserAllowed(currentMapUrl, getBaseUrl())) {
                    filePathCallback?.onReceiveValue(null)
                    Toast.makeText(context,
                        "Pemilih berkas hanya untuk halaman peta server GobesNet.",
                        Toast.LENGTH_LONG).show()
                    return true
                }
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback
                fileChooserOrigin = currentMapUrl
                val intent = fileChooserParams?.createIntent()
                    ?: Intent(Intent.ACTION_GET_CONTENT).apply { type = "image/*" }
                return try {
                    filePickerLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    val cb = fileChooserCallback
                    fileChooserCallback = null; fileChooserOrigin = ""
                    try { cb?.onReceiveValue(null) } catch (_: Exception) {}
                    Toast.makeText(context, "Gagal membuka pemilih berkas",
                        Toast.LENGTH_SHORT).show()
                    true
                }
            }

            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: GeolocationPermissions.Callback?
            ) {
                if (!isCurrentWebView(wv, myGeneration)) {
                    callback?.invoke(origin, false, false); return
                }
                // Geolocation hanya untuk origin server billing sendiri,
                // bukan situs/iframe pihak ketiga mana pun.
                val allowed = isServerOrigin(origin)
                if (allowed && origin?.startsWith("http://") == true &&
                    !origin.contains("localhost") &&
                    !origin.contains("127.0.0.1")) {
                    Toast.makeText(context,
                        "Lokasi web lewat HTTP LAN bisa ditolak WebView; " +
                            "GPS aplikasi tetap dipakai.",
                        Toast.LENGTH_LONG).show()
                }
                if (allowed && androidx.core.content.ContextCompat.checkSelfPermission(
                        requireContext(), android.Manifest.permission.ACCESS_FINE_LOCATION
                    ) != android.content.pm.PackageManager.PERMISSION_GRANTED
                ) {
                    requestPermissions(
                        arrayOf(android.Manifest.permission.ACCESS_FINE_LOCATION), 4601
                    )
                    Toast.makeText(context,
                        "Izin lokasi belum diberikan; izinkan lalu muat ulang peta.",
                        Toast.LENGTH_LONG).show()
                    callback?.invoke(origin, false, false)
                    return
                }
                callback?.invoke(origin, allowed, false)
            }
        }

        wv.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                if (!isCurrentWebView(view, myGeneration)) return
                currentMapUrl =
                    if (WebViewPolicy.isSameOrigin(url, getBaseUrl())) url ?: "" else ""
                hideMapError()
                showMapProgress(0)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (!isCurrentWebView(view, myGeneration)) return
                // Selesai walau progress tidak pernah 100: bar
                // tidak menggantung selamanya.
                hideMapProgress()
                // Snapshot akun berubah: hasil peta lama dibuang.
                if (loadScope.isNotBlank() &&
                    CustomerApplication.sessionManager.accountScopeKey() != loadScope) return
                if (WebViewPolicy.isSameOrigin(url, getBaseUrl())) {
                    currentMapUrl = url ?: currentMapUrl
                    if (!url.isNullOrBlank()) activeMapUrl = url
                    // Halaman baru: tema/tulisan APK ditulis lagi ke
                    // localStorage halaman ini (tanpa reload).
                    view?.let {
                        net.gobes.billing.util.ThemeManager.applyToWebView(it)
                    }
                } else if (!url.isNullOrBlank() && url != "about:blank") {
                    currentMapUrl = ""
                }
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                if (!isCurrentWebView(view, myGeneration)) return
                if (!url.isNullOrBlank()) {
                    currentMapUrl =
                        if (WebViewPolicy.isSameOrigin(url, getBaseUrl())) url else ""
                    if (currentMapUrl.isNotEmpty()) activeMapUrl = url
                }
            }

            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                handler?.cancel()
                if (!isCurrentWebView(view, myGeneration)) return
                showMapError("⚠️ Koneksi SSL peta tidak valid/tidak aman. Peta TIDAK dibuka. " +
                    "Periksa sertifikat dan alamat server, lalu coba lagi.")
            }

            override fun onReceivedError(
                view: WebView?, request: WebResourceRequest?, error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (!isCurrentWebView(view, myGeneration)) return
                if (request?.isForMainFrame == true) {
                    val sebab = when (error?.errorCode) {
                        WebViewClient.ERROR_HOST_LOOKUP ->
                            "alamat server peta tidak ditemukan"
                        WebViewClient.ERROR_CONNECT, WebViewClient.ERROR_TIMEOUT ->
                            "server peta tidak menjawab"
                        WebViewClient.ERROR_FAILED_SSL_HANDSHAKE ->
                            "koneksi aman (SSL) ke server peta gagal"
                        WebViewClient.ERROR_FILE_NOT_FOUND ->
                            "halaman peta tidak ditemukan di server"
                        else -> "koneksi ke server peta terputus"
                    }
                    showMapError("⚠️ Peta gagal dimuat: $sebab. " +
                        "Periksa koneksi internet dan alamat server, lalu coba lagi.")
                }
            }

            override fun onReceivedHttpError(
                view: WebView?, request: WebResourceRequest?,
                errorResponse: WebResourceResponse?
            ) {
                super.onReceivedHttpError(view, request, errorResponse)
                if (!isCurrentWebView(view, myGeneration)) return
                if (request?.isForMainFrame == true) {
                    hideMapProgress()
                    val code = errorResponse?.statusCode ?: 0
                    Toast.makeText(context,
                        "Server peta menjawab kode $code; halaman ditampilkan apa adanya.",
                        Toast.LENGTH_LONG).show()
                }
            }

            override fun onRenderProcessGone(
                view: WebView?, detail: RenderProcessGoneDetail?
            ): Boolean {
                if (!isCurrentWebView(view, myGeneration)) return true
                // Renderer mati: buat WebView peta BARU + muat ulang,
                // bukan layar kosong/crash.
                activity?.runOnUiThread {
                    if (isCurrentWebView(view, myGeneration)) recreateMapWebView()
                }
                return true
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                if (!isCurrentWebView(view, myGeneration)) return true
                val uri = request?.url ?: return true
                if (request.isForMainFrame) lastMainFrameMethod = request.method.uppercase()
                if (!request.method.equals("GET", true) &&
                    !WebViewPolicy.isSameOrigin(uri.toString(), getBaseUrl())) {
                    Toast.makeText(context,
                        "Kiriman ke luar peta diblokir agar data tidak hilang.",
                        Toast.LENGTH_LONG).show()
                    return true
                }
                // Peta hanya memuat origin server sendiri. Rute Google
                // Maps / Chat WA / tautan luar lain dibuka di aplikasi
                // luar; iframe eksternal dan skema subframe diblokir.
                val action = WebViewPolicy.classify(
                    uri.toString(), getBaseUrl(),
                    request.isForMainFrame, request.hasGesture())
                return when (action) {
                    WebViewPolicy.Action.ALLOW -> false
                    WebViewPolicy.Action.OPEN_EXTERNAL -> {
                        // Peta tidak memakai intent://; jangan teruskan
                        // component/extras mentah ke aplikasi lain.
                        if (uri.scheme.equals("intent", true)) {
                            Toast.makeText(context,
                                "Tautan ini diblokir demi keamanan.",
                                Toast.LENGTH_SHORT).show()
                            return true
                        }
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, uri).apply {
                                val sc = uri.scheme?.lowercase().orEmpty()
                                if (sc == "http" || sc == "https") {
                                    addCategory(Intent.CATEGORY_BROWSABLE)
                                }
                            })
                        } catch (_: Exception) {
                            Toast.makeText(context,
                                "Aplikasi eksternal tidak ditemukan",
                                Toast.LENGTH_SHORT).show()
                        }
                        true
                    }
                    WebViewPolicy.Action.BLOCK -> {
                        if (request.isForMainFrame) {
                            Toast.makeText(context,
                                "Tautan ini diblokir demi keamanan.",
                                Toast.LENGTH_SHORT).show()
                        }
                        true
                    }
                }
            }

            override fun shouldInterceptRequest(
                view: WebView?, request: WebResourceRequest?
            ): WebResourceResponse? {
                val uri = request?.url ?: return null
                // Audit 19 #8: metode frame utama dicatat di
                // intercept; shouldOverrideUrlLoading tidak
                // dipanggil Android untuk POST.
                if (request.isForMainFrame &&
                    isCurrentWebView(view, myGeneration)) {
                    lastMainFrameMethod = request.method.uppercase()
                }
                if (!isCurrentWebView(view, myGeneration)) {
                    val html = "<!doctype html><html><head><meta charset=\"utf-8\">" +
                        "</head><body><h3>Diblokir demi keamanan</h3></body></html>"
                    return WebResourceResponse(
                        "text/html", "utf-8", 403, "Forbidden",
                        mapOf("Cache-Control" to "no-store"),
                        html.byteInputStream(Charsets.UTF_8))
                }
                if (!WebViewPolicy.shouldBlockIntercept(
                        uri.toString(), getBaseUrl(),
                        request.isForMainFrame, request.requestHeaders)) {
                    return null
                }
                // Redirect/iframe luar tidak dimuat dan tidak dibuka
                // otomatis dari peta (klik Rute/WA lewat jalur di atas).
                if (request.isForMainFrame) {
                    activity?.runOnUiThread {
                        showMapError("⚠️ Peta diarahkan ke alamat luar server " +
                            "GobesNet, jadi tidak dibuka. Ketuk Coba Lagi.")
                    }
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

        // Ekspor admin appMap + blob/data dari halaman peta origin
        // server jalan aman; luar origin diblokir helper (#34/#35).
        wv.setDownloadListener { url, userAgent, disposition, mime, _ ->
            if (!isCurrentWebView(wv, myGeneration)) return@setDownloadListener
            val ctx = context ?: return@setDownloadListener
            net.gobes.billing.util.WebViewDownloads.handle(
                ctx, wv, url, userAgent, disposition, mime,
                getBaseUrl(), currentMapUrl)
        }
    }

    private fun recreateMapWebView() {
        val now = System.currentTimeMillis()
        rendererRecreateTimes.removeAll { now - it > 60_000L }
        if (rendererRecreateTimes.size >= 3) {
            showMapError("⚠️ Tampilan peta berhenti berulang. Tutup lalu buka lagi peta.")
            return
        }
        rendererRecreateTimes.add(now)
        val ctx = context ?: return
        val root = rootLayoutRef ?: return
        val old = webView
        val index = if (old != null) root.indexOfChild(old) else root.childCount
        if (old != null) {
            webViewGeneration++
            webView = null
            destroyWebViewFully(old)
        }
        val fresh = WebView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
            setBackgroundColor(Color.parseColor("#0B1120"))
        }
        webView = fresh
        setupWebView(fresh)
        root.addView(fresh, index.coerceIn(0, root.childCount))
        try { fileChooserCallback?.onReceiveValue(null) } catch (_: Exception) {}
        fileChooserCallback = null; fileChooserOrigin = ""
        if (lastMainFrameMethod != "GET" && lastMainFrameMethod != "HEAD") {
            showMapError("⚠️ Tampilan peta berhenti saat mengirim data. Kiriman tidak diulang otomatis agar tidak dobel. Ketuk Coba Lagi untuk memuat peta.")
            return
        }
        if (CustomerApplication.sessionManager.accountScopeKey() != loadScope) {
            loadMapUrl(); return
        }
        showMapError("⚠️ Tampilan peta dibuat ulang. Memuat peta lagi...")
        if (activeMapUrl.isNotBlank() &&
            WebViewPolicy.isSameOrigin(activeMapUrl, loadBase)) {
            fresh.loadUrl(activeMapUrl,
                mapOf("Authorization" to "Bearer " + loadToken))
        } else loadMapUrl()
    }

    private fun hideCustomView() {
        val view = customView ?: return
        (view.parent as? android.view.ViewGroup)?.removeView(view)
        customView = null
        try { customViewCallback?.onCustomViewHidden() } catch (_: Exception) {}
        customViewCallback = null
        if (mapFullscreen) setFullscreen(false)
    }

    private fun isServerOrigin(origin: String?): Boolean =
        WebViewPolicy.isSameOrigin(origin, getBaseUrl())

    private fun loadMapUrl() {
        showMapProgress(0)
        loadScope = CustomerApplication.sessionManager.accountScopeKey()
        loadBase = getBaseUrl(); loadToken = getToken()
        lastMainFrameMethod = "GET"
        val url = loadBase + "/api/customer/app/map?type=" + mapType
        activeMapUrl = url
        webView?.loadUrl(url, mapOf("Authorization" to "Bearer " + loadToken))
    }

    private fun reloadMap() {
        // Audit putaran 12: hook refresh halaman memanggil endpoint
        // ringkasan yang di APK bisa gagal diam-diam, lalu diklaim
        // "diperbarui" padahal tidak. Refresh APK = muat ulang
        // PENUH halaman peta; gagal = layar error Indonesia dari
        // onReceivedError/onReceivedHttpError, bukan klaim sukses.
        hideMapError()
        loadMapUrl()
    }

    override fun onDestroyView() {
        webViewGeneration++
        hideCustomView()
        if (mapFullscreen) setFullscreen(false)
        webView?.let { destroyWebViewFully(it) }
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        currentMapUrl = ""
        webView = null
        progressBar = null
        super.onDestroyView()
    }
}

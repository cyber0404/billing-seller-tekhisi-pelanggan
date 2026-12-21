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

class NetworkMapFragment : Fragment() {
    companion object {
        fun newInstance(type: String): NetworkMapFragment = NetworkMapFragment().apply {
            arguments = Bundle().apply { putString("map_type", if (type == "voucher") "voucher" else "pppoe") }
        }
    }
    private val mapType: String get() = if (arguments?.getString("map_type") == "voucher") "voucher" else "pppoe"

    private var webView: WebView? = null
    private var progressBar: ProgressBar? = null
    private var errorBox: LinearLayout? = null
    private var errorText: TextView? = null

    private fun showMapError(message: String) {
        progressBar?.visibility = View.GONE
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
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0F172A"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        // 1. Top Bar
        val topBar = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setBackgroundColor(Color.parseColor("#1E293B"))
            setPadding(16, 16, 16, 16)
            gravity = android.view.Gravity.CENTER_VERTICAL
            elevation = 8f
        }

        val btnBack = ImageButton(ctx).apply {
            minimumWidth = (48 * resources.displayMetrics.density).toInt()
            minimumHeight = (48 * resources.displayMetrics.density).toInt()
            setImageResource(android.R.drawable.ic_menu_revert)
            setBackgroundColor(Color.TRANSPARENT)
            setColorFilter(Color.WHITE)
            setPadding(12, 12, 12, 12)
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
                marginStart = 12
            }
        }

        val tvTitle = TextView(ctx).apply {
            text = if (mapType == "voucher") "Peta Voucher" else "Peta PPPoE"
            setTextColor(Color.WHITE)
            textSize = 16f
            setTypeface(null, android.graphics.Typeface.BOLD)
        }

        val tvSubtitle = TextView(ctx).apply {
            text = if (mapType == "voucher") "Server • OLT • ODP • AP Voucher • Edit Kabel" else "Server • OLT • ODP • Pelanggan • Edit Kabel"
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
            setPadding(12, 12, 12, 12)
            contentDescription = "Muat Ulang Peta"
            setOnClickListener {
                reloadMap()
                Toast.makeText(ctx, "Memperbarui data peta...", Toast.LENGTH_SHORT).show()
            }
        }
        topBar.addView(btnRefresh)

        rootLayout.addView(topBar)

        // 2. Progress Bar
        progressBar = ProgressBar(ctx, null, android.R.attr.progressBarStyleHorizontal).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                6
            )
            isIndeterminate = false
            max = 100
            progress = 0
            visibility = View.VISIBLE
        }
        rootLayout.addView(progressBar)

        // 3. Layar error jelas (SSL/gagal muat) + coba lagi
        errorBox = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER
            setBackgroundColor(Color.parseColor("#7F1D1D"))
            setPadding(32, 24, 32, 24)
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

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView(wv: WebView) {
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

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(wv, false)

        wv.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                progressBar?.progress = newProgress
                if (newProgress >= 100) {
                    progressBar?.visibility = View.GONE
                } else {
                    progressBar?.visibility = View.VISIBLE
                }
            }

            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: GeolocationPermissions.Callback?
            ) {
                // Geolocation hanya untuk origin server billing sendiri,
                // bukan situs/iframe pihak ketiga mana pun.
                val allowed = isServerOrigin(origin)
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
                hideMapError()
            }

            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                handler?.cancel()
                showMapError("⚠️ Koneksi SSL peta tidak valid/tidak aman. Peta TIDAK dibuka. " +
                    "Periksa sertifikat dan alamat server, lalu coba lagi.")
            }

            override fun onReceivedError(
                view: WebView?, request: WebResourceRequest?, error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    showMapError("⚠️ Peta gagal dimuat: " +
                        (error?.description?.toString() ?: "server tidak menjawab") +
                        ". Periksa koneksi/alamat server, lalu coba lagi.")
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString() ?: return false
                if (url.startsWith("whatsapp:") || url.contains("wa.me") ||
                    url.startsWith("tel:") || url.startsWith("geo:") ||
                    url.startsWith("google.navigation:") || url.contains("google.com/maps")) {
                    try {
                        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
                        startActivity(intent)
                        return true
                    } catch (_: Exception) {
                        Toast.makeText(context, "Aplikasi eksternal tidak ditemukan", Toast.LENGTH_SHORT).show()
                        return true
                    }
                }
                return false
            }
        }
    }

    private fun isServerOrigin(origin: String?): Boolean {
        if (origin.isNullOrBlank()) return false
        return try {
            val o = Uri.parse(origin)
            val base = Uri.parse(getBaseUrl())
            o.scheme.equals(base.scheme, true) &&
                o.host.equals(base.host, true) &&
                effectivePort(o) == effectivePort(base)
        } catch (_: Exception) { false }
    }

    private fun effectivePort(uri: Uri): Int =
        if (uri.port != -1) uri.port else if (uri.scheme.equals("https", true)) 443 else 80

    private fun loadMapUrl() {
        // Token lewat header Authorization, BUKAN query URL (tidak bocor
        // ke riwayat/log/proxy). Server extractToken menerima header ini.
        val url = getBaseUrl() + "/api/customer/app/map?type=" + mapType
        webView?.loadUrl(url, mapOf("Authorization" to "Bearer " + getToken()))
    }

    private fun reloadMap() {
        // reload() kehilangan header auth; muat ulang dengan header.
        loadMapUrl()
    }

    override fun onDestroyView() {
        webView?.apply {
            stopLoading()
            webChromeClient = null
            destroy()
        }
        webView = null
        progressBar = null
        super.onDestroyView()
    }
}

package net.gobes.billing.ui.main

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.Environment
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.webkit.*
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.bridge.AndroidBluetoothBridge
import net.gobes.billing.data.pref.SessionManager
import net.gobes.billing.databinding.ActivityMainBinding
import net.gobes.billing.ui.admin.AdminAllMenusFragment
import net.gobes.billing.ui.admin.AdminVoiceAssistantFragment
import net.gobes.billing.ui.admin.AdminBillingFragment
import net.gobes.billing.ui.admin.AdminCustomersFragment
import net.gobes.billing.ui.admin.AdminHomeFragment
import net.gobes.billing.ui.admin.AdminPaidHistoryFragment
import net.gobes.billing.ui.agent.AgentBillingFragment
import net.gobes.billing.ui.agent.AgentHistoryFragment
import net.gobes.billing.ui.agent.AgentHomeFragment
import net.gobes.billing.ui.collector.CollectorAttendanceFragment
import net.gobes.billing.ui.collector.CollectorHistoryFragment
import net.gobes.billing.ui.collector.CollectorHomeFragment
import net.gobes.billing.ui.collector.CollectorMapFragment
import net.gobes.billing.ui.home.HomeFragment
import net.gobes.billing.ui.invoices.InvoicesFragment
import net.gobes.billing.ui.login.LoginActivity
import net.gobes.billing.ui.profile.ProfileFragment
import net.gobes.billing.ui.server.ServerConfigActivity
import net.gobes.billing.ui.tech.TechAttendanceFragment
import net.gobes.billing.ui.tech.TechHomeFragment
import net.gobes.billing.ui.tech.TechMikrotikFragment
import net.gobes.billing.ui.tech.TechMonitorFragment
import net.gobes.billing.ui.tech.TechTr069Fragment
import net.gobes.billing.ui.tickets.TicketsFragment
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class MainActivity : AppCompatActivity() {
    override fun attachBaseContext(newBase: android.content.Context) {
        super.attachBaseContext(net.gobes.billing.util.ThemeManager.wrapFontScale(newBase))
    }

    private lateinit var binding: ActivityMainBinding
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var lastLoadedUrl: String = ""
    private var currentTabIsNative: Boolean = true
    // Absen harian wajib teknisi: menu tugas terkunci sebelum check-in.
    private var techCheckedIn: Boolean = false
    // Tanggal WIB terakhir server menyatakan teknisi sudah check-in.
    // Gagal jaringan sesaat sesudah itu tidak boleh membuang form/tugas
    // yang sedang dibuka; server tetap otoritas akhir tiap API tugas.
    private var techVerifiedDate: String = ""
    private fun todayWib(): String = java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US)
        .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
        .format(java.util.Date())
    private var techGateChecking: Boolean = false
    private var pendingMonitorCustomerId: Int = 0
    private var pendingOpenMonitoring: Boolean = false
    private var topBarSetupDone = false
    private var currentTabIdx = -1
    private var currentTabKey = ""

    private val filePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == RESULT_OK) {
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
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        net.gobes.billing.util.ThemeManager.applyToActivity(this)
        // Layar yang dirender sesudah data datang ikut tema: pewarnaan ulang
        // ter-throttle, hanya mengubah warna yang memang berbeda.
        var lastThemeApply = 0L
        binding.root.viewTreeObserver.addOnGlobalLayoutListener {
            val now = System.currentTimeMillis()
            if (now - lastThemeApply > 400) {
                lastThemeApply = now
                net.gobes.billing.util.ThemeManager.applyToViewTree(
                    binding.root, net.gobes.billing.util.ThemeManager.palette(this))
            }
        }

        val session = CustomerApplication.sessionManager
        if (!session.isLoggedIn()) {
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
            return
        }

        setupTopBar()
        setupWebView()
        setupSwipeRefresh()
        setupNavigationMode()
        try { net.gobes.billing.util.AppUpdateHelper.checkForUpdate(this, showToastIfLatest = false) } catch (_: Exception) {}
        setupErrorView()
        // Izin notifikasi popup monitoring/soundbox (Android 13+).
        try {
            if (android.os.Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
                android.content.pm.PackageManager.PERMISSION_GRANTED
            ) {
                requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 4401)
            }
        } catch (_: Exception) {}
        if (session.getPortalType() == SessionManager.PORTAL_TECH &&
            checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            try {
                requestPermissions(
                    arrayOf(
                        android.Manifest.permission.ACCESS_FINE_LOCATION,
                        android.Manifest.permission.ACCESS_COARSE_LOCATION
                    ), 4402
                )
            } catch (_: Exception) {}
        }
        // Teknisi: izin lokasi "sepanjang waktu" + bebas optimasi
        // baterai agar GPS tidak putus saat layar mati (OEM killer).
        if (session.getPortalType() == SessionManager.PORTAL_TECH) {
            try {
                if (android.os.Build.VERSION.SDK_INT >= 29 &&
                    checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) ==
                    android.content.pm.PackageManager.PERMISSION_GRANTED &&
                    checkSelfPermission(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION) !=
                    android.content.pm.PackageManager.PERMISSION_GRANTED
                ) {
                    requestPermissions(
                        arrayOf(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION), 4403)
                }
                val pm = getSystemService(android.os.PowerManager::class.java)
                if (pm != null && !pm.isIgnoringBatteryOptimizations(packageName)) {
                    val prefs = getSharedPreferences("gps_battery_prompt", MODE_PRIVATE)
                    if (!prefs.getBoolean("asked", false)) {
                        prefs.edit().putBoolean("asked", true).apply()
                        startActivity(android.content.Intent(
                            android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                            android.net.Uri.parse("package:$packageName")))
                    }
                }
            } catch (_: Exception) {}
        }
        handleMonitorIntent(intent)
    }

    /** Keterangan jujur di header tiap halaman utama: jam diperbarui + online/offline. */
    private fun refreshUpdatedLabel() {
        try {
            val session = CustomerApplication.sessionManager
            val cm = getSystemService(android.content.Context.CONNECTIVITY_SERVICE)
                as? android.net.ConnectivityManager
            val online = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M) {
                val net = cm?.activeNetwork
                val caps = if (net != null) cm?.getNetworkCapabilities(net) else null
                caps?.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            } else @Suppress("DEPRECATION") (cm?.activeNetworkInfo?.isConnected == true)
            val jam = java.text.SimpleDateFormat("HH.mm", java.util.Locale("id", "ID"))
                .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                .format(java.util.Date())
            binding.tvTopRoleBadge.maxLines = 1
            binding.tvTopRoleBadge.ellipsize = android.text.TextUtils.TruncateAt.END
            binding.tvTopRoleBadge.text = session.getPortalDisplayName() +
                " • " + jam + " • " + if (online) "Terhubung" else "Terputus"
        } catch (_: Exception) {}
    }

    private fun setupTopBar() {
        val session = CustomerApplication.sessionManager
        binding.tvTopIspName.text = session.getIspName()
        refreshUpdatedLabel()
        // Listener global/layout/fragment hanya dipasang SEKALI;
        // onResume berikutnya cukup menyegarkan label di bawah.
        val firstSetup = !topBarSetupDone
        topBarSetupDone = true

        // Ikon header ikut palet tema (putih lama hilang di Terang).
        val pal = net.gobes.billing.util.ThemeManager.palette(this)
        binding.btnServerSetting.setColorFilter(pal.text)
        binding.btnTopLogout.setColorFilter(
            Color.parseColor(if (pal.isLight) "#B91C1C" else "#F87171"))
        // Printer status
        if (session.getPrinterMac().isNotEmpty()) {
            binding.btnPrinterStatus.setColorFilter(
                Color.parseColor(if (pal.isLight) "#15803D" else "#10B981"))
            binding.btnPrinterStatus.contentDescription = "Printer: " + session.getPrinterName()
        } else {
            binding.btnPrinterStatus.setColorFilter(pal.muted)
        }

        val voiceAllowed = session.isAdmin() || session.isTech()
        // Mic hanya satu: FAB melayang kecil. Ikon mic header dihilangkan
        // agar tidak dobel membingungkan.
        binding.btnVoiceAssistant.visibility = View.GONE
        binding.fabVoiceAi.visibility = if (voiceAllowed) View.VISIBLE else View.GONE
        binding.btnVoiceAssistant.setOnClickListener {
            if (guardTechAttendance()) showNativeFragment(99, AdminVoiceAssistantFragment())
        }

        // Ruang bawah konten agar tombol terakhir tidak tertutup mic.
        binding.fragmentContainer.setPadding(0, 0, 0,
            if (voiceAllowed) (72 * resources.displayMetrics.density).toInt() else 0)
        if (!firstSetup) { fetchServerHeader(); return }
        setupDraggableVoiceMic()
        // Form dengan keyboard terbuka: mic melayang disembunyikan agar
        // tidak menutup kolom/tombol simpan.
        binding.root.viewTreeObserver.addOnGlobalLayoutListener {
            val rect = android.graphics.Rect()
            binding.root.getWindowVisibleDisplayFrame(rect)
            val keyboardOpen = binding.root.rootView.height - rect.bottom >
                binding.root.rootView.height * 0.18
            if (keyboardOpen) binding.fabVoiceAi.visibility = View.GONE
            else if (voiceAllowed) {
                val current = supportFragmentManager
                    .findFragmentById(binding.fragmentContainer.id)
                val hideMic = current is AdminVoiceAssistantFragment ||
                    current is net.gobes.billing.ui.tech.TechOpsFragment ||
                    current is TechAttendanceFragment ||
                    current is net.gobes.billing.ui.map.NetworkMapFragment ||
                    current is CollectorMapFragment
                binding.fabVoiceAi.visibility = if (hideMic) View.GONE else View.VISIBLE
            }
        }
        // Mic sembunyi selama konten digulir, muncul lagi sesudah berhenti
        // sebentar: tidak menutupi kartu/tombol yang sedang dibaca.
        val micHandler = android.os.Handler(android.os.Looper.getMainLooper())
        var micShowRunnable: Runnable? = null
        binding.root.viewTreeObserver.addOnScrollChangedListener {
            if (!voiceAllowed) return@addOnScrollChangedListener
            val current = supportFragmentManager.findFragmentById(binding.fragmentContainer.id)
            val hideMic = current is AdminVoiceAssistantFragment ||
                current is net.gobes.billing.ui.tech.TechOpsFragment ||
                current is TechAttendanceFragment ||
                current is net.gobes.billing.ui.map.NetworkMapFragment ||
                current is CollectorMapFragment
            if (hideMic) { binding.fabVoiceAi.visibility = View.GONE; return@addOnScrollChangedListener }
            binding.fabVoiceAi.visibility = View.GONE
            micShowRunnable?.let { micHandler.removeCallbacks(it) }
            val show = Runnable {
                val rect = android.graphics.Rect()
                binding.root.getWindowVisibleDisplayFrame(rect)
                val keyboardOpen = binding.root.rootView.height - rect.bottom >
                    binding.root.rootView.height * 0.18
                val cur = supportFragmentManager.findFragmentById(binding.fragmentContainer.id)
                val stillHide = cur is AdminVoiceAssistantFragment ||
                    cur is net.gobes.billing.ui.tech.TechOpsFragment ||
                    cur is TechAttendanceFragment ||
                    cur is net.gobes.billing.ui.map.NetworkMapFragment ||
                    cur is CollectorMapFragment
                if (!keyboardOpen && !stillHide) binding.fabVoiceAi.visibility = View.VISIBLE
            }
            micShowRunnable = show
            micHandler.postDelayed(show, 900)
        }
        supportFragmentManager.registerFragmentLifecycleCallbacks(
            object : androidx.fragment.app.FragmentManager.FragmentLifecycleCallbacks() {
                override fun onFragmentResumed(fm: androidx.fragment.app.FragmentManager, f: Fragment) {
                    refreshUpdatedLabel()
                    tabIndexFor(f)?.let { highlightTab(it) }
                    // Mic sembunyi di Teknisi Lengkap (ada chat+form),
                    // chat Voice AI, form absensi, dan peta.
                    val hideMic = f is AdminVoiceAssistantFragment ||
                        f is net.gobes.billing.ui.tech.TechOpsFragment ||
                        f is TechAttendanceFragment ||
                        f is net.gobes.billing.ui.map.NetworkMapFragment ||
                        f is CollectorMapFragment
                    binding.fabVoiceAi.visibility =
                        if (voiceAllowed && !hideMic) View.VISIBLE else View.GONE
                }
            }, false
        )

        binding.btnPrinterStatus.setOnClickListener {
            startActivity(Intent(this, ServerConfigActivity::class.java))
        }

        binding.btnServerSetting.setOnClickListener {
            startActivity(Intent(this, ServerConfigActivity::class.java))
        }

        binding.btnTopLogout.setOnClickListener {
            androidx.appcompat.app.AlertDialog.Builder(this)
                .setTitle("🚪 Konfirmasi Keluar")
                .setMessage("Apakah Anda yakin ingin keluar (logout) dari akun " + session.getPortalDisplayName() + "?")
                .setPositiveButton("Ya, Keluar") { _, _ ->
                    try { net.gobes.billing.service.TechLocationService.stop(this) } catch (_: Exception) {}
                    session.logout()
                    val intent = Intent(this, net.gobes.billing.ui.login.LoginActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                    }
                    startActivity(intent)
                    finish()
                }
                .setNegativeButton("Batal", null)
                .show()
        }

        fetchServerHeader()
    }

    /** Mic bisa digeser ke mana saja, ditekan lama untuk kecil/besar.
     * Ketuk singkat tetap membuka Voice AI. Posisi disimpan agar tidak
     * menutupi tombol yang sama setiap aplikasi dibuka. */
    @SuppressLint("ClickableViewAccessibility")
    private fun setupDraggableVoiceMic() {
        val fab = binding.fabVoiceAi
        val prefs = getSharedPreferences("voice_mic_position", Context.MODE_PRIVATE)
        fun micMoved(): Boolean =
            kotlin.math.abs(fab.translationX) > 4f || kotlin.math.abs(fab.translationY) > 4f
        fun refreshMicHint() {
            val minimized = prefs.getBoolean("minimized", false)
            fab.contentDescription = when {
                minimized && micMoved() ->
                    "Asisten Suara AI kecil. Ketuk untuk membuka, geser untuk pindah, tekan lama untuk reset posisi ke pojok kanan bawah."
                minimized ->
                    "Asisten Suara AI kecil. Ketuk untuk membuka, geser untuk pindah, tekan lama untuk membesarkan."
                else ->
                    "Asisten Suara AI. Ketuk untuk membuka, geser untuk pindah, tekan lama untuk mengecilkan."
            }
        }
        fun applyMinimized(minimized: Boolean) {
            fab.scaleX = if (minimized) 0.86f else 1f
            fab.scaleY = if (minimized) 0.86f else 1f
            fab.alpha = if (minimized) 0.78f else 1f
            refreshMicHint()
        }
        applyMinimized(prefs.getBoolean("minimized", false))
        fun clampMic(save: Boolean = false) {
            val parent = fab.parent as? View ?: return
            if (parent.width == 0 || parent.height == 0 || fab.width == 0) return
            val margin = 8f
            val minTx = -(fab.left.toFloat()) + margin
            val maxTx = parent.width - fab.right.toFloat() - margin
            val minTy = -(fab.top.toFloat()) + margin
            // Jangan tutupi bottom nav; area Kirim/peta disembunyikan total.
            val maxTy = binding.bottomNav.top - fab.bottom.toFloat() - margin
            val clampedX = fab.translationX.coerceIn(minOf(minTx, maxTx), maxOf(minTx, maxTx))
            val clampedY = fab.translationY.coerceIn(minOf(minTy, maxTy), maxOf(minTy, maxTy))
            fab.translationX = clampedX
            fab.translationY = clampedY
            if (save) prefs.edit().putFloat("translation_x", clampedX).putFloat("translation_y", clampedY).apply()
        }
        fab.post {
            fab.translationX = prefs.getFloat("translation_x", 0f)
            fab.translationY = prefs.getFloat("translation_y", 0f)
            // Posisi lama di luar layar (rotasi/ganti HP) di-clamp/reset.
            clampMic(save = true)
        }
        fab.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> clampMic() }
        var downRawX = 0f; var downRawY = 0f
        var startTx = 0f; var startTy = 0f; var downAt = 0L; var dragged = false
        fab.setOnLongClickListener {
            val wasMinimized = prefs.getBoolean("minimized", false)
            val moved = micMoved()
            if (wasMinimized && moved) {
                // Tekan lama ketiga: reset posisi ke pojok bawaan.
                fab.translationX = 0f; fab.translationY = 0f
                prefs.edit().putFloat("translation_x", 0f).putFloat("translation_y", 0f)
                    .putBoolean("minimized", false).apply()
                applyMinimized(false)
                Toast.makeText(this, "Posisi mic direset ke pojok kanan bawah.", Toast.LENGTH_SHORT).show()
            } else {
                val minimized = !wasMinimized
                prefs.edit().putBoolean("minimized", minimized).apply()
                applyMinimized(minimized)
                Toast.makeText(this, when {
                    minimized && moved -> "Mic dikecilkan. Tekan lama lagi untuk reset posisi ke pojok."
                    minimized -> "Mic dikecilkan. Tekan lama lagi untuk membesarkan."
                    else -> "Mic dibesarkan. Tekan lama lagi untuk mengecilkan."
                }, Toast.LENGTH_SHORT).show()
            }
            true
        }
        fab.setOnTouchListener { view, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = event.rawX; downRawY = event.rawY
                    startTx = view.translationX; startTy = view.translationY
                    downAt = event.eventTime; dragged = false
                    view.parent?.requestDisallowInterceptTouchEvent(true)
                    false
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = event.rawX - downRawX; val dy = event.rawY - downRawY
                    if (kotlin.math.abs(dx) > 12f || kotlin.math.abs(dy) > 12f) dragged = true
                    if (dragged) {
                        val parent = view.parent as? View
                        val maxLeftMove = -(view.left + startTx) + 8f
                        val maxRightMove = if (parent != null) (parent.width - view.right - startTx - 8f) else dx
                        val maxUpMove = -(view.top + startTy) + 8f
                        val maxDownMove = if (parent != null) (binding.bottomNav.top - view.bottom - startTy - 8f) else dy
                        view.translationX = startTx + dx.coerceIn(minOf(maxLeftMove, maxRightMove), maxOf(maxLeftMove, maxRightMove))
                        view.translationY = startTy + dy.coerceIn(minOf(maxUpMove, maxDownMove), maxOf(maxUpMove, maxDownMove))
                    }
                    dragged
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    view.parent?.requestDisallowInterceptTouchEvent(false)
                    if (dragged) {
                        prefs.edit().putFloat("translation_x", view.translationX).putFloat("translation_y", view.translationY).apply()
                        refreshMicHint()
                        true
                    } else if (event.actionMasked == MotionEvent.ACTION_UP && event.eventTime - downAt < 500) {
                        view.performClick(); true
                    } else false
                }
                else -> false
            }
        }
        fab.setOnClickListener {
            if (guardTechAttendance()) showNativeFragment(99, AdminVoiceAssistantFragment())
        }
    }

    private fun fetchServerHeader() {
        val session = CustomerApplication.sessionManager
        val base = session.getServerBaseUrl().removeSuffix("/")
        val pingUrl = "$base/api/customer/ping"

        lifecycleScope.launch(Dispatchers.IO) {
            try {
                val client = OkHttpClient.Builder()
                    .connectTimeout(5, TimeUnit.SECONDS)
                    .readTimeout(5, TimeUnit.SECONDS)
                    .build()
                val req = Request.Builder().url(pingUrl).build()
                val resp = client.newCall(req).execute()
                if (resp.isSuccessful) {
                    val str = resp.body?.string()
                    if (!str.isNullOrBlank()) {
                        val json = JSONObject(str)
                        val name = json.optString("companyHeader", json.optString("ispName", json.optString("appName", "")))
                        val adminPhone = json.optString("companyPhone", json.optString("adminPhone", ""))
                        if (adminPhone.isNotBlank()) session.saveAdminPhone(adminPhone)
                        if (name.isNotBlank()) {
                            session.saveIspName(name)
                            withContext(Dispatchers.Main) {
                                binding.tvTopIspName.text = name
                            }
                        }
                        val phone = json.optString("companyPhone", json.optString("adminPhone", ""))
                        if (phone.isNotBlank()) {
                            session.saveAdminPhone(phone)
                        }
                    }
                }
            } catch (_: Exception) {}
        }
    }

    /** Label bottom nav mengecil otomatis, tidak terpotong tulisan Besar. */
    private fun fitBottomNavLabels() {
        val labels = listOf(binding.navText1, binding.navText2, binding.navText3,
            binding.navText4, binding.navText5)
        for (label in labels) {
            label.maxLines = 1
            label.ellipsize = null
            label.setAutoSizeTextTypeUniformWithConfiguration(
                8, 12, 1, android.util.TypedValue.COMPLEX_UNIT_SP)
        }
    }

    private fun setupNavigationMode() {
        fitBottomNavLabels()
        val session = CustomerApplication.sessionManager

        when (session.getPortalType()) {
            SessionManager.PORTAL_AGENT -> {
                binding.navIcon1.setImageResource(net.gobes.billing.R.drawable.ic_nav_ticket)
                binding.navText1.text = "Voucher"
                binding.navIcon2.setImageResource(net.gobes.billing.R.drawable.ic_nav_bill)
                binding.navText2.text = "Saldo"
                binding.navIcon3.setImageResource(net.gobes.billing.R.drawable.ic_nav_phone)
                binding.navText3.text = "Tagihan"
                binding.navIcon4.setImageResource(net.gobes.billing.R.drawable.ic_nav_history)
                binding.navText4.text = "Riwayat"
                binding.navIcon5.setImageResource(net.gobes.billing.R.drawable.ic_nav_user)
                binding.navText5.text = "Profil"

                binding.navItem1.setOnClickListener { showNativeFragment(0, AgentHomeFragment()) }
                binding.navItem2.setOnClickListener {
                    showNativeFragment(1, AgentHomeFragment().apply {
                        arguments = android.os.Bundle().apply { putBoolean("open_topup", true) }
                    })
                }
                binding.navItem3.setOnClickListener { showNativeFragment(2, AgentBillingFragment()) }
                binding.navItem4.setOnClickListener { showNativeFragment(3, AgentHistoryFragment()) }
                binding.navItem5.setOnClickListener { showNativeFragment(4, ProfileFragment()) }

                showNativeFragment(0, AgentHomeFragment())
            }
            SessionManager.PORTAL_ADMIN, SessionManager.PORTAL_CASHIER -> {
                binding.navIcon1.setImageResource(net.gobes.billing.R.drawable.ic_nav_dashboard)
                binding.navText1.text = "Dashboard"
                binding.navIcon2.setImageResource(net.gobes.billing.R.drawable.ic_nav_users)
                binding.navText2.text = "Pelanggan"
                binding.navIcon3.setImageResource(net.gobes.billing.R.drawable.ic_nav_bill)
                binding.navText3.text = "Billing"
                binding.navIcon4.setImageResource(net.gobes.billing.R.drawable.ic_nav_history)
                binding.navText4.text = "Riwayat"
                binding.navIcon5.setImageResource(net.gobes.billing.R.drawable.ic_nav_menu)
                binding.navText5.text = "Semua Menu"

                binding.navItem1.setOnClickListener { showNativeFragment(0, AdminHomeFragment()) }
                binding.navItem2.setOnClickListener { showNativeFragment(1, AdminCustomersFragment()) }
                binding.navItem3.setOnClickListener { showNativeFragment(2, AdminBillingFragment()) }
                binding.navItem4.setOnClickListener { showNativeFragment(3, AdminPaidHistoryFragment()) }
                binding.navItem5.setOnClickListener { showNativeFragment(4, AdminAllMenusFragment()) }

                showNativeFragment(0, AdminHomeFragment())
            }
            SessionManager.PORTAL_TECH -> {
                binding.navIcon1.setImageResource(net.gobes.billing.R.drawable.ic_nav_dashboard)
                binding.navText1.text = "SPK Tugas"
                binding.navIcon2.setImageResource(net.gobes.billing.R.drawable.ic_nav_add)
                binding.navText2.text = "Monitoring"
                binding.navIcon3.setImageResource(net.gobes.billing.R.drawable.ic_nav_users)
                binding.navText3.text = "MikroTik"
                binding.navIcon4.setImageResource(net.gobes.billing.R.drawable.ic_nav_help)
                binding.navText4.text = "TR-069 ONU"
                binding.navIcon5.setImageResource(net.gobes.billing.R.drawable.ic_nav_attendance)
                binding.navText5.text = "Absensi"

                binding.navItem1.setOnClickListener { if (guardTechAttendance()) showNativeFragment(0, TechHomeFragment()) }
                binding.navItem2.setOnClickListener { if (guardTechAttendance()) showNativeFragment(1, net.gobes.billing.ui.tech.TechMonitorFragment()) }
                binding.navItem3.setOnClickListener { if (guardTechAttendance()) showNativeFragment(2, TechMikrotikFragment()) }
                binding.navItem4.setOnClickListener { if (guardTechAttendance()) showNativeFragment(3, TechTr069Fragment()) }
                binding.navItem5.setOnClickListener { showNativeFragment(4, TechAttendanceFragment()) }

                // Mulai terkunci di Absensi; terbuka otomatis bila sudah check-in hari ini.
                techCheckedIn = false
                showNativeFragment(4, TechAttendanceFragment())
                checkTechAttendance(navigateHomeIfCheckedIn = true)
            }
            SessionManager.PORTAL_COLLECTOR -> {
                binding.navIcon1.setImageResource(net.gobes.billing.R.drawable.ic_nav_bill)
                binding.navText1.text = "Tagihan"
                binding.navIcon2.setImageResource(net.gobes.billing.R.drawable.ic_nav_history)
                binding.navText2.text = "Setoran"
                binding.navIcon3.setImageResource(net.gobes.billing.R.drawable.ic_nav_map)
                binding.navText3.text = "Rute Peta"
                binding.navIcon4.setImageResource(net.gobes.billing.R.drawable.ic_nav_attendance)
                binding.navText4.text = "Absensi"
                binding.navIcon5.setImageResource(net.gobes.billing.R.drawable.ic_nav_user)
                binding.navText5.text = "Profil"

                binding.navItem1.setOnClickListener { showNativeFragment(0, CollectorHomeFragment()) }
                binding.navItem2.setOnClickListener { showNativeFragment(1, CollectorHistoryFragment()) }
                binding.navItem3.setOnClickListener { showNativeFragment(2, CollectorMapFragment()) }
                binding.navItem4.setOnClickListener { showNativeFragment(3, CollectorAttendanceFragment()) }
                binding.navItem5.setOnClickListener { showNativeFragment(4, ProfileFragment()) }

                showNativeFragment(0, CollectorHomeFragment())
            }
            else -> {
                // Pelanggan (100% Pure Native)
                binding.navIcon1.setImageResource(net.gobes.billing.R.drawable.ic_nav_home)
                binding.navText1.text = "Beranda"
                binding.navIcon2.setImageResource(net.gobes.billing.R.drawable.ic_nav_bill)
                binding.navText2.text = "Tagihan"
                binding.navIcon3.setImageResource(net.gobes.billing.R.drawable.ic_nav_phone)
                binding.navText3.text = "Tiket"
                binding.navIcon4.setImageResource(net.gobes.billing.R.drawable.ic_nav_help)
                binding.navText4.text = "Bantuan"
                binding.navIcon5.setImageResource(net.gobes.billing.R.drawable.ic_nav_user)
                binding.navText5.text = "Profil"

                binding.navItem1.setOnClickListener { showNativeFragment(0, HomeFragment()) }
                binding.navItem2.setOnClickListener { showNativeFragment(1, InvoicesFragment()) }
                binding.navItem3.setOnClickListener { showNativeFragment(2, TicketsFragment()) }
                binding.navItem4.setOnClickListener {
                    highlightTab(3)
                    startActivity(Intent(this, net.gobes.billing.ui.tickets.CreateTicketActivity::class.java))
                }
                binding.navItem5.setOnClickListener { showNativeFragment(4, ProfileFragment()) }

                showNativeFragment(0, HomeFragment())
            }
        }
    }

    /** True bila boleh membuka tugas. Admin/portal lain tidak terkunci. */
    private fun guardTechAttendance(): Boolean {
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() != SessionManager.PORTAL_TECH) return true
        if (techCheckedIn) return true
        Toast.makeText(
            this,
            "🔒 Absen masuk wajib dulu (foto kamera + GPS) sebelum membuka tugas dan laporan kegiatan.",
            Toast.LENGTH_LONG
        ).show()
        showNativeFragment(4, TechAttendanceFragment())
        checkTechAttendance(navigateHomeIfCheckedIn = true)
        return false
    }

    /** Notifikasi/widget monitoring: buka dashboard (tetap hormati gerbang absen). */
    private fun handleMonitorIntent(intent: Intent?) {
        val role = CustomerApplication.sessionManager.getPortalType()
        val route = intent?.getStringExtra("deep_link_route")?.trim().orEmpty()
        if (route.isNotBlank()) {
            // payload.deepLink.route dari server: buka halaman tujuan ketukan notifikasi.
            val isStaffAdmin = role == SessionManager.PORTAL_ADMIN || role == SessionManager.PORTAL_CASHIER
            val frag: androidx.fragment.app.Fragment? = when {
                role == SessionManager.PORTAL_AGENT ->
                    net.gobes.billing.ui.agent.AgentHomeFragment()
                role == SessionManager.PORTAL_TECH ->
                    net.gobes.billing.ui.tech.TechHomeFragment()
                !isStaffAdmin -> null
                route.contains("ticket") -> net.gobes.billing.ui.admin.AdminTicketsFragment()
                route.contains("voucher") && CustomerApplication.sessionManager.isAdmin() ->
                    net.gobes.billing.ui.admin.AdminVouchersFragment()
                route.contains("seller") || route.contains("agent") ->
                    net.gobes.billing.ui.admin.AdminAgentsFragment()
                route.contains("customer") || route.contains("pelanggan") ->
                    net.gobes.billing.ui.admin.AdminCustomersFragment()
                route.contains("billing") || route.contains("payment") || route.contains("tagihan") ->
                    net.gobes.billing.ui.admin.AdminBillingFragment()
                route.contains("monitor") || route.contains("noc") ->
                    net.gobes.billing.ui.admin.AdminMonitoringFragment()
                route.contains("profile") || route.contains("profil") ->
                    net.gobes.billing.ui.profile.ProfileFragment()
                else -> null
            }
            if (frag != null) { showNativeFragment(99, frag); return }
        }
        if (intent?.getBooleanExtra("open_admin_dashboard", false) == true) {
            // Intent dashboard admin hanya untuk Admin/Kasir; role lain
            // (pelanggan/seller/kolektor/teknisi) tidak boleh diarahkan.
            if (role == SessionManager.PORTAL_ADMIN || role == SessionManager.PORTAL_CASHIER) {
                showNativeFragment(0, AdminHomeFragment())
            }
            return
        }
        if (intent == null || !intent.getBooleanExtra("open_monitoring", false)) return
        if (role != SessionManager.PORTAL_TECH && role != SessionManager.PORTAL_ADMIN) return
        pendingOpenMonitoring = true
        pendingMonitorCustomerId = intent.getIntExtra("open_customer_id", 0)
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() == SessionManager.PORTAL_TECH && !techCheckedIn) {
            checkTechAttendance(navigateHomeIfCheckedIn = false)
            return
        }
        openMonitoring()
    }

    private fun openMonitoring() {
        pendingOpenMonitoring = false
        val customerId = pendingMonitorCustomerId
        pendingMonitorCustomerId = 0
        showNativeFragment(0, TechMonitorFragment.newInstance(customerId))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleMonitorIntent(intent)
    }

    /** Dipanggil TechAttendanceFragment sesudah check-in/check-out berhasil. */
    fun onTechAttendanceChanged(checkedIn: Boolean) {
        techCheckedIn = checkedIn
        techVerifiedDate = if (checkedIn) todayWib() else ""
        if (checkedIn) {
            Toast.makeText(this, "✅ Absen masuk tercatat. Tugas terbuka.", Toast.LENGTH_SHORT).show()
            if (pendingOpenMonitoring) openMonitoring()
            else showNativeFragment(0, TechHomeFragment())
        } else {
            Toast.makeText(this, "🏁 Absen pulang tercatat. Tugas terkunci.", Toast.LENGTH_SHORT).show()
            showNativeFragment(4, TechAttendanceFragment())
        }
    }

    private fun checkTechAttendance(navigateHomeIfCheckedIn: Boolean) {
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() != SessionManager.PORTAL_TECH || techGateChecking) return
        techGateChecking = true
        val base = session.getServerBaseUrl().removeSuffix("/")
        val token = session.getAuthToken()
        lifecycleScope.launch(Dispatchers.IO) {
            var checkedIn = false
            var verified = false
            try {
                val client = OkHttpClient.Builder()
                    .connectTimeout(10, TimeUnit.SECONDS)
                    .readTimeout(10, TimeUnit.SECONDS)
                    .build()
                val req = Request.Builder()
                    .url("$base/api/customer/app/tech/attendance/today")
                    .addHeader("Authorization", "Bearer $token")
                    .build()
                client.newCall(req).execute().use { resp ->
                    val body = resp.body?.string()
                    if (resp.isSuccessful && !body.isNullOrBlank()) {
                        val data = JSONObject(body).optJSONObject("data")
                        if (data != null) {
                            verified = true
                            checkedIn = data.optBoolean("checkedIn", false) ||
                                data.optString("status", "none") == "checked_in"
                        }
                    }
                }
            } catch (_: Exception) {
                // Gagal verifikasi = tetap terkunci (fail closed), absensi bisa ditarik refresh.
            }
            withContext(Dispatchers.Main) {
                techGateChecking = false
                if (isFinishing || isDestroyed) return@withContext
                if (!verified && techCheckedIn && techVerifiedDate == todayWib()) {
                    // Sudah terverifikasi check-in hari ini, hanya gagal
                    // jaringan sesaat: jangan ganti layar/form yang sedang
                    // dibuka. API tugas tetap divalidasi server.
                    Toast.makeText(this@MainActivity,
                        "⚠️ Absensi belum bisa diverifikasi ulang (jaringan). Layar tidak diganti; coba lagi nanti.",
                        Toast.LENGTH_LONG).show()
                    return@withContext
                }
                techCheckedIn = verified && checkedIn
                techVerifiedDate = if (techCheckedIn) todayWib() else ""
                if (techCheckedIn && pendingOpenMonitoring) {
                    openMonitoring()
                } else if (techCheckedIn && navigateHomeIfCheckedIn) {
                    showNativeFragment(0, TechHomeFragment())
                } else if (!techCheckedIn) {
                    // Pastikan layar yang tampil Absensi, bukan tugas lama.
                    val current = supportFragmentManager.findFragmentById(binding.fragmentContainer.id)
                    if (current !is TechAttendanceFragment) {
                        showNativeFragment(4, TechAttendanceFragment())
                    }
                }
            }
        }
    }

    private fun tabIndexFor(f: Fragment): Int? {
        val portal = CustomerApplication.sessionManager.getPortalType()
        return when (f) {
            is AgentHomeFragment -> if (portal == SessionManager.PORTAL_AGENT) currentTabIdx.takeIf { it in 0..1 } ?: 0 else null
            is AgentBillingFragment -> 2
            is AgentHistoryFragment -> 3
            is AdminHomeFragment -> 0
            is AdminCustomersFragment -> 1
            is AdminBillingFragment -> 2
            is AdminPaidHistoryFragment -> 3
            is AdminAllMenusFragment -> 4
            is CollectorHomeFragment -> 0
            is CollectorHistoryFragment -> 1
            is CollectorMapFragment -> 2
            is CollectorAttendanceFragment -> 3
            is HomeFragment -> 0
            is InvoicesFragment -> 1
            is TicketsFragment -> 2
            is ProfileFragment -> 4
            else -> null
        }
    }

    private fun showNativeFragment(idx: Int, fragment: Fragment) {
        // Ketuk tab yang sama: jangan buat ulang fragment (state/scroll
        // hilang). AgentHome tab Saldo (open_topup) tetap dibuka.
        val key = fragment.javaClass.name + ":" +
            (fragment.arguments?.getBoolean("open_topup", false) == true)
        val current = supportFragmentManager.findFragmentById(binding.fragmentContainer.id)
        if (idx == currentTabIdx && key == currentTabKey && current != null &&
            supportFragmentManager.backStackEntryCount == 0) {
            highlightTab(idx); return
        }
        currentTabIdx = idx; currentTabKey = key
        currentTabIsNative = true
        highlightTab(idx)
        // Ganti tab / check-out / ganti role: tumpukan layar lama
        // dibersihkan agar Back tidak kembali ke layar role sebelumnya.
        try {
            supportFragmentManager.popBackStackImmediate(
                null, androidx.fragment.app.FragmentManager.POP_BACK_STACK_INCLUSIVE)
        } catch (_: Exception) {}
        binding.fragmentContainer.visibility = View.VISIBLE
        binding.swipeRefresh.visibility = View.GONE
        supportFragmentManager.beginTransaction()
            .replace(binding.fragmentContainer.id, fragment)
            .commit()
    }

    private fun showWebPage(idx: Int, url: String) {
        currentTabIsNative = false
        highlightTab(idx)
        binding.fragmentContainer.visibility = View.GONE
        binding.swipeRefresh.visibility = View.VISIBLE
        navigateTo(url)
    }

    private fun highlightTab(selectedIdx: Int) {
        val texts = listOf(binding.navText1, binding.navText2, binding.navText3, binding.navText4, binding.navText5)
        val icons = listOf(binding.navIcon1, binding.navIcon2, binding.navIcon3, binding.navIcon4, binding.navIcon5)
        for (i in texts.indices) {
            val isSelected = i == selectedIdx
            val pal = net.gobes.billing.util.ThemeManager.palette(this)
            val color = if (isSelected)
                (if (pal.isLight) Color.parseColor("#0369A1") else pal.primary)
                else pal.muted
            texts[i].setTextColor(color)
            texts[i].setTypeface(null, if (isSelected) android.graphics.Typeface.BOLD else android.graphics.Typeface.NORMAL)
            icons[i].setColorFilter(color)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        val webView = binding.webView
        val settings = webView.settings

        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        @Suppress("DEPRECATION")
        settings.allowFileAccessFromFileURLs = false
        @Suppress("DEPRECATION")
        settings.allowUniversalAccessFromFileURLs = false
        settings.setSupportZoom(true)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.userAgentString = settings.userAgentString + " GobesNetSuperApp/2.0 (Android Native App)"

        // Add Bluetooth ESC/POS Bridge
        webView.addJavascriptInterface(AndroidBluetoothBridge(this), "AndroidPrinter")

        // Enable Cookies
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, false)

        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                binding.progressBar.visibility = View.VISIBLE
                binding.layoutError.visibility = View.GONE
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                binding.progressBar.visibility = View.GONE
                binding.swipeRefresh.isRefreshing = false
            }

            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                handler?.cancel()
                binding.progressBar.visibility = View.GONE
                binding.swipeRefresh.isRefreshing = false
                showErrorView("Koneksi SSL tidak valid atau tidak aman. Halaman TIDAK dibuka. Periksa sertifikat/alamat server, lalu coba lagi.")
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    binding.progressBar.visibility = View.GONE
                    binding.swipeRefresh.isRefreshing = false
                    showErrorView(error?.description?.toString() ?: "Gagal terhubung ke server")
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString() ?: return false

                if (url.startsWith("whatsapp:") || url.startsWith("intent:") || 
                    url.startsWith("tel:") || url.startsWith("mailto:") || 
                    url.startsWith("market:") || url.contains("wa.me") ||
                    url.startsWith("gojek:") || url.startsWith("shopeepay:") || url.startsWith("dana:") ||
                    url.startsWith("geo:")) {
                    try {
                        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
                        startActivity(intent)
                        return true
                    } catch (_: Exception) {
                        try {
                            if (url.startsWith("intent:")) {
                                val parsedIntent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME)
                                val fallbackUrl = parsedIntent.getStringExtra("browser_fallback_url")
                                if (!fallbackUrl.isNullOrEmpty()) {
                                    view?.loadUrl(fallbackUrl)
                                    return true
                                }
                            }
                        } catch (_: Exception) {}
                        Toast.makeText(this@MainActivity, "Aplikasi pendukung tidak ditemukan", Toast.LENGTH_SHORT).show()
                        return true
                    }
                }

                return false
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress < 100) {
                    binding.progressBar.visibility = View.VISIBLE
                    binding.progressBar.progress = newProgress
                } else {
                    binding.progressBar.visibility = View.GONE
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback

                val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                    type = "*/*"
                }
                try {
                    filePickerLauncher.launch(intent)
                } catch (_: Exception) {
                    fileChooserCallback = null
                    Toast.makeText(this@MainActivity, "Gagal membuka pemilih berkas", Toast.LENGTH_SHORT).show()
                    return false
                }
                return true
            }
        }

        webView.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            try {
                val request = DownloadManager.Request(Uri.parse(url))
                request.setMimeType(mimetype)
                request.addRequestHeader("User-Agent", userAgent)
                request.setDescription("Mengunduh berkas...")
                val filename = URLUtil.guessFileName(url, contentDisposition, mimetype)
                request.setTitle(filename)
                request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename)

                val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                dm.enqueue(request)
                Toast.makeText(this, "Mengunduh $filename...", Toast.LENGTH_LONG).show()
            } catch (_: Exception) {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                } catch (_: Exception) {
                    Toast.makeText(this, "Gagal mengunduh berkas", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun navigateTo(url: String) {
        lastLoadedUrl = url
        binding.webView.loadUrl(url)
    }

    private fun setupSwipeRefresh() {
        binding.swipeRefresh.setOnRefreshListener {
            binding.webView.reload()
        }
    }

    private fun setupErrorView() {
        binding.btnRetry.setOnClickListener {
            binding.layoutError.visibility = View.GONE
            if (lastLoadedUrl.isNotEmpty()) {
                binding.webView.loadUrl(lastLoadedUrl)
            }
        }
        binding.btnErrorConfig.setOnClickListener {
            startActivity(Intent(this, ServerConfigActivity::class.java))
        }
    }

    private fun showErrorView(msg: String) {
        binding.layoutError.visibility = View.VISIBLE
        binding.tvErrorMessage.text = msg
        binding.tvErrorUrl.text = "URL: " + lastLoadedUrl.substringBefore("?")
    }

    override fun onResume() {
        super.onResume()
        setupTopBar()
        // Periksa ulang absensi teknisi (ganti hari / check-out dari perangkat lain).
        checkTechAttendance(navigateHomeIfCheckedIn = false)
        try { net.gobes.billing.service.SoundboxPoller.start(this) } catch (_: Exception) {}
        try { net.gobes.billing.service.TechMonitorPoller.start(this) } catch (_: Exception) {}
        try { net.gobes.billing.service.AdminNotifyPoller.start(this) } catch (_: Exception) {}
        try { net.gobes.billing.service.TechLocationService.start(this) } catch (_: Exception) {}
        try { net.gobes.billing.widget.TechMonitorWidgetProvider.refreshAll(this) } catch (_: Exception) {}
    }

    override fun onDestroy() {
        net.gobes.billing.service.SoundboxPoller.stop()
        net.gobes.billing.service.TechMonitorPoller.stop()
        net.gobes.billing.service.AdminNotifyPoller.stop()
        super.onDestroy()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (!currentTabIsNative && keyCode == KeyEvent.KEYCODE_BACK && binding.webView.canGoBack()) {
            binding.webView.goBack()
            return true
        }
        return super.onKeyDown(keyCode, event)
    }
}

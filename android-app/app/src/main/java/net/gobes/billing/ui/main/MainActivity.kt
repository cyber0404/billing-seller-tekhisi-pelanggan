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
import net.gobes.billing.util.WebViewPolicy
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
    companion object {
        // v187: penahan popup update hanya seumur proses aplikasi
        // ini. Pencet "Nanti" tidak menahan 24 jam lagi: sesi
        // aplikasi berikutnya popup muncul lagi sampai update.
        @Volatile private var updateHoldClearedThisProcess = false
        @Volatile private var updateCheckInFlight = false
    }

    @Volatile private var currentWebUrl: String = ""
    @Volatile private var lastExternalOpenUrl: String = ""
    @Volatile private var lastExternalOpenAt: Long = 0L
    override fun attachBaseContext(newBase: android.content.Context) {
        super.attachBaseContext(net.gobes.billing.util.ThemeManager.wrapFontScale(newBase))
    }

    private lateinit var binding: ActivityMainBinding
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var lastLoadedUrl: String = ""
    private var currentTabIsNative: Boolean = true
    // Absen harian wajib teknisi: menu tugas terkunci sebelum check-in.
    private var techCheckedIn: Boolean = false
    // Absen harian wajib kasir: menu pembayaran terkunci sebelum check-in.
    private var cashierCheckedIn: Boolean = false
    // Tanggal WIB terakhir server menyatakan teknisi sudah check-in.
    // Gagal jaringan sesaat sesudah itu tidak boleh membuang form/tugas
    // yang sedang dibuka; server tetap otoritas akhir tiap API tugas.
    private var techVerifiedDate: String = ""
    private fun todayWib(): String = java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US)
        .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
        .format(java.util.Date())
    // Audit 19 #4: generasi gerbang absensi. Cek baru dan
    // perubahan absen lokal menaikkan generasi; hasil cek lama
    // yang datang belakangan dibuang, tidak menimpa keadaan
    // check-in/check-out yang lebih baru.
    private var techGateGeneration: Int = 0
    private var techGateCheckingGen: Int = 0
    // Audit APK 2026-12-27: status absen kasir ikut disimpan saat
    // layar dibuat ulang (tema/tulisan/rotasi) seperti teknisi;
    // dulu hilang sehingga kasir yang sudah absen ditendang ke
    // Absensi lalu layarnya berpindah sendiri sesudah cek server.
    private var cashierVerifiedDate: String = ""
    private var cashierGateGeneration: Int = 0
    private var pendingMonitorCustomerId: Long = 0L
    private var pendingOpenMonitoring: Boolean = false
    private var topBarSetupDone = false
    // Mic sedang disembunyikan karena scroll: listener layout
    // (yang ikut terpanggil saat padding berubah) tidak boleh
    // memunculkannya lagi di tengah scroll (kedip).
    private var micScrollSuppressed = false
    // Audit38 R7: keadaan layar penuh eksplisit; semua jalan
    // pemulihan mic (layout/scroll/fragment/tema) wajib tunduk.
    private var chromeFullscreen = false
    private var micShowRunnable: Runnable? = null
    // Listener layout/scroll mic dicatat agar dilepas di
    // onDestroy (Audit34 #13), tidak hidup sesudah activity mati.
    private var micLayoutListener:
        android.view.ViewTreeObserver.OnGlobalLayoutListener? = null
    private var micScrollListener:
        android.view.ViewTreeObserver.OnScrollChangedListener? = null
    private val micHandler =
        android.os.Handler(android.os.Looper.getMainLooper())
    private var currentTabIdx = -1
    private var currentTabKey = ""
    // Layar overlay (Cindy/deep-link, idx 99): Back kembali ke tab
    // sebelumnya, bukan keluar aplikasi.
    private var prevTabIdx = 0
    private var prevTabKey = ""
    private var prevTabWasNative = true
    private var activeWebView: WebView? = null
    private var restoredFormTexts: ArrayList<String>? = null
    private var restoredFormById: HashMap<Int, String>? = null
    private var formRestoreDone = false
    private var pendingDeepRoute: String = ""
    private var pendingDeepTicketId: Long = 0L
    private var pendingDeepInvoiceId: Long = 0L
    private var pendingDeepCustomerId: Long = 0L
    private var pendingDeepEmployeeId: Long = 0L
    private var pendingDeepEmployeeType: String = ""
    private var webViewGeneration = 0
    // Dicatat dari shouldInterceptRequest (utas latar, audit 19 #8).
    @Volatile private var lastMainFrameMethod: String = "GET"
    private var fileChooserOrigin: String = ""
    private var fileChooserGeneration = 0
    private fun voiceAllowedNow(): Boolean {
        val session = CustomerApplication.sessionManager
        // Cindy per peran (Imam 2026-12-25): admin full, teknisi
        // jaringan, kasir pembayaran, seller voucher/saldo sendiri.
        return session.isAdmin() || session.isTech() ||
            session.isCashier() ||
            session.getPortalType() == SessionManager.PORTAL_AGENT
    }

    private val filePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == RESULT_OK &&
            WebViewPolicy.isSameOrigin(currentWebUrl, serverBase()) &&
            fileChooserOrigin == currentWebUrl) {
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

    override fun onCreate(savedInstanceState: Bundle?) {
        // Audit45 R4: latar jendela ikut tema sebelum frame pertama
        // (recreate ganti tulisan tidak berkilat gelap di Terang).
        setTheme(net.gobes.billing.util.ThemeManager.windowStyleRes(this))
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        // Tema satu jalur ThemeManager.install (Audit34 #13):
        // debounce layout + pewarnaan view baru/berubah saja +
        // listener dilepas saat destroy/detach. Dulu listener
        // sendiri di sini memindai ulang seluruh pohon tiap
        // layout ter-throttle tanpa pernah dilepas.
        net.gobes.billing.util.ThemeManager.install(this)

        val session = CustomerApplication.sessionManager
        if (!session.isLoggedIn()) {
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
            return
        }

        val restoring = savedInstanceState != null
        if (restoring) {
            currentTabIdx = savedInstanceState!!.getInt("tab_idx", 0)
            currentTabKey = savedInstanceState.getString("tab_key", "") ?: ""
            prevTabIdx = savedInstanceState.getInt("prev_tab_idx", 0)
            prevTabKey = savedInstanceState.getString("prev_tab_key", "") ?: ""
            prevTabWasNative = savedInstanceState.getBoolean("prev_tab_native", true)
            techCheckedIn = savedInstanceState.getBoolean("tech_checked_in", false)
            techVerifiedDate = savedInstanceState.getString("tech_verified_date", "") ?: ""
            cashierCheckedIn = savedInstanceState.getBoolean("cashier_checked_in", false)
            cashierVerifiedDate = savedInstanceState.getString("cashier_verified_date", "") ?: ""
            // Status pulihan hanya berlaku hari WIB yang sama.
            if (techVerifiedDate != todayWib()) {
                techCheckedIn = false; techVerifiedDate = ""
            }
            if (cashierVerifiedDate != todayWib()) {
                cashierCheckedIn = false; cashierVerifiedDate = ""
            }
            // Audit 16 #18: data lama besar dipotong saat restore.
            restoredFormTexts = savedInstanceState.getStringArrayList("form_texts")
                ?.take(50)?.map { it.take(2000) }
                ?.let { ArrayList(it) }
            @Suppress("DEPRECATION")
            restoredFormById = (savedInstanceState.getSerializable("form_by_id")
                as? HashMap<Int, String>)?.entries?.take(50)
                ?.associate { it.key to it.value.take(2000) }
                ?.let { HashMap(it) }
            pendingDeepRoute = (savedInstanceState.getString("pending_deep_route", "") ?: "").take(500)
            pendingDeepTicketId = savedInstanceState.getLong("pending_deep_ticket", 0L)
            pendingDeepInvoiceId = savedInstanceState.getLong("pending_deep_invoice", 0L)
            pendingDeepCustomerId = savedInstanceState.getLong("pending_deep_customer", 0L)
            pendingDeepEmployeeId = savedInstanceState.getLong("pending_deep_employee", 0L)
            pendingDeepEmployeeType = savedInstanceState.getString("pending_deep_emp_type", "") ?: ""
            pendingOpenMonitoring = savedInstanceState.getBoolean("pending_monitoring", false)
            pendingMonitorCustomerId = savedInstanceState.getLong("pending_monitor_customer", 0L)
        }
        setupTopBar()
        setupWebView()
        setupSwipeRefresh()
        // Recreate (ganti tema/tulisan/rotasi): FragmentManager sudah
        // memulihkan layar+tab terakhir; jangan lempar ke Dashboard.
        setupNavigationMode(restoring)
        if (restoring) { highlightRestoredTab(); restoreFormTexts() }
        checkUpdatePopup()
        setupErrorView()
        // Audit 16 #20: prompt izin SEkuensial satu per satu,
        // flag asked hanya sesudah hasil/kembali dari Settings.
        startPermissionSequence()
        onBackPressedDispatcher.addCallback(this,
            object : androidx.activity.OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    // Overlay teratas dulu (audit 15), baru riwayat web.
                    if (supportFragmentManager.backStackEntryCount > 0) {
                        supportFragmentManager.popBackStack(); return
                    }
                    val web = activeWebView ?: binding.webView
                    if (!currentTabIsNative && web.canGoBack()) {
                        web.goBack(); return
                    }
                    // Back di Cindy tidak keluar aplikasi (Imam
                    // 2026-12-25): bila tumpukan layar kosong
                    // (mis. sesudah restore), kembali ke beranda
                    // peran, bukan menutup aplikasi.
                    val currentFrag = supportFragmentManager
                        .findFragmentById(binding.fragmentContainer.id)
                    if (currentFrag is AdminVoiceAssistantFragment) {
                        val sess = CustomerApplication.sessionManager
                        when {
                            sess.isTech() ->
                                if (guardTechAttendance())
                                    showNativeFragment(0, TechHomeFragment())
                            sess.getPortalType() ==
                                SessionManager.PORTAL_AGENT ->
                                showNativeFragment(0, AgentHomeFragment())
                            sess.isCashier() ->
                                if (guardCashierAttendance())
                                    showNativeFragment(0, AdminHomeFragment())
                            sess.isAdmin() ->
                                showNativeFragment(0, AdminHomeFragment())
                            else -> showNativeFragment(0, HomeFragment())
                        }
                        return
                    }
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            })
        if (!restoring) handleMonitorIntent(intent)
        else if (pendingDeepRoute.isNotBlank() &&
            CustomerApplication.sessionManager.getPortalType() ==
                SessionManager.PORTAL_TECH) {
            checkTechAttendance(navigateHomeIfCheckedIn = false)
        } else if (restoring &&
            CustomerApplication.sessionManager.getPortalType() ==
                SessionManager.PORTAL_CASHIER) {
            // Recreate: verifikasi ulang di latar TANPA mengganti
            // layar yang dipulihkan (status tersimpan di atas
            // menjaga gerbang selama cek berjalan).
            checkCashierAttendance(navigateHomeIfCheckedIn = false)
        }
        supportFragmentManager.addOnBackStackChangedListener {
            if (supportFragmentManager.backStackEntryCount == 0 && currentTabIdx == 99) {
                // Back dari Cindy/overlay: pulihkan tab sebelumnya
                // persis (native ATAU web) + highlight-nya.
                currentTabIdx = prevTabIdx; currentTabKey = prevTabKey
                currentTabIsNative = prevTabWasNative
                binding.fragmentContainer.visibility =
                    if (prevTabWasNative) View.VISIBLE else View.GONE
                binding.swipeRefresh.visibility =
                    if (prevTabWasNative) View.GONE else View.VISIBLE
                if (currentTabIdx in 0..4) highlightTab(currentTabIdx)
            }
        }
    }


    /**
     * Popup update muncul terus sampai update (keputusan Imam):
     * - Penahan "sudah tampil" AppUpdateHelper (24 jam) dibersihkan
     *   sekali per proses aplikasi, jadi "Nanti" maksimal menahan
     *   sesi aplikasi itu saja; buka aplikasi lagi = popup lagi.
     * - Dipanggil saat aplikasi dibuat DAN setiap kembali ke depan
     *   (onResume), dengan guard satu cek dalam satu waktu.
     * - Cek versi preset LAN/ZeroTier yang gagal jaringan dicoba
     *   lewat www (server yang sama): bila www menyatakan ada versi
     *   baru tetapi alamat utama tidak terjangkau, popup tetap
     *   tampil dengan jalan update yang jujur (tombol update
     *   mencoba alamat utama; bila tetap gagal, pengguna diarahkan
     *   mengganti preset server ke www di Pengaturan Server).
     */
    private fun checkUpdatePopup() {
        if (isFinishing || isDestroyed) return
        if (!updateHoldClearedThisProcess) {
            updateHoldClearedThisProcess = true
            try {
                getSharedPreferences("update_dialog", MODE_PRIVATE)
                    .edit().remove("shown_code").remove("shown_at").apply()
            } catch (_: Exception) {}
        }
        val base = CustomerApplication.sessionManager
            .getServerBaseUrl().trimEnd('/')
        if (base.isBlank() ||
            !net.gobes.billing.data.pref.WwwFallback.isLanBase(base)) {
            try {
                net.gobes.billing.util.AppUpdateHelper
                    .checkForUpdate(this, showToastIfLatest = false)
            } catch (_: Exception) {}
            return
        }
        if (updateCheckInFlight) return
        updateCheckInFlight = true
        lifecycleScope.launch {
            try {
                // Probe alamat utama dulu: terjangkau = jalur update
                // biasa (unduh+sha256 dari alamat utama).
                val primary = withContext(Dispatchers.IO) {
                    fetchAppVersion(base)
                }
                if (isFinishing || isDestroyed) return@launch
                if (primary != null) {
                    try {
                        net.gobes.billing.util.AppUpdateHelper
                            .checkForUpdate(this@MainActivity,
                                showToastIfLatest = false)
                    } catch (_: Exception) {}
                    return@launch
                }
                // Alamat utama gagal jaringan: tanya www.
                val viaWww = withContext(Dispatchers.IO) {
                    fetchAppVersion(
                        net.gobes.billing.data.pref.WwwFallback.PUBLIC_BASE)
                } ?: return@launch
                if (isFinishing || isDestroyed) return@launch
                val currentCode = try {
                    val info = packageManager.getPackageInfo(packageName, 0)
                    if (android.os.Build.VERSION.SDK_INT >=
                        android.os.Build.VERSION_CODES.P)
                        info.longVersionCode else info.versionCode.toLong()
                } catch (_: Exception) { return@launch }
                if (viaWww.first <= currentCode) return@launch
                // Versi baru terbukti dari www; popup sesi ini
                // ditahan sesudah tampil (maksimal sesi ini).
                val prefs = getSharedPreferences(
                    "update_dialog", MODE_PRIVATE)
                if (prefs.getInt("shown_code", -1) ==
                    viaWww.first.toInt()) return@launch
                androidx.appcompat.app.AlertDialog.Builder(this@MainActivity)
                    .setTitle("🚀 Pembaruan Aplikasi Tersedia (v" +
                        viaWww.second + ")")
                    .setMessage(
                        "Versi baru tersedia di server (terbaca lewat " +
                        "www.gobes.my.id karena alamat utama tidak " +
                        "terjangkau). Apakah Anda ingin mengunduh dan " +
                        "memasang pembaruan sekarang?")
                    .setPositiveButton("⬇️ Update Sekarang") { _, _ ->
                        // Jalur unduh resmi tetap AppUpdateHelper;
                        // bila alamat utama masih mati ia gagal
                        // jujur dan pengguna bisa ganti preset ke
                        // www lalu pencet Periksa Pembaruan.
                        try {
                            net.gobes.billing.util.AppUpdateHelper
                                .checkForUpdate(this@MainActivity,
                                    showToastIfLatest = true)
                        } catch (_: Exception) {}
                    }
                    .setNegativeButton("Nanti", null)
                    .show()
                    .also {
                        net.gobes.billing.util.ThemeManager.styleDialog(it)
                        prefs.edit()
                            .putInt("shown_code", viaWww.first.toInt())
                            .putLong("shown_at",
                                System.currentTimeMillis()).apply()
                    }
            } finally {
                updateCheckInFlight = false
            }
        }
    }

    /** (versionCode, versionName) dari base, null bila gagal jaringan/format. */
    private fun fetchAppVersion(base: String): Pair<Long, String>? = try {
        val client = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .followRedirects(false).followSslRedirects(false).build()
        val req = Request.Builder()
            .url(base.trimEnd('/') + "/api/customer/app/version").build()
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return null
            val body = resp.body?.string()?.take(64 * 1024) ?: return null
            val root = JSONObject(body)
            if (!net.gobes.billing.util.JsonRows.successTrue(root))
                return null
            val data = root.optJSONObject("data") ?: return null
            val code = net.gobes.billing.util.JsonRows
                .strictLong(data, "versionCode") ?: return null
            val name = (data.opt("versionName") as? String)
                ?.takeIf { it.isNotBlank() } ?: return null
            code to name
        }
    } catch (_: Exception) { null }

    // ── Alur izin sekuensial (audit 16 #20) ─────────────────────
    private var permissionStep = 0
    private var awaitingSettingsStep = -1
    private var settingsPausedSeen = false

    private fun promptPrefs(name: String) = getSharedPreferences(
        name + "_" + CustomerApplication.sessionManager.accountScopeKey(),
        MODE_PRIVATE)

    private fun markAsked(name: String) {
        try { promptPrefs(name).edit().putBoolean("asked", true).commit() }
        catch (_: Exception) {}
    }

    private fun startPermissionSequence() {
        permissionStep = 0
        advancePermissionSequence()
    }

    private fun advancePermissionSequence() {
        if (isFinishing || isDestroyed) return
        val session = CustomerApplication.sessionManager
        val staff = net.gobes.billing.service.NotificationForegroundService
            .isStaffRole(session.getPortalType())
        val tech = session.getPortalType() == SessionManager.PORTAL_TECH
        while (permissionStep <= 4) {
            val step = permissionStep++
            try {
                when (step) {
                    0 -> { // Notifikasi Android 13+
                        if (!staff || android.os.Build.VERSION.SDK_INT < 33 ||
                            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
                            android.content.pm.PackageManager.PERMISSION_GRANTED ||
                            promptPrefs("notif_permission_prompt").getBoolean("asked", false))
                            continue
                        androidx.appcompat.app.AlertDialog.Builder(this)
                            .setTitle("Izinkan Notifikasi GobesNet")
                            .setMessage(
                                "Agar popup dan suara pembayaran, tiket, dan " +
                                "gangguan kritis tetap masuk saat aplikasi " +
                                "ditutup atau HP mulai ulang, izinkan notifikasi " +
                                "dan jangan batasi baterai GobesNet. Jam " +
                                "tenang 21.00-06.00 WIB: non-kritis ditunda " +
                                "sampai pagi, kritis Admin/Teknisi tetap bunyi.")
                            .setPositiveButton("Izinkan") { _, _ ->
                                requestPermissions(arrayOf(
                                    android.Manifest.permission.POST_NOTIFICATIONS), 4401)
                            }
                            .setNegativeButton("Nanti") { _, _ ->
                                markAsked("notif_permission_prompt")
                                advancePermissionSequence()
                            }
                            .setOnCancelListener {
                                markAsked("notif_permission_prompt")
                                advancePermissionSequence()
                            }
                            .show()
                            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                        return
                    }
                    1 -> { // Baterai notifikasi staf
                        val pm = getSystemService(android.os.PowerManager::class.java)
                        if (!staff || pm == null ||
                            pm.isIgnoringBatteryOptimizations(packageName) ||
                            promptPrefs("notif_battery_prompt").getBoolean("asked", false))
                            continue
                        Toast.makeText(this,
                            "Pilih Izinkan agar notifikasi GobesNet tidak " +
                            "dimatikan penghemat baterai HP.",
                            Toast.LENGTH_LONG).show()
                        awaitingSettingsStep = step
                        settingsPausedSeen = false
                        startActivity(android.content.Intent(
                            android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                            android.net.Uri.parse("package:$packageName")))
                        return
                    }
                    2 -> { // Lokasi teknisi
                        if (!tech ||
                            checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) ==
                            android.content.pm.PackageManager.PERMISSION_GRANTED ||
                            promptPrefs("location_permission_prompt").getBoolean("asked", false))
                            continue
                        requestPermissions(arrayOf(
                            android.Manifest.permission.ACCESS_FINE_LOCATION,
                            android.Manifest.permission.ACCESS_COARSE_LOCATION), 4402)
                        return
                    }
                    3 -> { // Lokasi latar teknisi
                        if (!tech || android.os.Build.VERSION.SDK_INT < 29 ||
                            checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) !=
                            android.content.pm.PackageManager.PERMISSION_GRANTED ||
                            checkSelfPermission(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION) ==
                            android.content.pm.PackageManager.PERMISSION_GRANTED ||
                            promptPrefs("bg_location_permission_prompt").getBoolean("asked", false))
                            continue
                        if (android.os.Build.VERSION.SDK_INT >= 30) {
                            // Android 11+: izin lokasi latar TIDAK
                            // bisa diminta lewat dialog; sistem
                            // mengabaikannya. Arahkan ke Pengaturan
                            // aplikasi agar teknisi memilih
                            // "Izinkan sepanjang waktu" sendiri.
                            androidx.appcompat.app.AlertDialog.Builder(this)
                                .setTitle("Izinkan Lokasi Sepanjang Waktu")
                                .setMessage(
                                    "GPS teknisi wajib jalan selama " +
                                    "bertugas walau aplikasi di latar. " +
                                    "Di Android 11 ke atas izin ini " +
                                    "hanya bisa diberikan di Pengaturan " +
                                    "aplikasi: buka Izin > Lokasi, lalu " +
                                    "pilih \"Izinkan sepanjang waktu\".")
                                .setPositiveButton("Buka Pengaturan Aplikasi") { _, _ ->
                                    awaitingSettingsStep = step
                                    settingsPausedSeen = false
                                    try {
                                        startActivity(android.content.Intent(
                                            android.provider.Settings
                                                .ACTION_APPLICATION_DETAILS_SETTINGS,
                                            android.net.Uri.parse(
                                                "package:$packageName")))
                                    } catch (_: Exception) {
                                        markAsked(
                                            "bg_location_permission_prompt")
                                        advancePermissionSequence()
                                    }
                                }
                                .setNegativeButton("Nanti") { _, _ ->
                                    markAsked(
                                        "bg_location_permission_prompt")
                                    advancePermissionSequence()
                                }
                                .setOnCancelListener {
                                    markAsked(
                                        "bg_location_permission_prompt")
                                    advancePermissionSequence()
                                }
                                .show()
                                .also {
                                    net.gobes.billing.util.ThemeManager
                                        .styleDialog(it)
                                }
                            return
                        }
                        requestPermissions(arrayOf(
                            android.Manifest.permission.ACCESS_BACKGROUND_LOCATION), 4403)
                        return
                    }
                    4 -> { // Baterai GPS teknisi
                        val pm = getSystemService(android.os.PowerManager::class.java)
                        if (!tech || pm == null ||
                            pm.isIgnoringBatteryOptimizations(packageName) ||
                            promptPrefs("gps_battery_prompt").getBoolean("asked", false))
                            continue
                        awaitingSettingsStep = step
                        settingsPausedSeen = false
                        startActivity(android.content.Intent(
                            android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                            android.net.Uri.parse("package:$packageName")))
                        return
                    }
                }
            } catch (_: Exception) {
                continue
            }
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int, permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        // Hasil kosong = dialog terinterupsi: belum ditanya, jangan
        // tandai asked dan jangan lanjut menumpuk prompt.
        if (grantResults.isEmpty()) return
        when (requestCode) {
            4401 -> markAsked("notif_permission_prompt")
            4402 -> markAsked("location_permission_prompt")
            4403 -> markAsked("bg_location_permission_prompt")
            else -> return
        }
        advancePermissionSequence()
    }

    override fun onPause() {
        if (awaitingSettingsStep >= 0) settingsPausedSeen = true
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putInt("tab_idx", currentTabIdx)
        outState.putString("tab_key", currentTabKey.take(200))
        outState.putInt("prev_tab_idx", prevTabIdx)
        outState.putString("prev_tab_key", prevTabKey.take(200))
        outState.putBoolean("prev_tab_native", prevTabWasNative)
        outState.putBoolean("tech_checked_in", techCheckedIn)
        outState.putString("tech_verified_date", techVerifiedDate.take(50))
        outState.putBoolean("cashier_checked_in", cashierCheckedIn)
        outState.putString("cashier_verified_date", cashierVerifiedDate.take(50))
        // Isi form programatik (tanpa id) ikut disimpan agar ganti
        // tema/tulisan tidak mengosongkan ketikan. Kolom sandi tidak
        // pernah disimpan.
        val texts = ArrayList<String>()
        val byId = HashMap<Int, String>()
        if (::binding.isInitialized) collectEditTexts(
            binding.fragmentContainer, texts, byId, intArrayOf(0))
        outState.putStringArrayList("form_texts", texts)
        outState.putSerializable("form_by_id", byId)
        outState.putString("pending_deep_route", pendingDeepRoute.take(500))
        outState.putLong("pending_deep_ticket", pendingDeepTicketId)
        outState.putLong("pending_deep_invoice", pendingDeepInvoiceId)
        outState.putLong("pending_deep_customer", pendingDeepCustomerId)
        outState.putLong("pending_deep_employee", pendingDeepEmployeeId)
        outState.putString("pending_deep_emp_type", pendingDeepEmployeeType.take(50))
        outState.putBoolean("pending_monitoring", pendingOpenMonitoring)
        outState.putLong("pending_monitor_customer", pendingMonitorCustomerId)
        super.onSaveInstanceState(outState)
    }

    private fun isSensitiveField(root: android.widget.EditText): Boolean {
        val variation = root.inputType and
            android.text.InputType.TYPE_MASK_VARIATION
        if (variation == android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD ||
            variation == android.text.InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD ||
            variation == android.text.InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD ||
            variation == android.text.InputType.TYPE_NUMBER_VARIATION_PASSWORD) {
            return true
        }
        val hint = (root.hint?.toString() ?: "").lowercase()
        return hint.contains("otp") || hint.contains("sandi") ||
            hint.contains("password") || hint.contains("pin")
    }

    private fun collectEditTexts(root: View, out: ArrayList<String>,
        byId: HashMap<Int, String>? = null, counter: IntArray = intArrayOf(0)) {
        // Audit 19 #9: SATU penghitung posisi kolom untuk collect
        // dan restore. Dulu collect memakai out.size (kolom sandi
        // dan kolom ber-id tidak dihitung sama) sedangkan restore
        // menghitung semua kolom, sehingga kolom sandi di depan
        // menggeser indeks dan teks pulih ke kolom salah/hilang.
        val fieldIndex = if (root is android.widget.EditText) counter[0]++ else -1
        if (root is android.widget.EditText && root.id == View.NO_ID) {
            // ID stabil dari hint+tab+posisi agar form programatik
            // ikut tersimpan dan tidak tertukar antar layar.
            val seed = currentTabKey + "|" + (root.hint?.toString() ?: "") +
                "|" + fieldIndex
            root.id = 0x6F000000 + (seed.hashCode() and 0x00FFFFFF)
        }
        if (root is android.widget.EditText && root.id != View.NO_ID &&
            !isSensitiveField(root)) {
            // Audit 16 #18: maks 50 field, 2.000 char/field,
            // total 20.000 char di Bundle.
            if (out.size < 50) {
                val used = out.sumOf { it.length }
                val room = (20_000 - used).coerceAtLeast(0)
                val text = (root.text?.toString() ?: "")
                    .take(minOf(2000, room))
                out.add(text)
                byId?.put(root.id, text)
            }
        }
        if (root is android.view.ViewGroup) {
            for (i in 0 until root.childCount) {
                collectEditTexts(root.getChildAt(i), out, byId, counter)
            }
        }
    }

    private fun restoreFormTexts() {
        val saved = restoredFormTexts ?: return
        if (saved.isEmpty() || saved.all { it.isBlank() }) return
        fun attempt() {
            if (formRestoreDone || isFinishing || isDestroyed) return
            val fields = ArrayList<android.widget.EditText>()
            fun walk(v: View) {
                if (v is android.widget.EditText) fields.add(v)
                if (v is android.view.ViewGroup) {
                    for (i in 0 until v.childCount) walk(v.getChildAt(i))
                }
            }
            walk(binding.fragmentContainer)
            val byId = restoredFormById ?: return
            if (byId.isEmpty()) return
            formRestoreDone = true
            // Penghitung posisi yang sama persis dengan collect
            // (audit 19 #9): semua kolom dihitung, termasuk sandi.
            var formIndex = 0
            var restoredChars = 0
            for (field in fields) {
                if (field.id == View.NO_ID) {
                    val seed = currentTabKey + "|" +
                        (field.hint?.toString() ?: "") + "|" + formIndex
                    field.id = 0x6F000000 + (seed.hashCode() and 0x00FFFFFF)
                }
                formIndex++
                if (isSensitiveField(field)) continue
                val rawText = byId[field.id] ?: continue
                if (restoredChars >= 20_000) continue
                val text = rawText.take(minOf(2000, 20_000 - restoredChars))
                restoredChars += text.length
                if (text.isNotBlank() && field.text?.toString() != text) {
                    field.setText(text)
                    field.setSelection(field.text.length)
                }
            }
        }
        binding.root.post { attempt() }
        binding.root.postDelayed({ attempt() }, 700)
    }

    /** Ganti tema: terapkan di tempat (tab/form tetap). Bila mode
     * malam efektif berubah, AppCompat me-recreate dan state di atas
     * memulihkan tab+form yang sama. */
    fun onThemePicked() {
        net.gobes.billing.util.ThemeManager.applyToActivity(this)
        // WebView yang sedang terbuka ikut tema baru di tempat,
        // tanpa reload halaman/form yang sedang diisi.
        activeWebView?.let {
            net.gobes.billing.util.ThemeManager.applyToWebView(it)
        }
        setupTopBar()
        // Audit38 R1: overlay tidak mewarisi sorotan tab lama.
        if (currentTabIdx == 99) highlightTab(-1)
        else if (currentTabIdx in 0..4) highlightTab(currentTabIdx)
    }

    /** Mic + ruang bawah konten satu paket: padding 72dp hanya
     * selama mic memang tampil persisten; mic sembunyi (peran lain,
     * layar penuh, keyboard, fragment tanpa mic) = padding 0,
     * tidak ada ruang kosong permanen. Sembunyi sesaat saat scroll
     * memakai reserveSpace=true agar isi tidak melompat. */
    /** Layar yang mic-nya wajib sembunyi (peta/chat/form absensi).
     * Satu penentu untuk semua jalan pemulihan mic: keluar layar
     * penuh peta dulu memunculkan mic sesaat (kedip di atas peta)
     * sebelum listener layout menyembunyikannya lagi. */
    private fun micHiddenForCurrentFragment(): Boolean {
        val current = supportFragmentManager
            .findFragmentById(binding.fragmentContainer.id)
        return current is AdminVoiceAssistantFragment ||
            current is net.gobes.billing.ui.tech.TechOpsFragment ||
            current is TechAttendanceFragment ||
            current is net.gobes.billing.ui.admin.CashierAttendanceFragment ||
            current is CollectorAttendanceFragment ||
            current is net.gobes.billing.ui.map.NetworkMapFragment ||
            current is CollectorMapFragment
    }

    private fun setMicVisible(visible: Boolean, reserveSpace: Boolean = visible) {
        // Audit38 R7: satu pintu — layar penuh selalu menang,
        // siapa pun pemanggilnya.
        val effectiveVisible = visible && !chromeFullscreen
        val effectiveReserve = reserveSpace && !chromeFullscreen
        // Idempoten: keadaan sama tidak disentuh lagi, agar tidak
        // memicu layout berulang yang memanggil listener lain.
        // Satu jalur visibilitas mic (audit 16): penugasan nilai
        // sama tidak memicu layout; padding di bawah yang dijaga.
        binding.fabVoiceAi.visibility =
            if (effectiveVisible) View.VISIBLE else View.GONE
        val targetPadding =
            if (effectiveReserve) net.gobes.billing.util.dpPx(72) else 0
        if (binding.fragmentContainer.paddingBottom != targetPadding) {
            binding.fragmentContainer.setPadding(0, 0, 0, targetPadding)
        }
    }

    /** Batalkan penundaan mic scroll (pindah layar/fullscreen):
     * mic diputuskan ulang oleh pemanggil sesudah ini. */
    private fun clearMicScrollSuppression() {
        micScrollSuppressed = false
        micShowRunnable?.let { micHandler.removeCallbacks(it) }
        micShowRunnable = null
    }

    /** Peta layar penuh benar-benar penuh: bar atas, navigasi bawah,
     * dan mic melayang ikut sembunyi; keluar memulihkannya. */
    fun setChromeFullscreen(full: Boolean) {
        chromeFullscreen = full
        binding.layoutTopBar.visibility = if (full) View.GONE else View.VISIBLE
        binding.bottomNav.visibility = if (full) View.GONE else View.VISIBLE
        binding.progressBar.visibility = if (full) View.GONE else View.VISIBLE
        val session = CustomerApplication.sessionManager
        val voiceAllowed = voiceAllowedNow()
        // Keluar layar penuh di peta: mic tetap sembunyi (peta
        // memang tanpa mic), tidak kedip muncul di atas peta.
        clearMicScrollSuppression()
        setMicVisible(!full && voiceAllowed && !micHiddenForCurrentFragment())
    }

    /** Ganti ukuran tulisan butuh recreate; tab+form dipulihkan. */
    fun onFontPicked() = recreate()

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
            // Audit44 R1: HP sempit badge 2 baris (tidak terpotong).
            binding.tvTopRoleBadge.maxLines =
                if (resources.configuration.screenWidthDp in 1..360) 2 else 1
            binding.tvTopRoleBadge.ellipsize = android.text.TextUtils.TruncateAt.END
            binding.tvTopRoleBadge.text = session.getPortalDisplayName() +
                " • " + jam + " • " + if (online) "Terhubung" else "Terputus"
        } catch (_: Exception) {}
    }

    private fun setupTopBar() {
        // Audit44 R1: HP 320dp — padding 16+logo 28+margin 12+
        // 3 tombol 48dp menyisakan judul +-100dp (nama + badge
        // peran/jam/status terpotong ellipsis). Layar sempit:
        // padding/logo/margin diringkas (judul +-124dp), tombol
        // tetap 48dp, badge boleh 2 baris dan bar membesar.
        if (resources.configuration.screenWidthDp in 1..360) {
            val dp8 = net.gobes.billing.util.dpPx(8)
            binding.layoutTopBar.setPadding(dp8, net.gobes.billing.util.dpPx(4),
                dp8, net.gobes.billing.util.dpPx(4))
            binding.layoutTopBar.minimumHeight = net.gobes.billing.util.dpPx(64)
            binding.layoutTopBar.layoutParams =
                binding.layoutTopBar.layoutParams.apply {
                    height = android.view.ViewGroup.LayoutParams.WRAP_CONTENT
                }
            binding.ivTopLogo.layoutParams =
                binding.ivTopLogo.layoutParams.apply {
                    width = net.gobes.billing.util.dpPx(24)
                    height = net.gobes.billing.util.dpPx(24)
                }
            (binding.layoutTopTitle.layoutParams as?
                android.widget.LinearLayout.LayoutParams)?.marginStart = dp8
            binding.tvTopRoleBadge.maxLines = 2
        }
        val session = CustomerApplication.sessionManager
        binding.tvTopIspName.maxLines = 1
        binding.tvTopIspName.ellipsize = android.text.TextUtils.TruncateAt.END
        binding.tvTopIspName.text = session.getIspName()
        binding.tvTopIspName.contentDescription = session.getIspName()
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

        // Audit APK 2026-12-27: SATU aturan mic (voiceAllowedNow)
        // untuk semua jalan. Dulu setupTopBar hanya admin/teknisi
        // sedangkan listener layout/scroll/fragment memakai
        // voiceAllowedNow (termasuk kasir/seller), jadi mic
        // kasir/seller hilang sesudah ganti tema (setupTopBar lagi).
        val voiceAllowed = voiceAllowedNow()
        // Mic hanya satu: FAB melayang kecil. Ikon mic header dihilangkan
        // agar tidak dobel membingungkan.
        binding.btnVoiceAssistant.visibility = View.GONE
        setMicVisible(voiceAllowed && !micHiddenForCurrentFragment())
        binding.btnVoiceAssistant.setOnClickListener {
            if (guardAttendanceForVoice())
                showNativeFragment(99, AdminVoiceAssistantFragment())
        }

        if (!firstSetup) { fetchServerHeader(); return }
        setupDraggableVoiceMic()
        // Form dengan keyboard terbuka: mic melayang disembunyikan agar
        // tidak menutup kolom/tombol simpan.
        val layoutListener =
            android.view.ViewTreeObserver.OnGlobalLayoutListener {
                val rect = android.graphics.Rect()
                binding.root.getWindowVisibleDisplayFrame(rect)
                val keyboardOpen = binding.root.rootView.height - rect.bottom >
                    binding.root.rootView.height * 0.18
                if (keyboardOpen) setMicVisible(false)
                else if (voiceAllowedNow() && !micScrollSuppressed) {
                    setMicVisible(!micHiddenForCurrentFragment())
                }
            }
        micLayoutListener = layoutListener
        binding.root.viewTreeObserver
            .addOnGlobalLayoutListener(layoutListener)
        // Mic sembunyi selama konten digulir, muncul lagi sesudah berhenti
        // sebentar: tidak menutupi kartu/tombol yang sedang dibaca.
        val scrollListener =
            android.view.ViewTreeObserver.OnScrollChangedListener {
            if (!voiceAllowedNow()) return@OnScrollChangedListener
            if (micHiddenForCurrentFragment()) {
                clearMicScrollSuppression()
                setMicVisible(false); return@OnScrollChangedListener
            }
            micScrollSuppressed = true
            setMicVisible(false, reserveSpace = true)
            micShowRunnable?.let { micHandler.removeCallbacks(it) }
            val show = Runnable {
                micScrollSuppressed = false
                micShowRunnable = null
                val rect = android.graphics.Rect()
                binding.root.getWindowVisibleDisplayFrame(rect)
                val keyboardOpen = binding.root.rootView.height - rect.bottom >
                    binding.root.rootView.height * 0.18
                if (!keyboardOpen && voiceAllowedNow() &&
                    !micHiddenForCurrentFragment())
                    setMicVisible(true)
                else setMicVisible(false)
            }
            micShowRunnable = show
            micHandler.postDelayed(show, 900)
            }
        micScrollListener = scrollListener
        binding.root.viewTreeObserver
            .addOnScrollChangedListener(scrollListener)
        supportFragmentManager.registerFragmentLifecycleCallbacks(
            object : androidx.fragment.app.FragmentManager.FragmentLifecycleCallbacks() {
                override fun onFragmentResumed(fm: androidx.fragment.app.FragmentManager, f: Fragment) {
                    refreshUpdatedLabel()
                    // Audit38 R1: overlay/subhalaman tidak merebut
                    // sorotan; overlay = tanpa sorotan, subhalaman =
                    // sorotan tab induk tetap.
                    when {
                        currentTabIdx == 99 -> highlightTab(-1)
                        fm.backStackEntryCount > 0 ->
                            if (currentTabIdx in 0..4) highlightTab(currentTabIdx)
                        else -> tabIndexFor(f)?.let { highlightTab(it) }
                    }
                    // Mic sembunyi di Teknisi Lengkap (ada chat+form),
                    // chat Voice AI, form absensi, dan peta.
                    clearMicScrollSuppression()
                    setMicVisible(voiceAllowedNow() &&
                        !micHiddenForCurrentFragment())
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
                .setMessage("Apakah Anda yakin ingin keluar (keluar) dari akun " + session.getPortalDisplayName() + "?")
                .setPositiveButton("Ya, Keluar") { _, _ ->
                    try {
                        val cindy = supportFragmentManager
                            .findFragmentById(binding.fragmentContainer.id)
                            as? AdminVoiceAssistantFragment
                        cindy?.stopAllVoice()
                    } catch (_: Exception) {}
                    try { fileChooserCallback?.onReceiveValue(null) } catch (_: Exception) {}
                    fileChooserCallback = null
                    try { net.gobes.billing.service.TechLocationService.stop(this) } catch (_: Exception) {}
                    try { net.gobes.billing.service.NotificationForegroundService.stop(this) } catch (_: Exception) {}
                    session.logout()
                    // Audit 16 #9: antrean suara akun lama batal,
                    // bukan hanya Cindy yang sedang tampil.
                    try {
                        net.gobes.billing.service.SoundboxSpeakerHelper
                            .cancelNotActiveScope(session.accountScopeKey())
                    } catch (_: Exception) {}
                    val intent = Intent(this, net.gobes.billing.ui.login.LoginActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                    }
                    startActivity(intent)
                    finish()
                }
                .setNegativeButton("Batal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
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
        // Audit37 R5: ambang/margin mic dalam dp, bukan px mentah
        // (di HP rapat 8px hampir nol); skala kecil tetap >=44dp
        // target sentuh (0,92 x 48dp = 44,2dp).
        val micMarginPx = net.gobes.billing.util.dpPx(8).toFloat()
        val micMovedPx = net.gobes.billing.util.dpPx(4).toFloat()
        val micDragPx = net.gobes.billing.util.dpPx(12).toFloat()
        fun micMoved(): Boolean =
            kotlin.math.abs(fab.translationX) > micMovedPx ||
                kotlin.math.abs(fab.translationY) > micMovedPx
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
            fab.scaleX = if (minimized) 0.92f else 1f
            fab.scaleY = if (minimized) 0.92f else 1f
            fab.alpha = 1f // Audit44 S1: kecil = skala, bukan alpha pudar
            refreshMicHint()
        }
        applyMinimized(prefs.getBoolean("minimized", false))
        fun clampMic(save: Boolean = false) {
            val parent = fab.parent as? View ?: return
            if (parent.width == 0 || parent.height == 0 || fab.width == 0) return
            val margin = micMarginPx
            val minTx = -(fab.left.toFloat()) + margin
            val maxTx = parent.width - fab.right.toFloat() - margin
            val minTy = -(fab.top.toFloat()) + margin
            // Jangan tutupi bottom nav; nav sembunyi (layar penuh)
            // batasnya tepi bawah parent, bukan top nav yang basi.
            val bottomLimit = if (binding.bottomNav.visibility == View.VISIBLE)
                binding.bottomNav.top else parent.height
            val maxTy = bottomLimit - fab.bottom.toFloat() - margin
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
                    if (kotlin.math.abs(dx) > micDragPx ||
                        kotlin.math.abs(dy) > micDragPx) dragged = true
                    if (dragged) {
                        val parent = view.parent as? View
                        val bottomLimit = if (binding.bottomNav.visibility == View.VISIBLE)
                            binding.bottomNav.top else (parent?.height ?: view.bottom)
                        val maxLeftMove = -(view.left + startTx) + micMarginPx
                        val maxRightMove = if (parent != null) (parent.width - view.right - startTx - micMarginPx) else dx
                        val maxUpMove = -(view.top + startTy) + micMarginPx
                        val maxDownMove = if (parent != null) (bottomLimit - view.bottom - startTy - micMarginPx) else dy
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
            if (guardAttendanceForVoice())
                showNativeFragment(99, AdminVoiceAssistantFragment())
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
                    val str = resp.body?.byteStream()?.use { input ->
                        val out = java.io.ByteArrayOutputStream()
                        val buf = ByteArray(8192); var total = 0
                        while (true) {
                            val n = input.read(buf); if (n < 0) break
                            total += n; if (total > 262_144) return@use null
                            out.write(buf, 0, n)
                        }
                        out.toString("UTF-8")
                    }
                    if (!str.isNullOrBlank()) {
                        val json = JSONObject(str)
                        if (!net.gobes.billing.util.JsonRows.successTrue(json)) return@launch
                        val name = net.gobes.billing.util.JsonRows.clean(json, "companyHeader").ifBlank { net.gobes.billing.util.JsonRows.clean(json, "ispName") }.ifBlank { net.gobes.billing.util.JsonRows.clean(json, "appName") }
                        val adminPhone = net.gobes.billing.util.JsonRows.clean(json, "companyPhone").ifBlank { net.gobes.billing.util.JsonRows.clean(json, "adminPhone") }
                        if (adminPhone.isNotBlank()) session.saveAdminPhone(adminPhone)
                        if (name.isNotBlank()) {
                            session.saveIspName(name)
                            withContext(Dispatchers.Main) {
                                binding.tvTopIspName.maxLines = 1
                                binding.tvTopIspName.ellipsize =
                                    android.text.TextUtils.TruncateAt.END
                                binding.tvTopIspName.text = name
                                binding.tvTopIspName.contentDescription = name
                            }
                        }
                        val phone = adminPhone
                        if (phone.isNotBlank()) {
                            session.saveAdminPhone(phone)
                        }
                    }
                }
            } catch (_: Exception) {}
        }
    }

    /**
     * Audit36-11: label bottom nav minimal 10.5sp. Autosize lama
     * mengecilkan sampai 7sp (di bawah layout 10.5sp) sehingga
     * tidak terbaca; sekarang batas bawah 11sp (API autosize
     * bilangan bulat, >= 10.5sp) dan label panjang membungkus
     * 2 baris, bukan mengecil.
     */
    private fun fitBottomNavLabels() {
        // Audit37 R2: tinggi nav tetap 64dp memotong label 2 baris
        // saat skala font HP besar. Tinggi nav ikut fontScale
        // (64dp normal, maks 104dp), label tidak terpotong.
        val fontScale = resources.configuration.fontScale
        val navHeightDp = (64 + ((fontScale - 1f).coerceAtLeast(0f) * 40f)
            .toInt()).coerceIn(64, 104)
        binding.bottomNav.minimumHeight = net.gobes.billing.util.dpPx(navHeightDp)
        binding.bottomNav.layoutParams = binding.bottomNav.layoutParams.apply {
            height = net.gobes.billing.util.dpPx(navHeightDp)
        }
        val labels = listOf(binding.navText1, binding.navText2, binding.navText3,
            binding.navText4, binding.navText5)
        for (label in labels) {
            label.maxLines = 2
            label.ellipsize = android.text.TextUtils.TruncateAt.END
            label.setLineSpacing(0f, 1f)
            label.gravity = android.view.Gravity.CENTER
            // Lebar penuh slot: autosize hanya bekerja bila label
            // dibatasi lebar slotnya, bukan wrap_content meluber.
            label.layoutParams = (label.layoutParams as? android.widget.LinearLayout.LayoutParams)
                ?.apply { width = android.view.ViewGroup.LayoutParams.MATCH_PARENT }
                ?: label.layoutParams
            label.setPadding(
                net.gobes.billing.util.dpPx(2), 0, net.gobes.billing.util.dpPx(2), 0)
            label.setAutoSizeTextTypeUniformWithConfiguration(
                11, 12, 1, android.util.TypedValue.COMPLEX_UNIT_SP)
        }
    }

    private fun setupNavigationMode(restoring: Boolean = false) {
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

                if (!restoring) showNativeFragment(0, AgentHomeFragment())
            }
            SessionManager.PORTAL_ADMIN, SessionManager.PORTAL_CASHIER -> {
                binding.navIcon1.setImageResource(net.gobes.billing.R.drawable.ic_nav_dashboard)
                binding.navText1.text = "Dasbor"
                binding.navIcon2.setImageResource(net.gobes.billing.R.drawable.ic_nav_users)
                binding.navText2.text = "Pelanggan"
                binding.navIcon3.setImageResource(net.gobes.billing.R.drawable.ic_nav_bill)
                binding.navText3.text = "Tagihan"
                binding.navIcon4.setImageResource(net.gobes.billing.R.drawable.ic_nav_history)
                binding.navText4.text = "Riwayat"
                binding.navIcon5.setImageResource(net.gobes.billing.R.drawable.ic_nav_menu)
                binding.navText5.text = "Semua Menu"

                binding.navItem1.setOnClickListener { if (guardCashierAttendance()) showNativeFragment(0, AdminHomeFragment()) }
                binding.navItem2.setOnClickListener { if (guardCashierAttendance()) showNativeFragment(1, AdminCustomersFragment()) }
                binding.navItem3.setOnClickListener { if (guardCashierAttendance()) showNativeFragment(2, AdminBillingFragment()) }
                binding.navItem4.setOnClickListener { if (guardCashierAttendance()) showNativeFragment(3, AdminPaidHistoryFragment()) }
                binding.navItem5.setOnClickListener { if (guardCashierAttendance()) showNativeFragment(4, AdminAllMenusFragment()) }

                if (!restoring) {
                    if (session.getPortalType() == SessionManager.PORTAL_CASHIER) {
                        cashierCheckedIn = false
                        cashierVerifiedDate = ""
                        showNativeFragment(4, net.gobes.billing.ui.admin.CashierAttendanceFragment())
                        checkCashierAttendance(navigateHomeIfCheckedIn = true)
                    } else showNativeFragment(0, AdminHomeFragment())
                }
            }
            SessionManager.PORTAL_TECH -> {
                binding.navIcon1.setImageResource(net.gobes.billing.R.drawable.ic_nav_dashboard)
                binding.navText1.text = "SPK Tugas"
                binding.navIcon2.setImageResource(net.gobes.billing.R.drawable.ic_nav_add)
                binding.navText2.text = "Pemantauan"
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

                var forcedAttendance = false
                if (!restoring) {
                    // Mulai terkunci di Absensi; terbuka otomatis bila sudah check-in hari ini.
                    techGateGeneration++
                    techCheckedIn = false
                    showNativeFragment(4, TechAttendanceFragment())
                } else if (!(techCheckedIn && techVerifiedDate == todayWib())) {
                    // Recreate/rotasi/ganti tema: layar tugas pulihan
                    // tidak boleh terbuka sebelum absen hari ini
                    // terverifikasi ulang ke server.
                    forcedAttendance = true
                    showNativeFragment(4, TechAttendanceFragment())
                }
                checkTechAttendance(navigateHomeIfCheckedIn = !restoring || forcedAttendance)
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

                if (!restoring) showNativeFragment(0, CollectorHomeFragment())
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

                if (!restoring) showNativeFragment(0, HomeFragment())
            }
        }
    }

    /** Sorot tab hasil pulihan recreate. */
    private fun highlightRestoredTab() {
        if (currentTabIdx == 99) highlightTab(-1)
        else if (currentTabIdx in 0..4) highlightTab(currentTabIdx)
    }

    /** Kasir wajib absen masuk (wajah+GPS) sebelum menu pembayaran. */
    private fun guardCashierAttendance(): Boolean {
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() != SessionManager.PORTAL_CASHIER) return true
        if (cashierCheckedIn && cashierVerifiedDate == todayWib()) return true
        cashierCheckedIn = false; cashierVerifiedDate = ""
        Toast.makeText(this,
            "🔒 Absen masuk wajib dulu (selfie wajah + GPS aktif) sebelum membuka menu kasir.",
            Toast.LENGTH_LONG).show()
        showNativeFragment(4, net.gobes.billing.ui.admin.CashierAttendanceFragment())
        checkCashierAttendance(navigateHomeIfCheckedIn = true)
        return false
    }

    /** Cindy/mic: gerbang absen teknisi DAN kasir sama-sama
     *  dihormati (audit APK 2026-12-27: dulu hanya teknisi,
     *  kasir belum absen bisa membuka Cindy lewat mic). */
    private fun guardAttendanceForVoice(): Boolean =
        guardTechAttendance() && guardCashierAttendance()

    fun onCashierAttendanceChanged(checkedIn: Boolean) {
        // Absen lokal lebih baru dari cek gerbang mana pun yang
        // sedang terbang; hasil cek lama dibuang (generasi).
        cashierGateGeneration++
        cashierCheckedIn = checkedIn
        cashierVerifiedDate = if (checkedIn) todayWib() else ""
        if (checkedIn) {
            Toast.makeText(this, "✅ Absen masuk tercatat. Menu kasir terbuka.", Toast.LENGTH_SHORT).show()
            if (!replayPendingDeepLink())
                showNativeFragment(0, AdminHomeFragment())
        } else {
            Toast.makeText(this, "🏁 Absen pulang tercatat. Menu kasir terkunci.", Toast.LENGTH_SHORT).show()
            showNativeFragment(4, net.gobes.billing.ui.admin.CashierAttendanceFragment())
        }
    }

    private fun checkCashierAttendance(navigateHomeIfCheckedIn: Boolean) {
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() != SessionManager.PORTAL_CASHIER) return
        val myGateGen = ++cashierGateGeneration
        val base = session.getServerBaseUrl().removeSuffix("/")
        val token = session.getAuthToken()
        val scopeSnapshot = session.accountScopeKey()
        lifecycleScope.launch(Dispatchers.IO) {
            var checkedIn = false
            var verified = false
            try {
                val client = OkHttpClient.Builder()
                    .connectTimeout(10, TimeUnit.SECONDS)
                    .readTimeout(10, TimeUnit.SECONDS).build()
                val req = Request.Builder()
                    .url("$base/api/customer/app/cashier/attendance/today")
                    .addHeader("Authorization", "Bearer $token").build()
                client.newCall(req).execute().use { resp ->
                    val body = resp.body?.string()
                    if (resp.isSuccessful && !body.isNullOrBlank()) {
                        val today = JSONObject(body).optJSONObject("data")
                            ?.optJSONObject("today")
                        verified = today != null ||
                            JSONObject(body).optJSONObject("data") != null
                        checkedIn = today != null &&
                            net.gobes.billing.util.JsonRows.clean(today, "status") == "checked_in"
                    }
                }
            } catch (_: Exception) { /* gagal verifikasi = tetap terkunci */ }
            withContext(Dispatchers.Main) {
                if (myGateGen != cashierGateGeneration) return@withContext
                if (isFinishing || isDestroyed) return@withContext
                if (CustomerApplication.sessionManager.accountScopeKey() !=
                    scopeSnapshot) return@withContext
                if (!verified && cashierCheckedIn &&
                    cashierVerifiedDate == todayWib()) {
                    // Sudah terverifikasi absen hari ini, hanya gagal
                    // jaringan sesaat (mis. recreate): layar tidak
                    // diganti, gerbang tetap terbuka hari ini.
                    return@withContext
                }
                cashierCheckedIn = verified && checkedIn
                cashierVerifiedDate = if (cashierCheckedIn) todayWib() else ""
                if (cashierCheckedIn) {
                    if (replayPendingDeepLink()) {
                        // route notifikasi diputar ulang sesudah absen terbukti
                    } else if (navigateHomeIfCheckedIn) {
                        showNativeFragment(0, AdminHomeFragment())
                    }
                    // navigateHome=false (recreate): layar pulihan
                    // dibiarkan, tidak berpindah sendiri.
                } else {
                    val current = supportFragmentManager
                        .findFragmentById(binding.fragmentContainer.id)
                    if (current !is net.gobes.billing.ui.admin.CashierAttendanceFragment) {
                        showNativeFragment(4,
                            net.gobes.billing.ui.admin.CashierAttendanceFragment())
                    }
                }
            }
        }
    }

    /** Gerbang terbuka hanya absen masuk HARI INI terverifikasi. */
    fun techGateOpen(): Boolean =
        techCheckedIn && techVerifiedDate == todayWib()

    /** Dipakai fragment kerja teknisi yang dibuka transaksi langsung. */
    fun guardTechAttendancePublic(): Boolean = guardTechAttendance()

    /** True bila boleh membuka tugas. Admin/portal lain tidak terkunci. */
    private fun guardTechAttendance(): Boolean {
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() != SessionManager.PORTAL_TECH) return true
        if (techCheckedIn && techVerifiedDate == todayWib()) return true
        techCheckedIn = false; techVerifiedDate = ""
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
        // CriticalAlertActivity ("Buka Aplikasi") mengirim
        // open_route + critical_type, bukan deep_link_route
        // (audit 14): terjemahkan ke route yang sama agar tombol
        // itu benar-benar membuka tujuan terkait (keamanan/
        // backup/WA/monitoring), tetap lewat gerbang peran +
        // absen teknisi di bawah. critical_type tanpa open_route
        // (intent lama) dipetakan dengan aturan yang sama persis
        // CriticalAlertActivity.
        val criticalType = intent?.getStringExtra("critical_type")
            ?.trim()?.lowercase().orEmpty()
        val openRoute = intent?.getStringExtra("open_route")
            ?.trim()?.lowercase().orEmpty()
            .ifBlank {
                when {
                    criticalType.isBlank() -> ""
                    criticalType.contains("security") ||
                        criticalType.contains("brute") ||
                        criticalType.contains("login") -> "security"
                    criticalType.contains("backup") -> "backup"
                    criticalType.contains("wa_") ||
                        criticalType.contains("whatsapp") -> "whatsapp"
                    criticalType.contains("monitoring") ||
                        criticalType.contains("offline") ||
                        criticalType.contains("outage") ||
                        criticalType.contains("pon") ||
                        criticalType.contains("ap_") ||
                        criticalType.contains("router") ||
                        criticalType.contains("test") -> "monitoring"
                    else -> "notifications"
                }
            }
        val route = intent?.getStringExtra("deep_link_route")?.trim().orEmpty()
            .ifBlank { openRoute }
        if (route.isNotBlank()) {
            if (role == SessionManager.PORTAL_TECH && !techGateOpen() &&
                route !in setOf("attendance", "profile", "settings",
                    "pengaturan", "profil")) {
                pendingDeepRoute = route
                pendingDeepTicketId = intent?.getLongExtra("deep_link_ticket_id", 0) ?: 0
                pendingDeepInvoiceId = intent?.getLongExtra("deep_link_invoice_id", 0) ?: 0
                pendingDeepCustomerId = intent?.getLongExtra("deep_link_customer_id", 0) ?: 0
                pendingDeepEmployeeId = intent?.getLongExtra("deep_link_employee_id", 0) ?: 0
                pendingDeepEmployeeType = intent?.getStringExtra("deep_link_employee_type").orEmpty()
                showNativeFragment(4, TechAttendanceFragment())
                checkTechAttendance(navigateHomeIfCheckedIn = false)
                return
            }
            // Audit APK 2026-12-27: ketuk notifikasi kasir sama
            // terkuncinya dengan tab — dulu route notifikasi
            // membuka menu kasir tanpa absen. Route absensi
            // sendiri tetap boleh; tujuan lain disimpan dan
            // diputar ulang sesudah absen terbukti.
            if (role == SessionManager.PORTAL_CASHIER &&
                !(cashierCheckedIn && cashierVerifiedDate == todayWib()) &&
                route != "attendance") {
                pendingDeepRoute = route
                pendingDeepTicketId = intent?.getLongExtra("deep_link_ticket_id", 0) ?: 0
                pendingDeepInvoiceId = intent?.getLongExtra("deep_link_invoice_id", 0) ?: 0
                pendingDeepCustomerId = intent?.getLongExtra("deep_link_customer_id", 0) ?: 0
                pendingDeepEmployeeId = intent?.getLongExtra("deep_link_employee_id", 0) ?: 0
                pendingDeepEmployeeType = intent?.getStringExtra("deep_link_employee_type").orEmpty()
                showNativeFragment(4, net.gobes.billing.ui.admin.CashierAttendanceFragment())
                checkCashierAttendance(navigateHomeIfCheckedIn = false)
                return
            }
            // Parameter item deep-link diteruskan ke fragment tujuan
            // (tiket/tagihan/pelanggan/karyawan persis, bukan daftar).
            val deepArgs = android.os.Bundle().apply {
                val tid = intent?.getLongExtra("deep_link_ticket_id", 0) ?: 0
                val iid = intent?.getLongExtra("deep_link_invoice_id", 0) ?: 0
                val cid = intent?.getLongExtra("deep_link_customer_id", 0) ?: 0
                val eid = intent?.getLongExtra("deep_link_employee_id", 0) ?: 0
                if (tid > 0) putLong("ticket_id", tid)
                if (iid > 0) putLong("invoice_id", iid)
                if (cid > 0) putLong("customer_id", cid)
                if (eid > 0) putLong("employee_id", eid)
                intent?.getStringExtra("deep_link_employee_type")
                    ?.takeIf { it.isNotBlank() }
                    ?.let { putString("employee_type", it) }
            }
            fun <T : androidx.fragment.app.Fragment> T.withDeepArgs(): T =
                apply { arguments = deepArgs }
            // payload.deepLink.route dari server: buka halaman tujuan ketukan notifikasi.
            val isStaffAdmin = role == SessionManager.PORTAL_ADMIN || role == SessionManager.PORTAL_CASHIER
            // Kasir hanya menu aman (sama cashierAllowed): absen,
            // voucher, pelanggan, billing, profil. Tiket/seller/
            // monitoring/approval kolektor khusus Admin, ketuk
            // notifikasi kasir jatuh ke dasbor, bukan menu Admin.
            val isCashier = role == SessionManager.PORTAL_CASHIER
            // Peta route PERSIS (deepLinkFor server) per peran:
            // semua route punya tujuan nyata, tidak ada yang
            // jatuh diam-diam. Route tak dikenal = beranda peran.
            val frag: androidx.fragment.app.Fragment = when (role) {
                SessionManager.PORTAL_AGENT -> when (route) {
                    "agent_transactions" ->
                        net.gobes.billing.ui.agent.AgentHistoryFragment()
                    "agent_topup" ->
                        net.gobes.billing.ui.agent.AgentHomeFragment().apply {
                            arguments = android.os.Bundle().apply {
                                putBoolean("open_topup", true)
                            }
                        }
                    "billing", "invoice_detail" ->
                        net.gobes.billing.ui.agent.AgentBillingFragment().withDeepArgs()
                    else -> net.gobes.billing.ui.agent.AgentHomeFragment()
                }
                SessionManager.PORTAL_TECH -> when (route) {
                    "attendance" ->
                        net.gobes.billing.ui.tech.TechAttendanceFragment()
                    "monitoring", "tech_live_locations" ->
                        if (techGateOpen())
                            net.gobes.billing.ui.tech.TechMonitorFragment()
                        else net.gobes.billing.ui.tech.TechAttendanceFragment()
                    "ticket_detail", "tickets", "dashboard" ->
                        if (!techGateOpen())
                            net.gobes.billing.ui.tech.TechAttendanceFragment()
                        else if (route == "ticket_detail" &&
                            deepArgs.getLong("ticket_id", 0) > 0)
                            // Tugas tujuan langsung dibuka di
                            // Teknisi Lengkap (termasuk di luar 20
                            // teratas: diambil per tiket di sana),
                            // bukan hanya daftar beranda.
                            net.gobes.billing.ui.tech.TechOpsFragment()
                                .apply {
                                    arguments = android.os.Bundle().apply {
                                        putInt("initialTicketId",
                                            deepArgs.getLong("ticket_id", 0)
                                                .toInt())
                                    }
                                }
                        else
                            net.gobes.billing.ui.tech.TechHomeFragment().withDeepArgs()
                    "tech_stock_transfers", "inventory" ->
                        if (techGateOpen())
                            net.gobes.billing.ui.tech.TechOpsFragment()
                        else net.gobes.billing.ui.tech.TechAttendanceFragment()
                    // v187: laporan teknisi (route "technicians"
                    // dari server) mendarat di Teknisi Lengkap
                    // (laporan harian/riwayat di sana), bukan
                    // beranda. Kritis keamanan/backup/WA/notifikasi
                    // mendarat di Pemantauan (riwayat kejadian),
                    // bukan beranda. Profil/pengaturan teknisi ke
                    // TechProfileFragment, bukan profil pelanggan.
                    "technicians", "tech_report", "daily_report",
                    "laporan", "report" ->
                        if (techGateOpen())
                            net.gobes.billing.ui.tech.TechOpsFragment()
                                .apply {
                                    arguments = android.os.Bundle(deepArgs)
                                        .apply {
                                            putString("open_section",
                                                "daily")
                                        }
                                }
                        else net.gobes.billing.ui.tech.TechAttendanceFragment()
                    "security", "backup", "whatsapp", "notifications",
                    "critical", "kritis" ->
                        if (techGateOpen())
                            net.gobes.billing.ui.tech.TechMonitorFragment()
                        else net.gobes.billing.ui.tech.TechAttendanceFragment()
                    "profile", "settings", "pengaturan", "profil" ->
                        net.gobes.billing.ui.tech.TechProfileFragment()
                    "customers", "customer_detail" ->
                        if (techGateOpen())
                            net.gobes.billing.ui.tech.TechOpsFragment()
                                .withDeepArgs()
                        else net.gobes.billing.ui.tech.TechAttendanceFragment()
                    else ->
                        if (techGateOpen())
                            net.gobes.billing.ui.tech.TechHomeFragment()
                        else net.gobes.billing.ui.tech.TechAttendanceFragment()
                }
                SessionManager.PORTAL_COLLECTOR -> when (route) {
                    "attendance" ->
                        net.gobes.billing.ui.collector.CollectorAttendanceFragment()
                    "collector_payments", "billing", "invoice_detail" ->
                        net.gobes.billing.ui.collector.CollectorHistoryFragment().withDeepArgs()
                    else -> net.gobes.billing.ui.collector.CollectorHomeFragment()
                }
                SessionManager.PORTAL_ADMIN, SessionManager.PORTAL_CASHIER -> {
                    // Kasir hanya menu aman; route khusus admin
                    // jatuh ke dasbor, bukan menu Admin.
                    val cashierAllowed = route in setOf(
                        "attendance", "billing", "invoice_detail",
                        "customers", "customer_detail", "dashboard")
                    if (isCashier && !cashierAllowed) AdminHomeFragment()
                    else when (route) {
                        // Kasir: absensi dirinya. Admin: daftar
                        // karyawan sesuai employeeType notifikasi,
                        // BUKAN absensi kasir sendiri.
                        "attendance" ->
                            if (isCashier)
                                net.gobes.billing.ui.admin.CashierAttendanceFragment()
                            else when (deepArgs.getString("employee_type")) {
                                "cashier" -> net.gobes.billing.ui.admin.AdminCashiersFragment().withDeepArgs()
                                "collector" -> net.gobes.billing.ui.admin.AdminCollectorsFragment().withDeepArgs()
                                else -> net.gobes.billing.ui.admin.AdminTechniciansFragment().withDeepArgs()
                            }
                        "attendance_admin" ->
                            when (deepArgs.getString("employee_type")) {
                                "cashier" -> net.gobes.billing.ui.admin.AdminCashiersFragment().withDeepArgs()
                                "collector" -> net.gobes.billing.ui.admin.AdminCollectorsFragment().withDeepArgs()
                                else -> net.gobes.billing.ui.admin.AdminTechniciansFragment().withDeepArgs()
                            }
                        "ticket_detail", "tickets" ->
                            net.gobes.billing.ui.admin.AdminTicketsFragment().withDeepArgs()
                        "monitoring" ->
                            net.gobes.billing.ui.admin.AdminMonitoringFragment()
                        "collector_payments" ->
                            net.gobes.billing.ui.admin.AdminCollectorPaymentsFragment()
                        "invoice_detail", "billing" ->
                            net.gobes.billing.ui.admin.AdminBillingFragment().withDeepArgs()
                        "agent_reports" ->
                            net.gobes.billing.ui.admin.AdminVoucherOmzetFragment()
                        "agents", "agent_transactions", "agent_topup",
                        "agent_dashboard" ->
                            net.gobes.billing.ui.admin.AdminAgentsFragment()
                        "inventory" ->
                            net.gobes.billing.ui.admin.AdminInventoryFragment()
                        "customer_detail", "customers" ->
                            net.gobes.billing.ui.admin.AdminCustomersFragment().withDeepArgs()
                        "technicians", "tech_live_locations" ->
                            net.gobes.billing.ui.admin.AdminTechniciansFragment()
                        "ewallet_logs" ->
                            net.gobes.billing.ui.admin.AdminWebhookGatewayFragment()
                        "security" ->
                            net.gobes.billing.ui.admin.AdminAuditLogFragment()
                        "backup" ->
                            net.gobes.billing.ui.admin.AdminBackupFragment()
                        "whatsapp" ->
                            net.gobes.billing.ui.admin.AdminWhatsAppFragment()
                        "collector_home" ->
                            net.gobes.billing.ui.admin.AdminCollectorsFragment()
                        // Kritis tanpa tujuan khusus: dasbor admin
                        // (riwayat/badge notifikasi di sana).
                        "notifications" -> AdminHomeFragment()
                        else -> AdminHomeFragment()
                    }
                }
                else -> net.gobes.billing.ui.profile.ProfileFragment()
            }
            showNativeFragment(99, frag); return
        }
        if (intent?.getBooleanExtra("open_admin_dashboard", false) == true) {
            // Intent dashboard admin hanya untuk Admin/Kasir; role lain
            // (pelanggan/seller/kolektor/teknisi) tidak boleh diarahkan.
            if (role == SessionManager.PORTAL_ADMIN) {
                showNativeFragment(0, AdminHomeFragment())
            } else if (role == SessionManager.PORTAL_CASHIER &&
                guardCashierAttendance()) {
                showNativeFragment(0, AdminHomeFragment())
            }
            return
        }
        if (intent == null || !intent.getBooleanExtra("open_monitoring", false)) return
        if (role != SessionManager.PORTAL_TECH && role != SessionManager.PORTAL_ADMIN) return
        pendingOpenMonitoring = true
        pendingMonitorCustomerId = intent.getLongExtra("open_customer_id", 0L).takeIf { it > 0 } ?: intent.getIntExtra("open_customer_id", 0).toLong()
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() == SessionManager.PORTAL_TECH && !techGateOpen()) {
            checkTechAttendance(navigateHomeIfCheckedIn = false)
            return
        }
        openMonitoring()
    }

    private fun replayPendingDeepLink(): Boolean {
        if (pendingDeepRoute.isBlank()) return false
        val replay = Intent().apply {
            putExtra("deep_link_route", pendingDeepRoute)
            putExtra("deep_link_ticket_id", pendingDeepTicketId)
            putExtra("deep_link_invoice_id", pendingDeepInvoiceId)
            putExtra("deep_link_customer_id", pendingDeepCustomerId)
            putExtra("deep_link_employee_id", pendingDeepEmployeeId)
            putExtra("deep_link_employee_type", pendingDeepEmployeeType)
        }
        pendingDeepRoute = ""; pendingDeepTicketId = 0; pendingDeepInvoiceId = 0
        pendingDeepCustomerId = 0; pendingDeepEmployeeId = 0
        pendingDeepEmployeeType = ""
        handleMonitorIntent(replay)
        return true
    }

    private fun openMonitoring() {
        pendingOpenMonitoring = false
        val customerId = pendingMonitorCustomerId
        pendingMonitorCustomerId = 0
        val role = CustomerApplication.sessionManager.getPortalType()
        showNativeFragment(
            if (role == SessionManager.PORTAL_TECH) 1 else 99,
            TechMonitorFragment.newInstance(customerId))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleMonitorIntent(intent)
    }

    /** Dipanggil TechAttendanceFragment sesudah check-in/check-out berhasil. */
    fun onTechAttendanceChanged(checkedIn: Boolean) {
        // Absen lokal terbukti lebih baru dari cek gerbang mana
        // pun yang sedang terbang (audit 19 #4).
        techGateGeneration++
        techCheckedIn = checkedIn
        techVerifiedDate = if (checkedIn) todayWib() else ""
        if (checkedIn) {
            Toast.makeText(this, "✅ Absen masuk tercatat. Tugas terbuka.", Toast.LENGTH_SHORT).show()
            if (!replayPendingDeepLink()) {
                if (pendingOpenMonitoring) openMonitoring()
                else showNativeFragment(0, TechHomeFragment())
            }
        } else {
            Toast.makeText(this, "🏁 Absen pulang tercatat. Tugas terkunci.", Toast.LENGTH_SHORT).show()
            showNativeFragment(4, TechAttendanceFragment())
        }
    }

    private fun checkTechAttendance(navigateHomeIfCheckedIn: Boolean) {
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() != SessionManager.PORTAL_TECH) return
        // Audit 19 #4: cek baru MENGGANTIKAN cek lama (generasi
        // naik), bukan dibuang diam-diam oleh boolean sibuk —
        // maksud navigasi pemanggil terakhir yang menang dan
        // hasil cek lama tidak menimpa keadaan lebih baru.
        val myGateGen = ++techGateGeneration
        techGateCheckingGen = myGateGen
        val base = session.getServerBaseUrl().removeSuffix("/")
        val token = session.getAuthToken()
        val scopeSnapshot = session.accountScopeKey()
        lifecycleScope.launch(Dispatchers.IO) {
            var checkedIn = false
            var verified = false
            try {
                val client = OkHttpClient.Builder()
                    .connectTimeout(10, TimeUnit.SECONDS)
                    .readTimeout(10, TimeUnit.SECONDS)
                    // Status absen preset LAN gagal jaringan -> www.
                    .addInterceptor(
                        net.gobes.billing.data.pref.WwwFallback
                            .interceptor { req ->
                                req.method == "GET" &&
                                    req.url.encodedPath
                                        .endsWith("/tech/attendance/today")
                            })
                    .build()
                val req = Request.Builder()
                    .url("$base/api/customer/app/tech/attendance/today")
                    .addHeader("Authorization", "Bearer $token")
                    .build()
                client.newCall(req).execute().use { resp ->
                    val body = resp.body?.byteStream()?.use { input ->
                        val out = java.io.ByteArrayOutputStream()
                        val buf = ByteArray(8192); var total = 0
                        while (true) {
                            val n = input.read(buf); if (n < 0) break
                            total += n; if (total > 262_144) return@use null
                            out.write(buf, 0, n)
                        }
                        out.toString("UTF-8")
                    }
                    if (resp.isSuccessful && !body.isNullOrBlank()) {
                        val data = JSONObject(body).optJSONObject("data")
                        if (data != null) {
                            verified = true
                            // v188 akar skip absen: sesi kemarin
                            // belum pulang status barisnya masih
                            // checked_in tetapi checkedIn=false,
                            // tasksLocked=true, zombieSession=true.
                            // OR lama membuka SPK tanpa absen hari
                            // ini. Satu kebenaran: checkedIn ketat
                            // DAN tidak terkunci DAN bukan zombie.
                            val checkedInField = net.gobes.billing.util.JsonRows
                                .strictBoolean(data, "checkedIn")
                            val tasksLocked = net.gobes.billing.util.JsonRows
                                .strictBoolean(data, "tasksLocked") == true
                            val zombie = net.gobes.billing.util.JsonRows
                                .strictBoolean(data, "zombieSession") == true ||
                                net.gobes.billing.util.JsonRows.clean(
                                    data, "attendanceStatus") == "zombie"
                            checkedIn = if (checkedInField != null)
                                checkedInField && !tasksLocked && !zombie
                            else !tasksLocked && !zombie &&
                                net.gobes.billing.util.JsonRows.clean(
                                    data, "status") == "checked_in"
                        }
                    }
                }
            } catch (_: Exception) {
                // Gagal verifikasi = tetap terkunci (fail closed), absensi bisa ditarik refresh.
            }
            withContext(Dispatchers.Main) {
                if (techGateCheckingGen == myGateGen) techGateCheckingGen = 0
                // Hasil generasi lama dibuang utuh (audit 19 #4).
                if (myGateGen != techGateGeneration) return@withContext
                if (isFinishing || isDestroyed) return@withContext
                if (CustomerApplication.sessionManager.accountScopeKey() !=
                    scopeSnapshot) return@withContext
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
                if (techCheckedIn && replayPendingDeepLink()) {
                    // route tujuan diputar ulang sesudah absen terbukti
                } else if (techCheckedIn && pendingOpenMonitoring) {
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
            is TechHomeFragment -> 0
            is TechMonitorFragment -> 1
            is TechMikrotikFragment -> 2
            is TechTr069Fragment -> 3
            is TechAttendanceFragment -> 4
            is net.gobes.billing.ui.tech.TechProfileFragment -> 4
            is net.gobes.billing.ui.tech.TechOpsFragment -> 0
            is HomeFragment -> 0
            is InvoicesFragment -> 1
            is TicketsFragment -> 2
            is ProfileFragment -> 4
            else -> null
        }
    }

    private fun showNativeFragment(idx: Int, fragment: Fragment) {
        // Satu pintu gerbang teknisi (Imam 2026-12-27: menu
        // teknisi terbuka padahal belum check-in foto): semua
        // jalan menuju layar kerja teknisi — tab, Back Cindy,
        // notifikasi, restore — melewati cek absen yang sama.
        // Absensi + Pengaturan (tema/tulisan/update) tetap boleh.
        // v188 default-deny: portal teknisi hanya Absensi,
        // Profil Teknisi, dan Pengaturan Aplikasi yang bebas;
        // SEMUA layar lain (SPK, Teknisi Lengkap, Pemantauan,
        // MikroTik, TR-069, Peta, Cindy) wajib absen hari ini.
        if (CustomerApplication.sessionManager.getPortalType() ==
                SessionManager.PORTAL_TECH &&
            fragment !is TechAttendanceFragment &&
            fragment !is net.gobes.billing.ui.tech.TechProfileFragment &&
            fragment !is ProfileFragment &&
            !guardTechAttendance()) return
        // Ketuk tab yang sama: jangan buat ulang fragment (state/scroll
        // hilang). AgentHome tab Saldo (open_topup) tetap dibuka.
        val key = fragment.javaClass.name + ":" +
            (fragment.arguments?.getBoolean("open_topup", false) == true)
        val current = supportFragmentManager.findFragmentById(binding.fragmentContainer.id)
        if (idx == currentTabIdx && key == currentTabKey && current != null &&
            supportFragmentManager.backStackEntryCount == 0) {
            highlightTab(idx)
            // Tab Saldo seller diketuk ulang: buka lagi isi saldo
            // (dialog yang sudah ditutup tidak macet tertutup).
            if (fragment.arguments?.getBoolean("open_topup", false) == true &&
                current is AgentHomeFragment) {
                current.openTopupDialog()
            }
            return
        }
        binding.fragmentContainer.visibility = View.VISIBLE
        binding.swipeRefresh.visibility = View.GONE
        if (idx == 99) {
            // Simpan prev tab SEBELUM flag berubah (#38).
            if (currentTabIdx in 0..4) {
                prevTabIdx = currentTabIdx; prevTabKey = currentTabKey
                prevTabWasNative = currentTabIsNative
            }
            currentTabIsNative = true
            currentTabIdx = 99; currentTabKey = key
            // Audit38 R1: overlay bukan tab mana pun; sorotan
            // tab sebelumnya dibersihkan, Back memulihkannya.
            highlightTab(-1)
            // (flag native overlay sudah diset di atas)
            supportFragmentManager.beginTransaction()
                .replace(binding.fragmentContainer.id, fragment)
                .addToBackStack("overlay")
                .commit()
            return
        }
        currentTabIsNative = true
        // Ganti tab / check-out / ganti role: tumpukan layar lama
        // dibersihkan agar Back tidak kembali ke layar role sebelumnya.
        try {
            supportFragmentManager.popBackStackImmediate(
                null, androidx.fragment.app.FragmentManager.POP_BACK_STACK_INCLUSIVE)
        } catch (_: Exception) {}
        currentTabIdx = idx; currentTabKey = key
        highlightTab(idx)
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
        val items = listOf(binding.navItem1, binding.navItem2, binding.navItem3,
            binding.navItem4, binding.navItem5)
        for (i in texts.indices) {
            val isSelected = i == selectedIdx
            val pal = net.gobes.billing.util.ThemeManager.palette(this)
            val color = if (isSelected)
                (if (pal.isLight) Color.parseColor("#0369A1") else pal.primary)
                else pal.muted
            texts[i].setTextColor(color)
            texts[i].setTypeface(null, if (isSelected) android.graphics.Typeface.BOLD else android.graphics.Typeface.NORMAL)
            icons[i].setColorFilter(color)
            /* Audit36-11: status terpilih bukan hanya warna/tebal —
               TalkBack membaca "<label>, terpilih". */
            items[i].isSelected = isSelected
            val label = texts[i].text?.toString().orEmpty()
            items[i].contentDescription =
                if (isSelected) "$label, terpilih" else label
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                items[i].stateDescription = if (isSelected) "terpilih" else null
            }
            texts[i].importantForAccessibility =
                android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO
            icons[i].importantForAccessibility =
                android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
    }

    private fun serverBase(): String =
        CustomerApplication.sessionManager.getServerBaseUrl()

    /** Buka tautan di browser/aplikasi luar; tidak pernah di WebView. */
    private fun openExternalUri(uri: Uri): Boolean {
        return try {
            val scheme = uri.scheme?.lowercase().orEmpty()
            val intent = if (scheme == "intent") {
                // intent:// dari halaman tidak boleh membawa component/
                // extras/flags sembarang ke aplikasi lain: hanya data
                // skema yang diizinkan + package tujuan + fallback http(s).
                val parsed = Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
                val data = parsed.data
                val dataScheme = data?.scheme?.lowercase().orEmpty()
                when {
                    data != null && (dataScheme == "http" || dataScheme == "https" ||
                        dataScheme in WebViewPolicy.externalSchemes - "intent") ->
                        Intent(Intent.ACTION_VIEW, data).apply {
                            if (!parsed.`package`.isNullOrBlank()) setPackage(parsed.`package`)
                        }
                    else -> {
                        val fb = parsed.getStringExtra("browser_fallback_url")
                            ?.let { Uri.parse(it) }
                        if (fb != null && (fb.scheme.equals("http", true) ||
                                fb.scheme.equals("https", true)) &&
                            fb.userInfo == null) {
                            Intent(Intent.ACTION_VIEW, fb)
                        } else return false
                    }
                }
            } else {
                Intent(Intent.ACTION_VIEW, uri).apply {
                    if (scheme == "http" || scheme == "https") {
                        addCategory(Intent.CATEGORY_BROWSABLE)
                    }
                }
            }
            startActivity(intent)
            true
        } catch (_: Exception) { false }
    }

    private fun openExternalOnce(uri: Uri) {
        // Redirect server bisa ter-intercept lebih dari sekali untuk
        // URL yang sama; browser luar cukup dibuka sekali.
        val now = System.currentTimeMillis()
        val key = uri.toString()
        if (key == lastExternalOpenUrl && now - lastExternalOpenAt < 1_500L) return
        lastExternalOpenUrl = key
        lastExternalOpenAt = now
        runOnUiThread {
            if (!openExternalUri(uri)) {
                Toast.makeText(this,
                    "Tautan luar tidak bisa dibuka di HP ini.",
                    Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun blockedWebResponse(): WebResourceResponse {
        val html = "<!doctype html><html><head><meta charset=\"utf-8\">" +
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
            "</head><body style=\"font-family:sans-serif;padding:24px\">" +
            "<h3>Tautan dibuka di luar aplikasi</h3>" +
            "<p>Halaman luar tidak dimuat di dalam GobesNet. " +
            "Tekan Kembali untuk melanjutkan.</p></body></html>"
        return WebResourceResponse(
            "text/html", "utf-8", 403, "Forbidden",
            mapOf("Cache-Control" to "no-store"),
            html.byteInputStream(Charsets.UTF_8))
    }

    // Audit 18 #9: callback WebView lama (sesudah recreate/
    // destroy) tidak boleh menyentuh UI/kepercayaan unduhan/
    // membuka tautan luar. Semua callback cek generasi+view.
    private fun isCurrentWebView(view: WebView?, gen: Int): Boolean =
        gen == webViewGeneration && view != null && view === activeWebView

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
    private fun setupWebView(webView: WebView = binding.webView) {
        val myGeneration = ++webViewGeneration
        activeWebView = webView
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
        settings.setSupportMultipleWindows(false)
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.setGeolocationEnabled(true)
        settings.mediaPlaybackRequiresUserGesture = true
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            settings.safeBrowsingEnabled = true
        }
        // Tema + tulisan Besar APK berlaku juga di halaman web.
        net.gobes.billing.util.ThemeManager.applyToWebView(webView)
        if (!(settings.userAgentString ?: "").contains("GobesNetSuperApp/2.0")) {
            settings.userAgentString = (settings.userAgentString ?: "") +
                " GobesNetSuperApp/2.0 (Android Native App)"
        }

        // Bridge Bluetooth TIDAK disuntik ke WebView (audit putaran 11):
        // addJavascriptInterface Android lama masuk ke semua frame
        // termasuk iframe eksternal dan tidak tahu origin pemanggil,
        // sedangkan androidx.webkit (addWebMessageListener ber-origin)
        // tidak tersedia di cache lokal. Tidak ada halaman server yang
        // memanggil AndroidPrinter; cetak Bluetooth jalan native.
        // Cabut defensif bila WebView lama pernah memasangnya.
        try { webView.removeJavascriptInterface("AndroidPrinter") } catch (_: Exception) {}

        // Enable Cookies (pihak ketiga mati: iframe eksternal tidak
        // menerima/menanam cookie sesi).
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, false)

        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                if (!isCurrentWebView(view, myGeneration)) return
                // Hanya halaman origin server yang dipercaya untuk
                // unduhan/pemilih berkas; halaman luar (bila lolos)
                // mengosongkan kepercayaan itu.
                currentWebUrl =
                    if (WebViewPolicy.isSameOrigin(url, serverBase())) url ?: "" else ""
                binding.progressBar.visibility = View.VISIBLE
                binding.layoutError.visibility = View.GONE
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (!isCurrentWebView(view, myGeneration)) return
                if (WebViewPolicy.isSameOrigin(url, serverBase())) {
                    currentWebUrl = url ?: currentWebUrl
                    if (!url.isNullOrBlank()) lastLoadedUrl = url
                    view?.let {
                        net.gobes.billing.util.ThemeManager.applyToWebView(it)
                    }
                } else if (!url.isNullOrBlank() && url != "about:blank") {
                    currentWebUrl = ""
                }
                binding.progressBar.visibility = View.GONE
                binding.swipeRefresh.isRefreshing = false
            }

            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                handler?.cancel()
                if (!isCurrentWebView(view, myGeneration)) return
                binding.progressBar.visibility = View.GONE
                binding.swipeRefresh.isRefreshing = false
                showErrorView("Koneksi SSL tidak valid atau tidak aman. Halaman TIDAK dibuka. Periksa sertifikat/alamat server, lalu coba lagi.")
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                super.onReceivedError(view, request, error)
                if (!isCurrentWebView(view, myGeneration)) return
                if (request?.isForMainFrame == true) {
                    binding.progressBar.visibility = View.GONE
                    binding.swipeRefresh.isRefreshing = false
                    val sebab = when (error?.errorCode) {
                        WebViewClient.ERROR_HOST_LOOKUP ->
                            "alamat server tidak ditemukan"
                        WebViewClient.ERROR_CONNECT, WebViewClient.ERROR_TIMEOUT ->
                            "server tidak menjawab"
                        WebViewClient.ERROR_FAILED_SSL_HANDSHAKE ->
                            "koneksi aman (SSL) ke server gagal"
                        WebViewClient.ERROR_FILE_NOT_FOUND ->
                            "halaman tidak ditemukan di server"
                        else -> "koneksi ke server terputus"
                    }
                    showErrorView("Halaman gagal dimuat: $sebab. " +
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
                    // HTTP ber-body tampil apa adanya (#35); overlay
                    // hanya error jaringan/SSL.
                    binding.progressBar.visibility = View.GONE
                    binding.swipeRefresh.isRefreshing = false
                    val code = errorResponse?.statusCode ?: 0
                    Toast.makeText(this@MainActivity,
                        "Server menjawab kode $code; halaman ditampilkan apa adanya.",
                        Toast.LENGTH_LONG).show()
                }
            }

            override fun onRenderProcessGone(
                view: WebView?, detail: RenderProcessGoneDetail?
            ): Boolean {
                if (!isCurrentWebView(view, myGeneration)) return true
                // Renderer mati: buat WebView BARU, jangan tinggalkan
                // layar kosong/crash aplikasi.
                runOnUiThread {
                    if (isCurrentWebView(view, myGeneration)) recreateWebView()
                }
                return true
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                if (!isCurrentWebView(view, myGeneration)) return
                // SPA/pushState: URL frame utama tetap mutakhir untuk
                // cek origin unduhan/pemilih berkas.
                if (!url.isNullOrBlank()) {
                    currentWebUrl =
                        if (WebViewPolicy.isSameOrigin(url, serverBase())) url else ""
                    if (currentWebUrl.isNotEmpty()) lastLoadedUrl = url
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                if (!isCurrentWebView(view, myGeneration)) return true
                val uri = request?.url ?: return true
                if (request.isForMainFrame) {
                    lastMainFrameMethod = request.method.uppercase()
                }
                if (!request.method.equals("GET", true) &&
                    !WebViewPolicy.isSameOrigin(uri.toString(), serverBase())) {
                    Toast.makeText(this@MainActivity,
                        "Pembayaran/kiriman ke luar tidak bisa diteruskan " +
                            "tanpa kehilangan data. Selesaikan di halaman " +
                            "server atau hubungi admin.",
                        Toast.LENGTH_LONG).show()
                    return true
                }
                val action = WebViewPolicy.classify(
                    uri.toString(), serverBase(),
                    request.isForMainFrame, request.hasGesture())
                return when (action) {
                    WebViewPolicy.Action.ALLOW -> false
                    WebViewPolicy.Action.OPEN_EXTERNAL -> {
                        if (!openExternalUri(uri)) {
                            Toast.makeText(this@MainActivity,
                                "Aplikasi pendukung tidak ditemukan",
                                Toast.LENGTH_SHORT).show()
                        }
                        true
                    }
                    WebViewPolicy.Action.BLOCK -> {
                        if (request.isForMainFrame) {
                            Toast.makeText(this@MainActivity,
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
                if (!isCurrentWebView(view, myGeneration)) return blockedWebResponse()
                val uri = request?.url ?: return null
                // Audit 19 #8: catat metode frame utama di
                // intercept. shouldOverrideUrlLoading TIDAK
                // dipanggil Android untuk POST, jadi dulu kiriman
                // form POST tercatat GET dan pull-refresh
                // mengulang POST itu (dobel).
                if (request.isForMainFrame) {
                    lastMainFrameMethod = request.method.uppercase()
                }
                if (!WebViewPolicy.shouldBlockIntercept(
                        uri.toString(), serverBase(),
                        request.isForMainFrame, request.requestHeaders)) {
                    return null
                }
                // Hanya redirect http(s) gateway yang dibuka luar.
                // Skema luar tanpa gestur = halaman blokir Indonesia,
                // TIDAK dibuka otomatis (audit putaran 12).
                if (request.isForMainFrame &&
                    request.method.equals("GET", true) &&
                    WebViewPolicy.interceptAction(uri.toString(), serverBase(),
                        true, request.requestHeaders) ==
                        WebViewPolicy.Action.OPEN_EXTERNAL) {
                    openExternalOnce(uri)
                }
                return blockedWebResponse()
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (!isCurrentWebView(view, myGeneration)) return
                if (newProgress < 100) {
                    binding.progressBar.visibility = View.VISIBLE
                    binding.progressBar.progress = newProgress
                } else {
                    binding.progressBar.visibility = View.GONE
                }
            }

            override fun onCreateWindow(
                view: WebView?, isDialog: Boolean, isUserGesture: Boolean,
                resultMsg: android.os.Message?
            ): Boolean = false

            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: android.webkit.GeolocationPermissions.Callback?
            ) {
                if (!isCurrentWebView(activeWebView, myGeneration)) {
                    callback?.invoke(origin, false, false); return
                }
                val same = WebViewPolicy.isSameOrigin(origin, serverBase())
                val lanHttp = origin?.startsWith("http://") == true &&
                    !origin.contains("localhost") && !origin.contains("127.0.0.1")
                if (same && lanHttp) {
                    Toast.makeText(this@MainActivity,
                        "Lokasi web lewat HTTP LAN bisa ditolak WebView; " +
                            "GPS aplikasi tetap dipakai untuk absensi/peta.",
                        Toast.LENGTH_LONG).show()
                }
                val granted = androidx.core.content.ContextCompat
                    .checkSelfPermission(this@MainActivity,
                        android.Manifest.permission.ACCESS_FINE_LOCATION) ==
                    android.content.pm.PackageManager.PERMISSION_GRANTED
                callback?.invoke(origin, same && granted, false)
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                if (!isCurrentWebView(webView, myGeneration)) {
                    filePathCallback?.onReceiveValue(null); return true
                }
                // Berkas pilihan pengguna hanya diserahkan ke halaman
                // origin server sendiri.
                if (!WebViewPolicy.fileChooserAllowed(currentWebUrl, serverBase())) {
                    filePathCallback?.onReceiveValue(null)
                    Toast.makeText(this@MainActivity,
                        "Pemilih berkas hanya untuk halaman server GobesNet.",
                        Toast.LENGTH_LONG).show()
                    return true
                }
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback
                fileChooserOrigin = currentWebUrl
                fileChooserGeneration = myGeneration

                val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                    type = "*/*"
                }
                try {
                    filePickerLauncher.launch(intent)
                } catch (_: Exception) {
                    val cb = fileChooserCallback
                    fileChooserCallback = null; fileChooserOrigin = ""
                    try { cb?.onReceiveValue(null) } catch (_: Exception) {}
                    Toast.makeText(this@MainActivity, "Gagal membuka pemilih berkas", Toast.LENGTH_SHORT).show()
                    return true
                }
                return true
            }
        }

        webView.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            if (!isCurrentWebView(webView, myGeneration)) return@setDownloadListener
            net.gobes.billing.util.WebViewDownloads.handle(
                this, webView, url, userAgent, contentDisposition, mimetype,
                serverBase(), currentWebUrl)
        }
    }

    /** Buat ulang WebView sesudah renderer mati, muat halaman terakhir. */
    private var rendererRecreateTimes = mutableListOf<Long>()
    private fun recreateWebView() {
        val now = System.currentTimeMillis()
        rendererRecreateTimes.removeAll { now - it > 60_000L }
        if (rendererRecreateTimes.size >= 3) {
            showErrorView("Tampilan web berhenti berulang di HP ini. " +
                "Tutup lalu buka lagi aplikasi.")
            return
        }
        rendererRecreateTimes.add(now)
        try { fileChooserCallback?.onReceiveValue(null) } catch (_: Exception) {}
        fileChooserCallback = null; fileChooserOrigin = ""
        val old = activeWebView ?: binding.webView
        val parent = old.parent as? android.view.ViewGroup
        if (parent == null) {
            showErrorView("Tampilan web berhenti di HP ini. Tutup lalu buka lagi aplikasi.")
            return
        }
        val index = parent.indexOfChild(old)
        val params = old.layoutParams
        // Generasi naik + client dilepas SEBELUM destroy: callback
        // lama tidak menyentuh WebView baru (audit 18 #9).
        webViewGeneration++
        if (activeWebView === old) activeWebView = null
        destroyWebViewFully(old)
        val fresh = WebView(this).apply { layoutParams = params }
        parent.addView(fresh, index)
        setupWebView(fresh)
        if (lastMainFrameMethod != "GET" && lastMainFrameMethod != "HEAD") {
            showErrorView("Tampilan web berhenti saat mengirim data " +
                "($lastMainFrameMethod). Kiriman TIDAK diulang otomatis " +
                "agar tidak dobel. Periksa hasil di halaman server, " +
                "lalu muat ulang manual bila perlu.")
            return
        }
        Toast.makeText(this, "Tampilan web dibuat ulang, memuat lagi halaman...",
            Toast.LENGTH_SHORT).show()
        if (lastLoadedUrl.isNotBlank() &&
            WebViewPolicy.isSameOrigin(lastLoadedUrl, serverBase())) {
            fresh.loadUrl(lastLoadedUrl)
        }
    }

    private fun navigateTo(url: String) {
        // Pintu masuk programatik sama ketatnya: hanya origin server
        // yang dimuat; tautan luar dibuka di luar, skema lain diblokir.
        when (WebViewPolicy.classify(url, serverBase(), true, true)) {
            WebViewPolicy.Action.ALLOW -> {
                lastLoadedUrl = url
                lastMainFrameMethod = "GET"
                (activeWebView ?: binding.webView).loadUrl(url)
            }
            WebViewPolicy.Action.OPEN_EXTERNAL -> {
                if (!openExternalUri(Uri.parse(url))) {
                    Toast.makeText(this, "Tautan luar tidak bisa dibuka di HP ini.",
                        Toast.LENGTH_SHORT).show()
                }
            }
            WebViewPolicy.Action.BLOCK ->
                Toast.makeText(this, "Tautan ini diblokir demi keamanan.",
                    Toast.LENGTH_SHORT).show()
        }
    }

    private fun setupSwipeRefresh() {
        binding.swipeRefresh.setOnRefreshListener {
            // Audit 19 #8: pull-refresh tidak boleh mengulang
            // kiriman POST/PUT/DELETE terakhir (reload WebView
            // mengirim ulang form). Muat ulang manual lewat
            // navigasi GET bila memang perlu.
            if (lastMainFrameMethod != "GET" && lastMainFrameMethod != "HEAD") {
                binding.swipeRefresh.isRefreshing = false
                Toast.makeText(this,
                    "Halaman terakhir hasil kiriman $lastMainFrameMethod; " +
                        "tidak dimuat ulang otomatis agar tidak dobel.",
                    Toast.LENGTH_LONG).show()
                return@setOnRefreshListener
            }
            (activeWebView ?: binding.webView).reload()
        }
    }

    private fun setupErrorView() {
        binding.btnRetry.setOnClickListener {
            if (lastMainFrameMethod != "GET" && lastMainFrameMethod != "HEAD") {
                Toast.makeText(this,
                    "Kiriman terakhir bukan GET dan tidak diulang otomatis agar tidak dobel.",
                    Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            binding.layoutError.visibility = View.GONE
            if (lastLoadedUrl.isNotEmpty()) {
                (activeWebView ?: binding.webView).loadUrl(lastLoadedUrl)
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
        if (awaitingSettingsStep >= 0 && settingsPausedSeen) {
            // Kembali dari Settings: barulah asked ditandai.
            markAsked(when (awaitingSettingsStep) {
                1 -> "notif_battery_prompt"
                3 -> "bg_location_permission_prompt"
                else -> "gps_battery_prompt"
            })
            awaitingSettingsStep = -1
            settingsPausedSeen = false
            binding.root.postDelayed({ advancePermissionSequence() }, 300)
        }
        setupTopBar()
        // v187: aplikasi kembali ke depan = cek update lagi
        // (popup muncul terus sampai update, tahan maks sesi ini).
        checkUpdatePopup()
        // Periksa ulang absensi teknisi (ganti hari / check-out dari perangkat lain).
        checkTechAttendance(navigateHomeIfCheckedIn = false)
        // Layanan latar notifikasi: popup/suara hidup saat aplikasi
        // ditutup/HP restart; poller berjalan di dalamnya.
        try { net.gobes.billing.service.NotificationForegroundService.start(this) } catch (_: Exception) {}
        try { net.gobes.billing.service.TechLocationService.start(this) } catch (_: Exception) {}
        try { net.gobes.billing.widget.TechMonitorWidgetProvider.refreshAll(this) } catch (_: Exception) {}
    }

    override fun onDestroy() {
        net.gobes.billing.util.ThemeManager.uninstall(this)
        try {
            if (::binding.isInitialized) {
                val observer = binding.root.viewTreeObserver
                if (observer.isAlive) {
                    micLayoutListener?.let {
                        observer.removeOnGlobalLayoutListener(it) }
                    micScrollListener?.let {
                        observer.removeOnScrollChangedListener(it) }
                }
            }
        } catch (_: Exception) {}
        micLayoutListener = null
        micScrollListener = null
        try { fileChooserCallback?.onReceiveValue(null) } catch (_: Exception) {}
        fileChooserCallback = null
        // Audit 16 #20: WebView mati di-destroy (renderer tidak
        // bocor), poller/layanan latar TIDAK dimatikan.
        webViewGeneration++
        try {
            val active = activeWebView
            val bound = if (::binding.isInitialized) binding.webView else null
            for (web in listOfNotNull(active, bound).distinct()) {
                destroyWebViewFully(web)
            }
            activeWebView = null
        } catch (_: Exception) {}
        super.onDestroy()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (!currentTabIsNative && keyCode == KeyEvent.KEYCODE_BACK && (activeWebView ?: binding.webView).canGoBack()) {
            (activeWebView ?: binding.webView).goBack()
            return true
        }
        return super.onKeyDown(keyCode, event)
    }
}

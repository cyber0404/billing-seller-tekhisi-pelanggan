package net.gobes.billing.ui.admin

import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.graphics.Color
import android.graphics.Typeface
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.fragment.app.Fragment
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import net.gobes.billing.CustomerApplication
import net.gobes.billing.data.pref.SessionManager
import net.gobes.billing.ui.tech.TechMonitorFragment
import net.gobes.billing.databinding.FragmentAdminHomeBinding
import net.gobes.billing.util.DashboardFetchPolicy
import net.gobes.billing.util.JsonRows
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.text.NumberFormat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.TimeUnit

class AdminHomeFragment : Fragment() {
    private var _binding: FragmentAdminHomeBinding? = null
    private val binding get() = _binding!!

    // Satu klien bersama: batas 30 detik per percobaan (v163).
    // Dulu 15 detik dan semua error ditelan jadi strip tanpa sebab.
    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(DashboardFetchPolicy.TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(DashboardFetchPolicy.TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .writeTimeout(DashboardFetchPolicy.TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .callTimeout(DashboardFetchPolicy.TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
    }

    private fun getBaseUrl(): String {
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (base.endsWith("/")) base.dropLast(1) else base
    }

    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    /** Hasil muat satu endpoint dasbor: body sukses ATAU sebab jujur. */
    private data class FetchOutcome(
        val body: String?,
        val errorMessage: String?,
        val usedFallback: Boolean = false
    )

    // Pemberitahuan per sumber (dasbor ringkas + dasbor lengkap):
    // error satu endpoint tidak tertimpa sukses endpoint lain.
    private var dashNotice: Pair<String, Boolean>? = null
    private var fullNotice: Pair<String, Boolean>? = null

    // Snapshot server 30 detik (Imam 2026-12-25): label terakhir
    // diperbarui + umur data, sama sumber dengan web.
    private var snapshotGeneratedAtMs: Long? = null
    private var snapshotServerOffsetMs: Long = 0
    private var snapshotNote: String? = null
    private var snapshotNoteUntilMs: Long = 0
    // Belum pernah selesai memuat = "memuat…", bukan "belum
    // terbaca" (itu hanya sesudah muat gagal/tanpa jam data).
    private var snapshotLoadedOnce: Boolean = false

    private fun renderSnapshotLabel() {
        if (_binding == null) return
        val generatedAt = snapshotGeneratedAtMs
        val note = snapshotNote?.takeIf {
            System.currentTimeMillis() < snapshotNoteUntilMs
        }
        if (generatedAt == null) {
            binding.tvSnapshotLabel.text =
                (if (snapshotLoadedOnce)
                    "Terakhir diperbarui: belum terbaca"
                else "Terakhir diperbarui: memuat…") +
                    (note?.let { " • $it" } ?: "")
            return
        }
        val serverNow = System.currentTimeMillis() + snapshotServerOffsetMs
        val ageSec = maxOf(0L, (serverNow - generatedAt) / 1000)
        val ageText = when {
            ageSec < 60 -> "$ageSec detik lalu"
            ageSec < 3600 -> "${ageSec / 60} menit lalu"
            else -> "${ageSec / 3600} jam lalu"
        }
        val jam = SimpleDateFormat("HH.mm.ss", Locale("id", "ID")).apply {
            timeZone = TimeZone.getTimeZone("Asia/Jakarta")
        }.format(Date(generatedAt))
        binding.tvSnapshotLabel.text =
            "Terakhir diperbarui: $jam ($ageText) • otomatis tiap 30 detik" +
                (note?.let { " • $it" } ?: "")
    }

    private fun renderNotices() {
        if (_binding == null) return
        val notices = listOfNotNull(dashNotice, fullNotice)
            .distinctBy { it.first }
        if (notices.isEmpty()) {
            binding.tvDashboardNotice.visibility = View.GONE
            return
        }
        val isError = notices.any { it.second }
        binding.tvDashboardNotice.apply {
            text = notices.joinToString("\n") { it.first }
            setBackgroundColor(Color.parseColor(if (isError) "#7F1D1D" else "#164E63"))
            setTextColor(Color.parseColor(if (isError) "#FECACA" else "#A5F3FC"))
            visibility = View.VISIBLE
        }
    }

    /**
     * Muat [path] dari server (satu-satunya sumber angka).
     * Maksimal 2 percobaan: base terkonfigurasi, lalu retry sekali
     * sesuai DashboardFetchPolicy — base LAN yang gagal jaringan/
     * timeout dicoba lewat https://www.gobes.my.id (server sama),
     * 5xx/jaringan di base publik di-retry ke base sama, 401/4xx
     * tidak di-retry. Error tidak pernah ditelan: sebabnya kembali
     * sebagai errorMessage untuk ditampilkan, bukan strip bisu.
     * Berjalan di thread IO pemanggil.
     */
    private fun fetchDashboardPath(path: String, method: String = "GET"): FetchOutcome {
        val token = getToken()
        if (token.isBlank()) {
            val failure = DashboardFetchPolicy.Failure(
                DashboardFetchPolicy.Kind.SESSION, 401)
            android.util.Log.w("AdminHome", "dasbor $path: token kosong (401 lokal)")
            return FetchOutcome(null, DashboardFetchPolicy.message(failure))
        }
        val primary = getBaseUrl()
        var base = primary
        var usedFallback = false
        var lastFailure: DashboardFetchPolicy.Failure? = null
        var attempt = 0
        while (attempt < DashboardFetchPolicy.MAX_ATTEMPTS) {
            attempt++
            val failure: DashboardFetchPolicy.Failure = try {
                if (base.isBlank()) {
                    DashboardFetchPolicy.Failure(DashboardFetchPolicy.Kind.CONFIG)
                } else {
                    val reqBuilder = Request.Builder().url("$base$path")
                        .addHeader("Authorization", "Bearer $token")
                    if (method == "POST") {
                        reqBuilder.post(okhttp3.RequestBody.create(
                            null, ByteArray(0)))
                    }
                    val req = reqBuilder.build()
                    httpClient.newCall(req).execute().use { resp ->
                        val raw = if (resp.isSuccessful) resp.body?.string()
                            else resp.peekBody(8192).string()
                        when {
                            resp.isSuccessful && !raw.isNullOrBlank() -> {
                                // Validasi bentuk di sini agar jawaban
                                // rusak dinyatakan jujur, bukan strip.
                                val json = try { JSONObject(raw) } catch (e: Exception) {
                                    android.util.Log.w("AdminHome",
                                        "dasbor $path jawaban bukan JSON: ${e.javaClass.simpleName}")
                                    null
                                }
                                when {
                                    json == null -> DashboardFetchPolicy.Failure(
                                        DashboardFetchPolicy.Kind.PARSE, resp.code)
                                    !JsonRows.successTrue(json) ->
                                        DashboardFetchPolicy.Failure(
                                            when {
                                                resp.code == 401 ->
                                                    DashboardFetchPolicy.Kind.SESSION
                                                // HTTP 2xx tetapi success=false:
                                                // jawaban bertentangan, bukan
                                                // "HTTP 200" sebagai sebab.
                                                resp.code in 200..299 ->
                                                    DashboardFetchPolicy.Kind.PARSE
                                                else -> DashboardFetchPolicy.Kind.HTTP
                                            },
                                            resp.code,
                                            JsonRows.clean(json, "message")
                                                .ifBlank { JsonRows.clean(json, "error") }
                                                .ifBlank { null })
                                    json.optJSONObject("data") == null ->
                                        DashboardFetchPolicy.Failure(
                                            DashboardFetchPolicy.Kind.PARSE, resp.code)
                                    else -> return FetchOutcome(raw, null, usedFallback)
                                }
                            }
                            resp.isSuccessful -> DashboardFetchPolicy.Failure(
                                DashboardFetchPolicy.Kind.PARSE, resp.code)
                            else -> {
                                val errJson = try {
                                    if (raw.isNullOrBlank()) null else JSONObject(raw)
                                } catch (e: Exception) {
                                    android.util.Log.w("AdminHome",
                                        "dasbor $path pesan error bukan JSON: ${e.javaClass.simpleName}")
                                    null
                                }
                                DashboardFetchPolicy.Failure(
                                    if (resp.code == 401)
                                        DashboardFetchPolicy.Kind.SESSION
                                    else DashboardFetchPolicy.Kind.HTTP,
                                    resp.code,
                                    errJson?.let {
                                        JsonRows.clean(it, "message")
                                            .ifBlank { JsonRows.clean(it, "error") }
                                            .ifBlank { null }
                                    })
                            }
                        }
                    }
                }
            } catch (e: java.net.SocketTimeoutException) {
                DashboardFetchPolicy.Failure(DashboardFetchPolicy.Kind.TIMEOUT)
            } catch (e: java.io.InterruptedIOException) {
                // callTimeout OkHttp melempar InterruptedIOException.
                if (e.message?.contains("timeout", true) == true)
                    DashboardFetchPolicy.Failure(DashboardFetchPolicy.Kind.TIMEOUT)
                else DashboardFetchPolicy.Failure(DashboardFetchPolicy.Kind.NETWORK)
            } catch (e: IllegalArgumentException) {
                // URL base rusak: konfigurasi, bukan jaringan.
                DashboardFetchPolicy.Failure(DashboardFetchPolicy.Kind.CONFIG)
            } catch (e: java.io.IOException) {
                DashboardFetchPolicy.Failure(DashboardFetchPolicy.Kind.NETWORK)
            } catch (e: Exception) {
                android.util.Log.w(
                    "AdminHome",
                    "dasbor $path percobaan $attempt gagal: ${e.javaClass.simpleName}")
                DashboardFetchPolicy.Failure(DashboardFetchPolicy.Kind.NETWORK)
            }
            lastFailure = failure
            android.util.Log.w(
                "AdminHome",
                "dasbor $path percobaan $attempt gagal: ${failure.kind} " +
                    "HTTP ${failure.httpCode ?: "-"} fallback=$usedFallback")
            if (attempt >= DashboardFetchPolicy.MAX_ATTEMPTS) break
            val retry = DashboardFetchPolicy.retryBase(primary, failure) ?: break
            // Jeda singkat sebelum retry sekali; fallback jaringan
            // langsung berguna, 5xx diberi napas.
            if (failure.kind == DashboardFetchPolicy.Kind.HTTP) {
                try { Thread.sleep(800) } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt(); break
                }
            }
            usedFallback = retry == DashboardFetchPolicy.PUBLIC_BASE &&
                !DashboardFetchPolicy.isPublicBase(primary)
            base = retry
        }
        val failure = lastFailure ?: DashboardFetchPolicy.Failure(
            DashboardFetchPolicy.Kind.NETWORK)
        return FetchOutcome(
            null,
            DashboardFetchPolicy.message(failure, fallbackTried = usedFallback),
            usedFallback)
    }

    override fun onCreateView(
        inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?
    ): View {
        _binding = FragmentAdminHomeBinding.inflate(inflater, container, false)
        return binding.root
    }

    private fun openFragment(frag: Fragment) {
        parentFragmentManager.beginTransaction()
            .replace(net.gobes.billing.R.id.fragment_container, frag)
            .addToBackStack(null)
            .commit()
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)

        binding.swipeRefresh.setOnRefreshListener {
            fetchDashboardData(manual = true)
            if (!CustomerApplication.sessionManager.isCashier())
                fetchFullDashboard(manual = true)
        }
        binding.btnRefreshSnapshot.setOnClickListener {
            fetchDashboardData(manual = true)
            if (!CustomerApplication.sessionManager.isCashier())
                fetchFullDashboard(manual = true)
        }
        renderSnapshotLabel()

        // Kategori 1: Operasional & Pelanggan
        binding.btnActionCustomers.setOnClickListener { openFragment(AdminCustomersFragment()) }
        binding.btnActionBilling.setOnClickListener { openFragment(AdminBillingFragment()) }
        binding.btnActionHistory.setOnClickListener { openFragment(AdminPaidHistoryFragment()) }
        binding.btnMenuPackages.setOnClickListener { openFragment(AdminPackagesFragment()) }
        binding.btnMenuTickets.setOnClickListener { openFragment(AdminTicketsFragment()) }
        binding.btnMenuAreas.setOnClickListener { openFragment(AdminAreasFragment()) }

        // Kategori 2: Jaringan & Infrastruktur
        binding.btnActionMikrotik.setOnClickListener { openFragment(net.gobes.billing.ui.tech.TechMikrotikFragment()) }
        binding.btnMenuRouters.setOnClickListener { openFragment(AdminRoutersFragment()) }
        binding.btnMenuOlt.setOnClickListener { openFragment(net.gobes.billing.ui.tech.TechOltFragment()) }
        binding.btnMenuOdp.setOnClickListener { openFragment(net.gobes.billing.ui.tech.TechOdpFragment()) }
        binding.btnActionTr069.setOnClickListener { openFragment(net.gobes.billing.ui.tech.TechTr069Fragment()) }
        binding.btnMenuVouchers.setOnClickListener { openFragment(AdminVouchersFragment()) }
        binding.btnMenuMapPppoe.setOnClickListener { openFragment(net.gobes.billing.ui.map.NetworkMapFragment.newInstance("pppoe")) }
        binding.btnMenuMapVoucher.setOnClickListener { openFragment(net.gobes.billing.ui.map.NetworkMapFragment.newInstance("voucher")) }

        // Kategori 3: Keuangan & Kas
        binding.btnMenuReports.setOnClickListener { openFragment(AdminReportsFragment()) }
        binding.btnMenuExpenses.setOnClickListener { openFragment(AdminExpensesFragment()) }
        binding.btnMenuCashin.setOnClickListener { openFragment(AdminCashInFragment()) }
        binding.btnMenuApproval.setOnClickListener { openFragment(AdminCollectorPaymentsFragment()) }

        // Kategori 4: Tim & Mitra
        binding.btnMenuTech.setOnClickListener { openFragment(AdminTechniciansFragment()) }
        binding.btnMenuAgent.setOnClickListener { openFragment(AdminAgentsFragment()) }
        binding.btnMenuCashier.setOnClickListener { openFragment(AdminCashiersFragment()) }
        binding.btnMenuCollector.setOnClickListener { openFragment(AdminCollectorsFragment()) }
        binding.btnMenuInventory.setOnClickListener { openFragment(AdminInventoryFragment()) }

        // Kategori 5: Server & Integrasi
        binding.btnMenuMonitoring.setOnClickListener { openFragment(AdminMonitoringFragment()) }
        binding.btnMenuWhatsapp.setOnClickListener { openFragment(AdminWhatsAppFragment()) }
        binding.btnMenuSettings.setOnClickListener { openFragment(AdminSettingsFragment()) }
        binding.btnMenuBackup.setOnClickListener { openFragment(AdminBackupFragment()) }
        binding.btnMenuAudit.setOnClickListener { openFragment(AdminAuditLogFragment()) }

        binding.btnAdminLogout.setOnClickListener {
            val act = activity ?: return@setOnClickListener
            androidx.appcompat.app.AlertDialog.Builder(act)
                .setTitle("🚪 Konfirmasi Keluar")
                .setMessage("Apakah Anda yakin ingin keluar dari sesi " + CustomerApplication.sessionManager.getPortalDisplayName() + "?")
                .setPositiveButton("Ya, Keluar") { _, _ ->
                    CustomerApplication.sessionManager.logout()
                    val intent = android.content.Intent(act, net.gobes.billing.ui.login.LoginActivity::class.java).apply {
                        flags = android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK
                    }
                    startActivity(intent)
                    act.finish()
                }
                .setNegativeButton("Batal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        }

        // Omzet sudah tampil di kartu dinamis atas; kartu statis lama
        // dobel (total + belum bayar tampil 2-3x) disembunyikan.
        binding.tvBillingStatsHeader.visibility = View.GONE
        binding.layoutBillingStats.visibility = View.GONE
        if (CustomerApplication.sessionManager.isCashier()) {
            binding.tvAdminTitle.text = "Kasir (Pembayaran)"
            // Kartu omzet khusus Admin: sembunyikan total dari Kasir.
            (binding.tvOmsetMonth.parent?.parent as? View)?.visibility = View.GONE
            // Dashboard Kasir: hanya pembayaran + menu aman, tanpa laporan
            // omzet/laba, pengeluaran, approval, gangguan, jaringan,
            // monitoring, tim, server dan audit.
            // Header kategori yang semua tombolnya khusus Admin ikut
            // disembunyikan; jangan tinggal judul kosong untuk Kasir.
            listOf(binding.tvHeaderJaringan, binding.tvHeaderKeuangan,
                    binding.tvHeaderTim, binding.tvHeaderServer)
                .forEach { it.visibility = View.GONE }
            val cashierHiddenButtons = listOf(
                binding.btnMenuPackages, binding.btnMenuReports,
                binding.btnMenuExpenses, binding.btnMenuCashin,
                binding.btnMenuApproval,
                binding.btnMenuTickets, binding.btnMenuAreas,
                binding.btnActionMikrotik, binding.btnMenuRouters,
                binding.btnMenuOlt, binding.btnMenuOdp, binding.btnActionTr069,
                binding.btnMenuMapPppoe, binding.btnMenuMapVoucher, binding.btnMenuVouchers, binding.btnMenuTech, binding.btnMenuAgent,
                binding.btnMenuCashier, binding.btnMenuCollector,
                binding.btnMenuInventory, binding.btnMenuMonitoring,
                binding.btnMenuWhatsapp, binding.btnMenuSettings,
                binding.btnMenuBackup, binding.btnMenuAudit
            )
            cashierHiddenButtons.forEach { it.visibility = View.GONE }
            // Baris yang dua tombolnya tersembunyi ikut hilang (tanpa
            // celah kosong); baris sisa satu tombol diberi spacer agar
            // tombol Kasir tetap setengah lebar, tidak melebar penuh.
            cashierHiddenButtons.mapNotNull { it.parent as? LinearLayout }
                .distinct().forEach { row ->
                    val visible = (0 until row.childCount)
                        .map { row.getChildAt(it) }
                        .filter { it.visibility == View.VISIBLE }
                    if (visible.isEmpty()) {
                        row.visibility = View.GONE
                    } else if (visible.size == 1 && row.childCount > 1) {
                        val spacer = View(requireContext()).apply {
                            layoutParams = LinearLayout.LayoutParams(0, 1, 1f)
                        }
                        row.addView(spacer, row.indexOfChild(visible[0]) + 1)
                    }
                }
        }

        // Pemberitahuan lama tidak boleh tampil sebagai keadaan baru.
        dashNotice = null
        fullNotice = null
        renderNotices()
        fetchDashboardData()
        if (!CustomerApplication.sessionManager.isCashier()) fetchFullDashboard()
        // Auto-refresh ringan 30 detik hanya saat layar aktif
        // (STARTED); label umur bergerak tiap detik tanpa jaringan.
        viewLifecycleOwner.lifecycleScope.launch {
            viewLifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
                var tick = 0
                while (isActive) {
                    delay(1000)
                    tick++
                    renderSnapshotLabel()
                    if (tick % 30 == 0) {
                        fetchDashboardData(auto = true)
                        if (!CustomerApplication.sessionManager.isCashier())
                            fetchFullDashboard(auto = true)
                    }
                }
            }
        }
    }

    private var dashSeq = 0
    private var fullSeq = 0
    private fun fetchDashboardData(manual: Boolean = false,
                                   auto: Boolean = false) {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++dashSeq
        if (!auto) binding.swipeRefresh.isRefreshing = true
        if (manual) {
            binding.btnRefreshSnapshot.isEnabled = false
            binding.btnRefreshSnapshot.text = "Memperbarui…"
        }
        viewLifecycleOwner.lifecycleScope.launch {
            val outcome = withContext(Dispatchers.IO) {
                // Refresh manual memaksa server cek sekarang;
                // auto/initial membaca snapshot 30 detik bersama.
                if (manual) fetchDashboardPath(
                    "/api/customer/app/admin/dashboard/refresh", "POST")
                else fetchDashboardPath("/api/customer/app/admin/dashboard")
            }
            val responseStr = outcome.body

            if (_binding == null || seq != dashSeq) return@launch
            snapshotLoadedOnce = true
            binding.swipeRefresh.isRefreshing = false
            binding.btnRefreshSnapshot.isEnabled = true
            binding.btnRefreshSnapshot.text = "Perbarui"
            // Sebab jujur di banner atas (401/timeout/HTTP/jaringan),
            // atau catatan fallback publik; sukses LAN membersihkan.
            dashNotice = when {
                outcome.errorMessage != null -> outcome.errorMessage to true
                outcome.usedFallback ->
                    DashboardFetchPolicy.FALLBACK_OK_NOTE to false
                else -> null
            }
            renderNotices()
            fun markDashUnknown(reason: String? = outcome.errorMessage) {
                binding.tvOmsetMonth.text = "—"
                binding.tvOmsetToday.text = reason ?: "Omzet belum terbaca"
                binding.tvUnpaidAmount.text = "—"
                binding.tvUnpaidCount.text = reason ?: "Belum terbaca"
                binding.tvCustActive.text = "—"
                binding.tvCustIsolated.text = "—"
                binding.tvCustDeferred.text = "—"
                binding.tvCustTotal.text = "—"
                binding.tvOnuDetail.text = reason ?: "ONU belum terbaca"
            }

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    val data = if (JsonRows.successTrue(json))
                        json.optJSONObject("data") else null
                    if (data == null) {
                        val reason = DashboardFetchPolicy.message(
                            DashboardFetchPolicy.Failure(
                                DashboardFetchPolicy.Kind.PARSE, null,
                                JsonRows.clean(json, "message").ifBlank { null }))
                        dashNotice = reason to true
                        renderNotices()
                        markDashUnknown(reason)
                    }
                    if (data != null) {
                        val snap = data.optJSONObject("snapshot")
                        val generatedAt = snap?.let {
                            JsonRows.strictCount(it, "generatedAt")
                        }
                        // Catatan throttle berlaku walau jam data
                        // belum terbaca, dan bertahan beberapa detik
                        // (tidak terhapus render umur tiap detik).
                        val refresh = data.optJSONObject("refresh")
                        if (refresh != null &&
                            JsonRows.strictBoolean(refresh, "throttled") == true) {
                            snapshotNote =
                                "baru saja diperbarui, coba lagi sebentar"
                            snapshotNoteUntilMs =
                                System.currentTimeMillis() + 10_000
                        } else if (manual) {
                            snapshotNote = null
                            snapshotNoteUntilMs = 0
                        }
                        if (generatedAt != null && generatedAt > 0) {
                            snapshotGeneratedAtMs = generatedAt
                            val serverTime = JsonRows
                                .strictCount(snap, "serverTime")
                            snapshotServerOffsetMs = if (serverTime != null)
                                serverTime - System.currentTimeMillis() else 0
                        }
                        renderSnapshotLabel()
                        val billing = data.optJSONObject("billing")
                        val custStats = data.optJSONObject("custStats")
                        val onuStats = data.optJSONObject("onuStats")

                        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }

                        if (billing == null) {
                            binding.tvOmsetMonth.text = "—"
                            binding.tvOmsetToday.text = "Omzet belum terbaca"
                            binding.tvUnpaidAmount.text = "—"
                            binding.tvUnpaidCount.text = "Belum terbaca"
                        }
                        if (billing != null) {
                            fun intOrNull(o: JSONObject?, key: String): Int? =
                                JsonRows.strictCount(o, key)
                                    ?.takeIf { it <= Int.MAX_VALUE }?.toInt()
                            val pendingAmt = JsonRows
                                .strictBalance(billing, "pendingAmount")?.toDouble()
                            val unpaidCount = intOrNull(billing, "unpaidCount")
                            val unpaidCustomers = intOrNull(billing, "unpaidCustomers")
                            val periodUnpaidCount = intOrNull(billing, "periodUnpaidCount")
                            val periodUnpaidCustomers = intOrNull(billing, "periodUnpaidCustomers")
                            val futureUnpaidCount = intOrNull(billing, "futureUnpaidCount")
                            val futureUnpaidCustomers = intOrNull(billing, "futureUnpaidCustomers")
                            val periodUnpaidAmt = JsonRows
                                .strictBalance(billing, "periodUnpaidAmount")?.toDouble()
                            val futureUnpaidAmt = JsonRows
                                .strictBalance(billing, "futurePendingAmount")?.toDouble()

                            val finance = data.optJSONObject("finance")
                            if (finance == null) {
                                binding.tvOmsetMonth.text = "—"
                                binding.tvOmsetToday.text = "Nominal khusus Admin"
                                binding.tvUnpaidAmount.text = "—"
                            } else {
                                // Dua definisi terpisah berlabel (sama web):
                                // periodBill = tagihan bulan ini lunas
                                // (periode) PPPoE + voucher penjualan
                                // bulan ini; received = diterima bulan/
                                // hari ini menurut tanggal bayar.
                                fun amtOf(o: JSONObject?): Double? =
                                    JsonRows
                                        .strictBalance(o, "amount")?.toDouble()
                                fun money(v: Double?): String = v?.let { fmt.format(it) } ?: "belum terbaca"
                                val periodBill = finance.optJSONObject("periodBill")
                                val received = finance.optJSONObject("received")
                                val omzet = finance.optJSONObject("omzet")
                                if (periodBill != null && received != null) {
                                    // Sama web: PPPoE hari ini diterima,
                                    // bulan ini tagihan periode lunas;
                                    // total = PPPoE bulan + Voucher bulan.
                                    val omPppoe = omzet?.optJSONObject("pppoe")
                                    val omVoucher = omzet?.optJSONObject("voucher")
                                    val rcPppoeToday = omPppoe?.optJSONObject("today")
                                        ?: received.optJSONObject("pppoe")?.optJSONObject("today")
                                    val rcPppoeMonth = omPppoe?.optJSONObject("month")
                                        ?: periodBill.optJSONObject("pppoe")
                                    val rcVoucherToday = omVoucher?.optJSONObject("today")
                                        ?: received.optJSONObject("voucher")?.optJSONObject("today")
                                    val rcVoucherMonth = omVoucher?.optJSONObject("month")
                                        ?: received.optJSONObject("voucher")?.optJSONObject("month")
                                    val rcMonth = omzet?.optJSONObject("totalMonth")
                                        ?: periodBill.optJSONObject("total")
                                    binding.tvOmsetMonth.text = money(amtOf(rcMonth))
                                    binding.tvOmsetToday.text =
                                        "PPPoE hari ini diterima ${money(amtOf(rcPppoeToday))} • bulan ini tagihan periode lunas ${money(amtOf(rcPppoeMonth))}\n" +
                                        "Voucher hari ini ${money(amtOf(rcVoucherToday))} • bulan ini ${money(amtOf(rcVoucherMonth))}"
                                } else {
                                    // Server lama: thisMonth = diterima
                                    // bulan ini (tgl bayar), bukan periode.
                                    binding.tvOmsetMonth.text = money(
                                        JsonRows
                                            .strictBalance(billing, "thisMonth")?.toDouble())
                                    binding.tvOmsetToday.text =
                                        "Server lama: angka di atas diterima bulan ini (tgl bayar). " +
                                        "Tagihan periode ini lunas belum terbaca — perbarui server."
                                }
                                binding.tvUnpaidAmount.text = money(pendingAmt)
                            }
                            // Belum bayar tertagih s.d. bulan ini;
                            // pelanggan unik sesuai kelompok itu.
                            // Judul kartu = tertagih s.d. periode ini
                            // (due); nominal periode ini (judul kartu
                            // web) + periode depan ikut tampil agar
                            // angka APK = web, bukan definisi lain.
                            fun amtText(v: Double?): String =
                                v?.let { fmt.format(it) + " • " } ?: ""
                            binding.tvUnpaidCount.text =
                                "${unpaidCount ?: "belum terbaca"} tagihan • ${unpaidCustomers ?: "?"} pelanggan unik\n" +
                                "Periode ini ${amtText(periodUnpaidAmt)}${periodUnpaidCount ?: "?"} tagihan (${periodUnpaidCustomers ?: "?"} pelanggan)\n" +
                                "Periode depan belum tertagih ${amtText(futureUnpaidAmt)}${futureUnpaidCount ?: "?"} tagihan (${futureUnpaidCustomers ?: "?"} pelanggan)"
                        }

                        if (custStats == null) {
                            binding.tvCustActive.text = "—"
                            binding.tvCustIsolated.text = "—"
                            binding.tvCustDeferred.text = "—"
                            binding.tvCustTotal.text = "—"
                        }
                        if (custStats != null) {
                            fun cs(k: String) = JsonRows
                                .strictCount(custStats, k)?.toString() ?: "—"
                            binding.tvCustActive.text = cs("active")
                            binding.tvCustIsolated.text = cs("suspended")
                            binding.tvCustDeferred.text = cs("deferred")
                            binding.tvCustTotal.text = cs("total")
                        }

                        if (onuStats == null)
                            binding.tvOnuDetail.text = "ONU belum terbaca"
                        if (onuStats != null) {
                            val totalOnu = JsonRows.strictCount(onuStats, "total")
                            val onlineOnu = JsonRows.strictCount(onuStats, "online")
                            val offlineOnu = JsonRows.strictCount(onuStats, "offline")
                            val warningOnu = JsonRows.strictCount(onuStats, "warning")
                            val onuStale = JsonRows.strictBoolean(onuStats, "stale") == true
                            binding.tvOnuDetail.text = if (totalOnu != null && onlineOnu != null &&
                                onlineOnu <= totalOnu)
                                "Total: $totalOnu Perangkat ($onlineOnu Terhubung" +
                                    (offlineOnu?.let { " • $it Terputus" } ?: "") +
                                    (warningOnu?.let { " • $it Peringatan RX" } ?: "") +
                                    ")" + if (onuStale) " • data ACS basi" else ""
                            else "ONU belum terbaca"
                        }
                    }
                } catch (e: Exception) {
                    // Jangan telan: catat jenisnya, tampilkan sebab
                    // format-data jujur (tanpa JSON mentah ke UI).
                    android.util.Log.w(
                        "AdminHome",
                        "dasbor ringkas gagal dibaca: ${e.javaClass.simpleName}")
                    val reason = DashboardFetchPolicy.message(
                        DashboardFetchPolicy.Failure(
                            DashboardFetchPolicy.Kind.PARSE))
                    dashNotice = reason to true
                    renderNotices()
                    markDashUnknown(reason)
                }
            } else markDashUnknown()
        }
    }


    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()
    private fun aText(s: String, size: Float = 13f, color: String = "#F8FAFC", bold: Boolean = false): TextView =
        TextView(requireContext()).apply {
            text = s; textSize = size; setTextColor(Color.parseColor(color))
            if (bold) setTypeface(typeface, Typeface.BOLD)
        }
    /** Nominal omzet autosize: angka besar menyusut, tidak pecah/
     * terpotong di HP sempit. */
    private fun moneyAutoText(s: String, size: Float, color: String): TextView =
        aText(s, size, color, true).apply {
            maxLines = 1
            androidx.core.widget.TextViewCompat.setAutoSizeTextTypeUniformWithConfiguration(
                this, 11, size.toInt(), 1,
                android.util.TypedValue.COMPLEX_UNIT_SP)
        }
    private fun aCard(): LinearLayout = LinearLayout(requireContext()).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundColor(Color.parseColor("#1E293B"))
        setPadding(dp(12), dp(10), dp(12), dp(10))
        layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = dp(10) }
    }
    private fun fmtBps(v: Double?): String {
        if (v == null || !v.isFinite() || v < 0) return "—"
        return when {
            v >= 1e9 -> String.format(java.util.Locale("id", "ID"), "%.2f Gbps", v / 1e9)
            v >= 1e6 -> String.format(java.util.Locale("id", "ID"), "%.1f Mbps", v / 1e6)
            v >= 1e3 -> String.format(java.util.Locale("id", "ID"), "%.0f Kbps", v / 1e3)
            else -> String.format(java.util.Locale("id", "ID"), "%.0f bps", v)
        }
    }
    private fun bpsOf(obj: JSONObject?, key: String): Double? =
        net.gobes.billing.util.JsonRows.strictDouble(obj, key)
            ?.takeIf { it >= 0 }

    /** Dashboard Admin lengkap v144: keuangan, jaringan, tiket, absen, stok, backup, WA. */
    private fun fetchFullDashboard(manual: Boolean = false,
                                   auto: Boolean = false) {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++fullSeq
        viewLifecycleOwner.lifecycleScope.launch {
            val outcome = withContext(Dispatchers.IO) {
                fetchDashboardPath(
                    "/api/customer/app/admin/dashboard/full" +
                        if (manual) "?force=1" else "")
            }
            val responseStr = outcome.body
            if (!isAdded || _binding == null || seq != fullSeq) return@launch
            fullNotice = when {
                outcome.errorMessage != null -> outcome.errorMessage to true
                outcome.usedFallback ->
                    DashboardFetchPolicy.FALLBACK_OK_NOTE to false
                else -> null
            }
            renderNotices()
            val container = binding.layoutAdminFull
            container.removeAllViews()
            if (responseStr == null) {
                // Sebab persisnya (401/timeout/HTTP/jaringan), bukan
                // tebakan "server belum menjawab" untuk semua gagal.
                container.addView(aCard().apply {
                    addView(aText(
                        outcome.errorMessage
                            ?: "⚠️ Dasbor lengkap belum bisa dimuat — angka belum terbaca, bukan nol.",
                        13f, "#FCA5A5"))
                })
                return@launch
            }
            try {
                val root = JSONObject(responseStr)
                val d = if (JsonRows.successTrue(root))
                    root.optJSONObject("data") else null
                if (d == null) {
                    val reason = DashboardFetchPolicy.message(
                        DashboardFetchPolicy.Failure(
                            DashboardFetchPolicy.Kind.PARSE, null,
                            JsonRows.clean(root, "message").ifBlank { null }))
                    fullNotice = reason to true
                    renderNotices()
                    container.addView(aCard().apply {
                        addView(aText(reason, 13f, "#FCA5A5"))
                    })
                    return@launch
                }
                val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }
                val fin = d.optJSONObject("finance") ?: JSONObject()
                val counts = d.optJSONObject("counts") ?: JSONObject()
                val tickets = d.optJSONObject("tickets") ?: JSONObject()

                fun intOrNull(o: JSONObject?, key: String): Int? =
                    JsonRows.strictCount(o, key)
                        ?.takeIf { it <= Int.MAX_VALUE }?.toInt()
                fun numText(v: Int?): String = v?.toString() ?: "belum terbaca"
                if (!fin.has("total") && !fin.has("periodBill")) {
                    container.addView(aCard().apply {
                        addView(aText("💰 Nominal omzet khusus Admin utama", 13f, "#94A3B8", true))
                    })
                } else {
                    fun bucketOf(o: JSONObject?): Pair<Double?, Int?> {
                        val amount = JsonRows
                            .strictBalance(o, "amount")?.toDouble()
                        val count = intOrNull(o, "count")
                        return Pair(amount, count)
                    }
                    fun moneyText(v: Double?): String = v?.let { fmt.format(it) } ?: "belum terbaca"
                    fun countText(v: Int?): String = v?.toString() ?: "belum terbaca"
                    val money = aCard()
                    val periodBill = fin.optJSONObject("periodBill")
                    val received = fin.optJSONObject("received")
                    val omzet = fin.optJSONObject("omzet")
                    if (periodBill != null && received != null) {
                        val pbPppoe = periodBill.optJSONObject("pppoe")
                        val omPppoe = omzet?.optJSONObject("pppoe")
                        val omVoucher = omzet?.optJSONObject("voucher")
                        val rcMonth = bucketOf(omzet?.optJSONObject("totalMonth")
                            ?: periodBill.optJSONObject("total"))
                        val rcMonthPppoe = bucketOf(omPppoe?.optJSONObject("month") ?: pbPppoe)
                        val rcMonthVoucher = bucketOf(omVoucher?.optJSONObject("month")
                            ?: received.optJSONObject("voucher")?.optJSONObject("month"))
                        val rcTodayPppoe = bucketOf(omPppoe?.optJSONObject("today")
                            ?: received.optJSONObject("pppoe")?.optJSONObject("today"))
                        val rcTodayVoucher = bucketOf(omVoucher?.optJSONObject("today")
                            ?: received.optJSONObject("voucher")?.optJSONObject("today"))
                        val periodLabel = JsonRows.clean(periodBill, "periodLabel")
                            .ifBlank { "bulan ini" }
                        money.addView(aText("💰 Omzet PPPoE & Voucher", 15f, "#4ADE80", true))
                        val omzetColumns = LinearLayout(requireContext()).apply {
                            orientation = LinearLayout.HORIZONTAL
                            layoutParams = LinearLayout.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                            ).apply { topMargin = dp(8) }
                        }
                        fun omzetColumn(title: String, todayLabel: String, today: Pair<Double?, Int?>, monthLabel: String, month: Pair<Double?, Int?>, monthCountLabel: String = "transaksi"): LinearLayout =
                            LinearLayout(requireContext()).apply {
                                orientation = LinearLayout.VERTICAL
                                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                                setPadding(dp(4), 0, dp(4), 0)
                                addView(aText(title, 12f, "#94A3B8", true))
                                addView(aText(todayLabel, 11f, "#CBD5E1"))
                                addView(moneyAutoText(moneyText(today.first), 19f, "#F8FAFC"))
                                addView(aText("${countText(today.second)} transaksi", 11f, "#94A3B8"))
                                addView(aText(monthLabel, 11f, "#CBD5E1"))
                                addView(moneyAutoText(moneyText(month.first), 13f, "#F8FAFC"))
                                addView(aText("${countText(month.second)} $monthCountLabel", 11f, "#94A3B8"))
                            }
                        omzetColumns.addView(omzetColumn("OMZET PPPoE", "Hari ini diterima", rcTodayPppoe, "Bulan ini — tagihan periode lunas", rcMonthPppoe, "tagihan lunas"))
                        omzetColumns.addView(omzetColumn("OMZET VOUCHER", "Hari ini terjual", rcTodayVoucher, "Bulan ini terjual", rcMonthVoucher))
                        money.addView(omzetColumns)
                        // TOTAL selebar penuh di bawah: angka besar tidak pecah.
                        money.addView(LinearLayout(requireContext()).apply {
                            orientation = LinearLayout.VERTICAL
                            layoutParams = LinearLayout.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                            ).apply { topMargin = dp(10) }
                            setPadding(dp(4), 0, dp(4), 0)
                            addView(aText("TOTAL 1 BULAN — PPPoE + Voucher", 12f, "#94A3B8", true))
                            addView(moneyAutoText(moneyText(rcMonth.first), 28f, "#4ADE80"))
                            addView(aText("PPPoE ${moneyText(rcMonthPppoe.first)} + Voucher ${moneyText(rcMonthVoucher.first)} • ${countText(rcMonth.second)} transaksi", 11f, "#E2E8F0"))
                        })
                        val totalMismatch = rcMonth.first != null &&
                            rcMonthPppoe.first != null && rcMonthVoucher.first != null &&
                            rcMonth.first != rcMonthPppoe.first!! + rcMonthVoucher.first!!
                        if (totalMismatch) money.addView(aText(
                            "⚠️ Total bulan ini belum sama dengan PPPoE + Voucher — angka belum konsisten, periksa server.",
                            11f, "#F87171", true))
                        money.addView(aText("PPPoE hari ini = uang masuk hari ini. PPPoE bulan ini = tagihan periode $periodLabel yang sudah lunas, kapan pun dibayarnya (${countText(intOrNull(pbPppoe, "count"))}/${countText(intOrNull(pbPppoe, "totalCount"))} tagihan). Voucher = penjualan hari/bulan ini.", 11f, "#94A3B8"))
                    } else {
                        money.addView(aText("💰 Server lama: diterima bulan ini (tgl bayar) ${moneyText(JsonRows.strictBalance(fin, "thisMonth")?.toDouble())} — tagihan periode ini lunas belum terbaca, perbarui server.", 13f, "#FBBF24", true))
                    }
                    money.addView(aText("Topup saldo seller tidak dihitung lagi agar tidak dobel.", 11f, "#94A3B8"))
                    fun finMoney(key: String): String = moneyText(
                        JsonRows.strictBalance(fin, key)?.toDouble())
                    money.addView(aText("🔴 Belum bayar tertagih s.d. bulan ini: ${finMoney("unpaidAmount")} • ${numText(intOrNull(fin, "unpaidCount"))} tagihan • ${numText(intOrNull(fin, "unpaidCustomers"))} pelanggan unik", 13f, "#FCA5A5", true))
                    money.addView(aText("Periode ini: ${finMoney("periodUnpaidAmount")} • ${numText(intOrNull(fin, "periodUnpaidCount"))} tagihan • ${numText(intOrNull(fin, "periodUnpaidCustomers"))} pelanggan unik", 12f, "#FCA5A5"))
                    money.addView(aText("Periode depan (belum tertagih): ${finMoney("futureUnpaidAmount")} • ${numText(intOrNull(fin, "futureUnpaidCount"))} tagihan • ${numText(intOrNull(fin, "futureUnpaidCustomers"))} pelanggan unik", 12f, "#FBBF24"))
                    container.addView(money)

                    // Rank Seller bulan ini: 5 teratas saja; bila server
                    // mengirim lebih / menandai partial, label sebagian
                    // jujur (bukan seolah daftar lengkap).
                    // Payload asli: finance.omzet.sellerRankingMonth
                    // {rows[{agentId,name,amount,count}], partial, partialLabel}
                    val ranking = fin.optJSONObject("omzet")
                        ?.optJSONObject("sellerRankingMonth")
                    val rankArr = ranking?.optJSONArray("rows")
                    val rankCard = aCard()
                    rankCard.addView(aText("🏆 Peringkat Seller Bulan Ini", 15f, "#FBBF24", true))
                    if (rankArr == null) {
                        rankCard.addView(aText("Rank seller belum terbaca dari server.", 12f, "#94A3B8"))
                    } else if (rankArr.length() == 0) {
                        rankCard.addView(aText("Belum ada penjualan seller tercatat bulan ini.", 12f, "#94A3B8"))
                    } else {
                        val (rankRows, rankSkipped) = AdminCrud.objects(rankArr)
                        val shown = minOf(5, rankRows.size)
                        val partial = net.gobes.billing.util.JsonRows
                            .strictBoolean(ranking, "partial") == true
                        var rankNo = 0
                        for (r in rankRows.take(shown)) {
                            rankNo++
                            val rName = SessionManager.cleanDisplayName(
                                JsonRows.clean(r, "name").ifBlank { JsonRows.clean(r, "sellerName") })
                                .ifBlank { "Seller belum terbaca" }
                            val rAmt = listOf("amount", "omzet", "total", "sales")
                                .firstNotNullOfOrNull { k ->
                                    JsonRows
                                        .strictBalance(r, k)?.toDouble()
                                }
                            val rCount = intOrNull(r, "count") ?: intOrNull(r, "qty")
                                ?: intOrNull(r, "transactions")
                            rankCard.addView(aText(
                                "$rankNo. $rName — " +
                                    (rAmt?.let { fmt.format(it) } ?: "omzet belum terbaca") +
                                    (rCount?.let { " • $it voucher" } ?: ""),
                                13f, "#E2E8F0", rankNo == 1))
                        }
                        if (rankRows.size > shown) rankCard.addView(aText(
                            "Menampilkan $shown dari ${rankRows.size} seller yang dimuat (sebagian).",
                            11f, "#94A3B8", true))
                        if (rankSkipped > 0) rankCard.addView(aText(
                            "⚠️ $rankSkipped baris ranking belum terbaca.",
                            11f, "#FBBF24", true))
                        if (partial) rankCard.addView(aText(
                            "⚠️ " + (JsonRows.clean(ranking, "partialLabel")
                                .ifBlank { "Data ranking sebagian, ada sumber belum terbaca." }),
                            11f, "#FBBF24", true))
                    }
                    container.addView(rankCard)
                }

                val netCard = aCard()
                netCard.addView(aText("👥 Pelanggan Tagihan: 🟢 ${numText(intOrNull(counts, "online"))} terhubung • 🔴 ${numText(intOrNull(counts, "offline"))} terputus • ⛔ ${numText(intOrNull(counts, "isolated"))} terisolir • ⏸ ${numText(intOrNull(counts, "deferred"))} ditangguhkan", 14f, "#FFFFFF", true))
                val ap = counts.optJSONObject("apVoucher") ?: d.optJSONObject("apVoucher")
                netCard.addView(aText(
                    if (net.gobes.billing.util.JsonRows.strictBoolean(ap, "available") == true && intOrNull(ap, "online") != null)
                        "📡 AP Voucher: ${numText(intOrNull(ap, "online"))}/${numText(intOrNull(ap, "enabled"))} terhubung • ${numText(intOrNull(ap, "offline"))} terputus • 🎟️ Pengguna voucher ${numText(intOrNull(counts, "voucherUsersOnline"))} terhubung"
                    else "📡 AP Voucher belum terbaca • 🎟️ Pengguna voucher ${numText(intOrNull(counts, "voucherUsersOnline"))} terhubung",
                    13f, "#7DD3FC", true))
                val meta = d.optJSONObject("monitoringMeta")
                if (meta != null && (net.gobes.billing.util.JsonRows.strictBoolean(meta, "fallback") == true)) {
                    val ageMs = if (meta.has("nocAgeMs") && !meta.isNull("nocAgeMs")) net.gobes.billing.util.JsonRows.strictCount(meta, "nocAgeMs") ?: -1L else null
                    val ageText = when {
                        ageMs == null -> "umur belum terbaca"
                        ageMs < 60000 -> "umur ${ageMs / 1000} detik"
                        else -> "umur ${ageMs / 60000} menit"
                    }
                    netCard.addView(aText("Sumber: snapshot NOC cache ($ageText) — monitoring langsung belum terbaca/0, bukan data live.", 11f, "#FBBF24", true))
                } else if (meta != null && JsonRows.clean(meta, "label").isNotBlank()
                    && intOrNull(counts, "online") == null) {
                    netCard.addView(aText(JsonRows.clean(meta, "label"), 11f, "#FBBF24", true))
                }
                val total = d.optJSONObject("trafficTotal")
                fun trafficText(label: String, o: JSONObject?): String {
                    val known = net.gobes.billing.util.JsonRows.strictBoolean(o, "rateKnown") == true &&
                        bpsOf(o, "rxBps") != null && bpsOf(o, "txBps") != null
                    val partial = net.gobes.billing.util.JsonRows.strictBoolean(o, "partial") == true
                    return if (known || (bpsOf(o, "rxBps") != null && bpsOf(o, "txBps") != null && partial))
                        "$label ↓ ${fmtBps(bpsOf(o, "rxBps"))} ↑ ${fmtBps(bpsOf(o, "txBps"))}" +
                            if (partial) " (sebagian)" else ""
                    else "$label belum terbaca"
                }
                netCard.addView(aText(trafficText("🌐 Lalu lintas gabungan uplink", total?.optJSONObject("combined") ?: total?.optJSONObject("wan")), 13f, "#E2E8F0"))
                netCard.addView(aText(trafficText("🏠 Lalu lintas PPPoE", total?.optJSONObject("pppoe")), 13f, "#E2E8F0"))
                netCard.addView(aText(trafficText("🎟️ Lalu lintas Voucher", total?.optJSONObject("voucher")), 13f, "#E2E8F0"))
                val routersArr = d.optJSONArray("routers")
                if (routersArr == null) netCard.addView(aText(
                    "🌐 Daftar router belum terbaca dari server.", 12f, "#FBBF24", true))
                val (routerRows, routerSkipped) = AdminCrud.objects(routersArr)
                if (routerSkipped > 0) netCard.addView(aText(
                    "⚠️ $routerSkipped baris router belum terbaca.", 11f, "#FBBF24", true))
                for (r in routerRows) {
                    val upFlag = JsonRows.strictBoolean(r, "connected")
                    val up = upFlag == true
                    val rw = r.optJSONObject("traffic")?.optJSONObject("wan")
                    val routerKnown = net.gobes.billing.util.JsonRows.strictBoolean(rw, "rateKnown") == true &&
                        bpsOf(rw, "rxBps") != null && bpsOf(rw, "txBps") != null
                    val uplinkName = JsonRows.clean(
                        r.optJSONObject("traffic"), "wanInterface")
                        .takeIf { it.isNotBlank() }
                    val fallbackNote = if (JsonRows.clean(r, "dataSource") == "NOC cache") " (sesi dari NOC cache)" else ""
                    netCard.addView(aText(
                        "${when (upFlag) { true -> "🟢"; false -> "🚨"; null -> "⚪" }} ${AdminCrud.clean(r, "name").ifBlank { "Router belum terbaca" }} (${AdminCrud.clean(r, "role").ifBlank { "peran belum terbaca" }})" +
                            when {
                                !up && intOrNull(r, "pppoeActive") == null && intOrNull(r, "hotspotActive") == null ->
                                    " belum terbaca/tidak terjangkau"
                                routerKnown -> " ${uplinkName?.let { "uplink $it " } ?: ""}↓ ${fmtBps(bpsOf(rw, "rxBps"))} ↑ ${fmtBps(bpsOf(rw, "txBps"))} • PPPoE ${numText(intOrNull(r, "pppoeActive"))} • Voucher ${numText(intOrNull(r, "hotspotActive"))}$fallbackNote"
                                else -> " lalu lintas uplink belum terbaca • PPPoE ${numText(intOrNull(r, "pppoeActive"))} • Voucher ${numText(intOrNull(r, "hotspotActive"))}$fallbackNote"
                            },
                        12f, when (upFlag) {
                            true -> "#CBD5E1"; false -> "#F87171"; null -> "#94A3B8" }
                    ))
                }
                val olt = d.optJSONObject("olt")
                if (net.gobes.billing.util.JsonRows.strictBoolean(olt, "available") == true) {
                    netCard.addView(aText("📶 OLT ONU ${numText(intOrNull(olt, "online"))}/${numText(intOrNull(olt, "total"))} terhubung • sinyal lemah ${numText(intOrNull(olt, "weak"))}", 12f, "#CBD5E1"))
                } else {
                    netCard.addView(aText("📶 ${AdminCrud.clean(olt, "reason", "OLT belum terbaca.")}", 12f, "#94A3B8"))
                }
                netCard.setOnClickListener { openFragment(TechMonitorFragment()) }
                container.addView(netCard)

                val ops = aCard()
                ops.addView(aText("🎫 Tiket: baru ${numText(intOrNull(tickets, "open"))} • proses ${numText(intOrNull(tickets, "inProgress"))} • selesai hari ini ${numText(intOrNull(tickets, "doneToday"))} • darurat ${numText(intOrNull(tickets, "emergency"))}", 13f, "#FFFFFF", true))
                val att = d.optJSONObject("techAttendanceSummary") ?: JSONObject()
                ops.addView(aText("📍 Absen teknisi: masuk ${numText(intOrNull(att, "checkedIn"))} • pulang ${numText(intOrNull(att, "checkedOut"))} • belum absen ${numText(intOrNull(att, "notYet"))} / ${numText(intOrNull(att, "total"))}", 13f, "#E2E8F0"))
                val attList = d.optJSONArray("techAttendance")
                if (attList == null) ops.addView(aText(
                    "  Daftar absen teknisi belum terbaca dari server.", 12f, "#FBBF24"))
                val (attRows, attSkipped) = AdminCrud.objects(attList)
                if (attSkipped > 0) ops.addView(aText(
                    "  ⚠️ $attSkipped baris absen teknisi belum terbaca.", 12f, "#FBBF24"))
                for (t in attRows) {
                    val icon = when (JsonRows.clean(t, "status")) {
                        "checked_in" -> "🟢"; "checked_out" -> "🏁"; else -> "⚪"
                    }
                    val cleanName = SessionManager.cleanDisplayName(AdminCrud.clean(t, "name")).ifBlank { "Nama teknisi belum terbaca" }
                    val position = AdminCrud.clean(t, "position", "jabatan belum terbaca")
                    val statusLabel = AdminCrud.clean(t, "statusLabel").ifBlank {
                        when (JsonRows.clean(t, "status")) {
                            "checked_in" -> "Sudah masuk"; "checked_out" -> "Sudah pulang"
                            "none" -> "Belum absen"; else -> "Status belum terbaca"
                        }
                    }
                    val area = JsonRows.clean(t, "area").takeIf { it.isNotBlank() }
                    ops.addView(aText("  $icon $cleanName • $position • $statusLabel${area?.let { " • $it" } ?: ""}", 12f, "#CBD5E1"))
                }
                container.addView(ops)

                val sys = aCard()
                val low = d.optJSONArray("lowStock")
                val (lowRows, lowSkipped) = AdminCrud.objects(low)
                if (low == null) {
                    sys.addView(aText("📦 Keadaan stok belum terbaca dari server", 13f, "#FBBF24", true))
                } else if (lowRows.isEmpty() && lowSkipped == 0) {
                    sys.addView(aText("📦 Stok aman (tidak ada yang menipis)", 13f, "#4ADE80", true))
                } else {
                    sys.addView(aText("📦 Stok menipis (${lowRows.size})" +
                        if (lowSkipped > 0) " • $lowSkipped baris belum terbaca" else "",
                        13f, "#FBBF24", true))
                    for (item in lowRows.take(10)) {
                        sys.addView(aText("  • ${AdminCrud.clean(item, "name", "Nama barang belum terbaca")}: sisa ${numText(intOrNull(item, "stock"))} ${AdminCrud.clean(item, "unit", "satuan belum terbaca")} (min ${numText(intOrNull(item, "min_stock"))})", 12f, "#FCA5A5"))
                    }
                    if (lowRows.size > 10) sys.addView(aText(
                        "Menampilkan 10 dari ${lowRows.size} barang menipis (sebagian); sisanya tidak ditampilkan di kartu ini.",
                        11f, "#FBBF24", true))
                }
                val backup = d.optJSONObject("backup")
                if (JsonRows.strictBoolean(backup, "available") == true) {
                    val age = backup?.let { b ->
                        val v = b.opt("ageHours")
                        if (v is Number && v.toDouble().isFinite() && v.toDouble() >= 0)
                            v.toDouble() else null
                    } ?: -1.0
                    val modified = JsonRows
                        .strictLong(backup, "modifiedTs")?.takeIf { it > 0 } ?: 0L
                    val whenText = if (modified > 0) java.text.SimpleDateFormat("d MMM yyyy HH:mm", Locale("id", "ID"))
                        .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                        .format(java.util.Date(modified)) + " WIB" else "waktu belum terbaca"
                    val ageText = when {
                        age < 0 -> "umur belum terbaca"
                        age < 1 -> "kurang dari 1 jam lalu"
                        age < 24 -> "${age.toInt()} jam lalu"
                        else -> "${(age / 24).toInt()} hari ${((age % 24).toInt())} jam lalu"
                    }
                    val statusLabel = AdminCrud.clean(backup, "statusLabel").ifBlank {
                        when {
                            age < 0 -> "keadaan belum terbaca"
                            age > 36 -> "Sudah lama, perlu cadangan baru"
                            else -> "Masih aman"
                        }
                    }
                    sys.addView(aText(
                        "💾 Cadangan terakhir: $whenText ($ageText) • $statusLabel",
                        13f, if (age > 36) "#F87171" else "#E2E8F0", age > 36
                    ))
                } else {
                    sys.addView(aText("💾 " + AdminCrud.clean(backup, "statusLabel")
                        .ifBlank { "Keadaan cadangan belum terbaca" }, 13f, "#F87171", true))
                }
                val wa = d.optJSONObject("whatsapp")
                val waConnFlag = JsonRows.strictBoolean(wa, "connected")
                val waEnabled = JsonRows.strictBoolean(wa, "enabled")
                val waConnected: Boolean? = when {
                    waEnabled == false -> false
                    waEnabled == null -> null
                    else -> waConnFlag
                }
                sys.addView(aText(
                    when (waConnected) {
                        true -> "💬 WhatsApp terhubung${AdminCrud.clean(wa, "phoneNumber").takeIf { it.isNotBlank() }?.let { " ($it)" } ?: ""}"
                        false -> if (waEnabled == false) "💬 WhatsApp nonaktif"
                            else "🚨 WhatsApp PUTUS (${JsonRows.statusLabelId(AdminCrud.clean(wa, "connection"))})"
                        null -> "💬 WhatsApp keadaan belum terbaca"
                    },
                    13f, when (waConnected) {
                        true -> "#4ADE80"; false -> "#F87171"; null -> "#94A3B8" }, true
                ))
                container.addView(sys)
            } catch (e: Exception) {
                android.util.Log.w(
                    "AdminHome",
                    "dasbor lengkap gagal dibaca: ${e.javaClass.simpleName}")
                val reason = DashboardFetchPolicy.message(
                    DashboardFetchPolicy.Failure(
                        DashboardFetchPolicy.Kind.PARSE))
                fullNotice = reason to true
                renderNotices()
                container.addView(aCard().apply {
                    addView(aText(reason, 13f, "#FCA5A5"))
                })
            }
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}
package net.gobes.billing.ui.tech

import android.Manifest
import android.app.AlarmManager
import android.app.DatePickerDialog
import android.app.PendingIntent
import android.app.TimePickerDialog
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.cardview.widget.CardView
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

/**
 * Halaman Teknisi Lengkap (satu halaman): dashboard tugas, cari pelanggan,
 * ruang kerja kunjungan (jadwal, perjalanan, konfirmasi barang tanpa foto, checklist,
 * nama penerima + centang diterima), cek teknis satu halaman (RX, modem, reboot,
 * SSID/password, speed test), stok/bahan, ODP terdekat, darurat
 * massal, riwayat + penilaian, chat, SOP, laporan harian, garansi, alat
 * tertinggal, antrean offline, dan hemat baterai.
 *
 * Data memakai API teknisi nyata /api/customer/app/tech/... (dashboard/full,
 * customers/search, customers/:id/network, tickets/:id/event|photos|complete|
 * checklist|materials|rating|optical|speedtest-result|tools-left|warranty,
 * inventory, odps/nearest, history, chat, sop, daily-report, emergency,
 * speedtest, sync). Kiriman lapangan masuk antrean sync idempotent dulu
 * (clientOpId) lalu dikirim; offline tetap antre, tidak hilang, tidak dobel.
 * Bila data tidak tersedia ditampilkan jujur, tidak dikarang.
 */
class TechOpsFragment : Fragment() {
    companion object {
        // Audit 17 #14: enqueue+sync di scope aplikasi (IO),
        // bukan UI thread / viewLifecycle: fsync antrean tidak
        // membekukan layar dan meninggalkan layar tidak
        // membatalkan enqueue yang sedang berjalan.
        private val enqueueAppScope =
            CoroutineScope(SupervisorJob() + Dispatchers.Main)
    }

    private lateinit var store: TechOpsStore
    private lateinit var swipe: SwipeRefreshLayout
    private lateinit var root: LinearLayout
    private lateinit var tvBanner: TextView
    private lateinit var tvCounts: TextView
    private lateinit var tvGps: TextView
    private lateinit var taskListBox: LinearLayout
    private lateinit var searchBox: LinearLayout
    private lateinit var etSearch: EditText
    private lateinit var workspaceBox: LinearLayout
    private lateinit var opsBox: LinearLayout
    private lateinit var extraBox: LinearLayout
    private lateinit var queueBox: LinearLayout
    private lateinit var routeBox: LinearLayout

    // Mode sederhana: satu layar satu tugas, langkah berurutan 1-2-3-4.
    // Hanya satu langkah tampil; tombol besar Sebelumnya/Berikutnya di
    // atas dan bawah. Darurat + ringkasan selalu tampil (krusial).
    // "Lihat Semua" mengembalikan tampilan lama satu halaman penuh.
    private var scrollView: ScrollView? = null
    private val stepBoxes = mutableListOf<LinearLayout>()
    private val stepNames = listOf(
        "Pilih Tugas", "Kerjakan Tugas", "Cek Teknis", "Stok, Chat & Laporan"
    )
    private var currentStep = 0
    private var showAllSteps = true // satu layar scroll, tanpa langkah ribet
    private var tvStepTitle: TextView? = null
    private var tvStepTitleBottom: TextView? = null
    private var btnStepPrev: Button? = null
    private var btnStepNext: Button? = null
    private var btnStepPrevBottom: Button? = null
    private var btnStepNextBottom: Button? = null
    private var btnStepAll: Button? = null

    private var tasks = mutableListOf<JSONObject>()
    private var tasksSkipped = 0
    // v187: catatan daftar sebagian per bucket (total server > tampil).
    private var partialBucketNote = ""
    private var statsJson: JSONObject? = null
    private var emergencyItems = JSONArray()
    private var emergencySending = false
    private var stockItems = JSONArray()
    private var stockSearchQuery = ""
    private var stockCacheAt = 0L // >0 = daftar stok dari cache offline
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    // Generasi callback jaringan + view (audit 18 #4).
    @Volatile private var networkCallbackGeneration = 0
    private val mainHandler = Handler(Looper.getMainLooper())
    private var syncRetryJob: Job? = null
    private var historyItems = JSONArray()
    private var odpItems = JSONArray()
    private var sopText: String? = null
    private var sopNote: String? = null
    private var warrantyText: String? = null
    private var dailyReportJson: JSONObject? = null
    private var historyRating: JSONObject? = null
    private var chatItems = JSONArray()
    private var customerChatItems = JSONArray()
    private var tr069Cache: JSONArray? = null
    private var dataNote = ""

    private var pendingInitialTicketId = 0
    private var selectedTask: JSONObject? = null
    private var selectedCustomer: JSONObject? = null
    private var standaloneStockPurposeDraft = ""
    private var standaloneStockReportClientId = ""
    private var stockTransferData: JSONObject? = null
    private val stockTransferQty = mutableMapOf<String, String>()
    private var stockTransferReceiverId = 0
    private var stockTransferNoteDraft = ""
    private var stockTransferClientId = ""
    private val stockTransferDecisionNote = mutableMapOf<String, String>()
    private var notesDraft = ""
    // Penerimaan tanpa tanda tangan (kanvasnya force close, dihapus):
    // nama penerima + centang "Pekerjaan diterima".
    // Konfirmasi barang tanpa kamera (Imam): nama, jumlah, kondisi
    // baik/rusak, centang diterima. Tidak ada take foto teknisi lagi.
    data class GoodsConfirm(val name: String, val qty: Int, val condition: String, val received: Boolean)
    private val goodsConfirm = mutableListOf<GoodsConfirm>()
    private var goodsNameDraft = ""
    private var goodsQtyDraft = ""
    private var goodsConditionDraft = ""
    private var goodsReceivedDraft = false
    private var noGoodsDraft = false
    private var receiverNameDraft = ""
    private var workAcceptedDraft = false
    // Formulir pengerjaan: satu layar satu langkah.
    private var formStep = 0
    private val formStepNames = listOf("Barang", "Checklist", "Stok", "Selesai")
    private var toolsLeftDraft = ""
    private var warrantyDaysDraft = ""
    private var lastRxDbm: Double? = null
    private var lastSpeedDown: Double? = null
    private var lastSpeedUp: Double? = null
    private var lastSpeedPing: Long? = null
    private var searchJob: Job? = null
    private var loadGen = 0
    private var opsCheckGen = 0
    private var chatGen = 0
    private var customerChatGen = 0
    private val inFlight = mutableSetOf<String>()
    private var workspaceStockQuery = ""
    private var stockShowAll = false

    private var lastLocation: Location? = null
    private var locationManager: LocationManager? = null
    private val locationListener = LocationListener { loc ->
        lastLocation = loc
        if (::tvGps.isInitialized) renderGpsLine()
    }
    private val timerHandler = Handler(Looper.getMainLooper())
    private var timerText: TextView? = null
    private val timerRunnable = object : Runnable {
        override fun run() {
            timerText?.text = timerLabel()
            timerHandler.postDelayed(this, if (store.batterySaver) 15000L else 1000L)
        }
    }

    // Teknisi TANPA take foto (keputusan Imam): konfirmasi barang
    // simpel nama/jumlah/kondisi/centang; tidak ada kamera/galeri
    // di formulir tugas. Selfie absensi tetap di halaman absensi.

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* pengingat tetap tercatat walau izin notifikasi ditolak */ }

    private val whatsAppCallPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { WhatsAppCall.onPermissionResult(this) }

    // Cache foto formulir versi lama hanya dibersihkan; formulir
    // teknisi sekarang tanpa foto sama sekali.
    private fun photoFile(target: Int): java.io.File =
        java.io.File(requireContext().cacheDir, "tech_ops_photo_$target.jpg")

    private fun clearPersistedPhoto(target: Int) {
        try { photoFile(target).delete() } catch (_: Exception) {}
        try { store.clearDraft("photo_meta_$target") } catch (_: Exception) {}
    }

    override fun onCreateView(
        inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?
    ): View {
        store = TechOpsStore(requireContext())
        swipe = SwipeRefreshLayout(requireContext()).apply {
            setBackgroundColor(Color.parseColor("#0B132B"))
        }
        val scroll = ScrollView(requireContext()).apply { isFillViewport = true }
        scrollView = scroll
        root = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(net.gobes.billing.util.dpPx(14), net.gobes.billing.util.dpPx(14), net.gobes.billing.util.dpPx(14), (144 * resources.displayMetrics.density).toInt())
        }
        scroll.addView(root)
        swipe.addView(scroll)
        swipe.setOnRefreshListener { loadAll() }
        buildSkeleton()
        return swipe
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        // v188: layar kerja teknisi terkunci sebelum absen
        // masuk hari ini, dari pintu mana pun dibuka.
        if ((activity as? net.gobes.billing.ui.main.MainActivity)
                ?.guardTechAttendancePublic() == false) return
        super.onViewCreated(view, savedInstanceState)
        pendingInitialTicketId = (arguments?.getInt("initialTicketId", 0) ?: 0)
            .takeIf { it > 0 }
            ?: (arguments?.getLong("ticket_id", 0L) ?: 0L).toInt()
        ensureLocationPermission()
        startLocationUpdates()
        // View bisa dibuat ulang: jangan tumpuk timer/listener lama.
        timerHandler.removeCallbacks(timerRunnable)
        timerHandler.post(timerRunnable)
        registerNetworkSync()
        startSyncRetryLoop()
        loadAll()
        // v188: tombol LAPORAN HARIAN (SPK) Dasbor / deep link
        // mendarat langsung Langkah 4 bagian laporan.
        if (arguments?.getString("open_section") == "daily") {
            view.post { if (isAdded) showStep(3) }
        }
    }

    /**
     * Jaringan pulih = antrean offline (termasuk laporan stok + foto)
     * langsung dicoba kirim tanpa teknisi menekan apa pun.
     */
    private fun registerNetworkSync() {
        val appContext = context?.applicationContext ?: return
        val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE)
            as? ConnectivityManager ?: return
        networkCallback?.let { old ->
            try { cm.unregisterNetworkCallback(old) } catch (_: Exception) {}
            networkCallback = null
        }
        val myGeneration = ++networkCallbackGeneration
        val storeSnapshot = store
        val scopeSnapshot =
            CustomerApplication.sessionManager.accountScopeKey()
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                // Audit 18 #4: callback ini berjalan di thread
                // BINDER sistem. Dulu ia menyentuh isAdded,
                // store.queue() (IO berkas/prefs) dan
                // viewLifecycleOwner (bisa throw sesudah view
                // hancur) langsung dari binder = force close.
                // Sekarang hanya post ke main; cek view/generasi
                // di main, cek antrean+sync di IO.
                mainHandler.post {
                    if (myGeneration != networkCallbackGeneration) return@post
                    if (!isAdded || view == null) return@post
                    enqueueAppScope.launch {
                        val queued = withContext(Dispatchers.IO) {
                            storeSnapshot.queue(scopeSnapshot).length()
                        }
                        if (queued == 0) return@launch
                        if (myGeneration != networkCallbackGeneration) return@launch
                        val sync = withContext(Dispatchers.IO) {
                            storeSnapshot.syncQueue(scopeSnapshot)
                        }
                        if (myGeneration != networkCallbackGeneration ||
                            !isAdded || view == null) return@launch
                        if (CustomerApplication.sessionManager
                                .accountScopeKey() != scopeSnapshot) return@launch
                        if (sync.first > 0) {
                            toast("📥 Antrean saat terputus terkirim: ${sync.first}, sisa ${sync.second}")
                            loadAll()
                        } else {
                            renderQueue()
                        }
                    }
                }
            }
        }
        networkCallback = callback
        try {
            cm.registerNetworkCallback(
                NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build(),
                callback
            )
        } catch (_: Exception) {
            networkCallback = null
        }
    }

    /** Server sempat mati padahal jaringan ada: coba lagi berkala selama halaman terbuka. */
    private fun startSyncRetryLoop() {
        syncRetryJob?.cancel()
        syncRetryJob = viewLifecycleOwner.lifecycleScope.launch {
            while (true) {
                delay(if (store.batterySaver) 180_000L else 60_000L)
                if (!isAdded || view == null) continue
                val scopeSnapshot =
                    CustomerApplication.sessionManager.accountScopeKey()
                val queued = withContext(Dispatchers.IO) {
                    store.queue(scopeSnapshot).length()
                }
                if (queued == 0) continue
                val sync = withContext(Dispatchers.IO) {
                    store.syncQueue(scopeSnapshot)
                }
                if (!isAdded || view == null) return@launch
                if (CustomerApplication.sessionManager
                        .accountScopeKey() != scopeSnapshot) continue
                if (sync.first > 0) {
                    toast("📥 Antrean saat terputus terkirim: ${sync.first}, sisa ${sync.second}")
                    loadAll()
                }
            }
        }
    }

    override fun onDestroyView() {
        networkCallbackGeneration++
        syncRetryJob?.cancel()
        networkCallback?.let { callback ->
            try {
                (context?.applicationContext
                    ?.getSystemService(Context.CONNECTIVITY_SERVICE)
                    as? ConnectivityManager)?.unregisterNetworkCallback(callback)
            } catch (_: Exception) {}
        }
        networkCallback = null
        timerHandler.removeCallbacks(timerRunnable)
        timerText = null
        emergencySending = false
        sendingCustomerChat = false
        sendingAdminChat = false
        searchJob?.cancel()
        syncRetryJob = null
        stopLocationUpdates()
        super.onDestroyView()
    }

    // ─── Kerangka halaman ────────────────────────────────────────────────

    private fun buildSkeleton() {
        val ctx = requireContext()
        root.addView(tv("🧰 Kerjakan Tugas", 22f, Color.WHITE, bold = true))
        root.addView(
            tv(
                "Ikuti langkah 1-2-3-4 berurutan. Satu layar, satu tugas, tombol besar.",
                12f, Color.parseColor("#94A3B8")
            ).apply { setPaddingDp(0, 2, 0, 12) }
        )

        tvBanner = tv("", 12f, Color.parseColor("#FDE68A")).apply {
            setBackgroundColor(Color.parseColor("#713F12"))
            setPaddingDp(18, 12, 18, 12)
            visibility = View.GONE
        }
        root.addView(tvBanner)

        // Tombol darurat paling atas: gangguan massal tidak boleh terkubur
        // di bawah tugas/stok. Konfirmasi dua langkah anti salah pencet.
        val emergencyCard = card("#450A0A")
        val emergencyInner = inner(emergencyCard)
        emergencyInner.addView(
            tv("🚨 DARURAT GANGGUAN MASSAL", 16f, Color.parseColor("#FCA5A5"), bold = true)
        )
        emergencyInner.addView(
            tv(
                "Fiber putus, ODP rusak, listrik padam area, atau banyak pelanggan mati bersamaan? " +
                    "Tekan tombol ini: tiket darurat dibuat per pelanggan aktif di area sasaran dan " +
                    "admin + semua teknisi diberi tahu. Saat terputus tetap antre dan terkirim otomatis.",
                12.5f, Color.parseColor("#FECACA")
            ).apply { setPaddingDp(0, 6, 0, 8) }
        )
        emergencyInner.addView(
            btn("🚨 LAPOR DARURAT GANGGUAN MASSAL", "#DC2626") { showEmergencyMassDialog() }
                .apply { textSize = 15f; setPaddingDp(18, 22, 18, 22) }
        )
        root.addView(emergencyCard)

        // Dashboard ringkas + GPS + hemat baterai
        val dashCard = card()
        val dashInner = inner(dashCard)
        tvCounts = tv("Memuat tugas…", 14f, Color.WHITE, bold = true)
        dashInner.addView(tvCounts)
        tvGps = tv("", 12f, Color.parseColor("#94A3B8")).apply { setPaddingDp(0, 6, 0, 6) }
        dashInner.addView(tvGps)
        val batteryRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        batteryRow.addView(
            tv("🔋 Hemat baterai (GPS & timer jarang diperbarui)", 12.5f, Color.WHITE)
                .apply { layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f) }
        )
        batteryRow.addView(Switch(ctx).apply {
            isChecked = store.batterySaver
            setOnCheckedChangeListener { _, checked ->
                store.batterySaver = checked
                if (checked) stopLocationUpdates() else startLocationUpdates()
                renderGpsLine()
                toast(if (checked) "Hemat baterai aktif" else "Hemat baterai mati, GPS aktif")
            }
        })
        dashInner.addView(batteryRow)
        dashInner.addView(btn("🧭 Rute Tugas Terdekat dari GPS Saya", "#0D9488") { showNearestRoute() })
        routeBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        dashInner.addView(routeBox)
        dashInner.addView(btn("🔄 Muat Ulang + Sinkron Antrean", "#2563EB") { loadAll() })
        root.addView(dashCard)

        queueBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        root.addView(queueBox)

        // ─── Mode sederhana: langkah berurutan, satu bagian tampil ───
        // Navigasi langkah di atas (judul + Sebelumnya/Berikutnya besar).
        root.addView(buildStepNav(top = true))

        // LANGKAH 1 — Pilih tugas: cari pelanggan + daftar tugas
        val step1 = stepBox()
        step1.addView(sectionTitle("1️⃣ LANGKAH 1 — Pilih Tugas"))
        step1.addView(stepHint("Cari pelanggan atau tekan tombol besar \u201CKerjakan Tugas Ini\u201D pada tugas di bawah. Sesudah dipilih, layar langsung pindah ke Langkah 2."))
        // Cari pelanggan ketik langsung
        step1.addView(sectionTitle("🔎 Cari Pelanggan"))
        etSearch = input("Ketik nama / nomor HP / PPPoE / SN modem…")
        etSearch.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                searchJob?.cancel()
                val q = s?.toString()?.trim().orEmpty()
                if (q.length < 2) {
                    searchBox.removeAllViews()
                    return
                }
                searchJob = viewLifecycleOwner.lifecycleScope.launch {
                    delay(350)
                    searchCustomers(q)
                }
            }
            override fun afterTextChanged(s: Editable?) {}
        })
        step1.addView(etSearch)
        searchBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        step1.addView(searchBox)

        // Daftar tugas
        step1.addView(sectionTitle("📋 Tugas (prioritas & terlambat berwarna)"))
        taskListBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        step1.addView(taskListBox)


        // LANGKAH 2 — Kerjakan tugas terpilih
        val step2 = stepBox()
        step2.addView(sectionTitle("2️⃣ LANGKAH 2 — Kerjakan Tugas"))
        step2.addView(stepHint("Penyelesaian satu layar: scroll ke bawah, isi seperlunya, tombol Selesaikan paling bawah. Tanpa foto."))
        // Ruang kerja kunjungan terpilih
        step2.addView(sectionTitle("🛠️ Ruang Kerja Kunjungan"))
        workspaceBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        step2.addView(workspaceBox)


        // LANGKAH 3 — Cek teknis
        val step3 = stepBox()
        step3.addView(sectionTitle("3️⃣ LANGKAH 3 — Cek Teknis"))
        step3.addView(stepHint("Cek modem, redaman RX, PPPoE, dan speed test pelanggan terpilih. Boleh dilewati bila tidak perlu."))
        // Cek teknis satu halaman
        step3.addView(sectionTitle("📡 Cek Teknis Satu Halaman"))
        opsBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        step3.addView(opsBox)


        // LANGKAH 4 — Stok, chat & laporan
        val step4 = stepBox()
        step4.addView(sectionTitle("4️⃣ LANGKAH 4 — Stok, Chat & Laporan"))
        step4.addView(stepHint("Stok bawaan, serah terima, chat, riwayat, SOP, dan laporan harian."))
        // Bagian lain: darurat, ODP, stok, riwayat, chat, SOP, laporan, garansi, alat
        extraBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        step4.addView(extraBox)


        stepBoxes.clear()
        stepBoxes.addAll(listOf(step1, step2, step3, step4))
        stepBoxes.forEach { root.addView(it) }

        // Navigasi langkah juga di bawah, agar tidak perlu gulir ke atas.
        root.addView(buildStepNav(top = false))
        root.addView(
            tv(
                "GobesNet Billing v" + net.gobes.billing.BuildConfig.VERSION_NAME +
                    " (" + net.gobes.billing.BuildConfig.VERSION_CODE + ") • Created by Cyber 004",
                11f, Color.parseColor("#64748B")
            ).apply { gravity = Gravity.CENTER; setPaddingDp(0, 18, 0, 8) }
        )
        showStep(0, scrollTop = false)

        renderWorkspace()
        renderOpsPlaceholder()
        renderQueue()
    }

    private fun stepBox(): LinearLayout =
        LinearLayout(requireContext()).apply { orientation = LinearLayout.VERTICAL }

    private fun stepHint(text: String): TextView =
        tv(text, 13.5f, Color.parseColor("#CBD5E1")).apply { setPaddingDp(0, 0, 0, 10) }

    /** Judul langkah + tombol besar Sebelumnya/Berikutnya (+ Lihat Semua di atas). */
    private fun buildStepNav(top: Boolean): LinearLayout {
        val box = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, net.gobes.billing.util.dpPx(if (top) 6 else 18), 0, net.gobes.billing.util.dpPx(6))
        }
        val title = tv("", 17f, Color.WHITE, bold = true).apply {
            gravity = Gravity.CENTER
            setPaddingDp(0, 6, 0, 6)
        }
        box.addView(title)
        val prev = btn("⬅️ Sebelumnya", "#334155") { showStep(currentStep - 1) }
        val next = btn("Berikutnya ➡️", "#2563EB") { showStep(currentStep + 1) }
        box.addView(btnRow(prev, next))
        if (top) {
            tvStepTitle = title; btnStepPrev = prev; btnStepNext = next
            val all = btn("👀 Lihat Semua Sekaligus (tampilan lama)", "#475569") {
                showAllSteps = !showAllSteps
                showStep(currentStep, scrollTop = false)
            }
            btnStepAll = all
            box.addView(all)
        } else {
            tvStepTitleBottom = title; btnStepPrevBottom = prev; btnStepNextBottom = next
        }
        return box
    }

    /**
     * Tampilkan satu langkah saja (atau semua bila mode Lihat Semua).
     * Darurat + ringkasan di luar langkah selalu tampil.
     */
    private fun showStep(step: Int, scrollTop: Boolean = true) {
        if (stepBoxes.isEmpty()) return
        currentStep = step.coerceIn(0, stepBoxes.lastIndex)
        stepBoxes.forEachIndexed { index, box ->
            box.visibility = if (showAllSteps || index == currentStep) View.VISIBLE else View.GONE
        }
        val label = if (showAllSteps) {
            "Semua langkah tampil sekaligus"
        } else {
            "Langkah ${currentStep + 1} dari ${stepBoxes.size}: ${stepNames[currentStep]}"
        }
        tvStepTitle?.text = label
        tvStepTitleBottom?.text = label
        val prevEnabled = !showAllSteps && currentStep > 0
        val nextEnabled = !showAllSteps && currentStep < stepBoxes.lastIndex
        // Semua langkah tampil: tombol Sebelumnya/Berikutnya
        // nonaktif dihilangkan, bukan tampil mati membingungkan.
        listOf(btnStepPrev, btnStepPrevBottom, btnStepNext, btnStepNextBottom)
            .forEach { b ->
                b?.visibility = if (showAllSteps) View.GONE else View.VISIBLE
            }
        listOf(btnStepPrev, btnStepPrevBottom).forEach { b ->
            b?.isEnabled = prevEnabled
            b?.alpha = 1f
            b?.text = if (currentStep > 0) "⬅️ ${stepNames[currentStep - 1]}" else "⬅️ Sebelumnya"
        }
        listOf(btnStepNext, btnStepNextBottom).forEach { b ->
            b?.isEnabled = nextEnabled
            b?.alpha = 1f
            b?.text = if (currentStep < stepBoxes.lastIndex) {
                "${stepNames[currentStep + 1]} ➡️"
            } else "Selesai ✔"
        }
        btnStepAll?.text = if (showAllSteps) {
            "🧭 Kembali ke Mode Langkah (sederhana)"
        } else "👀 Lihat Semua Sekaligus (tampilan lama)"
        if (scrollTop) scrollView?.post { scrollView?.smoothScrollTo(0, 0) }
    }

    // ─── Pembantu tampilan ───────────────────────────────────────────────

    private fun tv(text: String, size: Float, color: Int, bold: Boolean = false): TextView =
        TextView(requireContext()).apply {
            this.text = text
            setTextColor(color)
            textSize = size.coerceAtLeast(11f)
            if (bold) typeface = Typeface.DEFAULT_BOLD
        }

    private fun sectionTitle(text: String): TextView =
        tv(text, 18f, Color.WHITE, bold = true).apply { setPaddingDp(0, 22, 0, 8) }

    private fun card(bg: String = "#1C2541"): CardView = CardView(requireContext()).apply {
        radius = dpPxF(22f)
        setCardBackgroundColor(Color.parseColor(bg))
        cardElevation = dpPxF(3f)
        layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { setMarginsDp(0, 0, 0, 14) }
    }

    private fun inner(card: CardView): LinearLayout {
        val layout = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(22, 18, 22, 18)
        }
        card.addView(layout)
        return layout
    }

    // Tombol BESAR untuk operasional lapangan (sarung tangan, matahari,
    // satu tangan di motor berhenti): tinggi minimum 60dp, teks 15.5sp.
    // Semua tombol Teknisi Lengkap lewat sini, jadi semua ikut besar.
    private fun btn(text: String, bg: String, enabled: Boolean = true, onClick: () -> Unit): Button =
        Button(requireContext()).apply {
            this.text = text
            setTextColor(Color.WHITE)
            textSize = 15.5f
            typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor(bg))
            isEnabled = enabled
            alpha = 1f
            minHeight = (60 * resources.displayMetrics.density).toInt()
            setPaddingDp(20, 18, 20, 18)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 6, 0, 6) }
            var lastClickAt = 0L
            setOnClickListener {
                val now = android.os.SystemClock.elapsedRealtime()
                if (now - lastClickAt < 700L) return@setOnClickListener
                lastClickAt = now
                onClick()
            }
        }

    /** Tombol navigasi formulir: ringkas rapi (48dp), bukan tombol raksasa. */
    private fun btnCompact(text: String, bg: String, enabled: Boolean = true, onClick: () -> Unit): Button =
        Button(requireContext()).apply {
            this.text = text
            setTextColor(Color.WHITE)
            textSize = 14.5f
            typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor(bg))
            isEnabled = enabled
            alpha = 1f
            minHeight = (48 * resources.displayMetrics.density).toInt()
            setPaddingDp(16, 10, 16, 10)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 4, 0, 4) }
            var lastClickAt = 0L
            setOnClickListener {
                val now = android.os.SystemClock.elapsedRealtime()
                if (now - lastClickAt < 700L) return@setOnClickListener
                lastClickAt = now
                onClick()
            }
        }

    private fun btnRow(vararg buttons: Button): LinearLayout {
        val row = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
        buttons.forEach { b ->
            b.layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                .apply { setMarginsDp(3, 5, 3, 5) }
            row.addView(b)
        }
        return row
    }

    private fun input(hint: String, numeric: Boolean = false): EditText =
        EditText(requireContext()).apply {
            this.hint = hint
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 16f
            minHeight = (60 * resources.displayMetrics.density).toInt()
            background = ContextCompat.getDrawable(requireContext(), R.drawable.bg_input_field)
            setPaddingDp(22, 18, 22, 18)
            if (numeric) inputType = InputType.TYPE_CLASS_NUMBER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 4, 0, 8) }
        }

    private fun toast(message: String) {
        context?.let { Toast.makeText(it, message, Toast.LENGTH_LONG).show() }
    }

    // Nomor belum terbaca tidak pernah ditulis Tiket #0.
    private fun ticketLabel(task: JSONObject?): String {
        val id = net.gobes.billing.util.JsonRows.strictId(task, "id") ?: 0
        return if (id > 0) "Tiket #$id" else "Tiket nomor belum terbaca"
    }

    /** lastError antrean bisa berisi teks teknis Inggris/URL dari
     *  jaringan atau server lama; yang tampil ke teknisi Bahasa
     *  Indonesia saja, tetap persisten di kartu antrean. Pesan
     *  server yang sudah Indonesia dipertahankan. */
    private fun indonesianQueueError(raw: String): String {
        val err = raw.trim()
        if (err.isBlank()) return ""
        val low = err.lowercase()
        return when {
            "timeout" in low || "timed out" in low ->
                "server terlalu lama menjawab; akan dicoba lagi otomatis"
            "unable to resolve" in low || "unknownhost" in low ||
                "no address" in low ->
                "alamat server belum bisa dihubungi; periksa jaringan"
            "connection" in low || "connect" in low || "socket" in low ||
                "network" in low || "unreachable" in low ->
                "koneksi ke server gagal; akan dicoba lagi otomatis"
            "http" in low && Regex("\\b(4\\d\\d|5\\d\\d)\\b").containsMatchIn(low) ->
                "server menolak kiriman; periksa isi laporan lalu coba lagi"
            "format antrean lama" in low -> err
            // Sudah Bahasa Indonesia (kata penanda umum) dan tanpa
            // URL/host mentah: tampil apa adanya.
            !low.contains("http://") && !low.contains("https://") &&
                listOf("gagal", "belum", "tidak", "periksa", "server",
                    "tiket", "stok", "wajib", "ditolak", "terputus")
                    .any { it in low } &&
                listOf("exception", "error:", "failed", "invalid",
                    "unauthorized", "forbidden", "not found")
                    .none { it in low } -> err
            else -> "kiriman belum diterima server; akan dicoba lagi otomatis"
        }
    }

    // ─── Pembantu data ───────────────────────────────────────────────────

    private fun JSONObject?.sStr(key: String, def: String = ""): String =
        (this?.opt(key) as? String)?.trim()?.takeIf {
            it.isNotEmpty() && !it.equals("null", true) &&
                !it.equals("undefined", true) } ?: def

    private fun str(obj: JSONObject?, vararg keys: String): String {
        if (obj == null) return ""
        for (key in keys) {
            val value = obj.sStr(key)
            if (value.isNotEmpty() && value != "-" &&
                !value.equals("null", true) && !value.equals("undefined", true) &&
                !value.equals("NaN", true) && !value.equals("N/A", true)) return value
        }
        return ""
    }

    private fun dbl(obj: JSONObject?, vararg keys: String): Double? {
        if (obj == null) return null
        for (key in keys) {
            if (obj.has(key) && !obj.isNull(key)) {
                val value = net.gobes.billing.util.JsonRows.strictDouble(obj, key)
                if (value != null && value.isFinite() && value != 0.0) return value
            }
        }
        return null
    }

    private fun parseTime(raw: String): Long? {
        val value = raw.trim()
        if (value.isBlank()) return null
        value.toLongOrNull()?.let {
            if (it <= 0) return null
            return if (it < 10_000_000_000L) it * 1000 else it
        }
        val jakarta = java.util.TimeZone.getTimeZone("Asia/Jakarta")
        // ISO berzona (Z/offset) ketat round-trip komponen.
        if (value.contains('T') && (value.endsWith("Z") ||
                Regex("[+-][0-9]{2}:?[0-9]{2}$").containsMatchIn(value))) {
            val m = Regex(
                "^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})" +
                    "(?:\\.\\d{1,6})?(Z|[+-]\\d{2}:?\\d{2})$")
                .matchEntire(value) ?: return null
            val parts = m.groupValues.drop(1).take(6).map { it.toInt() }
            val cal = java.util.Calendar.getInstance(jakarta).apply {
                isLenient = false
                set(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5])
            }
            try { cal.timeInMillis } catch (_: Exception) { return null }
            return try {
                java.time.OffsetDateTime.parse(value).toInstant().toEpochMilli()
            } catch (_: Exception) { null }
        }
        val patterns = listOf(
            "yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd HH:mm",
            "yyyy-MM-dd", "dd/MM/yyyy HH:mm", "dd/MM/yyyy"
        )
        for (pattern in patterns) {
            try {
                val fmt = SimpleDateFormat(pattern, Locale.US).apply {
                    timeZone = jakarta; isLenient = false
                }
                val pos = java.text.ParsePosition(0)
                val date = fmt.parse(value, pos)
                if (date != null && pos.index == value.length) return date.time
            } catch (_: Exception) {
            }
        }
        return null
    }

    private fun fmtTime(millis: Long): String =
        if (millis <= 0) "tanggal belum terbaca" else
            SimpleDateFormat("dd/MM/yyyy HH:mm", Locale("id", "ID")).apply {
                timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta")
            }.format(Date(millis))

    private fun fmtDuration(millis: Long): String {
        val seconds = (millis / 1000).coerceAtLeast(0)
        val h = seconds / 3600
        val m = (seconds % 3600) / 60
        val s = seconds % 60
        return if (h > 0) "${h}j ${m}m ${s}d" else "${m}m ${s}d"
    }

    private fun distanceKm(lat: Double, lng: Double): Double? {
        val here = lastLocation ?: return null
        val dLat = Math.toRadians(lat - here.latitude)
        val dLng = Math.toRadians(lng - here.longitude)
        val a = sin(dLat / 2) * sin(dLat / 2) +
            cos(Math.toRadians(here.latitude)) * cos(Math.toRadians(lat)) *
            sin(dLng / 2) * sin(dLng / 2)
        return 6371.0 * 2 * atan2(sqrt(a), sqrt(1 - a))
    }

    private fun distanceLabel(obj: JSONObject?): String {
        val lat = dbl(obj, "lat", "latitude", "customer_lat", "customer_latitude")
        val lng = dbl(obj, "lng", "longitude", "customer_lng", "customer_longitude")
        if (lat == null || lng == null) return "Jarak: koordinat lokasi tidak tersedia"
        val km = distanceKm(lat, lng) ?: return "Jarak: GPS HP belum terkunci"
        val etaMinutes = (km / 30.0 * 60).toInt().coerceAtLeast(1)
        return "Jarak ±" + String.format(java.util.Locale("id", "ID"), "%.1f", km) +
            " km • estimasi ±$etaMinutes menit (asumsi 30 km/jam, bukan rute Maps)"
    }

    private fun selectedName(): String =
        if (selectedIsGeneral()) {
            // Tugas umum bukan orang: jangan pernah disapa
            // "Kak Tugas Umum"; nama tampil = judul tugasnya.
            str(selectedTask, "subject", "title")
                .ifEmpty { "Tugas Umum" }
        } else net.gobes.billing.data.pref.SessionManager.cleanDisplayName(
            str(selectedCustomer, "name", "customer_name")
                .ifEmpty { str(selectedTask, "customer_name", "name") }
        )

    private fun selectedPhone(): String =
        str(selectedCustomer, "phone", "customer_phone")
            .ifEmpty { str(selectedTask, "customer_phone", "phone") }

    private fun selectedAddress(): String =
        str(selectedCustomer, "address", "customer_address")
            .ifEmpty { str(selectedTask, "customer_address", "address") }

    private fun selectedCustomerId(): Int {
        val fromCustomer = (net.gobes.billing.util.JsonRows.strictId(selectedCustomer, "id") ?: 0) ?: 0
        if (fromCustomer > 0) return fromCustomer
        return (net.gobes.billing.util.JsonRows.strictId(selectedTask, "customer_id") ?: 0) ?: 0
    }

    private fun selectedPppoe(): String =
        str(selectedCustomer, "pppoeUsername", "pppoe_username", "pppoe", "username")
            .ifEmpty { str(selectedTask, "pppoeUsername", "pppoe_username", "pppoe", "customer_pppoe_username") }

    private fun myTechId(): Int = CustomerApplication.sessionManager.getCustomerId()

    /** Tiket milik saya (event/foto/selesai server hanya untuk pemilik). */
    private fun selectedTaskOwned(): Boolean {
        val task = selectedTask ?: return false
        val owner = (net.gobes.billing.util.JsonRows.strictId(task, "technician_id") ?: 0)
        return owner > 0 && owner == myTechId()
    }

    private fun fmtServerTime(millis: Long): String =
        SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).apply {
            timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta")
        }.format(Date(millis))
    private fun fmtRawTime(raw: String): String =
        parseTime(raw)?.let { fmtTime(it) + " WIB" } ?: "tanggal belum terbaca"

    private fun newClientId(): String = java.util.UUID.randomUUID().toString()
    private fun stableClientId(key: String): String {
        val prefs = requireContext().getSharedPreferences(
            "tech_ops_client_ids", android.content.Context.MODE_PRIVATE)
        val scoped = net.gobes.billing.CustomerApplication.sessionManager
            .accountScopeKey() + "_" + key
        return prefs.getString(scoped, null)?.takeIf { it.isNotBlank() } ?: run {
            val id = newClientId()
            prefs.edit().putString(scoped, id).commit(); id
        }
    }

    /**
     * ID stabil per draf+isi (audit 15): klik ulang/proses mati isi
     * sama = ID sama (anti-dobel); isi berubah = ID baru; sesudah
     * terkirim dibersihkan agar kiriman sah berikutnya tidak tertelan.
     */
    private fun stableDraftId(key: String, content: String): String {
        val prefs = requireContext().getSharedPreferences(
            "tech_ops_client_ids", android.content.Context.MODE_PRIVATE)
        val scoped = net.gobes.billing.CustomerApplication.sessionManager
            .accountScopeKey() + "_draft_" + key
        val hash = java.security.MessageDigest.getInstance("SHA-256")
            .digest(content.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        val saved = prefs.getString(scoped, "") ?: ""
        val parts = saved.split(":", limit = 2)
        if (parts.size == 2 && parts[0] == hash && parts[1].isNotBlank()) return parts[1]
        val id = newClientId()
        prefs.edit().putString(scoped, "$hash:$id").commit()
        return id
    }
    private fun clearStableDraftId(key: String) {
        val prefs = requireContext().getSharedPreferences(
            "tech_ops_client_ids", android.content.Context.MODE_PRIVATE)
        val scoped = net.gobes.billing.CustomerApplication.sessionManager
            .accountScopeKey() + "_draft_" + key
        prefs.edit().remove(scoped).commit()
    }

    // ─── GPS ─────────────────────────────────────────────────────────────

    private fun ensureLocationPermission() {
        val ctx = context ?: return
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION)
            != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(
                arrayOf(
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION
                ), 201
            )
        }
    }

    private fun startLocationUpdates() {
        val ctx = context ?: return
        if (store.batterySaver) {
            refreshLastKnown()
            return
        }
        try {
            locationManager = ctx.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            val lm = locationManager ?: return
            val granted = ContextCompat.checkSelfPermission(
                ctx, Manifest.permission.ACCESS_FINE_LOCATION
            ) == PackageManager.PERMISSION_GRANTED ||
                ContextCompat.checkSelfPermission(
                    ctx, Manifest.permission.ACCESS_COARSE_LOCATION
                ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return
            refreshLastKnown()
            try { lm.removeUpdates(locationListener) } catch (_: Exception) {}
            for (provider in listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)) {
                try {
                    if (lm.isProviderEnabled(provider)) {
                        lm.requestLocationUpdates(provider, 15000L, 25f, locationListener)
                    }
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun refreshLastKnown() {
        val ctx = context ?: return
        try {
            val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return
            val granted = ContextCompat.checkSelfPermission(
                ctx, Manifest.permission.ACCESS_FINE_LOCATION
            ) == PackageManager.PERMISSION_GRANTED ||
                ContextCompat.checkSelfPermission(
                    ctx, Manifest.permission.ACCESS_COARSE_LOCATION
                ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return
            val gps = try { lm.getLastKnownLocation(LocationManager.GPS_PROVIDER) } catch (_: Exception) { null }
            val net = try { lm.getLastKnownLocation(LocationManager.NETWORK_PROVIDER) } catch (_: Exception) { null }
            val best = listOfNotNull(gps, net).maxByOrNull { it.time }
            if (best != null) lastLocation = best
        } catch (_: Exception) {
        }
        if (::tvGps.isInitialized) renderGpsLine()
    }

    private fun stopLocationUpdates() {
        try {
            locationManager?.removeUpdates(locationListener)
        } catch (_: Exception) {
        }
        refreshLastKnown()
    }

    private fun renderGpsLine() {
        // Simpel saja: terkunci / belum. Koordinat tetap dibakar ke cap
        // foto dan dikirim ke server, tidak perlu memenuhi layar.
        tvGps.text = when {
            lastLocation == null -> "📡 GPS belum terkunci — tunggu sinyal"
            store.batterySaver -> "📡 GPS terkunci (hemat baterai)"
            else -> "📡 GPS terkunci"
        }
    }

    private fun showNearestRoute() {
        if (!::routeBox.isInitialized) return
        routeBox.removeAllViews()
        routeBox.addView(tv("Menghitung rute tugas terdekat dari GPS terakhir…", 12.5f, Color.parseColor("#94A3B8")))
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/location/route")
            }
            if (!isAdded || !::routeBox.isInitialized) return@launch
            routeBox.removeAllViews()
            if (!result.ok) {
                routeBox.addView(tv(
                    "Rute belum bisa dihitung: ${result.message}. Pastikan sudah absen masuk dan GPS terkirim.",
                    12.5f, Color.parseColor("#FCA5A5")
                ))
                return@launch
            }
            val data = result.json?.optJSONObject("data") ?: JSONObject()
            val location = data.optJSONObject("location")
            if (location == null) {
                routeBox.addView(tv(
                    "GPS live belum terkirim ke server. Izinkan lokasi, tunggu sinyal terkunci, lalu coba lagi.",
                    12.5f, Color.parseColor("#FDE68A")
                ))
                return@launch
            }
            val route = data.optJSONArray("route") ?: JSONArray()
            if (route.length() == 0) {
                routeBox.addView(tv(
                    "Tidak ada tugas terbuka berkoordinat pelanggan untuk dibuat rute.",
                    12.5f, Color.parseColor("#94A3B8")
                ))
            } else {
                routeBox.addView(tv("Urutan kunjungan terdekat:", 13f, Color.WHITE, bold = true))
                for (i in 0 until route.length()) {
                    val task = route.optJSONObject(i) ?: continue
                    val meters = (net.gobes.billing.util.JsonRows.strictLong(task, "distance_m") ?: 0L)
                    val distance = when {
                        meters < 0 -> "jarak belum diketahui"
                        meters < 1000 -> "$meters m"
                        else -> String.format(java.util.Locale("id", "ID"), "%.1f km", meters / 1000.0)
                    }
                    val etaText = task.sStr("eta_text", "")
                    val cumulative = (net.gobes.billing.util.JsonRows.strictCountInt(task, "cumulative_travel_minutes") ?: -1)
                    routeBox.addView(tv(
                        "${(net.gobes.billing.util.JsonRows.strictCountInt(task, "route_order")?.takeIf { it > 0 } ?: (i + 1))}. ${task.sStr("customer_name")} — $distance\n" +
                            task.sStr("subject") +
                            (if ((net.gobes.billing.util.JsonRows.strictBoolean(task, "is_emergency") == true)) " • DARURAT" else "") +
                            (if (etaText.isNotBlank()) "\n🛵 Perkiraan tiba $etaText" else "") +
                            (if (i > 0 && cumulative > 0)
                                " • perjalanan mengikuti urutan ±$cumulative menit (belum termasuk pengerjaan sebelumnya)"
                             else ""),
                        12.5f, Color.parseColor("#CBD5E1")
                    ).apply { setPaddingDp(0, 5, 0, 5) })
                }
                val total = (net.gobes.billing.util.JsonRows.strictLong(data, "total_distance_m") ?: 0L)
                if (total >= 0) {
                    routeBox.addView(tv(
                        "Total jarak lurus rute ±" +
                            if (total < 1000) "$total m" else String.format(java.util.Locale("id", "ID"), "%.1f km", total / 1000.0) +
                            " (jarak jalan sebenarnya mengikuti Maps).",
                        12f, Color.parseColor("#94A3B8")
                    ))
                }
                val routeUrl = data.sStr("route_maps_url", "")
                if (routeUrl.isNotBlank()) {
                    routeBox.addView(btn("🗺️ Buka Rute di Google Maps", "#16A34A") {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(routeUrl)))
                        } catch (_: Exception) {
                            toast("Tidak dapat membuka Google Maps")
                        }
                    })
                }
            }
            val noGps = data.optJSONArray("tasks_without_gps")?.length() ?: 0
            if (noGps > 0) {
                routeBox.addView(tv(
                    "$noGps tugas belum punya koordinat pelanggan, jadi tidak masuk urutan rute.",
                    12f, Color.parseColor("#FDE68A")
                ))
            }
        }
    }

    // ─── Muat data ───────────────────────────────────────────────────────

    private fun loadAll() {
        if (!::swipe.isInitialized) return
        val gen = ++loadGen
        val loadScope =
            CustomerApplication.sessionManager.accountScopeKey()
        swipe.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val outcome = withTimeoutOrNull(25_000) { withContext(Dispatchers.IO) {
                // Antrean dulu: event/selesai offline harus masuk sebelum
                // dashboard dibaca agar angka yang tampil sudah terbaru.
                val sync = store.syncQueue(loadScope)
                // v187: minta 100 per bucket (batas server), bukan
                // bawaan 20 yang memotong daftar diam-diam. Bila
                // total server tetap lebih besar, banner menyatakan
                // menampilkan sebagian (partialBucketNote).
                var result = TechOpsApi.get(
                    "/api/customer/app/tech/dashboard/full?limit=100")
                var fromFull = result.ok
                if (!result.ok && result.notImplemented) {
                    // Server lama belum punya dashboard/full: dashboard lama
                    // tetap dipakai, fitur lapangan menunggu server diperbarui.
                    val legacy = TechOpsApi.get("/api/customer/app/tech/dashboard")
                    if (legacy.ok) {
                        result = legacy
                        fromFull = false
                    }
                }
                var stock = JSONArray()
                var stockCacheAt = 0L
                var history = JSONArray()
                var historyRatingJson: JSONObject? = null
                var odps = JSONArray()
                var sop: String? = null
                var sopNoteText: String? = null
                var daily: JSONObject? = null
                // Kegagalan sub-endpoint tidak mengosongkan data lama:
                // nilai awal = data yang sedang tampil.
                stock = stockItems
                history = historyItems
                historyRatingJson = historyRating
                odps = odpItems
                sop = sopText
                sopNoteText = sopNote
                daily = dailyReportJson
                if (result.ok) {
                    val inv = TechOpsApi.get("/api/customer/app/tech/inventory?onlyAvailable=0")
                    if (inv.ok) {
                        val items = inv.json?.optJSONObject("data")?.optJSONArray("items")
                        if (items != null) {
                            stock = items
                            store.putCache("stock_items", stock.toString())
                        } // array hilang = belum terbaca, data lama dipertahankan
                    } else {
                        stock = cachedStockItems()
                        stockCacheAt = if (stock.length() > 0) store.cacheTime("stock_items") else 0L
                    }
                    val hist = TechOpsApi.get("/api/customer/app/tech/history?limit=50")
                    if (hist.ok) {
                        dataArrayOrNull(hist)?.let { history = it }
                        hist.json?.optJSONObject("rating")?.let { historyRatingJson = it }
                    }
                    val sopResult = TechOpsApi.get("/api/customer/app/tech/sop")
                    if (sopResult.ok) {
                        sopNoteText = sopResult.json?.sStr("note")?.takeIf { it.isNotBlank() && it != "null" }
                        val docs = sopResult.json?.optJSONArray("data")
                        if (docs != null && docs.length() > 0) {
                            sop = (0 until docs.length()).joinToString("\n\n") { i ->
                                val item = docs.optJSONObject(i)
                                if (item != null) {
                                    val title = str(item, "title", "name")
                                    val body = str(item, "content", "body", "text")
                                    if (title.isNotEmpty()) "• $title\n$body" else "• $body"
                                } else "• " + (docs.opt(i) as? String).orEmpty()
                            }.takeIf { it.isNotBlank() }
                        }
                    }
                    val transferResult = TechOpsApi.get("/api/customer/app/tech/stock-transfers")
                    if (transferResult.ok) {
                        transferResult.json?.optJSONObject("data")?.let {
                            stockTransferData = it
                            store.putCache("stock_transfers", it.toString())
                        }
                    } else if (stockTransferData == null) {
                        val cachedTransfers = store.cache("stock_transfers")
                        if (cachedTransfers.isNotBlank()) {
                            try { stockTransferData = JSONObject(cachedTransfers) } catch (_: Exception) {}
                        }
                    }
                    val dailyResult = TechOpsApi.get("/api/customer/app/tech/daily-report")
                    if (dailyResult.ok) daily = dailyResult.json?.optJSONObject("data") ?: daily
                    val lat = lastLocation?.latitude
                    val lng = lastLocation?.longitude
                    val nearest = if (lat != null && lng != null) {
                        TechOpsApi.get("/api/customer/app/tech/odps/nearest?lat=$lat&lng=$lng&limit=10")
                    } else null
                    val odpResult = if (nearest != null && nearest.ok) nearest
                        else TechOpsApi.get("/api/customer/app/tech/odps")
                    if (odpResult.ok) dataArrayOrNull(odpResult)?.let { odps = it }
                }
                if (!result.ok) {
                    stock = cachedStockItems()
                    stockCacheAt = if (stock.length() > 0) store.cacheTime("stock_items") else 0L
                }
                LoadOutcome(sync, result, fromFull, stock, stockCacheAt, history, historyRatingJson, odps, sop, sopNoteText, daily)
            } }
            if (outcome == null) {
                swipe.isRefreshing = false
                if (isAdded) toast("⏳ Server lambat (>25 detik), data terakhir tetap tampil. Tarik untuk coba lagi.")
                return@launch
            }

            swipe.isRefreshing = false
            if (!isAdded || gen != loadGen) return@launch
            if (outcome.sync.first > 0) {
                toast("Antrean saat terputus terkirim: ${outcome.sync.first}, sisa ${outcome.sync.second}")
            }
            stockItems = outcome.stock
            stockCacheAt = outcome.stockCacheAt
            historyItems = outcome.history
            historyRating = outcome.historyRating
            odpItems = outcome.odps
            sopText = outcome.sop
            sopNote = outcome.sopNote
            dailyReportJson = outcome.daily

            if (outcome.result.ok && outcome.result.json != null) {
                store.putCache("dashboard", outcome.result.json.toString())
                applyDashboard(outcome.result.json)
                dataNote = if (outcome.fromFull) "" else
                    "Server belum diperbarui ke API teknisi lengkap; menampilkan dasbor lama. " +
                        "Selesai pekerjaan menunggu server diperbarui."
            } else {
                val cached = store.cache("dashboard")
                if (cached.isNotBlank()) {
                    try {
                        applyDashboard(JSONObject(cached))
                    } catch (_: Exception) {
                    }
                    val at = store.cacheTime("dashboard")
                    dataNote = "Terputus / server tidak menjawab (${outcome.result.message}). " +
                        "Menampilkan data terakhir" +
                        if (at > 0) " dari " + fmtTime(at) + "." else "."
                } else {
                    tasks = mutableListOf()
                    dataNote = "Data tugas tidak tersedia: ${outcome.result.message}. " +
                        "Tidak ada data karangan yang ditampilkan."
                }
            }
            // Segarkan salinan tiket terpilih dari daftar baru (status/
            // pemilik bisa berubah) tanpa mereset foto/draft workspace.
            (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0)?.takeIf { it > 0 }?.let { selId ->
                tasks.firstOrNull { (net.gobes.billing.util.JsonRows.strictId(it, "id") ?: 0) == selId }?.let { fresh ->
                    selectedTask = fresh
                }
            }
            renderAll()
            if (pendingInitialTicketId > 0) {
                val initial = tasks.firstOrNull { (net.gobes.billing.util.JsonRows.strictId(it, "id") ?: 0) == pendingInitialTicketId }
                if (initial != null) {
                    pendingInitialTicketId = 0
                    selectTask(initial)
                } else if (outcome.result.ok) {
                    // v187: tiket tujuan di luar daftar tampil
                    // (mis. di luar 20/100 teratas bucket) tetap
                    // dibuka: ambil per tiket dari server.
                    val wantedId = pendingInitialTicketId
                    pendingInitialTicketId = 0
                    fetchAndSelectTicket(wantedId)
                }
            }
            if (selectedTask != null || selectedCustomer != null) { loadChat(); loadCustomerChat() }
        }
    }

    private data class LoadOutcome(
        val sync: Pair<Int, Int>,
        val result: TechApiResult,
        val fromFull: Boolean,
        val stock: JSONArray,
        val stockCacheAt: Long,
        val history: JSONArray,
        val historyRating: JSONObject?,
        val odps: JSONArray,
        val sop: String?,
        val sopNote: String?,
        val daily: JSONObject?
    )

    private fun cachedStockItems(): JSONArray = try {
        val cached = store.cache("stock_items")
        if (cached.isBlank()) JSONArray() else JSONArray(cached)
    } catch (_: Exception) {
        JSONArray()
    }

    private fun stockCacheNote(): String =
        if (stockCacheAt > 0) {
            "📥 Terputus: daftar stok data terakhir dari " + fmtTime(stockCacheAt) +
                ". Laporan tetap bisa dibuat dan masuk antrean; stok server " +
                "berkurang saat tersinkron. Sisa stok bisa sudah berubah."
        } else ""

    private fun dataArrayOrNull(result: TechApiResult): JSONArray? {
        if (!result.ok) return null
        return when (val data = result.json?.opt("data")) {
            is JSONArray -> data
            is JSONObject -> data.optJSONArray("items") ?: data.optJSONArray("list")
            else -> null
        }
    }
    private fun dataArray(result: TechApiResult): JSONArray =
        dataArrayOrNull(result) ?: JSONArray()

    private fun applyDashboard(json: JSONObject) {
        val data = json.optJSONObject("data") ?: json
        statsJson = data.optJSONObject("counts") ?: data.optJSONObject("stats")
        // dashboard/full: baru/proses/selesai/terlambat/jadwalHariIni/jadwalBesok
        // bisa berisi tiket yang sama; gabung dedupe per id, bucket paling
        // menentukan didahulukan. Dashboard lama: assigned/open/resolved.
        val byId = linkedMapOf<Int, JSONObject>()
        var skippedRows = 0
        fun addAll(array: JSONArray?, bucket: String) {
            if (array == null) return
            for (i in 0 until array.length()) {
                val item = array.optJSONObject(i)
                if (item == null) { skippedRows++; continue }
                val id = (net.gobes.billing.util.JsonRows.strictId(item, "id") ?: 0)
                if (id > 0 && byId.containsKey(id)) continue
                val copy = JSONObject(item.toString())
                copy.put("_bucket", bucket)
                if (id > 0) byId[id] = copy else byId[-(byId.size + 1)] = copy
            }
        }
        addAll(data.optJSONArray("proses"), "proses")
        addAll(data.optJSONArray("pending"), "pending")
        addAll(data.optJSONArray("ditugaskan"), "ditugaskan")
        addAll(data.optJSONArray("baru"), "baru")
        addAll(data.optJSONArray("terlambat"), "terlambat")
        addAll(data.optJSONArray("jadwalHariIni"), "jadwal")
        addAll(data.optJSONArray("jadwalBesok"), "jadwal_besok")
        addAll(data.optJSONArray("selesai"), "resolved")
        if (byId.isEmpty()) {
            addAll(data.optJSONArray("assignedTickets"), "assigned")
            addAll(data.optJSONArray("openTickets"), "open")
            addAll(data.optJSONArray("resolvedTickets"), "resolved")
        }
        // v187: daftar sebagian dinyatakan jelas, tidak terpotong
        // diam-diam. Bandingkan total counts server dengan jumlah
        // baris bucket yang benar-benar diterima (sebelum dedupe).
        partialBucketNote = run {
            val counts = statsJson
            fun total(key: String): Int? =
                net.gobes.billing.util.JsonRows.strictCountInt(counts, key)
            val checks = listOf(
                Triple("baru", "baru", data.optJSONArray("baru")?.length()),
                Triple("proses", "proses", data.optJSONArray("proses")?.length()),
                Triple("menunggu", "pending", data.optJSONArray("pending")?.length()),
                Triple("ditugaskan", "ditugaskanBelumProses",
                    data.optJSONArray("ditugaskan")?.length()),
                Triple("selesai", "selesai", data.optJSONArray("selesai")?.length()),
                Triple("terlambat", "terlambat",
                    data.optJSONArray("terlambat")?.length()),
                Triple("jadwal hari ini", "jadwalHariIni",
                    data.optJSONArray("jadwalHariIni")?.length())
            )
            val partial = checks.mapNotNull { (label, key, shown) ->
                val tot = total(key)
                if (tot != null && shown != null && tot > shown)
                    "$label menampilkan $shown dari $tot"
                else null
            }
            if (partial.isEmpty()) ""
            else "⚠️ Daftar tugas menampilkan sebagian: " +
                partial.joinToString("; ") +
                ". Sisanya bisa dicari lewat Cari Pelanggan, atau " +
                "buka dari notifikasi tiketnya (tiket tujuan tetap " +
                "dibuka per tiket). Tarik untuk muat ulang."
        }
        tasksSkipped = skippedRows
        emergencyItems = JSONArray()
        byId.values.filter { (net.gobes.billing.util.JsonRows.strictCountInt(it, "is_emergency") ?: 0) == 1 && !isResolved(it) && !isCancelled(it) }
            .forEach { emergencyItems.put(it) }
        tasks = byId.values.sortedWith(
            compareByDescending<JSONObject> { priorityRank(it) }
                .thenByDescending { parseTime(str(it, "created_at", "createdAt")) ?: 0L }
        ).toMutableList()
    }

    private fun isResolved(task: JSONObject): Boolean {
        val status = str(task, "status").lowercase()
        return status in setOf("resolved", "closed", "done", "completed", "selesai", "ditutup") ||
            task.sStr("_bucket") == "resolved"
    }

    private fun isCancelled(task: JSONObject): Boolean =
        str(task, "status").lowercase().replace('-', '_').replace(' ', '_') in
            setOf("cancelled", "canceled", "batal", "dibatalkan")

    // ─── Jenis tugas, tugas umum, jadwal (v187) ───────────────────
    // Payload server: kategori/jenis + scheduled_at/due_at;
    // tugas umum customer_id null (tanpa pelanggan).
    private fun taskCategoryRaw(task: JSONObject?): String =
        str(task, "category", "kategori", "jenis", "jenis_tugas",
            "task_type", "ticket_type", "type")

    private fun isGeneralTask(task: JSONObject?): Boolean {
        if (task == null) return false
        // SATU definisi server = APK (anomali teknisi 31 Des):
        // field server is_consumer/checklist_type menang bila
        // ada; berpelanggan (keluhan/perbaikan/pemasangan) =
        // checklist pelanggan, tanpa pelanggan = checklist umum.
        if (task.has("is_consumer") && !task.isNull("is_consumer")) {
            return !task.optBoolean("is_consumer", true)
        }
        val checklistType = str(task, "checklist_type")
            .trim().lowercase()
        if (checklistType == "umum") return true
        if (checklistType == "pelanggan") return false
        // customer_id eksplisit null/0 = tanpa pelanggan
        // (termasuk kategori keluhan tanpa pelanggan). Kunci
        // hilang (payload lama) tidak ditebak umum.
        if (task.has("customer_id") &&
            (net.gobes.billing.util.JsonRows.strictId(task, "customer_id")
                ?: 0) <= 0) return true
        if (task.has("customerId") &&
            (net.gobes.billing.util.JsonRows.strictId(task, "customerId")
                ?: 0) <= 0) return true
        val cat = taskCategoryRaw(task).lowercase()
            .replace('-', '_').replace(' ', '_')
        if (cat in setOf("umum", "general", "pemeliharaan",
                "perawatan", "maintenance", "tugas_umum", "admin",
                "cek_jalur", "stok", "stock", "inventaris")) return true
        return str(task, "customer_name").startsWith("Tugas Umum", true)
    }

    private fun selectedIsGeneral(): Boolean = isGeneralTask(selectedTask)

    private fun taskKindLabel(task: JSONObject?): String {
        if (isGeneralTask(task)) return "Tugas Umum"
        val cat = taskCategoryRaw(task).lowercase()
            .replace('-', '_').replace(' ', '_')
        return when (cat) {
            "", "keluhan", "complaint", "gangguan", "perbaikan",
            "repair", "kunjungan" -> "Keluhan"
            "pemasangan", "install", "installation", "pasang_baru" ->
                "Pemasangan"
            "survei", "survey" -> "Survei"
            "penarikan", "tarik", "dismantle" -> "Penarikan"
            "garansi", "warranty" -> "Garansi"
            "darurat", "emergency", "gangguan_massal" -> "Darurat"
            "pemeliharaan", "maintenance" -> "Pemeliharaan"
            else -> taskCategoryRaw(task)
                .replace('_', ' ').replace('-', ' ')
                .trim().replaceFirstChar { it.uppercase() }
                .ifEmpty { "Keluhan" }
        }
    }

    private fun taskScheduleMillis(task: JSONObject?): Long? =
        parseTime(str(task, "scheduled_at", "scheduledAt", "jadwal",
            "schedule_at", "scheduled_for"))

    private fun taskDueMillis(task: JSONObject?): Long? =
        parseTime(str(task, "due_at", "dueAt", "batas_at", "deadline_at"))

    private fun isFutureScheduled(task: JSONObject?): Boolean {
        if (task == null || isResolved(task) || isCancelled(task))
            return false
        val at = taskScheduleMillis(task) ?: return false
        return at > System.currentTimeMillis()
    }

    private fun scheduleLine(task: JSONObject?): String {
        val at = taskScheduleMillis(task)
        val due = taskDueMillis(task)
        val parts = mutableListOf<String>()
        if (at != null) parts.add("🗓️ Jadwal: " + fmtTime(at) + " WIB")
        if (due != null && due != at)
            parts.add("⏰ Batas: " + fmtTime(due) + " WIB")
        if (isFutureScheduled(task) && at != null) parts.add(
            "⚠️ Terjadwal masa depan — belum waktunya dikerjakan/" +
                "diselesaikan. Kerjakan lebih awal hanya bila memang " +
                "sudah disepakati.")
        return parts.joinToString("\n")
    }

    /** Status legacy Indonesia/Inggris -> label manusiawi. */
    private fun taskStatusLabel(task: JSONObject): String =
        when (str(task, "status").lowercase()
            .replace('-', '_').replace(' ', '_')) {
            "in_progress", "proses", "dikerjakan",
            "sedang_dikerjakan" -> "Sedang Dikerjakan"
            "pending", "menunggu", "tertunda" ->
                "Menunggu — bisa dilanjutkan"
            "done", "completed", "selesai", "resolved" -> "Selesai"
            "closed", "ditutup" -> "Ditutup"
            "cancelled", "canceled", "batal", "dibatalkan" ->
                "Dibatalkan"
            "assigned", "ditugaskan" -> "Ditugaskan"
            "scheduled", "terjadwal" -> "Terjadwal"
            "open", "baru" ->
                if ((net.gobes.billing.util.JsonRows
                        .strictId(task, "technician_id") ?: 0) > 0)
                    "Ditugaskan ke Anda" else "Baru"
            "" -> "Status belum terbaca — tarik untuk muat ulang"
            else -> "Status belum diketahui — tarik untuk muat ulang"
        }

    private fun isOverdue(task: JSONObject): Boolean {
        if (isResolved(task) || isCancelled(task)) return false
        // Definisi server: belum selesai dan due_at sudah lewat.
        if (task.has("is_overdue")) return (net.gobes.billing.util.JsonRows.strictBoolean(task, "is_overdue") == true)
        val due = parseTime(str(task, "due_at", "dueAt"))
        return due != null && due < System.currentTimeMillis()
    }

    private fun priorityRank(task: JSONObject): Int {
        val priority = str(task, "priority", "urgency", "level").lowercase()
        var rank = when {
            priority in setOf("urgent", "darurat", "critical", "kritis", "p1") -> 50
            priority in setOf("high", "tinggi", "p2") -> 40
            priority in setOf("medium", "sedang", "normal", "p3") -> 20
            priority in setOf("low", "rendah", "p4") -> 10
            else -> 15
        }
        if ((if (net.gobes.billing.util.JsonRows.activeFlag(task, "is_emergency") == true) 1 else 0) == 1) rank += 40
        if (isOverdue(task)) rank += 30
        if (isResolved(task) || isCancelled(task)) rank = 0
        return rank
    }

    private fun priorityLabel(task: JSONObject): Pair<String, String> {
        val priority = str(task, "priority", "urgency", "level").lowercase()
        val emergency = priority in
            setOf("urgent", "darurat", "critical", "kritis", "p1") ||
            net.gobes.billing.util.JsonRows.activeFlag(task, "is_emergency") == true
        return when {
            isCancelled(task) -> "DIBATALKAN" to "#475569"
            isResolved(task) -> "SELESAI" to "#16A34A"
            // Terlambat + darurat dua-duanya tampil, tidak saling menelan.
            isOverdue(task) && emergency -> "TERLAMBAT • DARURAT" to "#DC2626"
            isOverdue(task) -> "TERLAMBAT" to "#DC2626"
            emergency -> "DARURAT" to "#DC2626"
            priority in setOf("high", "tinggi", "p2") -> "TINGGI" to "#EA580C"
            priority in setOf("low", "rendah", "p4") -> "RENDAH" to "#475569"
            priority in setOf("medium", "sedang", "normal", "p3") -> "SEDANG" to "#D97706"
            else -> "PRIORITAS BELUM TERBACA" to "#475569"
        }
    }

    /** Deep link tiket di luar daftar tampil: ambil per tiket. */
    private fun fetchAndSelectTicket(ticketId: Int) {
        if (ticketId <= 0 || !isAdded) return
        val scopeSnapshot =
            CustomerApplication.sessionManager.accountScopeKey()
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/tickets/$ticketId")
            }
            if (!isAdded ||
                CustomerApplication.sessionManager.accountScopeKey() !=
                    scopeSnapshot) return@launch
            val ticket = result.json?.optJSONObject("data")
                ?.optJSONObject("ticket")
                ?: result.json?.optJSONObject("data")
            if (result.ok && ticket != null &&
                (net.gobes.billing.util.JsonRows.strictId(ticket, "id")
                    ?: 0) == ticketId) {
                val copy = JSONObject(ticket.toString())
                copy.put("_bucket", "deep_link")
                tasks.removeAll {
                    (net.gobes.billing.util.JsonRows.strictId(it, "id")
                        ?: 0) == ticketId
                }
                tasks.add(0, copy)
                renderTasks()
                selectTask(copy)
            } else {
                toast("Tiket #$ticketId dari notifikasi belum bisa " +
                    "dibuka: " + result.message +
                    ". Tarik untuk muat ulang, lalu pilih tiketnya.")
            }
        }
    }

    private fun renderAll() {
        if (!isAdded) return
        val savedScrollY = scrollView?.scrollY ?: 0
        renderBanner()
        renderCounts()
        renderGpsLine()
        renderQueue()
        renderTasks()
        renderWorkspace()
        renderExtras()
        if (savedScrollY > 0) scrollView?.post { scrollView?.scrollTo(0, savedScrollY) }
    }

    private fun renderBanner() {
        val queueCount = store.queue().length()
        val parts = mutableListOf<String>()
        if (dataNote.isNotBlank()) parts.add(dataNote)
        if (partialBucketNote.isNotBlank()) parts.add(partialBucketNote)
        if (tasksSkipped > 0) parts.add(
            "⚠️ $tasksSkipped baris tugas belum terbaca dan tidak ditampilkan; daftar tugas sebagian. Tarik untuk muat ulang.")
        if (queueCount > 0) parts.add("📥 $queueCount kiriman antre saat terputus, akan dikirim saat server terhubung.")
        if (parts.isEmpty()) {
            tvBanner.visibility = View.GONE
        } else {
            tvBanner.visibility = View.VISIBLE
            tvBanner.text = parts.joinToString("\n")
        }
    }

    private fun renderCounts() {
        val stats = statsJson
        fun count(key: String, fallback: Int): Int =
            net.gobes.billing.util.JsonRows.strictCountInt(stats, key) ?: fallback
        val baru = count("baru", tasks.count { it.sStr("_bucket") == "baru" || (str(it, "status").lowercase() == "open" && (net.gobes.billing.util.JsonRows.strictId(it, "technician_id") ?: 0) <= 0) })
        val proses = count("proses", tasks.count { str(it, "status").lowercase() == "in_progress" })
        val selesai = count("selesai", tasks.count { isResolved(it) })
        val terlambat = count("terlambat", tasks.count { isOverdue(it) })
        val jadwal = count("jadwalHariIni", tasks.count { it.sStr("_bucket") == "jadwal" })
        val darurat = count("daruratAktif", emergencyItems.length())
        val countsPartial = listOf("baru","proses","selesai","terlambat","jadwalHariIni","daruratAktif")
            .any { net.gobes.billing.util.JsonRows.strictCountInt(stats, it) == null }
        tvCounts.text = (if (countsPartial) "Angka sebagian dari daftar tampil (total server belum terbaca)\n" else "") +
            "🆕 Baru: $baru   🔵 Proses: $proses\n" +
            "✅ Selesai: $selesai   🔴 Terlambat: $terlambat\n" +
            "🗓️ Jadwal hari ini: $jadwal   🚨 Darurat aktif: $darurat"
    }

    private fun renderQueue() {
        queueBox.removeAllViews()
        val queue = store.queue()
        if (queue.length() == 0) return
        val card = card("#451A03")
        val box = inner(card)
        val queueSkipped = (0 until queue.length())
            .count { queue.optJSONObject(it) == null }
        box.addView(tv("📥 Antrean Saat Terputus (menampilkan ${minOf(queue.length(), 10)} dari ${queue.length()})", 13.5f, Color.WHITE, bold = true))
        if (queueSkipped > 0) box.addView(tv(
            "⚠️ $queueSkipped baris antrean belum terbaca dan tidak ditampilkan.",
            12f, Color.parseColor("#FDE68A")))
        for (i in 0 until minOf(queue.length(), 10)) {
            val item = queue.optJSONObject(i) ?: continue
            val err = item.sStr("lastError")
            box.addView(
                tv(
                    "• " + item.sStr("label", "").trim()
                        .takeIf { it.isNotEmpty() && !it.equals("null", true) }
                        ?.let { it }?.let { label ->
                            label + " — " + (net.gobes.billing.util.JsonRows.strictLong(item, "createdAt") ?: 0L)
                                .takeIf { it > 0 }?.let { fmtTime(it) }
                                .let { it ?: "waktu tidak tercatat" }
                        }.let { it ?: "Kiriman antre — waktu tidak tercatat" } +
                        if (err.isNotBlank())
                            "\n  Terakhir gagal: ${indonesianQueueError(err)}" else "",
                    12f, Color.parseColor("#FDE68A")
                )
            )
            val opId = item.sStr("clientOpId")
            val payloadConflict = net.gobes.billing.util.JsonRows
                .strictBoolean(item, "payloadConflict") == true
            if (payloadConflict) {
                box.addView(tv(
                    "⚠️ Kiriman ditolak server (ID sama, isi berbeda) dan tidak akan terkirim ulang. Hapus antrean ini, lalu kirim ulang dari form agar ID klien baru.",
                    12f, Color.parseColor("#FCA5A5")))
            }
            if (opId.isNotEmpty() && !payloadConflict &&
                net.gobes.billing.util.JsonRows.strictBoolean(item, "blocked") == true) {
                box.addView(btn("🔁 Coba Lagi Antrean Ini", "#0D9488") {
                    if (store.unblockQueued(opId)) {
                        toast("Antrean dibuka blokirnya, dicoba kirim lagi")
                        loadAll()
                    } else toast("Gagal membuka blokir antrean di HP")
                    renderBanner(); renderQueue()
                })
            }
            if (opId.isNotEmpty()) {
                box.addView(btn("🗑️ Hapus Antrean Ini", "#7F1D1D") {
                    AlertDialog.Builder(requireContext())
                        .setTitle("Hapus antrean?")
                        .setMessage("Kiriman \"${item.sStr("label")}\" dibuang dan tidak akan dikirim ke server.")
                        .setPositiveButton("Hapus") { _, _ ->
                            store.removeQueued(opId)
                            renderBanner(); renderQueue()
                        }
                        .setNegativeButton("Batal", null)
                        .show()
                        .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                })
            }
        }
        box.addView(btn("📤 Sinkron Sekarang", "#D97706") { loadAll() })
        queueBox.addView(card)
    }

    private fun renderTasks() {
        taskListBox.removeAllViews()
        if (tasks.isEmpty()) {
            taskListBox.addView(
                tv(
                    if (tasksSkipped > 0)
                        "Semua baris tugas belum terbaca ($tasksSkipped baris); ini bukan berarti tidak ada tugas. Tarik untuk muat ulang."
                    else "Tidak ada tugas dari server saat ini.",
                    12.5f, Color.parseColor("#94A3B8")
                ).apply { setPaddingDp(0, 4, 0, 8) }
            )
            return
        }
        for (task in tasks) {
            val (label, color) = priorityLabel(task)
            val card = card()
            val box = inner(card)
            val taskId = net.gobes.billing.util.JsonRows.strictId(task, "id") ?: 0
            val general = isGeneralTask(task)
            val cancelled = isCancelled(task)
            val status = taskStatusLabel(task)
            box.addView(
                tv(
                    "● $label • ${ticketLabel(task)} • $status" +
                        " • Jenis: " + taskKindLabel(task),
                    12f, Color.parseColor(color), bold = true
                )
            )
            box.addView(
                tv(
                    if (general)
                        str(task, "subject", "title")
                            .ifEmpty { "Tugas Umum" }
                    else str(task, "customer_name", "name")
                        .ifEmpty { "Nama belum terbaca" },
                    15f, Color.WHITE, bold = true
                ).apply { setPaddingDp(0, 4, 0, 2) }
            )
            box.addView(
                tv(
                    (if (general) "" else
                        str(task, "subject", "title")
                            .ifEmpty { "Keluhan belum terbaca" } + "\n") +
                        str(task, "message", "description"),
                    12.5f, Color.parseColor("#CBD5E1")
                )
            )
            if (cancelled) {
                box.addView(tv(
                    "🚫 Tugas ini DIBATALKAN. Semua tombol aksi mati; " +
                        "detail hanya untuk dilihat. Bila ini keliru, " +
                        "hubungi admin.",
                    12.5f, Color.parseColor("#FCA5A5"), bold = true
                ).apply { setPaddingDp(0, 6, 0, 2) })
            }
            val created = parseTime(str(task, "created_at", "createdAt"))
            val sched = scheduleLine(task)
            box.addView(
                tv(
                    buildString {
                        if (general) {
                            val loc = str(task, "customer_address",
                                "address", "location", "lokasi")
                            if (loc.isNotEmpty())
                                append("📍 ").append(loc).append("\n")
                            append("🧰 Tugas umum tanpa pelanggan\n")
                        } else {
                            append("📍 ").append(
                                str(task, "customer_address", "address")
                                    .ifEmpty { "Alamat belum terbaca" })
                                .append("\n📞 ").append(
                                    str(task, "customer_phone", "phone")
                                        .ifEmpty { "Nomor belum terbaca" })
                                .append("\n")
                        }
                        append("🕐 Dibuat: ").append(
                            created?.let { fmtTime(it) }
                                ?: "tidak tersedia")
                        if (sched.isNotEmpty())
                            append("\n").append(sched)
                        append("\n🧭 ").append(distanceLabel(task))
                    },
                    12f, Color.parseColor("#94A3B8")
                ).apply { setPaddingDp(0, 6, 0, 4) }
            )
            // Tugas umum: tidak ada WA/Maps/chat pelanggan.
            // Tugas batal: tombol kontak mati.
            if (!general) {
                box.addView(
                    btnRow(
                        btn("🗺️ Maps", "#0D9488", !cancelled) {
                            openMaps(task)
                        },
                        btn("📞 Telepon WA", "#15803D", !cancelled) {
                            callWhatsApp(task)
                        },
                        btn("💬 WA", "#16A34A", !cancelled) {
                            openWhatsApp(task)
                        }
                    )
                )
            }
            box.addView(
                btn(
                    when {
                        taskId <= 0 -> "Nomor tiket belum terbaca — muat ulang"
                        cancelled -> "🚫 Dibatalkan — Lihat Detail"
                        (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) == taskId ->
                            "✔ Sedang Dikerjakan (Langkah 2)"
                        isFutureScheduled(task) ->
                            "🗓️ Terjadwal — Kerjakan Lebih Awal?"
                        else -> "🛠️ Kerjakan Tugas Ini"
                    },
                    "#2563EB",
                    taskId > 0
                ) { selectTask(task) }
            )
            taskListBox.addView(card)
        }
    }

    /** Draft barang konteks lama tidak boleh ikut ke tiket/pelanggan lain. */
    private fun resetGoodsDraftFields() {
        goodsConfirm.clear(); noGoodsDraft = false
        goodsNameDraft = ""; goodsQtyDraft = ""
        goodsConditionDraft = ""; goodsReceivedDraft = false
    }

    private fun selectTask(task: JSONObject, confirmedEarly: Boolean = false) {
        val taskId = net.gobes.billing.util.JsonRows.strictId(task, "id") ?: 0
        if (taskId <= 0) {
            // draft jangan memakai kunci 0: draft tiket lain yang
            // nomornya sama-sama belum terbaca tidak boleh tercampur.
            toast("Nomor tiket belum terbaca, tugas tidak bisa dikerjakan. Tarik untuk muat ulang.")
            return
        }
        // v187: tugas terjadwal masa depan diberi peringatan jelas
        // sebelum dikerjakan dini; teknisi tetap bisa lanjut bila
        // memang disepakati (konfirmasi eksplisit, bukan diam-diam).
        if (!confirmedEarly && isFutureScheduled(task)) {
            val at = taskScheduleMillis(task)
            AlertDialog.Builder(requireContext())
                .setTitle("🗓️ Tugas Terjadwal Masa Depan")
                .setMessage(
                    "${ticketLabel(task)} (${taskKindLabel(task)}) " +
                        "terjadwal " +
                        (at?.let { fmtTime(it) + " WIB" }
                            ?: "di masa depan") +
                        ". Belum waktunya dikerjakan/diselesaikan. " +
                        "Kerjakan lebih awal hanya bila sudah " +
                        "disepakati dengan admin/pelanggan.")
                .setPositiveButton("Ya, Kerjakan Lebih Awal") { _, _ ->
                    selectTask(task, confirmedEarly = true)
                }
                .setNegativeButton("Batal, Tunggu Jadwal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
            return
        }
        // Tugas batal tetap bisa dibuka untuk dilihat; ruang kerja
        // menampilkan banner batal dan semua aksi mati (v187).
        val sameTask = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) == (net.gobes.billing.util.JsonRows.strictId(task, "id") ?: 0) &&
            (net.gobes.billing.util.JsonRows.strictId(task, "id") ?: 0) > 0
        selectedTask = task
        selectedCustomer = JSONObject()
            .put("id", (net.gobes.billing.util.JsonRows.strictId(task, "customer_id") ?: 0))
            .put("name", str(task, "customer_name", "name"))
            .put("phone", str(task, "customer_phone", "phone"))
            .put("address", str(task, "customer_address", "address"))
            .put("pppoeUsername", str(task, "pppoeUsername", "pppoe_username", "pppoe"))
        dbl(task, "lat", "latitude", "customer_lat")?.let { selectedCustomer?.put("lat", it) }
        dbl(task, "lng", "longitude", "customer_lng")?.let { selectedCustomer?.put("lng", it) }
        if (!sameTask) {
            // Pelanggan/tiket berganti: nilai cek teknis pelanggan lama
            // tidak boleh ikut terkirim untuk pelanggan baru.
            lastRxDbm = null; lastSpeedDown = null; lastSpeedUp = null; lastSpeedPing = null
            warrantyText = null
            notesDraft = store.draft(draftKey("notes", taskId))
            // Nama penerima hanya dari ketikan teknisi untuk tiket ini;
            // tidak diisi sendiri dari nama pelanggan.
            receiverNameDraft = store.draft(draftKey("receiver", taskId))
                .ifEmpty { store.draft(draftKey("signer", taskId)) }
            workAcceptedDraft =
                store.draft(draftKey("accepted", taskId)) == "1"
            formStep = 0
            toolsLeftDraft = store.draft(draftKey("tools", taskId))
            warrantyDaysDraft = store.draft(draftKey("warranty", taskId))
            resetGoodsDraftFields()
            loadGoodsDraft(taskId)
            loadStockDraft(taskId)
            loadStandaloneDraft(); loadTransferDraft()
            restoreChecklist(taskId)
        }
        renderTasks()
        renderWorkspace()
        loadOpsCheck()
        loadChat()
        loadCustomerChat()
        showStep(1)
        toast(if (isCancelled(task))
            "${ticketLabel(task)} dibatalkan — detail hanya untuk dilihat."
        else "${ticketLabel(task)} dipilih. Lanjut Langkah 2: Kerjakan Tugas.")
    }

    private fun selectCustomer(customer: JSONObject) {
        val sameCustomer = selectedTask == null &&
            selectedCustomerId() == (net.gobes.billing.util.JsonRows.strictId(customer, "id") ?: 0) && (net.gobes.billing.util.JsonRows.strictId(customer, "id") ?: 0) > 0
        selectedCustomer = customer
        selectedTask = null
        if (!sameCustomer) {
            lastRxDbm = null; lastSpeedDown = null; lastSpeedUp = null; lastSpeedPing = null
            warrantyText = null
            notesDraft = ""; receiverNameDraft = ""
            resetGoodsDraftFields()
            workAcceptedDraft = false; formStep = 0
            toolsLeftDraft = ""; warrantyDaysDraft = ""
            materialQty.clear(); stockUsageDraft = null; stockReportClientId = ""; noMaterialReasonDraft = ""
            checklistStates.fill(false)
        }
        renderWorkspace()
        loadOpsCheck()
        loadChat()
        loadCustomerChat()
        showStep(1)
    }

    // ─── Cari pelanggan ──────────────────────────────────────────────────

    private fun searchCustomers(query: String) {
        searchBox.removeAllViews()
        searchBox.addView(tv("Mencari \"$query\"…", 12f, Color.parseColor("#94A3B8")))
        viewLifecycleOwner.lifecycleScope.launch {
            val encoded = URLEncoder.encode(query, "UTF-8")
            val found = withContext(Dispatchers.IO) {
                val foundRemote = TechOpsApi.get("/api/customer/app/tech/customers/search?q=$encoded&limit=30")
                if (foundRemote.ok) return@withContext dataArray(foundRemote) to ""
                if (foundRemote.code != 0 && !foundRemote.notImplemented) {
                    return@withContext JSONArray() to "Pencarian ditolak server: ${foundRemote.message}"
                }
                // Terputus/server lama: saring tugas yang sudah termuat + perangkat TR-069.
                val local = JSONArray()
                val q = query.lowercase()
                for (task in tasks) {
                    val hay = listOf(
                        str(task, "customer_name"), str(task, "customer_phone"),
                        str(task, "customer_address"), str(task, "pppoeUsername", "pppoe_username")
                    ).joinToString(" ").lowercase()
                    if (hay.contains(q)) {
                        local.put(
                            JSONObject()
                                .put("id", (net.gobes.billing.util.JsonRows.strictId(task, "customer_id") ?: 0))
                                .put("name", str(task, "customer_name"))
                                .put("phone", str(task, "customer_phone"))
                                .put("address", str(task, "customer_address"))
                                .put("pppoeUsername", str(task, "pppoeUsername", "pppoe_username"))
                        )
                    }
                }
                if (tr069Cache == null) {
                    val devices = TechOpsApi.get("/api/customer/app/tech/tr069/devices")
                    tr069Cache = if (devices.ok) dataArray(devices) else JSONArray()
                }
                val devices = tr069Cache ?: JSONArray()
                for (i in 0 until devices.length()) {
                    val device = devices.optJSONObject(i) ?: continue
                    val hay = listOf(
                        str(device, "customerName"), str(device, "customerPhone"),
                        str(device, "pppoeUsername"), str(device, "serialNumber"), str(device, "ssid")
                    ).joinToString(" ").lowercase()
                    if (hay.contains(q)) {
                        local.put(
                            JSONObject()
                                .put("id", (net.gobes.billing.util.JsonRows.strictId(device, "customerId") ?: net.gobes.billing.util.JsonRows.strictId(device, "customer_id") ?: 0))
                                .put("name", str(device, "customerName"))
                                .put("phone", str(device, "customerPhone"))
                                .put("address", str(device, "customerAddress", "address"))
                                .put("pppoeUsername", str(device, "pppoeUsername"))
                                .put("serialNumber", str(device, "serialNumber"))
                        )
                    }
                }
                local to "Terputus/server lama; hasil dari tugas & perangkat yang termuat di HP."
            }
            if (!isAdded) return@launch
            // Hasil pencarian lama tidak menimpa ketikan terbaru.
            if (::etSearch.isInitialized && etSearch.text.toString().trim() != query) return@launch
            searchBox.removeAllViews()
            if (found.second.isNotBlank()) {
                searchBox.addView(tv(found.second, 11.5f, Color.parseColor("#FDE68A")))
            }
            val searchSkipped = (0 until found.first.length())
                .count { found.first.optJSONObject(it) == null }
            searchBox.addView(tv(
                "Menampilkan ${minOf(found.first.length(), 20)} dari ${found.first.length()} hasil" +
                    (if (found.first.length() >= 30) " (batas server 30, persempit kata kunci)" else "") +
                    (if (searchSkipped > 0)
                        " • $searchSkipped baris hasil belum terbaca dan tidak ditampilkan" else ""),
                11.5f, Color.parseColor("#7DD3FC")))
            if (found.first.length() == 0) {
                searchBox.addView(
                    tv("Tidak ditemukan. Coba nama, nomor HP, PPPoE, atau SN lain.",
                        12.5f, Color.parseColor("#94A3B8"))
                )
                return@launch
            }
            for (i in 0 until minOf(found.first.length(), 20)) {
                val customer = found.first.optJSONObject(i) ?: continue
                val card = card()
                val box = inner(card)
                box.addView(
                    tv(
                        str(customer, "name", "customer_name", "customerName").ifEmpty { "Nama belum terbaca" },
                        14f, Color.WHITE, bold = true
                    )
                )
                box.addView(
                    tv(
                        "📞 " + str(customer, "phone", "customer_phone", "customerPhone").ifEmpty { "tidak tersedia" } +
                            "\n📍 " + str(customer, "address", "customer_address").ifEmpty { "tidak tersedia" } +
                            "\nPPPoE: " + str(customer, "pppoeUsername", "pppoe_username", "username").ifEmpty { "tidak tersedia" } +
                            (str(customer, "package_name").let { if (it.isEmpty()) "" else "\nPaket: $it" }) +
                            (str(customer, "odp_name").let { if (it.isEmpty()) "" else " • ODP: $it" }) +
                            (str(customer, "status").lowercase().let { st ->
                                if (st.isEmpty()) "" else "\nStatus: " + when (st) {
                                    "active", "aktif" -> "aktif"
                                    "suspended", "isolated", "isolir" -> "terisolir"
                                    "ditangguhkan", "deferred" -> "ditangguhkan"
                                    "inactive", "nonaktif" -> "nonaktif"
                                    else -> "belum terbaca"
                                } }) +
                            "\n🧭 " + distanceLabel(customer),
                        12f, Color.parseColor("#94A3B8")
                    )
                )
                box.addView(
                    btnRow(
                        btn("🗺️ Maps", "#0D9488") { openMaps(customer) },
                        btn("📞 Telepon WA", "#15803D") { callWhatsApp(customer) },
                        btn("💬 WA", "#16A34A") { openWhatsApp(customer) }
                    )
                )
                val customerIdOk =
                    (net.gobes.billing.util.JsonRows.strictId(customer, "id") ?: 0) > 0
                box.addView(btn(
                    if (customerIdOk) "🛠️ Pilih Pelanggan Ini"
                    else "ID pelanggan belum terbaca — muat ulang",
                    "#2563EB", customerIdOk) { selectCustomer(customer) })
                searchBox.addView(card)
            }
        }
    }

    private fun openMaps(obj: JSONObject) {
        if (isGeneralTask(obj) || selectedIsGeneral()) {
            toast("Tugas umum tanpa pelanggan — Maps pelanggan tidak berlaku.")
            return
        }
        val lat = dbl(obj, "lat", "latitude", "customer_lat", "customer_latitude")
        val lng = dbl(obj, "lng", "longitude", "customer_lng", "customer_longitude")
        val name = net.gobes.billing.data.pref.SessionManager.cleanDisplayName(str(obj, "customer_name", "name", "customerName")).ifEmpty { "Nama belum terbaca" }
        val uri = if (lat != null && lng != null) {
            Uri.parse("geo:$lat,$lng?q=$lat,$lng(${URLEncoder.encode(name, "UTF-8")})")
        } else {
            val address = str(obj, "customer_address", "address")
            if (address.isBlank()) {
                toast("Alamat & koordinat tidak tersedia, Maps tidak bisa dibuka")
                return
            }
            Uri.parse("geo:0,0?q=" + URLEncoder.encode(address, "UTF-8"))
        }
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
            toast("Aplikasi Maps tidak ditemukan")
        }
    }

    private fun callWhatsApp(obj: JSONObject) {
        if (isGeneralTask(obj) || selectedIsGeneral()) {
            toast("Tugas umum tanpa pelanggan — tidak ada WhatsApp pelanggan.")
            return
        }
        val name = net.gobes.billing.data.pref.SessionManager.cleanDisplayName(str(obj, "customer_name", "name", "customerName")).ifEmpty { "Nama belum terbaca" }
        val techName = CustomerApplication.sessionManager.getCustomerName().ifEmpty { "Teknisi" }
        WhatsAppCall.call(
            this,
            str(obj, "customer_phone", "phone", "customerPhone"),
            name,
            net.gobes.billing.util.SapaanPelanggan.ensure(name, "Saya $techName dari Tim Teknisi GobesNet. " +
                "Apakah saat ini dapat dikunjungi untuk pengecekan?", "gangguan")
        ) { permissions -> whatsAppCallPermissionLauncher.launch(permissions) }
    }

    private fun openWhatsApp(obj: JSONObject) {
        if (isGeneralTask(obj) || selectedIsGeneral()) {
            toast("Tugas umum tanpa pelanggan — tidak ada WhatsApp pelanggan.")
            return
        }
        val raw = str(obj, "customer_phone", "phone", "customerPhone")
        var phone = raw.replace(Regex("[^0-9]"), "")
        if (phone.isBlank()) {
            toast("Nomor WhatsApp tidak tersedia")
            return
        }
        if (phone.startsWith("0")) phone = "62" + phone.substring(1)
        val techName = CustomerApplication.sessionManager.getCustomerName().ifEmpty { "Teknisi" }
        val name = net.gobes.billing.data.pref.SessionManager.cleanDisplayName(str(obj, "customer_name", "name", "customerName")).ifEmpty { "Nama belum terbaca" }
        val msg = net.gobes.billing.util.SapaanPelanggan.ensure(name, "Saya $techName dari Tim Teknisi GobesNet. " +
            "Apakah saat ini dapat dikunjungi untuk pengecekan?", "gangguan")
        try {
            startActivity(
                Intent(
                    Intent.ACTION_VIEW,
                    Uri.parse("https://wa.me/$phone?text=" + URLEncoder.encode(msg, "UTF-8"))
                )
            )
        } catch (_: Exception) {
            toast("Aplikasi WhatsApp tidak ditemukan")
        }
    }

    // ─── Ruang kerja kunjungan ───────────────────────────────────────────

    private val sopChecklistItems = listOf(
        "Kabel dropcore & konektor diperiksa / diganti bila rusak",
        "Redaman RX dicek dan dalam batas wajar",
        // Label WAJIB sama persis SOP server (utils/techSopChecklist.js):
        // beda satu kata = server menolak selesai + item dobel di layar
        // saat template server digabung (audit akhir v162).
        "Modem/ONU online, lampu PON/LOS normal",
        "PPPoE terhubung, IP didapat",
        "WiFi SSID & password sesuai permintaan pelanggan",
        "Internet dites di HP pelanggan (browsing / speed test)",
        "Kabel dirapikan, ODP ditutup kembali",
        "Pelanggan diberi tahu hasil & cara lapor bila gangguan lagi"
    )
    // Alias label APK lama -> label baku server, agar draft/cache
    // lama tidak jadi item dobel / centang hilang sesudah update.
    private fun canonicalChecklistLabel(label: String): String = when (label.trim()) {
        "Modem/ONU terhubung, lampu PON/LOS normal" ->
            "Modem/ONU online, lampu PON/LOS normal"
        "WiFi SSID & kata sandi sesuai permintaan pelanggan" ->
            "WiFi SSID & password sesuai permintaan pelanggan"
        else -> label.trim()
    }
    private var checklistItems: List<String> = sopChecklistItems
    private val checklistStates = mutableListOf<Boolean>().apply {
        repeat(sopChecklistItems.size) { add(false) }
    }
    private var checklistTemplateTicketId = 0
    private var checklistTemplateState = "unknown" // unknown|loading|cached|loaded
    private var checklistTemplateCachedAt = 0L
    private fun checklistTemplateUsable(): Boolean =
        checklistTemplateState == "loaded" || checklistTemplateState == "cached"
    private var checklistTemplateScope = ""

    // Draft checklist/chat per akun + tiket, tersimpan di perangkat.
    private fun draftKey(kind: String, ticketId: Int): String =
        kind + "_" + CustomerApplication.sessionManager.accountScopeKey() + "_" + ticketId

    private fun restoreChecklist(ticketId: Int) {
        checklistTemplateState = if (ticketId > 0) "loading" else "loaded"
        // Tugas umum: checklist HANYA dari server (umum 5), jangan
        // tampilkan SOP keluhan 8 sambil menunggu template.
        checklistItems = if (selectedIsGeneral()) emptyList()
            else sopChecklistItems
        checklistStates.clear()
        repeat(checklistItems.size) { checklistStates.add(false) }
        val saved = if (ticketId > 0) store.draft(draftKey("checklist", ticketId)) else ""
        applyChecklistDraft(saved)
        if (ticketId > 0) loadChecklistTemplate(ticketId)
    }

    private fun applyChecklistDraft(saved: String) {
        if (saved.trim().startsWith("{")) {
            try {
                val obj = JSONObject(saved)
                checklistItems.indices.forEach { i ->
                    val label = checklistItems[i]
                    val legacy = when (label) {
                        "Modem/ONU online, lampu PON/LOS normal" ->
                            "Modem/ONU terhubung, lampu PON/LOS normal"
                        "WiFi SSID & password sesuai permintaan pelanggan" ->
                            "WiFi SSID & kata sandi sesuai permintaan pelanggan"
                        else -> label
                    }
                    checklistStates[i] =
                        net.gobes.billing.util.JsonRows.strictBoolean(
                            obj, label) == true ||
                        net.gobes.billing.util.JsonRows.strictBoolean(
                            obj, legacy) == true
                }
                return
            } catch (_: Exception) { }
        }
        // Draft lama "1010" urutan SOP.
        checklistItems.indices.forEach { i ->
            checklistStates[i] = saved.getOrNull(i) == '1'
        }
    }

    /** Template ekstra admin wajib gabungan SOP. Belum terbaca =
     *  blokir simpan/selesai, bukan diam-diam SOP saja. */
    private fun loadChecklistTemplate(ticketId: Int) {
        checklistTemplateTicketId = ticketId
        val scope = CustomerApplication.sessionManager.accountScopeKey()
        checklistTemplateScope = scope
        checklistTemplateState = "loading"
        checklistTemplateCachedAt = 0L
        // Cache label per akun+tiket agar offline tetap tahu ekstra.
        // Audit 16 #5: cache valid akun+tiket = state cached dan
        // boleh lanjut/simpan/selesai offline; server validasi
        // final saat sync. Format baru metadata {labels,cachedAt,
        // ticketId,scope}; array lama tetap diterima (kunci draft
        // sudah ter-scope akun+tiket, waktu tidak tercatat).
        val cached = store.draft(draftKey("checklist_template", ticketId))
        if (cached.isNotBlank()) {
            try {
                var labels: List<String>? = null
                var cachedAt = 0L
                // Audit 21 #1: cache menyimpan label template
                // (SOP + ekstra admin) DAN status centang tersimpan
                // server, bukan checklist tersimpan yang kosong
                // pada tiket baru.
                var savedStates = emptyMap<String, Boolean>()
                if (cached.trim().startsWith("{")) {
                    val meta = JSONObject(cached)
                    val metaTicket = net.gobes.billing.util.JsonRows
                        .strictId(meta, "ticketId") ?: 0
                    val metaScope = (meta.opt("scope") as? String).orEmpty()
                    if (metaTicket == ticketId && metaScope == scope) {
                        val arr = meta.optJSONArray("labels")
                        if (arr != null) {
                            val parsed = (0 until arr.length()).mapNotNull {
                                (arr.opt(it) as? String)?.trim()
                                    ?.takeIf { l -> l.isNotEmpty() } }
                            if (parsed.size == arr.length()) {
                                labels = parsed
                                cachedAt = net.gobes.billing.util.JsonRows
                                    .strictLong(meta, "cachedAt") ?: 0L
                                val savedObj = meta.optJSONObject("savedStates")
                                if (savedObj != null) {
                                    val parsedSaved = mutableMapOf<String, Boolean>()
                                    var savedRusak = false
                                    val keys = savedObj.keys()
                                    while (keys.hasNext()) {
                                        val k = keys.next()
                                        val v = net.gobes.billing.util.JsonRows
                                            .strictBoolean(savedObj, k)
                                        if (k.isBlank() || v == null) {
                                            savedRusak = true; break
                                        }
                                        parsedSaved[k.trim()] = v
                                    }
                                    if (!savedRusak) savedStates = parsedSaved
                                }
                            }
                        }
                    }
                } else {
                    val arr = JSONArray(cached)
                    val parsed = (0 until arr.length()).mapNotNull {
                        (arr.opt(it) as? String)?.trim()?.takeIf { l -> l.isNotEmpty() } }
                    if (parsed.size == arr.length()) labels = parsed
                }
                // Cache label kosong = sisa bug lama (template
                // selalu berisi SOP); jangan dianggap valid.
                // Cache lama tugas umum bisa berisi gabungan SOP;
                // saring SOP keluhan agar yang tampil checklist umum.
                val usableLabels = if (selectedIsGeneral())
                    labels?.map { canonicalChecklistLabel(it) }
                        ?.filterNot { it in sopChecklistItems }
                        ?.distinct()
                else labels
                if (!usableLabels.isNullOrEmpty()) {
                    val previous = checklistItems.zip(checklistStates).toMap()
                    checklistItems = if (selectedIsGeneral()) usableLabels
                        else (sopChecklistItems + usableLabels)
                            .map { canonicalChecklistLabel(it) }.distinct()
                    checklistStates.clear()
                    checklistItems.forEach {
                        checklistStates.add(
                            savedStates[it] ?: (previous[it] == true)) }
                    // Draft lokal hanya menimpa bila benar ada;
                    // draft kosong tidak menghapus centang server.
                    val draft = store.draft(draftKey("checklist", ticketId))
                    if (draft.isNotBlank()) applyChecklistDraft(draft)
                    checklistTemplateState = "cached"
                    checklistTemplateCachedAt = cachedAt
                }
            } catch (_: Exception) {}
        }
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/tickets/$ticketId/checklist")
            }
            if (!isAdded || checklistTemplateTicketId != ticketId ||
                checklistTemplateScope != scope ||
                CustomerApplication.sessionManager.accountScopeKey() != scope ||
                (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) != ticketId) {
                return@launch
            }
            // Audit 21 #1: server mengirim data.template
            // (SOP + ekstra admin wajib) dan data.checklist
            // (status centang tersimpan; KOSONG pada tiket baru).
            // Dulu APK membaca data.checklist sebagai template
            // sehingga label ekstra admin tidak pernah tampil
            // dan cache ikut kosong, lalu server menolak selesai.
            val dataObj = if (result.ok)
                result.json?.optJSONObject("data") else null
            val templateArr = dataObj?.optJSONArray("template")
                ?: result.json?.optJSONArray("template")
            val savedArr = dataObj?.optJSONArray("checklist")
                ?: result.json?.optJSONArray("checklist")
            // Server lama tanpa template: checklist tersimpan
            // dipakai sebagai template (kompatibilitas), tetapi
            // template eksplisit selalu menang.
            val arr = templateArr ?: savedArr
            if (arr == null) {
                if (checklistTemplateState != "cached")
                    checklistTemplateState = "unknown"
                renderWorkspacePreservingScroll()
                return@launch
            }
            val labels = mutableListOf<String>()
            var rusak = false
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i)
                val rawLabel = obj?.opt("label")
                if (rawLabel !is String || rawLabel.trim().isEmpty()) { rusak = true; break }
                val label = rawLabel.trim()
                if (label !in labels) labels.add(label)
            }
            // Status centang tersimpan per label.
            val savedStates = mutableMapOf<String, Boolean>()
            if (!rusak && savedArr != null) {
                for (i in 0 until savedArr.length()) {
                    val obj = savedArr.optJSONObject(i)
                    val rawLabel = obj?.opt("label")
                    if (rawLabel !is String || rawLabel.trim().isEmpty()) {
                        rusak = true; break
                    }
                    val done = if (obj.has("done"))
                        net.gobes.billing.util.JsonRows
                            .strictBoolean(obj, "done")
                    else false
                    if (done == null) { rusak = true; break }
                    savedStates[rawLabel.trim()] = done
                }
            }
            if (rusak) {
                if (checklistTemplateState != "cached")
                    checklistTemplateState = "unknown"
                renderWorkspacePreservingScroll()
                return@launch
            }
            // v187: template server dipakai PERSIS sesuai jenis
            // tugas (umum 5 / keluhan 8 + ekstra admin). Menggabung
            // SOP lokal menelan checklist umum jadi 8+. Hanya
            // server lama tanpa template (checklist tersimpan)
            // yang digabung SOP, dan itu pun bukan tugas umum.
            val mergedLabels = if (templateArr != null ||
                    selectedIsGeneral())
                labels.map { canonicalChecklistLabel(it) }.distinct()
            else (sopChecklistItems + labels)
                .map { canonicalChecklistLabel(it) }.distinct()
            checklistTemplateState = "loaded"
            checklistTemplateCachedAt = System.currentTimeMillis()
            store.putDraft(draftKey("checklist_template", ticketId),
                JSONObject().put("labels", JSONArray(mergedLabels))
                    .put("savedStates", JSONObject().apply {
                        savedStates.forEach { (k, v) -> put(k, v) } })
                    .put("cachedAt", checklistTemplateCachedAt)
                    .put("ticketId", ticketId).put("scope", scope)
                    .toString())
            val previous = checklistItems.zip(checklistStates).toMap()
            checklistItems = mergedLabels
            checklistStates.clear()
            checklistItems.forEach {
                checklistStates.add(savedStates[it] ?: (previous[it] == true)) }
            // Draft lokal (centang belum sinkron) menang, tetapi
            // draft kosong tidak menghapus centang tersimpan.
            val draft = store.draft(draftKey("checklist", ticketId))
            if (draft.isNotBlank()) applyChecklistDraft(draft)
            renderWorkspacePreservingScroll()
        }
    }

    private fun saveChecklist() {
        val tid = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        if (tid <= 0) return
        val obj = JSONObject()
        checklistItems.forEachIndexed { i, label -> obj.put(label, checklistStates[i]) }
        store.putDraft(draftKey("checklist", tid), obj.toString())
    }

    private fun bindChatDraft(field: android.widget.EditText, kind: String) {
        val tid = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        // Tanpa nomor tiket draft tidak disimpan: kunci 0 akan
        // mencampur draft chat antar pelanggan/tiket.
        if (tid <= 0) return
        val key = draftKey(kind, tid)
        val saved = store.draft(key)
        if (saved.isNotEmpty() && field.text.isNullOrEmpty()) {
            field.setText(saved)
            field.setSelection(field.text.length)
        }
        field.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                store.putDraft(key, s?.toString() ?: "")
            }
            override fun afterTextChanged(s: Editable?) {}
        })
    }
    private val materialQty = mutableMapOf<String, String>()
    private val standaloneStockQty = mutableMapOf<String, String>()
    private val holdingQty = mutableMapOf<String, String>() // ambil/kembalikan bawaan
    private var stockUsageDraft: String? = null // used|none, wajib dipilih
    private var stockReportClientId = ""
    private var noMaterialReasonDraft = ""
    private fun saveStockDraft() {
        val tid = net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0
        if (tid <= 0) return
        if (stockReportClientId.isBlank()) stockReportClientId = newClientId()
        val obj = JSONObject()
            .put("usage", stockUsageDraft ?: "")
            .put("reason", noMaterialReasonDraft)
            .put("clientId", stockReportClientId)
            .put("qty", JSONObject(materialQty as Map<*, *>))
            .put("goodsName", goodsNameDraft).put("goodsQty", goodsQtyDraft)
            .put("goodsCondition", goodsConditionDraft)
            .put("goodsReceived", goodsReceivedDraft)
        store.putDraft(draftKey("stockdraft", tid), obj.toString())
    }
    private fun loadStockDraft(ticketId: Int) {
        materialQty.clear(); stockUsageDraft = null
        stockReportClientId = ""; noMaterialReasonDraft = ""
        if (ticketId <= 0) return
        try {
            val raw = store.draft(draftKey("stockdraft", ticketId))
            if (raw.isBlank()) return
            val obj = JSONObject(raw)
            stockUsageDraft = obj.sStr("usage").takeIf { it == "used" || it == "none" }
            noMaterialReasonDraft = obj.sStr("reason")
            stockReportClientId = obj.sStr("clientId")
            val qty = obj.optJSONObject("qty")
            qty?.keys()?.forEach { k ->
                (qty.opt(k) as? String)?.let { materialQty[k] = it } }
            goodsNameDraft = obj.sStr("goodsName")
            goodsQtyDraft = obj.sStr("goodsQty")
            goodsConditionDraft = obj.sStr("goodsCondition")
                .takeIf { it == "baik" || it == "rusak" } ?: "baik"
            goodsReceivedDraft =
                net.gobes.billing.util.JsonRows.strictBoolean(obj, "goodsReceived") == true
        } catch (_: Exception) {}
    }
    private fun scopeDraftKey(kind: String): String =
        kind + "_" + CustomerApplication.sessionManager.accountScopeKey()
    private fun saveStandaloneDraft() {
        if (standaloneStockReportClientId.isBlank())
            standaloneStockReportClientId = newClientId()
        val obj = JSONObject()
            .put("purpose", standaloneStockPurposeDraft)
            .put("clientId", standaloneStockReportClientId)
            .put("qty", JSONObject(standaloneStockQty as Map<*, *>))
            .put("holdingQty", JSONObject(holdingQty as Map<*, *>))
        store.putDraft(scopeDraftKey("standalonestock"), obj.toString())
    }
    private fun loadStandaloneDraft() {
        try {
            val raw = store.draft(scopeDraftKey("standalonestock"))
            if (raw.isBlank()) return
            val obj = JSONObject(raw)
            standaloneStockPurposeDraft = obj.sStr("purpose")
            standaloneStockReportClientId = obj.sStr("clientId")
            obj.optJSONObject("qty")?.keys()?.forEach { k ->
                (obj.optJSONObject("qty")?.opt(k) as? String)
                    ?.let { standaloneStockQty[k] = it } }
            obj.optJSONObject("holdingQty")?.keys()?.forEach { k ->
                (obj.optJSONObject("holdingQty")?.opt(k) as? String)
                    ?.let { holdingQty[k] = it } }
        } catch (_: Exception) {}
    }
    private fun saveTransferDraft() {
        if (stockTransferClientId.isBlank()) stockTransferClientId = newClientId()
        val obj = JSONObject()
            .put("receiverId", stockTransferReceiverId)
            .put("note", stockTransferNoteDraft)
            .put("clientId", stockTransferClientId)
            .put("qty", JSONObject(stockTransferQty as Map<*, *>))
            .put("decision", JSONObject(stockTransferDecisionNote as Map<*, *>))
        store.putDraft(scopeDraftKey("stocktransfer"), obj.toString())
    }
    private fun loadTransferDraft() {
        try {
            val raw = store.draft(scopeDraftKey("stocktransfer"))
            if (raw.isBlank()) return
            val obj = JSONObject(raw)
            stockTransferReceiverId =
                net.gobes.billing.util.JsonRows.strictId(obj, "receiverId") ?: 0
            stockTransferNoteDraft = obj.sStr("note")
            stockTransferClientId = obj.sStr("clientId")
            obj.optJSONObject("qty")?.keys()?.forEach { k ->
                (obj.optJSONObject("qty")?.opt(k) as? String)
                    ?.let { stockTransferQty[k] = it } }
            obj.optJSONObject("decision")?.keys()?.forEach { k ->
                (obj.optJSONObject("decision")?.opt(k) as? String)
                    ?.let { stockTransferDecisionNote[k] = it } }
        } catch (_: Exception) {}
    }

    private fun travelState(): JSONObject {
        val id = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        if (id <= 0) return JSONObject()
        return store.travel(id)
    }

    private fun timerLabel(): String {
        val travel = travelState()
        val workStart = (net.gobes.billing.util.JsonRows.strictLong(travel, "workStartAt") ?: 0L)
        val arrived = (net.gobes.billing.util.JsonRows.strictLong(travel, "arrivedAt") ?: 0L)
        val departed = (net.gobes.billing.util.JsonRows.strictLong(travel, "departedAt") ?: 0L)
        val finished = (net.gobes.billing.util.JsonRows.strictLong(travel, "finishedAt") ?: 0L)
        val now = System.currentTimeMillis()
        return when {
            finished > 0 && workStart > 0 -> "⏱️ Selesai dalam " + fmtDuration(finished - workStart)
            workStart > 0 -> "⏱️ Pengerjaan " + fmtDuration(now - workStart)
            arrived > 0 -> "📍 Sudah sampai (" + fmtDuration(now - arrived) + ")"
            departed > 0 -> "🚗 Perjalanan " + fmtDuration(now - departed)
            else -> "⏱️ Timer belum berjalan"
        }
    }

    private fun renderWorkspacePreservingScroll() {
        val y = scrollView?.scrollY ?: 0
        renderWorkspace()
        scrollView?.post { scrollView?.scrollTo(0, y) }
    }

    private fun saveGoodsDraft() {
        val tid = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        if (tid <= 0) return
        val arr = JSONArray()
        goodsConfirm.forEach { g -> arr.put(JSONObject().put("name", g.name).put("qty", g.qty)
            .put("condition", g.condition).put("received", g.received)) }
        store.putDraft(draftKey("goods", tid), arr.toString())
        store.putDraft(draftKey("nogoods", tid), if (noGoodsDraft) "1" else "")
    }
    private fun loadGoodsDraft(taskId: Int) {
        goodsConfirm.clear()
        if (taskId <= 0) return
        goodsNameDraft = ""; goodsQtyDraft = ""
        goodsConditionDraft = ""; goodsReceivedDraft = false
        noGoodsDraft = store.draft(draftKey("nogoods", taskId)) == "1"
        try {
            val arr = JSONArray(store.draft(draftKey("goods", taskId)).ifEmpty { "[]" })
            for (i in 0 until arr.length()) { val o = arr.optJSONObject(i) ?: continue
                val nm = o.sStr("name").trim()
                val q = net.gobes.billing.util.JsonRows.strictCountInt(o, "qty")
                val cond = o.sStr("condition").trim().lowercase()
                if (nm.isEmpty() || q == null || q <= 0 ||
                    cond !in setOf("baik", "rusak")) continue
                goodsConfirm.add(GoodsConfirm(nm, q, cond,
                    (net.gobes.billing.util.JsonRows.strictBoolean(o, "received") == true))) }
        } catch (_: Exception) {}
    }

    /** Kekurangan satu langkah formulir; kosong = boleh Lanjut. */
    private fun formStepMissing(step: Int): List<String> = when (step) {
        0 -> when {
            goodsConfirm.isEmpty() && !noGoodsDraft ->
                listOf("isi konfirmasi barang atau centang tidak ada barang")
            goodsConfirm.any { !it.received } -> listOf("centang barang diterima")
            // Tugas umum tanpa pelanggan: nama penerima tidak dipaksa.
            receiverNameDraft.isBlank() && !selectedIsGeneral() ->
                listOf("nama penerima barang")
            else -> emptyList()
        }
        1 -> if (!checklistTemplateUsable() &&
                (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) > 0)
            listOf("template checklist server belum terbaca, muat ulang dulu")
        else checklistStates.count { !it }.let {
            if (it > 0) listOf("$it checklist belum dicentang") else emptyList()
        }
        2 -> when {
            stockUsageDraft == null -> listOf("pilih ada bahan terpakai / tidak pakai bahan")
            stockUsageDraft == "used" &&
                materialQty.values.none { (it.toIntOrNull() ?: 0) > 0 } ->
                listOf("isi jumlah bahan terpakai")
            stockUsageDraft == "none" && noMaterialReasonDraft.trim().length < 10 ->
                listOf("alasan tidak pakai bahan minimal 10 karakter")
            else -> emptyList()
        }
        else -> emptyList()
    }

    private fun goFormStep(step: Int) {
        val target = step.coerceIn(0, formStepNames.lastIndex)
        // Tab tidak boleh melompat melewati validasi: maju hanya bila
        // semua langkah sebelumnya lengkap; mundur selalu boleh.
        if (target > formStep) {
            for (s in formStep until target) {
                val missing = formStepMissing(s)
                if (missing.isNotEmpty()) {
                    toast("Selesaikan langkah ${formStepNames[s]} dulu: " +
                        missing.joinToString(", "))
                    if (s != formStep) {
                        formStep = s
                        renderWorkspace()
                    }
                    return
                }
            }
        }
        formStep = target
        renderWorkspace()
        // Gulir ke awal ruang kerja agar langkah baru terlihat dari atas.
        val sv = scrollView ?: return
        sv.post {
            if (!::workspaceBox.isInitialized) return@post
            val loc = IntArray(2); workspaceBox.getLocationOnScreen(loc)
            val svLoc = IntArray(2); sv.getLocationOnScreen(svLoc)
            sv.smoothScrollTo(0, (sv.scrollY + loc[1] - svLoc[1]).coerceAtLeast(0))
        }
    }

    /** Tab langkah formulir: Barang | Checklist | Stok | Selesai. */
    private fun formStepTabs(): LinearLayout {
        val row = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.HORIZONTAL
            setPaddingDp(0, 14, 0, 2)
        }
        formStepNames.forEachIndexed { index, name ->
            val active = index == formStep
            val done = index < formStep && formStepMissing(index).isEmpty()
            row.addView(btnCompact(
                (if (done) "✔ " else "${index + 1}. ") + name,
                if (active) "#2563EB" else "#334155"
            ) { goFormStep(index) }.apply {
                layoutParams = LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
                ).apply { setMarginsDp(3, 4, 3, 4) }
                textSize = 13.5f
            })
        }
        return row
    }

    /** Navigasi bawah formulir: Kembali + Lanjut ringkas, rapi. */
    private fun formStepBottomNav(): LinearLayout {
        val row = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.HORIZONTAL
            setPaddingDp(0, 14, 0, 2)
        }
        row.addView(btnCompact("‹ Kembali", "#334155", enabled = formStep > 0) {
            goFormStep(formStep - 1)
        }.apply {
            layoutParams = LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
            ).apply { setMarginsDp(3, 4, 3, 4) }
        })
        if (formStep < formStepNames.lastIndex) {
            row.addView(btnCompact(
                "Lanjut: ${formStepNames[formStep + 1]} ›", "#2563EB"
            ) {
                val missing = formStepMissing(formStep)
                if (missing.isNotEmpty()) {
                    toast("Belum lengkap: " + missing.joinToString(", "))
                } else {
                    goFormStep(formStep + 1)
                }
            }.apply {
                layoutParams = LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
                ).apply { setMarginsDp(3, 4, 3, 4) }
            })
        }
        return row
    }

    private fun renderWorkspace() {
        if (!::workspaceBox.isInitialized || !isAdded) return
        workspaceBox.removeAllViews()
        val ctx = requireContext()
        if (selectedTask == null && selectedCustomer == null) {
            workspaceBox.addView(
                tv(
                    "Belum ada tugas dipilih. Kembali ke Langkah 1, pilih tugasnya dulu. Jadwal, perjalanan, konfirmasi barang, " +
                        "checklist, stok, catatan, dan penerimaan pekerjaan akan muncul di sini.",
                    12.5f, Color.parseColor("#94A3B8")
                ).apply { setPaddingDp(0, 4, 0, 8) }
            )
            workspaceBox.addView(btn("⬅️ Ke Langkah 1: Pilih Tugas", "#2563EB") { showStep(0) })
            return
        }

        val card = card()
        val box = inner(card)
        val taskId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        val general = selectedIsGeneral()
        val cancelled = selectedTask?.let { isCancelled(it) } == true
        box.addView(
            tv(
                (when {
                    taskId > 0 -> "Tiket #$taskId • "
                    selectedTask != null -> "Tiket nomor belum terbaca • "
                    else -> ""
                }) + selectedName().ifEmpty { "Nama belum terbaca" } +
                    if (selectedTask != null)
                        "\nJenis: " + taskKindLabel(selectedTask) +
                            " • " + taskStatusLabel(selectedTask!!)
                    else "",
                16f, Color.WHITE, bold = true
            )
        )
        box.addView(
            tv(
                if (general) {
                    // Tugas umum tanpa pelanggan: tanpa nomor/PPPoE,
                    // lokasi hanya bila server mengirimnya.
                    buildString {
                        val loc = selectedAddress().ifEmpty {
                            str(selectedTask, "location", "lokasi") }
                        if (loc.isNotEmpty())
                            append("📍 ").append(loc).append("\n")
                        append("🧰 Tugas umum tanpa pelanggan")
                        val desc = str(selectedTask, "message",
                            "description")
                        if (desc.isNotEmpty())
                            append("\n").append(desc)
                        append("\n🧭 ").append(
                            distanceLabel(selectedTask))
                    }
                } else
                    "📍 " + selectedAddress().ifEmpty { "Alamat belum terbaca" } +
                        "\n📞 " + selectedPhone().ifEmpty { "Nomor belum terbaca" } +
                        "\nPPPoE: " + selectedPppoe().ifEmpty { "tidak tersedia" } +
                        "\n🧭 " + distanceLabel(selectedCustomer ?: selectedTask),
                12.5f, Color.parseColor("#CBD5E1")
            ).apply { setPaddingDp(0, 4, 0, 6) }
        )
        val schedLine = scheduleLine(selectedTask)
        if (schedLine.isNotEmpty()) {
            box.addView(tv(schedLine, 12.5f,
                Color.parseColor(
                    if (isFutureScheduled(selectedTask)) "#FBBF24"
                    else "#7DD3FC"), bold = true)
                .apply { setPaddingDp(0, 2, 0, 6) })
        }
        val finished = str(selectedTask, "status").lowercase()
            .replace('-', '_').replace(' ', '_') in
            setOf("resolved", "closed", "done", "completed",
                "selesai", "ditutup")
        if (finished && !cancelled) {
            // v188: tiket selesai read-only; form tidak hidup
            // lagi agar tidak diisi ulang lalu ditolak server.
            box.addView(tv(
                "✅ TUGAS SUDAH SELESAI\nTugas ini sudah selesai " +
                    "dan tidak bisa diubah lagi. Detail di atas " +
                    "hanya untuk dilihat. Kendala berulang = " +
                    "tiket baru lewat admin/pool.",
                14f, Color.parseColor("#4ADE80"), bold = true)
                .apply { setPaddingDp(0, 10, 0, 6) })
            box.addView(btn("⬅️ Kembali ke Langkah 1: Pilih Tugas",
                "#2563EB") { showStep(0) })
            workspaceBox.addView(card)
            return
        }
        if (cancelled) {
            // v187: tiket batal tampil batal, semua aksi mati.
            box.addView(tv(
                "🚫 TUGAS DIBATALKAN\nTugas ini sudah dibatalkan " +
                    "dan tidak bisa dikerjakan, diambil, atau " +
                    "diselesaikan. Detail di atas hanya untuk " +
                    "dilihat. Bila pembatalan ini keliru, hubungi admin.",
                14f, Color.parseColor("#FCA5A5"), bold = true)
                .apply { setPaddingDp(0, 10, 0, 6) })
            box.addView(btn("⬅️ Kembali ke Langkah 1: Pilih Tugas",
                "#2563EB") { showStep(0) })
            workspaceBox.addView(card)
            return
        }
        // Tugas umum: tombol WA/Maps/chat pelanggan disembunyikan.
        if (!general) {
            val contactTarget = selectedCustomer ?: selectedTask
                ?: JSONObject()
            box.addView(
                btnRow(
                    btn("🗺️ Maps", "#0D9488") { openMaps(contactTarget) },
                    btn("📞 Telepon WA", "#15803D") {
                        callWhatsApp(contactTarget)
                    },
                    btn("💬 WA", "#16A34A") { openWhatsApp(contactTarget) }
                )
            )
        }

        // Tiket pool wajib diambil dulu; pelanggan tanpa tiket dibuatkan tiket.
        // Server menolak event/foto/selesai untuk tiket bukan milik teknisi.
        if (taskId > 0 && !selectedTaskOwned() && !isResolved(selectedTask ?: JSONObject())) {
            box.addView(
                tv("🎫 Tiket ini belum milik Anda. Ambil dulu sebelum berangkat/menyelesaikan tugas.",
                    12.5f, Color.parseColor("#FDE68A"), bold = true).apply { setPaddingDp(0, 10, 0, 2) }
            )
            box.addView(btn("🎫 Ambil Tiket Ini", "#D97706") { takeSelectedTicket() })
        }
        if (taskId == 0 && selectedCustomerId() > 0) {
            box.addView(
                tv("🎫 Belum ada tiket untuk pelanggan ini. Buat tiket kunjungan agar pekerjaan & penyelesaian tercatat di server.",
                    12.5f, Color.parseColor("#FDE68A"), bold = true).apply { setPaddingDp(0, 10, 0, 2) }
            )
            box.addView(btn("🎫 Buat Tiket Kunjungan", "#D97706") { createVisitTicket() })
        }

        // Jadwal server (scheduled_at) + pengingat lokal HP
        val scheduledAt = if (taskId > 0) store.schedule(taskId) else 0L
        val serverSchedule = str(selectedTask, "scheduled_at", "scheduledAt")
        box.addView(
            tv(
                "🗓️ Jadwal kunjungan: " +
                    when {
                        serverSchedule.isNotEmpty() -> serverSchedule + " (dari server)" +
                            if (scheduledAt > 0) " • pengingat HP " + fmtTime(scheduledAt) else ""
                        scheduledAt > 0 -> fmtTime(scheduledAt) + " (pengingat lokal HP)"
                        else -> "belum diatur"
                    },
                12.5f, Color.WHITE, bold = true
            ).apply { setPaddingDp(0, 10, 0, 2) }
        )
        box.addView(btn("🗓️ Atur Pengingat Jadwal di HP", "#7C3AED") { pickSchedule() })
        if (scheduledAt > 0 && taskId > 0) {
            box.addView(btn("🗑️ Hapus Pengingat Jadwal", "#475569") {
                if (store.cancelReminder(taskId)) toast("Pengingat jadwal dihapus")
                else toast("Pengingat gagal dihapus dari HP")
                renderWorkspacePreservingScroll()
            })
        }

        // Perjalanan & timer
        val travel = travelState()
        timerText = tv(timerLabel(), 13f, Color.parseColor("#7DD3FC"), bold = true)
            .apply { setPaddingDp(0, 10, 0, 2) }
        box.addView(timerText)
        box.addView(
            btnRow(
                btn("🚗 Mulai Perjalanan", "#D97706", (net.gobes.billing.util.JsonRows.strictLong(travel, "departedAt") ?: 0L) == 0L) {
                    markTravel("departedAt", "start_travel", "Perjalanan dimulai")
                },
                btn("📍 Sampai", "#0D9488",
                    (net.gobes.billing.util.JsonRows.strictLong(travel, "departedAt") ?: 0L) > 0L && (net.gobes.billing.util.JsonRows.strictLong(travel, "arrivedAt") ?: 0L) == 0L) {
                    markTravel("arrivedAt", "arrived", "Sampai di lokasi pelanggan")
                }
            )
        )
        box.addView(
            btn(
                "▶️ Mulai Pengerjaan (timer)",
                "#2563EB",
                (net.gobes.billing.util.JsonRows.strictLong(travel, "arrivedAt") ?: 0L) > 0L && (net.gobes.billing.util.JsonRows.strictLong(travel, "workStartAt") ?: 0L) == 0L
            ) { markTravel("workStartAt", "start_work", "Pengerjaan dimulai") }
        )

        // ─── Formulir penyelesaian SIMPEL satu layar ───
        // Barang, Checklist, Stok, Catatan & Selesai tampil
        // sekaligus, tinggal scroll ke bawah, satu tombol selesai.
        box.addView(tv("✅ Penyelesaian Tugas — isi seperlunya, lalu tombol Selesaikan di paling bawah.",
            13f, Color.parseColor("#4ADE80"), bold = true).apply { setPaddingDp(0, 14, 0, 4) })
        for (formSection in 0..3) when (formSection) {
        0 -> {
        // Konfirmasi barang simpel tanpa kamera.
        box.addView(tv("📦 Konfirmasi Barang (tanpa foto)", 13f, Color.WHITE, bold = true)
            .apply { setPaddingDp(0, 14, 0, 4) })
        box.addView(tv("Cek barang yang diserahkan/diterima: nama, jumlah, kondisi, lalu centang diterima.",
            12f, Color.parseColor("#94A3B8")).apply { setPaddingDp(0, 0, 0, 6) })
        goodsConfirm.forEachIndexed { idx, g ->
            box.addView(tv("✔ ${g.name} x${g.qty} — kondisi ${g.condition}${if (g.received) ", diterima" else ""}",
                13f, Color.parseColor("#4ADE80"), bold = true).apply { setPaddingDp(0, 6, 0, 2) })
            box.addView(btnCompact("🗑️ Hapus ${g.name}", "#7F1D1D") {
                goodsConfirm.removeAt(idx); saveGoodsDraft(); renderWorkspacePreservingScroll()
            })
        }
        val etGoodsName = input("Nama barang, cth: Modem / Router / Kabel dropcore")
        etGoodsName.setText(goodsNameDraft)
        etGoodsName.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) { goodsNameDraft = s?.toString().orEmpty(); saveStockDraft() }
            override fun afterTextChanged(s: Editable?) {}
        })
        box.addView(etGoodsName)
        val etGoodsQty = input("Jumlah barang (isi sendiri, cth: 1)", numeric = true)
        etGoodsQty.setText(goodsQtyDraft)
        etGoodsQty.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) { goodsQtyDraft = s?.toString()?.trim().orEmpty(); saveStockDraft() }
            override fun afterTextChanged(s: Editable?) {}
        })
        box.addView(etGoodsQty)
        box.addView(btnRow(
            btn(if (goodsConditionDraft == "baik") "✔ Kondisi Baik" else "Kondisi Baik",
                if (goodsConditionDraft == "baik") "#16A34A" else "#334155") {
                goodsConditionDraft = "baik"; saveStockDraft(); renderWorkspacePreservingScroll()
            },
            btn(if (goodsConditionDraft == "rusak") "✔ Kondisi Rusak" else "Kondisi Rusak",
                if (goodsConditionDraft == "rusak") "#DC2626" else "#334155") {
                goodsConditionDraft = "rusak"; saveStockDraft(); renderWorkspacePreservingScroll()
            }
        ))
        box.addView(CheckBox(ctx).apply {
            text = "Barang diterima"
            setTextColor(Color.parseColor("#E2E8F0")); textSize = 15f
            minHeight = (52 * resources.displayMetrics.density).toInt()
            setPaddingDp(8, 10, 8, 10); isChecked = goodsReceivedDraft
            setOnCheckedChangeListener { _, checked -> goodsReceivedDraft = checked; saveStockDraft() }
        })
        box.addView(btn("➕ Tambah Barang", "#2563EB") {
            val nm = goodsNameDraft.trim()
            val q = if (goodsQtyDraft.trim().matches(Regex("^[0-9]+$")))
                goodsQtyDraft.trim().toIntOrNull() ?: 0 else 0
            when {
                nm.isEmpty() -> toast("Isi nama barang dulu")
                q < 1 || q > 100000 -> toast("Jumlah barang wajib diisi angka bulat positif")
                goodsConditionDraft !in setOf("baik", "rusak") ->
                    toast("Pilih kondisi barang dulu: Baik atau Rusak")
                !goodsReceivedDraft -> toast("Centang Barang diterima dulu")
                else -> {
                    goodsConfirm.add(GoodsConfirm(nm, q, goodsConditionDraft, true))
                    goodsNameDraft = ""; goodsQtyDraft = ""; goodsConditionDraft = ""
                    goodsReceivedDraft = false
                    noGoodsDraft = false; saveGoodsDraft(); renderWorkspacePreservingScroll()
                }
            }
        })
        box.addView(CheckBox(ctx).apply {
            text = "Tidak ada barang yang diserahkan"
            setTextColor(Color.parseColor("#E2E8F0")); textSize = 14f
            minHeight = (52 * resources.displayMetrics.density).toInt()
            setPaddingDp(8, 10, 8, 10); isChecked = noGoodsDraft
            setOnCheckedChangeListener { _, checked ->
                noGoodsDraft = checked; if (checked) goodsConfirm.clear(); saveGoodsDraft()
            }
        })
        val etReceiver0 = input(
            if (selectedIsGeneral())
                "Nama penerima barang (boleh kosong, tugas umum)"
            else "Nama penerima barang (wajib)")
        etReceiver0.setText(receiverNameDraft)
        etReceiver0.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                receiverNameDraft = s?.toString().orEmpty()
                ((net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0).takeIf { it > 0 }
                    ?.let { store.putDraft(draftKey("receiver", it), receiverNameDraft) }
            }
            override fun afterTextChanged(s: Editable?) {}
        })
        box.addView(etReceiver0)
        }
        1 -> {
        // Checklist pasang/perbaikan
        box.addView(
            tv(if (selectedIsGeneral())
                    "✅ Checklist Tugas Umum dari server (semua wajib dicentang sebelum selesai)"
                else "✅ Checklist SOP Pasang / Perbaikan (semua wajib dicentang sebelum selesai)",
                13f, Color.WHITE, bold = true).apply { setPaddingDp(0, 14, 0, 4) }
        )
        if (checklistTemplateState == "cached" &&
            (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) > 0) {
            val whenText = if (checklistTemplateCachedAt > 0)
                java.text.SimpleDateFormat("dd/MM/yyyy HH.mm", java.util.Locale("id", "ID"))
                    .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                    .format(java.util.Date(checklistTemplateCachedAt)) + " WIB"
            else "waktu tidak tercatat"
            box.addView(tv(
                "📥 Tanpa koneksi: memakai template checklist cache akun+tiket ini ($whenText). " +
                    "Boleh lanjut/selesai; server tetap validasi final saat sinkron.",
                12.5f, Color.parseColor("#FDE68A")))
        }
        if (!checklistTemplateUsable() &&
            (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) > 0) {
            box.addView(tv(
                if (checklistTemplateState == "loading")
                    "⏳ Template checklist server sedang dimuat; tunggu sebelum menyelesaikan."
                else "⚠️ Template checklist server belum terbaca dan tidak ada cache akun+tiket ini. Penyelesaian diblokir agar checklist ekstra admin tidak terlewat.",
                12.5f, Color.parseColor("#FDE68A")))
            box.addView(btnCompact("🔄 Muat Ulang Template Checklist", "#334155") {
                loadChecklistTemplate(
                    net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0)
                renderWorkspacePreservingScroll()
            })
        }
        checklistItems.forEachIndexed { index, item ->
            box.addView(CheckBox(ctx).apply {
                text = item
                setTextColor(Color.parseColor("#E2E8F0"))
                textSize = 15f
                minHeight = (56 * resources.displayMetrics.density).toInt()
                setPaddingDp(8, 12, 8, 12)
                isChecked = checklistStates[index]
                setOnCheckedChangeListener { _, checked ->
                    checklistStates[index] = checked
                    saveChecklist()
                }
            })
        }

        box.addView(btnCompact("✔ Centang Semua Checklist", "#15803D") {
            for (i in checklistStates.indices) checklistStates[i] = true
            saveChecklist(); renderWorkspacePreservingScroll()
        })
        box.addView(btnCompact("💾 Simpan Checklist ke Server", "#334155") {
            saveChecklistToServer()
        })
        }
        2 -> {
        // Laporan stok WAJIB: pilih dulu Ada Bahan Terpakai / Tidak
        // Pakai Bahan. Daftar bahan baru tampil sesudah memilih Ada
        // Bahan, agar tidak mengisi jumlah lalu ditolak Lanjut.
        // Tanpa foto; stok berkurang di server, admin memverifikasi.
        if (stockCacheNote().isNotEmpty()) {
            box.addView(tv(stockCacheNote(), 12f, Color.parseColor("#FDE68A"))
                .apply { setPaddingDp(0, 10, 0, 0) })
        }
        box.addView(
            tv("🧰 Laporan Stok Barang (wajib dipilih)",
                13f, Color.WHITE, bold = true).apply { setPaddingDp(0, 14, 0, 4) }
        )
        box.addView(
            btnRow(
                btn(
                    if (stockUsageDraft == "used") "✔ Ada Bahan Terpakai" else "Ada Bahan Terpakai",
                    if (stockUsageDraft == "used") "#16A34A" else "#334155"
                ) {
                    stockUsageDraft = "used"; saveStockDraft()
                    renderWorkspacePreservingScroll()
                },
                btn(
                    if (stockUsageDraft == "none") "✔ Tidak Pakai Bahan" else "Tidak Pakai Bahan",
                    if (stockUsageDraft == "none") "#16A34A" else "#334155"
                ) {
                    stockUsageDraft = "none"
                    materialQty.clear(); saveStockDraft()
                    renderWorkspacePreservingScroll()
                }
            )
        )
        if (stockUsageDraft == null) {
            box.addView(
                tv(
                    "Pilih salah satu. Isi jumlah sesuai satuan di samping kotak angka. Contoh: router 1 unit, dropcore 500 meter, patchcore 10 pcs, ties 10 pcs.",
                    12f, Color.parseColor("#FDE68A")
                )
            )
        } else if (stockUsageDraft == "none") {
            box.addView(
                tv(
                    "Tidak pakai bahan wajib alasan jelas (minimal 10 karakter).",
                    12f, Color.parseColor("#FDE68A")
                )
            )
            val etReason = input(
                "Alasan, cth: hanya setting ulang modem, tidak ada barang diganti"
            )
            etReason.minLines = 2
            etReason.setText(noMaterialReasonDraft)
            etReason.addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                    noMaterialReasonDraft = s?.toString().orEmpty(); saveStockDraft()
                }
                override fun afterTextChanged(s: Editable?) {}
            })
            box.addView(etReason)
        }
        if (stockUsageDraft == "used") {
            if (stockItems.length() == 0) {
                box.addView(
                    tv(
                        "Stok dari server tidak tersedia/kosong. Bila memakai barang, " +
                            "laporan tidak bisa mengurangi stok server; hubungi admin atau " +
                            "muat ulang sesudah stok diisi.",
                        12f, Color.parseColor("#FDE68A")
                    )
                )
            }
            if (stockItems.length() > 40) {
                val etWsSearch = input("🔎 Cari bahan: nama / kategori…")
                etWsSearch.setText(workspaceStockQuery)
                etWsSearch.setSelection(workspaceStockQuery.length)
                var wsJob: Job? = null
                etWsSearch.addTextChangedListener(object : TextWatcher {
                    override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                    override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                        workspaceStockQuery = s?.toString().orEmpty()
                        wsJob?.cancel()
                        wsJob = viewLifecycleOwner.lifecycleScope.launch {
                            delay(350)
                            if (isAdded) renderWorkspacePreservingScroll()
                        }
                    }
                    override fun afterTextChanged(s: Editable?) {}
                })
                box.addView(etWsSearch)
            }
            val wsAll = (0 until stockItems.length()).mapNotNull { stockItems.optJSONObject(it) }
            val wsQ = workspaceStockQuery.trim().lowercase()
            val wsFiltered = if (wsQ.isEmpty()) wsAll else wsAll.filter {
                (str(it, "name", "item_name") + " " + str(it, "category_name"))
                    .lowercase().contains(wsQ)
            }
            val wsShown = if (stockShowAll) wsFiltered else wsFiltered.take(40)
            if (wsFiltered.size > wsShown.size) {
                box.addView(tv(
                    "Menampilkan ${wsShown.size} dari ${wsFiltered.size} bahan — cari di atas atau tampilkan semua.",
                    12f, Color.parseColor("#FBBF24"), bold = true))
                box.addView(btn("Tampilkan Semua Bahan (${wsFiltered.size})", "#334155") {
                    stockShowAll = true
                    renderWorkspacePreservingScroll()
                })
            }
            for (item in wsShown) {
                val itemId = (net.gobes.billing.util.JsonRows.strictId(item, "id") ?: 0)
                if (itemId <= 0) continue
                val mine = (net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_mine") ?: -1)
                val name = str(item, "name", "item_name").ifEmpty { "Nama barang belum terbaca" } +
                    if (mine > 0) " 🎒bawaan $mine" else ""
                val gudang = (net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_available") ?: -1)
                val available = if (gudang >= 0 && mine >= 0) gudang + mine else -1
                val unit = str(item, "unit").ifEmpty { "satuan belum terbaca" }
                box.addView(materialRow(itemId, name, available, unit, materialQty))
            }
        }
        val recorded = materialQty.entries.filter { (it.value.toIntOrNull() ?: 0) > 0 }
        if (recorded.isNotEmpty()) {
            box.addView(
                tv(
                    "Tercatat mengurangi stok saat selesai: " + recorded.joinToString(", ") { entry ->
                        val item = (0 until stockItems.length())
                            .mapNotNull { stockItems.optJSONObject(it) }
                            .firstOrNull { (net.gobes.billing.util.JsonRows.strictId(it, "id") ?: 0).toString() == entry.key }
                        val nm = item?.let { str(it, "name") } ?: "Item ${entry.key}"
                        val unit = item?.let { str(it, "unit") }?.ifEmpty { "satuan belum terbaca" } ?: "satuan belum terbaca"
                        "$nm: ${entry.value} $unit"
                    },
                    12f, Color.parseColor("#4ADE80")
                )
            )
        }

        }
        else -> {
        // Catatan + penerimaan pekerjaan (tanpa tanda tangan)
        box.addView(
            tv("📝 Catatan Hasil Pekerjaan", 13f, Color.WHITE, bold = true)
                .apply { setPaddingDp(0, 14, 0, 4) }
        )
        val etNotes = input("Cth: kabel diganti 30 m, redaman -19 dBm, internet normal")
        etNotes.minLines = 2
        etNotes.setText(notesDraft)
        etNotes.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                notesDraft = s?.toString().orEmpty()
                    ((net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0).takeIf { it > 0 }
                        ?.let { store.putDraft(draftKey("notes", it), notesDraft) }
            }
            override fun afterTextChanged(s: Editable?) {}
        })
        box.addView(etNotes)

        box.addView(
            tv("🤝 Penerimaan Pekerjaan", 13f, Color.WHITE, bold = true)
                .apply { setPaddingDp(0, 10, 0, 4) }
        )
        box.addView(
            tv(
                "Tanpa tanda tangan dan tanpa foto. Bukti penerimaan: konfirmasi barang + nama penerima + centang di bawah.",
                12f, Color.parseColor("#94A3B8")
            ).apply { setPaddingDp(0, 0, 0, 6) }
        )
        // Nama penerima hanya ditanyakan sekali (langkah Barang);
        // di sini hanya ringkasannya.
        box.addView(tv(
            when {
                receiverNameDraft.isNotBlank() ->
                    "Nama penerima: $receiverNameDraft"
                selectedIsGeneral() ->
                    "Nama penerima: — (tugas umum, tidak wajib)"
                else ->
                    "Nama penerima belum diisi — kembali ke langkah Barang."
            },
            13f, Color.parseColor("#E2E8F0"), bold = true
        ).apply { setPaddingDp(0, 6, 0, 6) })
        box.addView(CheckBox(ctx).apply {
            text = "Pekerjaan diterima"
            setTextColor(Color.parseColor("#E2E8F0"))
            textSize = 15f
            minHeight = (56 * resources.displayMetrics.density).toInt()
            setPaddingDp(8, 12, 8, 12)
            isChecked = workAcceptedDraft
            setOnCheckedChangeListener { _, checked ->
                workAcceptedDraft = checked
                ((net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0).takeIf { it > 0 }
                    ?.let { store.putDraft(draftKey("accepted", it), if (checked) "1" else "") }
            }
        })
        if (goodsConfirm.isNotEmpty()) {
            box.addView(tv("📦 Barang: " + goodsConfirm.joinToString(", ") {
                "${it.name} x${it.qty} (${it.condition})" }, 12.5f,
                Color.parseColor("#4ADE80")).apply { setPaddingDp(0, 6, 0, 4) })
        } else if (!noGoodsDraft) {
            box.addView(tv("Konfirmasi barang belum diisi, kembali ke langkah Barang.",
                12f, Color.parseColor("#FDE68A"), bold = true).apply { setPaddingDp(0, 6, 0, 4) })
        }
        val etTools = input("Alat tertinggal — tulis sendiri, cth: tidak ada")
        etTools.setText(toolsLeftDraft)
        etTools.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                toolsLeftDraft = s?.toString().orEmpty()
                    ((net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0).takeIf { it > 0 }
                        ?.let { store.putDraft(draftKey("tools", it), toolsLeftDraft) }
            }
            override fun afterTextChanged(s: Editable?) {}
        })
        box.addView(etTools)
        val etWarranty = input("Garansi pekerjaan (hari) — isi sendiri, cth: 30", numeric = true)
        etWarranty.setText(warrantyDaysDraft)
        etWarranty.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                warrantyDaysDraft = s?.toString()?.trim().orEmpty()
                    ((net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0).takeIf { it > 0 }
                        ?.let { store.putDraft(draftKey("warranty", it), warrantyDaysDraft) }
            }
            override fun afterTextChanged(s: Editable?) {}
        })
        box.addView(etWarranty)

        // Tombol selesai terkunci sampai foto + checklist lengkap
        val missing = mutableListOf<String>()
        if (taskId == 0) missing.add("tiket kunjungan belum dibuat")
        else if (!selectedTaskOwned()) missing.add("tiket belum diambil")
        val unchecked = checklistStates.count { !it }
        if (unchecked > 0) missing.add("$unchecked checklist belum dicentang")
        if (notesDraft.trim().length < 3) missing.add("catatan hasil")
        if (!workAcceptedDraft) missing.add("centang Pekerjaan diterima")
        if (stockUsageDraft == "used" && materialQty.values.none { (it.toIntOrNull() ?: 0) > 0 })
            missing.add("jumlah bahan terpakai")
        if (missing.isNotEmpty()) {
            box.addView(
                tv("🔒 Belum bisa selesai: " + missing.joinToString(", "),
                    12.5f, Color.parseColor("#FDE68A"), bold = true)
                    .apply { setPaddingDp(0, 12, 0, 2) }
            )
        }
        // Tombol hanya dikunci syarat langkah sebelumnya (foto/checklist/
        // stok/tiket); catatan & penerimaan divalidasi saat ditekan agar
        // mengetik tidak perlu render ulang yang menghilangkan fokus.
        val hardMissing = missing.filter {
            it.contains("barang") || it.contains("checklist") || it.contains("tiket") || it.contains("laporan stok")
        }
        box.addView(
            btn("✅ Selesaikan Pekerjaan", "#16A34A", enabled = hardMissing.isEmpty()) {
                confirmComplete()
            }
        )
        }
        }
        workspaceBox.addView(card)
    }

    private fun materialRow(itemId: Int, name: String, available: Int, unit: String, qtyMap: MutableMap<String, String> = materialQty): LinearLayout {
        val key = itemId.toString()
        val row = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val labelBox = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                .apply { setMarginsDp(0, 6, 8, 6) }
        }
        labelBox.addView(tv(name, 13f, Color.parseColor("#E2E8F0"), bold = true))
        labelBox.addView(tv(
            if (available >= 0) "Stok tersedia: $available $unit"
            else "Stok tersedia: tidak diketahui (satuan: $unit)",
            11.5f, Color.parseColor("#94A3B8")
        ))
        row.addView(labelBox)
        val qty = input("0", numeric = true)
        qty.layoutParams = LinearLayout.LayoutParams(
            (90 * resources.displayMetrics.density).toInt(),
            ViewGroup.LayoutParams.WRAP_CONTENT
        )
        qty.hint = "0"
        qty.setText(qtyMap[key] ?: "")
        qty.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                qtyMap[key] = s?.toString()?.trim().orEmpty()
                when (qtyMap) {
                    materialQty -> saveStockDraft()
                    standaloneStockQty -> saveStandaloneDraft()
                    stockTransferQty -> saveTransferDraft()
                }
            }
            override fun afterTextChanged(s: Editable?) {}
        })
        row.addView(qty)
        // Satuan persis di samping kotak angka: isi jumlah dalam satuan ini.
        row.addView(tv(unit, 13f, Color.parseColor("#7DD3FC"), bold = true).apply {
            setPaddingDp(6, 0, 2, 0)
        })
        return row
    }

    private fun pickSchedule() {
        val ctx = context ?: return
        val taskId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        if (taskId <= 0) {
            toast("Pengingat jadwal terikat tiket. Buat/pilih tiket kunjungan dulu.")
            return
        }
        val now = Calendar.getInstance()
        DatePickerDialog(
            ctx,
            { _, year, month, day ->
                TimePickerDialog(
                    ctx,
                    { _, hour, minute ->
                        val cal = Calendar.getInstance().apply {
                            set(year, month, day, hour, minute, 0)
                            set(Calendar.MILLISECOND, 0)
                        }
                        saveSchedule(taskId, cal.timeInMillis)
                    },
                    now.get(Calendar.HOUR_OF_DAY), now.get(Calendar.MINUTE), true
                ).apply {
                    setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(this) }
                }.show()
            },
            now.get(Calendar.YEAR), now.get(Calendar.MONTH), now.get(Calendar.DAY_OF_MONTH)
        ).apply {
            setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(this) }
        }.show()
    }

    private fun saveSchedule(taskId: Int, atMillis: Long) {
        if (atMillis <= System.currentTimeMillis()) {
            toast("Jadwal harus di waktu yang akan datang")
            return
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(requireContext(), Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        val alarmOk = store.scheduleReminder(
            taskId, atMillis,
            "Jadwal kunjungan: " + selectedName().ifEmpty { "Nama belum terbaca" },
            (if (taskId > 0) "Tiket #$taskId • " else "") +
                selectedAddress() + " • " + fmtTime(atMillis))
        if (!alarmOk) {
            toast("Pengingat gagal dipasang di HP ini.")
            renderWorkspace()
            return
        }
        // Server tidak punya endpoint ubah scheduled_at tiket lama;
        // pengingat ini jujur lokal di HP, jadwal server tampil apa adanya.
        val notifGranted = Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(requireContext(), Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        toast(
            if (notifGranted) "Pengingat lokal tersimpan: " + fmtTime(atMillis)
            else "Pengingat tersimpan " + fmtTime(atMillis) +
                ", TAPI izin notifikasi belum diberikan sehingga pengingat tidak akan berbunyi. Izinkan notifikasi GobesNet di Pengaturan HP."
        )
        renderWorkspace()
    }

    private fun markTravel(field: String, action: String, label: String) {
        if (selectedTask?.let { isCancelled(it) } == true) {
            toast("Tugas sudah dibatalkan, perjalanan tidak bisa dicatat.")
            return
        }
        val taskId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        if (taskId == 0) {
            toast("Buat tiket kunjungan dulu sebelum mencatat perjalanan")
            return
        }
        if (!selectedTaskOwned()) {
            toast("Ambil tiket ini dulu sebelum mencatat perjalanan")
            return
        }
        val loc = lastLocation
        if (loc == null) {
            toast("GPS belum terkunci; server mewajibkan GPS untuk event perjalanan. Tunggu sinyal lalu coba lagi.")
            return
        }
        if (System.currentTimeMillis() - loc.time > 5 * 60_000L) {
            toast("Titik GPS sudah basi lebih dari 5 menit. Tunggu GPS mengunci posisi baru lalu coba lagi.")
            refreshLastKnown()
            return
        }
        val travel = travelState()
        if ((net.gobes.billing.util.JsonRows.strictLong(travel, field) ?: 0L) > 0L) {
            toast("Tahap ini sudah tercatat: " + fmtTime(net.gobes.billing.util.JsonRows.strictLong(travel, field) ?: 0L))
            return
        }
        // Urutan wajib nyata: tidak ada waktu berangkat/sampai karangan
        // yang diisi otomatis menyamai waktu tahap berikutnya.
        when (field) {
            "arrivedAt" -> if ((net.gobes.billing.util.JsonRows.strictLong(travel, "departedAt") ?: 0L) == 0L) {
                toast("Catat Mulai Perjalanan dulu sebelum Sampai"); return
            }
            "workStartAt" -> if ((net.gobes.billing.util.JsonRows.strictLong(travel, "arrivedAt") ?: 0L) == 0L) {
                toast("Catat Sampai dulu sebelum Mulai Pengerjaan"); return
            }
        }
        val prevStage = travel.opt(field)
        travel.put(field, System.currentTimeMillis())
        store.putTravel(taskId, travel)
        val eventIdKey = draftKey("travelevent_$field", taskId)
        val stableEventId = store.draft(eventIdKey).ifBlank {
            newClientId().also { store.putDraft(eventIdKey, it) } }
        val type = when (action) {
            "start_travel" -> "trip_started"
            "arrived" -> "arrived"
            "start_work" -> "work_started"
            else -> action
        }
        val body = JSONObject()
            .put("type", type)
            .put("lat", loc.latitude)
            .put("lng", loc.longitude)
            .put("accuracy", loc.accuracy.toDouble())
            .put("clientEventId", stableEventId)
            .put("clientCreatedAt", fmtServerTime(System.currentTimeMillis()))
        val travelScope =
            CustomerApplication.sessionManager.accountScopeKey()
        postSync(label, "ticket_event", taskId, body) { sent ->
            // Enqueue gagal total (tidak antre + tidak terkirim):
            // stage lokal di-rollback agar tidak tercatat palsu.
            // Scope snapshot (audit 18 #8): antrean akun lain
            // tidak dibaca/di-rollback atas nama akun ini.
            if (CustomerApplication.sessionManager
                    .accountScopeKey() != travelScope) return@postSync
            val q = store.queue(travelScope)
            val queued = (0 until q.length()).mapNotNull { q.optJSONObject(it) }
                .any { it.sStr("payload").contains(stableEventId) }
            if (!sent && !queued) {
                val t = travelState()
                if (prevStage == null) t.remove(field) else t.put(field, prevStage)
                store.putTravel(taskId, t)
                if (isAdded) renderWorkspace()
            }
        }
        renderWorkspace()
    }

    /**
     * Semua kiriman lapangan: masuk antrean sync idempotent dulu, lalu
     * dicoba kirim. Terhubung = terkirim saat itu juga; offline/gagal =
     * tetap antre dengan clientOpId sama, tidak dobel saat dikirim ulang.
     */
    private fun postSync(
        label: String,
        type: String,
        ticketId: Int,
        payload: JSONObject,
        files: Map<String, ByteArray> = emptyMap(),
        onDone: ((Boolean) -> Unit)? = null
    ) {
        var doneCalled = false
        fun done(ok: Boolean) {
            if (!doneCalled) { doneCalled = true; onDone?.invoke(ok) }
        }
        val storeSnapshot = store
        val scopeSnapshot =
            CustomerApplication.sessionManager.accountScopeKey()
        fun scopeStillSame() = CustomerApplication.sessionManager
            .accountScopeKey() == scopeSnapshot
        // Indikator sejak klik: enqueue pindah IO (audit 17 #14),
        // dulu enqueueSync (tulis berkas+fsync+parse antrean)
        // berjalan di UI thread dan membekukan layar.
        if (::swipe.isInitialized) swipe.isRefreshing = true
        enqueueAppScope.launch {
            try {
                val opId = try {
                    withContext(Dispatchers.IO) {
                        storeSnapshot.enqueueSync(label, type, ticketId,
                            payload, files, accountScope = scopeSnapshot)
                    }
                } catch (e: Exception) {
                    if (isAdded && view != null && scopeStillSame())
                        toast("⚠️ $label gagal diantrekan. Periksa penyimpanan HP lalu coba lagi.")
                    done(false)
                    return@launch
                }
                // Sync hanya scope snapshot (audit 18 #8).
                val sync = withTimeoutOrNull(30_000) {
                    withContext(Dispatchers.IO) {
                        storeSnapshot.syncQueue(scopeSnapshot)
                    }
                }
                if (sync == null) {
                    if (isAdded && view != null && scopeStillSame()) {
                        toast("⏳ $label masih antre (server lambat >30 detik), terkirim otomatis. Tidak perlu kirim ulang.")
                        renderBanner(); renderQueue()
                    }
                    done(false); return@launch
                }
                val stillQueued = withContext(Dispatchers.IO) {
                    val q = storeSnapshot.queue(scopeSnapshot)
                    (0 until q.length()).mapNotNull { q.optJSONObject(it) }
                        .firstOrNull { it.sStr("clientOpId") == opId }
                }
                if (stillQueued == null) {
                    if (isAdded && view != null && scopeStillSame())
                        toast("✅ $label terkirim ke server")
                    done(true)
                } else {
                    val err = stillQueued.sStr("lastError")
                    val conflict = net.gobes.billing.util.JsonRows
                        .strictBoolean(stillQueued, "payloadConflict") == true
                    val blockedNow = net.gobes.billing.util.JsonRows
                        .strictBoolean(stillQueued, "blocked") == true
                    if (isAdded && view != null && scopeStillSame())
                        toast(when {
                            conflict -> "⚠️ $label ditolak server (ID sama, isi berbeda). " +
                                "Hapus antrean ini di kartu antrean, lalu kirim ulang dari form."
                            blockedNow -> "⚠️ $label ditolak server dan antreannya ditahan. " +
                                "Periksa kartu antrean." +
                                if (err.isNotBlank()) " (${indonesianQueueError(err)})" else ""
                            else -> "📥 $label antre saat terputus" +
                                if (err.isNotBlank()) " (${indonesianQueueError(err)})" else ""
                        })
                    done(false)
                }
                if (isAdded && view != null && scopeStillSame()) {
                    renderBanner(); renderQueue()
                }
            } catch (e: Exception) {
                if (isAdded && view != null && scopeStillSame())
                    toast("⚠️ $label belum terkirim. Antrean tetap tersimpan dan dicoba lagi otomatis.")
                done(false)
            } finally {
                if (::swipe.isInitialized && view != null) {
                    swipe.isRefreshing = false
                }
            }
        }
    }

    /** POST langsung idempotent (darurat massal ber-clientRequestId). */
    private fun postDirect(label: String, path: String, body: JSONObject, onDone: ((Boolean) -> Unit)? = null) {
        var doneCalled = false
        fun done(ok: Boolean) {
            if (!doneCalled) { doneCalled = true; onDone?.invoke(ok) }
        }
        val storeSnapshot = store
        val scopeSnapshot =
            CustomerApplication.sessionManager.accountScopeKey()
        fun scopeStillSame() = CustomerApplication.sessionManager
            .accountScopeKey() == scopeSnapshot
        if (::swipe.isInitialized) swipe.isRefreshing = true
        enqueueAppScope.launch {
            try {
                val opId = try {
                    withContext(Dispatchers.IO) {
                        storeSnapshot.enqueueDirect(label, path, body,
                            accountScope = scopeSnapshot)
                    }
                } catch (e: Exception) {
                    if (isAdded && view != null && scopeStillSame())
                        toast("⚠️ $label gagal diantrekan. Periksa penyimpanan HP lalu coba lagi.")
                    done(false)
                    return@launch
                }
                withContext(Dispatchers.IO) {
                    storeSnapshot.syncQueue(scopeSnapshot)
                }
                val stillQueued = withContext(Dispatchers.IO) {
                    val q = storeSnapshot.queue(scopeSnapshot)
                    (0 until q.length()).mapNotNull { q.optJSONObject(it) }
                        .any { it.sStr("clientOpId") == opId }
                }
                if (isAdded && view != null && scopeStillSame()) {
                    if (!stillQueued) toast("✅ $label terkirim ke server")
                    else toast("📥 $label antre saat terputus, akan terkirim otomatis")
                }
                done(!stillQueued)
                if (isAdded && view != null && scopeStillSame()) {
                    renderBanner(); renderQueue()
                }
            } catch (e: Exception) {
                if (isAdded && view != null && scopeStillSame())
                    toast("⚠️ $label belum terkirim. Antrean tetap tersimpan dan dicoba lagi otomatis.")
                done(false)
            } finally {
                if (::swipe.isInitialized && view != null) {
                    swipe.isRefreshing = false
                }
            }
        }
    }

    private fun takeSelectedTicket() {
        if (selectedTask?.let { isCancelled(it) } == true) {
            toast("Tugas sudah dibatalkan, tidak bisa diambil.")
            return
        }
        val taskId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        if (taskId == 0) return
        if (!inFlight.add("take_$taskId")) { toast("Tiket sedang diambil, tunggu sebentar"); return }
        val takeReqId = stableDraftId("take_$taskId", taskId.toString())
        swipe.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.post(
                    "/api/customer/app/tech/tickets/take",
                    JSONObject().put("ticketId", taskId)
                        .put("clientRequestId", takeReqId)
                )
            }
            inFlight.remove("take_$taskId")
            if (!isAdded) return@launch
            swipe.isRefreshing = false
            val takeData = result.json?.optJSONObject("data")
            val takeEchoOk = result.ok && takeData != null &&
                (net.gobes.billing.util.JsonRows.strictId(takeData, "ticketId") ?: 0) == taskId &&
                takeData.sStr("clientRequestId") == takeReqId
            if (takeEchoOk) {
                clearStableDraftId("take_$taskId")
                selectedTask?.put("technician_id", myTechId())
                selectedTask?.put("status", "in_progress")
                toast("🎫 Tiket #$taskId berhasil diambil")
                renderWorkspace()
                loadAll()
            } else if (result.ok) {
                toast("⚠️ Jawaban server tidak menggemakan tiket ini; muat ulang daftar tugas, jangan ambil ulang.")
                loadAll()
            } else {
                toast("⚠️ Gagal mengambil tiket: ${result.message}")
            }
        }
    }

    private fun createVisitTicket() {
        val customerId = selectedCustomerId()
        if (customerId == 0) {
            toast("Pilih pelanggan dulu")
            return
        }
        formDialog(
            "Buat Tiket Kunjungan",
            listOf("Subjek (cth: Perbaikan internet)", "Keluhan / keperluan")
        ) { values ->
            val payload = JSONObject()
                .put("customerId", customerId)
                .put("subject", values[0])
                .put("message", values[1])
                .put("priority", "normal")
                .put("category", "kunjungan")
                .put("assignToMe", true)
                .put("clientTicketId", stableDraftId(
                    "visit_$customerId", values[0] + "\n" + values[1]))
            swipe.isRefreshing = true
            viewLifecycleOwner.lifecycleScope.launch {
                val result = withContext(Dispatchers.IO) {
                    TechOpsApi.post("/api/customer/app/tech/tickets/create", payload)
                }
                if (!isAdded) return@launch
                swipe.isRefreshing = false
                val ticket = result.json?.optJSONObject("data")
                val createEchoOk = ticket != null &&
                    ticket.sStr("clientTicketId") == payload.sStr("clientTicketId") &&
                    (net.gobes.billing.util.JsonRows.strictId(ticket, "customer_id") ?: 0)
                        .let { it == 0 || it == customerId }
                if (result.ok && ticket != null && !createEchoOk) {
                    toast("🎫 Jawaban server tidak menggemakan tiket ini. Muat ulang daftar tugas; jangan buat tiket lagi.")
                    loadAll()
                } else if (result.ok && ticket != null &&
                    (net.gobes.billing.util.JsonRows.strictId(ticket, "id") ?: 0) <= 0) {
                    toast("🎫 Tiket dilaporkan dibuat, tetapi nomornya belum terbaca. Muat ulang daftar tugas; jangan buat tiket lagi.")
                    loadAll()
                } else if (result.ok && ticket != null) {
                    clearStableDraftId("visit_$customerId")
                    selectedTask = ticket
                    toast("🎫 ${ticketLabel(ticket)} dibuat untuk ${selectedName()}")
                    renderWorkspace()
                    loadAll()
                } else if (result.code == 0) {
                    // Terputus: tiket dibuat lewat sync; ruang kerja menunggu
                    // tiket nyata dari server agar foto tidak nyasar.
                    postSync("Buat tiket kunjungan " + selectedName(), "ticket_create", 0, payload) {
                        loadAll()
                    }
                    toast("📥 Terputus: pembuatan tiket antre; pilih tiketnya sesudah tersinkron")
                } else {
                    toast("⚠️ Gagal membuat tiket: ${result.message}")
                }
            }
        }
    }

    /** Template belum terbaca = blokir simpan/selesai (bukan sekadar
     *  peringatan lalu tetap terkirim SOP saja). Di luar render tidak
     *  ada `box`, jadi beri toast + muat ulang template bila gagal. */
    private fun checklistTemplateBlocked(taskId: Int): Boolean {
        if (checklistTemplateUsable()) return false
        val loading = checklistTemplateState == "loading"
        toast(
            if (loading)
                "⏳ Template checklist server sedang dimuat; tunggu sebelum menyelesaikan."
            else "⚠️ Template checklist server belum terbaca. Penyelesaian diblokir agar checklist ekstra admin tidak terlewat."
        )
        if (!loading) loadChecklistTemplate(taskId)
        return true
    }

    private fun saveChecklistToServer() {
        if (selectedTask?.let { isCancelled(it) } == true) {
            toast("Tugas sudah dibatalkan, checklist tidak bisa disimpan.")
            return
        }
        val taskId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        if (taskId == 0 || !selectedTaskOwned()) {
            toast("Checklist server hanya untuk tiket milik Anda")
            return
        }
        if (checklistTemplateBlocked(taskId)) return
        val checklist = JSONArray()
        checklistItems.forEachIndexed { index, item ->
            checklist.put(JSONObject().put("label", item).put("done", checklistStates[index]))
        }
        postSync(
            "Checklist tiket #$taskId", "checklist", taskId,
            JSONObject().put("checklist", checklist)
                .put("checklistTemplateSource", checklistTemplateState)
                .put("checklistTemplateCachedAt", checklistTemplateCachedAt)
        )
    }

    private fun confirmComplete() {
        // Konfirmasi eksplisit simpel: barang/penerima/alat/stok
        // TIDAK diisi otomatis mengarang (nama penerima bukan
        // ditebak dari nama pelanggan, stok kosong bukan berarti
        // tidak pakai bahan). Yang belum dinyatakan teknisi
        // sendiri masuk daftar masalah di bawah.
        val taskId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        val problems = mutableListOf<String>()
        if (taskId == 0) problems.add("tiket kunjungan belum dibuat")
        else if (!selectedTaskOwned()) problems.add("tiket belum diambil")
        if (goodsConfirm.isEmpty() && !noGoodsDraft) problems.add("konfirmasi barang")
        if (!checklistTemplateUsable()) problems.add("template checklist server belum terbaca dan tidak ada cache akun+tiket ini")
        if (checklistStates.any { !it }) problems.add("checklist belum semua")
        if (notesDraft.trim().length < 3) problems.add("catatan hasil pekerjaan")
        if (receiverNameDraft.isBlank() && !selectedIsGeneral())
            problems.add("nama penerima")
        if (selectedTask?.let { isCancelled(it) } == true)
            problems.add("tugas sudah dibatalkan")
        if (!workAcceptedDraft) problems.add("centang Pekerjaan diterima")
        if (toolsLeftDraft.isBlank()) problems.add("pernyataan alat tertinggal")
        if (stockUsageDraft == null) problems.add("laporan stok belum dipilih")
        else if (stockUsageDraft == "used" && materialQty.values.none { (it.toIntOrNull() ?: 0) > 0 })
            problems.add("jumlah bahan terpakai")
        else if (stockUsageDraft == "none" && materialQty.values.any { (it.toIntOrNull() ?: 0) > 0 })
            problems.add("deklarasi stok bertentangan dengan jumlah bahan")
        else if (stockUsageDraft == "none" && noMaterialReasonDraft.trim().length < 10)
            problems.add("alasan tidak pakai bahan minimal 10 karakter")
        if (stockUsageDraft == "used") {
            val over = materialQty.entries.firstOrNull { entry ->
                val qty = entry.value.toIntOrNull() ?: 0
                val item = (0 until stockItems.length())
                    .mapNotNull { stockItems.optJSONObject(it) }
                    .firstOrNull { (net.gobes.billing.util.JsonRows.strictId(it, "id") ?: 0).toString() == entry.key }
                val gudang = (net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_available") ?: -1) ?: -1
                val mine = (net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_mine") ?: -1) ?: 0
                qty > 0 && gudang >= 0 && mine >= 0 && qty > gudang + mine
            }
            if (over != null) problems.add("jumlah bahan melebihi stok tersedia")
            if (materialQty.values.any {
                    it.isNotBlank() && !it.trim().matches(Regex("^(0|[1-9][0-9]*)$")) })
                problems.add("jumlah bahan harus angka bulat positif atau 0")
        }
        warrantyDaysDraft.toIntOrNull()?.let {
            if (it < 0 || it > 3650) problems.add("garansi hari tidak wajar (0-3650)")
        } ?: run {
            if (warrantyDaysDraft.isNotBlank()) problems.add("garansi harus angka hari")
        }
        val travel = travelState()
        val serverArrived = str(selectedTask, "arrived_at", "work_started_at").isNotEmpty()
        if ((net.gobes.billing.util.JsonRows.strictLong(travel, "arrivedAt") ?: 0L) == 0L && (net.gobes.billing.util.JsonRows.strictLong(travel, "workStartAt") ?: 0L) == 0L && !serverArrived) {
            problems.add("catat Sampai/Mulai Pengerjaan dulu")
        }
        if (problems.isNotEmpty()) {
            toast("Belum bisa selesai: " + problems.joinToString(", "))
            return
        }
        AlertDialog.Builder(requireContext())
            .setTitle("✅ Selesaikan Pekerjaan")
            .setMessage(
                (if (isFutureScheduled(selectedTask))
                    "⚠️ Tugas ini terjadwal masa depan (" +
                        (taskScheduleMillis(selectedTask)?.let {
                            fmtTime(it) + " WIB" } ?: "") +
                        "). Menyelesaikan sekarang berarti selesai " +
                        "lebih awal dari jadwal.\n\n"
                else "") +
                "Selesaikan tiket #$taskId untuk ${selectedName()}? Konfirmasi barang, " +
                    "checklist, bahan, catatan, dan penerimaan " +
                    "pekerjaan" +
                    (if (receiverNameDraft.isNotBlank())
                        " ($receiverNameDraft)" else "") +
                    " dikirim ke " +
                    "server (atau antre idempotent bila terputus)."
            )
            .setPositiveButton("Selesaikan") { _, _ -> submitComplete() }
            .setNegativeButton("Batal", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private fun submitComplete() {
        val taskId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        if (!inFlight.add("complete_$taskId")) { toast("Penyelesaian sedang dikirim, tunggu sebentar"); return }
        if (taskId == 0 || (goodsConfirm.isEmpty() && !noGoodsDraft) ||
            (receiverNameDraft.isBlank() && !selectedIsGeneral()) ||
            selectedTask?.let { isCancelled(it) } == true ||
            !workAcceptedDraft) {
            inFlight.remove("complete_$taskId")
            toast("Data penyelesaian belum lengkap")
            return
        }
        if (checklistTemplateBlocked(taskId)) {
            inFlight.remove("complete_$taskId")
            return
        }
        val travel = travelState()
        travel.put("finishedAt", System.currentTimeMillis())
        store.putTravel(taskId, travel)

        val checklist = JSONArray()
        checklistItems.forEachIndexed { index, item ->
            checklist.put(JSONObject().put("label", item).put("done", checklistStates[index]))
        }
        if (stockReportClientId.isBlank()) stockReportClientId = newClientId()
        val materials = JSONArray()
        if (stockUsageDraft == "used") {
            materialQty.entries
                .filter { (it.value.toIntOrNull() ?: 0) > 0 }
                .forEach { entry ->
                    materials.put(
                        JSONObject()
                            .put("itemId", entry.key.toIntOrNull() ?: 0)
                            .put("quantity", entry.value.toInt())
                            .put("clientItemId", stockReportClientId + "-" + entry.key)
                    )
                }
        }
        // Idempotent: ID event penyelesaian stabil per akun+tiket,
        // tersimpan di perangkat (pola sama event perjalanan), agar
        // kirim ulang/antre offline tidak jadi penyelesaian dobel.
        val eventIdKey = draftKey("completeevent", taskId)
        val stableEventId = store.draft(eventIdKey).ifBlank {
            newClientId().also { store.putDraft(eventIdKey, it) } }
        val payload = JSONObject()
            .put("notes", notesDraft.trim())
            .put("checklist", checklist)
            .put("toolsLeft", toolsLeftDraft.trim())
            .put("receiverName", receiverNameDraft.trim())
            .put("workAccepted", true)
            .put("confirmationMode", "barang")
            .put("noPhoto", true)
            // Eksplisit: tidak ada barang = noGoods true, bukan
            // sekadar daftar kosong yang ambigu di server.
            .put("noGoods", goodsConfirm.isEmpty() && noGoodsDraft)
            .put("goodsConfirmation", JSONArray().also { arr ->
                goodsConfirm.forEach { g -> arr.put(JSONObject().put("name", g.name)
                    .put("qty", g.qty).put("condition", g.condition).put("received", g.received)) }
            })
            .put("clientEventId", stableEventId)
            .put("checklistTemplateSource", checklistTemplateState)
            .put("checklistTemplateCachedAt", checklistTemplateCachedAt)
        warrantyDaysDraft.toIntOrNull()?.let { payload.put("warrantyDays", it) }
        payload.put("stockUsage", stockUsageDraft ?: "none")
        payload.put("noMaterials", stockUsageDraft == "none")
        if (stockUsageDraft == "none") {
            payload.put("noMaterialReason", noMaterialReasonDraft.trim())
        }
        // Tanpa kamera: bukti stok = konfirmasi barang di atas.
        payload.put("clientStockReportId", stockReportClientId)
        if (materials.length() > 0) payload.put("materials", materials)
        lastRxDbm?.let { payload.put("rxDbm", it) }
        lastSpeedDown?.let { payload.put("downMbps", it) }
        lastSpeedUp?.let { payload.put("upMbps", it) }
        lastSpeedPing?.let { payload.put("pingMs", it) }

        val files = emptyMap<String, ByteArray>()
        swipe.isRefreshing = true
        postSync("Selesai tiket #$taskId " + selectedName(), "ticket_complete", taskId, payload, files) { sent ->
            inFlight.remove("complete_$taskId")
            swipe.isRefreshing = false
            if (sent) {
                resetWorkspaceAfterComplete()
                loadAll()
            } else {
                // Tetap di ruang kerja: bila server menolak (bukan offline),
                // teknisi bisa perbaiki lalu kirim ulang; antrean lama bisa
                // dihapus dari kartu Antrean Terputus agar tidak dobel.
                renderBanner()
                renderQueue()
            }
        }
    }

    private fun resetWorkspaceAfterComplete() {
        listOf(1, 2, 3, 4, 5).forEach { clearPersistedPhoto(it) } // cache foto versi lama dibersihkan
        ((net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0).takeIf { it > 0 }?.let { tid ->
            // completeevent ikut dibersihkan sesudah terkirim: server
            // UNIQUE(technician_id, client_event_id), tiket yang dibuka
            // lagi wajib ID baru; antre offline tidak terpengaruh
            // karena ID sudah tertanam di payload antrean.
            listOf("notes", "receiver", "accepted", "signer", "signature", "tools", "warranty", "goods", "nogoods", "completeevent").forEach {
                store.clearDraft(draftKey(it, tid))
            }
        }
        notesDraft = ""; receiverNameDraft = ""; workAcceptedDraft = false; formStep = 0
        goodsConfirm.clear(); noGoodsDraft = false
        toolsLeftDraft = ""; warrantyDaysDraft = ""
        checklistStates.fill(false)
        ((net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0).takeIf { it > 0 }
            ?.let { store.clearDraft(draftKey("checklist", it)) }
        materialQty.clear()
        stockUsageDraft = null
        stockReportClientId = ""
        noMaterialReasonDraft = ""
        selectedTask = null
        selectedCustomer = null
        renderWorkspace()
        renderOpsPlaceholder()
    }

    // ─── Cek teknis satu halaman ─────────────────────────────────────────

    private fun renderOpsPlaceholder() {
        if (!::opsBox.isInitialized) return
        opsBox.removeAllViews()
        opsBox.addView(
            tv(
                "Pilih tugas/pelanggan untuk melihat RX/redaman, PPPoE, modem, " +
                    "mulai ulang, SSID/kata sandi, dan speed test di sini.",
                12.5f, Color.parseColor("#94A3B8")
            ).apply { setPaddingDp(0, 4, 0, 8) }
        )
    }

    private fun loadOpsCheck() {
        if (!::opsBox.isInitialized) return
        if (selectedTask == null && selectedCustomer == null) {
            renderOpsPlaceholder()
            return
        }
        if (selectedIsGeneral()) {
            // Tugas umum tanpa pelanggan: cek teknis pelanggan
            // (modem/RX/PPPoE) tidak berlaku, jangan tampilkan.
            opsBox.removeAllViews()
            opsBox.addView(tv(
                "🧰 Tugas umum tanpa pelanggan — Cek Teknis " +
                    "pelanggan tidak berlaku untuk tugas ini.",
                12.5f, Color.parseColor("#94A3B8")
            ).apply { setPaddingDp(0, 4, 0, 8) })
            return
        }
        opsBox.removeAllViews()
        opsBox.addView(tv("Memuat cek teknis…", 12.5f, Color.parseColor("#94A3B8")))
        val gen = ++opsCheckGen
        val customerId = selectedCustomerId()
        val taskIdAtStart = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        val pppoe = selectedPppoe()
        viewLifecycleOwner.lifecycleScope.launch {
            val outcome = withContext(Dispatchers.IO) {
                var data = JSONObject()
                var note = ""
                if (customerId > 0) {
                    val network = TechOpsApi.get("/api/customer/app/tech/customers/$customerId/network")
                    if (network.ok) {
                        data = network.json?.optJSONObject("data") ?: JSONObject()
                    } else {
                        note = "Cek jaringan server gagal: ${network.message}. "
                    }
                } else {
                    note = "ID pelanggan tidak diketahui; cek jaringan server dilewati. "
                }
                // Tag modem untuk reboot/SSID/password: dari pelanggan
                // (genieacs_tag/PPPoE) atau dicocokkan dari daftar TR-069.
                var tag = str(selectedCustomer, "genieacs_tag", "tag")
                    .ifEmpty { str(selectedTask, "genieacs_tag") }
                val modemObj = data.optJSONObject("modem")
                val needDeviceMatch = tag.isEmpty() || modemObj == null ||
                    !(net.gobes.billing.util.JsonRows.strictBoolean(modemObj, "available") == true)
                if (needDeviceMatch) {
                    val devicesResult = TechOpsApi.get("/api/customer/app/tech/tr069/devices")
                    val devices = if (devicesResult.ok) dataArray(devicesResult) else JSONArray()
                    tr069Cache = devices
                    // Cocok KUAT saja untuk aksi modem (reboot/SSID/
                    // password): customerId, PPPoE, atau SN. Nama/HP
                    // TIDAK cukup (bisa kembar/berubah) — salah modem
                    // berarti mengutak-atik pelanggan lain.
                    val knownSn = listOf(
                        str(selectedCustomer, "serial_number", "serialNumber", "sn", "ont_sn"),
                        str(selectedTask, "serial_number", "serialNumber", "sn", "ont_sn"),
                        str(modemObj, "serialNumber", "serial_number")
                    ).firstOrNull { it.isNotBlank() } ?: ""
                    for (i in 0 until devices.length()) {
                        val device = devices.optJSONObject(i) ?: continue
                        val match = (customerId > 0 && (net.gobes.billing.util.JsonRows.strictId(device, "customerId") ?: 0) == customerId) ||
                            (pppoe.isNotEmpty() && str(device, "pppoeUsername", "pppoe_username")
                                .equals(pppoe, ignoreCase = true)) ||
                            (knownSn.isNotEmpty() && str(device, "serialNumber", "serial_number", "sn")
                                .equals(knownSn, ignoreCase = true))
                        if (match) {
                            if (tag.isEmpty()) tag = str(device, "tag", "id")
                            if (modemObj == null || !(net.gobes.billing.util.JsonRows.strictBoolean(modemObj, "available") == true)) {
                                val rx = str(device, "rxPower").toDoubleOrNull()
                                data.put(
                                    "modem", JSONObject()
                                        .put("available", true)
                                        .put("status", str(device, "status"))
                                        .put("rxPowerDbm", rx ?: JSONObject.NULL)
                                        .put("serialNumber", str(device, "serialNumber"))
                                        .put("model", str(device, "model"))
                                        .put("ssid", str(device, "ssid"))
                                        .put("pppoeIp", str(device, "pppoeIP"))
                                        .put("pppoeUsername", str(device, "pppoeUsername"))
                                        .put("uptime", str(device, "uptime"))
                                )
                            }
                            break
                        }
                    }
                }
                if (tag.isEmpty() && pppoe.isNotEmpty()) tag = pppoe
                data.put("_tag", tag)
                OpsOutcome(data, note)
            }
            // Hasil pelanggan lama tidak boleh tampil/tercatat untuk
            // pelanggan yang sekarang dipilih.
            if (!isAdded || gen != opsCheckGen) return@launch
            if (customerId != selectedCustomerId() ||
                taskIdAtStart != ((net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0)) return@launch
            renderOpsCheck(outcome.data, outcome.note)
        }
    }

    private data class OpsOutcome(val data: JSONObject, val note: String)

    private fun redamanLabel(rx: Double?): String {
        if (rx == null) return "Redaman: tidak tersedia dari server/ACS"
        val quality = when {
            rx >= -20 -> "🟢 bagus"
            rx >= -25 -> "🟡 cukup"
            rx >= -28 -> "🟠 lemah, periksa konektor/sambungan"
            else -> "🔴 kritis, periksa kabel/ODP/splitter"
        }
        return "Redaman RX: $rx dBm — $quality (penilaian otomatis)"
    }

    private fun renderOpsCheck(data: JSONObject, note: String) {
        if (!::opsBox.isInitialized || !isAdded) return
        opsBox.removeAllViews()
        val card = card()
        val box = inner(card)
        if (note.isNotBlank()) {
            box.addView(tv(note, 11.5f, Color.parseColor("#FDE68A")).apply { setPaddingDp(0, 0, 0, 8) })
        }
        val modem = data.optJSONObject("modem") ?: JSONObject()
        val pppoeObj = data.optJSONObject("pppoe") ?: JSONObject()
        val odp = data.optJSONObject("odp")
        val rx = if (modem.has("rxPowerDbm") && !modem.isNull("rxPowerDbm")) {
            net.gobes.billing.util.JsonRows.strictDouble(modem, "rxPowerDbm")?.takeIf { it in -50.0..0.0 }
        } else null
        lastRxDbm = rx
        val tag = str(data, "_tag")
        val sn = str(modem, "serialNumber")
        val ssid = str(modem, "ssid")
        val pppoeActive = when {
            !(net.gobes.billing.util.JsonRows.strictBoolean(pppoeObj, "available") == true) ->
                "tidak bisa diperiksa (" + str(pppoeObj, "reason").ifEmpty { "data tidak tersedia" } + ")"
            (net.gobes.billing.util.JsonRows.strictBoolean(pppoeObj, "active") == true) -> "🟢 terhubung"
            else -> "🔴 tidak ada sesi aktif"
        }
        box.addView(tv("📉 " + redamanLabel(rx), 13.5f, Color.WHITE, bold = true))
        box.addView(
            tv(
                "Modem: " + str(modem, "model").ifEmpty { "model tidak tersedia" } +
                    " • SN: " + sn.ifEmpty { "tidak tersedia" } +
                    "\nStatus modem: " + str(modem, "status").ifEmpty {
                        str(modem, "reason").ifEmpty { "tidak tersedia" }
                    } +
                    "\nPPPoE: " + str(pppoeObj, "username").ifEmpty { selectedPppoe().ifEmpty { "tidak tersedia" } } +
                    " • $pppoeActive" +
                    "\nIP: " + str(pppoeObj, "ip").ifEmpty { str(modem, "pppoeIp").ifEmpty { "tidak tersedia" } } +
                    " • Waktu aktif: " + str(pppoeObj, "uptime").ifEmpty { str(modem, "uptime").ifEmpty { "tidak tersedia" } } +
                    "\nSSID WiFi: " + ssid.ifEmpty { "tidak tersedia" } +
                    (odp?.let {
                        "\nODP: " + str(it, "name").ifEmpty { "tidak tersedia" } +
                            " • port kosong: " + (net.gobes.billing.util.JsonRows.strictCountInt(it, "free_port_count") ?: -1).let { f -> if (f >= 0) f.toString() else "tidak diketahui" } +
                            " dari " + ((net.gobes.billing.util.JsonRows.strictCountInt(it, "port_capacity") ?: -1).takeIf { c -> c > 0 }?.toString() ?: "kapasitas belum terbaca")
                    } ?: ""),
                12.5f, Color.parseColor("#CBD5E1")
            ).apply { setPaddingDp(0, 6, 0, 6) }
        )
        box.addView(btn("🔄 Muat Ulang Cek Teknis (redaman otomatis)", "#334155") { loadOpsCheck() })
        if (tag.isEmpty()) {
            box.addView(tv(
                "⚠️ Modem belum cocok kuat (customerId/PPPoE/SN), aksi mulai ulang/SSID/kata sandi dinonaktifkan agar tidak salah pelanggan.",
                12f, Color.parseColor("#FBBF24")).apply { setPaddingDp(0, 8, 0, 8) })
        }
        box.addView(
            btnRow(
                btn("♻️ Mulai ulang Modem", "#DC2626") { confirmReboot(tag, sn) },
                btn("📶 Ubah SSID", "#2563EB") { dialogSsid(tag, ssid) },
                btn("🔑 Kata sandi WiFi", "#7C3AED") { dialogPassword(tag) }
            )
        )

        // Catat redaman manual/ACS ke tiket; penilaian hanya oleh pelanggan
        val etRx = input("RX dBm (cth: -19.5)", numeric = false)
        etRx.inputType = InputType.TYPE_CLASS_NUMBER or
            InputType.TYPE_NUMBER_FLAG_DECIMAL or InputType.TYPE_NUMBER_FLAG_SIGNED
        rx?.let { etRx.setText(it.toString()) }
        val etTx = input("TX dBm (boleh kosong)")
        etTx.inputType = etRx.inputType
        val etAtt = input("Redaman total dB (boleh kosong)")
        etAtt.inputType = etRx.inputType
        box.addView(etRx); box.addView(etTx); box.addView(etAtt)
        box.addView(btn("📉 Catat Redaman ke Tiket", "#334155") {
            val taskId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
            if (taskId == 0 || !selectedTaskOwned()) {
                toast("Redaman hanya dicatat ke tiket milik Anda")
                return@btn
            }
            val payload = JSONObject().put("source", if (rx != null) "acs" else "manual")
            etRx.text.toString().trim().toDoubleOrNull()?.let { payload.put("rxDbm", it); lastRxDbm = it }
            etTx.text.toString().trim().toDoubleOrNull()?.let { payload.put("txDbm", it) }
            etAtt.text.toString().trim().toDoubleOrNull()?.let { payload.put("attenuationDb", it) }
            if (!payload.has("rxDbm") && !payload.has("txDbm") && !payload.has("attenuationDb")) {
                toast("Isi minimal satu nilai RX/TX/redaman")
                return@btn
            }
            postSync("Redaman tiket #$taskId", "optical", taskId, payload)
        })
        box.addView(
            tv(
                "⭐ Penilaian hasil pengerjaan hanya diisi pelanggan sendiri " +
                    "sesudah tiket selesai, lewat portal pelanggan atau WhatsApp " +
                    "(balas: nilai #ID_TIKET 5 komentar). Teknisi tidak bisa mengisi penilaian.",
                12.5f, Color.parseColor("#FDE68A")
            ).apply { setPaddingDp(0, 8, 0, 8) }
        )
        val speedResult = tv("", 12.5f, Color.parseColor("#7DD3FC"))
        box.addView(btn("🚀 Speed Test (unduh/unggah/ping)", "#0D9488") {
            runSpeedTest(speedResult)
        })
        box.addView(speedResult)
        opsBox.addView(card)
    }

    private fun modemAction(label: String, path: String, body: JSONObject) {
        val guardKey = "modem_" + path + "_" + body.sStr("tag")
        if (!inFlight.add(guardKey)) { toast("Perintah modem sebelumnya masih berjalan, tunggu sebentar"); return }
        if (body.sStr("tag").isBlank()) {
            inFlight.remove(guardKey)
            toast("Tag modem tidak tersedia dari server, perintah tidak bisa dikirim")
            return
        }
        swipe.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { TechOpsApi.post(path, body) }
            inFlight.remove(guardKey)
            if (!isAdded) return@launch
            swipe.isRefreshing = false
            if (result.ok) {
                toast("✅ $label: ${result.message}")
                loadOpsCheck()
            } else {
                toast("⚠️ $label gagal: ${result.message}")
            }
        }
    }

    private fun confirmReboot(tag: String, sn: String) {
        AlertDialog.Builder(requireContext())
            .setTitle("♻️ Mulai ulang Modem")
            .setMessage(
                "Mulai ulang modem ${selectedName()}" +
                    (if (sn.isNotBlank()) " (SN $sn)" else "") +
                    "? Internet pelanggan putus beberapa menit."
            )
            .setPositiveButton("Mulai ulang") { _, _ ->
                modemAction(
                    "Mulai ulang modem",
                    "/api/customer/app/tech/tr069/device/reboot",
                    JSONObject().put("tag", tag)
                )
            }
            .setNegativeButton("Batal", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private fun dialogSsid(tag: String, current: String) {
        val input = input("Nama WiFi (SSID) baru")
        input.setText(current)
        AlertDialog.Builder(requireContext())
            .setTitle("📶 Ubah SSID WiFi")
            .setView(input)
            .setPositiveButton("Simpan", null)
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                        val ssid = input.text.toString().trim()
                        if (ssid.isEmpty() || ssid.toByteArray(Charsets.UTF_8).size > 32 ||
                            ssid.any { it.code < 32 }) toast("SSID wajib 1-32 byte tanpa karakter kontrol")
                        else {
                            dialog.dismiss()
                            modemAction("Ubah SSID",
                                "/api/customer/app/tech/tr069/device/ssid",
                                JSONObject().put("tag", tag).put("ssid", ssid))
                        }
                    }
                }
                dialog.show()
            }
    }

    private fun dialogPassword(tag: String) {
        val input = input("Kata sandi WiFi baru (min. 8 karakter)")
        input.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        AlertDialog.Builder(requireContext())
            .setTitle("🔑 Ubah Kata sandi WiFi")
            .setView(input)
            .setPositiveButton("Simpan", null)
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                        val password = input.text.toString().trim()
                        if (password.length !in 8..63) toast("Kata sandi wajib 8-63 karakter (spasi di awal/akhir tidak dihitung)")
                        else {
                            dialog.dismiss()
                            modemAction("Ubah kata sandi WiFi",
                                "/api/customer/app/tech/tr069/device/password",
                                JSONObject().put("tag", tag).put("password", password))
                        }
                    }
                }
                dialog.show()
            }
    }

    private fun runSpeedTest(output: TextView) {
        if (!inFlight.add("speedtest")) { toast("Speed test sedang berjalan, tunggu selesai"); return }
        output.text = "Speed test berjalan… jangan tutup halaman."
        val taskId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        val owned = selectedTaskOwned()
        viewLifecycleOwner.lifecycleScope.launch {
            val text = withContext(Dispatchers.IO) {
                val pingStart = System.currentTimeMillis()
                val ping = TechOpsApi.get("/api/customer/app/tech/speedtest/ping")
                val pingMs = System.currentTimeMillis() - pingStart

                val download = TechOpsApi.downloadMeasure(
                    "/api/customer/app/tech/speedtest/download?bytes=5242880", 10000
                )
                val downloadMbps = if (download.first > 0 && download.second > 0) {
                    download.first * 8.0 / download.second / 1000.0
                } else null

                val upload = TechOpsApi.uploadMeasure(
                    "/api/customer/app/tech/speedtest/upload", 512 * 1024
                )
                val uploadMbps = if (upload.first > 0 && upload.second > 0) {
                    upload.first * 8.0 / upload.second / 1000.0
                } else null

                lastSpeedDown = downloadMbps
                lastSpeedUp = uploadMbps
                lastSpeedPing = if (ping.ok) pingMs else null

                "Ping server: " + if (ping.ok) "$pingMs ms" else "tidak tersedia (${ping.message})" +
                    "\nUnduh: " + (downloadMbps?.let {
                        "±" + String.format(java.util.Locale("id", "ID"), "%.2f", it) + " Mbps ke server billing"
                    } ?: "tidak tersedia (HTTP ${download.third})") +
                    "\nUnggah: " + (uploadMbps?.let {
                        "±" + String.format(java.util.Locale("id", "ID"), "%.2f", it) + " Mbps ke server billing"
                    } ?: "tidak tersedia (HTTP ${upload.third})") +
                    "\nCatatan: hasil dari HP teknisi; kecepatan di rumah pelanggan " +
                    "tetap dites di perangkat pelanggan."
            }
            inFlight.remove("speedtest")
            if (!isAdded) return@launch
            output.text = text
            if (taskId > 0 && owned && (lastSpeedDown != null || lastSpeedUp != null)) {
                val payload = JSONObject()
                lastSpeedDown?.let { payload.put("downMbps", it) }
                lastSpeedUp?.let { payload.put("upMbps", it) }
                lastSpeedPing?.let { payload.put("pingMs", it) }
                postSync("Hasil speedtest tiket #$taskId", "speedtest_result", taskId, payload)
            }
        }
    }

    // ─── Bagian lain ─────────────────────────────────────────────────────

    private fun renderExtras() {
        if (!::extraBox.isInitialized || !isAdded) return
        extraBox.removeAllViews()
        renderEmergency()
        renderNearestOdp()
        renderStock()
        renderHistory()
        renderCustomerChat()
        renderChat()
        renderSop()
        renderDailyReport()
        renderWarrantyAndTools()
    }

    private fun renderEmergency() {
        extraBox.addView(sectionTitle("🚨 Darurat Massal"))
        if (emergencyItems.length() == 0) {
            extraBox.addView(
                tv(
                    "Tidak ada tiket darurat aktif untuk Anda/wilayah Anda saat ini.",
                    12.5f, Color.parseColor("#94A3B8")
                )
            )
        }
        for (i in 0 until emergencyItems.length()) {
            val item = emergencyItems.optJSONObject(i) ?: continue
            val card = card("#450A0A")
            val box = inner(card)
            box.addView(
                tv(
                    "🚨 " + str(item, "subject", "title").ifEmpty { "Gangguan massal" } +
                        " • ${ticketLabel(item)}",
                    14f, Color.parseColor("#FCA5A5"), bold = true
                )
            )
            box.addView(
                tv(
                    str(item, "message", "description") +
                        "\nPelanggan: " + str(item, "customer_name", "name").ifEmpty { "tidak tersedia" } +
                        "\nArea: " + str(item, "customer_area", "area").ifEmpty { "tidak tersedia" } +
                        "\nSejak: " + str(item, "created_at").ifEmpty { "tidak tersedia" } +
                        (str(item, "due_at").let { if (it.isEmpty()) "" else "\nBatas SLA: $it" }),
                    12.5f, Color.parseColor("#FECACA")
                )
            )
            val emergencyId = net.gobes.billing.util.JsonRows.strictId(item, "id") ?: 0
            box.addView(btn(
                if (emergencyId > 0) "🛠️ Kerjakan Tiket Darurat Ini"
                else "Nomor tiket belum terbaca — muat ulang",
                "#DC2626", emergencyId > 0) { selectTask(item) })
            extraBox.addView(card)
        }
        extraBox.addView(btn("🚨 LAPOR DARURAT GANGGUAN MASSAL", "#DC2626") {
            showEmergencyMassDialog()
        })
    }

    /**
     * Tombol darurat gangguan massal: pilih penyebab -> area + keterangan
     * -> konfirmasi ringkasan -> kirim. Masuk antrean offline idempotent
     * (clientRequestId) lewat postDirect, jadi tidak hilang dan tidak dobel.
     * GPS dilampirkan bila terkunci; bila belum, dinyatakan jujur di
     * konfirmasi dan keterangan lokasi wajib ditulis teknisi.
     */
    private fun showEmergencyMassDialog() {
        if (emergencySending) {
            toast("Laporan darurat sebelumnya masih dikirim/antre, tunggu sebentar")
            return
        }
        val causes = arrayOf(
            "Fiber/feeder putus",
            "ODP rusak/terbakar",
            "Listrik padam satu area",
            "OLT/MikroTik mati",
            "Banyak pelanggan terputus bersamaan",
            "Lainnya (jelaskan di keterangan)"
        )
        AlertDialog.Builder(requireContext())
            .setTitle("🚨 Darurat Gangguan Massal — penyebab?")
            .setItems(causes) { _, which -> showEmergencyMassForm(causes[which]) }
            .setNegativeButton("Batal", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private fun showEmergencyMassForm(cause: String) {
        val layout = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 12, 24, 4)
        }
        layout.addView(
            tv("Penyebab: $cause", 13f, Color.parseColor("#FCA5A5"), bold = true)
                .apply { setPaddingDp(0, 0, 0, 8) }
        )
        val etArea = input("Area sasaran (persis nama area, cth: Mendem)")
        val prefillArea = str(selectedCustomer, "area", "customer_area")
            .ifEmpty { str(selectedTask, "customer_area", "area") }
        if (prefillArea.isNotEmpty()) etArea.setText(prefillArea)
        // Pilihan area dari data nyata yang termuat (tugas + ODP):
        // salah ketik nama area = nol tiket darurat dibuat server.
        val knownAreas = (
            tasks.map { str(it, "customer_area", "area") } +
            (0 until odpItems.length()).mapNotNull { odpItems.optJSONObject(it) }
                .map { str(it, "area") } +
            listOf(prefillArea)
        ).map { it.trim() }.filter { it.isNotEmpty() }
            .distinctBy { it.lowercase() }.sorted()
        if (knownAreas.isNotEmpty()) {
            layout.addView(tv("Ketuk area sasaran (nama persis dari server):",
                12f, Color.parseColor("#FCA5A5"), bold = true))
            knownAreas.take(12).forEach { areaName ->
                layout.addView(btn("📍 $areaName", "#7F1D1D") {
                    etArea.setText(areaName)
                    etArea.setSelection(areaName.length)
                })
            }
        }
        val etDetail = input("Keterangan lokasi/kejadian (wajib, cth: kabel putus dekat balai dusun)")
        layout.addView(etArea)
        layout.addView(etDetail)
        val loc = lastLocation
        layout.addView(
            tv(
                if (loc != null) "📡 GPS terkunci (titik terlampir pada laporan)."
                else "📡 GPS belum terkunci: laporan tetap bisa dikirim, keterangan lokasi wajib jelas.",
                12f, Color.parseColor("#94A3B8")
            )
        )
        AlertDialog.Builder(requireContext())
            .setTitle("🚨 Darurat Gangguan Massal")
            .setView(layout)
            .setPositiveButton("Lanjut Konfirmasi", null)
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                        val area = etArea.text.toString().trim()
                        val detail = etDetail.text.toString().trim()
                        when {
                            area.isEmpty() || detail.isEmpty() ->
                                toast("Area sasaran dan keterangan lokasi wajib diisi")
                            detail.length < 10 ->
                                toast("Keterangan lokasi minimal 10 karakter agar jelas titik gangguannya")
                            knownAreas.isNotEmpty() &&
                                knownAreas.none { it.equals(area, ignoreCase = true) } ->
                                toast("Area \"$area\" tidak ada di daftar area server. Ketuk pilihan area di atas agar tiket darurat benar-benar dibuat.")
                            else -> {
                                dialog.dismiss()
                                // Pakai ejaan persis server.
                                val exact = knownAreas.firstOrNull { it.equals(area, ignoreCase = true) } ?: area
                                confirmEmergencyMass(cause, exact, detail)
                            }
                        }
                    }
                }
                dialog.show()
            }
    }

    private fun confirmEmergencyMass(cause: String, area: String, detail: String) {
        val loc = lastLocation
        val summary = "Penyebab: $cause\n" +
            "Area sasaran: $area\n" +
            "Keterangan: $detail\n" +
            (if (loc != null) "GPS: terkunci (titik terlampir)\n"
            else "GPS: belum terkunci\n") +
            "\nTiket darurat akan dibuat untuk pelanggan aktif di area ini " +
            "(yang sudah punya tiket darurat aktif dilewati), lalu admin + " +
            "semua teknisi aktif diberi notifikasi kritis dan WhatsApp. " +
            "Pastikan ini benar gangguan massal, bukan satu pelanggan."
        AlertDialog.Builder(requireContext())
            .setTitle("🚨 Kirim Darurat Massal?")
            .setMessage(summary)
            .setPositiveButton("Ya, Kirim Darurat") { _, _ ->
                if (emergencySending) return@setPositiveButton
                emergencySending = true
                val body = JSONObject()
                    .put("title", "Gangguan massal: $cause — $area")
                    .put("message", "$cause. $detail")
                    .put("cause", cause)
                    .put("area", area)
                    .put("priority", "urgent")
                    .put("assignToMe", false)
                    .put("slaHours", 4)
                    .put("clientCreatedAt", fmtServerTime(System.currentTimeMillis()))
                lastLocation?.let {
                    body.put("latitude", it.latitude)
                    body.put("longitude", it.longitude)
                    body.put("accuracy", it.accuracy.toDouble())
                }
                postDirect(
                    "Darurat gangguan massal $area",
                    "/api/customer/app/tech/emergency",
                    body
                ) { sent ->
                    emergencySending = false
        sendingCustomerChat = false
        sendingAdminChat = false
                    if (sent) loadAll()
                }
            }
            .setNegativeButton("Batal", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private fun renderNearestOdp() {
        extraBox.addView(sectionTitle("📦 ODP Terdekat & Port Kosong"))
        if (odpItems.length() == 0) {
            extraBox.addView(
                tv("Data ODP tidak tersedia dari server.", 12.5f, Color.parseColor("#94A3B8"))
            )
            return
        }
        val sorted = (0 until odpItems.length())
            .mapNotNull { odpItems.optJSONObject(it) }
            .sortedBy { odp ->
                val lat = dbl(odp, "lat", "latitude")
                val lng = dbl(odp, "lng", "longitude")
                if (lat == null || lng == null) Double.MAX_VALUE
                else distanceKm(lat, lng) ?: Double.MAX_VALUE
            }
        extraBox.addView(tv("Menampilkan ${minOf(sorted.size, 8)} dari ${sorted.size} ODP terdekat.",
            12f, Color.parseColor("#7DD3FC")))
        for (odp in sorted.take(8)) {
            val capacity = net.gobes.billing.util.JsonRows.strictCountInt(odp, "port_capacity")
                ?: net.gobes.billing.util.JsonRows.strictCountInt(odp, "capacity") ?: -1
            // odps/nearest: used_ports/free_ports array + free_port_count.
            // odps lama: hanya kapasitas, port kosong tidak diketahui.
            val freeKnown = odp.has("free_port_count")
            val free = if (freeKnown) (net.gobes.billing.util.JsonRows.strictCountInt(odp, "free_port_count") ?: -1) else -1
            val usedCount = when {
                odp.has("used_count") && !odp.isNull("used_count") -> (net.gobes.billing.util.JsonRows.strictCountInt(odp, "used_count") ?: -1)
                odp.optJSONArray("used_ports") != null -> odp.optJSONArray("used_ports")!!.length()
                odp.has("used_ports") && !odp.isNull("used_ports") -> (net.gobes.billing.util.JsonRows.strictCountInt(odp, "used_ports") ?: -1)
                else -> (net.gobes.billing.util.JsonRows.strictCountInt(odp, "assigned_customer_count") ?: -1)
            }
            val card = card()
            val box = inner(card)
            box.addView(
                tv(
                    str(odp, "name").ifEmpty { "ODP (nama belum terbaca)" } +
                        " • " + when {
                            free > 0 -> "🟢 $free port kosong"
                            free == 0 -> "🔴 penuh"
                            else -> "port kosong tidak diketahui (GPS untuk data terdekat)"
                        },
                    13.5f, Color.WHITE, bold = true
                )
            )
            box.addView(
                tv(
                    "📍 " + str(odp, "area", "address", "description").ifEmpty { "tidak tersedia" } +
                        "\nPort: " + (if (usedCount >= 0) "$usedCount terpakai" else "terpakai tidak diketahui") +
                        (if (capacity > 0) " dari $capacity" else " (kapasitas belum terbaca)") +
                        (odp.optJSONArray("free_ports")?.let { arr ->
                            if (arr.length() == 0) "" else "\nPort kosong: " +
                                (0 until minOf(arr.length(), 16)).mapNotNull { idx -> (arr.opt(idx) as? Number)?.takeIf { it.toDouble() % 1.0 == 0.0 }?.toInt()?.takeIf { it > 0 } }.joinToString(", ")
                        } ?: "") +
                        (if (odp.has("distance_km")) "\nJarak server: ${(net.gobes.billing.util.JsonRows.strictDouble(odp, "distance_km")?.takeIf { it >= 0.0 }?.toString() ?: "belum terbaca")} km" else "") +
                        "\n🧭 " + distanceLabel(odp),
                    12.5f, Color.parseColor("#94A3B8")
                )
            )
            box.addView(btn("🗺️ Maps ke ODP", "#0D9488") { openMaps(odp) })
            extraBox.addView(card)
        }
    }

    private fun renderStock() {
        extraBox.addView(sectionTitle("🧰 Laporan Stok & Stok Bahan Bawaan"))
        if (stockItems.length() == 0) {
            extraBox.addView(
                tv(
                    "Stok dari server tidak tersedia/kosong. Laporan bahan belum bisa " +
                        "mengurangi stok server; muat ulang atau hubungi admin agar stok diisi.",
                    12f, Color.parseColor("#FDE68A")
                )
            )
            renderStockTransfers()
            return
        }
        val card = card()
        val box = inner(card)
        if (stockCacheNote().isNotEmpty()) {
            box.addView(tv(stockCacheNote(), 12f, Color.parseColor("#FDE68A"))
                .apply { setPaddingDp(0, 0, 0, 8) })
        }
        box.addView(
            tv(
                "Wajib dilaporkan setiap memakai barang di luar penyelesaian tiket. " +
                    "Isi jumlah dan keperluan. Saat terhubung stok langsung " +
                    "berkurang; saat terputus laporan antre dan terkirim otomatis saat " +
                    "jaringan pulih. Admin memverifikasi laporan.",
                12.5f, Color.parseColor("#E2E8F0")
            ).apply { setPaddingDp(0, 0, 0, 8) }
        )
        // Stok saya: barang yang tercatat dibawa teknisi ini.
        val myHoldings = (0 until stockItems.length())
            .mapNotNull { stockItems.optJSONObject(it) }
            .filter { (net.gobes.billing.util.JsonRows.strictCountInt(it, "stock_mine") ?: -1) > 0 }
        box.addView(
            tv("🎒 Stok Saya (dibawa Anda)", 13.5f, Color.WHITE, bold = true)
                .apply { setPaddingDp(0, 4, 0, 4) }
        )
        if (myHoldings.isEmpty()) {
            box.addView(
                tv(
                    "Belum ada barang tercatat sebagai bawaan Anda. Ambil dari gudang " +
                        "dengan tombol 🎒 Ambil di bawah, atau minta admin menyerahkan.",
                    12.5f, Color.parseColor("#94A3B8")
                ).apply { setPaddingDp(0, 0, 0, 8) }
            )
        } else {
            myHoldings.forEach { item ->
                val unit = str(item, "unit").ifEmpty { "satuan belum terbaca" }
                val mySerials = item.optJSONArray("my_units")?.let { units ->
                    (0 until units.length()).mapNotNull { units.optJSONObject(it) }
                        .map { str(it, "serial_number") }.filter { it.isNotEmpty() }
                } ?: emptyList()
                box.addView(
                    tv(
                        "🎒 " + str(item, "name", "item_name").ifEmpty { "Nama barang belum terbaca" } +
                            ": ${(net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_mine") ?: -1)} $unit" +
                            if (mySerials.isNotEmpty()) " • SN " + mySerials.joinToString(", ") else "",
                        12.5f, Color.parseColor("#FDE68A")
                    )
                )
            }
            box.addView(
                tv(
                    "Laporan pemakaian memotong bawaan ini dulu. Sisa tidak terpakai " +
                        "kembalikan ke gudang dengan tombol 📦 Kembalikan.",
                    12f, Color.parseColor("#94A3B8")
                ).apply { setPaddingDp(0, 4, 0, 8) }
            )
        }
        box.addView(
            tv("📦 Laporan Pemakaian & Serah Terima Bawaan", 13.5f, Color.WHITE, bold = true)
                .apply { setPaddingDp(0, 4, 0, 4) }
        )
        if (stockItems.length() > 40) {
            val etStockSearch = input("🔎 Cari stok: nama / kategori / serial…")
            etStockSearch.setText(stockSearchQuery)
            etStockSearch.setSelection(stockSearchQuery.length)
            var stockSearchJob: Job? = null
            etStockSearch.addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                    stockSearchQuery = s?.toString().orEmpty()
                    stockSearchJob?.cancel()
                    stockSearchJob = viewLifecycleOwner.lifecycleScope.launch {
                        kotlinx.coroutines.delay(350)
                        if (isAdded) renderExtras()
                    }
                }
                override fun afterTextChanged(s: Editable?) {}
            })
            box.addView(etStockSearch)
            if (stockSearchQuery.isNotEmpty()) etStockSearch.post {
                etStockSearch.requestFocus()
                etStockSearch.setSelection(etStockSearch.text.length)
            }
        }
        val allStock = (0 until stockItems.length())
            .mapNotNull { stockItems.optJSONObject(it) }
        val q = stockSearchQuery.trim().lowercase()
        val filteredStock = if (q.isEmpty()) allStock else allStock.filter { item ->
            val serialText = listOf("available_units", "my_units").joinToString(" ") { key ->
                item.optJSONArray(key)?.let { units ->
                    (0 until units.length()).joinToString(" ") {
                        str(units.optJSONObject(it), "serial_number")
                    }
                } ?: ""
            }
            (str(item, "name", "item_name") + " " + str(item, "category_name") +
                " " + serialText).lowercase().contains(q)
        }
        if (filteredStock.size > 40) {
            box.addView(tv(
                "Menampilkan 40 dari ${filteredStock.size} barang" +
                    if (q.isEmpty()) " — ketik pencarian di atas untuk mempersempit."
                    else " hasil pencarian (sebagian).",
                12f, Color.parseColor("#FBBF24"), bold = true))
        } else if (q.isNotEmpty()) {
            box.addView(tv("${filteredStock.size} barang cocok pencarian.",
                12f, Color.parseColor("#94A3B8")))
        }
        for (item in filteredStock.take(40)) {
            val itemId = (net.gobes.billing.util.JsonRows.strictId(item, "id") ?: 0)
            if (itemId <= 0) continue
            val gudang = (net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_available") ?: -1)
            val mine = (net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_mine") ?: -1)
            val qty = if (gudang >= 0 && mine >= 0) gudang + mine else -1
            val low = (net.gobes.billing.util.JsonRows.strictBoolean(item, "low_stock") == true)
            val serials = item.optJSONArray("available_units")?.let { units ->
                (0 until units.length()).mapNotNull { units.optJSONObject(it) }
                    .map { str(it, "serial_number") }.filter { it.isNotEmpty() }
            } ?: emptyList()
            val name = str(item, "name", "item_name").ifEmpty { "Nama barang belum terbaca" } +
                (str(item, "category_name").let { if (it.isEmpty()) "" else " ($it)" }) +
                if (low) " ⚠️" else ""
            val unit = str(item, "unit").ifEmpty { "satuan belum terbaca" }
            box.addView(materialRow(itemId, name, qty, unit, standaloneStockQty))
            box.addView(
                tv(
                    "Gudang: ${if (gudang >= 0) gudang.toString() else "?"} $unit • " +
                        "Bawaan saya: ${if (mine >= 0) mine.toString() else "?"} $unit",
                    11.5f, Color.parseColor("#94A3B8")
                ).apply { setPaddingDp(0, 0, 0, 2) }
            )
            // Serah terima bawaan: jumlah terpisah dari jumlah laporan pakai.
            val holdingRow = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val etHolding = input("Jml bawaan", numeric = true)
            etHolding.layoutParams = LinearLayout.LayoutParams(
                (110 * resources.displayMetrics.density).toInt(),
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 4, 6, 8) }
            etHolding.setText(holdingQty[itemId.toString()] ?: "")
            etHolding.addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                    holdingQty[itemId.toString()] = s?.toString()?.trim().orEmpty(); saveStandaloneDraft()
                }
                override fun afterTextChanged(s: Editable?) {}
            })
            holdingRow.addView(etHolding)
            val btnTake = btn("🎒 Ambil", "#B45309") {
                submitStockHolding(item, take = true)
            }
            btnTake.layoutParams = LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
            ).apply { setMarginsDp(3, 5, 3, 5) }
            holdingRow.addView(btnTake)
            val btnReturn = btn("📦 Kembalikan", "#166534") {
                submitStockHolding(item, take = false)
            }
            btnReturn.layoutParams = LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
            ).apply { setMarginsDp(3, 5, 3, 5) }
            holdingRow.addView(btnReturn)
            box.addView(holdingRow)
            if (serials.isNotEmpty()) {
                box.addView(
                    tv(
                        "Serial tersedia (${minOf(serials.size, 5)} dari ${serials.size}): " + serials.take(5).joinToString(", "),
                        11.5f, Color.parseColor("#94A3B8")
                    ).apply { setPaddingDp(0, 0, 0, 6) }
                )
            }
        }
        val etPurpose = input("Keperluan, contoh: pasang pelanggan / perbaikan ODP")
        etPurpose.setText(standaloneStockPurposeDraft)
        etPurpose.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                standaloneStockPurposeDraft = s?.toString().orEmpty(); saveStandaloneDraft()
            }
            override fun afterTextChanged(s: Editable?) {}
        })
        box.addView(etPurpose)
        box.addView(tv("Tanpa foto: cukup jumlah barang + keperluan, admin memverifikasi.",
            12f, Color.parseColor("#94A3B8")).apply { setPaddingDp(0, 6, 0, 4) })
        box.addView(btn("📦 Kirim Laporan Stok", "#D97706") { submitStandaloneStockReport() })
        extraBox.addView(card)
        renderStockTransfers()
    }

    /** Serah terima stok antar teknisi: ajukan dari bawaan, penerima memutuskan. */
    private fun renderStockTransfers() {
        extraBox.addView(sectionTitle("🤝 Serah Terima Stok Antar Teknisi"))
        val data = stockTransferData
        val card = card()
        val box = inner(card)
        if (data == null) {
            box.addView(tv(
                "Data serah terima belum termuat (server lama/terputus). Tarik untuk memuat ulang sesudah jaringan pulih.",
                12f, Color.parseColor("#FDE68A")
            ))
            extraBox.addView(card)
            return
        }
        val balances = data.optJSONArray("balances") ?: JSONArray()
        val transfers = data.optJSONArray("transfers") ?: JSONArray()
        val technicians = data.optJSONArray("technicians") ?: JSONArray()
        val myId = (net.gobes.billing.util.JsonRows.strictId(data, "technician_id") ?: 0).takeIf { it > 0 } ?: myTechId()
        val pendingIncoming = (net.gobes.billing.util.JsonRows.strictCountInt(data, "pending_incoming") ?: 0)
        if (pendingIncoming > 0) {
            box.addView(tv(
                "🔔 $pendingIncoming serah terima menunggu Anda terima/tolak di bawah.",
                13f, Color.parseColor("#FDE68A"), bold = true
            ).apply { setPaddingDp(0, 0, 0, 8) })
        }
        box.addView(tv("🎒 Bawaan saya", 13f, Color.WHITE, bold = true))
        if (balances.length() == 0) {
            box.addView(tv(
                "Belum ada barang bawaan. Minta admin menyerahkan dari gudang, atau terima serah terima dari teknisi lain.",
                12.5f, Color.parseColor("#94A3B8")
            ).apply { setPaddingDp(0, 4, 0, 8) })
        } else {
            for (i in 0 until balances.length()) {
                val b = balances.optJSONObject(i) ?: continue
                val free = (net.gobes.billing.util.JsonRows.strictCountInt(b, "free_quantity") ?: net.gobes.billing.util.JsonRows.strictCountInt(b, "quantity") ?: -1)
                val reserved = (net.gobes.billing.util.JsonRows.strictCountInt(b, "reserved_quantity") ?: 0)
                box.addView(tv(
                    "• " + str(b, "item_name").ifEmpty { "Barang" } + ": " +
                        (net.gobes.billing.util.JsonRows.strictCountInt(b, "quantity") ?: 0) + " " + str(b, "unit").ifEmpty { "satuan belum terbaca" } +
                        if (reserved > 0) " ($reserved tercadang serah terima menunggu penerima, bebas $free)" else "",
                    12.5f, Color.parseColor("#E2E8F0")
                ))
            }
            // Form ajukan: penerima dipilih bergilir, jumlah per barang bawaan.
            if (technicians.length() == 0) {
                box.addView(tv("Tidak ada teknisi aktif lain sebagai penerima.",
                    12f, Color.parseColor("#FDE68A")).apply { setPaddingDp(0, 8, 0, 0) })
            } else {
                if ((0 until technicians.length()).none {
                        net.gobes.billing.util.JsonRows.strictId(
                            technicians.optJSONObject(it), "id") == stockTransferReceiverId
                    }) {
                    // Penerima tidak dipilih otomatis: teknisi pertama
                    // belum tentu tujuan serah terima.
                    stockTransferReceiverId = 0
                }
                val receiver = (0 until technicians.length())
                    .mapNotNull { technicians.optJSONObject(it) }
                    .firstOrNull { (net.gobes.billing.util.JsonRows.strictId(it, "id") ?: 0) == stockTransferReceiverId }
                box.addView(btn(
                    "Penerima: " + (receiver?.let { str(it, "name").ifEmpty { "nama belum terbaca" } } ?: "belum dipilih") + " (ketuk pilih/ganti)",
                    "#334155"
                ) {
                    val ids = (0 until technicians.length())
                        .mapNotNull { net.gobes.billing.util.JsonRows.strictId(
                            technicians.optJSONObject(it), "id") }
                        .distinct()
                    val idx = ids.indexOf(stockTransferReceiverId)
                    stockTransferReceiverId = ids[(idx + 1).mod(ids.size)]
                    renderExtras()
                })
                for (i in 0 until balances.length()) {
                    val b = balances.optJSONObject(i) ?: continue
                    val itemId = (net.gobes.billing.util.JsonRows.strictId(b, "item_id") ?: 0)
                    if (itemId <= 0) continue
                    box.addView(materialRow(
                        itemId,
                        str(b, "item_name").ifEmpty { "Barang" },
                        (net.gobes.billing.util.JsonRows.strictCountInt(b, "free_quantity") ?: net.gobes.billing.util.JsonRows.strictCountInt(b, "quantity") ?: -1),
                        str(b, "unit").ifEmpty { "satuan belum terbaca" },
                        stockTransferQty
                    ))
                }
                val etNote = input("Catatan serah terima (opsional)")
                etNote.setText(stockTransferNoteDraft)
                etNote.addTextChangedListener(object : TextWatcher {
                    override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                    override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                        stockTransferNoteDraft = s?.toString().orEmpty(); saveTransferDraft()
                    }
                    override fun afterTextChanged(s: Editable?) {}
                })
                box.addView(etNote)
                box.addView(btn("🤝 Ajukan Serah Terima", "#0D9488") { submitStockTransfer() })
                box.addView(tv(
                    "Barang hanya berpindah sesudah penerima menekan Terima di aplikasinya. Saat terputus pengajuan antre dan terkirim otomatis.",
                    11.5f, Color.parseColor("#94A3B8")
                ))
            }
        }
        // Daftar serah terima saya (masuk + keluar + riwayat).
        if (transfers.length() > 0) {
            box.addView(tv("Riwayat & menunggu keputusan", 13f, Color.WHITE, bold = true)
                .apply { setPaddingDp(0, 14, 0, 6) })
            box.addView(tv("Menampilkan ${minOf(transfers.length(), 20)} dari ${transfers.length()} serah terima.",
                12f, Color.parseColor("#7DD3FC")))
            for (i in 0 until minOf(transfers.length(), 20)) {
                val tr = transfers.optJSONObject(i) ?: continue
                val status = str(tr, "status")
                val statusLabel = when (status) {
                    "pending" -> "⏳ menunggu penerima"
                    "accepted" -> "✅ diterima"
                    "rejected" -> "↩️ ditolak"
                    "cancelled" -> "🚫 dibatalkan"
                    else -> "status belum diketahui"
                }
                val transferRowId = net.gobes.billing.util.JsonRows.strictId(tr, "id") ?: 0
                val itemsText = (tr.optJSONArray("items") ?: JSONArray()).let { arr ->
                    val itemSkipped = (0 until arr.length())
                        .count { arr.optJSONObject(it) == null }
                    (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
                        .joinToString(", ") { item ->
                            str(item, "item_name").ifEmpty { "Nama barang belum terbaca" } + " x" +
                                (net.gobes.billing.util.JsonRows.strictCountInt(item, "quantity")
                                    ?.toString() ?: "belum terbaca") + " " +
                                str(item, "unit").ifEmpty { "satuan belum terbaca" } +
                                str(item, "serial_number").let { if (it.isEmpty()) "" else " SN $it" }
                        } + if (itemSkipped > 0)
                            " ($itemSkipped baris barang belum terbaca tidak ditampilkan)" else ""
                }
                box.addView(tv(
                    (if (transferRowId > 0) "#$transferRowId" else "Nomor serah terima belum terbaca") +
                        " " + str(tr, "from_technician_name").ifEmpty { "pengirim belum terbaca" } +
                        " → " + str(tr, "to_technician_name").ifEmpty { "penerima belum terbaca" } + " • " + statusLabel +
                        "\n" + itemsText +
                        str(tr, "note").let { if (it.isEmpty()) "" else "\nCatatan: $it" } +
                        str(tr, "decision_note").let { if (it.isEmpty()) "" else "\nKeputusan: $it" },
                    12.5f, Color.parseColor("#E2E8F0")
                ).apply { setPaddingDp(0, 6, 0, 4) })
                if (status == "pending" && (net.gobes.billing.util.JsonRows.strictId(tr, "to_technician_id") ?: 0) == myId) {
                    val transferId = (net.gobes.billing.util.JsonRows.strictId(tr, "id") ?: 0)
                    val etDecision = input("Alasan bila menolak (wajib untuk Tolak)")
                    if (transferId > 0) {
                        etDecision.setText(stockTransferDecisionNote[transferId.toString()] ?: "")
                        etDecision.addTextChangedListener(object : TextWatcher {
                            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                                stockTransferDecisionNote[transferId.toString()] = s?.toString().orEmpty(); saveTransferDraft()
                            }
                            override fun afterTextChanged(s: Editable?) {}
                        })
                    } else {
                        etDecision.isEnabled = false
                        etDecision.hint = "Nomor serah terima belum terbaca"
                    }
                    box.addView(etDecision)
                    box.addView(btnRow(
                        btn("✅ Terima", "#16A34A", transferId > 0) {
                            decideStockTransfer(transferId, "accepted", "")
                        },
                        btn("↩️ Tolak", "#DC2626", transferId > 0) {
                            val reason = stockTransferDecisionNote[transferId.toString()].orEmpty().trim()
                            if (reason.length < 3) toast("Alasan penolakan wajib diisi")
                            else decideStockTransfer(transferId, "rejected", reason)
                        }
                    ))
                } else if (status == "pending" && (net.gobes.billing.util.JsonRows.strictId(tr, "from_technician_id") ?: 0) == myId) {
                    val transferId = (net.gobes.billing.util.JsonRows.strictId(tr, "id") ?: 0)
                    box.addView(btn(
                        if (transferId > 0) "🚫 Batalkan Pengajuan"
                        else "Nomor serah terima belum terbaca — muat ulang",
                        "#475569", transferId > 0) {
                        decideStockTransfer(transferId, "cancelled", "")
                    })
                }
            }
        }
        extraBox.addView(card)
    }

    private fun submitStockTransfer() {
        if (!inFlight.add("stock_transfer")) { toast("Serah terima sedang dikirim, tunggu sebentar"); return }
        val entries = stockTransferQty.entries.filter { (it.value.toIntOrNull() ?: 0) > 0 }
        val balances = stockTransferData?.optJSONArray("balances") ?: JSONArray()
        val overTransfer = entries.firstOrNull { entry ->
            val bal = (0 until balances.length()).mapNotNull { balances.optJSONObject(it) }
                .firstOrNull { (net.gobes.billing.util.JsonRows.strictId(it, "item_id") ?: 0).toString() == entry.key }
            val free = (net.gobes.billing.util.JsonRows.strictCountInt(bal, "free_quantity") ?: net.gobes.billing.util.JsonRows.strictCountInt(bal, "quantity") ?: -1)
            (entry.value.toIntOrNull() ?: 0) > free
        }
        if (overTransfer != null) {
            inFlight.remove("stock_transfer")
            toast("Jumlah serah terima melebihi bawaan bebas Anda. Periksa lagi.")
            return
        }
        if (stockTransferReceiverId <= 0) { inFlight.remove("stock_transfer"); toast("Pilih penerima dulu"); return }
        if (entries.isEmpty()) { inFlight.remove("stock_transfer"); toast("Isi jumlah barang yang diserahkan dulu"); return }
        if (stockTransferClientId.isBlank()) stockTransferClientId = newClientId()
        val items = JSONArray()
        entries.forEach { entry ->
            items.put(JSONObject()
                .put("itemId", entry.key.toIntOrNull() ?: 0)
                .put("quantity", entry.value.toInt()))
        }
        val payload = JSONObject()
            .put("toTechnicianId", stockTransferReceiverId)
            .put("items", items)
            .put("note", stockTransferNoteDraft.trim())
            .put("clientTransferId", stockTransferClientId)
        postSync("Serah terima stok", "stock_transfer", 0, payload) { sent ->
            inFlight.remove("stock_transfer")
            if (sent) {
                stockTransferQty.clear()
                stockTransferNoteDraft = ""
                stockTransferClientId = ""
                loadAll()
            } else {
                renderExtras()
            }
        }
    }

    private fun decideStockTransfer(transferId: Int, decision: String, note: String) {
        if (transferId <= 0) {
            toast("Nomor serah terima belum terbaca, keputusan tidak dikirim. Muat ulang dulu.")
            return
        }
        if (!inFlight.add("transfer_decide_$transferId")) { toast("Keputusan sedang dikirim, tunggu sebentar"); return }
        val payload = JSONObject()
            .put("transferId", transferId)
            .put("decision", decision)
            .put("note", note)
        postSync("Keputusan serah terima #$transferId", "stock_transfer_decide", 0, payload) { sent ->
            inFlight.remove("transfer_decide_$transferId")
            if (sent) loadAll() else renderExtras()
        }
    }

    /**
     * Ambil barang gudang menjadi bawaan saya / kembalikan sisa ke gudang.
     * Lewat antrean sync yang sama: offline tetap tercatat dan terkirim
     * otomatis, clientRef mencegah dobel pindah saat kirim ulang.
     * Barang berserial: ambil/kembalikan per serial dari daftar serial
     * (jumlah 1 + serial pertama yang sesuai) agar unitnya jelas.
     */
    private fun submitStockHolding(item: JSONObject, take: Boolean) {
        val itemId = (net.gobes.billing.util.JsonRows.strictId(item, "id") ?: 0)
        if (itemId <= 0) { toast("ID barang belum terbaca, muat ulang dulu"); return }
        if (!inFlight.add("holding_${itemId}_$take")) { toast("Perubahan bawaan sedang dikirim, tunggu sebentar"); return }
        val qty = holdingQty[itemId.toString()]?.toIntOrNull() ?: 0
        val name = str(item, "name", "item_name").ifEmpty { "Nama barang belum terbaca" }
        if (qty <= 0) {
            toast("Isi jumlah bawaan $name dulu")
            inFlight.remove("holding_${itemId}_$take")
            return
        }
        val gudang = (net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_available") ?: -1)
        val mine = (net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_mine") ?: -1)
        if (take && gudang >= 0 && qty > gudang) {
            toast("Stok gudang $name hanya $gudang")
            inFlight.remove("holding_${itemId}_$take")
            return
        }
        if (!take && mine < 0) {
            toast("Bawaan Anda $name belum terbaca dari server; muat ulang dulu")
            inFlight.remove("holding_${itemId}_$take")
            return
        }
        if (!take && qty > mine) {
            toast("Bawaan Anda $name hanya $mine")
            inFlight.remove("holding_${itemId}_$take")
            return
        }
        val refKey = scopeDraftKey("holding_ref_${itemId}_${if (take) "take" else "return"}_$qty")
        val stableRef = store.draft(refKey).ifBlank {
            newClientId().also { store.putDraft(refKey, it) } }
        val payload = JSONObject()
            .put("itemId", itemId)
            .put("quantity", qty)
            .put("clientRef", stableRef)
        // Unit berserial wajib jelas serialnya: pakai serial pertama yang
        // ada di gudang (ambil) / bawaan saya (kembalikan), jumlah 1.
        val unitsKey = if (take) "available_units" else "my_units"
        val serials = item.optJSONArray(unitsKey)?.let { units ->
            (0 until units.length()).mapNotNull { units.optJSONObject(it) }
                .map { str(it, "serial_number") }.filter { it.isNotEmpty() }
        } ?: emptyList()
        val nonSerial = (if (take) gudang else mine) - serials.size
        if (serials.isNotEmpty() && qty > nonSerial) {
            if (qty != 1) {
                toast("$name berserial: ambil/kembalikan 1 unit per serial")
            inFlight.remove("holding_${itemId}_$take")
                return
            }
            payload.put("serialNumber", serials.first())
        }
        postSync(
            if (take) "Ambil bawaan $name x$qty" else "Kembalikan bawaan $name x$qty",
            if (take) "stock_holding_take" else "stock_holding_return",
            0, payload
        ) { sent ->
            inFlight.remove("holding_${itemId}_$take")
            if (sent) {
                holdingQty.remove(itemId.toString())
                store.clearDraft(refKey)
                saveStandaloneDraft()
                loadAll()
            } else {
                renderExtras()
            }
        }
    }

    private fun submitStandaloneStockReport() {
        if (!inFlight.add("stock_report")) { toast("Laporan stok sedang dikirim, tunggu sebentar"); return }
        val entries = standaloneStockQty.entries
            .filter { (it.value.toIntOrNull() ?: 0) > 0 }
        val overEntry = entries.firstOrNull { entry ->
            val item = (0 until stockItems.length()).mapNotNull { stockItems.optJSONObject(it) }
                .firstOrNull { (net.gobes.billing.util.JsonRows.strictId(it, "id") ?: 0).toString() == entry.key }
            val gudang = (net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_available") ?: -1) ?: -1
            val mine = (net.gobes.billing.util.JsonRows.strictCountInt(item, "stock_mine") ?: -1) ?: 0
            gudang >= 0 && mine >= 0 && (entry.value.toIntOrNull() ?: 0) > gudang + mine
        }
        if (overEntry != null) {
            inFlight.remove("stock_report")
            toast("Jumlah bahan melebihi stok tersedia (gudang + bawaan). Periksa lagi.")
            return
        }
        if (entries.isEmpty()) {
            toast("Isi jumlah barang yang terpakai dulu")
            inFlight.remove("stock_report")
            return
        }
        if (standaloneStockPurposeDraft.trim().length < 3) {
            toast("Keperluan penggunaan stok wajib diisi")
            inFlight.remove("stock_report")
            return
        }

        if (standaloneStockReportClientId.isBlank()) {
            standaloneStockReportClientId = newClientId()
        }
        val alreadyQueued = (0 until store.queue().length())
            .mapNotNull { store.queue().optJSONObject(it) }
            .any { it.sStr("payload").contains(standaloneStockReportClientId) }
        if (alreadyQueued) {
            toast("📥 Laporan stok ini sudah antre, akan terkirim otomatis saat jaringan pulih")
            inFlight.remove("stock_report")
            return
        }
        val materials = JSONArray()
        entries.forEach { entry ->
            materials.put(
                JSONObject()
                    .put("itemId", entry.key.toIntOrNull() ?: 0)
                    .put("quantity", entry.value.toInt())
                    .put("clientItemId", standaloneStockReportClientId + "-" + entry.key)
            )
        }
        val payload = JSONObject()
            .put("materials", materials)
            .put("purpose", standaloneStockPurposeDraft.trim())
            .put("clientStockReportId", standaloneStockReportClientId)
            .put("confirmationMode", "barang")
            .put("noPhoto", true)
        val files = emptyMap<String, ByteArray>()
        postSync("Laporan stok teknisi", "stock_usage", 0, payload, files) { sent ->
            inFlight.remove("stock_report")
            if (sent) {
                standaloneStockQty.clear()
                standaloneStockPurposeDraft = ""
                standaloneStockReportClientId = ""
                clearPersistedPhoto(3)
                loadAll()
            } else {
                renderExtras()
            }
        }
    }

    private fun stars(rating: Double): String {
        if (rating <= 0) return "belum ada penilaian"
        val full = rating.toInt().coerceIn(0, 5)
        return "★".repeat(full) + "☆".repeat(5 - full) +
            " (" + String.format(java.util.Locale("id", "ID"), "%.1f", rating) + ")"
    }

    private fun renderHistory() {
        extraBox.addView(sectionTitle("🕘 Riwayat & Penilaian Pelanggan"))
        historyRating?.let { r ->
            val avg = net.gobes.billing.util.JsonRows.strictDouble(r, "average")
                ?.takeIf { it in 0.0..5.0 }
            val ratingCount = net.gobes.billing.util.JsonRows.strictCountInt(r, "count")
            extraBox.addView(
                tv(
                    "Penilaian Anda: " + (if (avg == null || ratingCount == null)
                        "belum terbaca dari server"
                        else stars(avg) + " dari $ratingCount penilaian") +
                        (str(r, "note").let { if (it.isEmpty()) "" else "\n$it" }),
                    12.5f, Color.parseColor("#FDE68A"), bold = true
                ).apply { setPaddingDp(0, 0, 0, 8) }
            )
        }
        val resolved = tasks.filter { isResolved(it) }
        if (historyItems.length() == 0 && resolved.isEmpty()) {
            extraBox.addView(
                tv("Belum ada riwayat pekerjaan selesai dari server.",
                    12.5f, Color.parseColor("#94A3B8"))
            )
            return
        }
        val historyIds = (0 until historyItems.length())
            .mapNotNull { historyItems.optJSONObject(it) }
            .mapNotNull { net.gobes.billing.util.JsonRows.strictId(it, "id") }.toSet()
        val resolvedUnique = resolved.filter {
            (net.gobes.billing.util.JsonRows.strictId(it, "id") ?: -1) !in historyIds }
        extraBox.addView(tv(
            "Menampilkan maks 15 dari ${historyItems.length() + resolvedUnique.size} riwayat (duplikat dihitung sekali).",
            12f, Color.parseColor("#7DD3FC")))
        var shown = 0
        for (i in 0 until historyItems.length()) {
            if (shown >= 15) break
            val item = historyItems.optJSONObject(i) ?: continue
            val card = card()
            val box = inner(card)
            val rating = (net.gobes.billing.util.JsonRows.strictDouble(item, "rating_stars") ?: net.gobes.billing.util.JsonRows.strictDouble(item, "rating") ?: net.gobes.billing.util.JsonRows.strictDouble(item, "stars") ?: 0.0).takeIf { it in 0.0..5.0 } ?: 0.0
            box.addView(
                tv(
                    str(item, "customer_name", "name").ifEmpty { "Nama belum terbaca" } +
                        " • " + stars(rating),
                    13f, Color.WHITE, bold = true
                )
            )
            box.addView(
                tv(
                    str(item, "subject", "title", "notes", "description") +
                        "\nSelesai: " + fmtRawTime(str(item, "completed_at", "finished_at", "resolved_at", "created_at")) +
                        (str(item, "warranty_until").let {
                            if (it.isEmpty()) "" else "\nGaransi sampai: " + fmtRawTime(it)
                        }) +
                        (str(item, "rating_comment", "review", "comment").let {
                            if (it.isEmpty()) "" else "\nUlasan: \"$it\""
                        }),
                    12.5f, Color.parseColor("#94A3B8")
                )
            )
            extraBox.addView(card)
            shown++
        }
        for (task in resolvedUnique) {
            if (shown >= 15) break
            val card = card()
            val box = inner(card)
            val rating = (net.gobes.billing.util.JsonRows.strictDouble(task, "rating_stars") ?: net.gobes.billing.util.JsonRows.strictDouble(task, "rating") ?: net.gobes.billing.util.JsonRows.strictDouble(task, "stars") ?: 0.0).takeIf { it in 0.0..5.0 } ?: 0.0
            box.addView(
                tv(
                    "${ticketLabel(task)} • " +
                        str(task, "customer_name", "name").ifEmpty { "Nama belum terbaca" } +
                        " • " + stars(rating),
                    13f, Color.WHITE, bold = true
                )
            )
            box.addView(
                tv(
                    str(task, "subject", "title") +
                        "\nCatatan: " + str(task, "technician_notes", "notes").ifEmpty { "-" } +
                        "\nDibuat: " + fmtRawTime(str(task, "created_at")),
                    12.5f, Color.parseColor("#94A3B8")
                )
            )
            extraBox.addView(card)
            shown++
        }
    }

    // Chat teknisi <-> pelanggan per tiket; admin melihat semua percakapan.
    private var customerChatBox: LinearLayout? = null
    private var sendingCustomerChat = false
    private var sendingAdminChat = false

    private fun renderCustomerChat() {
        if (selectedIsGeneral()) {
            // Tugas umum: tidak ada chat pelanggan.
            extraBox.addView(sectionTitle("💬 Chat Pelanggan"))
            extraBox.addView(tv(
                "Tugas umum tanpa pelanggan — tidak ada chat " +
                    "pelanggan untuk tugas ini. Koordinasi lewat " +
                    "Chat Admin di bawah.",
                12.5f, Color.parseColor("#94A3B8")))
            customerChatBox = null
            return
        }
        extraBox.addView(sectionTitle("💬 Chat Pelanggan (admin bisa melihat)"))
        val box = LinearLayout(requireContext()).apply { orientation = LinearLayout.VERTICAL }
        customerChatBox = box
        extraBox.addView(box)
        renderCustomerChatMessages()
        val etMessage = input("Tulis pesan untuk pelanggan…")
        bindChatDraft(etMessage, "draft_customer_chat")
        // Template balasan sopan: ketuk -> pesan terisi otomatis (nama
        // pelanggan, nama teknisi, salam jam WIB), periksa/edit dulu
        // sebelum kirim. Daftar sama dengan server
        // (utils/techChatTemplates.js) agar tetap jalan saat offline.
        extraBox.addView(
            tv(
                "Template balasan sopan — ketuk untuk mengisi, periksa dulu sebelum kirim:",
                12f, Color.parseColor("#94A3B8")
            )
        )
        val templates = politeChatTemplates()
        var ti = 0
        while (ti < templates.size) {
            val first = templates[ti]
            val second = templates.getOrNull(ti + 1)
            fun tplBtn(t: Pair<String, String>): Button = btn(t.first, "#334155") {
                val current = etMessage.text.toString().trim()
                etMessage.setText(if (current.isEmpty()) t.second else "$current ${t.second}")
                etMessage.setSelection(etMessage.text.length)
                toast("Template terisi, periksa dulu sebelum kirim")
            }
            if (second == null) extraBox.addView(tplBtn(first))
            else extraBox.addView(btnRow(tplBtn(first), tplBtn(second)))
            ti += 2
        }
        extraBox.addView(etMessage)
        extraBox.addView(btn("📨 Kirim ke Pelanggan", "#0D9488") {
            if (sendingCustomerChat) return@btn
            val tid = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
            if (tid <= 0) {
                toast("Pilih tiket tugas dulu; chat pelanggan terikat per tiket")
                return@btn
            }
            val message = etMessage.text.toString().trim()
            if (message.isEmpty()) {
                toast("Pesan kosong")
                return@btn
            }
            sendingCustomerChat = true
            val payload = JSONObject()
                .put("message", message)
                .put("ticketId", tid)
                .put("clientMessageId", stableDraftId("chat_customer_$tid", message))
            // Terputus masuk antrean sync yang sama, terkirim otomatis, anti-dobel.
            // Guard dilepas sesudah antrean/kirim selesai diproses.
            postSync("Chat pelanggan tiket #$tid", "ticket_customer_chat", tid, payload) { sent ->
                sendingCustomerChat = false
                if (sent) {
                    clearStableDraftId("chat_customer_$tid")
                    etMessage.setText("")
                }
                loadCustomerChat()
            }
        })
        extraBox.addView(btn("🔄 Muat Ulang Chat Pelanggan", "#334155") { loadCustomerChat() })
    }

    private fun renderCustomerChatMessages() {
        val box = customerChatBox ?: return
        box.removeAllViews()
        val tid = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        if (tid <= 0) {
            box.addView(tv("Pilih tiket tugas untuk chat dengan pelanggannya. Admin dapat melihat semua percakapan ini.",
                12.5f, Color.parseColor("#94A3B8")))
            return
        }
        if (customerChatItems.length() == 0) {
            box.addView(tv("Belum ada pesan dengan pelanggan pada tiket #$tid.",
                12.5f, Color.parseColor("#94A3B8")))
            return
        }
        box.addView(tv("Menampilkan ${customerChatItems.length()} pesan terakhir (maks 100).",
            11.5f, Color.parseColor("#7DD3FC")))
        val seenChat = mutableSetOf<String>()
        for (i in 0 until customerChatItems.length()) {
            val item = customerChatItems.optJSONObject(i) ?: continue
            val chatKey = str(item, "clientMessageId", "client_message_id")
                .ifEmpty { (net.gobes.billing.util.JsonRows.strictId(item, "id") ?: 0)
                    .takeIf { it > 0 }?.toString().orEmpty() }
            if (chatKey.isNotEmpty() && !seenChat.add(chatKey)) continue
            val role = str(item, "sender_role", "senderRole")
            val from = net.gobes.billing.data.pref.SessionManager.cleanDisplayName(str(item, "sender_name", "senderName")).ifEmpty {
                when (role) { "admin" -> "Admin"; "customer" -> "Pelanggan"; "tech", "technician", "teknisi" -> "Teknisi"; else -> "Peran belum terbaca" }
            }
            val label = when (role) { "admin" -> "Admin"; "customer" -> "Pelanggan"; "tech", "technician", "teknisi" -> "Teknisi"; else -> "Peran belum terbaca" }
            box.addView(
                tv("$from ($label): " + str(item, "message") + "\n" + str(item, "created_at", "createdAt"),
                    12.5f, Color.parseColor("#E2E8F0")).apply {
                    setBackgroundColor(Color.parseColor(
                        when (role) { "admin" -> "#78350F"; "customer" -> "#134E4A"; else -> "#1E3A8A" }))
                    setPaddingDp(16, 10, 16, 10)
                }
            )
        }
    }

    private fun loadCustomerChat() {
        if (selectedIsGeneral()) {
            customerChatItems = JSONArray()
            return
        }
        val ticketId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        val gen = ++customerChatGen
        if (ticketId <= 0) {
            customerChatItems = JSONArray()
            renderCustomerChatMessages()
            return
        }
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/tickets/$ticketId/customer-chat?limit=100")
            }
            if (!isAdded || gen != customerChatGen) return@launch
            if (ticketId != ((net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0)) return@launch
            if (result.ok) {
                customerChatItems = dataArray(result)
                renderCustomerChatMessages()
                // Tandai terbaca hanya sesudah pesan benar-benar tampil
                // untuk tiket yang masih dipilih.
                withContext(Dispatchers.IO) {
                    TechOpsApi.post("/api/customer/app/tech/tickets/$ticketId/customer-chat/read", JSONObject())
                }
            } else {
                renderCustomerChatMessages()
            }
        }
    }

    // Chat per tiket/pelanggan lewat API ops; WA tetap jadi jalur cadangan.
    private var chatBox: LinearLayout? = null

    private fun renderChat() {
        extraBox.addView(sectionTitle("💬 Chat Admin (server)"))
        val box = LinearLayout(requireContext()).apply { orientation = LinearLayout.VERTICAL }
        chatBox = box
        extraBox.addView(box)
        renderChatMessages()
        val etMessage = input("Tulis pesan…")
        bindChatDraft(etMessage, "draft_admin_chat")
        extraBox.addView(etMessage)
        extraBox.addView(btn("📨 Kirim Chat", "#2563EB") {
            if (sendingAdminChat) return@btn
            val message = etMessage.text.toString().trim()
            if (message.isEmpty()) {
                toast("Pesan kosong")
                return@btn
            }
            sendingAdminChat = true
            val tid = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
            val payload = JSONObject()
                .put("message", message)
                .put("clientMessageId", stableDraftId("chat_admin_$tid", message))
            if (tid > 0) payload.put("ticketId", tid)
            postSync("Chat admin", "chat_message", tid, payload) {
                sendingAdminChat = false
                if (it) {
                    clearStableDraftId("chat_admin_$tid")
                    etMessage.setText("")
                }
                loadChat()
            }
        })
        if (!selectedIsGeneral()) {
            extraBox.addView(
                btnRow(
                    btn("📞 Telepon WA pelanggan", "#15803D") {
                        val target = selectedCustomer ?: selectedTask
                        if (target == null) toast("Pilih tugas/pelanggan dulu") else callWhatsApp(target)
                    },
                    btn("💬 Chat via WhatsApp (cadangan)", "#16A34A") {
                        val target = selectedCustomer ?: selectedTask
                        if (target == null) toast("Pilih tugas/pelanggan dulu") else openWhatsApp(target)
                    }
                )
            )
        }
    }

    private fun renderChatMessages() {
        val box = chatBox ?: return
        box.removeAllViews()
        if (chatItems.length() == 0) {
            box.addView(
                tv(
                    "Belum ada pesan chat admin. Pilih tiket untuk chat per tiket, atau kirim pesan umum di bawah.",
                    12.5f, Color.parseColor("#94A3B8")
                )
            )
            return
        }
        box.addView(tv("Menampilkan ${chatItems.length()} pesan terakhir (maks 100).",
            11.5f, Color.parseColor("#7DD3FC")))
        val seenAdminChat = mutableSetOf<String>()
        for (i in 0 until chatItems.length()) {
            val item = chatItems.optJSONObject(i) ?: continue
            val chatKey = str(item, "clientMessageId", "client_message_id")
                .ifEmpty { (net.gobes.billing.util.JsonRows.strictId(item, "id") ?: 0)
                    .takeIf { it > 0 }?.toString().orEmpty() }
            if (chatKey.isNotEmpty() && !seenAdminChat.add(chatKey)) continue
            val from = net.gobes.billing.data.pref.SessionManager.cleanDisplayName(str(item, "sender_name", "sender", "from")).ifEmpty {
                if (str(item, "sender_role") == "admin") "Admin" else "Teknisi"
            }
            box.addView(
                tv(
                    "$from: " + str(item, "message", "text", "body") +
                        "\n" + str(item, "created_at", "at"),
                    12.5f, Color.parseColor("#E2E8F0")
                ).apply {
                    setBackgroundColor(Color.parseColor("#1C2541"))
                    setPaddingDp(16, 10, 16, 10)
                }
            )
        }
    }

    /** Template balasan sopan teknisi (label to teks), selaras
     *  server utils/techChatTemplates.js. Konteks dari jenis
     *  tiket terpilih (Audit33 #14): pasang baru diawali salam
     *  + info kunjungan pemasangan, bukan mohon maaf gangguan. */
    private fun politeChatTemplates(): List<Pair<String, String>> {
        val nama = selectedName().ifEmpty { "Nama belum terbaca" }
        val teknisi = CustomerApplication.sessionManager.getCustomerName()
            .ifEmpty { "Teknisi Gobes Net" }
        val jam = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("Asia/Jakarta"))
            .get(java.util.Calendar.HOUR_OF_DAY)
        val waktu = when (jam) {
            in 4..10 -> "selamat pagi"
            in 11..14 -> "selamat siang"
            in 15..18 -> "selamat sore"
            else -> "selamat malam"
        }
        val sapaan = "Assalamualaikum, $waktu Kak $nama."
        val konteks = listOf(
            str(selectedTask, "ticket_type", "ticketType", "type"),
            str(selectedTask, "category", "kategori"),
            str(selectedTask, "subject", "title"),
            str(selectedTask, "description", "notes")
        ).joinToString(" ").lowercase().replace(Regex("[_-]+"), " ")
        val pasangBaru = Regex(
            "pasang\\s*baru|pemasangan|instalasi|install|" +
                "aktivasi\\s*baru|pendaftaran\\s*baru|survei\\s*pasang")
            .containsMatchIn(konteks)
        if (pasangBaru) {
            return listOf(
                "👋 Sapa & info kunjungan pasang" to
                    "$sapaan Saya $teknisi, teknisi Gobes Net. Terima kasih sudah mendaftar, Kakak. Saya akan berkunjung untuk pemasangan internet di rumah Kakak. Mohon izin, nanti saya kabari sebelum berangkat nggih.",
                "📅 Konfirmasi jadwal pasang" to
                    "Mohon izin konfirmasi jadwal pemasangan nggih, Kakak. Boleh saya tahu waktu Kakak ada di rumah? Nanti saya sesuaikan dan kabari lagi sebelum berangkat. Terima kasih.",
                "🛵 Dalam perjalanan pasang" to
                    "Baik Kakak $nama, saya sudah dalam perjalanan menuju lokasi untuk pemasangan. Mohon ditunggu nggih, nanti saya kabari lagi sesampainya di sana.",
                "📍 Minta titik lokasi pasang" to
                    "Mohon izin Kakak, boleh dibantu kirim titik lokasi (shareloc) rumahnya? Supaya saya tidak salah alamat dan pemasangan bisa berjalan lancar. Terima kasih.",
                "🏠 Sudah tiba untuk pasang" to
                    "Saya sudah tiba di depan rumah Kakak $nama untuk pemasangan internet. Mohon izin masuk untuk mulai memasang perangkatnya nggih.",
                "🔧 Sedang dipasang" to
                    "Pemasangannya sedang saya kerjakan nggih, Kakak. Nanti setelah selesai saya bantu cek internetnya bersama Kakak.",
                "⏳ Pemasangan butuh waktu" to
                    "Mohon izin Kakak, pemasangan masih membutuhkan waktu tambahan agar hasilnya rapi dan sinyalnya bagus. Saya usahakan secepatnya dan akan saya kabari perkembangannya.",
                "✅ Pemasangan selesai" to
                    "Alhamdulillah, pemasangan internet Kakak $nama sudah selesai. Mohon dibantu cek internetnya sekarang, apakah sudah lancar? Terima kasih sudah mempercayakan layanan Gobes Net.",
                "📅 Jadwal ulang" to
                    "Mohon maaf Kakak $nama, kunjungan pemasangan hari ini terpaksa dijadwalkan ulang. Boleh saya tahu waktu yang Kakak bisa? Nanti saya sesuaikan dan konfirmasi kembali.",
                "⭐ Minta penilaian" to
                    "Terima kasih sudah menggunakan layanan Gobes Net, Kakak $nama. Bila berkenan, mohon bantu beri penilaian untuk pekerjaan saya hari ini. Masukan Kakak sangat membantu kami jadi lebih baik.",
                "🙏 Penutup sopan" to
                    "Baik Kakak, terima kasih banyak. Semoga internetnya lancar terus. Saya $teknisi pamit dulu, sehat selalu nggih."
            )
        }
        return listOf(
            "👋 Sapa & perkenalan" to
                "$sapaan Saya $teknisi, teknisi Gobes Net yang menangani laporan Kakak. Mohon izin, saya bantu periksa kendalanya nggih.",
            "🙏 Mohon maaf gangguan" to
                "Mohon maaf atas gangguan yang Kakak alami. Laporan sudah kami terima dan sedang kami tindak lanjuti. Terima kasih sudah bersabar menunggu.",
            "🛵 Dalam perjalanan" to
                "Baik Kakak $nama, saya sudah dalam perjalanan menuju lokasi. Mohon ditunggu nggih, nanti saya kabari lagi sesampainya di sana.",
            "📍 Minta titik lokasi" to
                "Mohon izin Kakak, boleh dibantu kirim titik lokasi (shareloc) rumahnya? Supaya saya tidak salah alamat dan bisa sampai lebih cepat. Terima kasih.",
            "🏠 Sudah tiba" to
                "Saya sudah tiba di depan rumah Kakak $nama. Mohon izin masuk untuk memeriksa perangkatnya nggih.",
            "🔧 Sedang diperiksa" to
                "Sedang saya periksa dulu nggih Kakak. Nanti saya sampaikan penyebab dan hasil perbaikannya setelah selesai dicek.",
            "⏳ Butuh waktu tambahan" to
                "Mohon maaf Kakak, perbaikan masih membutuhkan waktu tambahan karena kendalanya perlu dicek lebih teliti. Saya usahakan secepatnya dan akan saya kabari perkembangannya.",
            "📅 Jadwal ulang" to
                "Mohon maaf Kakak $nama, kunjungan hari ini terpaksa dijadwalkan ulang. Boleh saya tahu waktu yang Kakak bisa? Nanti saya sesuaikan dan konfirmasi kembali.",
            "📶 Minta cek internet" to
                "Perbaikannya sudah selesai nggih Kakak. Mohon dibantu cek internetnya sekarang, apakah sudah normal kembali? Kalau masih ada kendala, silakan kabari saya di sini.",
            "✅ Selesai & terima kasih" to
                "Alhamdulillah, internet Kakak $nama sudah normal kembali. Terima kasih banyak atas kesabarannya. Bila nanti ada kendala lagi, silakan lapor lewat aplikasi atau chat ini nggih.",
            "⭐ Minta penilaian" to
                "Terima kasih sudah menggunakan layanan Gobes Net, Kakak $nama. Bila berkenan, mohon bantu beri penilaian untuk pekerjaan saya hari ini. Masukan Kakak sangat membantu kami jadi lebih baik.",
            "🙏 Penutup sopan" to
                "Baik Kakak, terima kasih banyak. Semoga internetnya lancar terus. Saya $teknisi pamit dulu, sehat selalu nggih."
        )
    }

    private fun loadChat() {
        val ticketId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        val gen = ++chatGen
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                val path = if (ticketId > 0) "/api/customer/app/tech/chat?ticketId=$ticketId&limit=100"
                else "/api/customer/app/tech/chat?limit=100"
                TechOpsApi.get(path)
            }
            if (!isAdded || gen != chatGen) return@launch
            if (ticketId != ((net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0)) return@launch
            if (result.ok) {
                chatItems = dataArray(result)
                renderChatMessages()
                withContext(Dispatchers.IO) {
                    TechOpsApi.post("/api/customer/app/tech/chat/read", JSONObject())
                }
            } else {
                renderChatMessages()
            }
        }
    }

    private fun renderSop() {
        extraBox.addView(sectionTitle("📖 SOP Lapangan"))
        val card = card()
        val box = inner(card)
        val localSop = """
            1. Sapa pelanggan, sebut nama & dari GobesNet, minta izin masuk.
            2. Konfirmasi barang yang dibawa/diserahkan: nama barang, jumlah, kondisi, centang diterima, nama penerima.
            3. Cek redaman RX: bagus ≥ -20 dBm, cukup -20 s.d. -25, lemah -25 s.d. -28, kritis < -28.
            4. Periksa konektor, sambungan, splitter, dan ODP sebelum mengganti modem.
            5. Pastikan PPPoE terhubung dan WiFi dites di HP pelanggan.
            6. Rapikan kabel dan tutup ODP kembali.
            7. Isi checklist, laporan stok (ada bahan terpakai + jumlah, atau tidak pakai bahan + alasan), catatan hasil, nama penerima, centang Pekerjaan diterima.
            8. Jelaskan cara lapor gangguan dan masa garansi pekerjaan.
            9. Jangan meminta pembayaran di luar ketentuan perusahaan.
        """.trimIndent()
        // SOP lama dari server bisa masih menyuruh foto sebelum/sesudah/
        // stok; baris instruksi foto itu tidak ditampilkan lagi karena
        // tombol foto teknisi sudah dihilangkan (absen selfie tetap).
        fun tanpaInstruksiFoto(text: String): String = text.lines()
            .filterNot { line ->
                val l = line.lowercase()
                "foto" in l && ("sebelum" in l || "sesudah" in l ||
                    "stok" in l || "bahan" in l || "cap waktu" in l || "kondisi" in l)
            }.joinToString("\n").trim()
        box.addView(
            tv(
                sopText?.let { tanpaInstruksiFoto(it) }?.takeIf { it.isNotBlank() }
                    ?: ((sopNote?.let { "$it\n\n" } ?: "SOP dari server tidak tersedia.\n\n") +
                        "SOP umum lokal:\n\n" + localSop),
                12.5f, Color.parseColor("#E2E8F0")
            )
        )
        extraBox.addView(card)
    }

    private fun dailyReportText(): String {
        fun c(key: String, fallback: Int) = net.gobes.billing.util.JsonRows.strictCountInt(statsJson, key) ?: fallback
        val baru = c("baru", tasks.count { it.sStr("_bucket") == "baru" || (str(it, "status").lowercase() == "open" && (net.gobes.billing.util.JsonRows.strictId(it, "technician_id") ?: 0) <= 0) })
        val proses = c("proses", tasks.count { str(it, "status").lowercase() == "in_progress" })
        val menunggu = c("pending", tasks.count { str(it, "status").lowercase() == "pending" })
        val terlambat = c("terlambat", tasks.count { isOverdue(it) })
        val techName = CustomerApplication.sessionManager.getCustomerName().ifEmpty { "Teknisi" }
        val wib = java.util.TimeZone.getTimeZone("Asia/Jakarta")
        val todayKey = SimpleDateFormat("yyyy-MM-dd", Locale.US)
            .apply { timeZone = wib }.format(Date())
        val today = SimpleDateFormat("dd/MM/yyyy", Locale("id", "ID"))
            .apply { timeZone = wib }.format(Date())
        // Selesai hari ini: tanggal selesai (completed_at, cadangan
        // updated_at) harus jatuh hari ini WIB; selesai kemarin tidak ikut.
        fun selesaiHariIni(t: JSONObject): Boolean {
            if (!isResolved(t)) return false
            val raw = str(t, "completed_at", "completedAt")
                .ifEmpty { str(t, "updated_at", "updatedAt") }
            val ms = parseTime(raw) ?: return false
            return SimpleDateFormat("yyyy-MM-dd", Locale.US)
                .apply { timeZone = wib }.format(Date(ms)) == todayKey
        }
        val doneToday = tasks.filter { selesaiHariIni(it) }
        val serverDoneToday = (net.gobes.billing.util.JsonRows.strictCountInt(statsJson, "selesaiHariIni") ?: -1)?.takeIf { it >= 0 }
            ?: dailyReportJson?.optJSONObject("stats")
                ?.let { net.gobes.billing.util.JsonRows.strictCountInt(it, "ticketsCompleted") }
        val selesaiHariIni = serverDoneToday ?: doneToday.size
        val resolvedNames = doneToday
            .joinToString("\n") {
                "- ${ticketLabel(it)} " + str(it, "customer_name", "name") +
                    ": " + str(it, "subject", "title")
            }
            .ifEmpty { "- (belum ada yang selesai hari ini tercatat)" }
        return "Laporan Harian Teknisi GobesNet\n" +
            "Teknisi: $techName\nTanggal: $today\n" +
            "Baru: $baru • Proses: $proses • Menunggu: $menunggu • " +
            "Selesai hari ini: $selesaiHariIni • Terlambat: $terlambat\n" +
            "Antrean saat terputus: ${store.queue().length()}\n" +
            "Pekerjaan selesai hari ini:\n$resolvedNames"
    }

    private fun dailyDraftKey(kind: String): String {
        val todayKey = SimpleDateFormat("yyyy-MM-dd", Locale.US)
            .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
            .format(Date())
        return kind + "_" +
            CustomerApplication.sessionManager.accountScopeKey() + "_" + todayKey
    }

    private fun renderDailyReport() {
        extraBox.addView(sectionTitle("📋 Laporan Harian"))
        val card = card()
        val box = inner(card)
        box.addView(tv(dailyReportText(), 12.5f, Color.parseColor("#E2E8F0")))
        dailyReportJson?.let { daily ->
            val stats = daily.optJSONObject("stats")
            val report = daily.optJSONObject("report")
            box.addView(
                tv(
                    "\nData server hari ini: selesai ${net.gobes.billing.util.JsonRows.strictCountInt(stats, "ticketsCompleted")?.toString() ?: "belum terbaca"}, " +
                        "proses ${net.gobes.billing.util.JsonRows.strictCountInt(stats, "ticketsInProgressNow")?.toString() ?: "belum terbaca"}, " +
                        "event ${net.gobes.billing.util.JsonRows.strictCountInt(stats, "events")?.toString() ?: "belum terbaca"}" +
                        if (report != null) "\nLaporan tersimpan di server: " + str(report, "summary").take(160)
                        else "\nLaporan hari ini belum tersimpan di server.",
                    12f, Color.parseColor("#7DD3FC")
                )
            )
        }
        val etObstacles = input("Kendala hari ini (boleh kosong)")
        etObstacles.setText(store.draft(dailyDraftKey("daily_obstacles")))
        etObstacles.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                store.putDraft(dailyDraftKey("daily_obstacles"), s?.toString().orEmpty())
            }
            override fun afterTextChanged(s: Editable?) {}
        })
        val etPlan = input("Rencana besok (boleh kosong)")
        etPlan.setText(store.draft(dailyDraftKey("daily_plan")))
        etPlan.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                store.putDraft(dailyDraftKey("daily_plan"), s?.toString().orEmpty())
            }
            override fun afterTextChanged(s: Editable?) {}
        })
        box.addView(etObstacles)
        box.addView(etPlan)
        box.addView(btn("📨 Kirim Laporan ke Server", "#2563EB") {
            postSync(
                "Laporan harian", "daily_report", 0,
                JSONObject()
                    .put("summary", dailyReportText())
                    .put("obstacles", etObstacles.text.toString().trim())
                    .put("planTomorrow", etPlan.text.toString().trim())
                    .put("date", SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }.format(Date()))
                    // Audit 17 #8: laporan hari ini sudah ada di
                    // server = kiriman ini revisi eksplisit (server
                    // menolak edit tanpa penanda; revisi tidak
                    // mengirim WA/Telegram ulang).
                    .put("revision", dailyReportJson?.optJSONObject("report") != null)
                    .put("clientReportId", store.draft(dailyDraftKey("daily_client_id"))
                        .ifBlank { newClientId().also {
                            store.putDraft(dailyDraftKey("daily_client_id"), it) } })
            ) { loadAll() }
        })
        box.addView(btn("🔗 Bagikan Laporan (WA/aplikasi lain)", "#334155") {
            try {
                startActivity(
                    Intent.createChooser(
                        Intent(Intent.ACTION_SEND).apply {
                            type = "text/plain"
                            putExtra(Intent.EXTRA_TEXT, dailyReportText())
                        },
                        "Bagikan laporan harian"
                    )
                )
            } catch (_: Exception) {
                toast("Tidak ada aplikasi untuk berbagi")
            }
        })
        extraBox.addView(card)
    }

    private fun renderWarrantyAndTools() {
        extraBox.addView(sectionTitle("🛡️ Garansi & Alat Tertinggal"))
        val taskId = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
        if (taskId > 0) {
            extraBox.addView(
                tv(
                    warrantyText ?: "Garansi tiket #$taskId: " +
                        (str(selectedTask, "warranty_until").let {
                            if (it.isEmpty()) "belum dicatat (diisi saat penyelesaian)" else "berlaku sampai " + fmtRawTime(it)
                        }),
                    12.5f, Color.parseColor("#CBD5E1")
                ).apply { setPaddingDp(0, 0, 0, 6) }
            )
            extraBox.addView(btn("🛡️ Cek Garansi Tiket Ini ke Server", "#334155") {
                viewLifecycleOwner.lifecycleScope.launch {
                    val result = withContext(Dispatchers.IO) {
                        TechOpsApi.get("/api/customer/app/tech/tickets/$taskId/warranty")
                    }
                    if (!isAdded) return@launch
                    val data = result.json?.optJSONObject("data")
                    warrantyText = if (result.ok && data != null) {
                        "Garansi tiket #$taskId: " +
                            (str(data, "warrantyUntil").let {
                                if (it.isEmpty()) str(data, "note").ifEmpty { "belum dicatat" }
                                else "berlaku sampai " + fmtRawTime(it) +
                                    when (net.gobes.billing.util.JsonRows.strictBoolean(data, "active")) {
                                        true -> " (aktif)"; false -> " (lewat)"
                                        null -> " (status belum terbaca)" }
                            }) +
                            (if (data.has("warrantyDays") && !data.isNull("warrantyDays"))
                                " • ${net.gobes.billing.util.JsonRows.strictCountInt(data, "warrantyDays")?.toString() ?: "belum terbaca"} hari" else "")
                    } else "Cek garansi gagal: ${result.message}"
                    renderExtras()
                }
            })
        } else {
            extraBox.addView(
                tv(
                    "Pilih tiket untuk melihat garansi pekerjaan. Klaim garansi dibuatkan tiket baru untuk pelanggan terpilih.",
                    12.5f, Color.parseColor("#94A3B8")
                )
            )
        }
        val localWarranty = store.localList("warranty")
        for (i in 0 until minOf(localWarranty.length(), 5)) {
            val item = localWarranty.optJSONObject(i) ?: continue
            extraBox.addView(
                tv(
                    "• Klaim tercatat: " + item.sStr("customerName") +
                        " — " + item.sStr("description") +
                        " (" + item.sStr("at") + ")",
                    12f, Color.parseColor("#CBD5E1")
                )
            )
        }
        extraBox.addView(btn("🛡️ Catat Klaim Garansi (buat tiket)", "#7C3AED") {
            if (selectedCustomerId() == 0) {
                toast("Pilih pelanggan/tiket dulu agar klaim jadi tiket pelanggan itu")
                return@btn
            }
            formDialog(
                "Klaim Garansi",
                listOf("Nama pelanggan", "Barang / pekerjaan", "Keluhan")
            ) { values ->
                val body = JSONObject()
                    .put("customerName", values[0])
                    .put("item", values[1])
                    .put("description", values[2])
                    .put("at", TechPhotoUtil.nowText())
                store.addLocal("warranty", body)
                val payload = JSONObject()
                    .put("customerId", selectedCustomerId())
                    .put("subject", "Klaim garansi: " + values[1])
                    .put("message", values[2])
                    .put("priority", "high")
                    .put("category", "garansi")
                    .put("assignToMe", true)
                    .put("clientTicketId", stableDraftId(
                        "warranty_" + selectedCustomerId(),
                        values.joinToString("\n")))
                postSync("Klaim garansi " + values[0], "ticket_create", 0, payload) { sent ->
                    if (sent) clearStableDraftId("warranty_" + selectedCustomerId())
                    loadAll()
                }
                renderExtras()
            }
        })

        val localTools = store.localList("tools_left")
        for (i in 0 until minOf(localTools.length(), 5)) {
            val item = localTools.optJSONObject(i) ?: continue
            extraBox.addView(
                tv(
                    "• Alat tertinggal: " + item.sStr("tool") +
                        " di " + item.sStr("location") +
                        " (" + item.sStr("at") + ")",
                    12f, Color.parseColor("#FDE68A")
                )
            )
        }
        extraBox.addView(btn("🧰 Lapor Alat Tertinggal", "#D97706") {
            formDialog(
                "Alat Tertinggal",
                listOf("Nama alat", "Lokasi / pelanggan", "Catatan")
            ) { values ->
                val body = JSONObject()
                    .put("tool", values[0])
                    .put("location", values[1])
                    .put("note", values[2])
                    .put("at", TechPhotoUtil.nowText())
                store.addLocal("tools_left", body)
                val tid = (net.gobes.billing.util.JsonRows.strictId(selectedTask, "id") ?: 0) ?: 0
                if (tid > 0 && selectedTaskOwned()) {
                    postSync(
                        "Alat tertinggal tiket #$tid", "tools_left", tid,
                        JSONObject().put(
                            "toolsLeft",
                            values[0] + " di " + values[1] + " — " + values[2]
                        )
                    )
                } else {
                    toast("Tercatat lokal. Pilih tiket milik Anda agar laporan alat masuk server.")
                }
                renderExtras()
            }
        })

        extraBox.addView(
            tv(
                "\nCreated by Cyber 004 • GobesNet Teknisi Lengkap v" + net.gobes.billing.BuildConfig.VERSION_NAME,
                11f, Color.parseColor("#64748B")
            ).apply { gravity = Gravity.CENTER }
        )
    }

    private fun formDialog(title: String, hints: List<String>, onSubmit: (List<String>) -> Unit) {
        val layout = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 12, 24, 4)
        }
        val fields = hints.map { hint ->
            input(hint).also { layout.addView(it) }
        }
        if (selectedName().isNotEmpty() && hints.first().contains("pelanggan", ignoreCase = true)) {
            fields.first().setText(selectedName())
        }
        AlertDialog.Builder(requireContext())
            .setTitle(title)
            .setView(layout)
            .setPositiveButton("Simpan", null)
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                        val values = fields.map { it.text.toString().trim() }
                        if (values.any { it.isEmpty() }) {
                            // Dialog tetap terbuka, isian tidak hilang.
                            toast("Semua kolom wajib diisi")
                        } else {
                            dialog.dismiss()
                            onSubmit(values)
                        }
                    }
                }
                dialog.show()
            }
    }
}

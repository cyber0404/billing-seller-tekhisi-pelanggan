package net.gobes.billing.ui.tech

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.databinding.FragmentTechHomeBinding
import net.gobes.billing.databinding.ItemTechTaskBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

data class TechTaskItem(
    val id: Int,
    val customerName: String,
    val customerPhone: String,
    val customerAddress: String,
    val subject: String,
    val message: String,
    val status: String,
    val notes: String,
    val createdAt: String,
    val isAssignedToMe: Boolean,
    val isOpenPool: Boolean,
    // v187: jenis/kategori + jadwal; customerId null = tugas umum.
    val customerId: Int? = null,
    val customerIdKnown: Boolean = false,
    // Definisi server is_consumer (berpelanggan vs umum);
    // null = payload lama, turun ke kategori/customer_id.
    val isConsumer: Boolean? = null,
    val category: String = "",
    val scheduledAtMs: Long? = null,
    val scheduledAtText: String = "",
    val dueAtText: String = ""
) {
    val isGeneral: Boolean
        get() = if (isConsumer != null) !isConsumer
            else (customerIdKnown && customerId == null) ||
            category.lowercase().replace('-', '_').replace(' ', '_') in
                setOf("umum", "general", "pemeliharaan", "perawatan",
                    "maintenance", "tugas_umum", "admin",
                    "cek_jalur", "stok", "stock", "inventaris") ||
            customerName.startsWith("Tugas Umum", true)
    val isCancelled: Boolean
        get() = status in setOf("cancelled", "canceled")
    val isFutureScheduled: Boolean
        get() = !isCancelled &&
            status !in setOf("resolved", "closed") &&
            (scheduledAtMs ?: 0L) > System.currentTimeMillis()
    val kindLabel: String
        get() = if (isGeneral) "Tugas Umum" else when (
            category.lowercase().replace('-', '_').replace(' ', '_')) {
            "", "keluhan", "complaint", "gangguan", "perbaikan",
            "repair", "kunjungan" -> "Keluhan"
            "pemasangan", "install", "installation", "pasang_baru" ->
                "Pemasangan"
            "survei", "survey" -> "Survei"
            "penarikan", "tarik", "dismantle" -> "Penarikan"
            "garansi", "warranty" -> "Garansi"
            "darurat", "emergency", "gangguan_massal" -> "Darurat"
            else -> category.replace('_', ' ').replace('-', ' ')
                .trim().replaceFirstChar { it.uppercase() }
                .ifEmpty { "Keluhan" }
        }
}

class TechHomeFragment : Fragment() {
    private var _binding: FragmentTechHomeBinding? = null
    private val binding get() = _binding!!

    private var allAssignedTasks = mutableListOf<TechTaskItem>()
    private var allOpenTasks = mutableListOf<TechTaskItem>()
    private var allResolvedTasks = mutableListOf<TechTaskItem>()
    private var displayedTasks = mutableListOf<TechTaskItem>()
    private lateinit var adapter: TechTasksAdapter
    private var currentFilterMode = 0
    private var deepNoticeShown = false // 0 = Assigned, 1 = Open Pool, 2 = All, 3 = Resolved

    private val whatsAppCallPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { WhatsAppCall.onPermissionResult(this) }

    // v188: GET teknisi fallback LAN/ZeroTier -> www sama cek
    // absensi; POST non-idempoten tidak diulang.
    private fun httpClient() = OkHttpClient.Builder()
        .addInterceptor(net.gobes.billing.data.pref.WwwFallback
            .interceptor { req -> req.method == "GET" })
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private fun getBaseUrl(): String {
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (base.endsWith("/")) base.dropLast(1) else base
    }

    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    private fun readBoundedBody(resp: okhttp3.Response): String? {
        val body = resp.body ?: return null
        return body.byteStream().use { input ->
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(8192); var total = 0
            while (true) {
                val n = input.read(buf); if (n < 0) break
                total += n; if (total > 2_097_152) return@use null
                out.write(buf, 0, n)
            }
            out.toString("UTF-8")
        }
    }

    private var lastNavAt = 0L
    private fun navGuard(): Boolean {
        if (!isAdded || parentFragmentManager.isStateSaved) return false
        val now = System.currentTimeMillis()
        if (now - lastNavAt < 600L) return false
        lastNavAt = now; return true
    }
    private fun stableRequestId(key: String): String {
        val prefs = requireContext().getSharedPreferences("tech_home_req", android.content.Context.MODE_PRIVATE)
        val scope = CustomerApplication.sessionManager.accountScopeKey()
        val k = scope + "_" + key
        return prefs.getString(k, null)?.takeIf { it.isNotBlank() } ?: run {
            val id = java.util.UUID.randomUUID().toString()
            prefs.edit().putString(k, id).commit(); id
        }
    }
    private fun clearRequestId(key: String) {
        try { requireContext().getSharedPreferences("tech_home_req", android.content.Context.MODE_PRIVATE)
            .edit().remove(CustomerApplication.sessionManager.accountScopeKey() + "_" + key).commit() } catch (_: Exception) {}
    }


    override fun onCreateView(
        inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?
    ): View {
        _binding = FragmentTechHomeBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        // v188: layar kerja teknisi terkunci sebelum absen
        // masuk hari ini, dari pintu mana pun dibuka.
        if ((activity as? net.gobes.billing.ui.main.MainActivity)
                ?.guardTechAttendancePublic() == false) return
        super.onViewCreated(view, savedInstanceState)

        binding.tvTechName.text = CustomerApplication.sessionManager.getCustomerName().ifBlank { "Teknisi Lapangan" }
        refreshNotifHealthBanner()

        adapter = TechTasksAdapter(
            tasks = displayedTasks,
            onWhatsAppClick = { task -> openWhatsApp(task) },
            onWhatsAppCallClick = { task -> callWhatsApp(task) },
            onMapsClick = { task -> openMaps(task) },
            onActionClick = { task -> handleTaskAction(task) }
        )

        binding.rvTechTasks.layoutManager = LinearLayoutManager(context)
        binding.rvTechTasks.adapter = adapter
        binding.rvTechTasks.itemAnimator = null
        binding.rvTechTasks.setHasFixedSize(false)

        binding.swipeRefresh.setOnRefreshListener { fetchDashboardData() }
        // Footer versi asli dari build, bukan teks karangan.
        binding.tvTechVersion.text =
            "GobesNet Billing v" + net.gobes.billing.BuildConfig.VERSION_NAME +
            " (" + net.gobes.billing.BuildConfig.VERSION_CODE + ") • Created by Cyber 004"
        // Satu-satunya penggulung halaman = NestedScrollView luar.
        // RecyclerView wrap_content + nested scrolling mati: daftar
        // mengembang setinggi seluruh kartu, sentuhan di kartu tugas
        // menggulung halaman. Tinggi tetap (dulu 62% layar) membuat
        // scroll macet/terjebak di kartu (video Imam 25 Des, v163/v164).
        binding.rvTechTasks.isNestedScrollingEnabled = false
        binding.rvTechTasks.overScrollMode = View.OVER_SCROLL_NEVER


        binding.btnTechMapPppoe.setOnClickListener {
            if (!navGuard()) return@setOnClickListener
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, net.gobes.billing.ui.map.NetworkMapFragment.newInstance("pppoe"))
                .addToBackStack(null).commit()
        }
        binding.btnTechMapVoucher.setOnClickListener {
            if (!navGuard()) return@setOnClickListener
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, net.gobes.billing.ui.map.NetworkMapFragment.newInstance("voucher"))
                .addToBackStack(null).commit()
        }

        binding.btnTechMonitor.setOnClickListener {
            if (!navGuard()) return@setOnClickListener
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, TechMonitorFragment())
                .addToBackStack(null).commit()
        }

        binding.btnTechOps.setOnClickListener {
            if (!navGuard()) return@setOnClickListener
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, TechOpsFragment())
                .addToBackStack(null).commit()
        }

        binding.btnTechDailyReport.setOnClickListener {
            if (!navGuard()) return@setOnClickListener
            // v188: laporan harian jalan terlihat, mendarat
            // langsung di bagian laporan (bukan terkubur).
            val fragment = TechOpsFragment().apply {
                arguments = android.os.Bundle().apply {
                    putString("open_section", "daily")
                }
            }
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, fragment)
                .addToBackStack(null).commit()
        }

        binding.btnTechSettings.setOnClickListener {
            if (!navGuard()) return@setOnClickListener
            // v187: profil/pengaturan teknisi membuka
            // TechProfileFragment (profil teknisi + jalan ke
            // Pengaturan Aplikasi), bukan profil pelanggan.
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, TechProfileFragment())
                .addToBackStack(null).commit()
        }

        binding.btnTechAttendance.setOnClickListener {
            if (!navGuard()) return@setOnClickListener
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, TechAttendanceFragment())
                .addToBackStack(null).commit()
        }

        // Langkah 2 tombol besar: langsung ke daftar Tugas Saya di bawah.
        binding.btnTechMyTasks.setOnClickListener {
            currentFilterMode = 0
            updateFilterButtonStyles()
            applyFilter()
            // Gulung halaman luar ke tab filter + daftar tugas
            // (RecyclerView tidak menggulung sendiri lagi).
            binding.scrollTechHome.post {
                binding.scrollTechHome.smoothScrollTo(
                    0, binding.hsvTechTaskTabs.top)
            }
            Toast.makeText(
                context,
                if (allAssignedTasks.isEmpty()) "Belum ada tugas untuk Anda. Cek Antrean Tiket Baru di bawah."
                else "Ini tugas Anda. Tekan tombol besar di kartu untuk mulai.",
                Toast.LENGTH_LONG
            ).show()
        }

        setupFilterButtons()
        fetchDashboardData()
    }

    private fun setupFilterButtons() {
        binding.btnFilterAssigned.setOnClickListener {
            currentFilterMode = 0
            updateFilterButtonStyles()
            applyFilter()
        }
        binding.btnFilterOpen.setOnClickListener {
            currentFilterMode = 1
            updateFilterButtonStyles()
            applyFilter()
        }
        binding.btnFilterAll.setOnClickListener {
            currentFilterMode = 2
            updateFilterButtonStyles()
            applyFilter()
        }
        binding.btnFilterResolved.setOnClickListener {
            currentFilterMode = 3
            updateFilterButtonStyles()
            applyFilter()
        }
    }

    private fun updateFilterButtonStyles() {
        binding.btnFilterAssigned.text = "Tugas Saya (${allAssignedTasks.size})"
        binding.btnFilterOpen.text = "Antrean (${allOpenTasks.size})"
        binding.btnFilterAll.text = "Semua (${(allAssignedTasks + allOpenTasks + allResolvedTasks).distinctBy { it.id }.size})"
        binding.btnFilterResolved.text = "Selesai (${allResolvedTasks.size})"
        // Audit45 R3: satu jalur chip filter (warna kontras +
        // label/status terpilih untuk pembaca layar).
        val buttons = listOf(binding.btnFilterAssigned, binding.btnFilterOpen, binding.btnFilterAll, binding.btnFilterResolved)
        for (i in buttons.indices) {
            net.gobes.billing.util.ThemeManager.styleFilterChip(
                buttons[i], i == currentFilterMode)
        }
    }

    private fun applyFilter() {
        displayedTasks.clear()
        when (currentFilterMode) {
            0 -> displayedTasks.addAll(allAssignedTasks)
            1 -> displayedTasks.addAll(allOpenTasks)
            2 -> {
                // Semua termasuk selesai, anti-dobel per id.
                displayedTasks.addAll(
                    (allAssignedTasks + allOpenTasks + allResolvedTasks).distinctBy { it.id }
                )
            }
            3 -> displayedTasks.addAll(allResolvedTasks)
        }
        // Deep-link tiket: tiket tujuan paling atas; bila filter
        // sekarang menyembunyikannya, ambil dari semua daftar.
        val deepTicketId = arguments?.getLong("ticket_id", 0) ?: 0
        if (deepTicketId > 0) {
            val all = (allAssignedTasks + allOpenTasks + allResolvedTasks)
                .distinctBy { it.id }
            val match = all.firstOrNull { it.id.toLong() == deepTicketId }
            if (match != null) {
                displayedTasks.removeAll { it.id == match.id }
                displayedTasks.add(0, match)
            } else if ((allAssignedTasks.isNotEmpty() || allOpenTasks.isNotEmpty() ||
                    allResolvedTasks.isNotEmpty()) && !deepNoticeShown) {
                // v187: tiket tujuan di luar daftar tampil tetap
                // dibuka per tiket di Teknisi Lengkap, bukan
                // berhenti di beranda dengan toast saja.
                deepNoticeShown = true
                Toast.makeText(context,
                    "Membuka tiket #$deepTicketId dari notifikasi…",
                    Toast.LENGTH_SHORT).show()
                val fragment = TechOpsFragment().apply {
                    arguments = Bundle().apply {
                        putInt("initialTicketId", deepTicketId.toInt())
                    }
                }
                parentFragmentManager.beginTransaction()
                    .replace(R.id.fragment_container, fragment)
                    .addToBackStack(null).commit()
            }
        }
        adapter.notifyDataSetChanged()

        if (displayedTasks.isEmpty()) {
            binding.layoutEmptyTasks.visibility = View.VISIBLE
            binding.rvTechTasks.visibility = View.GONE
        } else {
            binding.layoutEmptyTasks.visibility = View.GONE
            binding.rvTechTasks.visibility = View.VISIBLE
        }
    }

    private var dashSeq = 0
    private fun fetchDashboardData() {
        if (view == null) return
        val seq = ++dashSeq
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val techId = CustomerApplication.sessionManager.getCustomerId()
            // Tanpa id akun jangan pakai id teknisi lain (dulu 1);
            // server mengambil identitas dari token.
            val url = if (techId > 0)
                "$baseSnapshot/api/customer/app/tech/dashboard?techId=$techId"
            else "$baseSnapshot/api/customer/app/tech/dashboard"
            // v188: fallback www sama cek absensi (teknisi di
            // luar LAN/data seluler tidak lagi statistik "—"),
            // dan sebab gagal dibaca jujur, tidak ditelan.
            var httpCode = 0
            var errorBody = ""
            var networkFailed = false
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer $tokenSnapshot")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    httpCode = resp.code
                    val body = readBoundedBody(resp)
                    if (resp.isSuccessful) body else {
                        errorBody = body.orEmpty(); null
                    }
                } catch (_: Exception) { networkFailed = true; null }
            }

            if (_binding == null || seq != dashSeq ||
                CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot) return@launch
            binding.swipeRefresh.isRefreshing = false
            if (responseStr == null) {
                binding.tvCountAssigned.text = "—"
                binding.tvCountOpen.text = "—"
                binding.tvCountResolved.text = "—"
                val errJson = try { JSONObject(errorBody) }
                    catch (_: Exception) { null }
                val errCode = errJson?.let {
                    net.gobes.billing.util.JsonRows.clean(it, "code") }
                    .orEmpty()
                val errMsg = errJson?.let {
                    net.gobes.billing.util.JsonRows.serverToastText(
                        net.gobes.billing.util.JsonRows.clean(it, "message"), "") }
                    .orEmpty()
                when {
                    httpCode == 403 && errCode.startsWith("ATTENDANCE") -> {
                        Toast.makeText(context,
                            "🔒 " + errMsg.ifBlank {
                                "Absen masuk wajib dulu sebelum membuka tugas." },
                            Toast.LENGTH_LONG).show()
                        parentFragmentManager.beginTransaction()
                            .replace(R.id.fragment_container,
                                TechAttendanceFragment())
                            .commit()
                    }
                    httpCode == 401 -> Toast.makeText(context,
                        "🔑 Sesi login berakhir. Keluar lalu login lagi sebagai teknisi.",
                        Toast.LENGTH_LONG).show()
                    networkFailed -> Toast.makeText(context,
                        "📡 Server tidak terjangkau (sinyal/jaringan). Statistik belum terbaca, daftar di bawah data terakhir. Tarik untuk mencoba lagi.",
                        Toast.LENGTH_LONG).show()
                    httpCode >= 500 -> Toast.makeText(context,
                        "⚠️ Server gagal memuat data tugas. Tarik untuk mencoba lagi; bila berulang laporkan admin.",
                        Toast.LENGTH_LONG).show()
                    else -> Toast.makeText(context,
                        "⚠️ Data tugas gagal dimuat" +
                            (if (errMsg.isNotBlank()) ": $errMsg" else "") +
                            " Tarik untuk mencoba lagi.",
                        Toast.LENGTH_LONG).show()
                }
            }
            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    val data = if (net.gobes.billing.util.JsonRows.successTrue(json))
                        json.optJSONObject("data") else null
                    if (data == null) {
                        binding.tvCountAssigned.text = "—"
                        binding.tvCountOpen.text = "—"
                        binding.tvCountResolved.text = "—"
                        Toast.makeText(context,
                            "⚠️ Data tugas belum terbaca dari server — statistik belum terbaca, daftar di bawah data terakhir. Tarik untuk mencoba lagi.",
                            Toast.LENGTH_LONG).show()
                    }
                    if (data != null) {
                        val tech = data.optJSONObject("tech")
                        if (tech != null) {
                            val name = net.gobes.billing.data.pref.SessionManager
                                .cleanDisplayName(net.gobes.billing.util.JsonRows.clean(tech, "name"))
                                .ifBlank { "Nama teknisi belum terbaca" }
                            val area = net.gobes.billing.util.JsonRows.clean(tech, "area")
                                .ifBlank { "belum diatur — semua area" }
                            binding.tvTechName.text = name
                            binding.tvTechArea.text = "📍 Area: $area"
                        }


                        val assignedArr = data.optJSONArray("assignedTickets")
                        if (assignedArr == null) {
                            android.widget.Toast.makeText(context,
                                "⚠️ Daftar tugas saya belum terbaca dari server — ini bukan berarti kosong. Menampilkan data terakhir.",
                                android.widget.Toast.LENGTH_LONG).show()
                        } else {
                            val (rows, skipped) = net.gobes.billing.util.JsonRows.objects(assignedArr)
                            allAssignedTasks.clear()
                            rows.map { parseTaskItem(it, isAssigned = true, isOpen = false) }
                                // Tugas batal tetap tampil (aksi mati),
                                // tidak hilang diam-diam (v187).
                                .filter { it.id > 0 && it.status !in
                                    setOf("resolved", "closed") }
                                .distinctBy { it.id }
                                .forEach { allAssignedTasks.add(it) }
                            val invalidallAssignedTasks = rows.count {
                                net.gobes.billing.util.JsonRows.strictId(it, "id") == null }
                            net.gobes.billing.util.JsonRows.warnSkipped(context,
                                skipped + invalidallAssignedTasks, "tugas saya")
                        }

                        val openArr = data.optJSONArray("openTickets")
                        if (openArr == null) {
                            android.widget.Toast.makeText(context,
                                "⚠️ Daftar pool tugas belum terbaca dari server — ini bukan berarti kosong. Menampilkan data terakhir.",
                                android.widget.Toast.LENGTH_LONG).show()
                        } else {
                            val (rows, skipped) = net.gobes.billing.util.JsonRows.objects(openArr)
                            allOpenTasks.clear()
                            rows.map { parseTaskItem(it, isAssigned = false, isOpen = true) }
                                // Tugas batal tetap tampil (aksi mati),
                                // tidak hilang diam-diam (v187).
                                .filter { it.id > 0 && it.status !in
                                    setOf("resolved", "closed") }
                                .distinctBy { it.id }
                                .forEach { allOpenTasks.add(it) }
                            val invalidallOpenTasks = rows.count {
                                net.gobes.billing.util.JsonRows.strictId(it, "id") == null }
                            net.gobes.billing.util.JsonRows.warnSkipped(context,
                                skipped + invalidallOpenTasks, "pool tugas")
                        }

                        // Anti-dobel antar-tab: tiket yang sudah jadi
                        // tugas saya tidak tampil lagi di Pool.
                        val assignedIds = allAssignedTasks.map { it.id }.toSet()
                        allOpenTasks.removeAll { it.id in assignedIds }
                        val resolvedArr = data.optJSONArray("resolvedTickets")
                        if (resolvedArr == null) {
                            android.widget.Toast.makeText(context,
                                "⚠️ Daftar tugas selesai belum terbaca dari server — ini bukan berarti kosong. Menampilkan data terakhir.",
                                android.widget.Toast.LENGTH_LONG).show()
                        } else {
                            val (rows, skipped) = net.gobes.billing.util.JsonRows.objects(resolvedArr)
                            allResolvedTasks.clear()
                            rows.map { parseTaskItem(it, isAssigned = false, isOpen = false) }
                                .filter { it.id > 0 && it.status in
                                    setOf("resolved", "closed", "cancelled") }
                                .distinctBy { it.id }
                                .forEach { allResolvedTasks.add(it) }
                            val invalidallResolvedTasks = rows.count {
                                net.gobes.billing.util.JsonRows.strictId(it, "id") == null }
                            net.gobes.billing.util.JsonRows.warnSkipped(context,
                                skipped + invalidallResolvedTasks, "tugas selesai")
                        }

                        val activeIds = (allAssignedTasks + allOpenTasks).map { it.id }.toSet()
                        allResolvedTasks.removeAll { it.id in activeIds }
                        // Statistik: array hilang = belum terbaca, bukan stale.
                        binding.tvCountAssigned.text =
                            if (assignedArr == null) "—" else allAssignedTasks.size.toString()
                        binding.tvCountOpen.text =
                            if (openArr == null) "—" else allOpenTasks.size.toString()
                        binding.tvCountResolved.text =
                            if (resolvedArr == null) "—" else allResolvedTasks.size.toString()
                        // Sering Terputus Hari Ini (sumber sama NOC).
                        // Kosong tanpa meta segar = belum terbaca,
                        // bukan "tidak ada". Jam data selalu tampil.
                        val stArr = data.optJSONArray("seringTerputus")
                        val stMeta = data.optJSONObject("seringTerputusMeta")
                        val stFetchedAt = net.gobes.billing.util.JsonRows
                            .clean(stMeta, "fetchedAt")
                            .ifBlank {
                                if (stArr != null && stArr.length() > 0)
                                    net.gobes.billing.util.JsonRows.clean(
                                        stArr.optJSONObject(0), "fetchedAt")
                                else ""
                            }
                        val stJam = net.gobes.billing.util
                            .parseTanggalIdMillis(stFetchedAt)?.let { ms ->
                                "Data jam " + java.text.SimpleDateFormat(
                                    "HH.mm", java.util.Locale("id", "ID"))
                                    .apply {
                                        timeZone = java.util.TimeZone
                                            .getTimeZone("Asia/Jakarta")
                                    }.format(java.util.Date(ms)) + " WIB."
                            } ?: "Jam data belum terbaca."
                        val stStale = stMeta == null ||
                            stMeta.optBoolean("stale", true) ||
                            !stMeta.optBoolean("available", false)
                        binding.tvSeringTerputus.text = when {
                            stArr == null || stStale ->
                                "🔁 Sering Terputus Hari Ini: belum terbaca dari server. " + stJam
                            stArr.length() == 0 ->
                                "🔁 Sering Terputus Hari Ini: tidak ada pelanggan terputus hari ini. " + stJam
                            else -> buildString {
                                append("🔁 Sering Terputus Hari Ini\n")
                                for (i in 0 until stArr.length()) {
                                    val o = stArr.optJSONObject(i) ?: continue
                                    val nama = net.gobes.billing.util.JsonRows.clean(o, "nama")
                                        .ifBlank { "Nama belum terbaca" }
                                    val secret = net.gobes.billing.util.JsonRows.clean(o, "secret")
                                    val kali = net.gobes.billing.util.JsonRows
                                        .strictCountInt(o, "kaliTerputus")
                                    append("${i + 1}. $nama")
                                    if (secret.isNotBlank() && secret != nama) append(" ($secret)")
                                    append(" — " + (kali?.let { "$it kali terputus" }
                                        ?: "jumlah terputus belum terbaca"))
                                    append(if (o.optBoolean("online")) " • sekarang terhubung" else " • sekarang terputus")
                                    append("\n")
                                }
                                append(stJam)
                            }
                        }
                        updateFilterButtonStyles()
                        applyFilter()
                    }
                } catch (_: Exception) {}
            }
        }
    }

    private fun parseTaskItem(obj: JSONObject, isAssigned: Boolean, isOpen: Boolean): TechTaskItem {
        fun clean(vararg keys: String): String {
            for (key in keys) {
                val v = net.gobes.billing.util.JsonRows.clean(obj, key)
                if (v.isNotEmpty()) return v
            }
            return ""
        }
        // Status legacy Indonesia dinormalkan ke bentuk baku agar
        // tampil manusiawi dan tombolnya hidup (v187), bukan
        // "STATUS BELUM TERBACA" tombol mati.
        val status = when (clean("status").lowercase()
            .replace('-', '_').replace(' ', '_')) {
            "in_progress", "proses", "dikerjakan",
            "sedang_dikerjakan" -> "in_progress"
            "pending", "menunggu", "tertunda" -> "pending"
            "resolved", "done", "completed", "selesai" -> "resolved"
            "closed", "ditutup" -> "closed"
            "cancelled", "canceled", "batal", "dibatalkan" -> "cancelled"
            "assigned", "ditugaskan" -> "assigned"
            "scheduled", "terjadwal" -> "scheduled"
            "open", "baru" -> "open"
            else -> clean("status").lowercase()
        }
        val scheduledRaw = clean("scheduled_at", "scheduledAt", "jadwal")
        val dueRaw = clean("due_at", "dueAt")
        fun fmtRaw(raw: String): String =
            if (raw.isEmpty()) ""
            else net.gobes.billing.util.formatTanggalId(raw)
        return TechTaskItem(
            id = net.gobes.billing.util.JsonRows.strictId(obj, "id") ?: 0,
            customerName = clean("customer_name")
                .ifBlank { "Nama belum terbaca" },
            customerPhone = clean("customer_phone")
                .ifBlank { "Nomor belum terbaca" },
            customerAddress = clean("customer_address", "address",
                "location", "lokasi")
                .ifBlank { "Alamat belum terbaca" },
            subject = clean("subject", "title")
                .ifBlank { "Keluhan belum terbaca" },
            message = clean("message", "description")
                .ifBlank { "Isi keluhan belum terbaca" },
            status = status,
            notes = clean("technician_notes"),
            createdAt = net.gobes.billing.util.formatTanggalId(clean("created_at")),
            isAssignedToMe = isAssigned,
            isOpenPool = isOpen,
            customerId = net.gobes.billing.util.JsonRows
                .strictId(obj, "customer_id")
                ?: net.gobes.billing.util.JsonRows
                    .strictId(obj, "customerId"),
            customerIdKnown = obj.has("customer_id") ||
                obj.has("customerId"),
            isConsumer = if (obj.has("is_consumer") &&
                !obj.isNull("is_consumer"))
                obj.optBoolean("is_consumer") else null,
            category = clean("category", "kategori", "jenis",
                "jenis_tugas", "task_type", "ticket_type", "type"),
            scheduledAtMs = net.gobes.billing.util
                .parseTanggalIdMillis(scheduledRaw),
            scheduledAtText = fmtRaw(scheduledRaw),
            dueAtText = fmtRaw(dueRaw)
        )
    }

    // Nomor belum terbaca tidak pernah ditulis sebagai Tiket #0
    // di layar, pesan WA, maupun dialog.
    private fun ticketLabel(task: TechTaskItem): String =
        if (task.id > 0) "Tiket #${task.id}" else "Tiket nomor belum terbaca"

    private fun openWhatsApp(task: TechTaskItem) {
        if (task.isGeneral || task.isCancelled) {
            Toast.makeText(context,
                if (task.isCancelled)
                    "Tugas sudah dibatalkan, tombol kontak mati."
                else "Tugas umum tanpa pelanggan — tidak ada " +
                    "WhatsApp/Maps pelanggan.",
                Toast.LENGTH_LONG).show()
            return
        }
        val phone = task.customerPhone.replace(Regex("[^0-9]"), "")
        if (phone.length !in 9..15) {
            Toast.makeText(context, "Nomor WhatsApp pelanggan belum terbaca/tidak sah", Toast.LENGTH_SHORT).show()
            return
        }
        val targetPhone = if (phone.startsWith("0")) "62" + phone.substring(1) else phone
        val techName = CustomerApplication.sessionManager.getCustomerName().ifEmpty { "Teknisi" }
        val msg = net.gobes.billing.util.SapaanPelanggan.ensure(task.customerName, "Saya $techName dari Tim Teknisi ISP GobesNet terkait ${ticketLabel(task).lowercase()} (${task.subject}). Apakah saat ini dapat dikunjungi untuk pengecekan?", "gangguan")
        val uri = Uri.parse("https://wa.me/$targetPhone?text=" + URLEncoder.encode(msg, "UTF-8"))
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
            Toast.makeText(context, "Aplikasi WhatsApp tidak ditemukan", Toast.LENGTH_SHORT).show()
        }
    }

    private fun callWhatsApp(task: TechTaskItem) {
        if (task.isGeneral || task.isCancelled) {
            Toast.makeText(context,
                if (task.isCancelled)
                    "Tugas sudah dibatalkan, tombol kontak mati."
                else "Tugas umum tanpa pelanggan — tidak ada " +
                    "WhatsApp/Maps pelanggan.",
                Toast.LENGTH_LONG).show()
            return
        }
        val techName = CustomerApplication.sessionManager.getCustomerName().ifEmpty { "Teknisi" }
        WhatsAppCall.call(
            this,
            task.customerPhone,
            task.customerName,
            net.gobes.billing.util.SapaanPelanggan.ensure(task.customerName, "Saya $techName dari Tim Teknisi " +
                "GobesNet terkait ${ticketLabel(task).lowercase()} (${task.subject}).", "gangguan")
        ) { permissions -> whatsAppCallPermissionLauncher.launch(permissions) }
    }

    private fun openMaps(task: TechTaskItem) {
        if (task.isGeneral || task.isCancelled) {
            Toast.makeText(context,
                if (task.isCancelled)
                    "Tugas sudah dibatalkan, tombol kontak mati."
                else "Tugas umum tanpa pelanggan — tidak ada " +
                    "WhatsApp/Maps pelanggan.",
                Toast.LENGTH_LONG).show()
            return
        }
        val addr = task.customerAddress
        if (addr.isBlank() || addr == "-" || addr == "Alamat belum terbaca") {
            Toast.makeText(context, "Alamat pelanggan belum tersedia", Toast.LENGTH_SHORT).show()
            return
        }
        val uri = Uri.parse("geo:0,0?q=" + URLEncoder.encode(addr, "UTF-8"))
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
            Toast.makeText(context, "Aplikasi Maps tidak ditemukan", Toast.LENGTH_SHORT).show()
        }
    }

    private fun handleTaskAction(task: TechTaskItem) {
        if (task.id <= 0) {
            Toast.makeText(context,
                "Nomor tiket belum terbaca, tindakan dimatikan. Tarik untuk muat ulang.",
                Toast.LENGTH_LONG).show()
            return
        }
        if (task.isCancelled) {
            // Batal: lihat detail read-only di Teknisi Lengkap.
            Toast.makeText(context,
                "${ticketLabel(task)} sudah dibatalkan — detail hanya untuk dilihat.",
                Toast.LENGTH_LONG).show()
            openTaskDetail(task.id)
            return
        }
        // Tugas terjadwal masa depan: peringatan jelas sebelum
        // dikerjakan/diselesaikan dini (v187).
        if (task.isFutureScheduled) {
            AlertDialog.Builder(requireContext())
                .setTitle("🗓️ Tugas Terjadwal Masa Depan")
                .setMessage(
                    "${ticketLabel(task)} (${task.kindLabel}) " +
                        "terjadwal ${task.scheduledAtText} WIB. " +
                        "Belum waktunya dikerjakan/diselesaikan. " +
                        "Lanjut lebih awal hanya bila sudah disepakati.")
                .setPositiveButton("Ya, Kerjakan Lebih Awal") { _, _ ->
                    handleTaskActionNow(task)
                }
                .setNegativeButton("Batal, Tunggu Jadwal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
            return
        }
        handleTaskActionNow(task)
    }

    private fun openTaskDetail(ticketId: Int) {
        val fragment = TechOpsFragment().apply {
            arguments = Bundle().apply {
                putInt("initialTicketId", ticketId)
            }
        }
        parentFragmentManager.beginTransaction()
            .replace(R.id.fragment_container, fragment)
            .addToBackStack(null).commit()
    }

    private fun handleTaskActionNow(task: TechTaskItem) {
        if (task.isOpenPool) {
            // Ambil tiket
            AlertDialog.Builder(requireContext())
                .setTitle("✋ Ambil Tugas SPK ${ticketLabel(task)}")
                .setMessage(
                    if (task.isGeneral)
                        "Apakah Anda ingin mengambil tugas umum " +
                            "\"${task.subject}\" (${task.kindLabel})?"
                    else "Apakah Anda ingin mengambil tugas " +
                        "${task.kindLabel.lowercase()} untuk " +
                        "pelanggan ${task.customerName}?")
                .setPositiveButton("Ambil Tugas") { _, _ -> takeTicket(task.id) }
                .setNegativeButton("Batal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        } else if (task.status in setOf("open", "pending", "assigned", "scheduled")) {
            // Mulai / lanjutkan pengerjaan (pending tidak mati).
            updateTicketStatus(task.id, "in_progress",
                if (task.status == "pending") "Pengerjaan dilanjutkan dari status menunggu."
                else "Mulai pengerjaan oleh teknisi.")
        } else if (task.status == "in_progress") {
            // Selesaikan tiket dengan catatan
            showCompleteDialog(task)
        } else if (task.status in setOf("resolved", "closed")) {
            Toast.makeText(context, "${ticketLabel(task)} sudah selesai.", Toast.LENGTH_SHORT).show()
            openTaskDetail(task.id)
        } else {
            // Status belum dikenal tetap manusiawi + tombol hidup:
            // buka detail Teknisi Lengkap, jangan tombol mati.
            Toast.makeText(context,
                "Status ${ticketLabel(task).lowercase()} belum " +
                    "dikenal aplikasi; membuka detail tugas.",
                Toast.LENGTH_LONG).show()
            openTaskDetail(task.id)
        }
    }

    private fun showCompleteDialog(task: TechTaskItem) {
        // Tidak ada lagi selesai cepat tanpa laporan stok. Setiap
        // perbaikan/pemasangan wajib lewat formulir pengerjaan lengkap:
        // foto, checklist, laporan stok (bahan atau tidak pakai bahan),
        // catatan, dan nama penerima + centang Pekerjaan diterima.
        AlertDialog.Builder(requireContext())
            .setTitle("🧰 Selesaikan ${ticketLabel(task)}")
            .setMessage(
                "Tiket untuk ${task.customerName} diselesaikan di Teknisi Lengkap. " +
                    "Laporan stok wajib dipilih: ada bahan terpakai (isi barang + jumlah) " +
                    "atau tidak pakai bahan. Tanpa itu tiket tidak bisa selesai."
            )
            .setPositiveButton("Buka Formulir Pengerjaan") { _, _ ->
                val fragment = TechOpsFragment().apply {
                    arguments = Bundle().apply { putInt("initialTicketId", task.id) }
                }
                parentFragmentManager.beginTransaction()
                    .replace(R.id.fragment_container, fragment)
                    .addToBackStack(null).commit()
            }
            .setNegativeButton("Batal", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private val inFlight = mutableSetOf<String>()
    private fun takeTicket(ticketId: Int) {
        if (ticketId <= 0) {
            Toast.makeText(context,
                "Nomor tiket belum terbaca, tiket tidak bisa diambil. Tarik untuk muat ulang.",
                Toast.LENGTH_LONG).show(); return
        }
        if (!inFlight.add("take_$ticketId")) { Toast.makeText(context, "Tiket sedang diambil, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        val reqKey = "take_$ticketId"
        val clientRequestId = stableRequestId(reqKey)
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        viewLifecycleOwner.lifecycleScope.launch {
            val techId = CustomerApplication.sessionManager.getCustomerId()
            val url = "$baseSnapshot/api/customer/app/tech/tickets/take"
            val bodyJson = JSONObject().apply {
                put("ticketId", ticketId)
                put("clientRequestId", clientRequestId)
                if (techId > 0) put("techId", techId)
            }.toString()

            val respStr = withContext(Dispatchers.IO) {
                try {
                    val body = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer $tokenSnapshot")
                        .post(body).build()
                    val resp = httpClient().newCall(req).execute()
                    val parsed = readBoundedBody(resp)?.let {
                        try { JSONObject(it) } catch (_: Exception) { null } }
                    if (resp.isSuccessful) parsed?.toString() else
                        JSONObject().put("success", false).put("message",
                            net.gobes.billing.util.JsonRows.clean(parsed, "message")
                                .ifBlank { "Server menjawab HTTP ${resp.code}" }).toString()
                } catch (_: Exception) { null }
            }

            inFlight.remove("take_$ticketId")
            if (_binding == null) return@launch
            if (respStr != null) {
                try {
                    val json = JSONObject(respStr)
                    val msg = net.gobes.billing.util.JsonRows.clean(json, "message").takeIf { it.isNotEmpty() }
                        ?: if (net.gobes.billing.util.JsonRows.successTrue(json)) "Tiket #$ticketId berhasil diambil" else "Tiket gagal diambil"
                    // Audit 29 #2: server menggemakan ticketId di
                    // level atas + data.id/data.ticketId; terima
                    // ketiganya agar sukses tidak tampil peringatan.
                    val echoId = net.gobes.billing.util.JsonRows.strictId(json, "ticketId")
                        ?: net.gobes.billing.util.JsonRows.strictId(
                            json.optJSONObject("data"), "ticketId")
                        ?: net.gobes.billing.util.JsonRows.strictId(
                            json.optJSONObject("data"), "id")
                    if (net.gobes.billing.util.JsonRows.successTrue(json) &&
                        echoId == ticketId) {
                        clearRequestId(reqKey)
                        Toast.makeText(context, "✅ $msg", Toast.LENGTH_SHORT).show()
                        fetchDashboardData()
                    } else {
                        Toast.makeText(context, "⚠️ $msg", Toast.LENGTH_LONG).show()
                        fetchDashboardData()
                    }
                } catch (_: Exception) {
                    Toast.makeText(context, "Jawaban server tidak terbaca, tiket belum tentu terambil. Muat ulang.", Toast.LENGTH_LONG).show()
                    fetchDashboardData()
                }
            } else {
                Toast.makeText(context, "Gagal mengambil tiket. Periksa koneksi.", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun updateTicketStatus(ticketId: Int, status: String, notes: String) {
        if (ticketId <= 0) {
            Toast.makeText(context,
                "Nomor tiket belum terbaca, status tidak bisa diubah. Tarik untuk muat ulang.",
                Toast.LENGTH_LONG).show(); return
        }
        if (!inFlight.add("status_$ticketId")) { Toast.makeText(context, "Status tiket sedang diperbarui, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        val reqKey = "status_${ticketId}_$status"
        val clientRequestId = stableRequestId(reqKey)
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        viewLifecycleOwner.lifecycleScope.launch {
            val techId = CustomerApplication.sessionManager.getCustomerId()
            val url = "$baseSnapshot/api/customer/app/tech/tickets/update"
            val bodyJson = JSONObject().apply {
                put("ticketId", ticketId)
                put("clientRequestId", clientRequestId)
                if (techId > 0) put("techId", techId)
                put("status", status)
                put("notes", notes)
            }.toString()

            val respStr = withContext(Dispatchers.IO) {
                try {
                    val body = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer $tokenSnapshot")
                        .post(body).build()
                    val resp = httpClient().newCall(req).execute()
                    val parsed = readBoundedBody(resp)?.let {
                        try { JSONObject(it) } catch (_: Exception) { null } }
                    if (resp.isSuccessful) parsed?.toString() else
                        JSONObject().put("success", false).put("message",
                            net.gobes.billing.util.JsonRows.clean(parsed, "message")
                                .ifBlank { "Server menjawab HTTP ${resp.code}" }).toString()
                } catch (_: Exception) { null }
            }

            inFlight.remove("status_$ticketId")
            if (_binding == null) return@launch
            if (respStr != null) {
                try {
                    val json = JSONObject(respStr)
                    val msg = net.gobes.billing.util.JsonRows.clean(json, "message").takeIf { it.isNotEmpty() }
                        ?: if (net.gobes.billing.util.JsonRows.successTrue(json)) "Status tiket berhasil diperbarui" else "Status tiket gagal diperbarui"
                    val echoId = net.gobes.billing.util.JsonRows.strictId(json, "ticketId")
                        ?: net.gobes.billing.util.JsonRows.strictId(
                            json.optJSONObject("data"), "ticketId")
                        ?: net.gobes.billing.util.JsonRows.strictId(
                            json.optJSONObject("data"), "id")
                    val echoStatus = net.gobes.billing.util.JsonRows.clean(json, "status")
                        .ifBlank { net.gobes.billing.util.JsonRows.clean(json.optJSONObject("data"), "status") }
                        .lowercase()
                    if (net.gobes.billing.util.JsonRows.successTrue(json) &&
                        echoId == ticketId && echoStatus == status) {
                        clearRequestId(reqKey)
                        Toast.makeText(context, "✅ $msg", Toast.LENGTH_SHORT).show()
                        fetchDashboardData()
                    } else {
                        Toast.makeText(context, "⚠️ $msg", Toast.LENGTH_LONG).show()
                        fetchDashboardData()
                    }
                } catch (_: Exception) {
                    Toast.makeText(context, "Jawaban server tidak terbaca, status belum tentu berubah. Muat ulang.", Toast.LENGTH_LONG).show()
                    fetchDashboardData()
                }
            } else {
                Toast.makeText(context, "Gagal memperbarui status tiket", Toast.LENGTH_SHORT).show()
            }
        }
    }

    override fun onResume() {
        super.onResume()
        if (_binding != null) refreshNotifHealthBanner()
    }

    /**
     * Banner kesehatan notifikasi teknisi (v190, Imam 31 Des):
     * tampil terus sampai izin notifikasi, bunyi channel, dan
     * pengecualian baterai beres. Ketuk membuka pengaturan
     * aplikasi. Admin juga dikabari server lewat polling.
     */
    private fun refreshNotifHealthBanner() {
        val ctx = context ?: return
        val health = net.gobes.billing.service.NotificationPolicy
            .notifHealth(ctx)
        if (health.healthy) {
            binding.tvTechNotifHealth.visibility = View.GONE
            return
        }
        binding.tvTechNotifHealth.visibility = View.VISIBLE
        binding.tvTechNotifHealth.text =
            "⚠️ Notifikasi tugas bisa tidak bunyi: " +
                health.problems.joinToString("; ") +
                ". Ketuk untuk memperbaiki di Pengaturan HP. " +
                "Admin dikabari lewat server saat aplikasi ini " +
                "terhubung; bila aplikasi tertutup total, admin " +
                "dikabari karena aplikasi lama tidak terhubung."
        binding.tvTechNotifHealth.setOnClickListener {
            try {
                val intent = Intent(
                    android.provider.Settings
                        .ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + ctx.packageName))
                startActivity(intent)
            } catch (_: Exception) {
                Toast.makeText(ctx,
                    "Buka Pengaturan HP > Aplikasi > GobesNet, " +
                        "izinkan notifikasi dan baterai tanpa batas.",
                    Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

class TechTasksAdapter(
    private val tasks: List<TechTaskItem>,
    private val onWhatsAppClick: (TechTaskItem) -> Unit,
    private val onWhatsAppCallClick: (TechTaskItem) -> Unit,
    private val onMapsClick: (TechTaskItem) -> Unit,
    private val onActionClick: (TechTaskItem) -> Unit
) : RecyclerView.Adapter<TechTasksAdapter.ViewHolder>() {

    class ViewHolder(val binding: ItemTechTaskBinding) : RecyclerView.ViewHolder(binding.root)

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ViewHolder {
        val binding = ItemTechTaskBinding.inflate(LayoutInflater.from(parent.context), parent, false)
        return ViewHolder(binding)
    }

    override fun onBindViewHolder(holder: ViewHolder, position: Int) {
        val task = tasks[position]
        val b = holder.binding

        b.tvTaskId.text = (if (task.id > 0) "Tiket #${task.id}"
            else "Tiket nomor belum terbaca") +
            " • Jenis: " + task.kindLabel
        if (task.isGeneral) {
            // Tugas umum: judul tugas, tanpa telepon/alamat
            // pelanggan, tanpa tombol WA/Maps (v187).
            b.tvCustomerName.text = task.subject
            b.tvCustomerPhone.visibility = View.GONE
            if (task.customerAddress == "Alamat belum terbaca") {
                b.tvCustomerAddress.visibility = View.GONE
            } else {
                b.tvCustomerAddress.visibility = View.VISIBLE
                b.tvCustomerAddress.text = "📍 " + task.customerAddress
            }
            b.tvTaskSubject.text = "🧰 Tugas umum tanpa pelanggan"
        } else {
            b.tvCustomerName.text = task.customerName
            b.tvCustomerPhone.visibility = View.VISIBLE
            b.tvCustomerPhone.text = "📞 " + task.customerPhone
            b.tvCustomerAddress.visibility = View.VISIBLE
            b.tvCustomerAddress.text = "📍 " + task.customerAddress
            b.tvTaskSubject.text = task.subject
        }
        b.tvTaskMessage.text = task.message
        b.tvTaskDate.text = buildString {
            append("Dibuat: ").append(task.createdAt)
            if (task.scheduledAtText.isNotEmpty())
                append("\n🗓️ Jadwal: ").append(task.scheduledAtText)
                    .append(" WIB")
            if (task.dueAtText.isNotEmpty())
                append("\n⏰ Batas: ").append(task.dueAtText)
                    .append(" WIB")
            if (task.isFutureScheduled)
                append("\n⚠️ Terjadwal masa depan — belum " +
                    "waktunya dikerjakan/diselesaikan.")
            if (task.isCancelled)
                append("\n🚫 Tugas dibatalkan — semua tombol " +
                    "aksi mati, detail hanya untuk dilihat.")
        }

        if (task.notes.isNotBlank() && task.notes != "-") {
            b.tvTaskNotes.visibility = View.VISIBLE
            b.tvTaskNotes.text = "Catatan: " + task.notes
        } else {
            b.tvTaskNotes.visibility = View.GONE
        }

        // Status Badge & Action Button styling
        when (task.status.lowercase()) {
            "resolved", "closed", "done", "completed", "selesai", "ditutup" -> {
                b.tvTaskStatus.text = "🟢 SELESAI"
                b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#16A34A"))
                b.btnTaskAction.text = "✔ Selesai — Lihat Detail"
                b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#334155"))
                b.btnTaskAction.setTextColor(android.graphics.Color.parseColor("#94A3B8"))
                b.btnTaskAction.isEnabled = task.id > 0
                b.btnTaskAction.alpha = 1f
            }
            "cancelled" -> {
                b.tvTaskStatus.text = "🚫 DIBATALKAN"
                b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#475569"))
                b.btnTaskAction.text = "🚫 Dibatalkan — Lihat Detail"
                b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#334155"))
                b.btnTaskAction.setTextColor(android.graphics.Color.parseColor("#FCA5A5"))
                b.btnTaskAction.isEnabled = task.id > 0
                b.btnTaskAction.alpha = 1f
            }
            "scheduled" -> {
                b.tvTaskStatus.text = "🗓️ TERJADWAL"
                b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#7C3AED"))
                b.btnTaskAction.text = if (task.isFutureScheduled)
                    "🗓️ Terjadwal — Kerjakan Lebih Awal?"
                else "⚙ Mulai Proses"
                b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#2563EB"))
                b.btnTaskAction.setTextColor(android.graphics.Color.WHITE)
                b.btnTaskAction.isEnabled = task.id > 0
                b.btnTaskAction.alpha = 1.0f
            }
            "pending" -> {
                b.tvTaskStatus.text = "🟠 MENUNGGU"
                b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#D97706"))
                b.btnTaskAction.text = "▶ Lanjutkan"
                b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#2563EB"))
                b.btnTaskAction.setTextColor(android.graphics.Color.WHITE)
                b.btnTaskAction.isEnabled = true
                b.btnTaskAction.alpha = 1.0f
            }
            "in_progress" -> {
                b.tvTaskStatus.text = "🔵 SEDANG DIKERJAKAN"
                b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#2563EB"))
                b.btnTaskAction.text = "✅ Selesaikan"
                b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#16A34A"))
                b.btnTaskAction.setTextColor(android.graphics.Color.WHITE)
                b.btnTaskAction.isEnabled = true
                b.btnTaskAction.alpha = 1.0f
            }
            "open", "assigned", "baru" -> {
                if (task.isOpenPool) {
                    b.tvTaskStatus.text = "🟡 POOL BARU"
                    b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                    b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#D97706"))
                    b.btnTaskAction.text = "✋ Ambil Tugas"
                    b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#D97706"))
                    b.btnTaskAction.setTextColor(android.graphics.Color.WHITE)
                } else {
                    b.tvTaskStatus.text = "🟣 DITUGASKAN"
                    b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                    b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#7C3AED"))
                    b.btnTaskAction.text = "⚙ Mulai Proses"
                    b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#2563EB"))
                    b.btnTaskAction.setTextColor(android.graphics.Color.WHITE)
                }
                b.btnTaskAction.isEnabled = true
                b.btnTaskAction.alpha = 1.0f
            }
            else -> {
                // Status belum dikenal: label manusiawi, tombol
                // hidup membuka detail (v187).
                b.tvTaskStatus.text = if (task.status.isBlank())
                    "❔ STATUS BELUM DIKETAHUI"
                else "❔ " + task.status.replace('_', ' ')
                    .uppercase()
                b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#475569"))
                b.btnTaskAction.text = "📋 Lihat Detail Tugas"
                b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#2563EB"))
                b.btnTaskAction.setTextColor(android.graphics.Color.WHITE)
                b.btnTaskAction.isEnabled = task.id > 0
                b.btnTaskAction.alpha = 1f
            }
        }

        if (task.id <= 0) {
            // Baris nomor belum terbaca (bila lolos filter): semua
            // tindakan mati, tidak ada handle/WA atas nama Tiket #0.
            b.btnTaskAction.text = "Nomor Belum Terbaca"
            b.btnTaskAction.isEnabled = task.id > 0
            b.btnTaskAction.alpha = 1f
            b.btnTaskWhatsapp.isEnabled = false
            b.btnTaskWhatsapp.alpha = 1f
            b.btnTaskWhatsappCall.isEnabled = false
            b.btnTaskWhatsappCall.alpha = 1f
        } else {
            val contactEnabled = !task.isCancelled && !task.isGeneral
            val contactVisible = if (task.isGeneral) View.GONE else View.VISIBLE
            b.btnTaskWhatsapp.visibility = contactVisible
            b.btnTaskWhatsappCall.visibility = contactVisible
            b.btnTaskMaps.visibility = contactVisible
            b.btnTaskWhatsapp.isEnabled = contactEnabled
            b.btnTaskWhatsapp.alpha = 1.0f
            b.btnTaskWhatsappCall.isEnabled = contactEnabled
            b.btnTaskWhatsappCall.alpha = 1.0f
            b.btnTaskMaps.isEnabled = contactEnabled
            b.btnTaskMaps.alpha = 1.0f
        }
        b.btnTaskWhatsapp.setOnClickListener { onWhatsAppClick(task) }
        b.btnTaskWhatsappCall.setOnClickListener { onWhatsAppCallClick(task) }
        b.btnTaskMaps.setOnClickListener { onMapsClick(task) }
        b.btnTaskAction.setOnClickListener { onActionClick(task) }
    }

    override fun getItemCount(): Int = tasks.size
}

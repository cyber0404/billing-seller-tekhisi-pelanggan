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
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.ui.tech.TechMonitorFragment
import net.gobes.billing.databinding.FragmentAdminHomeBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.text.NumberFormat
import java.util.Locale
import java.util.concurrent.TimeUnit

class AdminHomeFragment : Fragment() {
    private var _binding: FragmentAdminHomeBinding? = null
    private val binding get() = _binding!!

    private fun httpClient() = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private fun getBaseUrl(): String {
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (base.endsWith("/")) base.dropLast(1) else base
    }

    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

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

        binding.swipeRefresh.setOnRefreshListener {
            fetchDashboardData()
            if (!CustomerApplication.sessionManager.isCashier()) fetchFullDashboard()
        }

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
                .setMessage("Apakah Anda yakin ingin logout dari sesi " + CustomerApplication.sessionManager.getPortalDisplayName() + "?")
                .setPositiveButton("Ya, Logout") { _, _ ->
                    CustomerApplication.sessionManager.logout()
                    val intent = android.content.Intent(act, net.gobes.billing.ui.login.LoginActivity::class.java).apply {
                        flags = android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK
                    }
                    startActivity(intent)
                    act.finish()
                }
                .setNegativeButton("Batal", null)
                .show()
        }

        if (CustomerApplication.sessionManager.isCashier()) {
            binding.tvAdminTitle.text = "Kasir (Pembayaran)"
            // Kartu omzet khusus Admin: sembunyikan total dari Kasir.
            (binding.tvOmsetMonth.parent?.parent as? View)?.visibility = View.GONE
            // Dashboard Kasir: hanya pembayaran + menu aman, tanpa laporan
            // omzet/laba, pengeluaran, approval, gangguan, jaringan,
            // monitoring, tim, server dan audit.
            listOf(
                binding.btnMenuPackages, binding.btnMenuReports,
                binding.btnMenuExpenses, binding.btnMenuCashin,
                binding.btnMenuApproval,
                binding.btnMenuTickets, binding.btnMenuAreas,
                binding.btnActionMikrotik, binding.btnMenuRouters,
                binding.btnMenuOlt, binding.btnMenuOdp, binding.btnActionTr069,
                binding.btnMenuMapPppoe, binding.btnMenuMapVoucher, binding.btnMenuTech, binding.btnMenuAgent,
                binding.btnMenuCashier, binding.btnMenuCollector,
                binding.btnMenuInventory, binding.btnMenuMonitoring,
                binding.btnMenuWhatsapp, binding.btnMenuSettings,
                binding.btnMenuBackup, binding.btnMenuAudit
            ).forEach { it.visibility = View.GONE }
        }

        fetchDashboardData()
        if (!CustomerApplication.sessionManager.isCashier()) fetchFullDashboard()
    }

    private fun fetchDashboardData() {
        binding.swipeRefresh.isRefreshing = true
        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/dashboard"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }

            binding.swipeRefresh.isRefreshing = false

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    val data = json.optJSONObject("data")
                    if (data != null) {
                        val billing = data.optJSONObject("billing")
                        val custStats = data.optJSONObject("custStats")
                        val onuStats = data.optJSONObject("onuStats")

                        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID"))

                        if (billing != null) {
                            val thisMonth = billing.optDouble("thisMonth", 0.0)
                            val todayRev = billing.optDouble("todayRevenue", 0.0)
                            val pendingAmt = billing.optDouble("pendingAmount", 0.0)
                            val unpaidCount = billing.optInt("unpaidCount", 0)

                            val finance = data.optJSONObject("finance")
                            if (finance == null) {
                                binding.tvOmsetMonth.text = "—"
                                binding.tvOmsetToday.text = "Nominal khusus Admin"
                                binding.tvUnpaidAmount.text = "—"
                            } else {
                                // Satu definisi omzet: Total = PPPoE + Voucher
                                // (server utils/adminDashboardFinance.js).
                                fun amt(group: String, period: String): Double? {
                                    val o = finance.optJSONObject(group)?.optJSONObject(period) ?: return null
                                    return if (o.has("amount") && !o.isNull("amount")) o.optDouble("amount") else null
                                }
                                val pppoeMonth = amt("pppoe", "month")
                                val voucherMonth = amt("voucher", "month")
                                val pppoeToday = amt("pppoe", "today")
                                val voucherToday = amt("voucher", "today")
                                binding.tvOmsetMonth.text = fmt.format(thisMonth)
                                binding.tvOmsetToday.text =
                                    "Bulan ini PPPoE ${pppoeMonth?.let { fmt.format(it) } ?: "belum terbaca"} • Voucher ${voucherMonth?.let { fmt.format(it) } ?: "belum terbaca"}\n" +
                                    "Hari ini total ${fmt.format(todayRev)} (PPPoE ${pppoeToday?.let { fmt.format(it) } ?: "belum terbaca"} • Voucher ${voucherToday?.let { fmt.format(it) } ?: "belum terbaca"})"
                                binding.tvUnpaidAmount.text = fmt.format(pendingAmt)
                            }
                            binding.tvUnpaidCount.text = "$unpaidCount Tagihan Tertunggak"
                        }

                        if (custStats != null) {
                            binding.tvCustActive.text = custStats.optInt("active", 0).toString()
                            binding.tvCustIsolated.text = custStats.optInt("suspended", 0).toString()
                            binding.tvCustDeferred.text = custStats.optInt("deferred", 0).toString()
                            binding.tvCustTotal.text = custStats.optInt("total", 0).toString()
                        }

                        if (onuStats != null) {
                            val totalOnu = onuStats.optInt("total", 0)
                            val onlineOnu = onuStats.optInt("online", 0)
                            binding.tvOnuDetail.text = "Total: $totalOnu Perangkat ($onlineOnu Terhubung)"
                        }
                    }
                } catch (_: Exception) {}
            }
        }
    }


    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()
    private fun aText(s: String, size: Float = 13f, color: String = "#F8FAFC", bold: Boolean = false): TextView =
        TextView(requireContext()).apply {
            text = s; textSize = size; setTextColor(Color.parseColor(color))
            if (bold) setTypeface(typeface, Typeface.BOLD)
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
        if (v == null || v.isNaN()) return "—"
        return when {
            v >= 1e9 -> String.format(Locale.US, "%.2f Gbps", v / 1e9)
            v >= 1e6 -> String.format(Locale.US, "%.1f Mbps", v / 1e6)
            v >= 1e3 -> String.format(Locale.US, "%.0f Kbps", v / 1e3)
            else -> String.format(Locale.US, "%.0f bps", v)
        }
    }
    private fun bpsOf(obj: JSONObject?, key: String): Double? {
        if (obj == null || obj.isNull(key)) return null
        val v = obj.optDouble(key, Double.NaN)
        return if (v.isNaN()) null else v
    }

    /** Dashboard Admin lengkap v144: keuangan, jaringan, tiket, absen, stok, backup, WA. */
    private fun fetchFullDashboard() {
        lifecycleScope.launch {
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder()
                        .url("${getBaseUrl()}/api/customer/app/admin/dashboard/full")
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }
            if (!isAdded || _binding == null) return@launch
            val container = binding.layoutAdminFull
            container.removeAllViews()
            if (responseStr == null) {
                container.addView(aCard().apply {
                    addView(aText("⚠️ Dashboard lengkap belum bisa dimuat (server perlu v144).", 13f, "#FBBF24"))
                })
                return@launch
            }
            try {
                val d = JSONObject(responseStr).optJSONObject("data") ?: return@launch
                val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID"))
                val fin = d.optJSONObject("finance") ?: JSONObject()
                val counts = d.optJSONObject("counts") ?: JSONObject()
                val tickets = d.optJSONObject("tickets") ?: JSONObject()

                if (!fin.has("total")) {
                    container.addView(aCard().apply {
                        addView(aText("💰 Nominal omzet khusus Admin utama", 13f, "#94A3B8", true))
                    })
                } else {
                    fun bucket(group: String, period: String): Pair<Double?, Int?> {
                        val o = fin.optJSONObject(group)?.optJSONObject(period)
                        val amount = if (o != null && o.has("amount") && !o.isNull("amount")) o.optDouble("amount") else null
                        val count = if (o != null && o.has("count") && !o.isNull("count")) o.optInt("count") else null
                        return Pair(amount, count)
                    }
                    fun moneyText(v: Double?): String = v?.let { fmt.format(it) } ?: "belum terbaca"
                    fun countText(v: Int?): String = v?.toString() ?: "belum terbaca"
                    val money = aCard()
                    val totalToday = bucket("total", "today")
                    val pppoeToday = bucket("pppoe", "today")
                    val voucherToday = bucket("voucher", "today")
                    val totalMonth = bucket("total", "month")
                    val pppoeMonth = bucket("pppoe", "month")
                    val voucherMonth = bucket("voucher", "month")
                    money.addView(aText("💰 Omzet Total hari ini: ${moneyText(totalToday.first)} (${countText(totalToday.second)} transaksi)", 15f, "#4ADE80", true))
                    money.addView(aText("PPPoE ${moneyText(pppoeToday.first)} (${countText(pppoeToday.second)}) • Voucher ${moneyText(voucherToday.first)} (${countText(voucherToday.second)})", 13f, "#E2E8F0"))
                    money.addView(aText("Omzet Total bulan ini: ${moneyText(totalMonth.first)} (${countText(totalMonth.second)} transaksi)", 13f, "#E2E8F0", true))
                    money.addView(aText("PPPoE ${moneyText(pppoeMonth.first)} (${countText(pppoeMonth.second)}) • Voucher ${moneyText(voucherMonth.first)} (${countText(voucherMonth.second)})", 13f, "#E2E8F0"))
                    money.addView(aText("Total = PPPoE + Voucher. Topup saldo seller tidak dihitung lagi agar tidak dobel.", 11f, "#94A3B8"))
                    money.addView(aText("🔴 Belum bayar PPPoE: ${fmt.format(fin.optDouble("unpaidAmount"))} • ${fin.optInt("unpaidCount")} tagihan • ${fin.optInt("unpaidCustomers")} pelanggan", 13f, "#FCA5A5", true))
                    container.addView(money)
                }

                val net = aCard()
                net.addView(aText("👥 Pelanggan Tagihan: 🟢 ${counts.optInt("online")} online • 🔴 ${counts.optInt("offline")} offline • ⛔ ${counts.optInt("isolated")} terisolir", 14f, "#FFFFFF", true))
                val ap = counts.optJSONObject("apVoucher")
                net.addView(aText(
                    if (ap?.optBoolean("available", false) == true)
                        "📡 AP Voucher: ${ap.optInt("online")}/${ap.optInt("enabled")} online • ${ap.optInt("offline")} offline • 🎟️ User voucher ${counts.optInt("voucherUsersOnline")} online"
                    else "📡 AP Voucher belum terbaca • 🎟️ User voucher ${counts.optInt("voucherUsersOnline")} online",
                    13f, "#7DD3FC", true))
                val total = d.optJSONObject("trafficTotal")
                val wan = total?.optJSONObject("wan")
                val trafficPartial = total?.optBoolean("partial", false) == true || wan?.optBoolean("partial", false) == true
                val totalKnown = wan?.optBoolean("rateKnown", false) == true &&
                    bpsOf(wan, "rxBps") != null && bpsOf(wan, "txBps") != null
                net.addView(aText(
                    if (totalKnown)
                        "🌐 Traffic gabungan uplink ↓ ${fmtBps(bpsOf(wan, "rxBps"))} ↑ ${fmtBps(bpsOf(wan, "txBps"))}" +
                            if (trafficPartial) " (sebagian, uplink belum lengkap)" else ""
                    else "🌐 Traffic gabungan uplink belum terbaca",
                    13f, "#E2E8F0"))
                val routers = d.optJSONArray("routers") ?: JSONArray()
                for (i in 0 until routers.length()) {
                    val r = routers.optJSONObject(i) ?: continue
                    val up = r.optBoolean("connected", false)
                    val rw = r.optJSONObject("traffic")?.optJSONObject("wan")
                    val routerKnown = rw?.optBoolean("rateKnown", false) == true &&
                        bpsOf(rw, "rxBps") != null && bpsOf(rw, "txBps") != null
                    val uplinkName = r.optJSONObject("traffic")?.optString("wanInterface", "")?.takeIf { it.isNotBlank() }
                    net.addView(aText(
                        "${if (up) "🟢" else "🚨"} ${r.optString("name")} (${r.optString("role")})" +
                            when {
                                !up -> " MATI/tidak terjangkau"
                                routerKnown -> " ${uplinkName?.let { "uplink $it " } ?: ""}↓ ${fmtBps(bpsOf(rw, "rxBps"))} ↑ ${fmtBps(bpsOf(rw, "txBps"))} • PPPoE ${r.optInt("pppoeActive")} • Voucher ${r.optInt("hotspotActive")}"
                                else -> " traffic uplink belum terbaca • PPPoE ${r.optInt("pppoeActive")} • Voucher ${r.optInt("hotspotActive")}"
                            },
                        12f, if (up) "#CBD5E1" else "#F87171"
                    ))
                }
                val olt = d.optJSONObject("olt")
                if (olt?.optBoolean("available", false) == true) {
                    net.addView(aText("📶 OLT ONU ${olt.optInt("online")}/${olt.optInt("total")} online • sinyal lemah ${olt.optInt("weak")}", 12f, "#CBD5E1"))
                } else {
                    net.addView(aText("📶 ${olt?.optString("reason", "OLT belum terbaca.")}", 12f, "#94A3B8"))
                }
                net.setOnClickListener { openFragment(TechMonitorFragment()) }
                container.addView(net)

                val ops = aCard()
                ops.addView(aText("🎫 Tiket: baru ${tickets.optInt("open")} • proses ${tickets.optInt("inProgress")} • selesai hari ini ${tickets.optInt("doneToday")} • darurat ${tickets.optInt("emergency")}", 13f, "#FFFFFF", true))
                val att = d.optJSONObject("techAttendanceSummary") ?: JSONObject()
                ops.addView(aText("📍 Absen teknisi: masuk ${att.optInt("checkedIn")} • pulang ${att.optInt("checkedOut")} • belum absen ${att.optInt("notYet")} / ${att.optInt("total")}", 13f, "#E2E8F0"))
                val attList = d.optJSONArray("techAttendance") ?: JSONArray()
                for (i in 0 until attList.length()) {
                    val t = attList.optJSONObject(i) ?: continue
                    val icon = when (t.optString("status")) {
                        "checked_in" -> "🟢"; "checked_out" -> "🏁"; else -> "⚪"
                    }
                    val cleanName = t.optString("name", "Teknisi").trim().trim('"', '\'', '“', '”').ifBlank { "Teknisi" }
                    val position = t.optString("position", "Teknisi").ifBlank { "Teknisi" }
                    val statusLabel = t.optString("statusLabel", when (t.optString("status")) {
                        "checked_in" -> "Sudah masuk"; "checked_out" -> "Sudah pulang"; else -> "Belum absen"
                    })
                    val area = t.optString("area", "").takeIf { it.isNotBlank() && it != "null" }
                    ops.addView(aText("  $icon $cleanName • $position • $statusLabel${area?.let { " • $it" } ?: ""}", 12f, "#CBD5E1"))
                }
                container.addView(ops)

                val sys = aCard()
                val low = d.optJSONArray("lowStock") ?: JSONArray()
                if (low.length() == 0) {
                    sys.addView(aText("📦 Stok aman (tidak ada yang menipis)", 13f, "#4ADE80", true))
                } else {
                    sys.addView(aText("📦 Stok menipis (${low.length()})", 13f, "#FBBF24", true))
                    for (i in 0 until minOf(low.length(), 10)) {
                        val item = low.optJSONObject(i) ?: continue
                        sys.addView(aText("  • ${item.optString("name")}: sisa ${item.optInt("stock")} ${item.optString("unit", "pcs")} (min ${item.optInt("min_stock")})", 12f, "#FCA5A5"))
                    }
                }
                val backup = d.optJSONObject("backup")
                if (backup?.optBoolean("available", false) == true) {
                    val age = backup.optDouble("ageHours", 0.0)
                    val modified = backup.optLong("modifiedTs", 0L)
                    val whenText = if (modified > 0) java.text.SimpleDateFormat("d MMM yyyy HH:mm", Locale("id", "ID"))
                        .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                        .format(java.util.Date(modified)) + " WIB" else "waktu belum terbaca"
                    val ageText = when {
                        age < 1 -> "kurang dari 1 jam lalu"
                        age < 24 -> "${age.toInt()} jam lalu"
                        else -> "${(age / 24).toInt()} hari ${((age % 24).toInt())} jam lalu"
                    }
                    val statusLabel = backup.optString("statusLabel", if (age > 36) "Sudah lama, perlu backup baru" else "Masih aman")
                    sys.addView(aText(
                        "💾 Backup terakhir: $whenText ($ageText) • $statusLabel",
                        13f, if (age > 36) "#F87171" else "#E2E8F0", age > 36
                    ))
                } else {
                    sys.addView(aText("💾 ${backup?.optString("statusLabel", "Belum ada backup")}", 13f, "#F87171", true))
                }
                val wa = d.optJSONObject("whatsapp")
                val waConnected = wa?.optBoolean("connected", false) == true
                sys.addView(aText(
                    if (waConnected) "💬 WhatsApp terhubung${wa?.optString("phoneNumber", "")?.takeIf { it.isNotBlank() }?.let { " ($it)" } ?: ""}"
                    else "🚨 WhatsApp ${if (wa?.optBoolean("enabled", false) == true) "PUTUS (${wa.optString("connection", "-")})" else "nonaktif"}",
                    13f, if (waConnected) "#4ADE80" else "#F87171", true
                ))
                container.addView(sys)
            } catch (e: Exception) {
                container.addView(aCard().apply {
                    addView(aText("⚠️ Dashboard lengkap gagal dibaca: ${e.message}", 13f, "#FCA5A5"))
                })
            }
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}
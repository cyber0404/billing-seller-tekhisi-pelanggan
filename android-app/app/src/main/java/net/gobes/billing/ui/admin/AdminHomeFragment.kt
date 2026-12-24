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
import net.gobes.billing.data.pref.SessionManager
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
            listOf(binding.tvHeaderKeuangan, binding.tvHeaderTim, binding.tvHeaderServer)
                .forEach { it.visibility = View.GONE }
            val cashierHiddenButtons = listOf(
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

        fetchDashboardData()
        if (!CustomerApplication.sessionManager.isCashier()) fetchFullDashboard()
    }

    private fun fetchDashboardData() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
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

                        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }

                        if (billing != null) {
                            fun intOrNull(o: JSONObject?, key: String): Int? =
                                if (o != null && o.has(key) && !o.isNull(key)) o.optInt(key) else null
                            val pendingAmt = if (billing.has("pendingAmount") && !billing.isNull("pendingAmount"))
                                billing.optDouble("pendingAmount") else null
                            val unpaidCount = intOrNull(billing, "unpaidCount")
                            val unpaidCustomers = intOrNull(billing, "unpaidCustomers")
                            val periodUnpaidCount = intOrNull(billing, "periodUnpaidCount")
                            val periodUnpaidCustomers = intOrNull(billing, "periodUnpaidCustomers")
                            val futureUnpaidCount = intOrNull(billing, "futureUnpaidCount")
                            val futureUnpaidCustomers = intOrNull(billing, "futureUnpaidCustomers")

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
                                    if (o != null && o.has("amount") && !o.isNull("amount")) o.optDouble("amount") else null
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
                                        if (billing.has("thisMonth") && !billing.isNull("thisMonth"))
                                            billing.optDouble("thisMonth") else null)
                                    binding.tvOmsetToday.text =
                                        "Server lama: angka di atas diterima bulan ini (tgl bayar). " +
                                        "Tagihan periode ini lunas belum terbaca — perbarui server."
                                }
                                binding.tvUnpaidAmount.text = money(pendingAmt)
                            }
                            // Belum bayar tertagih s.d. bulan ini;
                            // pelanggan unik sesuai kelompok itu.
                            binding.tvUnpaidCount.text =
                                "${unpaidCount ?: "belum terbaca"} tagihan • ${unpaidCustomers ?: "?"} pelanggan unik\n" +
                                "Periode ini ${periodUnpaidCount ?: "?"} tagihan (${periodUnpaidCustomers ?: "?"} pelanggan) • " +
                                "Periode depan belum tertagih ${futureUnpaidCount ?: "?"} tagihan (${futureUnpaidCustomers ?: "?"} pelanggan)"
                        }

                        if (custStats != null) {
                            fun cs(k: String) = if (custStats.has(k) && !custStats.isNull(k))
                                custStats.optInt(k).toString() else "—"
                            binding.tvCustActive.text = cs("active")
                            binding.tvCustIsolated.text = cs("suspended")
                            binding.tvCustDeferred.text = cs("deferred")
                            binding.tvCustTotal.text = cs("total")
                        }

                        if (onuStats != null) {
                            val totalOnu = if (onuStats.has("total") && !onuStats.isNull("total")) onuStats.optInt("total") else null
                            val onlineOnu = if (onuStats.has("online") && !onuStats.isNull("online")) onuStats.optInt("online") else null
                            binding.tvOnuDetail.text = if (totalOnu != null && onlineOnu != null)
                                "Total: $totalOnu Perangkat ($onlineOnu Terhubung)"
                            else "ONU belum terbaca"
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
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        viewLifecycleOwner.lifecycleScope.launch {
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
                    addView(aText("⚠️ Dashboard lengkap belum bisa dimuat — server belum menjawab. Angka di atas belum terbaca, bukan nol.", 13f, "#FBBF24"))
                })
                return@launch
            }
            try {
                val d = JSONObject(responseStr).optJSONObject("data") ?: return@launch
                val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }
                val fin = d.optJSONObject("finance") ?: JSONObject()
                val counts = d.optJSONObject("counts") ?: JSONObject()
                val tickets = d.optJSONObject("tickets") ?: JSONObject()

                fun intOrNull(o: JSONObject?, key: String): Int? =
                    if (o != null && o.has(key) && !o.isNull(key)) o.optInt(key) else null
                fun numText(v: Int?): String = v?.toString() ?: "belum terbaca"
                if (!fin.has("total") && !fin.has("periodBill")) {
                    container.addView(aCard().apply {
                        addView(aText("💰 Nominal omzet khusus Admin utama", 13f, "#94A3B8", true))
                    })
                } else {
                    fun bucketOf(o: JSONObject?): Pair<Double?, Int?> {
                        val amount = if (o != null && o.has("amount") && !o.isNull("amount")) o.optDouble("amount") else null
                        val count = if (o != null && o.has("count") && !o.isNull("count")) o.optInt("count") else null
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
                        val periodLabel = periodBill.optString("periodLabel", "bulan ini")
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
                                addView(aText(moneyText(today.first), 19f, "#F8FAFC", true).apply { maxLines = 1 })
                                addView(aText("${countText(today.second)} transaksi", 11f, "#94A3B8"))
                                addView(aText(monthLabel, 11f, "#CBD5E1"))
                                addView(aText(moneyText(month.first), 13f, "#F8FAFC", true))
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
                            addView(aText(moneyText(rcMonth.first), 28f, "#4ADE80", true).apply { maxLines = 1 })
                            addView(aText("PPPoE ${moneyText(rcMonthPppoe.first)} + Voucher ${moneyText(rcMonthVoucher.first)} • ${countText(rcMonth.second)} transaksi", 11f, "#E2E8F0"))
                        })
                        money.addView(aText("PPPoE hari ini = uang masuk hari ini. PPPoE bulan ini = tagihan periode $periodLabel yang sudah lunas, kapan pun dibayarnya (${countText(intOrNull(pbPppoe, "count"))}/${countText(intOrNull(pbPppoe, "totalCount"))} tagihan). Voucher = penjualan hari/bulan ini.", 11f, "#94A3B8"))
                    } else {
                        money.addView(aText("💰 Server lama: diterima bulan ini (tgl bayar) ${moneyText(if (fin.has("thisMonth") && !fin.isNull("thisMonth")) fin.optDouble("thisMonth") else null)} — tagihan periode ini lunas belum terbaca, perbarui server.", 13f, "#FBBF24", true))
                    }
                    money.addView(aText("Topup saldo seller tidak dihitung lagi agar tidak dobel.", 11f, "#94A3B8"))
                    fun finMoney(key: String): String =
                        moneyText(if (fin.has(key) && !fin.isNull(key)) fin.optDouble(key) else null)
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
                    rankCard.addView(aText("🏆 Rank Seller Bulan Ini", 15f, "#FBBF24", true))
                    if (rankArr == null || rankArr.length() == 0) {
                        rankCard.addView(aText("Rank seller belum terbaca dari server.", 12f, "#94A3B8"))
                    } else {
                        val shown = minOf(5, rankArr.length())
                        val partial = ranking?.optBoolean("partial", false) == true
                        for (i in 0 until shown) {
                            val r = rankArr.optJSONObject(i) ?: continue
                            val rName = SessionManager.cleanDisplayName(r.optString("name", r.optString("sellerName")))
                                .ifBlank { "Seller belum terbaca" }
                            val rAmt = listOf("amount", "omzet", "total", "sales")
                                .firstNotNullOfOrNull { k ->
                                    if (r.has(k) && !r.isNull(k))
                                        r.optDouble(k, Double.NaN).takeIf { !it.isNaN() } else null
                                }
                            val rCount = intOrNull(r, "count") ?: intOrNull(r, "qty")
                                ?: intOrNull(r, "transactions")
                            rankCard.addView(aText(
                                "${i + 1}. $rName — " +
                                    (rAmt?.let { fmt.format(it) } ?: "omzet belum terbaca") +
                                    (rCount?.let { " • $it voucher" } ?: ""),
                                13f, "#E2E8F0", i == 0))
                        }
                        if (partial) rankCard.addView(aText(
                            "⚠️ " + (ranking?.optString("partialLabel", "")?.trim()
                                ?.takeUnless { it.equals("null", true) }?.ifBlank { null }
                                ?: "Data ranking sebagian, ada sumber belum terbaca."),
                            11f, "#FBBF24", true))
                    }
                    container.addView(rankCard)
                }

                val net = aCard()
                net.addView(aText("👥 Pelanggan Tagihan: 🟢 ${numText(intOrNull(counts, "online"))} terhubung • 🔴 ${numText(intOrNull(counts, "offline"))} terputus • ⛔ ${numText(intOrNull(counts, "isolated"))} terisolir", 14f, "#FFFFFF", true))
                val ap = counts.optJSONObject("apVoucher") ?: d.optJSONObject("apVoucher")
                net.addView(aText(
                    if (ap?.optBoolean("available", false) == true && intOrNull(ap, "online") != null)
                        "📡 AP Voucher: ${numText(intOrNull(ap, "online"))}/${numText(intOrNull(ap, "enabled"))} terhubung • ${numText(intOrNull(ap, "offline"))} terputus • 🎟️ User voucher ${numText(intOrNull(counts, "voucherUsersOnline"))} terhubung"
                    else "📡 AP Voucher belum terbaca • 🎟️ User voucher ${numText(intOrNull(counts, "voucherUsersOnline"))} terhubung",
                    13f, "#7DD3FC", true))
                val meta = d.optJSONObject("monitoringMeta")
                if (meta != null && meta.optBoolean("fallback", false)) {
                    val ageMs = if (meta.has("nocAgeMs") && !meta.isNull("nocAgeMs")) meta.optLong("nocAgeMs") else null
                    val ageText = when {
                        ageMs == null -> "umur belum terbaca"
                        ageMs < 60000 -> "umur ${ageMs / 1000} detik"
                        else -> "umur ${ageMs / 60000} menit"
                    }
                    net.addView(aText("Sumber: snapshot NOC cache ($ageText) — monitoring langsung belum terbaca/0, bukan data live.", 11f, "#FBBF24", true))
                } else if (meta != null && meta.optString("label", "").isNotBlank()
                    && intOrNull(counts, "online") == null) {
                    net.addView(aText(meta.optString("label"), 11f, "#FBBF24", true))
                }
                val total = d.optJSONObject("trafficTotal")
                fun trafficText(label: String, o: JSONObject?): String {
                    val known = o?.optBoolean("rateKnown", false) == true &&
                        bpsOf(o, "rxBps") != null && bpsOf(o, "txBps") != null
                    val partial = o?.optBoolean("partial", false) == true
                    return if (known || (bpsOf(o, "rxBps") != null && bpsOf(o, "txBps") != null && partial))
                        "$label ↓ ${fmtBps(bpsOf(o, "rxBps"))} ↑ ${fmtBps(bpsOf(o, "txBps"))}" +
                            if (partial) " (sebagian)" else ""
                    else "$label belum terbaca"
                }
                net.addView(aText(trafficText("🌐 Traffic gabungan uplink", total?.optJSONObject("combined") ?: total?.optJSONObject("wan")), 13f, "#E2E8F0"))
                net.addView(aText(trafficText("🏠 Traffic PPPoE", total?.optJSONObject("pppoe")), 13f, "#E2E8F0"))
                net.addView(aText(trafficText("🎟️ Traffic Voucher", total?.optJSONObject("voucher")), 13f, "#E2E8F0"))
                val routers = d.optJSONArray("routers") ?: JSONArray()
                for (i in 0 until routers.length()) {
                    val r = routers.optJSONObject(i) ?: continue
                    val up = r.optBoolean("connected", false)
                    val rw = r.optJSONObject("traffic")?.optJSONObject("wan")
                    val routerKnown = rw?.optBoolean("rateKnown", false) == true &&
                        bpsOf(rw, "rxBps") != null && bpsOf(rw, "txBps") != null
                    val uplinkName = r.optJSONObject("traffic")?.optString("wanInterface", "")?.takeIf { it.isNotBlank() }
                    val fallbackNote = if (r.optString("dataSource", "") == "NOC cache") " (sesi dari NOC cache)" else ""
                    net.addView(aText(
                        "${if (up) "🟢" else "🚨"} ${r.optString("name")} (${r.optString("role")})" +
                            when {
                                !up && intOrNull(r, "pppoeActive") == null && intOrNull(r, "hotspotActive") == null ->
                                    " belum terbaca/tidak terjangkau"
                                routerKnown -> " ${uplinkName?.let { "uplink $it " } ?: ""}↓ ${fmtBps(bpsOf(rw, "rxBps"))} ↑ ${fmtBps(bpsOf(rw, "txBps"))} • PPPoE ${numText(intOrNull(r, "pppoeActive"))} • Voucher ${numText(intOrNull(r, "hotspotActive"))}$fallbackNote"
                                else -> " traffic uplink belum terbaca • PPPoE ${numText(intOrNull(r, "pppoeActive"))} • Voucher ${numText(intOrNull(r, "hotspotActive"))}$fallbackNote"
                            },
                        12f, if (up) "#CBD5E1" else "#F87171"
                    ))
                }
                val olt = d.optJSONObject("olt")
                if (olt?.optBoolean("available", false) == true) {
                    net.addView(aText("📶 OLT ONU ${numText(intOrNull(olt, "online"))}/${numText(intOrNull(olt, "total"))} terhubung • sinyal lemah ${numText(intOrNull(olt, "weak"))}", 12f, "#CBD5E1"))
                } else {
                    net.addView(aText("📶 ${AdminCrud.clean(olt, "reason", "OLT belum terbaca.")}", 12f, "#94A3B8"))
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
                    val cleanName = SessionManager.cleanDisplayName(t.optString("name")).ifBlank { "Teknisi" }
                    val position = AdminCrud.clean(t, "position", "Teknisi")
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
                        sys.addView(aText("  • ${AdminCrud.clean(item, "name", "Barang")}: sisa ${item.optInt("stock")} ${AdminCrud.clean(item, "unit", "pcs")} (min ${item.optInt("min_stock")})", 12f, "#FCA5A5"))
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
package net.gobes.billing.ui.admin

import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import net.gobes.billing.CustomerApplication
import net.gobes.billing.data.pref.SessionManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.text.NumberFormat
import java.util.Locale
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

/**
 * Laporan Omzet Voucher per seller (sama web): dropdown seller -> detail,
 * Cari Kode otomatis, report transaksi, Riwayat Saldo.
 * Endpoint: GET /api/customer/app/admin/agents/reports
 *   ?sellerId=<id>&code=<kode>  (server toleran field; klien juga toleran:
 *   sellers/agents, rows/transactions/report, balanceHistory/saldoHistory).
 * Angka yang tidak dikirim server ditampilkan "belum terbaca", bukan 0.
 */
class AdminVoucherOmzetFragment : Fragment() {
    private fun httpClient() = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS).build()
    private fun getBaseUrl(): String {
        val b = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (b.endsWith("/")) b.dropLast(1) else b
    }
    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var container: LinearLayout
    private var sellers = JSONArray()
    private var sellerRows: List<JSONObject> = emptyList()
    private var selectedSellerId = 0
    private var selectedMonth = java.util.Calendar.getInstance().get(java.util.Calendar.MONTH) + 1
    private var selectedYear = java.util.Calendar.getInstance().get(java.util.Calendar.YEAR)
    private var searchCode = ""
    private var lastData: JSONObject? = null

    override fun onCreateView(
        inflater: LayoutInflater, parent: ViewGroup?, savedInstanceState: Bundle?
    ): View {
        swipeRefresh = SwipeRefreshLayout(requireContext()).apply {
            setBackgroundColor(Color.parseColor("#0F172A"))
        }
        val scroll = ScrollView(requireContext()).apply { isFillViewport = true }
        container = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 32, 24, 32)
        }
        scroll.addView(container)
        swipeRefresh.addView(scroll)
        swipeRefresh.setOnRefreshListener { load() }
        return swipeRefresh
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)
        renderShell()
        load()
    }

    private fun tv(s: String, size: Float = 13f, color: String = "#E2E8F0", bold: Boolean = false) =
        TextView(requireContext()).apply {
            text = s; textSize = size; setTextColor(Color.parseColor(color))
            if (bold) typeface = Typeface.DEFAULT_BOLD
            setPaddingDp(0, 3, 0, 3)
        }

    private fun card(): LinearLayout {
        val c = CardView(requireContext()).apply {
            radius = dpPxF(24f); setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = dpPxF(4f)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 0, 0, 14) }
        }
        val inner = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL; setPaddingDp(24, 16, 24, 16)
        }
        c.addView(inner); container.addView(c)
        return inner
    }

    private fun moneyValue(v: Double): String =
        NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(v)

    private fun money(o: JSONObject?, vararg keys: String): String {
        if (o == null) return "belum terbaca"
        for (k in keys) {
            val v = net.gobes.billing.util.JsonRows.strictLong(o, k)
            if (v != null) return NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(v)
        }
        return "belum terbaca"
    }

    private fun renderShell() {
        container.removeAllViews()
        container.addView(tv("🎟️ Laporan Omzet Voucher", 19f, "#FFFFFF", true))
        container.addView(tv(
            "Omzet voucher per seller dari comment batch (seller fisik print + generate sendiri). " +
                "Pilih seller untuk detail, atau cari kode voucher.",
            12f, "#94A3B8"))

        val box = card()
        box.addView(tv("Seller:", 12f, "#38BDF8", true))
        // Baris seller valid SEJAJAR dengan nama spinner: non-objek
        // / id hilang tidak menggeser indeks pilihan ke seller lain.
        val (allRows, skipped) = AdminCrud.objects(sellers)
        sellerRows = allRows.filter {
                net.gobes.billing.util.JsonRows.strictId(it, "id") != null }
            .distinctBy { net.gobes.billing.util.JsonRows.strictId(it, "id") }
        val sellerSkipped = skipped + (allRows.size - sellerRows.size)
        if (sellerSkipped > 0) box.addView(tv(
            "⚠️ $sellerSkipped baris seller belum terbaca dan tidak bisa dipilih.",
            12f, "#FBBF24", true))
        val names = mutableListOf("Semua Seller")
        for (a in sellerRows) {
            names.add(SessionManager.cleanDisplayName(
                cleanStr(a, "name").ifBlank { cleanStr(a, "sellerName") }
                    .ifBlank { cleanStr(a, "username") }
            ).ifBlank { "Nama seller belum terbaca" })
        }
        val sp = Spinner(requireContext()).apply {
            contentDescription = "Filter seller omzet voucher"
            adapter = ArrayAdapter(requireContext(),
                android.R.layout.simple_spinner_dropdown_item, names)
            val idx = sellerRows.indexOfFirst { net.gobes.billing.util.JsonRows.strictId(it, "id") == selectedSellerId }
            setSelection(if (idx < 0) 0 else idx + 1)
        }
        box.addView(sp)
        box.addView(Button(requireContext()).apply {
            text = "Lihat Detail Seller"
            setTextColor(Color.WHITE); typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor("#2563EB"))
            setOnClickListener {
                val pos = sp.selectedItemPosition - 1
                selectedSellerId = if (pos >= 0)
                    sellerRows.getOrNull(pos)?.let {
                        net.gobes.billing.util.JsonRows.strictId(it, "id") } ?: 0 else 0
                load()
            }
        })

        box.addView(tv("Bulan Omzet:", 12f, "#38BDF8", true))
        val monthNames = listOf("Januari","Februari","Maret","April","Mei","Juni",
            "Juli","Agustus","September","Oktober","November","Desember")
        val spMonth = Spinner(requireContext()).apply {
            contentDescription = "Filter bulan omzet voucher"
            adapter = ArrayAdapter(requireContext(),
                android.R.layout.simple_spinner_dropdown_item, monthNames)
            setSelection((selectedMonth - 1).coerceIn(0, 11))
        }
        box.addView(spMonth)
        val currentYear = java.util.Calendar.getInstance().get(java.util.Calendar.YEAR)
        val years = (maxOf(2040, currentYear + 14) downTo currentYear - 4).toList()
        val spYear = Spinner(requireContext()).apply {
            contentDescription = "Filter tahun omzet voucher"
            adapter = ArrayAdapter(requireContext(),
                android.R.layout.simple_spinner_dropdown_item, years.map { it.toString() })
            setSelection(years.indexOf(selectedYear).takeIf { it >= 0 } ?: 0)
        }
        box.addView(spYear)
        box.addView(Button(requireContext()).apply {
            text = "Lihat Omzet Bulan Terpilih"
            setTextColor(Color.WHITE); typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor("#7C3AED"))
            setOnClickListener {
                selectedMonth = spMonth.selectedItemPosition + 1
                selectedYear = years.getOrNull(spYear.selectedItemPosition) ?: currentYear
                load()
            }
        })
        box.addView(tv("Cari Kode Voucher:", 12f, "#38BDF8", true))
        val etCode = EditText(requireContext()).apply {
            hint = "Ketik kode voucher…"
            contentDescription = "Cari kode voucher"
            setText(searchCode)
            setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#64748B"))
            setBackgroundColor(Color.parseColor("#0F172A")); setPaddingDp(24, 20, 24, 20)
        }
        box.addView(etCode)
        box.addView(Button(requireContext()).apply {
            text = "🔎 Cari Kode"
            setTextColor(Color.WHITE); typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor("#059669"))
            setOnClickListener {
                searchCode = etCode.text.toString().trim()
                if (searchCode.isEmpty()) {
                    Toast.makeText(context, "Ketik kode voucher dulu.", Toast.LENGTH_SHORT).show()
                } else load()
            }
        })
        if (searchCode.isNotEmpty()) {
            box.addView(Button(requireContext()).apply {
                text = "✖️ Hapus Pencarian Kode"
                setTextColor(Color.WHITE)
                backgroundTintList = android.content.res.ColorStateList.valueOf(
                    Color.parseColor("#475569"))
                setOnClickListener { searchCode = ""; load() }
            })
        }

        val data = lastData
        if (data == null) {
            container.addView(tv("Memuat laporan dari server…", 13f, "#94A3B8"))
            return
        }
        renderData(data)
    }

    private fun arrOf(o: JSONObject, vararg keys: String): JSONArray {
        for (k in keys) o.optJSONArray(k)?.let { return it }
        return JSONArray()
    }

    private fun cleanStr(o: JSONObject, key: String): String =
        net.gobes.billing.util.JsonRows.clean(o, key)

    private fun renderData(data: JSONObject) {
        // Payload asli: report{total,filteredTotal,rows,partial,
        // partialLabel,unmatched[]}, txs, txSummary.
        val report = data.optJSONObject("report") ?: JSONObject()
        val rows = report.optJSONArray("rows")
        val total = net.gobes.billing.util.JsonRows.strictLong(report, "filteredTotal")
            ?: net.gobes.billing.util.JsonRows.strictLong(report, "total")
        val sumBox = card()
        sumBox.addView(tv("Ringkasan", 15f, "#4ADE80", true))
        sumBox.addView(tv("Omzet voucher (filter ini): " +
            if (total == null) "belum terbaca" else moneyValue(total.toDouble())))
        // rows hilang != 0 transaksi (dulu rows.length() crash).
        val reportMeta = net.gobes.billing.util.JsonRows.pageMeta(
            data, report.optJSONObject("pagination")?.let {
                JSONObject().put("pagination", it) })
        val filteredCount = net.gobes.billing.util.JsonRows
            .strictCount(report, "filteredCount")
            ?: reportMeta?.total
        // Partial dari respons server: partial=true, laporan tidak
        // tersedia, atau total filter melebihi baris yang termuat.
        // Dideklarasikan sebelum dipakai label ringkasan di bawah,
        // termasuk saat rows kosong (bukan "belum ada transaksi").
        val reportPartial = net.gobes.billing.util.JsonRows
            .strictBoolean(report, "partial") == true ||
            net.gobes.billing.util.JsonRows
                .strictBoolean(report, "reportAvailable") == false ||
            (filteredCount != null && rows != null &&
                filteredCount > rows.length())
        sumBox.addView(tv("Transaksi tampil: " +
            (rows?.length()?.toString() ?: "belum terbaca") +
            (filteredCount?.let { " dari $it" } ?: "") +
            (if (reportPartial) " (sebagian)" else "")))
        if (reportPartial)
            sumBox.addView(tv("⚠️ " + cleanStr(report, "partialLabel")
                .ifBlank { "Data sebagian: ada sumber belum terbaca." }, 12f, "#FBBF24"))
        val unmatched = report.optJSONArray("unmatched")
        if (unmatched != null && unmatched.length() > 0)
            sumBox.addView(tv("${unmatched.length()} voucher belum cocok ke seller " +
                "(tidak dihitung ke seller mana pun).", 12f, "#FBBF24"))
        val txSummary = data.optJSONObject("txSummary")
        if (txSummary != null)
            sumBox.addView(tv("Saldo seller periode ini: " +
                (net.gobes.billing.util.JsonRows.strictLong(txSummary, "balanceTotal")
                    ?.let { moneyValue(it.toDouble()) } ?: "belum terbaca")))

        if (searchCode.isNotEmpty()) {
            val fBox = card()
            fBox.addView(tv("Hasil Cari Kode \"$searchCode\"", 15f, "#38BDF8", true))
            fBox.addView(tv(when {
                rows == null -> "Hasil cari belum terbaca dari server."
                rows.length() > 0 -> "${rows.length()} baris cocok pada periode/filter ini (di bawah)."
                reportPartial -> "Belum bisa dipastikan tidak ditemukan: data omzet sebagian/sumber belum terbaca, jadi kode ini mungkin ada di bagian yang belum termuat. Periksa kode, bulan, dan seller, lalu muat ulang."
                else -> "Tidak ditemukan pada periode/filter ini. Periksa kode, bulan, dan seller."
            }, 13f, if ((rows?.length() ?: 0) > 0) "#4ADE80" else "#FCA5A5"))
        }

        val rBox = card()
        rBox.addView(tv("Laporan Transaksi", 15f, "#FFFFFF", true))
        if (reportPartial) rBox.addView(tv(
            "⚠️ Data sebagian" +
                (filteredCount?.let { ": menampilkan ${rows?.length() ?: 0} dari $it transaksi" } ?: "") +
                "; yang lain belum ikut daftar ini.", 12f, "#FBBF24", true))
        if (rows == null) {
            rBox.addView(tv("Laporan transaksi belum terbaca dari server. Ini bukan berarti belum ada transaksi.", 13f, "#FCA5A5"))
        } else if (rows.length() == 0) {
            rBox.addView(tv(
                if (reportPartial)
                    "Tidak ada baris yang termuat, tetapi data sebagian/sumber belum terbaca — ini BUKAN berarti belum ada transaksi. Muat ulang."
                else "Belum ada transaksi pada pilihan ini.",
                13f, if (reportPartial) "#FCA5A5" else "#94A3B8"))
        } else {
            val (rowObjects, rowSkipped) = AdminCrud.objects(rows)
            if (rowSkipped > 0) rBox.addView(tv(
                "⚠️ $rowSkipped baris transaksi belum terbaca dan tidak ditampilkan.", 12f, "#FBBF24", true))
            if (rowObjects.isEmpty() && rowSkipped > 0) rBox.addView(tv(
                "Semua baris transaksi belum terbaca; ini bukan berarti belum ada transaksi.",
                13f, "#FCA5A5"))
            val shown = minOf(rowObjects.size, 50)
            for (r in rowObjects.take(shown)) {
                val amt = net.gobes.billing.util.JsonRows.strictBalance(r, "amount")
                val amountText = if (
                    net.gobes.billing.util.JsonRows.strictBoolean(r, "amountKnown") == true &&
                    amt != null) moneyValue(amt.toDouble()) else "nominal belum terbaca"
                val seller = SessionManager.cleanDisplayName(cleanStr(r, "agentName"))
                rBox.addView(tv("• " + cleanStr(r, "username").ifBlank { "kode belum terbaca" } +
                    (if (seller.isNotBlank()) " • $seller" else " • seller belum cocok") +
                    " • " + amountText +
                    " • " + net.gobes.billing.util.formatTanggalId(
                        listOf(cleanStr(r, "date"), cleanStr(r, "time"))
                            .filter { it.isNotBlank() }.joinToString(" ")
                            .ifBlank { cleanStr(r, "created_at") }) +
                    (cleanStr(r, "profile").takeIf { it.isNotBlank() }
                        ?.let { "\n   Paket: $it" } ?: ""),
                    12.5f))
            }
            if (rowObjects.size > shown) rBox.addView(tv(
                "Menampilkan $shown dari ${rowObjects.size} transaksi yang dimuat (sebagian).",
                12f, "#FBBF24", true))
        }

        val txs = data.optJSONArray("txs")
        val hBox = card()
        hBox.addView(tv("Riwayat Saldo", 15f, "#FFFFFF", true))
        if (selectedSellerId <= 0) {
            hBox.addView(tv("Pilih satu seller di atas untuk melihat riwayat saldonya.", 13f, "#94A3B8"))
        } else if (txs == null) {
            hBox.addView(tv("Riwayat saldo belum terbaca dari server. Ini bukan berarti belum ada transaksi.", 13f, "#FCA5A5"))
        } else if (txs.length() == 0) {
            hBox.addView(tv("Belum ada transaksi saldo pada filter ini.", 13f, "#94A3B8"))
        } else {
            val (txObjects, txSkipped) = AdminCrud.objects(txs)
            if (txSkipped > 0) hBox.addView(tv(
                "⚠️ $txSkipped baris riwayat saldo belum terbaca dan tidak ditampilkan.", 12f, "#FBBF24", true))
            if (txObjects.isEmpty() && txSkipped > 0) hBox.addView(tv(
                "Semua baris riwayat saldo belum terbaca; ini bukan berarti belum ada transaksi.",
                13f, "#FCA5A5"))
            val shown = minOf(txObjects.size, 50)
            for (t in txObjects.take(shown)) {
                val buy = AdminCrud.moneyOrNull(t, "amount_buy")
                val sell = AdminCrud.moneyOrNull(t, "amount_sell")
                val move = when {
                    buy != null && buy != 0.0 -> buy
                    sell != null -> sell
                    else -> null
                }
                val label = when (cleanStr(t, "type").lowercase()) {
                    "voucher_sale" -> "Jual voucher"
                    "invoice_payment" -> "Bayar tagihan pelanggan"
                    "topup" -> "Topup saldo"
                    "adjustment" -> "Penyesuaian saldo"
                    "refund" -> "Pengembalian saldo"
                    else -> "jenis transaksi belum terbaca"
                }
                hBox.addView(tv("• " + net.gobes.billing.util
                    .formatTanggalId(cleanStr(t, "created_at")) +
                    " • " + label + " • " +
                    (if (move != null) moneyValue(move) else "nominal belum terbaca") +
                    (if (sell != null && sell != 0.0 && sell != move)
                        " (tagihan/harga jual " + moneyValue(sell) + ")" else "") +
                    (cleanStr(t, "voucher_code").takeIf { it.isNotBlank() }
                        ?.let { "\n   Kode: $it" } ?: ""),
                    12.5f))
            }
            if (txs.length() >= 1000) hBox.addView(tv(
                "⚠️ Server membatasi riwayat saldo 1000 baris terbaru (sebagian); riwayat yang lebih lama tidak ikut daftar ini.",
                12f, "#FBBF24", true))
            if (txObjects.size > shown) hBox.addView(tv(
                "Menampilkan $shown dari ${txObjects.size} riwayat yang dimuat (sebagian).",
                12f, "#FBBF24", true))
        }
    }

    private var fetchSeq = 0
    private fun load() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++fetchSeq
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val params = mutableListOf<String>(
                "month=$selectedMonth", "year=$selectedYear",
                "page=1", "pageSize=50")
            if (selectedSellerId > 0) params.add("sellerId=$selectedSellerId")
            if (searchCode.isNotEmpty())
                params.add("q=" + URLEncoder.encode(searchCode, "UTF-8"))
            val url = getBaseUrl() + "/api/customer/app/admin/agents/reports" +
                if (params.isEmpty()) "" else "?" + params.joinToString("&")
            val json = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}").build()
                    httpClient().newCall(req).execute().use { resp ->
                        val body = resp.body?.string()
                        val parsed = if (!body.isNullOrBlank()) {
                            try { JSONObject(body) } catch (_: Exception) { null } } else null
                        if (resp.isSuccessful) parsed else
                            JSONObject().put("success", false).put("message",
                                net.gobes.billing.util.JsonRows.clean(parsed, "message")
                                    .ifBlank { "Server menjawab HTTP ${resp.code}" })
                    }
                } catch (_: Exception) { null }
            }
            if (!isAdded) return@launch
            if (seq != fetchSeq || view == null) return@launch
            swipeRefresh.isRefreshing = false
            val data = json?.optJSONObject("data")
            if (data == null || !net.gobes.billing.util.JsonRows.successTrue(json)) {
                container.removeAllViews()
                container.addView(tv("🎟️ Laporan Omzet Voucher", 19f, "#FFFFFF", true))
                container.addView(tv(
                    "Laporan belum bisa dimuat: " +
                        (net.gobes.billing.util.JsonRows.clean(json, "message")
                            .takeIf { it.isNotBlank() }
                            ?: "server tidak menjawab / endpoint belum tersedia. Tarik untuk muat ulang."),
                    13f, "#FCA5A5"))
                return@launch
            }
            // Daftar seller kosong dari server mengganti daftar lama
            // (seller terhapus tidak tetap bisa dipilih); array
            // hilang = pertahankan + tandai lewat render apa adanya.
            val sellerArr = listOf("sellers", "agents", "sellerList")
                .firstNotNullOfOrNull { data.optJSONArray(it) }
            if (sellerArr != null) sellers = sellerArr
            lastData = data
            renderShell()
        }
    }
}

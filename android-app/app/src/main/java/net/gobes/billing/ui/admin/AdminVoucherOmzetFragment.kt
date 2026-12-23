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
    private var selectedSellerId = 0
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
            setPadding(32, 32, 32, 160)
        }
        scroll.addView(container)
        swipeRefresh.addView(scroll)
        swipeRefresh.setOnRefreshListener { load() }
        return swipeRefresh
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        renderShell()
        load()
    }

    private fun tv(s: String, size: Float = 13f, color: String = "#E2E8F0", bold: Boolean = false) =
        TextView(requireContext()).apply {
            text = s; textSize = size; setTextColor(Color.parseColor(color))
            if (bold) typeface = Typeface.DEFAULT_BOLD
            setPadding(0, 3, 0, 3)
        }

    private fun card(): LinearLayout {
        val c = CardView(requireContext()).apply {
            radius = 24f; setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = 4f
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMargins(0, 0, 0, 14) }
        }
        val inner = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL; setPadding(24, 16, 24, 16)
        }
        c.addView(inner); container.addView(c)
        return inner
    }

    private fun moneyValue(v: Double): String =
        NumberFormat.getCurrencyInstance(Locale("id", "ID")).format(v)

    private fun money(o: JSONObject?, vararg keys: String): String {
        if (o == null) return "belum terbaca"
        for (k in keys) {
            if (o.has(k) && !o.isNull(k)) {
                val v = o.optDouble(k, Double.NaN)
                if (!v.isNaN()) return NumberFormat.getCurrencyInstance(Locale("id", "ID")).format(v)
            }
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
        val names = mutableListOf("Semua Seller")
        for (i in 0 until sellers.length()) {
            val a = sellers.optJSONObject(i) ?: continue
            names.add(SessionManager.cleanDisplayName(
                a.optString("name", a.optString("sellerName", a.optString("username")))
            ).ifBlank { "Seller ${a.optInt("id")}" })
        }
        val sp = Spinner(requireContext()).apply {
            adapter = ArrayAdapter(requireContext(),
                android.R.layout.simple_spinner_dropdown_item, names)
            val idx = (0 until sellers.length())
                .firstOrNull { sellers.optJSONObject(it)?.optInt("id") == selectedSellerId }
            setSelection(if (idx == null) 0 else idx + 1)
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
                    sellers.optJSONObject(pos)?.optInt("id", 0) ?: 0 else 0
                load()
            }
        })

        box.addView(tv("Cari Kode Voucher:", 12f, "#38BDF8", true))
        val etCode = EditText(requireContext()).apply {
            hint = "Ketik kode voucher…"
            setText(searchCode)
            setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#64748B"))
            setBackgroundColor(Color.parseColor("#0F172A")); setPadding(24, 20, 24, 20)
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
        o.optString(key, "").trim().takeUnless { it.equals("null", true) || it == "-" } ?: ""

    private fun renderData(data: JSONObject) {
        // Payload asli: report{total,filteredTotal,rows,partial,
        // partialLabel,unmatched[]}, txs, txSummary.
        val report = data.optJSONObject("report") ?: JSONObject()
        val rows = report.optJSONArray("rows") ?: JSONArray()
        val total = if (report.has("filteredTotal") && !report.isNull("filteredTotal"))
            report.optDouble("filteredTotal")
        else if (report.has("total") && !report.isNull("total")) report.optDouble("total")
        else Double.NaN
        val sumBox = card()
        sumBox.addView(tv("Ringkasan", 15f, "#4ADE80", true))
        sumBox.addView(tv("Omzet voucher (filter ini): " +
            if (total.isNaN()) "belum terbaca" else moneyValue(total)))
        sumBox.addView(tv("Transaksi tampil: ${rows.length()}"))
        if (report.optBoolean("partial", false))
            sumBox.addView(tv("⚠️ " + cleanStr(report, "partialLabel")
                .ifBlank { "Data sebagian: ada sumber belum terbaca." }, 12f, "#FBBF24"))
        val unmatched = report.optJSONArray("unmatched")
        if (unmatched != null && unmatched.length() > 0)
            sumBox.addView(tv("${unmatched.length()} voucher belum cocok ke seller " +
                "(tidak dihitung ke seller mana pun).", 12f, "#FBBF24"))
        val txSummary = data.optJSONObject("txSummary")
        if (txSummary != null && txSummary.has("balanceTotal"))
            sumBox.addView(tv("Saldo seller periode ini: " +
                moneyValue(txSummary.optDouble("balanceTotal"))))

        if (searchCode.isNotEmpty()) {
            val fBox = card()
            fBox.addView(tv("Hasil Cari Kode \"$searchCode\"", 15f, "#38BDF8", true))
            fBox.addView(tv(if (rows.length() > 0)
                "${rows.length()} baris cocok pada periode/filter ini (di bawah)."
            else "Tidak ditemukan pada periode/filter ini. Periksa kode, bulan, dan seller.",
                13f, if (rows.length() > 0) "#4ADE80" else "#FCA5A5"))
        }

        val rBox = card()
        rBox.addView(tv("Report Transaksi", 15f, "#FFFFFF", true))
        if (rows.length() == 0) {
            rBox.addView(tv("Belum ada transaksi pada pilihan ini.", 13f, "#94A3B8"))
        } else {
            val shown = minOf(rows.length(), 50)
            for (i in 0 until shown) {
                val r = rows.optJSONObject(i) ?: continue
                val amountText = if (r.optBoolean("amountKnown", true) && !r.isNull("amount"))
                    moneyValue(r.optDouble("amount")) else "nominal belum terbaca"
                val seller = SessionManager.cleanDisplayName(cleanStr(r, "agentName"))
                rBox.addView(tv("• " + cleanStr(r, "username").ifBlank { "kode belum terbaca" } +
                    (if (seller.isNotBlank()) " • $seller" else " • seller belum cocok") +
                    " • " + amountText +
                    " • " + listOf(cleanStr(r, "date"), cleanStr(r, "time"))
                        .filter { it.isNotBlank() }.joinToString(" ")
                        .ifBlank { "waktu belum terbaca" } +
                    (cleanStr(r, "profile").takeIf { it.isNotBlank() }
                        ?.let { "\n   Paket: $it" } ?: ""),
                    12.5f))
            }
            if (rows.length() > shown) rBox.addView(tv(
                "Menampilkan $shown dari ${rows.length()} transaksi (sebagian).",
                12f, "#FBBF24", true))
        }

        val txs = data.optJSONArray("txs") ?: JSONArray()
        val hBox = card()
        hBox.addView(tv("Riwayat Saldo", 15f, "#FFFFFF", true))
        if (selectedSellerId <= 0) {
            hBox.addView(tv("Pilih satu seller di atas untuk melihat riwayat saldonya.", 13f, "#94A3B8"))
        } else if (txs.length() == 0) {
            hBox.addView(tv("Belum ada transaksi saldo pada filter ini.", 13f, "#94A3B8"))
        } else {
            val shown = minOf(txs.length(), 50)
            for (i in 0 until shown) {
                val t = txs.optJSONObject(i) ?: continue
                val buy = t.optDouble("amount_buy", 0.0)
                val sell = t.optDouble("amount_sell", 0.0)
                val move = if (buy != 0.0) buy else sell
                val label = when (cleanStr(t, "type").lowercase()) {
                    "voucher_sale" -> "Jual voucher"
                    "invoice_payment" -> "Bayar tagihan pelanggan"
                    "topup" -> "Topup saldo"
                    "adjustment" -> "Penyesuaian saldo"
                    "refund" -> "Pengembalian saldo"
                    else -> "Transaksi saldo"
                }
                hBox.addView(tv("• " + cleanStr(t, "created_at").ifBlank { "waktu belum terbaca" } +
                    " • " + label + " • " + moneyValue(move) +
                    (if (sell != 0.0 && sell != move)
                        " (tagihan/harga jual " + moneyValue(sell) + ")" else "") +
                    (cleanStr(t, "voucher_code").takeIf { it.isNotBlank() }
                        ?.let { "\n   Kode: $it" } ?: ""),
                    12.5f))
            }
            if (txs.length() > shown) hBox.addView(tv(
                "Menampilkan $shown dari ${txs.length()} riwayat (sebagian).",
                12f, "#FBBF24", true))
        }
    }

    private fun load() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val params = mutableListOf<String>()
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
                        if (!body.isNullOrBlank()) JSONObject(body) else null
                    }
                } catch (_: Exception) { null }
            }
            if (!isAdded) return@launch
            swipeRefresh.isRefreshing = false
            val data = json?.optJSONObject("data") ?: json
            if (data == null || json?.optBoolean("success", true) == false) {
                container.removeAllViews()
                container.addView(tv("🎟️ Laporan Omzet Voucher", 19f, "#FFFFFF", true))
                container.addView(tv(
                    "Laporan belum bisa dimuat: " +
                        (json?.optString("message")?.takeIf { it.isNotBlank() }
                            ?: "server tidak menjawab / endpoint belum tersedia. Tarik untuk muat ulang."),
                    13f, "#FCA5A5"))
                return@launch
            }
            val sellerArr = arrOf(data, "sellers", "agents", "sellerList")
            if (sellerArr.length() > 0) sellers = sellerArr
            lastData = data
            renderShell()
        }
    }
}

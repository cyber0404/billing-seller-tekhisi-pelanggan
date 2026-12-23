package net.gobes.billing.ui.collector

import android.graphics.Color
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.databinding.FragmentCollectorHistoryBinding
import net.gobes.billing.util.BluetoothPrinterHelper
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

class CollectorHistoryFragment : Fragment() {
    private var _binding: FragmentCollectorHistoryBinding? = null
    private val binding get() = _binding!!

    private var allRequests = mutableListOf<JSONObject>()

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
        _binding = FragmentCollectorHistoryBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        binding.swipeRefresh.setOnRefreshListener {
            loadHistory()
        }

        binding.etSearchHistory.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                renderList(s.toString().trim())
            }
            override fun afterTextChanged(s: Editable?) {}
        })

        loadHistory()
    }

    private fun loadHistory() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        binding.swipeRefresh.isRefreshing = true
        binding.pbLoading.visibility = View.VISIBLE
        binding.tvEmpty.visibility = View.GONE

        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/collector/history"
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
            binding.pbLoading.visibility = View.GONE

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    val data = json.optJSONObject("data")
                    if (data != null) {
                        val summary = data.optJSONObject("summary")
                        if (summary != null) {
                            val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID"))
                            val appTotal = summary.optDouble("approvedTotal", 0.0)
                            val pendTotal = summary.optDouble("pendingTotal", 0.0)
                            val appCount = summary.optInt("approvedCount", 0)
                            val pendCount = summary.optInt("pendingCount", 0)

                            binding.tvApprovedTotal.text = fmt.format(appTotal)
                            binding.tvApprovedCount.text = "$appCount Transaksi Lunas"
                            binding.tvPendingTotal.text = fmt.format(pendTotal)
                            binding.tvPendingCount.text = "$pendCount Menunggu Approval"
                        }

                        val arr = data.optJSONArray("requests") ?: JSONArray()
                        allRequests.clear()
                        for (i in 0 until arr.length()) {
                            allRequests.add(arr.getJSONObject(i))
                        }
                        renderList(binding.etSearchHistory.text.toString().trim())
                        return@launch
                    }
                } catch (_: Exception) {}
            }

            binding.tvEmpty.text = "Gagal memuat riwayat setoran. Tarik untuk muat ulang."
            binding.tvEmpty.visibility = View.VISIBLE
        }
    }

    private fun renderList(query: String = "") {
        val container = binding.containerHistory
        container.removeAllViews()

        val filtered = if (query.isEmpty()) {
            allRequests
        } else {
            val q = query.lowercase()
            allRequests.filter {
                it.optString("customer_name").lowercase().contains(q) ||
                it.optString("invoice_id").contains(q) ||
                it.optString("customer_phone").contains(q)
            }
        }

        if (filtered.isEmpty()) {
            binding.tvEmpty.visibility = View.VISIBLE
            return
        }
        binding.tvEmpty.visibility = View.GONE

        val ctx = context ?: return
        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID"))

        for (item in filtered) {
            val reqId = item.optInt("id")
            val invId = item.optInt("invoice_id")
            fun clean(k: String) = item.optString(k, "").trim()
                .takeUnless { it.equals("null", true) || it == "-" } ?: ""
            val custName = clean("customer_name").ifBlank { "Nama belum terbaca" }
            val phone = clean("customer_phone")
            val address = clean("customer_address")
            val amount = item.optDouble("amount", 0.0)
            val status = item.optString("status", "pending").lowercase()
            val note = item.optString("note", "")
            val decidedBy = clean("decided_by_name")
            val createdAt = clean("created_at").ifBlank { "waktu belum terbaca" }
            val period = if (item.optInt("period_month") in 1..12 && item.optInt("period_year") > 0)
                "${item.optInt("period_month")}/${item.optInt("period_year")}" else "periode belum terbaca"

            val card = CardView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    setMargins(0, 0, 0, 16)
                }
                radius = 20f
                setCardBackgroundColor(Color.parseColor("#1E293B"))
                cardElevation = 3f
            }

            val cardContent = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(28, 22, 28, 22)
            }

            // Top Header: Name & Status Badge
            val topRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }

            val tvName = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = custName
                setTextColor(Color.WHITE)
                textSize = 15.5f
                setTypeface(null, android.graphics.Typeface.BOLD)
            }

            val tvStatusBadge = TextView(ctx).apply {
                setPadding(18, 6, 18, 6)
                textSize = 11f
                setTypeface(null, android.graphics.Typeface.BOLD)

                when (status) {
                    "approved" -> {
                        text = "🟢 DISETUJUI"
                        setTextColor(Color.WHITE)
                        setBackgroundColor(Color.parseColor("#16A34A"))
                    }
                    "rejected" -> {
                        text = "🔴 DITOLAK"
                        setTextColor(Color.WHITE)
                        setBackgroundColor(Color.parseColor("#DC2626"))
                    }
                    else -> {
                        text = "🟡 MENUNGGU"
                        setTextColor(Color.WHITE)
                        setBackgroundColor(Color.parseColor("#D97706"))
                    }
                }
            }

            topRow.addView(tvName)
            topRow.addView(tvStatusBadge)
            cardContent.addView(topRow)

            // Details
            val tvDetails = TextView(ctx).apply {
                val decidedStr = if (decidedBy.isNotEmpty()) " • Oleh: $decidedBy" else ""
                val noteStr = if (note.isNotEmpty()) "\n📝 Catatan: $note" else ""
                text = "📄 Tagihan: #INV-$invId ($period)\n💰 Nominal: ${fmt.format(amount)}\n📅 Tanggal: $createdAt$decidedStr$noteStr"
                setTextColor(Color.parseColor("#CBD5E1"))
                textSize = 12f
                setPadding(0, 8, 0, 10)
            }
            cardContent.addView(tvDetails)

            // Struk LUNAS hanya bila setoran disetujui; menunggu/
            // ditolak tidak boleh mencetak bukti lunas.
            if (status != "approved") {
                cardContent.addView(TextView(ctx).apply {
                    text = if (status == "rejected")
                        "Setoran ditolak; struk lunas tidak tersedia."
                    else "Menunggu persetujuan kasir/admin; struk lunas dicetak sesudah disetujui."
                    setTextColor(Color.parseColor("#94A3B8")); textSize = 11.5f
                    setPadding(0, 6, 0, 0)
                })
            }
            val btnPrint = Button(ctx).apply {
                visibility = if (status == "approved") View.VISIBLE else View.GONE
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    90
                )
                text = "🖨️ Cetak Ulang Struk (Bluetooth Thermal)"
                setTextColor(Color.WHITE)
                textSize = 11.5f
                setTypeface(null, android.graphics.Typeface.BOLD)
                backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#2563EB"))
                setOnClickListener {
                    printReceipt(invId, custName, amount, period)
                }
            }
            cardContent.addView(btnPrint)

            card.addView(cardContent)
            container.addView(card)
        }
    }

    private fun printReceipt(invId: Int, customerName: String, amount: Double, period: String) {
        val ctx = context ?: return
        val session = CustomerApplication.sessionManager
        val mac = session.getPrinterMac()
        if (mac.isEmpty()) {
            Toast.makeText(ctx, "Pilih printer Bluetooth terlebih dahulu di menu Pengaturan", Toast.LENGTH_LONG).show()
            return
        }

        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).format(amount)
        lifecycleScope.launch {
            Toast.makeText(ctx, "Mencetak struk...", Toast.LENGTH_SHORT).show()
            val res = BluetoothPrinterHelper.printInvoiceReceipt(
                deviceAddress = mac,
                is80mm = session.isPrinter80mm(),
                companyName = session.getIspName(),
                companyAddress = "Kolektor Resmi Lapangan",
                companyPhone = session.getAdminPhone(),
                invoiceNumber = if (invId > 0) "#INV-$invId" else "#INV-TAGIH",
                customerName = customerName,
                packageName = "Langganan Internet",
                period = period,
                amountFormatted = fmt,
                collectorName = "Kolektor Lapangan",
                paymentDate = "LUNAS (Salinan)"
            )
            Toast.makeText(ctx, if (res.isSuccess) "Berhasil dicetak!" else "Gagal cetak printer", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

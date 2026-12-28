package net.gobes.billing.ui.admin

import android.app.AlertDialog
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.cardview.widget.CardView
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.databinding.FragmentAdminPaidHistoryBinding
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
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AdminPaidHistoryFragment : Fragment() {
    private var _binding: FragmentAdminPaidHistoryBinding? = null
    private val binding get() = _binding!!

    private var paidInvoices = mutableListOf<JSONObject>()
    private var paidSkipped = 0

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
        _binding = FragmentAdminPaidHistoryBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)

        binding.swipeRefresh.setOnRefreshListener {
            loadPaidHistory(binding.etSearch.text.toString().trim())
        }

        binding.btnSearch.setOnClickListener {
            loadPaidHistory(binding.etSearch.text.toString().trim())
        }

        // Kasir/admin bisa memilih printer langsung dari histori,
        // tidak harus keluar ke pengaturan server dulu.
        binding.tvPrinterStatus.setOnClickListener { showPrinterPicker(null) }
        updatePrinterStatus()
        updateTotalLabel(null)
        loadPaidHistory()
    }

    private var firstResume = true
    override fun onResume() {
        super.onResume()
        if (_binding == null) return
        updatePrinterStatus()
        // Auto-refresh saat halaman dibuka kembali (Imam 2026-12-28):
        // pembayaran baru langsung tampil tanpa tarik manual.
        // Resume pertama dilewati karena onViewCreated sudah memuat.
        if (firstResume) { firstResume = false; return }
        loadPaidHistory(binding.etSearch.text.toString().trim())
    }

    // Label total diperjelas: kasir hanya riwayatnya sendiri
    // (keputusan Imam 2026-12-28), admin semua penerima.
    private fun updateTotalLabel(scopeLabel: String?) {
        if (_binding == null) return
        val session = CustomerApplication.sessionManager
        binding.tvTotalPaidLabel.text = when {
            session.isCashier() && !scopeLabel.isNullOrBlank() ->
                "Total Diterima $scopeLabel — riwayat sendiri"
            session.isCashier() ->
                "Total Diterima Kasir — riwayat sendiri"
            else -> "Total Pembayaran Diterima — semua penerima"
        }
    }

    private fun updatePrinterStatus() {
        val session = CustomerApplication.sessionManager
        val printerName = session.getPrinterName()
        if (session.getPrinterMac().isNotEmpty()) {
            binding.tvPrinterStatus.text = printerName.ifEmpty { "Siap" }
            binding.tvPrinterStatus.setTextColor(ContextCompat.getColor(requireContext(), R.color.success))
        } else {
            binding.tvPrinterStatus.text = "Belum Terpilih"
            binding.tvPrinterStatus.setTextColor(ContextCompat.getColor(requireContext(), R.color.text_muted))
        }
    }

    private var loadSeq = 0
    private fun loadPaidHistory(search: String = "") {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++loadSeq
        binding.swipeRefresh.isRefreshing = true
        binding.pbLoading.visibility = View.VISIBLE
        binding.tvEmpty.visibility = View.GONE

        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/paid-invoices?search=${android.net.Uri.encode(search)}"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }

            if (_binding == null || seq != loadSeq) return@launch
            binding.swipeRefresh.isRefreshing = false
            binding.pbLoading.visibility = View.GONE

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (!net.gobes.billing.util.JsonRows.successTrue(json)) {
                        binding.tvTotalPaidSummary.text = "—"
                        binding.tvEmpty.text = "Riwayat lunas gagal dimuat: " +
                            (net.gobes.billing.util.JsonRows.clean(json, "message")
                                .ifBlank { "server menolak/belum terbaca." })
                        binding.tvEmpty.visibility = View.VISIBLE
                        return@launch
                    }
                    val arr = json.optJSONArray("data")
                        ?: throw Exception("riwayat lunas belum terbaca")
                    val (rows, skipped) = AdminCrud.objects(arr)
                    paidSkipped = skipped
                    paidInvoices.clear()
                    var sumTotal = 0.0
                    var unknownTotal = skipped
                    for (item in rows) {
                        paidInvoices.add(item)
                        val amt = AdminCrud.moneyOrNull(item, "amount")
                        if (amt == null) unknownTotal++ else sumTotal += amt
                    }

                    val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }
                    val meta = json.optJSONObject("meta")
                    updateTotalLabel(
                        net.gobes.billing.util.JsonRows.clean(meta, "scopeLabel")
                            .ifBlank { null })
                    val totalMeta = net.gobes.billing.util.JsonRows.strictCount(meta, "total")
                    val truncNote = if (net.gobes.billing.util.JsonRows
                            .strictBoolean(meta, "truncated") == true)
                        " — menampilkan ${paidInvoices.size} terbaru" +
                            (totalMeta?.let { " dari $it" } ?: "") +
                            ", total hanya daftar ini" else ""
                    val ownNote = if (CustomerApplication.sessionManager.isCashier())
                        " • hanya pembayaran yang kasir ini terima" else ""
                    binding.tvTotalPaidSummary.text = "${fmt.format(sumTotal)} (${paidInvoices.size} Transaksi)" + ownNote +
                        (if (unknownTotal > 0) " + $unknownTotal nominal/baris belum terbaca" else "") +
                        truncNote

                    renderHistory()
                    return@launch
                } catch (_: Exception) {}
            }

            binding.tvTotalPaidSummary.text = "—"
            binding.tvEmpty.text = "Gagal memuat riwayat lunas. Periksa koneksi lalu tarik untuk muat ulang."
            binding.tvEmpty.visibility = View.VISIBLE
        }
    }

    private fun renderHistory() {
        val container = binding.layoutHistoryContainer
        container.removeAllViews()
        container.addView(binding.pbLoading)
        container.addView(binding.tvEmpty)

        if (paidInvoices.isEmpty()) {
            binding.tvEmpty.text = if (paidSkipped > 0)
                "$paidSkipped baris riwayat lunas belum terbaca dari server; ini bukan berarti belum ada pembayaran."
                else "Belum ada riwayat pembayaran"
            binding.tvEmpty.visibility = View.VISIBLE
            return
        }
        binding.tvEmpty.visibility = View.GONE

        val ctx = context ?: return
        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }

        for (inv in paidInvoices) {
            val invId = net.gobes.billing.util.JsonRows.strictId(inv, "id") ?: 0
            fun clean(k: String) =
                net.gobes.billing.util.JsonRows.clean(inv, k)
            val cName = clean("customer_name").ifBlank { "Nama belum terbaca" }
            val phone = clean("customer_phone")
            val pkgName = clean("package_name").ifBlank { "Paket belum terbaca" }
            val amount = net.gobes.billing.util.JsonRows.strictMoney(inv, "amount")?.toDouble()
            val invStatus = net.gobes.billing.util.JsonRows.invoiceStatus(inv)
            val amountText = if (amount != null) fmt.format(amount) else "nominal belum terbaca"
            val pm = net.gobes.billing.util.JsonRows.strictLong(inv, "period_month")
            val py = net.gobes.billing.util.JsonRows.strictLong(inv, "period_year")
            val period = if (pm != null && py != null && pm in 1..12 && py in 2000..2100)
                "$pm/$py" else "periode belum terbaca"
            val paidAt = net.gobes.billing.util.formatTanggalId(clean("paid_at"))
            val paidBy = clean("paid_by_name").ifBlank { "belum terbaca" }

            val card = CardView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    setMarginsDp(0, 0, 0, 20)
                }
                radius = dpPxF(24f)
                setCardBackgroundColor(ContextCompat.getColor(ctx, R.color.card_dark))
            }

            val cardContent = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPaddingDp(24, 28, 24, 28)
            }

            // Top Row
            val topRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = android.view.Gravity.CENTER_VERTICAL
            }

            val tvTitle = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = (if (invId > 0) "#INV-$invId" else "nomor belum terbaca") + " • $cName"
                setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
                textSize = 14.5f
                setTypeface(null, android.graphics.Typeface.BOLD)
            }

            val tvBadge = TextView(ctx).apply {
                text = if (invStatus == "paid") "LUNAS" else "STATUS BELUM TERBACA"
                setTextColor(ContextCompat.getColor(ctx,
                    if (invStatus == "paid") R.color.success else R.color.text_muted))
                textSize = 11f
                setTypeface(null, android.graphics.Typeface.BOLD)
            }

            topRow.addView(tvTitle)
            topRow.addView(tvBadge)
            cardContent.addView(topRow)

            // Info
            val tvDetails = TextView(ctx).apply {
                text = "\uD83D\uDCB0 Jumlah: $amountText (Periode: $period)\n\uD83D\uDCE6 Paket: $pkgName | \uD83D\uDCF1 ${phone.ifBlank { "nomor belum terbaca" }}\n\uD83D\uDCC5 Bayar: $paidAt ($paidBy)"
                setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
                textSize = 11.5f
                setPaddingDp(0, 8, 0, 12)
            }
            cardContent.addView(tvDetails)

            // Reprint Button
            val btnReprint = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                visibility = if (invStatus == "paid" && invId > 0 && amount != null &&
                    cName != "Nama belum terbaca" && period != "periode belum terbaca")
                    View.VISIBLE else View.GONE
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    net.gobes.billing.util.dpPx(52)
                )
                text = "\uD83D\uDDA8 Cetak Ulang Struk (Bluetooth)"
                textSize = 11f
                setTextColor(ContextCompat.getColor(ctx, R.color.accent))
                setOnClickListener {
                    printBluetoothReceipt(
                        invoiceNumber = "#INV-$invId",
                        customerName = cName,
                        packageName = pkgName,
                        period = period,
                        amountFormatted = amountText,
                        paymentDate = paidAt + " (salinan)",
                        collectorName = paidBy
                    )
                }
            }
            cardContent.addView(btnReprint)

            card.addView(cardContent)
            container.addView(card)
        }
    }

    private fun showPrinterPicker(afterPick: (() -> Unit)?) {
        val ctx = context ?: return
        val printers = BluetoothPrinterHelper.getPairedPrinters()
        if (printers.isEmpty()) {
            Toast.makeText(ctx,
                "Belum ada printer Bluetooth terpasang di HP. Pasangkan dulu di Bluetooth Android.",
                Toast.LENGTH_LONG).show()
            return
        }
        val session = CustomerApplication.sessionManager
        val names = printers.map { "${it.name} (${it.address})" }.toTypedArray()
        val dialog = AlertDialog.Builder(ctx)
            .setTitle("Pilih Printer Bluetooth")
            .setItems(names) { _, which ->
                val p = printers[which]
                session.setPrinter(p.address, p.name, session.isPrinter80mm())
                updatePrinterStatus()
                afterPick?.invoke()
            }
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnShowListener {
            net.gobes.billing.util.ThemeManager.styleDialog(dialog)
        }
        dialog.show()
    }

    private fun printBluetoothReceipt(
        invoiceNumber: String,
        customerName: String,
        packageName: String,
        period: String,
        amountFormatted: String,
        paymentDate: String,
        collectorName: String = ""
    ) {
        val ctx = context ?: return
        val session = CustomerApplication.sessionManager
        val mac = session.getPrinterMac()
        if (mac.isEmpty()) {
            showPrinterPicker {
                printBluetoothReceipt(invoiceNumber, customerName,
                    packageName, period, amountFormatted, paymentDate,
                    collectorName)
            }
            return
        }

        lifecycleScope.launch {
            Toast.makeText(ctx, "Mengirim ke printer Bluetooth...", Toast.LENGTH_SHORT).show()
            val res = BluetoothPrinterHelper.printInvoiceReceipt(
                deviceAddress = mac,
                is80mm = session.isPrinter80mm(),
                companyName = session.getIspName(),
                companyAddress = "KASIR / ADMIN RESMI",
                companyPhone = session.getAdminPhone(),
                invoiceNumber = invoiceNumber,
                customerName = customerName,
                packageName = packageName,
                period = period,
                amountFormatted = amountFormatted,
                collectorName = collectorName.ifBlank { "penerima belum terbaca" },
                paymentDate = paymentDate
            )
            if (res.isSuccess) {
                Toast.makeText(ctx, "Struk berhasil dicetak!", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(ctx, "Gagal mencetak. Periksa printer Bluetooth lalu coba lagi.", Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}
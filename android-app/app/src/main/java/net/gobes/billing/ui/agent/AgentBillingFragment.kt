package net.gobes.billing.ui.agent

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.cardview.widget.CardView
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.databinding.FragmentAgentBillingBinding
import net.gobes.billing.util.BluetoothPrinterHelper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.text.NumberFormat
import java.util.Locale
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.DialogInputs
import net.gobes.billing.util.SubmitOutcome
import net.gobes.billing.util.SubmitOutcomeClassifier
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AgentBillingFragment : Fragment() {
    private var _binding: FragmentAgentBillingBinding? = null
    private val binding get() = _binding!!

    private var foundInvoices = mutableListOf<JSONObject>()
    private var searchSeq = 0
    private var paying = false
    private var invoicesSkipped = 0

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
        _binding = FragmentAgentBillingBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        binding.swipeRefresh.setOnRefreshListener {
            searchCustomerBills(binding.etSearchCustomer.text.toString().trim())
        }
        // Petunjuk sesuai aturan server: nama min. 5 huruf, nomor WA
        // lengkap, atau username PPPoE persis.
        binding.tvEmptyBilling.text =
            "Ketik nama pelanggan (min. 5 huruf), nomor WA lengkap, atau nama pengguna PPPoE persis, lalu tekan Cari."
        binding.etSearchCustomer.setOnEditorActionListener { _, _, _ ->
            searchCustomerBills(binding.etSearchCustomer.text.toString().trim()); true
        }
        binding.btnSearchCustomer.setOnClickListener {
            searchCustomerBills(binding.etSearchCustomer.text.toString().trim())
        }
    }

    private fun searchCustomerBills(query: String) {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        if (query.isEmpty()) {
            binding.swipeRefresh.isRefreshing = false
            binding.tvEmptyBilling.visibility = View.VISIBLE
            binding.tvEmptyBilling.text =
                "Ketik nama pelanggan (min. 5 huruf), nomor WA lengkap, atau nama pengguna PPPoE persis, lalu tekan Cari."
            return
        }
        val seq = ++searchSeq

        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/agent/search?q=${Uri.encode(query)}"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }

            if (_binding == null || seq != searchSeq) return@launch
            binding.swipeRefresh.isRefreshing = false

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (!net.gobes.billing.util.JsonRows.successTrue(json))
                        throw Exception("daftar tagihan belum terbaca")
                    val arr = json.optJSONArray("data")
                        ?: throw Exception("daftar tagihan belum terbaca")
                    val (rows, skipped) = net.gobes.billing.util.JsonRows.objects(arr)
                    foundInvoices.clear(); foundInvoices.addAll(rows)
                    invoicesSkipped = skipped
                    renderInvoices()
                } catch (_: Exception) {
                    binding.tvEmptyBilling.visibility = View.VISIBLE
                    binding.tvEmptyBilling.text = "Gagal memproses hasil pencarian tagihan"
                }
            } else {
                binding.tvEmptyBilling.visibility = View.VISIBLE
                binding.tvEmptyBilling.text = "Gagal terhubung ke server"
            }
        }
    }

    private fun renderInvoices() {
        val ctx = context ?: return
        val container = binding.containerInvoices
        container.removeAllViews()

        if (foundInvoices.isEmpty()) {
            binding.tvEmptyBilling.visibility = View.VISIBLE
            binding.tvEmptyBilling.text = if (invoicesSkipped > 0)
                "$invoicesSkipped baris tagihan belum terbaca dari server; belum bisa dipastikan tidak ditemukan. Tarik untuk muat ulang."
                else "Tidak ditemukan. Periksa ejaan nama (min. 5 huruf), nomor WA lengkap, atau nama pengguna PPPoE persis."
            return
        }
        if (invoicesSkipped > 0) container.addView(TextView(ctx).apply {
            text = "⚠️ $invoicesSkipped baris tagihan belum terbaca dan tidak ditampilkan."
            setTextColor(ContextCompat.getColor(ctx, R.color.warning))
            textSize = 12f; setPaddingDp(4, 0, 4, 12)
        })

        binding.tvEmptyBilling.visibility = View.GONE
        val fmt = NumberFormat.getNumberInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }
        val deepInvoiceId = arguments?.getLong("invoice_id", 0) ?: 0
        fun isDeep(inv: JSONObject): Boolean = deepInvoiceId > 0 &&
            (net.gobes.billing.util.JsonRows.strictLong(inv, "invoice_id") == deepInvoiceId ||
                net.gobes.billing.util.JsonRows.strictLong(inv, "id") == deepInvoiceId)
        val ordered = foundInvoices.sortedByDescending { isDeep(it) }
        if (deepInvoiceId > 0) {
            val found = ordered.any { isDeep(it) }
            container.addView(TextView(ctx).apply {
                text = if (found) "🧾 Tagihan #INV-$deepInvoiceId dari notifikasi ditampilkan paling atas."
                    else "🧾 Tagihan #INV-$deepInvoiceId dari notifikasi tidak ada di hasil ini. Cari nama/WA/PPPoE pelanggan."
                setTextColor(ContextCompat.getColor(ctx, R.color.primary))
                textSize = 12.5f; setPaddingDp(4, 0, 4, 12)
            })
        }
        for (inv in ordered) {
            // ID ketat: pecahan/teks/overflow = belum terbaca (0),
            // tidak dipotong ke tagihan lain oleh optInt.
            val invId = net.gobes.billing.util.JsonRows.strictId(inv, "invoice_id")
                ?: net.gobes.billing.util.JsonRows.strictId(inv, "id") ?: 0
            fun clean(k: String) =
                net.gobes.billing.util.JsonRows.clean(inv, k)
            val custName = clean("customer_name").ifBlank { "Nama belum terbaca" }
// Pencarian seller hanya field aman dari server:
            // tanpa WA/PPPoE/alamat/IP/MAC/tag/router.
            val custPhone = ""
            val pppoe = ""
            val pkgName = clean("package_name").ifBlank { "Paket belum terbaca" }
            val pm = net.gobes.billing.util.JsonRows.strictLong(inv, "period_month")
            val py = net.gobes.billing.util.JsonRows.strictLong(inv, "period_year")
            val period = if (pm != null && py != null && pm in 1..12 && py in 2000..2100)
                "$pm/$py" else "periode belum terbaca"
            // Nominal ketat positif; hanya status unpaid dikenal
            // yang boleh dibayar (lunas/asing/hilang tidak).
            val amountKnown = net.gobes.billing.util.JsonRows.strictMoney(inv, "amount")
            val amount = amountKnown ?: 0L
            val statusClass = net.gobes.billing.util.JsonRows.invoiceStatus(inv)

            val card = CardView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMarginsDp(0, 0, 0, 24) }
                setCardBackgroundColor(ContextCompat.getColor(ctx, R.color.card_dark))
                radius = dpPxF(28f)
                cardElevation = dpPxF(4f)
            }

            val cardContent = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPaddingDp(24, 28, 24, 28)
            }

            val topRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = android.view.Gravity.CENTER_VERTICAL
            }

            val tvTitle = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = custName
                setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
                textSize = 15f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
            }

            val tvBadge = TextView(ctx).apply {
                text = when (statusClass) {
                    "paid" -> "LUNAS"
                    "unpaid" -> "BELUM BAYAR"
                    else -> "STATUS BELUM TERBACA"
                }
                setTextColor(ContextCompat.getColor(ctx, when (statusClass) {
                    "paid" -> R.color.success
                    "unpaid" -> R.color.danger
                    else -> R.color.text_muted }))
                textSize = 11f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
            }

            topRow.addView(tvTitle)
            topRow.addView(tvBadge)
            cardContent.addView(topRow)

            val tvDetails = TextView(ctx).apply {
                text = "📄 Tagihan: " + (if (invId > 0) "#INV-$invId" else "nomor belum terbaca") + " • Periode: $period\n📦 Paket: $pkgName\n👤 Pelanggan: $custName\n💰 Total: " +
                    if (amountKnown != null) "Rp ${fmt.format(amount)}" else "nominal belum terbaca"
                setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
                textSize = 12f
                setPaddingDp(0, 10, 0, 14)
            }
            cardContent.addView(tvDetails)

            if (statusClass == "unpaid") {
                val btnPay = Button(ctx, null, com.google.android.material.R.attr.materialButtonStyle).apply {
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        (48 * ctx.resources.displayMetrics.density).toInt()
                    ).apply { setMarginsDp(0, 4, 0, 0) }
                    textSize = 12.5f
                    text = if (amountKnown != null) "💳 Bayar Tagihan (Rp ${fmt.format(amount)})"
                        else "Nominal Belum Terbaca"
                    isEnabled = amountKnown != null && invId > 0 &&
                        period != "periode belum terbaca" &&
                        custName != "Nama belum terbaca"
                    setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
                    setBackgroundColor(ContextCompat.getColor(ctx, R.color.primary))
                    setOnClickListener {
                        confirmPayInvoice(invId, custName, custPhone, period, amount, pkgName)
                    }
                }
                cardContent.addView(btnPay)
            }

            card.addView(cardContent)
            container.addView(card)
        }
    }

    private fun confirmPayInvoice(invId: Int, name: String, phone: String, period: String, amount: Long, pkgName: String) {
        val ctx = context ?: return
        val fmt = NumberFormat.getNumberInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(amount)
        val session = CustomerApplication.sessionManager
        val hasPrinter = session.getPrinterMac().isNotEmpty()
        // Kunci idempotency STABIL per dialog konfirmasi: retry/
        // timeout dari dialog yang sama memakai kunci yang sama,
        // saldo seller tidak terpotong dua kali. Dialog baru =
        // kunci baru. Dialog menunggu hasil server.
        val pendingScope = "seller-pay-$invId"
        val dialog = AlertDialog.Builder(ctx)
            .setTitle("💳 Konfirmasi Pembayaran Tagihan")
            .setMessage("Apakah Anda ingin melunasi tagihan berikut menggunakan saldo agen Anda?\n\n" +
                        "• Pelanggan: $name\n" +
                        "• Periode: $period\n" +
                        "• Paket: $pkgName\n" +
                        "• Total: Rp $fmt\n\n" +
                        "Koneksi pelanggan akan otomatis aktif jika sebelumnya terisolir.\nPilih mode pembayaran:")
            .setPositiveButton(if (hasPrinter) "🖨️ Bayar & Cetak" else "✅ Bayar Sekarang", null)
            .setNeutralButton("⚡ Bayar Saja (Hemat Kertas)", null)
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnShowListener {
            net.gobes.billing.util.ThemeManager.styleDialog(dialog)
            val posBtn = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val neuBtn = dialog.getButton(AlertDialog.BUTTON_NEUTRAL)
            val negBtn = dialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            fun startPay(autoPrint: Boolean) {
                val idempotencyKey = net.gobes.billing.util.PendingSubmit.keyFor(
                    pendingScope, "$invId:$amount", "apk-seller-pay-$invId-")
                if (idempotencyKey == null) {
                    Toast.makeText(ctx, net.gobes.billing.util.PendingSubmit.BLOCKED_HINT,
                        Toast.LENGTH_LONG).show()
                    return
                }
                dialog.setCancelable(false)
                dialog.setCanceledOnTouchOutside(false)
                posBtn.isEnabled = false; neuBtn.isEnabled = false
                negBtn.isEnabled = false
                executePayInvoice(invId, name, phone, period, amount, pkgName,
                    autoPrint = autoPrint, idempotencyKey = idempotencyKey) { outcome ->
                    net.gobes.billing.util.PendingSubmit.clear(pendingScope, outcome)
                    if (outcome == SubmitOutcome.SUCCESS) {
                        if (dialog.isShowing) dialog.dismiss()
                    } else {
                        // Tidak ada isian yang bisa diubah di dialog
                        // ini; tombol dibuka untuk retry kunci sama
                        // (penolakan pasti maupun hasil tak diketahui).
                        dialog.setCancelable(true)
                        dialog.setCanceledOnTouchOutside(true)
                        posBtn.isEnabled = true; neuBtn.isEnabled = true
                        negBtn.isEnabled = true
                    }
                }
            }
            posBtn.setOnClickListener { startPay(hasPrinter) }
            neuBtn.setOnClickListener { startPay(false) }
        }
        dialog.show()
    }

    private fun executePayInvoice(invId: Int, name: String, phone: String, period: String, amount: Long, pkgName: String, autoPrint: Boolean = false,
        idempotencyKey: String, onResult: (SubmitOutcome) -> Unit = {}) {
        if (paying) { onResult(SubmitOutcome.UNKNOWN); return }
        paying = true
        val ctx = context ?: run { paying = false; onResult(SubmitOutcome.REJECTED); return }
        val progress = android.app.ProgressDialog(ctx).apply {
            setMessage("Memproses pelunasan tagihan...")
            setCancelable(false)
            setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(this) }
            show()
        }

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/agent/pay-invoice"
            val bodyJson = JSONObject().apply {
                put("invoiceId", invId)
                put("idempotency_key", idempotencyKey)
                put("note", "Pembayaran via APK Agen Native")
            }.toString()

            val (httpCode, respStr) = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = httpClient().newCall(req).execute()
                    Pair(resp.code, resp.body?.string())
                } catch (_: Exception) { Pair(null, null) }
            }

            progress.dismiss()
            paying = false
            if (_binding == null) { onResult(SubmitOutcome.UNKNOWN); return@launch }

            if (respStr != null) {
                try {
                    val json = JSONObject(respStr)
                    val httpOk = httpCode != null &&
                        net.gobes.billing.util.JsonRows.httpSuccess(httpCode, json)
                    val alreadyPaid = net.gobes.billing.util.JsonRows.strictBoolean(json, "alreadyPaid")
                    val duplicateFlag = net.gobes.billing.util.JsonRows.strictBoolean(json, "duplicate")
                    val receiptMatches = net.gobes.billing.util.JsonRows.invoiceReceiptMatches(
                        json.optJSONObject("receipt"), invId, name, period, amount)
                    if (httpOk && alreadyPaid == true && receiptMatches) {
                        // Sudah lunas SEBELUMNYA (bukan retry sendiri):
                        // saldo tidak dipotong, struk/WA tidak diulang.
                        val wa0 = net.gobes.billing.util.JsonRows.clean(json, "waStatus")
                            .ifBlank { "status WA belum terbaca" }
                        val iso0 = unisolateLabel(
                            net.gobes.billing.util.JsonRows.clean(json, "unisolateStatus"))
                        AlertDialog.Builder(ctx)
                            .setTitle("ℹ️ Tagihan Sudah Lunas Sebelumnya")
                            .setMessage("Tagihan #INV-$invId sudah lunas sebelumnya; saldo Anda tidak dipotong dan struk/WA tidak dikirim ulang.\n\nWA: $wa0\nLayanan: $iso0")
                            .setPositiveButton("Selesai", null)
                            .create().also { dialog ->
                                dialog.setOnShowListener {
                                    net.gobes.billing.util.ThemeManager.styleDialog(dialog) }
                                dialog.show()
                            }
                        searchCustomerBills(binding.etSearchCustomer.text.toString().trim())
                        onResult(SubmitOutcome.SUCCESS)
                    } else if (httpOk && alreadyPaid != true && receiptMatches &&
                        (!json.has("alreadyPaid") || alreadyPaid != null) &&
                        (!json.has("duplicate") || duplicateFlag != null)) {
                        // Baru lunas ATAU duplicate retry pembayaran
                        // sendiri: struk dari receipt server ditampilkan.
                        val duplicate = duplicateFlag == true
                        val receipt = json.optJSONObject("receipt")
                        fun rc(k: String) = net.gobes.billing.util.JsonRows.clean(receipt, k)
                        val rName = rc("customerName")
                        val rPkg = rc("packageName")
                        val rPeriod = rc("period")
                        val rAmount = net.gobes.billing.util.JsonRows.strictMoney(receipt, "amount")
                        val rPaidAt = rc("paidAt").ifBlank { rc("paymentDate") }
                        val waStatus = rc("waStatus").ifBlank {
                            net.gobes.billing.util.JsonRows.clean(json, "waStatus") }
                        val isoStatus = rc("unisolateStatus").ifBlank {
                            net.gobes.billing.util.JsonRows.clean(json, "unisolateStatus") }
                        Toast.makeText(ctx, if (duplicate)
                            "✅ Pembayaran yang sama terkonfirmasi LUNAS (retry, saldo tidak dipotong lagi)."
                            else "✅ Tagihan #INV-$invId berhasil dibayar LUNAS!",
                            Toast.LENGTH_LONG).show()
                        if (autoPrint && rName.isNotBlank() && rPeriod.isNotBlank() &&
                            rAmount != null) {
                            printInvoiceBluetooth(invId, rName, rPeriod, rAmount,
                                rPkg.ifBlank { "paket belum terbaca" }, rPaidAt)
                        } else if (autoPrint) {
                            Toast.makeText(ctx,
                                "Pembayaran lunas, tetapi rincian struk belum terbaca; struk tidak dicetak agar tidak salah nominal/nama.",
                                Toast.LENGTH_LONG).show()
                        }
                        onResult(SubmitOutcome.SUCCESS)
                        showInvoiceReceiptDialog(invId, rName, phone, rPeriod,
                            rAmount, rPkg, waStatus, isoStatus, duplicate, rPaidAt)
                        searchCustomerBills(binding.etSearchCustomer.text.toString().trim())
                    } else {
                        val outcome = SubmitOutcomeClassifier.classify(httpCode,
                            net.gobes.billing.util.JsonRows.strictBoolean(json, "success"))
                        val msg = net.gobes.billing.util.JsonRows.clean(json, "message")
                            .ifBlank { "Gagal memproses pembayaran" }
                        Toast.makeText(ctx, "⚠️ $msg" +
                            if (outcome == SubmitOutcome.UNKNOWN)
                                " " + SubmitOutcomeClassifier.UNKNOWN_HINT else "",
                            Toast.LENGTH_LONG).show()
                        onResult(outcome)
                    }
                } catch (e: Exception) {
                    Toast.makeText(ctx, SubmitOutcomeClassifier.UNKNOWN_HINT, Toast.LENGTH_LONG).show()
                    onResult(SubmitOutcome.UNKNOWN)
                }
            } else {
                Toast.makeText(ctx, SubmitOutcomeClassifier.UNKNOWN_HINT, Toast.LENGTH_LONG).show()
                onResult(SubmitOutcome.UNKNOWN)
            }
        }
    }

    private fun unisolateLabel(status: String): String = when (status) {
        "dibuka" -> "isolir dibuka, layanan aktif kembali"
        "tidak_perlu" -> "tidak terisolir"
        "masih_ada_tunggakan" -> "isolir belum dibuka, masih ada tunggakan lain"
        "gagal" -> "buka isolir GAGAL, laporkan ke admin"
        "masih_terisolir" -> "masih terisolir, buka dari data pelanggan"
        "menunggu_persetujuan" -> "menunggu persetujuan"
        else -> "status layanan belum terbaca"
    }

    private fun showInvoiceReceiptDialog(invId: Int, name: String, phone: String,
        period: String, amount: Long?, pkgName: String,
        waStatus: String = "", unisolateStatus: String = "",
        duplicate: Boolean = false, paidAt: String = "") {
        val ctx = context ?: return
        val fmt = amount?.let {
            NumberFormat.getNumberInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(it) }

        val scroll = android.widget.ScrollView(ctx).apply {
            isFillViewport = true
        }

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 16, 24, 10)
        }
        scroll.addView(layout)

        // 1. Status Header
        val headerCard = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER
            setBackgroundColor(android.graphics.Color.parseColor("#15803D"))
            setPaddingDp(16, 12, 16, 12)
        }
        val tvStatus = TextView(ctx).apply {
            text = if (duplicate) "✅ STRUK PEMBAYARAN LUNAS (retry yang sama)" else "✅ STRUK PEMBAYARAN LUNAS"
            setTextColor(android.graphics.Color.WHITE)
            textSize = 14.5f
            typeface = android.graphics.Typeface.DEFAULT_BOLD
        }
        headerCard.addView(tvStatus)
        layout.addView(headerCard)

        // 2. High-Contrast Details Card
        val detailsCard = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(android.graphics.Color.parseColor("#1E293B"))
            setPaddingDp(20, 14, 20, 14)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 8, 0, 10)
            }
        }

        fun addRow(label: String, value: String, color: Int = android.graphics.Color.WHITE, isBold: Boolean = false, sizeSp: Float = 13.5f) {
            val row = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                setPaddingDp(0, 4, 0, 4)
            }
            val tvL = TextView(ctx).apply {
                text = label
                setTextColor(android.graphics.Color.parseColor("#94A3B8"))
                textSize = 13f
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1.2f)
            }
            val tvV = TextView(ctx).apply {
                text = value
                setTextColor(color)
                textSize = sizeSp
                if (isBold) typeface = android.graphics.Typeface.DEFAULT_BOLD
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 2f)
                gravity = android.view.Gravity.END
            }
            row.addView(tvL)
            row.addView(tvV)
            detailsCard.addView(row)
        }

        addRow("No. Tagihan", if (invId > 0) "#INV-$invId" else "nomor belum terbaca",
            android.graphics.Color.WHITE, true, 14f)
        addRow("Nama Pelanggan", name.ifBlank { "nama belum terbaca" },
            android.graphics.Color.parseColor("#38BDF8"), true, 15f)
        addRow("Paket Langganan", pkgName.ifBlank { "paket belum terbaca" },
            android.graphics.Color.WHITE)
        addRow("Periode Tagihan", period.ifBlank { "periode belum terbaca" },
            android.graphics.Color.parseColor("#CBD5E1"))
        addRow("Total Bayar", fmt?.let { "Rp $it" } ?: "nominal belum terbaca",
            android.graphics.Color.parseColor("#4ADE80"), true, 17f)
        addRow("Waktu Bayar", paidAt.ifBlank { "waktu bayar belum terbaca" },
            android.graphics.Color.parseColor("#CBD5E1"))
        addRow("Status Layanan", unisolateLabel(unisolateStatus),
            android.graphics.Color.parseColor("#4ADE80"), true)

        layout.addView(detailsCard)

        layout.addView(TextView(ctx).apply {
            text = "💬 WA pelanggan: " + waStatus.ifBlank {
                "status belum terbaca dari server; jangan kirim ulang dulu" }
            setTextColor(android.graphics.Color.parseColor("#94A3B8"))
            textSize = 12f; setPaddingDp(0, 8, 0, 0)
        })

        AlertDialog.Builder(ctx)
            .setTitle("🧾 Struk Pembayaran Tagihan")
            .setView(scroll)
            .setPositiveButton("🖨️ Cetak Struk Bluetooth") { _, _ ->
                if (invId > 0 && name.isNotBlank() && period.isNotBlank() && amount != null)
                    printInvoiceBluetooth(invId, name, period, amount, pkgName, paidAt)
                else Toast.makeText(ctx,
                    "Rincian struk belum terbaca; cetak dibatalkan agar tidak salah nominal/nama.",
                    Toast.LENGTH_LONG).show()
            }
            .setNegativeButton("Selesai", null)
            .create().also { dialog ->
                dialog.setOnShowListener {
                    net.gobes.billing.util.ThemeManager.styleDialog(dialog) }
                dialog.show()
            }
    }

    private fun printInvoiceBluetooth(invId: Int, name: String, period: String, amount: Long, pkgName: String, paidAt: String = "") {
        val session = CustomerApplication.sessionManager
        val mac = session.getPrinterMac()
        if (mac.isEmpty()) {
            Toast.makeText(context, "Printer bluetooth belum dipilih.", Toast.LENGTH_SHORT).show()
            return
        }

        val fmt = NumberFormat.getNumberInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(amount)
        val w = BluetoothPrinterHelper.columns(session.isPrinter80mm())
        val sep = "=".repeat(w); val dash = "-".repeat(w)
        val lines = mutableListOf<String>()
        lines.add(sep)
        lines.add(BluetoothPrinterHelper.centerText(session.getIspName(), w))
        lines.add(BluetoothPrinterHelper.centerText("STRUK PEMBAYARAN INTERNET", w))
        lines.add(sep)
        lines.addAll(BluetoothPrinterHelper.wrapText("No. Tagihan : #INV-$invId", w))
        lines.addAll(BluetoothPrinterHelper.wrapText("Pelanggan   : $name", w))
        lines.addAll(BluetoothPrinterHelper.wrapText("Paket       : $pkgName", w))
        lines.addAll(BluetoothPrinterHelper.wrapText("Periode     : $period", w))
        lines.add(dash)
        lines.addAll(BluetoothPrinterHelper.wrapText("Total Bayar : Rp $fmt", w))
        lines.add("Status      : LUNAS")
        lines.add("Lokasi Bayar: Agen Resmi")
        lines.addAll(BluetoothPrinterHelper.wrapText(
            "Waktu Bayar : " + paidAt.ifBlank { "waktu bayar belum terbaca" }, w))
        lines.addAll(BluetoothPrinterHelper.wrapText(
            "Tgl Cetak   : " + java.text.SimpleDateFormat("dd/MM/yyyy HH:mm", Locale.getDefault()).format(java.util.Date()), w))
        lines.add(sep)
        lines.add(BluetoothPrinterHelper.centerText("Terima kasih atas pembayaran Anda!", w))
        lines.add(sep)

        val appCtx = context?.applicationContext ?: return
        Toast.makeText(appCtx, "Mengirim struk ke printer…", Toast.LENGTH_SHORT).show()
        BluetoothPrinterHelper.printRawLines(appCtx, mac, lines) { ok, msg ->
            Toast.makeText(appCtx, if (ok) "✅ $msg" else "⚠️ $msg", Toast.LENGTH_LONG).show()
        }
    }

    private fun openWhatsAppInvoiceReceipt(phone: String, invId: Int, name: String, period: String, amount: Long, pkgName: String) {
        try {
            var p = phone.replace(Regex("[^0-9]"), "")
            if (p.startsWith("08")) p = "62" + p.substring(1)
            if (!p.startsWith("62")) p = "62" + p

            val fmt = NumberFormat.getNumberInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(amount)
            val msg = "✅ *BUKTI PEMBAYARAN TAGIHAN INTERNET*\n\n" +
                      "📄 *No. Tagihan:* #INV-$invId\n" +
                      "👤 *Pelanggan:* $name\n" +
                      "📦 *Paket:* $pkgName\n" +
                      "📅 *Periode:* $period\n" +
                      "💰 *Total Dibayar:* Rp $fmt\n" +
                      "📡 *Status:* LUNAS (Koneksi Aktif)\n\n" +
                      "Terima kasih telah membayar tepat waktu di Agen Resmi ${CustomerApplication.sessionManager.getIspName()}."

            val intent = Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/$p?text=${Uri.encode(net.gobes.billing.util.SapaanPelanggan.ensure(name, msg, "payment_success"))}"))
            startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(context, "Tidak dapat membuka aplikasi WhatsApp", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}
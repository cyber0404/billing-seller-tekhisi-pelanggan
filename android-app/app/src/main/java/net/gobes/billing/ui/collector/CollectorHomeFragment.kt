package net.gobes.billing.ui.collector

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
import net.gobes.billing.databinding.FragmentCollectorHomeBinding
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
import net.gobes.billing.util.dpPx
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class CollectorHomeFragment : Fragment() {
    private var _binding: FragmentCollectorHomeBinding? = null
    private val binding get() = _binding!!

    private var allCustomers = mutableListOf<JSONObject>()
    private var activeFilter = "all" // all, unpaid, today, isolir
    private var loadSeq = 0
    private var paying = false
    private var collectorSkipped = 0
    private var collectorNote: String? = null
    // Kunci bayar persisten per tagihan: timeout/proses mati tidak
    // membuat kunci baru; hanya sukses/penolakan pasti melepas.
    // Slot per tagihan: kiriman belum pasti untuk tagihan A tidak
    // mengunci penerimaan tagihan B selamanya. Slot lama tunggal
    // hanya dipakai bila tagihan+pelanggannya cocok persis.
    private fun payKeyFor(invId: Int, custId: Int): String {
        val sm = CustomerApplication.sessionManager
        for (slot in listOf("collector-pay-$invId", "collector-pay")) {
            val saved = sm.getPendingSubmit(slot)
            if (saved.isBlank()) continue
            try {
                val o = JSONObject(saved)
                val key = net.gobes.billing.util.JsonRows.clean(o, "key")
                if (net.gobes.billing.util.JsonRows.strictId(o, "invoiceId") == invId &&
                    net.gobes.billing.util.JsonRows.strictId(o, "customerId") == custId &&
                    key.isNotBlank()) return key
                if (slot == "collector-pay-$invId") return ""
            } catch (_: Exception) {
                if (slot == "collector-pay-$invId") return ""
            }
        }
        val key = "apk-collector-pay-$invId-" + java.util.UUID.randomUUID().toString()
        sm.savePendingSubmit("collector-pay-$invId", JSONObject()
            .put("invoiceId", invId).put("customerId", custId)
            .put("key", key).toString())
        return key
    }
    private fun clearPayKey(invId: Int) {
        val sm = CustomerApplication.sessionManager
        sm.clearPendingSubmit("collector-pay-$invId")
        // Slot lama dibersihkan hanya bila memang tagihan ini.
        try {
            val o = JSONObject(sm.getPendingSubmit("collector-pay"))
            if (net.gobes.billing.util.JsonRows.strictId(o, "invoiceId") == invId)
                sm.clearPendingSubmit("collector-pay")
        } catch (_: Exception) {}
    }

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
        _binding = FragmentCollectorHomeBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        binding.swipeRefresh.setOnRefreshListener {
            loadData(binding.etSearch.text.toString().trim())
        }

        binding.btnSearch.setOnClickListener {
            loadData(binding.etSearch.text.toString().trim())
        }

        setupChips()
        loadData()
    }

    private fun setupChips() {
        fun pick(filter: String) {
            if (activeFilter == filter) return
            activeFilter = filter
            updateChipStyles()
            loadData(binding.etSearch.text.toString().trim())
        }
        binding.chipAll.setOnClickListener { pick("all") }
        binding.chipUnpaid.setOnClickListener { pick("unpaid") }
        binding.chipToday.setOnClickListener { pick("today") }
        binding.chipIsolir.setOnClickListener { pick("isolir") }
        updateChipStyles()
    }

    private fun updateChipStyles() {
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipAll, activeFilter == "all")
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipUnpaid, activeFilter == "unpaid")
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipToday, activeFilter == "today")
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipIsolir, activeFilter == "isolir")
    }

    private fun loadData(search: String = "") {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++loadSeq
        binding.swipeRefresh.isRefreshing = true
        binding.pbLoading.visibility = View.VISIBLE
        binding.tvEmpty.visibility = View.GONE

        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/collector/dashboard?search=${Uri.encode(search)}&filter=${Uri.encode(activeFilter)}"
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
                    val data = if (net.gobes.billing.util.JsonRows.successTrue(json))
                        json.optJSONObject("data") else null
                    if (data != null) {
                        val summary = data.optJSONObject("summary")
                        if (summary == null) {
                            binding.tvStatUnpaid.text = "belum terbaca"
                            binding.tvStatToday.text = "belum terbaca"
                        }
                        if (summary != null) {
                            val unpaidCnt = net.gobes.billing.util.JsonRows.strictCount(summary, "unpaidCount")
                            val todayCnt = net.gobes.billing.util.JsonRows.strictCount(summary, "todayCount")
                            val noInvoiceCnt = listOf(
                                "noInvoiceCount", "no_invoice_count",
                                "unpaidNoInvoiceCount", "belumAdaTagihanCount",
                                "withoutInvoiceCount")
                                .firstNotNullOfOrNull { k ->
                                    net.gobes.billing.util.JsonRows
                                        .strictCount(summary, k)
                                        ?: net.gobes.billing.util.JsonRows
                                            .strictCount(data, k) }
                            // Server memisahkan: unpaidCount = tagihan
                            // belum bayar saja, noInvoiceCount =
                            // pelanggan belum ada tagihan. Label
                            // terpisah, bukan "termasuk".
                            binding.tvStatUnpaid.text = when {
                                unpaidCnt == null -> "belum terbaca"
                                noInvoiceCnt != null ->
                                    "$unpaidCnt belum bayar • $noInvoiceCnt belum ada tagihan"
                                else -> "$unpaidCnt belum bayar • belum ada tagihan: belum terbaca"
                            }
                            binding.tvStatToday.text =
                                todayCnt?.let { "$it Hari Ini" } ?: "belum terbaca"
                            collectorNote = if (noInvoiceCnt == null)
                                "Jumlah pelanggan yang belum ada tagihan belum terbaca dari server; angka belum bayar di atas hanya tagihan yang sudah dibuat."
                                else null
                        } else collectorNote = null

                        val arr = data.optJSONArray("customers")
                            ?: throw Exception("daftar tagihan belum terbaca")
                        val (rows, skipped) = net.gobes.billing.util.JsonRows.objects(arr)
                        allCustomers.clear(); allCustomers.addAll(rows)
                        collectorSkipped = skipped
                        val pageNote = net.gobes.billing.util.JsonRows.pageLabel(
                            rows.size,
                            net.gobes.billing.util.JsonRows.pageMeta(json, data),
                            knownLimit = 150)
                        collectorNote = listOfNotNull(collectorNote, pageNote)
                            .joinToString("\n").ifBlank { null }
                        renderList()
                        return@launch
                    }
                } catch (_: Exception) {}
            }

            binding.tvStatUnpaid.text = "—"
            binding.tvStatToday.text = "—"
            binding.tvEmpty.text = "Gagal memuat daftar tagihan. Periksa koneksi lalu tarik untuk muat ulang."
            binding.tvEmpty.visibility = View.VISIBLE
        }
    }

    private fun renderList() {
        val container = binding.layoutCollectorContainer
        container.removeAllViews()
        container.addView(binding.pbLoading)
        container.addView(binding.tvEmpty)

        if (allCustomers.isEmpty()) {
            binding.tvEmpty.text = when {
                collectorSkipped > 0 ->
                    "$collectorSkipped baris pelanggan belum terbaca dari server; ini bukan berarti tidak ada tagihan."
                collectorNote != null -> "Tidak ada daftar tagihan. $collectorNote"
                else -> "Tidak ada daftar tagihan"
            }
            binding.tvEmpty.visibility = View.VISIBLE
            return
        }
        binding.tvEmpty.visibility = View.GONE
        if (collectorSkipped > 0 || collectorNote != null)
            container.addView(TextView(context).apply {
                text = listOfNotNull(
                    if (collectorSkipped > 0)
                        "⚠️ $collectorSkipped baris pelanggan belum terbaca dan tidak ditampilkan." else null,
                    collectorNote).joinToString("\n")
                setTextColor(ContextCompat.getColor(context, R.color.warning))
                textSize = 12f; setPaddingDp(4, 0, 4, 12)
            })

        val ctx = context ?: return
        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }

        for (c in allCustomers) {
            val cId = net.gobes.billing.util.JsonRows.strictId(c, "id") ?: 0
            fun clean(key: String): String =
                net.gobes.billing.util.JsonRows.clean(c, key)
            val name = clean("name").ifBlank { "Nama belum terbaca" }
            val phone = clean("phone").ifBlank { "nomor belum terbaca" }
            val address = clean("address").ifBlank { "alamat belum terbaca" }
            val status = clean("status").lowercase()
            val pkgName = clean("package_name").ifBlank { "paket belum terbaca" }
            val invId = net.gobes.billing.util.JsonRows.strictId(c, "invoice_id") ?: 0
            val invStatusClass = net.gobes.billing.util.JsonRows.invoiceStatus(c, "invoice_status")
            val invAmount = net.gobes.billing.util.JsonRows.strictMoney(c, "invoice_amount")
                ?.toDouble()
            val pm = net.gobes.billing.util.JsonRows.strictLong(c, "period_month")
            val py = net.gobes.billing.util.JsonRows.strictLong(c, "period_year")
            val monthNames = listOf("", "Januari", "Februari", "Maret", "April",
                "Mei", "Juni", "Juli", "Agustus", "September", "Oktober",
                "November", "Desember")
            val period = if (pm != null && py != null && pm in 1..12 && py in 2000..2100)
                monthNames[pm.toInt()] + " " + py else "periode belum terbaca"

            val isPaid = invStatusClass == "paid"
            val isUnpaid = invStatusClass == "unpaid"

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

            val tvName = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = name
                setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
                textSize = 15f
                setTypeface(null, android.graphics.Typeface.BOLD)
            }

            val tvBadge = TextView(ctx).apply {
                setPaddingDp(16, 4, 16, 4)
                textSize = 11f
                setTypeface(null, android.graphics.Typeface.BOLD)

                // Tagihan dari invoice_status; isolir/tangguh label
                // terpisah yang digabung, tidak menutupi belum bayar.
                val billLabel = when {
                    isPaid -> "LUNAS"
                    isUnpaid -> "BELUM BAYAR"
                    invId <= 0 -> "BELUM ADA TAGIHAN TERBACA"
                    else -> "STATUS TAGIHAN BELUM TERBACA"
                }
                val svcLabel = when (status) {
                    "suspended", "isolated" -> "ISOLIR"
                    "ditangguhkan", "deferred" -> "TANGGUH"
                    else -> ""
                }
                text = " " + listOf(billLabel, svcLabel)
                    .filter { it.isNotBlank() }.joinToString(" • ") + " "
                setTextColor(ContextCompat.getColor(ctx, when {
                    svcLabel == "ISOLIR" -> R.color.danger
                    isUnpaid || svcLabel.isNotBlank() -> R.color.warning
                    isPaid -> R.color.success
                    else -> R.color.text_muted
                }))
            }

            topRow.addView(tvName)
            topRow.addView(tvBadge)
            cardContent.addView(topRow)

            // Details
            val tvDetails = TextView(ctx).apply {
                text = "📍 $address\n📱 $phone | 📦 Paket: $pkgName\n💰 Tagihan: " +
                    if (invId <= 0 && invStatusClass == "unknown")
                        "belum ada tagihan terbaca untuk pelanggan ini"
                    else (invAmount?.let { fmt.format(it) } ?: "belum terbaca") +
                        " ($period)"
                setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
                textSize = 11.5f
                setPaddingDp(0, 8, 0, 12)
            }
            cardContent.addView(tvDetails)

            // Buttons Row
            val btnRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
            }

            if (isUnpaid) {
                val btnPay = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1.2f).apply { marginEnd = dpPx(6) }
                    text = "\uD83D\uDCB5 Terima Bayar"
                    textSize = 11f
                    setTextColor(ContextCompat.getColor(ctx, R.color.success))
                    setOnClickListener {
                        if (invAmount == null || invId <= 0 || cId <= 0 ||
                            name == "Nama belum terbaca" ||
                            period == "periode belum terbaca") {
                            Toast.makeText(ctx, "Tagihan/nama/periode belum terbaca, muat ulang dulu", Toast.LENGTH_SHORT).show()
                        } else confirmCollectPayment(invId, cId, name, invAmount, period, phone)
                    }
                }
                btnRow.addView(btnPay)
            }

            if (phone.any { it.isDigit() }) {
                val btnWa = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dpPx(6) }
                    text = "\uD83D\uDCAC WhatsApp"
                    textSize = 11f
                    setTextColor(ContextCompat.getColor(ctx, R.color.accent))
                    setOnClickListener {
                        if (invAmount == null) {
                            Toast.makeText(ctx, "Nominal tagihan belum terbaca", Toast.LENGTH_SHORT).show()
                        } else openWhatsApp(phone, name, invAmount, period)
                    }
                }
                btnRow.addView(btnWa)
            }

            // Struk LUNAS hanya untuk tagihan yang sudah lunas;
            // belum bayar tidak boleh mencetak bukti lunas.
            if (isPaid) {
                val btnPrint = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 0.9f)
                    text = "\uD83D\uDDA8 Struk"
                    textSize = 11f
                    setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
                    setOnClickListener {
                        if (invAmount == null || invId <= 0 ||
                            name.isBlank() || period.isBlank()) {
                            Toast.makeText(ctx, "Rincian struk belum terbaca; cetak dibatalkan.", Toast.LENGTH_SHORT).show()
                        } else printReceipt(invId, name, invAmount, period)
                    }
                }
                btnRow.addView(btnPrint)
            }

            cardContent.addView(btnRow)
            card.addView(cardContent)
            container.addView(card)
        }
    }

    private fun confirmCollectPayment(invId: Int, customerId: Int, customerName: String, amount: Double, period: String, phone: String) {
        val ctx = context ?: return
        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(amount)
        val session = CustomerApplication.sessionManager
        val hasPrinter = session.getPrinterMac().isNotEmpty()

        AlertDialog.Builder(ctx)
            .setTitle("💰 Terima Pembayaran Lapangan")
            .setMessage("Terima pembayaran tagihan lapangan berikut?\n\n• Pelanggan: $customerName\n• Periode: $period\n• Total: $fmt\n\nPilih mode pembayaran:")
            .setPositiveButton("🖨️ Terima & Cetak") { _, _ ->
                processCollectPayment(invId, customerId, customerName, amount, period, shouldPrint = true)
            }
            .setNeutralButton("⚡ Terima Saja (Hemat Kertas)") { _, _ ->
                processCollectPayment(invId, customerId, customerName, amount, period, shouldPrint = false)
            }
            .setNegativeButton("Batal", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private fun processCollectPayment(invId: Int, customerId: Int, customerName: String, amount: Double, period: String, shouldPrint: Boolean) {
        if (paying) return
        paying = true
        val ctx = context ?: run { paying = false; return }
        val session = CustomerApplication.sessionManager
        val mac = session.getPrinterMac()
        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(amount)

        lifecycleScope.launch {
            Toast.makeText(ctx, "Memproses pembayaran lapangan...", Toast.LENGTH_SHORT).show()
            val url = "${getBaseUrl()}/api/customer/app/collector/pay-bill"

            val payKey = payKeyFor(invId, customerId)
        if (payKey.isBlank()) {
            paying = false
            Toast.makeText(ctx,
                "Pembayaran tagihan lain masih belum pasti. Selesaikan/periksa riwayat setoran dulu sebelum menerima tagihan ini.",
                Toast.LENGTH_LONG).show()
            return@launch
        }
        val bodyJson = JSONObject().apply {
                put("invoiceId", invId)
                put("customerId", customerId)
                put("idempotency_key", payKey)
                put("note", "Pembayaran Diterima Kolektor Lapangan")
            }.toString()

            val resultJson = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    httpClient().newCall(req).execute().use { resp ->
                        val parsed = resp.body?.string()?.let {
                            try { JSONObject(it) } catch (_: Exception) { null } }
                        parsed?.put("_httpCode", resp.code)
                    }
                } catch (_: Exception) { null }
            }
            paying = false
            if (_binding == null) return@launch
            val httpCode = if (resultJson?.has("_httpCode") == true)
                net.gobes.billing.util.JsonRows.strictLong(resultJson, "_httpCode")?.toInt() else null
            val success = httpCode != null &&
                net.gobes.billing.util.JsonRows.httpSuccess(httpCode, resultJson)
            val alreadyPaidFlag = net.gobes.billing.util.JsonRows.strictBoolean(resultJson, "alreadyPaid")
            val pendingFlag = net.gobes.billing.util.JsonRows.strictBoolean(resultJson, "pendingApproval")
            val expectedAmount = amount.takeIf { it > 0 && it == Math.floor(it) }?.toLong()
            val receiptMatches = net.gobes.billing.util.JsonRows.invoiceReceiptMatches(
                resultJson?.optJSONObject("receipt"), invId, customerName, period, expectedAmount)
            val flagsHonest = resultJson != null &&
                (!resultJson.has("alreadyPaid") || alreadyPaidFlag != null) &&
                (!resultJson.has("pendingApproval") || pendingFlag != null)
            val outcome = if (success && (!flagsHonest ||
                    (pendingFlag != true && !receiptMatches)))
                net.gobes.billing.util.SubmitOutcome.UNKNOWN
            else net.gobes.billing.util.SubmitOutcomeClassifier.classify(
                httpCode,
                if (resultJson?.has("success") == true)
                    net.gobes.billing.util.JsonRows.strictBoolean(resultJson, "success") else null)
            if (outcome != net.gobes.billing.util.SubmitOutcome.UNKNOWN) clearPayKey(invId)
            val pendingApproval = pendingFlag == true

            val receipt = resultJson?.optJSONObject("receipt")
            fun rc(k: String) = net.gobes.billing.util.JsonRows.clean(receipt, k)
            val waStatus = rc("waStatus").ifBlank {
                net.gobes.billing.util.JsonRows.clean(resultJson, "waStatus") }
                .ifBlank { "status WA belum terbaca" }
            val isoLabel = when (rc("unisolateStatus").ifBlank {
                net.gobes.billing.util.JsonRows.clean(resultJson, "unisolateStatus") }) {
                "dibuka" -> "isolir dibuka, layanan aktif kembali"
                "tidak_perlu" -> "tidak terisolir"
                "masih_ada_tunggakan" -> "isolir belum dibuka, masih ada tunggakan lain"
                "gagal" -> "buka isolir GAGAL, laporkan ke admin"
                "masih_terisolir" -> "masih terisolir, laporkan ke admin"
                "menunggu_persetujuan" -> "menunggu persetujuan kasir/admin"
                else -> "status layanan belum terbaca"
            }
            val rName = rc("customerName")
            val rPkg = rc("packageName")
            val rPeriod = rc("period")
            val rAmount = rc("amountFormatted")
            val rPaidAt = rc("paidAt").ifBlank { rc("paymentDate") }
            val rCollector = rc("collectorName")
            val printReady = receiptMatches && rAmount.isNotBlank() &&
                !rAmount.contains("belum terbaca", true)
            suspend fun doPrint(): String {
                if (!printReady) return "Struk tidak dicetak: rincian struk belum terbaca."
                if (mac.isEmpty())
                    return "Struk belum dicetak: printer Bluetooth belum dipilih di Pengaturan."
                val res = BluetoothPrinterHelper.printInvoiceReceipt(
                    deviceAddress = mac,
                    is80mm = session.isPrinter80mm(),
                    companyName = session.getIspName(),
                    companyAddress = "Kolektor Resmi Lapangan",
                    companyPhone = session.getAdminPhone(),
                    invoiceNumber = "#INV-$invId",
                    customerName = rName,
                    packageName = rPkg.ifBlank { "paket belum terbaca" },
                    period = rPeriod,
                    amountFormatted = rAmount,
                    collectorName = rCollector.ifBlank { "penerima belum terbaca" },
                    paymentDate = if (rPaidAt.isBlank()) "waktu bayar belum terbaca"
                        else net.gobes.billing.util.formatTanggalId(rPaidAt)
                )
                return if (res.isSuccess) "Struk berhasil dicetak ke printer Bluetooth."
                    else "Pembayaran tetap lunas, tetapi struk GAGAL dicetak: " +
                        "printer tidak menjawab" +
                        ". Gunakan tombol Cetak Lagi."
            }

            if (success && alreadyPaidFlag == true && receiptMatches) {
                AlertDialog.Builder(ctx)
                    .setTitle("ℹ️ Tagihan Sudah Lunas Sebelumnya")
                    .setMessage("Tagihan ini sudah lunas sebelumnya; tidak dicatat ulang, " +
                        "struk tidak dicetak ulang, dan WA tidak dikirim ulang.\n\n" +
                        "WA: $waStatus\nLayanan: $isoLabel")
                    .setPositiveButton("Selesai", null)
                    .show()
                    .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                loadData(binding.etSearch.text.toString().trim())
            } else if (success && pendingApproval && flagsHonest) {
                AlertDialog.Builder(ctx)
                    .setTitle("⏳ Menunggu Persetujuan")
                    .setMessage((net.gobes.billing.util.JsonRows.clean(resultJson, "message").ifBlank { "Setoran tercatat dan menunggu verifikasi kasir/admin. Tagihan belum dinyatakan lunas." }) +
                        "\n\nStruk lunas belum dicetak.\nWA: $waStatus\nLayanan: $isoLabel")
                    .setPositiveButton("Selesai", null)
                    .show()
                    .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                loadData(binding.etSearch.text.toString().trim())
            } else if (success && receiptMatches && flagsHonest) {
                val printNote = if (shouldPrint) doPrint()
                    else "Kertas thermal dihemat (tidak dicetak otomatis)."
                AlertDialog.Builder(ctx)
                    .setTitle("✅ Pembayaran Berhasil")
                    .setMessage("Pembayaran tagihan ${rName.ifBlank { "nama belum terbaca" }} " +
                        "(${rPeriod.ifBlank { "periode belum terbaca" }}) sebesar " +
                        "${rAmount.ifBlank { "nominal belum terbaca" }} LUNAS!\n\n" +
                        "$printNote\nWA: $waStatus\nLayanan: $isoLabel")
                    .setPositiveButton("Selesai", null)
                    .setNeutralButton("🖨️ Cetak Lagi") { _, _ ->
                        lifecycleScope.launch {
                            Toast.makeText(ctx, doPrint(), Toast.LENGTH_LONG).show()
                        }
                    }
                    .show()
                    .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                loadData(binding.etSearch.text.toString().trim())
            } else {
                Toast.makeText(ctx, (net.gobes.billing.util.JsonRows.clean(resultJson, "message")
                    .takeIf { it.isNotBlank() }
                    ?: "Gagal memproses pembayaran kolektor") +
                    if (outcome == net.gobes.billing.util.SubmitOutcome.UNKNOWN)
                        " Hasil belum pasti; tekan Terima Bayar lagi untuk tagihan yang sama (kunci sama, tidak dobel)."
                    else "",
                    Toast.LENGTH_LONG).show()
            }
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

        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(amount)
        lifecycleScope.launch {
            Toast.makeText(ctx, "Mencetak struk Bluetooth...", Toast.LENGTH_SHORT).show()
            val res = BluetoothPrinterHelper.printInvoiceReceipt(
                deviceAddress = mac,
                is80mm = session.isPrinter80mm(),
                companyName = session.getIspName(),
                companyAddress = "Kolektor Resmi Lapangan",
                companyPhone = session.getAdminPhone(),
                invoiceNumber = "#INV-$invId",
                customerName = customerName,
                packageName = "paket belum terbaca",
                period = period,
                amountFormatted = fmt,
                collectorName = "penerima belum terbaca",
                paymentDate = "waktu bayar belum terbaca"
            )
            if (res.isSuccess) {
                Toast.makeText(ctx, "Struk berhasil dicetak!", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(ctx, "Gagal mencetak. Periksa printer Bluetooth lalu coba lagi.", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun openWhatsApp(phone: String, customerName: String, amount: Double, period: String) {
        try {
            var p = phone.replace(Regex("[^0-9]"), "")
            if (p.startsWith("08")) p = "62" + p.substring(1)
            val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(amount)
            val msg = net.gobes.billing.util.SapaanPelanggan.ensure(customerName, "Kami dari bagian penagihan internet ingin mengkonfirmasi tagihan periode $period sebesar $fmt. Mohon kesediaannya untuk pelunasan. Terima kasih.", "billing")
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/$p?text=${Uri.encode(msg)}"))
            startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(context, "Tidak dapat membuka WhatsApp", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

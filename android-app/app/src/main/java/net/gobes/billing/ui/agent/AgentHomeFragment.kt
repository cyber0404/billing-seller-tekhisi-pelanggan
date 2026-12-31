package net.gobes.billing.ui.agent

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.databinding.FragmentAgentHomeBinding
import net.gobes.billing.util.BluetoothPrinterHelper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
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
import net.gobes.billing.util.dpPx
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AgentHomeFragment : Fragment() {
    private var _binding: FragmentAgentHomeBinding? = null
    private val binding get() = _binding!!

    private var agentBalance: Long = 0
    private var topupPollJob: Job? = null
    private var topupSheetDialog: AlertDialog? = null
    private var topupCreating = false
    private var balanceLoaded = false
    private var agentName: String = "Agen Resmi"
    private var availablePrices = mutableListOf<JSONObject>()
    private var pricesSkipped = 0
    private var fetchSeq = 0
    private val sellVoucherScope = "seller-voucher"
    private var resolvingSellVoucher = false

    private enum class SellResolve { DONE_SHOWN, CLEARED, STILL_PENDING, CHECK_FAILED }

    /** Nomor pembeli satu bentuk: 08/+62/spasi/strip sama. */
    private fun normalizeBuyerPhone(raw: String): String {
        val d = raw.filter { it.isDigit() }
        return when {
            d.startsWith("62") -> d
            d.startsWith("0") -> "62" + d.drop(1)
            d.startsWith("8") -> "62" + d
            else -> d
        }
    }

    /** Nomor WA Indonesia masuk akal: 628 + 7..12 digit. */
    private fun isValidBuyerPhone(normalized: String): Boolean =
        Regex("^628[1-9][0-9]{7,11}$").matches(normalized)

    private fun httpClient() = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private fun getBaseUrl(): String {
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (base.endsWith("/")) base.dropLast(1) else base
    }

    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    /** Teks server bersih: "null"/"undefined"/"-" tidak tampil mentah. */
    private fun cleanStr(obj: JSONObject?, key: String): String =
        net.gobes.billing.util.JsonRows.clean(obj, key)

    /** Angka ketat: hilang/null/bukan angka = null, bukan Rp0 tebakan. */
    private fun longOrNull(obj: JSONObject?, key: String): Long? =
        net.gobes.billing.util.JsonRows.strictLong(obj, key)

    override fun onCreateView(
        inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?
    ): View {
        _binding = FragmentAgentHomeBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        binding.swipeRefresh.setOnRefreshListener {
            fetchAgentDashboard()
        }

        binding.btnTopupSaldo.setOnClickListener {
            showTopupDialog()
        }

        binding.btnTestPrint.setOnClickListener {
            testPrintBluetooth()
        }


        binding.btnSearchVoucherCode.setOnClickListener {
            showSearchVoucherCodeDialog()
        }

        binding.btnGotoBilling.setOnClickListener {
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, AgentBillingFragment())
                .addToBackStack(null)
                .commit()
        }

        updatePrinterBadge()
        fetchAgentDashboard()
        // Penjualan sebelumnya yang jawabannya hilang dicek ke
        // server otomatis: sudah terjual -> struk tampil, belum
        // sampai -> kunci dilepas. Seller tidak memeriksa manual.
        view.post { if (isAdded) resolvePendingSellVoucherOnOpen() }
        if (arguments?.getBoolean("open_topup", false) == true) {
            arguments?.remove("open_topup")
            view.post { if (isAdded) showTopupDialog() }
        }
    }

    private fun updatePrinterBadge() {
        val session = CustomerApplication.sessionManager
        if (session.getPrinterMac().isNotEmpty()) {
            binding.tvPrinterBadge.text = "${session.getPrinterName()} (${if (session.isPrinter80mm()) "80mm" else "58mm"})"
            binding.tvPrinterBadge.setTextColor(ContextCompat.getColor(requireContext(), R.color.success))
        } else {
            binding.tvPrinterBadge.text = "Belum Terkoneksi"
            binding.tvPrinterBadge.setTextColor(ContextCompat.getColor(requireContext(), R.color.text_muted))
        }
    }

    /**
     * Cari Kode Voucher (Imam 2026-12-28): ketik kode, server
     * sinkron otomatis satu kode ke MikroTik, tampil sudah
     * dipakai/belum + jam tercatat terpakai + batch + profil.
     * Voucher fisik dan APK saling sinkron.
     */
    private fun showSearchVoucherCodeDialog() {
        val ctx = context ?: return
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 16, 24, 8)
        }
        val etCode = EditText(ctx).apply {
            hint = "Ketik kode voucher, contoh: 7dbyux"
            setSingleLine(true)
            textSize = 15f
            setPaddingDp(16, 14, 16, 14)
        }
        val tvResult = TextView(ctx).apply {
            text = "Kode dicari ke Billing lalu disinkronkan satu kode ke MikroTik."
            textSize = 13f
            setPaddingDp(0, 14, 0, 0)
        }
        layout.addView(etCode)
        val scroll = android.widget.ScrollView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                (420 * resources.displayMetrics.density).toInt())
            addView(tvResult)
        }
        layout.addView(scroll)
        val dialog = AlertDialog.Builder(ctx)
            .setTitle("🔎 Cari Kode Voucher")
            .setView(layout)
            .setPositiveButton("Cari", null)
            .setNegativeButton("Tutup", null)
            .create()
        dialog.setOnShowListener {
            net.gobes.billing.util.ThemeManager.styleDialog(dialog)
            dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.setOnClickListener {
                val code = etCode.text.toString().trim()
                if (code.isEmpty()) {
                    tvResult.text = "Ketik kode voucher dulu."
                    return@setOnClickListener
                }
                tvResult.text = "Mencari \"$code\" dan sinkron ke MikroTik…"
                viewLifecycleOwner.lifecycleScope.launch {
                    val result = withContext(Dispatchers.IO) {
                        try {
                            val body = JSONObject().put("code", code).toString()
                                .toRequestBody("application/json; charset=utf-8".toMediaType())
                            val req = Request.Builder()
                                .url("${getBaseUrl()}/api/customer/agent/voucher-code/search")
                                .addHeader("Authorization", "Bearer ${getToken()}")
                                .post(body).build()
                            val resp = httpClient().newCall(req).execute()
                            Pair(resp.code, resp.body?.string())
                        } catch (e: Exception) { Pair(0, null) }
                    }
                    if (!dialog.isShowing) return@launch
                    val json = try {
                        if (result.second.isNullOrBlank()) null
                        else JSONObject(result.second!!)
                    } catch (_: Exception) { null }
                    val data = json?.optJSONObject("data")
                    if (json == null ||
                        !net.gobes.billing.util.JsonRows.successTrue(json) ||
                        data == null) {
                        tvResult.text = cleanStr(json, "message")
                            .ifBlank { "Pencarian belum terbaca dari server. Coba lagi." }
                        return@launch
                    }
                    if (!data.optBoolean("found", false)) {
                        tvResult.text = cleanStr(data, "message")
                            .ifBlank { "Kode voucher tidak ditemukan." }
                        return@launch
                    }
                    val used = data.optBoolean("used", false)
                    val online = data.optBoolean("online", false)
                    val disabled = data.optBoolean("disabled", false)
                    val statusKnown = !data.has("status_known") ||
                        data.optBoolean("status_known", true)
                    val mikrotikRead = !data.has("mikrotik_read") ||
                        data.optBoolean("mikrotik_read", true)
                    val sb = StringBuilder()
                    // Judul jujur: belum terbaca/nonaktif bukan
                    // BELUM TERPAKAI.
                    sb.append(when {
                        online -> "🟢 ONLINE (sedang dipakai)"
                        used -> "✅ SUDAH TERPAKAI"
                        disabled -> "⚠️ NONAKTIF DI MIKROTIK"
                        !statusKnown || !mikrotikRead ->
                            "❔ STATUS BELUM TERBACA (MikroTik belum terbaca)"
                        else -> "🟢 BELUM TERPAKAI"
                    })
                    fun line(label: String, key: String) {
                        cleanStr(data, key).takeIf { it.isNotBlank() }
                            ?.let { sb.append("\n").append(label).append(": ").append(it) }
                    }
                    sb.append("\nKode: ").append(cleanStr(data, "code").ifBlank { code })
                    line("Status", "usage_label")
                    if (cleanStr(data, "usage_label").isBlank()) line("Status", "status_label")
                    line("Paket", "profile_name")
                    line("Batas durasi", "batas_durasi")
                    line("Sudah terpakai", "sudah_terpakai")
                    line("Sisa waktu", "sisa_waktu")
                    line("Mulai login", "mulai_login_display")
                    line("Berakhir", "berakhir_display")
                    line("Tercatat terpakai", "used_at_display")
                    val batchId = data.optInt("batch_id", 0)
                    if (batchId > 0) sb.append("\nBatch: #").append(batchId)
                    line("Seller", "seller_name")
                    line("IP", "ip")
                    line("MAC", "mac")
                    line("Nama device", "device_name")
                    line("Sesi berjalan", "session_uptime")
                    line("Comment", "comment")
                    if (cleanStr(data, "comment").isBlank()) {
                        line("Comment MikroTik", "mikrotik_comment")
                    }
                    line("Waktu pengecekan", "checked_at_display")
                    line("Terakhir sinkron", "last_sync_at_display")
                    cleanStr(data, "sync_note").takeIf { it.isNotBlank() }
                        ?.let { sb.append("\n\n").append(it) }
                    tvResult.text = sb.toString()
                }
            }
        }
        dialog.show()
    }

    private fun fetchAgentDashboard() {
        if (view == null) return
        val seq = ++fetchSeq
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/agent/dashboard"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }

            if (_binding == null || seq != fetchSeq || view == null)
                return@launch
            binding.swipeRefresh.isRefreshing = false

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    val data = json.optJSONObject("data")
                    if (!net.gobes.billing.util.JsonRows.successTrue(json) || data == null) {
                        throw Exception("dasbor belum terbaca")
                    }
                    val agentObj = data.optJSONObject("agent")
                    val bal = longOrNull(agentObj, "balance")
                    balanceLoaded = bal != null
                    if (bal != null) agentBalance = bal
                    agentName = cleanStr(agentObj, "name").ifBlank { "Nama agen belum terbaca" }
                    binding.tvAgentName.text = "Agen: $agentName"
                    binding.tvAgentBalance.text =
                        if (balanceLoaded) formatRupiah(agentBalance) else "Saldo belum terbaca"

                    // Daftar harga hilang != tidak ada paket.
                    val pricesArr = data.optJSONArray("prices")
                        ?: throw Exception("daftar harga belum terbaca")
                    val rows = mutableListOf<JSONObject>(); var skipped = 0
                    for (i in 0 until pricesArr.length()) {
                        val o = pricesArr.optJSONObject(i)
                        if (o == null) skipped++ else rows.add(o)
                    }
                    availablePrices.clear(); availablePrices.addAll(rows)
                    pricesSkipped = skipped
                    renderVoucherCards()
                } catch (_: Exception) {
                    balanceLoaded = false
                    if (_binding != null) {
                        binding.tvAgentBalance.text = "Saldo belum terbaca"
                        binding.tvEmptyVouchers.visibility = View.VISIBLE
                        binding.tvEmptyVouchers.text =
                            "Data seller belum terbaca dari server. Ini bukan berarti paket/saldo kosong; tarik untuk muat ulang." +
                            if (availablePrices.isNotEmpty())
                                " Kartu paket di bawah data lama/basi." else "" 
                        binding.tvVoucherCount.text = if (availablePrices.isNotEmpty())
                            "${availablePrices.size} Paket (data lama)" else "Paket belum terbaca"
                    }
                }
            } else {
                balanceLoaded = false
                binding.tvAgentBalance.text = "Saldo belum terbaca"
                binding.tvEmptyVouchers.visibility = View.VISIBLE
                binding.tvEmptyVouchers.text = "Gagal terhubung ke server." +
                    if (availablePrices.isNotEmpty())
                        " Kartu paket di bawah data lama/basi, bukan keadaan terbaru." else "" 
                binding.tvVoucherCount.text = if (availablePrices.isNotEmpty())
                            "${availablePrices.size} Paket (data lama)" else "Paket belum terbaca"
            }
        }
    }

    private fun renderVoucherCards() {
        val ctx = context ?: return
        val container = binding.containerVouchers
        container.removeAllViews()

        if (availablePrices.isEmpty()) {
            binding.tvEmptyVouchers.visibility = View.VISIBLE
            binding.tvEmptyVouchers.text = if (pricesSkipped > 0)
                "$pricesSkipped baris harga voucher belum terbaca dari server; ini bukan berarti belum ada paket. Tarik untuk muat ulang."
                else "Belum ada paket voucher hotspot yang aktif"
            binding.tvVoucherCount.text = if (pricesSkipped > 0)
                "Paket belum terbaca" else "0 Paket"
            return
        }

        binding.tvEmptyVouchers.visibility = if (pricesSkipped > 0)
            View.VISIBLE else View.GONE
        if (pricesSkipped > 0) binding.tvEmptyVouchers.text =
            "⚠️ $pricesSkipped baris harga voucher belum terbaca dan tidak ditampilkan."
        binding.tvVoucherCount.text = "${availablePrices.size} Paket Tersedia" +
            if (pricesSkipped > 0) " (+$pricesSkipped belum terbaca)" else ""

        val inflater = LayoutInflater.from(ctx)
        for (priceObj in availablePrices) {
            val view = inflater.inflate(R.layout.item_agent_voucher, container, false)
            val pId = cleanStr(priceObj, "price_key").ifBlank { cleanStr(priceObj, "priceKey") }
            val profile = cleanStr(priceObj, "profile_name").ifBlank { "Paket belum terbaca" }
            val validityRaw = cleanStr(priceObj, "validity")
            val validity = cleanStr(priceObj, "validity_label")
                .ifBlank { validityRaw }
                .ifBlank { "masa aktif belum terbaca" }
            val router = cleanStr(priceObj, "router_name").ifBlank { "router belum terbaca" }
            // Harga hanya dari server dan wajib positif; hilang/rusak/
            // Rp0/negatif = belum terbaca, tidak bisa dijual.
            val sellPrice = longOrNull(priceObj, "sell_price")?.takeIf { it > 0 }
            val buyPrice = longOrNull(priceObj, "buy_price")?.takeIf { it > 0 }
            val profit = if (sellPrice != null && buyPrice != null) sellPrice - buyPrice else null

            view.findViewById<TextView>(R.id.tv_voucher_profile).text = profile
            view.findViewById<TextView>(R.id.tv_voucher_router).text = "📡 $router"
            view.findViewById<TextView>(R.id.tv_voucher_sell_price).text =
                sellPrice?.let { formatRupiah(it) } ?: "Harga belum terbaca"
            view.findViewById<TextView>(R.id.tv_voucher_buy_price).text =
                buyPrice?.let { "Potong Saldo: ${formatRupiah(it)}" } ?: "Potong Saldo: belum terbaca"
            view.findViewById<TextView>(R.id.tv_voucher_validity).text = "⏱️ $validity"
            view.findViewById<TextView>(R.id.tv_voucher_profit).text =
                profit?.let { "💰 Profit ${formatRupiah(it)}" } ?: "💰 Profit belum terbaca"

            val btnSell = view.findViewById<Button>(R.id.btn_sell_voucher)
            val priceKnown = sellPrice != null && buyPrice != null &&
                pId.isNotBlank() && profile != "Paket belum terbaca"
            btnSell.isEnabled = priceKnown
            btnSell.alpha = 1f
            btnSell.text = if (priceKnown) btnSell.text else "Harga Belum Terbaca"
            btnSell.setOnClickListener {
                if (sellPrice != null && buyPrice != null) {
                    showSellVoucherDialog(pId, profile, validity, validityRaw.ifBlank { validity }, sellPrice, buyPrice)
                } else {
                    Toast.makeText(ctx, "Harga voucher belum terbaca dari server. Tarik untuk muat ulang.", Toast.LENGTH_LONG).show()
                }
            }

            container.addView(view)
        }
    }

    private fun showSellVoucherDialog(priceId: String, profile: String, validity: String, validityRaw: String, sellPrice: Long, buyPrice: Long) {
        val ctx = context ?: return

        if (!balanceLoaded) {
            AlertDialog.Builder(ctx)
                .setTitle("⚠️ Saldo Belum Terbaca")
                .setMessage("Saldo agen belum terbaca dari server, jadi belum bisa dipastikan cukup. Tarik untuk muat ulang dulu; voucher belum dibuat dan saldo belum dipotong.")
                .setPositiveButton("Muat Ulang") { _, _ -> fetchAgentDashboard() }
                .setNegativeButton("Tutup", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
            return
        }
        if (agentBalance < buyPrice) {
            AlertDialog.Builder(ctx)
                .setTitle("⚠️ Saldo Tidak Cukup")
                .setMessage("Saldo agen Anda (${formatRupiah(agentBalance)}) tidak mencukupi untuk membuat voucher ini (${formatRupiah(buyPrice)}).\n\nSilakan lakukan Top Up saldo terlebih dahulu.")
                .setPositiveButton("Top Up Sekarang") { _, _ -> showTopupDialog() }
                .setNegativeButton("Tutup", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
            return
        }

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 16, 24, 10)
        }

        val detailsCard = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(android.graphics.Color.parseColor("#1E293B"))
            setPaddingDp(20, 16, 20, 16)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 4, 0, 10)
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

        addRow("Paket Hotspot", profile, android.graphics.Color.WHITE, true, 14f)
        addRow("Masa Aktif", validity, android.graphics.Color.parseColor("#38BDF8"), true)
        addRow("Harga Jual", formatRupiah(sellPrice), android.graphics.Color.parseColor("#4ADE80"), true, 15f)
        addRow("Potong Saldo", formatRupiah(buyPrice), android.graphics.Color.parseColor("#F87171"), true, 14f)

        layout.addView(detailsCard)

        val tvWaHint = TextView(ctx).apply {
            text = "Kirim struk ke WhatsApp pembeli (opsional):"
            setTextColor(android.graphics.Color.parseColor("#94A3B8"))
            textSize = 12f
            setPaddingDp(0, 6, 0, 6)
        }
        layout.addView(tvWaHint)

        val etBuyerPhone = EditText(ctx).apply {
            hint = "No. WhatsApp (misal: 0812...)"
            setHintTextColor(android.graphics.Color.parseColor("#64748B"))
            inputType = android.text.InputType.TYPE_CLASS_PHONE
            setTextColor(android.graphics.Color.WHITE)
            textSize = 14f
            background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field)
            setPaddingDp(24, 18, 24, 18)
        }
        layout.addView(etBuyerPhone)

        // Kunci idempotency STABIL per dialog + dialog menunggu
        // hasil: retry dialog yang sama tidak memotong saldo dua
        // kali, isian terkunci sesudah kirim pertama.
        val sellScope = sellVoucherScope
        val sellDialog = AlertDialog.Builder(ctx)
            .setTitle("🎫 Konfirmasi Jual Voucher")
            .setView(layout)
            .setPositiveButton("Buat & Cetak", null)
            .setNegativeButton("Batal", null)
            .create()

        sellDialog.setOnShowListener {
            // Warna tombol pilihan dulu, ThemeManager terakhir
            // (latar dialog dari palet; anti gelap-di-gelap Terang).
            sellDialog.getButton(AlertDialog.BUTTON_POSITIVE)?.setTextColor(android.graphics.Color.parseColor("#38BDF8"))
            sellDialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.setTextColor(android.graphics.Color.parseColor("#94A3B8"))
            net.gobes.billing.util.ThemeManager.styleDialog(sellDialog)
            val saveBtn = sellDialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val cancelBtn = sellDialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            saveBtn.setOnClickListener {
                val rawBuyerPhone = etBuyerPhone.text.toString().trim()
                val buyerPhone = normalizeBuyerPhone(rawBuyerPhone)
                // Nomor salah ditolak SEBELUM voucher dibuat /
                // saldo terpotong; kosong = tanpa WA, boleh.
                if (rawBuyerPhone.isNotEmpty() &&
                    (rawBuyerPhone.any { it.isLetter() } ||
                        !isValidBuyerPhone(buyerPhone))) {
                    etBuyerPhone.error = "Nomor WhatsApp pembeli tidak valid. " +
                        "Contoh: 081234567890"
                    Toast.makeText(ctx,
                        "Nomor WhatsApp pembeli tidak valid. Contoh: 081234567890. " +
                        "Voucher belum dibuat, saldo belum dipotong.",
                        Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                // Sidik isian sama dengan server: paket + nomor
                // ternormalisasi. Label masa aktif/harga tampilan
                // tidak ikut, jadi format label tidak mengunci.
                val fingerprint = "$priceId:$buyerPhone"
                val metadata = JSONObject()
                    .put("price_id", priceId).put("profile", profile)
                    .put("sell_price", sellPrice)
                    .put("validity", validityRaw)
                    .put("validity_label", validity)
                    .put("buyer_phone", buyerPhone)
                sellDialog.setCancelable(false)
                sellDialog.setCanceledOnTouchOutside(false)
                saveBtn.isEnabled = false; cancelBtn.isEnabled = false
                DialogInputs.lock(layout)
                viewLifecycleOwner.lifecycleScope.launch {
                    val pending = net.gobes.billing.util.PendingSubmit.peek(sellScope)
                    if (pending != null && pending.fingerprintHash !=
                        net.gobes.billing.util.PendingSubmit.fingerprintHash(fingerprint)) {
                        // Isian berbeda dari kiriman belum pasti:
                        // cek server otomatis, jangan suruh seller
                        // memeriksa riwayat / mengulang isian persis.
                        saveBtn.text = "Memeriksa…"
                        when (resolvePendingSellVoucher(pending)) {
                            SellResolve.DONE_SHOWN -> {
                                net.gobes.billing.util.PendingSubmit.clearProven(sellScope)
                                if (sellDialog.isShowing) sellDialog.dismiss()
                                return@launch
                            }
                            SellResolve.CLEARED ->
                                net.gobes.billing.util.PendingSubmit.clearProven(sellScope)
                            SellResolve.STILL_PENDING -> {
                                Toast.makeText(ctx,
                                    "Penjualan sebelumnya masih diproses server. Tunggu sebentar, lalu tekan Buat & Cetak lagi.",
                                    Toast.LENGTH_LONG).show()
                                DialogInputs.unlock(layout)
                                sellDialog.setCancelable(true)
                                sellDialog.setCanceledOnTouchOutside(true)
                                saveBtn.isEnabled = true; cancelBtn.isEnabled = true
                                saveBtn.text = "Buat & Cetak"
                                return@launch
                            }
                            SellResolve.CHECK_FAILED -> {
                                Toast.makeText(ctx,
                                    "Gagal memeriksa penjualan sebelumnya ke server. Periksa koneksi, lalu tekan Buat & Cetak lagi.",
                                    Toast.LENGTH_LONG).show()
                                DialogInputs.unlock(layout)
                                sellDialog.setCancelable(true)
                                sellDialog.setCanceledOnTouchOutside(true)
                                saveBtn.isEnabled = true; cancelBtn.isEnabled = true
                                saveBtn.text = "Buat & Cetak"
                                return@launch
                            }
                        }
                    }
                    val idempotencyKey = net.gobes.billing.util.PendingSubmit.keyFor(
                        sellScope, fingerprint, "apk-seller-voucher-", metadata)
                    if (idempotencyKey == null) {
                        Toast.makeText(ctx,
                            "Sesi seller belum terbaca. Masuk lagi, lalu coba jual voucher.",
                            Toast.LENGTH_LONG).show()
                        DialogInputs.unlock(layout)
                        sellDialog.setCancelable(true)
                        sellDialog.setCanceledOnTouchOutside(true)
                        saveBtn.isEnabled = true; cancelBtn.isEnabled = true
                        saveBtn.text = "Buat & Cetak"
                        return@launch
                    }
                    saveBtn.text = "Membuat…"
                    executeGenerateVoucher(priceId, profile, sellPrice, validityRaw,
                        buyerPhone, idempotencyKey, fingerprint, metadata) { outcome ->
                        net.gobes.billing.util.PendingSubmit.clear(sellScope, outcome)
                        if (outcome == SubmitOutcome.SUCCESS) { if (sellDialog.isShowing) sellDialog.dismiss() }
                        else {
                            if (outcome == SubmitOutcome.REJECTED) DialogInputs.unlock(layout)
                            sellDialog.setCancelable(true)
                            sellDialog.setCanceledOnTouchOutside(true)
                            saveBtn.isEnabled = true; cancelBtn.isEnabled = true
                            saveBtn.text = "Coba Lagi"
                        }
                    }
                }
            }
        }
        sellDialog.show()
    }

    /**
     * Tampilkan struk dari jawaban server apa adanya. Paket/masa
     * aktif/harga TIDAK dibandingkan dengan label dialog: label
     * "7 jam (7h)" vs validity server "7h" dulu membuat penjualan
     * yang sudah berhasil dianggap belum pasti dan mengunci seller.
     * Yang wajib lengkap: kode, kata sandi, paket, masa aktif,
     * harga jual positif, status Berhasil.
     */
    private fun showReceiptFromServerJson(json: JSONObject, buyerPhone: String): Boolean {
        val data = json.optJSONObject("data") ?: return false
        val code = cleanStr(data, "voucherCode").ifBlank { cleanStr(data, "code") }
        val pass = cleanStr(data, "voucherPass").ifBlank { cleanStr(data, "password") }
        val prof = cleanStr(data, "profile").ifBlank { cleanStr(data, "packageName") }
        val valStr = cleanStr(data, "validity_label").ifBlank { cleanStr(data, "validity") }
        val dataSellPrice = longOrNull(data, "sellPrice")?.takeIf { it > 0 }
        val qrPayload = cleanStr(data, "qrPayload").ifBlank { cleanStr(data, "loginUrl") }
        val duplicateFlag = net.gobes.billing.util.JsonRows.strictBoolean(json, "duplicate")
        val complete = code.isNotBlank() && pass.isNotBlank() && prof.isNotBlank() &&
            valStr.isNotBlank() && dataSellPrice != null &&
            cleanStr(data, "status").equals("Berhasil", true) &&
            (!json.has("duplicate") || duplicateFlag != null) &&
            (qrPayload.isBlank() || qrPayload.contains(code))
        if (!complete) return false
        val priceFmt = cleanStr(data, "priceFormatted")
            .ifBlank { formatRupiah(dataSellPrice!!) }
        val newBal = longOrNull(data, "newBalance")
        if (newBal != null) {
            agentBalance = newBal; balanceLoaded = true
            if (_binding != null) binding.tvAgentBalance.text = formatRupiah(agentBalance)
        } else {
            fetchAgentDashboard()
        }
        showVoucherReceiptDialog(code, pass, prof, valStr, priceFmt,
            buyerPhone, cleanStr(data, "waStatus"), qrPayload, duplicateFlag == true)
        return true
    }

    /** Satu kali cek status kiriman lama ke server. */
    private suspend fun checkSellVoucherStatus(idempotencyKey: String): Pair<Int?, JSONObject?> {
        val bodyJson = JSONObject().put("idempotency_key", idempotencyKey).toString()
        return withContext(Dispatchers.IO) {
            try {
                val req = Request.Builder()
                    .url("${getBaseUrl()}/api/customer/agent/buy-voucher/status")
                    .addHeader("Authorization", "Bearer ${getToken()}")
                    .post(bodyJson.toRequestBody("application/json".toMediaType()))
                    .build()
                val resp = httpClient().newCall(req).execute()
                val text = resp.body?.string()
                Pair(resp.code, text?.let { JSONObject(it) })
            } catch (_: Exception) { Pair(null, null) }
        }
    }

    /**
     * Selesaikan kiriman belum pasti lewat server (poll singkat):
     * sudah terjual -> struk yang sama tampil; belum sampai/terbukti
     * tanpa efek -> CLEARED; masih diproses -> STILL_PENDING.
     */
    private suspend fun resolvePendingSellVoucher(
        pending: net.gobes.billing.util.PendingSubmit.Pending
    ): SellResolve {
        val buyerPhone = pending.metadata?.let { cleanStr(it, "buyer_phone") } ?: ""
        repeat(6) { attempt ->
            val (httpCode, json) = checkSellVoucherStatus(pending.key)
            if (httpCode != null && httpCode in 200..299 && json != null) {
                val state = cleanStr(json, "idempotency_state")
                    .ifBlank { cleanStr(json.optJSONObject("data"), "state") }
                when (state) {
                    "done" -> return if (showReceiptFromServerJson(json, buyerPhone))
                        SellResolve.DONE_SHOWN else SellResolve.STILL_PENDING
                    "cancelled", "retryable" -> return SellResolve.CLEARED
                    "pending", "uncertain" -> {
                        if (attempt < 5) delay(2000)
                    }
                    else -> return SellResolve.CHECK_FAILED
                }
            } else {
                if (attempt < 2) delay(1500) else return SellResolve.CHECK_FAILED
            }
        }
        return SellResolve.STILL_PENDING
    }

    private fun resolvePendingSellVoucherOnOpen() {
        if (resolvingSellVoucher) return
        val pending = net.gobes.billing.util.PendingSubmit.peek(sellVoucherScope)
            ?: return
        resolvingSellVoucher = true
        viewLifecycleOwner.lifecycleScope.launch {
            try {
                when (resolvePendingSellVoucher(pending)) {
                    SellResolve.DONE_SHOWN ->
                        net.gobes.billing.util.PendingSubmit.clearProven(sellVoucherScope)
                    SellResolve.CLEARED -> {
                        net.gobes.billing.util.PendingSubmit.clearProven(sellVoucherScope)
                        context?.let {
                            Toast.makeText(it,
                                "Penjualan voucher sebelumnya belum sampai server, saldo belum dipotong. Silakan jual lagi.",
                                Toast.LENGTH_LONG).show()
                        }
                    }
                    else -> Unit // masih diproses/gagal cek: diam, dicek lagi saat menjual
                }
            } finally {
                resolvingSellVoucher = false
            }
        }
    }

    private fun executeGenerateVoucher(priceId: String, profile: String, sellPrice: Long,
        validity: String, buyerPhone: String, idempotencyKey: String,
        fingerprint: String, metadata: JSONObject,
        autoRetried: Boolean = false,
        onResult: (SubmitOutcome) -> Unit = {}) {
        val ctx = context ?: run { onResult(SubmitOutcome.REJECTED); return }

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/agent/buy-voucher"
            val bodyJson = JSONObject().apply {
                put("price_key", priceId)
                put("idempotency_key", idempotencyKey)
                put("profile", profile)
                put("price", sellPrice)
                put("validity", validity)
                put("buyer_phone", buyerPhone)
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

            // Hasil belum pasti (timeout/409/5xx/jawaban rusak):
            // cek server otomatis, bukan menyuruh seller memeriksa
            // riwayat. Sudah terjual -> struk sama; belum sampai ->
            // kirim ulang sekali dengan kunci baru (kiriman lama
            // dibatalkan server, saldo tidak dobel).
            suspend fun resolveUnknown(): Boolean {
                val pending = net.gobes.billing.util.PendingSubmit.Pending(
                    idempotencyKey,
                    net.gobes.billing.util.PendingSubmit.fingerprintHash(fingerprint),
                    metadata)
                return when (resolvePendingSellVoucher(pending)) {
                    SellResolve.DONE_SHOWN -> { onResult(SubmitOutcome.SUCCESS); true }
                    SellResolve.CLEARED -> {
                        net.gobes.billing.util.PendingSubmit.clearProven(sellVoucherScope)
                        if (!autoRetried) {
                            val newKey = net.gobes.billing.util.PendingSubmit.keyFor(
                                sellVoucherScope, fingerprint,
                                "apk-seller-voucher-", metadata)
                            if (newKey != null) {
                                executeGenerateVoucher(priceId, profile, sellPrice,
                                    validity, buyerPhone, newKey, fingerprint,
                                    metadata, autoRetried = true, onResult = onResult)
                                true
                            } else {
                                Toast.makeText(ctx,
                                    "Penjualan sebelumnya belum sampai server, saldo belum dipotong. Tekan Buat & Cetak lagi.",
                                    Toast.LENGTH_LONG).show()
                                onResult(SubmitOutcome.REJECTED); true
                            }
                        } else {
                            Toast.makeText(ctx,
                                "Penjualan belum sampai server, saldo belum dipotong. Tekan Buat & Cetak lagi.",
                                Toast.LENGTH_LONG).show()
                            onResult(SubmitOutcome.REJECTED); true
                        }
                    }
                    SellResolve.STILL_PENDING -> {
                        Toast.makeText(ctx,
                            "Penjualan masih diproses server. Tunggu sebentar, lalu tekan Coba Lagi; saldo tidak dipotong dua kali.",
                            Toast.LENGTH_LONG).show()
                        onResult(SubmitOutcome.UNKNOWN); true
                    }
                    SellResolve.CHECK_FAILED -> {
                        Toast.makeText(ctx,
                            "Gagal memeriksa hasil penjualan ke server. Periksa koneksi, lalu tekan Coba Lagi; saldo tidak dipotong dua kali.",
                            Toast.LENGTH_LONG).show()
                        onResult(SubmitOutcome.UNKNOWN); true
                    }
                }
            }

            if (respStr == null) {
                resolveUnknown()
                return@launch
            }
            val json = try { JSONObject(respStr) } catch (_: Exception) { null }
            if (json == null) {
                resolveUnknown()
                return@launch
            }
            if (httpCode != null &&
                net.gobes.billing.util.JsonRows.httpSuccess(httpCode, json)) {
                if (showReceiptFromServerJson(json, buyerPhone)) {
                    onResult(SubmitOutcome.SUCCESS)
                } else {
                    // Sukses tetapi rincian belum lengkap: cek status
                    // server untuk hasil yang sama, jangan buat lagi.
                    resolveUnknown()
                }
                return@launch
            }
            val outcome = SubmitOutcomeClassifier.classify(httpCode,
                net.gobes.billing.util.JsonRows.strictBoolean(json, "success"))
            if (outcome == SubmitOutcome.UNKNOWN) {
                resolveUnknown()
            } else {
                val err = net.gobes.billing.util.JsonRows.clean(json, "message")
                    .ifBlank { "Gagal membuat voucher" }
                Toast.makeText(ctx, "⚠️ $err", Toast.LENGTH_LONG).show()
                onResult(outcome)
            }
        }
    }

    private fun showVoucherReceiptDialog(code: String, pass: String, profile: String,
        validity: String, priceFormatted: String, buyerPhone: String,
        waStatus: String = "", qrPayload: String = "", duplicate: Boolean = false) {
        val ctx = context ?: return

        val scroll = android.widget.ScrollView(ctx).apply {
            isFillViewport = true
        }

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 16, 24, 10)
        }
        scroll.addView(layout)

        // 1. Status Banner Header
        val headerCard = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER
            setBackgroundColor(android.graphics.Color.parseColor("#15803D"))
            setPaddingDp(16, 12, 16, 12)
        }
        val tvStatus = TextView(ctx).apply {
            text = if (duplicate) "✅ VOUCHER YANG SAMA (retry, saldo tidak dipotong lagi)"
                else "✅ VOUCHER BERHASIL DIBUAT"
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
            setPaddingDp(20, 16, 20, 16)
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

        addRow("Paket Layanan", profile.ifBlank { "paket belum terbaca" },
            android.graphics.Color.WHITE, true, 14f)
        addRow("Masa Aktif", net.gobes.billing.util.VoucherWaShare.humanValidity(validity).ifBlank { "masa aktif belum terbaca" },
            android.graphics.Color.parseColor("#38BDF8"), true)
        if (pass.isBlank() || pass == code) {
            addRow("Kode Voucher", code, android.graphics.Color.parseColor("#38BDF8"), true, 16f)
        } else {
            addRow("Nama pengguna", code, android.graphics.Color.parseColor("#38BDF8"), true, 16f)
            addRow("Kata sandi", pass,
                android.graphics.Color.parseColor("#FBBF24"), true, 16f)
        }
        addRow("Total Bayar", priceFormatted.ifBlank { "nominal belum terbaca" },
            android.graphics.Color.parseColor("#4ADE80"), true, 16f)

        layout.addView(detailsCard)

        // QR login dari server (retry idempotency membawa data yang
        // sama). Encode di IO; gagal/kosong ditulis jujur.
        val qrBox = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER_HORIZONTAL
            setPaddingDp(0, 10, 0, 4)
        }
        val ivQr = android.widget.ImageView(ctx).apply {
            // Audit42 R4: pembaca layar; tanpa isi QR/kredensial.
            contentDescription = "Kode QR masuk hotspot voucher, pindai untuk masuk"
            layoutParams = LinearLayout.LayoutParams(dpPx(190), dpPx(190))
            visibility = View.GONE
        }
        val qrUsable = qrPayload.isNotBlank() && pass.isNotBlank()
        val tvQr = TextView(ctx).apply {
            text = if (!qrUsable)
                "⚠️ QR masuk belum terbaca dari server. Pembeli masuk manual dengan nama pengguna/kata sandi di atas."
            else "Menyiapkan QR masuk…"
            setTextColor(android.graphics.Color.parseColor("#94A3B8"))
            textSize = 12f; gravity = android.view.Gravity.CENTER
            setPaddingDp(8, 6, 8, 6)
        }
        qrBox.addView(ivQr); qrBox.addView(tvQr)
        layout.addView(qrBox)
        if (qrUsable) {
            lifecycleScope.launch {
                val bmp = withContext(Dispatchers.IO) {
                    try {
                        val matrix = com.google.zxing.qrcode.QRCodeWriter().encode(
                            qrPayload, com.google.zxing.BarcodeFormat.QR_CODE, 520, 520)
                        val b = android.graphics.Bitmap.createBitmap(
                            matrix.width, matrix.height, android.graphics.Bitmap.Config.RGB_565)
                        for (x in 0 until matrix.width) for (y in 0 until matrix.height)
                            b.setPixel(x, y, if (matrix.get(x, y))
                                android.graphics.Color.BLACK else android.graphics.Color.WHITE)
                        b
                    } catch (_: Exception) { null } catch (_: OutOfMemoryError) { null }
                }
                if (bmp != null) {
                    ivQr.setImageBitmap(bmp); ivQr.visibility = View.VISIBLE
                    tvQr.text = "📲 Pindai QR untuk masuk hotspot."
                } else {
                    tvQr.text = "⚠️ QR masuk gagal ditampilkan. Pembeli masuk manual dengan nama pengguna/kata sandi di atas."
                }
            }
        }

        val btnCopy = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
            text = if (pass.isBlank() || pass == code) "📋 Salin Kode Voucher" else "📋 Salin Nama pengguna & Kata sandi"
            setOnClickListener {
                if (code.isBlank() || pass.isBlank()) {
                    Toast.makeText(ctx,
                        "Kode/kata sandi voucher belum terbaca — tidak disalin agar tidak menyalin kredensial tebakan.",
                        Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                val clip = ClipData.newPlainText("Voucher",
                    (if (pass.isBlank() || pass == code) "Kode Voucher: $code"
                     else "Pengguna: $code\nKata sandi: $pass") +
                    (if (profile.isNotBlank()) "\nPaket: $profile" else "") +
                    (if (validity.isNotBlank()) " (${net.gobes.billing.util.VoucherWaShare.humanValidity(validity)})" else ""))
                val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(clip)
                Toast.makeText(ctx, "Nama pengguna & kata sandi voucher disalin.", Toast.LENGTH_SHORT).show()
            }
        }
        layout.addView(btnCopy)

        if (buyerPhone.isNotEmpty()) {
            // Status WA hanya dari server; tidak diklaim terkirim
            // bila server tidak melaporkannya.
            layout.addView(TextView(ctx).apply {
                text = when {
                    waStatus.isBlank() ->
                        "💬 Status WhatsApp ke pembeli ($buyerPhone) belum terbaca dari server. Jangan kirim ulang dulu; periksa riwayat/chat pembeli."
                    waStatus.contains("hanya teks") ->
                        "💬 Voucher terkirim ke WhatsApp pembeli ($buyerPhone), tetapi gambar gagal — hanya teks yang terkirim."
                    waStatus.contains("terkirim ke pembeli") ->
                        "💬 Voucher terkirim ke WhatsApp pembeli ($buyerPhone)."
                    else -> "💬 WhatsApp pembeli ($buyerPhone): $waStatus"
                }
                setTextColor(android.graphics.Color.parseColor("#94A3B8"))
                textSize = 12f; setPaddingDp(0, 8, 0, 0)
            })
        }

        // Tombol bagikan seller (patokan AliJaya): nomor terisi
        // sebelum jual -> WA seller langsung ke nomor itu; WA bot
        // server sudah terkirim -> label Kirim Ulang. Nomor
        // kosong/tidak masuk akal -> isian nomor + konfirmasi.
        val waBotSent = waStatus.contains("terkirim ke pembeli")
        val btnShareWa = Button(ctx, null,
            com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
            text = when {
                buyerPhone.isBlank() -> "💬 Bagikan ke Nomor Pembeli"
                waBotSent -> "💬 Kirim Ulang via WhatsApp ($buyerPhone)"
                else -> "💬 Kirim via WhatsApp ($buyerPhone)"
            }
            setOnClickListener {
                if (code.isBlank() || pass.isBlank()) {
                    Toast.makeText(ctx,
                        "Kode/kata sandi voucher belum terbaca — voucher tidak dibagikan agar tidak mengirim kredensial tebakan.",
                        Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                val normalized = normalizeBuyerPhone(buyerPhone)
                if (buyerPhone.isNotBlank() && isValidBuyerPhone(normalized)) {
                    openWhatsAppVoucher(normalized, code, pass, profile,
                        validity, priceFormatted)
                } else {
                    if (buyerPhone.isNotBlank()) Toast.makeText(ctx,
                        "Nomor pembeli yang diisi ($buyerPhone) tidak masuk akal / terlalu pendek. Masukkan nomor WhatsApp pembeli yang benar.",
                        Toast.LENGTH_LONG).show()
                    showShareVoucherPhoneDialog(code, pass, profile,
                        validity, priceFormatted)
                }
            }
        }
        layout.addView(btnShareWa)

        val receiptDialog = AlertDialog.Builder(ctx)
            .setTitle("🎫 Struk Voucher Hotspot")
            .setView(scroll)
            .setPositiveButton("🖨️ Cetak Struk Bluetooth") { _, _ ->
                printVoucherBluetooth(code, pass, profile, validity, priceFormatted)
            }
            .setNegativeButton("Selesai", null)
            .create()
        receiptDialog.setOnShowListener {
            net.gobes.billing.util.ThemeManager.styleDialog(receiptDialog)
        }
        receiptDialog.show()
    }

    private fun printVoucherBluetooth(code: String, pass: String, profile: String, validity: String, price: String) {
        if (code.isBlank() || pass.isBlank()) {
            context?.let { Toast.makeText(it,
                "Struk tidak dicetak: nama pengguna/kata sandi voucher belum terbaca lengkap.",
                Toast.LENGTH_LONG).show() }
            return
        }
        val session = CustomerApplication.sessionManager
        val mac = session.getPrinterMac()
        if (mac.isEmpty()) {
            Toast.makeText(context, "Printer bluetooth belum dipilih. Silakan atur printer di menu Riwayat & Profil.", Toast.LENGTH_LONG).show()
            return
        }

        val lines = BluetoothPrinterHelper.voucherReceiptLines(
            is80mm = session.isPrinter80mm(),
            ispName = session.getIspName(),
            title = "HOTSPOT VOUCHER RESMI",
            profile = profile, validity = validity,
            code = code, pass = pass, totalPrice = price,
            agentName = agentName,
            extraTop = listOf("Tgl Cetak : " +
                java.text.SimpleDateFormat("dd/MM/yyyy HH:mm",
                    Locale.getDefault()).format(java.util.Date())))

        val appCtx = context?.applicationContext ?: return
        Toast.makeText(appCtx, "Mengirim struk ke printer…", Toast.LENGTH_SHORT).show()
        val qrPayload = "http://gobes.net.wifi.id/login?username=" +
            android.net.Uri.encode(code) + "&password=" +
            android.net.Uri.encode(pass)
        BluetoothPrinterHelper.printRawLines(appCtx, mac, lines,
            qrPayload = qrPayload) { ok, msg ->
            Toast.makeText(appCtx, if (ok) "✅ $msg" else "⚠️ $msg", Toast.LENGTH_LONG).show()
        }
    }

    /**
     * Bagikan voucher lewat WhatsApp seller sendiri (patokan
     * AliJaya), bukan WA bot server. Format pesan AliJaya +
     * SSID gobes.net.wifi.id + cara login singkat. Baris yang
     * datanya kosong tidak dikarang/ditampilkan.
     */
    private fun openWhatsAppVoucher(phone: String, code: String, pass: String, profile: String, validity: String, price: String) {
        try {
            val p = normalizeBuyerPhone(phone)
            val ctx = context ?: return
            net.gobes.billing.util.VoucherWaShare.share(
                ctx, p, code, pass, profile, validity, price, agentName)
        } catch (_: Exception) {
            Toast.makeText(context, "Tidak dapat membuka aplikasi WhatsApp", Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * Nomor pembeli kosong: isian nomor, validasi nomor
     * Indonesia, lalu konfirmasi menampilkan nomor tujuan
     * sebelum WhatsApp dibuka. Nomor salah/pendek ditolak
     * dengan pesan jelas dan dialog tetap terbuka.
     */
    private fun showShareVoucherPhoneDialog(code: String, pass: String,
        profile: String, validity: String, price: String) {
        val ctx = context ?: return
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 16, 24, 8)
        }
        layout.addView(TextView(ctx).apply {
            text = "Masukkan nomor WhatsApp pembeli. Voucher dibuka di " +
                "WhatsApp Anda sendiri; periksa nomor tujuan sebelum mengirim."
            textSize = 13f
            setPaddingDp(0, 0, 0, 10)
        })
        val etPhone = EditText(ctx).apply {
            hint = "No. WhatsApp pembeli (misal: 0812...)"
            inputType = android.text.InputType.TYPE_CLASS_PHONE
            setSingleLine(true)
            textSize = 15f
            setPaddingDp(16, 14, 16, 14)
        }
        layout.addView(etPhone)
        val dialog = AlertDialog.Builder(ctx)
            .setTitle("💬 Bagikan ke Nomor Pembeli")
            .setView(layout)
            .setPositiveButton("Lanjut", null)
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnShowListener {
            net.gobes.billing.util.ThemeManager.styleDialog(dialog)
            dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.setOnClickListener {
                val normalized = normalizeBuyerPhone(etPhone.text.toString())
                if (!isValidBuyerPhone(normalized)) {
                    etPhone.error = "Nomor WhatsApp tidak masuk akal / " +
                        "terlalu pendek. Contoh: 081234567890"
                    Toast.makeText(ctx,
                        "Nomor WhatsApp tidak masuk akal / terlalu pendek. Contoh: 081234567890",
                        Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                dialog.dismiss()
                AlertDialog.Builder(ctx)
                    .setTitle("Kirim ke nomor ini?")
                    .setMessage("Voucher akan dibuka di WhatsApp nomor tujuan:\n\n" +
                        "$normalized\n\nPeriksa nomor tujuan sudah benar sebelum mengirim.")
                    .setPositiveButton("Buka WhatsApp") { _, _ ->
                        openWhatsAppVoucher(normalized, code, pass, profile,
                            validity, price)
                    }
                    .setNegativeButton("Batal", null)
                    .show()
                    .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
            }
        }
        dialog.show()
    }

    fun openTopupDialog() = showTopupDialog()

    private fun showTopupDialog() {
        val ctx = context ?: return
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 20, 24, 10)
        }

        val cardInfo = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(android.graphics.Color.parseColor("#1E293B"))
            setPaddingDp(20, 14, 20, 14)
        }

        val tvCurrentBal = TextView(ctx).apply {
            text = if (balanceLoaded) "Saldo Agen Saat Ini: ${formatRupiah(agentBalance)}" else "Saldo Agen: belum terbaca (server belum menjawab)"
            setTextColor(android.graphics.Color.parseColor("#4ADE80"))
            textSize = 14f
            typeface = android.graphics.Typeface.DEFAULT_BOLD
        }
        val tvMin = TextView(ctx).apply {
            text = "Minimal deposit: Rp 10.000 (Otomatis QRIS / Payment Gateway)"
            setTextColor(android.graphics.Color.parseColor("#94A3B8"))
            textSize = 11.5f
            setPaddingDp(0, 4, 0, 0)
        }
        cardInfo.addView(tvCurrentBal)
        cardInfo.addView(tvMin)
        layout.addView(cardInfo)

        val tvLabelInput = TextView(ctx).apply {
            text = "Masukkan Nominal Deposit:"
            setTextColor(android.graphics.Color.parseColor("#CBD5E1"))
            textSize = 13f
            typeface = android.graphics.Typeface.DEFAULT_BOLD
            setPaddingDp(0, 14, 0, 6)
        }
        layout.addView(tvLabelInput)

        val etAmount = EditText(ctx).apply {
            hint = "Contoh: 50000"
            setHintTextColor(android.graphics.Color.parseColor("#94A3B8"))
            inputType = android.text.InputType.TYPE_CLASS_NUMBER
            setTextColor(android.graphics.Color.WHITE)
            textSize = 17f
            typeface = android.graphics.Typeface.DEFAULT_BOLD
            background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field)
            setPaddingDp(24, 18, 24, 18)
        }
        layout.addView(etAmount)

        // Quick amount buttons
        val quickLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPaddingDp(0, 10, 0, 8)
        }
        val amounts = listOf(50000L, 100000L, 200000L, 500000L)
        for (a in amounts) {
            val btnQ = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    setMarginsDp(3, 0, 3, 0)
                }
                text = "${a / 1000}rb"
                textSize = 12f
                maxLines = 1
                minHeight = (48 * resources.displayMetrics.density).toInt()
                setTextColor(android.graphics.Color.parseColor("#38BDF8"))
                setOnClickListener {
                    etAmount.setText(a.toString())
                }
            }
            quickLayout.addView(btnQ)
        }
        layout.addView(quickLayout)

        // Kunci idempotency STABIL per dialog topup: retry/timeout
        // dialog yang sama tidak membuat request topup dobel.
        // Dialog menunggu hasil; penolakan pasti membuka isian,
        // hasil tak diketahui tetap terkunci retry kunci sama.
        val topupScope = "seller-topup"
        val topupDialog = AlertDialog.Builder(ctx)
            .setTitle("💰 Isi Deposit Saldo Agen")
            .setView(layout)
            .setPositiveButton("Lanjutkan Pembayaran", null)
            .setNegativeButton("Batal", null)
            .create()
        topupDialog.setOnShowListener {
            net.gobes.billing.util.ThemeManager.styleDialog(topupDialog)
            val saveBtn = topupDialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val cancelBtn = topupDialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            saveBtn.setOnClickListener {
                val amt = etAmount.text.toString().toLongOrNull() ?: 0
                if (amt < 10000) {
                    Toast.makeText(ctx, "Minimal deposit adalah Rp 10.000", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                val idempotencyKey = net.gobes.billing.util.PendingSubmit.keyFor(
                    topupScope, amt.toString(), "apk-seller-topup-")
                if (idempotencyKey == null) {
                    Toast.makeText(ctx, net.gobes.billing.util.PendingSubmit.BLOCKED_HINT,
                        Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                topupDialog.setCancelable(false)
                topupDialog.setCanceledOnTouchOutside(false)
                saveBtn.isEnabled = false; cancelBtn.isEnabled = false
                saveBtn.text = "Memproses…"
                DialogInputs.lock(layout)
                executeCreateTopup(amt, idempotencyKey) { outcome ->
                    net.gobes.billing.util.PendingSubmit.clear(topupScope, outcome)
                    if (outcome == SubmitOutcome.SUCCESS) {
                        if (topupDialog.isShowing) topupDialog.dismiss()
                    } else {
                        if (outcome == SubmitOutcome.REJECTED) DialogInputs.unlock(layout)
                        topupDialog.setCancelable(true)
                        topupDialog.setCanceledOnTouchOutside(true)
                        saveBtn.isEnabled = true; cancelBtn.isEnabled = true
                        saveBtn.text = "Coba Lagi"
                    }
                }
            }
        }
        topupDialog.show()
    }

    private fun executeCreateTopup(amount: Long, idempotencyKey: String,
        onResult: (SubmitOutcome) -> Unit = {}) {
        if (topupCreating) { onResult(SubmitOutcome.UNKNOWN); return }
        topupCreating = true
        val ctx = context ?: run { topupCreating = false; onResult(SubmitOutcome.REJECTED); return }
        val progress = android.app.ProgressDialog(ctx).apply {
            setMessage("Menghubungkan ke Payment Gateway...")
            setCancelable(false)
            setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(this) }
            show()
        }

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/agent/topup/create"
            val bodyJson = JSONObject().apply {
                put("amount", amount)
                put("method", "QRIS")
                put("idempotency_key", idempotencyKey)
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
            topupCreating = false
            if (_binding == null) { onResult(SubmitOutcome.UNKNOWN); return@launch }

            if (respStr != null) {
                try {
                    val json = JSONObject(respStr)
                    if (net.gobes.billing.util.JsonRows.successTrue(json)) {
                        val data = json.optJSONObject("data")
                        val reqId = longOrNull(data, "reqId")?.toInt()?.takeIf { it > 0 } ?: 0
                        val orderId = cleanStr(data, "orderId")
                        val totalAmt = longOrNull(data, "totalAmount")?.takeIf { it > 0 }
                        val uniqueCode = longOrNull(data, "uniqueCode")?.toInt()
                            ?.takeIf { it > 0 } ?: 0
                        val gateway = cleanStr(data, "paymentGateway")
                        val payLink = cleanStr(data, "paymentLink")
                        val qrBase64 = cleanStr(data, "qrImageBase64")
                        val vaNum = cleanStr(data, "vaNumber")
                        val bankName = cleanStr(data, "bankName")
                        val serverAmount = longOrNull(data, "amount")?.takeIf { it > 0 }
                        val topupStatus = cleanStr(data, "status").lowercase()
                        val bankAccount = cleanStr(data, "bankAccount")
                        val bankHolder = cleanStr(data, "bankHolder")
                        val qrLabel = cleanStr(data, "qrLabel")
                            .ifBlank { cleanStr(data, "qr_label") }
                        val qrWarning = cleanStr(data, "qrWarning")
                            .ifBlank { cleanStr(data, "qr_warning") }
                        val qrKind = cleanStr(data, "qrKind")
                            .ifBlank { cleanStr(data, "qr_kind") }.lowercase()
                        // Nominal server wajib sama yang diminta;
                        // beda = pasangan tidak ditampilkan sbg aman.
                        val amountForSheet = if (serverAmount == amount)
                            serverAmount else null

                        onResult(SubmitOutcome.SUCCESS)
                        showTopupPaymentSheet(reqId, orderId, amountForSheet, totalAmt, uniqueCode, gateway, payLink, qrBase64, vaNum, bankName, bankAccount, bankHolder, qrLabel, qrWarning, topupStatus, qrKind)
                    } else {
                        val outcome = SubmitOutcomeClassifier.classify(httpCode,
                            net.gobes.billing.util.JsonRows.strictBoolean(json, "success"))
                        val msg = net.gobes.billing.util.JsonRows.clean(json, "message").ifBlank { "Gagal membuat request topup" }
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

    private fun showTopupPaymentSheet(
        reqId: Int,
        orderId: String,
        amount: Long?,
        totalAmount: Long?,
        uniqueCode: Int,
        gateway: String,
        paymentLink: String,
        qrImageBase64: String,
        vaNumber: String,
        bankName: String,
        bankAccount: String,
        bankHolder: String,
        qrLabel: String = "",
        qrWarning: String = "",
        topupStatus: String = "",
        qrKind: String = ""
    ) {
        val terminal = topupStatus in setOf("paid", "lunas", "success", "settlement",
            "refunded", "expired", "failed", "cancelled", "canceled", "deny")
        // Total wajib cocok PERSIS sebelum cara bayar tampil:
        // dengan kode unik amount+unik=total; tanpa kode unik
        // total harus = amount. Status asing (bukan kosong/pending)
        // juga menyembunyikan cara bayar.
        val totalMatches = amount != null && totalAmount != null &&
            amount > 0 && totalAmount > 0 &&
            if (uniqueCode > 0) amount + uniqueCode == totalAmount
            else totalAmount == amount
        // Status kosong/asing bukan pending: cara bayar disembunyikan.
        val statusKnown = topupStatus in
            setOf("pending", "processing", "waiting_payment", "unpaid")
        // QR statis lama (tanpa nominal) tidak pernah ditampilkan.
        val qrStatic = qrKind == "qris_static" || qrKind == "static"
        val payable = !terminal && totalMatches && statusKnown
        val ctx = context ?: return
        val scroll = android.widget.ScrollView(ctx).apply {
            isFillViewport = true
        }

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 16, 24, 12)
        }
        scroll.addView(layout)
        // Container QR di posisi atas sejak awal: placeholder, QR,
        // dan panduan selalu masuk sini, tidak jatuh ke bawah.
        val qrContainer = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER_HORIZONTAL
        }
        layout.addView(qrContainer)

        // 1. QRIS Barcode Box: hanya bila nominal terbaca positif
        // dan topup belum terminal.
        if (terminal) {
            qrContainer.addView(TextView(ctx).apply {
                text = if (topupStatus in setOf("paid", "lunas", "success", "settlement"))
                    "✅ Topup ini sudah berhasil. QR/cara bayar tidak ditampilkan lagi."
                    else "❌ Topup ini sudah kedaluwarsa/gagal. QR/cara bayar tidak berlaku lagi; buat topup baru bila masih perlu."
                setTextColor(android.graphics.Color.parseColor(
                    if (topupStatus in setOf("paid", "lunas", "success", "settlement")) "#4ADE80" else "#FCA5A5"))
                textSize = 13.5f; typeface = android.graphics.Typeface.DEFAULT_BOLD
                gravity = android.view.Gravity.CENTER
                setPaddingDp(10, 12, 10, 12)
            })
        } else if (!payable) {
            qrContainer.addView(TextView(ctx).apply {
                text = "⚠️ Nominal/total/status belum cocok atau belum terbaca — jangan bayar dulu. Periksa riwayat topup atau hubungi admin."
                setTextColor(android.graphics.Color.parseColor("#FCA5A5"))
                textSize = 14f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
                gravity = android.view.Gravity.CENTER
                setPaddingDp(10, 12, 10, 12)
            })
        } else if (qrStatic || qrImageBase64.isBlank() || qrImageBase64.equals("null", true)) {
            qrContainer.addView(TextView(ctx).apply {
                text = "⚠️ QR pembayaran belum terbaca dari server. Gunakan link/VA/rekening di bawah bila ada; bila tidak ada, jangan bayar dulu — periksa riwayat topup atau hubungi admin."
                setTextColor(android.graphics.Color.parseColor("#FCA5A5"))
                textSize = 13f; typeface = android.graphics.Typeface.DEFAULT_BOLD
                gravity = android.view.Gravity.CENTER
                setPaddingDp(10, 12, 10, 12)
            })
        } else {
            // Decode base64+bitmap di IO; placeholder jujur selama
            // proses dan bila gagal (dulu catch kosong = QR hilang
            // tanpa penjelasan).
            val qrPlaceholder = TextView(ctx).apply {
                text = "Menyiapkan QR pembayaran…"
                setTextColor(android.graphics.Color.parseColor("#94A3B8"))
                textSize = 13f; gravity = android.view.Gravity.CENTER
                setPaddingDp(10, 12, 10, 12)
            }
            qrContainer.addView(qrPlaceholder)
            lifecycleScope.launch {
                val bitmap = withContext(Dispatchers.IO) {
                    try {
                        val cleanBase64 = if (qrImageBase64.contains(","))
                            qrImageBase64.substringAfter(",") else qrImageBase64
                        val decodedBytes = android.util.Base64.decode(
                            cleanBase64.trim(), android.util.Base64.DEFAULT)
                        if (decodedBytes.isEmpty()) null
                        else android.graphics.BitmapFactory.decodeByteArray(
                            decodedBytes, 0, decodedBytes.size)
                    } catch (_: Exception) { null }
                      catch (_: OutOfMemoryError) { null }
                }
                if (bitmap == null) {
                    qrPlaceholder.text = "⚠️ QR pembayaran gagal ditampilkan. Gunakan link/VA/rekening di bawah bila ada; bila tidak ada, jangan bayar dulu — periksa riwayat topup atau hubungi admin."
                    qrPlaceholder.setTextColor(android.graphics.Color.parseColor("#FCA5A5"))
                } else {
                    qrPlaceholder.visibility = View.GONE
                    val qrCard = LinearLayout(ctx).apply {
                        orientation = LinearLayout.VERTICAL
                        gravity = android.view.Gravity.CENTER
                        setBackgroundColor(android.graphics.Color.WHITE)
                        setPaddingDp(16, 16, 16, 16)
                        layoutParams = LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.WRAP_CONTENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT
                        ).apply {
                            gravity = android.view.Gravity.CENTER_HORIZONTAL
                            setMarginsDp(0, 4, 0, 10)
                        }
                    }

                    val ivQris = android.widget.ImageView(ctx).apply {
                        contentDescription = "Kode QR pembayaran, pindai untuk membayar"
                        layoutParams = LinearLayout.LayoutParams(
                            (230 * resources.displayMetrics.density).toInt(),
                            (230 * resources.displayMetrics.density).toInt()
                        )
                        setImageBitmap(bitmap)
                        scaleType = android.widget.ImageView.ScaleType.FIT_CENTER
                    }
                    qrCard.addView(ivQris)
                    qrContainer.addView(qrCard)

val tvScanGuide = TextView(ctx).apply {
                        text = "📲 Pindai " + qrLabel.ifBlank { "QR pembayaran" } +
                            " di atas." + if (qrWarning.isNotBlank()) "\n⚠️ $qrWarning" else ""
                        setTextColor(android.graphics.Color.parseColor("#94A3B8"))
                        textSize = 12f
                        gravity = android.view.Gravity.CENTER
                        setPaddingDp(10, 0, 10, 10)
                    }
                    qrContainer.addView(tvScanGuide)
                }
            }
        }

        // 2. High-Contrast Breakdown Card
        val detailsCard = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(android.graphics.Color.parseColor("#1E293B"))
            setPaddingDp(20, 14, 20, 14)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 4, 0, 10)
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

        addRow("Nominal Deposit", amount?.let { formatRupiah(it) }
            ?: "nominal belum terbaca", android.graphics.Color.WHITE, true, 14f)
        if (amount != null && totalAmount != null && !totalMatches) {
            addRow("Peringatan", "nominal + kode unik tidak sama dengan total; jangan bayar dulu, hubungi admin",
                android.graphics.Color.parseColor("#FCA5A5"), true, 12f)
        }
        if (uniqueCode > 0) {
            addRow("Kode Unik", "+Rp $uniqueCode", android.graphics.Color.parseColor("#38BDF8"), true, 14f)
        }

        val div = View(ctx).apply {
            setBackgroundColor(android.graphics.Color.parseColor("#334155"))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                (1 * resources.displayMetrics.density).toInt()
            ).apply {
                setMarginsDp(0, 8, 0, 8)
            }
        }
        detailsCard.addView(div)

        addRow("TOTAL BAYAR", totalAmount?.let { formatRupiah(it) } ?: "nominal belum terbaca — periksa riwayat topup sebelum membayar", android.graphics.Color.parseColor("#4ADE80"), true, 17f)

        layout.addView(detailsCard)

        // 3. Virtual Account / Bank Transfer Card
        if (payable && vaNumber.isNotEmpty()) {
            val vaCard = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setBackgroundColor(android.graphics.Color.parseColor("#0F172A"))
                setPaddingDp(16, 12, 16, 12)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    setMarginsDp(0, 0, 0, 10)
                }
            }
            val tvVaLabel = TextView(ctx).apply {
                text = "Nomor Virtual Account:"
                setTextColor(android.graphics.Color.parseColor("#94A3B8"))
                textSize = 11.5f
            }
            val tvVaVal = TextView(ctx).apply {
                text = vaNumber
                setTextColor(android.graphics.Color.WHITE)
                textSize = 16f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
                letterSpacing = 0.05f
                setPaddingDp(0, 2, 0, 8)
            }
            val btnCopyVA = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                text = "📋 Salin Nomor VA"
                setOnClickListener {
                    val clip = ClipData.newPlainText("VA", vaNumber)
                    val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cm.setPrimaryClip(clip)
                    Toast.makeText(ctx, "Nomor VA berhasil disalin!", Toast.LENGTH_SHORT).show()
                }
            }
            vaCard.addView(tvVaLabel)
            vaCard.addView(tvVaVal)
            vaCard.addView(btnCopyVA)
            layout.addView(vaCard)
        } else if (payable && bankAccount.isNotEmpty()) {
            val bankCard = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setBackgroundColor(android.graphics.Color.parseColor("#0F172A"))
                setPaddingDp(16, 12, 16, 12)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    setMarginsDp(0, 0, 0, 10)
                }
            }
            val tvBankLabel = TextView(ctx).apply {
                text = "Transfer Bank " + bankName.ifBlank { "(nama bank belum terbaca)" } +
                    " (a.n. " + bankHolder.ifBlank { "nama pemilik belum terbaca" } + "):"
                setTextColor(android.graphics.Color.parseColor("#94A3B8"))
                textSize = 11.5f
            }
            val tvBankVal = TextView(ctx).apply {
                text = bankAccount
                setTextColor(android.graphics.Color.WHITE)
                textSize = 16f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
                letterSpacing = 0.05f
                setPaddingDp(0, 2, 0, 8)
            }
            val btnCopyBank = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                text = "📋 Salin No. Rekening"
                setOnClickListener {
                    val clip = ClipData.newPlainText("Bank", bankAccount)
                    val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cm.setPrimaryClip(clip)
                    Toast.makeText(ctx, "Nomor rekening berhasil disalin!", Toast.LENGTH_SHORT).show()
                }
            }
            bankCard.addView(tvBankLabel)
            bankCard.addView(tvBankVal)
            bankCard.addView(btnCopyBank)
            layout.addView(bankCard)
        }

        val cleanLink = if (!payable) "" else paymentLink.trim()
            .takeUnless { it.isBlank() || it.equals("null", true) } ?: ""
        if (cleanLink.isNotEmpty()) {
            val btnPayNow = Button(ctx, null, com.google.android.material.R.attr.materialButtonStyle).apply {
                text = "📲 Buka Tautan Pembayaran Gateway"
                setBackgroundColor(ContextCompat.getColor(ctx, R.color.primary))
                setTextColor(android.graphics.Color.WHITE)
                setOnClickListener {
                    try {
                        val uri = Uri.parse(cleanLink)
                        if (uri.scheme != "https" && uri.scheme != "http") {
                            Toast.makeText(ctx,
                                "Tautan pembayaran tidak sah. Jangan bayar lewat tautan ini; hubungi admin.",
                                Toast.LENGTH_LONG).show()
                            return@setOnClickListener
                        }
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: Exception) {
                        Toast.makeText(ctx,
                            "Tautan pembayaran tidak bisa dibuka di HP ini. Gunakan QR/VA/rekening di atas bila ada, atau hubungi admin.",
                            Toast.LENGTH_LONG).show()
                    }
                }
            }
            layout.addView(btnPayNow)
        }
        val caraBayarKosong = !terminal && totalAmount != null && totalAmount > 0 &&
            qrImageBase64.isBlank() && vaNumber.isBlank() &&
            bankAccount.isBlank() && cleanLink.isEmpty()
        if (caraBayarKosong) {
            layout.addView(TextView(ctx).apply {
                text = "⚠️ Cara bayar belum terbaca dari server (QR/link/VA/rekening kosong). Jangan transfer ke tujuan lain dan jangan buat topup baru; muat ulang cara bayar di bawah."
                setTextColor(android.graphics.Color.parseColor("#FCA5A5"))
                textSize = 13f; typeface = android.graphics.Typeface.DEFAULT_BOLD
                gravity = android.view.Gravity.CENTER
                setPaddingDp(10, 12, 10, 12)
            })
            layout.addView(Button(ctx, null,
                com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                text = "🔁 Muat Ulang Cara Bayar"
                setOnClickListener {
                    if (reqId <= 0) {
                        Toast.makeText(ctx, "ID topup belum terbaca; cara bayar belum bisa dimuat ulang. Hubungi admin.",
                            Toast.LENGTH_LONG).show()
                        return@setOnClickListener
                    }
                    isEnabled = false
                    lifecycleScope.launch {
                        val st = fetchTopupStatus(reqId)
                        isEnabled = true
                        if (st == null) {
                            Toast.makeText(ctx, "Cara bayar masih belum terbaca. Coba lagi sebentar; jangan buat topup baru.",
                                Toast.LENGTH_LONG).show()
                            return@launch
                        }
                        val newQr = cleanStr(st, "qrImageBase64")
                        val newLink = cleanStr(st, "paymentLink")
                        val newVa = cleanStr(st, "vaNumber")
                        val newBank = cleanStr(st, "bankAccount")
                        val newStatus = cleanStr(st, "status").lowercase()
                        if (newQr.isBlank() && newLink.isBlank() &&
                            newVa.isBlank() && newBank.isBlank() &&
                            newStatus !in setOf("paid", "lunas", "success", "settlement",
                                "refunded", "expired", "failed", "cancelled", "canceled", "deny")) {
                            Toast.makeText(ctx, "Cara bayar masih belum terbaca dari server. Coba lagi sebentar; jangan buat topup baru.",
                                Toast.LENGTH_LONG).show()
                            return@launch
                        }
                        // Pasangan nominal satu sumber utuh: status
                        // membawa amount+total -> pakai keduanya;
                        // tidak -> pertahankan pasangan lama utuh.
                        val stAmount = longOrNull(st, "amount")?.takeIf { it > 0 }
                        val stTotal = longOrNull(st, "totalAmount")?.takeIf { it > 0 }
                        val pairFromStatus = stAmount != null && stTotal != null
                        val newQrKind = cleanStr(st, "qrKind")
                            .ifBlank { cleanStr(st, "qr_kind") }.lowercase()
                        topupSheetDialog?.dismiss()
                        showTopupPaymentSheet(reqId,
                            cleanStr(st, "orderId").ifBlank { orderId },
                            if (pairFromStatus) stAmount else amount,
                            if (pairFromStatus) stTotal else totalAmount,
                            if (pairFromStatus)
                                longOrNull(st, "uniqueCode")?.toInt()?.takeIf { it > 0 } ?: 0
                            else uniqueCode,
                            gateway, newLink, newQr, newVa,
                            cleanStr(st, "bankName"), newBank,
                            cleanStr(st, "bankHolder"),
                            cleanStr(st, "qrLabel"), cleanStr(st, "qrWarning"),
                            newStatus, newQrKind)
                    }
                }
            })
        }

        val tvStatusPolling = TextView(ctx).apply {
            text = when {
                topupStatus in setOf("paid", "lunas", "success", "settlement") ->
                    "✅ Pembayaran sudah diterima."
                terminal -> "❌ Topup sudah tidak aktif."
                else -> "⏳ Menunggu pembayaran... Saldo bertambah otomatis!"
            }
            setTextColor(android.graphics.Color.parseColor("#38BDF8"))
            textSize = 12f
            gravity = android.view.Gravity.CENTER
            setPaddingDp(0, 8, 0, 4)
        }
        layout.addView(tvStatusPolling)

        val dialog = AlertDialog.Builder(ctx)
            .setTitle("💰 Instruksi Pembayaran Deposit")
            .setView(scroll)
            .setPositiveButton("🔄 Cek Status Pembayaran", null)
            .setNegativeButton("Tutup", null)
            .create()
        dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
            // Tombol cek tidak menutup sheet; polling otomatis jalan
            // selama sheet terbuka dan berhenti saat ditutup.
            dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.setOnClickListener {
                checkTopupStatus(reqId, tvStatusPolling)
            }
            startTopupPolling(reqId, tvStatusPolling, dialog)
        }
        dialog.setOnDismissListener { topupPollJob?.cancel() }
        topupSheetDialog = dialog
        dialog.show()
    }

    private fun startTopupPolling(reqId: Int, statusView: TextView, dialog: AlertDialog) {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        topupPollJob?.cancel()
        if (reqId <= 0) {
            statusView.text = "⚠️ ID topup belum terbaca; cek status manual belum bisa."
            return
        }
        topupPollJob = viewLifecycleOwner.lifecycleScope.launch {
            var tries = 0
            var terminal = false
            while (isActive && dialog.isShowing && tries < 100) {
                delay(3000); tries++
                val st = fetchTopupStatus(reqId) ?: continue
                val status = cleanStr(st, "status").lowercase()
                when (status) {
                    "paid", "lunas", "success", "settlement" -> {
                        terminal = true
                        val curBal = longOrNull(st, "currentBalance")
                        if (curBal != null) {
                            agentBalance = curBal; balanceLoaded = true
                            if (_binding != null) binding.tvAgentBalance.text = formatRupiah(agentBalance)
                        }
                        statusView.text = "✅ Pembayaran diterima. Saldo sekarang " +
                            (curBal?.let { formatRupiah(it) } ?: "belum terbaca") + "."
                        statusView.setTextColor(android.graphics.Color.parseColor("#4ADE80"))
                        context?.let { Toast.makeText(it, "🎉 Top-up saldo berhasil!", Toast.LENGTH_LONG).show() }
                        if (dialog.isShowing) dialog.dismiss()
                        break
                    }
                    "expired", "failed", "cancelled", "canceled", "deny" -> {
                        terminal = true
                        statusView.text = "❌ Topup ${if (status == "expired") "kedaluwarsa" else "gagal/dibatalkan"}. Buat topup baru bila masih perlu."
                        statusView.setTextColor(android.graphics.Color.parseColor("#F87171"))
                        if (dialog.isShowing) dialog.dismiss()
                        break
                    }
                }
            }
            // Status akhir pada percobaan ke-100 tidak ditimpa teks
            // "belum terkonfirmasi".
            if (!terminal && tries >= 100 && dialog.isShowing)
                statusView.text = "⏳ Belum terkonfirmasi. Tekan Cek Status atau tutup; saldo bertambah otomatis bila pembayaran masuk."
        }
    }

    private suspend fun fetchTopupStatus(reqId: Int): JSONObject? =
        withContext(Dispatchers.IO) {
            try {
                val req = Request.Builder()
                    .url("${getBaseUrl()}/api/customer/agent/topup/status/$reqId")
                    .addHeader("Authorization", "Bearer ${getToken()}").build()
                httpClient().newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) null
                    else resp.body?.string()?.let {
                        val root = JSONObject(it)
                        val data = if (net.gobes.billing.util.JsonRows.successTrue(root))
                            root.optJSONObject("data") else null
                        val respId = longOrNull(data, "id")?.toInt()
                        if (data == null || respId != reqId) null else data
                    }
                }
            } catch (_: Exception) { null }
        }

    private fun checkTopupStatus(reqId: Int, statusView: TextView? = null) {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val ctx = context ?: return
        if (reqId <= 0) {
            statusView?.text = "⚠️ ID topup belum terbaca; cek status belum bisa."
            Toast.makeText(ctx, "ID topup belum terbaca; cek status belum bisa. Periksa riwayat topup atau hubungi admin.",
                Toast.LENGTH_LONG).show()
            return
        }
        val progress = android.app.ProgressDialog(ctx).apply {
            setMessage("Mengecek status pembayaran ke sistem...")
            setCancelable(false)
            setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(this) }
            show()
        }

        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/agent/topup/status/$reqId"
            val respStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    httpClient().newCall(req).execute().use { resp ->
                        resp.code to resp.body?.string()
                    }
                } catch (_: Exception) { null }
            }

            progress.dismiss()

            if (respStr?.second != null) {
                try {
                    val json = JSONObject(respStr.second!!)
                    val data = if (net.gobes.billing.util.JsonRows.httpSuccess(respStr.first, json))
                        json.optJSONObject("data") else null
                    val respId = longOrNull(data, "id")?.toInt()
                    if (data == null || respId != reqId) {
                        Toast.makeText(ctx, "⚠️ Status yang diterima bukan untuk topup ini; belum terbaca. Coba cek lagi.",
                            Toast.LENGTH_LONG).show()
                        return@launch
                    }
                    val status = cleanStr(data, "status").lowercase()
                    val curBal = longOrNull(data, "currentBalance")
                    val totalAmt = longOrNull(data, "totalAmount")?.takeIf { it > 0 }
                    val uniqueCode = longOrNull(data, "uniqueCode")?.toInt()
                        ?.takeIf { it > 0 } ?: 0

                    if (status in setOf("paid", "lunas", "success", "settlement")) {
                        topupPollJob?.cancel()
                        topupSheetDialog?.dismiss()
                        statusView?.text = "✅ Pembayaran diterima. Saldo sekarang " +
                            (curBal?.let { formatRupiah(it) } ?: "belum terbaca") + "."

                        if (curBal != null) {
                            agentBalance = curBal; balanceLoaded = true
                            if (_binding != null)
                                binding.tvAgentBalance.text = formatRupiah(agentBalance)
                        }
                        val msgBuilder = StringBuilder("Dana pembayaran telah diterima oleh sistem!\n")
                        // Saldo masuk hanya bila pasangan utuh:
                        // amount+unik=total (atau total=amount).
                        val rawDeposit = longOrNull(data, "amount")?.takeIf { it > 0 }
                        val depositAmt = rawDeposit?.takeIf {
                            totalAmt != null &&
                                if (uniqueCode > 0) it + uniqueCode == totalAmt
                                else it == totalAmt
                        }
                        if (depositAmt != null && depositAmt > 0) {
                            msgBuilder.append("Saldo Masuk: ${formatRupiah(depositAmt)}")
                            if (uniqueCode > 0 && totalAmt != null) {
                                msgBuilder.append(" (total bayar ${formatRupiah(totalAmt)} termasuk kode unik +Rp $uniqueCode)")
                            }
                            msgBuilder.append("\n")
                        }
                        msgBuilder.append("\nTotal Saldo Sekarang: " +
                            (curBal?.let { formatRupiah(it) } ?: "belum terbaca"))

                        AlertDialog.Builder(ctx)
                            .setTitle("✅ Pembayaran Berhasil!")
                            .setMessage(msgBuilder.toString())
                            .setPositiveButton("Selesai", null)
                            .show()
                            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                    } else if (status in setOf("refunded", "expired", "failed", "cancelled", "canceled", "deny")) {
                        topupPollJob?.cancel()
                        topupSheetDialog?.dismiss()
                        val text = "❌ Topup ${if (status == "expired") "kedaluwarsa" else "gagal/dibatalkan"}. Buat topup baru bila masih perlu."
                        statusView?.text = text
                        Toast.makeText(ctx, text, Toast.LENGTH_LONG).show()
                    } else if (status.isBlank()) {
                        Toast.makeText(ctx, "⚠️ Status topup belum terbaca dari server. Coba cek lagi sebentar.", Toast.LENGTH_LONG).show()
                    } else {
                        Toast.makeText(ctx, "⏳ Pembayaran belum terkonfirmasi atau masih dalam proses.", Toast.LENGTH_LONG).show()
                    }
                } catch (_: Exception) {
                    Toast.makeText(ctx, "Status topup belum terbaca. Coba cek lagi sebentar.", Toast.LENGTH_LONG).show()
                }
            } else {
                Toast.makeText(ctx, "Gagal mengecek status ke server", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun testPrintBluetooth() {
        val session = CustomerApplication.sessionManager
        val mac = session.getPrinterMac()
        if (mac.isEmpty()) {
            Toast.makeText(context, "Printer bluetooth belum dipilih. Silakan atur printer di menu Riwayat & Profil.", Toast.LENGTH_LONG).show()
            return
        }

        val lines = listOf(
            BluetoothPrinterHelper.centerText("================================"),
            BluetoothPrinterHelper.centerText("TES PRINTER THERMAL BLUETOOTH"),
            BluetoothPrinterHelper.centerText(session.getIspName()),
            BluetoothPrinterHelper.centerText("================================"),
            "Agen : $agentName",
            "Tgl  : " + java.text.SimpleDateFormat("dd/MM/yyyy HH:mm:ss", Locale.getDefault()).format(java.util.Date()),
            "--------------------------------",
            "STATUS PRINTER: OK (NORMAL)",
            "================================",
            "\n\n"
        )

        val appCtx = context?.applicationContext ?: return
        Toast.makeText(appCtx, "Mengirim tes cetak ke printer…", Toast.LENGTH_SHORT).show()
        BluetoothPrinterHelper.printRawLines(appCtx, mac, lines) { ok, msg ->
            Toast.makeText(appCtx, if (ok) "✅ $msg" else "⚠️ $msg", Toast.LENGTH_LONG).show()
        }
    }

    private fun formatRupiah(amount: Long): String {
        return "Rp " + NumberFormat.getNumberInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(amount)
    }

    override fun onDestroyView() {
        topupPollJob?.cancel()
        super.onDestroyView()
        _binding = null
    }
}
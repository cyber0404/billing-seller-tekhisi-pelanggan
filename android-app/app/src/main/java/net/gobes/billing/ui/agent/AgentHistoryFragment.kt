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
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.databinding.FragmentAgentHistoryBinding
import net.gobes.billing.databinding.ItemAgentTransactionBinding
import net.gobes.billing.ui.login.LoginActivity
import net.gobes.billing.ui.server.ServerConfigActivity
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
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AgentHistoryFragment : Fragment() {
    private var _binding: FragmentAgentHistoryBinding? = null
    private val binding get() = _binding!!

    private var allTransactions = mutableListOf<JSONObject>()
    private lateinit var adapter: AgentTxAdapter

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
        _binding = FragmentAgentHistoryBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        adapter = AgentTxAdapter(allTransactions) { tx ->
            showTransactionDetailDialog(tx)
        }

        binding.rvHistory.layoutManager = LinearLayoutManager(context)
        binding.rvHistory.adapter = adapter
        binding.rvHistory.itemAnimator = null
        binding.rvHistory.setHasFixedSize(false)

        binding.swipeRefresh.setOnRefreshListener {
            loadTransactions()
        }

        binding.btnConfigPrinter.setOnClickListener {
            startActivity(Intent(requireContext(), ServerConfigActivity::class.java))
        }

        binding.btnAgentLogout.setOnClickListener {
            AlertDialog.Builder(requireContext())
                .setTitle("🚪 Konfirmasi Keluar")
                .setMessage("Apakah Anda yakin ingin keluar dari akun Agen?")
                .setPositiveButton("Ya, Keluar") { _, _ ->
                    CustomerApplication.sessionManager.logout()
                    val intent = Intent(requireContext(), LoginActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                    }
                    startActivity(intent)
                    activity?.finish()
                }
                .setNegativeButton("Batal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        }

        updatePrinterStatus()
        loadTransactions()
    }

    override fun onResume() {
        super.onResume()
        updatePrinterStatus()
    }

    private fun updatePrinterStatus() {
        val session = CustomerApplication.sessionManager
        if (session.getPrinterMac().isNotEmpty()) {
            binding.tvHistoryPrinterName.text = "${session.getPrinterName()} (${if (session.isPrinter80mm()) "80mm" else "58mm"}) - Siap Cetak"
            binding.tvHistoryPrinterName.setTextColor(ContextCompat.getColor(requireContext(), R.color.success))
        } else {
            binding.tvHistoryPrinterName.text = "Belum Terkoneksi (Klik Atur untuk memilih printer)"
            binding.tvHistoryPrinterName.setTextColor(ContextCompat.getColor(requireContext(), R.color.text_muted))
        }
    }

    private var loadSeq = 0
    private fun loadTransactions() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++loadSeq
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/agent/transactions"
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

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (!net.gobes.billing.util.JsonRows.successTrue(json))
                        throw Exception("riwayat transaksi belum terbaca")
                    val arr = json.optJSONArray("data")
                        ?: throw Exception("riwayat transaksi belum terbaca")
                    val (rows, skipped) = net.gobes.billing.util.JsonRows.objects(arr)
                    allTransactions.clear(); allTransactions.addAll(rows)

                    adapter.notifyDataSetChanged()

                    val pageNote = net.gobes.billing.util.JsonRows.pageLabel(
                        allTransactions.size,
                        net.gobes.billing.util.JsonRows.pageMeta(json),
                        knownLimit = 100)
                    val note = listOfNotNull(
                        if (skipped > 0)
                            "⚠️ $skipped baris transaksi belum terbaca dan tidak ditampilkan." else null,
                        pageNote?.let { "ℹ️ $it" }).joinToString("\n")
                    if (allTransactions.isEmpty()) {
                        binding.tvEmptyHistory.text = if (skipped > 0)
                            "$skipped baris transaksi belum terbaca dari server; ini bukan berarti belum ada transaksi."
                            else "Belum ada transaksi"
                        binding.tvEmptyHistory.visibility = View.VISIBLE
                        binding.rvHistory.visibility = View.GONE
                    } else if (note.isNotBlank()) {
                        binding.tvEmptyHistory.text = note
                        binding.tvEmptyHistory.visibility = View.VISIBLE
                        binding.rvHistory.visibility = View.VISIBLE
                    } else {
                        binding.tvEmptyHistory.visibility = View.GONE
                        binding.rvHistory.visibility = View.VISIBLE
                    }
                } catch (_: Exception) {
                    binding.tvEmptyHistory.visibility = View.VISIBLE
                    binding.tvEmptyHistory.text = if (allTransactions.isNotEmpty())
                        "⚠️ Riwayat gagal dimuat ulang — daftar di bawah data lama/basi, bukan keadaan terbaru. Tarik untuk muat ulang."
                        else "Gagal memproses riwayat transaksi. Ini bukan berarti belum ada transaksi."
                    binding.rvHistory.visibility =
                        if (allTransactions.isNotEmpty()) View.VISIBLE else View.GONE
                }
            } else {
                binding.tvEmptyHistory.visibility = View.VISIBLE
                binding.tvEmptyHistory.text = if (allTransactions.isNotEmpty())
                    "⚠️ Gagal terhubung ke server — daftar di bawah data lama/basi, bukan keadaan terbaru. Tarik untuk muat ulang."
                    else "Gagal terhubung ke server. Ini bukan berarti belum ada transaksi."
                binding.rvHistory.visibility =
                    if (allTransactions.isNotEmpty()) View.VISIBLE else View.GONE
            }
        }
    }

    private fun showTransactionDetailDialog(tx: JSONObject) {
        val ctx = context ?: return
        val type = cleanTx(tx, "type").lowercase()
        val amount = txAmount(tx)
        val fee = net.gobes.billing.util.JsonRows.strictLong(tx, "fee")?.takeIf { it >= 0 }
        val note = cleanTx(tx, "note")
        val date = cleanTx(tx, "created_at")
        val vCode = cleanTx(tx, "voucher_code")
        // Password hilang = belum terbaca, tidak ditebak = kode.
        val vPass = cleanTx(tx, "voucher_password")
        val digiSku = cleanTx(tx, "digi_sku")
        val digiTarget = cleanTx(tx, "digi_target")
        val digiSn = cleanTx(tx, "digi_sn")
        val digiStatus = cleanTx(tx, "digi_status")

        val fmt = NumberFormat.getNumberInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }

        val scroll = android.widget.ScrollView(ctx).apply {
            isFillViewport = true
        }

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 16, 24, 10)
        }
        scroll.addView(layout)

        val txStatus = cleanTx(tx, "status").lowercase()
        val isPending = digiStatus.equals("pending", true) || digiStatus.equals("process", true) ||
            txStatus in setOf("pending", "processing")
        val isFailed = digiStatus.equals("failed", true) ||
            txStatus in setOf("failed", "rejected", "cancelled", "canceled", "refunded")
        val isSuccess = !isPending && !isFailed &&
            txStatus in setOf("success", "completed", "paid", "approved", "lunas")

        // 1. Status & Type Header Banner
        val headerCard = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER_VERTICAL
            setBackgroundColor(
                if (isPending) android.graphics.Color.parseColor("#854D0E") // Dark Yellow
                else if (isFailed) android.graphics.Color.parseColor("#991B1B") // Dark Red
                else android.graphics.Color.parseColor("#1E293B")
            )
            setPaddingDp(16, 12, 16, 12)
        }
        val tvType = TextView(ctx).apply {
            text = "📄 ${formatTypeLabel(type).uppercase()}"
            setTextColor(android.graphics.Color.WHITE)
            textSize = 13.5f
            typeface = android.graphics.Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val tvStatus = TextView(ctx).apply {
            text = if (isPending) "MENUNGGU" else if (isFailed) "GAGAL" else if (isSuccess) "SUKSES" else "STATUS BELUM TERBACA"
            setTextColor(
                if (isPending) android.graphics.Color.parseColor("#FACC15")
                else if (isFailed) android.graphics.Color.parseColor("#F87171")
                else android.graphics.Color.parseColor("#4ADE80")
            )
            textSize = 12f
            typeface = android.graphics.Typeface.DEFAULT_BOLD
        }
        headerCard.addView(tvType)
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
                setMarginsDp(0, 8, 0, 8)
            }
        }

        fun addRow(label: String, value: String, color: Int = android.graphics.Color.WHITE, isBold: Boolean = false, sizeSp: Float = 13.5f) {
            val row = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                setPaddingDp(0, 4, 0, 4)
            }
            val tvL = TextView(ctx).apply {
                text = label
                setTextColor(android.graphics.Color.parseColor("#94A3B8")) // Slate 400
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

        addRow("Waktu Transaksi", net.gobes.billing.util.formatTanggalId(cleanTx(date)), android.graphics.Color.parseColor("#CBD5E1"))
        addRow(if (type == "topup") "Saldo Masuk" else "Potong Saldo",
            amount?.let { "Rp " + fmt.format(it) } ?: "nominal belum terbaca",
            android.graphics.Color.parseColor("#4ADE80"), true, 16f)
        val sellAmt = net.gobes.billing.util.JsonRows.strictMoney(tx, "amount_sell")
        if (sellAmt != null && sellAmt > 0 && sellAmt != amount)
            addRow(if (type == "invoice_payment") "Nominal Tagihan" else "Harga Jual",
                "Rp " + fmt.format(sellAmt))
        val profileName = cleanTx(tx, "profile_name")
        if (profileName.isNotBlank()) addRow("Paket Voucher", profileName)
        if (fee != null && fee > 0) {
            addRow("Keuntungan / Komisi", "Rp " + fmt.format(fee), android.graphics.Color.parseColor("#38BDF8"), true, 14f)
        }

        // Voucher Specific Highlight
        if (vCode.isNotEmpty()) {
            val vBox = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setBackgroundColor(android.graphics.Color.parseColor("#0F172A"))
                setPaddingDp(14, 10, 14, 10)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    setMarginsDp(0, 8, 0, 4)
                }
            }
            val tvVLabel = TextView(ctx).apply {
                text = "KREDENSIAL VOUCHER HOTSPOT:"
                setTextColor(android.graphics.Color.parseColor("#94A3B8"))
                textSize = 11f
            }
            val tvVCode = TextView(ctx).apply {
                text = "KODE / USER : $vCode"
                setTextColor(android.graphics.Color.parseColor("#FACC15")) // Bright Yellow Gold
                textSize = 16f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
                letterSpacing = 0.04f
            }
            val tvVPass = TextView(ctx).apply {
                text = if (vPass.isEmpty()) "PASSWORD    : belum terbaca" else "PASSWORD    : $vPass"
                setTextColor(android.graphics.Color.WHITE)
                textSize = 14f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
            }
            vBox.addView(tvVLabel)
            vBox.addView(tvVCode)
            vBox.addView(tvVPass)
            detailsCard.addView(vBox)
        }

        // Detail produk digital historis
        if (digiSku.isNotEmpty()) {
            addRow("Produk / SKU", digiSku, android.graphics.Color.WHITE, true)
            if (digiTarget.isNotEmpty()) addRow("Nomor Tujuan", digiTarget, android.graphics.Color.parseColor("#38BDF8"), true, 15f)
            if (digiSn.isNotEmpty() && digiSn != "-") {
                val snBox = LinearLayout(ctx).apply {
                    orientation = LinearLayout.VERTICAL
                    setBackgroundColor(android.graphics.Color.parseColor("#0F172A"))
                    setPaddingDp(12, 8, 12, 8)
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply {
                        setMarginsDp(0, 6, 0, 4)
                    }
                }
                val tvSnLabel = TextView(ctx).apply {
                    text = "Serial Number (SN) / Token:"
                    setTextColor(android.graphics.Color.parseColor("#94A3B8"))
                    textSize = 11f
                }
                val tvSnVal = TextView(ctx).apply {
                    text = digiSn
                    setTextColor(android.graphics.Color.parseColor("#FACC15")) // Bright Gold
                    textSize = 15f
                    typeface = android.graphics.Typeface.DEFAULT_BOLD
                    letterSpacing = 0.04f
                }
                snBox.addView(tvSnLabel)
                snBox.addView(tvSnVal)
                detailsCard.addView(snBox)
            }
            if (digiStatus.isNotEmpty()) {
                val statColor = if (isPending) android.graphics.Color.parseColor("#FACC15")
                                else if (isFailed) android.graphics.Color.parseColor("#F87171")
                                else if (isSuccess) android.graphics.Color.parseColor("#4ADE80")
                                else android.graphics.Color.parseColor("#94A3B8")
                addRow("Status Operator",
                    net.gobes.billing.util.JsonRows.statusLabelId(digiStatus)
                        .uppercase(), statColor, true)
            }
        }

        if (note.isNotEmpty() && note != "-") {
            addRow("Keterangan", note, android.graphics.Color.parseColor("#94A3B8"), false, 12.5f)
        }

        layout.addView(detailsCard)

        // Bagikan seller: hanya penjualan voucher tercatat milik
        // seller sendiri (riwayat terikat akun seller; nomor
        // pembeli tidak tersimpan dan status sudah/belum
        // terpakai tidak ada di payload riwayat, jadi hanya
        // peringatan umum kode lama — status tidak dikarang).
        // Baris voucher_sale tercatat = penjualan jadi; status
        // gagal/menunggu yang terbaca tetap ditolak.
        val isVoucherSale = type == "voucher_sale" && vCode.isNotBlank() &&
            vPass.isNotBlank() && !isPending && !isFailed
        if (isVoucherSale) {
            layout.addView(TextView(ctx).apply {
                text = "⚠️ Ini kode dari riwayat lama: status sudah/belum " +
                    "terpakai tidak tercatat di riwayat. Periksa dulu lewat " +
                    "Cari Kode sebelum mengirim ke pembeli agar tidak " +
                    "mengirim kode yang sudah terpakai."
                setTextColor(android.graphics.Color.parseColor("#FBBF24"))
                textSize = 12f
                setPaddingDp(0, 6, 0, 8)
            })
            val sellPriceText = sellAmt?.takeIf { it > 0 }
                ?.let { "Rp " + fmt.format(it) } ?: ""
            val validityText = cleanTx(tx, "validity_label")
                .ifBlank { cleanTx(tx, "validity") }
            val btnCopy = Button(ctx, null,
                com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                text = "📋 Salin Nama pengguna & Kata sandi"
                setOnClickListener {
                    val clip = ClipData.newPlainText("Voucher",
                        "Pengguna: $vCode\nKata sandi: $vPass" +
                        (if (profileName.isNotBlank()) "\nPaket: $profileName" else ""))
                    val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE)
                        as ClipboardManager
                    cm.setPrimaryClip(clip)
                    Toast.makeText(ctx,
                        "Nama pengguna & kata sandi voucher disalin.",
                        Toast.LENGTH_SHORT).show()
                }
            }
            layout.addView(btnCopy)
            val btnShareWa = Button(ctx, null,
                com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                text = "💬 Bagikan ke Nomor Pembeli"
                setOnClickListener {
                    showShareVoucherPhoneDialog(vCode, vPass, profileName,
                        validityText, sellPriceText,
                        cleanTx(tx, "agent_name"))
                }
            }
            layout.addView(btnShareWa)
        }

        var dialog: AlertDialog? = null

        dialog = AlertDialog.Builder(ctx)
            .setTitle("🔍 Detail Transaksi & Cetak Ulang")
            .setView(scroll)
            .setPositiveButton("🖨️ Cetak Struk Ulang (Bluetooth)") { _, _ ->
                reprintTransactionBluetooth(tx)
            }
            .setNegativeButton("Tutup", null)
            .create()
        dialog?.setOnShowListener {
            dialog?.let { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        }
        dialog?.show()
    }

    private fun reprintTransactionBluetooth(tx: JSONObject) {
        // Cetak ulang aman: hanya transaksi sukses dikenal dengan
        // nominal+tipe terbaca; status asing/hilang tidak dicetak
        // sebagai SUKSES/LUNAS.
        val txStatus = cleanTx(tx, "status").lowercase()
        if (txStatus !in setOf("success", "completed", "paid", "approved", "lunas")) {
            Toast.makeText(context,
                "Status transaksi belum terbaca/belum sukses; struk tidak dicetak ulang.",
                Toast.LENGTH_LONG).show()
            return
        }
        if (txAmount(tx) == null || cleanTx(tx, "type").isBlank()) {
            Toast.makeText(context,
                "Nominal/tipe transaksi belum terbaca; cetak ulang dibatalkan.",
                Toast.LENGTH_LONG).show()
            return
        }
        val digiSt = cleanTx(tx, "digi_status").lowercase()
        if (digiSt == "pending" || digiSt == "process" || digiSt == "failed") {
            Toast.makeText(context,
                "Transaksi masih ${if (digiSt == "failed") "gagal" else "menunggu"}; struk LUNAS tidak dicetak.",
                Toast.LENGTH_LONG).show()
            return
        }
        val session = CustomerApplication.sessionManager
        val mac = session.getPrinterMac()
        if (mac.isEmpty()) {
            Toast.makeText(context, "Printer bluetooth belum dipilih. Silakan atur printer terlebih dahulu.", Toast.LENGTH_SHORT).show()
            return
        }

        val type = cleanTx(tx, "type").lowercase()
        val amount = txAmount(tx)
        val note = cleanTx(tx, "note")
        val date = cleanTx(tx, "created_at")
        val vCode = cleanTx(tx, "voucher_code")
        // Password hilang = belum terbaca, tidak ditebak = kode.
        val vPass = cleanTx(tx, "voucher_password")
        val digiSku = cleanTx(tx, "digi_sku")
        val digiTarget = cleanTx(tx, "digi_target")
        val digiSn = cleanTx(tx, "digi_sn")

        val fmt = amount?.let { NumberFormat.getNumberInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(it) }

        val lines = mutableListOf<String>()
        lines.add(BluetoothPrinterHelper.centerText("================================"))
        lines.add(BluetoothPrinterHelper.centerText(session.getIspName()))
        lines.add(BluetoothPrinterHelper.centerText("STRUK TRANSAKSI RESMI"))
        lines.add(BluetoothPrinterHelper.centerText("================================"))
        lines.add("Tipe      : " + formatTypeLabel(type))
        lines.add("Waktu     : " + net.gobes.billing.util.formatTanggalId(cleanTx(date)))
        lines.add("--------------------------------")

        if (vCode.isNotEmpty()) {
            lines.add("USERNAME  : $vCode")
            if (vPass.isEmpty()) {
                Toast.makeText(context, "Kata sandi voucher belum terbaca — cetak ulang dibatalkan agar tidak mencetak kredensial tebakan.", Toast.LENGTH_LONG).show()
                return
            }
            lines.add("PASSWORD  : $vPass")
        }
        if (digiSku.isNotEmpty()) {
            lines.add("Produk    : $digiSku")
            lines.add("Tujuan    : $digiTarget")
            if (digiSn.isNotEmpty() && digiSn != "-") lines.add("SN        : $digiSn")
        }

        lines.add("Keterangan: " + note.ifBlank { "-" })
        lines.add("--------------------------------")
        lines.add(if (fmt != null) "Total     : Rp $fmt" else "Total     : nominal belum terbaca")
        lines.add("Status    : SUKSES (salinan)")
        lines.add("================================")
        lines.add(BluetoothPrinterHelper.centerText("Terima kasih atas transaksi Anda!"))
        lines.add(BluetoothPrinterHelper.centerText("================================"))
        lines.add("\n\n")

        val appCtx = context?.applicationContext ?: return
        Toast.makeText(appCtx, "Mengirim struk ke printer…", Toast.LENGTH_SHORT).show()
        BluetoothPrinterHelper.printRawLines(appCtx, mac, lines) { ok, msg ->
            Toast.makeText(appCtx, if (ok) "✅ $msg" else "⚠️ $msg", Toast.LENGTH_LONG).show()
        }
    }

    /** Nominal riwayat = saldo yang benar-benar bergerak: amount_buy
     * (potongan saldo seller; topup amount_buy = saldo masuk).
     * amount_sell = harga jual/tagihan penuh, bukan potongan saldo. */
    private fun txAmount(tx: JSONObject): Long? {
        // Nominal hilang/null = belum terbaca, BUKAN Rp0. Nol asli
        // amount_buy jatuh ke amount_sell seperti sebelumnya.
        val buy = net.gobes.billing.util.JsonRows.strictLong(tx, "amount_buy")
            ?.takeIf { it >= 0 }
        if (buy != null && buy != 0L) return buy
        return net.gobes.billing.util.JsonRows.strictMoney(tx, "amount_sell") ?: buy
    }

    private fun cleanTx(v: String): String =
        v.trim().takeUnless { it.equals("null", true) || it == "-" } ?: ""

    /** String server ketat: angka/boolean/objek bukan teks. */
    private fun cleanTx(tx: JSONObject, key: String): String =
        net.gobes.billing.util.JsonRows.clean(tx, key)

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
        normalized.length in 10..15 && normalized.startsWith("628") &&
            normalized.all { it.isDigit() }

    /**
     * Bagikan voucher riwayat lewat WhatsApp seller sendiri.
     * Format pesan AliJaya + SSID gobes.net.wifi.id + cara
     * login singkat; baris kosong (mis. masa aktif tidak ada
     * di payload riwayat) tidak dikarang/ditampilkan.
     */
    private fun openWhatsAppVoucher(phone: String, code: String, pass: String,
        profile: String, validity: String, price: String, agentName: String) {
        try {
            val p = normalizeBuyerPhone(phone)
            val msg = buildString {
                append("🎫 *VOUCHER HOTSPOT INTERNET*\n\n")
                if (profile.isNotBlank()) append("📦 *Paket:* $profile\n")
                if (validity.isNotBlank()) append("⏱️ *Masa Aktif:* $validity\n")
                append("👤 *Nama pengguna:* `$code`\n")
                append("🔑 *Kata sandi:* `$pass`\n")
                if (price.isNotBlank()) append("💰 *Harga:* $price\n")
                append("\n📶 *WiFi (SSID):* gobes.net.wifi.id\n")
                append("Cara login: sambungkan HP ke WiFi *gobes.net.wifi.id*, " +
                    "buka halaman login hotspot, lalu masukkan Nama pengguna & Kata sandi di atas.\n\n")
                append("Simpan voucher ini untuk masuk di WiFi. " +
                    "Terima kasih telah membeli di Agen " +
                    agentName.ifBlank { "Resmi" } + ".")
            }
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(
                "https://wa.me/$p?text=" + Uri.encode(
                    net.gobes.billing.util.SapaanPelanggan.ensure("", msg, "voucher"))))
            startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(context, "Tidak dapat membuka aplikasi WhatsApp",
                Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * Isian nomor pembeli + validasi + konfirmasi nomor
     * tujuan sebelum WhatsApp dibuka, dengan peringatan kode
     * lama (status terpakai tidak tercatat di riwayat).
     */
    private fun showShareVoucherPhoneDialog(code: String, pass: String,
        profile: String, validity: String, price: String, agentName: String) {
        val ctx = context ?: return
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 16, 24, 8)
        }
        layout.addView(TextView(ctx).apply {
            text = "⚠️ Kode dari riwayat lama: status sudah/belum terpakai " +
                "tidak tercatat di riwayat. Periksa dulu lewat Cari Kode " +
                "sebelum mengirim.\n\nMasukkan nomor WhatsApp pembeli; " +
                "voucher dibuka di WhatsApp Anda sendiri."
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
                            validity, price, agentName)
                    }
                    .setNegativeButton("Batal", null)
                    .show()
                    .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
            }
        }
        dialog.show()
    }

    private fun formatTypeLabel(type: String): String {
        return when (type.lowercase()) {
            "voucher_sale" -> "VOUCHER HOTSPOT"
            "pulsa" -> "PRODUK DIGITAL (RIWAYAT)"
            "invoice", "bill_payment", "invoice_payment" -> "BAYAR TAGIHAN"
            "topup" -> "TOP UP SALDO"
            "adjustment", "balance_adjustment" -> "PENYESUAIAN SALDO"
            "refund" -> "PENGEMBALIAN SALDO"
            else -> "JENIS BELUM TERBACA"
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }

    inner class AgentTxAdapter(
        private val list: List<JSONObject>,
        private val onItemClick: (JSONObject) -> Unit
    ) : RecyclerView.Adapter<AgentTxAdapter.VH>() {

        inner class VH(val b: ItemAgentTransactionBinding) : RecyclerView.ViewHolder(b.root)

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
            val b = ItemAgentTransactionBinding.inflate(LayoutInflater.from(parent.context), parent, false)
            return VH(b)
        }

        override fun onBindViewHolder(holder: VH, position: Int) {
            val tx = list[position]
            val type = cleanTx(tx, "type").lowercase()
            val amount = txAmount(tx)
            val date = cleanTx(tx, "created_at")
            val note = cleanTx(tx, "note")
            val balAfter = net.gobes.billing.util.JsonRows.strictBalance(tx, "balance_after")

            val fmt = NumberFormat.getNumberInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }

            holder.b.tvTxBadge.text = formatTypeLabel(type)
            holder.b.tvTxDate.text = net.gobes.billing.util.formatTanggalId(cleanTx(date))
            holder.b.tvTxTitle.text = cleanTx(note).ifBlank {
                cleanTx(tx, "profile_name")
                    .ifBlank { cleanTx(tx, "customer_name")
                        .ifBlank { formatTypeLabel(type) } }
            }
            val statusLabel = cleanTx(tx, "status_label")
                .ifBlank { net.gobes.billing.util.JsonRows
                    .statusLabelId(cleanTx(tx, "status")) }
            holder.b.tvTxSubtitle.text =
                (balAfter?.let { "Sisa Saldo: Rp ${fmt.format(it)}" } ?: "Sisa Saldo: belum terbaca") +
                " • $statusLabel"

            val delta = net.gobes.billing.util.JsonRows.strictLong(tx, "delta")
            when {
                delta == null -> {
                    holder.b.tvTxAmount.text = "perubahan belum terbaca"
                    holder.b.tvTxAmount.setTextColor(
                        ContextCompat.getColor(holder.itemView.context, R.color.text_muted))
                }
                delta > 0 -> {
                    holder.b.tvTxAmount.text = "+ Rp ${fmt.format(delta)}"
                    holder.b.tvTxAmount.setTextColor(
                        ContextCompat.getColor(holder.itemView.context, R.color.success))
                }
                delta < 0 -> {
                    holder.b.tvTxAmount.text = "- Rp ${fmt.format(-delta)}"
                    holder.b.tvTxAmount.setTextColor(
                        ContextCompat.getColor(holder.itemView.context, R.color.danger))
                }
                else -> {
                    holder.b.tvTxAmount.text = "Rp0 (tidak berubah)"
                    holder.b.tvTxAmount.setTextColor(
                        ContextCompat.getColor(holder.itemView.context, R.color.text_muted))
                }
            }

            holder.b.btnTxPrint.setOnClickListener {
                onItemClick(tx)
            }

            holder.itemView.setOnClickListener {
                onItemClick(tx)
            }
        }

        override fun getItemCount() = list.size
    }
}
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
                .setMessage("Apakah Anda yakin ingin logout dari akun Agen?")
                .setPositiveButton("Ya, Logout") { _, _ ->
                    CustomerApplication.sessionManager.logout()
                    val intent = Intent(requireContext(), LoginActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                    }
                    startActivity(intent)
                    activity?.finish()
                }
                .setNegativeButton("Batal", null)
                .show()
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
            binding.tvHistoryPrinterName.text = "Belum Terkoneksi (Klik Setup untuk memilih printer)"
            binding.tvHistoryPrinterName.setTextColor(ContextCompat.getColor(requireContext(), R.color.text_muted))
        }
    }

    private fun loadTransactions() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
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

            binding.swipeRefresh.isRefreshing = false

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    val arr = json.optJSONArray("data") ?: JSONArray()
                    allTransactions.clear()
                    for (i in 0 until arr.length()) {
                        allTransactions.add(arr.getJSONObject(i))
                    }

                    adapter.notifyDataSetChanged()

                    if (allTransactions.isEmpty()) {
                        binding.tvEmptyHistory.visibility = View.VISIBLE
                        binding.rvHistory.visibility = View.GONE
                    } else {
                        binding.tvEmptyHistory.visibility = View.GONE
                        binding.rvHistory.visibility = View.VISIBLE
                    }
                } catch (_: Exception) {
                    binding.tvEmptyHistory.visibility = View.VISIBLE
                    binding.tvEmptyHistory.text = "Gagal memproses riwayat transaksi"
                }
            } else {
                binding.tvEmptyHistory.visibility = View.VISIBLE
                binding.tvEmptyHistory.text = "Gagal terhubung ke server"
            }
        }
    }

    private fun showTransactionDetailDialog(tx: JSONObject) {
        val ctx = context ?: return
        val type = tx.optString("type", "voucher_sale")
        val amount = txAmount(tx)
        val fee = tx.optLong("fee", 0)
        val note = cleanTx(tx.optString("note", ""))
        val date = tx.optString("created_at", "-")
        val vCode = cleanTx(tx.optString("voucher_code", ""))
        val vPass = cleanTx(tx.optString("voucher_password", "")).ifBlank { vCode }
        val digiSku = cleanTx(tx.optString("digi_sku", ""))
        val digiTarget = cleanTx(tx.optString("digi_target", ""))
        val digiSn = cleanTx(tx.optString("digi_sn", ""))
        val digiStatus = cleanTx(tx.optString("digi_status", ""))

        val fmt = NumberFormat.getNumberInstance(Locale("id", "ID"))

        val scroll = android.widget.ScrollView(ctx).apply {
            isFillViewport = true
        }

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(36, 16, 36, 10)
        }
        scroll.addView(layout)

        val isPending = digiStatus.equals("pending", true) || digiStatus.equals("process", true)
        val isFailed = digiStatus.equals("failed", true)

        // 1. Status & Type Header Banner
        val headerCard = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER_VERTICAL
            setBackgroundColor(
                if (isPending) android.graphics.Color.parseColor("#854D0E") // Dark Yellow
                else if (isFailed) android.graphics.Color.parseColor("#991B1B") // Dark Red
                else android.graphics.Color.parseColor("#1E293B")
            )
            setPadding(16, 12, 16, 12)
        }
        val tvType = TextView(ctx).apply {
            text = "📄 ${formatTypeLabel(type).uppercase()}"
            setTextColor(android.graphics.Color.WHITE)
            textSize = 13.5f
            typeface = android.graphics.Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val tvStatus = TextView(ctx).apply {
            text = if (isPending) "⏳ MENUNGGU" else if (isFailed) "❌ GAGAL" else "✅ SUKSES"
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
            setPadding(20, 14, 20, 14)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMargins(0, 8, 0, 8)
            }
        }

        fun addRow(label: String, value: String, color: Int = android.graphics.Color.WHITE, isBold: Boolean = false, sizeSp: Float = 13.5f) {
            val row = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(0, 4, 0, 4)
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

        addRow("Waktu Transaksi", cleanTx(date).ifBlank { "belum terbaca" }, android.graphics.Color.parseColor("#CBD5E1"))
        addRow(if (type == "topup") "Saldo Masuk" else "Potong Saldo",
            "Rp " + fmt.format(amount), android.graphics.Color.parseColor("#4ADE80"), true, 16f)
        val sellAmt = tx.optLong("amount_sell", 0)
        if (sellAmt > 0 && sellAmt != amount)
            addRow(if (type == "invoice_payment") "Nominal Tagihan" else "Harga Jual",
                "Rp " + fmt.format(sellAmt))
        val profileName = cleanTx(tx.optString("profile_name", ""))
        if (profileName.isNotBlank()) addRow("Paket Voucher", profileName)
        if (fee > 0) {
            addRow("Keuntungan / Fee", "Rp " + fmt.format(fee), android.graphics.Color.parseColor("#38BDF8"), true, 14f)
        }

        // Voucher Specific Highlight
        if (vCode.isNotEmpty()) {
            val vBox = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setBackgroundColor(android.graphics.Color.parseColor("#0F172A"))
                setPadding(14, 10, 14, 10)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    setMargins(0, 8, 0, 4)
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
                text = "PASSWORD    : $vPass"
                setTextColor(android.graphics.Color.WHITE)
                textSize = 14f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
            }
            vBox.addView(tvVLabel)
            vBox.addView(tvVCode)
            if (vPass.isNotEmpty() && vPass != vCode) vBox.addView(tvVPass)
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
                    setPadding(12, 8, 12, 8)
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply {
                        setMargins(0, 6, 0, 4)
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
                                else android.graphics.Color.parseColor("#4ADE80")
                addRow("Status Operator", digiStatus.uppercase(), statColor, true)
            }
        }

        if (note.isNotEmpty() && note != "-") {
            addRow("Keterangan", note, android.graphics.Color.parseColor("#94A3B8"), false, 12.5f)
        }

        layout.addView(detailsCard)

        var dialog: AlertDialog? = null

        dialog = AlertDialog.Builder(ctx)
            .setTitle("🔍 Detail Transaksi & Cetak Ulang")
            .setView(scroll)
            .setPositiveButton("🖨️ Cetak Struk Ulang (Bluetooth)") { _, _ ->
                reprintTransactionBluetooth(tx)
            }
            .setNegativeButton("Tutup", null)
            .show()
    }

    private fun reprintTransactionBluetooth(tx: JSONObject) {
        val digiSt = tx.optString("digi_status", "").lowercase()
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

        val type = tx.optString("type", "voucher_sale")
        val amount = txAmount(tx)
        val note = cleanTx(tx.optString("note", ""))
        val date = tx.optString("created_at", "-")
        val vCode = cleanTx(tx.optString("voucher_code", ""))
        val vPass = cleanTx(tx.optString("voucher_password", "")).ifBlank { vCode }
        val digiSku = cleanTx(tx.optString("digi_sku", ""))
        val digiTarget = cleanTx(tx.optString("digi_target", ""))
        val digiSn = cleanTx(tx.optString("digi_sn", ""))

        val fmt = NumberFormat.getNumberInstance(Locale("id", "ID")).format(amount)

        val lines = mutableListOf<String>()
        lines.add(BluetoothPrinterHelper.centerText("================================"))
        lines.add(BluetoothPrinterHelper.centerText(session.getIspName()))
        lines.add(BluetoothPrinterHelper.centerText("STRUK TRANSAKSI RESMI"))
        lines.add(BluetoothPrinterHelper.centerText("================================"))
        lines.add("Tipe      : " + formatTypeLabel(type))
        lines.add("Waktu     : " + cleanTx(date).ifBlank { "belum terbaca" })
        lines.add("--------------------------------")

        if (vCode.isNotEmpty()) {
            lines.add("USERNAME  : $vCode")
            lines.add("PASSWORD  : $vPass")
        }
        if (digiSku.isNotEmpty()) {
            lines.add("Produk    : $digiSku")
            lines.add("Tujuan    : $digiTarget")
            if (digiSn.isNotEmpty() && digiSn != "-") lines.add("SN        : $digiSn")
        }

        lines.add("Keterangan: " + note.ifBlank { "-" })
        lines.add("--------------------------------")
        lines.add("Total     : Rp $fmt")
        lines.add("Status    : SUKSES / LUNAS")
        lines.add("================================")
        lines.add(BluetoothPrinterHelper.centerText("Terima kasih atas transaksi Anda!"))
        lines.add(BluetoothPrinterHelper.centerText("================================"))
        lines.add("\n\n")

        BluetoothPrinterHelper.printRawLines(requireContext(), mac, lines)
        Toast.makeText(context, "Mencetak ulang struk ke printer...", Toast.LENGTH_SHORT).show()
    }

    /** Nominal riwayat = saldo yang benar-benar bergerak: amount_buy
     * (potongan saldo seller; topup amount_buy = saldo masuk).
     * amount_sell = harga jual/tagihan penuh, bukan potongan saldo. */
    private fun txAmount(tx: JSONObject): Long {
        val buy = if (tx.has("amount_buy") && !tx.isNull("amount_buy"))
            tx.optLong("amount_buy") else 0L
        if (buy != 0L) return buy
        return tx.optLong("amount_sell", 0)
    }

    private fun cleanTx(v: String): String =
        v.trim().takeUnless { it.equals("null", true) || it == "-" } ?: ""

    private fun formatTypeLabel(type: String): String {
        return when (type.lowercase()) {
            "voucher_sale" -> "VOUCHER HOTSPOT"
            "pulsa" -> "PRODUK DIGITAL (RIWAYAT)"
            "invoice", "bill_payment", "invoice_payment" -> "BAYAR TAGIHAN"
            "topup" -> "TOP UP SALDO"
            "adjustment", "balance_adjustment" -> "PENYESUAIAN SALDO"
            "refund" -> "PENGEMBALIAN SALDO"
            else -> "TRANSAKSI SALDO"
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
            val type = tx.optString("type", "voucher_sale")
            val amount = txAmount(tx)
            val date = tx.optString("created_at", "-")
            val note = tx.optString("note", "-")
            val balAfter = if (tx.has("balance_after") && !tx.isNull("balance_after"))
                tx.optLong("balance_after") else null

            val fmt = NumberFormat.getNumberInstance(Locale("id", "ID"))

            holder.b.tvTxBadge.text = formatTypeLabel(type)
            holder.b.tvTxDate.text = cleanTx(date).ifBlank { "waktu belum terbaca" }
            holder.b.tvTxTitle.text = cleanTx(note).ifBlank {
                cleanTx(tx.optString("profile_name", ""))
                    .ifBlank { cleanTx(tx.optString("customer_name", ""))
                        .ifBlank { formatTypeLabel(type) } }
            }
            holder.b.tvTxSubtitle.text = balAfter?.let { "Sisa Saldo: Rp ${fmt.format(it)}" } ?: "Sisa Saldo: belum terbaca"

            if (type == "topup") {
                holder.b.tvTxAmount.text = "+ Rp ${fmt.format(amount)}"
                holder.b.tvTxAmount.setTextColor(ContextCompat.getColor(holder.itemView.context, R.color.success))
            } else {
                holder.b.tvTxAmount.text = "- Rp ${fmt.format(amount)}"
                holder.b.tvTxAmount.setTextColor(ContextCompat.getColor(holder.itemView.context, R.color.danger))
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
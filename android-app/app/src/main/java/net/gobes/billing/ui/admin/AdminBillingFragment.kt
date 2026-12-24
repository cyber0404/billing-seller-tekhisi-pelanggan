package net.gobes.billing.ui.admin

import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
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
import net.gobes.billing.databinding.FragmentAdminBillingBinding
import net.gobes.billing.databinding.ItemAdminBillingCustomerBinding
import net.gobes.billing.databinding.ItemAdminBillingHistoryBinding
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

class AdminBillingFragment : Fragment() {
    private var _binding: FragmentAdminBillingBinding? = null
    private val binding get() = _binding!!

    private var allCustomers = mutableListOf<JSONObject>()
    private var paidInvoices = mutableListOf<JSONObject>()
    private var activeFilter = "all" // all, unpaid, isolated, deferred, history
    private val billingAdapter = BillingAdapter()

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
        _binding = FragmentAdminBillingBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        binding.swipeRefresh.setOnRefreshListener {
            if (activeFilter == "history") {
                loadPaidInvoices(binding.etSearch.text.toString().trim())
            } else {
                loadCustomers(binding.etSearch.text.toString().trim())
            }
        }

        binding.btnSearch.setOnClickListener {
            if (activeFilter == "history") {
                loadPaidInvoices(binding.etSearch.text.toString().trim())
            } else {
                loadCustomers(binding.etSearch.text.toString().trim())
            }
        }

        // RecyclerView dengan tinggi item wrap_content; animator dimatikan
        // agar perubahan data tidak menganimasikan kartu menimpa kartu lain.
        binding.rvBilling.layoutManager = LinearLayoutManager(requireContext())
        binding.rvBilling.adapter = billingAdapter
        binding.rvBilling.itemAnimator = null
        binding.rvBilling.setHasFixedSize(false)

        updatePrinterBadge()
        setupFilterChips()
        loadCustomers()
    }

    private fun updatePrinterBadge() {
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

    private fun setupFilterChips() {
        binding.chipAll.setOnClickListener {
            activeFilter = "all"
            updateChipStyles()
            renderCustomers()
        }
        binding.chipUnpaid.setOnClickListener {
            activeFilter = "unpaid"
            updateChipStyles()
            renderCustomers()
        }
        binding.chipIsolated.setOnClickListener {
            activeFilter = "isolated"
            updateChipStyles()
            renderCustomers()
        }
        binding.chipDeferred.setOnClickListener {
            activeFilter = "deferred"
            updateChipStyles()
            renderCustomers()
        }
        binding.chipPaidHistory.setOnClickListener {
            activeFilter = "history"
            updateChipStyles()
            loadPaidInvoices(binding.etSearch.text.toString().trim())
        }
    }

    private fun updateChipStyles() {
        binding.chipAll.alpha = if (activeFilter == "all") 1.0f else 0.6f
        binding.chipUnpaid.alpha = if (activeFilter == "unpaid") 1.0f else 0.6f
        binding.chipIsolated.alpha = if (activeFilter == "isolated") 1.0f else 0.6f
        binding.chipDeferred.alpha = if (activeFilter == "deferred") 1.0f else 0.6f
        binding.chipPaidHistory.alpha = if (activeFilter == "history") 1.0f else 0.6f
    }

    private var loadSeq = 0
    private fun loadCustomers(search: String = "") {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++loadSeq
        binding.swipeRefresh.isRefreshing = true
        binding.pbLoading.visibility = View.VISIBLE
        binding.tvEmpty.visibility = View.GONE

        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/customers?search=${android.net.Uri.encode(search)}"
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
                    if (json.optBoolean("success", true) == false) {
                        binding.tvEmpty.text = "Daftar pelanggan gagal dimuat: " +
                            (json.optString("message").takeIf { it.isNotBlank() } ?: "server menolak.")
                        binding.tvEmpty.visibility = View.VISIBLE
                        return@launch
                    }
                    val arr = json.optJSONArray("data") ?: JSONArray()
                    allCustomers.clear()
                    for (i in 0 until arr.length()) {
                        allCustomers.add(arr.getJSONObject(i))
                    }
                    renderCustomers()
                    return@launch
                } catch (_: Exception) {}
            }

            binding.tvEmpty.text = "Gagal memuat daftar pelanggan. Periksa koneksi lalu tarik untuk muat ulang."
            binding.tvEmpty.visibility = View.VISIBLE
        }
    }

    private fun loadPaidInvoices(search: String = "") {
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
                    if (json.optBoolean("success", true) == false) {
                        binding.tvEmpty.text = "Riwayat lunas gagal dimuat: " +
                            (json.optString("message").takeIf { it.isNotBlank() } ?: "server menolak.")
                        binding.tvEmpty.visibility = View.VISIBLE
                        return@launch
                    }
                    val arr = json.optJSONArray("data") ?: JSONArray()
                    paidInvoices.clear()
                    for (i in 0 until arr.length()) {
                        paidInvoices.add(arr.getJSONObject(i))
                    }
                    renderPaidHistory()
                    return@launch
                } catch (_: Exception) {}
            }

            binding.tvEmpty.text = "Gagal memuat riwayat lunas. Periksa koneksi lalu tarik untuk muat ulang."
            binding.tvEmpty.visibility = View.VISIBLE
        }
    }

    private fun renderCustomers() {
        val filtered = allCustomers.filter { c ->
            val status = c.optString("status", "active").lowercase()
            val unpaidCount = c.optInt("unpaid_count", 0)

            when (activeFilter) {
                "unpaid" -> unpaidCount > 0
                "isolated" -> status == "suspended" || status == "isolated"
                "deferred" -> status == "ditangguhkan" || status == "deferred"
                else -> true
            }
        }

        billingAdapter.submit(filtered, history = false)
        binding.tvEmpty.text = "Tidak ada data"
        binding.tvEmpty.visibility = if (filtered.isEmpty()) View.VISIBLE else View.GONE
    }

    private fun renderPaidHistory() {
        billingAdapter.submit(paidInvoices, history = true)
        binding.tvEmpty.text = "Belum ada riwayat tagihan lunas"
        binding.tvEmpty.visibility = if (paidInvoices.isEmpty()) View.VISIBLE else View.GONE
    }

    /**
     * Adapter daftar Billing. Setiap bind mengatur ulang teks, warna,
     * visibilitas tombol, dan listener agar view hasil recycle tidak
     * menampilkan sisa data pelanggan sebelumnya.
     */
    private inner class BillingAdapter : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        private var items: List<JSONObject> = emptyList()
        private var history: Boolean = false

        fun submit(newItems: List<JSONObject>, history: Boolean) {
            items = newItems
            this.history = history
            notifyDataSetChanged()
        }

        override fun getItemViewType(position: Int): Int = if (history) 1 else 0

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
            val inflater = LayoutInflater.from(parent.context)
            return if (viewType == 1) {
                HistoryHolder(ItemAdminBillingHistoryBinding.inflate(inflater, parent, false))
            } else {
                CustomerHolder(ItemAdminBillingCustomerBinding.inflate(inflater, parent, false))
            }
        }

        override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
            val item = items[position]
            if (holder is HistoryHolder) holder.bind(item) else (holder as CustomerHolder).bind(item)
        }

        override fun getItemCount(): Int = items.size

        private inner class CustomerHolder(
            private val itemBinding: ItemAdminBillingCustomerBinding
        ) : RecyclerView.ViewHolder(itemBinding.root) {

            fun bind(c: JSONObject) {
                val ctx = itemBinding.root.context
                val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID"))
                val cId = c.optInt("id")
                val name = AdminCrud.clean(c, "name", "Pelanggan")
                val phone = AdminCrud.clean(c, "phone", "-")
                val pppoe = AdminCrud.clean(c, "pppoe_username", "-")
                val status = c.optString("status", "active").lowercase()
                val pkgName = AdminCrud.clean(c, "package_name", "Paket Internet")
                val pkgPrice = c.optDouble("package_price", 0.0)
                val balance = c.optDouble("balance", 0.0)
                val unpaidCount = c.optInt("unpaid_count", 0)
                val unpaidInvId = c.optInt("oldest_unpaid_invoice_id", 0).takeIf { it > 0 } ?: c.optInt("latest_unpaid_invoice_id", 0)
                val unpaidAmt = if (c.has("oldest_unpaid_amount") && !c.isNull("oldest_unpaid_amount")) c.optDouble("oldest_unpaid_amount", pkgPrice) else c.optDouble("latest_unpaid_amount", pkgPrice)
                val unpaidPeriod = c.optString("oldest_unpaid_period", "").trim().takeUnless { it.equals("null", true) || it == "-" }?.ifBlank { c.optString("latest_unpaid_period", "-") } ?: c.optString("latest_unpaid_period", "-")

                itemBinding.tvName.text = name
                when (status) {
                    "suspended", "isolated" -> {
                        itemBinding.tvBadge.text = "\uD83D\uDD34 TERISOLIR"
                        itemBinding.tvBadge.setTextColor(ContextCompat.getColor(ctx, R.color.danger))
                    }
                    "ditangguhkan", "deferred" -> {
                        itemBinding.tvBadge.text = "\uD83D\uDFE1 DITANGGUHKAN"
                        itemBinding.tvBadge.setTextColor(ContextCompat.getColor(ctx, R.color.warning))
                    }
                    else -> {
                        itemBinding.tvBadge.text = "\uD83D\uDFE2 AKTIF"
                        itemBinding.tvBadge.setTextColor(ContextCompat.getColor(ctx, R.color.success))
                    }
                }

                itemBinding.tvDetails.text =
                    "\uD83D\uDC64 PPPoE: $pppoe | \uD83D\uDCF1 WA: $phone\n" +
                    "\uD83D\uDCE6 Paket: $pkgName (${fmt.format(pkgPrice)}) | \uD83D\uDCB0 Saldo: ${fmt.format(balance)}\n" +
                    if (unpaidCount > 0) "\u26A0\uFE0F Tunggakan: $unpaidCount bln (#INV-$unpaidInvId: ${fmt.format(unpaidAmt)})"
                    else "\u2705 Tagihan LUNAS"
                itemBinding.tvDetails.setTextColor(
                    ContextCompat.getColor(ctx, if (unpaidCount > 0) R.color.warning else R.color.text_muted)
                )

                val showPay = unpaidCount > 0 && unpaidInvId > 0
                itemBinding.btnPay.visibility = if (showPay) View.VISIBLE else View.GONE
                itemBinding.btnPay.setOnClickListener(
                    if (showPay) View.OnClickListener {
                        confirmPayInvoice(unpaidInvId, name, pkgName, unpaidAmt, unpaidPeriod)
                    } else null
                )

                itemBinding.btnTopup.setOnClickListener {
                    showCustomerTopupDialog(cId, name, balance)
                }

                val cashier = net.gobes.billing.util.RoleGuard.isCashier()
                val showIsolate = !cashier && status != "suspended" && status != "isolated"
                itemBinding.btnIsolate.visibility = if (showIsolate) View.VISIBLE else View.GONE
                itemBinding.btnIsolate.setOnClickListener(
                    if (showIsolate) View.OnClickListener {
                        confirmIsolateCustomer(cId, name)
                    } else null
                )

                itemBinding.btnDefer.visibility = if (cashier) View.GONE else View.VISIBLE
                itemBinding.btnDefer.setOnClickListener(
                    if (cashier) null else View.OnClickListener {
                        confirmUnisolateAndDefer(cId, name)
                    }
                )
            }
        }

        private inner class HistoryHolder(
            private val itemBinding: ItemAdminBillingHistoryBinding
        ) : RecyclerView.ViewHolder(itemBinding.root) {

            fun bind(inv: JSONObject) {
                val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID"))
                val invId = inv.optInt("id")
                val cName = AdminCrud.clean(inv, "customer_name", "Pelanggan")
                val phone = AdminCrud.clean(inv, "customer_phone", "-")
                val pkgName = AdminCrud.clean(inv, "package_name", "Langganan Internet")
                val amount = inv.optDouble("amount", 0.0)
                val period = "${inv.optInt("period_month")}/${inv.optInt("period_year")}"
                val paidAt = AdminCrud.clean(inv, "paid_at", "Lunas")
                val paidBy = AdminCrud.clean(inv, "paid_by_name", "Admin")

                itemBinding.tvTitle.text = "#INV-$invId • $cName"
                itemBinding.tvBadge.text = "\u2705 LUNAS"
                itemBinding.tvDetails.text =
                    "\uD83D\uDCB0 Jumlah: ${fmt.format(amount)} ($period)\n" +
                    "\uD83D\uDCE6 Paket: $pkgName | \uD83D\uDCF1 $phone\n" +
                    "\uD83D\uDCC5 Bayar: $paidAt ($paidBy)"
                itemBinding.btnReprint.setOnClickListener {
                    printBluetoothReceipt(
                        invoiceNumber = "#INV-$invId",
                        customerName = cName,
                        packageName = pkgName,
                        period = period,
                        amountFormatted = fmt.format(amount),
                        paymentDate = paidAt
                    )
                }
            }
        }
    }

    private fun confirmPayInvoice(invoiceId: Int, customerName: String, packageName: String, amount: Double, period: String) {
        val ctx = context ?: return
        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).format(amount)

        AlertDialog.Builder(ctx)
            .setTitle("💰 Validasi Bayar Tagihan")
            .setMessage("Validasi pelunasan tagihan berikut?\n\n• No. Tagihan: #INV-$invoiceId\n• Pelanggan: $customerName\n• Paket: $packageName\n• Periode: $period\n• Total: $fmt\n\nPilih mode pembayaran:")
            .setPositiveButton("🖨️ Bayar & Cetak") { _, _ ->
                processPayInvoice(invoiceId, customerName, packageName, fmt, period, shouldPrint = true)
            }
            .setNeutralButton("⚡ Bayar Saja (Hemat Kertas)") { _, _ ->
                processPayInvoice(invoiceId, customerName, packageName, fmt, period, shouldPrint = false)
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun processPayInvoice(invoiceId: Int, customerName: String, packageName: String, amountFormatted: String, period: String, shouldPrint: Boolean) {
        val ctx = context ?: return
        lifecycleScope.launch {
            Toast.makeText(ctx, "Memproses pembayaran...", Toast.LENGTH_SHORT).show()
            val url = "${getBaseUrl()}/api/customer/app/admin/pay-invoice"

            val bodyJson = JSONObject().apply {
                put("invoiceId", invoiceId)
            }.toString()

            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (json.optBoolean("success")) {
                        if (shouldPrint) {
                            // Cetak Struk Bluetooth Langsung
                            printBluetoothReceipt(
                                invoiceNumber = "#INV-$invoiceId",
                                customerName = customerName,
                                packageName = packageName,
                                period = period,
                                amountFormatted = amountFormatted,
                                paymentDate = "LUNAS"
                            )

                            AlertDialog.Builder(ctx)
                                .setTitle("✅ Pembayaran Berhasil")
                                .setMessage("Tagihan #INV-$invoiceId ($customerName) telah LUNAS!\n\nStruk dicetak ke printer Bluetooth dan bukti bayar dikirim ke WA pelanggan.")
                                .setPositiveButton("Selesai", null)
                                .setNeutralButton("🖨️ Cetak Lagi") { _, _ ->
                                    printBluetoothReceipt("#INV-$invoiceId", customerName, packageName, period, amountFormatted, "LUNAS")
                                }
                                .show()
                        } else {
                            // Mode Hemat Kertas: Tanpa Cetak Otomatis
                            AlertDialog.Builder(ctx)
                                .setTitle("✅ Pembayaran Berhasil")
                                .setMessage("Tagihan #INV-$invoiceId ($customerName) telah LUNAS!\n\nBukti pembayaran resmi telah dikirim ke WhatsApp pelanggan (Kertas thermal dihemat).")
                                .setPositiveButton("Selesai", null)
                                .setNeutralButton("🖨️ Cetak Struk (Jika Butuh)") { _, _ ->
                                    printBluetoothReceipt("#INV-$invoiceId", customerName, packageName, period, amountFormatted, "LUNAS")
                                }
                                .show()
                        }

                        loadCustomers(binding.etSearch.text.toString().trim())
                        return@launch
                    }
                } catch (_: Exception) {}
            }

            Toast.makeText(ctx, "Gagal memproses pembayaran tagihan", Toast.LENGTH_LONG).show()
        }
    }

    private fun printBluetoothReceipt(
        invoiceNumber: String,
        customerName: String,
        packageName: String,
        period: String,
        amountFormatted: String,
        paymentDate: String
    ) {
        val ctx = context ?: return
        val session = CustomerApplication.sessionManager
        val mac = session.getPrinterMac()
        if (mac.isEmpty()) {
            Toast.makeText(ctx, "Pilih printer Bluetooth di menu Pengaturan terlebih dahulu", Toast.LENGTH_LONG).show()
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
                collectorName = "Admin / Kasir",
                paymentDate = paymentDate
            )
            if (res.isSuccess) {
                Toast.makeText(ctx, "Struk berhasil dicetak!", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(ctx, "Gagal mencetak: ${res.exceptionOrNull()?.message}", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun confirmIsolateCustomer(customerId: Int, customerName: String) {
        val ctx = context ?: return
        AlertDialog.Builder(ctx)
            .setTitle(" Isolir Pelanggan")
            .setMessage("Apakah Anda yakin ingin mengisolir internet pelanggan \"$customerName\" di MikroTik?")
            .setPositiveButton("Ya, Isolir") { _, _ ->
                processIsolateCustomer(customerId)
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun processIsolateCustomer(customerId: Int) {
        val ctx = context ?: return
        lifecycleScope.launch {
            Toast.makeText(ctx, "Mengisolir di MikroTik...", Toast.LENGTH_SHORT).show()
            val url = "${getBaseUrl()}/api/customer/app/admin/isolate-customer"

            val bodyJson = JSONObject().apply {
                put("customerId", customerId)
            }.toString()

            val success = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = httpClient().newCall(req).execute()
                    resp.isSuccessful
                } catch (_: Exception) { false }
            }

            if (success) {
                Toast.makeText(ctx, " Pelanggan berhasil di-isolir!", Toast.LENGTH_LONG).show()
                loadCustomers(binding.etSearch.text.toString().trim())
            } else {
                Toast.makeText(ctx, "Gagal mengisolir pelanggan", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun confirmUnisolateAndDefer(customerId: Int, customerName: String) {
        val ctx = context ?: return
        AlertDialog.Builder(ctx)
            .setTitle(" Buka Isolir (Ditangguhkan)")
            .setMessage("Buka isolir untuk \"$customerName\" dan ubah status menjadi DITANGGUHKAN?\n\n Catatan Logika: Pelanggan akan kembali TERHUBUNG di MikroTik dan TIDAK AKAN di-isolir otomatis oleh cron penjadwalan harian walau tagihannya belum lunas.")
            .setPositiveButton("Buka & Tangguhkan") { _, _ ->
                processUnisolateAndDefer(customerId)
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun processUnisolateAndDefer(customerId: Int) {
        val ctx = context ?: return
        lifecycleScope.launch {
            Toast.makeText(ctx, "Membuka isolir & mengupdate status...", Toast.LENGTH_SHORT).show()
            val url = "${getBaseUrl()}/api/customer/app/admin/unisolate-customer"

            val bodyJson = JSONObject().apply {
                put("customerId", customerId)
                put("status", "ditangguhkan")
            }.toString()

            val success = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = httpClient().newCall(req).execute()
                    resp.isSuccessful
                } catch (_: Exception) { false }
            }

            if (success) {
                Toast.makeText(ctx, " Layanan dibuka & status DITANGGUHKAN (Bebas auto-isolir)!", Toast.LENGTH_LONG).show()
                loadCustomers(binding.etSearch.text.toString().trim())
            } else {
                Toast.makeText(ctx, "Gagal membuka isolir pelanggan", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun showCustomerTopupDialog(customerId: Int, customerName: String, currentBalance: Double) {
        val ctx = context ?: return
        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID"))

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 24, 48, 16)
        }

        val tvInfo = TextView(ctx).apply {
            text = "Pelanggan: $customerName\nSaldo Saat Ini: ${fmt.format(currentBalance)}"
            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
            textSize = 13.5f
            setTypeface(null, android.graphics.Typeface.BOLD)
            setPadding(0, 0, 0, 16)
        }
        layout.addView(tvInfo)

        // Radio Group: Tambah (+) vs Potong (-)
        val rgAction = RadioGroup(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 0, 0, 16)
        }
        val rbAdd = RadioButton(ctx).apply {
            text = "➕ Tambah Saldo"
            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
            textSize = 12f
            isChecked = true
        }
        val rbDeduct = RadioButton(ctx).apply {
            text = "➖ Potong Saldo"
            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
            textSize = 12f
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = 24 }
        }
        rgAction.addView(rbAdd)
        rgAction.addView(rbDeduct)
        layout.addView(rgAction)

        val tvLabelAmount = TextView(ctx).apply {
            text = "Nominal (Rp):"
            setTextColor(ContextCompat.getColor(ctx, R.color.accent))
            textSize = 12f
            setPadding(0, 0, 0, 6)
        }
        layout.addView(tvLabelAmount)

        val etAmount = EditText(ctx).apply {
            hint = "Contoh: 50000"
            inputType = android.text.InputType.TYPE_CLASS_NUMBER
            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
            setHintTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
            textSize = 15f
            background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field)
            setPadding(24, 20, 24, 20)
        }
        layout.addView(etAmount)

        // Quick amount preset chips
        val quickAmounts = listOf(10000, 20000, 50000, 100000, 200000, 500000)
        val chipsRow1 = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 12, 0, 6)
        }
        for (amt in quickAmounts.take(3)) {
            val btnChip = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = 6 }
                text = "${amt / 1000}k"
                textSize = 11f
                setTextColor(ContextCompat.getColor(ctx, R.color.accent))
                setOnClickListener { etAmount.setText(amt.toString()) }
            }
            chipsRow1.addView(btnChip)
        }
        layout.addView(chipsRow1)

        val chipsRow2 = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 0, 0, 14)
        }
        for (amt in quickAmounts.drop(3)) {
            val btnChip = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = 6 }
                text = "${amt / 1000}k"
                textSize = 11f
                setTextColor(ContextCompat.getColor(ctx, R.color.accent))
                setOnClickListener { etAmount.setText(amt.toString()) }
            }
            chipsRow2.addView(btnChip)
        }
        layout.addView(chipsRow2)

        val tvLabelNote = TextView(ctx).apply {
            text = "Keterangan / Catatan:"
            setTextColor(ContextCompat.getColor(ctx, R.color.accent))
            textSize = 12f
            setPadding(0, 0, 0, 6)
        }
        layout.addView(tvLabelNote)

        val etNote = EditText(ctx).apply {
            hint = "Cth: Deposit Tunai di Loket"
            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
            setHintTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
            textSize = 13.5f
            background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field)
            setPadding(24, 20, 24, 20)
        }
        layout.addView(etNote)

        val cbWa = CheckBox(ctx).apply {
            text = "Kirim Notifikasi WhatsApp ke Pelanggan"
            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
            textSize = 12f
            isChecked = true
            setPadding(8, 12, 0, 0)
        }
        layout.addView(cbWa)

        AlertDialog.Builder(ctx)
            .setTitle("💰 Kelola Saldo Pelanggan")
            .setView(layout)
            .setPositiveButton("Simpan Transaksi") { _, _ ->
                val amountStr = etAmount.text.toString().trim()
                val amount = amountStr.toDoubleOrNull() ?: 0.0
                if (amount <= 0) {
                    Toast.makeText(ctx, "Nominal tidak valid!", Toast.LENGTH_SHORT).show()
                } else {
                    val actionType = if (rbDeduct.isChecked) "deduct" else "add"
                    val note = etNote.text.toString().trim().ifEmpty {
                        if (actionType == "deduct") "Koreksi Saldo Manual" else "Setoran Tunai Manual"
                    }
                    val sendWa = cbWa.isChecked
                    processCustomerTopup(customerId, amount, actionType, note, sendWa, customerName)
                }
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun processCustomerTopup(
        customerId: Int,
        amount: Double,
        actionType: String,
        note: String,
        sendWhatsApp: Boolean,
        customerName: String
    ) {
        val ctx = context ?: return
        Toast.makeText(ctx, "Memproses update saldo...", Toast.LENGTH_SHORT).show()

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/customers/topup"
            val bodyJson = JSONObject().apply {
                put("customerId", customerId)
                put("amount", amount)
                put("actionType", actionType)
                put("note", note)
                put("sendWhatsApp", sendWhatsApp)
            }.toString()

            val (success, message) = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = httpClient().newCall(req).execute()
                    val respStr = resp.body?.string() ?: ""
                    val json = if (respStr.isNotEmpty()) JSONObject(respStr) else JSONObject()
                    val ok = resp.isSuccessful && json.optBoolean("success", false)
                    val msg = json.optString("message", if (ok) "Berhasil" else "Gagal memperbarui saldo")
                    Pair(ok, msg)
                } catch (e: Exception) {
                    Pair(false, e.message ?: "Koneksi gagal")
                }
            }

            if (success) {
                Toast.makeText(ctx, "✅ $message", Toast.LENGTH_LONG).show()
                loadCustomers(binding.etSearch.text.toString().trim())
            } else {
                Toast.makeText(ctx, "❌ $message", Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}
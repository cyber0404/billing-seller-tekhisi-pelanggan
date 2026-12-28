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
import net.gobes.billing.util.DialogInputs
import net.gobes.billing.util.SubmitOutcome
import net.gobes.billing.util.SubmitOutcomeClassifier
import net.gobes.billing.util.dpPx
import net.gobes.billing.util.setPaddingDp

class AdminBillingFragment : Fragment() {
    private var _binding: FragmentAdminBillingBinding? = null
    private val binding get() = _binding!!

    private var allCustomers = mutableListOf<JSONObject>()
    private var paidInvoices = mutableListOf<JSONObject>()
    // Meta pagination + baris rusak PERSISTEN untuk label render
    // (bukan hanya toast): daftar sebagian/semua-rusak tidak
    // tampil seolah lengkap/kosong.
    private var customerPageNote: String? = null
    private var customerSkipped = 0
    private var paidPageNote: String? = null
    private var paidSkipped = 0
    private var billingNoteView: TextView? = null

    /** Banner label persisten DI ATAS daftar (tvEmpty overlay
     * tengah tidak boleh menimpa kartu saat daftar terisi). */
    private fun showBillingNote(notes: List<String>) {
        val frame = binding.rvBilling.parent as? View ?: return
        val parent = frame.parent as? LinearLayout ?: return
        if (notes.isEmpty()) {
            billingNoteView?.let { parent.removeView(it) }
            billingNoteView = null
            return
        }
        val tv = billingNoteView ?: TextView(requireContext()).apply {
            setTextColor(ContextCompat.getColor(requireContext(), R.color.warning))
            textSize = 12f
            setPaddingDp(12, 8, 12, 8)
        }
        tv.text = notes.joinToString("\n")
        if (tv.parent == null) parent.addView(tv, parent.indexOfChild(frame))
        billingNoteView = tv
    }
    private var activeFilter = "all" // all, unpaid, isolated, deferred, history
    private var payingInvoice = false
    // Slot per tagihan: kiriman belum pasti tagihan A tidak
    // mengunci pembayaran tagihan B. Slot lama hanya bila cocok.
    private fun payKeyFor(invId: Int): String {
        val sm = CustomerApplication.sessionManager
        for (slot in listOf("admin-pay-$invId", "admin-pay")) {
            val saved = sm.getPendingSubmit(slot)
            if (saved.isBlank()) continue
            try {
                val o = JSONObject(saved)
                val key = net.gobes.billing.util.JsonRows.clean(o, "key")
                if (net.gobes.billing.util.JsonRows.strictId(o, "invoiceId") == invId &&
                    key.isNotBlank()) return key
                if (slot == "admin-pay-$invId") return ""
            } catch (_: Exception) {
                if (slot == "admin-pay-$invId") return ""
            }
        }
        val key = "apk-admin-pay-$invId-" + java.util.UUID.randomUUID().toString()
        sm.savePendingSubmit("admin-pay-$invId", JSONObject()
            .put("invoiceId", invId).put("key", key).toString())
        return key
    }
    private fun clearPayKey(invId: Int) {
        val sm = CustomerApplication.sessionManager
        sm.clearPendingSubmit("admin-pay-$invId")
        try {
            val o = JSONObject(sm.getPendingSubmit("admin-pay"))
            if (net.gobes.billing.util.JsonRows.strictId(o, "invoiceId") == invId)
                sm.clearPendingSubmit("admin-pay")
        } catch (_: Exception) {}
    }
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
        MaintenanceBanner.attach(this)

        binding.swipeRefresh.setOnRefreshListener {
            if (activeFilter == "history") {
                loadPaidInvoices(binding.etSearch.text.toString().trim())
            } else {
                _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
            }
        }

        binding.btnSearch.setOnClickListener {
            if (activeFilter == "history") {
                loadPaidInvoices(binding.etSearch.text.toString().trim())
            } else {
                _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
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
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipAll, activeFilter == "all")
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipUnpaid, activeFilter == "unpaid")
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipIsolated, activeFilter == "isolated")
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipDeferred, activeFilter == "deferred")
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipPaidHistory, activeFilter == "history")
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
                    if (!net.gobes.billing.util.JsonRows.successTrue(json)) {
                        binding.tvEmpty.text = "Daftar pelanggan gagal dimuat: " +
                            (net.gobes.billing.util.JsonRows.clean(json, "message").takeIf { it.isNotBlank() } ?: "server menolak.")
                        binding.tvEmpty.visibility = View.VISIBLE
                        return@launch
                    }
                    val arr = json.optJSONArray("data") ?: run {
                        binding.tvEmpty.text = "Daftar pelanggan belum terbaca dari server. Ini bukan berarti pelanggan kosong; tarik untuk muat ulang."
                        binding.tvEmpty.visibility = View.VISIBLE
                        return@launch
                    }
                    val (rows, skipped) = AdminCrud.objects(arr)
                    allCustomers.clear(); allCustomers.addAll(rows)
                    customerSkipped = skipped
                    // Server membatasi 150 pelanggan per muat.
                    customerPageNote = net.gobes.billing.util.JsonRows.pageLabel(
                        rows.size, net.gobes.billing.util.JsonRows.pageMeta(json),
                        knownLimit = 150)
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
                    if (!net.gobes.billing.util.JsonRows.successTrue(json)) {
                        binding.tvEmpty.text = "Riwayat lunas gagal dimuat: " +
                            (net.gobes.billing.util.JsonRows.clean(json, "message").takeIf { it.isNotBlank() } ?: "server menolak.")
                        binding.tvEmpty.visibility = View.VISIBLE
                        return@launch
                    }
                    val arr = json.optJSONArray("data") ?: run {
                        binding.tvEmpty.text = "Riwayat lunas belum terbaca dari server. Ini bukan berarti riwayat kosong; tarik untuk muat ulang."
                        binding.tvEmpty.visibility = View.VISIBLE
                        return@launch
                    }
                    val (rows, skipped) = AdminCrud.objects(arr)
                    paidInvoices.clear(); paidInvoices.addAll(rows)
                    paidSkipped = skipped
                    // Server membatasi 100 riwayat lunas terbaru.
                    paidPageNote = net.gobes.billing.util.JsonRows.pageLabel(
                        rows.size, net.gobes.billing.util.JsonRows.pageMeta(json),
                        knownLimit = 100)
                    renderPaidHistory()
                    return@launch
                } catch (_: Exception) {}
            }

            binding.tvEmpty.text = "Gagal memuat riwayat lunas. Periksa koneksi lalu tarik untuk muat ulang."
            binding.tvEmpty.visibility = View.VISIBLE
        }
    }

    private fun renderCustomers() {
        // Deep-link tagihan/pelanggan: yang cocok paling atas.
        val deepInvoiceId = arguments?.getLong("invoice_id", 0) ?: 0
        val deepCustomerId = arguments?.getLong("customer_id", 0) ?: 0
        val filtered = allCustomers.filter { c ->
            val status = net.gobes.billing.util.JsonRows.clean(c, "status").lowercase()
            val unpaidCount = net.gobes.billing.util.JsonRows
                .strictCount(c, "unpaid_count") ?: -1

            when (activeFilter) {
                "unpaid" -> unpaidCount > 0
                "isolated" -> status == "suspended" || status == "isolated"
                "deferred" -> status == "ditangguhkan" || status == "deferred"
                else -> true
            }
        }

        fun isDeepMatch(c: org.json.JSONObject): Boolean =
            (deepCustomerId > 0 &&
                net.gobes.billing.util.JsonRows.strictLong(c, "id") == deepCustomerId) ||
            (deepInvoiceId > 0 &&
                (net.gobes.billing.util.JsonRows.strictLong(c, "oldest_unpaid_invoice_id") == deepInvoiceId ||
                    net.gobes.billing.util.JsonRows.strictLong(c, "latest_unpaid_invoice_id") == deepInvoiceId))
        // Tujuan deep-link tidak tertelan filter aktif: diambil dari
        // semua pelanggan dan ditaruh paling atas.
        val deepMatches = allCustomers.filter { isDeepMatch(it) }
        val sorted = deepMatches + filtered.filter { c ->
            deepMatches.none {
                val a = net.gobes.billing.util.JsonRows.strictLong(it, "id")
                a != null && a == net.gobes.billing.util.JsonRows.strictLong(c, "id")
            }
        }
        if ((deepInvoiceId > 0 || deepCustomerId > 0) && sorted.isNotEmpty() &&
            sorted.none { c -> isDeepMatch(c) }) {
            // Tagihan mungkin sudah lunas: cari di riwayat lunas.
            if (deepInvoiceId > 0 && activeFilter != "history") {
                activeFilter = "history"; updateChipStyles()
                loadPaidInvoices("")
                return
            }
        }
        billingAdapter.submit(sorted, history = false)
        val deepMissing = (deepInvoiceId > 0 || deepCustomerId > 0) &&
            sorted.none { c -> isDeepMatch(c) }
        val notes = listOfNotNull(
            if (deepMissing)
                "Tujuan notifikasi tidak ada di daftar pelanggan yang dimuat" +
                (if (customerPageNote != null)
                    " (daftar sebagian: pelanggan/tagihan itu mungkin di luar " +
                    "150 pelanggan yang dimuat; tarik ulang TIDAK akan " +
                    "memunculkannya — cari namanya lewat kolom pencarian)"
                 else " (mungkin sudah berubah/lunas; periksa riwayat lunas)") + "."
            else null,
            customerPageNote,
            if (customerSkipped > 0)
                "⚠️ $customerSkipped baris pelanggan belum terbaca dan tidak ditampilkan."
            else null)
        showBillingNote(if (sorted.isEmpty()) emptyList() else notes)
        binding.tvEmpty.text = when {
            sorted.isEmpty() && allCustomers.isEmpty() && customerSkipped > 0 ->
                "⚠️ Semua baris pelanggan belum terbaca ($customerSkipped baris rusak) — ini BUKAN berarti pelanggan kosong. Tarik untuk muat ulang."
            sorted.isEmpty() && notes.isNotEmpty() ->
                "Tidak ada data pada filter ini.\n" + notes.joinToString("\n")
            else -> "Tidak ada data"
        }
        binding.tvEmpty.visibility =
            if (sorted.isEmpty()) View.VISIBLE else View.GONE
    }

    private fun renderPaidHistory() {
        val deepInvoiceId = arguments?.getLong("invoice_id", 0) ?: 0
        val sorted = paidInvoices.sortedByDescending {
            deepInvoiceId > 0 &&
                net.gobes.billing.util.JsonRows.strictLong(it, "id") == deepInvoiceId
        }
        billingAdapter.submit(sorted, history = true)
        val notes = listOfNotNull(
            paidPageNote,
            if (paidSkipped > 0)
                "⚠️ $paidSkipped baris riwayat lunas belum terbaca dan tidak ditampilkan."
            else null)
        val deepNote = if (deepInvoiceId > 0 && sorted.none {
                net.gobes.billing.util.JsonRows.strictLong(it, "id") == deepInvoiceId })
            "Tagihan #INV-$deepInvoiceId dari notifikasi tidak ada dalam riwayat lunas yang dimuat" +
                (if (paidPageNote != null)
                    " (daftar sebagian, maks 100 terbaru; tagihan itu mungkin lebih lama dan tarik ulang TIDAK akan memunculkannya — cari lewat kolom pencarian nama/nomor tagihan)"
                 else " (mungkin belum lunas/berubah)") + "."
            else null
        val allNotes = listOfNotNull(deepNote) + notes
        showBillingNote(if (paidInvoices.isEmpty()) emptyList() else allNotes)
        binding.tvEmpty.text = when {
            paidInvoices.isEmpty() && paidSkipped > 0 ->
                "⚠️ Semua baris riwayat lunas belum terbaca ($paidSkipped baris rusak) — ini BUKAN berarti belum ada riwayat. Tarik untuk muat ulang."
            paidInvoices.isEmpty() && allNotes.isNotEmpty() ->
                "Belum ada riwayat tagihan lunas pada pencarian ini.\n" + allNotes.joinToString("\n")
            else -> "Belum ada riwayat tagihan lunas"
        }
        binding.tvEmpty.visibility =
            if (paidInvoices.isEmpty()) View.VISIBLE else View.GONE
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
                val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }
                val cId = net.gobes.billing.util.JsonRows.strictId(c, "id") ?: 0
                val name = AdminCrud.clean(c, "name", "Nama belum terbaca")
                val phone = AdminCrud.clean(c, "phone", "-")
                val pppoe = AdminCrud.clean(c, "pppoe_username", "-")
                // Status hilang/asing BUKAN aktif.
                val status = net.gobes.billing.util.JsonRows.clean(c, "status").lowercase()
                val pkgName = AdminCrud.clean(c, "package_name", "Paket belum terbaca")
                val pkgPrice = net.gobes.billing.util.JsonRows.strictMoney(c, "package_price")?.toDouble()
                // Saldo ketat: pecahan/teks = belum terbaca, bukan
                // dibulatkan; nol sah, negatif ditandai belum terbaca.
                val balance = net.gobes.billing.util.JsonRows.strictBalance(c, "balance")?.toDouble()
                val unpaidCount = net.gobes.billing.util.JsonRows.strictCount(c, "unpaid_count")
                // Tertua SEPASANG: id+nominal+periode dari tagihan
                // tertua yang sama; tidak dicampur latest. Bila
                // tertua belum terbaca, tombol bayar dimatikan
                // (kasir wajib tertua dulu, admin pun tidak menebak).
                val unpaidInvId = net.gobes.billing.util.JsonRows.strictId(c, "oldest_unpaid_invoice_id") ?: 0
                val unpaidAmt = net.gobes.billing.util.JsonRows.strictMoney(c, "oldest_unpaid_amount")?.toDouble()
                val unpaidPeriodRaw = net.gobes.billing.util.JsonRows.clean(c, "oldest_unpaid_period")
                val unpaidPeriod = unpaidPeriodRaw.takeIf {
                    Regex("^\\d{1,2}/\\d{4}$").matches(it) } ?: "periode belum terbaca"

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
                    "active", "aktif" -> {
                        itemBinding.tvBadge.text = "\uD83D\uDFE2 AKTIF"
                        itemBinding.tvBadge.setTextColor(ContextCompat.getColor(ctx, R.color.success))
                    }
                    else -> {
                        itemBinding.tvBadge.text = "STATUS BELUM TERBACA"
                        itemBinding.tvBadge.setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
                    }
                }

                itemBinding.tvDetails.text =
                    "\uD83D\uDC64 PPPoE: $pppoe | \uD83D\uDCF1 WA: $phone\n" +
                    "\uD83D\uDCE6 Paket: $pkgName (${if (pkgPrice != null) fmt.format(pkgPrice) else "nominal belum terbaca"}) | \uD83D\uDCB0 Saldo: ${if (balance != null) fmt.format(balance) else "nominal belum terbaca"}\n" +
                    when {
                        unpaidCount == null -> "Tunggakan belum terbaca"
                        unpaidCount > 0 -> "Tunggakan tertua: $unpaidCount bln (" +
                            (if (unpaidInvId > 0) "#INV-$unpaidInvId" else "nomor belum terbaca") +
                            " $unpaidPeriod: " +
                            (if (unpaidAmt != null) fmt.format(unpaidAmt) else "nominal belum terbaca") + ")"
                        else -> "Tidak ada tunggakan terbaca"
                    }
                itemBinding.tvDetails.setTextColor(
                    ContextCompat.getColor(ctx, if ((unpaidCount ?: 0) > 0) R.color.warning else R.color.text_muted)
                )

                val showPay = (unpaidCount ?: 0) > 0 && unpaidInvId > 0 &&
                    unpaidAmt != null && unpaidPeriod != "periode belum terbaca" &&
                    name != "Nama belum terbaca"
                itemBinding.btnPay.visibility = if (showPay) View.VISIBLE else View.GONE
                itemBinding.btnPay.setOnClickListener(
                    if (showPay) View.OnClickListener {
                        confirmPayInvoice(unpaidInvId, name, pkgName, unpaidAmt ?: 0.0, unpaidPeriod)
                    } else null
                )

                // Semua aksi wajib ID+nama terbaca; topup wajib
                // saldo terbaca (sentinel -1 tidak pernah dikirim).
                val knownCustomer = cId > 0 && name != "Nama belum terbaca"
                val showTopup = knownCustomer && balance != null
                itemBinding.btnTopup.visibility = if (showTopup) View.VISIBLE else View.GONE
                itemBinding.btnTopup.setOnClickListener(
                    if (showTopup) View.OnClickListener {
                        showCustomerTopupDialog(cId, name, balance ?: 0.0)
                    } else null
                )

                val cashier = net.gobes.billing.util.RoleGuard.isCashier()
                val showIsolate = !cashier && knownCustomer &&
                    status in setOf("active", "aktif")
                itemBinding.btnIsolate.visibility = if (showIsolate) View.VISIBLE else View.GONE
                itemBinding.btnIsolate.setOnClickListener(
                    if (showIsolate) View.OnClickListener {
                        confirmIsolateCustomer(cId, name)
                    } else null
                )

                val showDefer = !cashier && knownCustomer &&
                    status in setOf("active", "aktif", "suspended", "isolated")
                itemBinding.btnDefer.visibility = if (showDefer) View.VISIBLE else View.GONE
                itemBinding.btnDefer.setOnClickListener(
                    if (showDefer) View.OnClickListener {
                        confirmUnisolateAndDefer(cId, name)
                    } else null
                )
            }
        }

        private inner class HistoryHolder(
            private val itemBinding: ItemAdminBillingHistoryBinding
        ) : RecyclerView.ViewHolder(itemBinding.root) {

            fun bind(inv: JSONObject) {
                val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }
                val invId = net.gobes.billing.util.JsonRows.strictId(inv, "id") ?: 0
                val cName = AdminCrud.clean(inv, "customer_name", "Nama belum terbaca")
                val phone = AdminCrud.clean(inv, "customer_phone", "-")
                val pkgName = AdminCrud.clean(inv, "package_name", "Paket belum terbaca")
                val amount = net.gobes.billing.util.JsonRows.strictMoney(inv, "amount")?.toDouble()
                val amountText = if (amount != null) fmt.format(amount) else "nominal belum terbaca"
                val period = AdminCrud.periodText(inv)
                val paidAtRaw = AdminCrud.clean(inv, "paid_at", "")
                val paidAt = if (paidAtRaw.isBlank()) "waktu bayar belum terbaca"
                    else net.gobes.billing.util.formatTanggalId(paidAtRaw)
                val paidBy = AdminCrud.clean(inv, "paid_by_name", "penerima belum terbaca")
                val invStatus = net.gobes.billing.util.JsonRows.invoiceStatus(inv)

                itemBinding.tvTitle.text = (if (invId > 0) "#INV-$invId" else "nomor belum terbaca") + " • $cName"
                itemBinding.tvBadge.text = if (invStatus == "paid") "LUNAS" else "STATUS BELUM TERBACA"
                itemBinding.tvDetails.text =
                    "\uD83D\uDCB0 Jumlah: $amountText ($period)\n" +
                    "\uD83D\uDCE6 Paket: $pkgName | \uD83D\uDCF1 $phone\n" +
                    "\uD83D\uDCC5 Bayar: $paidAt ($paidBy)"
                // Cetak ulang aman: hanya lunas terbaca dengan
                // id/nama/periode/nominal lengkap.
                itemBinding.btnReprint.visibility =
                    if (invStatus == "paid" && invId > 0 && amount != null &&
                        cName != "Nama belum terbaca" &&
                        period != "periode belum terbaca") View.VISIBLE else View.GONE
                itemBinding.btnReprint.setOnClickListener {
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
        }
    }

    private fun confirmPayInvoice(invoiceId: Int, customerName: String, packageName: String, amount: Double, period: String) {
        val ctx = context ?: return
        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(amount)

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
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private fun processPayInvoice(invoiceId: Int, customerName: String, packageName: String, amountFormatted: String, period: String, shouldPrint: Boolean) {
        if (payingInvoice) return
        val payKey = payKeyFor(invoiceId)
        val ctx = context ?: return
        if (payKey.isBlank()) {
            Toast.makeText(ctx,
                "Pembayaran tagihan lain masih belum pasti. Periksa riwayat lunas dulu sebelum membayar tagihan ini.",
                Toast.LENGTH_LONG).show()
            return
        }
        payingInvoice = true
        lifecycleScope.launch {
            Toast.makeText(ctx, "Memproses pembayaran...", Toast.LENGTH_SHORT).show()
            val url = "${getBaseUrl()}/api/customer/app/admin/pay-invoice"

            val bodyJson = JSONObject().apply {
                put("invoiceId", invoiceId)
                put("idempotency_key", payKey)
            }.toString()

            val (httpCode, responseStr) = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    httpClient().newCall(req).execute().use { resp ->
                        resp.code to resp.body?.string() }
                } catch (_: Exception) { null to null }
            }
            payingInvoice = false

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (httpCode != null &&
                        net.gobes.billing.util.JsonRows.httpSuccess(httpCode, json)) {
                        val alreadyPaid = net.gobes.billing.util.JsonRows.strictBoolean(json, "alreadyPaid")
                        val duplicate = net.gobes.billing.util.JsonRows.strictBoolean(json, "duplicate")
                        val receipt0 = json.optJSONObject("receipt")
                        val expectedAmount = amountFormatted.replace(Regex("[^0-9]"), "")
                            .toLongOrNull()?.takeIf { it > 0 }
                        val receiptMatches = net.gobes.billing.util.JsonRows.invoiceReceiptMatches(
                            receipt0, invoiceId, customerName, period, expectedAmount)
                        if ((json.has("alreadyPaid") && alreadyPaid == null) ||
                            (json.has("duplicate") && duplicate == null) ||
                            !receiptMatches) {
                            Toast.makeText(ctx,
                                "Hasil pembayaran belum terbaca cocok untuk tagihan ini; struk tidak dicetak dan kunci tidak dilepas. Periksa riwayat lunas dulu.",
                                Toast.LENGTH_LONG).show()
                            return@launch
                        }
                        clearPayKey(invoiceId)
                        val receipt = json.optJSONObject("receipt")
                        fun rc(k: String) =
                            net.gobes.billing.util.JsonRows.clean(receipt, k)
                        val waStatus = rc("waStatus").ifBlank {
                            net.gobes.billing.util.JsonRows.clean(json, "waStatus") }
                            .ifBlank { "status WA belum terbaca" }
                        val isoLabel = when (rc("unisolateStatus").ifBlank {
                            net.gobes.billing.util.JsonRows.clean(json, "unisolateStatus") }) {
                            "dibuka" -> "isolir dibuka, layanan aktif kembali"
                            "tidak_perlu" -> "tidak terisolir"
                            "masih_ada_tunggakan" ->
                                "isolir belum dibuka, masih ada tunggakan lain"
                            "gagal" -> "buka isolir GAGAL, periksa MikroTik/data pelanggan"
                            "masih_terisolir" -> "masih terisolir, buka dari data pelanggan"
                            else -> "status layanan belum terbaca"
                        }
                        if (alreadyPaid == true) {
                            AlertDialog.Builder(ctx)
                                .setTitle("ℹ️ Tagihan Sudah Lunas Sebelumnya")
                                .setMessage("Tagihan #INV-$invoiceId sudah lunas sebelumnya. " +
                                    "Tidak ada pembayaran ulang, struk tidak dicetak ulang, " +
                                    "dan WA tidak dikirim ulang.\n\nWA: $waStatus\nLayanan: $isoLabel")
                                .setPositiveButton("Selesai", null)
                                .show()
                                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                            _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
                            return@launch
                        }
                        // Struk dari receipt server; field hilang jujur.
                        val rName = rc("customerName")
                        val rPkg = rc("packageName")
                        val rPeriod = rc("period")
                        val rAmount = rc("amountFormatted")
                        val rPaidAtRaw = rc("paidAt").ifBlank { rc("paymentDate") }
                        val rPaidAt = if (rPaidAtRaw.isBlank()) ""
                            else net.gobes.billing.util.formatTanggalId(rPaidAtRaw)
                        val rCollector = rc("collectorName")
                        val printReady = receiptMatches && rAmount.isNotBlank() &&
                            !rAmount.contains("belum terbaca", true)
                        fun doPrint() {
                            if (printReady) printBluetoothReceipt(
                                "#INV-$invoiceId", rName,
                                rPkg.ifBlank { "paket belum terbaca" }, rPeriod,
                                rAmount, rPaidAt.ifBlank { "waktu bayar belum terbaca" },
                                rCollector)
                            else Toast.makeText(ctx,
                                "Pembayaran lunas, tetapi rincian struk belum terbaca; struk tidak dicetak agar tidak salah nominal/nama.",
                                Toast.LENGTH_LONG).show()
                        }
                        val printNote = when {
                            shouldPrint && printReady ->
                                "Struk sedang dikirim ke printer; hasil cetak diberitahu sesudah printer menjawab."
                            shouldPrint ->
                                "Struk tidak dicetak: rincian struk belum terbaca."
                            else -> "Kertas thermal dihemat (tidak dicetak otomatis)."
                        }
                        if (shouldPrint) doPrint()
                        AlertDialog.Builder(ctx)
                            .setTitle("✅ Pembayaran Berhasil")
                            .setMessage("Tagihan #INV-$invoiceId (${rName.ifBlank { "nama belum terbaca" }}) telah LUNAS!\n\n" +
                                "Nominal: ${rAmount.ifBlank { "belum terbaca" }}\n" +
                                "WA: $waStatus\nLayanan: $isoLabel\n$printNote")
                            .setPositiveButton("Selesai", null)
                            .setNeutralButton("🖨️ Cetak Struk") { _, _ -> doPrint() }
                            .show()
                            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                        _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
                        return@launch
                    }
                } catch (_: Exception) {}
            }

            val outcome = SubmitOutcomeClassifier.classify(httpCode,
                try { net.gobes.billing.util.JsonRows.strictBoolean(
                    responseStr?.let { JSONObject(it) }, "success") }
                catch (_: Exception) { null })
            if (outcome == SubmitOutcome.REJECTED) clearPayKey(invoiceId)
            Toast.makeText(ctx, "Gagal memproses pembayaran tagihan" +
                if (outcome == SubmitOutcome.UNKNOWN)
                    ". Hasil belum pasti; tekan Bayar lagi untuk tagihan yang sama (kunci sama, tidak dobel)."
                else "", Toast.LENGTH_LONG).show()
        }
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
            // Pilih printer langsung di sini (kasir/admin), lalu
            // struk yang sama dicetak — pembayaran tidak diulang.
            val printers = BluetoothPrinterHelper.getPairedPrinters()
            if (printers.isEmpty()) {
                Toast.makeText(ctx,
                    "Belum ada printer Bluetooth terpasang di HP. Pasangkan dulu di Bluetooth Android, lalu Cetak Ulang dari Riwayat.",
                    Toast.LENGTH_LONG).show()
                return
            }
            val names = printers.map { "${it.name} (${it.address})" }
                .toTypedArray()
            AlertDialog.Builder(ctx)
                .setTitle("Pilih Printer Bluetooth")
                .setItems(names) { _, which ->
                    val p = printers[which]
                    session.setPrinter(p.address, p.name,
                        session.isPrinter80mm())
                    printBluetoothReceipt(invoiceNumber, customerName,
                        packageName, period, amountFormatted, paymentDate,
                        collectorName)
                }
                .setNegativeButton("Batal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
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
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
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
                    httpClient().newCall(req).execute().use { resp ->
                        val parsed = resp.body?.string()?.let {
                            try { JSONObject(it) } catch (_: Exception) { null } }
                        net.gobes.billing.util.JsonRows.httpSuccess(resp.code, parsed)
                    }
                } catch (_: Exception) { false }
            }

            if (success) {
                Toast.makeText(ctx, " Pelanggan berhasil di-isolir!", Toast.LENGTH_LONG).show()
                _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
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
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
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
                    httpClient().newCall(req).execute().use { resp ->
                        val json = try { JSONObject(resp.body?.string().orEmpty()) }
                            catch (_: Exception) { null }
                        net.gobes.billing.util.JsonRows.httpSuccess(resp.code, json)
                    }
                } catch (_: Exception) { false }
            }

            if (success) {
                Toast.makeText(ctx, " Layanan dibuka & status DITANGGUHKAN (Bebas auto-isolir)!", Toast.LENGTH_LONG).show()
                _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
            } else {
                Toast.makeText(ctx, "Gagal membuka isolir pelanggan", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun showCustomerTopupDialog(customerId: Int, customerName: String, currentBalance: Double) {
        val ctx = context ?: return
        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 24, 24, 16)
        }

        val tvInfo = TextView(ctx).apply {
            text = "Pelanggan: $customerName\nSaldo Saat Ini: " +
                if (currentBalance >= 0) fmt.format(currentBalance) else "belum terbaca"
            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
            textSize = 13.5f
            setTypeface(null, android.graphics.Typeface.BOLD)
            setPaddingDp(0, 0, 0, 16)
        }
        layout.addView(tvInfo)

        // Radio Group: Tambah (+) vs Potong (-)
        val rgAction = RadioGroup(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPaddingDp(0, 0, 0, 16)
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
            ).apply { marginStart = dpPx(24) }
        }
        rgAction.addView(rbAdd)
        rgAction.addView(rbDeduct)
        layout.addView(rgAction)

        val tvLabelAmount = TextView(ctx).apply {
            text = "Nominal (Rp):"
            setTextColor(ContextCompat.getColor(ctx, R.color.accent))
            textSize = 12f
            setPaddingDp(0, 0, 0, 6)
        }
        layout.addView(tvLabelAmount)

        val etAmount = EditText(ctx).apply {
            hint = "Contoh: 50000"
            inputType = android.text.InputType.TYPE_CLASS_NUMBER
            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
            setHintTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
            textSize = 15f
            background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field)
            setPaddingDp(24, 20, 24, 20)
        }
        layout.addView(etAmount)

        // Quick amount preset chips
        val quickAmounts = listOf(10000, 20000, 50000, 100000, 200000, 500000)
        val chipsRow1 = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPaddingDp(0, 12, 0, 6)
        }
        for (amt in quickAmounts.take(3)) {
            val btnChip = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dpPx(6) }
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
            setPaddingDp(0, 0, 0, 14)
        }
        for (amt in quickAmounts.drop(3)) {
            val btnChip = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dpPx(6) }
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
            setPaddingDp(0, 0, 0, 6)
        }
        layout.addView(tvLabelNote)

        val etNote = EditText(ctx).apply {
            hint = "Cth: Deposit Tunai di Loket"
            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
            setHintTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
            textSize = 13.5f
            background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field)
            setPaddingDp(24, 20, 24, 20)
        }
        layout.addView(etNote)

        val cbWa = CheckBox(ctx).apply {
            text = "Kirim Notifikasi WhatsApp ke Pelanggan"
            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
            textSize = 12f
            isChecked = true
            setPaddingDp(8, 12, 0, 0)
        }
        layout.addView(cbWa)

        // Kunci idempotency STABIL per dialog: retry/timeout/klik
        // ulang dari dialog yang sama tidak menambah saldo dua kali.
        // Dialog baru = kunci baru (transaksi memang baru).

        // Isian dikunci sesudah kirim pertama: retry memakai kunci
        // + sidik yang sama persis, tidak berubah jadi conflict 409
        // dan tidak dobel. Dialog tidak bisa ditutup selama proses.
        val pendingScope = "customer-balance-$customerId"
        val dialog = AlertDialog.Builder(ctx)
            .setTitle("💰 Kelola Saldo Pelanggan")
            .setView(layout)
            .setPositiveButton("Simpan Transaksi", null)
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog)
            val saveBtn = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val cancelBtn = dialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            saveBtn.setOnClickListener {
                // Nominal wajib bulat: koma/titik desimal ditolak,
                // titik ribuan ("50.000") diterima sebagai 50000.
                val amountText = etAmount.text.toString().trim().replace(" ", "")
                val amount = if (amountText.matches(Regex("\\d+|\\d{1,3}(\\.\\d{3})+")))
                    amountText.replace(".", "").toLongOrNull() else null
                if (amount == null || amount <= 0) {
                    Toast.makeText(ctx, "Nominal wajib angka bulat lebih dari Rp0, tanpa koma desimal.", Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                val actionType = if (rbDeduct.isChecked) "deduct" else "add"
                val note = etNote.text.toString().trim().ifEmpty {
                    if (actionType == "deduct") "Koreksi Saldo Manual" else "Setoran Tunai Manual"
                }
                // Dialog TIDAK ditutup sebelum hasil server diketahui:
                // gagal/timeout bisa dicoba lagi dari dialog yang sama
                // dengan kunci yang sama, tanpa risiko dobel.
                val idempotencyKey = net.gobes.billing.util.PendingSubmit.keyFor(
                    pendingScope,
                    "$customerId:$amount:$actionType:$note:${cbWa.isChecked}",
                    "apk-customer-balance-$customerId-")
                if (idempotencyKey == null) {
                    Toast.makeText(ctx, net.gobes.billing.util.PendingSubmit.BLOCKED_HINT,
                        Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                saveBtn.isEnabled = false; cancelBtn.isEnabled = false
                saveBtn.text = "Memproses…"
                dialog.setCancelable(false)
                dialog.setCanceledOnTouchOutside(false)
                DialogInputs.lock(layout)
                processCustomerTopup(customerId, amount, actionType, note,
                    cbWa.isChecked, customerName, idempotencyKey) { outcome ->
                    net.gobes.billing.util.PendingSubmit.clear(pendingScope, outcome)
                    if (outcome == SubmitOutcome.SUCCESS) { if (dialog.isShowing) dialog.dismiss() }
                    else {
                        // Penolakan pasti: isian dibuka lagi. Hasil tak
                        // diketahui: tetap terkunci, retry kunci sama.
                        if (outcome == SubmitOutcome.REJECTED) DialogInputs.unlock(layout)
                        // Boleh batal/coba lagi, isian TETAP terkunci
                        // agar retry sidiknya sama (tanpa 409/dobel).
                        dialog.setCancelable(true)
                        dialog.setCanceledOnTouchOutside(true)
                        saveBtn.isEnabled = true; cancelBtn.isEnabled = true
                        saveBtn.text = "Coba Lagi"
                    }
                }
            }
        }
        dialog.show()
    }

    private fun processCustomerTopup(
        customerId: Int,
        amount: Long,
        actionType: String,
        note: String,
        sendWhatsApp: Boolean,
        customerName: String,
        idempotencyKey: String,
        onResult: (SubmitOutcome) -> Unit = {}
    ) {
        val ctx = context ?: run { onResult(SubmitOutcome.REJECTED); return }
        Toast.makeText(ctx, "Memproses update saldo...", Toast.LENGTH_SHORT).show()

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/customers/topup"
            val bodyJson = JSONObject().apply {
                put("customerId", customerId)
                put("amount", amount)
                put("actionType", actionType)
                put("note", note)
                put("sendWhatsApp", sendWhatsApp)
                put("idempotency_key", idempotencyKey)
            }.toString()

            val (outcome, message) = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = httpClient().newCall(req).execute()
                    val respStr = resp.body?.string() ?: ""
                    val json = if (respStr.isNotEmpty()) JSONObject(respStr) else JSONObject()
                    val outcome = SubmitOutcomeClassifier.classify(resp.code,
                        net.gobes.billing.util.JsonRows.strictBoolean(json, "success"))
                    val msg = net.gobes.billing.util.JsonRows.clean(json, "message")
                        .ifBlank { if (outcome == SubmitOutcome.SUCCESS) "Berhasil"
                            else "Gagal memperbarui saldo" }
                    Pair(outcome, msg)
                } catch (_: Exception) {
                    Pair(SubmitOutcome.UNKNOWN,
                        "Koneksi gagal; hasil topup belum diketahui. Periksa saldo/riwayat sebelum mencoba lagi.")
                }
            }

            val success = outcome == SubmitOutcome.SUCCESS
            if (success) {
                Toast.makeText(ctx, "✅ $message", Toast.LENGTH_LONG).show()
                _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
            } else {
                Toast.makeText(ctx, "❌ $message", Toast.LENGTH_LONG).show()
            }
            onResult(outcome)
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}
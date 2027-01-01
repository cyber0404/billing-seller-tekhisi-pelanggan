package net.gobes.billing.ui.admin

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.cardview.widget.CardView
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.databinding.FragmentAdminCustomersBinding
import net.gobes.billing.util.RoleGuard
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
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AdminCustomersFragment : Fragment() {
    private var _binding: FragmentAdminCustomersBinding? = null
    private val binding get() = _binding!!

    private var allCustomers = mutableListOf<JSONObject>()
    private var availablePackages = mutableListOf<JSONObject>()
    private var activeFilter = "all" // all, active, isolated, deferred
    private var searchSeq = 0
    private var searchJob: kotlinx.coroutines.Job? = null
    private var visibleCount = 30
    private var customersSkipped = 0
    private var customersNote: String? = null

    private fun clean(c: JSONObject, key: String): String =
        net.gobes.billing.util.JsonRows.clean(c, key)
    private fun cleanName(c: JSONObject, key: String = "name"): String =
        net.gobes.billing.data.pref.SessionManager.cleanDisplayName(clean(c, key))
    private fun isCashier(): Boolean =
        RoleGuard.isCashier()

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
        _binding = FragmentAdminCustomersBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)

        binding.swipeRefresh.setOnRefreshListener {
            _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
        }

        binding.btnSearch.setOnClickListener {
            _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
        }

        if (isCashier()) {
            // Kasir hanya pembayaran + menu aman: tanpa tambah pelanggan.
            binding.btnAddCustomer.visibility = View.GONE
        }
        binding.btnAddCustomer.setOnClickListener {
            if (isCashier()) {
                Toast.makeText(context, "Kasir tidak dapat menambah pelanggan", Toast.LENGTH_SHORT).show()
            } else showAddCustomerDialog()
        }
        // Cari langsung saat mengetik (debounce), tanpa menghilangkan fokus.
        binding.etSearch.addTextChangedListener(object : android.text.TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                searchJob?.cancel()
                val q = s?.toString()?.trim() ?: ""
                searchJob = viewLifecycleOwner.lifecycleScope.launch {
                    kotlinx.coroutines.delay(400)
                    visibleCount = 30
                    loadCustomers(q)
                }
            }
            override fun afterTextChanged(s: android.text.Editable?) {}
        })

        setupChips()
        loadPackages()
        loadCustomers()
    }

    private fun setupChips() {
        binding.chipAll.setOnClickListener {
            activeFilter = "all"
            updateChipStyles()
            renderCustomers()
        }
        binding.chipActive.setOnClickListener {
            activeFilter = "active"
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
    }

    private fun updateChipStyles() {
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipAll, activeFilter == "all")
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipActive, activeFilter == "active")
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipIsolated, activeFilter == "isolated")
        net.gobes.billing.util.ThemeManager.styleFilterChip(binding.chipDeferred, activeFilter == "deferred")
    }

    private fun loadPackages() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/packages"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    // Paket hilang: daftar lama dipertahankan, bukan
                    // dikosongkan seolah tidak ada paket.
                    val arr = json.optJSONArray("data")
                    if (arr != null) {
                        val (rows, skipped) = AdminCrud.objects(arr)
                        // Hanya paket ber-id sah & tidak dobel: id
                        // hilang/0 bukan paket "Tanpa paket" karangan.
                        val valid = rows.filter { net.gobes.billing.util.JsonRows.strictId(it, "id") != null }
                            .distinctBy { net.gobes.billing.util.JsonRows.strictId(it, "id") }
                        availablePackages.clear(); availablePackages.addAll(valid)
                        AdminCrud.warnSkipped(context,
                            skipped + (rows.size - valid.size), "paket")
                    }
                } catch (_: Exception) {}
            }
        }
    }

    private fun loadCustomers(search: String = "") {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++searchSeq
        binding.swipeRefresh.isRefreshing = true
        binding.pbLoading.visibility = View.VISIBLE
        binding.tvEmpty.visibility = View.GONE

        viewLifecycleOwner.lifecycleScope.launch {
            // limit 300 (server maks 500, render tetap 30/klik
            // agar HP kentang ringan) + meta total dibaca jujur.
            val url = "${getBaseUrl()}/api/customer/app/admin/customers?limit=300&search=" +
                java.net.URLEncoder.encode(search, "UTF-8")
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }

            if (seq != searchSeq) return@launch // jawaban lama, abaikan
            binding.swipeRefresh.isRefreshing = false
            binding.pbLoading.visibility = View.GONE

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (!net.gobes.billing.util.JsonRows.successTrue(json)) {
                        binding.tvEmpty.text = AdminCrud.clean(json, "message", "Daftar pelanggan gagal dimuat") +
                            if (allCustomers.isNotEmpty()) " Daftar di bawah data lama/basi." else ""
                        binding.tvEmpty.visibility = View.VISIBLE
                        return@launch
                    }
                    val arr = json.optJSONArray("data") ?: run {
                        binding.tvEmpty.text = "Daftar pelanggan belum terbaca dari server. Ini bukan berarti pelanggan kosong; tarik untuk muat ulang." +
                            if (allCustomers.isNotEmpty()) " Daftar di bawah data lama/basi." else ""
                        binding.tvEmpty.visibility = View.VISIBLE
                        return@launch
                    }
                    val (rows, skipped) = AdminCrud.objects(arr)
                    allCustomers.clear(); allCustomers.addAll(rows)
                    customersSkipped = skipped
                    customersNote = net.gobes.billing.util.JsonRows.pageLabel(
                        rows.size,
                        net.gobes.billing.util.JsonRows.pageMeta(json),
                        knownLimit = 300)
                    renderCustomers()
                    return@launch
                } catch (_: Exception) {}
            }
            binding.tvEmpty.text = "Daftar pelanggan belum terbaca. Periksa koneksi lalu coba lagi." +
                if (allCustomers.isNotEmpty()) " Daftar di bawah data lama/basi, bukan keadaan terbaru." else ""
            binding.tvEmpty.visibility = View.VISIBLE
        }
    }

    private fun renderCustomers() {
        val scrollY = binding.scrollCustomers.scrollY
        val container = binding.layoutCustomersContainer
        container.removeAllViews()
        container.addView(binding.pbLoading)
        container.addView(binding.tvEmpty)

        val filteredAll = allCustomers.filter { c ->
            val status = clean(c, "status").lowercase()
            when (activeFilter) {
                "active" -> status == "active"
                "isolated" -> status == "suspended" || status == "isolated"
                "deferred" -> status == "ditangguhkan" || status == "deferred"
                else -> true
            }
        }

        if (filteredAll.isEmpty()) {
            binding.tvEmpty.text = when {
                customersSkipped > 0 && allCustomers.isEmpty() ->
                    "$customersSkipped baris pelanggan belum terbaca dari server; ini bukan berarti belum ada pelanggan."
                customersNote != null ->
                    "Tidak ada pelanggan pada filter ini. $customersNote"
                else -> "Tidak ada pelanggan pada filter ini."
            }
            binding.tvEmpty.visibility = View.VISIBLE
            return
        }
        if (customersSkipped > 0 || customersNote != null) {
            container.addView(TextView(context).apply {
                text = listOfNotNull(
                    if (customersSkipped > 0)
                        "⚠️ $customersSkipped baris pelanggan belum terbaca dan tidak ditampilkan." else null,
                    customersNote).joinToString("\n")
                setTextColor(ContextCompat.getColor(context, R.color.warning))
                textSize = 12f; setPaddingDp(4, 0, 4, 12)
            })
        }
        binding.tvEmpty.visibility = View.GONE
        // Deep-link pelanggan: pelanggan tujuan paling atas,
        // tidak tertelan pagination/filter.
        val deepCustomerId = arguments?.getLong("customer_id", 0) ?: 0
        val ordered = if (deepCustomerId > 0) {
            val match = allCustomers.filter { net.gobes.billing.util.JsonRows.strictLong(it, "id") == deepCustomerId }
            if (match.isEmpty()) {
                binding.tvEmpty.text = "Pelanggan #$deepCustomerId dari notifikasi tidak ditemukan di daftar ini. Tarik untuk muat ulang."
                binding.tvEmpty.visibility = View.VISIBLE
            }
            match + filteredAll.filter { net.gobes.billing.util.JsonRows.strictLong(it, "id") != deepCustomerId }
        } else filteredAll
        // Pagination tampilan: 30 dulu agar HP tidak berat.
        val filtered = ordered.take(visibleCount)

        val ctx = context ?: return
        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }

        for (c in filtered) {
            val cId = net.gobes.billing.util.JsonRows.strictId(c, "id") ?: 0
            val name = cleanName(c).ifBlank { "Nama belum terbaca" }
            val phone = clean(c, "phone")
            val address = clean(c, "address")
            val pppoe = clean(c, "pppoe_username")
            val status = clean(c, "status").lowercase()
            val pkgName = clean(c, "package_name")
            val pkgPrice = net.gobes.billing.util.JsonRows
                .strictBalance(c, "package_price")?.toDouble()
            val isolDay = net.gobes.billing.util.JsonRows
                .strictCountInt(c, "isolate_day")?.takeIf { it in 1..31 }
            val balance = net.gobes.billing.util.JsonRows
                .strictBalance(c, "balance")?.toDouble()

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

                when (status) {
                    "suspended", "isolated" -> {
                        text = "\uD83D\uDD34 TERISOLIR"
                        setTextColor(ContextCompat.getColor(ctx, R.color.danger))
                    }
                    "ditangguhkan", "deferred" -> {
                        text = "\uD83D\uDFE1 DITANGGUHKAN"
                        setTextColor(ContextCompat.getColor(ctx, R.color.warning))
                    }
                    "active", "aktif" -> {
                        text = "\uD83D\uDFE2 AKTIF"
                        setTextColor(ContextCompat.getColor(ctx, R.color.success))
                    }
                    else -> {
                        text = "STATUS BELUM TERBACA"
                        setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
                    }
                }
            }

            topRow.addView(tvName)
            topRow.addView(tvBadge)
            cardContent.addView(topRow)

            // Info
            val tvDetails = TextView(ctx).apply {
                text = "📱 " + phone.ifBlank { "nomor belum terbaca" } +
                    " | 👤 PPPoE: " + pppoe.ifBlank { "belum terbaca" } +
                    "\n📦 Paket: " + pkgName.ifBlank { "belum terbaca" } +
                    (pkgPrice?.let { " (" + fmt.format(it) + ")" } ?: " (harga belum terbaca)") +
                    "\n💰 Saldo: " + (balance?.let { fmt.format(it) } ?: "belum terbaca") +
                    "\n📍 " + address.ifBlank { "alamat belum terbaca" } +
                    "\n📅 Tgl Jatuh Tempo: " + (isolDay?.let { "Tgl $it" } ?: "belum terbaca") +
                    (if (net.gobes.billing.util.JsonRows
                            .strictCountInt(c, "no_broadcast_tagihan") == 1)
                        "\n📣 Broadcast Tagihan tgl 28: TIDAK DIKIRIM" else "") +
                    // v194 password hotspot tampil admin utama saja;
                    // hash diberi penanda, kasir tersamar konsisten.
                    "\n🔑 Password hotspot: " + if (isCashier())
                        net.gobes.billing.util.AdminV194Policy
                            .cashierMask(clean(c, "hotspot_password_display")
                                .ifBlank { clean(c, "hotspot_password") },
                                "cashier")
                    else net.gobes.billing.util.AdminV194Policy
                        .hotspotPasswordLabel(
                            clean(c, "hotspot_password_display")
                                .ifBlank { clean(c, "hotspot_password") })
                setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
                textSize = 11.5f
                setPaddingDp(0, 8, 0, 12)
            }
            cardContent.addView(tvDetails)

            // Actions Row 1 (Saldo, Edit, WhatsApp)
            val btnRow1 = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    bottomMargin = dpPx(10)
                }
            }

            val btnTopup = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1.1f).apply { marginEnd = dpPx(6) }
                text = if (cId > 0) "💰 Saldo" else "💰 Saldo (ID belum terbaca)"
                isEnabled = cId > 0 && balance != null
                textSize = 11f
                setTextColor(ContextCompat.getColor(ctx, R.color.success))
                setOnClickListener {
                    if (cId <= 0) {
                        Toast.makeText(ctx, "ID pelanggan belum terbaca, muat ulang dulu", Toast.LENGTH_SHORT).show()
                    } else if (balance == null) {
                        Toast.makeText(ctx, "Saldo belum terbaca, muat ulang dulu", Toast.LENGTH_SHORT).show()
                    } else showCustomerTopupDialog(cId, name, balance)
                }
            }
            btnRow1.addView(btnTopup)

            val btnEdit = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 0.9f).apply { marginEnd = dpPx(6) }
                text = if (cId > 0) "\u270F\uFE0F Ubah" else "\u270F\uFE0F Ubah (ID belum terbaca)"
                isEnabled = cId > 0
                textSize = 11f
                setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
                setOnClickListener {
                    if (cId <= 0) Toast.makeText(ctx,
                        "ID pelanggan belum terbaca, muat ulang dulu",
                        Toast.LENGTH_SHORT).show()
                    else showEditCustomerDialog(c)
                }
            }
            if (!isCashier()) btnRow1.addView(btnEdit)

            if (phone.isNotEmpty()) {
                val btnWa = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    text = if (cId > 0) "\uD83D\uDCAC WhatsApp" else "\uD83D\uDCAC WhatsApp (ID belum terbaca)"
                    isEnabled = cId > 0
                    textSize = 11f
                    setTextColor(ContextCompat.getColor(ctx, R.color.accent))
                    setOnClickListener {
                        if (cId <= 0) Toast.makeText(ctx,
                            "ID pelanggan belum terbaca, muat ulang dulu",
                            Toast.LENGTH_SHORT).show()
                        else showSendWhatsAppDialog(c)
                    }
                }
                btnRow1.addView(btnWa)
            }
            cardContent.addView(btnRow1)

            // Actions Row 2 (Isolir, Delete)
            val btnRow2 = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
            }

            val isSuspended = (status == "suspended" || status == "isolated")
            val btnIsolir = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dpPx(6) }
                text = when {
                    cId <= 0 -> "🔒 Isolir (ID belum terbaca)"
                    isSuspended -> "🔓 Buka Isolir"
                    else -> "🔒 Isolir"
                }
                isEnabled = cId > 0
                textSize = 11f
                setTextColor(ContextCompat.getColor(ctx, if (isSuspended) R.color.warning else R.color.danger))
                setOnClickListener {
                    if (cId <= 0) Toast.makeText(ctx,
                        "ID pelanggan belum terbaca, muat ulang dulu",
                        Toast.LENGTH_SHORT).show()
                    else confirmToggleIsolir(cId, name, isSuspended)
                }
            }
            btnRow2.addView(btnIsolir)

            val btnDelete = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = if (cId > 0) "🚫 Nonaktifkan" else "🚫 Nonaktifkan (ID belum terbaca)"
                isEnabled = cId > 0
                textSize = 11f
                setTextColor(ContextCompat.getColor(ctx, R.color.danger))
                setOnClickListener {
                    if (cId <= 0) Toast.makeText(ctx,
                        "ID pelanggan belum terbaca, muat ulang dulu",
                        Toast.LENGTH_SHORT).show()
                    else confirmDeactivateCustomer(cId, name)
                }
            }
            btnRow2.addView(btnDelete)

            if (!isCashier()) cardContent.addView(btnRow2)

            // Hapus permanen: Admin saja (gerbang positif isAdmin,
            // bukan sekadar bukan kasir), baris sendiri agar tidak
            // sempit, konfirmasi ketik nama di dialog.
            if (RoleGuard.isAdmin()) {
                val btnRow3 = LinearLayout(ctx).apply {
                    orientation = LinearLayout.HORIZONTAL
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dpPx(6) }
                }
                val nameReadable = name.isNotBlank() && name != "Nama belum terbaca"
                val btnDeletePermanent = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT)
                    text = when {
                        cId <= 0 -> "🗑️ Hapus Permanen (ID belum terbaca)"
                        !nameReadable -> "🗑️ Hapus Permanen (nama belum terbaca)"
                        else -> "🗑️ Hapus Permanen"
                    }
                    isEnabled = cId > 0 && nameReadable
                    textSize = 11f
                    setTextColor(ContextCompat.getColor(ctx, R.color.danger))
                    setOnClickListener {
                        if (cId <= 0 || !nameReadable) Toast.makeText(ctx,
                            "Nama/ID pelanggan belum terbaca, muat ulang dulu",
                            Toast.LENGTH_SHORT).show()
                        else confirmDeleteCustomerPermanent(cId, name)
                    }
                }
                btnRow3.addView(btnDeletePermanent)
                cardContent.addView(btnRow3)
            }
            card.addView(cardContent)
            container.addView(card)
        }
        if (filteredAll.size > filtered.size) {
            container.addView(Button(ctx).apply {
                text = "Tampilkan Berikutnya (${filtered.size} dari ${filteredAll.size})"
                minHeight = (52 * resources.displayMetrics.density).toInt()
                setOnClickListener { visibleCount += 30; renderCustomers() }
            })
        }
        // Label sebagian sudah di atas daftar (meta/limit jujur).
        binding.scrollCustomers.post { binding.scrollCustomers.scrollTo(0, scrollY) }
    }

    private fun confirmToggleIsolir(customerId: Int, name: String, currentlySuspended: Boolean) {
        val ctx = context ?: return
        if (isCashier()) {
            Toast.makeText(ctx, "Menu ini khusus Admin. Kasir hanya pembayaran dan menu aman.", Toast.LENGTH_LONG).show()
            return
        }
        val actionTitle = if (currentlySuspended) "Buka Isolir" else "Isolir Pelanggan"
        val actionMsg = if (currentlySuspended) 
            // v194 label jujur sesuai server: buka manual = AKTIF,
            // BUKAN bebas auto-isolir; tunggakan jatuh tempo bisa
            // diisolir lagi cron berikutnya.
            "Buka isolir untuk $name? Status menjadi AKTIF dan " +
            "online lagi. Ini TIDAK membebaskan dari auto-isolir: " +
            "bila masih menunggak jatuh tempo, cron isolir " +
            "berikutnya bisa mengisolir lagi."
            else "Yakin ingin mengisolir koneksi $name di MikroTik?"

        AlertDialog.Builder(ctx)
            .setTitle(actionTitle)
            .setMessage(actionMsg)
            .setPositiveButton(if (currentlySuspended) "Ya, Buka Isolir" else "Ya, Isolir") { _, _ ->
                toggleCustomerIsolation(customerId, currentlySuspended)
            }
            .setNegativeButton("Batal", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private fun toggleCustomerIsolation(customerId: Int, currentlySuspended: Boolean) {
        val ctx = context ?: return
        lifecycleScope.launch {
            val endpoint = if (currentlySuspended) "unisolate-customer" else "isolate-customer"
            val url = "${getBaseUrl()}/api/customer/app/admin/$endpoint"

            val bodyJson = JSONObject().apply {
                put("customerId", customerId)
                put("id", customerId)
            }.toString()

            val resStr = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    httpClient().newCall(req).execute().use { resp ->
                        resp.code to resp.body?.string()
                    }
                } catch (_: Exception) { null }
            }

            if (resStr?.second != null) {
                try {
                    val json = JSONObject(resStr.second!!)
                    val ok = net.gobes.billing.util.JsonRows.httpSuccess(resStr.first, json)
                    val msg = net.gobes.billing.util.JsonRows.clean(json, "message").ifBlank {
                        if (ok) "Status isolir berhasil diperbarui" else "Status isolir gagal diubah" }
                    Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show()
                } catch (_: Exception) {
                    Toast.makeText(ctx, "Jawaban server tidak terbaca, status belum tentu berubah", Toast.LENGTH_LONG).show()
                }
                _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
            } else {
                Toast.makeText(ctx, "Gagal mengubah status isolir di server", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun showAddCustomerDialog() {
        val ctx = context ?: return
        if (isCashier()) {
            Toast.makeText(ctx, "Menu ini khusus Admin. Kasir hanya pembayaran dan menu aman.", Toast.LENGTH_LONG).show()
            return
        }
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(20, 16, 20, 8)
        }

        val etName = EditText(ctx).apply { hint = "Nama Lengkap Pelanggan" }
        val etPhone = EditText(ctx).apply { hint = "Nomor WhatsApp (misal 081234567890)" }
        val etAddress = EditText(ctx).apply { hint = "Alamat Lengkap / Blok" }
        if (availablePackages.isEmpty()) {
            Toast.makeText(ctx, "Daftar paket belum terbaca. Muat ulang dulu, pelanggan tidak disimpan dengan paket karangan.", Toast.LENGTH_LONG).show()
            loadPackages()
            return
        }
        val etPppoe = EditText(ctx).apply { hint = "Nama pengguna PPPoE (wajib)" }
        val etPass = EditText(ctx).apply {
            hint = "Kata sandi PPPoE (wajib, min. 6 karakter, bukan 123456)"
            // Dialog khusus admin utama: sandi tampil utuh.
            inputType = android.text.InputType.TYPE_CLASS_TEXT
        }
        val etIsolDay = EditText(ctx).apply {
            hint = "Tgl Isolir Bulanan (1-31, kosong = tgl 2)"
            inputType = android.text.InputType.TYPE_CLASS_NUMBER
            setText("2")
        }
        val cbNoBroadcast = CheckBox(ctx).apply {
            text = "Jangan kirim Broadcast Tagihan (tgl 28)\n" +
                "Pelanggan ini dilewati broadcast tagihan tanggal 28 saja. " +
                "Tagihan, isolir, dan notifikasi pembayaran tetap jalan. " +
                "Pelanggan lain yang nomor WA-nya sama tetap menerima."
            setPaddingDp(0, 12, 0, 4)
        }

        val spinnerPkg = Spinner(ctx)
        val pkgNames = availablePackages.map {
            clean(it, "name").ifBlank { "Paket belum terbaca" }
        }
        val adapter = ArrayAdapter(ctx, android.R.layout.simple_spinner_dropdown_item, pkgNames)
        spinnerPkg.adapter = adapter

        layout.addView(etName)
        layout.addView(etPhone)
        layout.addView(etAddress)
        layout.addView(TextView(ctx).apply { text = "Pilih Paket Internet:"; setPaddingDp(0, 12, 0, 4) })
        layout.addView(spinnerPkg)
        layout.addView(etPppoe)
        layout.addView(etPass)
        layout.addView(etIsolDay)
        layout.addView(cbNoBroadcast)

        // Kunci idempotency STABIL per dialog tambah pelanggan:
        // retry/timeout dialog yang sama tidak membuat pelanggan
        // dobel di server.
        val pendingScope = "customer-create"
        val dialog = AlertDialog.Builder(ctx)
            .setTitle("Tambah Pelanggan Baru")
            .setView(android.widget.ScrollView(ctx).apply { isFillViewport = true; addView(layout) })
            .setPositiveButton("Simpan", null)
            .setNegativeButton("Batal", null)
            .create().also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
            val saveBtn = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val cancelBtn = dialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            saveBtn.setOnClickListener {
                val name = etName.text.toString().trim()
                val phone = etPhone.text.toString().trim()
                val addr = etAddress.text.toString().trim()
                val pppoe = etPppoe.text.toString().trim()
                val pass = etPass.text.toString().trim()
                val isolRaw = etIsolDay.text.toString().trim()
                val isolDay = isolRaw.takeIf { it.matches(Regex("^\\d{1,2}$")) }?.toIntOrNull()
                val pkgIdx = spinnerPkg.selectedItemPosition
                val pkgId = availablePackages.getOrNull(pkgIdx)?.let { net.gobes.billing.util.JsonRows.strictId(it, "id") } ?: 0
                val error = when {
                    isolRaw.isNotEmpty() && isolDay == null -> "Tanggal isolir wajib angka bulat 1-31 atau kosong (tgl 2)."
                    name.isEmpty() || phone.isEmpty() -> "Nama dan No. WhatsApp wajib diisi!"
                    net.gobes.billing.util.AdminV194Policy
                        .phoneValidate(phone) == null ->
                        "No. WhatsApp tidak valid; pakai nomor HP Indonesia (08…/628…/+628…)."
                    pppoe.isEmpty() -> "Nama pengguna PPPoE wajib diisi, tidak diisi nomor HP otomatis."
                    pass.length < 6 || pass == "123456" ->
                        "Kata sandi wajib min. 6 karakter dan bukan 123456."
                    isolDay != null && isolDay !in 1..31 -> "Tanggal isolir wajib 1-31 atau kosong (tgl 2)."
                    pkgId <= 0 -> "Paket belum terbaca, muat ulang dulu."
                    else -> null
                }
                if (error != null) {
                    Toast.makeText(ctx, error, Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                val noBroadcast = if (cbNoBroadcast.isChecked) 1 else 0
                val idempotencyKey = net.gobes.billing.util.PendingSubmit.keyFor(
                    pendingScope,
                    "$name:$phone:$addr:$pkgId:$pppoe:$pass:${isolDay ?: 2}:$noBroadcast",
                    "apk-customer-create-")
                if (idempotencyKey == null) {
                    Toast.makeText(ctx, net.gobes.billing.util.PendingSubmit.BLOCKED_HINT,
                        Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                saveBtn.isEnabled = false; cancelBtn.isEnabled = false
                saveBtn.text = "Menyimpan…"
                dialog.setCancelable(false)
                dialog.setCanceledOnTouchOutside(false)
                DialogInputs.lock(layout)
                // Kosong = tanggal isolir bawaan tgl 2, tidak crash.
                processCreateCustomer(name, phone, addr, pkgId, pppoe, pass, isolDay ?: 2, noBroadcast, idempotencyKey) { outcome ->
                    net.gobes.billing.util.PendingSubmit.clear(pendingScope, outcome)
                    if (outcome == SubmitOutcome.SUCCESS) { if (dialog.isShowing) dialog.dismiss() }
                    else {
                        saveBtn.tag = null
                        // Penolakan pasti: isian dibuka lagi. Hasil tak
                        // diketahui: tetap terkunci, retry kunci sama.
                        if (outcome == SubmitOutcome.REJECTED) DialogInputs.unlock(layout)
                        dialog.setCancelable(true)
                        dialog.setCanceledOnTouchOutside(true)
                        saveBtn.isEnabled = true; cancelBtn.isEnabled = true
                        saveBtn.text = "Simpan"
                    }
                }
            }
        }
        dialog.show()
    }

    private fun processCreateCustomer(name: String, phone: String, address: String, packageId: Int, pppoe: String, pass: String, isolateDay: Int, noBroadcastTagihan: Int, idempotencyKey: String, onResult: (SubmitOutcome) -> Unit = {}) {
        val ctx = context ?: run { onResult(SubmitOutcome.REJECTED); return }
        lifecycleScope.launch {
            Toast.makeText(ctx, "Mendaftarkan pelanggan...", Toast.LENGTH_SHORT).show()
            val url = "${getBaseUrl()}/api/customer/app/admin/customers/create"

            val bodyJson = JSONObject().apply {
                put("name", name)
                put("phone", phone)
                put("address", address)
                put("package_id", packageId)
                put("pppoe_username", pppoe)
                put("pppoe_password", pass)
                put("isolate_day", isolateDay)
                put("no_broadcast_tagihan", noBroadcastTagihan)
                put("idempotency_key", idempotencyKey)
            }.toString()

            val (outcome, message) = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = httpClient().newCall(req).execute()
                    val json = try { JSONObject(resp.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                    val newId = net.gobes.billing.util.JsonRows.strictId(json, "customerId")
                        ?: net.gobes.billing.util.JsonRows.strictId(json.optJSONObject("data"), "customerId")
                        ?: net.gobes.billing.util.JsonRows.strictId(json.optJSONObject("data"), "id")
                    val classified = SubmitOutcomeClassifier.classify(resp.code,
                        net.gobes.billing.util.JsonRows.strictBoolean(json, "success"))
                    // Centang BC28 wajib terbaca cocok dari server;
                    // server lama yang mengabaikannya tidak boleh
                    // dilaporkan berhasil dicentang.
                    val savedNoBroadcast =
                        net.gobes.billing.util.JsonRows.strictCountInt(json, "no_broadcast_tagihan")
                            ?: net.gobes.billing.util.JsonRows.strictCountInt(
                                json.optJSONObject("data"), "no_broadcast_tagihan")
                    val noBroadcastUnproven = classified == SubmitOutcome.SUCCESS &&
                        noBroadcastTagihan == 1 && savedNoBroadcast != 1
                    Pair(if (classified == SubmitOutcome.SUCCESS &&
                            (newId == null || noBroadcastUnproven))
                        SubmitOutcome.UNKNOWN else classified,
                        if (classified == SubmitOutcome.SUCCESS && newId == null)
                            "Pelanggan dilaporkan berhasil tetapi ID-nya belum terbaca; jangan daftar lagi, periksa daftar dulu."
                        else if (noBroadcastUnproven)
                            "Pelanggan terdaftar tetapi centang Jangan kirim Broadcast Tagihan (tgl 28) belum terbaca tersimpan; jangan daftar lagi, periksa lewat Ubah Pelanggan."
                        else net.gobes.billing.util.JsonRows.clean(json, "message").ifBlank { "" })
                } catch (_: Exception) { Pair(SubmitOutcome.UNKNOWN, "") }
            }

            val success = outcome == SubmitOutcome.SUCCESS
            if (success) {
                Toast.makeText(ctx, AdminCrud.cleanText(message).ifBlank { "Pelanggan \"$name\" berhasil didaftarkan!" }, Toast.LENGTH_LONG).show()
                _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
            } else {
                Toast.makeText(ctx, AdminCrud.cleanText(message).ifBlank { "Gagal mendaftarkan pelanggan" }, Toast.LENGTH_LONG).show()
            }
            onResult(outcome)
        }
    }

    private fun showEditCustomerDialog(c: JSONObject) {
        val ctx = context ?: return
        if (isCashier()) {
            Toast.makeText(ctx, "Menu ini khusus Admin. Kasir hanya pembayaran dan menu aman.", Toast.LENGTH_LONG).show()
            return
        }
        val cId = net.gobes.billing.util.JsonRows.strictId(c, "id") ?: 0
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(20, 16, 20, 8)
        }

        // Daftar paket kosong tidak mengunci edit: opsi Tanpa paket +
        // paket saat ini tetap dipertahankan apa adanya di bawah.
        val etName = EditText(ctx).apply { setText(cleanName(c)) }
        val etPhone = EditText(ctx).apply { setText(clean(c, "phone")) }
        val etAddress = EditText(ctx).apply { setText(clean(c, "address")) }
        val etPppoe = EditText(ctx).apply { setText(clean(c, "pppoe_username")) }
        // Nilai tersimpan tampil utuh khusus admin utama bila
        // server mengirimnya; tidak berubah = tidak dikirim
        // ulang (validasi sandi baru tidak mengunci edit lain).
        val storedPass = clean(c, "pppoe_password_display")
            .ifBlank { clean(c, "pppoe_password") }
        val etPass = EditText(ctx).apply {
            hint = "Kosongkan bila kata sandi tidak diubah"
            inputType = android.text.InputType.TYPE_CLASS_TEXT
            if (storedPass.isNotBlank()) setText(storedPass)
        }
        val curIsol = net.gobes.billing.util.JsonRows
            .strictCountInt(c, "isolate_day") ?: 0
        val etIsolDay = EditText(ctx).apply {
            inputType = android.text.InputType.TYPE_CLASS_NUMBER
            // Belum terbaca/tidak sah = kosong (tanggal lama tetap),
            // jangan diganti 2 diam-diam.
            setText(if (curIsol in 1..31) curIsol.toString() else "")
            hint = "Tgl Isolir Bulanan (1-31), kosong = tetap"
        }
        // Centang BC28: nilai server belum terbaca (APK baru vs
        // server lama) = checkbox mati + field tidak dikirim,
        // nilai lama tidak diam-diam dilepas.
        val curNoBroadcast = net.gobes.billing.util.JsonRows
            .strictCountInt(c, "no_broadcast_tagihan")?.takeIf { it == 0 || it == 1 }
        val cbNoBroadcast = CheckBox(ctx).apply {
            text = "Jangan kirim Broadcast Tagihan (tgl 28)" +
                (if (curNoBroadcast == null) " (belum terbaca dari server — tidak diubah)" else "") +
                "\nPelanggan ini dilewati broadcast tagihan tanggal 28 saja. " +
                "Tagihan, isolir, dan notifikasi pembayaran tetap jalan. " +
                "Pelanggan lain yang nomor WA-nya sama tetap menerima."
            isChecked = curNoBroadcast == 1
            isEnabled = curNoBroadcast != null
            setPaddingDp(0, 12, 0, 4)
        }

        val spinnerPkg = Spinner(ctx)
        // package_id HILANG/rusak != tanpa paket. Hilang = placeholder
        // "belum terbaca, dibiarkan = tidak diubah" (id -1, field
        // tidak dikirim). Eksplisit 0/null = memang Tanpa paket.
        val pkgFieldPresent = c.has("package_id")
        val curPkgRaw = if (pkgFieldPresent && !c.isNull("package_id"))
            c.opt("package_id") else null
        val curPkgId: Int? = when {
            !pkgFieldPresent -> null
            curPkgRaw == null -> 0
            else -> net.gobes.billing.util.JsonRows.strictLong(c, "package_id")
                ?.takeIf { it in 0..Int.MAX_VALUE.toLong() }?.toInt()
        }
        val pkgOptions = mutableListOf<org.json.JSONObject>()
        if (curPkgId == null) pkgOptions.add(org.json.JSONObject().apply {
            put("id", -1)
            put("name", "Paket belum terbaca — dibiarkan = tidak diubah")
        })
        pkgOptions.add(org.json.JSONObject().apply {
            put("id", 0); put("name", "Tanpa paket")
        })
        pkgOptions.addAll(availablePackages)
        if (curPkgId != null && curPkgId > 0 && pkgOptions.none { net.gobes.billing.util.JsonRows.strictId(it, "id") == curPkgId }) {
            // Paket saat ini tidak ada di daftar: pertahankan sebagai
            // opsi sesudah Tanpa paket, jangan memilih paket lain.
            pkgOptions.add(1, org.json.JSONObject().apply {
                put("id", curPkgId)
                put("name", clean(c, "package_name").ifBlank { "Paket #$curPkgId" } + " (paket saat ini)")
            })
        }
        val pkgNames = pkgOptions.map {
            clean(it, "name").ifBlank { "Paket belum terbaca" }
        }
        val adapter = ArrayAdapter(ctx, android.R.layout.simple_spinner_dropdown_item, pkgNames)
        spinnerPkg.adapter = adapter
        val selectedIdx = pkgOptions.indexOfFirst { net.gobes.billing.util.JsonRows.strictLong(it, "id") == (curPkgId?.toLong() ?: -1L) }
        spinnerPkg.setSelection(if (selectedIdx >= 0) selectedIdx else 0)

        layout.addView(TextView(ctx).apply { text = "Nama Lengkap:" })
        layout.addView(etName)
        layout.addView(TextView(ctx).apply { text = "No. WhatsApp (Masuk ID Pelanggan):" })
        layout.addView(etPhone)
        layout.addView(TextView(ctx).apply { text = "Nama pengguna PPPoE / Masuk ID:" })
        layout.addView(etPppoe)
        layout.addView(TextView(ctx).apply { text = "Kata Sandi PPPoE (biarkan/kosongkan bila tidak diganti):" })
        layout.addView(etPass)
        layout.addView(TextView(ctx).apply { text = "Alamat:" })
        layout.addView(etAddress)
        layout.addView(TextView(ctx).apply { text = "Pilih Paket Internet:" })
        layout.addView(spinnerPkg)
        layout.addView(TextView(ctx).apply { text = "Tgl Isolir Bulanan:" })
        layout.addView(etIsolDay)
        layout.addView(cbNoBroadcast)

        val dialog = AlertDialog.Builder(ctx)
            .setTitle("✏️ Ubah Pelanggan")
            .setView(android.widget.ScrollView(ctx).apply { isFillViewport = true; addView(layout) })
            .setPositiveButton("Perbarui", null)
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
            val saveBtn = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val cancelBtn = dialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            saveBtn.setOnClickListener {
                val name = etName.text.toString().trim()
                val phone = etPhone.text.toString().trim()
                val pppoe = etPppoe.text.toString().trim()
                val passRaw = etPass.text.toString().trim()
                val pass = if (passRaw == storedPass) "" else passRaw
                val addr = etAddress.text.toString().trim()
                val isolRaw = etIsolDay.text.toString().trim()
                val isolDay = isolRaw.takeIf { it.matches(Regex("^\\d{1,2}$")) }?.toIntOrNull()
                val pkgIdx = spinnerPkg.selectedItemPosition
                // -1 = paket belum terbaca & dibiarkan: tidak dikirim.
                // 0 = Tanpa paket eksplisit. >0 = paket pilihan.
                val pkgId: Int? = pkgOptions.getOrNull(pkgIdx)
                    ?.let { net.gobes.billing.util.JsonRows.strictLong(it, "id") }
                    ?.takeIf { it in 0..Int.MAX_VALUE.toLong() }?.toInt()
                val error = when {
                    isolRaw.isNotEmpty() && isolDay == null -> "Tanggal isolir wajib angka bulat 1-31 atau kosong (tetap)."
                    name.isEmpty() || phone.isEmpty() || pppoe.isEmpty() ->
                        "Nama, No. WhatsApp, dan Nama pengguna PPPoE wajib diisi."
                    net.gobes.billing.util.AdminV194Policy
                        .phoneValidate(phone) == null ->
                        "No. WhatsApp tidak valid; pakai nomor HP Indonesia (08…/628…/+628…)."
                    pass.isNotEmpty() && (pass.length < 6 || pass == "123456") ->
                        "Kata sandi baru min. 6 karakter dan bukan 123456, atau kosongkan."
                    isolDay != null && isolDay !in 1..31 -> "Tanggal isolir wajib 1-31 atau kosong (tetap)."
                    else -> null
                }
                if (error != null) {
                    Toast.makeText(ctx, error, Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                fun doSave() {
                    saveBtn.isEnabled = false; cancelBtn.isEnabled = false
                    saveBtn.text = "Menyimpan…"
                    dialog.setCancelable(false)
                    dialog.setCanceledOnTouchOutside(false)
                    processUpdateCustomer(cId, name, phone, addr, pppoe, pass, pkgId, isolDay,
                        if (curNoBroadcast == null) null else if (cbNoBroadcast.isChecked) 1 else 0) { ok ->
                        if (ok) { if (dialog.isShowing) dialog.dismiss() }
                        else {
                            dialog.setCancelable(true)
                            dialog.setCanceledOnTouchOutside(true)
                            saveBtn.isEnabled = true; cancelBtn.isEnabled = true
                            saveBtn.text = "Perbarui"
                        }
                    }
                }
                // Audit41 integrasi: paket/tanggal isolir berubah =
                // konfirmasi manusia eksplisit, sama centang web;
                // confirm_money_settings tidak dikirim diam-diam.
                val sensitive = mutableListOf<String>()
                // Ganti password eksplisit: secret MikroTik ikut
                // berubah, pelanggan reconnect. Wajib konfirmasi.
                if (pass.isNotEmpty())
                    sensitive.add("kata sandi PPPoE (secret MikroTik berubah, pelanggan reconnect)")
                if (pkgId != null && curPkgId != null && pkgId != curPkgId)
                    sensitive.add("paket internet")
                if (isolDay != null && curIsol in 1..31 && isolDay != curIsol)
                    sensitive.add("tanggal isolir")
                if (sensitive.isEmpty()) doSave() else {
                    AlertDialog.Builder(ctx)
                        .setTitle("Konfirmasi perubahan")
                        .setMessage("Anda mengubah " +
                            sensitive.joinToString(" dan ") +
                            " pelanggan ini. Perubahan berpengaruh ke " +
                            "tagihan/isolir. Lanjutkan?")
                        .setPositiveButton("Ya, lanjutkan") { _, _ -> doSave() }
                        .setNegativeButton("Batal", null)
                        .show()
                        .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                }
            }
        }
        dialog.show()
    }

    private fun processUpdateCustomer(id: Int, name: String, phone: String, address: String, pppoe: String, pass: String, packageId: Int?, isolateDay: Int?, noBroadcastTagihan: Int?, onResult: (Boolean) -> Unit = {}) {
        val ctx = context ?: run { onResult(false); return }
        lifecycleScope.launch {
            Toast.makeText(ctx, "Memperbarui data...", Toast.LENGTH_SHORT).show()
            val url = "${getBaseUrl()}/api/customer/app/admin/customers/update"

            val bodyJson = JSONObject().apply {
                put("id", id)
                put("name", name)
                put("phone", phone)
                put("address", address)
                put("pppoe_username", pppoe)
                // Kosong = tidak diubah; field tidak dikirim agar server
                // mempertahankan password lama.
                if (pass.isNotEmpty()) put("pppoe_password", pass)
                // null = paket belum terbaca & dibiarkan: field
                // tidak dikirim, paket lama dipertahankan server.
                if (packageId != null) put("package_id", packageId)
                if (isolateDay != null) put("isolate_day", isolateDay)
                // null = centang BC28 belum terbaca & dibiarkan:
                // field tidak dikirim, nilai lama dipertahankan.
                if (noBroadcastTagihan != null)
                    put("no_broadcast_tagihan", noBroadcastTagihan)
                // Audit41: klik Perbarui dialog = konfirmasi paket/
                // tanggal isolir berubah.
                put("confirm_money_settings", 1)
            }.toString()

            val (success, message) = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = httpClient().newCall(req).execute()
                    val json = try { JSONObject(resp.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                    val data = json.optJSONObject("data")
                    val savedPkg = if (data != null && data.has("package_id") && !data.isNull("package_id"))
                        net.gobes.billing.util.JsonRows.strictId(data, "package_id") else null
                    val savedMatches = data != null &&
                        net.gobes.billing.util.JsonRows.strictId(data, "customerId") == id &&
                        (packageId == null || (packageId == 0 && data.isNull("package_id")) ||
                            savedPkg == packageId) &&
                        (isolateDay == null ||
                            net.gobes.billing.util.JsonRows.strictCountInt(data, "isolate_day") == isolateDay) &&
                        (noBroadcastTagihan == null ||
                            net.gobes.billing.util.JsonRows.strictCountInt(data, "no_broadcast_tagihan") == noBroadcastTagihan) &&
                        net.gobes.billing.util.JsonRows.strictBalance(data, "balance") != null
                    Pair(resp.isSuccessful &&
                        net.gobes.billing.util.JsonRows.successTrue(json) && savedMatches,
                        if (resp.isSuccessful &&
                            net.gobes.billing.util.JsonRows.successTrue(json) && !savedMatches)
                            "Hasil ubah belum terbaca cocok dari server; muat ulang daftar sebelum mencoba lagi."
                        else net.gobes.billing.util.JsonRows.clean(json, "message").ifBlank { "" })
                } catch (_: Exception) { Pair(false, "") }
            }

            if (success) {
                Toast.makeText(ctx, AdminCrud.cleanText(message).ifBlank { "Data pelanggan berhasil diperbarui!" }, Toast.LENGTH_SHORT).show()
                _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
            } else {
                Toast.makeText(ctx, AdminCrud.cleanText(message).ifBlank { "Gagal memperbarui data" }, Toast.LENGTH_LONG).show()
            }
            onResult(success)
        }
    }

    // Audit43 S2: label + perilaku sama web: nonaktifkan (soft),
    // bukan hapus. Tagihan/saldo/riwayat + akun MikroTik utuh.
    private fun confirmDeactivateCustomer(customerId: Int, customerName: String) {
        val ctx = context ?: return
        if (isCashier()) {
            Toast.makeText(ctx, "Menu ini khusus Admin. Kasir hanya pembayaran dan menu aman.", Toast.LENGTH_LONG).show()
            return
        }
        AlertDialog.Builder(ctx)
            .setTitle("Nonaktifkan Pelanggan")
            .setMessage("Nonaktifkan pelanggan \"$customerName\"? " +
                "Tagihan, saldo, dan riwayat pelanggan tetap utuh, " +
                "akun MikroTik tidak dihapus.")
            .setPositiveButton("Nonaktifkan") { _, _ ->
                processDeactivateCustomer(customerId)
            }
            .setNegativeButton("Batal", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private fun processDeactivateCustomer(customerId: Int) {
        val ctx = context ?: return
        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/customers/delete"

            val bodyJson = JSONObject().apply {
                put("id", customerId)
                // Klik Nonaktifkan dialog = konfirmasi eksplisit,
                // sama centang web (koordinasi uang).
                put("confirm_money_settings", 1)
            }.toString()

            val (success, message) = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = httpClient().newCall(req).execute()
                    val json = try { JSONObject(resp.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                    val data = json.optJSONObject("data")
                    val verified = data != null &&
                        net.gobes.billing.util.JsonRows.strictId(data, "customerId") == customerId &&
                        net.gobes.billing.util.JsonRows.clean(data, "status") == "inactive"
                    Pair(resp.isSuccessful && net.gobes.billing.util.JsonRows.successTrue(json) && verified,
                        if (resp.isSuccessful && net.gobes.billing.util.JsonRows.successTrue(json) && !verified)
                            "Hasil nonaktifkan belum terbaca cocok dari server; muat ulang daftar sebelum mencoba lagi."
                        else net.gobes.billing.util.JsonRows.clean(json, "message").ifBlank { "" })
                } catch (_: Exception) { Pair(false, "") }
            }

            if (success) {
                Toast.makeText(ctx, AdminCrud.cleanText(message).ifBlank { "Pelanggan dinonaktifkan; riwayat tetap utuh" }, Toast.LENGTH_SHORT).show()
                _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
            } else {
                Toast.makeText(ctx, AdminCrud.cleanText(message).ifBlank { "Gagal menonaktifkan pelanggan" }, Toast.LENGTH_LONG).show()
            }
        }
    }

// Hapus pelanggan PERMANEN (keputusan Imam 2026-12-25): Admin
    // saja, ketik nama persis, secret PPPoE MikroTik dihapus server,
    // riwayat tagihan ikut terhapus dari laporan (arsip tersimpan).
    private fun normalizeDeleteName(v: String): String =
        java.text.Normalizer.normalize(v, java.text.Normalizer.Form.NFC)
            .trim().replace(Regex("\\s+"), " ").lowercase()

    private fun confirmDeleteCustomerPermanent(customerId: Int, customerName: String) {
        val ctx = context ?: return
        if (!RoleGuard.isAdmin()) {
            Toast.makeText(ctx, "Hapus permanen khusus Admin.", Toast.LENGTH_LONG).show()
            return
        }
        if (customerId <= 0 || customerName.isBlank() || customerName == "Nama belum terbaca") {
            Toast.makeText(ctx, "Nama/ID pelanggan belum terbaca, muat ulang dulu", Toast.LENGTH_LONG).show()
            return
        }
        val input = EditText(ctx).apply {
            hint = "Ketik nama pelanggan persis"
            setSingleLine(true)
        }
        val container = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(40, 16, 40, 8)
            addView(TextView(ctx).apply {
                text = "Pelanggan \"$customerName\" akan dihapus permanen dan tidak bisa dikembalikan.\n\n" +
                    "• Secret PPPoE di MikroTik dihapus dan sesi aktif diputus.\n" +
                    "• Riwayat tagihan, tiket, dan top-up ikut terhapus dari laporan. Arsip snapshot ringkas tersimpan untuk audit.\n" +
                    "• Saldo bukan nol, pembayaran menunggu verifikasi, atau perangkat terpasang akan memblokir hapus.\n" +
                    "• Kalau hanya berhenti sementara, pakai Nonaktifkan saja.\n\n" +
                    "Ketik nama pelanggan persis untuk konfirmasi:"
                textSize = 13f
            })
            addView(input)
        }
        val dialog = AlertDialog.Builder(ctx)
            .setTitle("🗑️ Hapus Permanen Pelanggan")
            .setView(container)
            .setPositiveButton("Hapus Permanen", null)
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnShowListener {
            val positive = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            positive.isEnabled = false
            input.addTextChangedListener(object : android.text.TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: android.text.Editable?) {
                    val typed = normalizeDeleteName(s?.toString() ?: "")
                    positive.isEnabled = typed.isNotEmpty() &&
                        typed == normalizeDeleteName(customerName)
                }
            })
            positive.setOnClickListener {
                val typed = input.text?.toString() ?: ""
                if (normalizeDeleteName(typed) != normalizeDeleteName(customerName)) {
                    Toast.makeText(ctx, "Nama konfirmasi belum sama persis. Hapus dibatalkan.", Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                positive.isEnabled = false
                positive.text = "Menghapus…"
                dialog.setCancelable(false)
                dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.isEnabled = false
                processDeleteCustomerPermanent(customerId, typed) { dialog.dismiss() }
            }
        }
        dialog.show()
    }

    private fun processDeleteCustomerPermanent(
        customerId: Int, confirmName: String, onDone: () -> Unit
    ) {
        val ctx = context ?: run { onDone(); return }
        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/customers/delete-permanent"
            val bodyJson = JSONObject().apply {
                put("id", customerId)
                put("confirm_name", confirmName)
                put("confirm_money_settings", 1)
            }.toString()
            // MikroTik bisa lambat: timeout khusus lebih panjang
            // daripada httpClient() biasa 15 detik.
            val longClient = OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(90, TimeUnit.SECONDS)
                .build()
            val (success, message) = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = longClient.newCall(req).execute()
                    val json = try { JSONObject(resp.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                    val data = json.optJSONObject("data")
                    val verified = data != null &&
                        net.gobes.billing.util.JsonRows.strictId(data, "customerId") == customerId &&
                        data.optBoolean("deleted", false)
                    Pair(resp.isSuccessful && net.gobes.billing.util.JsonRows.successTrue(json) && verified,
                        if (resp.isSuccessful && net.gobes.billing.util.JsonRows.successTrue(json) && !verified)
                            "Hasil hapus permanen belum terbaca cocok dari server; muat ulang daftar sebelum mencoba lagi."
                        else net.gobes.billing.util.JsonRows.clean(json, "message").ifBlank { "" })
                } catch (_: Exception) {
                    Pair(false, "Koneksi ke server gagal/timeout. Periksa daftar pelanggan dulu sebelum mencoba lagi, jangan klik berulang.")
                }
            }
            onDone()
            if (success) {
                Toast.makeText(ctx, AdminCrud.cleanText(message).ifBlank { "Pelanggan terhapus permanen" }, Toast.LENGTH_LONG).show()
                _binding?.etSearch?.text?.toString()?.trim()?.let { loadCustomers(it) }
            } else {
                Toast.makeText(ctx, AdminCrud.cleanText(message).ifBlank { "Gagal menghapus pelanggan permanen" }, Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun showSendWhatsAppDialog(c: JSONObject) {
        val ctx = context ?: return
        val cId = net.gobes.billing.util.JsonRows.strictId(c, "id") ?: 0
        val name = cleanName(c).ifBlank { "Pelanggan" }
        val phone = clean(c, "phone")
        val status = clean(c, "status")
        val pkgName = clean(c, "package_name").ifBlank { "paket belum terbaca" }

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/customer/$cId/wa-templates"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }

            var billingTpl = net.gobes.billing.util.SapaanPelanggan.sapaan(name) + "\n\nTerima kasih atas kepercayaan Kakak menggunakan layanan Gobes Net. Mohon berkenan melakukan pembayaran. Berikut tagihan layanan internet Paket $pkgName Anda.\n\nTerima kasih."
            var isolirTpl = net.gobes.billing.util.SapaanPelanggan.sapaan(name) + "\n\nMohon maaf atas ketidaknyamanan ini. Layanan internet Kakak ($pkgName) saat ini terisolir karena belum melunasi tagihan.\n\nTerima kasih."
            var successTpl = net.gobes.billing.util.SapaanPelanggan.sapaan(name) + "\n\nPembayaran tagihan internet Paket $pkgName telah berhasil kami terima. Terima kasih."
            var customTpl = net.gobes.billing.util.SapaanPelanggan.sapaan(name) + "\n\n"

            // Audit32: templateValidity server menentukan template
            // boleh dikirim. Template tidak valid teksnya kosong
            // dari server dan TIDAK diganti fallback lokal (itu
            // membuat template terlarang tampak bisa dikirim).
            var serverTemplatesRead = false
            val templateValidity = mutableMapOf<String, Pair<Boolean, String>>()
            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    val data = json.optJSONObject("data")
                    val tpls = data?.optJSONObject("templates")
                    val validity = data?.optJSONObject("templateValidity")
                    if (tpls != null && validity != null) {
                        serverTemplatesRead = true
                        billingTpl = net.gobes.billing.util.JsonRows.clean(tpls, "billing")
                        isolirTpl = net.gobes.billing.util.JsonRows.clean(tpls, "isolir")
                        successTpl = net.gobes.billing.util.JsonRows.clean(tpls, "success")
                        customTpl = net.gobes.billing.util.JsonRows.clean(tpls, "custom")
                            .ifBlank { customTpl }
                        for (key in listOf("billing", "isolir", "success")) {
                            val v = validity.optJSONObject(key)
                            templateValidity[key] = Pair(
                                net.gobes.billing.util.JsonRows.strictBoolean(v, "valid") == true,
                                net.gobes.billing.util.JsonRows.clean(v, "reason"))
                        }
                    }
                } catch (_: Exception) {}
            }

            // Audit27: kasir hanya template server (billing/isolir/
            // success) tanpa opsi kustom dan pratinjau tidak bisa
            // diedit; yang dikirim customerId+templateKey, isi pesan
            // dibuat server. Admin tetap boleh edit/kustom teks bebas.
            val cashierWa = isCashier()
            val templateKeys = listOf("billing", "isolir", "success")
            val templateTexts = listOf(billingTpl, isolirTpl, successTpl)
            fun templateInvalidReason(pos: Int): String? {
                val key = templateKeys.getOrNull(pos) ?: return null
                if (!serverTemplatesRead) {
                    return if (cashierWa)
                        "Template server belum terbaca; muat ulang sebelum mengirim."
                    else null
                }
                val v = templateValidity[key]
                return if (v?.first == true) null
                    else v?.second?.ifBlank { null }
                        ?: "Template ini tidak bisa dikirim untuk pelanggan ini."
            }
            fun templatePreview(pos: Int): String {
                val reason = templateInvalidReason(pos)
                return if (reason != null)
                    "⚠️ Template ini tidak bisa dikirim: $reason" +
                        if (cashierWa) "" else
                            "\n\nPilih Pesan Kustom / Manual bila memang ingin menulis pesan sendiri."
                else templateTexts.getOrElse(pos) { customTpl }
            }
            val baseOptions = listOf(
                "📢 Pengingat Tagihan Bulanan",
                "🔴 Pemberitahuan Terisolir (Suspended)",
                "🟢 Konfirmasi Pembayaran Lunas"
            ).mapIndexed { i, label ->
                if (templateInvalidReason(i) != null)
                    "$label (tidak bisa dikirim)" else label
            }
            val templateOptions = if (cashierWa) baseOptions
                else baseOptions + "✏️ Pesan Kustom / Manual"

            val layout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPaddingDp(20, 16, 20, 8)
            }

            val tvCustInfo = TextView(ctx).apply {
                val statusText = when (status.lowercase()) {
                    "suspended", "isolated" -> "🔴 Terisolir"
                    "ditangguhkan", "deferred" -> "🟡 Ditangguhkan"
                    "active", "aktif" -> "🟢 Aktif"
                    else -> "Status belum terbaca"
                }
                text = "Pelanggan: $name ($statusText)\nNo. WhatsApp: $phone" +
                    if (cashierWa) "\nKasir hanya mengirim template resmi; isi pesan dibuat server dan tidak bisa diubah." else ""
                setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
                textSize = 12.5f
                setPaddingDp(0, 0, 0, 12)
            }

            val tvLabelTpl = TextView(ctx).apply {
                text = "Pilih Format Template:"
                setTextColor(ContextCompat.getColor(ctx, R.color.accent))
                textSize = 11.5f
            }

            val spinnerTpl = Spinner(ctx).apply {
                adapter = ArrayAdapter(ctx, android.R.layout.simple_spinner_dropdown_item, templateOptions)
            }

            val tvLabelMsg = TextView(ctx).apply {
                text = if (cashierWa)
                    "Pratinjau Template (isi dibuat server):"
                else "Pratinjau / Ubah Pesan Sebelum Dikirim:"
                setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
                textSize = 11.5f
                setPaddingDp(0, 12, 0, 4)
            }

            val etMsg = EditText(ctx).apply {
                minLines = 5
                maxLines = 10
                isVerticalScrollBarEnabled = true
                setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
                textSize = 12f
                background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field)
                setPaddingDp(24, 20, 24, 20)
                if (cashierWa) {
                    // Pratinjau saja: tetap bisa digulir/dibaca,
                    // tidak bisa diketik/diedit kasir.
                    keyListener = null
                    isCursorVisible = false
                }
            }

            // Initial selection based on status
            if (status.equals("suspended", ignoreCase = true) || status.equals("isolated", ignoreCase = true)) {
                spinnerTpl.setSelection(1)
                etMsg.setText(templatePreview(1))
            } else {
                spinnerTpl.setSelection(0)
                etMsg.setText(templatePreview(0))
            }

            spinnerTpl.onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
                override fun onItemSelected(parent: android.widget.AdapterView<*>?, view: View?, position: Int, id: Long) {
                    when (position) {
                        0, 1, 2 -> etMsg.setText(templatePreview(position))
                        3 -> if (!cashierWa) etMsg.setText(customTpl)
                    }
                }
                override fun onNothingSelected(parent: android.widget.AdapterView<*>?) {}
            }

            layout.addView(tvCustInfo)
            layout.addView(tvLabelTpl)
            layout.addView(spinnerTpl)
            layout.addView(tvLabelMsg)
            layout.addView(etMsg)

            // Kunci idempotency stabil per pelanggan+pilihan:
            // klik dobel/retry hasil tak diketahui tidak mengirim
            // WA dobel; kunci dibersihkan hanya hasil pasti.
            val pendingScope = "wa-send-$cId"
            val waDialog = AlertDialog.Builder(ctx)
                .setTitle("💬 Kirim Pesan WhatsApp")
                .setView(android.widget.ScrollView(ctx).apply { isFillViewport = true; addView(layout) })
                .setPositiveButton("🚀 Kirim Bot Server", null)
                .setNeutralButton("📱 Buka WhatsApp", null)
                .setNegativeButton("Batal", null)
                .create()
            waDialog.setOnShowListener {
                net.gobes.billing.util.ThemeManager.styleDialog(waDialog)
                val sendBtn = waDialog.getButton(AlertDialog.BUTTON_POSITIVE)
                val cancelBtn = waDialog.getButton(AlertDialog.BUTTON_NEGATIVE)
                waDialog.getButton(AlertDialog.BUTTON_NEUTRAL)
                    .setOnClickListener {
                        val invalid = templateInvalidReason(
                            spinnerTpl.selectedItemPosition)
                        if (invalid != null) {
                            Toast.makeText(ctx,
                                "Template ini tidak bisa dikirim: $invalid",
                                Toast.LENGTH_LONG).show()
                            return@setOnClickListener
                        }
                        val finalMsg = etMsg.text.toString().trim()
                        if (finalMsg.isNotEmpty()) {
                            openWhatsAppDirect(phone, net.gobes.billing.util.SapaanPelanggan.ensure(name, finalMsg))
                            waDialog.dismiss()
                        }
                    }
                sendBtn.setOnClickListener {
                    val pos = spinnerTpl.selectedItemPosition
                    val invalid = templateInvalidReason(pos)
                    if (invalid != null) {
                        Toast.makeText(ctx,
                            "Template ini tidak bisa dikirim: $invalid",
                            Toast.LENGTH_LONG).show()
                        return@setOnClickListener
                    }
                    val finalMsg = etMsg.text.toString().trim()
                    if (finalMsg.isEmpty()) {
                        Toast.makeText(ctx, "Pesan kosong, tidak dikirim", Toast.LENGTH_SHORT).show()
                        return@setOnClickListener
                    }
                    // Template utuh (kasir selalu, Admin bila tidak
                    // diedit) dikirim sebagai customerId+templateKey;
                    // Admin yang mengedit/kustom = teks bebas.
                    val templateKey = templateKeys.getOrNull(pos)
                    val useTemplate = templateKey != null &&
                        (cashierWa || finalMsg == templateTexts[pos].trim())
                    val fingerprint = if (useTemplate)
                        "template:$cId:$templateKey"
                    else "manual:$phone:$finalMsg"
                    val idempotencyKey = net.gobes.billing.util.PendingSubmit.keyFor(
                        pendingScope, fingerprint, "apk-wa-send-")
                    if (idempotencyKey == null) {
                        Toast.makeText(ctx,
                            net.gobes.billing.util.PendingSubmit.BLOCKED_HINT,
                            Toast.LENGTH_LONG).show()
                        return@setOnClickListener
                    }
                    sendBtn.isEnabled = false; cancelBtn.isEnabled = false
                    sendBtn.text = "Mengirim…"
                    waDialog.setCancelable(false)
                    waDialog.setCanceledOnTouchOutside(false)
                    executeSendWhatsAppServer(
                        customerId = cId,
                        templateKey = if (useTemplate) templateKey else null,
                        phone = phone,
                        message = finalMsg,
                        idempotencyKey = idempotencyKey
                    ) { outcome ->
                        net.gobes.billing.util.PendingSubmit.clear(
                            pendingScope, outcome)
                        if (outcome == SubmitOutcome.SUCCESS) {
                            if (waDialog.isShowing) waDialog.dismiss()
                        } else {
                            waDialog.setCancelable(true)
                            waDialog.setCanceledOnTouchOutside(true)
                            sendBtn.isEnabled = true; cancelBtn.isEnabled = true
                            sendBtn.text = "🚀 Kirim Bot Server"
                            if (outcome == SubmitOutcome.UNKNOWN) {
                                Toast.makeText(ctx,
                                    net.gobes.billing.util.SubmitOutcomeClassifier.UNKNOWN_HINT,
                                    Toast.LENGTH_LONG).show()
                            }
                        }
                    }
                }
            }
            waDialog.show()
        }
    }

    private fun executeSendWhatsAppServer(
        customerId: Int,
        templateKey: String?,
        phone: String,
        message: String,
        idempotencyKey: String,
        onResult: (SubmitOutcome) -> Unit = {}
    ) {
        val ctx = context ?: run { onResult(SubmitOutcome.REJECTED); return }
        Toast.makeText(ctx, "Mengirim pesan via bot server...", Toast.LENGTH_SHORT).show()

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/whatsapp/send"
            val bodyJson = JSONObject().apply {
                if (templateKey != null) {
                    // Jalur template: server yang merender isi pesan
                    // dan mengambil nomor dari data pelanggan.
                    put("customerId", customerId)
                    put("templateKey", templateKey)
                } else {
                    // Teks bebas hanya Admin (server menolak kasir).
                    put("phone", phone)
                    put("message", message)
                }
                put("idempotency_key", idempotencyKey)
            }.toString()

            val resStr = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    httpClient().newCall(req).execute().use { resp ->
                        resp.code to resp.body?.string()
                    }
                } catch (_: Exception) { null }
            }

            if (resStr?.second != null) {
                try {
                    val json = JSONObject(resStr.second!!)
                    val msg = AdminCrud.clean(json, "message", "Pesan terkirim")
                    val success = net.gobes.billing.util.JsonRows.httpSuccess(resStr.first, json)
                    val uncertain = net.gobes.billing.util.JsonRows.strictBoolean(json, "uncertain") == true
                    if (success) {
                        Toast.makeText(ctx, "✅ $msg", Toast.LENGTH_LONG).show()
                    } else {
                        Toast.makeText(ctx, "⚠️ $msg", Toast.LENGTH_LONG).show()
                    }
                    onResult(when {
                        success -> SubmitOutcome.SUCCESS
                        uncertain -> SubmitOutcome.UNKNOWN
                        else -> net.gobes.billing.util.SubmitOutcomeClassifier.classify(
                            resStr.first,
                            net.gobes.billing.util.JsonRows.strictBoolean(json, "success"))
                    })
                } catch (_: Exception) {
                    Toast.makeText(ctx, "Jawaban server tidak terbaca, pesan belum tentu terkirim", Toast.LENGTH_LONG).show()
                    onResult(SubmitOutcome.UNKNOWN)
                }
            } else {
                Toast.makeText(ctx, "Gagal terhubung ke server WhatsApp, pesan belum tentu terkirim", Toast.LENGTH_LONG).show()
                onResult(SubmitOutcome.UNKNOWN)
            }
        }
    }

    private fun openWhatsAppDirect(phone: String, message: String) {
        try {
            var p = phone.replace(Regex("[^0-9]"), "")
            if (p.startsWith("08")) p = "62" + p.substring(1)
            if (!p.startsWith("62")) p = "62" + p
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/$p?text=${Uri.encode(message)}"))
            startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(context, "Tidak dapat membuka WhatsApp", Toast.LENGTH_SHORT).show()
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
            text = "Pelanggan: $customerName\nSaldo Saat Ini: ${fmt.format(currentBalance)}"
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
            .setView(android.widget.ScrollView(ctx).apply { isFillViewport = true; addView(layout) })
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
                val noteRaw = etNote.text.toString().trim()
                // v194: konfirmasi ringkasan saldo pelanggan,
                // potong wajib catatan, batas nominal, sidik konfirmasi.
                val check = net.gobes.billing.util.AdminV194Policy
                    .sellerBalanceChange(
                        if (currentBalance % 1.0 == 0.0)
                            currentBalance.toLong() else null,
                        amount,
                        if (actionType == "deduct") "deduct" else "topup",
                        true, noteRaw)
                if (!check.ok) {
                    Toast.makeText(ctx, check.message
                        .replace("Seller", "Pelanggan"),
                        Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                val confirmFingerprint = "$customerId:$amount:" +
                    "$actionType:$noteRaw:${cbWa.isChecked}"
                if (saveBtn.tag != "v194-confirmed:$confirmFingerprint") {
                    AlertDialog.Builder(ctx)
                        .setTitle("Konfirmasi saldo pelanggan")
                        .setMessage("Pelanggan: $customerName\n" +
                            check.summary +
                            "\n\nKirim perubahan saldo ini sekali?")
                        .setPositiveButton("Ya, Simpan") { _, _ ->
                            saveBtn.tag =
                                "v194-confirmed:$confirmFingerprint"
                            saveBtn.performClick() }
                        .setNegativeButton("Periksa Lagi", null)
                        .show().also {
                            net.gobes.billing.util.ThemeManager
                                .styleDialog(it) }
                    return@setOnClickListener
                }
                val note = noteRaw.ifEmpty {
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
                    val classified = SubmitOutcomeClassifier.classify(resp.code,
                        net.gobes.billing.util.JsonRows.strictBoolean(json, "success"))
                    val data = json.optJSONObject("data")
                    fun bal(k: String) = net.gobes.billing.util.JsonRows.strictBalance(data, k)
                    val before = bal("before"); val after = bal("after")
                    val delta = net.gobes.billing.util.JsonRows.strictLong(data, "delta")
                    val requested = net.gobes.billing.util.JsonRows.strictMoney(data, "requestedAmount")
                    val actual = net.gobes.billing.util.JsonRows.strictCount(data, "actualAmount")
                    val clamped = net.gobes.billing.util.JsonRows.strictBoolean(data, "clamped")
                    val dataMatches = data != null &&
                        net.gobes.billing.util.JsonRows.strictId(data, "customerId") == customerId &&
                        net.gobes.billing.util.JsonRows.clean(data, "customerName") == customerName &&
                        net.gobes.billing.util.JsonRows.clean(data, "actionType") == actionType &&
                        before != null && after != null && delta != null &&
                        requested == amount && actual != null && clamped != null &&
                        after - before == delta &&
                        actual == kotlin.math.abs(delta) &&
                        clamped == (actual != amount) &&
                        (if (actionType == "deduct") delta <= 0 else delta == amount)
                    val outcome = if (classified == SubmitOutcome.SUCCESS && !dataMatches)
                        SubmitOutcome.UNKNOWN else classified
                    val msg = if (classified == SubmitOutcome.SUCCESS && !dataMatches)
                        "Saldo dilaporkan berubah tetapi rinciannya belum terbaca cocok; jangan ulangi, periksa riwayat saldo dulu."
                    else net.gobes.billing.util.JsonRows.clean(json, "message").ifBlank {
                        if (outcome == SubmitOutcome.SUCCESS) "Berhasil" else "Gagal memperbarui saldo" }
                    Pair(outcome, msg)
                } catch (_: Exception) {
                    Pair(SubmitOutcome.UNKNOWN, "Koneksi gagal; hasil ubah saldo belum pasti, periksa riwayat saldo dulu.")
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
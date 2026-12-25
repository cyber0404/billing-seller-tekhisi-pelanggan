package net.gobes.billing.ui.admin

import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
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
import net.gobes.billing.databinding.FragmentAdminAgentsBinding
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
import net.gobes.billing.util.setPaddingDp

class AdminAgentsFragment : Fragment() {
    private var _binding: FragmentAdminAgentsBinding? = null
    private val binding get() = _binding!!

    private val colorBg = Color.parseColor("#0F172A")
    private val colorCard = Color.parseColor("#1E293B")
    private val colorWhite = Color.parseColor("#FFFFFF")
    private val colorMuted = Color.parseColor("#94A3B8")
    private val colorAccent = Color.parseColor("#38BDF8")
    private val colorGreen = Color.parseColor("#4ADE80")
    private val colorYellow = Color.parseColor("#FACC15")
    private val colorRed = Color.parseColor("#EF4444")
    private val colorBlue = Color.parseColor("#3B82F6")

    private var agentList = mutableListOf<JSONObject>()
    private var searchQuery = ""
    private var filterActive: Boolean? = null // null=semua, true=aktif, false=non-aktif
    private var restoreSearchFocus = false
    private var agentsSkipped = 0
    private var fetchSeq = 0

    /** Rupiah bulat tanpa pecahan (maximumFractionDigits = 0). */
    private fun fmtRupiah(): NumberFormat =
        NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply {
            minimumFractionDigits = 0
            maximumFractionDigits = 0
        }
    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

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
        _binding = FragmentAdminAgentsBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)

        binding.swipeRefresh.setOnRefreshListener {
            loadAgents()
        }

        loadAgents()
    }

    private fun loadAgents() {
        if (view == null) return
        val seq = ++fetchSeq
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/agents"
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
                    if (!net.gobes.billing.util.JsonRows.successTrue(json)) {
                        renderErrorUI(); return@launch
                    }
                    // Array hilang != daftar kosong: gagal jujur.
                    val arr = json.optJSONArray("data")
                        ?: run { renderErrorUI(); return@launch }
                    val (rows, skipped) = AdminCrud.objects(arr)
                    agentList.clear(); agentList.addAll(rows)
                    agentsSkipped = skipped
                    renderUI()
                    return@launch
                } catch (_: Exception) {}
            }

            renderErrorUI()
        }
    }

    private fun renderUI() {
        val ctx = context ?: return
        val container = binding.contentContainer
        container.removeAllViews()

        val fmt = fmtRupiah()
        val totalAgents = agentList.size
        var totalBalance = 0.0
        var unknownBalance = 0
        for (a in agentList) {
            val b = AdminCrud.moneyOrNull(a, "balance")
            if (b == null) unknownBalance++ else totalBalance += b
        }

        // 1. Header Summary Card + cari/filter seller
        val headerCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMargins(0, 0, 0, dp(12)) }
            radius = dp(14).toFloat()
            setCardBackgroundColor(colorCard)
        }
        val headerLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(14), dp(16), dp(14))
        }
        val tvHeaderTitle = TextView(ctx).apply {
            text = "Seller Voucher"
            setTextColor(colorWhite)
            textSize = 16f
            setTypeface(null, Typeface.BOLD)
        }
        val tvHeaderDesc = TextView(ctx).apply {
            text = "Menampilkan $totalAgents Agen  •  Saldo Beredar: ${fmt.format(totalBalance)}" +
                (if (unknownBalance > 0) " (+ $unknownBalance saldo belum terbaca)" else "") +
                (if (agentsSkipped > 0)
                    " • $agentsSkipped baris seller belum terbaca tidak ditampilkan" else "")
            setTextColor(colorAccent)
            textSize = 12.5f
            setPaddingDp(0, 6, 0, 0)
            setTypeface(null, Typeface.BOLD)
        }
        headerLayout.addView(tvHeaderTitle)
        headerLayout.addView(tvHeaderDesc)
        headerCard.addView(headerLayout)
        container.addView(headerCard)
        container.addView(AdminCrud.addButton(ctx, "➕ Tambah Seller") {
            AdminCrud.editDialog(this, "Tambah Seller",
                "/api/customer/app/admin/entity/agents/create", null,
                listOf(AdminCrud.Field("name", "Nama Seller", required = true),
                    AdminCrud.Field("username", "Nama pengguna (untuk masuk)", required = true),
                    AdminCrud.Field("password", "Kata sandi", kind = AdminCrud.Kind.PASSWORD, required = true),
                    AdminCrud.Field("phone", "No HP / WhatsApp"),
                    AdminCrud.Field("is_active", "Seller Aktif", kind = AdminCrud.Kind.SWITCH))) { loadAgents() }
        })

        val etSearch = EditText(ctx).apply {
            hint = "Cari nama / nama pengguna / nomor seller…"
            contentDescription = "Cari seller: nama, nama pengguna, atau nomor"
            setText(searchQuery)
            setSelection(text.length)
            setTextColor(colorWhite); setHintTextColor(colorMuted); textSize = 13f
            background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field)
            setPadding(dp(14), dp(10), dp(14), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMargins(0, 0, 0, dp(8)) }
            addTextChangedListener(object : android.text.TextWatcher {
                override fun beforeTextChanged(c: CharSequence?, a: Int, b: Int, d: Int) {}
                override fun onTextChanged(c: CharSequence?, a: Int, b: Int, d: Int) {}
                override fun afterTextChanged(e: android.text.Editable?) {
                    val q = e?.toString()?.trim().orEmpty()
                    if (q != searchQuery) { searchQuery = q; restoreSearchFocus = true; renderUI() }
                }
            })
        }
        container.addView(etSearch)
        if (restoreSearchFocus) {
            restoreSearchFocus = false
            etSearch.post {
                etSearch.requestFocus()
                etSearch.setSelection(etSearch.text.length)
                try {
                    (ctx.getSystemService(android.content.Context.INPUT_METHOD_SERVICE)
                        as? android.view.inputmethod.InputMethodManager)
                        ?.showSoftInput(etSearch, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT)
                } catch (_: Exception) {}
            }
        }
        val filterRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMargins(0, 0, 0, dp(12)) }
        }
        fun filterChip(label: String, value: Boolean?) = Button(ctx).apply {
            text = label; textSize = 12f; isAllCaps = false
            minHeight = dp(48); minimumHeight = dp(48)
            setPadding(dp(8), dp(4), dp(8), dp(4))
            // Audit45 R3: jalur chip filter sentral (label+status).
            net.gobes.billing.util.ThemeManager.styleFilterChip(
                this, filterActive == value)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                .apply { marginEnd = dp(6) }
            setOnClickListener { filterActive = value; renderUI() }
        }
        filterRow.addView(filterChip("Semua", null))
        filterRow.addView(filterChip("Aktif", true))
        filterRow.addView(filterChip("Non-Aktif", false))
        container.addView(filterRow)
        val deepEmployeeId = arguments?.getLong("employee_id", 0) ?: 0
        if (deepEmployeeId > 0 && agentList.none {
                net.gobes.billing.util.JsonRows.strictLong(it, "id") == deepEmployeeId }) {
            container.addView(TextView(ctx).apply {
                text = "Seller #$deepEmployeeId dari pencarian tidak ditemukan di daftar ini. Tarik untuk muat ulang."
                setTextColor(colorYellow); textSize = 12.5f
                typeface = Typeface.DEFAULT_BOLD
                setPadding(dp(4), dp(4), dp(4), dp(10))
            })
        }
        val visibleAgents = agentList.filter { a ->
            // Status tak terbaca (null) hanya tampil di Semua,
            // tidak ditebak aktif/nonaktif.
            val active = net.gobes.billing.util.JsonRows.activeFlag(a)
            (filterActive == null || filterActive == active) &&
            (searchQuery.isBlank() ||
                net.gobes.billing.util.JsonRows.clean(a, "name").contains(searchQuery, true) ||
                net.gobes.billing.util.JsonRows.clean(a, "username").contains(searchQuery, true) ||
                net.gobes.billing.util.JsonRows.clean(a, "phone").contains(searchQuery, true))
        }.let { filtered ->
            // Seller tujuan pencarian global paling atas, tidak
            // tertelan cari/filter.
            if (deepEmployeeId > 0) {
                val match = agentList.filter {
                    net.gobes.billing.util.JsonRows.strictLong(it, "id") == deepEmployeeId }
                match + filtered.filter {
                    net.gobes.billing.util.JsonRows.strictLong(it, "id") != deepEmployeeId }
            } else filtered
        }
        if (visibleAgents.isEmpty() && agentList.isNotEmpty()) {
            container.addView(TextView(ctx).apply {
                text = "Tidak ada seller yang cocok dengan cari/filter ini."
                setTextColor(colorMuted); textSize = 13f
                setPadding(dp(4), dp(12), dp(4), dp(12))
            })
        }

        if (agentList.isEmpty()) {
            val emptyCard = CardView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
                radius = dpPxF(24f)
                setCardBackgroundColor(colorCard)
            }
            val emptyLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                setPaddingDp(24, 32, 24, 32)
            }
            val tvEmpty = TextView(ctx).apply {
                text = if (agentsSkipped > 0)
                    "$agentsSkipped baris seller belum terbaca dari server; ini bukan berarti belum ada seller."
                    else "Belum ada mitra agen yang terdaftar."
                setTextColor(colorMuted)
                textSize = 13f
            }
            emptyLayout.addView(tvEmpty)
            emptyCard.addView(emptyLayout)
            container.addView(emptyCard)
            return
        }

        // 2. Agent Cards
        for (agent in visibleAgents) {
            val agentId = net.gobes.billing.util.JsonRows.strictId(agent, "id") ?: 0
            val name = AdminCrud.clean(agent, "name", "Seller Voucher")
            val username = AdminCrud.clean(agent, "username", "nama pengguna belum terbaca")
            val phone = AdminCrud.clean(agent, "phone", "nomor belum terbaca")
            val balance = AdminCrud.moneyOrNull(agent, "balance")
            val isActive = net.gobes.billing.util.JsonRows.activeFlag(agent)

            val card = CardView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMargins(0, 0, 0, dp(10)) }
                radius = dp(14).toFloat()
                setCardBackgroundColor(colorCard)
            }

            val cardLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dp(16), dp(14), dp(16), dp(14))
            }

            // Top Row (Name + Active Badge)
            val topRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val tvName = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = name
                setTextColor(colorWhite)
                textSize = 15.5f
                setTypeface(null, Typeface.BOLD)
            }
            val tvBadge = TextView(ctx).apply {
                text = when (isActive) { true -> " 🟢 AKTIF "; false -> " 🔴 NON-AKTIF "; null -> " ❔ STATUS BELUM TERBACA " }
                setTextColor(when (isActive) { true -> colorGreen; false -> colorRed; null -> colorMuted })
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setPaddingDp(16, 6, 16, 6)
                val bg = GradientDrawable().apply {
                    setColor(when (isActive) { true -> Color.parseColor("#153728"); false -> Color.parseColor("#371515"); null -> Color.parseColor("#1E293B") })
                    cornerRadius = dpPxF(14f)
                    setStroke(dpPx(2), when (isActive) { true -> colorGreen; false -> colorRed; null -> colorMuted })
                }
                background = bg
            }
            topRow.addView(tvName)
            topRow.addView(tvBadge)
            cardLayout.addView(topRow)

            // Details
            val tvDetails = TextView(ctx).apply {
                text = "👤 @$username  |  📱 $phone"
                setTextColor(colorMuted)
                textSize = 12f
                setPaddingDp(0, 6, 0, 8)
            }
            cardLayout.addView(tvDetails)

            // Balance Row
            val balanceLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPaddingDp(0, 4, 0, 14)
            }
            val tvBalLabel = TextView(ctx).apply {
                text = "Saldo Deposit: "
                setTextColor(colorMuted)
                textSize = 13f
            }
            val tvBalVal = TextView(ctx).apply {
                text = if (balance != null) fmt.format(balance) else "nominal belum terbaca"
                setTextColor(colorGreen)
                textSize = 15f
                setTypeface(null, Typeface.BOLD)
            }
            balanceLayout.addView(tvBalLabel)
            balanceLayout.addView(tvBalVal)
            cardLayout.addView(balanceLayout)

            // Topup Button
            val btnTopup = Button(ctx).apply {
                // 48dp standar: tinggi lama 90px (~30dp) memotong teks vertikal.
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
                minHeight = dp(48); minimumHeight = dp(48)
                setPadding(dp(12), dp(6), dp(12), dp(6))
                isAllCaps = false
                text = "➕ Isi Saldo Agen"
                textSize = 13f
                setBackgroundColor(colorBlue)
                setTextColor(colorWhite)
                isEnabled = agentId > 0 && balance != null
                alpha = 1f
                if (agentId <= 0 || balance == null)
                    text = "Isi Saldo (data belum terbaca)"
                setOnClickListener {
                    if (balance != null) showTopupDialog(agentId, name, balance)
                }
            }
            cardLayout.addView(btnTopup)

            cardLayout.addView(AdminCrud.buttons(ctx,
                { AdminCrud.editDialog(this, "Ubah Seller", "/api/customer/app/admin/entity/agents/$agentId/update", agent,
                    listOf(AdminCrud.Field("name", "Nama Seller", required = true),
                        AdminCrud.Field("username", "Nama pengguna (untuk masuk)", required = true),
                        AdminCrud.Field("password", "Kata sandi Baru (kosongkan bila tidak diganti)", kind = AdminCrud.Kind.PASSWORD),
                        AdminCrud.Field("phone", "No HP / WhatsApp"),
                        AdminCrud.Field("is_active", "Seller Aktif", kind = AdminCrud.Kind.SWITCH))) { loadAgents() } },
                { AdminCrud.deleteConfirm(this, "seller ini", "/api/customer/app/admin/entity/agents/$agentId/delete", soft = true) { loadAgents() } }, deleteLabel = "🚫 Nonaktifkan"))
            card.addView(cardLayout)
            container.addView(card)
        }
    }

    private fun showTopupDialog(agentId: Int, agentName: String, currentBalance: Double) {
        val ctx = context ?: return
        val fmt = fmtRupiah()

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 30, 24, 10)
        }

        val tvInfo = TextView(ctx).apply {
            text = "Agen: $agentName\nSaldo Saat Ini: ${fmt.format(currentBalance)}"
            setTextColor(colorWhite)
            textSize = 13f
            setPaddingDp(0, 0, 0, 16)
        }
        layout.addView(tvInfo)

        val tvLabelAmount = TextView(ctx).apply {
            text = "Nominal Isi Saldo (Rp):"
            setTextColor(colorAccent)
            textSize = 12f
        }
        layout.addView(tvLabelAmount)

        val etAmount = EditText(ctx).apply {
            hint = "Contoh: 100000"
            inputType = android.text.InputType.TYPE_CLASS_NUMBER
            setTextColor(colorWhite)
            setHintTextColor(colorMuted)
            textSize = 15f
            background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field)
            setPaddingDp(24, 20, 24, 20)
        }
        layout.addView(etAmount)

        // Quick amount preset chips
        val quickAmounts = listOf(50000, 100000, 250000, 500000, 1000000)
        val chipsRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPaddingDp(0, 14, 0, 10)
        }

        for (amt in quickAmounts.take(3)) {
            val btnChip = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }
                minHeight = dp(48); minimumHeight = dp(48); isAllCaps = false
                text = "${amt / 1000}k"
                textSize = 11f
                setTextColor(colorAccent)
                setOnClickListener {
                    etAmount.setText(amt.toString())
                }
            }
            chipsRow.addView(btnChip)
        }
        layout.addView(chipsRow)

        val chipsRow2 = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPaddingDp(0, 0, 0, 10)
        }
        for (amt in quickAmounts.drop(3)) {
            val btnChip = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }
                minHeight = dp(48); minimumHeight = dp(48); isAllCaps = false
                text = "${amt / 1000}k"
                textSize = 11f
                setTextColor(colorAccent)
                setOnClickListener {
                    etAmount.setText(amt.toString())
                }
            }
            chipsRow2.addView(btnChip)
        }
        layout.addView(chipsRow2)

        // Kunci idempotency STABIL per dialog + dialog tidak tutup
        // sebelum hasil: retry dari dialog sama tidak topup dua kali.

        // Isian dikunci sesudah kirim pertama: retry memakai kunci
        // + sidik yang sama persis, tidak berubah jadi conflict 409
        // dan tidak dobel. Dialog tidak bisa ditutup selama proses.
        val pendingScope = "agent-topup-$agentId"
        val dialog = AlertDialog.Builder(ctx)
            .setTitle("Isi Saldo Seller Voucher")
            .setView(layout)
            .setPositiveButton("Isi Saldo Sekarang", null)
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog)
            val saveBtn = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val cancelBtn = dialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            saveBtn.setOnClickListener {
                val amountText = etAmount.text.toString().trim().replace(" ", "")
                val amount = if (amountText.matches(Regex("\\d+|\\d{1,3}(\\.\\d{3})+")))
                    amountText.replace(".", "").toLongOrNull() else null
                if (amount == null || amount <= 0) {
                    Toast.makeText(ctx, "Nominal wajib angka bulat lebih dari Rp0, tanpa koma desimal.", Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                val idempotencyKey = net.gobes.billing.util.PendingSubmit.keyFor(
                    pendingScope, "$agentId:$amount", "apk-agent-topup-$agentId-")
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
                processTopup(agentId, amount, agentName, idempotencyKey) { outcome ->
                    net.gobes.billing.util.PendingSubmit.clear(pendingScope, outcome)
                    if (outcome == SubmitOutcome.SUCCESS) { if (dialog.isShowing) dialog.dismiss() }
                    else {
                        // Penolakan pasti: isian dibuka lagi. Hasil tak
                        // diketahui: tetap terkunci, retry kunci sama.
                        if (outcome == SubmitOutcome.REJECTED) DialogInputs.unlock(layout)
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

    private fun processTopup(agentId: Int, amount: Long, agentName: String,
        idempotencyKey: String, onResult: (SubmitOutcome) -> Unit = {}) {
        val ctx = context ?: run { onResult(SubmitOutcome.REJECTED); return }
        val fmt = fmtRupiah()
        Toast.makeText(ctx, "Memproses top-up...", Toast.LENGTH_SHORT).show()

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/agents/topup"
            val bodyJson = JSONObject().apply {
                put("agentId", agentId)
                put("amount", amount)
                put("idempotency_key", idempotencyKey)
            }.toString()

            val (outcome, serverMessage) = withContext(Dispatchers.IO) {
                try {
                    val reqBody = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody).build()
                    val resp = httpClient().newCall(req).execute()
                    val json = try { JSONObject(resp.body?.string() ?: "{}") }
                        catch (_: Exception) { JSONObject() }
                    Pair(SubmitOutcomeClassifier.classify(resp.code,
                        net.gobes.billing.util.JsonRows.strictBoolean(json, "success")),
                        net.gobes.billing.util.JsonRows.clean(json, "message").ifBlank { "" })
                } catch (_: Exception) { Pair(SubmitOutcome.UNKNOWN, "") }
            }

            val success = outcome == SubmitOutcome.SUCCESS
            if (success) {
                Toast.makeText(ctx, serverMessage.ifBlank {
                    "✅ Top-up ${fmt.format(amount)} ke agen \"$agentName\" berhasil!" }, Toast.LENGTH_LONG).show()
                loadAgents()
            } else {
                Toast.makeText(ctx, serverMessage.ifBlank {
                    if (outcome == SubmitOutcome.UNKNOWN) SubmitOutcomeClassifier.UNKNOWN_HINT else "Gagal memproses top-up ke agen. Isian dibuka lagi." }, Toast.LENGTH_LONG).show()
            }
            onResult(outcome)
        }
    }

    private fun renderErrorUI() {
        val ctx = context ?: return
        val container = binding.contentContainer
        container.removeAllViews()

        val card = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCard)
        }
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPaddingDp(24, 32, 24, 32)
        }
        val tvErr = TextView(ctx).apply {
            text = "⚠️ Gagal mengambil data agen.\nTarik ke bawah untuk memuat ulang."
            setTextColor(colorMuted)
            textSize = 13f
            gravity = Gravity.CENTER
        }
        val btnRetry = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
            text = "Coba Lagi"
            minHeight = dp(48); minimumHeight = dp(48)
            setTextColor(colorAccent)
            setOnClickListener { loadAgents() }
        }
        layout.addView(tvErr)
        layout.addView(btnRetry)
        card.addView(layout)
        container.addView(card)
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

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

    /** Rupiah tanpa ,00 bila utuh (sen tetap tampil bila ada). */
    private fun fmtRupiah(): NumberFormat =
        NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply {
            minimumFractionDigits = 0
            maximumFractionDigits = 2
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

        binding.swipeRefresh.setOnRefreshListener {
            loadAgents()
        }

        loadAgents()
    }

    private fun loadAgents() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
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

            binding.swipeRefresh.isRefreshing = false

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (json.optBoolean("success", true) == false) {
                        renderErrorUI(); return@launch
                    }
                    val arr = json.optJSONArray("data") ?: JSONArray()
                    agentList.clear()
                    for (i in 0 until arr.length()) {
                        agentList.add(arr.getJSONObject(i))
                    }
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
        for (a in agentList) {
            totalBalance += a.optDouble("balance", 0.0)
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
            text = "Total $totalAgents Agen  •  Saldo Beredar: ${fmt.format(totalBalance)}"
            setTextColor(colorAccent)
            textSize = 12.5f
            setPadding(0, 6, 0, 0)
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
                    AdminCrud.Field("username", "Username (untuk login)", required = true),
                    AdminCrud.Field("password", "Password", kind = AdminCrud.Kind.PASSWORD, required = true),
                    AdminCrud.Field("phone", "No HP / WhatsApp"),
                    AdminCrud.Field("is_active", "Seller Aktif", kind = AdminCrud.Kind.SWITCH))) { loadAgents() }
        })

        val etSearch = EditText(ctx).apply {
            hint = "Cari nama / username / nomor seller…"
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
            setTextColor(if (filterActive == value) colorWhite else colorMuted)
            setBackgroundColor(if (filterActive == value) colorBlue else colorCard)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                .apply { marginEnd = dp(6) }
            setOnClickListener { filterActive = value; renderUI() }
        }
        filterRow.addView(filterChip("Semua", null))
        filterRow.addView(filterChip("Aktif", true))
        filterRow.addView(filterChip("Non-Aktif", false))
        container.addView(filterRow)
        val visibleAgents = agentList.filter { a ->
            val active = a.optInt("is_active", 1) == 1
            (filterActive == null || filterActive == active) &&
            (searchQuery.isBlank() ||
                a.optString("name").contains(searchQuery, true) ||
                a.optString("username").contains(searchQuery, true) ||
                a.optString("phone").contains(searchQuery, true))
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
                radius = 24f
                setCardBackgroundColor(colorCard)
            }
            val emptyLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                setPadding(32, 60, 32, 60)
            }
            val tvEmpty = TextView(ctx).apply {
                text = "Belum ada mitra agen yang terdaftar."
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
            val agentId = agent.optInt("id")
            val name = AdminCrud.clean(agent, "name", "Seller Voucher")
            val username = AdminCrud.clean(agent, "username", "-")
            val phone = AdminCrud.clean(agent, "phone", "-")
            val balance = agent.optDouble("balance", 0.0)
            val isActive = agent.optInt("is_active", 1) == 1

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
                text = if (isActive) " 🟢 AKTIF " else " 🔴 NON-AKTIF "
                setTextColor(if (isActive) colorGreen else colorRed)
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setPadding(16, 6, 16, 6)
                val bg = GradientDrawable().apply {
                    setColor(if (isActive) Color.parseColor("#153728") else Color.parseColor("#371515"))
                    cornerRadius = 14f
                    setStroke(2, if (isActive) colorGreen else colorRed)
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
                setPadding(0, 6, 0, 8)
            }
            cardLayout.addView(tvDetails)

            // Balance Row
            val balanceLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(0, 4, 0, 14)
            }
            val tvBalLabel = TextView(ctx).apply {
                text = "Saldo Deposit: "
                setTextColor(colorMuted)
                textSize = 13f
            }
            val tvBalVal = TextView(ctx).apply {
                text = fmt.format(balance)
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
                text = "➕ Top-Up Saldo Agen"
                textSize = 13f
                setBackgroundColor(colorBlue)
                setTextColor(colorWhite)
                setOnClickListener {
                    showTopupDialog(agentId, name, balance)
                }
            }
            cardLayout.addView(btnTopup)

            cardLayout.addView(AdminCrud.buttons(ctx,
                { AdminCrud.editDialog(this, "Edit Seller", "/api/customer/app/admin/entity/agents/$agentId/update", agent,
                    listOf(AdminCrud.Field("name", "Nama Seller", required = true),
                        AdminCrud.Field("username", "Username (untuk login)", required = true),
                        AdminCrud.Field("password", "Password Baru (kosongkan bila tidak diganti)", kind = AdminCrud.Kind.PASSWORD),
                        AdminCrud.Field("phone", "No HP / WhatsApp"),
                        AdminCrud.Field("is_active", "Seller Aktif", kind = AdminCrud.Kind.SWITCH))) { loadAgents() } },
                { AdminCrud.deleteConfirm(this, "seller ini (dinonaktifkan)", "/api/customer/app/admin/entity/agents/$agentId/delete") { loadAgents() } }))
            card.addView(cardLayout)
            container.addView(card)
        }
    }

    private fun showTopupDialog(agentId: Int, agentName: String, currentBalance: Double) {
        val ctx = context ?: return
        val fmt = fmtRupiah()

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(50, 30, 50, 10)
        }

        val tvInfo = TextView(ctx).apply {
            text = "Agen: $agentName\nSaldo Saat Ini: ${fmt.format(currentBalance)}"
            setTextColor(colorWhite)
            textSize = 13f
            setPadding(0, 0, 0, 16)
        }
        layout.addView(tvInfo)

        val tvLabelAmount = TextView(ctx).apply {
            text = "Nominal Top-Up (Rp):"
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
            setPadding(24, 20, 24, 20)
        }
        layout.addView(etAmount)

        // Quick amount preset chips
        val quickAmounts = listOf(50000, 100000, 250000, 500000, 1000000)
        val chipsRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 14, 0, 10)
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
            setPadding(0, 0, 0, 10)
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

        AlertDialog.Builder(ctx)
            .setTitle("Top-Up Saldo Seller Voucher")
            .setView(layout)
            .setPositiveButton("Top-Up Sekarang") { _, _ ->
                val amountStr = etAmount.text.toString().trim()
                val amount = amountStr.toDoubleOrNull() ?: 0.0
                if (amount <= 0) {
                    Toast.makeText(ctx, "Nominal tidak valid!", Toast.LENGTH_SHORT).show()
                } else {
                    processTopup(agentId, amount, agentName)
                }
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun processTopup(agentId: Int, amount: Double, agentName: String) {
        val ctx = context ?: return
        val fmt = fmtRupiah()
        Toast.makeText(ctx, "Memproses top-up...", Toast.LENGTH_SHORT).show()

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/agents/topup"
            val bodyJson = JSONObject().apply {
                put("agentId", agentId)
                put("amount", amount)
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
                Toast.makeText(ctx, "✅ Top-up ${fmt.format(amount)} ke agen \"$agentName\" berhasil!", Toast.LENGTH_LONG).show()
                loadAgents()
            } else {
                Toast.makeText(ctx, "Gagal memproses top-up ke agen", Toast.LENGTH_LONG).show()
            }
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
            radius = 24f
            setCardBackgroundColor(colorCard)
        }
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(32, 48, 32, 48)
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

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
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.databinding.FragmentAdminTicketsBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class AdminTicketsFragment : Fragment() {
    private var _binding: FragmentAdminTicketsBinding? = null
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

    private var allTickets = mutableListOf<JSONObject>()
    private var openCount = 0
    private var activeFilter = "all" // all, open, resolved, closed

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
        _binding = FragmentAdminTicketsBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        binding.swipeRefresh.setOnRefreshListener {
            loadTickets()
        }

        loadTickets()
    }

    private fun loadTickets() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/tickets"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }

            if (_binding == null) return@launch
            binding.swipeRefresh.isRefreshing = false

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (json.optBoolean("success", true) == false) {
                        renderErrorUI(); return@launch
                    }
                    val data = json.optJSONObject("data")
                    allTickets.clear()

                    if (data != null) {
                        openCount = data.optInt("openCount", 0)
                        val arr = data.optJSONArray("tickets") ?: JSONArray()
                        for (i in 0 until arr.length()) {
                            allTickets.add(arr.getJSONObject(i))
                        }
                    } else {
                        val arr = json.optJSONArray("data") ?: JSONArray()
                        for (i in 0 until arr.length()) {
                            val t = arr.getJSONObject(i)
                            allTickets.add(t)
                            if (t.optString("status", "").equals("open", ignoreCase = true)) {
                                openCount++
                            }
                        }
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

        // 1. Header Card with Open Count Badge
        val headerCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMargins(0, 0, 0, 16) }
            radius = 24f
            setCardBackgroundColor(colorCard)
        }
        val headerLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(32, 28, 32, 28)
        }
        val tvHeaderTitle = TextView(ctx).apply {
            text = "🎫 Tiket Bantuan & Gangguan"
            setTextColor(colorWhite)
            textSize = 18f
            setTypeface(null, Typeface.BOLD)
        }

        val badgeRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 10, 0, 0)
            gravity = Gravity.CENTER_VERTICAL
        }

        val tvOpenBadge = TextView(ctx).apply {
            text = if (openCount > 0) " ⏳ $openCount Tiket Membutuhkan Penanganan " else " ✅ Semua Tiket Selesai "
            setTextColor(if (openCount > 0) colorYellow else colorGreen)
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setPadding(20, 8, 20, 8)
            val bg = GradientDrawable().apply {
                setColor(if (openCount > 0) Color.parseColor("#372E15") else Color.parseColor("#153728"))
                cornerRadius = 16f
                setStroke(2, if (openCount > 0) colorYellow else colorGreen)
            }
            background = bg
        }
        badgeRow.addView(tvOpenBadge)

        headerLayout.addView(tvHeaderTitle)
        headerLayout.addView(badgeRow)
        headerCard.addView(headerLayout)
        container.addView(headerCard)

        // 2. Filter Buttons Row
        val filterRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMargins(0, 0, 0, 18) }
        }

        fun createFilterButton(label: String, filterKey: String): Button {
            return Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                layoutParams = LinearLayout.LayoutParams(0, 80, 1f).apply {
                    marginEnd = 6
                }
                text = label
                textSize = 10.5f
                val isSelected = activeFilter == filterKey
                setTextColor(if (isSelected) colorAccent else colorMuted)
                alpha = if (isSelected) 1.0f else 0.6f
                setOnClickListener {
                    activeFilter = filterKey
                    renderUI()
                }
            }
        }

        filterRow.addView(createFilterButton("Semua", "all"))
        filterRow.addView(createFilterButton("Baru/Diproses", "open"))
        filterRow.addView(createFilterButton("Selesai", "resolved"))
        filterRow.addView(createFilterButton("Ditutup/Batal", "closed"))
        container.addView(filterRow)

        // Filter List
        val filteredList = allTickets.filter { t ->
            val status = t.optString("status", "open").lowercase()
            when (activeFilter) {
                "open" -> status in setOf("open", "pending", "in_progress", "assigned")
                "resolved" -> status == "resolved"
                "closed" -> status in setOf("closed", "cancelled", "canceled")
                else -> true
            }
        }

        if (filteredList.isEmpty()) {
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
                text = "Tidak ada tiket untuk kategori ini."
                setTextColor(colorMuted)
                textSize = 13f
            }
            emptyLayout.addView(tvEmpty)
            emptyCard.addView(emptyLayout)
            container.addView(emptyCard)
            return
        }

        // 3. Ticket Cards
        for (ticket in filteredList) {
            val id = ticket.optInt("id")
            fun clean(k: String) = ticket.optString(k, "").trim()
                .takeUnless { it.equals("null", true) || it == "-" } ?: ""
            val custName = clean("customer_name").ifBlank { "Nama belum terbaca" }
            val subject = clean("subject").ifBlank { "Keluhan belum terbaca" }
            val message = clean("message").ifBlank { "Isi keluhan belum terbaca" }
            val status = clean("status").lowercase()
            val createdAt = clean("created_at").ifBlank { "waktu belum terbaca" }

            val card = CardView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMargins(0, 0, 0, 18) }
                radius = 24f
                setCardBackgroundColor(colorCard)
            }

            val cardLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(32, 28, 32, 28)
            }

            // Top Row (Customer Name + Status Badge)
            val topRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val tvCust = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = "#TCK-$id • $custName"
                setTextColor(colorWhite)
                textSize = 14.5f
                setTypeface(null, Typeface.BOLD)
            }

            val tvStatusBadge = TextView(ctx).apply {
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setPadding(16, 6, 16, 6)

                when (status) {
                    "open", "pending" -> {
                        text = " ⏳ BARU/MENUNGGU "
                        setTextColor(colorYellow)
                        val bg = GradientDrawable().apply {
                            setColor(Color.parseColor("#372E15"))
                            cornerRadius = 14f
                            setStroke(2, colorYellow)
                        }
                        background = bg
                    }
                    "in_progress", "assigned" -> {
                        text = " 🛠️ DIPROSES "
                        setTextColor(colorAccent)
                        val bg = GradientDrawable().apply {
                            setColor(Color.parseColor("#0C2D3D"))
                            cornerRadius = 14f
                            setStroke(2, colorAccent)
                        }
                        background = bg
                    }
                    "resolved" -> {
                        text = " ✅ SELESAI "
                        setTextColor(colorGreen)
                        val bg = GradientDrawable().apply {
                            setColor(Color.parseColor("#153728"))
                            cornerRadius = 14f
                            setStroke(2, colorGreen)
                        }
                        background = bg
                    }
                    "cancelled", "canceled" -> {
                        text = " 🚫 DIBATALKAN "
                        setTextColor(colorMuted)
                        val bg = GradientDrawable().apply {
                            setColor(Color.parseColor("#27272A"))
                            cornerRadius = 14f
                            setStroke(2, colorMuted)
                        }
                        background = bg
                    }
                    else -> {
                        text = if (status == "closed") " 🔒 DITUTUP " else " ❔ STATUS BELUM TERBACA "
                        setTextColor(colorMuted)
                        val bg = GradientDrawable().apply {
                            setColor(Color.parseColor("#27272A"))
                            cornerRadius = 14f
                            setStroke(2, colorMuted)
                        }
                        background = bg
                    }
                }
            }
            topRow.addView(tvCust)
            topRow.addView(tvStatusBadge)
            cardLayout.addView(topRow)

            // Subject
            val tvSubject = TextView(ctx).apply {
                text = subject
                setTextColor(colorAccent)
                textSize = 13.5f
                setTypeface(null, Typeface.BOLD)
                setPadding(0, 10, 0, 4)
            }
            cardLayout.addView(tvSubject)

            // Message
            val tvMessage = TextView(ctx).apply {
                text = message
                setTextColor(colorWhite)
                textSize = 12.5f
                setPadding(0, 0, 0, 8)
            }
            cardLayout.addView(tvMessage)

            // Created At
            val tvDate = TextView(ctx).apply {
                text = "📅 Diajukan: $createdAt"
                setTextColor(colorMuted)
                textSize = 11f
            }
            cardLayout.addView(tvDate)

            val btnChat = Button(ctx).apply {
                text = "💬 Lihat Chat Teknisi–Pelanggan"
                setOnClickListener { openAdminTicketChat(id, custName) }
            }
            cardLayout.addView(btnChat)

            card.addView(cardLayout)
            container.addView(card)
        }
    }

    // Admin melihat SEMUA chat teknisi<->pelanggan dan boleh membalas sebagai Admin.
    private fun openAdminTicketChat(ticketId: Int, custName: String) {
        val ctx = context ?: return
        val listBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(36, 20, 36, 8) }
        val scroll = android.widget.ScrollView(ctx).apply { addView(listBox) }
        val input = android.widget.EditText(ctx).apply { hint = "Balas sebagai Admin…" }
        val rootBox = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            addView(scroll, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 700))
            addView(input)
        }
        fun render(arr: JSONArray) {
            listBox.removeAllViews()
            if (arr.length() == 0) {
                listBox.addView(TextView(ctx).apply {
                    text = "Belum ada chat teknisi–pelanggan pada tiket ini."
                    textSize = 13f
                })
            }
            for (i in 0 until arr.length()) {
                val m = arr.optJSONObject(i) ?: continue
                val role = m.optString("senderRole", m.optString("sender_role")).lowercase()
                val label = when (role) {
                    "customer" -> "Pelanggan"; "admin" -> "Admin"
                    "tech", "technician", "teknisi" -> "Teknisi"
                    else -> "Pengirim belum terbaca"
                }
                fun mc(k: String) = m.optString(k, "").trim()
                    .takeUnless { it.equals("null", true) || it == "-" } ?: ""
                val sender = mc("senderName").ifBlank { mc("sender_name") }.ifBlank { label }
                listBox.addView(TextView(ctx).apply {
                    text = "$sender ($label): " +
                        mc("message").ifBlank { "pesan belum terbaca" } + "\n" +
                        mc("createdAt").ifBlank { mc("created_at") }
                            .ifBlank { "waktu belum terbaca" }
                    textSize = 13f
                    setPadding(18, 12, 18, 12)
                })
            }
            scroll.post { scroll.fullScroll(View.FOCUS_DOWN) }
        }
        fun load() {
            if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
            viewLifecycleOwner.lifecycleScope.launch {
                val arr = withContext(Dispatchers.IO) {
                    try {
                        val req = Request.Builder()
                            .url("${getBaseUrl()}/api/customer/app/admin/tickets/$ticketId/chat?limit=200")
                            .addHeader("Authorization", "Bearer ${getToken()}")
                            .build()
                        httpClient().newCall(req).execute().use { resp ->
                            val body = resp.body?.string()
                            val json = body?.let { JSONObject(it) }
                            if (resp.isSuccessful && json?.optBoolean("success", true) != false)
                                json?.optJSONArray("data") ?: JSONArray()
                            else null
                        }
                    } catch (_: Exception) { null }
                }
                if (!isAdded) return@launch
                if (arr == null) {
                    listBox.removeAllViews()
                    listBox.addView(TextView(ctx).apply {
                        text = "⚠️ Chat gagal dimuat dari server (bukan berarti chat kosong). Tekan Muat Ulang."
                        textSize = 13f
                    })
                } else render(arr)
            }
        }
        val dialog = androidx.appcompat.app.AlertDialog.Builder(ctx)
            .setTitle("💬 Chat Tiket #$ticketId — $custName")
            .setView(rootBox)
            .setPositiveButton("Kirim sebagai Admin", null)
            .setNeutralButton("Muat Ulang", null)
            .setNegativeButton("Tutup", null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(androidx.appcompat.app.AlertDialog.BUTTON_NEUTRAL)
                .setOnClickListener { load() }
            dialog.getButton(androidx.appcompat.app.AlertDialog.BUTTON_POSITIVE)
                .setOnClickListener {
                    val message = input.text.toString().trim()
                    if (message.isEmpty()) {
                        Toast.makeText(ctx, "Pesan masih kosong.", Toast.LENGTH_SHORT).show()
                        return@setOnClickListener
                    }
                    lifecycleScope.launch {
                        val result = withContext(Dispatchers.IO) {
                            try {
                                val payload = JSONObject()
                                    .put("message", message)
                                    .put("clientMessageId", "admin-$ticketId-${System.currentTimeMillis()}")
                                val req = Request.Builder()
                                    .url("${getBaseUrl()}/api/customer/app/admin/tickets/$ticketId/chat")
                                    .addHeader("Authorization", "Bearer ${getToken()}")
                                    .post(payload.toString().toRequestBody(
                                        "application/json".toMediaType()))
                                    .build()
                                httpClient().newCall(req).execute().use { resp ->
                                    resp.body?.string()?.let { JSONObject(it) }
                                }
                            } catch (_: Exception) { null }
                        }
                        if (!isAdded) return@launch
                        if (result?.optBoolean("success") == true) {
                            input.text.clear()
                            load()
                        } else {
                            Toast.makeText(ctx,
                                result?.optString("message")?.takeIf { it.isNotBlank() }
                                    ?: "Pesan gagal terkirim; teks tidak dihapus, coba lagi.",
                                Toast.LENGTH_LONG).show()
                        }
                    }
                }
        }
        dialog.show()
        load()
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
            text = "⚠️ Gagal mengambil daftar tiket.\nTarik ke bawah untuk memuat ulang."
            setTextColor(colorMuted)
            textSize = 13f
            gravity = Gravity.CENTER
        }
        val btnRetry = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
            text = "Coba Lagi"
            setTextColor(colorAccent)
            setOnClickListener { loadTickets() }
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

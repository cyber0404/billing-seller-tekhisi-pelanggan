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
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.databinding.FragmentAdminWhatsappBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.dpPx
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AdminWhatsAppFragment : Fragment() {
    private var _binding: FragmentAdminWhatsappBinding? = null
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
        _binding = FragmentAdminWhatsappBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)

        binding.swipeRefresh.setOnRefreshListener {
            loadStatus()
        }

        loadStatus()
    }

    private var fetchSeq = 0
    private fun loadStatus() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++fetchSeq
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/whatsapp/status"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    httpClient().newCall(req).execute().use { resp ->
                        resp.code to resp.body?.string()
                    }
                } catch (_: Exception) { null }
            }

            if (_binding == null) return@launch
            if (seq != fetchSeq || view == null) return@launch
            binding.swipeRefresh.isRefreshing = false

            if (responseStr?.second != null) {
                try {
                    val json = JSONObject(responseStr.second!!)
                    val ok = net.gobes.billing.util.JsonRows.httpSuccess(responseStr.first, json)
                    if (!ok) {
                        renderErrorUI(); return@launch
                    }
                    val data = json.optJSONObject("data")
                        ?: run { renderErrorUI(); return@launch }
                    // WA nonaktif tidak boleh terlihat terhubung walau
                    // sesi lama masih "open". enabled/connected hilang
                    // atau bukan Boolean = belum terbaca, bukan
                    // ditebak aktif/terputus.
                    val enabled = net.gobes.billing.util.JsonRows
                        .strictBoolean(data, "enabled")
                    val connFlag = net.gobes.billing.util.JsonRows
                        .strictBoolean(data, "connected")
                    val statusRaw = net.gobes.billing.util.JsonRows
                        .clean(data, "status").lowercase()
                    // Tri-state: true terhubung, false terputus/
                    // nonaktif, null belum terbaca (bukan TERPUTUS).
                    val connected: Boolean? = when {
                        enabled == false -> false
                        enabled == null -> null
                        connFlag != null -> connFlag
                        statusRaw in setOf("open", "connected") -> true
                        statusRaw in setOf("close", "closed", "disconnected",
                            "logged_out", "logout") -> false
                        else -> null
                    }
                    val statusText = when {
                        enabled == false -> "WhatsApp dinonaktifkan di server"
                        connected == true -> "Terhubung"
                        connected == false -> "Terputus"
                        statusRaw.isNotBlank() ->
                            net.gobes.billing.util.JsonRows
                                .statusLabelId(statusRaw)
                                .replaceFirstChar { it.uppercase() }
                        else -> "Status WhatsApp belum terbaca dari server"
                    }
                    fun clean(k: String) =
                        net.gobes.billing.util.JsonRows.clean(data, k)
                    val number = clean("number")
                    val name = clean("name")

                    renderUI(connected, statusText, number, name, data)
                    return@launch
                } catch (_: Exception) {}
            }

            renderErrorUI()
        }
    }

    private fun renderUI(connected: Boolean?, status: String, number: String, name: String, data: JSONObject = JSONObject()) {
        val ctx = context ?: return
        val container = binding.contentContainer
        container.removeAllViews()

        // 1. Header Card
        val headerCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 0, 0, 20) }
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCard)
        }
        val headerLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 28, 24, 28)
        }
        val tvHeaderTitle = TextView(ctx).apply {
            text = "📱 Gerbang Bot WhatsApp"
            setTextColor(colorWhite)
            textSize = 18f
            setTypeface(null, Typeface.BOLD)
        }
        val tvHeaderDesc = TextView(ctx).apply {
            text = "Pengiriman otomatis pengingat tagihan, notifikasi bayar lunas, peringatan isolir, dan pesan broadcast pelanggan."
            setTextColor(colorMuted)
            textSize = 12f
            setPaddingDp(0, 6, 0, 0)
        }
        headerLayout.addView(tvHeaderTitle)
        headerLayout.addView(tvHeaderDesc)
        headerCard.addView(headerLayout)
        container.addView(headerCard)

        // 2. Status Card
        val statusCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 0, 0, 20) }
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCard)
        }
        val statusLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPaddingDp(24, 32, 24, 32)
        }

        // Status Indicator Circle Icon
        val statusCircle = TextView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(dpPx(56), dpPx(56)).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                setMarginsDp(0, 0, 0, 16)
            }
            gravity = Gravity.CENTER
            textSize = 36f
            text = when (connected) { true -> "🟢"; false -> "🔴"; null -> "⚪" }
        }
        statusLayout.addView(statusCircle)

        // Status Label Pill Badge
        val tvStatusBadge = TextView(ctx).apply {
            text = when (connected) {
                true -> "  TERHUBUNG  "; false -> "  TERPUTUS  "
                null -> "  BELUM TERBACA  " }
            setTextColor(when (connected) {
                true -> colorGreen; false -> colorRed; null -> colorMuted })
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPaddingDp(24, 10, 24, 10)
            val bg = GradientDrawable().apply {
                setColor(Color.parseColor(when (connected) {
                    true -> "#153728"; false -> "#371515"; null -> "#1E293B" }))
                cornerRadius = dpPxF(20f)
                setStroke(dpPx(2), when (connected) {
                    true -> colorGreen; false -> colorRed; null -> colorMuted })
            }
            background = bg
        }
        statusLayout.addView(tvStatusBadge)

        // Bot Details Layout
        val detailsLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(0, 28, 0, 0)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        fun createInfoRow(label: String, value: String, valueColor: Int = colorWhite): LinearLayout {
            return LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                setPaddingDp(0, 10, 0, 10)
                val tvLabel = TextView(ctx).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    text = label
                    setTextColor(colorMuted)
                    textSize = 13f
                }
                val tvVal = TextView(ctx).apply {
                    text = value
                    setTextColor(valueColor)
                    textSize = 13f
                    setTypeface(null, Typeface.BOLD)
                }
                addView(tvLabel)
                addView(tvVal)
            }
        }

        detailsLayout.addView(createInfoRow("Nomor Bot Server", number.ifBlank { "belum terbaca" }, colorAccent))
        detailsLayout.addView(createInfoRow("Nama Bot / Profil", name.ifBlank { "belum terbaca" }, colorWhite))
        detailsLayout.addView(createInfoRow("Status Koneksi Sesi", status,
            when (connected) { true -> colorGreen; false -> colorYellow; null -> colorMuted }))

        statusLayout.addView(detailsLayout)
        statusCard.addView(statusLayout)
        container.addView(statusCard)

        // Routing notifikasi: Telegram + aplikasi semua; WA dibatasi
        // agar nomor tidak kena banned (anti-spam satu pintu di server).
        val routing = data.optJSONObject("routing") ?: JSONObject()
        val telegram = data.optJSONObject("telegram") ?: routing.optJSONObject("telegram")
        val queue = data.optJSONObject("queue") ?: routing.optJSONObject("queue")
        // Pause hilang di semua sumber = belum terbaca (null),
        // bukan "tidak aktif" karangan.
        val pausedFlags = listOf(data, routing, queue).mapNotNull {
            net.gobes.billing.util.JsonRows.strictBoolean(it, "paused") }
        val paused: Boolean? = when {
            pausedFlags.any { it } -> true
            pausedFlags.isNotEmpty() -> false
            else -> null
        }
        val routeCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 0, 0, 20) }
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCard)
        }
        val routeLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 28, 24, 28)
        }
        routeLayout.addView(TextView(ctx).apply {
            text = "🧭 Routing Notifikasi Telegram / WhatsApp"
            setTextColor(colorWhite); textSize = 15f; setTypeface(null, Typeface.BOLD)
        })
        val tgStatus = when {
            telegram == null -> "status Telegram belum terbaca dari server"
            net.gobes.billing.util.JsonRows.strictBoolean(telegram, "connected") == true ->
                "Telegram terhubung"
            net.gobes.billing.util.JsonRows.strictBoolean(telegram, "connected") == false ||
                net.gobes.billing.util.JsonRows.strictBoolean(telegram, "enabled") == false ->
                "Telegram belum terhubung/nonaktif"
            else -> "status Telegram belum terbaca dari server"
        }
        routeLayout.addView(TextView(ctx).apply {
            text = "• ✈️ Telegram + aplikasi: SEMUA notifikasi (terputus/pulih, gangguan, tiket, laporan). $tgStatus.\n" +
                "• 💬 WhatsApp hanya: pembayaran (wajib WA admin + Telegram + aplikasi), " +
                "brute-force, briefing pagi, broadcast tagihan, isolir, OTP, balasan bot yang diminta, kiriman manual admin.\n" +
                "• 🚫 Terputus/pulih TIDAK lewat WA (anti-spam, jaga nomor dari banned).\n" +
                "• Status WA: " + when (connected) {
                    true -> "terhubung"; false -> "terputus"
                    null -> "belum terbaca" } +
                " • Antrean WA: " + (queue?.let {
                    (net.gobes.billing.util.JsonRows.strictCount(it, "pending")
                        ?: net.gobes.billing.util.JsonRows.strictCount(it, "size"))
                        ?.let { n -> "$n menunggu" } ?: "belum terbaca"
                } ?: "belum terbaca") +
                " • Pause darurat: " + when (paused) {
                    true -> "AKTIF (kiriman WA ditahan)"
                    false -> "tidak aktif"
                    null -> "belum terbaca"
                }
            setTextColor(colorMuted); textSize = 12f; setPaddingDp(0, 10, 0, 0)
            setLineSpacing(dpPxF(6f), 1f)
        })
        routeCard.addView(routeLayout)
        container.addView(routeCard)

        // 3. Test Send Action Card
        val actionCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 0, 0, 20) }
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCard)
        }
        val actionLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 28, 24, 28)
        }

        val tvActionTitle = TextView(ctx).apply {
            text = "🚀 Uji Coba Pengiriman Pesan"
            setTextColor(colorWhite)
            textSize = 15f
            setTypeface(null, Typeface.BOLD)
        }
        val tvActionDesc = TextView(ctx).apply {
            text = "Kirim pesan uji coba langsung dari bot server ke nomor WhatsApp tertentu untuk memastikan gateway berfungsi normal."
            setTextColor(colorMuted)
            textSize = 12f
            setPaddingDp(0, 4, 0, 16)
        }

        val btnTestSend = Button(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpPx(56)
            )
            text = when (connected) {
                true -> "✉️ Tes Kirim Pesan WhatsApp"
                false -> "✉️ Tes Kirim (WA belum terhubung)"
                null -> "✉️ Tes Kirim (status WA belum terbaca)" }
            textSize = 13f
            setBackgroundColor(colorBlue)
            setTextColor(colorWhite)
            alpha = 1f
            setOnClickListener {
                if (connected != true) Toast.makeText(ctx,
                    "WhatsApp belum terhubung/nonaktif; tes kirim tidak dijalankan.",
                    Toast.LENGTH_LONG).show()
                else showTestSendDialog()
            }
        }

        actionLayout.addView(tvActionTitle)
        actionLayout.addView(tvActionDesc)
        actionLayout.addView(btnTestSend)
        actionCard.addView(actionLayout)
        container.addView(actionCard)

        // 4. Feature Info Card
        val infoCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 0, 0, 20) }
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCard)
        }
        val infoLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 28, 24, 28)
        }
        val tvInfoTitle = TextView(ctx).apply {
            text = "⚡ Notifikasi Otomatis yang Terhubung"
            setTextColor(colorWhite)
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
        }
        val tvInfoContent = TextView(ctx).apply {
            text = "• 📢 Pengingat Tagihan Bulanan (Billing Reminder)\n" +
                    "• 🔴 Pemberitahuan Terisolir Otomatis (Suspension Alert)\n" +
                    "• 🟢 Konfirmasi Pembayaran Tagihan Lunas\n" +
                    "• 🎫 Tiket/gangguan/terputus-pulih lewat Telegram + aplikasi (bukan WA)\n" +
                    "• 🎟️ Pengiriman Kode Voucher Hotspot Pembeli"
            setTextColor(colorMuted)
            textSize = 12f
            setPaddingDp(0, 10, 0, 0)
            setLineSpacing(dpPxF(6f), 1f)
        }
        infoLayout.addView(tvInfoTitle)
        infoLayout.addView(tvInfoContent)
        infoCard.addView(infoLayout)
        container.addView(infoCard)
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
            text = "⚠️ Gagal terhubung ke server WhatsApp.\nTarik ke bawah untuk memuat ulang."
            setTextColor(colorMuted)
            textSize = 13f
            gravity = Gravity.CENTER
        }
        val btnRetry = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
            text = "Coba Lagi"
            setTextColor(colorAccent)
            setOnClickListener { loadStatus() }
        }
        layout.addView(tvErr)
        layout.addView(btnRetry)
        card.addView(layout)
        container.addView(card)
    }

    private fun showTestSendDialog() {
        val ctx = context ?: return
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 30, 24, 10)
        }

        val tvLabelPhone = TextView(ctx).apply {
            text = "Nomor WhatsApp Penerima:"
            setTextColor(colorWhite)
            textSize = 12f
        }
        val etPhone = EditText(ctx).apply {
            hint = "081234567890"
            setHintTextColor(colorMuted)
            setTextColor(colorWhite)
            textSize = 13f
        }

        val tvLabelMsg = TextView(ctx).apply {
            text = "Pesan Uji Coba:"
            setTextColor(colorWhite)
            textSize = 12f
            setPaddingDp(0, 16, 0, 0)
        }
        val etMessage = EditText(ctx).apply {
            hint = "Tulis pesan tes..."
            setText("Halo! Ini adalah pesan uji coba dari Bot WhatsApp ISP Server. Gateway aktif & berjalan dengan baik.")
            setHintTextColor(colorMuted)
            setTextColor(colorWhite)
            textSize = 13f
            minLines = 3
        }

        layout.addView(tvLabelPhone)
        layout.addView(etPhone)
        layout.addView(tvLabelMsg)
        layout.addView(etMessage)

        // Dialog custom WAJIB styleDialog: isi berwarna putih lama
        // dipetakan palet tema (Terang = teks gelap terbaca).
        val dialog = AlertDialog.Builder(ctx)
            .setTitle("💬 Tes Kirim Pesan WhatsApp")
            .setView(layout)
            .setPositiveButton("🚀 Kirim") { _, _ ->
                val phone = etPhone.text.toString().trim()
                val msg = etMessage.text.toString().trim()
                if (phone.isEmpty() || msg.isEmpty()) {
                    Toast.makeText(ctx, "Nomor dan pesan wajib diisi!", Toast.LENGTH_SHORT).show()
                } else {
                    executeSendTest(phone, msg)
                }
            }
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnShowListener {
            net.gobes.billing.util.ThemeManager.styleDialog(dialog)
        }
        dialog.show()
    }

    private fun executeSendTest(phone: String, message: String) {
        val ctx = context ?: return
        Toast.makeText(ctx, "Mengirim pesan...", Toast.LENGTH_SHORT).show()

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/whatsapp/send"
            val bodyJson = JSONObject().apply {
                put("phone", phone)
                put("message", message)
                // Teks bebas hanya Admin; kunci anti-dobel per klik
                // agar retry jaringan tidak mengirim tes dobel.
                put("idempotency_key",
                    "apk-wa-test-" + java.util.UUID.randomUUID().toString())
            }.toString()

            val responseStr = withContext(Dispatchers.IO) {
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

            if (responseStr?.second != null) {
                try {
                    val json = JSONObject(responseStr.second!!)
                    val ok = net.gobes.billing.util.JsonRows.httpSuccess(responseStr.first, json)
                    val msg = net.gobes.billing.util.JsonRows.clean(json, "message")
                        .ifBlank { if (ok)
                            "Pesan berhasil diproses" else "Pesan gagal diproses" }
                    if (ok) {
                        Toast.makeText(ctx, "✅ $msg", Toast.LENGTH_LONG).show()
                    } else {
                        Toast.makeText(ctx, "⚠️ $msg", Toast.LENGTH_LONG).show()
                    }
                    loadStatus()
                    return@launch
                } catch (_: Exception) {}
            }

            Toast.makeText(ctx, "Gagal mengirim pesan via server WhatsApp", Toast.LENGTH_LONG).show()
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

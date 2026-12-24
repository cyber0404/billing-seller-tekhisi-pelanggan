package net.gobes.billing.ui.admin

import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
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
import net.gobes.billing.databinding.FragmentAdminTechniciansBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class AdminTechniciansFragment : Fragment() {
    private var _binding: FragmentAdminTechniciansBinding? = null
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

    private var technicianList = mutableListOf<JSONObject>()
    private var liveLocationByTech = mutableMapOf<Int, JSONObject>()
    private var liveRefreshJob: Job? = null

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
        _binding = FragmentAdminTechniciansBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        binding.swipeRefresh.setOnRefreshListener {
            loadTechnicians()
        }

        loadTechnicians()
        liveRefreshJob?.cancel()
        liveRefreshJob = viewLifecycleOwner.lifecycleScope.launch {
            while (isActive) {
                delay(15_000)
                if (_binding != null) loadTechnicians(showRefresh = false)
            }
        }
    }

    private fun loadTechnicians(showRefresh: Boolean = true) {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        if (showRefresh) binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val responsePair = withContext(Dispatchers.IO) {
                fun fetch(path: String): String? = try {
                    val req = Request.Builder().url("${getBaseUrl()}$path")
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    httpClient().newCall(req).execute().use { resp ->
                        if (resp.isSuccessful) resp.body?.string() else null
                    }
                } catch (_: Exception) { null }
                fetch("/api/customer/app/admin/technicians") to
                    fetch("/api/customer/app/admin/technicians/live-locations")
            }
            val responseStr = responsePair.first
            val liveStr = responsePair.second

            if (_binding == null) return@launch
            binding.swipeRefresh.isRefreshing = false
            if (liveStr != null) {
                try {
                    val liveArr = JSONObject(liveStr).optJSONArray("data") ?: JSONArray()
                    liveLocationByTech.clear()
                    for (i in 0 until liveArr.length()) {
                        val row = liveArr.optJSONObject(i) ?: continue
                        liveLocationByTech[row.optInt("technician_id")] = row
                    }
                } catch (_: Exception) {}
            }

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (json.optBoolean("success", true) == false) {
                        renderErrorUI(); return@launch
                    }
                    val arr = json.optJSONArray("data") ?: JSONArray()
                    technicianList.clear()
                    for (i in 0 until arr.length()) {
                        technicianList.add(arr.getJSONObject(i))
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

        val totalTech = technicianList.size
        val activeTech = technicianList.count { it.optInt("is_active", 1) == 1 }

        // 1. Header Summary Card
        val headerCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMargins(0, 0, 0, 20) }
            radius = 24f
            setCardBackgroundColor(colorCard)
        }
        val headerLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(32, 28, 32, 28)
        }
        val tvHeaderTitle = TextView(ctx).apply {
            text = "🛠️ Tim Teknisi Lapangan"
            setTextColor(colorWhite)
            textSize = 18f
            setTypeface(null, Typeface.BOLD)
        }
        val tvHeaderDesc = TextView(ctx).apply {
            text = "Total $totalTech Teknisi terdaftar  •  $activeTech Teknisi Aktif bertugas"
            setTextColor(colorAccent)
            textSize = 12.5f
            setPadding(0, 6, 0, 0)
            setTypeface(null, Typeface.BOLD)
        }
        headerLayout.addView(tvHeaderTitle)
        headerLayout.addView(tvHeaderDesc)
        headerCard.addView(headerLayout)
        container.addView(headerCard)
        container.addView(AdminCrud.addButton(ctx, "➕ Tambah Teknisi") {
            AdminCrud.editDialog(this, "Tambah Teknisi",
                "/api/customer/app/admin/entity/technicians/create", null,
                listOf(AdminCrud.Field("name", "Nama Teknisi", required = true),
                    AdminCrud.Field("username", "Username (untuk login)", required = true),
                    AdminCrud.Field("password", "Password", kind = AdminCrud.Kind.PASSWORD, required = true),
                    AdminCrud.Field("phone", "No HP / WhatsApp"),
                    AdminCrud.Field("area", "Area Wilayah"),
                    AdminCrud.Field("is_active", "Teknisi Aktif", kind = AdminCrud.Kind.SWITCH))) { loadTechnicians() }
        })

        if (technicianList.isEmpty()) {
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
                text = "Belum ada data teknisi yang terdaftar."
                setTextColor(colorMuted)
                textSize = 13f
            }
            emptyLayout.addView(tvEmpty)
            emptyCard.addView(emptyLayout)
            container.addView(emptyCard)
            return
        }

        // 2. Technicians Cards List
        for (tech in technicianList) {
            val name = AdminCrud.clean(tech, "name", "Teknisi")
            val username = AdminCrud.clean(tech, "username", "-")
            val phone = AdminCrud.clean(tech, "phone", "-")
            val area = AdminCrud.clean(tech, "area", "Semua Wilayah")
            val isActive = tech.optInt("is_active", 1) == 1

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

            // Info details
            val tvDetails = TextView(ctx).apply {
                text = "👤 @$username\n📱 $phone\n📍 Wilayah / Area: ${if (area.isNotEmpty()) area else "Semua Wilayah"}"
                setTextColor(colorMuted)
                textSize = 12.5f
                setPadding(0, 10, 0, 16)
                setLineSpacing(4f, 1f)
            }
            cardLayout.addView(tvDetails)

            val live = liveLocationByTech[tech.optInt("id")]
            val location = live?.optJSONObject("location")
            val gpsStatus = live?.optString("gps_status", "never") ?: "never"
            val checkedIn = live?.optBoolean("checked_in", false) ?: false
            val gpsLabel = when {
                !checkedIn -> "Belum absen masuk / sudah pulang"
                gpsStatus == "online" -> "GPS terhubung"
                gpsStatus == "stale" -> "GPS mulai basi"
                gpsStatus == "offline" -> "GPS terputus"
                gpsStatus == "stopped" -> "GPS berhenti"
                else -> "GPS belum terkirim"
            }
            val ageSeconds = location?.optLong("age_seconds", -1L) ?: -1L
            val ageLabel = when {
                ageSeconds < 0 -> "belum pernah kirim"
                ageSeconds < 60 -> "$ageSeconds detik lalu"
                ageSeconds < 3600 -> "${ageSeconds / 60} menit lalu"
                else -> "${ageSeconds / 3600} jam lalu"
            }
            val integrity = live?.optJSONObject("gps_integrity")
            val integrityLabel = if (integrity?.optBoolean("active", false) == true) {
                val reasons = integrity.optJSONArray("reasons")
                val reasonText = if (reasons != null && reasons.length() > 0)
                    reasons.optString(0) else "titik GPS tidak wajar"
                "\n" + if (integrity.optString("status") == "mock")
                    "🚨 GPS PALSU terdeteksi: $reasonText. Titik dikarantina."
                else "⚠️ GPS mencurigakan: $reasonText. Titik dikarantina."
            } else ""
            val nearest = live?.optJSONObject("nearest_task")
            val nearestLabel = if (nearest != null) {
                val meters = nearest.optLong("distance_from_technician_m", -1L)
                val distance = when {
                    meters < 0 -> "jarak belum diketahui"
                    meters < 1000 -> "$meters m"
                    else -> String.format(java.util.Locale.US, "%.1f km", meters / 1000.0)
                }
                "\n🎯 Tugas terdekat: ${nearest.optString("customer_name")} ($distance)" +
                    nearest.optString("eta_text", "").takeIf { it.isNotBlank() }?.let { " • perkiraan tiba $it" }.orEmpty()
            } else ""
            val tvGps = TextView(ctx).apply {
                text = "🛰️ $gpsLabel • $ageLabel" +
                    (if (location != null && !location.isNull("accuracy_m"))
                        " • akurasi ±${location.optDouble("accuracy_m").toInt()} m" else "") +
                    (if (location != null && !location.isNull("battery_percent")) {
                        val pct = location.optInt("battery_percent")
                        " • baterai $pct%" + when {
                            location.optBoolean("battery_charging", false) -> " (mengisi daya)"
                            pct <= 10 -> " 🚨 KRITIS"
                            pct <= 20 -> " 🪫 RENDAH"
                            else -> ""
                        }
                    } else "") +
                    nearestLabel + integrityLabel
                setTextColor(
                    if (integrityLabel.isNotEmpty()) colorRed
                    else if (gpsStatus == "online" && checkedIn) colorGreen else colorYellow)
                textSize = 12.5f
                setPadding(0, 0, 0, 16)
                setLineSpacing(4f, 1f)
            }
            cardLayout.addView(tvGps)

            // Actions Row
            val actionsRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
            }

            if (phone.isNotEmpty() && phone != "-") {
                val btnWa = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = 8 }
                    text = "💬 WhatsApp"
                    textSize = 11f
                    setTextColor(colorAccent)
                    setOnClickListener {
                        openWhatsApp(phone)
                    }
                }
                actionsRow.addView(btnWa)

                val btnCall = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    text = "📞 Telepon"
                    textSize = 11f
                    setTextColor(colorGreen)
                    setOnClickListener {
                        openDialer(phone)
                    }
                }
                actionsRow.addView(btnCall)
            }

            val mapsUrl = location?.optString("maps_url", "") ?: ""
            if (mapsUrl.isNotBlank()) {
                val btnMap = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = 8 }
                    text = "🗺️ Posisi"
                    textSize = 11f
                    setTextColor(colorAccent)
                    setOnClickListener { openUrl(mapsUrl) }
                }
                actionsRow.addView(btnMap)
            }
            val routeUrl = live?.optString("route_maps_url", "") ?: ""
            if (routeUrl.isNotBlank()) {
                val btnRoute = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    text = "🧭 Rute Tugas"
                    textSize = 11f
                    setTextColor(colorGreen)
                    setOnClickListener { openUrl(routeUrl) }
                }
                actionsRow.addView(btnRoute)
            }

            if (actionsRow.childCount > 0) {
                cardLayout.addView(actionsRow)
            }

            cardLayout.addView(AdminCrud.buttons(ctx,
                { AdminCrud.editDialog(this, "Edit Teknisi", "/api/customer/app/admin/entity/technicians/${tech.optInt("id")}/update", tech,
                    listOf(AdminCrud.Field("name", "Nama Teknisi", required = true),
                        AdminCrud.Field("username", "Username (untuk login)", required = true),
                        AdminCrud.Field("password", "Password Baru (kosongkan bila tidak diganti)", kind = AdminCrud.Kind.PASSWORD),
                        AdminCrud.Field("phone", "No HP / WhatsApp"),
                        AdminCrud.Field("area", "Area Wilayah"),
                        AdminCrud.Field("is_active", "Teknisi Aktif", kind = AdminCrud.Kind.SWITCH))) { loadTechnicians() } },
                { AdminCrud.deleteConfirm(this, "teknisi ini (dinonaktifkan)", "/api/customer/app/admin/entity/technicians/${tech.optInt("id")}/delete") { loadTechnicians() } }))
            card.addView(cardLayout)
            container.addView(card)
        }
    }

    private fun openUrl(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: Exception) {
            Toast.makeText(context, "Tidak dapat membuka peta", Toast.LENGTH_SHORT).show()
        }
    }

    private fun openWhatsApp(phone: String) {
        try {
            var p = phone.replace(Regex("[^0-9]"), "")
            if (p.startsWith("08")) p = "62" + p.substring(1)
            if (!p.startsWith("62")) p = "62" + p
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/$p"))
            startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(context, "Tidak dapat membuka WhatsApp", Toast.LENGTH_SHORT).show()
        }
    }

    private fun openDialer(phone: String) {
        try {
            val intent = Intent(Intent.ACTION_DIAL, Uri.parse("tel:$phone"))
            startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(context, "Tidak dapat membuka panggilan telepon", Toast.LENGTH_SHORT).show()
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
            text = "⚠️ Gagal mengambil data teknisi.\nTarik ke bawah untuk memuat ulang."
            setTextColor(colorMuted)
            textSize = 13f
            gravity = Gravity.CENTER
        }
        val btnRetry = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
            text = "Coba Lagi"
            setTextColor(colorAccent)
            setOnClickListener { loadTechnicians() }
        }
        layout.addView(tvErr)
        layout.addView(btnRetry)
        card.addView(layout)
        container.addView(card)
    }

    override fun onDestroyView() {
        liveRefreshJob?.cancel()
        liveRefreshJob = null
        super.onDestroyView()
        _binding = null
    }
}

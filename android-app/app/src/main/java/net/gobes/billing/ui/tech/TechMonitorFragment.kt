package net.gobes.billing.ui.tech

import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.gobes.billing.service.TechMonitorPoller
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.max

/**
 * Dashboard Monitoring Teknisi (v144): user online/offline/terisolir,
 * traffic semua MikroTik (berapa pun) + total, PPPoE/voucher terpisah,
 * grafik traffic 1 jam, OLT/ONU/RX terlemah/PON, offline terlama,
 * sering putus-nyambung, peta gangguan area/ODP, riwayat notifikasi,
 * buat tiket dari user offline, Mode TV NOC.
 * Angka apa adanya dari server; belum terbaca ditampilkan "—".
 */
class TechMonitorFragment : Fragment() {
    private lateinit var root: LinearLayout
    private lateinit var statusText: TextView
    private var data: JSONObject? = null
    private var filterState = "semua"
    private var searchQuery = ""
    private var userVisibleLimit = 20
    private var highlightCustomerId: Int = 0
    private var scrollView: ScrollView? = null
    private var refreshGen = 0
    private var refreshInFlight = false
    private var searchField: EditText? = null

    private val whatsAppCallPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { WhatsAppCall.onPermissionResult(this) }

    companion object {
        fun newInstance(customerId: Int = 0): TechMonitorFragment =
            TechMonitorFragment().apply {
                arguments = Bundle().apply { putInt("customer_id", customerId) }
            }
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        highlightCustomerId = arguments?.getInt("customer_id", 0) ?: 0
        val ctx = requireContext()
        val scroll = ScrollView(ctx).apply { setBackgroundColor(Color.parseColor("#0B132B")) }
        scrollView = scroll
        root = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(14), dp(14), dp(144))
        }
        scroll.addView(root)
        return scroll
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        buildShell()
        refresh(force = true)
        viewLifecycleOwner.lifecycleScope.launch {
            while (isActive) {
                delay(30_000)
                if (isResumed) refresh(force = false)
            }
        }
        // Trafik ringan tiap 4 detik: angka bergerak nyata, bukan
        // menunggu snapshot penuh 30 detik.
        viewLifecycleOwner.lifecycleScope.launch {
            while (isActive) {
                delay(4_000)
                if (isResumed) refreshTraffic()
            }
        }
    }

    private fun clean(obj: JSONObject, key: String, fallback: String): String {
        if (obj.isNull(key)) return fallback
        val value = obj.optString(key, "").trim()
        return if (value.isBlank() || value.equals("null", true) || value.equals("N/A", true) || value.equals("undefined", true) || value.equals("NaN", true) || value == "-") fallback else value
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun text(s: String, size: Float = 13f, color: String = "#F8FAFC", bold: Boolean = false): TextView =
        TextView(requireContext()).apply {
            text = s; textSize = size; setTextColor(Color.parseColor(color))
            if (bold) setTypeface(typeface, Typeface.BOLD)
        }

    private fun card(): LinearLayout = LinearLayout(requireContext()).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundColor(Color.parseColor("#1E293B"))
        setPadding(dp(12), dp(10), dp(12), dp(10))
        layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = dp(10) }
    }

    private fun sectionTitle(s: String): TextView =
        text(s, 15f, "#38BDF8", true).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(16) }
        }

    private fun button(label: String, color: String, onClick: () -> Unit): Button =
        Button(requireContext()).apply {
            text = label; textSize = 15f; typeface = android.graphics.Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor(color))
            layoutParams = LinearLayout.LayoutParams(0, dp(60), 1f).apply { marginEnd = dp(4) }
            setOnClickListener { onClick() }
        }

    private fun buildShell() {
        root.removeAllViews()
        root.addView(text("📡 Monitoring Teknisi", 20f, "#FFFFFF", true))
        statusText = text("Memuat data jaringan…", 12f, "#CBD5E1")
        root.addView(statusText)
        val row = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(8) }
        }
        row.addView(button("🔄 Muat Ulang", "#2563EB") { refresh(force = true) })
        row.addView(button("📺 Mode TV NOC", "#7C3AED") {
            try { startActivity(Intent(requireContext(), TechTvActivity::class.java)) }
            catch (e: Exception) { toast("Mode TV gagal dibuka. Coba lagi.") }
        })
        row.addView(button("🔔 Riwayat", "#0891B2") { showHistory() })
        root.addView(row)

        val settings = card()
        val ctx = requireContext()
        settings.addView(text("Notifikasi aplikasi (online/offline)", 13f, "#FFFFFF", true))
        settings.addView(CheckBox(ctx).apply {
            text = "Suara menyebut nama user offline/pulih"
            setTextColor(Color.parseColor("#E2E8F0"))
            isChecked = TechMonitorPoller.isVoiceEnabled(ctx)
            setOnCheckedChangeListener { _, v -> TechMonitorPoller.setVoiceEnabled(ctx, v) }
        })
        settings.addView(CheckBox(ctx).apply {
            text = "Jam tenang malam 22.00–06.00 (kecuali gangguan massal/router mati)"
            setTextColor(Color.parseColor("#E2E8F0"))
            isChecked = TechMonitorPoller.isQuietHoursEnabled(ctx)
            setOnCheckedChangeListener { _, v -> TechMonitorPoller.setQuietHoursEnabled(ctx, v) }
        })
        settings.addView(text("Offline lebih dari 5 menit baru dibunyikan. Widget: tahan layar utama → Widget → GobesNet Monitoring.", 11f, "#94A3B8"))
        root.addView(settings)
    }

    private fun refresh(force: Boolean) {
        // Refresh tumpang tindih: hasil lama tidak boleh menimpa yang baru.
        if (refreshInFlight && !force) return
        val gen = ++refreshGen
        refreshInFlight = true
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/monitoring" + if (force) "?force=1" else "")
            }
            if (gen == refreshGen) refreshInFlight = false
            if (!isAdded || gen != refreshGen) return@launch
            if (result.ok) {
                data = result.json?.optJSONObject("data")
                render()
            } else {
                statusText.text = "⚠️ ${result.message}"
                if (data == null && root.findViewWithTag<View>("monitor_error") == null) {
                    root.addView(card().apply {
                        tag = "monitor_error"
                        addView(text("Data monitoring belum bisa dimuat. ${result.message}", 13f, "#FCA5A5"))
                        addView(text("Pastikan server sudah diperbarui ke v144 dan Anda sudah absen masuk.", 12f, "#CBD5E1"))
                    })
                }
            }
        }
    }

    private var trafficInFlight = false
    private fun refreshTraffic() {
        if (trafficInFlight || data == null) return
        trafficInFlight = true
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/monitoring/traffic")
            }
            trafficInFlight = false
            if (!isAdded || !result.ok) return@launch
            val d = result.json?.optJSONObject("data") ?: return@launch
            val total = d.optJSONObject("trafficTotal")
            fun setTag(tag: String, value: String) {
                (root.findViewWithTag<TextView>(tag))?.text = value
            }
            setTag("traffic_total_wan", trafficLine("🌐 Gabungan Uplink", total?.optJSONObject("combined") ?: total?.optJSONObject("wan")))
            setTag("traffic_total_pppoe", trafficLine("🏠 PPPoE", total?.optJSONObject("pppoe")))
            setTag("traffic_total_voucher", trafficLine("🎟️ Voucher", total?.optJSONObject("voucher")))
            val routers = d.optJSONArray("routers") ?: JSONArray()
            for (i in 0 until routers.length()) {
                val r = routers.optJSONObject(i) ?: continue
                val traffic = r.optJSONObject("traffic")
                val wanName = traffic?.let { if (it.isNull("wanInterface")) "" else it.optString("wanInterface", "") }
                    ?.trim()?.takeUnless { it.equals("null", true) }?.ifBlank { "belum dipilih" } ?: "belum dipilih"
                setTag("traffic_router_${r.optString("key")}_wan", trafficLine("🌐 Uplink $wanName", traffic?.optJSONObject("wan")))
                // Baris PPPoE/Voucher per router mempertahankan jumlah sesi
                // dari snapshot penuh: hanya angka trafik yang diganti.
                for (kind in listOf("pppoe" to "🏠 PPPoE", "voucher" to "🎟️ Voucher")) {
                    val view = root.findViewWithTag<TextView>("traffic_router_${r.optString("key")}_${kind.first}")
                    if (view != null) {
                        val sesi = view.text.toString().substringAfter(" • ", "")
                        view.text = trafficLine(kind.second, traffic?.optJSONObject(kind.first)) +
                            if (sesi.isNotBlank()) " • $sesi" else ""
                    }
                }
            }
        }
    }

    private fun fmtBps(v: Double?): String {
        if (v == null || v.isNaN()) return "—"
        return when {
            v >= 1_000_000_000 -> String.format(Locale.US, "%.2f Gbps", v / 1e9)
            v >= 1_000_000 -> String.format(Locale.US, "%.1f Mbps", v / 1e6)
            v >= 1_000 -> String.format(Locale.US, "%.0f Kbps", v / 1e3)
            else -> String.format(Locale.US, "%.0f bps", v)
        }
    }
    private fun bps(obj: JSONObject?, key: String): Double? {
        if (obj == null || obj.isNull(key)) return null
        val v = obj.optDouble(key, Double.NaN)
        return if (v.isNaN()) null else v
    }
    private fun trafficLine(label: String, obj: JSONObject?): String =
        "$label ↓ ${fmtBps(bps(obj, "rxBps"))}  ↑ ${fmtBps(bps(obj, "txBps"))}" +
            if (obj?.optBoolean("rateKnown", false) != true) " (mengukur…)" else ""

    private fun render() {
        val d = data ?: return
        // Refresh otomatis tidak boleh menghilangkan posisi scroll,
        // fokus, dan kursor pencarian yang sedang dipakai.
        val savedScrollY = scrollView?.scrollY ?: 0
        val searchHadFocus = searchField?.hasFocus() == true
        val savedSelection = searchField?.selectionStart ?: searchQuery.length
        // Pertahankan shell (judul + tombol + pengaturan), gambar ulang sisanya.
        while (root.childCount > 3) root.removeViewAt(3)
        val counts = d.optJSONObject("counts") ?: JSONObject()
        val time = SimpleDateFormat("HH:mm:ss", Locale("id", "ID")).apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }.format(Date(d.optLong("serverTime", System.currentTimeMillis()))) + " WIB"
        statusText.text = "Terakhir diperbarui $time • ${d.optInt("routersConfigured", 0)} MikroTik • trafik tiap 4 detik"

        // ── Ringkasan user ──
        root.addView(sectionTitle("Pelanggan Tagihan"))
        val row = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
        fun intOrNull(o: JSONObject?, key: String): Int? =
            if (o != null && o.has(key) && !o.isNull(key)) o.optInt(key) else null
        fun numText(v: Int?): String = v?.toString() ?: "belum terbaca"
        fun stat(label: String, value: Int?, color: String, state: String) {
            val c = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
                setBackgroundColor(Color.parseColor("#1E293B")); setPadding(dp(6), dp(10), dp(6), dp(10))
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    .apply { marginEnd = dp(4) }
                setOnClickListener { filterState = state; render() }
            }
            c.addView(text(numText(value), if (value == null) 13f else 22f, color, true).apply { gravity = Gravity.CENTER })
            c.addView(text(label, 11f, "#E2E8F0", true).apply { gravity = Gravity.CENTER })
            row.addView(c)
        }
        stat("🟢 Daring", intOrNull(counts, "online"), "#4ADE80", "online")
        stat("🔴 Luring", intOrNull(counts, "offline"), "#F87171", "offline")
        stat("⛔ Terisolir", intOrNull(counts, "isolated"), "#FBBF24", "isolated")
        stat("👥 Total", intOrNull(counts, "total"), "#38BDF8", "semua")
        root.addView(row)
        root.addView(text(
            "Sesi aktif: PPPoE ${numText(intOrNull(counts, "pppoeActive"))} • Voucher/Hotspot ${numText(intOrNull(counts, "voucherActive"))}" +
                if ((intOrNull(counts, "unknown") ?: 0) > 0) " • Belum diketahui ${counts.optInt("unknown")}" else "",
            12f, "#CBD5E1"
        ).apply { setPadding(0, dp(6), 0, 0) })
        val ap = counts.optJSONObject("apVoucher")
        val secret = counts.optJSONObject("pppoeSecrets")
        root.addView(text(
            if (ap?.optBoolean("available", false) == true && intOrNull(ap, "online") != null)
                "📡 AP Voucher: ${numText(intOrNull(ap, "online"))}/${numText(intOrNull(ap, "enabled"))} online • ${numText(intOrNull(ap, "offline"))} offline" +
                    " • 🎟️ User voucher ${numText(intOrNull(counts, "voucherUsersOnline"))} online" +
                    " • 🔐 Secret PPPoE ${numText(intOrNull(secret, "online"))}/${numText(intOrNull(secret, "total"))}"
            else "📡 AP Voucher belum terbaca • 🎟️ User voucher ${numText(intOrNull(counts, "voucherUsersOnline"))} online",
            13f, "#7DD3FC", true
        ).apply { setPadding(0, dp(8), 0, 0) })

        // ── Traffic total + grafik 1 jam ──
        root.addView(sectionTitle("Traffic Semua Jaringan"))
        val total = d.optJSONObject("trafficTotal")
        val tCard = card()
        tCard.addView(text(trafficLine("🌐 Gabungan Uplink", total?.optJSONObject("combined") ?: total?.optJSONObject("wan")), 15f, "#FFFFFF", true).apply { tag = "traffic_total_wan" })
        tCard.addView(text(trafficLine("🏠 PPPoE", total?.optJSONObject("pppoe")), 13f, "#E2E8F0").apply { tag = "traffic_total_pppoe" })
        tCard.addView(text(trafficLine("🎟️ Voucher", total?.optJSONObject("voucher")), 13f, "#E2E8F0").apply { tag = "traffic_total_voucher" })
        if (total?.optBoolean("partial", false) == true) {
            tCard.addView(text("⚠️ Traffic gabungan masih sebagian. Admin pilih Uplink Utama Voucher di Pengaturan → MikroTik.", 12f, "#FBBF24", true))
        }
        val history = d.optJSONArray("trafficHistory") ?: JSONArray()
        // Sampel null = belum terbaca, BUKAN 0: grafik putus di celah itu.
        val totalPoints = mutableListOf<Triple<Long, Double?, Double?>>()
        for (i in 0 until history.length()) {
            val h = history.optJSONObject(i) ?: continue
            if (h.optString("routerKey") != "total") continue
            totalPoints.add(Triple(h.optLong("ts"), bps(h, "rxBps"), bps(h, "txBps")))
        }
        tCard.addView(text("Grafik traffic 1 jam terakhir (↓ biru, ↑ hijau)", 12f, "#94A3B8")
            .apply { setPadding(0, dp(8), 0, 0) })
        tCard.addView(TrafficChartView(requireContext(), totalPoints).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(140))
        })
        if (totalPoints.count { it.second != null || it.third != null } < 2) {
            tCard.addView(text("Grafik terisi dari sampel nyata tiap menit; tunggu beberapa menit.", 11f, "#94A3B8"))
        } else if (totalPoints.any { it.second == null || it.third == null }) {
            tCard.addView(text("Celah pada grafik = sampel belum terbaca (bukan 0).", 11f, "#94A3B8"))
        }
        root.addView(tCard)

        // ── Tiap MikroTik ──
        root.addView(sectionTitle("MikroTik (${d.optJSONArray("routers")?.length() ?: 0})"))
        val routers = d.optJSONArray("routers") ?: JSONArray()
        if (routers.length() == 0) {
            root.addView(card().apply {
                addView(text("Belum ada MikroTik aktif terdaftar di server.", 13f, "#FBBF24"))
            })
        }
        for (i in 0 until routers.length()) {
            val r = routers.optJSONObject(i) ?: continue
            val c = card()
            val up = r.optBoolean("connected", false)
            c.addView(text(
                "${if (up) "🟢" else "🚨"} ${clean(r, "name", "MikroTik")} (${clean(r, "role", "peran belum terbaca")})" +
                    if (up) "" else " — MATI/tidak terjangkau",
                15f, if (up) "#FFFFFF" else "#F87171", true
            ))
            if (!up) {
                c.addView(text(r.optString("error", "Tidak merespons"), 12f, "#FCA5A5"))
            } else {
                val traffic = r.optJSONObject("traffic")
                val wanName = traffic?.let { if (it.isNull("wanInterface")) "" else it.optString("wanInterface", "") }
                    ?.trim()?.takeUnless { it.equals("null", true) }?.ifBlank { "belum dipilih" } ?: "belum dipilih"
                c.addView(text(trafficLine("🌐 Uplink $wanName", traffic?.optJSONObject("wan")), 13f, "#E2E8F0")
                    .apply { tag = "traffic_router_${r.optString("key")}_wan" })
                c.addView(text(trafficLine("🏠 PPPoE", traffic?.optJSONObject("pppoe")) +
                    " • ${numText(intOrNull(r, "pppoeActive"))} sesi", 13f, "#E2E8F0")
                    .apply { tag = "traffic_router_${r.optString("key")}_pppoe" })
                c.addView(text(trafficLine("🎟️ Voucher", traffic?.optJSONObject("voucher")) +
                    " • ${numText(intOrNull(r, "hotspotActive"))} sesi", 13f, "#E2E8F0")
                    .apply { tag = "traffic_router_${r.optString("key")}_voucher" })
                val cpu = if (r.isNull("cpuLoadPercent")) "—" else "${r.optDouble("cpuLoadPercent").toInt()}%"
                val ram = if (r.isNull("memoryUsedPercent")) "—" else "${r.optDouble("memoryUsedPercent")}%"
                c.addView(text("CPU $cpu • RAM $ram • Uptime ${r.optString("uptime", "—")} • ${r.optString("boardName", "")} ${r.optString("version", "")}", 12f, "#CBD5E1"))
                val health = r.optJSONObject("health")
                if (health?.optBoolean("available", false) == true) {
                    val temp = if (health.isNull("temperatureC")) "—" else "${health.optDouble("temperatureC")}°C"
                    val volt = if (health.isNull("voltageV")) "—" else "${health.optDouble("voltageV")}V"
                    c.addView(text("🌡️ Suhu $temp • Voltase $volt", 12f, "#CBD5E1"))
                } else {
                    c.addView(text("🌡️ Suhu/voltase belum terbaca dari router ini.", 12f, "#94A3B8"))
                }
                val ups = r.optJSONObject("ups")
                if (ups?.optBoolean("available", false) == true) {
                    c.addView(text(
                        "🔋 UPS ${ups.optString("name", "UPS")}: ${if (ups.optBoolean("online", true)) "PLN normal" else "⚠️ pakai baterai"}" +
                            " • baterai ${if (ups.isNull("batteryChargePercent")) "—" else ups.optDouble("batteryChargePercent").toInt().toString() + "%"}" +
                            " • beban ${if (ups.isNull("loadPercent")) "—" else ups.optDouble("loadPercent").toInt().toString() + "%"}" +
                            " • sisa ${ups.optString("runtimeLeft", "—")}",
                        12f, "#E2E8F0"
                    ))
                } else {
                    c.addView(text("🔋 ${ups?.optString("reason", "UPS belum terbaca.")}", 12f, "#94A3B8"))
                }
            }
            root.addView(c)
        }

        // ── OLT / PON / RX ──
        root.addView(sectionTitle("OLT & ONU"))
        val olt = d.optJSONObject("olt")
        val oCard = card()
        if (olt?.optBoolean("available", false) != true) {
            oCard.addView(text(olt?.optString("reason", "OLT belum terbaca.") ?: "OLT belum terbaca.", 13f, "#FBBF24"))
        } else {
            oCard.addView(text(
                "ONU ${olt.optInt("online")}/${olt.optInt("total")} online • offline ${olt.optInt("offline")} • sinyal lemah ${olt.optInt("weak")}",
                14f, "#FFFFFF", true
            ))
            val olts = olt.optJSONArray("olts") ?: JSONArray()
            for (i in 0 until olts.length()) {
                val o = olts.optJSONObject(i) ?: continue
                oCard.addView(text(
                    "• ${clean(o, "name", "OLT")}: ${clean(o, "status", "status belum terbaca")} ${o.optInt("online")}/${o.optInt("total")} ONU" +
                        " • suhu ${clean(o, "temp", "Belum terbaca")} • CPU ${clean(o, "cpu", "Belum terbaca")} • RAM ${clean(o, "ram", "Belum terbaca")}",
                    12f, "#E2E8F0"
                ))
            }
            val pons = olt.optJSONArray("pons") ?: JSONArray()
            if (pons.length() > 0) {
                oCard.addView(text("Kapasitas PON", 13f, "#38BDF8", true).apply { setPadding(0, dp(8), 0, 0) })
                val ponList = (0 until pons.length()).mapNotNull { pons.optJSONObject(it) }
                    .sortedWith(compareBy<JSONObject>(
                        { clean(it, "oltName", "") },
                        { net.gobes.billing.data.pref.SessionManager.naturalPonKey(clean(it, "ponPort", "")).joinToString("|") }
                    ))
                for (p in ponList) {
                    val cap = if (p.isNull("capacity")) "kapasitas belum diketahui" else
                        "${p.optInt("onuCount")}/${p.optInt("capacity")} (${p.optDouble("usedPercent")}%)" +
                            if (p.optBoolean("capacityAssumed", false)) " asumsi ${p.optString("ponType").uppercase()}" else ""
                    val pred = p.optJSONObject("prediction")
                    val predText = when {
                        pred == null -> ""
                        !pred.isNull("estimatedDaysToFull") ->
                            " • penuh ±${pred.optInt("estimatedDaysToFull")} hari"
                        else -> " • prediksi belum ada data"
                    }
                    val icon = when {
                        p.optBoolean("full", false) -> "🚨"
                        p.optBoolean("nearFull", false) -> "⚠️"
                        else -> "🟢"
                    }
                    oCard.addView(text("$icon PON ${clean(p, "ponPort", "belum terbaca")} ${clean(p, "oltName", "")}: $cap$predText", 12f, "#E2E8F0"))
                }
            }
            val weakest = olt.optJSONArray("weakestRx") ?: JSONArray()
            if (weakest.length() > 0) {
                oCard.addView(text("RX terlemah", 13f, "#38BDF8", true).apply { setPadding(0, dp(8), 0, 0) })
                for (i in 0 until minOf(weakest.length(), 10)) {
                    val w = weakest.optJSONObject(i) ?: continue
                    val rxDbm = if (w.isNull("rxDbm")) null else w.optDouble("rxDbm", Double.NaN).takeIf { !it.isNaN() }
                    oCard.addView(text(
                        "• ${clean(w, "displayLabel", clean(w, "name", "Belum cocok secret"))}: ${rxDbm?.let { "$it dBm" } ?: "RX belum terbaca"}" +
                            " (PON ${clean(w, "ponPort", "belum terbaca")}${if (w.optBoolean("online", false)) "" else ", offline"})",
                        12f, if (rxDbm != null && rxDbm < -27) "#F87171" else "#E2E8F0"
                    ))
                }
            }
        }
        root.addView(oCard)

        // ── Offline terlama + flapping ──
        val offlineLongest = d.optJSONArray("offlineLongest") ?: JSONArray()
        if (offlineLongest.length() > 0) {
            root.addView(sectionTitle("🔴 Offline Terlama (pencet untuk tindakan)"))
            val c = card()
            for (i in 0 until offlineLongest.length()) {
                val u = offlineLongest.optJSONObject(i) ?: continue
                c.addView(userRow(u, "offline ${u.optString("offlineDuration", "")} • ${u.optString("area", "-")}"))
            }
            root.addView(c)
        }
        val flapping = d.optJSONArray("flapping") ?: JSONArray()
        if (flapping.length() > 0) {
            root.addView(sectionTitle("⚠️ Sering Putus-Nyambung (24 jam)"))
            val c = card()
            for (i in 0 until flapping.length()) {
                val f = flapping.optJSONObject(i) ?: continue
                c.addView(text("• ${clean(f, "name", "Nama belum terbaca")} (${clean(f, "area", "area belum diatur")}): ${f.optInt("transitions24h")}x berubah, sekarang " + when (f.optString("state")) { "online" -> "daring"; "offline" -> "luring"; "isolated" -> "terisolir"; else -> "belum diketahui" }, 13f, "#FBBF24"))
            }
            root.addView(c)
        }

        // ── Peta gangguan area/ODP ──
        val outage = d.optJSONObject("outageMap")
        root.addView(sectionTitle("🗺️ Peta Gangguan Area / ODP"))
        val mapCard = card()
        val areas = outage?.optJSONArray("areas") ?: JSONArray()
        if (areas.length() == 0) mapCard.addView(text("Belum ada data area.", 12f, "#94A3B8"))
        for (i in 0 until areas.length()) {
            val a = areas.optJSONObject(i) ?: continue
            val icon = when {
                a.optInt("offline") >= 5 -> "🚨"
                a.optInt("offline") > 0 -> "⚠️"
                else -> "🟢"
            }
            val rowText = text(
                "$icon ${clean(a, "area", "Area belum terbaca")}: daring ${a.optInt("online")} • luring ${a.optInt("offline")} • isolir ${a.optInt("isolated")} / ${a.optInt("total")}",
                13f, "#E2E8F0"
            )
            if (!a.isNull("lat") && !a.isNull("lng")) {
                rowText.setOnClickListener { openMaps(a.optDouble("lat"), a.optDouble("lng"), a.optString("area")) }
            }
            mapCard.addView(rowText)
        }
        val odps = outage?.optJSONArray("odps") ?: JSONArray()
        if (odps.length() > 0) {
            mapCard.addView(text("ODP (pencet untuk rute)", 13f, "#38BDF8", true).apply { setPadding(0, dp(8), 0, 0) })
            for (i in 0 until minOf(odps.length(), 30)) {
                val o = odps.optJSONObject(i) ?: continue
                val icon = when {
                    o.optInt("offline") >= 5 -> "🚨"
                    o.optInt("offline") > 0 -> "⚠️"
                    else -> "🟢"
                }
                val rowText = text(
                    "$icon ${clean(o, "name", "ODP")}: daring ${o.optInt("online")} • luring ${o.optInt("offline")} / ${o.optInt("total")}",
                    13f, "#E2E8F0"
                )
                if (!o.isNull("lat") && !o.isNull("lng")) {
                    rowText.setOnClickListener { openMaps(o.optDouble("lat"), o.optDouble("lng"), o.optString("name")) }
                }
                mapCard.addView(rowText)
            }
        }
        root.addView(mapCard)

        // ── Daftar user + cari + filter ──
        root.addView(sectionTitle("Daftar User"))
        val search = EditText(requireContext()).apply {
            searchField = this
            hint = "Cari nama / PPPoE / IP / area…"
            setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#94A3B8"))
            setBackgroundColor(Color.parseColor("#1E293B")); setPadding(dp(12), dp(10), dp(12), dp(10))
            if (searchQuery.isNotEmpty()) { setText(searchQuery); setSelection(searchQuery.length) }
            addTextChangedListener(object : TextWatcher {
                override fun afterTextChanged(s: Editable?) {
                    val q = s?.toString().orEmpty()
                    if (q != searchQuery) { searchQuery = q; userVisibleLimit = 20; renderUserListOnly() }
                }
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            })
        }
        root.addView(search)
        val chips = HorizontalScrollView(requireContext()).apply { isHorizontalScrollBarEnabled = false }
        val chipRow = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
        for ((label, state) in listOf("Semua" to "semua", "🟢 Daring" to "online", "🔴 Luring" to "offline", "⛔ Isolir" to "isolated")) {
            chipRow.addView(Button(requireContext()).apply {
                text = label; textSize = 15f; typeface = android.graphics.Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
                backgroundTintList = android.content.res.ColorStateList.valueOf(
                    Color.parseColor(if (filterState == state) "#2563EB" else "#334155")
                )
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, dp(56)
                ).apply { marginEnd = dp(6); topMargin = dp(8) }
                setPadding(dp(18), 0, dp(18), 0); includeFontPadding = false; maxLines = 1
                setOnClickListener { filterState = state; userVisibleLimit = 20; render() }
            })
        }
        chipRow.setPadding(0, 0, dp(88), 0)
        chips.addView(chipRow)
        root.addView(chips)
        val listCard = card()
        listCard.tag = "user_list"
        root.addView(listCard)
        fillUserList(listCard)

        scrollView?.post {
            scrollView?.scrollTo(0, savedScrollY)
            if (searchHadFocus) {
                searchField?.requestFocus()
                val len = searchField?.text?.length ?: 0
                searchField?.setSelection(savedSelection.coerceIn(0, len))
            }
        }

        if (highlightCustomerId > 0) {
            val users = d.optJSONArray("users") ?: JSONArray()
            for (i in 0 until users.length()) {
                val u = users.optJSONObject(i) ?: continue
                if (u.optInt("id") == highlightCustomerId) {
                    highlightCustomerId = 0
                    showCustomerActions(u)
                    break
                }
            }
        }
    }

    private fun renderUserListOnly() {
        val listCard = root.findViewWithTag<LinearLayout>("user_list") ?: return
        fillUserList(listCard)
    }

    private fun fillUserList(listCard: LinearLayout) {
        listCard.removeAllViews()
        val users = data?.optJSONArray("users") ?: JSONArray()
        val q = searchQuery.trim().lowercase()
        val filtered = mutableListOf<JSONObject>()
        for (i in 0 until users.length()) {
            val u = users.optJSONObject(i) ?: continue
            if (filterState != "semua" && u.optString("state") != filterState) continue
            if (q.isNotEmpty()) {
                val ipText = sessionIp(u) ?: ""
                val hay = "${u.optString("name")} ${u.optString("pppoeUsername")} $ipText ${u.optString("area")} ${u.optString("odpName")}".lowercase()
                if (!hay.contains(q)) continue
            }
            filtered.add(u)
        }
        val shown = minOf(userVisibleLimit, filtered.size)
        listCard.addView(text("Menampilkan $shown dari ${filtered.size} user", 12.5f, "#38BDF8", true).apply { setPadding(0, dp(4), 0, dp(6)) })
        for (u in filtered.take(shown)) {
            val sub = when (u.optString("state")) {
                "offline" -> "luring ${clean(u, "offlineDuration", "")} • ${clean(u, "area", "area belum diatur")}"
                "isolated" -> "isolir • ${clean(u, "area", "area belum diatur")}"
                "online" -> "daring • ${clean(u, "area", "area belum diatur")}"
                else -> "belum diketahui • ${clean(u, "area", "area belum diatur")}"
            }
            listCard.addView(userRow(u, sub))
        }
        if (filtered.isEmpty()) listCard.addView(text("Tidak ada user pada pencarian/filter ini.", 13f, "#94A3B8"))
        if (shown < filtered.size) {
            listCard.addView(Button(requireContext()).apply {
                text = "Tampilkan Berikutnya (${filtered.size - shown} lagi)"
                textSize = 14f; typeface = android.graphics.Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
                backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#2563EB"))
                minHeight = dp(56); setPadding(dp(16), dp(12), dp(16), dp(12))
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10); bottomMargin = dp(8) }
                setOnClickListener { userVisibleLimit += 20; renderUserListOnly() }
            })
        }
    }

    private fun userRow(u: JSONObject, subtitle: String): TextView {
        val icon = when (u.optString("state")) {
            "online" -> "🟢"; "offline" -> "🔴"; "isolated" -> "⛔"; else -> "⚪"
        }
        val ip = sessionIp(u)
        return text("$icon ${net.gobes.billing.data.pref.SessionManager.cleanDisplayName(u.optString("name")).ifBlank { "Nama belum terbaca" }} (${clean(u, "pppoeUsername", "PPPoE belum terbaca")})" +
            (ip?.let { " • IP $it" } ?: " • IP belum terbaca") + "\n   $subtitle", 13f, "#F8FAFC")
            .apply {
                setPadding(0, dp(6), 0, dp(6))
                setOnClickListener { showCustomerActions(u) }
            }
    }

    private fun showCustomerActions(u: JSONObject) {
        val ctx = context ?: return
        val stateLabel = when (u.optString("state")) {
            "online" -> "🟢 Daring"; "offline" -> "🔴 Offline ${u.optString("offlineDuration", "")}"
            "isolated" -> "⛔ Terisolir"; else -> "⚪ Belum diketahui"
        }
        val detail = StringBuilder()
        detail.append("$stateLabel\n")
        detail.append("PPPoE: ${clean(u, "pppoeUsername", "belum terbaca")}\n")
        detail.append("Area: ${clean(u, "area", "belum diatur")} • ODP: ${clean(u, "odpName", "belum terbaca")} • PON: ${clean(u, "ponPort", "belum terbaca")}\n")
        detail.append("Alamat: ${clean(u, "address", "belum terbaca")}\n")
        detail.append("HP: ${clean(u, "phone", "belum terbaca")}")
        u.optJSONObject("session")?.let {
            detail.append("\nSesi: ${sessionIp(u) ?: "IP belum terbaca"} • uptime ${clean(it, "uptime", "belum terbaca")} • ${clean(it, "routerName", "")}")
        }
        val actions = mutableListOf<String>()
        if (u.optString("state") == "offline") actions.add("🎫 Buat tiket gangguan")
        actions.add("💬 Chat WhatsApp pelanggan")
        actions.add("📞 Telepon WA pelanggan")
        actions.add("☎️ Telepon biasa pelanggan")
        actions.add("🗺️ Rute Maps")
        AlertDialog.Builder(ctx)
            .setTitle(net.gobes.billing.data.pref.SessionManager.cleanDisplayName(clean(u, "name", "Nama belum terbaca")))
            .setMessage(detail.toString())
            .setItems(actions.toTypedArray()) { _, which ->
                when (actions[which]) {
                    "🎫 Buat tiket gangguan" -> createTicket(u)
                    "💬 Chat WhatsApp pelanggan" -> openWhatsApp(u)
                    "📞 Telepon WA pelanggan" -> callWhatsApp(u)
                    "☎️ Telepon biasa pelanggan" -> openPhone(u)
                    "🗺️ Rute Maps" -> {
                        if (!u.isNull("lat") && !u.isNull("lng")) {
                            openMaps(u.optDouble("lat"), u.optDouble("lng"), u.optString("name"))
                        } else if (!u.isNull("odpLat") && !u.isNull("odpLng")) {
                            openMaps(u.optDouble("odpLat"), u.optDouble("odpLng"), u.optString("odpName", "ODP"))
                        } else {
                            val addr = clean(u, "address", "")
                            if (addr.isBlank()) toast("Koordinat/alamat pelanggan belum tersedia")
                            else try {
                                startActivity(Intent(Intent.ACTION_VIEW,
                                    Uri.parse("geo:0,0?q=" + URLEncoder.encode(addr, "UTF-8"))))
                            } catch (_: Exception) { toast("Aplikasi Maps tidak ditemukan") }
                        }
                    }
                }
            }
            .setNegativeButton("Tutup", null)
            .show()
    }

    private var ticketCreating = false
    private fun createTicket(u: JSONObject) {
        if (ticketCreating) { toast("Tiket sedang dibuat, tunggu sebentar"); return }
        if (u.optInt("id") <= 0) { toast("ID pelanggan belum terbaca, muat ulang dulu"); return }
        ticketCreating = true
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.post("/api/customer/app/tech/monitoring/ticket", JSONObject().apply {
                    put("customerId", u.optInt("id"))
                })
            }
            ticketCreating = false
            if (!isAdded) return@launch
            if (result.ok) {
                val ticket = result.json?.optJSONObject("data")
                toast(result.json?.optString("message")?.trim()?.takeIf { it.isNotBlank() && !it.equals("null", true) }
                    ?: "🎫 Tiket #${ticket?.optInt("id", 0)} dibuat untuk ${u.optString("name")}")
            } else toast("Gagal buat tiket: ${result.message}")
        }
    }

    private fun openWhatsApp(u: JSONObject) {
        val phone = u.optString("phone", "").replace(Regex("[^0-9]"), "")
        if (phone.isEmpty()) { toast("Nomor WhatsApp pelanggan tidak tersedia"); return }
        val target = if (phone.startsWith("0")) "62" + phone.substring(1) else phone
        val msg = "Halo Bapak/Ibu ${u.optString("name")}, kami dari GobesNet. Koneksi internet Anda terdeteksi offline, sedang kami cek. Mohon ditunggu ya."
        try {
            startActivity(Intent(Intent.ACTION_VIEW,
                Uri.parse("https://wa.me/$target?text=" + URLEncoder.encode(msg, "UTF-8"))))
        } catch (_: Exception) { toast("Aplikasi WhatsApp tidak ditemukan") }
    }

    private fun callWhatsApp(u: JSONObject) {
        WhatsAppCall.call(
            this,
            u.optString("phone", ""),
            u.optString("name"),
            "Halo Bapak/Ibu ${u.optString("name")}, kami dari GobesNet. " +
                "Koneksi internet Anda terdeteksi offline, sedang kami cek. Mohon ditunggu ya."
        ) { permissions -> whatsAppCallPermissionLauncher.launch(permissions) }
    }

    private fun openPhone(u: JSONObject) {
        val phone = u.optString("phone", "").replace(Regex("[^0-9+]"), "")
        if (phone.isEmpty()) { toast("Nomor telepon pelanggan tidak tersedia"); return }
        try { startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:$phone"))) }
        catch (_: Exception) { toast("Aplikasi telepon tidak ditemukan") }
    }

    private fun openMaps(lat: Double, lng: Double, label: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW,
                Uri.parse("geo:$lat,$lng?q=$lat,$lng(${URLEncoder.encode(label, "UTF-8")})")))
        } catch (_: Exception) { toast("Aplikasi Maps tidak ditemukan") }
    }

    private fun showHistory() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/monitoring/events/history?limit=100")
            }
            if (!isAdded) return@launch
            val ctx = context ?: return@launch
            if (!result.ok) { toast("Riwayat gagal dimuat: ${result.message}"); return@launch }
            val arr = result.json?.optJSONArray("data") ?: JSONArray()
            val fmt = SimpleDateFormat("dd/MM HH:mm", Locale("id", "ID"))
            val lines = mutableListOf<String>()
            for (i in 0 until arr.length()) {
                val e = arr.optJSONObject(i) ?: continue
                lines.add("${fmt.format(Date(e.optLong("createdTs")))}  ${e.optString("title")}")
            }
            AlertDialog.Builder(ctx)
                .setTitle("🔔 Riwayat Notifikasi Monitoring")
                .setMessage(if (lines.isEmpty()) "Belum ada riwayat notifikasi." else lines.joinToString("\n\n"))
                .setPositiveButton("Tutup", null)
                .show()
        }
    }

    /** IP sesi hanya bila berbentuk IPv4; field address pelanggan
     *  adalah alamat jalan, BUKAN IP, jadi tidak pernah dipakai. */
    private fun sessionIp(u: JSONObject): String? {
        val candidates = listOf("ip", "pppoeIp", "activeIp", "remoteAddress", "remote-address")
            .map { clean(u, it, "") } +
            listOfNotNull(u.optJSONObject("session")?.let { clean(it, "address", "") })
        return candidates.firstOrNull { it.matches(Regex("""\d{1,3}(\.\d{1,3}){3}""")) }
    }

    private fun toast(msg: String) {
        context?.let { Toast.makeText(it, msg, Toast.LENGTH_LONG).show() }
    }
}

/** Grafik garis traffic 1 jam (download biru, upload hijau), data nyata server. */
class TrafficChartView(
    context: android.content.Context,
    private val points: List<Triple<Long, Double?, Double?>>
) : View(context) {
    private val rxPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#38BDF8"); style = Paint.Style.STROKE; strokeWidth = 4f
    }
    private val txPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#4ADE80"); style = Paint.Style.STROKE; strokeWidth = 4f
    }
    private val gridPaint = Paint().apply { color = Color.parseColor("#334155"); strokeWidth = 1f }
    private val labelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#94A3B8"); textSize = 26f
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val w = width.toFloat(); val h = height.toFloat()
        if (w <= 0 || h <= 0) return
        for (i in 1..3) {
            val y = h * i / 4
            canvas.drawLine(0f, y, w, y, gridPaint)
        }
        val known = points.flatMap { listOfNotNull(it.second, it.third) }
        if (known.size < 2) {
            canvas.drawText("Menunggu sampel traffic…", 16f, h / 2, labelPaint)
            return
        }
        val now = System.currentTimeMillis()
        val from = now - 60 * 60 * 1000L
        val maxV = max(1.0, known.max())
        fun path(pick: (Triple<Long, Double?, Double?>) -> Double?): Path {
            val p = Path()
            var started = false
            for (pt in points) {
                val value = pick(pt)
                if (value == null) {
                    // Celah data belum terbaca: garis putus, tidak turun ke 0.
                    started = false
                    continue
                }
                val x = ((pt.first - from).toFloat() / (now - from)) * w
                val y = h - (value / maxV).toFloat() * (h - 24f) - 8f
                if (!started) { p.moveTo(x, y); started = true } else p.lineTo(x, y)
            }
            return p
        }
        canvas.drawPath(path { it.second }, rxPaint)
        canvas.drawPath(path { it.third }, txPaint)
        val maxLabel = when {
            maxV >= 1e9 -> String.format(Locale.US, "%.1f Gbps", maxV / 1e9)
            maxV >= 1e6 -> String.format(Locale.US, "%.0f Mbps", maxV / 1e6)
            else -> String.format(Locale.US, "%.0f Kbps", maxV / 1e3)
        }
        canvas.drawText("maks $maxLabel", 12f, 30f, labelPaint)
        canvas.drawText("-60m", 12f, h - 8f, labelPaint)
        canvas.drawText("sekarang", w - 130f, h - 8f, labelPaint)
    }
}

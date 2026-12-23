package net.gobes.billing.ui.tech

import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Mode TV NOC di APK: layar penuh landscape, angka besar, refresh 15 detik.
 * Data sama dengan dashboard monitoring teknisi (multi-MikroTik + OLT).
 */
class TechTvActivity : AppCompatActivity() {
    private lateinit var root: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val scroll = ScrollView(this).apply { setBackgroundColor(Color.parseColor("#050B1D")) }
        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(36, 28, 36, 36)
        }
        scroll.addView(root)
        setContentView(scroll)
        root.addView(big("📺 GobesNet NOC", 34f, "#FFFFFF", true))
        root.addView(big("Memuat data jaringan…", 20f, "#CBD5E1"))
        lifecycleScope.launch {
            while (isActive) {
                refresh()
                delay(15_000)
            }
        }
    }

    private fun big(s: String, size: Float, color: String, bold: Boolean = false): TextView =
        TextView(this).apply {
            text = s; textSize = size; setTextColor(Color.parseColor(color))
            if (bold) setTypeface(typeface, Typeface.BOLD)
        }

    private fun fmtBps(v: Double?): String {
        if (v == null || v.isNaN()) return "—"
        return when {
            v >= 1e9 -> String.format(Locale.US, "%.2f Gbps", v / 1e9)
            v >= 1e6 -> String.format(Locale.US, "%.1f Mbps", v / 1e6)
            v >= 1e3 -> String.format(Locale.US, "%.0f Kbps", v / 1e3)
            else -> String.format(Locale.US, "%.0f bps", v)
        }
    }
    private fun bps(obj: JSONObject?, key: String): Double? {
        if (obj == null || obj.isNull(key)) return null
        val v = obj.optDouble(key, Double.NaN)
        return if (v.isNaN()) null else v
    }

    private suspend fun refresh() {
        val result = withContext(Dispatchers.IO) {
            TechOpsApi.get("/api/customer/app/tech/monitoring")
        }
        if (isFinishing || isDestroyed) return
        root.removeAllViews()
        // Jam selalu WIB, bukan zona waktu TV/STB.
        val clock = SimpleDateFormat("HH:mm:ss", Locale("id", "ID"))
            .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
            .format(Date()) + " WIB"
        root.addView(big("📺 GobesNet NOC  •  $clock", 34f, "#FFFFFF", true))
        if (!result.ok) {
            root.addView(big("⚠️ ${result.message}", 24f, "#FCA5A5", true))
            return
        }
        val d = result.json?.optJSONObject("data") ?: JSONObject()
        val counts = d.optJSONObject("counts") ?: JSONObject()

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 20 }
        }
        fun intOrNull(o: JSONObject, key: String): Int? =
            if (o.has(key) && !o.isNull(key)) o.optInt(key) else null
        fun stat(label: String, value: Int?, color: String) {
            val c = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
                setBackgroundColor(Color.parseColor("#12203F")); setPadding(16, 20, 16, 20)
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    .apply { marginEnd = 12 }
            }
            // Belum terbaca ditampilkan jujur, BUKAN 0.
            c.addView(big(value?.toString() ?: "—", if (value == null) 30f else 54f, color, true)
                .apply { gravity = Gravity.CENTER })
            if (value == null) c.addView(big("belum terbaca", 14f, "#FBBF24", true)
                .apply { gravity = Gravity.CENTER })
            c.addView(big(label, 18f, "#E2E8F0", true).apply { gravity = Gravity.CENTER })
            row.addView(c)
        }
        stat("🟢 ONLINE", intOrNull(counts, "online"), "#4ADE80")
        stat("🔴 OFFLINE", intOrNull(counts, "offline"), "#F87171")
        stat("⛔ TERISOLIR", intOrNull(counts, "isolated"), "#FBBF24")
        stat("🎟️ VOUCHER", intOrNull(counts, "voucherActive")
            ?: intOrNull(counts, "voucherUsersOnline"), "#38BDF8")
        root.addView(row)

        val total = d.optJSONObject("trafficTotal")
        // Gabungan uplink (combined) adalah total sebenarnya; wan saja
        // bisa hanya satu MikroTik. rateKnown=false = masih mengukur.
        val wan = total?.optJSONObject("combined") ?: total?.optJSONObject("wan")
        fun trafficLine(label: String, o: JSONObject?): String =
            if (bps(o, "rxBps") == null || bps(o, "txBps") == null)
                "$label belum terbaca"
            else "$label  ↓ ${fmtBps(bps(o, "rxBps"))}   ↑ ${fmtBps(bps(o, "txBps"))}" +
                if (o?.optBoolean("rateKnown", false) != true) " (mengukur…)" else ""
        root.addView(big(
            trafficLine("🌐 Traffic Total", wan),
            30f, "#FFFFFF", true
        ).apply { setPadding(0, 24, 0, 0) })
        val pppoe = total?.optJSONObject("pppoe")
        val voucher = total?.optJSONObject("voucher")
        root.addView(big(
            trafficLine("🏠 PPPoE", pppoe) + "    " + trafficLine("🎟️ Voucher", voucher),
            22f, "#CBD5E1"
        ))

        val routers = d.optJSONArray("routers") ?: JSONArray()
        for (i in 0 until routers.length()) {
            val r = routers.optJSONObject(i) ?: continue
            val up = r.optBoolean("connected", false)
            val traffic = r.optJSONObject("traffic")?.optJSONObject("wan")
            root.addView(big(
                "${if (up) "🟢" else "🚨"} ${r.optString("name").takeIf { it.isNotBlank() && !it.equals("null", true) } ?: "MikroTik"} (${r.optString("role").takeIf { it.isNotBlank() && !it.equals("null", true) } ?: "peran belum terbaca"})" +
                    if (up) "  ↓ ${fmtBps(bps(traffic, "rxBps"))} ↑ ${fmtBps(bps(traffic, "txBps"))}" +
                        "  • PPPoE ${intOrNull(r, "pppoeActive") ?: "belum terbaca"} • Voucher ${intOrNull(r, "hotspotActive") ?: "belum terbaca"}" +
                        "  • CPU ${if (r.isNull("cpuLoadPercent")) "—" else r.optDouble("cpuLoadPercent").toInt().toString() + "%"}"
                    else "  MATI/tidak terjangkau",
                22f, if (up) "#E2E8F0" else "#F87171", !up
            ).apply { setPadding(0, 10, 0, 0) })
        }

        val olt = d.optJSONObject("olt")
        if (olt?.optBoolean("available", false) == true) {
            root.addView(big(
                "📶 OLT ONU ${intOrNull(olt, "online") ?: "belum terbaca"}/${intOrNull(olt, "total") ?: "belum terbaca"} online" +
                    " • offline ${intOrNull(olt, "offline") ?: "belum terbaca"} • sinyal lemah ${intOrNull(olt, "weak") ?: "belum terbaca"}",
                24f, "#FFFFFF", true
            ).apply { setPadding(0, 24, 0, 0) })
            // Panel PON grid (urutan alami PON 2 sebelum PON 10).
            val pons = olt.optJSONArray("pons") ?: JSONArray()
            if (pons.length() > 0) {
                val ponList = (0 until pons.length()).mapNotNull { pons.optJSONObject(it) }
                    .sortedWith(compareBy<JSONObject>(
                        { it.optString("oltName") },
                        { net.gobes.billing.data.pref.SessionManager
                            .naturalPonKey(it.optString("ponPort")).joinToString("|") }
                    ))
                var ponRow: LinearLayout? = null
                ponList.forEachIndexed { idx, p ->
                    if (idx % 4 == 0) {
                        ponRow = LinearLayout(this).apply {
                            orientation = LinearLayout.HORIZONTAL
                            layoutParams = LinearLayout.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT,
                                ViewGroup.LayoutParams.WRAP_CONTENT
                            ).apply { topMargin = 10 }
                        }
                        root.addView(ponRow)
                    }
                    val cap = if (p.isNull("capacity") || !p.has("capacity"))
                        "kapasitas belum terbaca"
                    else "${p.optInt("onuCount")}/${p.optInt("capacity")}" +
                        if (p.has("usedPercent") && !p.isNull("usedPercent"))
                            " (${p.optDouble("usedPercent").toInt()}%)" else ""
                    val icon = when {
                        p.optBoolean("full", false) -> "🚨"
                        p.optBoolean("nearFull", false) -> "⚠️"
                        else -> "🟢"
                    }
                    val cell = LinearLayout(this).apply {
                        orientation = LinearLayout.VERTICAL
                        gravity = Gravity.CENTER
                        setBackgroundColor(Color.parseColor("#12203F"))
                        setPadding(12, 14, 12, 14)
                        layoutParams = LinearLayout.LayoutParams(
                            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
                        ).apply { marginEnd = 10 }
                    }
                    cell.addView(big("$icon PON ${p.optString("ponPort").ifBlank { "belum terbaca" }}",
                        20f, "#FFFFFF", true).apply { gravity = Gravity.CENTER })
                    cell.addView(big(cap, 17f, "#CBD5E1").apply { gravity = Gravity.CENTER })
                    val oltName = p.optString("oltName", "").trim().takeIf { !it.equals("null", true) } ?: ""
                    if (oltName.isNotBlank()) cell.addView(
                        big(oltName, 14f, "#94A3B8").apply { gravity = Gravity.CENTER })
                    ponRow?.addView(cell)
                }
            } else {
                root.addView(big("Panel PON belum terbaca dari server.", 18f, "#FBBF24"))
            }
            val weakest = olt.optJSONArray("weakestRx") ?: JSONArray()
            if (weakest.length() > 0) {
                val w = weakest.optJSONObject(0)
                if (w != null) root.addView(big(
                    "RX terlemah: " +
                        w.optString("customerName", w.optString("name")).ifBlank { "belum terbaca" } +
                        " " + (if (w.has("rxDbm") && !w.isNull("rxDbm"))
                            w.optDouble("rxDbm").toString() + " dBm" else "RX belum terbaca"),
                    20f, "#FBBF24"
                ))
            }
        } else {
            root.addView(big("📶 ${olt?.optString("reason", "OLT belum terbaca.")}", 20f, "#FBBF24")
                .apply { setPadding(0, 24, 0, 0) })
        }

        val offline = d.optJSONArray("offlineLongest") ?: JSONArray()
        if (offline.length() > 0) {
            root.addView(big("🔴 Offline Terlama", 26f, "#F87171", true).apply { setPadding(0, 24, 0, 0) })
            for (i in 0 until minOf(offline.length(), 8)) {
                val u = offline.optJSONObject(i) ?: continue
                root.addView(big(
                    "• ${u.optString("name", "").trim().takeIf { it.isNotEmpty() && !it.equals("null", true) } ?: "Nama belum terbaca"} (${u.optString("area", "").trim().takeIf { it.isNotEmpty() && !it.equals("null", true) } ?: "area belum diatur"}) — ${u.optString("offlineDuration", "").trim().takeIf { !it.equals("null", true) } ?: ""}",
                    20f, "#E2E8F0"
                ))
            }
        } else {
            // Daftar offline-terlama kosong BUKAN bukti semua online:
            // hanya klaim bila hitungan offline server memang 0.
            val offlineCount = intOrNull(counts, "offline")
            val unknownCount = intOrNull(counts, "unknown") ?: 0
            root.addView(big(
                when {
                    offlineCount == 0 && unknownCount == 0 -> "🟢 Semua pelanggan daring"
                    offlineCount == null -> "Status luring belum terbaca"
                    offlineCount > 0 -> "🔴 $offlineCount pelanggan luring (daftar terlama belum terbaca)"
                    else -> "⚪ $unknownCount pelanggan statusnya belum diketahui"
                },
                26f, if (offlineCount == 0 && unknownCount == 0) "#4ADE80" else "#FBBF24", true
            ).apply { setPadding(0, 24, 0, 0) })
        }
    }
}

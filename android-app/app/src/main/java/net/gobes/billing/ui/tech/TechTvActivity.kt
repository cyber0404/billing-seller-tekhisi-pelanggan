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
        val clock = SimpleDateFormat("HH:mm:ss", Locale("id", "ID")).format(Date())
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
        fun stat(label: String, value: Int, color: String) {
            val c = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
                setBackgroundColor(Color.parseColor("#12203F")); setPadding(16, 20, 16, 20)
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    .apply { marginEnd = 12 }
            }
            c.addView(big(value.toString(), 54f, color, true).apply { gravity = Gravity.CENTER })
            c.addView(big(label, 18f, "#E2E8F0", true).apply { gravity = Gravity.CENTER })
            row.addView(c)
        }
        stat("🟢 ONLINE", counts.optInt("online"), "#4ADE80")
        stat("🔴 OFFLINE", counts.optInt("offline"), "#F87171")
        stat("⛔ TERISOLIR", counts.optInt("isolated"), "#FBBF24")
        stat("🎟️ VOUCHER", counts.optInt("voucherActive"), "#38BDF8")
        root.addView(row)

        val total = d.optJSONObject("trafficTotal")
        val wan = total?.optJSONObject("wan")
        root.addView(big(
            "🌐 Traffic Total  ↓ ${fmtBps(bps(wan, "rxBps"))}   ↑ ${fmtBps(bps(wan, "txBps"))}",
            30f, "#FFFFFF", true
        ).apply { setPadding(0, 24, 0, 0) })
        val pppoe = total?.optJSONObject("pppoe")
        val voucher = total?.optJSONObject("voucher")
        root.addView(big(
            "🏠 PPPoE ↓ ${fmtBps(bps(pppoe, "rxBps"))} ↑ ${fmtBps(bps(pppoe, "txBps"))}" +
                "    🎟️ Voucher ↓ ${fmtBps(bps(voucher, "rxBps"))} ↑ ${fmtBps(bps(voucher, "txBps"))}",
            22f, "#CBD5E1"
        ))

        val routers = d.optJSONArray("routers") ?: JSONArray()
        for (i in 0 until routers.length()) {
            val r = routers.optJSONObject(i) ?: continue
            val up = r.optBoolean("connected", false)
            val traffic = r.optJSONObject("traffic")?.optJSONObject("wan")
            root.addView(big(
                "${if (up) "🟢" else "🚨"} ${r.optString("name")} (${r.optString("role")})" +
                    if (up) "  ↓ ${fmtBps(bps(traffic, "rxBps"))} ↑ ${fmtBps(bps(traffic, "txBps"))}" +
                        "  • PPPoE ${r.optInt("pppoeActive")} • Voucher ${r.optInt("hotspotActive")}" +
                        "  • CPU ${if (r.isNull("cpuLoadPercent")) "—" else r.optDouble("cpuLoadPercent").toInt().toString() + "%"}"
                    else "  MATI/tidak terjangkau",
                22f, if (up) "#E2E8F0" else "#F87171", !up
            ).apply { setPadding(0, 10, 0, 0) })
        }

        val olt = d.optJSONObject("olt")
        if (olt?.optBoolean("available", false) == true) {
            root.addView(big(
                "📶 OLT ONU ${olt.optInt("online")}/${olt.optInt("total")} online" +
                    " • offline ${olt.optInt("offline")} • sinyal lemah ${olt.optInt("weak")}",
                24f, "#FFFFFF", true
            ).apply { setPadding(0, 24, 0, 0) })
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
                    "• ${u.optString("name")} (${u.optString("area", "-")}) — ${u.optString("offlineDuration", "")}",
                    20f, "#E2E8F0"
                ))
            }
        } else {
            root.addView(big("🟢 Semua user online", 26f, "#4ADE80", true).apply { setPadding(0, 24, 0, 0) })
        }
    }
}

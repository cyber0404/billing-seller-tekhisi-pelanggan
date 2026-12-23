package net.gobes.billing.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.ui.main.MainActivity
import net.gobes.billing.ui.tech.TechOpsApi
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Widget dashboard HP: online/offline/terisolir + traffic total.
 * Data nyata dari endpoint monitoring; gagal = tampilkan cache terakhir
 * beserta jamnya (jujur, bukan angka karangan).
 */
class TechMonitorWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        val pending = goAsync()
        Thread {
            try {
                val views = buildViews(context)
                for (id in ids) manager.updateAppWidget(id, views)
            } catch (_: Exception) {
            } finally {
                pending.finish()
            }
        }.start()
    }

    companion object {
        fun refreshAll(context: Context) {
            try {
                val manager = AppWidgetManager.getInstance(context)
                val ids = manager.getAppWidgetIds(
                    ComponentName(context, TechMonitorWidgetProvider::class.java)
                )
                if (ids.isEmpty()) return
                Thread {
                    try {
                        val views = buildViews(context)
                        for (id in ids) manager.updateAppWidget(id, views)
                    } catch (_: Exception) {}
                }.start()
            } catch (_: Exception) {}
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

        private fun buildViews(context: Context): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_tech_monitor)
            val prefs = context.getSharedPreferences("tech_monitor_widget", Context.MODE_PRIVATE)
            var countsText = prefs.getString("counts", "🟢 —  🔴 —  ⛔ —") ?: "🟢 —  🔴 —  ⛔ —"
            var trafficText = prefs.getString("traffic", "Traffic —") ?: "Traffic —"
            var updatedText = prefs.getString("updated", "Pencet untuk membuka monitoring")
                ?: "Pencet untuk membuka monitoring"
            try {
                // SessionManager diinisialisasi CustomerApplication; widget
                // berjalan dalam proses aplikasi yang sama.
                val session = CustomerApplication.sessionManager
                if (session.getAuthToken().isNotBlank()) {
                    val result = TechOpsApi.get("/api/customer/app/tech/monitoring")
                    if (result.ok) {
                        val d: JSONObject = result.json?.optJSONObject("data") ?: JSONObject()
                        val c = d.optJSONObject("counts") ?: JSONObject()
                        // Belum terbaca tampil —, bukan 0 karangan.
                        fun n(key: String): String =
                            if (c.has(key) && !c.isNull(key)) c.optInt(key).toString() else "—"
                        countsText = "🟢 ${n("online")}  🔴 ${n("offline")}  ⛔ ${n("isolated")}"
                        val total = d.optJSONObject("trafficTotal")
                        val wan = total?.optJSONObject("combined") ?: total?.optJSONObject("wan")
                        val rx = if (wan == null || wan.isNull("rxBps")) null else wan.optDouble("rxBps")
                        val tx = if (wan == null || wan.isNull("txBps")) null else wan.optDouble("txBps")
                        trafficText = "🌐 ↓ ${fmtBps(rx)}  ↑ ${fmtBps(tx)}" +
                            (if (wan?.optBoolean("rateKnown", false) != true) " (mengukur…)" else "") +
                            "  •  🎟️ ${n("voucherActive")}"
                        updatedText = "Diperbarui " + SimpleDateFormat("dd/MM HH:mm", Locale("id", "ID"))
                            .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                            .format(Date()) + " WIB"
                        prefs.edit().putString("counts", countsText)
                            .putString("traffic", trafficText)
                            .putString("updated", updatedText).apply()
                    } else if (result.code == 403) {
                        updatedText = "Absen masuk dulu untuk monitoring"
                    } else {
                        // Gagal muat: cache lama diberi label basi, bukan
                        // seolah data sekarang.
                        updatedText = "⚠️ Gagal diperbarui • data terakhir: " +
                            (prefs.getString("updated", "belum ada") ?: "belum ada")
                    }
                } else {
                    updatedText = "Login teknisi dulu"
                }
            } catch (_: Exception) {
                // Pakai cache terakhir apa adanya.
            }
            views.setTextViewText(R.id.widget_counts, countsText)
            views.setTextViewText(R.id.widget_traffic, trafficText)
            views.setTextViewText(R.id.widget_updated, updatedText)
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra("open_monitoring", true)
            }
            val pending = PendingIntent.getActivity(
                context, 9300, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widget_counts, pending)
            views.setOnClickPendingIntent(R.id.widget_traffic, pending)
            views.setOnClickPendingIntent(R.id.widget_updated, pending)
            return views
        }
    }
}

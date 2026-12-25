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
            if (v == null || !v.isFinite() || v < 0) return "—"
            return when {
                // Audit42 R3: desimal id-ID (12,5 Mbps), bukan Locale.US.
                v >= 1e9 -> String.format(Locale("id", "ID"), "%.2f Gbps", v / 1e9)
                v >= 1e6 -> String.format(Locale("id", "ID"), "%.1f Mbps", v / 1e6)
                v >= 1e3 -> String.format(Locale("id", "ID"), "%.0f Kbps", v / 1e3)
                else -> String.format(Locale("id", "ID"), "%.0f bps", v)
            }
        }

        private fun buildViews(context: Context): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_tech_monitor)
            val prefs = context.getSharedPreferences("tech_monitor_widget", Context.MODE_PRIVATE)
            // Cache ter-scope akun+server: akun lain/logout tidak
            // menampilkan angka akun sebelumnya.
            val scope = try {
                CustomerApplication.sessionManager.accountScopeKey()
            } catch (_: Exception) { "" }
            fun cached(key: String, fallback: String): String =
                if (scope.isBlank()) fallback
                else prefs.getString(key + "_" + scope, fallback) ?: fallback
            var countsText = "🟢 —  🔴 —  ⛔ —"
            var trafficText = "Lalu lintas —"
            var updatedText = "Masuk teknisi dulu"
            try {
                val session = CustomerApplication.sessionManager
                val role = session.getPortalType()
                val loggedIn = session.isLoggedIn() &&
                    session.getAuthToken().isNotBlank()
                if (!loggedIn) {
                    // Logout: kosong, cache akun lama tidak tampil (#15).
                    countsText = "🟢 —  🔴 —  ⛔ —"
                    trafficText = "Lalu lintas —"
                    updatedText = "Masuk teknisi dulu"
                } else if (role != net.gobes.billing.data.pref.SessionManager.PORTAL_TECH &&
                    role != net.gobes.billing.data.pref.SessionManager.PORTAL_ADMIN) {
                    // Bukan teknisi/admin: angka monitoring tidak tampil.
                    countsText = "🟢 —  🔴 —  ⛔ —"
                    trafficText = "Lalu lintas —"
                    updatedText = "Pemantauan belum tersedia untuk peran ini"
                } else {
                    countsText = cached("counts", countsText)
                    trafficText = cached("traffic", trafficText)
                    updatedText = cached("updated", "Pencet untuk membuka monitoring")
                    // Cache basi berlabel umur (audit 14), bukan
                    // tampil seolah data sekarang.
                    val cachedAt = if (scope.isBlank()) 0L
                        else prefs.getLong("updated_at_" + scope, 0L)
                    if (cachedAt > 0 && System.currentTimeMillis() - cachedAt > 15 * 60 * 1000L) {
                        val ageMin = (System.currentTimeMillis() - cachedAt) / 60000
                        updatedText = "⚠️ Data basi $ageMin menit • " +
                            updatedText.removePrefix("Diperbarui ")
                    }
                    val result = TechOpsApi.get("/api/customer/app/tech/monitoring")
                    // Snapshot scope: akun berubah selama fetch =
                    // hasil dibuang, cache akun lama tidak ditulis.
                    val scopeStillSame = try {
                        CustomerApplication.sessionManager.accountScopeKey() == scope
                    } catch (_: Exception) { false }
                    if (result.ok && scopeStillSame) {
                        val d: JSONObject = result.json?.optJSONObject("data") ?: JSONObject()
                        val c = d.optJSONObject("counts") ?: JSONObject()
                        // Belum terbaca tampil —, bukan 0 karangan.
                        fun n(key: String): String =
                            net.gobes.billing.util.JsonRows.strictCount(c, key)
                                ?.toString() ?: "—"
                        countsText = "🟢 ${n("online")}  🔴 ${n("offline")}  ⛔ ${n("isolated")}"
                        val total = d.optJSONObject("trafficTotal")
                        val wan = total?.optJSONObject("combined") ?: total?.optJSONObject("wan")
                        val rx = net.gobes.billing.util.JsonRows.strictDouble(wan, "rxBps")
                            ?.takeIf { it >= 0 }
                        val tx = net.gobes.billing.util.JsonRows.strictDouble(wan, "txBps")
                            ?.takeIf { it >= 0 }
                        trafficText = "🌐 ↓ ${fmtBps(rx)}  ↑ ${fmtBps(tx)}" +
                            (if (net.gobes.billing.util.JsonRows.strictBoolean(wan, "rateKnown") != true) " (mengukur…)" else "") +
                            "  •  🎟️ ${n("voucherActive")}"
                        updatedText = "Diperbarui " + SimpleDateFormat("dd/MM HH:mm", Locale("id", "ID"))
                            .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                            .format(Date()) + " WIB"
                        if (scope.isNotBlank()) prefs.edit()
                            .putString("counts_" + scope, countsText)
                            .putString("traffic_" + scope, trafficText)
                            .putString("updated_" + scope, updatedText)
                            .putLong("updated_at_" + scope, System.currentTimeMillis()).apply()
                    } else if (!scopeStillSame) {
                        countsText = "🟢 —  🔴 —  ⛔ —"
                        trafficText = "Lalu lintas —"
                        updatedText = "Masuk teknisi dulu"
                    } else if (result.code == 403) {
                        // 403 (belum absen): kosongkan angka lama,
                        // label jujur belum tersedia, bukan cache basi.
                        countsText = "🟢 —  🔴 —  ⛔ —"
                        trafficText = "Lalu lintas —"
                        updatedText = "Pemantauan belum tersedia: absen masuk dulu"
                    } else {
                        // Gagal muat: cache lama diberi label basi, bukan
                        // seolah data sekarang.
                        val lastUpdated = cached("updated", "belum ada")
                            .removePrefix("⚠️ Gagal diperbarui • data terakhir: ")
                        updatedText = "⚠️ Gagal diperbarui • data terakhir: " + lastUpdated
                    }
                }
            } catch (_: Exception) {
                // Gagal total: cache diberi label basi, bukan segar.
                if (!updatedText.startsWith("⚠️") &&
                    updatedText != "Masuk teknisi dulu") {
                    updatedText = "⚠️ Gagal diperbarui • data terakhir: " + updatedText
                }
            }
            views.setTextViewText(R.id.widget_counts, countsText)
            views.setTextViewText(R.id.widget_traffic, trafficText)
            views.setTextViewText(R.id.widget_updated, updatedText)
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra("open_monitoring", true)
                data = net.gobes.billing.service.NotificationPolicy.notifIntentData(
                    net.gobes.billing.service.NotificationPolicy.NS_WIDGET, "widget")
            }
            val pending = PendingIntent.getActivity(
                context, net.gobes.billing.service.NotificationPolicy.notificationId(
                    net.gobes.billing.service.NotificationPolicy.NS_WIDGET, 1), intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widget_counts, pending)
            views.setOnClickPendingIntent(R.id.widget_traffic, pending)
            views.setOnClickPendingIntent(R.id.widget_updated, pending)
            return views
        }
    }
}

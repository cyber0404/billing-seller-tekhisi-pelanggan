package net.gobes.billing.service

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.RingtoneManager
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.data.pref.SessionManager
import net.gobes.billing.ui.main.MainActivity
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.Calendar
import java.util.concurrent.TimeUnit

/**
 * Notifikasi aplikasi monitoring Teknisi: user online/offline, router mati,
 * gangguan massal. Popup heads-up + bunyi + suara menyebut nama.
 * - Tepat sekali: lastEventId persisten, event lama saat pertama tidak dibunyikan.
 * - Jam tenang 22.00–06.00: tanpa bunyi/suara kecuali massal & router mati.
 * - Pencet notifikasi membuka pelanggan di dashboard monitoring.
 * Server sudah menekan flapping (offline >5 menit, massal satu event).
 */
object TechMonitorPoller {
    private const val TAG = "TechMonitorPoller"
    const val CHANNEL_ALERT = NotificationPolicy.CHANNEL_ALERT
    const val CHANNEL_QUIET = NotificationPolicy.CHANNEL_QUIET
    private var job: Job? = null
    private val scope = CoroutineScope(Dispatchers.IO)
    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences("tech_monitor", Context.MODE_PRIVATE)

    fun isVoiceEnabled(context: Context): Boolean = prefs(context).getBoolean("voice", true)
    fun setVoiceEnabled(context: Context, v: Boolean) = prefs(context).edit().putBoolean("voice", v).apply()
    fun isQuietHoursEnabled(context: Context): Boolean = prefs(context).getBoolean("quiet_hours", true)
    fun setQuietHoursEnabled(context: Context, v: Boolean) =
        prefs(context).edit().putBoolean("quiet_hours", v).apply()

    /** Jam tenang malam 22.00–06.00 WIB (bukan zona waktu HP). */
    fun inQuietHours(context: Context, hour: Int = NotificationPolicy.wibHour()): Boolean =
        isQuietHoursEnabled(context) && (hour >= 22 || hour < 6)

    @Synchronized
    fun start(context: Context) {
        if (job?.isActive == true) return
        val appContext = context.applicationContext
        job = scope.launch {
            while (isActive) {
                try { pollOnce(appContext) } catch (e: Exception) {
                    Log.w(TAG, "Poll monitoring gagal: ${e.message}")
                }
                delay(30_000)
            }
        }
    }

    @Synchronized
    fun stop() {
        job?.cancel()
        job = null
    }

    private fun pollOnce(context: Context) {
        val session = CustomerApplication.sessionManager
        val role = session.getPortalType()
        if (role != SessionManager.PORTAL_TECH && role != SessionManager.PORTAL_ADMIN) return
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isBlank() || token.isBlank()) return
        val p = prefs(context)
        // last_event_id per server + akun; pengaturan suara/jam tenang
        // tetap pengaturan perangkat di berkas yang sama.
        val lastKey = "last_event_id_" + session.accountScopeKey()
        var afterId = p.getLong(lastKey, -1L)
        var pages = 0
        while (pages < 20) {
            pages++
            val url = if (afterId < 0) "$base/api/customer/app/tech/monitoring/events?afterId=0&limit=1"
                else "$base/api/customer/app/tech/monitoring/events?afterId=$afterId&limit=50"
            val req = Request.Builder().url(url)
                .addHeader("Authorization", "Bearer $token")
                .addHeader("Accept", "application/json")
                .build()
            var done = true
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    // 403 = belum absen masuk; diam saja, gerbang absen yang bicara.
                    if (resp.code != 403) Log.w(TAG, "Poll monitoring HTTP ${resp.code}")
                    return
                }
                val json = JSONObject(resp.body?.string() ?: "{}")
                val latest = json.optLong("latestEventId", 0)
                if (afterId < 0) {
                    // Pertama jalan: baseline saja, jangan bunyikan riwayat lama.
                    p.edit().putLong(lastKey, latest).apply()
                    return
                }
                val events = json.optJSONArray("data") ?: return
                var maxId = afterId
                for (i in 0 until events.length()) {
                    val ev = events.optJSONObject(i) ?: continue
                    val id = ev.optLong("id", 0)
                    if (id > maxId) maxId = id
                    if (id > afterId) notifyEvent(context, ev)
                }
                if (maxId > afterId) {
                    p.edit().putLong(lastKey, maxId).apply()
                    afterId = maxId
                }
                done = events.length() < 50 || afterId >= latest
            }
            if (done) break
        }
    }

    private fun notifyEvent(context: Context, ev: JSONObject) {
        val type = ev.optString("type", "")
        val severity = ev.optString("severity", "")
        val critical = NotificationPolicy.isCritical(type, severity) ||
            type == "emergency_mass"
        val quiet = isQuietHoursEnabled(context) && NotificationPolicy.isQuiet(type, severity) && !critical
        val title = ev.optString("title", "Monitoring GobesNet")
        val body = ev.optString("body", "")
        val customerId = ev.optInt("customerId", 0)
        NotificationPolicy.ensureChannels(context)
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("open_monitoring", true)
            if (customerId > 0) putExtra("open_customer_id", customerId)
        }
        val pending = PendingIntent.getActivity(
            context, NotificationPolicy.notificationId(910000, ev.optLong("id", 0)), intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = NotificationCompat.Builder(context, NotificationPolicy.channelFor(context, type, severity))
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pending)
            .setAutoCancel(true)
            .setCategory(if (critical) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_MESSAGE)
        if (quiet) {
            builder.setPriority(NotificationCompat.PRIORITY_LOW).setSilent(true)
        } else if (critical) {
            NotificationPolicy.applyCritical(context, builder, pending)
        } else {
            builder.setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_VIBRATE)
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))
        }
        try {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(NotificationPolicy.notificationId(920000, ev.optLong("id", 0)), builder.build())
        } catch (_: SecurityException) {
            // Izin notifikasi belum diberikan; riwayat tetap ada di dashboard.
        }
        // Suara menyebut nama (offline/pulih/massal/router), hormati jam tenang.
        if (!quiet && isVoiceEnabled(context)) {
            val speech = speechText(type, ev, title)
            if (speech.isNotBlank()) {
                scope.launch(Dispatchers.Main) {
                    try { SoundboxSpeakerHelper.speak(context, speech, withChime = true, critical = critical, onComplete = {}) }
                    catch (_: Exception) {}
                }
            }
        }
    }

    private fun speechText(type: String, ev: JSONObject, title: String): String {
        val payload = ev.optJSONObject("payload")
        val name = payload?.optString("name", "")?.takeIf { it.isNotBlank() }
        return when (type) {
            "user_offline" -> "Perhatian. Pelanggan ${name ?: "tanpa nama"} terputus lebih dari lima menit."
            "user_online" -> "Pelanggan ${name ?: "tanpa nama"} terhubung kembali."
            "mass_offline" -> "Gangguan massal. ${payload?.optInt("count", 0) ?: 0} pelanggan terputus bersamaan."
            "mass_online" -> "${payload?.optInt("count", 0) ?: 0} pelanggan pulih terhubung kembali."
            "router_down" -> "MikroTik ${name ?: ""} mati atau tidak terjangkau."
            "router_up" -> "MikroTik ${name ?: ""} pulih kembali."
            "pon_full" -> title.replace(Regex("[^\\p{L}\\p{N} ]"), "").trim()
            "emergency_mass" -> "Darurat gangguan massal dilaporkan. Mohon segera ditindaklanjuti."
            else -> ""
        }
    }

}

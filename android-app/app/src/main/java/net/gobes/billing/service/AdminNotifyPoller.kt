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
import java.util.concurrent.TimeUnit

/**
 * Notifikasi staf: Admin & Teknisi semua (bayar, tiket, gangguan, absen,
 * laporan, pelanggan baru, isolir, backup, WA, brute force), Kasir HANYA
 * pembayaran (server menyaring, aplikasi menyaring lagi sebagai pengaman).
 * Popup + bunyi + suara; tepat sekali (lastId persisten per role,
 * riwayat lama saat pertama tidak dibunyikan).
 * Kritis menembus jam tenang; non-kritis diam 22.00-06.00.
 * Anti dobel: pembayaran/tiket/brute force admin sudah dibunyikan
 * SoundboxPoller bila speaker aktif; monitoring massal/router dibunyikan
 * TechMonitorPoller, jadi di sini dilewati untuk Admin.
 */
object AdminNotifyPoller {
    private const val TAG = "AdminNotifyPoller"
    const val CHANNEL_ID = NotificationPolicy.CHANNEL_ALERT
    private var job: Job? = null
    private val scope = CoroutineScope(Dispatchers.IO)
    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    fun start(context: Context) {
        if (job?.isActive == true) return
        val appContext = context.applicationContext
        job = scope.launch {
            while (isActive) {
                try { pollOnce(appContext) } catch (e: Exception) {
                    Log.w(TAG, "Poll notifikasi admin gagal: ${e.message}")
                }
                delay(20_000)
            }
        }
    }

    fun stop() {
        job?.cancel()
        job = null
    }

    private fun pollOnce(context: Context) {
        val session = CustomerApplication.sessionManager
        val role = session.getPortalType()
        if (role != SessionManager.PORTAL_ADMIN && role != SessionManager.PORTAL_CASHIER &&
            role != SessionManager.PORTAL_TECH) return
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isBlank() || token.isBlank()) return
        // last_id per server + akun + role, bukan per role saja.
        val prefs = context.getSharedPreferences(
            "admin_notify_" + role + "_" + session.accountScopeKey(), Context.MODE_PRIVATE
        )
        var afterId = prefs.getLong("last_id", -1L)
        // Pagination sampai habis: limit 50 tidak boleh melewatkan event
        // ke-51 dst. Server mengurutkan id ASC sesudah afterId.
        var pages = 0
        while (pages < 20) {
            pages++
            val url = "$base/api/customer/app/admin/notifications?afterId=${if (afterId < 0) 0 else afterId}&limit=50"
            val req = Request.Builder().url(url)
                .addHeader("Authorization", "Bearer $token")
                .addHeader("Accept", "application/json")
                .build()
            var fetched = 0
            var done = true
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    Log.w(TAG, "Poll notifikasi admin HTTP ${resp.code}")
                    return
                }
                val json = JSONObject(resp.body?.string() ?: "{}")
                val latest = json.optLong("latestNotificationId", 0)
                if (afterId < 0) {
                    prefs.edit().putLong("last_id", latest).apply()
                    return
                }
                val events = json.optJSONArray("data") ?: return
                fetched = events.length()
                var maxId = afterId
                for (i in 0 until events.length()) {
                    val ev = events.optJSONObject(i) ?: continue
                    val id = ev.optLong("id", 0)
                    if (id > maxId) maxId = id
                    if (id > afterId) notifyEvent(context, ev)
                }
                if (maxId > afterId) {
                    prefs.edit().putLong("last_id", maxId).apply()
                    afterId = maxId
                }
                done = fetched < 50 || afterId >= latest
            }
            if (done) break
        }
    }

    private fun notifyEvent(context: Context, ev: JSONObject) {
        val session = CustomerApplication.sessionManager
        val role = session.getPortalType()
        val type = ev.optString("type", "")
        val severity = ev.optString("severity", "")
        if (!NotificationPolicy.roleAllowed(role, type)) return
        // Monitoring massal/router/pon sudah popup+bunyi+suara lewat
        // TechMonitorPoller untuk Admin/Teknisi; jangan dobel di sini.
        // Darurat massal tetap di sini untuk Teknisi (bisa belum absen,
        // endpoint monitoring terkunci absensi).
        val monitorTypes = setOf("mass_offline", "mass_online", "router_down", "router_up", "pon_full", "emergency_mass")
        if (type in monitorTypes && !(role == SessionManager.PORTAL_TECH && type == "emergency_mass")) return
        val critical = NotificationPolicy.isCritical(type, severity)
        val quiet = NotificationPolicy.isQuiet(type, severity)
        val title = ev.optString("title", "GobesNet")
        val body = ev.optString("body", "")
        NotificationPolicy.ensureChannels(context)
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("open_admin_dashboard", role != SessionManager.PORTAL_TECH)
        }
        val pending = PendingIntent.getActivity(
            context, NotificationPolicy.notificationId(940000, ev.optLong("id", 0)), intent,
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
        when {
            quiet -> builder.setPriority(NotificationCompat.PRIORITY_LOW).setSilent(true)
            critical -> NotificationPolicy.applyCritical(context, builder, pending)
            else -> builder.setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_VIBRATE)
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))
        }
        try {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(NotificationPolicy.notificationId(950000, ev.optLong("id", 0)), builder.build())
        } catch (_: SecurityException) {}
        if (quiet) return
        val speech = ev.optString("speech", "").trim()
        val alreadySpokenBySoundbox = role == SessionManager.PORTAL_ADMIN &&
            (type == "payment" || type == "ticket_new" || type == "login_failed") &&
            session.isSoundboxSpeakerEnabled()
        if (speech.isNotBlank() && !alreadySpokenBySoundbox && session.isSoundboxSpeakerEnabled()) {
            scope.launch(Dispatchers.Main) {
                try { SoundboxSpeakerHelper.speak(context, speech, withChime = true, critical = critical, onComplete = {}) }
                catch (_: Exception) {}
            }
        }
    }
}

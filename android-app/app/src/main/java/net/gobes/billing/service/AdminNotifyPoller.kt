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
 * Kritis menembus jam tenang; non-kritis DITUNDA sampai 06.00 WIB
 * (antrean persisten di HP), bukan hilang/didiamkan malam hari.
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
                try { pollOnce(appContext); pollAgentOnce(appContext) } catch (e: Exception) {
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

    private fun heldPrefs(context: Context, role: String) =
        context.getSharedPreferences(
            "admin_notify_held_" + role + "_" +
                CustomerApplication.sessionManager.accountScopeKey(),
            Context.MODE_PRIVATE)

    /** Tunda popup sampai [until] (jam tenang/holdUntil server). */
    private fun queueHeld(context: Context, role: String, ev: JSONObject, until: Long) {
        val prefs = heldPrefs(context, role)
        val arr = try {
            org.json.JSONArray(prefs.getString("events", "[]") ?: "[]")
        } catch (_: Exception) { org.json.JSONArray() }
        val id = ev.optLong("id", 0)
        for (i in 0 until arr.length()) {
            if (arr.optJSONObject(i)?.optJSONObject("ev")?.optLong("id", 0) == id) return
        }
        arr.put(JSONObject().put("until", until).put("ev", ev))
        // Batas antrean: buang tertua bila membengkak, jangan spam pagi.
        val trimmed = org.json.JSONArray()
        for (i in maxOf(0, arr.length() - 100) until arr.length()) trimmed.put(arr.get(i))
        prefs.edit().putString("events", trimmed.toString()).apply()
    }

    /** Tampilkan popup tertunda yang sudah waktunya (pagi hari). */
    private fun processHeld(context: Context, role: String) {
        val prefs = heldPrefs(context, role)
        val raw = prefs.getString("events", null) ?: return
        val arr = try { org.json.JSONArray(raw) } catch (_: Exception) { return }
        if (arr.length() == 0) return
        val now = System.currentTimeMillis()
        val remaining = org.json.JSONArray()
        val due = mutableListOf<JSONObject>()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            val ev = item.optJSONObject("ev") ?: continue
            if (item.optLong("until", 0) <= now) due.add(ev) else remaining.put(item)
        }
        prefs.edit().putString("events", remaining.toString()).apply()
        for (ev in due) notifyEvent(context, ev, fromHeld = true)
    }

    private fun pollOnce(context: Context) {
        val session = CustomerApplication.sessionManager
        val role = session.getPortalType()
        if (role != SessionManager.PORTAL_ADMIN && role != SessionManager.PORTAL_CASHIER &&
            role != SessionManager.PORTAL_TECH && role != SessionManager.PORTAL_AGENT) return
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isBlank() || token.isBlank()) return
        // last_id per server + akun + role, bukan per role saja.
        val prefs = context.getSharedPreferences(
            "admin_notify_" + role + "_" + session.accountScopeKey(), Context.MODE_PRIVATE
        )
        processHeld(context, role)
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

    /**
     * Seller: popup hanya perubahan saldo miliknya (top-up/penjualan
     * voucher mengurangi saldo, top-up menambah). Data seller lain dan
     * gangguan jaringan tidak pernah masuk. Baseline pertama diam.
     */
    private fun pollAgentOnce(context: Context) {
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() != SessionManager.PORTAL_AGENT) return
        // Popup saldo tertunda jam tenang tampil pagi ini.
        run {
            val hp = context.getSharedPreferences(
                "agent_notify_" + session.accountScopeKey(), Context.MODE_PRIVATE)
            val heldUntil = hp.getLong("held_until", 0L)
            val heldTitle = hp.getString("held_title", null)
            val heldBody = hp.getString("held_body", null)
            if (heldTitle != null && heldBody != null && heldUntil in 1..System.currentTimeMillis() &&
                !NotificationPolicy.inQuietHours()) {
                hp.edit().remove("held_title").remove("held_body").remove("held_until").apply()
                val unread = NotificationPolicy.recordHistory(
                    context, SessionManager.PORTAL_AGENT, heldTitle, heldBody)
                NotificationPolicy.ensureChannels(context)
                val intent = Intent(context, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP
                }
                val pending = PendingIntent.getActivity(context, 960001, intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                val builder = NotificationCompat.Builder(context, NotificationPolicy.CHANNEL_ALERT)
                    .setSmallIcon(R.mipmap.ic_launcher)
                    .setContentTitle(heldTitle).setContentText(heldBody)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(heldBody))
                    .setContentIntent(pending).setAutoCancel(true).setNumber(unread)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setDefaults(NotificationCompat.DEFAULT_VIBRATE)
                    .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))
                try {
                    (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                        .notify(960001, builder.build())
                } catch (_: SecurityException) {}
            }
        }
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isBlank() || token.isBlank()) return
        val req = Request.Builder().url("$base/api/customer/app/agent-summary")
            .addHeader("Authorization", "Bearer $token").build()
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return
            val data = JSONObject(resp.body?.string() ?: "{}").optJSONObject("data") ?: return
            val balance = data.optDouble("balance", Double.NaN)
            if (balance.isNaN()) return
            val prefs = context.getSharedPreferences(
                "agent_notify_" + session.accountScopeKey(), Context.MODE_PRIVATE)
            val prev = prefs.getFloat("balance", Float.NaN)
            prefs.edit().putFloat("balance", balance.toFloat()).apply()
            if (prev.isNaN() || prev.toDouble() == balance) return
            val diff = balance - prev
            // Satu penjualan bisa memicu event server DAN perubahan
            // saldo: bila event seller baru saja tampil dengan nominal
            // sama, popup saldo ini dobel, jangan tampilkan lagi.
            val lastEventAt = prefs.getLong("last_event_at", 0L)
            val lastAmounts = prefs.getString("last_event_amounts", "") ?: ""
            if (System.currentTimeMillis() - lastEventAt < 10 * 60 * 1000 &&
                lastAmounts.split(",").any {
                    it.toDoubleOrNull()?.let { amt ->
                        kotlin.math.abs(amt - kotlin.math.abs(diff)) < 0.5
                    } == true
                }) return
            val fmt = java.text.NumberFormat.getCurrencyInstance(java.util.Locale("id", "ID"))
                .apply { minimumFractionDigits = 0; maximumFractionDigits = 2 }
            // Penyebab tidak ditebak: perubahan saldo bisa top-up,
            // penjualan voucher, biaya PPPoE, atau koreksi admin.
            val title = if (diff > 0) "Saldo Seller Bertambah" else "Saldo Seller Berkurang"
            val body = (if (diff > 0) "Saldo bertambah " else "Saldo berkurang ") +
                fmt.format(kotlin.math.abs(diff)) + ". Saldo sekarang " + fmt.format(balance) + "."
            // Jam tenang: tunda sampai pagi, bukan popup diam malam ini.
            if (NotificationPolicy.inQuietHours()) {
                prefs.edit().putString("held_title", title).putString("held_body", body)
                    .putLong("held_until", NotificationPolicy.nextMorningMillis()).apply()
                return
            }
            val unread = NotificationPolicy.recordHistory(context, SessionManager.PORTAL_AGENT, title, body)
            NotificationPolicy.ensureChannels(context)
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val pending = PendingIntent.getActivity(context, 960001, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val quiet = NotificationPolicy.inQuietHours()
            val builder = NotificationCompat.Builder(context, NotificationPolicy.CHANNEL_ALERT)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title).setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setContentIntent(pending).setAutoCancel(true).setNumber(unread)
            if (quiet) builder.setPriority(NotificationCompat.PRIORITY_LOW).setSilent(true)
            else builder.setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_VIBRATE)
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))
            try {
                (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                    .notify(960001, builder.build())
            } catch (_: SecurityException) {}
        }
    }

    private fun notifyEvent(context: Context, ev: JSONObject, fromHeld: Boolean = false) {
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
        // Kontrak matriks server: popup.show/sound/critical/holdUntil/
        // dedupeKey/collapseKey + payload.deepLink.route dihormati persis.
        val popup = ev.optJSONObject("popup")
        val payload = ev.optJSONObject("payload")
        if (popup != null && popup.has("show") && !popup.optBoolean("show", true)) {
            // Tidak ditampilkan: tetap catat riwayat/badge diam.
            NotificationPolicy.recordHistory(context, role,
                NotificationPolicy.sanitizeForRole(role, ev.optString("title", "GobesNet")),
                NotificationPolicy.sanitizeForRole(role, ev.optString("body", "")))
            return
        }
        val holdUntil = popup?.optLong("holdUntil", 0L) ?: 0L
        if (holdUntil > System.currentTimeMillis()) {
            // Ditahan server: antrekan, last_id boleh maju tanpa
            // menghilangkan popup ini.
            queueHeld(context, role, ev, holdUntil)
            return
        }
        val dedupeKey = popup?.optString("dedupeKey", "")?.trim().orEmpty()
        // Popup tertunda sudah melewati dedupe saat pertama masuk;
        // jangan ditolak lagi saat tampil pagi.
        if (dedupeKey.isNotBlank() && !fromHeld) {
            val dp = context.getSharedPreferences("notif_dedupe_" + role, Context.MODE_PRIVATE)
            val seen = dp.getStringSet("keys", emptySet()) ?: emptySet()
            if (dedupeKey in seen) return
            dp.edit().putStringSet("keys", (seen + dedupeKey).toList().takeLast(200).toSet()).apply()
        }
        val collapseKey = popup?.optString("collapseKey", "")?.trim().orEmpty()
        val deepLinkRoute = payload?.optJSONObject("deepLink")?.optString("route", "")?.trim().orEmpty()
            .ifBlank { ev.optString("deepLinkRoute", "") }
        val critical = (popup?.optBoolean("critical", false) ?: false) ||
            NotificationPolicy.isCritical(type, severity)
        val serverSound = popup?.let { if (it.has("sound")) it.optBoolean("sound", true) else null }
        val quietHours = NotificationPolicy.isQuiet(type, severity) && !critical
        // Jam tenang: popup non-kritis ditunda sampai 06.00 WIB.
        // Admin info memang selalu diam (badge/riwayat) jadi tetap
        // langsung dicatat, tidak menumpuk jadi banjir pagi.
        if (quietHours && role != SessionManager.PORTAL_ADMIN) {
            queueHeld(context, role, ev, NotificationPolicy.nextMorningMillis())
            return
        }
        val quiet = quietHours || serverSound == false
        val title = NotificationPolicy.sanitizeForRole(role, ev.optString("title", "GobesNet"))
        val body = NotificationPolicy.sanitizeForRole(role, ev.optString("body", ""))
        val unread = NotificationPolicy.recordHistory(context, role, title, body)
        if (role == SessionManager.PORTAL_AGENT) {
            val amounts = Regex("(?i)Rp\\.?\\s*([0-9][0-9.]*)")
                .findAll("$title $body")
                .mapNotNull { it.groupValues[1].replace(".", "").toDoubleOrNull() }
                .joinToString(",")
            context.getSharedPreferences(
                "agent_notify_" + session.accountScopeKey(), Context.MODE_PRIVATE)
                .edit().putLong("last_event_at", System.currentTimeMillis())
                .putString("last_event_amounts", amounts).apply()
        }
        NotificationPolicy.ensureChannels(context)
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("open_admin_dashboard", role != SessionManager.PORTAL_TECH)
            if (deepLinkRoute.isNotBlank()) putExtra("deep_link_route", deepLinkRoute)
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
            .setNumber(unread)
            .setCategory(if (critical) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_MESSAGE)
        // Admin: hanya kritis yang bunyi; info lain badge/riwayat diam anti-spam.
        val adminInfoSilent = role == SessionManager.PORTAL_ADMIN && !critical
        when {
            quiet || adminInfoSilent -> builder.setPriority(NotificationCompat.PRIORITY_LOW).setSilent(true)
            critical -> NotificationPolicy.applyCritical(context, builder, pending)
            else -> builder.setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_VIBRATE)
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))
        }
        try {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val notifId = if (collapseKey.isNotBlank())
                950000 + (collapseKey.hashCode() and 0x3FFFF)
            else NotificationPolicy.notificationId(950000, ev.optLong("id", 0))
            if (collapseKey.isNotBlank()) builder.setGroup(collapseKey)
            manager.notify(notifId, builder.build())
        } catch (_: SecurityException) {}
        if (quiet || adminInfoSilent || fromHeld) return
        val speech = NotificationPolicy.sanitizeForRole(role, ev.optString("speech", "").trim())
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

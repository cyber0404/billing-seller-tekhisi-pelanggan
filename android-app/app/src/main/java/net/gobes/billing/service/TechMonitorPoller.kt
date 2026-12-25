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
import kotlinx.coroutines.SupervisorJob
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
 * Notifikasi aplikasi monitoring Teknisi/Admin: user online/offline,
 * router mati, gangguan massal. Berjalan di layanan latar, jadi
 * teknisi yang belum absen pun tetap menerima darurat massal
 * (endpoint events tidak terkunci absensi).
 * - Tepat sekali: lastEventId persisten per akun; riwayat lama saat
 *   pertama diam, kecuali kritis terbaru (<2 jam) tetap ditampilkan
 *   agar gangguan massal tidak hilang hanya karena aplikasi baru
 *   pertama dibuka/dipasang ulang.
 * - Jam tenang 21.00-06.00 WIB: non-kritis ditunda sampai pagi
 *   (popup senyap + satu ringkasan suara), kritis tembus.
 * - Suara SATU jalur: TTS menyebut nama (channel senyap, tanpa bel)
 *   atau ringtone; kritis = layar peringatan layar penuh.
 * Server sudah menekan flapping (offline >5 menit, massal satu event).
 */
object TechMonitorPoller {
    private const val TAG = "TechMonitorPoller"
    const val CHANNEL_ALERT = NotificationPolicy.CHANNEL_ALERT
    const val CHANNEL_QUIET = NotificationPolicy.CHANNEL_QUIET
    private var job: Job? = null
    // Timestamp per scope (audit 15), bukan global lintas akun.
    private val lastQueueSyncAtByScope = mutableMapOf<String, Long>()
    private val last403AdminPollAtByScope = mutableMapOf<String, Long>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    // Audit 19 #5: event racun tidak menahan cursor selamanya;
    // sesudah ambang percobaan antar-poll, history-only lalu lewati.
    private const val POISON_MAX_ATTEMPTS = 5
    private fun poisonShouldSkip(
        prefs: android.content.SharedPreferences, id: Long
    ): Boolean {
        val storedId = prefs.getLong("poison_id", -1L)
        val attempts = if (storedId == id)
            prefs.getInt("poison_attempts", 0) + 1 else 1
        if (attempts >= POISON_MAX_ATTEMPTS) {
            prefs.edit().remove("poison_id").remove("poison_attempts").commit()
            Log.w(TAG, "Event $id gagal $attempts kali; history-only lalu dilewati agar cursor tidak macet")
            return true
        }
        prefs.edit().putLong("poison_id", id)
            .putInt("poison_attempts", attempts).commit()
        return false
    }
    private fun poisonClear(
        prefs: android.content.SharedPreferences, id: Long
    ) {
        if (prefs.getLong("poison_id", -1L) == id) {
            prefs.edit().remove("poison_id").remove("poison_attempts").commit()
        }
    }

    fun prefs(
        context: Context,
        scope: String = CustomerApplication.sessionManager.accountScopeKey()
    ) = context.applicationContext.getSharedPreferences(
        "tech_monitor_" + scope, Context.MODE_PRIVATE)

    fun isVoiceEnabled(
        context: Context,
        scope: String = CustomerApplication.sessionManager.accountScopeKey()
    ): Boolean {
        val p = prefs(context, scope)
        if (p.contains("voice")) return p.getBoolean("voice", true)
        // Migrasi saklar global lama sekali ke per akun.
        val legacy = context.applicationContext
            .getSharedPreferences("tech_monitor", Context.MODE_PRIVATE)
            .getBoolean("voice", true)
        p.edit().putBoolean("voice", legacy).commit()
        return legacy
    }
    fun setVoiceEnabled(
        context: Context, v: Boolean,
        scope: String = CustomerApplication.sessionManager.accountScopeKey()
    ): Boolean = prefs(context, scope).edit().putBoolean("voice", v).commit()
    // Jam tenang WAJIB (keputusan Imam): legacy quiet_hours=false
    // tidak lagi mematikan jam tenang permanen.
    fun isQuietHoursEnabled(context: Context): Boolean = true
    fun setQuietHoursEnabled(context: Context, v: Boolean): Boolean =
        prefs(context).edit().putBoolean("quiet_hours", true).commit()

    /** Jam tenang malam 21.00-06.00 WIB (sama WA, bukan zona HP). */
    fun inQuietHours(context: Context, hour: Int = NotificationPolicy.wibHour()): Boolean =
        NotificationPolicy.inQuietHours(hour)

    @Synchronized
    fun start(context: Context) {
        if (job?.isActive == true) return
        val appContext = context.applicationContext
        job = scope.launch {
            while (isActive) {
                if (NotificationPolicy.hasNetwork(appContext)) {
                    try { NotificationPolicy.tryPollLock { pollOnce(appContext) } } catch (e: Exception) {
                        Log.w(TAG, "Poll monitoring gagal: ${e.message}")
                    }
                    delay(45_000)
                } else {
                    delay(60_000)
                }
            }
        }
    }

    @Synchronized
    fun stop() {
        job?.cancel()
        job = null
    }

    /** Satu siklus untuk WorkManager cadangan (blocking). */
    fun pollOnceNow(context: Context) {
        NotificationPolicy.tryPollLock { pollOnce(context.applicationContext) }
    }

    private fun heldPrefs(context: Context, scope: String) =
        context.getSharedPreferences("tech_monitor_held_" + scope, Context.MODE_PRIVATE)

    /** Audit 16 #15: held >20.000 karakter diringkas history-only. */
    private fun compactHeldEvent(ev: JSONObject): JSONObject {
        fun cut(v: String, max: Int): String =
            if (v.length <= max) v else v.take(max) + "…(diringkas)"
        val payload = ev.optJSONObject("payload")
        val keep = JSONObject()
        for (k in listOf("name", "count", "total", "customerId",
            "groupId", "activeVerified", "verifiedActive", "monitorDedupeKey")) {
            if (payload != null && payload.has(k) && !payload.isNull(k))
                keep.put(k, payload.opt(k))
        }
        return JSONObject()
            .put("id", ev.opt("id"))
            .put("type", net.gobes.billing.util.JsonRows.clean(ev, "type"))
            .put("severity", net.gobes.billing.util.JsonRows.clean(ev, "severity"))
            .put("title", cut(net.gobes.billing.util.JsonRows.clean(ev, "title"), 300))
            .put("body", cut(net.gobes.billing.util.JsonRows.clean(ev, "body"), 1000) +
                " (Isi diringkas karena terlalu panjang.)")
            .put("createdTs", ev.opt("createdTs"))
            .put("dedupeKey", net.gobes.billing.util.JsonRows.clean(ev, "dedupeKey"))
            .put("customerId", ev.opt("customerId"))
            .put("payload", keep)
            .put("historyOnly", true).put("compacted", true)
    }

    /** true hanya bila held TERBUKTI tersimpan/sudah terantre. */
    private fun queueHeld(context: Context, evIn: JSONObject, scope: String, role: String): Boolean {
        val ev = if (evIn.toString().length > 20000) compactHeldEvent(evIn)
            else evIn
        if (ev.toString().length > 20000) return false
        val prefs = heldPrefs(context, scope)
        val rawHeld = prefs.getString("events", "[]") ?: "[]"
        val arr = try {
            org.json.JSONArray(rawHeld)
        } catch (_: Exception) {
            if (rawHeld.isNotBlank() && rawHeld != "[]") {
                val first = NotificationPolicy.backupCorruptQueue(prefs, "events", rawHeld)
                if (first) NotificationPolicy.recordHistory(context,
                    role,
                    "Antrean monitoring tertunda rusak",
                    "Salinan cadangan antrean monitoring disimpan.",
                    "tech-held-corrupt:" + rawHeld.hashCode(), scope)
            }
            org.json.JSONArray()
        }
        val id = net.gobes.billing.util.JsonRows.strictIdLong(ev, "id") ?: return false
        val clean = org.json.JSONArray()
        var corrupt = 0
        var alreadyQueued = false
        var unchanged = false
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i)
            val itemId = net.gobes.billing.util.JsonRows.strictIdLong(item, "id")
            if (item == null || itemId == null) corrupt++
            else if (itemId == id) {
                // Audit 16 #16: satu salinan terbaru saja.
                if (!alreadyQueued) {
                    unchanged = item.toString() == ev.toString()
                    clean.put(ev); alreadyQueued = true
                }
            }
            else clean.put(item)
        }
        if (alreadyQueued && unchanged && corrupt == 0 &&
            clean.length() == arr.length() && clean.length() <= 200) {
            return true // audit 17 #5: lewati rewrite tak berubah
        }
        if (corrupt > 0) {
            val first = NotificationPolicy.backupCorruptQueue(prefs, "events_semantic", rawHeld)
            if (first) NotificationPolicy.recordHistory(context,
                role,
                "Antrean monitoring tertunda rusak",
                "$corrupt item monitoring tertunda tidak terbaca dan dicadangkan.",
                "tech-held-semantic:" + rawHeld.hashCode(), scope)
        }
        if (!alreadyQueued) clean.put(ev)
        val dropped = maxOf(0, clean.length() - 200)
        val trimmed = org.json.JSONArray()
        for (i in dropped until clean.length()) trimmed.put(clean.get(i))
        return prefs.edit().putString("events", trimmed.toString())
            .putInt("held_trimmed_count",
                prefs.getInt("held_trimmed_count", 0) + dropped).commit()
    }

    private fun processHeld(context: Context, accountScope: String, role: String) {
        if (inQuietHours(context)) return
        if (CustomerApplication.sessionManager.accountScopeKey() != accountScope) return
        val prefs = heldPrefs(context, accountScope)
        val raw = prefs.getString("events", null) ?: return
        val arr = try { org.json.JSONArray(raw) } catch (_: Exception) {
            val first = NotificationPolicy.backupCorruptQueue(prefs, "events", raw)
            if (first) NotificationPolicy.recordHistory(context,
                role,
                "Antrean monitoring tertunda rusak",
                "Salinan cadangan antrean monitoring disimpan.",
                "tech-held-corrupt:" + raw.hashCode(), accountScope)
            prefs.edit().putString("events", "[]").commit()
            return
        }
        if (arr.length() == 0) return
        var shown = 0
        var corrupt = 0
        val remaining = org.json.JSONArray()
        for (i in 0 until arr.length()) {
            val ev = arr.optJSONObject(i)
            val evId = net.gobes.billing.util.JsonRows.strictIdLong(ev, "id")
            if (ev == null || evId == null) { corrupt++; continue }
            if (CustomerApplication.sessionManager.accountScopeKey() != accountScope) return
            val criticalFresh = NotificationPolicy.isCritical(
                net.gobes.billing.util.JsonRows.clean(ev, "type"), net.gobes.billing.util.JsonRows.clean(ev, "severity")) &&
                !isStaleCritical(ev)
            val compactHistory = net.gobes.billing.util.JsonRows
                .strictBoolean(ev, "historyOnly") == true
            val alreadyMonitor = NotificationPolicy.monitorAlreadyClaimed(
                context, role,
                net.gobes.billing.util.JsonRows.clean(ev, "dedupeKey"),
                net.gobes.billing.util.JsonRows.clean(ev.optJSONObject("payload"), "monitorDedupeKey"),
                net.gobes.billing.util.JsonRows.strictIdLong(ev, "id") ?: 0L,
                accountScope)
            val ok = if (criticalFresh && !compactHistory) notifyEvent(context, ev, fromHeld = true, accountScope = accountScope)
                else notifyEvent(context, ev, fromHeld = true, historyOnly = true, accountScope = accountScope)
            if (ok && !alreadyMonitor) shown++ else if (!ok) remaining.put(ev)
        }
        if (corrupt > 0) {
            val first = NotificationPolicy.backupCorruptQueue(prefs, "events_semantic", raw)
            if (first) NotificationPolicy.recordHistory(context,
                role,
                "Antrean monitoring tertunda rusak",
                "$corrupt item monitoring tertunda tidak terbaca dan dicadangkan.",
                "tech-held-semantic:" + raw.hashCode(), accountScope)
        }
        val trimmedCount = prefs.getInt("held_trimmed_count", 0)
        var trimmedRecorded = trimmedCount == 0
        if (trimmedCount > 0) {
            // Trimmed = history, bukan shown (audit 14).
            trimmedRecorded = NotificationPolicy.recordHistory(context,
                role,
                "Pemantauan tertunda diringkas",
                "$trimmedCount pemberitahuan monitoring tertunda jam tenang " +
                    "yang lebih lama diringkas agar antrean tidak menumpuk.",
                "tech-held-trimmed:" + NotificationPolicy.morningSummaryClaimKey(role),
                accountScope) >= 0
        }
        val editor = prefs.edit()
        if (remaining.length() == 0) editor.remove("events")
        else editor.putString("events", remaining.toString())
        if (trimmedRecorded) editor.remove("held_trimmed_count")
        if (!editor.commit()) return
        showMorningSummary(context, shown, accountScope, role)
    }

    private fun isStaleCritical(ev: JSONObject): Boolean {
        if (!NotificationPolicy.isCritical(net.gobes.billing.util.JsonRows.clean(ev, "type"), net.gobes.billing.util.JsonRows.clean(ev, "severity")))
            return false
        val payload = ev.optJSONObject("payload")
        if (net.gobes.billing.util.JsonRows.strictBoolean(payload, "activeVerified") == true ||
            net.gobes.billing.util.JsonRows.strictBoolean(payload, "verifiedActive") == true)
            return false
        val created = net.gobes.billing.util.JsonRows.strictLong(ev, "createdTs") ?: 0L
        // Timestamp hilang/masa depan jauh bukan segar (audit 14).
        if (created <= 0 || created > System.currentTimeMillis() + 5 * 60 * 1000L) return true
        return System.currentTimeMillis() - created > 2 * 60 * 60 * 1000L
    }

    /** Ringkasan pagi: klaim tray/suara pisah, suara final sesudah tray. */
    private fun showMorningSummary(context: Context, shown: Int, accountScope: String, role: String) {
        if (shown <= 0 || inQuietHours(context)) return
        if (CustomerApplication.sessionManager.accountScopeKey() != accountScope) return
        // Audit 17 #6: bedakan sumber klaim dari AdminNotify.
        val baseKey = NotificationPolicy.morningSummaryClaimKey(role) +
            ":tech-monitor"
        val trayKey = baseKey + ":tray"
        val voiceKey = baseKey + ":voice"
        val title = "Ringkasan monitoring tertunda"
        val body = if (shown == 1)
            "Ada 1 pemberitahuan monitoring tertunda. Buka riwayat notifikasi."
        else "Ada $shown pemberitahuan monitoring tertunda. Buka riwayat notifikasi."
        val wantTray = NotificationPolicy.hasNotificationPermission(context)
        if (wantTray) {
            if (!NotificationPolicy.claimSound(context, trayKey, 12 * 60 * 60 * 1000L, accountScope)) return
            val unread = NotificationPolicy.unreadCount(context, role, accountScope) + 1
            val trayProven = try {
                NotificationPolicy.ensureChannels(context)
                val summaryId = NotificationPolicy.notificationIdForKey(
                    NotificationPolicy.NS_TECH_MONITOR_SUMMARY, accountScope)
                val intent = Intent(context, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP
                    putExtra("open_monitoring", true)
                    data = NotificationPolicy.notifIntentData(
                        NotificationPolicy.NS_TECH_MONITOR_SUMMARY, accountScope)
                }
                val pending = PendingIntent.getActivity(context, summaryId, intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                val builder = NotificationCompat.Builder(
                    context, NotificationPolicy.CHANNEL_ALERT_SILENT)
                    .setSmallIcon(R.mipmap.ic_launcher)
                    .setContentTitle(title).setContentText(body)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                    .setContentIntent(pending).setAutoCancel(true).setNumber(unread)
                    .setPriority(NotificationCompat.PRIORITY_DEFAULT).setSilent(true)
                (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                    .notify(summaryId, builder.build())
                true
            } catch (_: SecurityException) { false }
            if (!trayProven) {
                NotificationPolicy.releaseClaim(context, trayKey, accountScope)
                return
            }
        }
        NotificationPolicy.recordHistory(context, role, title, body, baseKey, accountScope)
        if (!isVoiceEnabled(context, accountScope) ||
            !NotificationPolicy.isSoundEnabled(context, accountScope)) return
        if (!NotificationPolicy.claimOutbox(context, voiceKey, accountScope)) return
        if (!NotificationPolicy.markOutboxQueued(context, voiceKey, accountScope)) {
            NotificationPolicy.releaseOutbox(context, voiceKey, accountScope); return
        }
        val text = if (shown == 1)
            "Ada satu pemberitahuan monitoring tertunda yang sekarang ditampilkan."
        else "Ada $shown pemberitahuan monitoring tertunda yang sekarang ditampilkan."
        scope.launch(Dispatchers.Main) {
            try {
                SoundboxSpeakerHelper.speak(context, text, withChime = false,
                    onComplete = {
                        NotificationPolicy.markOutboxSpoken(context, voiceKey, accountScope)
                    },
                    onError = { msg ->
                        if (!msg.startsWith("SUPERSEDED")) {
                            NotificationPolicy.playRingtoneFallback(context, critical = false)
                            NotificationPolicy.releaseOutbox(context, voiceKey, accountScope)
                        }
                    })
            } catch (_: Exception) {
                NotificationPolicy.playRingtoneFallback(context, critical = false)
                NotificationPolicy.releaseOutbox(context, voiceKey, accountScope)
            }
        }
    }

    private fun pollOnce(context: Context) {
        val session = CustomerApplication.sessionManager
        // Snapshot akun penuh; scope berubah = siklus batal.
        val accountScope = session.accountScopeKey()
        val role = session.getPortalType()
        if (role != SessionManager.PORTAL_TECH && role != SessionManager.PORTAL_ADMIN) return
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isBlank() || token.isBlank()) return
        fun scopeStillSame() = session.accountScopeKey() == accountScope &&
            session.getPortalType() == role
        processHeld(context, accountScope, role)
        if (!scopeStillSame()) return
        if (role == SessionManager.PORTAL_TECH &&
            System.currentTimeMillis() - (lastQueueSyncAtByScope[accountScope] ?: 0L) > 5 * 60 * 1000L) {
            try {
                val store = net.gobes.billing.ui.tech.TechOpsStore(context)
                if (store.queue().length() > 0) store.syncQueue()
                if (scopeStillSame()) {
                    lastQueueSyncAtByScope[accountScope] = System.currentTimeMillis()
                }
            } catch (e: Exception) {
                Log.w(TAG, "Sync antrean latar gagal: ${e.message}")
            }
        }
        val p = prefs(context, accountScope)
        val lastKey = "last_event_id_" + accountScope
        var afterId = p.getLong(lastKey, -1L)
        var oldTotal = 0
        var pages = 0
        while (pages < 20) {
            if (!scopeStillSame()) return
            pages++
            val url = if (afterId < 0) "$base/api/customer/app/tech/monitoring/events?afterId=0&limit=1"
                else "$base/api/customer/app/tech/monitoring/events?afterId=$afterId&limit=50"
            val req = Request.Builder().url(url)
                .addHeader("Authorization", "Bearer $token")
                .addHeader("Accept", "application/json")
                .build()
            var done = true
            client.newCall(req).execute().use { resp ->
                if (!scopeStillSame()) return
                if (!resp.isSuccessful) {
                    if (resp.code == 403) {
                        // Fallback AdminNotify TANPA nested poll di
                        // dalam lock ini: jadwalkan sesudah lock lepas.
                        val nowMs = System.currentTimeMillis()
                        if (nowMs - (last403AdminPollAtByScope[accountScope] ?: 0L) > 60_000L) {
                            last403AdminPollAtByScope[accountScope] = nowMs
                            scope.launch {
                                delay(1000)
                                try { AdminNotifyPoller.pollOnceNow(context) }
                                catch (_: Exception) {}
                            }
                        }
                    } else Log.w(TAG, "Poll monitoring HTTP ${resp.code}")
                    return
                }
                // Audit 26 #5: body terbatas, cursor tidak
                // maju bila respons raksasa belum terbaca utuh.
                val rawPoll = net.gobes.billing.util.JsonRows
                    .readBounded(resp.body?.byteStream(), 1_048_576)
                    ?: return
                val json = JSONObject(rawPoll)
                if (!net.gobes.billing.util.JsonRows.successTrue(json)) return
                val latest = net.gobes.billing.util.JsonRows
                    .strictCount(json, "latestEventId")
                // Baseline pertama / cursor > latest: baseline ulang
                // terkontrol, cursor sesudah kritis segar terbukti.
                if (afterId < 0 || (latest != null && afterId > latest)) {
                    if (latest == null) return
                    var allProven = true
                    try {
                        // Audit 19 #6: paginasi history mundur
                        // (beforeId) sampai umur segar habis, BUKAN
                        // 200 terbaru saja. Berhenti bila halaman
                        // kosong/tidak penuh atau semua baris lebih
                        // tua dari jendela segar kritis (2 jam);
                        // batas halaman selagi segar = belum terbukti.
                        val freshCutoff = System.currentTimeMillis() -
                            2 * 60 * 60 * 1000L
                        // Audit 26 #5: STREAMING per halaman 50. Dulu semua
                        // kritis segar + seenIds 100 halaman x 200 event
                        // ditahan di RAM (20 ribu event, HP kentang OOM).
                        // Sekarang kritis satu halaman langsung diproses
                        // lalu dibuang; yang ditahan hanya id halaman
                        // sebelumnya (<=50) untuk deteksi halaman berulang.
                        // Cursor hanya maju sesudah reachedOld + semua
                        // halaman terbukti; gagal di tengah = baseline
                        // diulang poll berikut, dedupe notifyEvent
                        // mencegah popup dobel yang sudah tampil.
                        var beforeId = 0L
                        var histPages = 0
                        var reachedOld = false
                        var prevPageIds: Set<Long> = emptySet()
                        while (histPages < 400 && !reachedOld) {
                            if (!scopeStillSame()) { allProven = false; break }
                            histPages++
                            val histReq = Request.Builder()
                                .url("$base/api/customer/app/tech/monitoring/events/history?limit=50&beforeId=$beforeId")
                                .addHeader("Authorization", "Bearer $token")
                                .addHeader("Accept", "application/json").build()
                            var pageDone = false
                            val pageCritical = mutableListOf<JSONObject>()
                            client.newCall(histReq).execute().use { histResp ->
                                if (!scopeStillSame()) { allProven = false; return@use }
                                if (!histResp.isSuccessful) { allProven = false; return@use }
                                val rawHist = net.gobes.billing.util.JsonRows
                                    .readBounded(histResp.body?.byteStream(), 1_048_576)
                                if (rawHist == null) { allProven = false; return@use }
                                val histJson = JSONObject(rawHist)
                                if (!net.gobes.billing.util.JsonRows.successTrue(histJson)) {
                                    allProven = false; return@use
                                }
                                val hist = histJson.optJSONArray("data")
                                if (hist == null) { allProven = false; return@use }
                                if (hist.length() == 0) {
                                    reachedOld = true; pageDone = true; return@use
                                }
                                if (hist.length() > 50) {
                                    // Server mengabaikan limit: jangan telan
                                    // halaman raksasa, baseline belum terbukti.
                                    allProven = false; return@use
                                }
                                val pageIds = mutableSetOf<Long>()
                                var minId = Long.MAX_VALUE
                                var maxCreated = 0L
                                var newInPage = 0
                                for (i in 0 until hist.length()) {
                                    val ev = hist.optJSONObject(i)
                                    val evId = net.gobes.billing.util.JsonRows.strictIdLong(ev, "id")
                                    if (ev == null || evId == null) {
                                        allProven = false; continue
                                    }
                                    if (evId < minId) minId = evId
                                    if (!pageIds.add(evId)) continue
                                    if (evId in prevPageIds) continue
                                    if (beforeId > 0 && evId >= beforeId &&
                                        evId <= latest) continue
                                    newInPage++
                                    val created = net.gobes.billing.util.JsonRows.strictLong(ev, "createdTs") ?: 0L
                                    if (created > maxCreated) maxCreated = created
                                    // Event lebih baru dari snapshot latest tiba
                                    // lewat poll normal sesudah baseline.
                                    if (evId > latest) continue
                                    if (NotificationPolicy.isCritical(
                                            net.gobes.billing.util.JsonRows.clean(ev, "type"),
                                            net.gobes.billing.util.JsonRows.clean(ev, "severity")) &&
                                        !isStaleCritical(ev))
                                        pageCritical.add(ev)
                                }
                                if (newInPage == 0) {
                                    // Server lama mengabaikan beforeId: halaman
                                    // sama berulang, jangan klaim terbukti.
                                    allProven = false; pageDone = true; return@use
                                }
                                prevPageIds = pageIds
                                if (hist.length() < 50 ||
                                    maxCreated in 1 until freshCutoff ||
                                    maxCreated == 0L) {
                                    reachedOld = true
                                } else if (minId == Long.MAX_VALUE ||
                                    (beforeId > 0 && minId >= beforeId)) {
                                    allProven = false
                                } else {
                                    beforeId = minId
                                }
                                pageDone = true
                            }
                            if (!pageDone || !allProven) break
                            // Proses halaman ini SEKARANG (lama -> baru di
                            // dalam halaman), lalu lepas dari RAM.
                            for (ev in pageCritical.reversed()) {
                                if (!scopeStillSame()) { allProven = false; break }
                                if (!notifyEvent(context, ev, accountScope = accountScope))
                                    allProven = false
                            }
                            pageCritical.clear()
                            if (!allProven) break
                        }
                        if (!reachedOld) allProven = false
                    } catch (e: Exception) {
                        allProven = false
                        Log.w(TAG, "Baseline kritis monitoring gagal: ${e.message}")
                    }
                    if (!allProven || !scopeStillSame()) return
                    if (!p.edit().putLong(lastKey, latest).commit()) return
                    afterId = latest
                    return
                }
                val events = json.optJSONArray("data") ?: return
                var maxId = afterId
                var firstFailedId: Long? = null
                var poisonSkipped = false
                for (i in 0 until events.length()) {
                    if (!scopeStillSame()) return
                    val ev = events.optJSONObject(i)
                    val id = net.gobes.billing.util.JsonRows.strictIdLong(ev, "id")
                    if (ev == null || id == null) {
                        if (firstFailedId == null) {
                            if (poisonShouldSkip(p, maxId + 1)) {
                                poisonSkipped = true
                            } else firstFailedId = maxId + 1
                        }
                        continue
                    }
                    if (latest != null && id > latest) {
                        if (firstFailedId == null) firstFailedId = maxId + 1
                        continue
                    }
                    if (id > maxId) maxId = id
                    if (id > afterId) {
                        val created = net.gobes.billing.util.JsonRows
                            .strictLong(ev, "createdTs") ?: 0L
                        val old = created > 0 &&
                            System.currentTimeMillis() - created > 2 * 60 * 60 * 1000L &&
                            (!NotificationPolicy.isCritical(
                                net.gobes.billing.util.JsonRows.clean(ev, "type"), net.gobes.billing.util.JsonRows.clean(ev, "severity")) ||
                                isStaleCritical(ev))
                        val alreadyMonitor = NotificationPolicy.monitorAlreadyClaimed(
                            context, role,
                            net.gobes.billing.util.JsonRows.clean(ev, "dedupeKey"),
                            net.gobes.billing.util.JsonRows.clean(ev.optJSONObject("payload"), "monitorDedupeKey"),
                            id, accountScope)
                        val ok = if (old) notifyEvent(context, ev, historyOnly = true, accountScope = accountScope)
                            else notifyEvent(context, ev, accountScope = accountScope)
                        if (ok && old && !alreadyMonitor) oldTotal++
                        if (ok) poisonClear(p, id)
                        // Audit 19 #5: ambang percobaan tercapai =
                        // history-only lalu lewati, cursor jalan.
                        if (!ok && firstFailedId == null) {
                            if (poisonShouldSkip(p, id)) {
                                try {
                                    notifyEvent(context, ev, historyOnly = true, accountScope = accountScope)
                                } catch (_: Exception) {}
                                poisonSkipped = true
                            } else firstFailedId = id
                        }
                    }
                }
                // Cursor hanya melewati popup/held terbukti, atau
                // baris racun yang sudah dilewati sesudah ambang
                // (audit 19 #5; halaman tidak penuh = latest aman).
                val cursor = when {
                    firstFailedId != null -> minOf(maxId, firstFailedId - 1)
                    poisonSkipped && events.length() < 50 && latest != null ->
                        maxOf(maxId, latest)
                    else -> maxId
                }
                if (cursor > afterId) {
                    if (!scopeStillSame()) return
                    if (!p.edit().putLong(lastKey, cursor).commit()) return
                    afterId = cursor
                }
                done = events.length() < 50 || (latest != null && afterId >= latest) ||
                    firstFailedId != null
            }
            if (done) break
        }
        if (scopeStillSame()) showMorningSummary(context, oldTotal, accountScope, role)
        NotificationForegroundService.markPollerSuccess(
            NotificationForegroundService.POLLER_TECH_MONITOR, accountScope)
    }

    /** @return true bila popup ditampilkan/ditunda (bukan dobel). */
    private fun notifyEvent(
        context: Context, ev: JSONObject,
        fromHeld: Boolean = false, historyOnly: Boolean = false,
        accountScope: String = CustomerApplication.sessionManager.accountScopeKey()
    ): Boolean {
        val session = CustomerApplication.sessionManager
        if (session.accountScopeKey() != accountScope) return false
        val role = session.getPortalType()
        val type = net.gobes.billing.util.JsonRows.clean(ev, "type")
        val severity = net.gobes.billing.util.JsonRows.clean(ev, "severity")
        val critical = NotificationPolicy.isCritical(type, severity) && !isStaleCritical(ev)
        val quiet = !critical && inQuietHours(context)
        if (quiet && !fromHeld && !historyOnly) {
            // Cursor hanya maju bila held terbukti tersimpan.
            return queueHeld(context, ev, accountScope, role)
        }
        val createdTs = net.gobes.billing.util.JsonRows.strictLong(ev, "createdTs") ?: 0L
        val oldEvent = createdTs > 0 &&
            System.currentTimeMillis() - createdTs > 2 * 60 * 60 * 1000L &&
            (!NotificationPolicy.isCritical(type, severity) || isStaleCritical(ev))
        val effectiveHeld = fromHeld || oldEvent || historyOnly
        // Popup tepat sekali lintas poller (audit 20): kunci
        // kanonis sama AdminNotifyPoller (dedupe kejadian server
        // + kunci lama id), cek dulu, klaim sesudah tampil.
        val monitorEventId = net.gobes.billing.util.JsonRows.strictIdLong(ev, "id") ?: 0L
        val monitorDedupeKey = net.gobes.billing.util.JsonRows.clean(ev, "dedupeKey")
            .ifBlank { net.gobes.billing.util.JsonRows.clean(ev.optJSONObject("payload"), "monitorDedupeKey") }
        val popupClaimKeys = NotificationPolicy.monitorPopupKeys(
            monitorDedupeKey, monitorDedupeKey, monitorEventId)
        val historyKey = NotificationPolicy.monitorHistoryKey(
            monitorDedupeKey, monitorDedupeKey, monitorEventId)
        if (NotificationPolicy.monitorAlreadyClaimed(
                context, role, monitorDedupeKey, monitorDedupeKey,
                monitorEventId, accountScope))
            return true
        val title = NotificationPolicy.sanitizeForRole(
            role, net.gobes.billing.util.JsonRows.clean(ev, "title").ifBlank { "Pemantauan GobesNet" })
        val body = NotificationPolicy.sanitizeForRole(role, net.gobes.billing.util.JsonRows.clean(ev, "body"))
        if (historyOnly || oldEvent) {
            val recorded = NotificationPolicy.recordHistory(
                context, role, title, body, historyKey, accountScope)
            if (recorded < 0) return false
            return NotificationPolicy.claimAllPersistentDedupe(
                context, popupClaimKeys, accountScope)
        }
        if (!NotificationPolicy.hasNotificationPermission(context)) {
            // Audit 16 #8: history/badge berpenanda + dedupe,
            // cursor maju history-only, tidak macet izin ditolak.
            val recorded = NotificationPolicy.recordHistory(
                context, role, title,
                body + " (Popup ditahan: izin notifikasi belum diberikan.)",
                historyKey, accountScope)
            if (recorded < 0) return false
            return NotificationPolicy.claimAllPersistentDedupe(
                context, popupClaimKeys, accountScope)
        }
        val customerId = net.gobes.billing.util.JsonRows.strictIdLong(ev, "customerId") ?: 0L
        NotificationPolicy.ensureChannels(context)

        // Suara SATU jalur: TTS (channel senyap, tanpa bel) atau
        // ringtone. Klaim bersama AdminNotifyPoller dengan kunci
        // kanonis yang sama (audit 20) anti-dobel semua monitoring
        // termasuk user_offline/user_online.
        val speech = NotificationPolicy.sanitizeForRole(role, speechText(type, ev, title))
        val voiceOn = isVoiceEnabled(context, accountScope) && NotificationPolicy.isSoundEnabled(context, accountScope)
        // Kritis segar dari held tetap bersuara (audit 14).
        val wantSound = (!effectiveHeld || critical) && !quiet && (critical || voiceOn)
        val voiceKeys = NotificationPolicy.monitorVoiceKeys(
            monitorDedupeKey, monitorDedupeKey, monitorEventId)
        val voiceClaimed = wantSound && voiceOn && speech.isNotBlank() &&
            NotificationPolicy.claimSoundKeys(context, voiceKeys, accountScope)
        val useTts = voiceClaimed
        // Kalah klaim = senyap; ringtone hanya TTS tak dipakai (#4).
        val useRingtone = wantSound && !useTts && (!voiceOn || speech.isBlank())
        val notifId = NotificationPolicy.notificationId(
            NotificationPolicy.NS_TECH_MONITOR_EVENT, monitorEventId)
        val pending = if (critical) {
            NotificationPolicy.criticalPendingIntent(context, notifId, title, body, type)
        } else {
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra("open_monitoring", true)
                if (customerId > 0) putExtra("open_customer_id", customerId)
                data = NotificationPolicy.notifIntentData(
                    NotificationPolicy.NS_TECH_MONITOR_EVENT,
                    accountScope + ":" + monitorEventId)
            }
            PendingIntent.getActivity(
                context, notifId, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }
        val builder = NotificationCompat.Builder(
            context,
            NotificationPolicy.channelFor(context, type, severity, silentSound = !useRingtone)
        )
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pending)
            .setAutoCancel(true)
            .setCategory(if (critical) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_MESSAGE)
        when {
            critical -> NotificationPolicy.applyCritical(
                context, builder, pending, ringtone = useRingtone)
            useRingtone -> builder.setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_VIBRATE)
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))
            else -> builder.setPriority(
                if (quiet) NotificationCompat.PRIORITY_LOW
                else if (effectiveHeld) NotificationCompat.PRIORITY_DEFAULT
                else NotificationCompat.PRIORITY_HIGH).setSilent(true)
        }
        try {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(notifId, builder.build())
        } catch (_: SecurityException) {
            if (voiceClaimed) NotificationPolicy.releaseClaimKeys(context, voiceKeys, accountScope)
            return false
        }
        // Popup terbukti: history idempoten + dedupe persisten.
        val historyOk = NotificationPolicy.recordHistory(
            context, role, title, body, historyKey, accountScope) >= 0
        val dedupeOk = NotificationPolicy.claimAllPersistentDedupe(
            context, popupClaimKeys, accountScope)
        if (!historyOk || !dedupeOk) return false
        if (useTts) {
            scope.launch(Dispatchers.Main) {
                try {
                    SoundboxSpeakerHelper.speak(
                        context, speech, withChime = false,
                        critical = critical, onComplete = {},
                        onError = { msg ->
                            if (!msg.startsWith("SUPERSEDED")) {
                                NotificationPolicy.playRingtoneFallback(context, critical)
                            }
                            NotificationPolicy.releaseClaimKeys(context, voiceKeys, accountScope)
                        })
                } catch (_: Exception) {
                    NotificationPolicy.playRingtoneFallback(context, critical)
                    NotificationPolicy.releaseClaimKeys(context, voiceKeys, accountScope)
                }
            }
        }
        return true
    }

    private fun speechText(type: String, ev: JSONObject, title: String): String {
        val payload = ev.optJSONObject("payload")
        val name = NotificationPolicy.sanitizeForRole(
            CustomerApplication.sessionManager.getPortalType(),
            net.gobes.billing.util.JsonRows.clean(payload, "name").take(80))
            .takeIf { it.isNotBlank() }
        return when (type) {
            "user_offline" -> "Perhatian. Pelanggan ${name ?: "tanpa nama"} terputus lebih dari lima menit."
            "user_online" -> "Pelanggan ${name ?: "tanpa nama"} terhubung kembali."
            "mass_offline" -> net.gobes.billing.util.JsonRows.strictCount(payload, "count")
                ?.let { "Gangguan massal. ${minOf(it, 100000)} pelanggan terputus bersamaan." }
                ?: "Gangguan massal. Banyak pelanggan terputus bersamaan."
            "mass_online" -> net.gobes.billing.util.JsonRows.strictCount(payload, "count")
                ?.let { "${minOf(it, 100000)} pelanggan pulih terhubung kembali." }
                ?: "Banyak pelanggan pulih terhubung kembali."
            "router_down" -> "MikroTik ${name ?: ""} mati atau tidak terjangkau."
            "router_up" -> "MikroTik ${name ?: ""} pulih kembali."
            "pon_full" -> title.replace(Regex("[^\\p{L}\\p{N} ]"), "").trim()
            "emergency_mass" -> "Darurat gangguan massal dilaporkan. Mohon segera ditindaklanjuti."
            else -> ""
        }
    }

}

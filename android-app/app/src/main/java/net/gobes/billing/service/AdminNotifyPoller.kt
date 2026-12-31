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
import java.util.concurrent.TimeUnit

/**
 * Notifikasi staf dari server (matriks sama di server + APK):
 * Admin semua, Teknisi tugas/tiket/absen/darurat/gangguan +
 * briefing/report miliknya tanpa nominal, Kasir
 * pembayaran/tagihan/setoran/top-up, Seller
 * voucher/saldo/top-up/PPPoE/stok/briefing miliknya, Kolektor setoran/
 * pembayaran miliknya.
 *
 * Berjalan di NotificationForegroundService (hidup saat aplikasi
 * ditutup/HP restart), bukan terikat MainActivity.
 * - Tepat sekali: last-id persisten per server+akun+role mengikuti
 *   cursor server (popup tertunda jam tenang tidak terlewati cursor),
 *   dedupeKey persisten per akun, riwayat lama saat pertama diam.
 * - Suara SATU jalur: TTS (channel senyap, tanpa bel) ATAU ringtone,
 *   tidak pernah keduanya; saklar suara per akun (kasir/seller/
 *   kolektor bisa matikan). Admin info badge/riwayat saja,
 *   kecuali briefing/report segar jam kerja heads-up+bunyi
 *   (Audit33); suara pembayaran/tiket/brute-force admin lewat
 *   soundbox agar tidak dobel.
 * - Kritis Admin/Teknisi: layar peringatan layar penuh (bukan
 *   dashboard), tembus jam tenang 21.00-06.00 WIB.
 * - Non-kritis jam tenang ditunda antrean persisten; pagi tampil
 *   semua sebagai popup senyap + SATU ringkasan suara wajar.
 * - Monitoring massal/router/pon dibunyikan TechMonitorPoller;
 *   darurat massal teknisi tetap di sini juga (belum absen pun
 *   tidak hilang) dengan klaim suara bersama anti-dobel.
 */
object AdminNotifyPoller {
    private const val TAG = "AdminNotifyPoller"
    const val CHANNEL_ID = NotificationPolicy.CHANNEL_ALERT
    private var job: Job? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    // Audit 19 #5: event racun (selalu gagal tampil/antre) tidak
    // boleh menahan cursor selamanya. Sesudah ambang percobaan
    // antar-poll, event dicoba history-only lalu dilewati agar
    // event sesudahnya tetap sampai.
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

    @Synchronized
    fun start(context: Context) {
        if (job?.isActive == true) return
        val appContext = context.applicationContext
        job = scope.launch {
            while (isActive) {
                // Logout/peran berubah: layanan latar berhenti sendiri.
                if (!NotificationForegroundService.shouldRun(appContext)) {
                    NotificationForegroundService.stop(appContext)
                    break
                }
                if (NotificationPolicy.hasNetwork(appContext)) {
                    try {
                        // Lock antar poller: FGS vs JobScheduler
                        // cadangan tidak memproses dedupe/cursor
                        // bersamaan (popup dobel/cursor mundur).
                        NotificationPolicy.tryPollLock {
                            pollOnce(appContext); pollAgentOnce(appContext)
                        }
                    } catch (e: Exception) {
                        Log.w(TAG, "Poll notifikasi admin gagal: ${e.message}")
                    }
                    delay(30_000)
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

    /** Satu siklus untuk WorkManager cadangan (blocking, thread worker). */
    fun pollOnceNow(context: Context) {
        // Tanpa touch heartbeat di depan (audit 17 #3): heartbeat
        // hanya sesudah poll terbukti sukses di akhir pollOnce.
        NotificationPolicy.tryPollLock {
            pollOnce(context.applicationContext)
            pollAgentOnce(context.applicationContext)
        }
    }

    private fun heldPrefs(
        context: Context, role: String,
        scope: String = CustomerApplication.sessionManager.accountScopeKey()
    ) = context.getSharedPreferences(
        "admin_notify_held_" + role + "_" + scope, Context.MODE_PRIVATE)

    /** Audit 16 #15: event held >20.000 karakter diringkas
     * history-only, bukan memacetkan cursor selamanya. Subset
     * penting dipertahankan (id/tipe/pemilik/deep-link/dedupe),
     * teks dipotong berpenanda. */
    private fun compactHeldEvent(ev: JSONObject): JSONObject {
        fun cut(v: String, max: Int): String =
            if (v.length <= max) v else v.take(max) + "…(diringkas)"
        val payload = ev.optJSONObject("payload")
        val keepPayload = JSONObject()
        for (k in listOf("ticketId", "ticket_id", "technicianId",
            "technician_id", "ticketPool", "employeeId", "employeeType",
            "agentId", "sellerId", "agent_id", "seller_id",
            "collectorId", "invoiceId", "slotHour", "date",
            "slotName", "tvActive", "tv_active", // Audit46 #7
            "customerId", "groupId", "count", "total", "deepLink",
            "monitorEventId", "monitorDedupeKey", "monitorType",
            "stockTransferId", "stock_transfer_id",
            "fromTechnicianId", "from_technician_id",
            "toTechnicianId", "to_technician_id", "ticketPool",
            "txId", "transactionId")) {
            if (payload != null && payload.has(k) && !payload.isNull(k))
                keepPayload.put(k, payload.opt(k))
        }
        val popup = ev.optJSONObject("popup")
        val keepPopup = JSONObject()
        for (k in listOf("dedupeKey", "collapseKey", "critical",
            "show", "sound", "holdUntil", "quietExempt")) {
            if (popup != null && popup.has(k) && !popup.isNull(k))
                keepPopup.put(k, popup.opt(k))
        }
        return JSONObject()
            .put("id", ev.opt("id"))
            .put("type", net.gobes.billing.util.JsonRows.clean(ev, "type"))
            .put("severity", net.gobes.billing.util.JsonRows.clean(ev, "severity"))
            .put("title", cut(net.gobes.billing.util.JsonRows.clean(ev, "title"), 300))
            .put("body", cut(net.gobes.billing.util.JsonRows.clean(ev, "body"), 1000) +
                " (Isi notifikasi diringkas karena terlalu panjang; buka aplikasi untuk rincian server.)")
            .put("speech", cut(net.gobes.billing.util.JsonRows.clean(ev, "speech"), 500))
            .put("createdTs", ev.opt("createdTs"))
            .put("originalCreatedTs", ev.opt("originalCreatedTs"))
            .put("payload", keepPayload).put("popup", keepPopup)
            .put("historyOnly", true).put("compacted", true)
    }

    /** Tunda popup sampai [until]. true hanya bila held TERBUKTI tersimpan. */
    private fun queueHeld(context: Context, role: String, evIn: JSONObject, until: Long, scope: String): Boolean {
        val ev = if (evIn.toString().length > 20000) compactHeldEvent(evIn)
            else evIn
        if (ev.toString().length > 20000) return false
        val prefs = heldPrefs(context, role, scope)
        val rawHeld = prefs.getString("events", "[]") ?: "[]"
        val arr = try {
            org.json.JSONArray(rawHeld)
        } catch (_: Exception) {
            if (rawHeld.isNotBlank() && rawHeld != "[]") {
                val first = NotificationPolicy.backupCorruptQueue(prefs, "events", rawHeld)
                if (first) NotificationPolicy.recordHistory(context, role,
                    "Antrean notifikasi tertunda rusak",
                    "Salinan cadangan antrean tertunda disimpan; notifikasi baru tetap diproses.",
                    "held-corrupt:" + rawHeld.hashCode(), scope)
            }
            org.json.JSONArray()
        }
        val id = net.gobes.billing.util.JsonRows.strictIdLong(ev, "id") ?: return false
        // Item semantik rusak (bukan objek/ev/until sah) dibackup dan
        // dibuang dari antrean aktif, bukan dipertahankan selamanya.
        val clean = org.json.JSONArray()
        var corrupt = 0
        var alreadyQueued = false
        var unchanged = false
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i)
            val itemEv = item?.optJSONObject("ev")
            val itemUntil = net.gobes.billing.util.JsonRows.strictLong(item, "until")
            val itemId = net.gobes.billing.util.JsonRows.strictIdLong(itemEv, "id")
            if (item == null || itemEv == null || itemUntil == null || itemId == null) {
                corrupt++
            } else if (itemId == id) {
                // Sudah terantre: perbarui until (yang lebih akhir
                // menang) SATU kali, jangan tambah duplikat di bawah.
                if (!alreadyQueued) {
                    // Audit 17 #5: isi+until sama persis = lewati
                    // rewrite prefs (dulu seluruh antrean held
                    // ditulis ulang tiap poll semalaman).
                    unchanged = itemUntil >= until &&
                        itemEv.toString() == ev.toString()
                    // Audit36 #10: attempts poison dipertahankan
                    // saat antre ulang, tidak reset ke nol.
                    clean.put(JSONObject()
                        .put("until", maxOf(until, itemUntil)).put("ev", ev)
                        .put("attempts",
                            net.gobes.billing.util.JsonRows
                                .strictCount(item, "attempts") ?: 0L))
                    alreadyQueued = true
                }
            } else clean.put(item)
        }
        if (alreadyQueued && unchanged && corrupt == 0 &&
            clean.length() == arr.length() && clean.length() <= 500) {
            return true // held terbukti, tidak ada yang berubah
        }
        if (corrupt > 0) {
            val first = NotificationPolicy.backupCorruptQueue(prefs, "events_semantic", rawHeld)
            if (first) NotificationPolicy.recordHistory(context, role,
                "Antrean notifikasi tertunda rusak",
                "$corrupt item tertunda tidak terbaca dan dicadangkan; item lain tetap diproses.",
                "held-semantic:" + rawHeld.hashCode(), scope)
        }
        if (!alreadyQueued) {
            clean.put(JSONObject().put("until", until).put("ev", ev))
        }
        val dropped = maxOf(0, clean.length() - 500)
        val trimmed = org.json.JSONArray()
        for (i in dropped until clean.length()) trimmed.put(clean.get(i))
        return prefs.edit().putString("events", trimmed.toString())
            .putInt("held_trimmed_count",
                prefs.getInt("held_trimmed_count", 0) + dropped).commit()
    }

    /** Tampilkan popup tertunda yang sudah waktunya (pagi hari). */
    private fun processHeld(context: Context, role: String, accountScope: String) {
        // Audit 16: held lama report_done/ticket_completed tetap
        // diproses di jam tenang; held lain menunggu pagi.
        val quietNow = NotificationPolicy.inQuietHours()
        if (CustomerApplication.sessionManager.accountScopeKey() != accountScope) return
        val prefs = heldPrefs(context, role, accountScope)
        val raw = prefs.getString("events", null) ?: return
        val arr = try { org.json.JSONArray(raw) } catch (_: Exception) {
            val first = NotificationPolicy.backupCorruptQueue(prefs, "events", raw)
            if (first) NotificationPolicy.recordHistory(context, role,
                "Antrean notifikasi tertunda rusak",
                "Salinan cadangan antrean tertunda disimpan; periksa riwayat server.",
                "held-corrupt:" + raw.hashCode(), accountScope)
            // Raw rusak sudah dicadangkan: kosongkan antrean aktif
            // agar tidak macet selamanya, penanda backup tetap ada.
            prefs.edit().putString("events", "[]").commit()
            return
        }
        if (arr.length() == 0) return
        val now = System.currentTimeMillis()
        val remaining = org.json.JSONArray()
        val due = mutableListOf<JSONObject>()
        var corrupt = 0
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i)
            val ev = item?.optJSONObject("ev")
            val until = net.gobes.billing.util.JsonRows.strictLong(item, "until")
            val evId = net.gobes.billing.util.JsonRows.strictIdLong(ev, "id")
            if (item == null || ev == null || until == null || evId == null) {
                corrupt++; continue
            }
            val exemptHeld = NotificationPolicy.isQuietExempt(
                net.gobes.billing.util.JsonRows.clean(ev, "type"))
            if (until <= now || exemptHeld) {
                if (!quietNow || exemptHeld) due.add(item)
                else remaining.put(item)
            } else remaining.put(item)
        }
        if (corrupt > 0) {
            // Rusak semantik: backup + history, BUKAN dihitung shown.
            val first = NotificationPolicy.backupCorruptQueue(prefs, "events_semantic", raw)
            if (first) NotificationPolicy.recordHistory(context, role,
                "Antrean notifikasi tertunda rusak",
                "$corrupt item tertunda tidak terbaca dan dicadangkan; periksa riwayat server.",
                "held-semantic:" + raw.hashCode(), accountScope)
        }
        if (due.isEmpty()) {
            if (corrupt > 0) prefs.edit().putString("events", remaining.toString()).commit()
            return
        }
        var shown = 0
        val failedDue = mutableListOf<JSONObject>()
        for (dueItem in due) {
            val ev = dueItem.optJSONObject("ev") ?: continue
            val heldAttempts = (net.gobes.billing.util.JsonRows
                .strictCount(dueItem, "attempts") ?: 0L).toInt()
            if (CustomerApplication.sessionManager.accountScopeKey() != accountScope) return
            val criticalFresh = NotificationPolicy.isCritical(
                net.gobes.billing.util.JsonRows.clean(ev, "type"), net.gobes.billing.util.JsonRows.clean(ev, "severity")) &&
                !isStaleCritical(ev)
            val exemptHeld = NotificationPolicy.isQuietExempt(
                net.gobes.billing.util.JsonRows.clean(ev, "type"))
            val compactHistory = net.gobes.billing.util.JsonRows
                .strictBoolean(ev, "historyOnly") == true
            val alreadyMonitor = NotificationPolicy.monitorAlreadyClaimed(
                context, role,
                net.gobes.billing.util.JsonRows.clean(ev.optJSONObject("popup"), "dedupeKey"),
                net.gobes.billing.util.JsonRows.clean(ev.optJSONObject("payload"), "monitorDedupeKey"),
                net.gobes.billing.util.JsonRows.strictIdLong(ev.optJSONObject("payload"), "monitorEventId") ?: 0L,
                accountScope)
            // Audit36 #10: satu event held racun (selalu gagal/
            // melempar) tidak boleh macet selamanya di depan
            // antrean dan dicoba tiap poll tanpa batas. Batas
            // sama poller utama (POISON_MAX_ATTEMPTS); sesudah
            // itu dicatat riwayat lalu dibuang dari antrean
            // aktif, event lain tetap jalan.
            val ok = try {
                if ((criticalFresh || exemptHeld) && !compactHistory)
                    notifyEvent(context, ev, fromHeld = true, accountScope = accountScope)
                else notifyEvent(context, ev, fromHeld = true, historyOnly = true, accountScope = accountScope)
            } catch (e: Exception) {
                Log.w(TAG, "Held event gagal tampil: ${e.message}")
                false
            }
            // Sudah ditampilkan poller lain: bukan shown baru,
            // ringkasan pagi tidak dobel menghitungnya.
            if (ok && !alreadyMonitor) shown++
            else if (!ok) {
                val nextAttempts = heldAttempts + 1
                if (nextAttempts >= POISON_MAX_ATTEMPTS) {
                    NotificationPolicy.recordHistory(context, role,
                        net.gobes.billing.util.JsonRows.clean(ev, "title")
                            .ifBlank { "Notifikasi tertunda" },
                        net.gobes.billing.util.JsonRows.clean(ev, "body") +
                            " (Gagal tampil $nextAttempts kali; disimpan di riwayat agar antrean tidak macet. Periksa riwayat server.)",
                        "held-poison:" +
                            (net.gobes.billing.util.JsonRows
                                .strictIdLong(ev, "id") ?: 0L),
                        accountScope)
                    Log.w(TAG, "Held event dibuang sesudah " +
                        "$nextAttempts kali gagal tampil")
                } else {
                    failedDue.add(JSONObject().put("until", now)
                        .put("ev", ev).put("attempts", nextAttempts))
                }
            }
        }
        // Gagal tampil kembali di DEPAN remaining (urutan asli).
        val orderedRemaining = org.json.JSONArray()
        for (item in failedDue) orderedRemaining.put(item)
        for (i in 0 until remaining.length()) orderedRemaining.put(remaining.get(i))
        val trimmedCount = prefs.getInt("held_trimmed_count", 0)
        // Trimmed dicatat history, BUKAN dihitung shown (audit 14).
        var trimmedRecorded = trimmedCount == 0
        if (trimmedCount > 0) {
            trimmedRecorded = NotificationPolicy.recordHistory(context, role,
                "Notifikasi tertunda diringkas",
                "$trimmedCount notifikasi tertunda jam tenang yang lebih lama " +
                    "diringkas agar antrean tidak menumpuk. Periksa riwayat server.",
                "held-trimmed:" + NotificationPolicy.morningSummaryClaimKey(role), accountScope) >= 0
        }
        val editor = prefs.edit().putString("events", orderedRemaining.toString())
        if (trimmedRecorded) editor.remove("held_trimmed_count")
        if (!editor.commit()) {
            Log.w(TAG, "Simpan sisa held gagal; dedupe menahan tampil dobel")
            return // ringkasan pagi tidak diklaim sebelum held terbukti
        }
        showMorningSummary(context, role, shown, accountScope)
    }

    private fun eventCreatedTs(ev: JSONObject): Long {
        val popup = ev.optJSONObject("popup")
        return net.gobes.billing.util.JsonRows.strictLong(ev, "originalCreatedTs")
            ?: net.gobes.billing.util.JsonRows.strictLong(popup, "originalCreatedTs")
            ?: net.gobes.billing.util.JsonRows.strictLong(ev, "createdTs") ?: 0L
    }
    /** Kritis basi >2 jam tanpa bukti aktif terverifikasi (audit 13 #9). */
    private fun isStaleCritical(ev: JSONObject): Boolean {
        if (!NotificationPolicy.isCritical(net.gobes.billing.util.JsonRows.clean(ev, "type"), net.gobes.billing.util.JsonRows.clean(ev, "severity")))
            return false
        val payload = ev.optJSONObject("payload")
        val activeVerified =
            net.gobes.billing.util.JsonRows.strictBoolean(payload, "activeVerified") == true ||
            net.gobes.billing.util.JsonRows.strictBoolean(payload, "verifiedActive") == true ||
            net.gobes.billing.util.JsonRows.strictBoolean(ev, "activeVerified") == true
        if (activeVerified) return false
        val created = eventCreatedTs(ev)
        // Timestamp hilang/masa depan jauh bukan segar (audit 14).
        if (created <= 0 || created > System.currentTimeMillis() + 5 * 60 * 1000L) return true
        return System.currentTimeMillis() - created > 2 * 60 * 60 * 1000L
    }
    /** Event tertunda / umur lama (termasuk kritis basi): riwayat senyap. */
    private fun isDeferredEvent(ev: JSONObject): Boolean {
        val popup = ev.optJSONObject("popup")
        val quietExempt = NotificationPolicy.isQuietExempt(
            net.gobes.billing.util.JsonRows.clean(ev, "type"))
        if (!quietExempt &&
            (net.gobes.billing.util.JsonRows.strictBoolean(ev, "deferredQuiet") == true ||
            net.gobes.billing.util.JsonRows.strictBoolean(popup, "deferredQuiet") == true))
            return true
        if (isStaleCritical(ev)) return true
        if (NotificationPolicy.isCritical(net.gobes.billing.util.JsonRows.clean(ev, "type"), net.gobes.billing.util.JsonRows.clean(ev, "severity")))
            return false
        val created = eventCreatedTs(ev)
        return created > 0 && System.currentTimeMillis() - created > 2 * 60 * 60 * 1000L
    }

    /**
     * SATU ringkasan pagi per akun+peran+pagi WIB. Klaim tray dan
     * suara PISAH (audit 14): tray diklaim+dibuktikan dulu, klaim
     * suara final sesudah tray terbukti; tray gagal = kedua klaim
     * dilepas agar pagi berikutnya/siklus berikut bisa mengulang.
     */
    private fun showMorningSummary(context: Context, role: String, shown: Int, accountScope: String) {
        if (shown <= 0 || NotificationPolicy.inQuietHours()) return
        if (CustomerApplication.sessionManager.accountScopeKey() != accountScope) return
        // Audit 17 #6: kunci klaim dibedakan sumbernya; dulu
        // AdminNotify dan TechMonitor memakai kunci sama sehingga
        // ringkasan pagi salah satu tertelan klaim yang lain.
        val baseKey = NotificationPolicy.morningSummaryClaimKey(role) +
            ":admin-notify"
        val trayKey = baseKey + ":tray"
        val voiceKey = baseKey + ":voice"
        val title = "Ringkasan notifikasi tertunda"
        val body = if (shown == 1)
            "Ada 1 notifikasi tertunda. Buka riwayat notifikasi untuk melihatnya."
        else "Ada $shown notifikasi tertunda. Buka riwayat notifikasi untuk melihatnya."
        val wantTray = role != SessionManager.PORTAL_ADMIN &&
            NotificationPolicy.hasNotificationPermission(context)
        var trayProven = !wantTray
        if (wantTray) {
            if (!NotificationPolicy.claimSound(context, trayKey, 12 * 60 * 60 * 1000L, accountScope)) return
            val unread = NotificationPolicy.unreadCount(context, role, accountScope) + 1
            trayProven = try {
                NotificationPolicy.ensureChannels(context)
                val summaryId = NotificationPolicy.notificationIdForKey(
                    NotificationPolicy.NS_ADMIN_SUMMARY, accountScope)
                val intent = Intent(context, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP
                    data = NotificationPolicy.notifIntentData(
                        NotificationPolicy.NS_ADMIN_SUMMARY, accountScope)
                }
                val pending = PendingIntent.getActivity(context,
                    summaryId, intent,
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
        // History idempoten sesudah tray terbukti.
        NotificationPolicy.recordHistory(context, role, title, body, baseKey, accountScope)
        if (role == SessionManager.PORTAL_ADMIN ||
            !NotificationPolicy.isSoundEnabled(context, accountScope)) return
        // Outbox claimed->queued->spoken sesudah tray terbukti.
        if (!NotificationPolicy.claimOutbox(context, voiceKey, accountScope)) return
        if (!NotificationPolicy.markOutboxQueued(context, voiceKey, accountScope)) {
            NotificationPolicy.releaseOutbox(context, voiceKey, accountScope); return
        }
        val text = if (shown == 1)
            "Ada satu notifikasi tertunda yang sekarang ditampilkan."
        else "Ada $shown notifikasi tertunda yang sekarang ditampilkan."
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
        // Snapshot akun PENUH (audit 14): scope+role+base+token
        // ditangkap sekali; scope berubah di tengah = siklus batal,
        // cursor/popup tidak ditulis ke akun baru.
        val accountScope = session.accountScopeKey()
        val role = session.getPortalType()
        if (!NotificationForegroundService.isStaffRole(role)) return
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isBlank() || token.isBlank()) return
        fun scopeStillSame() = session.accountScopeKey() == accountScope &&
            session.getPortalType() == role
        val prefs = context.getSharedPreferences(
            "admin_notify_" + role + "_" + accountScope, Context.MODE_PRIVATE
        )
        processHeld(context, role, accountScope)
        if (!scopeStillSame()) return
        var afterId = prefs.getLong("last_id", -1L)
        var deferredTotal = 0
        var pages = 0
        while (pages < 20) {
            if (!scopeStillSame()) return
            pages++
            // Kesehatan notifikasi HP teknisi (v190): server
            // mengabari admin bila izin/channel/baterai bermasalah.
            val healthQuery = if (role == SessionManager.PORTAL_TECH) {
                val h = NotificationPolicy.notifHealth(context)
                "&notifPerm=${if (h.permissionOk) 1 else 0}" +
                    "&notifChannel=${if (h.channelOk) 1 else 0}" +
                    "&batteryExempt=${if (h.batteryExempt) 1 else 0}"
            } else ""
            val url = "$base/api/customer/app/admin/notifications?afterId=${if (afterId < 0) 0 else afterId}&limit=50$healthQuery"
            val req = Request.Builder().url(url)
                .addHeader("Authorization", "Bearer $token")
                .addHeader("Accept", "application/json")
                .build()
            var fetched = 0
            var done = true
            client.newCall(req).execute().use { resp ->
                if (!scopeStillSame()) return
                if (!resp.isSuccessful) {
                    Log.w(TAG, "Poll notifikasi admin HTTP ${resp.code}")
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
                    .strictCount(json, "latestNotificationId")
                // Baseline pertama ATAU cursor > latest (DB server
                // direstore/direset): baseline ulang TERKONTROL —
                // pindai riwayat, tampilkan kritis segar, cursor
                // hanya maju sesudah semua kritis segar terbukti.
                if (afterId < 0 || (latest != null && afterId > latest)) {
                    if (latest == null) return
                    var allProven = true
                    try {
                        // Audit 19 #6: paginasi history mundur
                        // (beforeId) sampai umur segar habis, BUKAN
                        // berhenti di 200 terbaru — banjir event
                        // non-kritis tidak boleh menimbun kritis
                        // segar di bawahnya lalu cursor melompat.
                        // Berhenti bila halaman kosong/tidak penuh,
                        // atau SEMUA baris halaman lebih tua dari
                        // jendela segar kritis (2 jam). Batas halaman
                        // tercapai selagi masih segar = belum
                        // terbukti, cursor tidak maju.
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
                                .url("$base/api/customer/app/admin/notifications/history?limit=50&beforeId=$beforeId")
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
                                    val created = eventCreatedTs(ev)
                                    if (created > maxCreated) maxCreated = created
                                    // Event lebih baru dari snapshot latest tiba
                                    // lewat poll normal sesudah baseline.
                                    if (evId > latest) continue
                                    if (NotificationPolicy.isCritical(
                                            net.gobes.billing.util.JsonRows.clean(ev, "type"),
                                            net.gobes.billing.util.JsonRows.clean(ev, "severity")) &&
                                        !isStaleCritical(ev) && created > 0)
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
                        Log.w(TAG, "Baseline kritis gagal: ${e.message}")
                    }
                    if (!allProven || !scopeStillSame()) return
                    if (!prefs.edit().putLong("last_id", latest).commit()) return
                    afterId = latest
                    return
                }
                val events = json.optJSONArray("data") ?: return
                fetched = events.length()
                var maxSeenId = afterId
                var firstFailedId: Long? = null
                var poisonSkipped = false
                for (i in 0 until events.length()) {
                    if (!scopeStillSame()) return
                    val ev = events.optJSONObject(i)
                    val evId = net.gobes.billing.util.JsonRows.strictIdLong(ev, "id")
                    if (ev == null || evId == null) {
                        // Baris rusak racun (audit 19 #5): ambang
                        // percobaan lalu lewati, cursor ikut cursor
                        // server melewatinya.
                        if (firstFailedId == null) {
                            if (poisonShouldSkip(prefs, maxSeenId + 1)) {
                                poisonSkipped = true
                            } else firstFailedId = maxSeenId + 1
                        }
                        continue
                    }
                    if (evId > maxSeenId) maxSeenId = evId
                    if (evId > afterId) {
                        val deferred = isDeferredEvent(ev)
                        // Audit 18 #1: held jam tenang yang waktunya
                        // belum tiba diantre persisten (queueHeld di
                        // notifyEvent) dan cursor baru maju sesudah
                        // antre terbukti; held yang sudah pagi =
                        // history senyap + ringkasan. Dulu server
                        // menahan cursor di held pertama sehingga
                        // kritis ke-51+ tidak pernah sampai.
                        val popupObj = ev.optJSONObject("popup")
                        val holdUntilEv = net.gobes.billing.util.JsonRows
                            .strictLong(popupObj, "holdUntil")
                            ?: net.gobes.billing.util.JsonRows
                                .strictLong(ev, "heldUntil") ?: 0L
                        val heldFuture = holdUntilEv > System.currentTimeMillis()
                        val ok = if (deferred && !heldFuture)
                            notifyEvent(context, ev, historyOnly = true, accountScope = accountScope)
                        else notifyEvent(context, ev, accountScope = accountScope)
                        if (ok && deferred) deferredTotal++
                        if (ok) poisonClear(prefs, evId)
                        // Cursor hanya maju melewati popup/held yang
                        // TERBUKTI; kegagalan pertama menahan cursor
                        // di depannya (event sesudahnya dedupe).
                        // Audit 19 #5: sesudah ambang percobaan,
                        // event racun dicoba history-only lalu
                        // dilewati agar cursor tidak macet selamanya.
                        if (!ok && firstFailedId == null) {
                            if (poisonShouldSkip(prefs, evId)) {
                                try {
                                    notifyEvent(context, ev, historyOnly = true, accountScope = accountScope)
                                } catch (_: Exception) {}
                                poisonSkipped = true
                            } else firstFailedId = evId
                        }
                    }
                }
                // Audit 18 #1: cursor kirim server terpisah dari
                // scanCursor; yang dipakai APK cursor kirim.
                val rawCursor = if (json.has("cursor") && !json.isNull("cursor"))
                    net.gobes.billing.util.JsonRows.strictCount(json, "cursor")
                    else maxSeenId
                var cursor = when {
                    rawCursor == null -> afterId
                    rawCursor < afterId -> afterId
                    latest != null && rawCursor > latest ->
                        if (poisonSkipped) latest else maxSeenId
                    // Baris racun dilewati: cursor server boleh
                    // melewati id yang tidak terbaca (audit 19 #5).
                    rawCursor > maxSeenId && events.length() > 0 && !poisonSkipped -> maxSeenId
                    else -> rawCursor
                }
                if (firstFailedId != null) {
                    cursor = minOf(cursor, firstFailedId - 1)
                }
                val prevAfterId = afterId
                if (cursor > afterId) {
                    if (!scopeStillSame()) return
                    if (!prefs.edit().putLong("last_id", cursor).commit()) return
                    afterId = cursor
                }
                done = fetched < 50 || (latest != null && afterId >= latest) ||
                    cursor <= prevAfterId || firstFailedId != null
            }
            if (done) break
        }
        if (scopeStillSame()) showMorningSummary(context, role, deferredTotal, accountScope)
        // Poll sukses terbukti (respons server diproses sampai
        // akhir): heartbeat per poller (audit 17 #3).
        NotificationForegroundService.markPollerSuccess(
            NotificationForegroundService.POLLER_ADMIN_NOTIFY, accountScope)
        NotificationForegroundService.touchHeartbeat()
    }

    /**
     * Seller: popup hanya perubahan saldo miliknya (top-up/penjualan
     * voucher mengurangi saldo, top-up menambah). Data seller lain dan
     * gangguan jaringan tidak pernah masuk. Baseline pertama diam.
     * Suara satu jalur ringtone, saklar suara seller dihormati,
     * jam tenang ditunda sampai pagi.
     */
    private fun pollAgentOnce(context: Context) {
        val session = CustomerApplication.sessionManager
        val accountScope = session.accountScopeKey()
        if (session.getPortalType() != SessionManager.PORTAL_AGENT) return
        fun scopeStillSame() = session.accountScopeKey() == accountScope &&
            session.getPortalType() == SessionManager.PORTAL_AGENT
        // Popup saldo tertunda jam tenang tampil pagi ini.
        run {
            val hp = context.getSharedPreferences(
                "agent_notify_" + accountScope, Context.MODE_PRIVATE)
            val heldUntil = hp.getLong("held_until", 0L)
            val heldTitle = hp.getString("held_title", null)
            val heldBody = hp.getString("held_body", null)
            if (heldTitle != null && heldBody != null && heldUntil in 1..System.currentTimeMillis() &&
                !NotificationPolicy.inQuietHours()) {
                // Tampil dulu, baru hapus held: mati di tengah tidak
                // menghilangkan ringkasan (popup id sama menimpa).
                if (showAgentBalancePopup(context, heldTitle, heldBody, accountScope)) {
                    if (!hp.edit().remove("held_title").remove("held_body").remove("held_until")
                        .remove("held_diff_total").remove("held_count")
                        .remove("held_balance_last")
                        .remove("held_in_total").remove("held_out_total")
                        .remove("held_diffs").commit()) {
                        Log.w(TAG, "Hapus held saldo gagal; popup id sama menimpa")
                    }
                }
            }
        }
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isBlank() || token.isBlank()) return
        val cursorPrefs = context.getSharedPreferences(
            "agent_notify_" + accountScope, Context.MODE_PRIVATE)
        val sinceTx = try { cursorPrefs.getLong("balance_cursor_tx", 0L) } catch (_: Exception) { 0L }
        val req = Request.Builder().url(
            "$base/api/customer/app/agent-summary" +
                if (sinceTx > 0) "?sinceTransactionId=$sinceTx" else "")
            .addHeader("Authorization", "Bearer $token").build()
        client.newCall(req).execute().use { resp ->
            if (!scopeStillSame()) return
            if (!resp.isSuccessful) return
            val rawAgent = net.gobes.billing.util.JsonRows
                .readBounded(resp.body?.byteStream(), 262_144) ?: return
            val root = JSONObject(rawAgent)
            if (!net.gobes.billing.util.JsonRows.successTrue(root)) return
            val data = root.optJSONObject("data") ?: return
            // Saldo rupiah bulat disimpan Long: Float kehilangan
            // presisi di atas ~Rp16,7 juta (selisih kecil hilang /
            // perubahan palsu). Nilai lama Float dimigrasikan sekali.
            val balance = net.gobes.billing.util.JsonRows.strictLong(data, "balance")
                ?: return
            val prefs = context.getSharedPreferences(
                "agent_notify_" + accountScope, Context.MODE_PRIVATE)
            val hasPrev = prefs.contains("balance_long") || prefs.contains("balance")
            val prev = try {
                if (prefs.contains("balance_long")) prefs.getLong("balance_long", 0L)
                else prefs.getFloat("balance", 0f).toLong()
            } catch (_: Exception) { balance } // tipe prefs rusak: baseline ulang diam
            // Cursor saldo TIDAK maju sebelum popup/held benar-benar
            // tersimpan (audit putaran 12): proses mati di tengah
            // tidak menghilangkan perubahan saldo.
            val latestTxId = net.gobes.billing.util.JsonRows
                .strictIdLong(data, "latestTransactionId")
            fun commitBalance(): Boolean {
                val ed = prefs.edit().putLong("balance_long", balance).remove("balance")
                    .remove("pending_balance_popup")
                    .remove("pending_balance_title").remove("pending_balance_body")
                    .remove("pending_balance_diff")
                if (latestTxId != null) ed.putLong("balance_cursor_tx", latestTxId)
                return ed.commit()
            }
            if (!hasPrev || prev == balance) { commitBalance(); return }
            val diff = try { Math.subtractExact(balance, prev) } catch (_: Exception) { return }
            // Dedupe ID TRANSAKSI, bukan nominal (audit 14): transaksi
            // sah bernominal sama tidak boleh tertelan. Event server
            // menulis penanda txId SEBELUM popup; agent-summary boleh
            // membawa lastTransactionId (kontrak server) untuk dicocokkan.
            val summaryTxId = listOf("lastTransactionId", "latestTransactionId", "lastTxId")
                .firstNotNullOfOrNull { k ->
                    net.gobes.billing.util.JsonRows.strictIdLong(data, k)
                }
            val shownTxIds = (prefs.getString("shown_event_tx_ids", "") ?: "")
                .split(",").mapNotNull { it.toLongOrNull() }.toSet()
            val pendingTxIds = (prefs.getString("pending_event_tx_ids", "") ?: "")
                .split(",").mapNotNull { it.toLongOrNull() }.toSet()
            val sinceIds = data.optJSONArray("transactionIdsSinceCursor")?.let { arr ->
                // ID ketat: hanya Number bulat positif, string/pecahan
                // tidak dikoersi jadi ID transaksi karangan.
                (0 until arr.length()).mapNotNull { i ->
                    val v = arr.opt(i) as? Number ?: return@mapNotNull null
                    val l = v.toLong()
                    l.takeIf { it > 0 && v.toDouble() == l.toDouble() }
                }.toSet()
            } ?: emptySet()
            // Pending seller DIPAKAI (audit 15): popup event yang
            // pending/shown menutup popup saldo untuk tx yang sama.
            if (summaryTxId != null &&
                (summaryTxId in shownTxIds || summaryTxId in pendingTxIds)) {
                commitBalance(); return
            }
            if (sinceIds.isNotEmpty() &&
                sinceIds.all { it in shownTxIds || it in pendingTxIds }) {
                commitBalance(); return
            }
            // Penanda popup saldo ditulis SEBELUM popup: crash sesudah
            // popup tampil tidak mengulang popup saldo yang sama.
            // Audit 18 #15: pending popup saldo dari sebelum jam
            // tenang tidak boleh menelan akumulasi semalaman.
            // Dulu marker pending == saldo akhir (netto semalaman
            // kembali sama) membuat poll semalaman return terus
            // dan pagi commitBalance menelan semua transaksi
            // malam. Sekarang pending diubah jadi held: selisih
            // pending + selisih sesudah marker (saldo kini -
            // saldo marker) diakumulasi, walau netto akhirnya sama.
            val pendingMarker = try {
                prefs.getLong("pending_balance_popup", Long.MIN_VALUE)
            } catch (_: Exception) { Long.MIN_VALUE }
            if (pendingMarker != Long.MIN_VALUE) {
                val pTitle = prefs.getString("pending_balance_title", null)
                val pBody = prefs.getString("pending_balance_body", null)
                // Pending lama tanpa diff tersimpan: turunkan dari
                // saldo sebelum pending (balance_long belum maju).
                val pendingDiff = (try {
                    prefs.getLong("pending_balance_diff", 0L)
                } catch (_: Exception) { 0L }).takeIf { it != 0L }
                    ?: try { Math.subtractExact(pendingMarker, prev) }
                    catch (_: Exception) { 0L }
                if (pTitle == null) { commitBalance(); return }
                if (NotificationPolicy.inQuietHours()) {
                    // Ubah pending + perubahan sesudah marker jadi
                    // akumulasi held semalaman (satu commit).
                    val afterDiff = try {
                        Math.subtractExact(balance, pendingMarker)
                    } catch (_: Exception) { 0L }
                    val fmtHeld = java.text.NumberFormat
                        .getCurrencyInstance(java.util.Locale("id", "ID"))
                        .apply { minimumFractionDigits = 0; maximumFractionDigits = 0 }
                    var totalDiff = prefs.getLong("held_diff_total", 0L)
                    var heldCount = prefs.getInt("held_count", 0)
                    var inTotal = prefs.getLong("held_in_total", 0L)
                    var outTotal = prefs.getLong("held_out_total", 0L)
                    val diffList = (prefs.getString("held_diffs", "") ?: "")
                        .split(",").filter { it.isNotBlank() }.toMutableList()
                    fun accumulate(d: Long) {
                        if (d == 0L) return
                        totalDiff += d; heldCount++
                        inTotal += maxOf(d, 0L); outTotal += maxOf(-d, 0L)
                        diffList.add(d.toString())
                    }
                    accumulate(pendingDiff)
                    accumulate(afterDiff)
                    val heldTitle = when {
                        totalDiff > 0 -> "Saldo Seller Bertambah Semalam"
                        totalDiff < 0 -> "Saldo Seller Berkurang Semalam"
                        else -> "Saldo Seller Berubah Semalam"
                    }
                    val heldBody = "Selama jam tenang ada $heldCount transaksi perubahan saldo: " +
                        "total masuk " + fmtHeld.format(inTotal) +
                        ", total keluar " + fmtHeld.format(outTotal) +
                        ", total bersih transaksi " +
                        (if (totalDiff >= 0) "bertambah " else "berkurang ") +
                        fmtHeld.format(kotlin.math.abs(totalDiff)) +
                        ". Saldo akhir sekarang " + fmtHeld.format(balance) + "."
                    val ed = prefs.edit()
                        .putString("held_title", heldTitle)
                        .putString("held_body", heldBody)
                        .putLong("held_diff_total", totalDiff)
                        .putLong("held_in_total", inTotal)
                        .putLong("held_out_total", outTotal)
                        .putString("held_diffs", diffList.takeLast(20).joinToString(","))
                        .putInt("held_count", heldCount)
                        .putLong("held_balance_last", balance)
                        .putLong("held_until", NotificationPolicy.nextMorningMillis())
                        .putLong("balance_long", balance).remove("balance")
                        .remove("pending_balance_popup")
                        .remove("pending_balance_title")
                        .remove("pending_balance_body")
                        .remove("pending_balance_diff")
                    if (latestTxId != null) ed.putLong("balance_cursor_tx", latestTxId)
                    if (!ed.commit()) {
                        Log.w(TAG, "Ubah pending saldo jadi held gagal; dicoba siklus berikut")
                    }
                    return
                }
                if (pendingMarker == balance) {
                    // Marker + isi tersimpan = popup belum terbukti
                    // tampil: tampilkan ulang (id sama menimpa).
                    if (pBody != null &&
                        showAgentBalancePopup(context, pTitle, pBody, accountScope)) {
                        commitBalance()
                    }
                    return
                }
                // Saldo sudah berubah lagi sesudah marker (bukan
                // jam tenang): tampilkan pending dulu, lalu biar
                // siklus berikut memproses selisih marker->kini
                // sebagai perubahan baru; jangan commitBalance
                // yang menelan selisih itu.
                if (pBody != null &&
                    showAgentBalancePopup(context, pTitle, pBody, accountScope)) {
                    val ed = prefs.edit()
                        .putLong("balance_long", pendingMarker).remove("balance")
                        .remove("pending_balance_popup")
                        .remove("pending_balance_title")
                        .remove("pending_balance_body")
                        .remove("pending_balance_diff")
                    ed.commit()
                }
                return
            }
            val fmt = java.text.NumberFormat.getCurrencyInstance(java.util.Locale("id", "ID"))
                .apply { minimumFractionDigits = 0; maximumFractionDigits = 0 }
            // Penyebab tidak ditebak: perubahan saldo bisa top-up,
            // penjualan voucher, biaya PPPoE, atau koreksi admin.
            val title = if (diff > 0) "Saldo Seller Bertambah" else "Saldo Seller Berkurang"
            val body = "Transaksi perubahan saldo: " +
                (if (diff > 0) "bertambah " else "berkurang ") +
                fmt.format(kotlin.math.abs(diff)) +
                ". Saldo akhir sekarang " + fmt.format(balance) + "."
            // diff/balance Long: format rupiah persis, tanpa Float.
            // Jam tenang: tunda sampai pagi, bukan popup diam malam ini.
            if (NotificationPolicy.inQuietHours()) {
                // TOTAL semalam, bukan perubahan terakhir saja:
                // akumulasi selisih + jumlah kejadian + saldo
                // akhir, ringkasan pagi menyebut total bersihnya.
                val totalDiff = prefs.getLong("held_diff_total", 0L) + diff
                val heldCount = prefs.getInt("held_count", 0) + 1
                val inTotal = prefs.getLong("held_in_total", 0L) + maxOf(diff, 0L)
                val outTotal = prefs.getLong("held_out_total", 0L) + maxOf(-diff, 0L)
                val diffs = ((prefs.getString("held_diffs", "") ?: "")
                    .split(",").filter { it.isNotBlank() } + diff.toString())
                    .takeLast(20).joinToString(",")
                val heldTitle = when {
                    totalDiff > 0 -> "Saldo Seller Bertambah Semalam"
                    totalDiff < 0 -> "Saldo Seller Berkurang Semalam"
                    else -> "Saldo Seller Berubah Semalam"
                }
                val heldBody = "Selama jam tenang ada $heldCount transaksi perubahan saldo: " +
                    "total masuk " + fmt.format(inTotal) +
                    ", total keluar " + fmt.format(outTotal) +
                    ", total bersih transaksi " +
                    (if (totalDiff >= 0) "bertambah " else "berkurang ") +
                    fmt.format(kotlin.math.abs(totalDiff)) +
                    ". Saldo akhir sekarang " + fmt.format(balance) + "."
                val heldOk = prefs.edit().putString("held_title", heldTitle)
                    .putString("held_body", heldBody)
                    .putLong("held_diff_total", totalDiff)
                    .putLong("held_in_total", inTotal)
                    .putLong("held_out_total", outTotal)
                    .putString("held_diffs", diffs)
                    .putInt("held_count", heldCount)
                    .putLong("held_balance_last", balance)
                    .putLong("held_until", NotificationPolicy.nextMorningMillis())
                    .putLong("balance_long", balance).remove("balance").commit()
                if (!heldOk) Log.w(TAG, "Simpan held saldo seller gagal; dicoba siklus berikut")
                return
            }
            if (!scopeStillSame()) return
            val markerOk = prefs.edit()
                .putLong("pending_balance_popup", balance)
                .putLong("pending_balance_diff", diff)
                .putString("pending_balance_title", title)
                .putString("pending_balance_body", body).commit()
            if (!markerOk) return
            if (showAgentBalancePopup(context, title, body, accountScope)) commitBalance()
            else prefs.edit().remove("pending_balance_popup")
                .remove("pending_balance_title").remove("pending_balance_body")
                .remove("pending_balance_diff").commit()
        }
    }

    private fun showAgentBalancePopup(context: Context, title: String, body: String, accountScope: String): Boolean {
        if (!NotificationPolicy.hasNotificationPermission(context)) {
            // Audit 16 #8 kelas sama: izin ditolak = history/badge
            // berpenanda, saldo/cursor boleh maju, tidak macet.
            return NotificationPolicy.recordHistory(
                context, SessionManager.PORTAL_AGENT, title,
                body + " (Popup ditahan: izin notifikasi belum diberikan.)",
                "agent-balance-noperm:" + (title + body).hashCode() + ":" +
                    NotificationPolicy.morningSummaryClaimKey(SessionManager.PORTAL_AGENT),
                accountScope) >= 0
        }
        val unread = NotificationPolicy.unreadCount(context, SessionManager.PORTAL_AGENT, accountScope) + 1
        NotificationPolicy.ensureChannels(context)
        val balanceId = NotificationPolicy.notificationIdForKey(
            NotificationPolicy.NS_AGENT_BALANCE, accountScope)
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
            data = NotificationPolicy.notifIntentData(
                NotificationPolicy.NS_AGENT_BALANCE, accountScope)
        }
        val pending = PendingIntent.getActivity(context,
            balanceId, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val sound = NotificationPolicy.isSoundEnabled(context, accountScope) &&
            !NotificationPolicy.inQuietHours()
        val builder = NotificationCompat.Builder(
            context,
            if (sound) NotificationPolicy.CHANNEL_ALERT
            else NotificationPolicy.CHANNEL_ALERT_SILENT
        )
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title).setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pending).setAutoCancel(true).setNumber(unread)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
        if (sound) {
            builder.setDefaults(NotificationCompat.DEFAULT_VIBRATE)
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))
        } else {
            builder.setSilent(true)
        }
        return try {
            (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                .notify(balanceId, builder.build())
            // History sesudah popup terbukti, idempoten per isi+hari.
            NotificationPolicy.recordHistory(
                context, SessionManager.PORTAL_AGENT, title, body,
                "agent-balance:" + (title + body).hashCode() + ":" +
                    NotificationPolicy.morningSummaryClaimKey(SessionManager.PORTAL_AGENT),
                accountScope) >= 0
        } catch (_: SecurityException) { false }
    }

    /** @return true bila popup/riwayat benar-benar ditampilkan/dicatat. */
    private fun notifyEvent(
        context: Context, ev: JSONObject,
        fromHeld: Boolean = false, historyOnly: Boolean = false,
        accountScope: String = CustomerApplication.sessionManager.accountScopeKey()
    ): Boolean {
        val session = CustomerApplication.sessionManager
        if (session.accountScopeKey() != accountScope) return false
        val role = session.getPortalType()
        val type = NotificationPolicy.normalizeType(
            net.gobes.billing.util.JsonRows.clean(ev, "type"))
        val severity = net.gobes.billing.util.JsonRows.clean(ev, "severity")
        if (!NotificationPolicy.roleAllowed(role, type)) return true // terminal: bukan hak role ini
        // Monitoring massal/router/pon/user offline-online sudah
        // popup+bunyi+suara lewat TechMonitorPoller untuk Admin/
        // Teknisi; jangan dobel di sini (audit 20: user_* dulu
        // lolos pengecualian sehingga popup/suara dobel).
        // Darurat massal tetap di sini untuk Teknisi (belum absen pun
        // tidak hilang); klaim suara bersama mencegah dobel dengan
        // TechMonitorPoller, dedupe popup di bawah mencegah popup dobel
        // dari pengiriman ulang server.
        val monitorTypes = setOf("mass_offline", "mass_online", "router_down", "router_up", "pon_full", "emergency_mass", "user_offline", "user_online")
        // Audit putaran 12: teknisi BELUM absen tetap wajib menerima
        // kritis mass_offline/router_down/pon_full/emergency lewat
        // jalur ini (endpoint monitoring bisa 403 sebelum absen).
        // Admin tetap lewat TechMonitorPoller. Klaim popup/suara
        // bersama di bawah mencegah dobel bila teknisi sudah absen.
        val techCriticalMonitor = role == SessionManager.PORTAL_TECH &&
            type in setOf("mass_offline", "router_down", "pon_full", "emergency_mass", "user_offline", "user_online")
        if (type in monitorTypes && !techCriticalMonitor) return true
        // Kontrak matriks server: popup.show/sound/critical/holdUntil/
        // dedupeKey/collapseKey + payload.deepLink.route dihormati persis.
        val popup = ev.optJSONObject("popup")
        val payload = ev.optJSONObject("payload")
        // Briefing/report pemilik lapis kedua fail-closed
        // (Audit33 #1, seperti absen): bukan milik sesi ini =
        // terminal, cursor maju, tidak bocor ke peran lain.
        val ownedBriefingHourly = NotificationPolicy
            .ownedBriefingOrHourlyVisible(
                role, type, payload, session.getCustomerIdLong())
        if (ownedBriefingHourly == false) return true
        // Report basi/malam/terlambat (Audit33 #3): riwayat/
        // badge saja walau server lama mengirim show/sound true;
        // tidak diantre held jadi popup pagi.
        val hourlyStale = NotificationPolicy.categoryOf(type) ==
            "hourly_report" && !NotificationPolicy.hourlyReportFresh(
                payload, eventCreatedTs(ev))
        // Absen kasir hanya milik kasir itu sendiri: employeeType
        // wajib cashier dan employeeId/cashierId wajib sama akun
        // ini (ID sama antar-peran tidak boleh bocor). Server
        // sudah menyaring; ini pengaman kedua di APK.
        if (NotificationPolicy.categoryOf(type) == "absen" &&
            role != SessionManager.PORTAL_ADMIN) {
            // Audit 13 #14: owner kosong hanya Admin. Teknisi/kasir/
            // kolektor wajib employeeType tepat + employeeId sama sesi.
            val empType = net.gobes.billing.util.JsonRows.clean(payload, "employeeType")
                .ifBlank { net.gobes.billing.util.JsonRows.clean(payload, "employee_type") }
            val ownerKeysAbsen = listOf("employeeId", "employee_id", "cashierId", "cashier_id",
                "collectorId", "collector_id", "technicianId", "techId")
            val ownerInvalid = payload?.let { pl ->
                ownerKeysAbsen.any { k -> pl.has(k) && !pl.isNull(k) &&
                    net.gobes.billing.util.JsonRows.strictIdLong(pl, k) == null }
            } ?: true
            val ownersAbsen = payload?.let { pl ->
                ownerKeysAbsen.mapNotNull { k ->
                    net.gobes.billing.util.JsonRows.strictIdLong(pl, k) }
            } ?: emptyList()
            val owner = ownersAbsen.firstOrNull()
            val wantType = when (role) {
                SessionManager.PORTAL_TECH -> "technician"
                SessionManager.PORTAL_CASHIER -> "cashier"
                SessionManager.PORTAL_COLLECTOR -> "collector"
                else -> ""
            }
            val me = session.getCustomerId().toLong()
            val empTypeNorm = when (empType.lowercase()) {
                "teknisi", "tech" -> "technician"
                "kasir" -> "cashier"; "kolektor" -> "collector"
                else -> empType.lowercase() }
            if (wantType.isBlank() || empTypeNorm != wantType || ownerInvalid ||
                owner == null || me <= 0 || ownersAbsen.any { it != me }) return true
        }
        // Owner seller/kolektor FAIL-CLOSED (audit 14): payload
        // tanpa owner yang cocok persis tidak tampil, termasuk
        // employeeId kolektor. Server sudah menyaring; ini lapis kedua.
        if (role == SessionManager.PORTAL_AGENT || role == SessionManager.PORTAL_COLLECTOR) {
            val me = session.getCustomerId().toLong()
            val ownerKeys = if (role == SessionManager.PORTAL_AGENT)
                listOf("agentId", "sellerId", "agent_id", "seller_id")
            else listOf("collectorId", "collector_id", "employeeId", "employee_id")
            val owners = payload?.let { pl ->
                ownerKeys.mapNotNull { k ->
                    net.gobes.billing.util.JsonRows.strictIdLong(pl, k)
                }
            } ?: emptyList()
            val ownerInvalid = payload?.let { pl ->
                ownerKeys.any { k -> pl.has(k) && !pl.isNull(k) &&
                    net.gobes.billing.util.JsonRows.strictIdLong(pl, k) == null }
            } ?: true
            if (me <= 0 || owners.isEmpty() || ownerInvalid ||
                owners.any { it != me }) return true
        }
        // Tiket/tugas milik teknisi lain tidak tampil di poller ini.
        // Audit 16 #4: report_done/ticket_completed/ticket_status
        // gagal tertutup tanpa technicianId sah; pool hanya
        // ticket_status ticketPool=true eksplisit.
        if (role == SessionManager.PORTAL_TECH) {
            // Audit39 #2/#8: stok antar teknisi + owner tiket
            // fail-closed persis matriks server.
            val stockVisible = NotificationPolicy
                .techStockTransferVisible(
                    type, payload, session.getCustomerIdLong())
            if (stockVisible == false) return true
            val ownedVisible = NotificationPolicy.techOwnedTicketVisible(
                type, payload, session.getCustomerIdLong())
            if (ownedVisible == false) return true
            // Laporan harian hanya pemiliknya; laporan admin bukan teknisi.
            if (type == "tech_daily_admin_report") return true
            if (NotificationPolicy.categoryOf(type) == "laporan") {
                val me = session.getCustomerIdLong()
                val owner = listOf("technicianId", "technician_id", "techId",
                    "tech_id", "employeeId", "employee_id").firstNotNullOfOrNull { k ->
                    net.gobes.billing.util.JsonRows.strictIdLong(payload, k) }
                if (owner == null || me <= 0 || owner != me) return true
            }
        }
        // popup.critical hanya dihormati Admin/Teknisi (audit 14):
        // peran lain tidak pernah layar kritis/alarm.
        // popup.critical server hanya dihormati untuk kategori
        // gangguan/darurat (atau kritis keamanan admin), bukan tipe apa pun.
        val critical = !isStaleCritical(ev) &&
            (role == SessionManager.PORTAL_ADMIN || role == SessionManager.PORTAL_TECH) && (
            NotificationPolicy.isCritical(type, severity) ||
            (net.gobes.billing.util.JsonRows.strictBoolean(popup, "critical") == true &&
                NotificationPolicy.categoryOf(type) in setOf("gangguan", "darurat")))
        val quietExempt = NotificationPolicy.isQuietExempt(type)
        val holdUntilRaw = net.gobes.billing.util.JsonRows.strictLong(popup, "holdUntil")?.takeIf { it > 0 } ?: 0L
        // holdUntil jauh di masa depan tidak menahan cursor selamanya.
        // Audit 16 #2: report_done/ticket_completed abaikan holdUntil
        // server lama; hanya dua tipe ini yang tembus jam tenang.
        val holdUntil = when {
            quietExempt -> 0L
            holdUntilRaw > System.currentTimeMillis() + 7 * 24 * 3600 * 1000L ->
                NotificationPolicy.nextMorningMillis()
            else -> holdUntilRaw
        }
        val quietHours = !critical && !quietExempt &&
            NotificationPolicy.inQuietHours()
        // Tertunda server / umur lama = held: popup senyap, suara
        // hanya ringkasan satu kali dari pollOnce/processHeld.
        val effectiveHeld = (fromHeld && !quietExempt) ||
            (!critical && isDeferredEvent(ev))
        // Ditunda SEBELUM dedupe diklaim, agar tampil pagi tidak
        // ditolak dedupe-nya sendiri. Audit 18 #1: held dari
        // server (deferredQuiet/historyOnly + holdUntil masa
        // depan) WAJIB antre persisten dulu, bukan langsung
        // history-only; cursor maju hanya sesudah queueHeld
        // terbukti. fromHeld tidak diantre ulang.
        if (!fromHeld && !hourlyStale && holdUntil > System.currentTimeMillis()) {
            // Audit 17 #5: held TERBUKTI tersimpan = true, cursor
            // MAJU melewatinya (dedupe held mencegah dobel; pagi
            // processHeld yang menampilkan). Dulu selalu false:
            // cursor macet di event held pertama, semalaman hanya
            // 50 event pertama yang terbaca dan di-rewrite tiap poll.
            // Gagal simpan = false, cursor tertahan, dicoba lagi.
            return queueHeld(context, role, ev, holdUntil, accountScope)
        }
        if (!fromHeld && !hourlyStale && quietHours && role != SessionManager.PORTAL_ADMIN) {
            return queueHeld(context, role, ev,
                NotificationPolicy.nextMorningMillis(), accountScope)
        }
        val dedupeKey = net.gobes.billing.util.JsonRows.clean(popup, "dedupeKey")
            .ifBlank { "notif:" + (net.gobes.billing.util.JsonRows.strictIdLong(ev, "id") ?: 0) }
        // Dedupe dicek sekarang, DITULIS sesudah riwayat/popup
        // berhasil (audit putaran 12): crash di tengah = pending
        // yang bisa diulang, bukan popup hilang permanen.
        val dedupePrefs = context.getSharedPreferences(
            "notif_dedupe_" + role + "_" + accountScope,
            Context.MODE_PRIVATE)
        val dedupeOrdered: MutableList<String>
        run {
            val dp = dedupePrefs
            // Dedupe TERURUT (JSONArray): StringSet tidak berurutan,
            // takeLast(500) dari set bisa membuang kunci TERBARU dan
            // popup yang sama tampil lagi. Kunci terbaru selalu di
            // ekor; yang dibuang hanya yang tertua. Set lama
            // dimigrasikan sekali sebagai urutan awal.
            val rawOrdered = dp.getString("keys_ordered", "[]") ?: "[]"
            val ordered = try {
                val arr = org.json.JSONArray(rawOrdered)
                (0 until arr.length()).mapNotNull { arr.optString(it).trim().takeIf { k -> k.isNotBlank() && !k.equals("null", true) && !k.equals("undefined", true) } }
                    .toMutableList()
            } catch (_: Exception) {
                // Dedupe korup dibackup, tidak ditimpa diam (audit 14).
                val first = NotificationPolicy.backupCorruptQueue(dp, "keys_ordered", rawOrdered)
                if (first) NotificationPolicy.recordHistory(context, role,
                    "Data anti-dobel notifikasi rusak",
                    "Salinan cadangan data anti-dobel disimpan.",
                    "dedupe-corrupt:" + rawOrdered.hashCode(), accountScope)
                mutableListOf()
            }
            // Migrasi legacy StringSet selalu digabung di depan,
            // walau daftar terurut sudah berisi.
            val legacy = (try { dp.getStringSet("keys", emptySet()) } catch (_: Exception) { emptySet() }
                ?: emptySet()).filter { it !in ordered }
            if (legacy.isNotEmpty()) ordered.addAll(0, legacy)
            if (dedupeKey in ordered) return true // sudah tampil/tercatat: tepat-sekali
            dedupeOrdered = ordered
        }
        fun claimDedupe(): Boolean {
            if (dedupeKey !in dedupeOrdered) dedupeOrdered.add(dedupeKey)
            val ok = dedupePrefs.edit()
                .putString("keys_ordered",
                    org.json.JSONArray(dedupeOrdered.takeLast(500)).toString())
                .remove("keys").commit()
            if (!ok) Log.w(TAG, "Commit dedupe gagal untuk $dedupeKey")
            return ok
        }
        // Popup monitoring bersama TechMonitorPoller (audit 20):
        // kunci kanonis sama (dedupe kejadian server), cek dulu,
        // klaim SESUDAH popup/riwayat terbukti (crash bisa diulang).
        val monitorDedupeKey = net.gobes.billing.util.JsonRows.clean(payload, "monitorDedupeKey")
        val monitorEventId = net.gobes.billing.util.JsonRows.strictIdLong(payload, "monitorEventId") ?: 0L
        val monitorPopupKeys = if (techCriticalMonitor)
            NotificationPolicy.monitorPopupKeys(dedupeKey, monitorDedupeKey, monitorEventId)
            else emptyList()
        val historyKey = if (monitorPopupKeys.isNotEmpty())
            NotificationPolicy.monitorHistoryKey(dedupeKey, monitorDedupeKey, monitorEventId)
            else "notif:$dedupeKey"
        if (monitorPopupKeys.isNotEmpty() &&
            NotificationPolicy.monitorAlreadyClaimed(
                context, role, dedupeKey, monitorDedupeKey, monitorEventId, accountScope)) return true
        val title = NotificationPolicy.sanitizeForRole(role, net.gobes.billing.util.JsonRows.clean(ev, "title").ifBlank { "GobesNet" })
        val body = NotificationPolicy.sanitizeForRole(role, net.gobes.billing.util.JsonRows.clean(ev, "body"))
        // Audit34 #1 FATAL: salinan briefing/report peran lain
        // di HP admin = riwayat/badge senyap SAJA, walau server
        // lama mengirim show/sound true.
        val adminNonOwnBriefingHourly =
            role == SessionManager.PORTAL_ADMIN &&
                NotificationPolicy.categoryOf(type) in
                    setOf("briefing", "hourly_report") &&
                !NotificationPolicy.isOwnBriefingOrHourly(role, type)
        if (historyOnly || hourlyStale || adminNonOwnBriefingHourly ||
            (popup != null && net.gobes.billing.util.JsonRows.strictBoolean(popup, "show") == false &&
                !critical && !quietExempt)) {
            // Riwayat senyap: idempoten, hanya terbukti bila commit
            // history + dedupe berhasil.
            val recorded = NotificationPolicy.recordHistory(
                context, role, title, body, historyKey, accountScope)
            if (recorded < 0) return false
            val monitorOk = monitorPopupKeys.isEmpty() ||
                NotificationPolicy.claimAllPersistentDedupe(context, monitorPopupKeys, accountScope)
            return claimDedupe() && monitorOk
        }
        // Audit 16 #8: izin notifikasi ditolak tidak memacetkan
        // cursor. History/badge berpenanda + dedupe diklaim,
        // cursor maju history-only; popup tidak diklaim tampil.
        if (!NotificationPolicy.hasNotificationPermission(context)) {
            val recorded = NotificationPolicy.recordHistory(
                context, role, title,
                body + " (Popup ditahan: izin notifikasi belum diberikan.)",
                historyKey, accountScope)
            if (recorded < 0) return false
            val monitorOk = monitorPopupKeys.isEmpty() ||
                NotificationPolicy.claimAllPersistentDedupe(context, monitorPopupKeys, accountScope)
            return claimDedupe() && monitorOk
        }
        val collapseKey = net.gobes.billing.util.JsonRows.clean(popup, "collapseKey")
        val deepLinkRoute = net.gobes.billing.util.JsonRows.clean(payload?.optJSONObject("deepLink"), "route")
            .ifBlank { net.gobes.billing.util.JsonRows.clean(ev, "deepLinkRoute") }
        // Parameter deep-link (ticket/invoice/customer/employee)
        // diteruskan utuh: ketuk notifikasi membuka itemnya,
        // bukan hanya daftarnya.
        val deepParams = payload?.optJSONObject("deepLink")?.optJSONObject("params")
        fun deepId(vararg keys: String): Long {
            for (k in keys) {
                val fromParams = net.gobes.billing.util.JsonRows.strictIdLong(deepParams, k) ?: 0
                if (fromParams > 0) return fromParams
                val fromPayload = net.gobes.billing.util.JsonRows.strictIdLong(payload, k) ?: 0
                if (fromPayload > 0) return fromPayload
            }
            return 0
        }
        val deepTicketId = deepId("ticketId", "ticket_id")
        val deepInvoiceId = deepId("invoiceId", "invoice_id")
        val deepCustomerId = deepId("customerId", "customer_id")
        val deepEmployeeId = deepId("employeeId", "employee_id")
        val deepEmployeeType = net.gobes.billing.util.JsonRows.clean(deepParams, "employeeType")
            .ifBlank { net.gobes.billing.util.JsonRows.clean(payload, "employeeType") }
            .ifBlank { net.gobes.billing.util.JsonRows.clean(payload, "employee_type") }
        val serverSound = net.gobes.billing.util.JsonRows.strictBoolean(popup, "sound")
        // History DICATAT SESUDAH notify terbukti (audit 14);
        // angka badge builder adalah prediksi unread+1.
        val unread = NotificationPolicy.unreadCount(context, role, accountScope) + 1
        // Penanda transaksi seller SEBELUM popup (audit 14): txId
        // pending ditulis commit dulu, ditandai shown sesudah popup.
        val sellerTxId = if (role == SessionManager.PORTAL_AGENT) {
            listOf("txId", "transactionId", "tx_id")
                .firstNotNullOfOrNull { k ->
                    net.gobes.billing.util.JsonRows.strictIdLong(payload, k)
                } ?: net.gobes.billing.util.JsonRows.strictIdLong(ev, "id")
        } else null
        if (sellerTxId != null) {
            val ap = context.getSharedPreferences(
                "agent_notify_" + accountScope, Context.MODE_PRIVATE)
            val pending = (ap.getString("pending_event_tx_ids", "") ?: "")
                .split(",").mapNotNull { it.toLongOrNull() }.toMutableList()
            if (sellerTxId !in pending) pending.add(sellerTxId)
            if (!ap.edit().putString("pending_event_tx_ids",
                pending.takeLast(500).joinToString(","))
                .putLong("last_event_at", System.currentTimeMillis()).commit()) {
                return false // penanda pending tidak terbukti
            }
        }
        NotificationPolicy.ensureChannels(context)

        // ── Keputusan suara SATU jalur ──────────────────────────────
        // Admin info: badge/riwayat saja; suara pembayaran/tiket/
        // brute-force admin lewat SoundboxPoller, jangan dobel.
        // Pengecualian eksplisit Audit33 #2: report 1 jam admin
        // + briefing admin SEGAR jam kerja heads-up + bunyi,
        // bukan adminInfoSilent. Saklar suara pengguna, jam
        // tenang (wantSound), dan DND Android (channel non-
        // kritis, bukan bypass) tetap dihormati.
        // Heads-up admin hanya salinan sendiri:
        // briefing_admin_* + hourly_report_admin (Audit34 #1).
        // Anomali teknisi 31 Des: notifikasi HP teknisi mati /
        // aplikasi teknisi lama tidak polling (force-stop) wajib
        // popup + bunyi admin, bukan badge/popup senyap. Server
        // sound=true di luar jam tenang yang menentukan.
        val adminTechNotifAlert = role ==
            SessionManager.PORTAL_ADMIN &&
            type in setOf("tech_notif_health", "tech_notif_stale") &&
            serverSound == true
        val adminHeadsUp = role == SessionManager.PORTAL_ADMIN &&
            !critical && !quietExempt && !quietHours &&
            !effectiveHeld && serverSound == true &&
            (NotificationPolicy.isOwnBriefingOrHourly(role, type) ||
                adminTechNotifAlert)
        val adminInfoSilent = role == SessionManager.PORTAL_ADMIN &&
            !critical && !quietExempt && !adminHeadsUp
        val soundEnabled = NotificationPolicy.isSoundEnabled(context, accountScope)
        // Ucapan wajib ada untuk notifikasi bersuara: teks server
        // utama; kosong -> judul+isi tersaring peran (teknisi tanpa
        // nominal), bukan ringtone saja tanpa bicara.
        val speech = NotificationPolicy.sanitizeForRole(role,
            net.gobes.billing.util.JsonRows.clean(ev, "speech"))
            .ifBlank {
                NotificationPolicy.sanitizeForRole(role,
                    listOf(title, body).filter { it.isNotBlank() }
                        .joinToString(". "))
            }
        // Kritis segar dari held tetap bersuara (audit 14); held
        // non-kritis/basi hanya ringkasan pagi.
        // Briefing/report: bunyi hanya bila server menyatakan
        // sound=true (segar); izin peran kasir/seller/kolektor
        // tidak menghidupkan briefing senyap server.
        val briefingOrHourly = NotificationPolicy.categoryOf(type) in
            setOf("briefing", "hourly_report")
        // Imam 31 Des: teknisi jam kerja 07.00-21.00 tugas/
        // tiket/absen/briefing wajib bunyi tanpa kecuali;
        // saklar suara teknisi dicabut, server lama
        // sound=false tidak membisukan. Peran lain tetap.
        val techMandatory = NotificationPolicy
            .techMandatorySound(role, type)
        val wantSound = (!effectiveHeld || critical || quietExempt) &&
            !quietHours && !adminInfoSilent &&
            (critical || soundEnabled || techMandatory) &&
            (critical || quietExempt || techMandatory ||
                (briefingOrHourly && serverSound == true) ||
                (!briefingOrHourly && (serverSound != false ||
                    role == SessionManager.PORTAL_CASHIER ||
                    role == SessionManager.PORTAL_AGENT ||
                    role == SessionManager.PORTAL_COLLECTOR)))
        // Suara insiden bersama Soundbox (outage/brute-force admin,
        // darurat grup): teks sama persis dari server, klaim hash
        // yang sama; yang kalah tetap popup senyap, tidak hilang.
        val incidentKey = when {
            role == SessionManager.PORTAL_ADMIN && critical &&
                type in setOf("outage_mass", "login_failed", "security_alert") ->
                NotificationPolicy.incidentVoiceKey(speech)
            type == "emergency_mass" -> {
                val gid = net.gobes.billing.util.JsonRows.clean(payload, "groupId")
                // Sama persis SoundboxPoller: grup + total tiket.
                val total = net.gobes.billing.util.JsonRows.strictCount(payload, "count")
                    ?: net.gobes.billing.util.JsonRows.strictCount(payload, "total")
                when {
                    gid.isBlank() -> ""
                    total != null && total > 0 -> "voice:emergency-group:$gid:$total"
                    else -> "voice:emergency-group:$gid"
                }
            }
            else -> ""
        }
        // Audit35 #7: klaim yang BENAR-BENAR diambil jalur ini
        // dicatat terpisah (incidentHeld/slot17Held/voiceHeld)
        // agar semua jalur gagal SEBELUM suara terbukti bisa
        // melepasnya. Dulu SecurityException/TTS gagal hanya
        // melepas voice+incident, klaim slot17 tertahan:
        // briefing gagal popup = report jam 17 ikut senyap,
        // nol bunyi slot itu.
        val incidentHeld = wantSound && incidentKey.isNotBlank() &&
            NotificationPolicy.claimSound(context, incidentKey, scope = accountScope)
        val incidentClaimed = !wantSound || incidentKey.isBlank() ||
            incidentHeld
        // Audit34 #2: slot 17 briefing sore + report jam 17 =
        // satu bunyi per akun (klaim bersama 2 jam); yang
        // kalah tetap popup senyap, tidak hilang. Klaim slot17
        // hanya diambil bila insiden tidak kalah (insiden
        // kalah = jalur lain sudah bersuara, slot17 jangan
        // ikut terkunci oleh popup senyap ini).
        val slot17Key = NotificationPolicy.slot17SoundKey(type, payload)
        val slot17Held = wantSound && incidentClaimed &&
            slot17Key.isNotBlank() &&
            NotificationPolicy.claimSound(
                context, slot17Key, 2 * 60 * 60 * 1000L, accountScope)
        val slot17Claimed = !wantSound || slot17Key.isBlank() ||
            slot17Held
        val voiceKeys = if (monitorPopupKeys.isNotEmpty())
            NotificationPolicy.monitorVoiceKeys(dedupeKey, monitorDedupeKey, monitorEventId)
            else listOf("voice:$dedupeKey")
        val voiceClaimed = wantSound && incidentClaimed &&
            slot17Claimed && (soundEnabled || techMandatory) &&
            speech.isNotBlank() &&
            NotificationPolicy.claimSoundKeys(context, voiceKeys, accountScope)
        val useTts = voiceClaimed
        // Kalah klaim suara = SENYAP, bukan ringtone (audit 13 #4).
        // Ringtone hanya bila TTS memang tidak dipakai (suara mati /
        // teks kosong) dan klaim insiden menang.
        val ttsNotApplicable = (!soundEnabled && !techMandatory) ||
            speech.isBlank()
        val useRingtone = wantSound && incidentClaimed &&
            slot17Claimed && !useTts &&
            ttsNotApplicable && (soundEnabled || critical || techMandatory)
        val silentSound = !useRingtone
        // Lepas SEMUA klaim jalur ini (suara belum terbukti).
        fun releaseSoundClaims() {
            if (voiceClaimed) NotificationPolicy.releaseClaimKeys(
                context, voiceKeys, accountScope)
            if (incidentHeld) NotificationPolicy.releaseClaim(
                context, incidentKey, accountScope)
            if (slot17Held) NotificationPolicy.releaseClaim(
                context, slot17Key, accountScope)
        }
        if (wantSound && !useTts && !useRingtone &&
            incidentHeld && !slot17Held && slot17Key.isNotBlank()) {
            // Kalah slot17 (briefing/report lain sudah bunyi):
            // klaim insiden jalur senyap ini jangan tertahan.
            NotificationPolicy.releaseClaim(
                context, incidentKey, accountScope)
        }

        // Audit 27 #2: namespace per jenis (event/collapse),
        // requestCode = notifId yang sama + data URI unik per
        // event: deep-link tidak tertimpa notifikasi jenis lain.
        val eventId = net.gobes.billing.util.JsonRows.strictIdLong(ev, "id") ?: 0
        val notifId = if (collapseKey.isNotBlank() && !critical)
            NotificationPolicy.notificationIdForKey(
                NotificationPolicy.NS_ADMIN_COLLAPSE, collapseKey)
        else NotificationPolicy.notificationId(
            NotificationPolicy.NS_ADMIN_EVENT, eventId)
        val pending = if (critical) {
            // Layar kritis asli = layar peringatan, bukan dashboard.
            NotificationPolicy.criticalPendingIntent(context, notifId, title, body, type)
        } else {
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra("open_admin_dashboard", role != SessionManager.PORTAL_TECH)
                if (deepLinkRoute.isNotBlank()) putExtra("deep_link_route", deepLinkRoute)
                if (deepTicketId > 0) putExtra("deep_link_ticket_id", deepTicketId)
                if (deepInvoiceId > 0) putExtra("deep_link_invoice_id", deepInvoiceId)
                if (deepCustomerId > 0) putExtra("deep_link_customer_id", deepCustomerId)
                if (deepEmployeeId > 0) putExtra("deep_link_employee_id", deepEmployeeId)
                if (deepEmployeeType.isNotBlank()) putExtra("deep_link_employee_type", deepEmployeeType)
                data = NotificationPolicy.notifIntentData(
                    NotificationPolicy.NS_ADMIN_EVENT,
                    accountScope + ":" + eventId + ":" + deepLinkRoute)
            }
            PendingIntent.getActivity(
                context, notifId, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }
        val builder = NotificationCompat.Builder(
            context,
            NotificationPolicy.channelFor(context, type, severity, silentSound)
        )
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pending)
            .setAutoCancel(true)
            .setNumber(unread)
            .setCategory(if (critical) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_MESSAGE)
        when {
            critical -> NotificationPolicy.applyCritical(
                context, builder, pending, ringtone = useRingtone)
            useRingtone -> builder.setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_VIBRATE)
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))
            // Audit 25 #4: admin non-kritis jam tenang tidak
            // heads-up: channel quiet (NotificationPolicy) +
            // prioritas LOW. Kritis di cabang applyCritical.
            else -> builder.setPriority(
                if (quietHours) NotificationCompat.PRIORITY_LOW
                else if (adminInfoSilent || effectiveHeld) NotificationCompat.PRIORITY_DEFAULT
                else NotificationCompat.PRIORITY_HIGH
            ).setSilent(true)
        }
        try {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (collapseKey.isNotBlank() && !critical) builder.setGroup(collapseKey)
            manager.notify(notifId, builder.build())
        } catch (_: SecurityException) {
            // Dedupe TIDAK diklaim: event boleh tampil ulang.
            // Audit35 #7: slot17 ikut dilepas agar report/
            // briefing pasangan slot 17 tetap bisa bunyi.
            releaseSoundClaims()
            return false
        }
        // Popup terbukti: history idempoten + dedupe persisten +
        // penanda transaksi seller shown, semua sesudah notify.
        val historyOk = NotificationPolicy.recordHistory(
            context, role, title, body, historyKey, accountScope) >= 0
        val dedupeOk = claimDedupe()
        val monitorOk = monitorPopupKeys.isEmpty() ||
            NotificationPolicy.claimAllPersistentDedupe(context, monitorPopupKeys, accountScope)
        if (!historyOk || !dedupeOk || !monitorOk) {
            // Popup tampil tetapi bukti simpan gagal dan TTS
            // belum jalan: klaim suara dilepas, event diulang
            // poll berikut / pasangan slot17 bisa bunyi.
            // Ringtone builder yang sudah bunyi adalah suara
            // terbukti: klaim slot17 dipertahankan.
            if (!useRingtone) releaseSoundClaims()
            return false
        }
        if (sellerTxId != null) {
            val ap = context.getSharedPreferences(
                "agent_notify_" + accountScope, Context.MODE_PRIVATE)
            val shown = (ap.getString("shown_event_tx_ids", "") ?: "")
                .split(",").mapNotNull { it.toLongOrNull() }.toMutableList()
            if (sellerTxId !in shown) shown.add(sellerTxId)
            val pendingLeft = (ap.getString("pending_event_tx_ids", "") ?: "")
                .split(",").mapNotNull { it.toLongOrNull() }
                .filter { it != sellerTxId }
            if (!ap.edit().putString("shown_event_tx_ids",
                shown.takeLast(500).joinToString(","))
                .putString("pending_event_tx_ids", pendingLeft.joinToString(","))
                .commit()) {
                if (!useRingtone) releaseSoundClaims()
                return false
            }
        }
        if (useTts) {
            scope.launch(Dispatchers.Main) {
                try {
                    SoundboxSpeakerHelper.speak(
                        context, speech, withChime = false,
                        critical = critical, onComplete = {},
                        onError = { msg ->
                            // Audit35 #7: TTS gagal dibedakan
                            // dari ringtone bunyi. Ringtone
                            // fallback TERBUKTI bunyi = satu
                            // bunyi slot17 sudah terjadi, klaim
                            // slot17 dipertahankan. Ringtone
                            // ikut gagal / SUPERSEDED tanpa
                            // bunyi = semua klaim dilepas agar
                            // pasangan slot17 bisa bunyi.
                            val ringtoneProven =
                                !msg.startsWith("SUPERSEDED") &&
                                NotificationPolicy.playRingtoneFallback(
                                    context, critical)
                            NotificationPolicy.releaseClaimKeys(
                                context, voiceKeys, accountScope)
                            if (incidentHeld) NotificationPolicy
                                .releaseClaim(context, incidentKey,
                                    accountScope)
                            if (!ringtoneProven && slot17Held) {
                                NotificationPolicy.releaseClaim(
                                    context, slot17Key, accountScope)
                            }
                        })
                } catch (_: Exception) {
                    val ringtoneProven = NotificationPolicy
                        .playRingtoneFallback(context, critical)
                    NotificationPolicy.releaseClaimKeys(
                        context, voiceKeys, accountScope)
                    if (incidentHeld) NotificationPolicy
                        .releaseClaim(context, incidentKey,
                            accountScope)
                    if (!ringtoneProven && slot17Held) {
                        NotificationPolicy.releaseClaim(
                            context, slot17Key, accountScope)
                    }
                }
            }
        }
        return true
    }
}

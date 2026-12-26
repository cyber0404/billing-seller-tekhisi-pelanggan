package net.gobes.billing.service

import android.app.Notification
import android.content.Context
import android.os.Bundle
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import net.gobes.billing.CustomerApplication
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.TimeUnit

class PaymentNotificationListenerService : NotificationListenerService() {

    companion object {
        private const val TAG = "PaymentGatewayListener"

        // In-memory queue of recent captured notifications for Live Monitoring UI
        val recentCapturedEvents = ConcurrentLinkedQueue<CapturedEvent>()

        data class CapturedEvent(
            val id: Long = System.currentTimeMillis(),
            val time: String,
            val service: String,
            val packageName: String,
            val title: String,
            val content: String,
            var status: String = "Mengirim...",
            var serverResponse: String = "",
            val scope: String = ""
        )

        @Volatile private var instance: PaymentNotificationListenerService? = null

        /**
         * Lanjutkan antrean tertahan (sesudah login admin lagi /
         * gateway dihidupkan lagi / secret tersinkron). Snapshot
         * dibuat ulang di sini agar secret/gateway terbaru yang
         * dipakai, bukan snapshot lama saat antrean tertahan.
         * Bila listener belum terhubung, onListenerConnected yang
         * melanjutkannya; gerbang di processQueue memastikan
         * tidak ada attempts terbakar saat gateway mati/logout.
         */
        fun wakeQueue() {
            val svc = instance ?: return
            val snap = svc.snapshotOf(CustomerApplication.sessionManager)
            svc.scope.launch { svc.processQueue(snap) }
        }

        fun addEvent(event: CapturedEvent) {
            // Berbatas + ter-scope akun (audit 15).
            recentCapturedEvents.add(event.copy(
                service = event.service.take(80),
                packageName = event.packageName.take(160),
                title = event.title.take(200),
                content = event.content.take(500)))
            while (recentCapturedEvents.size > 30) {
                recentCapturedEvents.poll()
            }
        }

        // Satu kunci untuk semua transisi antrean (listener, menu
        // Gerbang Pembayaran): load/save/enqueue/retry manual
        // tidak saling menimpa.
        private val queueLock = Any()

        private fun queuePrefs(context: Context, scope: String) =
            context.getSharedPreferences(
                "payment_listener_queue_" + scope, Context.MODE_PRIVATE)

        private fun loadQueue(
            context: Context, scope: String
        ): MutableList<QueuedPayment> = synchronized(queueLock) {
            val prefs = queuePrefs(context, scope)
            val raw = prefs.getString("queue", "[]") ?: "[]"
            val out = mutableListOf<QueuedPayment>()
            try {
                val arr = JSONArray(raw)
                val corruptItems = JSONArray()
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i)
                    val postTime = net.gobes.billing.util.JsonRows.strictLong(o, "postTime")
                    val attempts = net.gobes.billing.util.JsonRows.strictCount(o, "attempts")
                    val nextRetry = net.gobes.billing.util.JsonRows.strictLong(o, "nextRetryAt")
                    if (o == null || net.gobes.billing.util.JsonRows.clean(o, "eventId").isBlank() ||
                        postTime == null || attempts == null || nextRetry == null) {
                        // Karantina persisten, tidak ditimpa save berikut.
                        corruptItems.put(arr.opt(i)?.toString()?.take(2000) ?: "null")
                        continue
                    }
                    out.add(QueuedPayment(
                        net.gobes.billing.util.JsonRows.clean(o, "eventId"), net.gobes.billing.util.JsonRows.clean(o, "service"),
                        net.gobes.billing.util.JsonRows.clean(o, "pkgName"), net.gobes.billing.util.JsonRows.clean(o, "title"),
                        net.gobes.billing.util.JsonRows.clean(o, "content"), postTime,
                        attempts.coerceIn(0L, 1000L).toInt(), nextRetry,
                        // Antrean lama belum punya penghitung ini.
                        (net.gobes.billing.util.JsonRows.strictCount(o, "processingWaits")
                            ?: 0L).coerceIn(0L, 1000L).toInt()))
                }
                if (corruptItems.length() > 0) {
                    val oldQ = try {
                        JSONArray(prefs.getString("queue_quarantine", "[]") ?: "[]")
                    } catch (_: Exception) { JSONArray() }
                    for (i in 0 until corruptItems.length()) oldQ.put(corruptItems.get(i))
                    val trimmedQ = JSONArray()
                    for (i in maxOf(0, oldQ.length() - 200) until oldQ.length()) {
                        trimmedQ.put(oldQ.get(i))
                    }
                    prefs.edit().putString("queue_quarantine", trimmedQ.toString()).commit()
                }
            } catch (_: Exception) {
                val first = NotificationPolicy.backupCorruptQueue(prefs, "queue", raw)
                if (first) {
                    addEvent(CapturedEvent(
                        time = SimpleDateFormat("HH:mm:ss", Locale("id", "ID")).format(Date()),
                        service = "Gateway", packageName = "",
                        title = "Antrean pembayaran rusak",
                        content = "Salinan cadangan antrean pembayaran disimpan.",
                        status = "⚠️ Antrean pembayaran rusak, cadangan disimpan"))
                    NotificationPolicy.recordHistory(context.applicationContext,
                        net.gobes.billing.data.pref.SessionManager(context)
                            .getPortalType(),
                        "Antrean pembayaran rusak",
                        "Salinan cadangan antrean pembayaran disimpan.")
                }
            }
            out
        }

        private fun saveQueue(
            context: Context, scope: String, items: List<QueuedPayment>
        ): Boolean = synchronized(queueLock) {
            val arr = JSONArray()
            for (q in items) arr.put(JSONObject().apply {
                put("eventId", q.eventId); put("service", q.service)
                put("pkgName", q.pkgName); put("title", q.title)
                put("content", q.content); put("postTime", q.postTime)
                put("attempts", q.attempts); put("nextRetryAt", q.nextRetryAt)
                put("processingWaits", q.processingWaits)
            })
            queuePrefs(context, scope).edit()
                .putString("queue", arr.toString()).commit()
        }

        /**
         * Pindahkan antrean scope lama preset ZeroTier ke scope
         * kanonis akun yang sama (upgrade scope disatukan): item,
         * penanda seen/done, dan daftar overflow digabung per
         * event_id tanpa dobel, scope lama dikosongkan hanya
         * sesudah gabungan tersimpan. Akun/server lain tidak
         * disentuh (scope lama dihitung dari identitas akun ini).
         */
        private fun migrateLegacyQueues(
            context: Context,
            session: net.gobes.billing.data.pref.SessionManager,
            scope: String
        ) {
            for (legacyScope in session.legacyAccountScopeKeys()) {
                if (legacyScope == scope) continue
                synchronized(queueLock) {
                    val legacyPrefs = queuePrefs(context, legacyScope)
                    val legacyRaw = legacyPrefs.getString("queue", "[]") ?: "[]"
                    val legacyOverflow = legacyPrefs
                        .getString("overflow_review", "[]") ?: "[]"
                    if ((legacyRaw == "[]" || legacyRaw.isBlank()) &&
                        (legacyOverflow == "[]" || legacyOverflow.isBlank())) {
                        return@synchronized
                    }
                    val current = loadQueue(context, scope)
                    val known = current.map { it.eventId }.toMutableSet()
                    var changed = false
                    for (item in loadQueue(context, legacyScope)) {
                        if (known.add(item.eventId)) {
                            current.add(item); changed = true
                        }
                    }
                    // Overflow lama ikut digabung per event_id.
                    val prefs = queuePrefs(context, scope)
                    val review = try {
                        JSONArray(prefs.getString("overflow_review", "[]") ?: "[]")
                    } catch (_: Exception) { JSONArray() }
                    val reviewIds = mutableSetOf<String>()
                    for (i in 0 until review.length()) {
                        reviewIds.add(net.gobes.billing.util.JsonRows.clean(
                            review.optJSONObject(i), "eventId"))
                    }
                    var reviewChanged = false
                    val legacyReview = try {
                        JSONArray(legacyOverflow)
                    } catch (_: Exception) { JSONArray() }
                    for (i in 0 until legacyReview.length()) {
                        val o = legacyReview.optJSONObject(i) ?: continue
                        val id = net.gobes.billing.util.JsonRows.clean(o, "eventId")
                        if (id.isNotBlank() && id !in known &&
                            reviewIds.add(id)) {
                            review.put(o); reviewChanged = true
                        }
                    }
                    val editor = prefs.edit()
                    // Penanda dedupe lama ikut agar event yang sama
                    // tidak terantre ulang di scope baru.
                    for ((k, v) in legacyPrefs.all) {
                        if ((k.startsWith("seen_") || k.startsWith("done_")) &&
                            v is Number && !prefs.contains(k)) {
                            editor.putLong(k, v.toLong())
                        }
                    }
                    if (reviewChanged) {
                        val trimmed = JSONArray()
                        for (i in maxOf(0, review.length() - 200)
                                until review.length()) {
                            trimmed.put(review.get(i))
                        }
                        editor.putString("overflow_review", trimmed.toString())
                            .putInt("overflow_count", trimmed.length())
                    }
                    val saved = (!changed || saveQueue(context, scope, current)) &&
                        editor.commit()
                    if (saved) {
                        legacyPrefs.edit().putString("queue", "[]")
                            .putString("overflow_review", "[]")
                            .putInt("overflow_count", 0).commit()
                        Log.i(TAG, "Antrean gateway scope lama dipindahkan " +
                            "ke scope server yang sama")
                    }
                }
            }
        }

        /**
         * Jumlah kiriman gagal batas yang menunggu tombol
         * "Coba lagi" di menu Gerbang Pembayaran (scope antrean
         * gateway saat ini, sesudah migrasi scope lama).
         */
        fun failedQueueCount(context: Context): Int {
            val session = net.gobes.billing.data.pref.SessionManager(context)
            val scope = session.gatewayQueueScopeKey()
            migrateLegacyQueues(context, session, scope)
            return loadQueue(context, scope).count {
                PaymentGatewayPolicy.isFailedAwaitingManualRetry(it.attempts)
            }
        }

        /**
         * "Coba lagi" manual: attempts item gagal batas direset
         * dan antrean dibangunkan. Mengembalikan jumlah item yang
         * direset (0 = tidak ada yang gagal). Berjalan juga saat
         * listener belum terhubung: reset tersimpan persisten dan
         * onListenerConnected melanjutkannya.
         */
        fun retryFailedManually(context: Context): Int {
            val session = net.gobes.billing.data.pref.SessionManager(context)
            val scope = session.gatewayQueueScopeKey()
            migrateLegacyQueues(context, session, scope)
            var reset = 0
            synchronized(queueLock) {
                val items = loadQueue(context, scope)
                val editor = queuePrefs(context, scope).edit()
                for (q in items) {
                    if (PaymentGatewayPolicy
                            .isFailedAwaitingManualRetry(q.attempts)) {
                        q.attempts = PaymentGatewayPolicy
                            .attemptsAfterManualRetry(q.attempts)
                        q.nextRetryAt = 0L
                        q.processingWaits = 0
                        editor.remove("failed_surfaced_" + q.eventId)
                        reset++
                    }
                }
                if (reset > 0) {
                    saveQueue(context, scope, items)
                    editor.commit()
                }
            }
            if (reset > 0) wakeQueue()
            return reset
        }
    }

    private val scope = CoroutineScope(Dispatchers.IO)
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .followRedirects(false).followSslRedirects(false)
        .build()

    override fun onListenerConnected() {
        super.onListenerConnected()
        instance = this
        Log.i(TAG, "NotificationListenerService Terhubung & Ready.")
        // Antrean persisten dari proses sebelumnya dilanjutkan.
        val snap = snapshotOf(CustomerApplication.sessionManager)
        scope.launch { processQueue(snap) }
        // Ringkasan pembayaran tertunda jam tenang tampil pagi.
        try {
            showHeldSummary(snap)
        } catch (_: Exception) {}
        try {
            SoundboxSpeakerHelper.init(applicationContext)
        } catch (_: Exception) {}
    }

    private fun showHeldSummary(snap: Snapshot) {
        if (NotificationPolicy.inQuietHours() ||
            !NotificationPolicy.isSoundEnabled(applicationContext, snap.scope)) return
        val hp = queuePrefs(snap.scope)
        val heldIds = (hp.getString("payment_held_ids", "") ?: "")
            .split(",").filter { it.isNotBlank() }
        val held = maxOf(heldIds.size, hp.getInt("payment_held_count", 0))
        if (held <= 0) return
        val heldKey = "payment-held-summary:" + hp.getLong("payment_held_until", 0L)
        val state = NotificationPolicy.outboxState(applicationContext, heldKey, snap.scope)
        if (state == "spoken" || state == "queued") {
            hp.edit().remove("payment_held_count").remove("payment_held_until")
                .remove("payment_held_ids").commit()
            return
        }
        if (!NotificationPolicy.claimOutbox(applicationContext, heldKey, snap.scope)) return
        NotificationPolicy.markOutboxQueued(applicationContext, heldKey, snap.scope)
        SoundboxSpeakerHelper.speak(applicationContext,
            if (held == 1) "Ada satu pembayaran masuk tertunda jam tenang yang sudah cocok."
            else "Ada $held pembayaran masuk tertunda jam tenang yang sudah cocok.",
            onComplete = {
                NotificationPolicy.markOutboxSpoken(applicationContext, heldKey, snap.scope)
            },
            onError = { msg ->
                if (!msg.startsWith("SUPERSEDED")) {
                    NotificationPolicy.releaseOutbox(applicationContext, heldKey, snap.scope)
                }
            })
        if (!hp.edit().remove("payment_held_count").remove("payment_held_until")
                .remove("payment_held_ids").commit()) {
            Log.w(TAG, "Hapus held pembayaran gagal; outbox menahan dobel")
        }
    }

    override fun onListenerDisconnected() {
        super.onListenerDisconnected()
        if (instance === this) instance = null
        Log.w(TAG, "NotificationListenerService Terputus.")
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        super.onNotificationPosted(sbn)
        if (sbn == null) return

        val session = CustomerApplication.sessionManager
        val snapshot = snapshotOf(session)
        if (!snapshot.enabled) return

        val pkgName = sbn.packageName ?: return
        // Abaikan notifikasi dari aplikasi sendiri
        if (pkgName == applicationContext.packageName) {
            return
        }

        // Abaikan mutlak aplikasi chat & pesan instan (WhatsApp, Telegram, SMS Messenger, dll)
        val blacklistedPackages = setOf(
            "com.whatsapp",
            "com.whatsapp.w4b",
            "org.telegram.messenger",
            "org.thunderdog.challegram",
            "com.facebook.orca",
            "com.instagram.android",
            "com.google.android.apps.messaging",
            "com.android.mms",
            "com.samsung.android.messaging",
            "jp.naver.line.android",
            "com.tencent.mm"
        )
        if (blacklistedPackages.contains(pkgName) || pkgName.contains("whatsapp", ignoreCase = true) || pkgName.contains("telegram", ignoreCase = true)) {
            return
        }

        val extras: Bundle = sbn.notification.extras ?: return
        val title = (extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: "").trim().take(500)
        val text = (extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: "").trim().take(2000)
        val bigText = (extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString() ?: "").trim().take(2000)
        val subText = (extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString() ?: "").trim().take(500)
        // EXTRA_TEXT_LINES + EXTRA_MESSAGES (audit 14): notifikasi
        // gaya pesan/inbox membawa isi pembayaran di sini, bukan
        // selalu di EXTRA_TEXT.
        val textLines = try {
            extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)
                ?.take(20)?.map { it.toString().trim().take(500) } ?: emptyList()
        } catch (_: Exception) { emptyList() }
        val messageTexts = try {
            @Suppress("DEPRECATION")
            val msgs = extras.getParcelableArray(Notification.EXTRA_MESSAGES)
            msgs?.take(20)?.mapNotNull { parcel ->
                (parcel as? Bundle)?.getCharSequence("text")?.toString()?.trim()?.take(500)
            } ?: emptyList()
        } catch (_: Exception) { emptyList() }

        val textParts = (listOf(title, text, bigText, subText) + textLines + messageTexts)
            .filter { it.isNotEmpty() }.distinct()
        val fullContent = textParts.joinToString(" • ")

        if (fullContent.isEmpty()) return

        val selectedPackages = snapshot.selectedPackages
        val monitorAll = snapshot.monitorAll
        val isWhitelisted = selectedPackages.contains(pkgName)

        val containsFinancialKeywords = containsPaymentKeyword(fullContent)

        // Metode AliJaya: aplikasi pembayaran whitelist (DANA,
        // GoPay, OVO, bank) diteruskan TANPA cek kata kunci —
        // frasa baru seperti "Saldo DANA bertambah" tidak boleh
        // hilang di HP. Klasifikasi promo/chat/uang masuk satu
        // pintu di server. Kata kunci hanya untuk monitor-all
        // aplikasi di luar whitelist.
        if (!isWhitelisted && !monitorAll) return
        if (!isWhitelisted && !containsFinancialKeywords) return
        if ((sbn.notification.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return

        // Hindari duplikasi spam: jika notifikasi hanya berupa update progres atau terlalu pendek
        if (fullContent.length < 5) return

        val serviceName = mapPackageToServiceName(pkgName)
        val timeStr = SimpleDateFormat("HH:mm:ss", Locale("id", "ID")).format(Date())

        // Dedupe isi+nominal+jendela 15 menit (audit 13 #16):
        // repost ID/key baru tetap dobel; pembayaran sah berulang
        // sesudah jendela tetap bisa masuk.
        val amountValue = Regex("(?i)rp\\.?\\s*([0-9][0-9.]*)")
            .find(fullContent)?.groupValues?.get(1)?.replace(".", "")?.toLongOrNull() ?: 0L
        val normalizedContent = fullContent.lowercase(Locale.ROOT)
            .replace(Regex("\\s+"), " ").trim()
        // Identitas kejadian = isi + nominal + waktu notifikasi:
        // kirim ulang notifikasi yang sama dedupe, pembayaran
        // sah kedua berteks/nominal identik tetap berangkat ke
        // server (server yang memutuskan review, bukan hilang
        // diam-diam di HP).
        val nowMs0 = System.currentTimeMillis()
        val postTime0 = if (sbn.postTime in (nowMs0 - 7 * 24 * 3600 * 1000L)..(nowMs0 + 5 * 60 * 1000L))
            sbn.postTime else nowMs0
        val dedupeKey = PaymentGatewayPolicy.eventId(
            pkgName, normalizedContent, amountValue, postTime0,
            try { sbn.key ?: "" } catch (_: Exception) { "" })
        val amountHint = Regex("(?i)rp\\s*[\\d.]+").find(fullContent)?.value ?: ""
        val event = CapturedEvent(
            time = timeStr,
            service = serviceName,
            packageName = pkgName.take(160),
            title = serviceName,
            content = if (amountHint.isNotEmpty())
                "Notifikasi pembayaran $amountHint (isi lengkap disembunyikan)"
            else "Notifikasi pembayaran (isi lengkap disembunyikan)",
            status = if (snapshot.canProcess) "Mengirim ke server..."
                else "Tertahan di antrean HP — menunggu admin login lagi, belum dikirim.",
            scope = snapshot.scope
        )
        if (monitorAll && !isWhitelisted) {
            event.status = "⚠️ MONITOR SEMUA AKTIF — notifikasi dari aplikasi di luar daftar pilihan ikut dikirim ke server. Matikan Monitor Semua bila tidak disengaja."
        }
        // Antrean PERSISTEN ditulis (commit) sebelum kirim: proses
        // mati/jaringan putus tidak menghilangkan pembayaran.
        val nowMs = System.currentTimeMillis()
        val postTime = if (sbn.postTime in (nowMs - 7 * 24 * 3600 * 1000L)..(nowMs + 5 * 60 * 1000L))
            sbn.postTime else nowMs
        val queued = QueuedPayment(dedupeKey, serviceName.take(80), pkgName.take(160),
            title, fullContent.take(4000), postTime, 0, 0L)
        if (!enqueuePayment(snapshot, queued, amountValue)) return
        addEvent(event)
        Log.i(TAG, "Captured payment notification from $serviceName")
        scope.launch { processQueue(snapshot, event, dedupeKey) }
    }

    private data class QueuedPayment(
        val eventId: String, val service: String, val pkgName: String,
        val title: String, val content: String, val postTime: Long,
        var attempts: Int, var nextRetryAt: Long,
        /** Berapa kali server menjawab duplicate masih diproses;
         *  terpisah dari attempts gagal (tidak membakar batas). */
        var processingWaits: Int = 0
    )

    // Snapshot scope+base+token+secret di awal (audit 13 #16):
    // ganti akun di tengah tidak mengirim antrean lama dengan
    // kredensial akun baru / menulis hasil ke scope baru.
    private data class Snapshot(
        val scope: String, val base: String, val token: String,
        val secret: String, val customUrl: String,
        val enabled: Boolean = false,
        val selectedPackages: Set<String> = emptySet(),
        val monitorAll: Boolean = false,
        /** false = antrean ditahan utuh (gateway mati/logout/
         *  bukan admin/server kosong), attempts tidak dibakar. */
        val canProcess: Boolean = false
    )
    private fun snapshotOf(session: net.gobes.billing.data.pref.SessionManager): Snapshot {
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        val loggedInAsAdmin = token.isNotBlank() &&
            session.getCustomerIdLong() > 0 && session.isAdmin()
        val enabled = session.isGatewayEnabled()
        // Scope antrean = scope admin pemilik gateway. Saat logout
        // scope tersimpan dipakai agar notifikasi baru tetap masuk
        // antrean yang sama (ditahan), bukan scope akun kosong
        // yang tidak akan pernah dilanjutkan login berikutnya.
        // Scope kanonis: preset publik/ZeroTier server yang sama
        // berbagi antrean yang sama; saat logout scope tersimpan
        // dipakai agar notifikasi baru masuk antrean yang sama
        // (ditahan), bukan scope akun kosong.
        val scope = session.gatewayQueueScopeKey().also {
            if (loggedInAsAdmin && enabled) {
                session.rememberGatewayQueueScope(it, base)
            }
        }
        return Snapshot(
            scope, base, token, session.getGatewaySecret(),
            session.getGatewayCustomUrl(), enabled,
            try { session.getGatewaySelectedPackages() } catch (_: Exception) { emptySet() },
            try { session.isGatewayMonitorAll() } catch (_: Exception) { false },
            PaymentGatewayPolicy.canProcessQueue(
                enabled, loggedInAsAdmin, base.isNotBlank()))
    }

    private fun queuePrefs(scope: String) =
        queuePrefs(applicationContext, scope)

    private fun loadQueue(scope: String): MutableList<QueuedPayment> =
        loadQueue(applicationContext, scope)

    private fun saveQueue(scope: String, items: List<QueuedPayment>): Boolean =
        saveQueue(applicationContext, scope, items)

    private fun enqueuePayment(snapshot: Snapshot, item: QueuedPayment,
                               amountValue: Long = 0L): Boolean =
        synchronized(queueLock) { enqueuePaymentLocked(snapshot, item, amountValue) }

    private fun enqueuePaymentLocked(snapshot: Snapshot, item: QueuedPayment,
                               amountValue: Long = 0L): Boolean {
        val prefs = queuePrefs(snapshot.scope)
        val now = System.currentTimeMillis()
        val editor = prefs.edit()
        for ((k, v) in prefs.all) {
            if (k.startsWith("done_") || k.startsWith("seen_") ||
                k.startsWith("overflow_seen_")) {
                val ts = (v as? Number)?.toLong() ?: 0L
                if (ts > now + 5 * 60 * 1000L ||
                    now - ts > 7 * 24 * 60 * 60 * 1000L) editor.remove(k)
            }
        }
        if (!editor.commit()) return false
        // Jendela dedupe 15 menit dari pertama terlihat.
        val seenAt = prefs.getLong("seen_" + item.eventId, 0L)
        if (seenAt > 0 && now - seenAt < 15 * 60 * 1000L) return false
        val items = loadQueue(snapshot.scope)
        if (items.any { it.eventId == item.eventId }) return false
        if (items.size >= 200) {
            // Overflow IDEMPOTEN per event (audit 14): repost yang
            // sama tidak menggandakan hitungan; daftar tinjau
            // persisten menyimpan event yang belum terantre.
            if (prefs.getLong("overflow_seen_" + item.eventId, 0L) > 0) return false
            val count = minOf(prefs.getInt("overflow_count", 0) + 1, 1_000_000)
            val total = try {
                Math.addExact(prefs.getLong("overflow_amount_total", 0L), amountValue)
            } catch (_: Exception) { Long.MAX_VALUE }
            val reviewRaw = prefs.getString("overflow_review", "[]") ?: "[]"
            val review = try { JSONArray(reviewRaw) } catch (_: Exception) {
                NotificationPolicy.backupCorruptQueue(prefs, "overflow_review", reviewRaw)
                JSONArray()
            }
            // Payload PENUH agar overflow bisa dipromosikan ke
            // antrean saat ruang kosong (audit 15).
            review.put(JSONObject()
                .put("eventId", item.eventId).put("service", item.service)
                .put("pkgName", item.pkgName).put("title", item.title)
                .put("content", item.content).put("postTime", item.postTime)
                .put("amount", amountValue).put("at", now)
                .put("status", "belum_terantre_antrean_penuh"))
            val reviewTrimmed = JSONArray()
            for (i in maxOf(0, review.length() - 200) until review.length()) {
                reviewTrimmed.put(review.get(i))
            }
            val overflowSaved = prefs.edit().putInt("overflow_count", count)
                .putLong("overflow_amount_total", total)
                .putLong("overflow_last_at", now)
                .putLong("overflow_seen_" + item.eventId, now)
                .putString("overflow_review", reviewTrimmed.toString()).commit()
            if (!overflowSaved) return false
            addEvent(CapturedEvent(
                time = SimpleDateFormat("HH:mm:ss", Locale("id", "ID")).format(Date()),
                service = item.service, packageName = item.pkgName,
                title = "Antrean pembayaran penuh",
                content = "Antrean penuh: $count pembayaran belum terantre, total nominal tercatat $total. Periksa koneksi server.",
                status = "⚠️ Antrean pembayaran penuh (200), pembayaran baru diringkas"))
            NotificationPolicy.recordHistory(applicationContext,
                CustomerApplication.sessionManager.getPortalType(),
                "Antrean pembayaran penuh",
                "$count pembayaran belum terantre karena antrean penuh. Periksa koneksi server.")
            Log.w(TAG, "Antrean pembayaran penuh (200); diringkas overflow=$count")
            return false
        }
        items.add(item)
        if (!saveQueue(snapshot.scope, items)) return false
        return prefs.edit().putLong("seen_" + item.eventId, now).commit()
    }

    // Processing PER SCOPE (audit 14): antrean akun lain tidak
    // ikut terkunci; scope yang sama dijadwal ulang, bukan hilang.
    private val processingScopes = java.util.Collections.synchronizedSet(mutableSetOf<String>())
    private val rerunScopes = java.util.Collections.synchronizedSet(mutableSetOf<String>())

    // Jadwal bangun antrean per scope (satu saja, yang paling
    // awal menang) + penghitung tertahan konfigurasi (secret
    // kosong/gagal ambil) untuk backoff HELD tanpa membakar
    // attempts item.
    private val scheduledRetryJobs = mutableMapOf<String, Pair<Long, Job>>()
    private val heldWaitsByScope = mutableMapOf<String, Int>()

    /**
     * Jadwalkan antrean bangun lagi sesudah [delayMs]. Snapshot
     * dibuat ULANG saat jadwal jatuh tempo (bukan snapshot lama
     * saat dijadwalkan): alamat preset terkini (www<->ZeroTier),
     * secret tersinkron, dan token login terbaru yang dipakai,
     * bukan alamat lama sampai gagal 20x. Scope berubah (ganti
     * akun/server) = antrean scope baru yang diproses; antrean
     * lama tetap tertahan sampai admin pemiliknya login lagi
     * dan wakeQueue() membangunkan.
     */
    private fun scheduleQueueRetry(scopeKey: String, delayMs: Long) {
        val fireAt = System.currentTimeMillis() + delayMs
        synchronized(queueLock) {
            val existing = scheduledRetryJobs[scopeKey]
            if (existing != null && existing.first <= fireAt + 1000L &&
                existing.second.isActive) return
            existing?.second?.cancel()
            val job = scope.launch {
                delay(delayMs)
                synchronized(queueLock) {
                    if (scheduledRetryJobs[scopeKey]?.first == fireAt) {
                        scheduledRetryJobs.remove(scopeKey)
                    }
                }
                processQueue(snapshotOf(CustomerApplication.sessionManager))
            }
            scheduledRetryJobs[scopeKey] = fireAt to job
        }
    }

    /** Retry manual daftar gagal batas; UI memakai companion. */
    fun retryFailedManually(): Int =
        retryFailedManually(applicationContext)

    private fun promoteOverflow(scopeKey: String) =
        synchronized(queueLock) { promoteOverflowLocked(scopeKey) }

    private fun promoteOverflowLocked(scopeKey: String) {
        val prefs = queuePrefs(scopeKey)
        val items = loadQueue(scopeKey)
        if (items.size >= 200) return
        val review = try {
            JSONArray(prefs.getString("overflow_review", "[]") ?: "[]")
        } catch (_: Exception) { return }
        if (review.length() == 0) return
        val remaining = JSONArray()
        var promoted = 0
        for (i in 0 until review.length()) {
            val o = review.optJSONObject(i)
            val eventId = net.gobes.billing.util.JsonRows.clean(o, "eventId")
            val content = net.gobes.billing.util.JsonRows.clean(o, "content")
            if (o == null || eventId.isBlank() || content.isBlank() ||
                items.size >= 200 || items.any { it.eventId == eventId }) {
                if (o != null) remaining.put(o)
                continue
            }
            items.add(QueuedPayment(eventId,
                net.gobes.billing.util.JsonRows.clean(o, "service"),
                net.gobes.billing.util.JsonRows.clean(o, "pkgName"),
                net.gobes.billing.util.JsonRows.clean(o, "title"), content,
                net.gobes.billing.util.JsonRows.strictLong(o, "postTime")
                    ?: System.currentTimeMillis(), 0, 0L))
            promoted++
        }
        if (promoted > 0 && saveQueue(scopeKey, items)) {
            prefs.edit().putString("overflow_review", remaining.toString())
                .putInt("overflow_count", remaining.length()).commit()
        }
    }

    private suspend fun processQueue(
        snapshot: Snapshot,
        firstEvent: CapturedEvent? = null,
        firstEventId: String = ""
    ) {
        synchronized(queueLock) {
            if (snapshot.scope in processingScopes) {
                rerunScopes.add(snapshot.scope)
                return
            }
            processingScopes.add(snapshot.scope)
        }
        try {
            // Gerbang tahan: gateway mati/logout/bukan admin =
            // antrean lama tidak diproses dan attempts tidak
            // dibakar; dilanjutkan wakeQueue() sesudah login
            // admin lagi / gateway dihidupkan.
            if (!snapshot.canProcess) return
            migrateLegacyQueues(applicationContext,
                CustomerApplication.sessionManager, snapshot.scope)
            showHeldSummary(snapshot)
            promoteOverflow(snapshot.scope)
            var eventForNext = firstEvent
            var eventForNextId = firstEventId
            // Snapshot aktif diperbarui tiap item: ganti preset
            // www<->ZeroTier / secret tersinkron / login ulang di
            // tengah antrean langsung dipakai item berikut, retry
            // tidak menembak alamat lama sampai gagal 20x.
            var activeSnapshot = snapshot
            while (true) {
                // Logout/ganti akun/gateway dimatikan di tengah
                // antrean: berhenti sebelum item berikut, tanpa
                // membakar attempts item yang belum terkirim.
                val current = snapshotOf(CustomerApplication.sessionManager)
                if (!current.canProcess || current.scope != snapshot.scope) return
                activeSnapshot = current
                val items = loadQueue(snapshot.scope)
                val now = System.currentTimeMillis()
                // Item macet yang masih backoff/gagal batas
                // dilewati; item belakang yang jatuh tempo tetap
                // jalan (tidak head-of-line blocking).
                val dueIdx = PaymentGatewayPolicy.dueIndex(
                    items.map { it.attempts },
                    items.map { it.nextRetryAt }, now)
                val due = if (dueIdx >= 0) items[dueIdx] else null
                if (due == null) {
                    // Gagal 20x ditampilkan sekali per event (#16).
                    val prefs = queuePrefs(snapshot.scope)
                    for (q in items.filter {
                            PaymentGatewayPolicy.isFailedAwaitingManualRetry(it.attempts) }) {
                        if (prefs.getBoolean("failed_surfaced_" + q.eventId, false)) continue
                        prefs.edit().putBoolean("failed_surfaced_" + q.eventId, true).commit()
                        addEvent(CapturedEvent(
                            time = SimpleDateFormat("HH:mm:ss", Locale("id", "ID")).format(Date()),
                            service = q.service, packageName = q.pkgName,
                            title = "Pembayaran gagal terkirim 20 kali",
                            content = "Pembayaran dari ${q.service} gagal terkirim 20 kali dan tetap di antrean HP. Periksa server/secret gateway, lalu tekan Coba lagi di menu Gerbang Pembayaran.",
                            status = "⚠️ Gagal 20 kali, tetap di antrean"))
                        NotificationPolicy.recordHistory(applicationContext,
                            CustomerApplication.sessionManager.getPortalType(),
                            "Pembayaran gagal terkirim 20 kali",
                            "Pembayaran dari ${q.service} tetap di antrean HP. Periksa server/secret gateway, lalu tekan Coba lagi di menu Gerbang Pembayaran.")
                    }
                    val nextAt = items.filter {
                            !PaymentGatewayPolicy.isFailedAwaitingManualRetry(it.attempts) }
                        .minOfOrNull { it.nextRetryAt }
                    if (nextAt != null && nextAt > now) {
                        scheduleQueueRetry(snapshot.scope,
                            (nextAt - now).coerceIn(1000L, 30 * 60 * 1000L))
                    }
                    return
                }
                val event = (if (eventForNextId == due.eventId) eventForNext else null)
                    ?: CapturedEvent(
                    time = SimpleDateFormat("HH:mm:ss", Locale("id", "ID")).format(Date()),
                    service = due.service, packageName = due.pkgName,
                    title = due.service,
                    content = "Notifikasi pembayaran (isi lengkap disembunyikan)",
                    status = "Mengirim ulang dari antrean (percobaan ${due.attempts + 1})..."
                ).also { addEvent(it) }
                eventForNext = null; eventForNextId = ""
                val outcome = sendWebhookPayload(activeSnapshot, due.service, due.pkgName,
                    due.title, due.content, event, due.eventId, due.postTime)
                if (outcome == SendResult.HELD) {
                    // Konfigurasi belum siap (secret kosong/gagal
                    // diambil): item ditahan utuh tanpa membakar
                    // attempts, TETAPI antrean wajib punya jadwal
                    // bangun sendiri (backoff naik) agar sinkron
                    // secret dicoba lagi begitu server/jaringan
                    // pulih — tidak tertahan tanpa jadwal sampai
                    // notifikasi/login berikutnya. Secret yang
                    // tersinkron/preset ganti/login/gateway hidup
                    // membangunkan lebih awal lewat wakeQueue().
                    val waits = synchronized(queueLock) {
                        val w = heldWaitsByScope[snapshot.scope] ?: 0
                        heldWaitsByScope[snapshot.scope] = w + 1
                        w
                    }
                    scheduleQueueRetry(snapshot.scope,
                        PaymentGatewayPolicy.heldRetryDelayMs(waits))
                    return
                }
                // Konfigurasi terbukti siap: backoff HELD direset.
                synchronized(queueLock) {
                    heldWaitsByScope.remove(snapshot.scope)
                }
                val done = outcome == SendResult.DONE
                // Transisi antrean satu lock dengan enqueue/retry.
                val after = synchronized(queueLock) { loadQueue(snapshot.scope) }
                if (done) {
                    val saved = synchronized(queueLock) {
                        after.removeAll { it.eventId == due.eventId }
                        saveQueue(snapshot.scope, after) &&
                            queuePrefs(snapshot.scope).edit()
                                .putLong("done_" + due.eventId, System.currentTimeMillis())
                                .commit()
                    }
                    if (!saved) {
                        // Save gagal: jeda, jangan kirim ulang rapat.
                        scheduleQueueRetry(snapshot.scope, 60_000)
                        return
                    }
                    promoteOverflow(snapshot.scope)
                } else {
                    // Duplicate masih diproses server BUKAN
                    // kegagalan: attempts tidak dibakar (tidak
                    // bisa jatuh ke gagal 20x hanya karena server
                    // lama memproses; dedupe server menjaga tidak
                    // dobel kredit), item dijadwal ulang dengan
                    // jeda naik dan antrean belakang tetap jalan.
                    val duplicateProcessing =
                        outcome == SendResult.CONTINUE
                    val backoffMs = if (duplicateProcessing) {
                        PaymentGatewayPolicy.duplicateProcessingDelayMs(
                            due.processingWaits)
                    } else PaymentGatewayPolicy.retryBackoffMs(due.attempts)
                    val savedAttempts = synchronized(queueLock) {
                        for (q in after) if (q.eventId == due.eventId) {
                            if (duplicateProcessing) {
                                q.attempts = PaymentGatewayPolicy
                                    .attemptsAfterOutcome(q.attempts,
                                        PaymentGatewayPolicy.Outcome
                                            .DUPLICATE_PROCESSING)
                                q.processingWaits += 1
                            } else {
                                q.attempts = PaymentGatewayPolicy
                                    .attemptsAfterOutcome(q.attempts,
                                        PaymentGatewayPolicy.Outcome
                                            .RETRY_STOP)
                            }
                            q.nextRetryAt = System.currentTimeMillis() + backoffMs
                        }
                        saveQueue(snapshot.scope, after)
                    }
                    if (!savedAttempts) {
                        scheduleQueueRetry(snapshot.scope, 60_000)
                        return
                    }
                    if (!duplicateProcessing) {
                        event.status = "⚠️ Belum terkirim — tersimpan di antrean HP, dicoba lagi otomatis (${backoffMs / 1000} detik)."
                    }
                    // Item macet ini dijadwal ulang dengan backoff
                    // lalu antrean LANJUT ke item lain yang jatuh
                    // tempo: satu pembayaran macet tidak menahan
                    // pembayaran belakangnya berjam-jam sampai
                    // sukses/20x (head-of-line blocking). Tiap
                    // item hanya dicoba sekali per putaran karena
                    // nextRetryAt-nya selalu di masa depan; putaran
                    // berakhir di cabang due==null yang menjadwalkan
                    // bangun pada nextRetryAt paling awal.
                    continue
                }
            }
        } finally {
            val rerun = synchronized(queueLock) {
                processingScopes.remove(snapshot.scope)
                rerunScopes.remove(snapshot.scope)
            }
            if (rerun) scope.launch {
                processQueue(snapshotOf(CustomerApplication.sessionManager))
            }
        }
    }

    private fun containsPaymentKeyword(text: String): Boolean {
        val lower = text.lowercase(Locale.ROOT)
        val chatOrInvoiceHints = listOf(
            "bereaksi", "reacted", "membalas", "tagihan manual", "kode bayar qris",
            "rincian tagihan", "portal pelanggan", "silakan scan", "mohon scan",
            "silakan pindai", "mohon pindai", "link login", "link masuk", "pengingat tagihan", "halo pelanggan", "yth. pelanggan",
            "paket internet anda", "sebelum tanggal jatuh tempo"
        )
        if (chatOrInvoiceHints.any { lower.contains(it) }) return false
        // Wajib nominal Rp atau penanda kredit CR: kata "masuk"/
        // "diterima" telanjang terlalu umum (chat/iklan) (audit 14).
        val hasAmount = Regex("(?i)rp\\.?\\s*[0-9]").containsMatchIn(lower)
        val hasCreditMarker = Regex("\\bcr\\b").containsMatchIn(lower)
        if (!hasAmount && !hasCreditMarker) return false
        val outgoingHints = listOf(
            "telah dikirim", "berhasil kirim", "transfer ke", "bayar ke",
            "pembelian", "belanja", "kamu membayar", "transaksi keluar",
            "dikenakan biaya", "pembayaran berhasil", "berhasil bayar",
            "berhasil membayar", "saldo berkurang", "uang keluar",
            "transfer keluar"
        )
        // Frasa masuk SPESIFIK, bukan kata tunggal umum.
        val incomingPhrases = listOf(
            "transfer masuk", "dana masuk", "uang masuk", "pembayaran masuk",
            "pembayaran diterima", "saldo masuk", "saldo bertambah",
            "berhasil top up", "top up berhasil", "topup berhasil",
            "terima uang", "telah diterima dari", "diterima dari",
            "qris berhasil diterima", "pembayaran qris diterima",
            "payment received", "kamu menerima", "berhasil menerima",
            "uang diterima", "masuk ke rekening", "dana diterima",
            "transfer diterima", "saldo kamu bertambah"
        )
        // Generik saldo + nama layanan + bertambah/masuk:
        // "Saldo DANA bertambah Rp...", "Saldo OVO kamu masuk
        // Rp...", "Saldo e-wallet LinkAja ditambahkan Rp...".
        // Daftar frasa persis saja menolak bentuk ini (bug
        // 26 Des 2026). Nominal Rp/CR tetap wajib di atas dan
        // arah keluar kuat tetap menang di bawah; promo
        // bersyarat yang ikut terkirim disaring server
        // (log/review, tidak kredit palsu).
        val saldoServiceIncoming = Regex(
            "\\bsaldo(?:\\s+[a-z0-9-]+){0,3}?\\s+(?:bertambah|masuk|ditambah(?:kan)?)\\b"
        ).containsMatchIn(lower)
        val hasIncoming = incomingPhrases.any { lower.contains(it) } ||
            saldoServiceIncoming ||
            (lower.contains("qris") && (lower.contains("diterima") ||
                lower.contains("masuk") || lower.contains("bertambah") ||
                hasCreditMarker)) ||
            (lower.contains("m-transfer") && hasCreditMarker)
        if (!hasIncoming) return false
        // Keluar menang kecuali frasa masuk spesifik juga ada dan
        // penanda keluarnya hanya "pembayaran berhasil" generik.
        val strongOutgoing = outgoingHints.filter {
            it != "pembayaran berhasil" && it != "berhasil bayar"
        }.any { lower.contains(it) } ||
            Regex("\\bsaldo(?:\\s+[a-z0-9-]+){0,3}?\\s+berkurang\\b")
                .containsMatchIn(lower)
        if (strongOutgoing) return false
        return true
    }

    private fun mapPackageToServiceName(pkg: String): String {
        return when {
            pkg.contains("dana") -> "DANA"
            pkg.contains("gojek") || pkg.contains("gobiz") -> "GOPAY"
            pkg.contains("ovo") -> "OVO"
            pkg.contains("shopee") -> "SHOPEEPAY"
            pkg.contains("bca") -> "BCA"
            pkg.contains("livin") || pkg.contains("mandiri") -> "MANDIRI"
            pkg.contains("brimo") || pkg.contains("bri") -> "BRIMO"
            pkg.contains("bni") -> "BNI"
            pkg.contains("mwallet") || pkg.contains("linkaja") -> "LINKAJA"
            pkg.contains("seabank") -> "SEABANK"
            pkg.contains("jago") -> "JAGO"
            pkg.contains("nobu") -> "NOBU"
            else -> pkg
        }
    }

    /**
     * Ambil webhook_secret dari server yang sedang dikonfigurasi lewat
     * endpoint settings admin yang sama di server upstream Gobes Net maupun
     * GobesNet (GET /api/customer/app/admin/settings, Bearer token admin).
     * Tidak ada secret bawaan/hardcoded di APK: server mengirim
     * secret efektif (settings atau .env MY_WEBHOOK_SECRET) khusus
     * admin utama. Bila server belum punya secret atau token tidak
     * berhak, kembalikan "" dan admin mengisi manual di
     * menu Auto-Payment Gateway (tersimpan lokal per server).
     */
    private fun fetchSecretFromServer(snapshot: Snapshot): String {
        val base = snapshot.base
        val token = snapshot.token
        if (base.isEmpty() || token.isBlank()) return ""
        return try {
            val req = Request.Builder()
                .url("$base/api/customer/app/admin/settings")
                .addHeader("Authorization", "Bearer $token")
                .build()
            httpClient.newCall(req).execute().use { resp ->
                val rawBody = resp.body ?: return ""
                if (rawBody.contentLength() > 256 * 1024) return ""
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(8192)
                rawBody.byteStream().use { input ->
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        if (out.size() + n > 256 * 1024) return ""
                        out.write(buf, 0, n)
                    }
                }
                val root = JSONObject(out.toString(Charsets.UTF_8.name()))
                if (!net.gobes.billing.util.JsonRows.httpSuccess(resp.code, root)) return ""
                val data = root.optJSONObject("data") ?: return ""
                if (!data.has("webhook_secret") || data.isNull("webhook_secret")) return ""
                val synced = data.opt("webhook_secret") as? String ?: return ""
                if (synced != synced.trim() || synced.length > 512 ||
                    synced.any { it.isWhitespace() || it.isISOControl() }) return ""
                // Simpan hanya bila akun masih sama dengan snapshot.
                val session = CustomerApplication.sessionManager
                if (session.accountScopeKey() == snapshot.scope) {
                    session.setGatewaySecret(synced)
                }
                synced
            }
        } catch (e: Exception) {
            Log.w(TAG, "Gagal sinkron secret webhook dari server")
            ""
        }
    }

    private enum class SendResult { DONE, CONTINUE, RETRY_STOP, HELD }

    /** DONE = server sudah memutuskan (cocok/duplicate/review/
     * promo/belum cocok masuk review): item selesai, antrean
     * belakang lanjut. CONTINUE = event sama masih diproses
     * server: backoff item ini, belakang tetap jalan.
     * RETRY_STOP = belum diputuskan (jaringan/auth/server):
     * item ini backoff, antrean lanjut item lain.
     * HELD = konfigurasi belum siap (server/secret kosong):
     * item ditahan utuh tanpa membakar attempts dan antrean
     * dijadwalkan bangun lagi sendiri (heldRetryDelayMs). */
    private fun sendWebhookPayload(
        snapshot: Snapshot,
        service: String,
        pkgName: String,
        title: String,
        content: String,
        event: CapturedEvent,
        dedupeKey: String,
        postTime: Long
    ): SendResult {
        try {
            // Secret hanya ke server terkonfigurasi; URL custom lama
            // yang beda origin dibuang, tidak dipakai.
            val session = CustomerApplication.sessionManager
            if (snapshot.customUrl.isNotEmpty() &&
                session.accountScopeKey() == snapshot.scope) {
                session.setGatewayCustomUrl("")
            }
            val usesConfiguredServer = true
            val baseUrl = snapshot.base
            if (baseUrl.isEmpty()) {
                event.status = "⚠️ Server belum dikonfigurasi"
                event.serverResponse = "Isi alamat server dulu di Konfigurasi Server"
                Log.w(TAG, "Webhook ditahan: server belum dikonfigurasi")
                return SendResult.HELD
            }
            val endpoint = if (baseUrl.endsWith("/api/webhook/v1/payment-notif")) baseUrl else "$baseUrl/api/webhook/v1/payment-notif"

            // Secret hanya dari sinkronisasi server / isian manual admin
            // yang tersimpan lokal; tidak ada fallback hardcoded.
            var secretKey = snapshot.secret
            if (secretKey.isEmpty() && usesConfiguredServer) {
                secretKey = fetchSecretFromServer(snapshot)
                if (secretKey.isNotEmpty() &&
                    session.accountScopeKey() == snapshot.scope) {
                    session.setGatewaySecret(secretKey)
                }
            }
            if (secretKey.isEmpty()) {
                event.status = "⚠️ Kunci rahasia webhook belum tersinkron"
                event.serverResponse = "Buka menu Gerbang Pembayaran Otomatis sebagai admin untuk sinkron secret dari server, atau isi manual"
                Log.w(TAG, "Webhook ditahan: secret belum tersinkron dari server / belum diisi manual")
                return SendResult.HELD
            }

            fun attempt(secret: String): Pair<Int, String> {
                val payload = JSONObject().apply {
                    put("service", service)
                    put("packageName", pkgName)
                    put("app", service)
                    put("secret_key", secret)
                    put("title", title)
                    put("content", content)
                    put("timestamp", postTime)
                    put("event_id", dedupeKey)
                }
                val body = payload.toString().toRequestBody("application/json; charset=utf-8".toMediaType())
                val request = Request.Builder()
                    .url(endpoint)
                    .addHeader("Content-Type", "application/json")
                    .addHeader("x-webhook-token", secret)
                    .addHeader("User-Agent", "GobesNet-Android-Gateway/1.2.0")
                    .post(body)
                    .build()
                return httpClient.newCall(request).execute().use { response ->
                    val rawBody = response.body
                    val text = if (rawBody == null) "" else {
                        val out = java.io.ByteArrayOutputStream()
                        val buf = ByteArray(8192)
                        rawBody.byteStream().use { input ->
                            while (true) {
                                val n = input.read(buf)
                                if (n < 0) break
                                if (out.size() + n > 64 * 1024) break
                                out.write(buf, 0, n)
                            }
                        }
                        out.toString(Charsets.UTF_8.name())
                    }
                    Pair(response.code, text)
                }
            }

            var (respCode, respBody) = attempt(secretKey)

            // Secret di server mungkin baru dirotasi: sinkron ulang sekali
            // lalu coba lagi, hanya untuk endpoint server terkonfigurasi
            // (bukan URL custom manual).
            if ((respCode == 403 || respCode == 401) && usesConfiguredServer) {
                val fresh = fetchSecretFromServer(snapshot)
                if (fresh.isNotEmpty() && fresh != secretKey) {
                    if (session.accountScopeKey() == snapshot.scope) {
                        session.setGatewaySecret(fresh)
                    }
                    val retry = attempt(fresh)
                    respCode = retry.first
                    respBody = retry.second
                }
            }

            val respJson = try { JSONObject(respBody) } catch (_: Exception) { null }
            val parsed = net.gobes.billing.util.JsonRows.strictBoolean(respJson, "parsed")
            val amount = net.gobes.billing.util.JsonRows.strictMoney(respJson, "amount")
            val matchedKeys = listOf(
                "matched_invoice_id", "matched_voucher_order_id",
                "matched_donation_order_id", "matched_topup_request_id"
            )
            val matchedInvalid = matchedKeys.any { k ->
                respJson?.has(k) == true && !respJson.isNull(k) &&
                    net.gobes.billing.util.JsonRows.strictIdLong(respJson, k) == null
            }
            val matchedIds = matchedKeys.mapNotNull { k ->
                if (respJson?.has(k) == true && !respJson.isNull(k))
                    net.gobes.billing.util.JsonRows.strictIdLong(respJson, k) else null
            }.distinct()
            // Satu pintu klasifikasi (PaymentGatewayPolicy):
            // duplicate/review/promo/belum-cocok yang sudah
            // diputuskan server = selesai di HP, bukan gagal
            // palsu dan bukan retry 20x yang menunda antrean.
            val outcome = PaymentGatewayPolicy.classify(
                httpCode = respCode,
                status = net.gobes.billing.util.JsonRows.clean(respJson, "status"),
                duplicate = net.gobes.billing.util.JsonRows.strictBoolean(respJson, "duplicate"),
                review = net.gobes.billing.util.JsonRows.strictBoolean(respJson, "review"),
                parsed = parsed,
                amountPresent = amount != null,
                matchedCount = matchedIds.size,
                matchedInvalid = matchedInvalid)
            when (outcome) {
                PaymentGatewayPolicy.Outcome.MATCHED -> {
                    event.status = "✅ Cocok & Terverifikasi Server"
                    event.serverResponse = "Pembayaran cocok dengan satu transaksi."
                    Log.i(TAG, "Webhook matched one transaction")
                // Suara payment: jam tenang + saklar per akun +
                // klaim bersama tepat-sekali (audit 14).
                val voiceKey = "payment-voice:" + dedupeKey
                if (NotificationPolicy.isSoundEnabled(applicationContext, snapshot.scope) &&
                    NotificationPolicy.claimSound(applicationContext, voiceKey, scope = snapshot.scope)) {
                    val formatted = amount!!.toString()
                        .replace(Regex("(\\d)(?=(\\d{3})+$)")) { it.groupValues[1] + "." }
                    if (NotificationPolicy.inQuietHours()) {
                        // Held IDEMPOTEN per event (audit 15): resend
                        // matched tidak menggandakan hitungan, klaim
                        // suara tidak dilepas.
                        val hp = queuePrefs(snapshot.scope)
                        val heldIds = (hp.getString("payment_held_ids", "") ?: "")
                            .split(",").filter { it.isNotBlank() }.toMutableList()
                        if (dedupeKey !in heldIds) heldIds.add(dedupeKey)
                        hp.edit().putInt("payment_held_count", heldIds.size)
                            .putString("payment_held_ids",
                                heldIds.takeLast(500).joinToString(","))
                            .putLong("payment_held_until", NotificationPolicy.nextMorningMillis())
                            .commit()
                    } else {
                        SoundboxSpeakerHelper.speak(applicationContext,
                            "Pembayaran $service sebesar $formatted rupiah berhasil diterima.",
                            onError = { msg ->
                                if (!msg.startsWith("SUPERSEDED")) {
                                    NotificationPolicy.playRingtoneFallback(applicationContext, critical = false)
                                }
                                NotificationPolicy.releaseClaim(applicationContext, voiceKey, snapshot.scope)
                            })
                    }
                }
                }
                PaymentGatewayPolicy.Outcome.DUPLICATE_DONE -> {
                    event.status = "✅ Sudah Diterima Server Sebelumnya"
                    event.serverResponse = "Event yang sama sudah diproses server; tidak dikredit ulang dan tidak perlu dikirim lagi."
                    Log.i(TAG, "Webhook duplicate already decided by server")
                }
                PaymentGatewayPolicy.Outcome.DUPLICATE_PROCESSING -> {
                    event.status = "⏳ Sedang Diproses Server"
                    event.serverResponse = "Event yang sama masih diproses server; item ini dicoba lagi nanti, antrean belakang tetap jalan."
                    Log.i(TAG, "Webhook duplicate still processing on server")
                    return SendResult.CONTINUE
                }
                PaymentGatewayPolicy.Outcome.REVIEW -> {
                    event.status = "🟡 Masuk Review Admin di Server"
                    event.serverResponse = "Server mencatat notifikasi ini untuk ditinjau admin; tidak dikredit otomatis dan tidak perlu dikirim ulang."
                    Log.i(TAG, "Webhook accepted into server review")
                }
                PaymentGatewayPolicy.Outcome.IGNORED -> {
                    event.status = "⚪ Diabaikan Server (Promo/Chat)"
                    event.serverResponse = "Server mengabaikan notifikasi promo/chat ini dan mencatatnya di Log E-Wallet."
                    Log.i(TAG, "Webhook ignored by server as promo/chat")
                }
                PaymentGatewayPolicy.Outcome.UNMATCHED_REVIEW -> {
                    event.status = "🟡 Diterima Server, Belum Cocok — Review Admin"
                    event.serverResponse = "Nominal terbaca tetapi belum cocok tepat satu transaksi; server sudah mengantre review admin, tidak dikirim ulang dari HP."
                    Log.w(TAG, "Webhook processed without single match; server review queued")
                }
                PaymentGatewayPolicy.Outcome.TERMINAL_REJECT -> {
                    event.status = "❌ Ditolak Server (HTTP $respCode)"
                    event.serverResponse = "Server menolak payload ini secara pasti; item dikeluarkan dari antrean."
                    Log.e(TAG, "Webhook terminally rejected: HTTP $respCode")
                }
                PaymentGatewayPolicy.Outcome.RETRY_STOP -> {
                    event.status = "❌ Belum Terverifikasi (HTTP $respCode)"
                    event.serverResponse = "Respons server belum membuktikan pembayaran cocok."
                    Log.e(TAG, "Webhook not verified: HTTP $respCode")
                    return SendResult.RETRY_STOP
                }
            }
            return SendResult.DONE
        } catch (e: Exception) {
            event.status = "⚠️ Koneksi Gagal"
            event.serverResponse = "Koneksi ke server terkonfigurasi gagal."
            Log.e(TAG, "Failed to send webhook")
            return SendResult.RETRY_STOP
        }
    }

}

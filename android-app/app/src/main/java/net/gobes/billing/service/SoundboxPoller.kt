package net.gobes.billing.service

import android.content.Context
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.gobes.billing.CustomerApplication
import net.gobes.billing.data.pref.SessionManager
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Polling event Soundbox Kasir dari server billing (endpoint yang sama
 * dengan web admin: GET /admin/api/soundbox/poll?afterId=...).
 * Event mencakup pembayaran sukses, error, dan peringatan brute force
 * (security_alert). Tepat sekali per kejadian: lastSeenId disimpan
 * persisten, event lama saat pertama jalan tidak dibunyikan.
 */
object SoundboxPoller {
    private const val TAG = "SoundboxPoller"
    private var job: Job? = null
    private val scope = CoroutineScope(Dispatchers.IO)
    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .followRedirects(false)
        .build()
    private val speechQueue = ArrayDeque<Pair<String, Boolean>>()
    private var speaking = false

    /** Login sesi web admin/kasir agar cookie bisa dipakai polling. */
    suspend fun fetchWebSessionCookie(baseUrl: String, username: String, password: String): String {
        return withContext(Dispatchers.IO) {
            try {
                val body = FormBody.Builder()
                    .add("username", username)
                    .add("password", password)
                    .build()
                val req = Request.Builder()
                    .url(baseUrl.trimEnd('/') + "/admin/login")
                    .post(body)
                    .build()
                client.newCall(req).execute().use { resp ->
                    val location = resp.header("Location") ?: ""
                    // Sukses = redirect ke /admin (bukan kembali ke /admin/login)
                    if (resp.code in 300..399 && !location.contains("/admin/login")) {
                        resp.headers("Set-Cookie")
                            .map { it.substringBefore(';') }
                            .filter { it.contains('=') }
                            .joinToString("; ")
                    } else ""
                }
            } catch (e: Exception) {
                Log.w(TAG, "Web session login gagal: ${e.message}")
                ""
            }
        }
    }

    fun start(context: Context) {
        if (job?.isActive == true) return
        val appContext = context.applicationContext
        job = scope.launch {
            var initialized = CustomerApplication.sessionManager.getSoundboxLastSeenId() > 0
            var initializedScope = CustomerApplication.sessionManager.accountScopeKey()
            while (isActive) {
                try {
                    val session = CustomerApplication.sessionManager
                    // Ganti akun/server: baseline ulang, jangan bunyikan
                    // event lama akun baru dan jangan warisi posisi lama.
                    if (session.accountScopeKey() != initializedScope) {
                        initializedScope = session.accountScopeKey()
                        initialized = session.getSoundboxLastSeenId() > 0
                        ticketInitialized = false
                        ticketScope = initializedScope
                    }
                    val role = session.getPortalType()
                    val cookie = session.getWebSessionCookie()
                    val base = session.getServerBaseUrl().trimEnd('/')
                    // Endpoint tiket admin-only: teknisi tidak boleh
                    // polling ke sini (selalu 401). Notifikasi tiket
                    // teknisi lewat AdminNotifyPoller.
                    if (role == SessionManager.PORTAL_ADMIN && base.isNotBlank()) {
                        pollTickets(appContext, base)
                    }
                    if ((role == SessionManager.PORTAL_ADMIN) && cookie.isNotBlank() && base.isNotBlank()) {
                        val afterId = session.getSoundboxLastSeenId()
                        val req = Request.Builder()
                            .url("$base/admin/api/soundbox/poll?afterId=$afterId")
                            .addHeader("Cookie", cookie)
                            .addHeader("Accept", "application/json")
                            .build()
                        client.newCall(req).execute().use { resp ->
                            if (resp.isSuccessful) {
                                val json = JSONObject(resp.body?.string() ?: "{}")
                                val events = if (json.has("success") && !json.optBoolean("success", false))
                                    null else json.optJSONArray("events")
                                if (events != null) {
                                    var maxId = afterId
                                    val fresh = mutableListOf<Triple<Long, String, Boolean>>()
                                    for (i in 0 until events.length()) {
                                        val ev = events.optJSONObject(i) ?: continue
                                        val id = ev.optLong("id", 0)
                                        if (id > maxId) maxId = id
                                        if (id > afterId) {
                                            val speech = ev.optString("speech_text", "").trim()
                                            val critical = ev.optString("type", "") == "security_alert"
                                            if (speech.isNotBlank()) fresh.add(Triple(id, speech, critical))
                                        }
                                    }
                                    if (maxId > afterId) session.saveSoundboxLastSeenId(maxId)
                                    // Poll pertama: catat saja, jangan bunyikan event lama
                                    if (initialized && session.isSoundboxSpeakerEnabled()) {
                                        fresh.sortedBy { it.first }.forEach { enqueueSpeech(appContext, it.second, it.third) }
                                    }
                                    initialized = true
                                }
                            } else {
                                Log.w(TAG, "Poll soundbox HTTP ${resp.code}")
                            }
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Poll soundbox gagal: ${e.message}")
                }
                delay(3500)
            }
        }
    }

    private var ticketInitialized = false
    private var ticketScope = ""
    private fun pollTickets(context: Context, base: String) {
        try {
            val session = CustomerApplication.sessionManager
            if (session.accountScopeKey() != ticketScope) {
                ticketScope = session.accountScopeKey()
                ticketInitialized = false
            }
            val token = session.getAuthToken()
            if (token.isBlank()) return
            val req = Request.Builder().url("$base/api/customer/app/admin/tickets")
                .addHeader("Authorization", "Bearer $token").addHeader("Accept", "application/json").build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) { Log.w(TAG, "Poll tiket HTTP ${resp.code}"); return }
                val json = JSONObject(resp.body?.string() ?: "{}")
                if (!json.optBoolean("success", false)) {
                    Log.w(TAG, "Poll tiket ditolak server"); return
                }
                val arr = json.optJSONObject("data")?.optJSONArray("tickets") ?: json.optJSONArray("data") ?: return
                val afterId = session.getTicketLastSeenId()
                var maxId = afterId
                val fresh = mutableListOf<Pair<Long, String>>()
                for (i in 0 until arr.length()) {
                    val t = arr.optJSONObject(i) ?: continue
                    val id = t.optLong("id", 0)
                    if (id > maxId) maxId = id
                    if (id > afterId && ticketInitialized) {
                        val name = t.optString("customer_name", "Pelanggan")
                        val subj = t.optString("subject", "")
                        val msg = t.optString("message", "")
                        val time = t.optString("created_at", "")
                        fresh.add(id to "Tiket gangguan baru. Pelanggan $name. Keluhan: $subj $msg. Waktu $time.")
                    }
                }
                if (maxId > afterId) session.saveTicketLastSeenId(maxId)
                ticketInitialized = true
                if (session.isSoundboxSpeakerEnabled()) fresh.sortedBy { it.first }.forEach { enqueueSpeech(context, it.second) }
            }
        } catch (e: Exception) { Log.w(TAG, "Poll tiket gagal: ${e.message}") }
    }

    fun stop() {
        job?.cancel()
        job = null
    }

    @Synchronized
    private fun enqueueSpeech(context: Context, text: String, critical: Boolean = false) {
        // Kritis (brute force) antre paling depan.
        if (critical) speechQueue.addFirst(text to true) else speechQueue.addLast(text to false)
        if (!speaking) speakNext(context)
    }

    @Synchronized
    private fun speakNext(context: Context) {
        val next = speechQueue.removeFirstOrNull()
        if (next == null) {
            speaking = false
            return
        }
        speaking = true
        val settled = java.util.concurrent.atomic.AtomicBoolean(false)
        fun advance() { if (settled.compareAndSet(false, true)) speakNext(context) }
        scope.launch(Dispatchers.Main) {
            SoundboxSpeakerHelper.speak(context, next.first, withChime = true, critical = next.second,
                onComplete = { advance() }, onError = { advance() })
        }
    }
}

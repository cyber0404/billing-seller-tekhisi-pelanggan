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
    private val speechQueue = ArrayDeque<String>()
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
            while (isActive) {
                try {
                    val session = CustomerApplication.sessionManager
                    val role = session.getPortalType()
                    val cookie = session.getWebSessionCookie()
                    val base = session.getServerBaseUrl().trimEnd('/')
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
                                val events = json.optJSONArray("events")
                                if (events != null) {
                                    var maxId = afterId
                                    val fresh = mutableListOf<Pair<Long, String>>()
                                    for (i in 0 until events.length()) {
                                        val ev = events.optJSONObject(i) ?: continue
                                        val id = ev.optLong("id", 0)
                                        if (id > maxId) maxId = id
                                        if (id > afterId) {
                                            val speech = ev.optString("speech_text", "").trim()
                                            if (speech.isNotBlank()) fresh.add(id to speech)
                                        }
                                    }
                                    if (maxId > afterId) session.saveSoundboxLastSeenId(maxId)
                                    // Poll pertama: catat saja, jangan bunyikan event lama
                                    if (initialized && session.isSoundboxSpeakerEnabled()) {
                                        fresh.sortedBy { it.first }.forEach { enqueueSpeech(appContext, it.second) }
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

    fun stop() {
        job?.cancel()
        job = null
    }

    @Synchronized
    private fun enqueueSpeech(context: Context, text: String) {
        speechQueue.addLast(text)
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
        scope.launch(Dispatchers.Main) {
            SoundboxSpeakerHelper.speak(context, next, withChime = true) {
                speakNext(context)
            }
        }
    }
}

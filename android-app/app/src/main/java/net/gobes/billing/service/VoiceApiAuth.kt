package net.gobes.billing.service

import android.util.Log
import net.gobes.billing.data.pref.SessionManager
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

/**
 * Autentikasi Voice AI (Asisten AI + TTS server) melawan server billing
 * asli/kompatibel, tanpa mengubah server.
 *
 * Server (requireVoiceApiAuth / requireAdminOrVoiceToken) hanya menerima:
 *  1. sesi web admin/kasir (cookie hasil login /admin/login), atau
 *  2. token yang sama persis dengan settings `voice_api_token` server.
 * Token bawaan lama di APK tidak cocok bila settings server kosong/berbeda,
 * sehingga jalur utama APK adalah cookie sesi web admin yang sudah disimpan
 * saat login (SessionManager.getWebSessionCookie, pola SoundboxPoller).
 * Token bawaan hanya fallback terakhir, dan digantikan token hasil
 * sinkronisasi settings bila server mengekspos `voice_api_token` lewat
 * GET /api/customer/app/admin/settings (pola webhook_secret).
 */
object VoiceApiAuth {
    private const val TAG = "VoiceApiAuth"

    /** Fallback terakhir bila cookie tidak ada dan token belum tersinkron. */
    const val FALLBACK_TOKEN = "alijaya-voice-ai-2026"

    /** Token voice yang dipakai: hasil sinkronisasi server, else fallback. */
    fun effectiveToken(session: SessionManager): String =
        session.getVoiceApiToken().trim().ifEmpty { FALLBACK_TOKEN }

    /**
     * Sinkron ulang token dari settings server terkonfigurasi. Hanya
     * menyimpan bila field `voice_api_token` tersedia dan tidak kosong;
     * server yang tidak mengekspos field itu (settings kosong) tidak
     * mengosongkan token lokal. Mengembalikan token tersinkron atau "".
     */
    fun syncTokenFromSettings(
        client: OkHttpClient,
        baseUrl: String,
        session: SessionManager
    ): String {
        val base = baseUrl.trimEnd('/')
        val authToken = session.getAuthToken().trim()
        if (base.isEmpty() || authToken.isEmpty()) return ""
        return try {
            val builder = Request.Builder()
                .url("$base/api/customer/app/admin/settings")
                .addHeader("Authorization", "Bearer $authToken")
                .addHeader("Accept", "application/json")
            val cookie = session.getWebSessionCookie().trim()
            if (cookie.isNotEmpty()) builder.addHeader("Cookie", cookie)
            client.newCall(builder.build()).execute().use { resp ->
                if (!resp.isSuccessful) return ""
                val body = resp.body?.string() ?: return ""
                val synced = JSONObject(body).optJSONObject("data")
                    ?.optString("voice_api_token", "")?.trim() ?: ""
                if (synced.isNotEmpty()) {
                    session.saveVoiceApiToken(synced)
                    Log.i(TAG, "Token Voice AI tersinkron dari settings server")
                }
                synced
            }
        } catch (e: Exception) {
            Log.w(TAG, "Sinkron token Voice AI gagal: ${e.message}")
            ""
        }
    }
}

package net.gobes.billing.service

import net.gobes.billing.data.pref.SessionManager
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

/** Token Voice AI hanya dari sinkronisasi settings server, tanpa token bawaan. */
object VoiceApiAuth {
    fun effectiveToken(session: SessionManager): String = session.getVoiceApiToken().trim()

    fun syncTokenFromSettings(client: OkHttpClient, baseUrl: String, session: SessionManager): String {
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
                if (synced.isNotEmpty()) session.saveVoiceApiToken(synced)
                synced
            }
        } catch (_: Exception) { "" }
    }
}

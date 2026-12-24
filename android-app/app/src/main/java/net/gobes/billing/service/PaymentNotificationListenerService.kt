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
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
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
            var serverResponse: String = ""
        )

        fun addEvent(event: CapturedEvent) {
            recentCapturedEvents.add(event)
            while (recentCapturedEvents.size > 30) {
                recentCapturedEvents.poll()
            }
        }
    }

    private val scope = CoroutineScope(Dispatchers.IO)
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    override fun onListenerConnected() {
        super.onListenerConnected()
        Log.i(TAG, "NotificationListenerService Connected & Ready.")
        try {
            SoundboxSpeakerHelper.init(applicationContext)
        } catch (_: Exception) {}
    }

    override fun onListenerDisconnected() {
        super.onListenerDisconnected()
        Log.w(TAG, "NotificationListenerService Disconnected.")
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        super.onNotificationPosted(sbn)
        if (sbn == null) return

        val session = CustomerApplication.sessionManager
        // Hanya proses jika fitur gateway diaktifkan oleh Admin
        if (!session.isGatewayEnabled()) {
            return
        }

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
        val title = (extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: "").trim()
        val text = (extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: "").trim()
        val bigText = (extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString() ?: "").trim()
        val subText = (extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString() ?: "").trim()

        // Gabungkan semua teks relevan
        val textParts = listOf(title, text, bigText, subText).filter { it.isNotEmpty() }.distinct()
        val fullContent = textParts.joinToString(" • ")

        if (fullContent.isEmpty()) return

        val selectedPackages = session.getGatewaySelectedPackages()
        val monitorAll = session.isGatewayMonitorAll()
        val isWhitelisted = selectedPackages.contains(pkgName)

        val containsFinancialKeywords = containsPaymentKeyword(fullContent)

        // Harus memenuhi syarat: masuk daftar whitelist ATAU (monitor all & ada keyword pembayaran) ATAU (belum ada package terpilih & ada keyword pembayaran)
        if (!isWhitelisted && !(monitorAll && containsFinancialKeywords) && !(selectedPackages.isEmpty() && containsFinancialKeywords)) {
            return
        }

        // Hindari duplikasi spam: jika notifikasi hanya berupa update progres atau terlalu pendek
        if (fullContent.length < 5) return

        val serviceName = mapPackageToServiceName(pkgName)
        val timeStr = SimpleDateFormat("HH:mm:ss", Locale("id", "ID")).format(Date())

        val event = CapturedEvent(
            time = timeStr,
            service = serviceName,
            packageName = pkgName,
            title = title,
            content = fullContent,
            status = "Mengirim ke server..."
        )
        addEvent(event)

        Log.i(TAG, "Captured payment notification: [$serviceName] $fullContent")

        // Kirim ke server backend
        scope.launch {
            sendWebhookPayload(session, serviceName, pkgName, title, fullContent, event)
        }
    }

    private fun containsPaymentKeyword(text: String): Boolean {
        val lower = text.lowercase(Locale.ROOT)

        // Deteksi dan abaikan chat/reaksi pesan/kutipan tagihan
        val chatOrInvoiceHints = listOf(
            "bereaksi", "reacted", "membalas", "tagihan manual", "kode bayar qris",
            "rincian tagihan", "portal pelanggan", "silakan scan", "mohon scan",
            "link login", "pengingat tagihan", "halo pelanggan", "yth. pelanggan",
            "paket internet anda", "sebelum tanggal jatuh tempo"
        )
        if (chatOrInvoiceHints.any { lower.contains(it) }) {
            return false
        }

        val outgoingHints = listOf(
            "telah dikirim", "berhasil kirim", "transfer ke", "bayar ke",
            "pembelian", "belanja", "kamu membayar", "transaksi keluar", "dikenakan biaya"
        )
        val isIncomingOverride = lower.contains("diterima") ||
            lower.contains("masuk") ||
            lower.contains("kamu menerima") ||
            lower.contains("berhasil menerima") ||
            lower.contains("terima transfer") ||
            lower.contains("pembayaran berhasil diterima")

        val hasOutbound = outgoingHints.any {
            if (isIncomingOverride && (it == "pembayaran berhasil" || it == "berhasil bayar")) false
            else lower.contains(it)
        }
        if (hasOutbound) return false

        val keywords = listOf(
            "transfer masuk", "dana masuk", "uang masuk", "pembayaran masuk",
            "pembayaran diterima", "saldo masuk", "saldo bertambah", "berhasil top up",
            "top up berhasil", "topup berhasil", "terima uang", "telah diterima dari",
            "diterima dari", "qris berhasil", "qris sukses", "qr berhasil", "qr sukses",
            "payment received", "kamu menerima", "berhasil menerima", "uang diterima",
            "diterima", "berhasil diterima", "kamu dapat", "kamu dapet", "masuk ke rekening",
            "masuk"
        )
        val hasInboundKeyword = keywords.any { lower.contains(it) }

        val hasQrisInbound = lower.contains("qris") && (
            lower.contains("masuk") || lower.contains("diterima") || lower.contains("sukses") ||
            lower.contains("berhasil") || lower.contains("payment") || lower.contains("transaksi") ||
            lower.contains("rp") || lower.contains("cr") || lower.contains("dana") || lower.contains("uang")
        )

        val hasBcaInbound = lower.contains("m-transfer") && (lower.contains("cr") || lower.contains("qris"))

        return hasInboundKeyword || hasQrisInbound || hasBcaInbound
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
     * Tidak ada secret bawaan/hardcoded di APK: bila server belum punya
     * secret di settings (mis. hanya diatur lewat .env MY_WEBHOOK_SECRET)
     * atau token tidak berhak, kembalikan "" dan admin mengisi manual di
     * menu Auto-Payment Gateway (tersimpan lokal per server).
     */
    private fun fetchSecretFromServer(
        session: net.gobes.billing.data.pref.SessionManager
    ): String {
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isEmpty() || token.isBlank()) return ""
        return try {
            val req = Request.Builder()
                .url("$base/api/customer/app/admin/settings")
                .addHeader("Authorization", "Bearer $token")
                .build()
            httpClient.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return ""
                val body = resp.body?.string() ?: return ""
                JSONObject(body).optJSONObject("data")
                    ?.optString("webhook_secret", "")?.trim() ?: ""
            }
        } catch (e: Exception) {
            Log.w(TAG, "Gagal sinkron secret webhook dari server: ${e.message}")
            ""
        }
    }

    private fun sendWebhookPayload(
        session: net.gobes.billing.data.pref.SessionManager,
        service: String,
        pkgName: String,
        title: String,
        content: String,
        event: CapturedEvent
    ) {
        try {
            val customUrl = session.getGatewayCustomUrl()
            val usesConfiguredServer = customUrl.isEmpty()
            val baseUrl = if (customUrl.isNotEmpty()) customUrl else session.getServerBaseUrl().trimEnd('/')
            if (baseUrl.isEmpty()) {
                event.status = "⚠️ Server belum dikonfigurasi"
                event.serverResponse = "Isi alamat server dulu di Konfigurasi Server"
                Log.w(TAG, "Webhook dibatalkan: server belum dikonfigurasi")
                return
            }
            val endpoint = if (baseUrl.endsWith("/api/webhook/v1/payment-notif")) baseUrl else "$baseUrl/api/webhook/v1/payment-notif"

            // Secret hanya dari sinkronisasi server / isian manual admin
            // yang tersimpan lokal; tidak ada fallback hardcoded.
            var secretKey = session.getGatewaySecret().trim()
            if (secretKey.isEmpty() && usesConfiguredServer) {
                secretKey = fetchSecretFromServer(session)
                if (secretKey.isNotEmpty()) session.setGatewaySecret(secretKey)
            }
            if (secretKey.isEmpty()) {
                event.status = "⚠️ Secret webhook belum tersinkron"
                event.serverResponse = "Buka menu Auto-Payment Gateway sebagai admin untuk sinkron secret dari server, atau isi manual"
                Log.w(TAG, "Webhook dibatalkan: secret belum tersinkron dari server / belum diisi manual")
                return
            }

            fun attempt(secret: String): Pair<Int, String> {
                val payload = JSONObject().apply {
                    put("service", service)
                    put("packageName", pkgName)
                    put("app", service)
                    put("secret_key", secret)
                    put("title", title)
                    put("content", content)
                    put("timestamp", System.currentTimeMillis())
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
                    Pair(response.code, response.body?.string() ?: "")
                }
            }

            var (respCode, respBody) = attempt(secretKey)

            // Secret di server mungkin baru dirotasi: sinkron ulang sekali
            // lalu coba lagi, hanya untuk endpoint server terkonfigurasi
            // (bukan URL custom manual).
            if (respCode == 403 && usesConfiguredServer) {
                val fresh = fetchSecretFromServer(session)
                if (fresh.isNotEmpty() && fresh != secretKey) {
                    session.setGatewaySecret(fresh)
                    val retry = attempt(fresh)
                    respCode = retry.first
                    respBody = retry.second
                }
            }

            if (respCode in 200..299) {
                event.status = "✅ Sukses (HTTP $respCode)"
                event.serverResponse = respBody.take(150)
                Log.i(TAG, "Webhook dispatched successfully: HTTP $respCode - $respBody")

                if (session.isSoundboxSpeakerEnabled()) {
                    var spoken = "Pembayaran $service berhasil diterima."
                    try {
                        val respJson = JSONObject(respBody)
                        val amt = respJson.optInt("amount", 0)
                        if (amt > 0) {
                            val formatted = amt.toString()
                                .replace(Regex("(\\d)(?=(\\d{3})+$)")) { it.groupValues[1] + "." }
                            spoken = "Pembayaran $service sebesar $formatted rupiah berhasil diterima."
                        }
                    } catch (_: Exception) {}
                    SoundboxSpeakerHelper.speak(applicationContext, spoken)
                }
            } else {
                event.status = "❌ Gagal (HTTP $respCode)"
                event.serverResponse = respBody.take(150)
                Log.e(TAG, "Webhook server error: HTTP $respCode - $respBody")
            }
        } catch (e: Exception) {
            event.status = "⚠️ Error Koneksi"
            event.serverResponse = e.message ?: "Network error"
            Log.e(TAG, "Failed to send webhook: ${e.message}", e)
        }
    }

}

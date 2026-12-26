package net.gobes.billing.util

import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.concurrent.TimeUnit

/**
 * Fetch status absensi (kasir/teknisi/kolektor) yang jujur.
 *
 * Akar layar "Absensi gagal dimuat: server tidak menjawab" 27 Des:
 * fragmen membuang HTTP code + body pesan server untuk semua
 * respons non-2xx dan semua exception, jadi 401 sesi berakhir,
 * 404, 500, timeout, dan alamat ZeroTier/LAN tak terjangkau
 * semuanya tampil sama, dan tarik-muat-ulang tidak pernah
 * menyembuhkan 401. Dashboard sudah punya kebijakan jujur +
 * fallback alamat publik (DashboardFetchPolicy); absensi belum.
 *
 * Di sini: body dibaca apa pun statusnya, sebab diklasifikasikan,
 * percobaan kedua maksimal sekali mengikuti DashboardFetchPolicy
 * (LAN/ZeroTier gagal jaringan -> server sama lewat www.gobes.my.id;
 * 5xx -> base sama; 401/4xx tidak di-retry).
 */
object AttendanceFetch {
    const val TIMEOUT_SECONDS = 15L

    data class Result(val json: JSONObject?, val errorMessage: String?)

    fun fetch(base: String, path: String, token: String): Result {
        var currentBase = base.trim().trimEnd('/')
        var lastFailure: DashboardFetchPolicy.Failure? = null
        var fallbackTried = false
        repeat(DashboardFetchPolicy.MAX_ATTEMPTS) { attempt ->
            val outcome = tryOnce(currentBase, path, token)
            if (outcome.json != null) return Result(outcome.json, null)
            val failure = outcome.failure
                ?: return Result(null, "status absen belum terbaca.")
            lastFailure = failure
            if (attempt == DashboardFetchPolicy.MAX_ATTEMPTS - 1) {
                return Result(null, message(failure, fallbackTried))
            }
            val next = DashboardFetchPolicy.retryBase(currentBase, failure)
                ?: return Result(null, message(failure, fallbackTried))
            if (next == DashboardFetchPolicy.PUBLIC_BASE &&
                currentBase != DashboardFetchPolicy.PUBLIC_BASE) fallbackTried = true
            currentBase = next
        }
        return Result(null, message(
            lastFailure ?: DashboardFetchPolicy.Failure(
                DashboardFetchPolicy.Kind.NETWORK), fallbackTried))
    }

    private data class Once(
        val json: JSONObject?,
        val failure: DashboardFetchPolicy.Failure?
    )

    private fun tryOnce(base: String, path: String, token: String): Once {
        if (base.isBlank()) {
            return Once(null, DashboardFetchPolicy.Failure(
                DashboardFetchPolicy.Kind.CONFIG))
        }
        return try {
            val client = OkHttpClient.Builder()
                .connectTimeout(TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .readTimeout(TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .callTimeout(TIMEOUT_SECONDS + 5, TimeUnit.SECONDS)
                .build()
            val req = Request.Builder().url("$base$path")
                .addHeader("Authorization", "Bearer $token").build()
            client.newCall(req).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                val json = try {
                    if (body.isBlank()) null else JSONObject(body)
                } catch (_: Exception) { null }
                when {
                    resp.isSuccessful && json != null &&
                        JsonRows.successTrue(json) -> Once(json, null)
                    resp.code == 401 -> Once(null,
                        DashboardFetchPolicy.Failure(
                            DashboardFetchPolicy.Kind.SESSION, 401,
                            JsonRows.clean(json, "message")))
                    !resp.isSuccessful -> Once(null,
                        DashboardFetchPolicy.Failure(
                            DashboardFetchPolicy.Kind.HTTP, resp.code,
                            JsonRows.clean(json, "message")))
                    json == null -> Once(null,
                        DashboardFetchPolicy.Failure(
                            DashboardFetchPolicy.Kind.PARSE, resp.code))
                    else -> Once(null,
                        DashboardFetchPolicy.Failure(
                            DashboardFetchPolicy.Kind.HTTP, resp.code,
                            JsonRows.clean(json, "message")))
                }
            }
        } catch (e: SocketTimeoutException) {
            Once(null, DashboardFetchPolicy.Failure(
                DashboardFetchPolicy.Kind.TIMEOUT))
        } catch (e: IllegalArgumentException) {
            Once(null, DashboardFetchPolicy.Failure(
                DashboardFetchPolicy.Kind.CONFIG))
        } catch (e: IOException) {
            // OkHttp membungkus timeout baca sebagai IOException
            // "timeout" di sebagian versi Android.
            val timeout = e.message?.contains("timeout", true) == true
            Once(null, DashboardFetchPolicy.Failure(
                if (timeout) DashboardFetchPolicy.Kind.TIMEOUT
                else DashboardFetchPolicy.Kind.NETWORK))
        } catch (_: Exception) {
            Once(null, DashboardFetchPolicy.Failure(
                DashboardFetchPolicy.Kind.NETWORK))
        }
    }

    fun message(
        failure: DashboardFetchPolicy.Failure,
        fallbackTried: Boolean = false
    ): String {
        val server = DashboardFetchPolicy.cleanServerMessage(
            failure.serverMessage)
        val suffix = if (server != null) " Pesan server: $server" else ""
        val both = if (fallbackTried)
            " Alamat lokal dan alamat publik www.gobes.my.id sama-sama gagal."
            else ""
        return when (failure.kind) {
            DashboardFetchPolicy.Kind.SESSION ->
                "sesi berakhir (HTTP 401). Keluar lalu login ulang; " +
                    "tarik-muat-ulang tidak akan berhasil.$suffix"
            DashboardFetchPolicy.Kind.HTTP ->
                "server menjawab HTTP ${failure.httpCode ?: "?"}." +
                    "$suffix Tarik atau pencet Coba Muat Lagi."
            DashboardFetchPolicy.Kind.TIMEOUT ->
                "server tidak menjawab dalam $TIMEOUT_SECONDS detik " +
                    "(timeout).$both Periksa koneksi, lalu coba lagi."
            DashboardFetchPolicy.Kind.NETWORK ->
                "tidak bisa terhubung ke server (jaringan).$both " +
                    "Periksa koneksi, lalu coba lagi."
            DashboardFetchPolicy.Kind.PARSE ->
                "jawaban server tidak terbaca (format data). " +
                    "Coba lagi; bila berulang, perbarui aplikasi/server."
            DashboardFetchPolicy.Kind.CONFIG ->
                "alamat server belum diatur/tidak valid. " +
                    "Periksa pengaturan server."
        }
    }
}

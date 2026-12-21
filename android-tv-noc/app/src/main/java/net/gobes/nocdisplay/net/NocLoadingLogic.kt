package net.gobes.nocdisplay.net

import java.net.URI

/** Logika murni loading wallboard agar timeout/retry bisa diuji. */
object NocLoadingLogic {
    const val LOCAL_PROBE_TIMEOUT_MS = 1_200
    const val PUBLIC_PROBE_TIMEOUT_MS = 2_500
    const val PAGE_TIMEOUT_MS = 20_000L
    const val DATA_READY_TIMEOUT_MS = 12_000L
    /** Batas menunggu data terkonfirmasi untuk jadwal cek update. */
    const val DATA_CONFIRM_TIMEOUT_MS = 90_000L
    /** Tombol/remote Coba Lagi tidak boleh spam memuat ulang. */
    const val MANUAL_RETRY_MIN_INTERVAL_MS = 3_000L

    data class Endpoint(val host: String, val port: Int, val secure: Boolean)

    fun endpoint(url: String): Endpoint? = try {
        val uri = URI(url.trim())
        val host = uri.host ?: return null
        val secure = "https".equals(uri.scheme, ignoreCase = true)
        val port = when {
            uri.port > 0 -> uri.port
            secure -> 443
            else -> 80
        }
        Endpoint(host, port, secure)
    } catch (_: Exception) {
        null
    }

    fun probeTimeoutMs(url: String): Int =
        if (NocServerLogic.isLocal(url) || endpoint(url)?.secure == false) {
            LOCAL_PROBE_TIMEOUT_MS
        } else {
            PUBLIC_PROBE_TIMEOUT_MS
        }

    /** Retry tidak membanjiri server/STB: 5, 10, 20, lalu 30 detik. */
    fun retryDelaySeconds(attempt: Int): Int = when {
        attempt <= 1 -> 5
        attempt == 2 -> 10
        attempt == 3 -> 20
        else -> 30
    }

    fun progressPercent(raw: Int): Int = raw.coerceIn(0, 100)

    fun stepLabel(step: Int, serverLabel: String): String = when (step) {
        1 -> "Menghubungkan $serverLabel"
        2 -> "Memuat wallboard"
        3 -> "Menunggu data jaringan pertama"
        else -> "Wallboard siap"
    }

    /** Coba Lagi manual dibatasi; muat pertama (last=0) selalu boleh. */
    fun manualRetryAllowed(lastStartedAtMs: Long, nowMs: Long): Boolean =
        lastStartedAtMs <= 0L || nowMs - lastStartedAtMs >= MANUAL_RETRY_MIN_INTERVAL_MS

    /**
     * Umur cache aset statis hasil proksi: gambar/font lama boleh
     * (nama berversi), JS/CSS lebih pendek agar update wallboard
     * tidak tertahan sehari di TV.
     */
    fun staticCacheSeconds(url: String): Int {
        val path = try { URI(url).path?.lowercase().orEmpty() } catch (_: Exception) { "" }
        return when {
            path.endsWith(".js") || path.endsWith(".css") -> 3_600
            isStaticAsset(url) -> 86_400
            else -> 0
        }
    }

    fun isStaticAsset(url: String): Boolean {
        val path = try { URI(url).path?.lowercase().orEmpty() } catch (_: Exception) { "" }
        return path.startsWith("/js/") || path.startsWith("/img/") ||
            path.endsWith(".js") || path.endsWith(".css") ||
            path.endsWith(".png") || path.endsWith(".jpg") ||
            path.endsWith(".jpeg") || path.endsWith(".webp") ||
            path.endsWith(".ico") || path.endsWith(".woff2")
    }
}

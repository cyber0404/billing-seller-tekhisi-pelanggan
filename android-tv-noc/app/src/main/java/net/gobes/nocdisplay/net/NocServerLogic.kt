package net.gobes.nocdisplay.net

import java.net.URI

/**
 * Server wallboard tetap, tanpa input/login di TV:
 * 1. Server lokal LAN (paling andal di STB Android 6, tanpa sertifikat).
 * 2. Server publik HTTPS sebagai cadangan.
 */
object NocServerLogic {

    const val LOCAL_URL = "http://192.168.4.53:3001/noc?tv=1"
    const val PUBLIC_URL = "https://www.gobes.my.id/noc?tv=1"

    fun candidates(): List<String> = listOf(LOCAL_URL, PUBLIC_URL)

    fun label(url: String): String = when {
        url.equals(LOCAL_URL, ignoreCase = true) -> "Server lokal LAN (192.168.4.53)"
        url.equals(PUBLIC_URL, ignoreCase = true) -> "Server publik www.gobes.my.id"
        else -> "Server NOC"
    }

    fun isLocal(url: String): Boolean = url.equals(LOCAL_URL, ignoreCase = true)

    /**
     * Host HTTPS yang boleh diproksi WebView dengan root CA bundel:
     * server GobesNet plus CDN font/ikon yang memang dipakai wallboard
     * (fonts.googleapis.com, fonts.gstatic.com, cdn.jsdelivr.net).
     * Di luar daftar ini WebView jalan langsung seperti biasa.
     */
    private val PROXIABLE_HOSTS = setOf(
        "www.gobes.my.id",
        "gobes.my.id",
        "fonts.googleapis.com",
        "fonts.gstatic.com",
        "cdn.jsdelivr.net"
    )

    fun isProxiableHttps(url: String): Boolean = try {
        val uri = URI(url)
        "https".equals(uri.scheme, ignoreCase = true) &&
            uri.host?.lowercase() in PROXIABLE_HOSTS
    } catch (_: Exception) {
        false
    }

    /** True bila dua URL menunjuk host+port yang sama (abaikan path). */
    fun sameEndpoint(a: String?, b: String?): Boolean {
        if (a.isNullOrBlank() || b.isNullOrBlank()) return false
        val ea = NocLoadingLogic.endpoint(a) ?: return false
        val eb = NocLoadingLogic.endpoint(b) ?: return false
        return ea.host.equals(eb.host, ignoreCase = true) && ea.port == eb.port
    }

    /** URL API data dari URL wallboard, hanya potong suffix /noc di akhir. */
    fun apiDataUrl(serverUrl: String): String {
        val trimmed = serverUrl.trim().trimEnd('/')
        return when {
            trimmed.endsWith("/api/noc/data") -> trimmed
            trimmed.contains("/noc?") -> trimmed.substringBefore("/noc?") + "/api/noc/data"
            trimmed.endsWith("/noc") -> trimmed.removeSuffix("/noc") + "/api/noc/data"
            else -> "$trimmed/api/noc/data"
        }
    }
}

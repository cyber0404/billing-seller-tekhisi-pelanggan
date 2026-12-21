package net.gobes.nocdisplay.net

import java.net.URI

/**
 * Urutan server yang dicoba aplikasi, logika murni agar bisa diuji.
 *
 * Aturan:
 * - URL bawaan lama https://www.gobes.my.id/noc (dan URL lokal) tidak
 *   memaksa Imam edit manual: coba server lokal LAN dulu (paling andal
 *   di STB Android 6, tanpa sertifikat), lalu HTTPS publik.
 * - URL yang sengaja diubah Imam dicoba pertama; bila gagal, cadangan
 *   lokal lalu publik dicoba dan statusnya ditampilkan jujur.
 */
object NocServerLogic {

    const val LOCAL_URL = "http://192.168.4.53:3001/noc"
    const val PUBLIC_URL = "https://www.gobes.my.id/noc"

    fun candidates(configured: String): List<String> {
        val url = configured.trim().trimEnd('/')
        val isPreset = url.isEmpty() ||
            url.equals(PUBLIC_URL, ignoreCase = true) ||
            url.equals(LOCAL_URL, ignoreCase = true) ||
            url.equals("http://192.168.8.8:3001/noc", ignoreCase = true)
        return if (isPreset) {
            listOf(LOCAL_URL, PUBLIC_URL)
        } else {
            listOf(url, LOCAL_URL, PUBLIC_URL).distinct()
        }
    }

    fun label(url: String): String = when {
        url.equals(LOCAL_URL, ignoreCase = true) -> "Server lokal LAN (192.168.4.53)"
        url.equals(PUBLIC_URL, ignoreCase = true) -> "Server publik www.gobes.my.id"
        else -> "Server pilihan Imam: $url"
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
            trimmed.endsWith("/noc") -> trimmed.removeSuffix("/noc") + "/api/noc/data"
            else -> "$trimmed/api/noc/data"
        }
    }
}

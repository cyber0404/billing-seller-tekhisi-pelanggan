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

    /** Host HTTPS yang boleh diproksi WebView dengan root CA bundel. */
    fun isProxiableHttps(url: String): Boolean = try {
        val uri = URI(url)
        "https".equals(uri.scheme, ignoreCase = true) &&
            (uri.host.equals("www.gobes.my.id", ignoreCase = true) ||
                uri.host.equals("gobes.my.id", ignoreCase = true))
    } catch (_: Exception) {
        false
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

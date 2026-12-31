package net.gobes.nocdisplay.net

import java.net.URI

/**
 * Server wallboard tetap domain publik, tanpa input/login di TV:
 * https://www.gobes.my.id/noc?tv=1 dari mana saja (keputusan Imam
 * 31 Des 2026: jangan server lokal, TV bisa beda posisi). Sertifikat
 * domain dibenarkan lewat root CA bundel di NocTls, bukan lokal.
 */
object NocServerLogic {

    const val PUBLIC_URL = "https://www.gobes.my.id/noc?tv=1"

    fun candidates(): List<String> = listOf(PUBLIC_URL)

    fun label(url: String): String = when {
        url.equals(PUBLIC_URL, ignoreCase = true) -> "Server www.gobes.my.id"
        else -> "Server NOC"
    }

    /**
     * Navigasi WebView hanya boleh ke domain NOC sendiri
     * (www.gobes.my.id). Tautan keluar, skema aneh (intent:, file:,
     * javascript:) dan host asing diblokir agar wallboard tidak
     * tersesat keluar dari /noc karena klik remote.
     */
    fun isAllowedNavigation(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val uri = try { URI(url.trim()) } catch (_: Exception) { return false }
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        return when (uri.host?.lowercase()) {
            "www.gobes.my.id", "gobes.my.id" -> scheme == "https"
            else -> false
        }
    }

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

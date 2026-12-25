package net.gobes.billing.util

/**
 * Kebijakan muat dasbor Admin (v163): error TIDAK ditelan.
 *
 * Akar strip "—" di v162: AdminHomeFragment mengubah semua kegagalan
 * (401 sesi berakhir, timeout, HTTP error, jaringan putus) menjadi
 * null, lalu UI hanya menampilkan strip tanpa sebab. Di sini setiap
 * kegagalan diklasifikasikan dan diberi pesan jujur untuk ditampilkan,
 * plus keputusan coba-ulang/fallback yang aman:
 *
 * - Batas waktu 30 detik per percobaan.
 * - Coba ulang MAKSIMAL sekali (total 2 percobaan per endpoint).
 * - Base LAN (IP privat/.local) yang gagal jaringan/timeout dicoba
 *   sekali lewat base publik https://www.gobes.my.id — server yang
 *   sama, jadi angka tetap satu sumber server. Token TIDAK dikirim
 *   ke host publik bila base terkonfigurasi adalah server publik lain.
 * - HTTP 401/4xx tidak di-retry (sesi/hak tidak sembuh dengan retry);
 *   HTTP 5xx di-retry sekali ke base yang sama.
 */
object DashboardFetchPolicy {
    const val PUBLIC_BASE = "https://www.gobes.my.id"
    const val TIMEOUT_SECONDS = 30L
    const val MAX_ATTEMPTS = 2

    enum class Kind { HTTP, TIMEOUT, NETWORK, PARSE, CONFIG, SESSION }

    data class Failure(
        val kind: Kind,
        val httpCode: Int? = null,
        val serverMessage: String? = null
    )

    /** Host dari base ternormalisasi "skema://host[:port]". */
    fun hostOf(base: String): String {
        val clean = base.trim().trimEnd('/')
        val afterScheme = clean.substringAfter("://", clean)
        val authority = afterScheme.substringBefore('/').substringAfterLast('@')
        return if (authority.startsWith("[")) {
            authority.substringBefore(']').removePrefix("[")
        } else {
            authority.substringBefore(':')
        }.lowercase()
    }

    /**
     * Base LAN/lokal: IP privat, loopback, link-local, *.local, atau
     * nama host satu label (mis. "billing-stb3"). Hanya base seperti
     * ini yang boleh fallback ke base publik GobesNet.
     */
    fun isLanBase(base: String): Boolean {
        val host = hostOf(base)
        if (host.isEmpty()) return false
        if (host == "localhost" || host.endsWith(".local")) return true
        if (host == "::1" || host.startsWith("fe80:") ||
            host.startsWith("fc") && host.contains(':') ||
            host.startsWith("fd") && host.contains(':')
        ) return true
        val parts = host.split('.')
        if (parts.size == 4 && parts.all { p ->
                p.isNotEmpty() && p.all { it.isDigit() } &&
                    (p.toIntOrNull() ?: -1) in 0..255
            }) {
            val a = parts[0].toInt(); val b = parts[1].toInt()
            return a == 10 || a == 127 ||
                (a == 172 && b in 16..31) ||
                (a == 192 && b == 168) ||
                (a == 169 && b == 254)
        }
        // Nama host tanpa titik = nama perangkat di jaringan lokal.
        return !host.contains('.') && !host.contains(':')
    }

    fun isPublicBase(base: String): Boolean =
        hostOf(base) == hostOf(PUBLIC_BASE)

    /**
     * Base untuk percobaan kedua (retry sekali), atau null bila tidak
     * boleh/tidak berguna retry. Dipanggil hanya sesudah percobaan
     * pertama gagal; pemanggil wajib membatasi total [MAX_ATTEMPTS].
     */
    fun retryBase(primaryBase: String, failure: Failure): String? {
        val primary = primaryBase.trim().trimEnd('/')
        return when (failure.kind) {
            // Sesi berakhir / ditolak / format / konfigurasi tidak
            // sembuh dengan mengulang request yang sama.
            Kind.SESSION, Kind.PARSE -> null
            Kind.CONFIG ->
                // Alamat kosong/rusak milik LAN: jalan jujurnya base
                // publik resmi. Base publik lain yang rusak TIDAK
                // dialihkan (tokennya bukan untuk host GobesNet).
                if (primary.isEmpty() || isLanBase(primary)) PUBLIC_BASE else null
            Kind.HTTP -> {
                val code = failure.httpCode ?: return null
                // 5xx bisa sesaat: retry sekali ke base yang sama.
                // 4xx (termasuk 401/403) pasti: jangan retry.
                if (code in 500..599 && primary.isNotEmpty()) primary else null
            }
            Kind.TIMEOUT, Kind.NETWORK -> when {
                primary.isEmpty() -> PUBLIC_BASE
                // LAN tidak terjangkau (di luar jaringan / STB mati):
                // coba server yang sama lewat alamat publik.
                isLanBase(primary) -> PUBLIC_BASE
                // Sudah publik / server publik lain: retry sekali ke
                // base yang sama, token tidak dialihkan ke host lain.
                else -> primary
            }
        }
    }

    /** Pesan server dibersihkan: tanpa HTML/JSON mentah/null, maks 160. */
    fun cleanServerMessage(raw: String?): String? {
        val clean = raw?.replace(Regex("\\s+"), " ")?.trim().orEmpty()
        if (clean.isEmpty() || clean.length > 160) return null
        if (clean.contains('<') || clean.contains('{') ||
            clean.equals("null", true) || clean.equals("undefined", true)
        ) return null
        return clean
    }

    /**
     * Pesan sebab yang ditampilkan ke pengguna. [fallbackTried] true
     * bila percobaan kedua sudah lewat base publik dan tetap gagal.
     * Angka yang belum terbaca selalu dinyatakan bukan nol.
     */
    fun message(failure: Failure, fallbackTried: Boolean = false): String {
        val server = cleanServerMessage(failure.serverMessage)
        val suffix = if (server != null) " Pesan server: $server" else ""
        val both = if (fallbackTried)
            " Alamat lokal dan alamat publik www.gobes.my.id sama-sama gagal." else ""
        return when (failure.kind) {
            Kind.SESSION ->
                "⚠️ Sesi berakhir (HTTP 401) — angka belum terbaca, bukan nol. " +
                    "Keluar lalu login ulang.$suffix"
            Kind.HTTP -> when (failure.httpCode) {
                401 ->
                    "⚠️ Sesi berakhir (HTTP 401) — angka belum terbaca, bukan nol. " +
                        "Keluar lalu login ulang.$suffix"
                403 ->
                    "⚠️ Akses ditolak server (HTTP 403) — angka belum terbaca, bukan nol. " +
                        "Periksa hak akun, atau keluar lalu login ulang.$suffix"
                else ->
                    "⚠️ Server menjawab HTTP ${failure.httpCode ?: "?"} — " +
                        "angka belum terbaca, bukan nol. Tarik untuk coba lagi.$suffix"
            }
            Kind.TIMEOUT ->
                "⚠️ Server tidak menjawab dalam $TIMEOUT_SECONDS detik (timeout) — " +
                    "angka belum terbaca, bukan nol.$both " +
                    "Periksa koneksi, lalu tarik untuk coba lagi.$suffix"
            Kind.NETWORK ->
                "⚠️ Tidak bisa terhubung ke server (jaringan) — " +
                    "angka belum terbaca, bukan nol.$both " +
                    "Periksa koneksi, lalu tarik untuk coba lagi.$suffix"
            Kind.PARSE ->
                "⚠️ Jawaban server tidak terbaca (format data) — " +
                    "angka belum terbaca, bukan nol. Tarik untuk coba lagi; " +
                    "bila berulang, perbarui aplikasi/server.$suffix"
            Kind.CONFIG ->
                "⚠️ Alamat server belum diatur/tidak valid — " +
                    "angka belum terbaca, bukan nol. Periksa pengaturan server.$suffix"
        }
    }

    /** Catatan jujur bila angka akhirnya dimuat lewat base publik. */
    const val FALLBACK_OK_NOTE =
        "ℹ️ Alamat utama tidak terjangkau/belum diatur — angka dimuat dari " +
            "server yang sama lewat www.gobes.my.id."
}

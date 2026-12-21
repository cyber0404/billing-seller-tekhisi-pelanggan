package net.gobes.billing.data.pref

import android.content.Context
import android.content.SharedPreferences

class SessionManager(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences("gobesnet_customer_prefs", Context.MODE_PRIVATE)

    companion object {
        private const val KEY_FIRST_TIME_DONE = "key_first_time_done"
        private const val KEY_SERVER_URL = "key_server_url"
        private const val KEY_PORTAL_TYPE = "key_portal_type"
        private const val KEY_CUSTOM_PATH = "key_custom_path"
        private const val KEY_AUTH_TOKEN = "key_auth_token"
        private const val KEY_CUSTOMER_ID = "key_customer_id"
        private const val KEY_CUSTOMER_NAME = "key_customer_name"
        private const val KEY_CUSTOMER_PHONE = "key_customer_phone"
        private const val KEY_ISP_NAME = "key_isp_name"
        private const val KEY_ADMIN_PHONE = "key_admin_phone"
        private const val KEY_PRINTER_MAC = "key_printer_mac"
        private const val KEY_PRINTER_NAME = "key_printer_name"
        private const val KEY_PRINTER_80MM = "key_printer_80mm"
        private const val KEY_GATEWAY_ENABLED = "key_gateway_enabled"
        private const val KEY_GATEWAY_SECRET = "key_gateway_secret"
        private const val KEY_GATEWAY_CUSTOM_URL = "key_gateway_custom_url"
        private const val KEY_GATEWAY_MONITOR_ALL = "key_gateway_monitor_all"
        private const val KEY_GATEWAY_PACKAGES = "key_gateway_packages"
        private const val KEY_SOUNDBOX_SPEAKER_ENABLED = "key_soundbox_speaker_enabled"
        private const val KEY_WEB_SESSION_COOKIE = "key_web_session_cookie"
        private const val KEY_SOUNDBOX_LAST_ID = "key_soundbox_last_id"
        private const val KEY_VOICE_API_TOKEN = "key_voice_api_token"

        // Netral: tidak ada server bawaan yang mengunci APK ke satu
        // operator. Pengguna mengisi alamat server billing mana pun yang
        // kompatibel (upstream Gobes Net, GobesNet, atau server sendiri)
        // lewat ServerConfigActivity / QR; kosong = belum dikonfigurasi.
        const val DEFAULT_SERVER_URL = ""

        const val PORTAL_CUSTOMER = "customer"
        const val PORTAL_AGENT = "agent"
        const val PORTAL_TECH = "tech"
        const val PORTAL_ADMIN = "admin"
        const val PORTAL_CASHIER = "cashier"
        const val PORTAL_COLLECTOR = "collector"
        const val PORTAL_CUSTOM = "custom"

        /**
         * Normalisasi alamat server yang diketik pengguna menjadi base URL
         * "scheme://host[:port]" tanpa path/query. Berlaku untuk semua server
         * billing yang kompatibel (upstream maupun GobesNet):
         * - skema boleh huruf besar/kecil ("HTTP://..." tetap diterima),
         * - path yang ikut tertempel (mis. ".../customer/login") dibuang,
         * - tanpa skema: IP (lokal/publik), localhost, *.local, atau host
         *   dengan port eksplisit dianggap server HTTP polos (port billing),
         *   domain tanpa port dianggap HTTPS.
         */
        fun normalizeServerUrl(input: String): String {
            var clean = input.trim().trim('"', '\'')
            if (clean.isEmpty()) return DEFAULT_SERVER_URL
            if (clean.startsWith("//")) clean = clean.removePrefix("//")

            val schemeMatch = Regex("^([a-zA-Z][a-zA-Z0-9+.-]*)://(.*)$").find(clean)
            val explicitScheme = schemeMatch?.groupValues?.get(1)?.lowercase()
            val rest = if (schemeMatch != null) schemeMatch.groupValues[2] else clean
            val authority = rest.substringBefore('/').substringBefore('?')
                .substringBefore('#').trim().lowercase()
            if (authority.isEmpty()) return DEFAULT_SERVER_URL

            val scheme = when (explicitScheme) {
                "http", "https" -> explicitScheme
                else -> if (looksLikePlainHttpServer(authority)) "http" else "https"
            }
            return "$scheme://$authority"
        }

        private fun looksLikePlainHttpServer(authority: String): Boolean {
            val host = authority.substringBefore(':')
            val port = authority.substringAfter(':', "").toIntOrNull()
            if (host == "localhost" || host.endsWith(".local")) return true
            // Alamat IPv4 literal (lokal maupun publik) hampir selalu server
            // billing HTTP polos di port aplikasinya, bukan HTTPS.
            if (Regex("^\\d{1,3}(\\.\\d{1,3}){3}$").matches(host)) return true
            // Domain dengan port eksplisit selain 443 = port aplikasi HTTP.
            if (port != null && port != 443) return true
            return false
        }

        /**
         * Kandidat base URL untuk uji koneksi: hasil normalisasi, lalu skema
         * alternatifnya. Dipakai agar alamat yang skemanya ditebak salah
         * (mis. domain HTTP polos tanpa port) tetap bisa terhubung.
         */
        fun candidateServerUrls(input: String): List<String> {
            val primary = normalizeServerUrl(input)
            if (primary.isEmpty()) return emptyList()
            val alternate = when {
                primary.startsWith("https://") -> "http://" + primary.removePrefix("https://")
                primary.startsWith("http://") -> "https://" + primary.removePrefix("http://")
                else -> primary
            }
            return listOf(primary, alternate).distinct()
        }
    }

    fun isFirstTimeSetup(): Boolean {
        return runCatching { !prefs.getBoolean(KEY_FIRST_TIME_DONE, false) }.getOrDefault(true)
    }

    fun setFirstTimeSetupDone() {
        prefs.edit().putBoolean(KEY_FIRST_TIME_DONE, true).apply()
    }

    fun setFirstTimeSetup(isFirst: Boolean) {
        prefs.edit().putBoolean(KEY_FIRST_TIME_DONE, !isFirst).apply()
    }

    fun getServerBaseUrl(): String {
        val raw = runCatching { prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL) }.getOrNull() ?: DEFAULT_SERVER_URL
        return sanitizeBaseUrl(raw)
    }

    fun saveServerBaseUrl(url: String) = saveServerUrl(url)

    fun getPortalType(): String {
        return runCatching { prefs.getString(KEY_PORTAL_TYPE, PORTAL_CUSTOMER) }.getOrNull() ?: PORTAL_CUSTOMER
    }

    fun getPortalDisplayName(): String {
        return when (getPortalType()) {
            PORTAL_AGENT -> "Agen & Reseller"
            PORTAL_TECH -> "Teknisi Lapangan"
            PORTAL_ADMIN -> "Admin"
            PORTAL_CASHIER -> "Kasir"
            PORTAL_COLLECTOR -> "Kolektor Lapangan"
            else -> "Portal Pelanggan"
        }
    }

    fun getPortalPath(): String {
        return when (getPortalType()) {
            PORTAL_AGENT -> "/agent/login"
            PORTAL_TECH -> "/tech/login"
            PORTAL_ADMIN, PORTAL_CASHIER -> "/admin/login"
            PORTAL_COLLECTOR -> "/collector/login"
            PORTAL_CUSTOM -> prefs.getString(KEY_CUSTOM_PATH, "/customer/login") ?: "/customer/login"
            else -> "/customer/login"
        }
    }

    fun isAdmin(): Boolean = getPortalType() == PORTAL_ADMIN
    fun isCashier(): Boolean = getPortalType() == PORTAL_CASHIER
    fun isTech(): Boolean = getPortalType() == PORTAL_TECH
    /** Admin & Teknisi menerima semua notifikasi; Kasir hanya pembayaran. */
    fun receivesAllNotifications(): Boolean = isAdmin() || isTech()

    fun getFullPortalUrl(): String {
        val base = getServerBaseUrl()
        val path = getPortalPath()
        return if (path.startsWith("/")) "$base$path" else "$base/$path"
    }

    fun saveConfig(inputUrl: String, portalType: String, customPath: String = "") {
        val sanitizedBase = sanitizeBaseUrl(inputUrl)
        val previousBase = sanitizeBaseUrl(prefs.getString(KEY_SERVER_URL, "") ?: "")
        val editor = prefs.edit()
            .putBoolean(KEY_FIRST_TIME_DONE, sanitizedBase.isNotEmpty())
            .putString(KEY_SERVER_URL, sanitizedBase)
            .putString(KEY_PORTAL_TYPE, portalType)
            .putString(KEY_CUSTOM_PATH, customPath)
        // Secret webhook milik server lama tidak boleh ikut terkirim ke
        // server baru: hapus sinkronisasi gateway bila server berganti.
        // Secret server baru diambil ulang dari endpoint settings server
        // tersebut (lihat AdminWebhookGatewayFragment) atau diisi manual.
        // Bandingkan host:port saja: koreksi skema http<->https untuk
        // server yang sama tidak perlu membuang sinkronisasi gateway.
        val previousAuthority = previousBase.substringAfter("://", previousBase)
        val newAuthority = sanitizedBase.substringAfter("://", sanitizedBase)
        if (previousBase.isNotEmpty() && previousAuthority != newAuthority) {
            editor.remove(KEY_GATEWAY_SECRET)
                .remove(KEY_GATEWAY_CUSTOM_URL)
                .putBoolean(KEY_GATEWAY_ENABLED, false)
                .remove(KEY_WEB_SESSION_COOKIE)
                .remove(KEY_VOICE_API_TOKEN)
        }
        editor.apply()
    }

    private fun sanitizeBaseUrl(input: String): String = normalizeServerUrl(input)

    /** Reset netral: kosongkan server (bukan kembali ke server tertentu). */
    fun resetToDefault() {
        prefs.edit()
            .putBoolean(KEY_FIRST_TIME_DONE, false)
            .putString(KEY_SERVER_URL, DEFAULT_SERVER_URL)
            .putString(KEY_PORTAL_TYPE, PORTAL_CUSTOMER)
            .putString(KEY_CUSTOM_PATH, "")
            .remove(KEY_GATEWAY_SECRET)
            .remove(KEY_GATEWAY_CUSTOM_URL)
            .putBoolean(KEY_GATEWAY_ENABLED, false)
            .remove(KEY_WEB_SESSION_COOKIE)
            .remove(KEY_VOICE_API_TOKEN)
            .apply()
    }

    // Bluetooth Printer Preferences
    fun getPrinterMac(): String = prefs.getString(KEY_PRINTER_MAC, "") ?: ""
    fun getPrinterName(): String = prefs.getString(KEY_PRINTER_NAME, "Belum Dipilih") ?: "Belum Dipilih"
    fun isPrinter80mm(): Boolean = prefs.getBoolean(KEY_PRINTER_80MM, false)

    fun setPrinter(mac: String, name: String, is80mm: Boolean) {
        prefs.edit()
            .putString(KEY_PRINTER_MAC, mac)
            .putString(KEY_PRINTER_NAME, name)
            .putBoolean(KEY_PRINTER_80MM, is80mm)
            .apply()
    }

    fun saveAuthToken(token: String) {
        prefs.edit().putString(KEY_AUTH_TOKEN, token).apply()
    }

    fun getAuthToken(): String = runCatching { prefs.getString(KEY_AUTH_TOKEN, "") }.getOrNull() ?: ""
    fun getRawAuthToken(): String? = prefs.getString(KEY_AUTH_TOKEN, null)

    fun getIspName(): String = runCatching { prefs.getString(KEY_ISP_NAME, "ISP NETWORK") }.getOrNull() ?: "ISP NETWORK"

    /** Nama ISP yang benar-benar tersimpan dari server, "" bila belum ada. */
    fun getStoredIspName(): String = (prefs.getString(KEY_ISP_NAME, "") ?: "").trim()
    fun saveIspName(name: String) {
        if (name.isNotBlank()) {
            prefs.edit().putString(KEY_ISP_NAME, name.trim()).apply()
        }
    }

    fun getAdminPhone(): String = prefs.getString(KEY_ADMIN_PHONE, "") ?: ""
    fun saveAdminPhone(phone: String) {
        if (phone.isNotBlank()) {
            prefs.edit().putString(KEY_ADMIN_PHONE, phone.trim()).apply()
        }
    }

    fun getFormattedAdminPhone(): String {
        return formatWhatsappNumber(getAdminPhone())
    }

    fun formatWhatsappNumber(raw: String): String {
        val firstToken = raw.split(',', ';', '/').firstOrNull { it.isNotBlank() } ?: ""
        var digits = firstToken.replace(Regex("[^0-9]"), "")
        if (digits.startsWith("08")) {
            digits = "628" + digits.substring(2)
        } else if (digits.startsWith("8")) {
            digits = "628" + digits.substring(1)
        }
        return digits
    }

    fun getServerUrl(): String = getServerBaseUrl()
    fun saveServerUrl(url: String) = saveConfig(url, getPortalType())

    fun saveCustomerInfo(id: Int, name: String, phone: String) {
        prefs.edit()
            .putInt(KEY_CUSTOMER_ID, id)
            .putString(KEY_CUSTOMER_NAME, name)
            .putString(KEY_CUSTOMER_PHONE, phone)
            .apply()
    }

    fun getCustomerId(): Int = prefs.getInt(KEY_CUSTOMER_ID, 0)
    fun getCustomerName(): String = prefs.getString(KEY_CUSTOMER_NAME, "Pelanggan") ?: "Pelanggan"
    fun getCustomerPhone(): String = prefs.getString(KEY_CUSTOMER_PHONE, "") ?: ""

    fun isLoggedIn(): Boolean = !getAuthToken().isNullOrBlank()

    fun logout() {
        prefs.edit()
            .remove(KEY_AUTH_TOKEN)
            .remove(KEY_CUSTOMER_ID)
            .remove(KEY_CUSTOMER_NAME)
            .remove(KEY_CUSTOMER_PHONE)
            .remove(KEY_WEB_SESSION_COOKIE)
            .remove(KEY_VOICE_API_TOKEN)
            .apply()
    }

    // ─── AUTO-PAYMENT GATEWAY (KHUSUS ADMIN) ──────────────────────────────────
    fun isGatewayEnabled(): Boolean = prefs.getBoolean(KEY_GATEWAY_ENABLED, false)
    fun setGatewayEnabled(enabled: Boolean) = prefs.edit().putBoolean(KEY_GATEWAY_ENABLED, enabled).apply()

    fun getGatewaySecret(): String = prefs.getString(KEY_GATEWAY_SECRET, "") ?: ""
    fun setGatewaySecret(secret: String) = prefs.edit().putString(KEY_GATEWAY_SECRET, secret.trim()).apply()

    fun getGatewayCustomUrl(): String = prefs.getString(KEY_GATEWAY_CUSTOM_URL, "") ?: ""
    fun setGatewayCustomUrl(url: String) = prefs.edit().putString(KEY_GATEWAY_CUSTOM_URL, url.trim()).apply()

    fun isGatewayMonitorAll(): Boolean = prefs.getBoolean(KEY_GATEWAY_MONITOR_ALL, false)
    fun setGatewayMonitorAll(monitorAll: Boolean) = prefs.edit().putBoolean(KEY_GATEWAY_MONITOR_ALL, monitorAll).apply()

    fun getGatewaySelectedPackages(): Set<String> {
        val defaults = setOf(
            "id.dana",
            "com.gojek.app",
            "com.gojek.gofoodmerchant",
            "com.midtrans.gobiz",
            "ovo.id",
            "com.ovo.merchant",
            "com.shopee.id",
            "com.shopee.id.partner",
            "com.bca",
            "com.bca.mybca",
            "id.co.bca.merchant",
            "id.bmri.livin",
            "com.bankmandiri.mandiriglobalmobile",
            "id.co.bri.brimo",
            "src.com.bni",
            "id.co.bni.wondr",
            "com.telkom.mwallet",
            "com.seabank.mobile",
            "com.jago.digitalbanking",
            "id.co.nobubank.noboneo"
        )
        return prefs.getStringSet(KEY_GATEWAY_PACKAGES, defaults) ?: defaults
    }
    fun setGatewaySelectedPackages(pkgs: Set<String>) = prefs.edit().putStringSet(KEY_GATEWAY_PACKAGES, pkgs).apply()

    // ─── SOUNDBOX KASIR (SPEAKER REAL-TIME) ──────────────────────────────────
    fun isSoundboxSpeakerEnabled(): Boolean = prefs.getBoolean(KEY_SOUNDBOX_SPEAKER_ENABLED, true)
    fun setSoundboxSpeakerEnabled(enabled: Boolean) = prefs.edit().putBoolean(KEY_SOUNDBOX_SPEAKER_ENABLED, enabled).apply()

    fun getWebSessionCookie(): String = prefs.getString(KEY_WEB_SESSION_COOKIE, "") ?: ""
    fun saveWebSessionCookie(cookie: String) = prefs.edit().putString(KEY_WEB_SESSION_COOKIE, cookie).apply()
    /** Token Voice AI hasil sinkronisasi settings server ("" = belum). */
    fun getVoiceApiToken(): String = prefs.getString(KEY_VOICE_API_TOKEN, "") ?: ""
    fun saveVoiceApiToken(token: String) =
        prefs.edit().putString(KEY_VOICE_API_TOKEN, token.trim()).apply()

    fun getSoundboxLastSeenId(): Long = runCatching { prefs.getLong(KEY_SOUNDBOX_LAST_ID, 0L) }.getOrDefault(0L)
    fun saveSoundboxLastSeenId(id: Long) = prefs.edit().putLong(KEY_SOUNDBOX_LAST_ID, id).apply()
    fun getTicketLastSeenId(): Long = runCatching { prefs.getLong("key_ticket_last_id", 0L) }.getOrDefault(0L)
    fun saveTicketLastSeenId(id: Long) = prefs.edit().putLong("key_ticket_last_id", id).apply()
}

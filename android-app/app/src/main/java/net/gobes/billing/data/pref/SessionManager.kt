package net.gobes.billing.data.pref

import android.content.Context
import android.content.SharedPreferences
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody

class SessionManager(context: Context) {
    private val appContext: Context = context.applicationContext
    private val prefs: SharedPreferences = appContext.getSharedPreferences("gobesnet_customer_prefs", Context.MODE_PRIVATE)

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
        private const val KEY_GATEWAY_RESET_NOTICE = "key_gateway_reset_notice"
        private const val KEY_GATEWAY_QUEUE_SCOPE = "key_gateway_queue_scope"
        private const val KEY_GATEWAY_QUEUE_SERVER = "key_gateway_queue_server"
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
            if (explicitScheme != null && explicitScheme !in setOf("http", "https")) {
                return DEFAULT_SERVER_URL
            }
            val rest = if (schemeMatch != null) schemeMatch.groupValues[2] else clean
            val authority = rest.substringBefore('/').substringBefore('?')
                .substringBefore('#').trim().lowercase()
            if (authority.isEmpty() || authority.contains('@') ||
                authority.contains(' ') || authority.contains('_')) {
                return DEFAULT_SERVER_URL
            }
            var hostPart: String
            var portPart = ""
            var isIpv6 = false
            if (authority.startsWith("[")) {
                val close = authority.indexOf(']')
                if (close < 0) return DEFAULT_SERVER_URL
                hostPart = authority.substring(1, close)
                val tail = authority.substring(close + 1)
                if (tail.isNotEmpty()) {
                    if (!tail.startsWith(":")) return DEFAULT_SERVER_URL
                    portPart = tail.substring(1)
                }
                isIpv6 = true
                // Validasi IPv6 literal (zone ditolak untuk base URL).
                if (hostPart.contains('%')) return DEFAULT_SERVER_URL
                val canon = try {
                    java.net.InetAddress.getByName(hostPart).hostAddress
                        ?.lowercase()
                } catch (_: Exception) { null }
                if (canon == null || !canon.contains(':')) {
                    return DEFAULT_SERVER_URL
                }
                hostPart = canon
            } else {
                if (authority.count { it == ':' } > 1) return DEFAULT_SERVER_URL
                hostPart = authority.substringBefore(':')
                portPart = authority.substringAfter(':', "")
                while (hostPart.endsWith(".")) hostPart = hostPart.dropLast(1)
                val labels = hostPart.split('.')
                // Host LAN satu label (mis. "billing") sah.
                val hostOk = hostPart.isNotEmpty() && hostPart.length <= 253 &&
                    labels.all { label ->
                        label.isNotEmpty() && label.length <= 63 &&
                            !label.startsWith("-") && !label.endsWith("-") &&
                            label.matches(Regex("^[a-z0-9-]+$"))
                    }
                if (!hostOk) return DEFAULT_SERVER_URL
                if (hostPart.matches(Regex("^\\d+(\\.\\d+){3}$"))) {
                    val octets = hostPart.split('.').map { it.toIntOrNull() }
                    if (octets.any { it == null || it !in 0..255 }) {
                        return DEFAULT_SERVER_URL
                    }
                    hostPart = octets.joinToString(".")
                } else if (labels.all { it.all(Char::isDigit) } &&
                    labels.size in 1..3) {
                    // Bentuk IP parsial ambigu ditolak.
                    return DEFAULT_SERVER_URL
                }
            }
            var port: Int? = null
            if (portPart.isNotEmpty()) {
                if (!portPart.matches(Regex("^\\d{1,5}$"))) {
                    return DEFAULT_SERVER_URL
                }
                port = portPart.toIntOrNull()
                if (port == null || port !in 1..65535) return DEFAULT_SERVER_URL
            }
            val scheme = when (explicitScheme) {
                "http", "https" -> explicitScheme
                else -> if (looksLikePlainHttpServer(
                        (if (isIpv6) "[$hostPart]" else hostPart) +
                            (port?.let { ":$it" } ?: ""))) "http" else "https"
            }
            // Port default dikanonisasi hilang: scope server sama.
            val portSuffix = if (port == null ||
                (scheme == "https" && port == 443) ||
                (scheme == "http" && port == 80)) "" else ":$port"
            val hostOut = if (isIpv6) "[$hostPart]" else hostPart
            return "$scheme://$hostOut$portSuffix"
        }

        private fun looksLikePlainHttpServer(authority: String): Boolean {
            val host = authority.substringBefore(':')
            val port = authority.substringAfter(':', "").toIntOrNull()
            if (host == "localhost" || host.endsWith(".local") ||
                host.startsWith("[") || !host.contains('.')) return true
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
        /**
         * Satu-satunya pembersih nama tampil (nama/watermark/WA/chat/
         * profil/daftar): buang tanda kutip pembungkus, nilai null/false
         * mentah, dan spasi berlebih. Kosong = belum terbaca, pemanggil
         * yang menentukan label pengganti jujurnya.
         */
        fun cleanDisplayName(raw: String?): String {
            var name = raw?.trim().orEmpty()
            if (name.equals("null", true) || name.equals("false", true) ||
                name.equals("undefined", true)) return ""
            // Kutip pembungkus berlapis dari data lama: "\"Nama\"" -> Nama
            while (name.length >= 2 &&
                ((name.first() == '"' && name.last() == '"') ||
                 (name.first() == '\'' && name.last() == '\'') ||
                 (name.first() == '“' && name.last() == '”'))) {
                name = name.substring(1, name.length - 1).trim()
            }
            name = name.replace(Regex("\\s+"), " ").trim()
            return if (name.equals("null", true)) "" else name
        }

        /** Urutan alami PON: "PON 2" sebelum "PON 10", angka polos sama. */
        fun naturalPonKey(raw: String?): List<Comparable<*>> =
            Regex("\\d+|\\D+").findAll(raw.orEmpty().lowercase()).map { m ->
                val t = m.value
                if (t.first().isDigit()) t.padStart(10, '0') else t
            }.toList()

        val naturalPonComparator: Comparator<String> = Comparator { a, b ->
            val ka = naturalPonKey(a); val kb = naturalPonKey(b)
            var r = 0
            for (i in 0 until minOf(ka.size, kb.size)) {
                r = ka[i].toString().compareTo(kb[i].toString())
                if (r != 0) break
            }
            if (r != 0) r else ka.size.compareTo(kb.size)
        }

        fun candidateServerUrls(input: String): List<String> {
            // Tidak ada skema alternatif: HTTPS eksplisit/tebakan
            // tidak pernah turun diam-diam ke HTTP, dan HTTP tidak
            // naik diam-diam. Pengguna mengubah skema secara sadar.
            val primary = normalizeServerUrl(input)
            return if (primary.isEmpty()) emptyList() else listOf(primary)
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
        val raw = runCatching {
            prefs.getString(KEY_PORTAL_TYPE, PORTAL_CUSTOMER)
        }.getOrNull()?.trim()?.lowercase() ?: PORTAL_CUSTOMER
        return if (raw in setOf(PORTAL_CUSTOMER, PORTAL_AGENT, PORTAL_TECH,
                PORTAL_ADMIN, PORTAL_CASHIER, PORTAL_COLLECTOR, PORTAL_CUSTOM))
            raw else PORTAL_CUSTOMER
    }

    fun sanitizeCustomPath(raw: String?): String {
        val path = raw?.trim().orEmpty()
        if (path.isEmpty() || path.contains("://") ||
            path.startsWith("//") || path.contains('\\') ||
            path.any { it.code < 32 }) return "/customer/login"
        return if (path.startsWith("/")) path else "/$path"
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
            PORTAL_CUSTOM -> sanitizeCustomPath(prefs.getString(KEY_CUSTOM_PATH, "/customer/login"))
            else -> "/customer/login"
        }
    }

    fun isAdmin(): Boolean = getPortalType() == PORTAL_ADMIN
    fun isCashier(): Boolean = getPortalType() == PORTAL_CASHIER
    fun isTech(): Boolean = getPortalType() == PORTAL_TECH
    fun isCollector(): Boolean = getPortalType() == PORTAL_COLLECTOR
    /** Admin semua; Teknisi tanpa nominal; Kasir pembayaran saja. */
    fun receivesAllNotifications(): Boolean = isAdmin()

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
            .putString(KEY_PORTAL_TYPE, portalType.trim().lowercase()
                .takeIf { it in setOf(PORTAL_CUSTOMER, PORTAL_AGENT,
                    PORTAL_TECH, PORTAL_ADMIN, PORTAL_CASHIER,
                    PORTAL_COLLECTOR, PORTAL_CUSTOM) } ?: PORTAL_CUSTOMER)
            .putString(KEY_CUSTOM_PATH, sanitizeCustomPath(customPath))
        // Secret webhook milik server lama tidak boleh ikut terkirim ke
        // server baru: hapus sinkronisasi gateway bila server berganti.
        // Secret server baru diambil ulang dari endpoint settings server
        // tersebut (lihat AdminWebhookGatewayFragment) atau diisi manual.
        // Skema ikut dibandingkan: HTTPS -> HTTP pada host sama
        // adalah perubahan server untuk sesi/secret/token, kecuali
        // pasangan preset publik <-> ZeroTier yang memang server
        // fisik yang sama (PaymentGatewayPolicy): ganti preset di
        // antara keduanya tidak mereset gateway/secret/antrean
        // dan token server yang sama tetap berlaku.
        val previousPortal = prefs.getString(KEY_PORTAL_TYPE, PORTAL_CUSTOMER) ?: PORTAL_CUSTOMER
        // Kosong -> terisi juga perubahan server: token/secret lama
        // yang tertinggal tidak boleh ikut ke server pertama ini.
        val serverChanged = net.gobes.billing.service.PaymentGatewayPolicy
            .shouldResetGateway(previousBase, sanitizedBase)
        if (serverChanged) {
            // Reset gateway karena ganti server TIDAK diam-diam:
            // alasan persisten ditampilkan di menu Gerbang
            // Pembayaran sampai admin menghidupkan lagi.
            val gatewayWasActive = prefs.getBoolean(KEY_GATEWAY_ENABLED, false) ||
                !(prefs.getString(KEY_GATEWAY_SECRET, "") ?: "").isBlank()
            if (gatewayWasActive) {
                editor.putString(KEY_GATEWAY_RESET_NOTICE,
                    "Gateway dimatikan karena server berganti. " +
                    "Hidupkan lagi dan sinkronkan secret server baru " +
                    "di menu ini; antrean pembayaran server lama " +
                    "tidak dikirim ke server baru.")
            }
            editor.remove(KEY_GATEWAY_SECRET)
                .remove(KEY_GATEWAY_CUSTOM_URL)
                .remove(KEY_GATEWAY_QUEUE_SCOPE)
                .remove(KEY_GATEWAY_QUEUE_SERVER)
                .putBoolean(KEY_GATEWAY_ENABLED, false)
                .remove(KEY_WEB_SESSION_COOKIE)
                .remove(KEY_VOICE_API_TOKEN)
                .remove(KEY_ISP_NAME)
                .remove(KEY_ADMIN_PHONE)
        }
        // Token/cookie akun lama TIDAK boleh ikut ke server atau portal
        // lain. Login baru memanggil saveConfig sebelum token disimpan,
        // jadi jalur login tidak menghapus token yang baru diterbitkan.
        if ((serverChanged || previousPortal != portalType) &&
            !(prefs.getString(KEY_AUTH_TOKEN, "") ?: "").isBlank()
        ) {
            clearAccountKeys(editor)
        }
        editor.commit()
    }

    private fun sanitizeBaseUrl(input: String): String = normalizeServerUrl(input)

    /** Reset netral: kosongkan server (bukan kembali ke server tertentu). */
    fun resetToDefault() {
        val scope = accountScopeKey()
        val gatewayWasActive = isGatewayEnabled() ||
            getGatewaySecret().isNotBlank()
        val editor = prefs.edit()
            .putBoolean(KEY_FIRST_TIME_DONE, false)
            .putString(KEY_SERVER_URL, DEFAULT_SERVER_URL)
            .putString(KEY_PORTAL_TYPE, PORTAL_CUSTOMER)
            .putString(KEY_CUSTOM_PATH, "")
            .remove(KEY_ISP_NAME)
            .remove(KEY_ADMIN_PHONE)
            // Server dikosongkan: gateway server lama ikut reset
            // (dengan alasan tampil, bukan diam-diam mati).
            .remove(KEY_GATEWAY_SECRET)
            .remove(KEY_GATEWAY_CUSTOM_URL)
            .remove(KEY_GATEWAY_QUEUE_SCOPE)
            .remove(KEY_GATEWAY_QUEUE_SERVER)
            .putBoolean(KEY_GATEWAY_ENABLED, false)
        if (gatewayWasActive) {
            editor.putString(KEY_GATEWAY_RESET_NOTICE,
                "Gateway dimatikan karena server dikosongkan. " +
                "Isi server lalu hidupkan lagi di menu Gerbang Pembayaran.")
        }
        clearAccountKeys(editor)
        editor.commit()
        clearExternalLastIds(scope)
    }

    /** Kunci semua data milik akun (bukan alamat server) untuk dihapus. */
    private fun clearAccountKeys(editor: SharedPreferences.Editor): SharedPreferences.Editor {
        // last-id ter-scope akun ini ikut dibersihkan agar login berikutnya
        // mulai dari baseline, bukan mewarisi posisi akun/server lama.
        val scope = accountScopeKey()
        return editor
            .remove(KEY_AUTH_TOKEN)
            .remove(KEY_CUSTOMER_ID)
            .remove(KEY_CUSTOMER_ID + "_long")
            .remove(KEY_CUSTOMER_NAME)
            .remove(KEY_CUSTOMER_PHONE)
            .remove(KEY_WEB_SESSION_COOKIE)
            .remove(KEY_VOICE_API_TOKEN)
            // Gateway pembayaran SENGAJA tidak ikut dibersihkan
            // (metode AliJaya): secret/whitelist/sakelar adalah
            // konfigurasi perangkat+server, bukan akun. Logout
            // lalu login lagi di server sama = gateway tetap
            // hidup; antreannya ditahan listener sampai admin
            // login lagi. Reset hanya saat server berganti
            // (saveConfig/resetToDefault, dengan alasan tampil).
            // Printer Bluetooth = konfigurasi perangkat (kasir/seller),
            // BUKAN rahasia akun: dipertahankan sesudah logout agar tidak
            // perlu memilih printer lagi setiap login.
            .remove(KEY_SOUNDBOX_LAST_ID)
            .remove("key_ticket_last_id")
            // Last-id ter-scope server+role+akun SENGAJA dipertahankan
            // sesudah logout: login lagi akun yang sama melanjutkan
            // tepat-sekali (tidak hilang/berulang), akun lain scope-nya
            // berbeda sehingga mulai baseline sendiri.
    }

    /**
     * Bersihkan sisa akun lama sebelum login akun baru (server tetap).
     * Dipanggil LoginActivity sebelum token baru disimpan.
     * Gateway pembayaran tidak disentuh: login sukses tidak boleh
     * mematikan gateway (P0 26 Des 2026).
     */
    fun clearPreviousAccount() {
        val scope = accountScopeKey()
        val editor = prefs.edit()
        clearAccountKeys(editor)
        editor.commit()
        clearExternalLastIds(scope)
        // Audit 27 #3 kelas sama: ganti akun tanpa logout pun
        // tidak mewariskan tray/widget akun sebelumnya.
        try {
            (appContext.getSystemService(Context.NOTIFICATION_SERVICE)
                as android.app.NotificationManager).cancelAll()
        } catch (_: Exception) {}
        try {
            net.gobes.billing.widget.TechMonitorWidgetProvider
                .refreshAll(appContext)
        } catch (_: Exception) {}
    }

    /**
     * Sisa akun lama di berkas prefs lain. Last-id ter-scope akun
     * dipertahankan (tepat-sekali sesudah logout/login lagi); yang
     * dibersihkan hanya kunci lama tanpa scope + draft teknisi.
     */
    private fun clearExternalLastIds(scope: String) {
        try {
            for (role in listOf(PORTAL_ADMIN, PORTAL_CASHIER, PORTAL_TECH,
                    PORTAL_AGENT, PORTAL_COLLECTOR)) {
                appContext.getSharedPreferences("admin_notify_" + role, Context.MODE_PRIVATE)
                    .edit().remove("last_id").apply()
            }
            appContext.getSharedPreferences("tech_monitor", Context.MODE_PRIVATE)
                .edit().remove("last_event_id").apply()
            // Draft chat/checklist teknisi milik akun lama tidak ikut akun baru.
            val techOps = appContext.getSharedPreferences("tech_ops", Context.MODE_PRIVATE)
            val editor = techOps.edit()
            // Audit 16 #20: semua kind draft nyata TechOps
            // (draftKey kind_scope_tiket, scopeDraftKey kind_scope,
            // dailyDraftKey kind_scope_tanggal). Antrean offline
            // queue_<scope> dan last-id ter-scope TIDAK dihapus.
            val draftKinds = listOf(
                "notes", "receiver", "signer", "accepted", "tools",
                "warranty", "checklist", "checklist_template",
                "goods", "nogoods", "completeevent", "stockdraft",
                "standalonestock", "stocktransfer",
                "draft_customer_chat", "draft_admin_chat",
                "daily_obstacles", "daily_plan", "daily_client_id")
            for (key in techOps.all.keys) {
                val mine = scope.isNotBlank() && (
                    draftKinds.any { key.startsWith(it + "_" + scope) } ||
                    (key.startsWith("holding_ref_") &&
                        key.endsWith("_" + scope)))
                if (mine) editor.remove(key)
            }
            editor.commit()
        } catch (_: Exception) {}
    }

    /**
     * Scope last-id/draft: server + portal + id akun (hash, bukan token).
     * Akun/server lain tidak mewarisi posisi notifikasi akun sebelumnya.
     */
    fun hasValidAccountScope(): Boolean =
        getServerBaseUrl().isNotBlank() && getAuthToken().isNotBlank() &&
            getCustomerIdLong() > 0 && getPortalType() in setOf(
                PORTAL_CUSTOMER, PORTAL_AGENT, PORTAL_TECH, PORTAL_ADMIN,
                PORTAL_CASHIER, PORTAL_COLLECTOR)

    private fun accountIdentity(): String =
        // ID 0/hilang tidak menjadi scope bersama: identitas token
        // (hash) membedakan sesi, tanpa token scope dinyatakan invalid.
        if (getCustomerIdLong() > 0) getCustomerIdLong().toString()
        else if (getAuthToken().isNotBlank()) "tok:" + getAuthToken()
        else "invalid-no-account"

    private fun scopeKeyFor(server: String): String {
        val raw = server + "|" + getPortalType() + "|" + accountIdentity()
        val digest = java.security.MessageDigest.getInstance("SHA-256")
            .digest(raw.toByteArray(Charsets.UTF_8))
        return digest.take(8).joinToString("") { "%02x".format(it) }
    }

    fun accountScopeKey(): String =
        // Scope memakai server kanonis: preset publik dan preset
        // ZeroTier server fisik yang sama berbagi scope yang sama,
        // jadi ganti preset tidak memindahkan antrean gateway,
        // last-id, dan draft ke scope lain. Server lain tidak
        // berubah (kanonisnya dirinya sendiri).
        scopeKeyFor(net.gobes.billing.service.PaymentGatewayPolicy
            .canonicalServerScope(getServerBaseUrl()))

    /**
     * Scope akun lama bentuk alamat lain server yang sama (antrean
     * gateway preset ZeroTier sebelum scope disatukan). Hanya
     * untuk akun yang sedang login ini; kosong bila server bukan
     * pasangan preset atau belum ada identitas akun.
     */
    fun legacyAccountScopeKeys(): List<String> {
        if (accountIdentity() == "invalid-no-account") return emptyList()
        val current = accountScopeKey()
        return net.gobes.billing.service.PaymentGatewayPolicy
            .legacyServerScopes(getServerBaseUrl())
            .map { scopeKeyFor(it) }
            .filter { it != current }
            .distinct()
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
        prefs.edit().putString(KEY_AUTH_TOKEN, token).commit()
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

    fun saveCustomerInfo(id: Int, name: String, phone: String) =
        saveCustomerInfoLong(id.toLong(), name, phone)

    fun saveCustomerInfoLong(id: Long, name: String, phone: String) {
        val editor = prefs.edit()
            .putLong(KEY_CUSTOMER_ID + "_long", id)
            .putString(KEY_CUSTOMER_NAME, cleanDisplayName(name))
            .putString(KEY_CUSTOMER_PHONE, phone)
        if (id in Int.MIN_VALUE.toLong()..Int.MAX_VALUE.toLong()) {
            editor.putInt(KEY_CUSTOMER_ID, id.toInt())
        } else {
            // Audit 16 #20: ID >Int tetap di _long (scope memakai
            // ID Long sah, bukan hash token ID 0); hanya kunci Int
            // lama yang dihapus.
            editor.remove(KEY_CUSTOMER_ID)
        }
        editor.commit()
    }

    fun getCustomerIdLong(): Long {
        val longVal = runCatching {
            prefs.getLong(KEY_CUSTOMER_ID + "_long", 0L)
        }.getOrDefault(0L)
        if (longVal != 0L) return longVal
        return runCatching { prefs.getInt(KEY_CUSTOMER_ID, 0) }
            .getOrDefault(0).toLong()
    }

    fun getCustomerId(): Int {
        val id = getCustomerIdLong()
        return if (id in Int.MIN_VALUE.toLong()..Int.MAX_VALUE.toLong())
            id.toInt() else 0
    }
    fun getCustomerName(): String = cleanDisplayName(prefs.getString(KEY_CUSTOMER_NAME, ""))
    fun getCustomerPhone(): String = prefs.getString(KEY_CUSTOMER_PHONE, "") ?: ""

    fun isLoggedIn(): Boolean = !getAuthToken().isNullOrBlank()

    /**
     * Logout bersih: token, cookie web, token Voice AI,
     * portal, dan semua last-id dibersihkan (printer perangkat dan
     * gateway pembayaran tetap, seperti AliJaya; antrean gateway
     * ditahan sampai admin login lagi, attempts tidak dibakar).
     * Alamat server dan
     * nama ISP dipertahankan (konfigurasi perangkat, bukan akun) agar
     * login ulang tidak perlu mengetik server lagi.
     */
    fun logout(): Boolean {
        val scope = accountScopeKey()
        // Audit 27 #3: SATU pintu logout untuk semua jalur UI
        // (sebagian jalur dulu tidak menghentikan layanan):
        // hentikan GPS+FGS notifikasi SEBELUM token dibersihkan
        // (stop GPS menangkap token untuk memberi tahu server),
        // lalu tray dibersihkan + widget dikosongkan di bawah.
        try { net.gobes.billing.service.TechLocationService.stop(appContext) }
        catch (_: Exception) {}
        try {
            net.gobes.billing.service.NotificationForegroundService.stop(appContext)
        } catch (_: Exception) {}
        val editor = prefs.edit()
            .putString(KEY_PORTAL_TYPE, PORTAL_CUSTOMER)
            .putString(KEY_CUSTOM_PATH, "")
        val baseUrl = getServerBaseUrl()
        // v187: logout juga diberitahukan ke server (token API +
        // sesi web portal) SEBELUM token/cookie dibersihkan di
        // bawah. Best-effort di thread latar dengan timeout pendek:
        // logout lokal tidak pernah tertahan jaringan, dan kegagalan
        // server tidak membatalkan logout di HP. Preset LAN yang
        // gagal jaringan dicoba lewat www (server yang sama).
        val logoutToken = getAuthToken()
        val logoutPortalPath = getPortalPath()
        val logoutCookie = try {
            android.webkit.CookieManager.getInstance().getCookie(baseUrl)
                ?.takeIf { it.isNotBlank() }
        } catch (_: Exception) { null } ?: getWebSessionCookie()
        if (baseUrl.isNotBlank() &&
            (logoutToken.isNotBlank() || logoutCookie.isNotBlank())) {
            Thread {
                try {
                    val client = okhttp3.OkHttpClient.Builder()
                        .connectTimeout(4, java.util.concurrent.TimeUnit.SECONDS)
                        .readTimeout(4, java.util.concurrent.TimeUnit.SECONDS)
                        .followRedirects(false).followSslRedirects(false)
                        .build()
                    val jsonBody = "{}"
                    for (base in WwwFallback.bases(baseUrl)) {
                        var answered = false
                        // 1) Logout token API (server baru); 404 =
                        // server lama belum punya, lanjut sesi web.
                        if (logoutToken.isNotBlank()) {
                            try {
                                val req = okhttp3.Request.Builder()
                                    .url(base + "/api/customer/app/tech/logout")
                                    .header("Authorization", "Bearer $logoutToken")
                                    .post(jsonBody.toRequestBody(
                                        "application/json".toMediaType()))
                                    .build()
                                client.newCall(req).execute().use { resp ->
                                    answered = resp.code != 404
                                }
                            } catch (_: Exception) {}
                        }
                        // 2) Logout sesi web portal (cookie WebView).
                        val webLogoutPath = logoutPortalPath
                            .replace("/login", "/logout")
                        if (logoutCookie.isNotBlank() &&
                            webLogoutPath.endsWith("/logout")) {
                            try {
                                val req = okhttp3.Request.Builder()
                                    .url(base + webLogoutPath)
                                    .header("Cookie", logoutCookie)
                                    .post("".toRequestBody(
                                        "application/x-www-form-urlencoded"
                                            .toMediaType()))
                                    .build()
                                client.newCall(req).execute().use { resp ->
                                    if (resp.code != 404) answered = true
                                }
                            } catch (_: Exception) {}
                        }
                        // Server menjawab (bukan gagal jaringan):
                        // tidak perlu mencoba alamat berikutnya.
                        if (answered) break
                    }
                } catch (_: Exception) {}
            }.apply { isDaemon = true }.start()
        }
        clearAccountKeys(editor)
        editor.remove(KEY_WEB_SESSION_COOKIE + "_" + scope)
        val committed = editor.commit()
        clearExternalLastIds(scope)
        try {
            // Hanya cookie server ini yang kedaluwarsakan, bukan
            // semua cookie WebView (gateway pembayaran dll).
            val cm = android.webkit.CookieManager.getInstance()
            if (baseUrl.isNotBlank()) {
                val names = cm.getCookie(baseUrl)?.split(';')
                    ?.map { it.substringBefore('=').trim() }
                    ?.filter { it.isNotEmpty() }.orEmpty()
                for (name in names) {
                    for (path in listOf("/", "/admin", "/api")) {
                        cm.setCookie(baseUrl,
                            "$name=; Path=$path; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT")
                    }
                }
            }
            cm.flush()
        } catch (_: Exception) {}
        // v187: cache WebView akun lama dibersihkan saat logout
        // (halaman/asset portal akun sebelumnya tidak tertinggal
        // untuk akun berikutnya di HP yang sama). Cookie server
        // lain (gateway) tidak disentuh: hanya cache + riwayat.
        try {
            val web = android.webkit.WebView(appContext)
            web.clearCache(true)
            web.clearHistory()
            web.clearFormData()
            web.destroy()
        } catch (_: Exception) {}
        try {
            android.webkit.WebStorage.getInstance().deleteAllData()
        } catch (_: Exception) {}
        // Audit 16 #9: suara akun lama batal sesudah logout.
        try {
            net.gobes.billing.service.SoundboxSpeakerHelper
                .cancelNotActiveScope(accountScopeKey())
        } catch (_: Exception) {}
        // Audit 27 #3: notifikasi akun lama tidak tertinggal di
        // tray sesudah logout (isi bisa nominal/nama pelanggan),
        // dan widget langsung kosong (bukan angka akun lama).
        try {
            (appContext.getSystemService(Context.NOTIFICATION_SERVICE)
                as android.app.NotificationManager).cancelAll()
        } catch (_: Exception) {}
        try {
            net.gobes.billing.widget.TechMonitorWidgetProvider
                .refreshAll(appContext)
        } catch (_: Exception) {}
        return committed
    }

    // ─── AUTO-PAYMENT GATEWAY (KHUSUS ADMIN) ──────────────────────────────────
    fun isGatewayEnabled(): Boolean = prefs.getBoolean(KEY_GATEWAY_ENABLED, false)
    fun setGatewayEnabled(enabled: Boolean) {
        val editor = prefs.edit().putBoolean(KEY_GATEWAY_ENABLED, enabled)
        // Admin menghidupkan lagi = alasan reset lama sudah dibaca
        // dan ditindaklanjuti; jangan tampilkan terus.
        if (enabled) editor.remove(KEY_GATEWAY_RESET_NOTICE)
        editor.apply()
    }

    /** Alasan gateway terakhir dimatikan sistem ("" = tidak ada). */
    fun getGatewayResetNotice(): String =
        prefs.getString(KEY_GATEWAY_RESET_NOTICE, "") ?: ""

    /**
     * Scope antrean gateway milik admin terakhir di server ini.
     * Saat logout antrean tetap di scope itu (ditahan, tidak
     * diproses/dibakar); login admin yang sama melanjutkannya,
     * akun lain tidak mewarisi/mengirimnya.
     */
    fun rememberGatewayQueueScope(scope: String, server: String) {
        if (scope.isBlank() || server.isBlank()) return
        prefs.edit().putString(KEY_GATEWAY_QUEUE_SCOPE, scope)
            .putString(KEY_GATEWAY_QUEUE_SERVER,
                net.gobes.billing.service.PaymentGatewayPolicy
                    .canonicalServerScope(server)).apply()
    }
    fun getGatewayQueueScope(server: String): String {
        val storedServer = prefs.getString(KEY_GATEWAY_QUEUE_SERVER, "") ?: ""
        // Preset publik <-> ZeroTier server yang sama: scope
        // antrean tersimpan tetap ditemukan sesudah ganti preset
        // (termasuk catatan lama yang masih menyimpan alamat
        // ZeroTier-nya). Server benar-benar beda tetap kosong.
        if (!net.gobes.billing.service.PaymentGatewayPolicy
                .isSameServerScope(storedServer, server)) return ""
        return prefs.getString(KEY_GATEWAY_QUEUE_SCOPE, "") ?: ""
    }

    /**
     * Scope antrean gateway saat ini, satu pintu untuk listener
     * dan menu Gerbang Pembayaran: admin login = scope akunnya,
     * logout/peran lain = scope admin pemilik gateway terakhir di
     * server ini (antrean ditahan di sana, tidak dipindah).
     */
    fun gatewayQueueScopeKey(): String {
        val loggedInAsAdmin = getAuthToken().isNotBlank() &&
            getCustomerIdLong() > 0 && isAdmin()
        if (loggedInAsAdmin) return accountScopeKey()
        return getGatewayQueueScope(getServerBaseUrl())
            .ifBlank { accountScopeKey() }
    }

    fun getGatewaySecret(): String = prefs.getString(KEY_GATEWAY_SECRET, "") ?: ""
    fun setGatewaySecret(secret: String) = prefs.edit().putString(KEY_GATEWAY_SECRET, secret).apply()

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

    fun getWebSessionCookie(): String {
        val scoped = prefs.getString(
            KEY_WEB_SESSION_COOKIE + "_" + accountScopeKey(), null)
        if (scoped != null) return scoped
        // Legacy hanya bila scope valid; cookie akun lama tidak
        // dipakai sesudah ganti server/akun (clearAccountKeys).
        return if (hasValidAccountScope())
            prefs.getString(KEY_WEB_SESSION_COOKIE, "") ?: "" else ""
    }
    fun saveWebSessionCookie(cookie: String): Boolean =
        prefs.edit()
            .putString(KEY_WEB_SESSION_COOKIE + "_" + accountScopeKey(),
                cookie.take(8192))
            .putString(KEY_WEB_SESSION_COOKIE, cookie.take(8192))
            .commit()
    /** Token Voice AI hasil sinkronisasi settings server ("" = belum). */
    fun getVoiceApiToken(): String = prefs.getString(KEY_VOICE_API_TOKEN, "") ?: ""
    fun saveVoiceApiToken(token: String) =
        prefs.edit().putString(KEY_VOICE_API_TOKEN, token).commit()

    // Cursor scope snapshot + commit (audit 13 #11): siklus poll
    // menangkap scope di awal; ganti akun di tengah tidak menulis
    // cursor ke akun baru.
    fun getSoundboxLastSeenId(scope: String = accountScopeKey()): Long =
        runCatching { prefs.getLong(KEY_SOUNDBOX_LAST_ID + "_" + scope, 0L) }.getOrDefault(0L)
    fun saveSoundboxLastSeenId(id: Long, scope: String = accountScopeKey()): Boolean =
        prefs.edit().putLong(KEY_SOUNDBOX_LAST_ID + "_" + scope, id)
            // Audit 27 #4: baseline persisten terpisah dari nilai
            // cursor. DB restore bisa menurunkan cursor ke 0;
            // tanpa penanda ini restart menganggap belum baseline
            // dan event/tiket baru pertama tertelan diam.
            .putBoolean(KEY_SOUNDBOX_LAST_ID + "_baseline_" + scope, true)
            .commit()
    fun hasSoundboxBaseline(scope: String = accountScopeKey()): Boolean =
        getSoundboxLastSeenId(scope) > 0 ||
            runCatching {
                prefs.getBoolean(KEY_SOUNDBOX_LAST_ID + "_baseline_" + scope, false)
            }.getOrDefault(false)
    fun getTicketLastSeenId(scope: String = accountScopeKey()): Long =
        runCatching { prefs.getLong("key_ticket_last_id_" + scope, 0L) }.getOrDefault(0L)
    fun saveTicketLastSeenId(id: Long, scope: String = accountScopeKey()): Boolean =
        prefs.edit().putLong("key_ticket_last_id_" + scope, id)
            .putBoolean("key_ticket_baseline_" + scope, true).commit()
    fun hasTicketBaseline(scope: String = accountScopeKey()): Boolean =
        getTicketLastSeenId(scope) > 0 ||
            runCatching {
                prefs.getBoolean("key_ticket_baseline_" + scope, false)
            }.getOrDefault(false)

    /**
     * Kunci idempotency + isian yang hasilnya BELUM PASTI, persisten
     * per server+portal+akun: proses HP mati / layar dibangun ulang
     * tidak membuat kunci baru yang bisa menggandakan uang/stok.
     * Nilai disimpan apa adanya (JSON kecil dari pemanggil); commit()
     * sinkron agar tersimpan SEBELUM request dikirim.
     */
    fun savePendingSubmit(scope: String, value: String,
        accountScope: String = accountScopeKey()) {
        prefs.edit().putString(
            "key_pending_" + scope + "_" + accountScope, value).commit()
    }
    fun getPendingSubmit(scope: String,
        accountScope: String = accountScopeKey()): String =
        runCatching {
            prefs.getString("key_pending_" + scope + "_" + accountScope, "")
                ?: ""
        }.getOrDefault("")
    fun clearPendingSubmit(scope: String,
        accountScope: String = accountScopeKey()) {
        prefs.edit().remove(
            "key_pending_" + scope + "_" + accountScope).commit()
    }
}

/**
 * Fallback alamat publik GobesNet (v187): preset LAN/ZeroTier yang
 * gagal JARINGAN dicoba sekali lewat https://www.gobes.my.id —
 * server fisik yang sama (pola AttendanceFetch/DashboardFetchPolicy
 * untuk status absen, kini disamakan ke login, kirim absen, sync
 * antrean, dan GPS). Keputusan Imam: token ke www dianggap aman.
 *
 * Hanya base LAN/lokal (IP privat, .local, nama satu label) yang
 * boleh dialihkan; server publik lain TIDAK pernah dialihkan agar
 * kredensialnya tidak terkirim ke host GobesNet. HTTP yang dijawab
 * server (401/403/4xx/5xx) tidak di-retry di sini — itu jawaban
 * pasti server, bukan kegagalan jaringan.
 */
object WwwFallback {
    const val PUBLIC_BASE = "https://www.gobes.my.id"

    /** Base percobaan berurutan: utama, lalu www bila utama LAN. */
    fun bases(primary: String): List<String> {
        val clean = primary.trim().trimEnd('/')
        if (clean.isEmpty()) return listOf(PUBLIC_BASE)
        return if (net.gobes.billing.util.DashboardFetchPolicy.isLanBase(clean) &&
            clean != PUBLIC_BASE) listOf(clean, PUBLIC_BASE)
        else listOf(clean)
    }

    fun isLanBase(base: String): Boolean =
        net.gobes.billing.util.DashboardFetchPolicy.isLanBase(base)

    /**
     * Interceptor OkHttp: request yang gagal jaringan (IOException)
     * dan lolos [allow] dicoba sekali ke www dengan isi persis
     * sama. Pemanggil wajib membatasi [allow] ke jalur yang
     * aman diulang (login, absen ber-clientRequestId, sync
     * idempotent, GPS) agar POST non-idempoten tidak dobel.
     */
    fun interceptor(allow: (okhttp3.Request) -> Boolean): okhttp3.Interceptor =
        okhttp3.Interceptor { chain ->
            val request = chain.request()
            try {
                chain.proceed(request)
            } catch (e: java.io.IOException) {
                val url = request.url
                val origin = url.scheme + "://" + url.host +
                    if (url.port == 80 || url.port == 443) "" else ":" + url.port
                if (!allow(request) || !isLanBase(origin)) throw e
                val fallbackUrl = url.newBuilder()
                    .scheme("https").host("www.gobes.my.id").port(443).build()
                chain.proceed(request.newBuilder().url(fallbackUrl).build())
            }
        }
}

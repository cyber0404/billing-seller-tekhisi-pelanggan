package net.gobes.billing.service

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.content.pm.PackageManager
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.app.NotificationCompat
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import net.gobes.billing.data.pref.SessionManager
import java.util.Calendar

/**
 * Kebijakan notifikasi GobesNet (satu sumber untuk Admin/Teknisi/Kasir):
 * - Admin semua; Teknisi tugas/tiket/absen/darurat/gangguan +
 *   briefing/report 1 jam miliknya TANPA nominal; Kasir
 *   pembayaran/tagihan/setoran/top-up; Seller
 *   voucher/saldo/top-up/PPPoE/stok/briefing miliknya; Kolektor setoran/
 *   pembayaran miliknya. Allowlist kategori sama matriks server
 *   (utils/notificationMatrix.js), tipe tak dikenal gagal tertutup.
 * - Kritis (gangguan massal, router mati, darurat; Admin juga
 *   brute force/backup gagal/WA mati) = layar peringatan layar
 *   penuh, bunyi SATU jalur (TTS jalur alarm, atau ringtone alarm
 *   bila suara dimatikan), menembus jam tenang aplikasi. Menembus
 *   mode Jangan Ganggu Android hanya bila pengguna memberi izin
 *   Akses Jangan Ganggu; tanpa izin itu Android yang memutuskan.
 * - Non-kritis hormat jam tenang 21.00-06.00 WIB (sama WA): popup
 *   DITUNDA sampai pagi (06.00 WIB), bukan hilang/didiamkan.
 *   Pengecualian HANYA report_done/ticket_completed (audit 16):
 *   popup+suara tembus, bukan kritis layar penuh.
 * - Suara tidak pernah dobel: popup yang dibacakan TTS memakai
 *   channel SENYAP (setSilent tidak cukup di Android 8+, channel
 *   yang menentukan bunyi), tanpa bel chime tambahan.
 */
object NotificationPolicy {
    const val CHANNEL_CRITICAL = "gobes_critical_v2"
    const val CHANNEL_CRITICAL_DND = "gobes_critical_dnd_v3"
    const val CHANNEL_ALERT = "gobes_alert_v2"
    const val CHANNEL_QUIET = "gobes_quiet_v2"
    // Channel senyap berversi baru: notifikasi yang suaranya lewat
    // TTS (atau memang diam) tidak boleh ikut membunyikan ringtone
    // channel lama. Importance HIGH agar tetap heads-up.
    const val CHANNEL_ALERT_SILENT = "gobes_alert_silent_v1"
    const val CHANNEL_CRITICAL_SILENT = "gobes_critical_silent_v1"

    /** Audit42 #6: normalisasi tipe sama server
     *  (trim/kapital/spasi/strip -> underscore). */
    fun normalizeType(type: String): String =
        type.trim().lowercase()
            .replace(Regex("[\\s\\-./\\\\]+"), "_") // Audit45 #10 bertitik/slash
            .replace(Regex("_+"), "_")
            .trim('_')

    private val criticalTypes = setOf(
        "login_failed", "security_alert", "mass_offline", "router_down",
        "emergency_mass", "wa_down", "backup_failed"
    )

    /**
     * Matriks popup per peran (pengaman sisi APK, server juga menyaring):
     * - Admin: semua. Bunyi kritis + briefing/report segar jam
     *   kerja (Audit33); info lain badge/riwayat diam.
     * - Teknisi: tugas/tiket/absen/darurat/gangguan + briefing
     *   teknisi + report 1 jam teknisi miliknya, TANPA nominal
     *   (keuangan ditolak + teks dibersihkan dari Rp).
     * - Kasir: pembayaran/tagihan/setoran/top-up/absen miliknya, tanpa gangguan.
     * - Seller: voucher/saldo/top-up/PPPoE ditangani/stok/briefing miliknya saja.
     * - Kolektor: setoran/pembayarannya saja.
     */
    /** Kategori tipe, cermin categoryOf matriks server. */
    fun categoryOf(type: String): String {
        val t = normalizeType(type)
        return when {
            t == "seller_voucher_sale" || t == "voucher_sale" -> "voucher_sale"
            Regex("^(emergency|emergency_mass|mass_offline|router_down|outage_mass|network_outage)$").containsMatchIn(t) -> "darurat"
            Regex("^(darurat|gangguan_massal|offline_massal|router_mati|mikrotik_mati)(_|$)").containsMatchIn(t) -> "darurat" // Audit45 #10
            Regex("^(gangguan|jaringan_|koneksi_|pelanggan_offline|pelanggan_online)").containsMatchIn(t) -> "gangguan"
            Regex("^(mass_offline|mass_online|router_down|router_up|emergency|emergency_mass|outage_mass|outage_recovery|outage|network_outage|network_recovery|ap_voucher_offline|ap_voucher_online|ont_|user_offline|user_online|pon_full|monitoring_|mikrotik_intrusion|acs_|olt_)").containsMatchIn(t) -> "gangguan"
            Regex("^attendance(_|$)|^absen").containsMatchIn(t) -> "absen"
            t == "ticket_assigned" || t == "ticket_assigned_admin" ||
                Regex("^task_|^tugas_|^penugasan").containsMatchIn(t) -> "tugas"
            Regex("^ticket_|^report_done$|^ticket$|^tiket(_|$)|^laporan_selesai$").containsMatchIn(t) -> "tiket"
            t == "seller_pppoe_payment" -> "pembayaran_pppoe"
            Regex("^seller_stock_|^agent_stock_").containsMatchIn(t) -> "stok_seller"
            Regex("^seller_balance_|^balance(_|$)|^saldo(_|$)").containsMatchIn(t) -> "saldo"
            Regex("topup|top_up|^isi_saldo").containsMatchIn(t) -> "topup"
            Regex("^collector_deposit|^setoran").containsMatchIn(t) -> "setoran"
            Regex("^invoice_|^billing_|^broadcast_tagihan$|^isolated$|^unisolated$|^isolir|^tagihan|^tunggakan").containsMatchIn(t) -> "tagihan"
            Regex("^payment|^pembayaran").containsMatchIn(t) || t == "donation" -> "pembayaran"
            Regex("^laporan_jam|^report_jam").containsMatchIn(t) -> "hourly_report"
            Regex("^daily_report$|^tech_daily|^laporan").containsMatchIn(t) -> "laporan"
            Regex("^customer_new$|^registration|^pendaftaran|^pelanggan_baru").containsMatchIn(t) -> "pendaftaran"
            Regex("^briefing").containsMatchIn(t) -> "briefing"
            Regex("^hourly_report").containsMatchIn(t) -> "hourly_report"
            t == "stock_transfer" -> "stok_teknisi"
            Regex("^stock_|^stok(_|$)").containsMatchIn(t) -> "stok"
            Regex("^ewallet").containsMatchIn(t) -> "keuangan"
            Regex("^tech_(gps|battery|geofence|out|back|location)|^gps_|^battery_|^geofence").containsMatchIn(t) -> "monitoring_teknisi"
            Regex("^login_failed$|^brute|^security|^keamanan|^login_gagal").containsMatchIn(t) -> "keamanan"
            else -> "sistem"
        }
    }

    // Audit43 #10: super_admin/super-admin sama admin.
    fun normalizeRole(role: String): String {
        val r = normalizeType(role)
        return if (r in setOf("super_admin", "superadmin", "administrator",
                "root", "owner")) SessionManager.PORTAL_ADMIN else role
    }

    fun roleAllowed(role: String, type: String): Boolean {
        val cat = categoryOf(type)
        val t = normalizeType(type)
        return when (normalizeRole(role)) {
            SessionManager.PORTAL_ADMIN -> true
            SessionManager.PORTAL_TECH ->
                // Briefing/report hanya tipe teknisi (pemilik
                // dicek fail-closed di poller, Audit33 #1).
                cat in setOf("tugas", "tiket", "absen", "darurat", "gangguan", "stok_teknisi", "laporan", "stok", "pendaftaran") ||
                    (cat == "briefing" &&
                        Regex("^briefing_(tech|teknisi)").containsMatchIn(t)) ||
                    (cat == "hourly_report" &&
                        Regex("^(hourly_report_tech|laporan_jam_teknisi|laporan_jam_tech|report_jam_teknisi|report_jam_tech)(_|$)").containsMatchIn(t)) // Audit45 integrasi
            SessionManager.PORTAL_CASHIER ->
                // Sama matriks server CASHIER_CATEGORIES, termasuk
                // absen miliknya sendiri (owner dicek di poller).
                cat in setOf("pembayaran", "pembayaran_pppoe", "tagihan", "setoran", "topup", "absen")
            SessionManager.PORTAL_AGENT ->
                cat in setOf("voucher_sale", "saldo", "topup", "pembayaran_pppoe", "stok_seller", "pembayaran") ||
                    (cat == "briefing" && t.startsWith("briefing_seller"))
            SessionManager.PORTAL_COLLECTOR ->
                cat in setOf("setoran", "pembayaran", "absen")
            else -> false
        }
    }

    /**
     * Pemilik briefing/report lapis kedua APK (Audit33 #1,
     * cermin ownerExactly matriks server, seperti absen):
     * teknisi wajib technicianId miliknya, seller wajib
     * agentId miliknya; field rusak/konflik/kosong = tertutup.
     * null = bukan briefing/report (aturan lain berlaku).
     */
    /** Briefing/report MILIK peran ini (Audit34 #1, cermin
     *  isOwnBriefingOrHourly server): admin hanya
     *  briefing_admin + hourly_report_admin. */
    fun isOwnBriefingOrHourly(role: String, type: String): Boolean {
        val t = normalizeType(type)
        return when {
            t.startsWith("briefing") -> when (normalizeRole(role)) {
                SessionManager.PORTAL_ADMIN ->
                    Regex("^briefing_admin(_|$)").containsMatchIn(t)
                SessionManager.PORTAL_TECH ->
                    Regex("^briefing_(tech|teknisi)(_|$)").containsMatchIn(t)
                SessionManager.PORTAL_AGENT ->
                    Regex("^briefing_seller(_|$)").containsMatchIn(t)
                else -> false
            }
            Regex("^(hourly_report|laporan_jam|report_jam)").containsMatchIn(t) ->
                when (normalizeRole(role)) {
                SessionManager.PORTAL_ADMIN ->
                    Regex("^(hourly_report_admin|laporan_jam_admin|report_jam_admin)$").containsMatchIn(t)
                SessionManager.PORTAL_TECH ->
                    Regex("^(hourly_report_tech|laporan_jam_teknisi|laporan_jam_tech|report_jam_teknisi|report_jam_tech)(_|$)").containsMatchIn(t)
                else -> false
            } // Audit45 integrasi laporan_jam
            else -> false
        }
    }

    /** Kunci suara bersama slot 17.00 (Audit34 #2): briefing
     *  sore + report jam 17 tanggal sama = SATU bunyi per
     *  akun; yang kedua popup senyap. Kosong = bukan slot 17. */
    fun slot17SoundKey(
        type: String, payload: org.json.JSONObject?
    ): String {
        val cat = categoryOf(type)
        if (cat != "briefing" && cat != "hourly_report") return ""
        val slotHour = net.gobes.billing.util.JsonRows
            .strictLong(payload, "slotHour")?.toInt()
        val slotName = net.gobes.billing.util.JsonRows
            .clean(payload, "slotName").lowercase()
        val is17 = slotHour == 17 ||
            (cat == "briefing" && slotName in
                setOf("sore", "petang", "sore hari", "evening", "afternoon", "17:00", "17.00", "jam 17.00")) // Audit45 integrasi slot petang
        if (!is17) return ""
        val date = net.gobes.billing.util.JsonRows.clean(payload, "date")
        return "slot17-sound:" + date.ifBlank { "tanpa-tanggal" }
    }

    fun ownedBriefingOrHourlyVisible(
        role: String, type: String,
        payload: org.json.JSONObject?, myId: Long
    ): Boolean? {
        val cat = categoryOf(type)
        if (cat != "briefing" && cat != "hourly_report") return null
        // Audit34 #1: admin tetap boleh riwayat/badge salinan
        // peran lain (visible), tetapi poller memaksanya
        // history-only senyap — tidak pernah popup/suara.
        if (role == SessionManager.PORTAL_ADMIN) return true
        val t = normalizeType(type)
        val keys = when {
            role == SessionManager.PORTAL_TECH &&
                ((cat == "briefing" &&
                    Regex("^briefing_(tech|teknisi)").containsMatchIn(t)) ||
                    (cat == "hourly_report" &&
                        Regex("^(hourly_report_tech|laporan_jam_teknisi|laporan_jam_tech|report_jam_teknisi|report_jam_tech)(_|$)").containsMatchIn(t))) -> // Audit45 integrasi
                listOf("technicianId", "technician_id", "techId",
                    "tech_id", "employeeId", "employee_id")
            role == SessionManager.PORTAL_AGENT &&
                cat == "briefing" && t.startsWith("briefing_seller") ->
                listOf("agentId", "sellerId", "agent_id", "seller_id")
            else -> return false
        }
        if (myId <= 0L || payload == null) return false
        var owner = 0L
        for (k in keys) {
            if (!payload.has(k) || payload.isNull(k)) continue
            val parsed = net.gobes.billing.util.JsonRows
                .strictIdLong(payload, k) ?: return false
            if (owner == 0L) owner = parsed
            else if (owner != parsed) return false
        }
        return owner > 0L && owner == myId
    }

    /**
     * Report 1 jam SEGAR (Audit33 #3, cermin server): slot
     * 07.00-20.00 tanggal Jakarta hari ini, sekarang bukan jam
     * tenang, umur kejadian <30 menit. Basi/malam/terlambat
     * = riwayat/badge saja, tidak popup/suara susulan.
     */
    fun hourlyReportFresh(
        payload: org.json.JSONObject?, createdTs: Long,
        now: Long = System.currentTimeMillis()
    ): Boolean {
        val cal = Calendar.getInstance(
            java.util.TimeZone.getTimeZone("Asia/Jakarta"))
        cal.timeInMillis = now
        val nowHour = cal.get(Calendar.HOUR_OF_DAY)
        if (nowHour < 7 || nowHour > 20 || inQuietHours(nowHour)) {
            return false
        }
        val slot = net.gobes.billing.util.JsonRows
            .strictLong(payload, "slotHour")?.toInt()
        if (slot != null && (slot < 7 || slot > 20 ||
                slot > nowHour || slot < nowHour - 1)) return false
        val date = net.gobes.billing.util.JsonRows.clean(payload, "date")
        if (date.isNotBlank()) {
            val today = String.format(java.util.Locale.US,
                "%04d-%02d-%02d", cal.get(Calendar.YEAR),
                cal.get(Calendar.MONTH) + 1,
                cal.get(Calendar.DAY_OF_MONTH))
            if (date != today) return false
        }
        if (createdTs > 0L) {
            val age = now - createdTs
            return age >= -5 * 60 * 1000L && age < 30 * 60 * 1000L
        }
        return slot != null && slot == nowHour &&
            cal.get(Calendar.MINUTE) < 30
    }

    /**
     * Teknisi tidak boleh melihat nominal: hapus pola Rp/rupiah dari
     * teks/suara. Artefak "$1"/"$2" dari teks server juga dibersihkan,
     * tidak pernah tampil/dibacakan mentah.
     */
    fun sanitizeForRole(role: String, text: String): String {
        val noArtifact = text.replace(Regex("\\$\\d+"), "").replace(Regex("\\s+"), " ").trim()
        if (role == SessionManager.PORTAL_ADMIN) return noArtifact
        if (role != SessionManager.PORTAL_TECH) {
            // Rahasia dibersihkan untuk SEMUA non-admin (audit 15);
            // nominal tetap boleh kasir/seller/kolektor.
            return noArtifact
                .replace(Regex("(?i)\\b(wifi_?kata sandi|ssid_?kata sandi|pppoe_?kata sandi|hotspot_?kata sandi|voucher_?kata sandi|kata sandi|passwd|secret|token)\\s*[:=]\\s*\\S+"), "$1=disembunyikan")
                .replace(Regex("(?i)\\b(kata sandi|passwd|kata\\s*sandi|sandi|secret|token|api\\s*key|kunci\\s*rahasia)(\\s+(?:wifi|ssid|pppoe|hotspot|voucher|akses|access|masuk|gateway|webhook))?\\s*[:=]?\\s+\\S+"), "$1$2 disembunyikan")
                .replace(Regex("(?i)\\b(access_?token|refresh_?token|auth_?token|webhook_?secret|gateway_?secret|client_?secret|api_?key|private_?key)\\s*[:=]\\s*\\S+"), "$1=disembunyikan")
        }
        // Audit putaran 12: HANYA pola uang yang disembunyikan.
        // Nomor HP, tanggal, jam, IP, dan nomor tiket teknisi
        // wajib utuh (dulu HP 08xxxxxxxx ikut jadi "nominal").
        val kept = mutableListOf<String>()
        fun protect(pattern: Regex, src: String): String =
            pattern.replace(src) { m ->
                kept.add(m.value)
                "\u0001" + (kept.size - 1) + "\u0002"
            }
        var s = noArtifact
        // HP Indonesia (+62/62/0 + 8xx, boleh spasi/strip).
        s = protect(Regex("(?<!\\d)(?:\\+?62|0)8(?:[\\s-]?\\d){7,12}(?!\\d)"), s)
        // Tanggal ISO + d/m/Y + d-m-Y + "24 Desember 2026".
        s = protect(Regex("\\b\\d{4}-\\d{2}-\\d{2}(?:[ T]\\d{2}[:.]\\d{2}(?::\\d{2})?)?\\b"), s)
        s = protect(Regex("\\b\\d{1,2}[/-]\\d{1,2}[/-]\\d{2,4}\\b"), s)
        s = protect(Regex("(?i)\\b\\d{1,2}\\s+(januari|februari|maret|april|mei|juni|juli|agustus|september|oktober|november|desember)\\s+\\d{4}\\b"), s)
        // Jam HH.mm/HH:mm dan IP dan tiket #12345.
        s = protect(Regex("\\b\\d{1,2}[:.]\\d{2}(?:[:.]\\d{2})?\\s*(WIB|WITA|WIT)?\\b"), s)
        s = protect(Regex("\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b"), s)
        s = protect(Regex("#\\d+"), s)
        s = s
            // Audit 13 #13: key=value nominal/rahasia + IDR + ringkas.
            .replace(Regex("(?i)\\b(balance(?:_?before|_?after)?|total(?:_?amount)?|grand_?total|harga|price|fee|admin_?fee|profit|keuntungan|komisi|commission|saldo|omzet|revenue|nominal|amount|income|expense|unpaid|tunggakan)\\s*[:=]\\s*(?:Rp\\.?\\s*)?[0-9][0-9.,]*(?:\\s*(?:rb|k|ribu|juta))?"), "$1=nominal disembunyikan")
            .replace(Regex("(?i)\\b(wifi_?kata sandi|ssid_?kata sandi|pppoe_?kata sandi|hotspot_?kata sandi|voucher_?kata sandi|kata sandi|passwd|secret|token)\\s*[:=]\\s*\\S+"), "$1=disembunyikan")
            // Audit 14: "kata sandi wifi: abc", "kata sandi wifi abc",
            // "token akses abc", kunci token/secret luas.
            .replace(Regex("(?i)\\b(kata sandi|passwd|kata\\s*sandi|sandi|secret|token|api\\s*key|kunci\\s*rahasia)(\\s+(?:wifi|ssid|pppoe|hotspot|voucher|akses|access|masuk|gateway|webhook))?\\s*[:=]?\\s+\\S+"), "$1$2 disembunyikan")
            .replace(Regex("(?i)\\b(access_?token|refresh_?token|auth_?token|webhook_?secret|gateway_?secret|client_?secret|api_?key|private_?key)\\s*[:=]\\s*\\S+"), "$1=disembunyikan")
            .replace(Regex("(?i)\\bIDR\\s*[0-9][0-9.,]*"), "IDR nominal disembunyikan")
            .replace(Regex("(?i)\\b[0-9][0-9.,]*\\s*IDR\\b"), "nominal disembunyikan IDR")
            .replace(Regex("(?i)Rp\\.?\\s*[0-9][0-9.,]*(?:\\s*(?:rb|k|ribu|juta))?"), "nominal disembunyikan")
            .replace(Regex("(?i)\\b[0-9]+(?:[.,][0-9]+)?\\s*(?:rb|jt)\\b"), "nominal disembunyikan")
            .replace(Regex("(?i)\\b[0-9]+(?:[.,][0-9]+)?k\\b"), "nominal disembunyikan")
            .replace(Regex("(?i)[0-9][0-9.,]*\\s*rupiah"), "nominal disembunyikan")
            .replace(Regex("(?i)\\b(nominal|omzet|saldo|harga|total|sebesar|tagihan|bayar|pembayaran|setoran|profit|fee|balance)\\s*[:=]?\\s*[0-9][0-9.,]*"), "$1 nominal disembunyikan")
            .replace(Regex("(?i)\\b[0-9]+(?:[.,][0-9]+)?\\s*(ribu|juta)(\\s*rupiah)?\\b"), "nominal disembunyikan")
            // Nominal ribuan bertitik (150.000) + polos >=5 digit.
            .replace(Regex("(?<![#\\w])\\d{1,3}(?:\\.\\d{3})+\\b"), "nominal disembunyikan")
            .replace(Regex("(?<![#\\w])[0-9]{5,}\\b"), "nominal disembunyikan")
        // Pulihkan yang dilindungi persis seperti aslinya.
        return Regex("\u0001(\\d+)\u0002").replace(s) { m ->
            kept.getOrNull(m.groupValues[1].toIntOrNull() ?: -1) ?: m.value
        }
    }

    /**
     * Kunci suara insiden bersama antar-poller: hash teks suara
     * ternormalisasi. Outage/brute-force yang sama datang lewat
     * AdminNotify (popup) DAN Soundbox (suara) dengan teks sama
     * persis dari server; yang pertama mengklaim yang berbunyi,
     * popup tetap tampil. Peringatan tidak hilang, tidak dobel.
     */
    fun incidentVoiceKey(speech: String): String {
        val norm = speech.lowercase()
            .replace(Regex("[^\\p{L}\\p{N}]+"), " ").trim()
        if (norm.isBlank()) return ""
        val digest = java.security.MessageDigest.getInstance("SHA-256")
            .digest(norm.toByteArray(Charsets.UTF_8))
        return "incident-voice:" + digest.take(8)
            .joinToString("") { "%02x".format(it) }
    }

    /** Jam 06.00 WIB berikutnya (akhir jam tenang) dalam epoch millis. */
    fun nextMorningMillis(now: Long = System.currentTimeMillis()): Long {
        val cal = Calendar.getInstance(java.util.TimeZone.getTimeZone("Asia/Jakarta"))
        cal.timeInMillis = now
        cal.set(Calendar.HOUR_OF_DAY, 6); cal.set(Calendar.MINUTE, 0)
        cal.set(Calendar.SECOND, 0); cal.set(Calendar.MILLISECOND, 0)
        if (cal.timeInMillis <= now) cal.add(Calendar.DAY_OF_YEAR, 1)
        return cal.timeInMillis
    }

    /** Badge belum dibaca + riwayat lokal 50 terakhir (semua peran). */
    private fun historyPrefs(
        context: Context, role: String,
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ) = context.getSharedPreferences(
        "notif_history_" + role.replace(Regex("[^A-Za-z0-9_-]"), "_") + "_" + scope,
        Context.MODE_PRIVATE)

    /**
     * Riwayat idempoten per [eventKey] (audit 14): event yang sama
     * diproses ulang tidak menggandakan riwayat/unread. Mengembalikan
     * unread, atau -1 bila commit gagal (pemanggil tidak boleh
     * menganggap riwayat terbukti tercatat).
     */
    @Synchronized
    fun recordHistory(
        context: Context, role: String, title: String, body: String,
        eventKey: String = "",
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ): Int {
        val prefs = historyPrefs(context, role, scope)
        val old = prefs.getString("items", "") ?: ""
        val oldItems = old.split("\n").filter { it.isNotBlank() }
        // Audit 18 #14: dedupe eventKey TERPISAH dan jauh lebih
        // panjang dari riwayat tampil 50. Dulu eventKey ikut
        // terbuang sesudah 50 riwayat baru, replay event lama
        // menggandakan riwayat/unread. Daftar kunci terurut 500
        // (hash, bukan kunci mentah panjang) disimpan sendiri.
        fun keyHash(k: String): String =
            java.security.MessageDigest.getInstance("SHA-256")
                .digest(k.toByteArray(Charsets.UTF_8)).take(12)
                .joinToString("") { "%02x".format(it) }
        val dedupeHashes = (prefs.getString("event_key_hashes", "") ?: "")
            .split(",").filter { it.isNotBlank() }.toMutableList()
        // Migrasi: kunci yang masih ada di 50 riwayat ikut daftar.
        for (line in oldItems) {
            val k = line.split("\t").getOrNull(3)?.takeIf { it.isNotBlank() }
            if (k != null && keyHash(k) !in dedupeHashes) dedupeHashes.add(keyHash(k))
        }
        if (eventKey.isNotBlank() && keyHash(eventKey) in dedupeHashes) {
            return prefs.getInt("unread", 0)
        }
        val count = prefs.getInt("unread", 0) + 1
        val item = System.currentTimeMillis().toString() + "\t" +
            title.replace("\t", " ").replace("\n", " ") + "\t" +
            body.replace("\t", " ").replace("\n", " ") + "\t" +
            eventKey.replace("\t", " ").replace("\n", " ")
        val items = (listOf(item) + oldItems).take(50)
        if (eventKey.isNotBlank()) dedupeHashes.add(keyHash(eventKey))
        val ok = prefs.edit().putInt("unread", count)
            .putString("items", items.joinToString("\n"))
            .putString("event_key_hashes",
                dedupeHashes.takeLast(500).joinToString(","))
            .commit()
        return if (ok) count else -1
    }
    fun unreadCount(
        context: Context, role: String,
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ): Int = historyPrefs(context, role, scope).getInt("unread", 0)
    fun clearUnread(
        context: Context, role: String,
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ): Boolean = historyPrefs(context, role, scope)
        .edit().putInt("unread", 0).commit()
    fun historyText(
        context: Context, role: String,
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ): String {
        val prefs = historyPrefs(context, role, scope)
        val items = (prefs.getString("items", "") ?: "").split("\n").filter { it.isNotBlank() }
        if (items.isEmpty()) return "Belum ada riwayat notifikasi di HP ini."
        val fmt = java.text.SimpleDateFormat("dd/MM HH.mm", java.util.Locale("id", "ID"))
        return items.take(10).joinToString("\n") { line ->
            val parts = line.split("\t")
            val jam = parts.getOrNull(0)?.toLongOrNull()?.let { fmt.format(java.util.Date(it)) } ?: ""
            "• " + jam + " " + (parts.getOrNull(1) ?: "") +
                (parts.getOrNull(2)?.takeIf { it.isNotBlank() }?.let { " — " + it } ?: "")
        }
    }

    /**
     * Kritis popup: darurat/gangguan (Admin+Teknisi) dan kritis
     * keamanan/backup/WA (Admin; teknisi tidak menerima tipenya).
     * Severity critical saja tidak cukup (mis. stok kritis bukan
     * layar peringatan).
     */
    fun isCritical(type: String, severity: String = ""): Boolean {
        val t = normalizeType(type)
        if (t in criticalTypes) return true
        val cat = categoryOf(t)
        if (cat == "darurat") return true
        if (cat != "gangguan") return false
        return severity.equals("critical", ignoreCase = true) ||
            severity.equals("warning", ignoreCase = true) ||
            Regex("terputus|down|outage|intrusion").containsMatchIn(t)
    }

    /** Jam sekarang menurut WIB (Asia/Jakarta), bukan zona waktu HP. */
    fun wibHour(): Int =
        Calendar.getInstance(java.util.TimeZone.getTimeZone("Asia/Jakarta"))
            .get(Calendar.HOUR_OF_DAY)

    fun inQuietHours(hour: Int = wibHour()): Boolean =
        hour >= 21 || hour < 6

    /** Satu-satunya pengecualian jam tenang aplikasi (audit 16).
     * Persis dua tipe; ticket_status/ticket_completed_admin TIDAK. */
    fun isQuietExempt(type: String): Boolean =
        normalizeType(type) in setOf("report_done", "ticket_completed",
            "laporan_selesai", "tiket_selesai") // Audit45 #10

    /** Diam hanya untuk non-kritis pada jam tenang 21.00-06.00 WIB,
     * kecuali laporan selesai teknisi di atas. */
    fun isQuiet(type: String, severity: String = "", hour: Int = wibHour()): Boolean =
        !isCritical(type, severity) && !isQuietExempt(type) &&
            inQuietHours(hour)

    /**
     * Suara wajib teknisi (Imam 31 Des 2026): jam kerja
     * 07.00-21.00 WIB tugas/tiket/absen/briefing teknisi
     * WAJIB bunyi tanpa kecuali; saklar suara teknisi
     * dicabut dan server sound=false tidak membisukan.
     * Cermin techMandatorySound matriks server. Peran lain
     * tidak berubah.
     */
    fun techMandatorySound(
        role: String, type: String, hour: Int = wibHour()
    ): Boolean {
        if (normalizeRole(role) != SessionManager.PORTAL_TECH) return false
        if (hour < 7 || hour >= 21) return false
        val cat = categoryOf(type)
        if (cat !in setOf("tugas", "tiket", "absen", "briefing")) return false
        if (cat == "briefing" && !isOwnBriefingOrHourly(role, type)) return false
        return true
    }

    data class NotifHealth(
        val permissionOk: Boolean,
        val channelOk: Boolean,
        val batteryExempt: Boolean
    ) {
        val problems: List<String> get() = listOfNotNull(
            if (!permissionOk) "izin notifikasi dimatikan" else null,
            if (!channelOk) "bunyi notifikasi diturunkan di Pengaturan HP" else null,
            if (!batteryExempt) "baterai dibatasi (aplikasi bisa dibunuh HP)" else null
        )
        val healthy: Boolean get() = problems.isEmpty()
    }

    /** Kesehatan notifikasi HP teknisi untuk banner + laporan
     *  ke admin lewat polling. Channel yang belum dibuat
     *  dianggap sehat (dibuat ensureChannels sebelum bunyi). */
    fun notifHealth(context: Context): NotifHealth {
        val permissionOk = hasNotificationPermission(context)
        var channelOk = true
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                ensureChannels(context)
                val manager = context.getSystemService(
                    Context.NOTIFICATION_SERVICE) as NotificationManager
                val alert = manager.getNotificationChannel(CHANNEL_ALERT)
                if (alert != null &&
                    (alert.importance < NotificationManager.IMPORTANCE_HIGH ||
                        alert.sound == null)) channelOk = false
                val silent = manager.getNotificationChannel(CHANNEL_ALERT_SILENT)
                if (silent != null &&
                    silent.importance < NotificationManager.IMPORTANCE_HIGH) {
                    channelOk = false
                }
            } catch (_: Exception) {}
        }
        var batteryExempt = true
        try {
            val pm = context.getSystemService(Context.POWER_SERVICE)
                as android.os.PowerManager
            batteryExempt = pm.isIgnoringBatteryOptimizations(context.packageName)
        } catch (_: Exception) {}
        return NotifHealth(permissionOk, channelOk, batteryExempt)
    }

    /**
     * Audit39 #8 cermin matriks server: owner semua tiket/
     * tugas rusak/konflik gagal tertutup untuk teknisi.
     * Pool hanya tiket baru/pengingat grup, atau status/
     * terlambat ticketPool=true eksplisit. Selesai/penugasan/
     * chat/rating tanpa owner tidak pernah pool.
     * Mengembalikan null bila bukan tiket/tugas.
     */
    /** ID kanonis persis intId server: integer aman positif
     *  atau string ^[1-9]\d*$ tanpa spasi/leading-zero. */
    private fun canonicalOwnerId(
        payload: org.json.JSONObject?, key: String
    ): Long? {
        if (payload == null || !payload.has(key) ||
            payload.isNull(key)) return null
        return when (val v = payload.opt(key)) {
            is Number -> {
                val d = v.toDouble()
                if (!d.isFinite() || d != Math.floor(d) ||
                    d < 1.0 || d > 9007199254740991.0) null
                else d.toLong()
            }
            is String -> v.takeIf {
                Regex("^[1-9][0-9]*$").matches(it)
            }?.toLongOrNull()?.takeIf { it <= 9007199254740991L }
            else -> null
        }
    }

    /** Audit39 #2 cermin server: stock_transfer hanya
     *  pengirim + penerima persis; alias rusak/konflik/
     *  kosong gagal tertutup. null = bukan stock_transfer. */
    fun techStockTransferVisible(
        type: String, payload: org.json.JSONObject?, myId: Long
    ): Boolean? {
        if (normalizeType(type) != "stock_transfer") return null
        fun side(keys: List<String>): Long? {
            var found = 0L
            for (k in keys) {
                if (payload == null || !payload.has(k) ||
                    payload.isNull(k)) continue
                val parsed = canonicalOwnerId(payload, k)
                    ?: return null
                if (found == 0L) found = parsed
                else if (found != parsed) return null
            }
            return found.takeIf { it > 0L }
        }
        val from = side(listOf("fromTechnicianId",
            "from_technician_id")) ?: return false
        val to = side(listOf("toTechnicianId",
            "to_technician_id")) ?: return false
        return myId > 0L && (myId == from || myId == to)
    }

    fun techOwnedTicketVisible(
        type: String, payload: org.json.JSONObject?, myId: Long
    ): Boolean? {
        val t = normalizeType(type)
        // Audit39 #8: semua tiket/tugas, cermin server.
        if (categoryOf(t) !in setOf("tugas", "tiket")) return null
        if (t.endsWith("_admin") || t.endsWith("_customer")) {
            return false
        }
        val keys = listOf("employeeId", "technicianId", "techId",
            "technician_id", "tech_id")
        var owner = 0L
        for (k in keys) {
            if (payload == null || !payload.has(k) || payload.isNull(k))
                continue
            val parsed = canonicalOwnerId(payload, k)
                ?: return false // owner rusak = tertutup
            if (owner == 0L) owner = parsed
            else if (owner != parsed) return false // bertentangan
        }
        if (owner > 0L) return myId > 0L && owner == myId
        if (t in setOf("report_done", "ticket_completed",
                "ticket_assigned", "ticket_idle_reprimand",
                "ticket_chat", "ticket_rating",
                "ticket_rating_low")) return false
        if (t == "ticket_status" || t == "ticket_overdue") {
            // Audit44 #10: flag legacy string/angka sama server.
            fun flag44(key: String): Boolean {
                val v = payload?.opt(key) ?: return false
                return v == true || v == 1 ||
                    v.toString().trim().lowercase() in
                        setOf("true", "1", "yes", "ya", "on")
            }
            return flag44("ticketPool") || flag44("ticket_pool") ||
                flag44("unassigned")
        }
        return true
    }

    fun channelFor(type: String, severity: String = "", hour: Int = wibHour()): String = when {
        isCritical(type, severity) -> CHANNEL_CRITICAL
        isQuiet(type, severity, hour) -> CHANNEL_QUIET
        else -> CHANNEL_ALERT
    }

    /**
     * Channel DND berversi generasi: channel yang dibuat SEBELUM izin
     * Akses Jangan Ganggu diberikan tidak bisa diubah Android menjadi
     * bypassDnd. Bila channel generasi sekarang belum bypass padahal
     * izin sudah ada, naikkan generasi dan buat channel baru.
     */
    fun dndChannelId(context: Context): String {
        val prefs = context.getSharedPreferences("notification_policy", Context.MODE_PRIVATE)
        var generation = prefs.getInt("dnd_channel_generation", 3)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && hasDndAccess(context)) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val current = manager.getNotificationChannel("gobes_critical_dnd_v$generation")
            if (current != null && !current.canBypassDnd()) {
                // Commit dulu (audit 13 #15): generasi baru hanya
                // dipakai bila tersimpan; gagal = tetap generasi lama.
                val next = generation + 1
                if (prefs.edit().putInt("dnd_channel_generation", next).commit()) {
                    generation = next
                }
            }
        }
        return "gobes_critical_dnd_v$generation"
    }

    fun channelFor(context: Context, type: String, severity: String = ""): String = when {
        isCritical(type, severity) && hasDndAccess(context) -> dndChannelId(context)
        else -> channelFor(type, severity)
    }

    /**
     * Channel dengan keputusan suara eksplisit. silentSound=true
     * (TTS yang bicara / memang diam) WAJIB channel senyap, karena
     * di Android 8+ bunyi ditentukan channel, bukan builder.
     */
    fun channelFor(context: Context, type: String, severity: String, silentSound: Boolean): String =
        // Audit 25 #4: non-kritis jam tenang WAJIB channel
        // quiet (IMPORTANCE_LOW, tanpa heads-up), termasuk
        // jalur senyap/TTS. Dulu silentSound selalu memilih
        // CHANNEL_ALERT_SILENT (IMPORTANCE_HIGH) sehingga
        // popup admin non-kritis tetap heads-up tengah malam.
        // Kritis tetap channel kritis; report_done/
        // ticket_completed (isQuiet=false) tetap tembus.
        if (isQuiet(type, severity)) CHANNEL_QUIET
        else if (!silentSound) channelFor(context, type, severity)
        else if (isCritical(type, severity)) criticalSilentChannelId(context)
        else CHANNEL_ALERT_SILENT

    /**
     * Channel kritis SENYAP (TTS yang bicara) juga berversi
     * generasi DND seperti channel ringtone: channel v1 yang
     * dibuat sebelum izin Akses Jangan Ganggu tidak bisa diubah
     * Android menjadi bypassDnd, jadi sesudah izin diberikan
     * generasi dinaikkan dan channel baru dibuat. Tanpa ini
     * kritis TTS tetap ditahan DND walau izin sudah ada.
     */
    fun criticalSilentChannelId(context: Context): String {
        val prefs = context.getSharedPreferences("notification_policy", Context.MODE_PRIVATE)
        var generation = prefs.getInt("critical_silent_generation", 1)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && hasDndAccess(context)) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val current = manager.getNotificationChannel("gobes_critical_silent_v$generation")
            if (current != null && !current.canBypassDnd()) {
                val next = generation + 1
                if (prefs.edit().putInt("critical_silent_generation", next).commit()) {
                    generation = next
                }
            }
        }
        return "gobes_critical_silent_v$generation"
    }

    // ── Saklar suara per akun (Kasir/Seller/Kolektor bisa matikan) ──
    private fun soundPrefs(
        context: Context,
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ) = context.getSharedPreferences("notif_sound_" + scope, Context.MODE_PRIVATE)

    fun isSoundEnabled(
        context: Context,
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ): Boolean {
        val prefs = soundPrefs(context, scope)
        if (prefs.contains("enabled")) return prefs.getBoolean("enabled", true)
        // Migrasi saklar lama SEKALI ke prefs per akun (audit 15):
        // sesudah ini akun lain tidak mewarisi/mengubah saklar ini.
        val legacy = net.gobes.billing.CustomerApplication.sessionManager
            .isSoundboxSpeakerEnabled()
        prefs.edit().putBoolean("enabled", legacy).commit()
        return legacy
    }

    fun setSoundEnabled(
        context: Context, enabled: Boolean,
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ): Boolean = soundPrefs(context, scope).edit()
        .putBoolean("enabled", enabled).commit()

    /**
     * Lock bersama antar poller (FGS loop vs JobScheduler cadangan
     * vs poller lain): dedupe/cursor/held prefs adalah
     * read-modify-write, dua poll bersamaan bisa menampilkan
     * popup dobel atau memundurkan cursor. tryLock: siklus yang
     * kalah dilewati saja, pemenang sedang menangani data yang sama.
     */
    private val pollLock = java.util.concurrent.locks.ReentrantLock()
    fun tryPollLock(block: () -> Unit): Boolean {
        if (!pollLock.tryLock()) return false
        try { block() } finally { pollLock.unlock() }
        return true
    }

    /**
     * Klaim suara tepat-sekali lintas poller (AdminNotify vs
     * TechMonitor vs Soundbox) untuk kejadian yang sama, persisten
     * per akun agar restart/ganti akun tidak mengulang/mewarisi.
     * Mengembalikan true hanya untuk pemanggil pertama.
     */
    private fun claimsPrefs(context: Context, scope: String) =
        context.getSharedPreferences("notif_claims_" + scope, Context.MODE_PRIVATE)

    /** Audit35 #12: klaim slot17 di store TERPISAH. Badai
     *  >300 klaim suara biasa tidak bisa membuang klaim
     *  slot17 (jendela 2 jam) lewat pruning cap 300 store
     *  utama; store slot17 hanya berisi kunci slot17. */
    private fun claimsPrefsFor(
        context: Context, scope: String, key: String
    ) = if (key.startsWith("slot17-sound:"))
        context.getSharedPreferences(
            "notif_claims_slot17_" + scope, Context.MODE_PRIVATE)
    else claimsPrefs(context, scope)

    /** Jendela klaim menurut jenis kunci untuk pruning:
     *  tray ringkasan pagi 12 jam, slot17 2 jam, sisanya
     *  30 menit (bawaan claimSound). Pruning cap tidak
     *  boleh membuang klaim yang jendelanya belum lewat. */
    private fun claimWindowMsForKey(key: String): Long = when {
        key.startsWith("slot17-sound:") -> 2 * 60 * 60 * 1000L
        key.contains(":tray") || key.startsWith("held-summary:") ->
            12 * 60 * 60 * 1000L
        else -> 30 * 60 * 1000L
    }
    private fun isCriticalClaimKey(key: String): Boolean =
        key.startsWith("slot17-sound:") ||
            key.contains("emergency") || key.contains("critical") ||
            key.contains(":tray") || key.startsWith("held-summary:")

    @Synchronized
    fun claimSound(
        context: Context, key: String, windowMs: Long = 30 * 60 * 1000L,
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ): Boolean {
        if (key.isBlank()) return false // klaim kosong tidak terbukti
        val prefs = claimsPrefsFor(context, scope, key)
        val now = System.currentTimeMillis()
        val last = try { prefs.getLong(key, 0L) } catch (_: Exception) { 0L }
        // Timestamp masa depan jauh = korup/jam berubah: dibatasi,
        // tidak boleh mengunci klaim selamanya (audit 14).
        if (last > 0 && last <= now + 5 * 60 * 1000L && now - last < windowMs) return false
        // Audit 22 #4: pruning DULU dan key aktif DIKECUALIKAN,
        // baru klaim baru ditulis. Dulu putLong(key, now) lalu
        // pruning membaca nilai LAMA key yang sama (kedaluwarsa/
        // tertua) dan editor.remove(key) menghapus klaim yang
        // baru saja diambil: commit tetap true, poller berikutnya
        // mengklaim lagi, suara dobel.
        val editor = prefs.edit()
        val longs = prefs.all.entries
            .filter { it.value is Long && it.key != key }
            .sortedBy { it.value as Long }
        val expired = longs.filter {
            now - (it.value as Long) > 24 * 60 * 60 * 1000L ||
                (it.value as Long) > now + 5 * 60 * 1000L
        }
        expired.forEach { editor.remove(it.key) }
        // Audit35 #12: cap 300 hanya membuang klaim yang
        // jendelanya SUDAH lewat (kritis/tray/slot17 dalam
        // jendela tidak terbuang badai klaim lain). Store
        // boleh melewati 300 sementara selama badai dalam
        // jendela; batas keras 5000 membuang tertua
        // non-kritis dulu agar prefs tidak tumbuh tanpa batas.
        val remaining = longs.filter { it !in expired }
        if (remaining.size >= 300) {
            val evictable = remaining.filter {
                now - (it.value as Long) >=
                    claimWindowMsForKey(it.key)
            }
            evictable.take(
                (remaining.size - 299).coerceAtMost(evictable.size))
                .forEach { editor.remove(it.key) }
            if (remaining.size >= 5000) {
                val hardEvictable = remaining
                    .filter { !isCriticalClaimKey(it.key) }
                hardEvictable.take(
                    (remaining.size - 4999)
                        .coerceAtMost(hardEvictable.size))
                    .forEach { editor.remove(it.key) }
            }
        }
        editor.putLong(key, now)
        // Commit diperiksa: gagal simpan = klaim tidak terbukti.
        return editor.commit()
    }

    /** Cek klaim tanpa mengambilnya (popup dulu, klaim sesudah tampil). */
    @Synchronized
    fun hasClaim(
        context: Context, key: String, windowMs: Long = 30 * 60 * 1000L,
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ): Boolean {
        if (key.isBlank()) return false
        val prefs = claimsPrefsFor(context, scope, key)
        val last = try { prefs.getLong(key, 0L) } catch (_: Exception) { 0L }
        val now = System.currentTimeMillis()
        return last > 0 && last <= now + 5 * 60 * 1000L && now - last < windowMs
    }

    /**
     * Dedupe popup PERSISTEN bersama antar-poller (audit 14):
     * klaim ber-jendela 30 menit tidak cukup untuk popup monitoring
     * (replay sesudah 30 menit tampil lagi). Daftar terurut 500
     * kunci terakhir per akun, commit diperiksa.
     */
    @Synchronized
    fun hasPersistentDedupe(context: Context, key: String, scope: String): Boolean {
        if (key.isBlank()) return false
        val prefs = context.getSharedPreferences(
            "notif_dedupe_persistent_" + scope, Context.MODE_PRIVATE)
        val raw = prefs.getString("keys_ordered", "[]") ?: "[]"
        val keys = try {
            val arr = org.json.JSONArray(raw)
            (0 until arr.length()).mapNotNull { arr.optString(it).trim().takeIf { k -> k.isNotBlank() && !k.equals("null", true) && !k.equals("undefined", true) } }
        } catch (_: Exception) {
            backupCorruptQueue(prefs, "keys_ordered", raw)
            emptyList()
        }
        return key in keys
    }

    @Synchronized
    fun claimPersistentDedupe(context: Context, key: String, scope: String): Boolean {
        if (key.isBlank()) return false
        val prefs = context.getSharedPreferences(
            "notif_dedupe_persistent_" + scope, Context.MODE_PRIVATE)
        val raw = prefs.getString("keys_ordered", "[]") ?: "[]"
        val keys = try {
            val arr = org.json.JSONArray(raw)
            (0 until arr.length()).mapNotNull { arr.optString(it).trim().takeIf { k -> k.isNotBlank() && !k.equals("null", true) && !k.equals("undefined", true) } }
                .toMutableList()
        } catch (_: Exception) {
            // Korup dikarantina; backup gagal = klaim gagal tertutup,
            // daftar lama tidak ditimpa diam-diam.
            if (!backupCorruptQueue(prefs, "keys_ordered", raw) &&
                prefs.getString("keys_ordered_corrupt_marker", "").isNullOrBlank()) {
                return false
            }
            mutableListOf()
        }
        if (key in keys) return true
        keys.add(key)
        return prefs.edit().putString(
            "keys_ordered", org.json.JSONArray(keys.takeLast(500)).toString()).commit()
    }

    /** Tanggal WIB yyyy-MM-dd untuk kunci dedupe per hari. */
    fun wibDateKey(): String {
        val cal = Calendar.getInstance(
            java.util.TimeZone.getTimeZone("Asia/Jakarta"))
        return "%04d-%02d-%02d".format(
            cal.get(Calendar.YEAR), cal.get(Calendar.MONTH) + 1,
            cal.get(Calendar.DAY_OF_MONTH))
    }

    /**
     * Dedupe tray PERSISTEN tepat-sekali (audit 23 #4): true hanya
     * pemanggil pertama untuk kunci ini, bertahan restart/proses
     * mati (prefs per akun). claimPersistentDedupe sendiri
     * idempotent (true juga bila sudah ada) sehingga tidak cukup
     * sebagai gerbang tray; cek+klaim di sini satu monitor.
     * Gagal simpan = false (tray tidak ditampilkan tanpa bukti
     * dedupe, riwayat tetap tercatat pemanggil).
     */
    @Synchronized
    fun claimTrayOnce(context: Context, key: String, scope: String): Boolean {
        if (key.isBlank() || scope.isBlank()) return false
        if (hasPersistentDedupe(context, key, scope)) return false
        return claimPersistentDedupe(context, key, scope)
    }

    /** Lepas klaim tray sesudah keadaan pulih: episode gagal
     * berikutnya di hari yang sama boleh memberi tahu lagi. */
    @Synchronized
    fun releaseTrayClaim(context: Context, key: String, scope: String): Boolean {
        if (key.isBlank() || scope.isBlank()) return false
        val prefs = context.getSharedPreferences(
            "notif_dedupe_persistent_" + scope, Context.MODE_PRIVATE)
        val raw = prefs.getString("keys_ordered", "[]") ?: "[]"
        val keys = try {
            val arr = org.json.JSONArray(raw)
            (0 until arr.length()).mapNotNull {
                arr.optString(it).trim().takeIf { k -> k.isNotBlank() } }
        } catch (_: Exception) { return false }
        if (key !in keys) return true
        return prefs.edit().putString("keys_ordered",
            org.json.JSONArray(keys.filter { it != key }).toString()).commit()
    }

    // ── Identitas event monitoring bersama (audit 20) ─────────
    // Satu kejadian monitoring masuk DUA jalur: admin_notifications
    // (AdminNotifyPoller, dedupe monitor-user:<dedupe> untuk
    // user_offline/online atau monitor:<id>) dan tech_monitor_events
    // (TechMonitorPoller, id + dedupeKey server). Kunci klaim popup/
    // suara/riwayat HARUS sama di kedua poller agar tepat sekali
    // untuk semua peran; kunci lama ikut dicek/diklaim agar update
    // aplikasi tidak mengulang popup yang sudah tampil.
    fun monitorRawDedupe(dedupeKey: String, monitorDedupeKey: String): String {
        val raw = monitorDedupeKey.trim().ifBlank {
            dedupeKey.trim().removePrefix("monitor-user:")
        }
        // Bentuk monitor:<id> bukan dedupe kejadian, itu id baris.
        if (raw.startsWith("monitor:") &&
            raw.removePrefix("monitor:").all { it.isDigit() }) return ""
        return raw
    }
    // Pertahanan kedua (audit 28): payload monitorEventId bisa
    // hilang (server lama menyaring payload teknisi, held lama
    // terkompaksi), tetapi dedupe AdminNotify bentuk monitor:<id>
    // MEMBAWA id baris tech_monitor_events yang sama dengan id
    // TechMonitorPoller. Turunkan id dari dedupe itu agar kunci
    // popup/suara/riwayat bersama tetap terbentuk dan kritis
    // tepat sekali urutan poller mana pun. Id payload sah selalu
    // menang; bentuk tidak kanonis (nol/leading-zero/bukan angka/
    // overflow) tidak ditebak.
    fun monitorEventIdFromDedupe(
        dedupeKey: String, monitorEventId: Long
    ): Long {
        if (monitorEventId > 0) return monitorEventId
        val raw = dedupeKey.trim()
        if (!raw.startsWith("monitor:")) return 0L
        val suffix = raw.removePrefix("monitor:")
        if (suffix.isEmpty() || suffix[0] == '0' ||
            !suffix.all { it.isDigit() }) return 0L
        return suffix.toLongOrNull() ?: 0L
    }
    fun monitorPopupKeys(
        dedupeKey: String, monitorDedupeKey: String, monitorEventId: Long
    ): List<String> {
        val raw = monitorRawDedupe(dedupeKey, monitorDedupeKey)
        val eventId = monitorEventIdFromDedupe(dedupeKey, monitorEventId)
        val keys = mutableListOf<String>()
        if (raw.isNotBlank()) keys.add("popup:monitor-event:$raw")
        if (eventId > 0) keys.add("popup:monitor:$eventId")
        return keys.distinct()
    }
    fun monitorVoiceKeys(
        dedupeKey: String, monitorDedupeKey: String, monitorEventId: Long
    ): List<String> {
        val raw = monitorRawDedupe(dedupeKey, monitorDedupeKey)
        val eventId = monitorEventIdFromDedupe(dedupeKey, monitorEventId)
        val keys = mutableListOf<String>()
        if (raw.isNotBlank()) {
            keys.add("voice:monitor-event:$raw")
            keys.add("voice:monitor-user:$raw") // kunci lama AdminNotify
        }
        if (eventId > 0) keys.add("voice:monitor:$eventId")
        return keys.distinct()
    }
    fun monitorHistoryKey(
        dedupeKey: String, monitorDedupeKey: String, monitorEventId: Long
    ): String {
        val raw = monitorRawDedupe(dedupeKey, monitorDedupeKey)
        val eventId = monitorEventIdFromDedupe(dedupeKey, monitorEventId)
        return if (raw.isNotBlank()) "monitor-event:$raw"
            else "popup:monitor:$eventId"
    }
    fun monitorLegacyHistoryKeys(
        dedupeKey: String, monitorDedupeKey: String, monitorEventId: Long
    ): List<String> {
        val raw = monitorRawDedupe(dedupeKey, monitorDedupeKey)
        val keys = mutableListOf(monitorHistoryKey(dedupeKey, monitorDedupeKey, monitorEventId))
        if (raw.isNotBlank()) {
            keys.add("notif:monitor-user:$raw")
            keys.add("popup:monitor-event:$raw")
        }
        val eventId = monitorEventIdFromDedupe(dedupeKey, monitorEventId)
        if (eventId > 0) {
            keys.add("popup:monitor:$eventId")
            keys.add("notif:monitor:$eventId")
        }
        if (dedupeKey.isNotBlank()) keys.add("notif:$dedupeKey")
        return keys.distinct()
    }
    @Synchronized
    fun hasAnyPersistentDedupe(
        context: Context, keys: List<String>, scope: String
    ): Boolean = keys.any { hasPersistentDedupe(context, it, scope) }
    @Synchronized
    fun claimAllPersistentDedupe(
        context: Context, keys: List<String>, scope: String
    ): Boolean = keys.isNotEmpty() &&
        keys.all { claimPersistentDedupe(context, it, scope) }
    @Synchronized
    fun hasHistoryEventKey(
        context: Context, role: String, keys: List<String>, scope: String
    ): Boolean {
        if (keys.isEmpty()) return false
        val prefs = historyPrefs(context, role, scope)
        fun keyHash(k: String): String =
            java.security.MessageDigest.getInstance("SHA-256")
                .digest(k.toByteArray(Charsets.UTF_8)).take(12)
                .joinToString("") { "%02x".format(it) }
        val hashes = (prefs.getString("event_key_hashes", "") ?: "")
            .split(",").filter { it.isNotBlank() }.toSet()
        if (keys.any { keyHash(it) in hashes }) return true
        val items = (prefs.getString("items", "") ?: "")
            .split("\n").filter { it.isNotBlank() }
        val stored = items.mapNotNull {
            it.split("\t").getOrNull(3)?.takeIf { k -> k.isNotBlank() }
        }.toSet()
        return keys.any { it in stored }
    }
    @Synchronized
    fun monitorAlreadyClaimed(
        context: Context, role: String, dedupeKey: String,
        monitorDedupeKey: String, monitorEventId: Long, scope: String
    ): Boolean =
        hasAnyPersistentDedupe(
            context,
            monitorPopupKeys(dedupeKey, monitorDedupeKey, monitorEventId),
            scope) ||
        hasHistoryEventKey(
            context, role,
            monitorLegacyHistoryKeys(dedupeKey, monitorDedupeKey, monitorEventId),
            scope)
    /** Klaim suara bersama: kalah bila kunci mana pun sudah diklaim. */
    @Synchronized
    fun claimSoundKeys(
        context: Context, keys: List<String>, scope: String
    ): Boolean {
        if (keys.isEmpty()) return false
        if (keys.any { hasClaim(context, it, scope = scope) }) return false
        val claimed = mutableListOf<String>()
        for (key in keys) {
            if (claimSound(context, key, scope = scope)) claimed.add(key)
            else {
                claimed.forEach { releaseClaim(context, it, scope) }
                return false
            }
        }
        return true
    }
    @Synchronized
    fun releaseClaimKeys(context: Context, keys: List<String>, scope: String) {
        keys.forEach { releaseClaim(context, it, scope) }
    }

    /** Lepas klaim bila popup/suara ternyata gagal tampil. */
    @Synchronized
    fun releaseClaim(
        context: Context, key: String,
        scope: String = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
    ): Boolean {
        if (key.isBlank()) return false
        return claimsPrefsFor(context, scope, key)
            .edit().remove(key).commit()
    }

    /**
     * Outbox suara claimed -> queued -> spoken (audit 15): klaim
     * diambil sebelum antre; crash sesudah claimed/queued tetapi
     * sebelum spoken boleh diantre ulang sesudah jendela pemulihan,
     * spoken tidak pernah diulang dalam jendela dedupe. Semua
     * transisi commit diperiksa.
     */
    /**
     * Audit 25 #5: state outbox ("state:<key>" = "claimed|
     * queued|spoken|<ts>") dulu tidak pernah dibuang: setiap
     * kejadian suara menambah satu entri prefs selamanya.
     * Pruning satu editor dengan transisi yang sedang ditulis:
     * entri >24 jam / timestamp rusak / masa depan jauh
     * dibuang, sisanya dibatasi 300 terbaru. Kunci aktif
     * dikecualikan (sama klaim suara audit 22 #4) agar
     * transisi yang baru ditulis tidak ikut terhapus.
     */
    private fun pruneOutboxStates(
        editor: android.content.SharedPreferences.Editor,
        prefs: android.content.SharedPreferences,
        now: Long, keepKey: String
    ) {
        val states = prefs.all.entries
            .filter { it.key.startsWith("state:") && it.key != "state:" + keepKey }
            .map { entry ->
                val at = (entry.value as? String)
                    ?.substringAfter("|", "")?.toLongOrNull() ?: 0L
                entry.key to at
            }
        val expired = states.filter { (_, at) ->
            at <= 0L || at > now + 5 * 60 * 1000L ||
                now - at > 24 * 60 * 60 * 1000L
        }
        expired.forEach { editor.remove(it.first) }
        // Audit35 #12: cap 300 outbox tidak membuang state
        // yang jendelanya belum lewat (spoken 24 jam, queued
        // 30 menit, claimed 10 menit): membuang spoken
        // segar membuat suara yang sama diantre ulang saat
        // badai. Batas keras 5000: tertua non-spoken dulu.
        val remaining = states.filter { it !in expired }
            .sortedBy { it.second }
        if (remaining.size >= 300) {
            val rawByKey = prefs.all
            fun windowOf(k: String): Long {
                val st = (rawByKey[k] as? String)
                    ?.substringBefore("|") ?: ""
                return when (st) {
                    "spoken" -> 24 * 60 * 60 * 1000L
                    "queued" -> 30 * 60 * 1000L
                    else -> 10 * 60 * 1000L
                }
            }
            val evictable = remaining.filter {
                now - it.second >= windowOf(it.first)
            }
            evictable.take(
                (remaining.size - 299).coerceAtMost(evictable.size))
                .forEach { editor.remove(it.first) }
            if (remaining.size >= 5000) {
                val hardEvictable = remaining.filter {
                    ((rawByKey[it.first] as? String)
                        ?.substringBefore("|") ?: "") != "spoken"
                }
                hardEvictable.take(
                    (remaining.size - 4999)
                        .coerceAtMost(hardEvictable.size))
                    .forEach { editor.remove(it.first) }
            }
        }
    }

    @Synchronized
    fun claimOutbox(context: Context, key: String, scope: String): Boolean {
        if (key.isBlank() || scope.isBlank()) return false
        val prefs = claimsPrefs(context, scope)
        val now = System.currentTimeMillis()
        val raw = prefs.getString("state:" + key, "") ?: ""
        val parts = raw.split("|")
        val state = parts.getOrNull(0) ?: ""
        val at = parts.getOrNull(1)?.toLongOrNull() ?: 0L
        // Audit 18 #11: timestamp masa depan jauh / rusak =
        // recoverable. Dulu at > now membuat now-at negatif dan
        // outbox terkunci selamanya (jam HP berubah / data korup).
        val futureOrCorrupt = at <= 0L || at > now + 5 * 60 * 1000L
        val recoverable = when (state) {
            "" -> true
            "claimed" -> futureOrCorrupt || now - at > 10 * 60 * 1000L
            "queued" -> futureOrCorrupt || now - at > 30 * 60 * 1000L
            "spoken" -> futureOrCorrupt || now - at > 24 * 60 * 60 * 1000L
            else -> true
        }
        if (!recoverable) return false
        val editor = prefs.edit()
        pruneOutboxStates(editor, prefs, now, key)
        return editor.putString("state:" + key, "claimed|" + now).commit()
    }
    @Synchronized
    fun markOutboxQueued(context: Context, key: String, scope: String): Boolean {
        if (key.isBlank() || scope.isBlank()) return false
        val prefs = claimsPrefs(context, scope)
        val now = System.currentTimeMillis()
        val editor = prefs.edit()
        pruneOutboxStates(editor, prefs, now, key)
        return editor.putString("state:" + key, "queued|" + now).commit()
    }
    @Synchronized
    fun markOutboxSpoken(context: Context, key: String, scope: String): Boolean {
        if (key.isBlank() || scope.isBlank()) return false
        val prefs = claimsPrefs(context, scope)
        val now = System.currentTimeMillis()
        val editor = prefs.edit()
        pruneOutboxStates(editor, prefs, now, key)
        return editor.putString("state:" + key, "spoken|" + now).commit()
    }
    fun outboxState(context: Context, key: String, scope: String): String =
        (claimsPrefs(context, scope).getString("state:" + key, "") ?: "")
            .substringBefore("|")
    @Synchronized
    fun releaseOutbox(context: Context, key: String, scope: String): Boolean {
        if (key.isBlank() || scope.isBlank()) return false
        return claimsPrefs(context, scope).edit().remove("state:" + key).commit()
    }

    /**
     * Fallback ringtone satu jalur bila TTS gagal (audit 14):
     * event yang sama tetap berbunyi sekali lewat ringtone/alarm,
     * bukan diam karena klaim suara sudah terlanjur diambil.
     */
    fun playRingtoneFallback(context: Context, critical: Boolean): Boolean {
        return try {
            val uri = RingtoneManager.getDefaultUri(
                if (critical) RingtoneManager.TYPE_ALARM
                else RingtoneManager.TYPE_NOTIFICATION) ?: return false
            val ringtone = RingtoneManager.getRingtone(context, uri) ?: return false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                ringtone.audioAttributes = AudioAttributes.Builder()
                    .setUsage(if (critical) AudioAttributes.USAGE_ALARM
                        else AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            }
            ringtone.play()
            true
        } catch (_: Exception) { false }
    }

    /** Kunci klaim ringkasan pagi: satu per akun+peran+pagi WIB. */
    fun morningSummaryClaimKey(role: String, now: Long = System.currentTimeMillis()): String {
        val fmt = java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US)
        fmt.timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta")
        return "held-summary:" + fmt.format(java.util.Date(now)) + ":" + role
    }

    /**
     * Antrean/held rusak (audit 13 #7): raw disimpan sebagai backup
     * ber-hash + penanda persisten, tidak ditimpa diam. Mengembalikan
     * true hanya pertama kali penanda ini muncul (agar permukaan
     * penanda tidak spam). Prefs yang sama dengan antreannya.
     */
    @Synchronized
    fun backupCorruptQueue(
        prefs: android.content.SharedPreferences,
        key: String, raw: String
    ): Boolean {
        if (raw.isBlank()) return false
        val hash = java.security.MessageDigest.getInstance("SHA-256")
            .digest(raw.toByteArray(Charsets.UTF_8)).take(8)
            .joinToString("") { "%02x".format(it) }
        val markerKey = key + "_corrupt_marker"
        val first = prefs.getString(markerKey, "") != hash
        if (!first) return false // raw sama tidak dihitung/ditulis ulang
        val editor = prefs.edit()
            .putString(key + "_corrupt_backup_" + hash, raw.take(200_000))
            .putString(markerKey, hash)
            .putLong(key + "_corrupt_at", System.currentTimeMillis())
            .putInt(key + "_corrupt_count", prefs.getInt(key + "_corrupt_count", 0) + 1)
        // Backup korup berbatas: simpan 3 terakhir saja.
        val backups = prefs.all.keys
            .filter { it.startsWith(key + "_corrupt_backup_") }
            .sorted()
        if (backups.size >= 3) {
            backups.take(backups.size - 2).forEach { editor.remove(it) }
        }
        return editor.commit()
    }

    fun hasNetwork(context: Context): Boolean = try {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE)
            as? android.net.ConnectivityManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val net = cm?.activeNetwork
            val caps = if (net != null) cm?.getNetworkCapabilities(net) else null
            caps?.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
        } else @Suppress("DEPRECATION") (cm?.activeNetworkInfo?.isConnected == true)
    } catch (_: Exception) { true }

    /** PendingIntent layar peringatan kritis (BUKAN dashboard). */
    fun criticalPendingIntent(
        context: Context, requestCode: Int, title: String, body: String,
        type: String = ""
    ): PendingIntent {
        // speak=false: suara diputuskan poller satu jalur (TTS atau
        // ringtone), layar ini tidak membunyikan lagi.
        val intent = net.gobes.billing.ui.tech.CriticalAlertActivity.intent(
            context, title, body, speak = false,
            alertId = "notif:$requestCode", type = type)
        return PendingIntent.getActivity(
            context, requestCode, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    // ── Namespace ID notifikasi + PendingIntent (audit 27 #2) ──
    // Dulu ID = base kecil + eventId 30-bit:
    // rentang antarjenis saling menimpa (event teknisi bisa
    // menimpa ringkasan/FGS/admin di tray) dan PendingIntent
    // MainActivity ber-requestCode sama saling menimpa extras
    // deep-link (filterEquals mengabaikan extras). Kini byte
    // tertinggi = namespace jenis, 24 bit bawah = id/hash event:
    // antarjenis TIDAK PERNAH tabrakan, dan data URI unik per
    // namespace+kunci membuat PendingIntent antarjenis/antar
    // event tidak saling menimpa walau requestCode kebetulan sama.
    const val NS_ADMIN_EVENT = 11
    const val NS_ADMIN_COLLAPSE = 12
    const val NS_ADMIN_SUMMARY = 13
    const val NS_AGENT_BALANCE = 14
    const val NS_TECH_MONITOR_EVENT = 21
    const val NS_TECH_MONITOR_SUMMARY = 22
    const val NS_FGS = 31
    const val NS_BOOT_GPS = 32
    const val NS_TEST_CRITICAL = 33
    const val NS_SOUNDBOX_AUTH = 34
    const val NS_GPS_FGS = 41
    const val NS_GEOFENCE = 42
    const val NS_GPS_MANDATORY = 43
    const val NS_BATTERY = 44
    const val NS_GPS_FGS_FAIL = 45
    const val NS_REMINDER = 51
    const val NS_WIDGET = 52

    /** ID tray/requestCode dalam namespace [namespace] (1..127). */
    fun notificationId(namespace: Int, eventId: Long): Int =
        ((namespace and 0x7F) shl 24) or (eventId and 0xFFFFFFL).toInt()

    /** ID namespace dari kunci teks (scope/collapseKey): hash
     * 24-bit hanya bisa tabrakan di DALAM namespace yang sama. */
    fun notificationIdForKey(namespace: Int, key: String): Int =
        notificationId(namespace, key.hashCode().toLong() and 0xFFFFFFL)

    /** Data URI unik PendingIntent: identitas filterEquals ikut
     * membedakan namespace+kunci, extras deep-link tidak tertimpa
     * notifikasi lain yang requestCode-nya kebetulan sama. */
    fun notifIntentData(namespace: Int, key: String): Uri =
        Uri.parse("gobesnet://notif/" + namespace + "/" + Uri.encode(key))

    fun canUseFullScreenIntent(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < 34) return true
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return manager.canUseFullScreenIntent()
    }

    fun dndChannelBypasses(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || !hasDndAccess(context)) return false
        ensureChannels(context)
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return manager.getNotificationChannel(dndChannelId(context))?.canBypassDnd() == true
    }

    /** Izin notifikasi Android 13+ (POST_NOTIFICATIONS) + saklar notifikasi aplikasi. */
    fun hasNotificationPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, android.Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED) return false
        return NotificationManagerCompat.from(context).areNotificationsEnabled()
    }

    fun openNotificationSettings(context: Context): Boolean = try {
        context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); true
    } catch (_: Exception) { false }

    fun statusText(context: Context): String {
        val permWarn = if (hasNotificationPermission(context)) "" else
            "Izin notifikasi BELUM diberikan: popup notifikasi Android ditahan, " +
            "tetapi tes suara kritis tetap bunyi jalur alarm. Beri izin notifikasi GobesNet di Pengaturan HP.\n"
        val dnd = hasDndAccess(context)
        val bypass = dnd && dndChannelBypasses(context)
        val full = canUseFullScreenIntent(context)
        return permWarn + when {
            bypass && full -> "Status: Akses Jangan Ganggu DIBERIKAN, channel kritis bypass DND aktif, popup layar penuh diizinkan. Peringatan kritis Admin/Teknisi memakai jalur alarm."
            bypass -> "Status: Akses Jangan Ganggu DIBERIKAN dan channel kritis bypass DND aktif. Popup layar penuh belum diizinkan Android, jadi tampil heads-up; beri izin popup di bawah bila tersedia."
            dnd -> "Status: Akses Jangan Ganggu DIBERIKAN, tetapi Android belum mengaktifkan bypass pada channel. Buka pengaturan izin, matikan lalu nyalakan lagi GobesNet, kemudian tes kritis."
            else -> "Status: Akses Jangan Ganggu BELUM diberikan. Kritis tetap bunyi jalur alarm dan menembus jam tenang aplikasi, tetapi mode Jangan Ganggu Android bisa menahannya. Pencet Pengaturan Izin Jangan Ganggu lalu izinkan GobesNet."
        }
    }

    fun openDndSettings(context: Context): Boolean = try {
        context.startActivity(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); true
    } catch (_: Exception) { false }

    /**
     * Pesan jujur tombol popup layar penuh. Android <14: izin
     * USE_FULL_SCREEN_INTENT otomatis dari manifest, tidak ada halaman
     * pengaturan. Android 14+: hanya buka pengaturan bila belum diizinkan.
     * Mengembalikan pesan untuk ditampilkan, atau "" bila pengaturan dibuka.
     */
    fun fullScreenButtonMessage(context: Context): String = when {
        Build.VERSION.SDK_INT < 34 ->
            "Popup layar penuh kritis otomatis diizinkan di Android versi ini (di bawah Android 14), tidak perlu pengaturan tambahan. Bila layar sedang terbuka, Android menampilkan heads-up."
        canUseFullScreenIntent(context) ->
            "Popup layar penuh kritis sudah DIIZINKAN. Tidak ada yang perlu diubah; saat layar terbuka Android menampilkan heads-up, saat terkunci tampil layar penuh."
        openFullScreenSettings(context) -> ""
        else -> "Pengaturan popup layar penuh tidak bisa dibuka di HP ini. Buka Pengaturan HP > Aplikasi > GobesNet > Notifikasi, lalu izinkan popup layar penuh."
    }

    fun openFullScreenSettings(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < 34 || canUseFullScreenIntent(context)) return false
        return try {
            context.startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + context.packageName)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); true
        } catch (_: Exception) { false }
    }

    /**
     * Hanya kritis Admin/Teknisi. [pending] WAJIB layar peringatan
     * kritis. ringtone=true hanya bila ringtone alarm adalah satu-
     * satunya jalur suara (TTS dimatikan); bila TTS yang bicara,
     * builder dipasang di channel kritis senyap tanpa ringtone.
     */
    fun applyCritical(
        context: Context, builder: NotificationCompat.Builder,
        pending: PendingIntent, ringtone: Boolean = false
    ) {
        builder.setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setVibrate(longArrayOf(0, 400, 200, 400, 200, 600))
        if (ringtone) {
            builder.setDefaults(NotificationCompat.DEFAULT_VIBRATE)
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM))
        } else {
            builder.setSilent(true)
        }
        if (canUseFullScreenIntent(context)) builder.setFullScreenIntent(pending, true)
    }

    fun hasDndAccess(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return manager.isNotificationPolicyAccessGranted
    }

    /**
     * Tes manual dari tombol di dalam aplikasi. Akar bug lama: notifikasi
     * tes dipasang di channel jam-tenang (diam) dan hanya mengandalkan
     * fullScreenIntent untuk membuka layar kritis. Saat HP menyala/terbuka
     * Android menampilkan heads-up, BUKAN membuka layar itu, sehingga tes
     * diam total justru bila popup layar penuh DIIZINKAN; bila izin
     * notifikasi Android 13+ belum diberikan, notifikasi dibuang diam-diam.
     * Perbaikan: tes manual selalu membuka layar kritis langsung (suara
     * chime+TTS jalur alarm, tetap bunyi walau DND/izin notifikasi belum
     * diberikan), notifikasi pendamping dipasang di channel kritis yang
     * benar (bypass DND bila izin Jangan Ganggu ada) dan disenyapkan agar
     * tidak dobel dengan suara layar kritis.
     * Mengembalikan pesan jujur untuk toast pemanggil.
     */
    fun showTestCritical(context: Context, pending: PendingIntent): String {
        ensureChannels(context)
        val dnd = hasDndAccess(context)
        val alertIntent = net.gobes.billing.ui.tech.CriticalAlertActivity.intent(
            context,
            "Tes Peringatan Kritis GobesNet",
            "Ini tes manual dari Pengaturan Aplikasi. Bukan gangguan asli. " +
                if (dnd) "Bypass Jangan Ganggu aktif."
                else "Izin Jangan Ganggu belum diberikan, suara tes tetap bunyi jalur alarm.",
            speak = true,
            alertId = "test:" + System.currentTimeMillis(),
            type = "test_critical"
        )
        val alertPending = PendingIntent.getActivity(
            context, notificationId(NS_TEST_CRITICAL, 1), alertIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val channel = criticalSilentChannelId(context)
        val builder = NotificationCompat.Builder(context, channel)
            .setSmallIcon(net.gobes.billing.R.mipmap.ic_launcher)
            .setContentTitle("Tes Peringatan Kritis GobesNet")
            .setContentText("Ketuk untuk membuka layar kritis.")
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(alertPending).setAutoCancel(true)
            // Satu jalur suara: layar kritis. Channel tetap channel kritis
            // (bypass DND), notifikasi ini tidak membunyikan ringtone lagi.
            .setSilent(true)
        if (canUseFullScreenIntent(context)) builder.setFullScreenIntent(alertPending, true)
        var notified = false
        if (hasNotificationPermission(context)) {
            try {
                (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                    .notify(notificationId(NS_TEST_CRITICAL, 1), builder.build())
                notified = true
            } catch (_: SecurityException) {}
        }
        // Getar pola kritis (tes wajib terasa walau suara ditahan DND).
        try {
            val vib = context.getSystemService(Context.VIBRATOR_SERVICE) as? android.os.Vibrator
            if (vib?.hasVibrator() == true) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
                    vib.vibrate(android.os.VibrationEffect.createWaveform(longArrayOf(0, 400, 200, 400, 200, 600), -1))
                else @Suppress("DEPRECATION") vib.vibrate(longArrayOf(0, 400, 200, 400, 200, 600), -1)
            }
        } catch (_: Exception) {}
        // Buka langsung: pengguna menekan tombol tes di aplikasi yang terbuka.
        var opened = false
        try { context.startActivity(alertIntent); opened = true } catch (_: Exception) {}
        if (!opened) {
            // Cadangan terakhir: bunyikan langsung jalur alarm.
            try {
                SoundboxSpeakerHelper.speak(context,
                    "Tes peringatan kritis GobesNet. Ini tes manual, bukan gangguan asli.",
                    critical = true)
            } catch (_: Exception) {}
        }
        return when {
            !hasNotificationPermission(context) ->
                "Suara kritis dibunyikan jalur alarm. Izin notifikasi belum diberikan, jadi popup notifikasi Android ditahan; beri izin notifikasi GobesNet di Pengaturan HP."
            !notified ->
                "Suara kritis dibunyikan jalur alarm, tetapi notifikasi tes ditolak Android. Periksa izin notifikasi GobesNet."
            !dnd ->
                "Tes kritis dibunyikan jalur alarm. Izin Jangan Ganggu belum diberikan, jadi mode Jangan Ganggu Android masih bisa menahan popup notifikasi asli."
            else -> "Tes kritis dibunyikan jalur alarm, channel bypass Jangan Ganggu aktif."
        }
    }

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val alarmSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        val notifSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        val alarmAttrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        val notifAttrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_CRITICAL, "Peringatan Kritis GobesNet", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Brute force, gangguan massal, router mati. Bunyi keras, menembus jam tenang aplikasi."
                setSound(alarmSound, alarmAttrs)
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 400, 200, 400, 200, 600)
                lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                // Hanya sah bila pengguna memberi Akses Jangan Ganggu.
                if (hasDndAccess(context)) setBypassDnd(true)
            }
        )
        manager.createNotificationChannel(
            NotificationChannel(dndChannelId(context), "Peringatan Kritis Tembus Jangan Ganggu", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Hanya kritis Admin/Teknisi: brute force, gangguan massal, router mati, darurat. Jalur alarm dan bypass Jangan Ganggu bila izin diberikan."
                setSound(alarmSound, alarmAttrs)
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 400, 200, 400, 200, 600)
                lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                if (hasDndAccess(context)) setBypassDnd(true)
            }
        )
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ALERT, "Notifikasi GobesNet", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Pembayaran, tiket, absen, laporan dan pemberitahuan operasional."
                setSound(notifSound, notifAttrs)
                enableVibration(true)
            }
        )
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_QUIET, "Notifikasi GobesNet (Jam Tenang)", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Pemberitahuan non-kritis malam hari tanpa bunyi."
                setSound(null, null)
                enableVibration(false)
            }
        )
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ALERT_SILENT, "Notifikasi GobesNet (Suara TTS)", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Popup yang dibacakan suara TTS atau memang diam; tanpa ringtone agar tidak dobel."
                setSound(null, null)
                enableVibration(true)
            }
        )
        manager.createNotificationChannel(
            NotificationChannel(criticalSilentChannelId(context), "Peringatan Kritis GobesNet (Suara TTS)", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Kritis Admin/Teknisi dibacakan TTS jalur alarm; tanpa ringtone agar tidak dobel."
                setSound(null, null)
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 400, 200, 400, 200, 600)
                lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                if (hasDndAccess(context)) setBypassDnd(true)
            }
        )
    }
}

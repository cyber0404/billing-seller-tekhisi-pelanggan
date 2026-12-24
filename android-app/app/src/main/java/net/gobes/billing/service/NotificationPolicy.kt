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
 * - Kasir HANYA pembayaran. Gangguan, tiket, stok, brute force bukan kasir.
 * - Admin & Teknisi semua notifikasi agar sama-sama tahu.
 * - Kritis (brute force, gangguan massal, router mati, darurat) bunyi
 *   keras/jelas lewat jalur alarm dan menembus jam tenang aplikasi.
 *   Menembus mode Jangan Ganggu Android hanya bila pengguna memberi
 *   izin Akses Jangan Ganggu; tanpa izin itu Android yang memutuskan.
 * - Non-kritis hormat jam tenang 22.00-06.00: popup DITUNDA sampai
 *   pagi (06.00 WIB), bukan hilang/didiamkan di tray malam hari.
 */
object NotificationPolicy {
    const val CHANNEL_CRITICAL = "gobes_critical_v2"
    const val CHANNEL_CRITICAL_DND = "gobes_critical_dnd_v3"
    const val CHANNEL_ALERT = "gobes_alert_v2"
    const val CHANNEL_QUIET = "gobes_quiet_v2"

    private val criticalTypes = setOf(
        "login_failed", "security_alert", "mass_offline", "router_down",
        "emergency_mass", "wa_down", "backup_failed"
    )

    /**
     * Matriks popup per peran (pengaman sisi APK, server juga menyaring):
     * - Admin: semua. Bunyi hanya kritis; info lain badge/riwayat diam.
     * - Teknisi: tugas/tiket/absen/darurat/gangguan, TANPA nominal
     *   (keuangan ditolak + teks dibersihkan dari Rp).
     * - Kasir: pembayaran/tagihan/setoran/top-up, tanpa gangguan.
     * - Seller: voucher/saldo/top-up/PPPoE ditangani/stok miliknya saja.
     * - Kolektor: setoran/pembayarannya saja.
     */
    fun roleAllowed(role: String, type: String): Boolean {
        val t = type.lowercase()
        return when (role) {
            SessionManager.PORTAL_ADMIN -> true
            SessionManager.PORTAL_TECH -> t !in setOf(
                "payment", "payment_failed", "invoice", "daily_report",
                "report_done", "tech_daily_admin_report", "collector",
                "cashier", "topup", "agent_topup", "customer_topup",
                "voucher_sale", "balance", "expense", "cash_in"
            )
            SessionManager.PORTAL_CASHIER -> t in setOf(
                "payment", "payment_failed", "invoice", "collector",
                "topup", "agent_topup", "customer_topup", "balance",
                "cashier", "cash_in"
            )
            SessionManager.PORTAL_AGENT -> t.startsWith("voucher") ||
                t.startsWith("agent_") || t in setOf(
                "topup", "balance", "saldo", "stock_critical", "stock",
                "pppoe_handled", "pppoe", "payment")
            SessionManager.PORTAL_COLLECTOR -> t in setOf(
                "collector", "payment", "cash_in")
            else -> false
        }
    }

    /**
     * Teknisi tidak boleh melihat nominal: hapus pola Rp/rupiah dari
     * teks/suara. Artefak "$1"/"$2" dari teks server juga dibersihkan,
     * tidak pernah tampil/dibacakan mentah.
     */
    fun sanitizeForRole(role: String, text: String): String {
        val noArtifact = text.replace(Regex("\\$\\d+"), "").replace(Regex("\\s+"), " ").trim()
        if (role != SessionManager.PORTAL_TECH) return noArtifact
        return noArtifact
            .replace(Regex("(?i)Rp\\.?\\s*[0-9][0-9.,]*"), "nominal disembunyikan")
            .replace(Regex("(?i)[0-9][0-9.,]*\\s*rupiah"), "nominal disembunyikan")
            .replace(Regex("(?i)sebesar\\s+[0-9][0-9.,]*"), "sebesar nominal disembunyikan")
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
    fun recordHistory(context: Context, role: String, title: String, body: String): Int {
        val prefs = context.getSharedPreferences("notif_history_" + role, Context.MODE_PRIVATE)
        val count = prefs.getInt("unread", 0) + 1
        val old = prefs.getString("items", "") ?: ""
        val item = System.currentTimeMillis().toString() + "\t" +
            title.replace("\t", " ").replace("\n", " ") + "\t" +
            body.replace("\t", " ").replace("\n", " ")
        val items = (listOf(item) + old.split("\n").filter { it.isNotBlank() }).take(50)
        prefs.edit().putInt("unread", count)
            .putString("items", items.joinToString("\n")).apply()
        return count
    }
    fun clearUnread(context: Context, role: String) {
        context.getSharedPreferences("notif_history_" + role, Context.MODE_PRIVATE)
            .edit().putInt("unread", 0).apply()
    }
    fun historyText(context: Context, role: String): String {
        val prefs = context.getSharedPreferences("notif_history_" + role, Context.MODE_PRIVATE)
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

    fun isCritical(type: String, severity: String = ""): Boolean =
        severity.equals("critical", ignoreCase = true) || type in criticalTypes

    /** Jam sekarang menurut WIB (Asia/Jakarta), bukan zona waktu HP. */
    fun wibHour(): Int =
        Calendar.getInstance(java.util.TimeZone.getTimeZone("Asia/Jakarta"))
            .get(Calendar.HOUR_OF_DAY)

    fun inQuietHours(hour: Int = wibHour()): Boolean =
        hour >= 22 || hour < 6

    /** Diam hanya untuk non-kritis pada jam tenang 22.00-06.00 WIB. */
    fun isQuiet(type: String, severity: String = "", hour: Int = wibHour()): Boolean =
        !isCritical(type, severity) && inQuietHours(hour)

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
                generation += 1
                prefs.edit().putInt("dnd_channel_generation", generation).apply()
            }
        }
        return "gobes_critical_dnd_v$generation"
    }

    fun channelFor(context: Context, type: String, severity: String = ""): String = when {
        isCritical(type, severity) && hasDndAccess(context) -> dndChannelId(context)
        else -> channelFor(type, severity)
    }

    /**
     * ID notifikasi anti-timpa: jangan modulo kecil (500) yang membuat
     * event baru menimpa notifikasi lama yang belum dibaca.
     */
    fun notificationId(base: Int, eventId: Long): Int =
        base + (eventId and 0x3FFFFFFFL).toInt()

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

    /** Hanya kritis Admin/Teknisi. Nonkritis dan kasir tidak pernah memakai ini. */
    fun applyCritical(context: Context, builder: NotificationCompat.Builder, pending: PendingIntent) {
        builder.setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setDefaults(NotificationCompat.DEFAULT_VIBRATE)
            .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM))
            .setVibrate(longArrayOf(0, 400, 200, 400, 200, 600))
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
                else "Izin Jangan Ganggu belum diberikan, suara tes tetap bunyi jalur alarm."
        )
        val alertPending = PendingIntent.getActivity(
            context, 9898, alertIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val channel = if (dnd) dndChannelId(context) else CHANNEL_CRITICAL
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
                    .notify(9899, builder.build())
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
    }
}

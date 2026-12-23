package net.gobes.billing.service

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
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
 * - Non-kritis hormat jam tenang 22.00-06.00: popup diam tanpa suara.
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

    fun roleAllowed(role: String, type: String): Boolean = when (role) {
        SessionManager.PORTAL_CASHIER -> type == "payment"
        SessionManager.PORTAL_ADMIN, SessionManager.PORTAL_TECH -> true
        else -> false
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

    fun statusText(context: Context): String {
        val dnd = hasDndAccess(context)
        val bypass = dnd && dndChannelBypasses(context)
        val full = canUseFullScreenIntent(context)
        return when {
            bypass && full -> "Status: Akses Jangan Ganggu DIBERIKAN, channel kritis bypass DND aktif, popup layar penuh diizinkan. Peringatan kritis Admin/Teknisi memakai jalur alarm."
            bypass -> "Status: Akses Jangan Ganggu DIBERIKAN dan channel kritis bypass DND aktif. Popup layar penuh belum diizinkan Android, jadi tampil heads-up; beri izin popup di bawah bila tersedia."
            dnd -> "Status: Akses Jangan Ganggu DIBERIKAN, tetapi Android belum mengaktifkan bypass pada channel. Buka pengaturan izin, matikan lalu nyalakan lagi GobesNet, kemudian tes kritis."
            else -> "Status: Akses Jangan Ganggu BELUM diberikan. Kritis tetap bunyi jalur alarm dan menembus jam tenang aplikasi, tetapi mode Jangan Ganggu Android bisa menahannya. Pencet Pengaturan Izin Jangan Ganggu lalu izinkan GobesNet."
        }
    }

    fun openDndSettings(context: Context): Boolean = try {
        context.startActivity(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); true
    } catch (_: Exception) { false }

    fun openFullScreenSettings(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < 34) return false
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

    fun showTestCritical(context: Context, pending: PendingIntent) {
        ensureChannels(context)
        // Tes suara SATU jalur: layar kritis yang berbicara (jalur alarm).
        // Notifikasi tes tidak membunyikan channel lagi agar tidak dobel.
        val alertIntent = net.gobes.billing.ui.tech.CriticalAlertActivity.intent(
            context,
            "Tes Peringatan Kritis GobesNet",
            "Ini tes manual dari Pengaturan Aplikasi. Bukan gangguan asli. " +
                if (hasDndAccess(context)) "Bypass Jangan Ganggu aktif."
                else "Izin Jangan Ganggu belum diberikan."
        )
        val alertPending = PendingIntent.getActivity(
            context, 9898, alertIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = NotificationCompat.Builder(context, CHANNEL_QUIET)
            .setSmallIcon(net.gobes.billing.R.mipmap.ic_launcher)
            .setContentTitle("Tes Peringatan Kritis GobesNet")
            .setContentText("Ketuk untuk membuka layar kritis.")
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(alertPending).setAutoCancel(true)
        if (canUseFullScreenIntent(context)) builder.setFullScreenIntent(alertPending, true)
        try { (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(9899, builder.build()) } catch (_: SecurityException) {}
        // Bila popup layar penuh tidak diizinkan, buka langsung saat tes
        // manual dari dalam aplikasi (pengguna memang menekan tombol tes).
        if (!canUseFullScreenIntent(context)) {
            try { context.startActivity(alertIntent) } catch (_: Exception) {}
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

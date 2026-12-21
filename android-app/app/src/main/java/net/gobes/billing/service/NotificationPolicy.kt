package net.gobes.billing.service

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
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

    fun inQuietHours(hour: Int = Calendar.getInstance().get(Calendar.HOUR_OF_DAY)): Boolean =
        hour >= 22 || hour < 6

    /** Diam hanya untuk non-kritis pada jam tenang. */
    fun isQuiet(type: String, severity: String = "", hour: Int = Calendar.getInstance().get(Calendar.HOUR_OF_DAY)): Boolean =
        !isCritical(type, severity) && inQuietHours(hour)

    fun channelFor(type: String, severity: String = "", hour: Int = Calendar.getInstance().get(Calendar.HOUR_OF_DAY)): String = when {
        isCritical(type, severity) -> CHANNEL_CRITICAL
        isQuiet(type, severity, hour) -> CHANNEL_QUIET
        else -> CHANNEL_ALERT
    }

    fun hasDndAccess(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return manager.isNotificationPolicyAccessGranted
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

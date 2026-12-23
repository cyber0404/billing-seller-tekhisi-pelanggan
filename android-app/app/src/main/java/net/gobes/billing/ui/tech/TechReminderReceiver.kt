package net.gobes.billing.ui.tech

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import net.gobes.billing.R

/** Pengingat jadwal kunjungan teknisi (alarm lokal, tanpa server). */
class TechReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val title = intent.getStringExtra("title") ?: "Jadwal kunjungan teknisi"
        val text = intent.getStringExtra("text") ?: "Waktunya berangkat ke pelanggan."
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Pengingat Teknisi", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Pengingat jadwal kunjungan pelanggan"
                }
            )
        }
        // Ketukan notifikasi membuka aplikasi (bukan tombol mati).
        val openIntent = Intent(context, net.gobes.billing.ui.main.MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val pending = PendingIntent.getActivity(
            context, intent.getIntExtra("id", 7001), openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(pending)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .build()
        try {
            manager.notify(intent.getIntExtra("id", 7001), notification)
        } catch (_: SecurityException) {
            // Izin notifikasi belum diberikan; pengingat tetap tercatat di halaman Teknisi Lengkap.
        }
    }

    companion object {
        const val CHANNEL_ID = "tech_reminder"
    }
}

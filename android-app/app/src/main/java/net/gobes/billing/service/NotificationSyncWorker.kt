package net.gobes.billing.service

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import net.gobes.billing.R
import net.gobes.billing.data.pref.SessionManager
import net.gobes.billing.ui.main.MainActivity
import kotlin.concurrent.thread

/**
 * Cadangan hemat baterai bila foreground service dibunuh OEM/
 * Android: JobScheduler bawaan Android membangunkan aplikasi
 * maks tiap 15 menit (batas minimum Android) saat ada jaringan,
 * menjalankan satu siklus polling yang sama (tepat-sekali lewat
 * last-id persisten), dan mencoba menghidupkan lagi layanan
 * latar. Tanpa dependensi WorkManager agar APK tetap ringan.
 */
class NotificationSyncWorker : JobService() {
    @Volatile private var stopped = false
    private val jobGeneration = java.util.concurrent.atomic.AtomicInteger(0)

    override fun onStartJob(params: JobParameters?): Boolean {
        stopped = false
        val myGen = jobGeneration.incrementAndGet()
        val context = applicationContext
        thread(isDaemon = true, name = "gobes-notif-sync") {
            var needsRetry = false
            try {
                // Held pagi diproses walau OFFLINE (audit 14):
                // job tidak mensyaratkan jaringan; poller sendiri
                // melewati request bila jaringan mati.
                if (NotificationForegroundService.shouldRun(context)) {
                    val scopeAtStart = net.gobes.billing.CustomerApplication
                        .sessionManager.accountScopeKey()
                    // Worker/FGS jangan dobel tanpa alasan: poll
                    // manual hanya bila FGS tidak terbukti hidup
                    // atau poller tertentu basi (audit 17 #3);
                    // tryPollLock mencegah proses bersamaan.
                    // Audit 16 #13 + 26 #4: pemulihan GPS teknisi
                    // berkala (OEM membunuh FGS lokasi) HANYA bila
                    // checkedIn TERBUKTI dari server saat ini.
                    // Dulu worker menghidupkan lagi GPS tiap
                    // 15 menit sesudah absen pulang/belum absen.
                    // Status tidak terbaca = tidak dihidupkan
                    // (fail closed); aplikasi/absen berikutnya
                    // menghidupkan lagi.
                    try {
                        val s0 = net.gobes.billing.CustomerApplication.sessionManager
                        // Audit35 #10: gerbang checkedIn terbukti
                        // server. false/tidak terbaca = diam,
                        // tanpa start GPS dan tanpa peringatan
                        // palsu (belum absen / sudah pulang /
                        // server belum terjangkau sesudah boot).
                        if (s0.getPortalType() ==
                            SessionManager.PORTAL_TECH &&
                            fetchTechCheckedIn() == true &&
                            net.gobes.billing.CustomerApplication
                                .sessionManager.accountScopeKey() == scopeAtStart) {
                            val hasLocation =
                                ContextCompat.checkSelfPermission(
                                    context,
                                    Manifest.permission
                                        .ACCESS_FINE_LOCATION) ==
                                    PackageManager.PERMISSION_GRANTED ||
                                ContextCompat.checkSelfPermission(
                                    context,
                                    Manifest.permission
                                        .ACCESS_COARSE_LOCATION) ==
                                    PackageManager.PERMISSION_GRANTED
                            val startedGps = hasLocation &&
                                TechLocationService.start(context)
                            if (startedGps) {
                                for (reason in listOf(
                                        "no-permission",
                                        "start-failed")) {
                                    try {
                                        NotificationPolicy
                                            .releaseTrayClaim(context,
                                                "tray:gps-boot:" +
                                                    reason + ":" +
                                                    NotificationPolicy
                                                        .wibDateKey(),
                                                scopeAtStart)
                                    } catch (_: Exception) {}
                                }
                            } else {
                                // checkedIn terbukti tetapi GPS
                                // belum hidup: peringatan jujur
                                // tepat sekali per hari+alasan.
                                warnGpsNotStarted(context,
                                    hasLocation, scopeAtStart)
                            }
                        }
                    } catch (_: Exception) {}
                    val started = NotificationForegroundService.start(context)
                    val scopeSame = net.gobes.billing.CustomerApplication
                        .sessionManager.accountScopeKey() == scopeAtStart
                    // Audit 17 #3: FGS hidup saja tidak cukup.
                    // Poller yang poll sukses terakhirnya basi
                    // dipoll manual siklus ini, walau FGS jalan.
                    val stale = NotificationForegroundService.stalePollers()
                    if ((!started || stale.isNotEmpty()) && scopeSame &&
                        !stopped && myGen == jobGeneration.get()) {
                        try {
                            val session = net.gobes.billing.CustomerApplication.sessionManager
                            if (session.getPortalType() ==
                                net.gobes.billing.data.pref.SessionManager.PORTAL_TECH) {
                                val store = net.gobes.billing.ui.tech.TechOpsStore(context)
                                if (store.queue().length() > 0) store.syncQueue()
                            }
                        } catch (_: Exception) {}
                        fun manual(name: String): Boolean =
                            !started || name in stale
                        if (manual(NotificationForegroundService.POLLER_ADMIN_NOTIFY)) {
                            try { AdminNotifyPoller.pollOnceNow(context) }
                            catch (_: Exception) { needsRetry = true }
                        }
                        if (manual(NotificationForegroundService.POLLER_TECH_MONITOR)) {
                            try { TechMonitorPoller.pollOnceNow(context) }
                            catch (_: Exception) { needsRetry = true }
                        }
                        if (manual(NotificationForegroundService.POLLER_SOUNDBOX)) {
                            try { SoundboxPoller.pollOnceNow(context) }
                            catch (_: Exception) { needsRetry = true }
                        }
                    }
                }
            } catch (_: Exception) {
                needsRetry = true
            } finally {
                if (!stopped && myGen == jobGeneration.get()) {
                    jobFinished(params, needsRetry)
                }
            }
        }
        return true
    }

    /**
     * checkedIn terbukti dari server (audit 26 #4): hanya
     * jawaban sah success + checkedIn boolean true yang
     * menghidupkan GPS. Error/bentuk rusak = null (tidak
     * dihidupkan), sama gerbang TechLocationService.
     */
    /** Peringatan GPS belum hidup HANYA sesudah checkedIn
     *  terbukti (Audit35 #10), tepat sekali per hari+alasan,
     *  jam tenang channel quiet. */
    private fun warnGpsNotStarted(
        context: Context, hasLocation: Boolean, scope: String
    ) {
        val body = if (!hasLocation)
            "GPS teknisi belum hidup karena izin lokasi belum diberikan, padahal Kakak sudah absen masuk. Buka aplikasi GobesNet dan izinkan lokasi agar GPS bertugas jalan."
        else
            "GPS teknisi belum berhasil hidup padahal Kakak sudah absen masuk. Buka aplikasi GobesNet agar GPS bertugas dicoba lagi."
        val reason = if (!hasLocation) "no-permission"
            else "start-failed"
        try {
            NotificationPolicy.recordHistory(context,
                SessionManager.PORTAL_TECH,
                "GPS teknisi belum hidup", body,
                "gps-boot:" + reason + ":" +
                    NotificationPolicy.wibDateKey() + ":" + scope,
                scope)
        } catch (_: Exception) {}
        if (!NotificationPolicy.hasNotificationPermission(context)) return
        val trayKey = "tray:gps-boot:" + reason + ":" +
            NotificationPolicy.wibDateKey()
        if (!NotificationPolicy.claimTrayOnce(
                context, trayKey, scope)) return
        try {
            NotificationPolicy.ensureChannels(context)
            val loud = !NotificationPolicy.inQuietHours()
            val bootNotifId = NotificationPolicy.notificationId(
                NotificationPolicy.NS_BOOT_GPS, 1)
            val open = android.app.PendingIntent.getActivity(
                context, bootNotifId,
                Intent(context, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP
                    data = NotificationPolicy.notifIntentData(
                        NotificationPolicy.NS_BOOT_GPS, "gps-boot")
                },
                android.app.PendingIntent.FLAG_UPDATE_CURRENT or
                    android.app.PendingIntent.FLAG_IMMUTABLE)
            val notif = NotificationCompat.Builder(
                context,
                if (loud) NotificationPolicy.CHANNEL_ALERT
                else NotificationPolicy.CHANNEL_QUIET)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("GPS teknisi belum hidup")
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle()
                    .bigText(body))
                .setContentIntent(open).setAutoCancel(true)
                .setPriority(
                    if (loud) NotificationCompat.PRIORITY_HIGH
                    else NotificationCompat.PRIORITY_LOW)
                .apply { if (!loud) setSilent(true) }
                .build()
            (context.getSystemService(Context.NOTIFICATION_SERVICE)
                as NotificationManager).notify(bootNotifId, notif)
        } catch (_: Exception) {
            try {
                NotificationPolicy.releaseTrayClaim(
                    context, trayKey, scope)
            } catch (_: Exception) {}
        }
    }

    private fun fetchTechCheckedIn(): Boolean? {
        val session = net.gobes.billing.CustomerApplication.sessionManager
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isBlank() || token.isBlank()) return null
        return try {
            val client = okhttp3.OkHttpClient.Builder()
                .connectTimeout(10, java.util.concurrent.TimeUnit.SECONDS)
                .readTimeout(10, java.util.concurrent.TimeUnit.SECONDS)
                // v187: cek absen preset LAN gagal jaringan -> www.
                .addInterceptor(
                    net.gobes.billing.data.pref.WwwFallback.interceptor { req ->
                        req.method == "GET" &&
                            req.url.encodedPath.endsWith("/tech/attendance/today")
                    })
                .build()
            val req = okhttp3.Request.Builder()
                .url("$base/api/customer/app/tech/attendance/today")
                .addHeader("Authorization", "Bearer $token")
                .addHeader("Accept", "application/json")
                .build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val raw = net.gobes.billing.util.JsonRows.readBounded(
                    resp.body?.byteStream(), 64 * 1024) ?: return null
                val json = org.json.JSONObject(raw)
                if (!net.gobes.billing.util.JsonRows.successTrue(json)) return null
                val data = json.optJSONObject("data") ?: return null
                if (!data.has("checkedIn") || data.isNull("checkedIn")) return null
                net.gobes.billing.util.JsonRows.strictBoolean(data, "checkedIn")
            }
        } catch (_: Exception) { null }
    }

    override fun onStopJob(params: JobParameters?): Boolean {
        stopped = true
        jobGeneration.incrementAndGet()
        return true // minta dijadwal ulang
    }

    companion object {
        private const val JOB_ID = 90417
        private const val JOB_ID_SOON = 90418

        fun schedule(context: Context): Boolean {
            return try {
                val scheduler = context.applicationContext
                    .getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler
                    ?: return false
                val pending = scheduler.getPendingJob(JOB_ID)
                if (pending != null && pending.isPersisted &&
                    pending.intervalMillis == 15 * 60 * 1000L) return true
                val info = JobInfo.Builder(
                    JOB_ID,
                    ComponentName(context.applicationContext, NotificationSyncWorker::class.java)
                )
                    .setPeriodic(15 * 60 * 1000L)
                    // Tanpa syarat jaringan: ringkasan held pagi
                    // tetap jalan offline; request poll dilewati
                    // poller bila jaringan mati.
                    .setPersisted(true)
                    .build()
                scheduler.schedule(info) == JobScheduler.RESULT_SUCCESS
            } catch (_: Exception) { false }
        }

        /** Job sekali jalan segera (sesudah boot): worker
         *  memeriksa checkedIn server sebelum GPS apa pun. */
        fun scheduleSoon(context: Context): Boolean {
            return try {
                val scheduler = context.applicationContext
                    .getSystemService(Context.JOB_SCHEDULER_SERVICE)
                    as? JobScheduler ?: return false
                val info = JobInfo.Builder(
                    JOB_ID_SOON,
                    ComponentName(context.applicationContext,
                        NotificationSyncWorker::class.java)
                )
                    .setMinimumLatency(0)
                    .setOverrideDeadline(5 * 60 * 1000L)
                    .build()
                scheduler.schedule(info) ==
                    JobScheduler.RESULT_SUCCESS
            } catch (_: Exception) { false }
        }

        fun cancel(context: Context): Boolean {
            return try {
                val scheduler = context.applicationContext
                    .getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler
                    ?: return false
                // Audit42 #13: logout membatalkan job periodik
                // DAN job soon; job soon akun lama tidak boleh
                // membangunkan aplikasi sesudah logout.
                scheduler.cancel(JOB_ID)
                scheduler.cancel(JOB_ID_SOON)
                scheduler.getPendingJob(JOB_ID) == null &&
                    scheduler.getPendingJob(JOB_ID_SOON) == null
            } catch (_: Exception) { false }
        }
    }
}

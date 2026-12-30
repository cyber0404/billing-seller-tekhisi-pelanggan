package net.gobes.billing.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.data.pref.SessionManager
import net.gobes.billing.ui.main.MainActivity
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * GPS real-time teknisi selama bertugas.
 *
 * Transparan: notifikasi foreground selalu tampil. Titik hanya dikirim
 * sesudah server menyatakan teknisi sudah absen masuk; sesudah absen
 * pulang/logout layanan berhenti. Server juga menolak titik sebelum
 * absen masuk, jadi gerbangnya dobel.
 */
class TechLocationService : Service(), LocationListener {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var attendanceJob: Job? = null
    private var locationManager: LocationManager? = null
    @Volatile private var checkedIn = false
    @Volatile private var lastSentAtMs = 0L
    // Scope akun pemilik layanan (audit 14): akun berubah = reset
    // state + berhenti, lokasi teknisi lama tidak terkirim token baru.
    @Volatile private var serviceScope: String = ""
    @Volatile private var serviceBase: String = ""
    @Volatile private var serviceToken: String = ""
    // Audit 19 #3: flag foreground terbukti; onStartCommand
    // (termasuk ACTION_STOP) wajib memenuhinya bila onCreate
    // gagal startForeground, agar Android tidak membunuh proses.
    @Volatile private var foregroundProven = false
    private fun validPoint(location: Location): Boolean {
        val lat = location.latitude; val lng = location.longitude
        if (!lat.isFinite() || !lng.isFinite()) return false
        if (lat < -90.0 || lat > 90.0 || lng < -180.0 || lng > 180.0) return false
        if (lat == 0.0 && lng == 0.0) return false
        if (location.hasAccuracy() &&
            (!location.accuracy.isFinite() || location.accuracy <= 0f ||
                location.accuracy > 500f)) return false
        val provider = (location.provider ?: "").lowercase()
        if (provider.isNotBlank() && provider !in
            setOf("gps", "network", "fused", "passive")) return false
        if (location.hasSpeed() && (!location.speed.isFinite() ||
                location.speed < 0f || location.speed > 120f)) return false
        if (location.hasBearing() && (!location.bearing.isFinite() ||
                location.bearing < 0f || location.bearing >= 360f)) return false
        if (location.hasAltitude() && (!location.altitude.isFinite() ||
                location.altitude < -500.0 || location.altitude > 9000.0)) return false
        return location.time > 0 &&
            location.time <= System.currentTimeMillis() + 5_000L
    }
    /** Skor titik: makin kecil makin baik (umur + akurasi). */
    private fun pointScore(location: Location): Double {
        val ageSec = maxOf(0L, System.currentTimeMillis() - location.time) / 1000.0
        val acc = if (location.hasAccuracy()) location.accuracy.toDouble() else 200.0
        return ageSec * 2.0 + acc
    }
    @Volatile private var lastSentLocation: Location? = null
    // Audit 16 #20 + 18 #6: kirim GPS diserialkan DAN permintaan
    // stop memakai kunci yang sama (companion, agar jalur stop
    // statis ikut serial). Titik terbang tidak mendarat sesudah
    // stop: Call-nya dibatalkan dan stop menunggu slot kirim.
    private val sendLock = companionSendLock
    @Volatile private var lastSentRecordedAtMs = 0L
    @Volatile private var lastAttemptAtMs = 0L
    @Volatile private var lastGeofencePhase: String = ""
    @Volatile private var lastGeofenceEpisode: String = ""
    // GPS wajib menyala selama bertugas: kapan terakhir titik didapat dan
    // kapan terakhir teknisi diperingatkan GPS mati (anti spam 15 menit).
    @Volatile private var checkedInSinceMs = 0L
    // Audit 26 #4: layanan yang mulai SEBELUM absen masuk tidak
    // boleh hidup selamanya menunggu (FGS + notifikasi permanen
    // walau teknisi belum/sudah tidak bertugas). Grace wajar
    // 10 menit untuk absen yang menyusul; lewat itu berhenti.
    // Absen masuk berikutnya menghidupkan lagi lewat aplikasi/
    // worker (worker hanya bila checkedIn terbukti).
    @Volatile private var notCheckedInSinceMs = 0L
    @Volatile private var lastLocationAtMs = 0L
    @Volatile private var lastGpsWarningAtMs = 0L
    @Volatile private var gpsWarningActive = false
    @Volatile private var lastBatteryLevel: Int = 0
    // Generasi berhenti: kiriman titik yang sedang terbang tidak boleh
    // mendarat sesudah perintah stop/checkout (race stop).
    @Volatile private var generation = 0
    @Volatile private var stopping = false
    /** Naikkan generasi + batalkan Call titik yang sedang terbang. */
    private fun bumpGenerationAndCancel() {
        generation++
        try { inFlightCall?.cancel() } catch (_: Exception) {}
    }
    @Volatile private var locationUpdatesActive = false
    @Volatile private var consecutive403 = 0
    @Volatile private var pendingRetry: Location? = null
    @Volatile private var pendingRetryAttempts = 0
    @Volatile private var lastAttemptLocation: Location? = null
    @Volatile private var lastFakeGpsWarningAtMs = 0L

    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        // v187: GPS preset LAN/ZeroTier yang gagal jaringan dicoba
        // sekali lewat www (server yang sama): titik lokasi, cek
        // absen, dan stop. Titik ber-recordedAtMs yang sama,
        // pengulangan tidak membuat titik karangan baru.
        .addInterceptor(
            net.gobes.billing.data.pref.WwwFallback.interceptor { req ->
                val path = req.url.encodedPath
                path.endsWith("/tech/location") ||
                    path.endsWith("/tech/location/stop") ||
                    path.endsWith("/tech/attendance/today")
            })
        .build()

    /** startForeground sekali, terbukti; false = gagal jujur. */
    private fun ensureForeground(): Boolean {
        if (foregroundProven) return true
        ensureChannel()
        val notification = buildNotification("Memeriksa absensi teknisi…")
        return try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            foregroundProven = true
            true
        } catch (e: Exception) {
            Log.w(TAG, "Foreground GPS gagal dimulai: ${e.message}")
            false
        }
    }

    override fun onCreate() {
        super.onCreate()
        if (!ensureForeground()) {
            // Audit 16 #13: gagal jujur ke teknisi, bukan hanya log.
            try {
                NotificationPolicy.ensureChannels(this)
                val body = "GPS teknisi belum berhasil hidup. Buka aplikasi GobesNet dan periksa izin lokasi serta baterai agar GPS bertugas jalan."
                // Audit 24 #4: kunci riwayat per alasan episode +
                // tanggal WIB (sama kunci tray di bawah), bukan
                // permanen tanpa tanggal.
                NotificationPolicy.recordHistory(this,
                    SessionManager.PORTAL_TECH,
                    "GPS teknisi belum hidup", body,
                    "gps-fgs-fail:foreground-start-failed:" +
                        NotificationPolicy.wibDateKey() + ":" +
                        CustomerApplication.sessionManager.accountScopeKey(),
                    CustomerApplication.sessionManager.accountScopeKey())
                // Audit 23 #4: jam tenang channel quiet tanpa
                // bunyi; tray tepat sekali per hari lewat dedupe
                // persisten (start berulang tidak membunyikan
                // lagi). Tanpa izin notifikasi klaim tidak diambil.
                val trayKey = "tray:gps-fgs-fail:" +
                    NotificationPolicy.wibDateKey()
                val trayScope =
                    CustomerApplication.sessionManager.accountScopeKey()
                if (NotificationPolicy.hasNotificationPermission(this) &&
                    NotificationPolicy.claimTrayOnce(this, trayKey, trayScope)) {
                    try {
                        val loud = !NotificationPolicy.inQuietHours()
                        val notif = androidx.core.app.NotificationCompat.Builder(
                            this,
                            if (loud) NotificationPolicy.CHANNEL_ALERT
                            else NotificationPolicy.CHANNEL_QUIET)
                            .setSmallIcon(net.gobes.billing.R.mipmap.ic_launcher)
                            .setContentTitle("GPS teknisi belum hidup")
                            .setContentText(body)
                            .setStyle(androidx.core.app.NotificationCompat
                                .BigTextStyle().bigText(body))
                            .setAutoCancel(true)
                            .setPriority(
                                if (loud) androidx.core.app.NotificationCompat.PRIORITY_HIGH
                                else androidx.core.app.NotificationCompat.PRIORITY_LOW)
                            .apply { if (!loud) setSilent(true) }
                            .build()
                        (getSystemService(Context.NOTIFICATION_SERVICE)
                            as android.app.NotificationManager)
                            .notify(NotificationPolicy.notificationId(
                                NotificationPolicy.NS_GPS_FGS_FAIL, 1), notif)
                    } catch (_: Exception) {
                        try {
                            NotificationPolicy.releaseTrayClaim(
                                this, trayKey, trayScope)
                        } catch (_: Exception) {}
                    }
                }
            } catch (_: Exception) {}
            stopSelf()
            return
        }
        val session0 = CustomerApplication.sessionManager
        // Foreground terbukti hidup: episode gagal selesai, klaim
        // tray hari ini dilepas (audit 23 #4).
        try {
            NotificationPolicy.releaseTrayClaim(this,
                "tray:gps-fgs-fail:" + NotificationPolicy.wibDateKey(),
                session0.accountScopeKey())
        } catch (_: Exception) {}
        serviceScope = session0.accountScopeKey()
        serviceBase = session0.getServerBaseUrl().trimEnd('/')
        serviceToken = session0.getAuthToken()
        ownerScope = serviceScope
        startAttendanceLoop()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Audit 19 #3: kontrak FGS dipenuhi DULU, termasuk jalur
        // ACTION_STOP; onCreate yang gagal startForeground tidak
        // boleh membuat onStartCommand berjalan tanpa foreground.
        if (!foregroundProven && !ensureForeground()) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_STOP) {
            // Jangan stopSelf sebelum permintaan stop selesai: onDestroy
            // membatalkan scope dan permintaan bisa hilang di tengah.
            stopping = true
            bumpGenerationAndCancel()
            checkedIn = false
            stopLocationUpdates()
            attendanceJob?.cancel()
            // Stop memakai snapshot pemilik layanan, bukan akun kini.
            val base = serviceBase
            val token = serviceToken
            Thread {
                try {
                    if (base.isNotBlank() && token.isNotBlank()) {
                        val req = Request.Builder()
                            .url("$base/api/customer/app/tech/location/stop")
                            .addHeader("Authorization", "Bearer $token")
                            .post("{}".toRequestBody("application/json; charset=utf-8".toMediaType()))
                            .build()
                        // Serial dengan kirim titik (audit 18 #6):
                        // Call titik sudah dibatalkan, stop hanya
                        // jalan sesudah slot kirim benar-benar lepas.
                        synchronized(sendLock) {
                            client.newCall(req).execute().use { }
                        }
                    }
                } catch (_: Exception) {
                } finally {
                    stopSelf(startId)
                }
            }.start()
            return START_NOT_STICKY
        }
        val sessionNow = CustomerApplication.sessionManager
        if (!sessionNow.isLoggedIn() ||
            sessionNow.getPortalType() != SessionManager.PORTAL_TECH ||
            (serviceScope.isNotBlank() &&
                sessionNow.accountScopeKey() != serviceScope)) {
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (_: Exception) {}
            foregroundProven = false
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (serviceScope.isBlank()) {
            // onCreate gagal foreground tetapi onStartCommand
            // berhasil: snapshot pemilik dilengkapi di sini.
            serviceScope = sessionNow.accountScopeKey()
            serviceBase = sessionNow.getServerBaseUrl().trimEnd('/')
            serviceToken = sessionNow.getAuthToken()
            ownerScope = serviceScope
        }
        stopping = false
        if (attendanceJob?.isActive != true) startAttendanceLoop()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        foregroundProven = false
        stopping = true
        bumpGenerationAndCancel()
        if (ownerScope == serviceScope) ownerScope = ""
        stopLocationUpdates()
        scope.cancel()
        super.onDestroy()
    }

    /** true bila grace belum-absen habis (audit 26 #4). */
    private fun graceExpired(): Boolean {
        val now = System.currentTimeMillis()
        if (notCheckedInSinceMs == 0L) {
            notCheckedInSinceMs = now
            return false
        }
        return now - notCheckedInSinceMs >= NOT_CHECKED_IN_GRACE_MS
    }

    private fun stopForNotCheckedIn() {
        bumpGenerationAndCancel()
        checkedIn = false
        stopLocationUpdates()
        updateNotification("GPS berhenti: belum absen masuk")
        stopSelf()
    }

    private fun startAttendanceLoop() {
        if (attendanceJob?.isActive == true) return
        attendanceJob = scope.launch {
            while (isActive) {
                val session = CustomerApplication.sessionManager
                if (!session.isLoggedIn() || session.getPortalType() != SessionManager.PORTAL_TECH ||
                    (serviceScope.isNotBlank() && session.accountScopeKey() != serviceScope)) {
                    // Scope berubah: reset state, jangan kirim atas
                    // nama akun baru.
                    bumpGenerationAndCancel()
                    checkedIn = false
                    lastSentLocation = null
                    lastSentAtMs = 0L
                    lastSentRecordedAtMs = 0L
                    pendingRetry = null
                    stopLocationUpdates()
                    stopSelf()
                    break
                }
                val fetched = fetchCheckedIn()
                if (fetched == null) {
                    // Error jaringan/server BUKAN bukti checkout:
                    // status terakhir dipertahankan. Tetapi yang
                    // belum pernah terbukti absen masuk sejak
                    // layanan mulai tetap kena grace audit 26 #4
                    // (boot/worker sesudah pulang + jaringan mati
                    // tidak menghidupkan FGS selamanya).
                    if (checkedIn) {
                        notCheckedInSinceMs = 0L
                        checkGpsMandatory()
                    } else if (graceExpired()) {
                        stopForNotCheckedIn()
                        break
                    }
                    delay(30_000)
                    continue
                }
                val nowCheckedIn = fetched
                if (!nowCheckedIn && !checkedIn) {
                    if (graceExpired()) {
                        stopForNotCheckedIn()
                        break
                    }
                    updateNotification("GPS menunggu absen masuk teknisi")
                }
                if (nowCheckedIn) notCheckedInSinceMs = 0L
                if (nowCheckedIn != checkedIn) {
                    checkedIn = nowCheckedIn
                    if (checkedIn) {
                        checkedInSinceMs = System.currentTimeMillis()
                        updateNotification("GPS teknisi aktif selama bertugas")
                        startLocationUpdates()
                        sendLastKnownLocation()
                        checkGpsMandatory()
                    } else {
                        bumpGenerationAndCancel()
                        updateNotification("GPS berhenti: belum absen masuk / sudah pulang")
                        stopLocationUpdates()
                        // Server menolak /location/stop sesudah checkout karena
                        // gerbang absensi; endpoint checkout sendiri menandai berhenti.
                        delay(2_000)
                        stopSelf()
                        break
                    }
                }
                if (checkedIn) {
                    // Izin/provider yang pulih di tengah tugas: daftarkan
                    // ulang listener tanpa menunggu restart layanan.
                    if (!locationUpdatesActive && hasLocationPermission() && isGpsProviderEnabled()) {
                        startLocationUpdates()
                        sendLastKnownLocation()
                    }
                    checkGpsMandatory()
                    // Heartbeat: diam di rumah pelanggan/ODP tidak boleh
                    // terlihat offline. >45 detik tanpa kirim -> kirim
                    // titik terakhir sebagai heartbeat (waktu sekarang).
                    if (System.currentTimeMillis() - lastSentAtMs > 45_000L) {
                        val last = lastSentLocation
                        // Heartbeat hanya titik valid yang masih wajar
                        // umurnya (<=10 menit); recordedAtMs tetap asli.
                        if (last != null && validPoint(last) &&
                            System.currentTimeMillis() - last.time <= 10 * 60_000L) {
                            lastAttemptAtMs = System.currentTimeMillis()
                            val gen = generation
                            scope.launch { sendLocation(Location(last), gen, heartbeat = true) }
                        } else {
                            sendLastKnownLocation()
                        }
                    }
                    // Baterai dicek berkala juga: teknisi diam di satu titik
                    // (tidak ada titik GPS baru) tetap diperingatkan.
                    val (pct, charging) = readBattery()
                    handleBattery(pct, charging)
                }
                delay(30_000)
            }
        }
    }

    private fun isGpsProviderEnabled(): Boolean {
        val lm = getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return false
        return try {
            lm.isProviderEnabled(LocationManager.GPS_PROVIDER) ||
                lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
        } catch (_: Exception) { false }
    }

    /**
     * GPS WAJIB menyala selama absen masuk. Bila izin lokasi dicabut,
     * GPS HP dimatikan, atau tidak ada titik baru >5 menit, teknisi
     * diperingatkan berbunyi (maks tiap 15 menit) dan ketukan notifikasi
     * membuka pengaturan lokasi. Admin juga diperingatkan server.
     */
    private fun checkGpsMandatory() {
        if (!checkedIn) return
        val now = System.currentTimeMillis()
        val problem = when {
            !hasLocationPermission() ->
                "Izin lokasi belum diberikan. GPS wajib menyala selama bertugas; " +
                    "ketuk notifikasi ini lalu izinkan lokasi untuk GobesNet."
            !isGpsProviderEnabled() ->
                "GPS HP mati. GPS wajib menyala selama bertugas; " +
                    "ketuk notifikasi ini untuk menyalakan lokasi."
            now - maxOf(checkedInSinceMs, lastLocationAtMs) > GPS_STALE_WARNING_MS ->
                "GPS belum terkirim lebih dari 5 menit. Pastikan GPS menyala, " +
                    "aplikasi GobesNet terbuka, dan jaringan aktif."
            else -> null
        }
        if (problem == null) {
            if (gpsWarningActive) {
                gpsWarningActive = false
                updateNotification("GPS teknisi aktif selama bertugas")
            }
            return
        }
        gpsWarningActive = true
        updateNotification("⚠️ GPS wajib menyala selama bertugas")
        if (now - lastGpsWarningAtMs >= GPS_WARNING_REPEAT_MS) {
            lastGpsWarningAtMs = now
            notifyGpsMandatory(problem)
        }
    }

    private fun notifyGpsMandatory(text: String) {
        val loud = !NotificationPolicy.inQuietHours()
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                val attrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                // Audit 23 #4 sapu kelas sama: channel quiet GPS
                // wajib senyap. Id _quiet_v2 karena channel _quiet
                // lama di HP terpasang bisa sudah terkunci Android
                // dengan suara/getar dari pembuatan pertama.
                manager.createNotificationChannel(
                    NotificationChannel(
                        if (loud) GPS_CHANNEL_ID else GPS_CHANNEL_ID + "_quiet_v2",
                        if (loud) "GPS Teknisi Wajib Menyala"
                        else "GPS Teknisi Wajib Menyala (Jam Tenang)",
                        if (loud) NotificationManager.IMPORTANCE_HIGH
                        else NotificationManager.IMPORTANCE_LOW
                    ).apply {
                        description = "Peringatan GPS teknisi mati selama bertugas"
                        if (loud) { setSound(sound, attrs); enableVibration(true) }
                        else { setSound(null, null); enableVibration(false) }
                    }
                )
            }
            val settingsIntent = Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
            settingsIntent.data = NotificationPolicy.notifIntentData(
                NotificationPolicy.NS_GPS_MANDATORY, "location-settings")
            val pending = PendingIntent.getActivity(
                this, GPS_NOTIFICATION_ID, settingsIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notification = NotificationCompat.Builder(this, if (loud) GPS_CHANNEL_ID else GPS_CHANNEL_ID + "_quiet_v2")
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("⚠️ GPS wajib menyala")
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setPriority(if (loud) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_LOW)
                .apply {
                    if (loud) setDefaults(NotificationCompat.DEFAULT_SOUND or NotificationCompat.DEFAULT_VIBRATE)
                    else setSilent(true)
                }
                .build()
            manager.notify(GPS_NOTIFICATION_ID, notification)
        } catch (_: Exception) {}
    }

    /** null = tidak diketahui (error); true/false hanya dari jawaban sah server. */
    private fun fetchCheckedIn(): Boolean? {
        val base = serviceBase
        val token = serviceToken
        if (base.isBlank() || token.isBlank()) return null
        return try {
            val req = Request.Builder()
                .url("$base/api/customer/app/tech/attendance/today")
                .addHeader("Authorization", "Bearer $token")
                .addHeader("Accept", "application/json")
                .build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                // Audit 27 #5: readBounded (chunked tanpa
                // Content-Length ikut terbatas); null = belum
                // terbaca, bukan absen/tidak absen karangan.
                val raw = net.gobes.billing.util.JsonRows.readBounded(
                    resp.body?.byteStream(), 64 * 1024) ?: return null
                val json = JSONObject(raw)
                if (!net.gobes.billing.util.JsonRows.successTrue(json)) return null
                val data = json.optJSONObject("data") ?: return null
                if (!data.has("checkedIn") || data.isNull("checkedIn")) return null
                net.gobes.billing.util.JsonRows.strictBoolean(data, "checkedIn")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Cek absensi GPS gagal: ${e.message}")
            null
        }
    }

    private fun hasLocationPermission(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    private fun startLocationUpdates() {
        if (!hasLocationPermission()) {
            updateNotification("⚠️ Izin lokasi belum diberikan; GPS wajib menyala")
            checkGpsMandatory()
            return
        }
        if (!isGpsProviderEnabled()) {
            updateNotification("⚠️ GPS HP mati; GPS wajib menyala selama bertugas")
            checkGpsMandatory()
            return
        }
        val lm = getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return
        locationManager = lm
        // Lepas dulu agar pendaftaran ulang tidak menumpuk listener.
        try { lm.removeUpdates(this) } catch (_: Exception) {}
        var registered = false
        for (provider in listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)) {
            try {
                if (lm.isProviderEnabled(provider)) {
                    lm.requestLocationUpdates(provider, 10_000L, 0f, this, Looper.getMainLooper())
                    registered = true
                }
            } catch (e: SecurityException) {
                // Izin dicabut di tengah jalan: peringatkan, jangan crash.
                Log.w(TAG, "Izin lokasi dicabut: ${e.message}")
                checkGpsMandatory()
            } catch (e: Exception) {
                Log.w(TAG, "Provider lokasi $provider gagal: ${e.message}")
            }
        }
        locationUpdatesActive = registered
    }

    private fun stopLocationUpdates() {
        locationUpdatesActive = false
        try { locationManager?.removeUpdates(this) } catch (_: Exception) {}
        // locationManager bisa belum terisi bila start gagal; coba langsung.
        try {
            (getSystemService(Context.LOCATION_SERVICE) as? LocationManager)?.removeUpdates(this)
        } catch (_: Exception) {}
    }

    private fun sendLastKnownLocation() {
        if (!hasLocationPermission()) return
        val lm = getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return
        val best = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
            .mapNotNull { provider ->
                try { lm.getLastKnownLocation(provider) } catch (_: Exception) { null }
            }
            .filter { validPoint(it) }
            .minByOrNull { pointScore(it) }
        if (best != null && best.time > 0 &&
            System.currentTimeMillis() - best.time in -5_000L..(2 * 60_000L)) {
            onLocationChanged(best)
        }
    }

    override fun onLocationChanged(location: Location) {
        if (!checkedIn || stopping) return
        // Hanya titik SAH (audit 14): koordinat/akurasi/waktu wajar.
        if (!validPoint(location) ||
            net.gobes.billing.util.GpsGuard.ageMs(location) < -5_000L) return
        lastLocationAtMs = System.currentTimeMillis()
        if (gpsWarningActive) {
            gpsWarningActive = false
            lastGpsWarningAtMs = 0L
            updateNotification("GPS teknisi aktif selama bertugas")
        }
        val now = System.currentTimeMillis()
        // Throttle 10 dtk, tetapi titik jauh lebih baik tetap lewat.
        val prevAttempt = lastAttemptLocation
        if (now - lastAttemptAtMs < 10_000L &&
            (prevAttempt == null || pointScore(location) >= pointScore(prevAttempt) * 0.5)) return
        lastAttemptAtMs = now
        lastAttemptLocation = Location(location)
        val gen = generation
        scope.launch { sendLocation(location, gen) }
    }

    @Deprecated("Deprecated in Android API")
    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
    override fun onProviderEnabled(provider: String) {
        if (checkedIn) {
            startLocationUpdates()
            sendLastKnownLocation()
            checkGpsMandatory()
        }
    }
    override fun onProviderDisabled(provider: String) {
        // GPS dimatikan di tengah bertugas: langsung peringatkan teknisi.
        if (!isGpsProviderEnabled()) locationUpdatesActive = false
        if (checkedIn) {
            lastGpsWarningAtMs = 0L
            checkGpsMandatory()
        }
    }

    /** Android menandai mock location; server juga menilai lompatan mustahil. */
    private fun isMockLocation(location: Location): Boolean = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) location.isMock
        else @Suppress("DEPRECATION") location.isFromMockProvider
    } catch (_: Exception) { false }

    private fun sendLocation(location: Location, gen: Int = generation, heartbeat: Boolean = false) {
        // Serial: satu kiriman pada satu waktu (audit 16 #20).
        synchronized(sendLock) { sendLocationLocked(location, gen, heartbeat) }
    }

    private fun sendLocationLocked(location: Location, gen: Int, heartbeat: Boolean) {
        if (stopping || gen != generation || !checkedIn) return
        // Titik lebih lama dari yang terbukti terkirim dibuang;
        // heartbeat titik sama (==) tetap boleh.
        if (location.time < lastSentRecordedAtMs) return
        if (!validPoint(location)) return
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() != SessionManager.PORTAL_TECH) return
        if (serviceScope.isNotBlank() && session.accountScopeKey() != serviceScope) return
        val base = serviceBase
        val token = serviceToken
        if (base.isBlank() || token.isBlank()) return
        val (battery, batteryCharging) = readBattery()
        // Peringatan lokal di HP teknisi sendiri (tetap bunyi walau jaringan
        // putus): <=20% sekali, <=10% kritis sekali, reset saat cas/>=30%.
        handleBattery(battery, batteryCharging)
        val body = JSONObject()
            .put("lat", location.latitude)
            .put("lng", location.longitude)
            .put("accuracyM", if (location.hasAccuracy()) location.accuracy.toDouble() else JSONObject.NULL)
            .put("speedMps", if (location.hasSpeed()) location.speed.toDouble() else JSONObject.NULL)
            .put("headingDeg", if (location.hasBearing()) location.bearing.toDouble() else JSONObject.NULL)
            .put("provider", location.provider ?: "")
            .put("isMock", isMockLocation(location))
            .put("elapsedRealtimeMs", location.elapsedRealtimeNanos / 1_000_000L)
            .put("satellites", location.extras?.getInt("satellites", -1)?.takeIf { it >= 0 } ?: JSONObject.NULL)
            .put("altitudeM", if (location.hasAltitude()) location.altitude else JSONObject.NULL)
            .put("batteryPercent", battery ?: JSONObject.NULL)
            .put("batteryCharging", batteryCharging ?: JSONObject.NULL)
            .put("recordedAtMs", location.time)
            // Umur titik eksplisit: heartbeat tidak menyamar segar.
            .put("pointAgeMs", maxOf(0L, System.currentTimeMillis() - location.time))
            .put("heartbeat", heartbeat)
        try {
            val req = Request.Builder()
                .url("$base/api/customer/app/tech/location")
                .addHeader("Authorization", "Bearer $token")
                .addHeader("Accept", "application/json")
                .post(body.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            if (stopping || gen != generation) return
            // Audit 18 #6: Call terdaftar agar stop bisa
            // membatalkannya; nomor serial membedakan kiriman ini
            // dari kiriman berikutnya saat membersihkan penanda.
            val call = client.newCall(req)
            val serial = ++sendSerial
            inFlightCall = call
            inFlightSerial = serial
            try {
            call.execute().use { resp ->
                if (stopping || gen != generation) return@use
                if (resp.code == 403) {
                    // 403 sesaat (gerbang absensi berubah) jangan langsung
                    // membunuh GPS permanen: berhenti hanya 2x berturut.
                    consecutive403++
                    Log.w(TAG, "Kirim GPS 403 ke-$consecutive403")
                    if (consecutive403 >= 2) {
                        bumpGenerationAndCancel()
                        checkedIn = false
                        stopLocationUpdates()
                        stopSelf()
                    }
                } else if (!resp.isSuccessful) {
                    Log.w(TAG, "Kirim GPS HTTP ${resp.code}")
                    scheduleRetry(location, gen)
                } else {
                    // Audit 27 #5: body terbatas chunked; melewati
                    // batas = belum terbukti, retry seperti gagal.
                    val raw = net.gobes.billing.util.JsonRows.readBounded(
                        resp.body?.byteStream(), 64 * 1024)
                    if (raw == null) {
                        scheduleRetry(location, gen)
                        return@use
                    }
                    val json = JSONObject(raw)
                    if (!net.gobes.billing.util.JsonRows.successTrue(json)) {
                        scheduleRetry(location, gen)
                        return@use
                    }
                    consecutive403 = 0
                    pendingRetry = null
                    pendingRetryAttempts = 0
                    // lastSent hanya sesudah sukses terbukti (#30).
                    lastSentAtMs = System.currentTimeMillis()
                    lastSentRecordedAtMs = location.time
                    lastSentLocation = Location(location)
                    val data = json.optJSONObject("data")
                    handleGpsIntegrity(data)
                    handleGeofence(data?.optJSONObject("geofence"))
                }
            }
            } finally {
                if (inFlightSerial == serial) {
                    inFlightCall = null
                    inFlightSerial = 0L
                }
            }
        } catch (e: Exception) {
            // Dibatalkan stop: bukan kegagalan, jangan retry.
            if (stopping || gen != generation) return
            Log.w(TAG, "Kirim GPS gagal: ${e.message}")
            scheduleRetry(location, gen)
        }
    }

    /**
     * Retry berbatas (audit 15): maks 3x, umur titik maks 5 menit,
     * titik lebih baru/lebih baik menggantikan retry lama.
     */
    private fun scheduleRetry(location: Location, gen: Int) {
        if (System.currentTimeMillis() - location.time > 5 * 60_000L) return
        val existing = pendingRetry
        if (existing != null && pointScore(existing) <= pointScore(location)) return
        pendingRetry = Location(location)
        if (existing != null) return // loop retry lama mengambil titik baru
        pendingRetryAttempts = 0
        scope.launch {
            while (true) {
                delay(15_000)
                val pending = pendingRetry ?: break
                if (!checkedIn || stopping || gen != generation) {
                    pendingRetry = null
                    break
                }
                if (System.currentTimeMillis() - pending.time > 5 * 60_000L ||
                    pendingRetryAttempts >= 3) {
                    pendingRetry = null
                    pendingRetryAttempts = 0
                    break
                }
                pendingRetryAttempts++
                val before = pendingRetry
                sendLocation(pending, gen, heartbeat = false)
                if (pendingRetry == null) break
                if (pendingRetry === before && pendingRetryAttempts >= 3) {
                    pendingRetry = null
                    pendingRetryAttempts = 0
                    break
                }
            }
        }
    }

    private fun readBattery(): Pair<Int?, Boolean?> {
        val batteryManager = try {
            getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        } catch (_: Exception) { null }
        val percent = try {
            batteryManager?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
                ?.takeIf { it in 0..100 }
        } catch (_: Exception) { null }
        val charging = try {
            batteryManager?.isCharging
        } catch (_: Exception) { null }
        return percent to charging
    }

    /**
     * Titik dikarantina server karena GPS palsu/mencurigakan: teknisi
     * diperingatkan berbunyi (maks tiap 15 menit) agar memakai GPS asli.
     * Titik tetap dikirim sebagai bukti, tetapi tidak jadi posisi live.
     */
    private fun handleGpsIntegrity(data: JSONObject?) {
        if (data == null) return
        if (net.gobes.billing.util.JsonRows.strictBoolean(data, "quarantined") != true) {
            if (lastFakeGpsWarningAtMs > 0L) {
                lastFakeGpsWarningAtMs = 0L
                updateNotification("GPS teknisi aktif selama bertugas")
            }
            return
        }
        val integrity = data.optJSONObject("integrity")
        val reasons = integrity?.optJSONArray("reasons")
        val reasonText = if (reasons != null && reasons.length() > 0) {
            reasons.optString(0).trim().takeUnless {
                it.isBlank() || it.equals("null", true) ||
                    it.equals("undefined", true)
            } ?: "titik GPS tidak wajar"
        } else {
            "titik GPS tidak wajar"
        }
        updateNotification("🚨 GPS palsu terdeteksi; pakai GPS asli")
        val now = System.currentTimeMillis()
        if (now - lastFakeGpsWarningAtMs < GPS_WARNING_REPEAT_MS) return
        lastFakeGpsWarningAtMs = now
        notifyGpsMandatory(
            "GPS palsu/mencurigakan terdeteksi: $reasonText. " +
                "Titik ini dikarantina dan admin diperingatkan. " +
                "Matikan aplikasi GPS palsu/mock location, nyalakan GPS asli, " +
                "lalu tunggu titik berikutnya terkirim."
        )
    }

    private fun handleBattery(percent: Int?, charging: Boolean?) {
        if (percent == null) return
        if (charging == true || percent >= 30) {
            if (lastBatteryLevel > 0) {
                try {
                    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    manager.cancel(BATTERY_NOTIFICATION_ID)
                } catch (_: Exception) {}
            }
            lastBatteryLevel = 0
            return
        }
        val level = when {
            percent <= 10 -> 2
            percent <= 20 -> 1
            else -> 0
        }
        // 21-29% tanpa cas: histeresis, jangan reset agar tidak kedip bunyi.
        if (level == 0 || level <= lastBatteryLevel) return
        lastBatteryLevel = level
        if (level == 2) {
            notifyBattery(
                "🚨 Baterai HP kritis: $percent%",
                "Segera cas HP / pakai powerbank. GPS, foto bukti, dan laporan " +
                    "bisa terputus bila HP mati.",
                critical = true
            )
        } else {
            notifyBattery(
                "🪫 Baterai HP rendah: $percent%",
                "Cas HP sebelum kritis agar GPS dan laporan tetap berjalan.",
                critical = false
            )
        }
    }

    private fun notifyBattery(title: String, text: String, critical: Boolean) {
        // Jam tenang: hanya baterai sangat kritis yang berbunyi.
        val loud = critical || !NotificationPolicy.inQuietHours()
        // Audit 22 #3: channel baterai rendah quiet TERPISAH dari
        // loud (sama GPS/geofence). Android mengunci importance/
        // suara channel sesudah pertama dibuat: satu channel yang
        // pertama lahir di jam tenang akan senyap selamanya di jam
        // kerja, dan sebaliknya berbunyi di jam tenang.
        val channelId = when {
            critical -> BATTERY_CRITICAL_CHANNEL_ID
            loud -> BATTERY_CHANNEL_ID
            else -> BATTERY_CHANNEL_ID + "_quiet"
        }
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                val attrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                manager.createNotificationChannel(
                    NotificationChannel(
                        channelId,
                        when {
                            critical -> "Baterai HP Teknisi Kritis"
                            loud -> "Baterai HP Teknisi"
                            else -> "Baterai HP Teknisi (Jam Tenang)"
                        },
                        if (loud) NotificationManager.IMPORTANCE_HIGH
                        else NotificationManager.IMPORTANCE_LOW
                    ).apply {
                        description = "Peringatan baterai HP teknisi rendah/kritis"
                        if (loud) { setSound(sound, attrs); enableVibration(true) }
                        else { setSound(null, null); enableVibration(false) }
                    }
                )
            }
            val intent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            intent.data = NotificationPolicy.notifIntentData(
                NotificationPolicy.NS_BATTERY, "battery")
            val pending = PendingIntent.getActivity(
                this, BATTERY_NOTIFICATION_ID, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notification = NotificationCompat.Builder(this, channelId)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setPriority(
                    if (loud) NotificationCompat.PRIORITY_HIGH
                    else NotificationCompat.PRIORITY_LOW
                )
                .apply {
                    if (loud) setDefaults(NotificationCompat.DEFAULT_SOUND or NotificationCompat.DEFAULT_VIBRATE)
                    else setSilent(true)
                }
                .build()
            manager.notify(BATTERY_NOTIFICATION_ID, notification)
        } catch (_: Exception) {}
    }

    /**
     * Peringatan keluar area tugas dari server (radius 500 m, konfirmasi
     * 3 menit). Bunyi sekali per kejadian keluar dan sekali saat kembali;
     * teks notifikasi foreground selalu menunjukkan status terkini.
     */
    private fun handleGeofence(geofence: JSONObject?) {
        if (geofence == null) return
        val phase = net.gobes.billing.util.JsonRows.clean(geofence, "phase")
        if (phase !in setOf("inside", "outside", "outside_pending")) return
        if (phase == lastGeofencePhase && phase != "outside") {
            if (phase.isNotBlank()) lastGeofencePhase = phase
            return
        }
        val previousPhase = lastGeofencePhase
        lastGeofencePhase = phase
        val distanceM = net.gobes.billing.util.JsonRows.strictCountInt(geofence, "distance_m") ?: -1
        val distanceText = when {
            distanceM < 0 -> "jarak belum diketahui"
            distanceM < 1000 -> "$distanceM m"
            else -> String.format(java.util.Locale("id", "ID"), "%.1f km", distanceM / 1000.0)
        }
        val customer = net.gobes.billing.util.JsonRows.clean(geofence, "customer_name").take(80)
        when (phase) {
            "outside" -> {
                updateNotification("⚠️ Keluar area tugas: $distanceText dari titik tugas")
                val episode = (net.gobes.billing.util.JsonRows.strictIdLong(geofence, "ticket_id") ?: 0L).toString() + ":" +
                    (net.gobes.billing.util.JsonRows.strictLong(geofence, "outside_since_ms") ?: 0L).toString()
                if (episode != lastGeofenceEpisode) {
                    lastGeofenceEpisode = episode
                    notifyGeofence(
                        "⚠️ Keluar area tugas",
                        "Anda terdeteksi $distanceText dari titik tugas" +
                            (if (customer.isNotBlank()) " pelanggan $customer" else "") +
                            " dan tiket belum selesai. Bila memang ke ODP/beli bahan, abaikan; " +
                            "bila tidak, segera kembali atau hubungi admin."
                    )
                }
            }
            "outside_pending" -> updateNotification(
                "Menjauh dari area tugas: $distanceText (menunggu konfirmasi)"
            )
            "inside" -> {
                updateNotification("GPS teknisi aktif selama bertugas")
                if (previousPhase == "outside") {
                    notifyGeofence(
                        "🟢 Kembali ke area tugas",
                        "Anda sudah kembali dalam radius tugas" +
                            (if (customer.isNotBlank()) " pelanggan $customer" else "") + "."
                    )
                }
            }
            else -> updateNotification("GPS teknisi aktif selama bertugas")
        }
    }

    private fun notifyGeofence(title: String, text: String) {
        val loud = !NotificationPolicy.inQuietHours()
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                val attrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                manager.createNotificationChannel(
                    NotificationChannel(
                        if (loud) GEOFENCE_CHANNEL_ID else GEOFENCE_CHANNEL_ID + "_quiet",
                        "Peringatan Area Tugas",
                        if (loud) NotificationManager.IMPORTANCE_HIGH
                        else NotificationManager.IMPORTANCE_LOW
                    ).apply {
                        description = "Teknisi keluar atau kembali ke area tugas"
                        if (loud) { setSound(sound, attrs); enableVibration(true) }
                        else { setSound(null, null); enableVibration(false) }
                    }
                )
            }
            val intent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            intent.data = NotificationPolicy.notifIntentData(
                NotificationPolicy.NS_GEOFENCE, "geofence")
            val pending = PendingIntent.getActivity(
                this, GEOFENCE_NOTIFICATION_ID, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notification = NotificationCompat.Builder(this, if (loud) GEOFENCE_CHANNEL_ID else GEOFENCE_CHANNEL_ID + "_quiet")
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setPriority(if (loud) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_LOW)
                .apply {
                    if (loud) setDefaults(NotificationCompat.DEFAULT_SOUND or NotificationCompat.DEFAULT_VIBRATE)
                    else setSilent(true)
                }
                .build()
            manager.notify(GEOFENCE_NOTIFICATION_ID, notification)
        } catch (_: Exception) {}
    }

    private fun stopTracking(sendStop: Boolean) {
        bumpGenerationAndCancel()
        checkedIn = false
        stopLocationUpdates()
        if (!sendStop) return
        val base = serviceBase
        val token = serviceToken
        if (base.isBlank() || token.isBlank()) return
        scope.launch {
            try {
                val req = Request.Builder()
                    .url("$base/api/customer/app/tech/location/stop")
                    .addHeader("Authorization", "Bearer $token")
                    .post("{}".toRequestBody("application/json; charset=utf-8".toMediaType()))
                    .build()
                synchronized(sendLock) {
                    client.newCall(req).execute().use { }
                }
            } catch (_: Exception) {}
        }
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "GPS Teknisi Bertugas", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Menunjukkan GPS teknisi aktif selama absen masuk"
                setSound(null, null)
                enableVibration(false)
            }
        )
    }

    private fun buildNotification(text: String): Notification {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        intent.data = NotificationPolicy.notifIntentData(
            NotificationPolicy.NS_GPS_FGS, "foreground")
        val pending = PendingIntent.getActivity(
            this, NOTIFICATION_ID, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("GobesNet Teknisi")
            .setContentText(text)
            .setContentIntent(pending)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()
    }

    private fun updateNotification(text: String) {
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(NOTIFICATION_ID, buildNotification(text))
        } catch (_: Exception) {}
    }

    companion object {
        private const val TAG = "TechLocationService"
        private const val CHANNEL_ID = "tech_live_location"
        private val NOTIFICATION_ID = NotificationPolicy.notificationId(
            NotificationPolicy.NS_GPS_FGS, 1)
        private const val GEOFENCE_CHANNEL_ID = "tech_task_geofence"
        private val GEOFENCE_NOTIFICATION_ID = NotificationPolicy.notificationId(
            NotificationPolicy.NS_GEOFENCE, 1)
        private const val GPS_CHANNEL_ID = "tech_gps_mandatory"
        private val GPS_NOTIFICATION_ID = NotificationPolicy.notificationId(
            NotificationPolicy.NS_GPS_MANDATORY, 1)
        private const val GPS_STALE_WARNING_MS = 5 * 60_000L
        private const val NOT_CHECKED_IN_GRACE_MS = 10 * 60_000L
        private const val GPS_WARNING_REPEAT_MS = 15 * 60_000L
        // v2: channel lama bisa sudah terkunci senyap/berbunyi
        // dari jam pertama dibuat di HP terpasang (audit 22 #3).
        private const val BATTERY_CHANNEL_ID = "tech_battery_low_v2"
        private const val BATTERY_CRITICAL_CHANNEL_ID = "tech_battery_critical"
        private val BATTERY_NOTIFICATION_ID = NotificationPolicy.notificationId(
            NotificationPolicy.NS_BATTERY, 1)
        const val ACTION_STOP = "net.gobes.billing.action.STOP_TECH_LOCATION"
        @Volatile private var ownerScope: String = ""
        // Kunci serial kirim titik + stop (audit 18 #6), dipakai
        // instance layanan dan jalur stop statis bersama-sama.
        private val companionSendLock = Any()
        @Volatile private var inFlightCall: okhttp3.Call? = null
        @Volatile private var inFlightSerial: Long = 0L
        @Volatile private var sendSerial: Long = 0L

        fun start(context: Context): Boolean {
            val session = CustomerApplication.sessionManager
            if (!session.isLoggedIn() || session.getPortalType() != SessionManager.PORTAL_TECH) return false
            val intent = Intent(context, TechLocationService::class.java)
                .putExtra("scope", session.accountScopeKey())
            return try {
                ContextCompat.startForegroundService(context, intent)
                true
            } catch (e: Exception) {
                Log.w(TAG, "Mulai GPS teknisi gagal: ${e.message}")
                false
            }
        }

        fun stop(context: Context) {
            // Tangkap server/token SEKARANG: logout membersihkan token
            // sesudah ini, jadi permintaan berhenti harus memakai salinan ini.
            val session = CustomerApplication.sessionManager
            // Token akun baru tidak dipakai stop milik akun lama.
            val ownerMatches = ownerScope.isBlank() ||
                ownerScope == session.accountScopeKey()
            val base = if (ownerMatches) session.getServerBaseUrl().trimEnd('/') else ""
            val token = if (ownerMatches) session.getAuthToken() else ""
            val appContext = context.applicationContext
            // Hentikan layanan dulu (generation naik, titik terbang
            // dibatalkan), baru beri tahu server; urutan terbalik bisa
            // membuat titik terakhir mendarat sesudah stop.
            // Batalkan titik terbang DULU, lalu stop terserial
            // sesudah slot kirim lepas: titik tidak mendarat
            // sesudah stop diterima server (audit 18 #6).
            try { inFlightCall?.cancel() } catch (_: Exception) {}
            try { appContext.stopService(Intent(appContext, TechLocationService::class.java)) }
            catch (_: Exception) {}
            Thread {
                if (base.isNotBlank() && token.isNotBlank()) {
                    try {
                        val client = OkHttpClient.Builder()
                            .connectTimeout(5, TimeUnit.SECONDS)
                            .readTimeout(5, TimeUnit.SECONDS)
                            .build()
                        val req = Request.Builder()
                            .url("$base/api/customer/app/tech/location/stop")
                            .addHeader("Authorization", "Bearer $token")
                            .post("{}".toRequestBody("application/json; charset=utf-8".toMediaType()))
                            .build()
                        synchronized(companionSendLock) {
                            client.newCall(req).execute().use { }
                        }
                    } catch (_: Exception) {}
                }
            }.start()
        }
    }
}

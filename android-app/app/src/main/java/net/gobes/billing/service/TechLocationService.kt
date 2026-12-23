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
    @Volatile private var lastSentLocation: Location? = null
    @Volatile private var lastGeofencePhase: String = ""
    @Volatile private var lastGeofenceEpisode: String = ""
    // GPS wajib menyala selama bertugas: kapan terakhir titik didapat dan
    // kapan terakhir teknisi diperingatkan GPS mati (anti spam 15 menit).
    @Volatile private var checkedInSinceMs = 0L
    @Volatile private var lastLocationAtMs = 0L
    @Volatile private var lastGpsWarningAtMs = 0L
    @Volatile private var gpsWarningActive = false
    @Volatile private var lastBatteryLevel: Int = 0
    // Generasi berhenti: kiriman titik yang sedang terbang tidak boleh
    // mendarat sesudah perintah stop/checkout (race stop).
    @Volatile private var generation = 0
    @Volatile private var stopping = false
    @Volatile private var locationUpdatesActive = false
    @Volatile private var consecutive403 = 0
    @Volatile private var pendingRetry: Location? = null
    @Volatile private var lastFakeGpsWarningAtMs = 0L

    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
        val notification = buildNotification("Memeriksa absensi teknisi…")
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Foreground GPS gagal dimulai: ${e.message}")
            stopSelf()
            return
        }
        startAttendanceLoop()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            // Jangan stopSelf sebelum permintaan stop selesai: onDestroy
            // membatalkan scope dan permintaan bisa hilang di tengah.
            stopping = true
            generation++
            checkedIn = false
            stopLocationUpdates()
            attendanceJob?.cancel()
            val base = CustomerApplication.sessionManager.getServerBaseUrl().trimEnd('/')
            val token = CustomerApplication.sessionManager.getAuthToken()
            Thread {
                try {
                    if (base.isNotBlank() && token.isNotBlank()) {
                        val req = Request.Builder()
                            .url("$base/api/customer/app/tech/location/stop")
                            .addHeader("Authorization", "Bearer $token")
                            .post("{}".toRequestBody("application/json; charset=utf-8".toMediaType()))
                            .build()
                        client.newCall(req).execute().use { }
                    }
                } catch (_: Exception) {
                } finally {
                    stopSelf(startId)
                }
            }.start()
            return START_NOT_STICKY
        }
        stopping = false
        if (attendanceJob?.isActive != true) startAttendanceLoop()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        stopping = true
        generation++
        stopLocationUpdates()
        scope.cancel()
        super.onDestroy()
    }

    private fun startAttendanceLoop() {
        if (attendanceJob?.isActive == true) return
        attendanceJob = scope.launch {
            while (isActive) {
                val session = CustomerApplication.sessionManager
                if (!session.isLoggedIn() || session.getPortalType() != SessionManager.PORTAL_TECH) {
                    stopSelf()
                    break
                }
                val fetched = fetchCheckedIn()
                if (fetched == null) {
                    // Error jaringan/server BUKAN bukti checkout: status
                    // terakhir dipertahankan, layanan tidak dimatikan.
                    if (checkedIn) checkGpsMandatory()
                    delay(30_000)
                    continue
                }
                val nowCheckedIn = fetched
                if (!nowCheckedIn && !checkedIn) {
                    updateNotification("GPS menunggu absen masuk teknisi")
                }
                if (nowCheckedIn != checkedIn) {
                    checkedIn = nowCheckedIn
                    if (checkedIn) {
                        checkedInSinceMs = System.currentTimeMillis()
                        updateNotification("GPS teknisi aktif selama bertugas")
                        startLocationUpdates()
                        sendLastKnownLocation()
                        checkGpsMandatory()
                    } else {
                        generation++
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
                        if (last != null) {
                            lastSentAtMs = System.currentTimeMillis()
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
                        GPS_CHANNEL_ID, "GPS Teknisi Wajib Menyala",
                        NotificationManager.IMPORTANCE_HIGH
                    ).apply {
                        description = "Peringatan GPS teknisi mati selama bertugas"
                        setSound(sound, attrs)
                        enableVibration(true)
                    }
                )
            }
            val settingsIntent = Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
            val pending = PendingIntent.getActivity(
                this, 7303, settingsIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notification = NotificationCompat.Builder(this, GPS_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("⚠️ GPS wajib menyala")
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_SOUND or NotificationCompat.DEFAULT_VIBRATE)
                .build()
            manager.notify(GPS_NOTIFICATION_ID, notification)
        } catch (_: Exception) {}
    }

    /** null = tidak diketahui (error); true/false hanya dari jawaban sah server. */
    private fun fetchCheckedIn(): Boolean? {
        val session = CustomerApplication.sessionManager
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isBlank() || token.isBlank()) return null
        return try {
            val req = Request.Builder()
                .url("$base/api/customer/app/tech/attendance/today")
                .addHeader("Authorization", "Bearer $token")
                .addHeader("Accept", "application/json")
                .build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val json = JSONObject(resp.body?.string() ?: "{}")
                if (!json.optBoolean("success", false)) return null
                val data = json.optJSONObject("data") ?: return null
                if (!data.has("checkedIn") || data.isNull("checkedIn")) return null
                data.optBoolean("checkedIn", false)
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
            .maxByOrNull { it.time }
        if (best != null && System.currentTimeMillis() - best.time <= 2 * 60_000L) {
            onLocationChanged(best)
        }
    }

    override fun onLocationChanged(location: Location) {
        if (!checkedIn || stopping) return
        lastLocationAtMs = System.currentTimeMillis()
        if (gpsWarningActive) {
            gpsWarningActive = false
            lastGpsWarningAtMs = 0L
            updateNotification("GPS teknisi aktif selama bertugas")
        }
        val now = System.currentTimeMillis()
        val previous = lastSentLocation
        if (now - lastSentAtMs < 10_000L) return
        lastSentAtMs = now
        lastSentLocation = Location(location)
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
        if (stopping || gen != generation || !checkedIn) return
        val session = CustomerApplication.sessionManager
        if (session.getPortalType() != SessionManager.PORTAL_TECH) return
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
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
            .put("recordedAtMs", if (heartbeat) System.currentTimeMillis() else if (location.time > 0) location.time else System.currentTimeMillis())
            .put("heartbeat", heartbeat)
        try {
            val req = Request.Builder()
                .url("$base/api/customer/app/tech/location")
                .addHeader("Authorization", "Bearer $token")
                .addHeader("Accept", "application/json")
                .post(body.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            if (stopping || gen != generation) return
            client.newCall(req).execute().use { resp ->
                if (stopping || gen != generation) return@use
                if (resp.code == 403) {
                    // 403 sesaat (gerbang absensi berubah) jangan langsung
                    // membunuh GPS permanen: berhenti hanya 2x berturut.
                    consecutive403++
                    Log.w(TAG, "Kirim GPS 403 ke-$consecutive403")
                    if (consecutive403 >= 2) {
                        generation++
                        checkedIn = false
                        stopLocationUpdates()
                        stopSelf()
                    }
                } else if (!resp.isSuccessful) {
                    Log.w(TAG, "Kirim GPS HTTP ${resp.code}")
                    scheduleRetry(location, gen)
                } else {
                    consecutive403 = 0
                    pendingRetry = null
                    val json = JSONObject(resp.body?.string() ?: "{}")
                    val data = json.optJSONObject("data")
                    handleGpsIntegrity(data)
                    handleGeofence(data?.optJSONObject("geofence"))
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Kirim GPS gagal: ${e.message}")
            scheduleRetry(location, gen)
        }
    }

    /** Titik gagal kirim diantre 1 dan dicoba lagi 15 detik kemudian. */
    private fun scheduleRetry(location: Location, gen: Int) {
        if (pendingRetry != null) return
        pendingRetry = Location(location)
        scope.launch {
            delay(15_000)
            val pending = pendingRetry
            pendingRetry = null
            if (pending != null && checkedIn && !stopping && gen == generation) {
                sendLocation(pending, gen, heartbeat = true)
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
        if (!data.optBoolean("quarantined", false)) {
            if (lastFakeGpsWarningAtMs > 0L) {
                lastFakeGpsWarningAtMs = 0L
                updateNotification("GPS teknisi aktif selama bertugas")
            }
            return
        }
        val integrity = data.optJSONObject("integrity")
        val reasons = integrity?.optJSONArray("reasons")
        val reasonText = if (reasons != null && reasons.length() > 0)
            reasons.optString(0) else "titik GPS tidak wajar"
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
                        if (critical) BATTERY_CRITICAL_CHANNEL_ID else BATTERY_CHANNEL_ID,
                        if (critical) "Baterai HP Teknisi Kritis" else "Baterai HP Teknisi",
                        if (critical) NotificationManager.IMPORTANCE_HIGH
                        else NotificationManager.IMPORTANCE_DEFAULT
                    ).apply {
                        description = "Peringatan baterai HP teknisi rendah/kritis"
                        setSound(sound, attrs)
                        enableVibration(true)
                    }
                )
            }
            val intent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val pending = PendingIntent.getActivity(
                this, 7304, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notification = NotificationCompat.Builder(
                this, if (critical) BATTERY_CRITICAL_CHANNEL_ID else BATTERY_CHANNEL_ID
            )
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setPriority(
                    if (critical) NotificationCompat.PRIORITY_HIGH
                    else NotificationCompat.PRIORITY_DEFAULT
                )
                .setDefaults(NotificationCompat.DEFAULT_SOUND or NotificationCompat.DEFAULT_VIBRATE)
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
        val phase = geofence.optString("phase", "")
        if (phase.isBlank() || phase == lastGeofencePhase && phase != "outside") {
            if (phase.isNotBlank()) lastGeofencePhase = phase
            return
        }
        val previousPhase = lastGeofencePhase
        lastGeofencePhase = phase
        val distanceM = geofence.optInt("distance_m", -1)
        val distanceText = when {
            distanceM < 0 -> "jarak belum diketahui"
            distanceM < 1000 -> "$distanceM m"
            else -> String.format(java.util.Locale.US, "%.1f km", distanceM / 1000.0)
        }
        val customer = geofence.optString("customer_name", "")
        when (phase) {
            "outside" -> {
                updateNotification("⚠️ Keluar area tugas: $distanceText dari titik tugas")
                val episode = geofence.optInt("ticket_id", 0).toString() + ":" +
                    geofence.optLong("outside_since_ms", 0L).toString()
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
                        GEOFENCE_CHANNEL_ID, "Peringatan Area Tugas",
                        NotificationManager.IMPORTANCE_HIGH
                    ).apply {
                        description = "Teknisi keluar atau kembali ke area tugas"
                        setSound(sound, attrs)
                        enableVibration(true)
                    }
                )
            }
            val intent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val pending = PendingIntent.getActivity(
                this, 7302, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notification = NotificationCompat.Builder(this, GEOFENCE_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_SOUND or NotificationCompat.DEFAULT_VIBRATE)
                .build()
            manager.notify(GEOFENCE_NOTIFICATION_ID, notification)
        } catch (_: Exception) {}
    }

    private fun stopTracking(sendStop: Boolean) {
        checkedIn = false
        stopLocationUpdates()
        if (!sendStop) return
        val session = CustomerApplication.sessionManager
        val base = session.getServerBaseUrl().trimEnd('/')
        val token = session.getAuthToken()
        if (base.isBlank() || token.isBlank()) return
        scope.launch {
            try {
                val req = Request.Builder()
                    .url("$base/api/customer/app/tech/location/stop")
                    .addHeader("Authorization", "Bearer $token")
                    .post("{}".toRequestBody("application/json; charset=utf-8".toMediaType()))
                    .build()
                client.newCall(req).execute().use { }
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
        val pending = PendingIntent.getActivity(
            this, 7301, intent,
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
        private const val NOTIFICATION_ID = 7301
        private const val GEOFENCE_CHANNEL_ID = "tech_task_geofence"
        private const val GEOFENCE_NOTIFICATION_ID = 7302
        private const val GPS_CHANNEL_ID = "tech_gps_mandatory"
        private const val GPS_NOTIFICATION_ID = 7303
        private const val GPS_STALE_WARNING_MS = 5 * 60_000L
        private const val GPS_WARNING_REPEAT_MS = 15 * 60_000L
        private const val BATTERY_CHANNEL_ID = "tech_battery_low"
        private const val BATTERY_CRITICAL_CHANNEL_ID = "tech_battery_critical"
        private const val BATTERY_NOTIFICATION_ID = 7304
        const val ACTION_STOP = "net.gobes.billing.action.STOP_TECH_LOCATION"

        fun start(context: Context) {
            val session = CustomerApplication.sessionManager
            if (!session.isLoggedIn() || session.getPortalType() != SessionManager.PORTAL_TECH) return
            val intent = Intent(context, TechLocationService::class.java)
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (e: Exception) {
                Log.w(TAG, "Mulai GPS teknisi gagal: ${e.message}")
            }
        }

        fun stop(context: Context) {
            // Tangkap server/token SEKARANG: logout membersihkan token
            // sesudah ini, jadi permintaan berhenti harus memakai salinan ini.
            val session = CustomerApplication.sessionManager
            val base = session.getServerBaseUrl().trimEnd('/')
            val token = session.getAuthToken()
            val appContext = context.applicationContext
            // Hentikan layanan dulu (generation naik, titik terbang
            // dibatalkan), baru beri tahu server; urutan terbalik bisa
            // membuat titik terakhir mendarat sesudah stop.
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
                        client.newCall(req).execute().use { }
                    } catch (_: Exception) {}
                }
            }.start()
        }
    }
}

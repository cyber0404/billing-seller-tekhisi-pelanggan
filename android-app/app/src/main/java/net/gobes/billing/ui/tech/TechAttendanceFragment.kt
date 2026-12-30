package net.gobes.billing.ui.tech

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Looper
import android.os.SystemClock
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.cardview.widget.CardView
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class TechAttendanceFragment : Fragment() {
    companion object {
        // Audit 17 #4: submit absen berjalan di scope APLIKASI,
        // bukan viewLifecycleOwner: meninggalkan layar tidak
        // membatalkan kiriman/antrean di tengah jalan. Guard
        // statis mencegah submit ganda antar instance fragment.
        private val submitAppScope =
            CoroutineScope(SupervisorJob() + Dispatchers.Main)
        private val submitInFlight =
            java.util.concurrent.atomic.AtomicBoolean(false)
    }
    private fun httpClient() = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS)
        // v187: kirim absen preset LAN/ZeroTier yang gagal jaringan
        // dicoba sekali lewat www (server yang sama, pola status
        // absen AttendanceFetch). Payload ber-clientRequestId +
        // hash foto yang sama, jadi pengulangan idempotent.
        .addInterceptor(
            net.gobes.billing.data.pref.WwwFallback.interceptor { req ->
                req.url.encodedPath.contains("/tech/attendance/")
            })
        .build()
    private fun getBaseUrl(): String { val b = CustomerApplication.sessionManager.getServerBaseUrl(); return if (b.endsWith("/")) b.dropLast(1) else b }
    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var contentContainer: LinearLayout

    private var capturedSelfieBitmap: Bitmap? = null
    private var capturedSelfieAtMs: Long = 0L
    private var capturedSelfieAccountId: Int = 0
    private var cardSelfiePreview: CardView? = null
    private var ivSelfiePreview: ImageView? = null
    private var tvPlaceholder: TextView? = null
    private var btnCapturePhoto: Button? = null
    private var btnSubmitAttendance: Button? = null
    private var dynamicCompanyName: String = "GOBESNET"
    private var gpsStatusText: TextView? = null
    private var freshFixListener: LocationListener? = null
    private var submitting = false
    // Generasi selfie: hasil watermark foto lama tidak menimpa
    // foto baru / foto yang sedang dikirim.
    private var selfieSeq = 0
    private var attendanceNoteDraft = ""
    private var lastKnownStatus = "unknown"
    private var statusFromCache = false
    private var statusOfflineUnknown = false
    private var dailyReportSubmitted: Boolean? = null
    // v188: sesi kemarin belum pulang + syarat laporan dari
    // server dibaca apa adanya (dulu diabaikan = jebakan).
    private var zombieSession = false
    private var checkoutRequiresDailyReport = true
    private var reportSectionView: View? = null
    private var sendingReport = false
    // Tanggal sesi aktif dari server (bisa kemarin bila lewat
    // tengah malam); dibawa payload checkout agar rantai antrean
    // offline menyatu dengan checkin/laporan tanggal sesi.
    private var lastKnownSessionDate: String = ""
    private var selfieExpiryNotifiedAt = 0L
    private var fetchSeq = 0
    private var scrollViewRef: ScrollView? = null
    private val gpsHandler = android.os.Handler(Looper.getMainLooper())
    private val gpsTicker = object : Runnable {
        override fun run() {
            if (view == null) return
            // Label GPS dievaluasi ulang berkala agar tidak tetap
            // "sah terkunci" sesudah titiknya basi (>2 menit).
            refreshSubmitEnabled()
            gpsHandler.postDelayed(this, 15_000L)
        }
    }

    private var pendingCameraFile: java.io.File? = null
    private var pendingCaptureAtMs: Long = 0L
    private var pendingCaptureScope: String = ""
    private var pendingCaptureOwner: Int = 0
    private var pendingCaptureLat: String = "tidak tersedia"
    private var pendingCaptureLng: String = "tidak tersedia"
    private var lastRestoreKey: String = ""
    private var lastRestoreAtMs: Long = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Proses bisa dibunuh saat kamera terbuka (HP kentang):
        // path file kamera dipulihkan dari saved-state.
        savedInstanceState?.getString("tech_pending_camera_file")?.takeIf { it.isNotBlank() }?.let {
            pendingCameraFile = java.io.File(it)
        }
        pendingCaptureAtMs = savedInstanceState?.getLong("pending_capture_at", 0L) ?: 0L
        pendingCaptureScope = savedInstanceState?.getString("pending_capture_scope") ?: ""
        pendingCaptureOwner = savedInstanceState?.getInt("pending_capture_owner", 0) ?: 0
        pendingCaptureLat = savedInstanceState?.getString("pending_capture_lat") ?: "tidak tersedia"
        pendingCaptureLng = savedInstanceState?.getString("pending_capture_lng") ?: "tidak tersedia"
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        pendingCameraFile?.absolutePath?.let { outState.putString("tech_pending_camera_file", it) }
        outState.putLong("pending_capture_at", pendingCaptureAtMs)
        outState.putString("pending_capture_scope", pendingCaptureScope)
        outState.putInt("pending_capture_owner", pendingCaptureOwner)
        outState.putString("pending_capture_lat", pendingCaptureLat)
        outState.putString("pending_capture_lng", pendingCaptureLng)
        outState.putString("attendance_note", attendanceNoteDraft)
    }

    private fun launchCamera() {
        // Absen pulang: laporan harian dulu, baru selfie, agar foto
        // tidak kedaluwarsa (15 menit) selama mengisi laporan.
        if (lastKnownStatus == "checked_in" && !zombieSession &&
            checkoutRequiresDailyReport &&
            dailyReportSubmitted != true && !dailyReportQueued()) {
            // Satu toast jujur + arahkan ke form Langkah 1 di
            // layar ini (bukan menyuruh cari SPK yang tidak ada).
            context?.let { Toast.makeText(it,
                if (dailyReportSubmitted == false)
                    "Langkah 1 dulu: isi dan kirim Laporan Kegiatan di layar ini, baru Langkah 2 selfie absen pulang."
                else "Status laporan harian belum terbaca. Ketuk Muat Ulang Status di layar ini dulu.",
                Toast.LENGTH_LONG).show() }
            reportSectionView?.let { v ->
                scrollViewRef?.post {
                    scrollViewRef?.smoothScrollTo(0, v.top)
                }
            }
            return
        }
        if (submitting) {
            context?.let { Toast.makeText(it,
                "Absensi sedang dikirim. Tunggu selesai sebelum ganti foto selfie.",
                Toast.LENGTH_LONG).show() }
            return
        }
        val ctx = context ?: return
        // Snapshot akun/GPS saat kamera dibuka; waktu selfie
        // final ditetapkan saat hasil kamera diterima (audit 17
        // #10), nilai ini hanya cadangan proses mati.
        pendingCaptureAtMs = System.currentTimeMillis()
        pendingCaptureScope = CustomerApplication.sessionManager.accountScopeKey()
        pendingCaptureOwner = CustomerApplication.sessionManager.getCustomerId()
        val captureLoc = getCurrentLocation()
        pendingCaptureLat = captureLoc?.let {
            String.format(Locale.US, "%.6f", it.first) } ?: "tidak tersedia"
        pendingCaptureLng = captureLoc?.let {
            String.format(Locale.US, "%.6f", it.second) } ?: "tidak tersedia"
        try {
            val f = net.gobes.billing.ui.tech.TechPhotoUtil.newCameraFile(ctx, "absen")
            pendingCameraFile = f
            takePictureLauncher.launch(net.gobes.billing.ui.tech.TechPhotoUtil.cameraUri(ctx, f))
        } catch (_: Exception) {
            // Absen selfie WAJIB kamera langsung; galeri ditolak agar
            // foto lama tidak bisa dipakai ulang.
            Toast.makeText(ctx, "Kamera tidak bisa dibuka. Absen wajib foto selfie kamera langsung, tidak bisa dari galeri. Periksa izin Kamera lalu coba lagi.", Toast.LENGTH_LONG).show()
        }
    }
    private val takePictureLauncher = registerForActivityResult(
        ActivityResultContracts.TakePicture()
    ) { success ->
        val file = pendingCameraFile
        pendingCameraFile = null
        if (!success) {
            try { file?.delete() } catch (_: Exception) {}
            context?.let { Toast.makeText(it, "Batal mengambil foto selfie", Toast.LENGTH_SHORT).show() }
            return@registerForActivityResult
        }
        // Audit 17 #10: waktu selfie = saat HASIL kamera diterima
        // (mtime berkas kamera), bukan saat kamera dibuka. Teknisi
        // yang lama di layar kamera tidak lagi selfie-nya basi/
        // cap waktunya mundur. Mtime tidak masuk akal -> sekarang.
        if (success && file != null && file.exists()) {
            val nowMs = System.currentTimeMillis()
            val mtime = file.lastModified()
            pendingCaptureAtMs =
                if (mtime in (nowMs - 15 * 60_000L)..(nowMs + 120_000L)) mtime
                else nowMs
        }
        if (file == null || !file.exists() || file.length() <= 0L) {
            context?.let {
                Toast.makeText(it,
                    "Foto tidak tersimpan di HP. Ini bukan pembatalan; ambil ulang foto selfie.",
                    Toast.LENGTH_LONG).show()
            }
            return@registerForActivityResult
        }
        // Decode di IO dengan batas kecil: main thread + bitmap
        // besar adalah pemicu force close HP RAM kecil.
        lifecycleScope.launch {
            val bitmap = try {
                withContext(Dispatchers.IO) {
                    net.gobes.billing.ui.tech.TechPhotoUtil.decodeSampledFile(file, 960)
                }
            } catch (_: OutOfMemoryError) {
                null
            } catch (_: Exception) {
                null
            }
            try { file.delete() } catch (_: Exception) {}
            if (bitmap != null) {
                handleSelfieBitmap(bitmap)
            } else {
                context?.let {
                    Toast.makeText(it,
                        "Foto gagal diproses, kemungkinan memori HP penuh. Tutup aplikasi lain lalu ambil ulang foto selfie.",
                        Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private fun handleSelfieBitmap(bitmap: Bitmap) {
        if (submitting) {
            try { bitmap.recycle() } catch (_: Exception) {}
            context?.let { Toast.makeText(it,
                "Absensi sedang dikirim, foto baru tidak dipakai. Tunggu selesai lalu ambil ulang bila perlu.",
                Toast.LENGTH_LONG).show() }
            return
        }
        // Metadata capture WAJIB (audit 15): tanpa scope/owner/waktu
        // terbukti, foto ditolak, bukan diisi akun/waktu kini.
        if (pendingCaptureAtMs <= 0 || pendingCaptureScope.isBlank() ||
            pendingCaptureOwner <= 0 ||
            pendingCaptureScope != CustomerApplication.sessionManager.accountScopeKey() ||
            System.currentTimeMillis() - pendingCaptureAtMs !in -120_000L..(15 * 60_000L)) {
            try { bitmap.recycle() } catch (_: Exception) {}
            context?.let { Toast.makeText(it,
                "Metadata foto selfie tidak terbukti/basi. Ambil ulang foto selfie.",
                Toast.LENGTH_LONG).show() }
            return
        }
        val mySeq = ++selfieSeq
        val takenAtMs = pendingCaptureAtMs
        val captureScope = pendingCaptureScope
        val captureOwner = pendingCaptureOwner
        val latStr = pendingCaptureLat
        val lngStr = pendingCaptureLng
        val techName = CustomerApplication.sessionManager.getCustomerName().ifEmpty { "Teknisi Lapangan" }

        val companySnapshot = dynamicCompanyName
        lifecycleScope.launch {
            // Wajah wajib terdeteksi tepat satu, bukan foto sembarangan.
            val faceCheck = withContext(Dispatchers.IO) {
                net.gobes.billing.util.FaceGuard.check(bitmap) }
            if (!faceCheck.ok) {
                try { bitmap.recycle() } catch (_: Exception) {}
                context?.let { Toast.makeText(it,
                    "🚫 " + faceCheck.reason, Toast.LENGTH_LONG).show() }
                return@launch
            }
            val watermarked = try {
                withContext(Dispatchers.IO) {
                    addGeotagWatermark(
                        original = bitmap,
                        company = companySnapshot,
                        roleTitle = "TEKNISI PORTAL - ABSENSI",
                        employeeName = techName,
                        takenAtMs = takenAtMs,
                        lat = latStr,
                        lng = lngStr
                    )
                }
            } catch (_: OutOfMemoryError) { null }
            if (watermarked == null) {
                try { bitmap.recycle() } catch (_: Exception) {}
                context?.let {
                    Toast.makeText(it,
                        "Foto gagal diproses, kemungkinan memori HP penuh. Tutup aplikasi lain lalu ambil ulang foto selfie.",
                        Toast.LENGTH_LONG).show()
                }
                return@launch
            }
            if (mySeq != selfieSeq || submitting) {
                // Foto lebih baru sudah diambil / submit berjalan:
                // hasil lama dibuang, tidak menimpa preview/selfie.
                if (watermarked !== bitmap) {
                    try { watermarked.recycle() } catch (_: Exception) {}
                }
                try { bitmap.recycle() } catch (_: Exception) {}
                return@launch
            }
            if (watermarked !== bitmap) {
                try { bitmap.recycle() } catch (_: Exception) {}
            }
            val oldSelfie = capturedSelfieBitmap
            capturedSelfieBitmap = watermarked
            capturedSelfieAtMs = takenAtMs
            capturedSelfieAccountId = captureOwner
            withContext(Dispatchers.IO) {
                if (mySeq == selfieSeq) persistSelfie(
                    watermarked, captureOwner, takenAtMs, captureScope, mySeq)
            }
        tvPlaceholder?.visibility = View.GONE
        ivSelfiePreview?.apply {
            setImageBitmap(watermarked)
            visibility = View.VISIBLE
        }
        cardSelfiePreview?.visibility = View.VISIBLE
        btnCapturePhoto?.apply {
            text = "🔄 Ganti Foto Selfie (Geo-Tagged)"
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#0284C7"))
        }
        // v189: label tombol satu sumber refreshSubmitEnabled
        // (zombie = Absen Pulang Sesi Kemarin, bukan Absen Masuk).
        refreshSubmitEnabled()
        context?.let { Toast.makeText(it, if (btnSubmitAttendance?.isEnabled == true) "📸 Foto + GPS sah, siap absen." else "📸 Foto diambil, GPS belum sah: $lastGpsReason", Toast.LENGTH_LONG).show() }
            if (oldSelfie != null && oldSelfie !== watermarked) {
                try { oldSelfie.recycle() } catch (_: Exception) {}
            }
        }
    }


    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { isGranted ->
        if (isGranted) {
            launchCamera()
        } else {
            context?.let { Toast.makeText(it, "Izin kamera ditolak. Aktifkan izin Kamera untuk GobesNet di Pengaturan HP, lalu coba lagi.", Toast.LENGTH_LONG).show() }
        }
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        swipeRefresh = SwipeRefreshLayout(requireContext()).apply { setBackgroundColor(net.gobes.billing.util.ThemeManager.palette(requireContext()).bg) }
        val scroll = ScrollView(requireContext()).apply { isFillViewport = true }
        scrollViewRef = scroll
        val density = resources.displayMetrics.density
        contentContainer = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            // Padding bawah besar: tombol absen tidak tertutup mic melayang.
            setPadding(net.gobes.billing.util.dpPx(16), net.gobes.billing.util.dpPx(16), net.gobes.billing.util.dpPx(16), (170 * density).toInt())
        }
        // Restore selfie async di onViewCreated (decode IO).
        attendanceNoteDraft = savedInstanceState?.getString("attendance_note") ?: attendanceNoteDraft
        scroll.addView(contentContainer)
        swipeRefresh.addView(scroll)
        swipeRefresh.setOnRefreshListener { fetchAttendance() }
        return swipeRefresh
    }

    override fun onDestroyView() {
        stopFreshFix()
        gpsHandler.removeCallbacks(gpsTicker)
        super.onDestroyView()
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        // Absensi ikut tema terpilih (gelap/redup/terang/HP).
        net.gobes.billing.util.ThemeManager.applyToViewTree(
            view, net.gobes.billing.util.ThemeManager.palette(requireContext()))
        checkPermissions()
        restoreSelfieAsync()
        fetchAttendance()
        // Titik lama/basi jangan membuat check-in macet diam:
        // langsung cari titik GPS segar saat layar dibuka.
        if (getCurrentLocation() == null) requestFreshFix()
        gpsHandler.removeCallbacks(gpsTicker)
        gpsHandler.postDelayed(gpsTicker, 15_000L)
    }

    private val locationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        if (grants.values.any { it }) {
            requestFreshFix()
            fetchAttendance()
        } else {
            lastGpsReason = "Izin lokasi ditolak. Aktifkan izin Lokasi untuk GobesNet di Pengaturan HP."
            refreshSubmitEnabled()
            context?.let { Toast.makeText(it, lastGpsReason, Toast.LENGTH_LONG).show() }
        }
    }

    private fun checkPermissions() {
        val ctx = context ?: return
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            locationPermissionLauncher.launch(
                arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
            )
        }
    }

    /**
     * Minta titik GPS BARU (bukan hanya lastKnown yang bisa basi):
     * dengarkan provider sampai titik sah tiba atau 30 detik lewat.
     */
    private fun requestFreshFix() {
        val ctx = context ?: return
        val granted = ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        if (!granted) { checkPermissions(); return }
        val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return
        val providers = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
            .filter { try { lm.isProviderEnabled(it) } catch (_: Exception) { false } }
        if (providers.isEmpty()) {
            lastGpsReason = "GPS HP mati. Nyalakan Lokasi/GPS di pengaturan HP lalu tekan Periksa GPS Lagi."
            refreshSubmitEnabled()
            Toast.makeText(ctx, lastGpsReason, Toast.LENGTH_LONG).show()
            return
        }
        stopFreshFix()
        gpsStatusText?.text = "📡 Mencari titik GPS baru… tunggu di tempat terbuka."
        val startedAt = SystemClock.elapsedRealtime()
        val listener = object : LocationListener {
            override fun onLocationChanged(location: Location) {
                val result = net.gobes.billing.util.GpsGuard.validate(location)
                if (result.ok) {
                    lastGpsReason = ""
                    stopFreshFix()
                    refreshSubmitEnabled()
                    context?.let { Toast.makeText(it, "📡 GPS sah terkunci.", Toast.LENGTH_SHORT).show() }
                } else {
                    lastGpsReason = result.reason
                    refreshSubmitEnabled()
                    if (SystemClock.elapsedRealtime() - startedAt > 30_000L) stopFreshFix()
                }
            }
            @Deprecated("Deprecated in Android API")
            override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
            override fun onProviderEnabled(provider: String) = Unit
            override fun onProviderDisabled(provider: String) {
                lastGpsReason = "GPS HP dimatikan. Nyalakan Lokasi lalu tekan Periksa GPS Lagi."
                refreshSubmitEnabled()
            }
        }
        freshFixListener = listener
        providers.forEach { provider ->
            try {
                lm.requestLocationUpdates(provider, 1_000L, 0f, listener, Looper.getMainLooper())
            } catch (_: Exception) {}
        }
        // Berhenti sendiri sesudah 35 detik agar tidak menguras baterai.
        gpsStatusText?.postDelayed({
            if (freshFixListener === listener) {
                stopFreshFix()
                refreshSubmitEnabled()
            }
        }, 35_000L)
    }

    private fun stopFreshFix() {
        val listener = freshFixListener ?: return
        freshFixListener = null
        try {
            (context?.getSystemService(Context.LOCATION_SERVICE) as? LocationManager)
                ?.removeUpdates(listener)
        } catch (_: Exception) {}
    }

    // Selfie terikat akun + waktu ambil: cache akun lain tidak pernah
    // dipulihkan, dan selfie basi (>15 menit) wajib diambil ulang.
    // Server memeriksa ulang waktu + akun + keunikan berkas.
    private fun selfieAccountId(): Int =
        CustomerApplication.sessionManager.getCustomerId()
    private fun selfieSlotKey(ownerId: Int,
        scope: String = CustomerApplication.sessionManager.accountScopeKey()): String =
        scope + "_" + ownerId
    private fun selfieFile(ownerId: Int = selfieAccountId(),
        scope: String = CustomerApplication.sessionManager.accountScopeKey(),
        baseContext: Context? = context): File? = baseContext?.let {
        File(it.filesDir, "tech_attendance_selfie_" + selfieSlotKey(ownerId, scope) + ".jpg")
    }
    private fun selfieMetaFile(ownerId: Int = selfieAccountId(),
        scope: String = CustomerApplication.sessionManager.accountScopeKey(),
        baseContext: Context? = context): File? = baseContext?.let {
        File(it.filesDir, "tech_attendance_selfie_" + selfieSlotKey(ownerId, scope) + ".meta")
    }
    private val selfieFileLock = Any()
    private fun atomicWriteSelfie(target: File, write: (FileOutputStream) -> Unit): Boolean {
        val tmp = File(target.parentFile, target.name + ".tmp." +
            System.nanoTime())
        return try {
            FileOutputStream(tmp).use { out -> write(out); out.flush(); out.fd.sync() }
            if (!tmp.renameTo(target)) {
                target.delete()
                if (!tmp.renameTo(target)) { tmp.delete(); return false }
            }
            true
        } catch (_: Exception) { try { tmp.delete() } catch (_: Exception) {}; false }
    }

    private fun persistSelfie(bitmap: Bitmap, accountId: Int, takenAtMs: Long,
        scope: String = CustomerApplication.sessionManager.accountScopeKey(),
        generation: Int = selfieSeq) {
        if (accountId <= 0) return
        synchronized(selfieFileLock) {
            try {
                val meta = selfieMetaFile(accountId, scope) ?: return
                val dir = meta.parentFile ?: return
                // Cleanup tmp lama tertinggal proses mati.
                dir.listFiles()?.filter {
                    it.name.contains(".tmp.") &&
                        System.currentTimeMillis() - it.lastModified() > 60_000L
                }?.forEach { try { it.delete() } catch (_: Exception) {} }
                val bytes = ByteArrayOutputStream().also {
                    bitmap.compress(Bitmap.CompressFormat.JPEG, 80, it)
                }.toByteArray()
                if (bytes.isEmpty()) return
                val hash = java.security.MessageDigest.getInstance("SHA-256")
                    .digest(bytes).joinToString("") { "%02x".format(it) }
                // Foto versi hash dulu (fsync), meta = commit point
                // terakhir: pasangan tidak pernah setengah tertulis.
                val versionName = meta.name.removeSuffix(".meta") +
                    "." + hash.take(16) + ".jpg"
                val versionFile = File(dir, versionName)
                if (!atomicWriteSelfie(versionFile) { it.write(bytes) }) return
                val committed = atomicWriteSelfie(meta) {
                    it.write("$accountId|$takenAtMs|$hash|${bytes.size}|$generation|$scope|$versionName"
                        .toByteArray(Charsets.UTF_8))
                }
                if (committed) {
                    // Bersihkan versi lama slot ini sesudah commit.
                    val prefix = meta.name.removeSuffix(".meta") + "."
                    dir.listFiles()?.filter {
                        it.name.startsWith(prefix) && it.name.endsWith(".jpg") &&
                            it.name != versionName
                    }?.forEach { try { it.delete() } catch (_: Exception) {} }
                }
            } catch (_: Exception) {}
        }
    }

    private var selfieRestoring = false
    /** Pulihkan selfie decode di IO + placeholder, bukan UI thread. */
    private fun restoreSelfieAsync() {
        if (capturedSelfieBitmap != null || selfieRestoring || submitting) return
        val owner = selfieAccountId()
        if (owner <= 0) return
        // Audit 16 #20: snapshot scope+owner di awal; validasi IO
        // terhadap snapshot, cek ulang sesudah IO sebelum tampil.
        val restoreScope = CustomerApplication.sessionManager.accountScopeKey()
        val restoreKey = restoreScope + "_" + owner
        val nowMs = System.currentTimeMillis()
        if (restoreKey == lastRestoreKey && nowMs - lastRestoreAtMs < 30_000L) return
        lastRestoreKey = restoreKey; lastRestoreAtMs = nowMs
        val restoreSeq = selfieSeq
        selfieRestoring = true
        tvPlaceholder?.apply {
            text = "📷 Memulihkan foto selfie tersimpan..."
            visibility = View.VISIBLE
        }
        lifecycleScope.launch {
            val restored = withContext(Dispatchers.IO) {
                try {
                    val metaFile = selfieMetaFile(owner, restoreScope)
                    // Cleanup tmp lama.
                    metaFile?.parentFile?.listFiles()?.filter {
                        it.name.contains(".tmp.") &&
                            System.currentTimeMillis() - it.lastModified() > 60_000L
                    }?.forEach { try { it.delete() } catch (_: Exception) {} }
                    val meta = metaFile?.takeIf { it.exists() }
                        ?.readText()?.trim().orEmpty()
                    val parts = meta.split("|")
                    val ownerId = parts.getOrNull(0)?.toIntOrNull() ?: 0
                    val takenAt = parts.getOrNull(1)?.toLongOrNull() ?: 0L
                    val ageMs = System.currentTimeMillis() - takenAt
                    // Jam mundur toleransi kecil: jangan hapus foto (#24).
                    val fresh = takenAt > 0 && ageMs in -120_000L..(15 * 60_000L)
                    val expectedHash = parts.getOrNull(2).orEmpty()
                    val expectedSize = parts.getOrNull(3)?.toLongOrNull()
                    val metaScope = parts.getOrNull(5).orEmpty()
                    val versionName = parts.getOrNull(6).orEmpty()
                    val file = if (versionName.isNotEmpty() &&
                        !versionName.contains("/") && !versionName.contains("\\") &&
                        metaFile?.parentFile != null) {
                        File(metaFile.parentFile, versionName)
                    } else selfieFile(owner, restoreScope)
                    // Meta tanpa hash/scope cocok DITOLAK restore.
                    val scopeOk = metaScope.isNotEmpty() &&
                        metaScope == restoreScope
                    val hashOk = if (expectedHash.isEmpty() || file == null || !scopeOk) {
                        false
                    } else {
                        val bytes = file.readBytes()
                        (expectedSize == null || bytes.size.toLong() == expectedSize) &&
                            java.security.MessageDigest.getInstance("SHA-256")
                                .digest(bytes).joinToString("") { "%02x".format(it) } ==
                                expectedHash
                    }
                    if (file != null && file.exists() && file.length() > 0 &&
                        ownerId == owner && ownerId > 0 && fresh && hashOk) {
                        val bmp = TechPhotoUtil.decodeSampledFile(file, 960)
                        if (bmp != null && net.gobes.billing.util.FaceGuard.check(bmp).ok) Triple(bmp, ownerId, takenAt) else null
                    } else {
                        // Mismatch/hash/jam mundur: pertahankan untuk
                        // retry; hanya basi >15mnt milik owner dibuang.
                        if (ownerId == owner && takenAt > 0 && ageMs > 15 * 60_000L &&
                            CustomerApplication.sessionManager.accountScopeKey() == restoreScope)
                            clearPersistedSelfie(owner)
                        null
                    }
                } catch (_: Exception) { null }
            }
            selfieRestoring = false
            val scopeStillSame =
                CustomerApplication.sessionManager.accountScopeKey() == restoreScope &&
                    selfieAccountId() == owner
            if (restored != null && (restoreSeq != selfieSeq || !scopeStillSame)) {
                try { restored.first.recycle() } catch (_: Exception) {}
            } else if (restored != null && capturedSelfieBitmap == null && !submitting) {
                capturedSelfieBitmap = restored.first
                capturedSelfieAccountId = restored.second
                capturedSelfieAtMs = restored.third
                tvPlaceholder?.visibility = View.GONE
                ivSelfiePreview?.apply {
                    setImageBitmap(restored.first); visibility = View.VISIBLE
                }
                cardSelfiePreview?.visibility = View.VISIBLE
                btnCapturePhoto?.text = "🔄 Ganti Foto Selfie (Geo-Tagged)"
                refreshSubmitEnabled()
            } else if (capturedSelfieBitmap == null) {
                tvPlaceholder?.text =
                    "📷 Belum ada foto selfie\nTekan tombol di bawah untuk membuka kamera"
            }
        }
    }

    private fun clearPersistedSelfie(ownerId: Int = capturedSelfieAccountId
        .takeIf { it > 0 } ?: selfieAccountId(),
        scope: String = CustomerApplication.sessionManager.accountScopeKey(),
        baseContext: Context? = context) {
        synchronized(selfieFileLock) {
            try { selfieFile(ownerId, scope, baseContext)?.delete() } catch (_: Exception) {}
            val meta = selfieMetaFile(ownerId, scope, baseContext)
            try { meta?.delete() } catch (_: Exception) {}
            val prefix = meta?.name?.removeSuffix(".meta")?.plus(".")
            if (prefix != null) {
                meta.parentFile?.listFiles()?.filter {
                    it.name.startsWith(prefix) && it.name.endsWith(".jpg")
                }?.forEach { try { it.delete() } catch (_: Exception) {} }
            }
        }
        if (capturedSelfieAccountId == ownerId) {
            capturedSelfieAtMs = 0L
            capturedSelfieAccountId = 0
        }
    }

    private fun selfieStillValid(): Boolean {
        if (capturedSelfieBitmap == null) return false
        if (capturedSelfieAccountId <= 0 ||
            capturedSelfieAccountId != selfieAccountId()) return false
        return capturedSelfieAtMs > 0 &&
            System.currentTimeMillis() - capturedSelfieAtMs in -120_000L..(15 * 60_000L)
    }

    @Volatile private var lastGpsReason: String = ""
    @Volatile private var lastGpsAgeMs: Long = -1L
    @Volatile private var lastGpsAccuracyM: Double = -1.0
    private data class GpsSnapshot(
        val lat: Double, val lng: Double, val ageMs: Long,
        val accuracyM: Double, val elapsedMs: Long,
        val isMock: Boolean = false, val recordedAtMs: Long = 0L)
    @Volatile private var lastGpsSnapshot: GpsSnapshot? = null

    /** GPS sah saja (segar <=2 mnt, akurasi <=50 m, bukan mock). */
    private fun getCurrentLocation(): Pair<Double, Double>? {
        val ctx = context ?: return null
        val result = net.gobes.billing.util.GpsGuard.current(ctx)
        lastGpsReason = result.reason
        val loc = result.location ?: return null
        val age = net.gobes.billing.util.GpsGuard.ageMs(loc)
        val acc = if (loc.hasAccuracy()) loc.accuracy.toDouble() else -1.0
        if (age < -5_000L || acc <= 0.0 || !acc.isFinite()) {
            lastGpsReason = "GPS belum sah: umur/akurasi titik belum terbaca."
            lastGpsSnapshot = null
            return null
        }
        // Audit 16 #20: titik lebih lama tidak menimpa snapshot
        // titik lebih baru yang sudah sah.
        val prevSnap = lastGpsSnapshot
        if (prevSnap != null && prevSnap.recordedAtMs > loc.time &&
            SystemClock.elapsedRealtime() - prevSnap.elapsedMs <= 120_000L) {
            return Pair(prevSnap.lat, prevSnap.lng)
        }
        lastGpsAgeMs = age.coerceAtLeast(1L)
        lastGpsAccuracyM = acc
        lastGpsSnapshot = GpsSnapshot(loc.latitude, loc.longitude,
            lastGpsAgeMs, acc, SystemClock.elapsedRealtime(),
            net.gobes.billing.util.GpsGuard.isMock(loc), loc.time)
        return Pair(loc.latitude, loc.longitude)
    }

    /** Submit hanya aktif bila foto ada DAN GPS sah saat ini. */
    private fun refreshSubmitEnabled() {
        val loc = getCurrentLocation()
        gpsStatusText?.apply {
            if (freshFixListener == null || loc != null) {
                text = if (loc != null)
                    "📡 GPS terkunci"
                else "📡 GPS belum sah: " + lastGpsReason.ifBlank { "tekan Periksa GPS Lagi." }
                setTextColor(Color.parseColor(if (loc != null) "#4ADE80" else "#FBBF24"))
            }
        }
        // Selfie kedaluwarsa dibersihkan + diberi tahu, tombol
        // submit tidak mengandalkan foto basi.
        if (capturedSelfieBitmap != null && !selfieStillValid()) {
            capturedSelfieBitmap = null
            clearPersistedSelfie()
            ivSelfiePreview?.visibility = View.GONE
            tvPlaceholder?.apply {
                text = "📷 Foto selfie sudah kedaluwarsa (lebih 15 menit). Ambil foto baru."
                visibility = View.VISIBLE
            }
            btnCapturePhoto?.text = "📸 Buka Kamera & Ambil Foto Selfie (Geo-Tag)"
            if (System.currentTimeMillis() - selfieExpiryNotifiedAt > 60_000L) {
                selfieExpiryNotifiedAt = System.currentTimeMillis()
                context?.let { Toast.makeText(it,
                    "Foto selfie kedaluwarsa. Ambil foto baru lalu absen.",
                    Toast.LENGTH_LONG).show() }
            }
        }
        // Tombol foto/absen TIDAK mati diam (Imam 2026-12-27:
        // menu terbuka tapi tidak bisa check-in foto). Tombol
        // selalu bisa diketuk; label + toast menyebut langkah
        // yang kurang (foto/GPS/laporan), bukan tombol abu-abu
        // tanpa sebab.
        btnCapturePhoto?.isEnabled = !submitting
        val btn = btnSubmitAttendance ?: return
        btn.isEnabled = !submitting
        btn.alpha = 1f
        val checkout = lastKnownStatus == "checked_in" ||
            lastKnownStatus == "zombie" || zombieSession
        btn.text = when {
            submitting -> "⏳ Mengirim Absensi…"
            checkout && checkoutRequiresDailyReport &&
                dailyReportSubmitted != true && !dailyReportQueued() ->
                "📋 Langkah 1: Kirim Laporan Kegiatan Dulu"
            capturedSelfieBitmap == null && zombieSession ->
                "📸 Ambil Foto Selfie Absen Pulang Sesi Kemarin" +
                    if (lastKnownSessionDate.isNotBlank())
                        " (" + lastKnownSessionDate + ")" else ""
            capturedSelfieBitmap == null && checkout ->
                "📸 Langkah 2: Ambil Foto Selfie Absen Pulang"
            capturedSelfieBitmap == null ->
                "📸 Ambil Foto Dulu untuk Absen Masuk"
            loc == null -> "📡 GPS Belum Sah — Ketuk untuk Periksa GPS"
            zombieSession -> "🏁 Absen Pulang Sesi Kemarin" +
                if (lastKnownSessionDate.isNotBlank())
                    " (" + lastKnownSessionDate + ")" else ""
            checkout -> "🏁 Selesai Tugas / Absen Pulang"
            else -> "🟢 Absen Masuk Sekarang"
        }
    }

    private fun addGeotagWatermark(
        original: Bitmap, company: String, roleTitle: String,
        employeeName: String, lat: String, lng: String,
        takenAtMs: Long = System.currentTimeMillis()
    ): Bitmap? = net.gobes.billing.ui.tech.TechPhotoUtil.burnWatermarkSafe(
        original,
        listOf("$company • $roleTitle • $employeeName",
            "Waktu: " + net.gobes.billing.ui.tech.TechPhotoUtil.wibText(takenAtMs),
            "GPS: $lat, $lng"), 960)

    /** Antrean absensi offline milik scope aktif (audit 16 #10). */
    private fun queuedAttendanceItems(): List<JSONObject> {
        val ctx = context ?: return emptyList()
        return try {
            val q = TechOpsStore(ctx).queue()
            (0 until q.length()).mapNotNull { q.optJSONObject(it) }
                .filter { (it.opt("type") as? String) in
                    setOf("attendance_checkin", "attendance_checkout") }
        } catch (_: Exception) { emptyList() }
    }

    private fun wibDateKey(): String =
        SimpleDateFormat("yyyy-MM-dd", Locale.US).apply {
            timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta")
        }.format(Date())

    private fun cacheAttendanceStatus(
        status: String, daily: Boolean?, sessionDate: String = "") {
        val ctx = context ?: return
        try {
            val key = CustomerApplication.sessionManager.accountScopeKey() +
                "_" + wibDateKey()
            ctx.getSharedPreferences("tech_attendance_status_v188", Context.MODE_PRIVATE)
                .edit().putString(key, status + "|" +
                    (daily?.toString() ?: "") + "|" +
                    System.currentTimeMillis() + "|" + sessionDate).commit()
        } catch (_: Exception) {}
    }

    private fun cachedAttendanceStatus(): Triple<String, Boolean?, String>? {
        val ctx = context ?: return null
        return try {
            val key = CustomerApplication.sessionManager.accountScopeKey() +
                "_" + wibDateKey()
            val raw = ctx.getSharedPreferences(
                "tech_attendance_status_v188", Context.MODE_PRIVATE)
                .getString(key, "") ?: ""
            val parts = raw.split("|")
            val status = parts.getOrNull(0).orEmpty()
            if (status !in setOf(
                    "none", "checked_in", "checked_out", "zombie")) null
            else Triple(status, parts.getOrNull(1)?.toBooleanStrictOrNull(),
                parts.getOrNull(3).orEmpty()
                    .takeIf { it.matches(Regex("\\d{4}-\\d{2}-\\d{2}")) }
                    .orEmpty())
        } catch (_: Exception) { null }
    }


    /** Laporan harian sudah antre offline di HP ini. */
    private fun dailyReportQueued(): Boolean {
        val ctx = context ?: return false
        return try {
            val q = TechOpsStore(ctx).queue()
            (0 until q.length()).mapNotNull { q.optJSONObject(it) }
                .any { (it.opt("type") as? String) == "daily_report" }
        } catch (_: Exception) { false }
    }

    /**
     * Langkah 1 absen pulang: form laporan kegiatan LANGSUNG di
     * layar Absensi (Imam 31 Des 00.46: diminta isi SPK tetapi
     * SPK-nya tidak ada). Sesudah terkirim/terantre, layar yang
     * sama lanjut Langkah 2 selfie tanpa pindah tab.
     */
    private fun addDailyReportForm(ctx: Context, inner: LinearLayout) {
        val store = TechOpsStore(ctx)
        val scope = CustomerApplication.sessionManager.accountScopeKey()
        val dayKey = wibDateKey()
        fun draftKey(kind: String) = kind + "_" + scope + "_" + dayKey
        val box = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(16, 16, 16, 16)
            background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = dpPxF(16f)
                setColor(Color.parseColor("#0F172A"))
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 0, 0, 16) }
        }
        reportSectionView = box
        box.addView(TextView(ctx).apply {
            text = "📋 Langkah 1 — Laporan Kegiatan (SPK Harian)"
            setTextColor(Color.WHITE); textSize = 15f
            typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 8)
        })
        fun field(hint: String, draft: String): EditText =
            EditText(ctx).apply {
                this.hint = hint
                setText(store.draft(draftKey(draft)))
                addTextChangedListener(object : android.text.TextWatcher {
                    override fun beforeTextChanged(
                        s: CharSequence?, a: Int, b: Int, c: Int) {}
                    override fun onTextChanged(
                        s: CharSequence?, a: Int, b: Int, c: Int) {
                        store.putDraft(draftKey(draft), s?.toString().orEmpty())
                    }
                    override fun afterTextChanged(s: android.text.Editable?) {}
                })
                setTextColor(Color.WHITE)
                setHintTextColor(Color.parseColor("#64748B"))
                textSize = 15f; minLines = 2
                background = android.graphics.drawable.GradientDrawable().apply {
                    cornerRadius = dpPxF(12f)
                    setColor(Color.parseColor("#1E293B"))
                }
                setPaddingDp(16, 14, 16, 14)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMarginsDp(0, 0, 0, 10) }
            }
        val etSummary = field(
            "Ringkasan kegiatan hari ini (wajib), mis. perbaikan pelanggan, cek jalur, pemasangan…",
            "att_daily_summary")
        val etObstacles = field("Kendala hari ini (boleh kosong)",
            "att_daily_obstacles")
        val etPlan = field("Rencana besok (boleh kosong)", "att_daily_plan")
        box.addView(etSummary); box.addView(etObstacles); box.addView(etPlan)
        fun reportButton(label: String, color: String,
                         summaryOverride: String?): Button =
            Button(ctx).apply {
                text = label; textSize = 15f
                typeface = Typeface.DEFAULT_BOLD
                setTextColor(Color.WHITE)
                backgroundTintList =
                    android.content.res.ColorStateList.valueOf(
                        Color.parseColor(color))
                minHeight = (60 * resources.displayMetrics.density).toInt()
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMarginsDp(0, 0, 0, 10) }
                setOnClickListener {
                    val summary = (summaryOverride
                        ?: etSummary.text.toString()).trim()
                    if (summary.isBlank()) {
                        Toast.makeText(ctx,
                            "Isi ringkasan kegiatan dulu, atau ketuk Tidak Ada Tugas Hari Ini bila memang tidak ada tugas.",
                            Toast.LENGTH_LONG).show()
                        etSummary.requestFocus()
                        return@setOnClickListener
                    }
                    sendDailyReport(
                        summary,
                        etObstacles.text.toString().trim(),
                        etPlan.text.toString().trim())
                }
            }
        box.addView(reportButton(
            "📨 Kirim Laporan Kegiatan (Langkah 1)", "#2563EB", null))
        box.addView(reportButton(
            "✅ Tidak Ada Tugas Hari Ini — Kirim Laporan Kosong",
            "#0F766E",
            "Tidak ada tugas/SPK hari ini. Teknisi standby, tidak ada pekerjaan lapangan yang tercatat."))
        inner.addView(box)
    }

    private fun sendDailyReport(
        summary: String, obstacles: String, plan: String
    ) {
        val ctx = context ?: return
        if (sendingReport) {
            Toast.makeText(ctx, "Laporan sedang dikirim, tunggu sebentar",
                Toast.LENGTH_SHORT).show(); return
        }
        sendingReport = true
        val appCtx = ctx.applicationContext
        val scopeSnapshot =
            CustomerApplication.sessionManager.accountScopeKey()
        val store = TechOpsStore(appCtx)
        val dayKey = wibDateKey()
        val clientId = store.draft(
            "att_daily_client_id_" + scopeSnapshot + "_" + dayKey)
            .ifBlank {
                java.util.UUID.randomUUID().toString().also {
                    store.putDraft(
                        "att_daily_client_id_" + scopeSnapshot + "_" + dayKey, it)
                }
            }
        val payload = JSONObject()
            .put("summary", summary)
            .put("obstacles", obstacles)
            .put("planTomorrow", plan)
            .put("date", dayKey)
            .put("clientReportId", clientId)
            .put("createdAt", SimpleDateFormat(
                "yyyy-MM-dd HH:mm:ss", Locale.US).apply {
                timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta")
            }.format(Date()))
        lifecycleScope.launch {
            var sent = false
            var queued = false
            try {
                val opId = withContext(Dispatchers.IO) {
                    store.enqueueSync("Laporan harian", "daily_report",
                        0, payload, accountScope = scopeSnapshot)
                }
                withContext(Dispatchers.IO) {
                    store.syncQueue(scopeSnapshot)
                }
                val still = withContext(Dispatchers.IO) {
                    val q = store.queue(scopeSnapshot)
                    (0 until q.length()).mapNotNull { q.optJSONObject(it) }
                        .firstOrNull {
                            (it.opt("clientOpId") as? String) == opId }
                }
                sent = still == null
                queued = still != null
            } catch (_: Exception) {
                queued = dailyReportQueued()
            } finally {
                sendingReport = false
            }
            if (view == null ||
                CustomerApplication.sessionManager.accountScopeKey() !=
                    scopeSnapshot) return@launch
            when {
                sent -> {
                    dailyReportSubmitted = true
                    cacheAttendanceStatus(lastKnownStatus, true)
                    Toast.makeText(ctx,
                        "✅ Langkah 1 laporan terkirim. Lanjut Langkah 2: ambil selfie absen pulang di bawah.",
                        Toast.LENGTH_LONG).show()
                    fetchAttendance()
                }
                queued -> {
                    Toast.makeText(ctx,
                        "📥 Laporan antre di HP (sinyal/server belum terjangkau) dan terkirim otomatis. Lanjut Langkah 2 selfie absen pulang.",
                        Toast.LENGTH_LONG).show()
                    fetchAttendance()
                }
                else -> Toast.makeText(ctx,
                    "⚠️ Laporan belum terkirim dan belum antre. Periksa penyimpanan/sinyal lalu coba lagi.",
                    Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun fetchAttendance() {
        if (view == null) return
        // Hanya respons permintaan terakhir yang ditampilkan;
        // posisi scroll dipertahankan sesudah muat ulang.
        val seq = ++fetchSeq
        val fetchCtx = context?.applicationContext ?: return
        fun ctx0(): Context = fetchCtx
        val savedScrollY = scrollViewRef?.scrollY ?: 0
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val fetchResult = withContext(Dispatchers.IO) {
                // Audit 16 #10: antrean absensi dicoba sinkron dulu;
                // status server sesudahnya yang membuktikan.
                try {
                    val store = TechOpsStore(ctx0())
                    val q = store.queue()
                    val hasAttendance = (0 until q.length())
                        .mapNotNull { q.optJSONObject(it) }
                        .any { (it.opt("type") as? String) in
                            setOf("attendance_checkin", "attendance_checkout") }
                    if (hasAttendance) store.syncQueue()
                } catch (_: Exception) {}
                net.gobes.billing.util.AttendanceFetch.fetch(
                    getBaseUrl(),
                    "/api/customer/app/tech/attendance/today",
                    getToken())
            }
            if (seq != fetchSeq || view == null) return@launch
            val ctx = context ?: return@launch
            swipeRefresh.isRefreshing = false
            contentContainer.removeAllViews()
            if (savedScrollY > 0) scrollViewRef?.post {
                scrollViewRef?.scrollTo(0, savedScrollY)
            }
            val json = fetchResult.json
            val today = json?.optJSONObject("data")

            contentContainer.addView(TextView(ctx).apply {
                text = "📍 Absensi Teknisi Lapangan"
                setTextColor(Color.WHITE); textSize = 18f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 4)
            })
            contentContainer.addView(TextView(ctx).apply {
                text = "🔒 Absen masuk WAJIB (foto kamera + GPS) sebelum membuka tugas & laporan kegiatan. " +
                    "Absen pulang wajib sesudah laporan harian terkirim ke server.";
                setTextColor(Color.parseColor("#94A3B8")); textSize = 12f; setPaddingDp(0, 0, 0, 16)
            })
            // Teknisi wajib bisa membuka Pengaturan Aplikasi (izin Jangan
            // Ganggu, popup kritis, update, logout) tanpa menunggu absen.
            contentContainer.addView(Button(ctx).apply {
                text = "⚙️ Pengaturan Aplikasi (Tema, Tulisan, Update, Notifikasi)"
                textSize = 14f; typeface = Typeface.DEFAULT_BOLD
                setTextColor(Color.WHITE)
                backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#0F766E"))
                minHeight = (56 * resources.displayMetrics.density).toInt()
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMarginsDp(0, 0, 0, 16) }
                setOnClickListener {
                    // v187: ke profil teknisi (di dalamnya ada jalan
                    // Pengaturan Aplikasi tema/tulisan/update/
                    // notifikasi + keluar), bukan profil pelanggan.
                    parentFragmentManager.beginTransaction()
                        .replace(net.gobes.billing.R.id.fragment_container,
                            TechProfileFragment())
                        .addToBackStack(null).commit()
                }
            })

            val card = CardView(ctx).apply {
                radius = dpPxF(24f); setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = dpPxF(4f)
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 16) }
            }
            val inner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(24, 24, 24, 24) }

            if (today == null) {
                contentContainer.addView(TextView(ctx).apply {
                    text = "⚠️ Status absensi belum bisa diverifikasi ke server. Tugas tetap terkunci. " +
                        (fetchResult.errorMessage
                            ?: "Periksa koneksi lalu tarik layar ke bawah untuk mencoba lagi.")
                    setTextColor(Color.parseColor("#FBBF24")); textSize = 12.5f
                    typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 16)
                })
            }
            // Status tidak terbaca / tidak dikenal TIDAK dianggap
            // "belum check-in": tombol dikunci + ada jalan coba lagi,
            // bukan buntu dan bukan absen dobel.
            // v189 AKAR screenshot 03.02: server mengirim
            // status="zombie" (sesi 23 Des belum pulang), tetapi
            // daftar status sah APK tidak memuat "zombie" ->
            // jatuh "unknown" -> tombol Absen Masuk, padahal
            // yang wajib Absen Pulang sesi lama. Gerbang kunci
            // tetap; yang diperbaiki hanya pilihan tombolnya.
            var status = net.gobes.billing.util.JsonRows.clean(today, "status").lowercase()
                .takeIf { it in setOf(
                    "none", "checked_in", "checked_out", "zombie") }
                ?: "unknown"
            var dailyReportSubmitted = net.gobes.billing.util.JsonRows.strictBoolean(today, "dailyReportSubmitted")
            zombieSession = status == "zombie" ||
                net.gobes.billing.util.JsonRows
                    .strictBoolean(today, "zombieSession") == true ||
                net.gobes.billing.util.JsonRows.clean(
                    today, "attendanceStatus") == "zombie"
            if (zombieSession && status != "unknown") status = "zombie"
            var cachedSessionDate = ""
            statusFromCache = false
            statusOfflineUnknown = false
            if (status != "unknown") {
                cacheAttendanceStatus(status, dailyReportSubmitted,
                    net.gobes.billing.util.JsonRows.clean(today, "sessionDate"))
            } else {
                // Offline: cache HARI INI per scope saja (termasuk
                // zombie + tanggal sesinya, agar tombol Absen
                // Pulang sesi lama tetap tampil tanpa jaringan);
                // tanpa cache jalur antre absen masuk berpenanda
                // belum terverifikasi (server validasi final).
                val cachedStatus = cachedAttendanceStatus()
                if (cachedStatus != null) {
                    status = cachedStatus.first
                    dailyReportSubmitted = cachedStatus.second
                    cachedSessionDate = cachedStatus.third
                    zombieSession = status == "zombie"
                    statusFromCache = true
                } else {
                    zombieSession = false
                    statusOfflineUnknown = true
                }
            }
            lastKnownStatus = status
            this@TechAttendanceFragment.dailyReportSubmitted = dailyReportSubmitted
            checkoutRequiresDailyReport = if (zombieSession) false
                else net.gobes.billing.util.JsonRows
                    .strictBoolean(today, "checkoutRequiresDailyReport")
                    ?: true
            lastKnownSessionDate =
                net.gobes.billing.util.JsonRows.clean(today, "sessionDate")
                    .takeIf { it.matches(Regex("\\d{4}-\\d{2}-\\d{2}")) }
                    ?: cachedSessionDate
            val queuedAtt = queuedAttendanceItems()
            if (queuedAtt.isNotEmpty()) {
                val lastErr = queuedAtt.mapNotNull {
                    (it.opt("lastError") as? String)?.takeIf { e -> e.isNotBlank() }
                }.lastOrNull()
                val anyBlocked = queuedAtt.any {
                    net.gobes.billing.util.JsonRows.strictBoolean(it, "blocked") == true }
                contentContainer.addView(TextView(ctx).apply {
                    text = "📥 Absensi antre, belum terverifikasi server" +
                        (if (anyBlocked) " (ada yang ditolak, periksa antrean)" else "") +
                        ". Tugas tetap terkunci sampai server menerima absen masuk." +
                        (lastErr?.let { " Terakhir: $it" } ?: "")
                    setTextColor(Color.parseColor("#FBBF24")); textSize = 12.5f
                    typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 16)
                })
            }
            if (statusFromCache) {
                contentContainer.addView(TextView(ctx).apply {
                    text = "📥 Status server belum terbaca; menampilkan status terakhir hari ini dari HP. " +
                        "Absensi yang dikirim antre dan belum terverifikasi sampai server menerima."
                    setTextColor(Color.parseColor("#FBBF24")); textSize = 12.5f
                    typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 16)
                })
            }
            val checkInTime = attendanceTimeLabel(
                net.gobes.billing.util.JsonRows.clean(today, "check_in_time"))
            val checkOutTime = attendanceTimeLabel(
                net.gobes.billing.util.JsonRows.clean(today, "check_out_time"))
            dynamicCompanyName = net.gobes.billing.util.JsonRows.clean(today, "companyName").ifBlank { dynamicCompanyName }

            // Status Badge
            val badgeText = when {
                zombieSession ->
                    "⚠️ SESI " + lastKnownSessionDate.ifBlank { "KEMARIN" } +
                        " BELUM ABSEN PULANG — TUGAS TERKUNCI"
                status == "checked_in" -> "🟢 SEDANG BERTUGAS (SUDAH ABSEN MASUK)"
                status == "checked_out" -> "🏁 SUDAH PULANG (SUDAH ABSEN PULANG)"
                status == "none" -> "⚪ BELUM ABSEN MASUK HARI INI"
                else -> "⚠️ STATUS ABSENSI BELUM TERBACA"
            }
            val badgeColor = when {
                zombieSession -> Color.parseColor("#DC2626")
                status == "checked_in" -> Color.parseColor("#16A34A")
                status == "checked_out" -> Color.parseColor("#2563EB")
                else -> Color.parseColor("#475569")
            }

            inner.addView(TextView(ctx).apply {
                text = badgeText; setTextColor(Color.WHITE); textSize = 12.5f; typeface = Typeface.DEFAULT_BOLD
                setBackgroundColor(badgeColor); setPaddingDp(18, 8, 18, 8); gravity = Gravity.CENTER
            })

            inner.addView(TextView(ctx).apply {
                text = "\n⏰ Jam Masuk: $checkInTime\n🏁 Jam Pulang: $checkOutTime"
                setTextColor(Color.WHITE); textSize = 13.5f; setPaddingDp(0, 4, 0, 8)
            })

            // Indikator GPS + tombol evaluasi ulang (titik baru).
            val curLoc = getCurrentLocation()
            val gpsTv = TextView(ctx).apply {
                text = if (curLoc != null) "📡 GPS terkunci"
                    else "📡 GPS belum sah: " + lastGpsReason.ifBlank { "tekan Periksa GPS Lagi." }
                setTextColor(if (curLoc != null) Color.parseColor("#4ADE80") else Color.parseColor("#FBBF24"))
                textSize = 12f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 8)
            }
            gpsStatusText = gpsTv
            inner.addView(gpsTv)
            inner.addView(Button(ctx).apply {
                text = "📡 Periksa GPS Lagi (titik baru)"
                textSize = 14f; typeface = Typeface.DEFAULT_BOLD
                setTextColor(Color.WHITE)
                backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#0F766E"))
                minHeight = (56 * resources.displayMetrics.density).toInt()
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMarginsDp(0, 0, 0, 12) }
                setOnClickListener { requestFreshFix() }
            })
            if (status == "unknown") {
                inner.addView(Button(ctx).apply {
                    text = "🔄 Coba Muat Status Absensi Lagi"
                    textSize = 14f; typeface = Typeface.DEFAULT_BOLD
                    setTextColor(Color.WHITE)
                    backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#2563EB"))
                    minHeight = (56 * resources.displayMetrics.density).toInt()
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { setMarginsDp(0, 0, 0, 12) }
                    setOnClickListener { fetchAttendance() }
                })
            }

            if (status == "checked_in" || status == "zombie") {
                inner.addView(TextView(ctx).apply {
                    text = when {
                        zombieSession ->
                            "🏁 Anda masih tercatat absen masuk sejak " +
                                lastKnownSessionDate.ifBlank { "kemarin" } +
                                " dan belum absen pulang. Ketuk tombol merah Absen Pulang Sesi Kemarin di bawah (selfie yang sudah diambil dipakai), sesudah itu langsung absen masuk hari ini. Laporan kegiatan tidak mengunci absen pulang sesi lama."
                        dailyReportSubmitted == true ->
                            "✅ Langkah 1 Laporan Kegiatan sudah terkirim. Lanjut Langkah 2 selfie absen pulang di bawah."
                        dailyReportQueued() ->
                            "📥 Langkah 1 Laporan Kegiatan sudah antre di HP dan terkirim otomatis. Lanjut Langkah 2 selfie absen pulang di bawah."
                        dailyReportSubmitted == false ->
                            "📋 Langkah 1: isi dan kirim Laporan Kegiatan di bawah ini. Langkah 2: selfie absen pulang."
                        else ->
                            "📋 Status laporan kegiatan belum terbaca dari server. Ketuk Muat Ulang Status."
                    }
                    setTextColor(if (dailyReportSubmitted == true)
                        Color.parseColor("#4ADE80")
                        else Color.parseColor("#FBBF24"))
                    textSize = 12.5f; typeface = Typeface.DEFAULT_BOLD
                    setPaddingDp(0, 0, 0, 12)
                })
                if (status == "checked_in" && dailyReportSubmitted == null) {
                    inner.addView(Button(ctx).apply {
                        text = "🔄 Muat Ulang Status Absensi & Laporan"
                        textSize = 14f; typeface = Typeface.DEFAULT_BOLD
                        setTextColor(Color.WHITE)
                        backgroundTintList =
                            android.content.res.ColorStateList.valueOf(
                                Color.parseColor("#2563EB"))
                        minHeight = (56 * resources.displayMetrics.density).toInt()
                        layoutParams = LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.MATCH_PARENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT
                        ).apply { setMarginsDp(0, 0, 0, 12) }
                        setOnClickListener { fetchAttendance() }
                    })
                }
                if (status == "checked_in" &&
                    dailyReportSubmitted != true && !dailyReportQueued()) {
                    addDailyReportForm(ctx, inner)
                }
            }
            if (status == "checked_out") {
                inner.addView(TextView(ctx).apply {
                    text = "🏁 Sudah absen pulang. Tugas terkunci. Bila masih ada tugas, absen masuk lagi di bawah."
                    setTextColor(Color.parseColor("#7DD3FC")); textSize = 12f
                    typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 12)
                })
            }

            // Selfie Photo Section with Geo-tagging
            if (status == "none" || status == "checked_in" ||
                status == "zombie" || status == "checked_out" ||
                (status == "unknown" && statusOfflineUnknown)) {
                inner.addView(TextView(ctx).apply {
                    text = "📸 Foto Selfie WAJIB Kamera Langsung + Geo-Tagging (bukan galeri)"
                    setTextColor(Color.WHITE); textSize = 13f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 4, 0, 6)
                })

                // Preview Card with FrameLayout Container
                val dpHeight = (360 * ctx.resources.displayMetrics.density).toInt()
                cardSelfiePreview = CardView(ctx).apply {
                    radius = dpPxF(20f)
                    setCardBackgroundColor(Color.parseColor("#0F172A"))
                    cardElevation = dpPxF(3f)
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dpHeight).apply {
                        setMarginsDp(0, 8, 0, 14)
                    }
                }

                val previewBox = FrameLayout(ctx).apply {
                    layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                }

                tvPlaceholder = TextView(ctx).apply {
                    text = "📷 Belum ada foto selfie\nTekan tombol di bawah untuk membuka kamera"
                    setTextColor(Color.parseColor("#64748B"))
                    textSize = 12.5f
                    gravity = Gravity.CENTER
                    layoutParams = FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.MATCH_PARENT,
                        FrameLayout.LayoutParams.MATCH_PARENT
                    )
                    visibility = if (capturedSelfieBitmap != null) View.GONE else View.VISIBLE
                }

                ivSelfiePreview = ImageView(ctx).apply {
                    layoutParams = FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.MATCH_PARENT,
                        FrameLayout.LayoutParams.MATCH_PARENT
                    )
                    scaleType = ImageView.ScaleType.FIT_CENTER
                    adjustViewBounds = true
                    if (capturedSelfieBitmap != null) {
                        setImageBitmap(capturedSelfieBitmap)
                        visibility = View.VISIBLE
                    } else {
                        visibility = View.GONE
                    }
                }

                previewBox.addView(tvPlaceholder)
                previewBox.addView(ivSelfiePreview)
                cardSelfiePreview?.addView(previewBox)
                inner.addView(cardSelfiePreview)

                // Capture Button
                btnCapturePhoto = Button(ctx).apply {
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (64 * resources.displayMetrics.density).toInt()).apply {
                        setMarginsDp(0, 0, 0, 12)
                    }
                    text = if (capturedSelfieBitmap != null) "🔄 Ganti Foto Selfie (Geo-Tagged)" else "📸 Buka Kamera & Ambil Foto Selfie (Geo-Tag)"
                    setTextColor(Color.WHITE); textSize = 16f; typeface = Typeface.DEFAULT_BOLD
                    backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#0284C7"))
                    setOnClickListener {
                        try {
                            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                                launchCamera()
                            } else {
                                cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                            }
                        } catch (_: Exception) {
                            Toast.makeText(ctx, "Aplikasi kamera tidak ditemukan di HP ini. Pasang/aktifkan kamera lalu coba lagi.", Toast.LENGTH_LONG).show()
                        }
                    }
                }
                inner.addView(btnCapturePhoto)

                val etNote = EditText(ctx).apply {
                    hint = "Catatan kehadiran / tugas hari ini (opsional)..."
                    setText(attendanceNoteDraft)
                    addTextChangedListener(object : android.text.TextWatcher {
                        override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                        override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) { attendanceNoteDraft = s?.toString().orEmpty() }
                        override fun afterTextChanged(s: android.text.Editable?) {}
                    })
                    setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#64748B")); textSize = 16f
                    background = android.graphics.drawable.GradientDrawable().apply {
                        cornerRadius = net.gobes.billing.util.dpPx(12).toFloat()
                        setColor(net.gobes.billing.util.ThemeManager.palette(ctx).bg3)
                    }; setPaddingDp(24, 18, 24, 18)
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 4, 0, 16) }
                }
                inner.addView(etNote)

                if (status == "none" || status == "checked_out" ||
                    (status == "unknown" && !zombieSession)) {
                    val btnCheckin = Button(ctx).apply {
                        btnSubmitAttendance = this
                        isEnabled = false
                        alpha = 1f
                        text = if (capturedSelfieBitmap != null) "🟢 Absen Masuk Sekarang" else "🔒 Ambil Foto Kamera Dulu untuk Absen Masuk"
                        isEnabled = capturedSelfieBitmap != null && getCurrentLocation() != null
                        alpha = 1f
                        setBackgroundColor(Color.parseColor("#16A34A"))
                        setTextColor(Color.WHITE); textSize = 17f; typeface = Typeface.DEFAULT_BOLD
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (72 * resources.displayMetrics.density).toInt())
                        setOnClickListener { submitAttendance("checkin", etNote.text.toString().trim()) }
                    }
                    btnSubmitAttendance = btnCheckin
                    inner.addView(btnCheckin)
                    refreshSubmitEnabled()
                } else {
                    val btnCheckout = Button(ctx).apply {
                        btnSubmitAttendance = this
                        isEnabled = false
                        alpha = 1f
                        text = when {
                            zombieSession && capturedSelfieBitmap != null ->
                                "🏁 Absen Pulang Sesi Kemarin" +
                                    if (lastKnownSessionDate.isNotBlank())
                                        " (" + lastKnownSessionDate + ")" else ""
                            zombieSession ->
                                "📸 Ambil Foto Selfie Absen Pulang Sesi Kemarin"
                            capturedSelfieBitmap != null ->
                                "🏁 Selesai Tugas / Absen Pulang"
                            else ->
                                "🔒 Ambil Foto Kamera Dulu untuk Absen Pulang"
                        }
                        isEnabled = capturedSelfieBitmap != null && getCurrentLocation() != null
                        alpha = 1f
                        setBackgroundColor(Color.parseColor("#DC2626"))
                        setTextColor(Color.WHITE); textSize = 17f; typeface = Typeface.DEFAULT_BOLD
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (72 * resources.displayMetrics.density).toInt())
                        setOnClickListener { submitAttendance("checkout", etNote.text.toString().trim()) }
                    }
                    btnSubmitAttendance = btnCheckout
                    inner.addView(btnCheckout)
                    refreshSubmitEnabled()
                }
            }

            card.addView(inner)
            contentContainer.addView(card)
        }
    }

    private fun attendanceTimeLabel(raw: String): String {
        val value = raw.trim()
        if (value.isEmpty()) return "belum tercatat"
        Regex("^([0-9]{2}):([0-9]{2})(?::([0-9]{2}))?$").matchEntire(value)?.let { m ->
            val h = m.groupValues[1].toInt(); val mi = m.groupValues[2].toInt()
            val sec = m.groupValues[3].toIntOrNull() ?: 0
            return if (h in 0..23 && mi in 0..59 && sec in 0..59) value
                else "tanggal belum terbaca"
        }
        val formatted = net.gobes.billing.util.formatTanggalId(value)
        return if (formatted.contains("belum terbaca")) "tanggal belum terbaca"
            else formatted
    }

    /** Bukti status dari server bila echo submit tidak ada (server lama). */
    private suspend fun fetchStatusProof(
        expected: String, baseSnapshot: String, tokenSnapshot: String
    ): Boolean =
        withContext(Dispatchers.IO) {
            try {
                // Snapshot base/token submit (audit 17 #4): bukti
                // status tidak memakai akun/server yang berganti
                // di tengah submit.
                val req = Request.Builder()
                    .url("$baseSnapshot/api/customer/app/tech/attendance/today")
                    .addHeader("Authorization", "Bearer $tokenSnapshot").build()
                httpClient().newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) return@use false
                    val json = resp.body?.string()?.let { JSONObject(it) }
                    if (!net.gobes.billing.util.JsonRows.successTrue(json)) return@use false
                    val proofStatus = net.gobes.billing.util.JsonRows.clean(
                        json?.optJSONObject("data"), "status").lowercase()
                    // Checkout sesi lama (zombie): sesudah tertutup
                    // status hari ini "none", bukan "checked_out".
                    proofStatus == expected ||
                        (expected == "checked_out" && proofStatus == "none")
                }
            } catch (_: Exception) { false }
        }

    private fun submitAttendance(type: String, note: String) {
        val ctx = context ?: return
        if (submitting) { Toast.makeText(ctx, "Absensi sedang dikirim, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        if (type == "checkin" && zombieSession) {
            Toast.makeText(ctx,
                "Sesi " + lastKnownSessionDate.ifBlank { "kemarin" } +
                    " belum absen pulang. Ketuk tombol merah Absen Pulang Sesi Kemarin dulu, baru absen masuk hari ini.",
                Toast.LENGTH_LONG).show()
            fetchAttendance()
            return
        }
        if (lastKnownStatus == "unknown" &&
            !(statusOfflineUnknown && type == "checkin")) {
            Toast.makeText(ctx, "Status absensi belum terbaca. Muat ulang status dulu agar tidak absen dobel.", Toast.LENGTH_LONG).show()
            fetchAttendance()
            return
        }
        // v188 urutan jujur: laporan (Langkah 1) dicek SEBELUM
        // selfie. Dulu toast menjanjikan kamera dibuka lalu
        // launchCamera menolak karena laporan = dua toast
        // bertabrakan, kamera tidak pernah terbuka.
        if (type == "checkout" && checkoutRequiresDailyReport &&
            dailyReportSubmitted != true && !dailyReportQueued()) {
            Toast.makeText(ctx,
                if (dailyReportSubmitted == false)
                    "Langkah 1 dulu: isi dan kirim Laporan Kegiatan di layar ini, baru Langkah 2 selfie absen pulang."
                else "Status laporan harian belum terbaca. Ketuk Muat Ulang Status di layar ini dulu.",
                Toast.LENGTH_LONG).show()
            reportSectionView?.let { v ->
                scrollViewRef?.post { scrollViewRef?.smoothScrollTo(0, v.top) }
            }
            return
        }
        if (capturedSelfieBitmap == null) {
            Toast.makeText(ctx, "Foto selfie dari kamera wajib sebelum absensi. Kamera dibuka sekarang.", Toast.LENGTH_LONG).show()
            btnCapturePhoto?.performClick()
            return
        }
        if (!selfieStillValid()) {
            capturedSelfieBitmap = null
            clearPersistedSelfie()
            Toast.makeText(ctx, "Foto selfie sudah basi atau milik akun lain. Ambil selfie baru lalu absen lagi.", Toast.LENGTH_LONG).show()
            fetchAttendance()
            return
        }
        val loc = getCurrentLocation()
        if (loc == null) {
            Toast.makeText(ctx, "📍 " + lastGpsReason.ifBlank { "GPS belum sah, absensi tidak dikirim." }, Toast.LENGTH_LONG).show()
            refreshSubmitEnabled()
            requestFreshFix()
            return
        }

        // Snapshot foto+metadata: ganti selfie selama submit
        // dikunci, payload tidak campur foto lama metadata baru.
        val selfieSnapshot = capturedSelfieBitmap ?: return
        val submitScope = CustomerApplication.sessionManager.accountScopeKey()
        val submitBase = getBaseUrl()
        val submitToken = getToken()
        val selfieAtSnapshot = capturedSelfieAtMs
        val selfieAccountSnapshot = capturedSelfieAccountId
        val gpsSnapshot = lastGpsSnapshot
        // Audit 21 #7: tanggal sesi payload. Checkin = tanggal
        // selfie WIB; checkout = tanggal sesi aktif server bila
        // terbaca (kemarin bila lewat tengah malam), kosong bila
        // belum terbaca (rantai antrean meremap dini hari
        // bila checkin+laporan kemarin masih antre).
        val sessionDateSnapshot = run {
            val selfieDay = SimpleDateFormat("yyyy-MM-dd", Locale.US)
                .apply { timeZone =
                    java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                .format(Date(capturedSelfieAtMs))
            // Checkout tanpa tanggal sesi terbaca: sessionDate
            // dikosongkan (null) agar rantai antrean meremap
            // dini hari ke sesi kemarin, bukan dikunci hari ini.
            if (type == "checkout")
                lastKnownSessionDate.takeIf {
                    it.matches(Regex("\\d{4}-\\d{2}-\\d{2}")) }
            else selfieDay
        }
        if (gpsSnapshot != null) {
            val ageNow = gpsSnapshot.ageMs +
                (SystemClock.elapsedRealtime() - gpsSnapshot.elapsedMs)
                    .coerceAtLeast(0L)
            if (ageNow > 120_000L || gpsSnapshot.accuracyM > 50.0 ||
                gpsSnapshot.isMock) {
                Toast.makeText(ctx,
                    "Titik GPS sudah basi/kurang akurat. Tunggu GPS mengunci posisi baru lalu absen lagi.",
                    Toast.LENGTH_LONG).show()
                refreshSubmitEnabled()
                return
            }
        }
        // Audit 17 #4: guard ganda statis + instance; reset HANYA
        // di finally sesudah bukti server / antrean durable /
        // penolakan pasti diputuskan (dulu submitting=false tepat
        // sesudah HTTP kembali, sebelum proof+enqueue: klik kedua
        // bisa submit dobel).
        if (!submitInFlight.compareAndSet(false, true)) {
            Toast.makeText(ctx, "Absensi sedang dikirim, tunggu sebentar",
                Toast.LENGTH_SHORT).show()
            return
        }
        submitting = true
        refreshSubmitEnabled()
        swipeRefresh.isRefreshing = true
        val appCtx = ctx.applicationContext
        fun scopeStillSame() =
            CustomerApplication.sessionManager.accountScopeKey() == submitScope
        fun uiToast(msg: String) {
            if (scopeStillSame()) Toast.makeText(appCtx, msg,
                Toast.LENGTH_LONG).show()
        }
        submitAppScope.launch {
            try {
            // Audit 16 #10/#20: byte JPEG disiapkan SEKALI di IO.
            // Utamakan berkas selfie persisten yang meta owner/
            // scope/waktu/hash cocok; byte yang sama dipakai
            // submit langsung DAN antrean offline, retry tidak
            // recompress (hash server tetap sama).
            val jpegBytes = withContext(Dispatchers.IO) {
                try {
                    var persisted: ByteArray? = null
                    try {
                        val metaFile = selfieMetaFile(
                            selfieAccountSnapshot, submitScope, appCtx)
                        val parts = metaFile?.takeIf { it.exists() }
                            ?.readText()?.trim()?.split("|").orEmpty()
                        val versionName = parts.getOrNull(6).orEmpty()
                        if (parts.getOrNull(0)?.toIntOrNull() == selfieAccountSnapshot &&
                            parts.getOrNull(1)?.toLongOrNull() == selfieAtSnapshot &&
                            parts.getOrNull(5) == submitScope &&
                            versionName.isNotEmpty() &&
                            !versionName.contains("/") &&
                            !versionName.contains("\\") &&
                            metaFile?.parentFile != null) {
                            val f = File(metaFile.parentFile, versionName)
                            if (f.exists() && f.length() in 1..(10 * 1024 * 1024)) {
                                val bytes = f.readBytes()
                                val hash = java.security.MessageDigest
                                    .getInstance("SHA-256").digest(bytes)
                                    .joinToString("") { "%02x".format(it) }
                                if (hash == parts.getOrNull(2) &&
                                    bytes.size.toLong() ==
                                        (parts.getOrNull(3)?.toLongOrNull() ?: -1L))
                                    persisted = bytes
                            }
                        }
                    } catch (_: Exception) {}
                    persisted ?: run {
                        val small = TechPhotoUtil.scaleDown(selfieSnapshot, 1024)
                        val stream = ByteArrayOutputStream()
                        small.compress(Bitmap.CompressFormat.JPEG, 72, stream)
                        stream.toByteArray()
                    }
                } catch (_: Exception) { ByteArray(0) }
                catch (_: OutOfMemoryError) { ByteArray(0) }
            }
            if (jpegBytes.isEmpty()) {
                uiToast("Foto selfie gagal diproses. Ambil ulang foto lalu coba lagi.")
                return@launch
            }
            val hash = java.security.MessageDigest
                .getInstance("SHA-256").digest(jpegBytes)
                .joinToString("") { "%02x".format(it) }
            val clientRequestId = "att-" + java.security.MessageDigest
                .getInstance("SHA-256").digest(
                    (submitScope + "|" + type + "|" +
                        selfieAtSnapshot + "|" + hash)
                        .toByteArray(Charsets.UTF_8))
                .take(16).joinToString("") { "%02x".format(it) }
            fun gpsAgeNow(): Long = if (gpsSnapshot != null)
                (gpsSnapshot.ageMs +
                    (SystemClock.elapsedRealtime() -
                        gpsSnapshot.elapsedMs).coerceAtLeast(0L))
                    .coerceAtLeast(1L) else 0L
            fun fillGps(payload: JSONObject) {
                if (gpsSnapshot != null) {
                    val ageNow = gpsAgeNow()
                    payload.put("lat", gpsSnapshot.lat.toString())
                        .put("lng", gpsSnapshot.lng.toString())
                        .put("isMock", gpsSnapshot.isMock)
                        .put("attendanceClientVersion", 2)
                        .put("gpsAgeMs", ageNow)
                        .put("locationAgeMs", ageNow)
                        .put("gpsAccuracyM", gpsSnapshot.accuracyM)
                        .put("accuracy", gpsSnapshot.accuracyM)
                }
            }
            // Audit 17 #4: antre DURABLE dulu (scope snapshot),
            // baru kirim langsung. Tinggal layar/proses mati di
            // tengah kirim tidak menghilangkan absen; sukses
            // terbukti menghapus antrean, sync latar yang menang
            // balapan idempotent di server (hash+waktu+akun sama).
            var queuedOpId: String? = null
            var enqueueFailed = false
            withContext(Dispatchers.IO) {
                try {
                    // Audit 23 #1 FATAL: metadata selfie SELALU masuk
                    // antrean. Dulu rantai .put menempel pada if
                    // sessionDate: checkout tanpa tanggal sesi terbaca
                    // (null) kehilangan photoCapturedAt/photoAccountId/
                    // clientRequestId, antrean offline macet ditolak
                    // server. sessionDate hanya bila ada.
                    val queuePayload = JSONObject()
                        .put("note", note)
                        .put("photoCapturedAt", selfieAtSnapshot)
                        .put("photoAccountId", selfieAccountSnapshot)
                        .put("photoField", "photo")
                        .put("clientRequestId", clientRequestId)
                        .put("attendanceClientVersion", 2)
                    if (sessionDateSnapshot != null)
                        queuePayload.put("sessionDate", sessionDateSnapshot)
                    fillGps(queuePayload)
                    queuedOpId = TechOpsStore(appCtx).enqueueSync(
                        if (type == "checkin") "Absen masuk (antre terputus)"
                        else "Absen pulang (antre terputus)",
                        if (type == "checkin") "attendance_checkin"
                        else "attendance_checkout",
                        0, queuePayload, mapOf("photo" to jpegBytes),
                        accountScope = submitScope)
                } catch (_: Exception) { enqueueFailed = true }
            }
            val base64Photo = "data:image/jpeg;base64," +
                Base64.encodeToString(jpegBytes, Base64.NO_WRAP)
            val (resultCode, result) = withContext(Dispatchers.IO) {
                try {
                    val payload = JSONObject().apply {
                        if (sessionDateSnapshot != null)
                            put("sessionDate", sessionDateSnapshot)
                        put("note", note)
                        put("photoCapturedAt", selfieAtSnapshot)
                        put("photoAccountId", selfieAccountSnapshot)
                        put("photo", base64Photo)
                        put("clientRequestId", clientRequestId)
                    }
                    fillGps(payload)
                    val body = payload.toString().toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url("$submitBase/api/customer/app/tech/attendance/$type")
                        .addHeader("Authorization", "Bearer $submitToken").post(body).build()
                    val resp = httpClient().newCall(req).execute()
                    val parsed = resp.body?.string()?.take(256 * 1024)?.let {
                        try { JSONObject(it) } catch (_: Exception) { null } }
                    resp.code to (if (resp.isSuccessful) parsed else
                        JSONObject().put("success", false).put("message",
                            net.gobes.billing.util.JsonRows.clean(parsed, "message")
                                .ifBlank {
                                // Audit34 #12: 413 = foto terlalu
                                // besar, sebut jujur bukan HTTP mentah.
                                if (resp.code == 413)
                                    "Foto absensi terlalu besar untuk server. Ambil ulang foto selfie lalu absen lagi."
                                else "Server menjawab HTTP ${resp.code}"
                            }))
                } catch (_: Exception) { 0 to null }
            }
            val echoStatus = net.gobes.billing.util.JsonRows.clean(result, "status")
                .ifBlank { net.gobes.billing.util.JsonRows.clean(
                    result?.optJSONObject("data"), "status") }.lowercase()
            val expectedStatus = if (type == "checkin") "checked_in" else "checked_out"
            val echoId = net.gobes.billing.util.JsonRows.strictId(result, "id")
                ?: net.gobes.billing.util.JsonRows.strictId(
                    result?.optJSONObject("data"), "id")
            val echoObj = result?.optJSONObject("data") ?: result
            val echoEmployeeId = net.gobes.billing.util.JsonRows
                .strictId(echoObj, "employeeId")
            val echoEmployeeType = net.gobes.billing.util.JsonRows
                .clean(echoObj, "employeeType").lowercase()
            val echoTime = net.gobes.billing.util.JsonRows.clean(echoObj,
                if (expectedStatus == "checked_in") "checkInTime" else "checkOutTime")
            val hasEmployeeEcho = echoObj?.has("employeeId") == true ||
                echoObj?.has("employeeType") == true
            val echoOk = echoStatus == expectedStatus && echoId != null &&
                echoTime.isNotBlank() &&
                (!hasEmployeeEcho || (echoEmployeeId == selfieAccountSnapshot &&
                    echoEmployeeType == "technician"))
            val success = net.gobes.billing.util.JsonRows.successTrue(result) &&
                (echoOk || (echoStatus.isBlank() && fetchStatusProof(expectedStatus, submitBase, submitToken)))
            // Penolakan 4xx pasti (selain 408/429 dan 401/403):
            // antrean durable dihapus agar tidak dikirim ulang
            // selamanya. 401/403 BISA PULIH sesudah login ulang/
            // absen diperbaiki (audit 20): antrean TIDAK dihapus.
            val authRecoverable = !success && resultCode in setOf(401, 403)
            val definitiveReject = !success && resultCode in 400..499 &&
                resultCode != 408 && resultCode != 429 && !authRecoverable
            if (success || definitiveReject) {
                val opId = queuedOpId
                if (opId != null) withContext(Dispatchers.IO) {
                    try {
                        TechOpsStore(appCtx).removeQueued(opId, submitScope)
                    } catch (_: Exception) {}
                }
            }
            if (success) {
                if (scopeStillSame()) {
                    if (capturedSelfieBitmap === selfieSnapshot) {
                        capturedSelfieBitmap = null
                    }
                    attendanceNoteDraft = ""
                    (activity as? net.gobes.billing.ui.main.MainActivity)
                        ?.onTechAttendanceChanged(type == "checkin")
                }
                clearPersistedSelfie(selfieAccountSnapshot, submitScope, appCtx)
                uiToast(net.gobes.billing.util.JsonRows.clean(result, "message")
                    .ifBlank { "Absensi tercatat." } +
                    if (type == "checkout" && zombieSession)
                        " Sesi lama tertutup; ambil selfie baru lalu Absen Masuk hari ini."
                    else "")
            } else if (definitiveReject) {
                uiToast(net.gobes.billing.util.JsonRows.clean(result, "message")
                    .ifBlank { "Absensi ditolak server." })
            } else if (authRecoverable) {
                uiToast("Sesi ditolak server (HTTP $resultCode). " +
                    "Absensi tetap antre di HP dan tidak dihapus; " +
                    "masuk ulang lalu sinkron lagi.")
            } else if (queuedOpId != null) {
                // Hasil belum terbukti (jaringan/timeout/5xx/echo
                // tidak cocok): antrean durable tetap ada, status
                // jujur belum terverifikasi, tugas tidak dibuka.
                uiToast("📥 Absensi antre, belum terverifikasi server. " +
                    "Tugas tetap terkunci sampai server menerima absen masuk.")
            } else {
                uiToast("Absensi gagal terkirim dan gagal diantrekan di HP" +
                    (if (enqueueFailed) " (penyimpanan antrean gagal)" else "") +
                    ". Periksa koneksi/penyimpanan lalu coba lagi.")
            }
            if (scopeStillSame() && view != null) fetchAttendance()
            } finally {
                // Reset sesudah proof/enqueue/penolakan selesai.
                submitInFlight.set(false)
                submitting = false
                if (view != null) {
                    swipeRefresh.isRefreshing = false
                    refreshSubmitEnabled()
                }
            }
        }
    }
}

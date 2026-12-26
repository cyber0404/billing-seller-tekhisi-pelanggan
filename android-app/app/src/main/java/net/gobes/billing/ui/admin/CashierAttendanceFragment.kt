package net.gobes.billing.ui.admin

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
import android.os.Bundle
import android.util.Base64
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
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

class CashierAttendanceFragment : Fragment() {
    private fun httpClient() = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).build()
    private fun getBaseUrl(): String { val b = CustomerApplication.sessionManager.getServerBaseUrl(); return if (b.endsWith("/")) b.dropLast(1) else b }
    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var contentContainer: LinearLayout

    // 0 = belum dipilih. Admin memilih kasir dari daftar server;
    // id TIDAK ditebak 1 (dulu rekap/absen bisa atas kasir lain).
    private var currentCashierId = 0
    private var currentCashierName = "Nama kasir belum terbaca"
    private var capturedSelfieBitmap: Bitmap? = null
    private var capturedSelfieAtMs: Long = 0L
    private var capturedSelfieAccountId: Int = 0
    private var btnSubmitAttendance: Button? = null
    private var cardSelfiePreview: CardView? = null
    private var ivSelfiePreview: ImageView? = null
    private var tvPlaceholder: TextView? = null
    private var btnCapturePhoto: Button? = null
    private var dynamicCompanyName: String = "GOBESNET"
    private var submitting = false
    // Generasi selfie: hasil watermark foto lama tidak menimpa
    // foto baru / foto yang sedang dikirim.
    private var selfieSeq = 0
    private var gpsStatusText: TextView? = null
    private var freshFixListener: LocationListener? = null
    private var attendanceNoteDraft = ""
    private var lastKnownStatus = "unknown"
    private var fetchSeq = 0
    private var scrollViewRef: ScrollView? = null
    private val gpsHandler = android.os.Handler(Looper.getMainLooper())
    private val gpsTicker = object : Runnable {
        override fun run() {
            if (view == null) return
            // Label GPS dievaluasi ulang berkala: titik yang tadinya
            // sah tidak tetap bertuliskan "terkunci" sesudah basi.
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
        savedInstanceState?.getString("cashier_pending_camera_file")?.takeIf { it.isNotBlank() }?.let {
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
        pendingCameraFile?.absolutePath?.let { outState.putString("cashier_pending_camera_file", it) }
        outState.putLong("pending_capture_at", pendingCaptureAtMs)
        outState.putString("pending_capture_scope", pendingCaptureScope)
        outState.putInt("pending_capture_owner", pendingCaptureOwner)
        outState.putString("pending_capture_lat", pendingCaptureLat)
        outState.putString("pending_capture_lng", pendingCaptureLng)
        outState.putString("cashier_attendance_note", attendanceNoteDraft)
        outState.putInt("cashier_selected_id", currentCashierId)
    }

    private fun launchCamera() {
        if (currentCashierId <= 0) {
            context?.let { Toast.makeText(it,
                "Data kasir belum termuat/dipilih. Tunggu status absensi tampil, lalu ambil selfie.",
                Toast.LENGTH_LONG).show() }
            return
        }
        if (submitting) {
            context?.let { Toast.makeText(it,
                "Absensi sedang dikirim. Tunggu selesai sebelum ganti foto selfie.",
                Toast.LENGTH_LONG).show() }
            return
        }
        val ctx = context ?: return
        // Snapshot capture: waktu/GPS/akun saat kamera dibuka,
        // bukan sesudah decode kembali.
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
            // Balapan ganti selfie saat submit: foto yang sedang
            // dikirim tidak diganti/direcycle di tengah jalan.
            try { bitmap.recycle() } catch (_: Exception) {}
            context?.let { Toast.makeText(it,
                "Absensi sedang dikirim, foto baru tidak dipakai. Tunggu selesai lalu ambil ulang bila perlu.",
                Toast.LENGTH_LONG).show() }
            return
        }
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
        val accountSnapshot = currentCashierId
        val latStr = pendingCaptureLat
        val lngStr = pendingCaptureLng

        val companySnapshot = dynamicCompanyName
        val employeeSnapshot = currentCashierName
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
                        roleTitle = "KASIR PORTAL - ABSENSI",
                        employeeName = employeeSnapshot,
                        lat = latStr,
                        lng = lngStr,
                        takenAtMs = takenAtMs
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
        // Metadata anti pakai-ulang sama teknisi: waktu ambil +
        // akun kasir pemilik foto; server memeriksa hash berkas.
        capturedSelfieAtMs = takenAtMs
        capturedSelfieAccountId = accountSnapshot
        withContext(Dispatchers.IO) {
            if (mySeq == selfieSeq) persistSelfie(watermarked, accountSnapshot, takenAtMs, captureScope, mySeq)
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
        refreshSubmitEnabled()
        context?.let { Toast.makeText(it, if (getCurrentLocation() != null) "📸 Foto + GPS sah, siap absen." else "📸 Foto diambil, GPS belum sah: $lastGpsReason", Toast.LENGTH_LONG).show() }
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
            context?.let { Toast.makeText(it, "Izin kamera diperlukan untuk mengambil foto selfie kasir", Toast.LENGTH_SHORT).show() }
        }
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        swipeRefresh = SwipeRefreshLayout(requireContext()).apply { setBackgroundColor(net.gobes.billing.util.ThemeManager.palette(requireContext()).bg) }
        val scroll = ScrollView(requireContext()).apply { isFillViewport = true }
        scrollViewRef = scroll
        contentContainer = LinearLayout(requireContext()).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(24, 32, 24, 32) }
        scroll.addView(contentContainer)
        swipeRefresh.addView(scroll)
        swipeRefresh.setOnRefreshListener { fetchAttendance() }
        return swipeRefresh
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)
        // Absensi ikut tema terpilih (gelap/redup/terang/HP).
        net.gobes.billing.util.ThemeManager.applyToViewTree(
            view, net.gobes.billing.util.ThemeManager.palette(requireContext()))
        attendanceNoteDraft = savedInstanceState?.getString("cashier_attendance_note")
            ?: attendanceNoteDraft
        if (currentCashierId <= 0) currentCashierId =
            savedInstanceState?.getInt("cashier_selected_id", 0) ?: 0
        // Kasir sendiri dari sesi; admin tetap memilih kasir (#28).
        if (currentCashierId <= 0 &&
            net.gobes.billing.util.RoleGuard.isCashier()) {
            currentCashierId =
                CustomerApplication.sessionManager.getCustomerId()
        }
        checkPermissions()
        restoreSelfieAsync()
        fetchAttendance()
        gpsHandler.removeCallbacks(gpsTicker)
        gpsHandler.postDelayed(gpsTicker, 15_000L)
    }

    override fun onDestroyView() {
        stopFreshFix()
        gpsHandler.removeCallbacks(gpsTicker)
        super.onDestroyView()
    }

    private val locationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        if (grants.values.any { it }) {
            // Izin baru diberikan: minta titik GPS baru + muat ulang
            // status, bukan menunggu tarik-refresh manual.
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
                arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
        } else {
            requestFreshFix()
        }
    }

    /** Minta titik GPS BARU (lastKnown bisa basi), maks ~35 detik. */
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
                    if (SystemClock.elapsedRealtime() - startedAt > 30_000L) {
                        stopFreshFix(); refreshSubmitEnabled()
                    }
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
            try { lm.requestLocationUpdates(provider, 1_000L, 0f, listener, Looper.getMainLooper()) }
            catch (_: Exception) {}
        }
        gpsStatusText?.postDelayed({
            if (freshFixListener === listener) { stopFreshFix(); refreshSubmitEnabled() }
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


    // Selfie persisten filesDir terikat akun+scope+waktu (sama
    // teknisi): tahan proses dibunuh kamera/HP, basi >15 menit
    // atau milik akun lain tidak dipulihkan.
    private var selfieRestoring = false
    private var selfieRestoreAttemptOwner = 0L
    private fun selfieOwnerId(): Int = currentCashierId
    private fun selfieSlotKey(ownerId: Int,
        scope: String = CustomerApplication.sessionManager.accountScopeKey()): String =
        scope + "_" + ownerId
    private fun selfieFile(ownerId: Int = currentCashierId,
        scope: String = CustomerApplication.sessionManager.accountScopeKey()): File? = context?.let {
        File(it.filesDir, "cashier_attendance_selfie_" + selfieSlotKey(ownerId, scope) + ".jpg")
    }
    private fun selfieMetaFile(ownerId: Int = currentCashierId,
        scope: String = CustomerApplication.sessionManager.accountScopeKey()): File? = context?.let {
        File(it.filesDir, "cashier_attendance_selfie_" + selfieSlotKey(ownerId, scope) + ".meta")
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
    private fun clearPersistedSelfie(ownerId: Int = capturedSelfieAccountId
        .takeIf { it > 0 } ?: currentCashierId,
        scope: String = CustomerApplication.sessionManager.accountScopeKey()) {
        synchronized(selfieFileLock) {
            try { selfieFile(ownerId, scope)?.delete() } catch (_: Exception) {}
            val meta = selfieMetaFile(ownerId, scope)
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
    /** Pulihkan selfie di IO + placeholder, bukan decode UI thread. */
    private fun restoreSelfieAsync() {
        if (capturedSelfieBitmap != null || selfieRestoring || submitting) return
        val owner = selfieOwnerId()
        if (owner <= 0) return
        // Retry restore boleh (crash tengah/jam mundur), throttle saja.
        if (SystemClock.elapsedRealtime() - selfieRestoreAttemptOwner < 5_000L) return
        selfieRestoreAttemptOwner = SystemClock.elapsedRealtime()
        // Snapshot scope+generation: restore lama tidak boleh
        // menimpa selfie baru atau masuk ke akun/scope lain.
        val restoreScope = CustomerApplication.sessionManager.accountScopeKey()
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
                    val scopeOk = metaScope.isEmpty() ||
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
                        val bmp = net.gobes.billing.ui.tech.TechPhotoUtil
                            .decodeSampledFile(file, 960)
                        if (bmp != null && net.gobes.billing.util.FaceGuard.check(bmp).ok) Triple(bmp, ownerId, takenAt) else null
                    } else {
                        if (ownerId == owner && takenAt > 0 && ageMs > 15 * 60_000L)
                            clearPersistedSelfie(owner, restoreScope)
                        null
                    }
                } catch (_: Exception) { null }
            }
            selfieRestoring = false
            if (restored != null && (restoreSeq != selfieSeq ||
                    restoreScope != CustomerApplication.sessionManager.accountScopeKey() ||
                    owner != selfieOwnerId())) {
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

    @Volatile private var lastGpsReason: String = ""
    @Volatile private var lastGpsAgeMs: Long = -1L
    @Volatile private var lastGpsAccuracyM: Double = -1.0
    private data class GpsSnapshot(
        val lat: Double, val lng: Double, val ageMs: Long,
        val accuracyM: Double, val elapsedMs: Long,
        val isMock: Boolean = false)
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
        lastGpsAgeMs = age.coerceAtLeast(1L)
        lastGpsAccuracyM = acc
        lastGpsSnapshot = GpsSnapshot(loc.latitude, loc.longitude,
            lastGpsAgeMs, acc, SystemClock.elapsedRealtime(),
            net.gobes.billing.util.GpsGuard.isMock(loc))
        return Pair(loc.latitude, loc.longitude)
    }

    /** Tombol selalu bisa ditekan agar kekurangan (foto/GPS) dijelaskan;
     * submitAttendance tetap menolak bila belum sah. Audit44: tanpa alpha pudar. */
    private fun refreshSubmitEnabled() {
        restoreSelfieAsync()
        val loc = getCurrentLocation()
        gpsStatusText?.apply {
            if (freshFixListener == null || loc != null) {
                text = if (loc != null)
                    "📡 GPS terkunci"
                else "📡 GPS belum sah: " + lastGpsReason.ifBlank { "menunggu sinyal lokasi" }
                setTextColor(Color.parseColor(if (loc != null) "#4ADE80" else "#FBBF24"))
            }
        }
        btnCapturePhoto?.isEnabled = !submitting && currentCashierId > 0
        val btn = btnSubmitAttendance ?: return
        val ready = !submitting && capturedSelfieBitmap != null && loc != null
        btn.isEnabled = !submitting
        btn.alpha = 1f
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

    private fun fetchAttendance() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        // Urutan respons: hanya jawaban permintaan TERAKHIR yang
        // ditampilkan (ganti pilihan kasir cepat tidak ditimpa
        // respons lama). Posisi scroll dipertahankan.
        val seq = ++fetchSeq
        val requestedCashierId = currentCashierId
        val savedScrollY = scrollViewRef?.scrollY ?: 0
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val fetchResult = withContext(Dispatchers.IO) {
                val query = if (requestedCashierId > 0)
                    "?cashier_id=$requestedCashierId" else ""
                net.gobes.billing.util.AttendanceFetch.fetch(
                    getBaseUrl(),
                    "/api/customer/app/cashier/attendance/today$query",
                    getToken())
            }
            val json = fetchResult.json
            if (seq != fetchSeq || view == null) return@launch
            swipeRefresh.isRefreshing = false
            contentContainer.removeAllViews()
            if (savedScrollY > 0) scrollViewRef?.post {
                scrollViewRef?.scrollTo(0, savedScrollY)
            }
            val ctx = context ?: return@launch
            if (!isAdded) return@launch
            if (json == null || !net.gobes.billing.util.JsonRows.successTrue(json)) {
                contentContainer.addView(TextView(ctx).apply {
                    text = "⚠️ Absensi gagal dimuat: " +
                        (fetchResult.errorMessage
                            ?: "status absen belum terbaca.")
                    setTextColor(Color.parseColor("#FCA5A5")); textSize = 13f
                    setPaddingDp(0, 24, 0, 12); gravity = Gravity.CENTER
                })
                contentContainer.addView(Button(ctx).apply {
                    text = "🔄 Coba Muat Lagi"; textSize = 14f
                    typeface = Typeface.DEFAULT_BOLD
                    setTextColor(Color.WHITE)
                    backgroundTintList = android.content.res.ColorStateList
                        .valueOf(Color.parseColor("#0F766E"))
                    minHeight = (52 * resources.displayMetrics.density).toInt()
                    setOnClickListener { fetchAttendance() }
                })
                return@launch
            }
            val data = json.optJSONObject("data")
            val today = data?.optJSONObject("today")
            val history = data?.optJSONArray("history")
            val cashiers = data?.optJSONArray("cashiers")
            dynamicCompanyName = net.gobes.billing.util.JsonRows.clean(data, "companyName").ifBlank { dynamicCompanyName }

            // Server mengembalikan cashierId null bila admin belum
            // memilih: pilihan tidak ditebak, nama tidak dikarang.
            val serverCashierId = net.gobes.billing.util.JsonRows
                .strictId(data, "cashierId") ?: 0
            if (requestedCashierId > 0 && serverCashierId != requestedCashierId) {
                // Server menjawab kasir lain / tidak ada: jangan
                // diam-diam mengganti orang yang direkap.
                Toast.makeText(ctx,
                    "⚠️ Rekap kasir yang diminta belum terbaca dari server. Pilih kasir lagi.",
                    Toast.LENGTH_LONG).show()
                currentCashierId = 0
            } else if (serverCashierId > 0) currentCashierId = serverCashierId
            else if (requestedCashierId <= 0) currentCashierId = 0
            currentCashierName = net.gobes.billing.util.JsonRows.clean(data, "cashierName")
                ?.takeIf { it.isNotBlank() && !it.equals("null", true) }
                ?: if (currentCashierId > 0) "Nama kasir belum terbaca"
                   else "Belum dipilih"

            contentContainer.addView(TextView(ctx).apply {
                text = "📍 Absensi Kasir Toko / Loket"
                setTextColor(Color.WHITE); textSize = 18f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 4)
            })
            contentContainer.addView(TextView(ctx).apply {
                text = "Pencatatan kehadiran harian petugas kasir dengan validasi foto selfie wajah & GPS."
                setTextColor(Color.parseColor("#94A3B8")); textSize = 12f; setPaddingDp(0, 0, 0, 16)
            })

            // Admin hanya memilih untuk melihat rekap; kasir tidak
            // memilih kasir lain. Server menolak absen atas nama lain.
            val isCashierSelf = net.gobes.billing.util.RoleGuard.isCashier()
            if (!isCashierSelf && (cashiers == null || cashiers.length() == 0)) {
                contentContainer.addView(TextView(ctx).apply {
                    text = "⚠️ Daftar kasir belum terbaca dari server — ini bukan berarti tidak ada kasir. Tarik untuk muat ulang."
                    setTextColor(Color.parseColor("#FCA5A5")); textSize = 12.5f
                    setPaddingDp(0, 0, 0, 14)
                })
            }
            if (!isCashierSelf && cashiers != null && cashiers.length() > 0) {
                val cashierNames = mutableListOf("— Pilih kasir —")
                val cashierIds = mutableListOf(0)
                var selectedIndex = 0
                var skippedCashiers = 0
                for (i in 0 until cashiers.length()) {
                    val c = cashiers.optJSONObject(i)
                    val id = c?.let { net.gobes.billing.util.JsonRows.strictId(it, "id") } ?: 0
                    if (c == null || id <= 0 || id in cashierIds) { skippedCashiers++; continue }
                    cashierNames.add(net.gobes.billing.util.JsonRows.clean(c, "name")
                        .ifBlank { "Kasir #$id" })
                    cashierIds.add(id)
                    if (id == currentCashierId) selectedIndex = cashierIds.lastIndex
                }
                if (skippedCashiers > 0) Toast.makeText(ctx,
                    "⚠️ $skippedCashiers baris daftar kasir belum terbaca dan tidak ditampilkan.",
                    Toast.LENGTH_LONG).show()
                if (cashierIds.size == 1) {
                    contentContainer.addView(TextView(ctx).apply {
                        text = "⚠️ Semua baris daftar kasir belum terbaca. Tarik untuk muat ulang."
                        setTextColor(Color.parseColor("#FCA5A5")); textSize = 12.5f
                        setPaddingDp(0, 0, 0, 14)
                    })
                }
                if (currentCashierId > 0 && currentCashierId !in cashierIds) {
                    // Pilihan lama tidak ada di daftar valid: reset,
                    // rekap lama tidak ditampilkan sebagai pilihan kini.
                    currentCashierId = 0
                    currentCashierName = "Belum dipilih"
                    selectedIndex = 0
                }

                val spLayout = LinearLayout(ctx).apply {
                    orientation = LinearLayout.VERTICAL
                    setPaddingDp(0, 0, 0, 14)
                }
                spLayout.addView(TextView(ctx).apply {
                    text = "Pilih Kasir Bertugas:"
                    setTextColor(Color.parseColor("#CBD5E1")); textSize = 12f; setPaddingDp(0, 0, 0, 4)
                })
                val spinner = Spinner(ctx).apply {
                    adapter = ArrayAdapter(ctx, android.R.layout.simple_spinner_dropdown_item, cashierNames)
                    setSelection(selectedIndex)
                    onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
                        override fun onItemSelected(parent: AdapterView<*>?, view: View?, pos: Int, id: Long) {
                            val picked = cashierIds.getOrNull(pos) ?: 0
                            if (picked > 0 && currentCashierId != picked) {
                                currentCashierId = picked
                                currentCashierName = cashierNames.getOrNull(pos)
                                    ?: "Nama kasir belum terbaca"
                                fetchAttendance()
                            } else if (picked == 0 && currentCashierId > 0) {
                                // Placeholder dipilih = batalkan pilihan.
                                currentCashierId = 0
                                currentCashierName = "Belum dipilih"
                                fetchAttendance()
                            }
                        }
                        override fun onNothingSelected(parent: AdapterView<*>?) {}
                    }
                }
                spLayout.addView(spinner)
                contentContainer.addView(spLayout)
            }

            val card = CardView(ctx).apply {
                radius = dpPxF(24f); setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = dpPxF(4f)
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 16) }
            }
            val inner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(24, 24, 24, 24) }

            // today null + kasir terpilih = belum absen. Status
            // hilang/tidak dikenal/data hilang = unknown (bukan
            // "belum check-in", bukan "sudah selesai"). Admin belum
            // memilih kasir = choose.
            val status = when {
                data == null -> "unknown"
                !isCashierSelf && currentCashierId <= 0 -> "choose"
                today == null && data.has("today") && data.isNull("today") -> "none"
                today == null -> "unknown"
                else -> net.gobes.billing.util.JsonRows.clean(today, "status").lowercase()
                    .takeIf { it in setOf("none", "checked_in", "checked_out") }
                    ?: "unknown"
            }
            lastKnownStatus = status
            val checkInTime = attendanceTimeLabel(
                net.gobes.billing.util.JsonRows.clean(today, "check_in_time"))
            val checkOutTime = attendanceTimeLabel(
                net.gobes.billing.util.JsonRows.clean(today, "check_out_time"))

            // Status Badge
            val badgeText = when (status) {
                "checked_in" -> "🟢 SEDANG BERTUGAS (CHECK-IN)"
                "checked_out" -> "🏁 TUGAS SELESAI (CHECK-OUT)"
                "none" -> "⚪ BELUM CHECK-IN HARI INI"
                "choose" -> "👆 PILIH KASIR DULU"
                else -> "⚠️ STATUS ABSENSI BELUM TERBACA"
            }
            val badgeColor = when (status) {
                "checked_in" -> Color.parseColor("#16A34A")
                "checked_out" -> Color.parseColor("#2563EB")
                else -> Color.parseColor("#475569")
            }
            inner.addView(TextView(ctx).apply {
                text = badgeText; setTextColor(Color.WHITE); textSize = 12f; typeface = Typeface.DEFAULT_BOLD
                setBackgroundColor(badgeColor); setPaddingDp(20, 10, 20, 10); gravity = Gravity.CENTER
            })

            // Timestamps
            inner.addView(TextView(ctx).apply {
                text = "\n👤 Kasir: $currentCashierName\n⏰ Jam Masuk: $checkInTime\n🏁 Jam Pulang: $checkOutTime"
                setTextColor(Color.WHITE); textSize = 13.5f; setPaddingDp(0, 4, 0, 8)
            })

            // GPS indicator + minta titik baru
            val curLoc = getCurrentLocation()
            val gpsTv = TextView(ctx).apply {
                text = if (curLoc != null) "📡 GPS terkunci" else "📡 GPS belum sah: " + lastGpsReason.ifBlank { "menunggu sinyal lokasi" }
                setTextColor(if (curLoc != null) Color.parseColor("#4ADE80") else Color.parseColor("#FBBF24"))
                textSize = 11.5f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 8)
            }
            gpsStatusText = gpsTv
            inner.addView(gpsTv)
            inner.addView(Button(ctx).apply {
                text = "📡 Periksa GPS Lagi (titik baru)"
                textSize = 13f; typeface = Typeface.DEFAULT_BOLD
                setTextColor(Color.WHITE)
                backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#0F766E"))
                minHeight = (52 * ctx.resources.displayMetrics.density).toInt()
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMarginsDp(0, 0, 0, 12) }
                setOnClickListener { requestFreshFix() }
            })
            if (status == "unknown" || status == "choose") {
                inner.addView(TextView(ctx).apply {
                    text = if (status == "choose")
                        "Pilih kasir di atas untuk melihat rekap absensinya. Belum ada kasir yang dipilih."
                    else "Status absensi belum terbaca dari server. Absen tidak dikirim agar tidak dobel; muat ulang dulu."
                    setTextColor(Color.parseColor("#FBBF24")); textSize = 12.5f
                    typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 12)
                })
                if (status == "unknown") inner.addView(Button(ctx).apply {
                    text = "🔄 Coba Muat Status Absensi Lagi"
                    textSize = 13f; typeface = Typeface.DEFAULT_BOLD
                    setTextColor(Color.WHITE)
                    backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#2563EB"))
                    minHeight = (52 * ctx.resources.displayMetrics.density).toInt()
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { setMarginsDp(0, 0, 0, 12) }
                    setOnClickListener { fetchAttendance() }
                })
            }

            if (net.gobes.billing.util.RoleGuard.isCashier() &&
                (status == "none" || status == "checked_in")) {
                inner.addView(TextView(ctx).apply {
                    text = "📸 Foto Selfie + Geo-Tagging (Kamera)"
                    setTextColor(Color.WHITE); textSize = 13f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 4, 0, 6)
                })

                // Preview Card with FrameLayout Container
                val dpHeight = (220 * ctx.resources.displayMetrics.density).toInt()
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

                btnCapturePhoto = Button(ctx).apply {
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                        setMarginsDp(0, 0, 0, 12)
                    }
                    text = if (capturedSelfieBitmap != null) "🔄 Ganti Foto Selfie (Geo-Tagged)" else "📸 Buka Kamera & Ambil Foto Selfie (Geo-Tag)"
                    setTextColor(Color.WHITE); textSize = 12.5f; typeface = Typeface.DEFAULT_BOLD
                    backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#0284C7"))
                    setOnClickListener {
                        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                            launchCamera()
                        } else {
                            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                        }
                    }
                }
                inner.addView(btnCapturePhoto)

                val etNote = EditText(ctx).apply {
                    hint = "Catatan giliran jaga / shift kasir (opsional)..."
                    // Catatan draft tidak hilang saat layar dimuat ulang.
                    setText(attendanceNoteDraft)
                    addTextChangedListener(object : android.text.TextWatcher {
                        override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                        override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                            attendanceNoteDraft = s?.toString().orEmpty()
                        }
                        override fun afterTextChanged(s: android.text.Editable?) {}
                    })
                    setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#64748B")); textSize = 12.5f
                    background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field); setPaddingDp(24, 18, 24, 18)
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 4, 0, 16) }
                }
                inner.addView(etNote)

                if (status == "none") {
                    val btnCheckin = Button(ctx).apply {
                        btnSubmitAttendance = this
                        isEnabled = true
                        alpha = 1f
                        text = "🟢 Absen Masuk Kasir"
                        setTextColor(Color.WHITE); textSize = 13.5f; typeface = Typeface.DEFAULT_BOLD
                        setBackgroundColor(Color.parseColor("#16A34A"))
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
                        setOnClickListener { submitAttendance("checkin", etNote.text.toString().trim()) }
                    }
                    inner.addView(btnCheckin)
                    refreshSubmitEnabled()
                } else {
                    val btnCheckout = Button(ctx).apply {
                        btnSubmitAttendance = this
                        isEnabled = true
                        alpha = 1f
                        text = "🏁 Selesai Tugas & Absen Pulang Kasir"
                        setTextColor(Color.WHITE); textSize = 13.5f; typeface = Typeface.DEFAULT_BOLD
                        setBackgroundColor(Color.parseColor("#DC2626"))
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
                        setOnClickListener { submitAttendance("checkout", etNote.text.toString().trim()) }
                    }
                    inner.addView(btnCheckout)
                    refreshSubmitEnabled()
                }
            } else if (status == "checked_out") {
                inner.addView(TextView(ctx).apply {
                    text = "✅ Kasir telah menyelesaikan absensi hari ini. Terima kasih!"
                    setTextColor(Color.parseColor("#4ADE80")); textSize = 12.5f; typeface = Typeface.DEFAULT_BOLD
                    setPaddingDp(0, 4, 0, 0)
                })
            } else if (!isCashierSelf && (status == "none" || status == "checked_in")) {
                inner.addView(TextView(ctx).apply {
                    text = "👁️ Mode admin: hanya melihat rekap. Absen dilakukan dari akun kasir sendiri."
                    setTextColor(Color.parseColor("#94A3B8")); textSize = 12.5f
                    setPaddingDp(0, 4, 0, 0)
                })
            }

            card.addView(inner)
            contentContainer.addView(card)

            // History Section
            contentContainer.addView(TextView(ctx).apply {
                text = "📋 Riwayat Absensi Kasir Terakhir"
                setTextColor(Color.WHITE); textSize = 15f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(4, 16, 0, 8)
            })

            if (history == null && status != "choose") {
                contentContainer.addView(TextView(ctx).apply {
                    text = "⚠️ Riwayat absensi belum terbaca dari server. Ini bukan berarti belum ada riwayat."
                    setTextColor(Color.parseColor("#FCA5A5")); textSize = 12f; setPaddingDp(4, 4, 0, 0)
                })
            } else if (history != null && history.length() > 0) {
                var skippedHistory = 0
                for (i in 0 until history.length()) {
                    val h = history.optJSONObject(i)
                    if (h == null) { skippedHistory++; continue }
                    val date = net.gobes.billing.util.JsonRows.clean(h, "date")
                        .takeUnless { it.equals("null", true) || it == "-" } ?: ""
                    val inTime = net.gobes.billing.util.JsonRows.clean(h, "check_in_time").ifBlank { "belum tercatat" }
                    val outTime = net.gobes.billing.util.JsonRows.clean(h, "check_out_time").ifBlank { "belum tercatat" }
                    val hStatus = net.gobes.billing.util.JsonRows.clean(h, "status").ifBlank { "-" }

                    val hCard = CardView(ctx).apply {
                        radius = dpPxF(16f); setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = dpPxF(2f)
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 10) }
                    }
                    val hLayout = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(20, 14, 20, 14) }
                    hLayout.addView(TextView(ctx).apply {
                        text = "📅 " + net.gobes.billing.util.formatTanggalId(date, withTime = false) + "  (" + when (hStatus.lowercase()) { "checked_in" -> "Sudah masuk"; "checked_out" -> "Sudah pulang"; else -> "belum terbaca" } + ")"
                        setTextColor(Color.WHITE); textSize = 13f; typeface = Typeface.DEFAULT_BOLD
                    })
                    hLayout.addView(TextView(ctx).apply {
                        text = "Masuk: $inTime  |  Pulang: $outTime"
                        setTextColor(Color.parseColor("#94A3B8")); textSize = 11.5f; setPaddingDp(0, 4, 0, 0)
                    })
                    hCard.addView(hLayout)
                    contentContainer.addView(hCard)
                }
                if (skippedHistory > 0) {
                    contentContainer.addView(TextView(ctx).apply {
                        text = "⚠️ $skippedHistory baris riwayat absensi belum terbaca dan tidak ditampilkan."
                        setTextColor(Color.parseColor("#FBBF24")); textSize = 12f
                        setPaddingDp(4, 4, 0, 0)
                    })
                }
            } else {
                contentContainer.addView(TextView(ctx).apply {
                    text = if (status == "choose") "Pilih kasir dulu untuk melihat riwayatnya."
                        else "Belum ada riwayat absensi kasir sebelumnya."
                    setTextColor(Color.parseColor("#64748B")); textSize = 12f; setPaddingDp(4, 4, 0, 0)
                })
            }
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
    private suspend fun fetchStatusProof(expected: String, cashierId: Int): Boolean =
        withContext(Dispatchers.IO) {
            try {
                val query = if (cashierId > 0) "?cashier_id=$cashierId" else ""
                val req = Request.Builder()
                    .url("${getBaseUrl()}/api/customer/app/cashier/attendance/today$query")
                    .addHeader("Authorization", "Bearer ${getToken()}").build()
                httpClient().newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) return@use false
                    val json = resp.body?.string()?.let { JSONObject(it) }
                    if (!net.gobes.billing.util.JsonRows.successTrue(json)) return@use false
                    val today = json?.optJSONObject("data")?.optJSONObject("today")
                    net.gobes.billing.util.JsonRows.clean(today, "status")
                        .lowercase() == expected
                }
            } catch (_: Exception) { false }
        }

    private fun submitAttendance(action: String, note: String) {
        if (submitting) return
        val ctx = context ?: return
        if (lastKnownStatus == "unknown" || lastKnownStatus == "choose") {
            Toast.makeText(ctx, "Status absensi belum terbaca. Muat ulang status dulu agar tidak absen dobel.", Toast.LENGTH_LONG).show()
            fetchAttendance()
            return
        }
        val loc = getCurrentLocation()
        if (loc == null) {
            Toast.makeText(ctx, "📍 " + lastGpsReason.ifBlank { "GPS belum sah, absensi tidak dikirim." }, Toast.LENGTH_LONG).show()
            refreshSubmitEnabled()
            return
        }
        if (capturedSelfieBitmap == null) {
            Toast.makeText(ctx, "📸 Foto selfie wajib diambil dulu sebelum absensi.", Toast.LENGTH_LONG).show()
            refreshSubmitEnabled()
            return
        }
        if (capturedSelfieAccountId != currentCashierId || capturedSelfieAtMs <= 0 ||
            System.currentTimeMillis() - capturedSelfieAtMs !in -120_000L..(15 * 60_000L)) {
            capturedSelfieBitmap = null
            capturedSelfieAtMs = 0L; capturedSelfieAccountId = 0
            Toast.makeText(ctx, "Foto selfie sudah basi atau milik akun lain. Ambil selfie baru lalu absen lagi.", Toast.LENGTH_LONG).show()
            fetchAttendance()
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
        val cashierSnapshot = currentCashierId
        submitting = true
        btnSubmitAttendance?.isEnabled = false
        btnCapturePhoto?.isEnabled = false
        swipeRefresh.isRefreshing = true
        lifecycleScope.launch {
            // Kompresi + base64 di IO (main thread macet/OOM di HP kecil).
            val base64Photo = withContext(Dispatchers.IO) {
                try {
                    val small = net.gobes.billing.ui.tech.TechPhotoUtil
                        .scaleDown(selfieSnapshot, 1024)
                    val stream = ByteArrayOutputStream()
                    if (!small.compress(Bitmap.CompressFormat.JPEG, 72, stream)) ""
                    else "data:image/jpeg;base64," +
                        Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
                } catch (_: Exception) { "" } catch (_: OutOfMemoryError) { "" }
            }
            if (base64Photo.isEmpty()) {
                // Foto kosong TIDAK dikirim tanpa foto.
                submitting = false
                swipeRefresh.isRefreshing = false
                Toast.makeText(ctx, "Foto selfie gagal diproses. Ambil ulang foto lalu coba lagi.", Toast.LENGTH_LONG).show()
                refreshSubmitEnabled()
                return@launch
            }
            val url = "$submitBase/api/customer/app/cashier/attendance/$action"
            val result = withContext(Dispatchers.IO) {
                try {
                    val payload = JSONObject().apply {
                        put("cashier_id", cashierSnapshot)
                        put("photoCapturedAt", selfieAtSnapshot)
                        put("photoAccountId", selfieAccountSnapshot)
                        put("note", note)
                        put("photo", base64Photo)
                        if (gpsSnapshot != null) {
                            val ageNow = (gpsSnapshot.ageMs +
                                (SystemClock.elapsedRealtime() -
                                    gpsSnapshot.elapsedMs).coerceAtLeast(0L))
                                .coerceAtLeast(1L)
                            put("lat", gpsSnapshot.lat.toString())
                            put("lng", gpsSnapshot.lng.toString())
                            put("isMock", gpsSnapshot.isMock)
                            put("attendanceClientVersion", 2)
                            put("gpsAgeMs", ageNow)
                            put("locationAgeMs", ageNow)
                            put("gpsAccuracyM", gpsSnapshot.accuracyM)
                            put("accuracy", gpsSnapshot.accuracyM)
                        }
                    }
                    val body = payload.toString().toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url).addHeader("Authorization", "Bearer $submitToken").post(body).build()
                    val resp = httpClient().newCall(req).execute()
                    val parsed = resp.body?.string()?.take(256 * 1024)?.let {
                        try { JSONObject(it) } catch (_: Exception) { null } }
                    if (resp.isSuccessful) parsed else
                        JSONObject().put("success", false).put("message",
                            net.gobes.billing.util.JsonRows.clean(parsed, "message")
                                .ifBlank {
                                // Audit34 #12: 413 = foto terlalu
                                // besar, sebut jujur bukan HTTP mentah.
                                if (resp.code == 413)
                                    "Foto absensi terlalu besar untuk server. Ambil ulang foto selfie lalu absen lagi."
                                else "Server menjawab HTTP ${resp.code}"
                            })
                } catch (_: Exception) { null }
            }
            submitting = false
            swipeRefresh.isRefreshing = false
            val echoStatus = net.gobes.billing.util.JsonRows.clean(result, "status")
                .ifBlank { net.gobes.billing.util.JsonRows.clean(
                    result?.optJSONObject("data"), "status") }.lowercase()
            val expectedStatus = if (action == "checkin") "checked_in" else "checked_out"
            val echoId = net.gobes.billing.util.JsonRows.strictId(result, "id")
                ?: net.gobes.billing.util.JsonRows.strictId(
                    result?.optJSONObject("data"), "id")
            val hasEchoId = (result?.has("id") == true && !result.isNull("id")) ||
                (result?.optJSONObject("data")?.has("id") == true &&
                    !result.optJSONObject("data")!!.isNull("id"))
            // Echo wajib cocok. Echo tidak ada (server lama):
            // fetch status membuktikan dulu, toast sukses sesudahnya.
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
                    echoEmployeeType == "cashier"))
            val success = net.gobes.billing.util.JsonRows.successTrue(result) &&
                (echoOk || (echoStatus.isBlank() && fetchStatusProof(expectedStatus, cashierSnapshot)))
            val msg = net.gobes.billing.util.JsonRows.clean(result, "message")
                .takeIf { it.isNotEmpty() }
                ?: if (success) "Absensi tercatat."
                   else "Absensi gagal terkirim. Periksa koneksi lalu coba lagi."
            Toast.makeText(ctx, msg, Toast.LENGTH_LONG).show()
            if (success) {
                if (capturedSelfieBitmap === selfieSnapshot) {
                    capturedSelfieBitmap = null
                    capturedSelfieAtMs = 0L; capturedSelfieAccountId = 0
                    clearPersistedSelfie()
                }
                attendanceNoteDraft = ""
                (activity as? net.gobes.billing.ui.main.MainActivity)
                    ?.onCashierAttendanceChanged(expectedStatus == "checked_in")
            }
            fetchAttendance()
        }
    }
}

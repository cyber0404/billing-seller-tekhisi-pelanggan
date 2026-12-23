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
import kotlinx.coroutines.Dispatchers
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

class TechAttendanceFragment : Fragment() {
    private fun httpClient() = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).build()
    private fun getBaseUrl(): String { val b = CustomerApplication.sessionManager.getServerBaseUrl(); return if (b.endsWith("/")) b.dropLast(1) else b }
    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var contentContainer: LinearLayout

    private var capturedSelfieBitmap: Bitmap? = null
    private var cardSelfiePreview: CardView? = null
    private var ivSelfiePreview: ImageView? = null
    private var tvPlaceholder: TextView? = null
    private var btnCapturePhoto: Button? = null
    private var btnSubmitAttendance: Button? = null
    private var dynamicCompanyName: String = "GOBESNET"
    private var gpsStatusText: TextView? = null
    private var freshFixListener: LocationListener? = null
    private var submitting = false
    private var attendanceNoteDraft = ""
    private var lastKnownStatus = "unknown"

    private val takePictureLauncher = registerForActivityResult(
        ActivityResultContracts.TakePicturePreview()
    ) { bitmap ->
        if (bitmap != null) {
            // Kecilkan dulu: foto kamera penuh + salinan watermark +
            // base64 bisa OOM di HP RAM kecil.
            val scaled = TechPhotoUtil.scaleDown(bitmap, 1024)
            val loc = getCurrentLocation()
            // GPS tidak tersedia ditulis jujur, tidak diganti koordinat karangan.
            val latStr = if (loc != null) String.format(Locale.US, "%.6f", loc.first) else "tidak tersedia"
            val lngStr = if (loc != null) String.format(Locale.US, "%.6f", loc.second) else "tidak tersedia"
            val techName = CustomerApplication.sessionManager.getCustomerName().ifEmpty { "Teknisi Lapangan" }

            val watermarked = addGeotagWatermark(
                original = scaled,
                company = dynamicCompanyName,
                roleTitle = "TEKNISI PORTAL - ABSENSI",
                employeeName = techName,
                lat = latStr,
                lng = lngStr
            )

            capturedSelfieBitmap = watermarked
            persistSelfie(watermarked)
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
            btnSubmitAttendance?.apply {
                text = if (text.contains("Absen Pulang")) "🏁 Selesai Tugas / Absen Pulang"
                    else "🟢 Absen Masuk Sekarang"
            }
            refreshSubmitEnabled()
            context?.let { Toast.makeText(it, if (btnSubmitAttendance?.isEnabled == true) "📸 Foto + GPS sah, siap absen." else "📸 Foto diambil, GPS belum sah: $lastGpsReason", Toast.LENGTH_LONG).show() }
        } else {
            context?.let { Toast.makeText(it, "Batal mengambil foto selfie", Toast.LENGTH_SHORT).show() }
        }
    }

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { isGranted ->
        if (isGranted) {
            takePictureLauncher.launch(null)
        } else {
            context?.let { Toast.makeText(it, "Izin kamera ditolak. Aktifkan izin Kamera untuk GobesNet di Pengaturan HP, lalu coba lagi.", Toast.LENGTH_LONG).show() }
        }
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        swipeRefresh = SwipeRefreshLayout(requireContext()).apply { setBackgroundColor(Color.parseColor("#0F172A")) }
        val scroll = ScrollView(requireContext()).apply { isFillViewport = true }
        val density = resources.displayMetrics.density
        contentContainer = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            // Padding bawah besar: tombol absen tidak tertutup mic melayang.
            setPadding(32, 32, 32, (170 * density).toInt())
        }
        if (capturedSelfieBitmap == null) capturedSelfieBitmap = restoreSelfie()
        attendanceNoteDraft = savedInstanceState?.getString("attendance_note") ?: attendanceNoteDraft
        scroll.addView(contentContainer)
        swipeRefresh.addView(scroll)
        swipeRefresh.setOnRefreshListener { fetchAttendance() }
        return swipeRefresh
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("attendance_note", attendanceNoteDraft)
    }

    override fun onDestroyView() {
        stopFreshFix()
        super.onDestroyView()
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        checkPermissions()
        fetchAttendance()
    }

    private val locationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        if (grants.values.any { it }) {
            requestFreshFix()
        } else {
            lastGpsReason = "Izin lokasi ditolak. Aktifkan izin Lokasi untuk GobesNet di Pengaturan HP."
            refreshSubmitEnabled()
            context?.let { Toast.makeText(it, lastGpsReason, Toast.LENGTH_LONG).show() }
        }
    }

    private fun checkPermissions() {
        val ctx = context ?: return
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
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

    private fun selfieFile(): File? = context?.let { File(it.cacheDir, "tech_attendance_selfie.jpg") }

    private fun persistSelfie(bitmap: Bitmap) {
        try {
            val file = selfieFile() ?: return
            FileOutputStream(file).use { out ->
                bitmap.compress(Bitmap.CompressFormat.JPEG, 80, out)
            }
        } catch (_: Exception) {}
    }

    private fun restoreSelfie(): Bitmap? = try {
        val file = selfieFile()
        if (file != null && file.exists() && file.length() > 0 &&
            System.currentTimeMillis() - file.lastModified() < 12 * 60 * 60_000L) {
            android.graphics.BitmapFactory.decodeFile(file.absolutePath)
        } else null
    } catch (_: Exception) { null }

    private fun clearPersistedSelfie() {
        try { selfieFile()?.delete() } catch (_: Exception) {}
    }

    @Volatile private var lastGpsReason: String = ""

    /** GPS sah saja (segar <=2 mnt, akurasi <=50 m, bukan mock). */
    private fun getCurrentLocation(): Pair<Double, Double>? {
        val ctx = context ?: return null
        val result = net.gobes.billing.util.GpsGuard.current(ctx)
        lastGpsReason = result.reason
        val loc = result.location ?: return null
        return Pair(loc.latitude, loc.longitude)
    }

    /** Submit hanya aktif bila foto ada DAN GPS sah saat ini. */
    private fun refreshSubmitEnabled() {
        val loc = getCurrentLocation()
        gpsStatusText?.text = if (loc != null)
            "📡 GPS sah terkunci (" + String.format(Locale.US, "%.5f, %.5f", loc.first, loc.second) + ")"
        else "📡 GPS belum sah: " + lastGpsReason.ifBlank { "tekan Periksa GPS Lagi." }
        val btn = btnSubmitAttendance ?: return
        btn.isEnabled = !submitting && capturedSelfieBitmap != null && loc != null &&
            lastKnownStatus in setOf("none", "checked_in", "checked_out")
        btn.alpha = if (btn.isEnabled) 1f else 0.5f
    }

    private fun addGeotagWatermark(
        original: Bitmap,
        company: String,
        roleTitle: String,
        employeeName: String,
        lat: String,
        lng: String
    ): Bitmap {
        return try {
            val mutableBitmap = original.copy(Bitmap.Config.ARGB_8888, true)
            val canvas = Canvas(mutableBitmap)
            val width = mutableBitmap.width
            val height = mutableBitmap.height

            val sdf = SimpleDateFormat("dd/MM/yyyy HH:mm:ss", Locale("id", "ID"))
            val timestamp = sdf.format(Date())

            val lines = listOf(
                "$company • $employeeName",
                "Waktu: $timestamp",
                "GPS: $lat, $lng"
            )

            val fontSize = (width * 0.030f).coerceIn(13f, 22f)
            val padding = fontSize * 0.6f
            val lineGap = fontSize * 0.22f
            val overlayHeight = (fontSize + lineGap) * lines.size + padding * 1.5f

            val paintOverlay = Paint().apply {
                color = Color.parseColor("#99000000")
                style = Paint.Style.FILL
            }
            canvas.drawRect(0f, height - overlayHeight, width.toFloat(), height.toFloat(), paintOverlay)

            val paintText = Paint().apply {
                isAntiAlias = true
                typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            }

            var textY = height - overlayHeight + padding + fontSize
            for (i in lines.indices) {
                when (i) {
                    0 -> {
                        paintText.textSize = fontSize * 1.05f
                        paintText.color = Color.parseColor("#38BDF8")
                    }
                    1 -> {
                        paintText.textSize = fontSize * 0.92f
                        paintText.color = Color.WHITE
                    }
                    else -> {
                        paintText.textSize = fontSize * 0.92f
                        paintText.color = Color.parseColor("#4ADE80")
                    }
                }
                // Cap teks utuh: kecilkan font sampai muat, jangan terpotong.
                while (paintText.measureText(lines[i]) > width - padding * 2 &&
                    paintText.textSize > 10f) {
                    paintText.textSize *= 0.92f
                }
                canvas.drawText(lines[i], padding, textY, paintText)
                textY += fontSize + lineGap
            }

            mutableBitmap
        } catch (_: Exception) {
            original
        } catch (_: OutOfMemoryError) {
            original
        }
    }

    private fun fetchAttendance() {
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val json = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url("${getBaseUrl()}/api/customer/app/tech/attendance/today")
                        .addHeader("Authorization", "Bearer ${getToken()}").build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string()?.let { JSONObject(it) } else null
                } catch (_: Exception) { null }
            }
            val ctx = context ?: return@launch
            swipeRefresh.isRefreshing = false
            contentContainer.removeAllViews()
            val today = json?.optJSONObject("data")

            contentContainer.addView(TextView(ctx).apply {
                text = "📍 Absensi Teknisi Lapangan"
                setTextColor(Color.WHITE); textSize = 18f; typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 4)
            })
            contentContainer.addView(TextView(ctx).apply {
                text = "🔒 Absen masuk WAJIB (foto kamera + GPS) sebelum membuka tugas & laporan kegiatan. " +
                    "Absen pulang wajib sesudah laporan harian terkirim ke server.";
                setTextColor(Color.parseColor("#94A3B8")); textSize = 12f; setPadding(0, 0, 0, 16)
            })
            // Teknisi wajib bisa membuka Pengaturan Aplikasi (izin Jangan
            // Ganggu, popup kritis, update, logout) tanpa menunggu absen.
            contentContainer.addView(Button(ctx).apply {
                text = "⚙️ Pengaturan Aplikasi & Notifikasi"
                textSize = 14f; typeface = Typeface.DEFAULT_BOLD
                setTextColor(Color.WHITE)
                backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#0F766E"))
                minHeight = (56 * resources.displayMetrics.density).toInt()
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMargins(0, 0, 0, 16) }
                setOnClickListener {
                    parentFragmentManager.beginTransaction()
                        .replace(net.gobes.billing.R.id.fragment_container,
                            net.gobes.billing.ui.profile.ProfileFragment())
                        .addToBackStack(null).commit()
                }
            })

            val card = CardView(ctx).apply {
                radius = 24f; setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = 4f
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 0, 0, 16) }
            }
            val inner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(24, 24, 24, 24) }

            if (today == null) {
                contentContainer.addView(TextView(ctx).apply {
                    text = "⚠️ Status absensi belum bisa diverifikasi ke server. Tugas tetap terkunci. " +
                        "Periksa koneksi lalu tarik layar ke bawah untuk mencoba lagi."
                    setTextColor(Color.parseColor("#FBBF24")); textSize = 12.5f
                    typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 16)
                })
            }
            // Status tidak terbaca / tidak dikenal TIDAK dianggap
            // "belum check-in": tombol dikunci + ada jalan coba lagi,
            // bukan buntu dan bukan absen dobel.
            val status = today?.optString("status", "")?.trim()?.lowercase()
                ?.takeIf { it in setOf("none", "checked_in", "checked_out") } ?: "unknown"
            lastKnownStatus = status
            val dailyReportSubmitted = today?.optBoolean("dailyReportSubmitted", false) ?: false
            val checkInTime = today?.optString("check_in_time", "")?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", true) } ?: "belum tercatat"
            val checkOutTime = today?.optString("check_out_time", "")?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", true) } ?: "belum tercatat"
            dynamicCompanyName = today?.optString("companyName", dynamicCompanyName) ?: dynamicCompanyName

            // Status Badge
            val badgeText = when (status) {
                "checked_in" -> "🟢 SEDANG BERTUGAS (SUDAH ABSEN MASUK)"
                "checked_out" -> "🏁 SUDAH PULANG (SUDAH ABSEN PULANG)"
                "none" -> "⚪ BELUM ABSEN MASUK HARI INI"
                else -> "⚠️ STATUS ABSENSI BELUM TERBACA"
            }
            val badgeColor = when (status) {
                "checked_in" -> Color.parseColor("#16A34A")
                "checked_out" -> Color.parseColor("#2563EB")
                else -> Color.parseColor("#475569")
            }

            inner.addView(TextView(ctx).apply {
                text = badgeText; setTextColor(Color.WHITE); textSize = 12.5f; typeface = Typeface.DEFAULT_BOLD
                setBackgroundColor(badgeColor); setPadding(18, 8, 18, 8); gravity = Gravity.CENTER
            })

            inner.addView(TextView(ctx).apply {
                text = "\n⏰ Jam Masuk: $checkInTime\n🏁 Jam Pulang: $checkOutTime"
                setTextColor(Color.WHITE); textSize = 13.5f; setPadding(0, 4, 0, 8)
            })

            // Indikator GPS + tombol evaluasi ulang (titik baru).
            val curLoc = getCurrentLocation()
            val gpsTv = TextView(ctx).apply {
                text = if (curLoc != null) "📡 GPS sah terkunci (${String.format(Locale.US, "%.5f, %.5f", curLoc.first, curLoc.second)})"
                    else "📡 GPS belum sah: " + lastGpsReason.ifBlank { "tekan Periksa GPS Lagi." }
                setTextColor(if (curLoc != null) Color.parseColor("#4ADE80") else Color.parseColor("#FBBF24"))
                textSize = 12f; typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 8)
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
                ).apply { setMargins(0, 0, 0, 12) }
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
                    ).apply { setMargins(0, 0, 0, 12) }
                    setOnClickListener { fetchAttendance() }
                })
            }

            if (status == "checked_in") {
                inner.addView(TextView(ctx).apply {
                    text = if (dailyReportSubmitted)
                        "📋 Laporan kegiatan hari ini sudah terkirim. Absen pulang bisa dilakukan."
                    else
                        "📋 Laporan kegiatan hari ini BELUM terkirim. Kirim dulu di SPK Tugas → Laporan Harian, baru absen pulang."
                    setTextColor(if (dailyReportSubmitted) Color.parseColor("#4ADE80") else Color.parseColor("#FBBF24"))
                    textSize = 12f; typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 12)
                })
            }
            if (status == "checked_out") {
                inner.addView(TextView(ctx).apply {
                    text = "🏁 Sudah absen pulang. Tugas terkunci. Bila masih ada tugas, absen masuk lagi di bawah."
                    setTextColor(Color.parseColor("#7DD3FC")); textSize = 12f
                    typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 12)
                })
            }

            // Selfie Photo Section with Geo-tagging
            if (status == "none" || status == "checked_in" || status == "checked_out") {
                inner.addView(TextView(ctx).apply {
                    text = "📸 Foto Selfie WAJIB Kamera Langsung + Geo-Tagging (bukan galeri)"
                    setTextColor(Color.WHITE); textSize = 13f; typeface = Typeface.DEFAULT_BOLD; setPadding(0, 4, 0, 6)
                })

                // Preview Card with FrameLayout Container
                val dpHeight = (220 * ctx.resources.displayMetrics.density).toInt()
                cardSelfiePreview = CardView(ctx).apply {
                    radius = 20f
                    setCardBackgroundColor(Color.parseColor("#0F172A"))
                    cardElevation = 3f
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dpHeight).apply {
                        setMargins(0, 8, 0, 14)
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
                        setMargins(0, 0, 0, 12)
                    }
                    text = if (capturedSelfieBitmap != null) "🔄 Ganti Foto Selfie (Geo-Tagged)" else "📸 Buka Kamera & Ambil Foto Selfie (Geo-Tag)"
                    setTextColor(Color.WHITE); textSize = 16f; typeface = Typeface.DEFAULT_BOLD
                    backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#0284C7"))
                    setOnClickListener {
                        try {
                            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                                takePictureLauncher.launch(null)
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
                    background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field); setPadding(24, 18, 24, 18)
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 4, 0, 16) }
                }
                inner.addView(etNote)

                if (status == "none" || status == "checked_out") {
                    val btnCheckin = Button(ctx).apply {
                        btnSubmitAttendance = this
                        isEnabled = false
                        alpha = 0.5f
                        text = if (capturedSelfieBitmap != null) "🟢 Absen Masuk Sekarang" else "🔒 Ambil Foto Kamera Dulu untuk Absen Masuk"
                        isEnabled = capturedSelfieBitmap != null && getCurrentLocation() != null
                        alpha = if (capturedSelfieBitmap != null) 1f else 0.45f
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
                        alpha = 0.5f
                        text = if (capturedSelfieBitmap != null) "🏁 Selesai Tugas / Absen Pulang" else "🔒 Ambil Foto Kamera Dulu untuk Absen Pulang"
                        isEnabled = capturedSelfieBitmap != null && getCurrentLocation() != null
                        alpha = if (capturedSelfieBitmap != null) 1f else 0.45f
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

    private fun submitAttendance(type: String, note: String) {
        val ctx = context ?: return
        if (submitting) { Toast.makeText(ctx, "Absensi sedang dikirim, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        if (lastKnownStatus == "unknown") {
            Toast.makeText(ctx, "Status absensi belum terbaca. Muat ulang status dulu agar tidak absen dobel.", Toast.LENGTH_LONG).show()
            fetchAttendance()
            return
        }
        if (capturedSelfieBitmap == null) {
            Toast.makeText(ctx, "Foto selfie dari kamera wajib sebelum absensi", Toast.LENGTH_LONG).show()
            return
        }
        val loc = getCurrentLocation()
        if (loc == null) {
            Toast.makeText(ctx, "📍 " + lastGpsReason.ifBlank { "GPS belum sah, absensi tidak dikirim." }, Toast.LENGTH_LONG).show()
            refreshSubmitEnabled()
            return
        }

        submitting = true
        refreshSubmitEnabled()
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            // Kompresi + base64 di IO agar UI tidak macet/OOM di main.
            val base64Photo = withContext(Dispatchers.IO) {
                try {
                    val bmp = capturedSelfieBitmap ?: return@withContext ""
                    val small = TechPhotoUtil.scaleDown(bmp, 1024)
                    val stream = ByteArrayOutputStream()
                    small.compress(Bitmap.CompressFormat.JPEG, 72, stream)
                    "data:image/jpeg;base64," +
                        Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
                } catch (_: Exception) { "" } catch (_: OutOfMemoryError) { "" }
            }
            if (base64Photo.isEmpty()) {
                submitting = false
                swipeRefresh.isRefreshing = false
                Toast.makeText(ctx, "Foto selfie gagal diproses. Ambil ulang foto lalu coba lagi.", Toast.LENGTH_LONG).show()
                refreshSubmitEnabled()
                return@launch
            }
            val result = withContext(Dispatchers.IO) {
                try {
                    val payload = JSONObject().apply {
                        put("note", note)
                        if (base64Photo.isNotEmpty()) {
                            put("photo", base64Photo)
                        }
                        if (loc != null) {
                            put("lat", loc.first.toString())
                            put("lng", loc.second.toString())
                            put("isMock", false)
                        }
                    }
                    val body = payload.toString().toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url("${getBaseUrl()}/api/customer/app/tech/attendance/$type")
                        .addHeader("Authorization", "Bearer ${getToken()}").post(body).build()
                    val resp = httpClient().newCall(req).execute()
                    resp.body?.string()?.let { JSONObject(it) }
                } catch (_: Exception) { null }
            }

            submitting = false
            if (context == null) return@launch
            swipeRefresh.isRefreshing = false
            val success = result?.optBoolean("success") == true
            val msg = result?.optString("message", "")?.trim()
                ?.takeIf { it.isNotEmpty() && !it.equals("null", true) }
                ?: if (success) "Absensi tercatat." else "Absensi gagal terkirim. Periksa koneksi lalu coba lagi."
            Toast.makeText(ctx, msg, Toast.LENGTH_LONG).show()
            if (success) {
                capturedSelfieBitmap = null
                clearPersistedSelfie()
                attendanceNoteDraft = ""
                // Buka/kunci tugas di MainActivity.
                (activity as? net.gobes.billing.ui.main.MainActivity)
                    ?.onTechAttendanceChanged(type == "checkin")
            }
            // Selalu muat ulang status dari server (bukan mengandalkan
            // callback saja) agar layar tidak buntu di status lama.
            fetchAttendance()
        }
    }
}

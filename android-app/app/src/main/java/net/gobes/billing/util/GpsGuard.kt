package net.gobes.billing.util

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.SystemClock
import androidx.core.content.ContextCompat

/**
 * Penjaga GPS absensi: titik hanya sah bila segar, akurat, dan bukan
 * mock. Titik basi/kasar/palsu ditolak dengan alasan jujur; tombol
 * submit absensi dinonaktifkan sampai GPS sah.
 */
object GpsGuard {
    const val MAX_AGE_MS = 120_000L      // maks 2 menit
    const val MAX_ACCURACY_M = 50f       // maks 50 meter
    const val FUTURE_TOLERANCE_MS = 5_000L // toleransi jam kecil saja

    data class Result(val location: Location?, val reason: String) {
        val ok: Boolean get() = location != null
    }

    fun isMock(location: Location): Boolean = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) location.isMock
        else @Suppress("DEPRECATION") location.isFromMockProvider
    } catch (_: Exception) {
        false
    }

    fun ageMs(location: Location): Long {
        val elapsed = location.elapsedRealtimeNanos / 1_000_000L
        return if (elapsed > 0) SystemClock.elapsedRealtime() - elapsed
        else System.currentTimeMillis() - location.time
    }

    fun validate(location: Location?): Result {
        if (location == null) return Result(null, "GPS belum terbaca. Nyalakan GPS lalu coba lagi di tempat terbuka.")
        if (isMock(location)) return Result(null, "GPS palsu (mock location) terdeteksi. Matikan aplikasi GPS palsu, nyalakan GPS asli, lalu absen lagi.")
        val age = ageMs(location)
        // Titik dari masa depan (jam GPS dimanipulasi / mock halus)
        // ditolak; toleransi kecil hanya untuk beda jam wajar.
        if (age < -FUTURE_TOLERANCE_MS) return Result(null,
            "Waktu titik GPS tidak wajar (dari masa depan). Matikan GPS palsu, " +
                "nyalakan lokasi otomatis, tunggu GPS mengunci posisi baru lalu coba lagi.")
        if (age > MAX_AGE_MS) return Result(null, "Titik GPS sudah basi (${age / 1000} detik, batas ${MAX_AGE_MS / 1000} detik). Tunggu GPS mengunci posisi baru lalu coba lagi.")
        if (!location.hasAccuracy() || location.accuracy <= 0f ||
            !location.accuracy.isFinite() || location.accuracy > MAX_ACCURACY_M) {
            val acc = if (location.hasAccuracy()) "${location.accuracy.toInt()} m" else "tidak diketahui"
            return Result(null, "Akurasi GPS $acc melebihi batas ${MAX_ACCURACY_M.toInt()} m. Pindah ke tempat terbuka lalu coba lagi.")
        }
        if (!location.latitude.isFinite() || !location.longitude.isFinite() ||
            location.latitude !in -90.0..90.0 ||
            location.longitude !in -180.0..180.0 ||
            (location.latitude == 0.0 && location.longitude == 0.0)) {
            return Result(null, "Koordinat GPS belum sah. Tunggu GPS mengunci posisi.")
        }
        return Result(location, "")
    }

    /** Titik sah terbaik dari provider yang tersedia, atau alasan tolak. */
    fun current(context: Context): Result {
        val fine = ContextCompat.checkSelfPermission(
            context, Manifest.permission.ACCESS_FINE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        val coarse = ContextCompat.checkSelfPermission(
            context, Manifest.permission.ACCESS_COARSE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        if (!fine && !coarse) return Result(null, "Izin lokasi belum diberikan.")
        if (!fine && coarse) return Result(null,
            "Izin lokasi hanya perkiraan (kurang presisi). Buka Pengaturan HP > " +
                "Aplikasi > GobesNet > Izin > Lokasi, pilih Izinkan lokasi presisi, lalu coba lagi.")
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            ?: return Result(null, "Layanan lokasi tidak tersedia di perangkat ini.")
        // GPS wajib AKTIF (bukan hanya titik jaringan): absen
        // ditolak selama provider GPS mati, walau ada titik lama.
        val gpsOn = try { lm.isProviderEnabled(LocationManager.GPS_PROVIDER) }
            catch (_: Exception) { false }
        if (!gpsOn) return Result(null,
            "GPS HP mati. Nyalakan Lokasi/GPS di pengaturan HP " +
                "(mode akurasi tinggi), lalu tekan Periksa GPS Lagi.")
        val candidates = try {
            listOfNotNull(
                try { lm.getLastKnownLocation(LocationManager.GPS_PROVIDER) } catch (_: Exception) { null },
                try { lm.getLastKnownLocation(LocationManager.NETWORK_PROVIDER) } catch (_: Exception) { null },
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
                    try { lm.getLastKnownLocation(LocationManager.FUSED_PROVIDER) } catch (_: Exception) { null }
                else null
            )
        } catch (_: Exception) {
            emptyList()
        }
        if (candidates.isEmpty()) return validate(null)
        // Titik sah TERBAIK: skor umur segar + akurasi kecil,
        // bukan kandidat valid pertama menurut urutan provider.
        fun score(loc: Location): Double {
            val ageSec = (ageMs(loc).coerceAtLeast(0L)) / 1000.0
            val acc = if (loc.hasAccuracy() && loc.accuracy.isFinite())
                loc.accuracy.toDouble() else 1000.0
            return ageSec * 2.0 + acc
        }
        candidates.filter { validate(it).ok }
            .minByOrNull { score(it) }?.let { return Result(it, "") }
        val best = candidates.filter { !isMock(it) }
            .minByOrNull { score(it) }
            ?: candidates.first()
        return validate(best)
    }
}

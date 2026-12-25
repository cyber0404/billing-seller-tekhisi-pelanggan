package net.gobes.billing.util

import android.graphics.Bitmap
import android.graphics.PointF
import android.media.FaceDetector

/**
 * Deteksi wajah absensi (bawaan Android, tanpa internet/library
 * tambahan): foto selfie wajib memuat TEPAT SATU wajah yang cukup
 * besar & jelas. Foto sembarangan (tembok, tangan, layar, banyak
 * orang, wajah terlalu kecil/jauh) ditolak dengan alasan jujur.
 */
object FaceGuard {
    data class Result(val ok: Boolean, val faceCount: Int,
                      val confidence: Float, val reason: String)

    fun check(bitmap: Bitmap?): Result {
        if (bitmap == null || bitmap.isRecycled)
            return Result(false, 0, 0f, "Foto belum diambil.")
        // FaceDetector butuh RGB_565 dan lebar genap.
        val w = if (bitmap.width % 2 == 0) bitmap.width else bitmap.width - 1
        if (w < 80 || bitmap.height < 80)
            return Result(false, 0, 0f, "Foto terlalu kecil. Ambil selfie lebih dekat.")
        val bmp = try {
            val src = if (w != bitmap.width)
                Bitmap.createBitmap(bitmap, 0, 0, w, bitmap.height) else bitmap
            if (src.config == Bitmap.Config.RGB_565) src
            else src.copy(Bitmap.Config.RGB_565, false)
        } catch (_: Exception) { null }
            ?: return Result(false, 0, 0f, "Foto tidak bisa diperiksa. Ambil ulang selfie.")
        return try {
            val faces = arrayOfNulls<FaceDetector.Face>(4)
            val count = FaceDetector(bmp.width, bmp.height, faces.size)
                .findFaces(bmp, faces)
            when {
                count <= 0 -> Result(false, 0, 0f,
                    "Wajah tidak terdeteksi. Hadapkan wajah ke kamera, " +
                        "lepas masker/kacamata hitam, cahaya cukup, lalu foto ulang.")
                count > 1 -> Result(false, count, 0f,
                    "Terdeteksi $count wajah. Absen wajib sendiri, " +
                        "pastikan hanya wajah Anda di foto.")
                else -> {
                    val face = faces[0]!!
                    val conf = face.confidence()
                    val mid = PointF(); face.getMidPoint(mid)
                    // Jarak mata relatif lebar foto: wajah cukup besar.
                    val eyeRatio = face.eyesDistance() / bmp.width.toFloat()
                    when {
                        conf < 0.35f -> Result(false, 1, conf,
                            "Wajah kurang jelas terdeteksi. Dekatkan wajah " +
                                "ke kamera dan pastikan cahaya cukup.")
                        eyeRatio < 0.08f -> Result(false, 1, conf,
                            "Wajah terlalu jauh/kecil. Dekatkan HP ke wajah lalu foto ulang.")
                        else -> Result(true, 1, conf, "")
                    }
                }
            }
        } catch (_: Exception) {
            Result(false, 0, 0f, "Pemeriksaan wajah gagal. Ambil ulang selfie.")
        } finally {
            if (bmp !== bitmap && !bmp.isRecycled) bmp.recycle()
        }
    }
}

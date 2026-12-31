package net.gobes.billing.util

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.net.Uri
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileOutputStream

/**
 * Bagikan voucher seller ke WhatsApp pembeli disertai gambar
 * seperti voucher fisik (Imam 31 Des 2026). Username=password
 * sama -> satu "Kode Voucher"; beda -> dua baris. Gagal gambar
 * -> fallback wa.me teks persis perilaku sebelumnya.
 */
object VoucherWaShare {

    fun message(code: String, pass: String, profile: String,
        validity: String, price: String, agentName: String): String =
        buildString {
            append("🎫 *VOUCHER HOTSPOT INTERNET*\n\n")
            if (profile.isNotBlank()) append("📦 *Paket:* $profile\n")
            if (validity.isNotBlank()) append("⏱️ *Masa Aktif:* $validity\n")
            if (pass.isBlank() || pass == code) {
                append("🎫 *Kode Voucher:* `$code`\n")
            } else {
                append("👤 *Nama pengguna:* `$code`\n")
                append("🔑 *Kata sandi:* `$pass`\n")
            }
            if (price.isNotBlank()) append("💰 *Harga:* $price\n")
            append("\n📶 *WiFi (SSID):* gobes.net.wifi.id\n")
            append("Cara login: sambungkan HP ke WiFi *gobes.net.wifi.id*, " +
                "buka halaman login hotspot, lalu masukkan kode voucher di atas.\n\n")
            append("Simpan voucher ini untuk masuk di WiFi. " +
                "Terima kasih telah membeli di Agen " +
                agentName.ifBlank { "Resmi" } + ".")
        }

    private fun profileColor(profile: String): Int = when {
        profile.contains("7-Jam", true) || profile.contains("7 Jam", true) ->
            Color.parseColor("#000000")
        profile.contains("13", true) -> Color.parseColor("#800080")
        profile.contains("1-Hari", true) || profile.contains("1 Hari", true) ->
            Color.parseColor("#0B4FA2")
        profile.contains("2-Hari", true) || profile.contains("2 Hari", true) ->
            Color.parseColor("#137333")
        profile.contains("7-Hari", true) || profile.contains("7 Hari", true) ->
            Color.parseColor("#B42318")
        else -> Color.parseColor("#000000")
    }

    fun bitmap(code: String, pass: String, profile: String,
        validity: String, price: String): Bitmap {
        val w = 900; val h = 560
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val cv = Canvas(bmp)
        val color = profileColor(profile)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.color = Color.WHITE; cv.drawRect(0f, 0f, w.toFloat(), h.toFloat(), paint)
        paint.color = color
        cv.drawRect(0f, 0f, w.toFloat(), 105f, paint)
        cv.drawRect(0f, 0f, w.toFloat(), 8f, paint)
        cv.drawRect(0f, h - 8f, w.toFloat(), h.toFloat(), paint)
        cv.drawRect(0f, 0f, 8f, h.toFloat(), paint)
        cv.drawRect(w - 8f, 0f, w.toFloat(), h.toFloat(), paint)
        paint.color = Color.WHITE; paint.textSize = 44f
        paint.typeface = android.graphics.Typeface.DEFAULT_BOLD
        cv.drawText("GOBES NET", 45f, 68f, paint)
        if (profile.isNotBlank()) {
            val t = profile.uppercase()
            cv.drawText(t, w - 45f - paint.measureText(t), 68f, paint)
        }
        paint.color = Color.BLACK; paint.textSize = 34f
        cv.drawText("VOUCHER HOTSPOT INTERNET", 45f, 160f, paint)
        val creds = if (pass.isBlank() || pass == code)
            listOf("Kode Voucher" to code)
        else listOf("Nama pengguna" to code, "Kata sandi" to pass)
        var y = if (creds.size > 1) 205f else 220f
        for ((label, value) in creds) {
            paint.textSize = 32f; paint.typeface = android.graphics.Typeface.DEFAULT
            cv.drawText(label, 45f, y, paint)
            y += 14f
            paint.color = Color.parseColor("#F0F0F0")
            cv.drawRect(45f, y, 520f, y + 72f, paint)
            paint.color = color; paint.style = Paint.Style.STROKE; paint.strokeWidth = 3f
            cv.drawRect(45f, y, 520f, y + 72f, paint)
            paint.style = Paint.Style.FILL; paint.color = Color.BLACK
            paint.textSize = if (value.length <= 10) 54f else 34f
            paint.typeface = android.graphics.Typeface.DEFAULT_BOLD
            cv.drawText(value, 65f, y + 54f, paint)
            y += 108f
        }
        paint.textSize = 32f; paint.typeface = android.graphics.Typeface.DEFAULT
        val meta = listOf(
            if (validity.isNotBlank()) "Masa aktif: $validity" else "",
            if (price.isNotBlank()) "Harga: $price" else "")
            .filter { it.isNotBlank() }.joinToString("  ")
        if (meta.isNotBlank()) cv.drawText(meta, 45f, y + 10f, paint)
        cv.drawText("WiFi: gobes.net.wifi.id", 45f, h - 35f, paint)
        // QR masuk hotspot asli.
        try {
            val payload = "http://gobes.net.wifi.id/login?username=" +
                Uri.encode(code) + "&password=" + Uri.encode(pass.ifBlank { code })
            val matrix = com.google.zxing.qrcode.QRCodeWriter().encode(
                payload, com.google.zxing.BarcodeFormat.QR_CODE, 300, 300)
            paint.color = Color.BLACK
            val cell = 300f / matrix.width
            for (x in 0 until matrix.width) for (yy in 0 until matrix.height)
                if (matrix.get(x, yy))
                    cv.drawRect(560f + x * cell, 140f + yy * cell,
                        560f + (x + 1) * cell, 140f + (yy + 1) * cell, paint)
            paint.textSize = 28f
            cv.drawText("Pindai untuk masuk", 575f, 480f, paint)
        } catch (_: Exception) { }
        return bmp
    }

    /** Gambar+caption ke nomor pembeli; gagal -> wa.me teks lama. */
    fun share(ctx: Context, phone: String, code: String, pass: String,
        profile: String, validity: String, price: String, agentName: String) {
        val msg = SapaanPelanggan.ensure("",
            message(code, pass, profile, validity, price, agentName), "voucher")
        try {
            val file = File(ctx.cacheDir, "voucher-gobesnet.png")
            FileOutputStream(file).use {
                bitmap(code, pass, profile, validity, price)
                    .compress(Bitmap.CompressFormat.PNG, 100, it)
            }
            val uri = FileProvider.getUriForFile(
                ctx, ctx.packageName + ".fileprovider", file)
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = "image/png"
                putExtra(Intent.EXTRA_STREAM, uri)
                putExtra(Intent.EXTRA_TEXT, msg)
                putExtra("jid", "$phone@s.whatsapp.net")
                setPackage("com.whatsapp")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            ctx.startActivity(intent)
        } catch (_: Exception) {
            val intent = Intent(Intent.ACTION_VIEW,
                Uri.parse("https://wa.me/$phone?text=${Uri.encode(msg)}"))
            ctx.startActivity(intent)
        }
    }
}

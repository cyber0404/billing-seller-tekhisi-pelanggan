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

    /** Masa aktif manusia: '7h'/'7 jam (7h)' -> '7 Jam',
     *  '4w' -> '28 Hari'. Cermin humanValidityLabel server. */
    fun humanValidity(validity: String): String {
        val raw = validity.trim()
            .replace(Regex("\\s*\\([^)]*\\)\\s*$"), "").trim()
        if (raw.isBlank() || raw == "-") return ""
        val compact = raw.replace(Regex("\\s+"), "")
        if (Regex("^(\\d+[wdhms])+$", RegexOption.IGNORE_CASE)
                .matches(compact)) {
            val merged = mutableListOf<Pair<Int, String>>()
            for (m in Regex("(\\d+)([wdhms])", RegexOption.IGNORE_CASE)
                    .findAll(compact)) {
                val n = m.groupValues[1].toInt()
                val (label, mult) = when (m.groupValues[2].lowercase()) {
                    "w" -> "Hari" to 7; "d" -> "Hari" to 1
                    "h" -> "Jam" to 1; "m" -> "Menit" to 1
                    else -> "Detik" to 1
                }
                val last = merged.lastOrNull()
                if (last != null && last.second == label)
                    merged[merged.lastIndex] = (last.first + n * mult) to label
                else merged.add((n * mult) to label)
            }
            return merged.joinToString(" ") { "${it.first} ${it.second}" }
        }
        return raw.replace(
            Regex("\\b(jam|hari|menit|detik|minggu)\\b",
                RegexOption.IGNORE_CASE)) {
            it.value.replaceFirstChar { c -> c.uppercase() }
                .let { w -> w.first() + w.drop(1).lowercase() }
        }
    }

    fun message(code: String, pass: String, profile: String,
        validity: String, price: String, agentName: String): String =
        buildString {
            append("🎫 *VOUCHER HOTSPOT INTERNET*\n\n")
            if (profile.isNotBlank()) append("📦 *Paket:* $profile\n")
            if (humanValidity(validity).isNotBlank()) append("⏱️ *Masa Aktif:* ${humanValidity(validity)}\n")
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
        profile.contains("30-Hari", true) || profile.contains("30 Hari", true) ->
            Color.parseColor("#8A5A00") // emas gelap sama cetak fisik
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
        // Masa aktif & harga baris terpisah kolom kiri (maks
        // 475px, QR mulai x=560): Harga tidak mepet/tertutup QR.
        val metaLines = listOf(
            if (humanValidity(validity).isNotBlank())
                "Masa aktif: ${humanValidity(validity)}" else "",
            if (price.isNotBlank()) "Harga: $price" else "")
            .filter { it.isNotBlank() }
        var metaY = y + 10f
        for (line in metaLines) {
            paint.textSize = 32f
            while (paint.measureText(line) > 475f && paint.textSize > 18f)
                paint.textSize -= 2f
            cv.drawText(line, 45f, metaY, paint)
            metaY += 38f
        }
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

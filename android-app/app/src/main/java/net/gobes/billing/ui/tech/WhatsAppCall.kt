package net.gobes.billing.ui.tech

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.ContactsContract
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import java.net.URLEncoder

/**
 * Telepon WhatsApp pelanggan satu klik dari APK teknisi.
 *
 * WhatsApp tidak menyediakan tautan publik untuk langsung menelepon nomor
 * pribadi (wa.me hanya membuka chat; wa.me/call khusus nomor bisnis dengan
 * Calling API). Jalur langsung yang disediakan Android/WhatsApp adalah
 * baris kontak bermimetype voip.call yang dibuat WhatsApp di buku kontak HP.
 * Karena itu:
 *  - izin Kontak + Telepon diminta sekali, hanya saat tombol pertama ditekan;
 *  - nomor pelanggan wajib tersimpan sebagai kontak di HP teknisi dan sudah
 *    tersinkron WhatsApp agar panggilan langsung bisa dimulai;
 *  - bila kontak/izin tidak ada, chat WhatsApp pelanggan dibuka sebagai
 *    cadangan jujur (teknisi ketuk ikon telepon di dalam WhatsApp), bukan
 *    diklaim panggilan sudah berjalan.
 */
object WhatsAppCall {
    private val permissions = arrayOf(
        Manifest.permission.READ_CONTACTS,
        Manifest.permission.CALL_PHONE
    )

    private data class Pending(
        val phone: String,
        val customerName: String,
        val chatMessage: String
    )

    private var pending: Pending? = null

    /** Normalisasi nomor Indonesia ke format internasional digit saja. */
    fun normalize(raw: String?): String? {
        var digits = raw.orEmpty().replace(Regex("[^0-9]"), "")
        digits = when {
            digits.startsWith("62") -> digits
            digits.startsWith("0") -> "62" + digits.substring(1)
            digits.startsWith("8") -> "62$digits"
            else -> digits
        }
        // Nomor WhatsApp Indonesia: 628 + 7..11 digit berikutnya.
        return digits.takeIf { it.matches(Regex("628[0-9]{7,11}")) }
    }

    fun call(
        fragment: Fragment,
        rawPhone: String?,
        customerName: String,
        chatMessage: String,
        requestPermissions: (Array<String>) -> Unit
    ) {
        val phone = normalize(rawPhone)
        if (phone == null) {
            toast(fragment, "Nomor WhatsApp pelanggan tidak tersedia/tidak valid")
            return
        }
        val request = Pending(phone, customerName, chatMessage)
        val missing = permissions.filter {
            ContextCompat.checkSelfPermission(fragment.requireContext(), it) !=
                PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            start(fragment, request)
            return
        }
        pending = request
        // Simpan pending agar selamat dari process death saat dialog
        // izin sistem tampil (callback launcher fragment baru).
        try {
            fragment.requireContext()
                .getSharedPreferences("tech_wa_call", Context.MODE_PRIVATE).edit()
                .putString("phone", request.phone)
                .putString("name", request.customerName)
                .putString("message", request.chatMessage)
                .apply()
        } catch (_: Exception) {}
        AlertDialog.Builder(fragment.requireContext())
            .setTitle("Telepon WhatsApp satu klik")
            .setMessage(
                "Izinkan Kontak dan Telepon sekali saja. Kontak dipakai hanya " +
                    "mencari tombol panggilan WhatsApp nomor pelanggan ini di HP " +
                    "Anda; nomor pelanggan juga perlu tersimpan sebagai kontak " +
                    "agar WhatsApp bisa langsung menelepon."
            )
            .setPositiveButton("Izinkan") { _, _ ->
                requestPermissions(missing.toTypedArray())
            }
            .setNegativeButton("Buka chat saja") { _, _ ->
                pending = null
                clearPersisted(fragment)
                openChat(fragment, request)
            }
            .show()
    }

    /** Dipanggil launcher izin fragment sesudah pengguna menjawab. */
    private fun clearPersisted(fragment: Fragment) {
        try {
            fragment.context?.getSharedPreferences("tech_wa_call", Context.MODE_PRIVATE)
                ?.edit()?.clear()?.apply()
        } catch (_: Exception) {}
    }

    fun onPermissionResult(fragment: Fragment) {
        val restored = pending ?: try {
            val prefs = fragment.context
                ?.getSharedPreferences("tech_wa_call", Context.MODE_PRIVATE)
            val phone = prefs?.getString("phone", "") ?: ""
            if (phone.isBlank()) null else Pending(
                phone,
                prefs?.getString("name", "") ?: "",
                prefs?.getString("message", "") ?: ""
            )
        } catch (_: Exception) { null }
        val request = restored ?: return
        pending = null
        clearPersisted(fragment)
        if (fragment.context == null) return
        val granted = permissions.all {
            ContextCompat.checkSelfPermission(fragment.requireContext(), it) ==
                PackageManager.PERMISSION_GRANTED
        }
        if (granted) {
            start(fragment, request)
        } else {
            toast(
                fragment,
                "Izin belum lengkap, chat WhatsApp dibuka. Ketuk ikon telepon di WhatsApp."
            )
            openChat(fragment, request)
        }
    }

    private fun start(fragment: Fragment, request: Pending) {
        if (tryDirectCall(fragment.requireContext(), request.phone)) return
        toast(
            fragment,
            "Kontak pelanggan belum tersimpan/tersinkron WhatsApp di HP ini. " +
                "Chat dibuka, ketuk ikon telepon di WhatsApp."
        )
        openChat(fragment, request)
    }

    private fun tryDirectCall(context: Context, phone: String): Boolean {
        // WhatsApp biasa dan WhatsApp Business memakai mimetype berbeda.
        val candidates = listOf(
            "vnd.android.cursor.item/vnd.com.whatsapp.voip.call" to "com.whatsapp",
            "vnd.android.cursor.item/vnd.com.whatsapp.w4b.voip.call" to "com.whatsapp.w4b"
        )
        for ((mimeType, packageName) in candidates) {
            val contactDataId = findCallContactDataId(context, mimeType, phone) ?: continue
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(
                    ContentUris.withAppendedId(ContactsContract.Data.CONTENT_URI, contactDataId),
                    mimeType
                )
                setPackage(packageName)
            }
            try {
                context.startActivity(intent)
                return true
            } catch (_: Exception) {
                // Coba WhatsApp Business / cadangan chat di bawah.
            }
        }
        return false
    }

    private fun findCallContactDataId(context: Context, mimeType: String, phone: String): Long? {
        val projection = arrayOf(
            ContactsContract.Data._ID,
            ContactsContract.Data.DATA1
        )
        val selection = "${ContactsContract.Data.MIMETYPE} = ? AND " +
            "${ContactsContract.Data.DATA1} LIKE ?"
        return try {
            context.contentResolver.query(
                ContactsContract.Data.CONTENT_URI,
                projection,
                selection,
                arrayOf(mimeType, "$phone%"),
                null
            )?.use { cursor ->
                while (cursor.moveToNext()) {
                    val data1 = cursor.getString(1).orEmpty()
                    // DATA1 WhatsApp berbentuk 628...@s.whatsapp.net. Cocokkan
                    // nomor utuh agar nomor awalan sama tidak salah telepon.
                    if (data1 == phone || data1.startsWith("$phone@")) {
                        return@use cursor.getLong(0)
                    }
                }
                null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun openChat(fragment: Fragment, request: Pending) {
        try {
            fragment.startActivity(
                Intent(
                    Intent.ACTION_VIEW,
                    Uri.parse(
                        "https://wa.me/${request.phone}?text=" +
                            URLEncoder.encode(request.chatMessage, "UTF-8")
                    )
                )
            )
        } catch (_: Exception) {
            toast(fragment, "Aplikasi WhatsApp tidak ditemukan")
        }
    }

    private fun toast(fragment: Fragment, message: String) {
        fragment.context?.let { Toast.makeText(it, message, Toast.LENGTH_LONG).show() }
    }
}

package net.gobes.billing.util

import android.view.View
import android.view.ViewGroup
import java.util.Collections
import java.util.WeakHashMap

/**
 * Hasil kiriman dialog uang, dibedakan jujur:
 * - SUCCESS: server menyatakan berhasil.
 * - REJECTED: penolakan PASTI (jawaban server terbaca, 4xx selain
 *   409, atau success=false). Server melepas klaim idempotency pada
 *   penolakan pasti, jadi isian BOLEH dibuka lagi untuk diperbaiki
 *   dan retry dialog yang sama tetap memakai kunci yang sama.
 * - UNKNOWN: hasil tak diketahui (timeout/jaringan putus, jawaban
 *   tidak terbaca, 409 sedang diproses/konflik, atau 5xx). Isian
 *   TETAP terkunci; retry wajib kunci + isian yang sama persis agar
 *   tidak dobel.
 */
enum class SubmitOutcome { SUCCESS, REJECTED, UNKNOWN }

object SubmitOutcomeClassifier {
    fun classify(httpCode: Int?, success: Boolean?): SubmitOutcome {
        // success=true tetapi HTTP error = jawaban bertentangan,
        // hasil belum pasti (jangan lepas kunci / nyatakan sukses).
        if (success == true && (httpCode == null || httpCode !in 200..299))
            return SubmitOutcome.UNKNOWN
        if (success == true) return SubmitOutcome.SUCCESS
        // Jawaban tidak sampai / tidak terbaca: belum diketahui.
        if (httpCode == null || success == null) return SubmitOutcome.UNKNOWN
        // 409 = klaim sama sedang jalan / isian berubah terhadap
        // klaim yang masih hidup; 5xx = server bisa saja sudah
        // mencatat sebelum gagal. Keduanya bukan penolakan pasti.
        if (httpCode == 409 || httpCode >= 500) return SubmitOutcome.UNKNOWN
        return SubmitOutcome.REJECTED
    }

    /** Pesan pendamping jujur untuk hasil tak diketahui. */
    const val UNKNOWN_HINT =
        "Hasil belum diketahui. Isian tetap terkunci; tekan Coba Lagi " +
            "dengan kunci yang sama agar tidak dobel, atau periksa daftar dulu."
}

/**
 * Kunci/buka isian dialog: keadaan enabled awal tiap view dicatat
 * saat dikunci, dibuka lagi persis seperti semula (view yang memang
 * nonaktif sejak awal tidak ikut menyala).
 */
object DialogInputs {
    private val savedState: MutableMap<View, Boolean> =
        Collections.synchronizedMap(WeakHashMap())

    fun lock(root: View) {
        if (!savedState.containsKey(root)) savedState[root] = root.isEnabled
        root.isEnabled = false
        if (root is ViewGroup) {
            for (i in 0 until root.childCount) lock(root.getChildAt(i))
        }
    }

    fun unlock(root: View) {
        root.isEnabled = savedState.remove(root) ?: true
        if (root is ViewGroup) {
            for (i in 0 until root.childCount) unlock(root.getChildAt(i))
        }
    }
}

/**
 * Kunci idempotency dialog uang PERSISTEN per akun (semua dialog):
 * proses mati / dialog ditutup sesudah hasil tak diketahui tidak
 * membuat kunci baru yang bisa menggandakan uang. Sidik isian
 * disimpan sebagai hash SHA-256 (password tidak ikut tersimpan).
 * - keyFor: kunci lama bila sidik sama; null bila ada kiriman
 *   belum pasti dengan isian berbeda (pemanggil wajib menolak dan
 *   menyuruh periksa daftar / pakai isian yang sama).
 * - clear: hanya sesudah SUCCESS/REJECTED pasti.
 */
object PendingSubmit {
    private fun hash(fp: String): String =
        java.security.MessageDigest.getInstance("SHA-256")
            .digest(fp.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    /**
     * Scope disimpan sebagai hash SHA-256 scope mentah: path/id
     * panjang tidak bertabrakan (hashCode 32-bit lama bisa
     * mengunci dialog lain) dan tidak bocor ke nama kunci prefs.
     * Kunci lama (scope mentah) tetap dibaca sekali agar kiriman
     * belum pasti dari versi sebelumnya tidak kehilangan kuncinya.
     */
    private fun scopedKey(scope: String): String = "h" + hash(scope).take(40)

    data class Pending(val key: String, val fingerprintHash: String,
        val metadata: org.json.JSONObject?)

    /** Baca kiriman belum pasti tanpa membuat kunci baru. */
    fun peek(scope: String): Pending? {
        val sm = net.gobes.billing.CustomerApplication.sessionManager
        if (!sm.hasValidAccountScope()) return null
        val saved = sm.getPendingSubmit(scopedKey(scope))
            .ifBlank { sm.getPendingSubmit(scope) }
        if (saved.isBlank()) return null
        return try {
            val o = org.json.JSONObject(saved)
            val key = (o.opt("key") as? String)?.trim().orEmpty()
            if (key.isBlank()) null else Pending(key,
                (o.opt("fp") as? String)?.trim().orEmpty(),
                o.optJSONObject("meta"))
        } catch (_: Exception) { null }
    }

    fun fingerprintHash(fingerprint: String): String = hash(fingerprint)

    fun keyFor(scope: String, fingerprint: String, prefix: String,
        metadata: org.json.JSONObject? = null): String? {
        val sm = net.gobes.billing.CustomerApplication.sessionManager
        if (!sm.hasValidAccountScope()) return null
        val storeKey = scopedKey(scope)
        val saved = sm.getPendingSubmit(storeKey)
            .ifBlank { sm.getPendingSubmit(scope) }
        if (saved.isNotBlank()) {
            try {
                val o = org.json.JSONObject(saved)
                val key = (o.opt("key") as? String)?.trim().orEmpty()
                val fp = (o.opt("fp") as? String)?.trim().orEmpty()
                if (key.isNotBlank() && fp == hash(fingerprint)) return key
                if (key.isNotBlank()) return null
                return null // catatan rusak: jangan buat kunci baru
            } catch (_: Exception) { return null }
        }
        val key = prefix + java.util.UUID.randomUUID().toString()
        val record = org.json.JSONObject()
            .put("key", key).put("fp", hash(fingerprint))
            .put("created_at", System.currentTimeMillis())
        if (metadata != null) record.put("meta", metadata)
        sm.savePendingSubmit(storeKey, record.toString())
        // Verifikasi tersimpan sebelum request dikirim; gagal simpan
        // = jangan kirim dengan kunci yang tidak persisten.
        if (sm.getPendingSubmit(storeKey).isBlank()) return null
        return key
    }

    /** Lepas kunci sesudah server membuktikan hasil akhir/belum ada efek. */
    fun clearProven(scope: String) {
        val sm = net.gobes.billing.CustomerApplication.sessionManager
        sm.clearPendingSubmit(scopedKey(scope))
        sm.clearPendingSubmit(scope)
    }

    fun clear(scope: String, outcome: SubmitOutcome) {
        if (outcome != SubmitOutcome.UNKNOWN) {
            val sm = net.gobes.billing.CustomerApplication.sessionManager
            sm.clearPendingSubmit(scopedKey(scope))
            sm.clearPendingSubmit(scope) // sisa kunci versi lama
        }
    }

    const val BLOCKED_HINT =
        "Kiriman sebelumnya hasilnya belum pasti dan isiannya berbeda. " +
            "Periksa daftar/riwayat dulu, atau ulangi dengan isian yang sama persis agar tidak dobel."
}

package net.gobes.billing.util

import android.content.Context
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject

/**
 * Daftar dari server yang jujur: elemen bukan objek dilewati dan
 * dilaporkan, bukan crash (getJSONObject) dan bukan diam-diam
 * hilang. Array hilang/null BUKAN daftar kosong — pemanggil wajib
 * membedakannya (null di sini, bukan JSONArray kosong).
 */
object JsonRows {
    /**
     * Baca body respons TERBATAS (audit 26 #5): HP kentang tidak
     * menelan body raksasa ke RAM (body?.string() tanpa batas).
     * Melewati maxBytes = null (belum terbaca, pemanggil tidak
     * memajukan cursor), bukan potongan JSON yang dikira utuh.
     */
    fun readBounded(input: java.io.InputStream?, maxBytes: Int): String? {
        if (input == null || maxBytes <= 0) return null
        return try {
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var total = 0
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                total += n
                if (total > maxBytes) return null
                out.write(buf, 0, n)
            }
            out.toString("UTF-8")
        } catch (_: Exception) { null }
    }

    fun objects(arr: JSONArray?): Pair<List<JSONObject>, Int> {
        if (arr == null) return emptyList<JSONObject>() to 0
        val out = mutableListOf<JSONObject>()
        var skipped = 0
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i)
            if (o == null) skipped++ else out.add(o)
        }
        return out to skipped
    }

    fun warnSkipped(ctx: Context?, skipped: Int, label: String) {
        if (ctx == null || skipped <= 0) return
        Toast.makeText(
            ctx,
            "⚠️ $skipped baris $label belum terbaca dari server dan tidak ditampilkan. Tarik untuk muat ulang.",
            Toast.LENGTH_LONG
        ).show()
    }

    /**
     * Angka bulat KETAT dari server: hanya Number bulat aman atau
     * string angka polos. Pecahan (150000.9), teks ("150rb"),
     * boolean, dan nilai di luar rentang = null (belum terbaca),
     * tidak dipotong diam-diam oleh optLong/optInt.
     */
    fun strictLong(obj: JSONObject?, key: String): Long? {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null
        return when (val v = obj.opt(key)) {
            is Number -> {
                val d = v.toDouble()
                if (!d.isFinite() || d != Math.floor(d) ||
                    d < -9007199254740991.0 || d > 9007199254740991.0) null
                else d.toLong()
            }
            is String -> v.trim().takeIf { Regex("^-?\\d+$").matches(it) }
                ?.toLongOrNull()
            else -> null
        }
    }

    /** Nominal positif ketat; nol/negatif/pecahan = belum terbaca. */
    fun strictMoney(obj: JSONObject?, key: String): Long? =
        strictLong(obj, key)?.takeIf { it > 0 }

    /** Saldo ketat: nol sah, negatif hanya bila allowNegative. */
    fun strictBalance(obj: JSONObject?, key: String,
                      allowNegative: Boolean = false): Long? =
        strictLong(obj, key)?.takeIf { allowNegative || it >= 0 }

    /** ID ketat dalam rentang Int positif. */
    fun strictId(obj: JSONObject?, key: String): Int? =
        strictLong(obj, key)?.takeIf { it in 1..Int.MAX_VALUE.toLong() }?.toInt()

    /** Hitungan ketat tidak negatif. */
    fun strictCount(obj: JSONObject?, key: String): Long? =
        strictLong(obj, key)?.takeIf { it >= 0 }

    /** Status tagihan dikenal: paid | unpaid | unknown. */
    fun invoiceStatus(obj: JSONObject?, key: String = "status"): String =
        when (clean(obj, key).lowercase()) {
            "paid", "lunas" -> "paid"
            "unpaid", "pending", "overdue" -> "unpaid"
            else -> "unknown"
        }

    /**
     * success server KETAT: hanya Boolean true yang berarti sukses.
     * success=false, 0, "false", hilang, atau tipe lain BUKAN sukses
     * (optBoolean("success", true) melewatkan 0/hilang sebagai sukses).
     */
    fun successTrue(obj: JSONObject?): Boolean =
        obj != null && obj.has("success") && !obj.isNull("success") &&
            obj.opt("success") === true

    /**
     * Sukses POST/DELETE yang jujur: HTTP 2xx DAN success Boolean
     * true. success=true pada HTTP error (proxy/server bertentangan)
     * BUKAN sukses dan tidak boleh memicu toast/struk/reload sukses.
     */
    fun httpSuccess(httpCode: Int, obj: JSONObject?): Boolean =
        httpCode in 200..299 && successTrue(obj)

    /** ok Boolean true ketat (jalur web lama). */
    fun okTrue(obj: JSONObject?): Boolean =
        obj != null && obj.has("ok") && !obj.isNull("ok") &&
            obj.opt("ok") === true

    /** success dinyatakan gagal secara eksplisit (false/0/"false"). */
    fun successFalse(obj: JSONObject?): Boolean {
        if (obj == null || !obj.has("success") || obj.isNull("success")) return false
        return when (val v = obj.opt("success")) {
            is Boolean -> !v
            is Number -> v.toDouble() == 0.0
            is String -> v.trim().equals("false", true) || v.trim() == "0"
            else -> false
        }
    }

    /**
     * Struk tagihan cocok transaksi yang diminta: tipe, ID tagihan,
     * status Lunas, nama, periode, dan nominal numerik ketat wajib
     * sama. Struk transaksi lain tidak boleh dicetak/dinyatakan.
     */
    fun invoiceReceiptMatches(
        receipt: JSONObject?, invoiceId: Int,
        customerName: String, period: String, amount: Long?
    ): Boolean {
        if (receipt == null || invoiceId <= 0) return false
        if (clean(receipt, "type") != "invoice") return false
        if (strictId(receipt, "invoiceId") != invoiceId) return false
        if (!clean(receipt, "status").equals("Lunas", true)) return false
        fun norm(v: String) = v.trim().replace(Regex("\\s+"), " ").lowercase()
        if (norm(clean(receipt, "customerName")) != norm(customerName) ||
            norm(customerName).isEmpty()) return false
        // Periode APK "1/2027", struk server "Januari 2027" (+
        // periodMonth/periodYear numerik): samakan sebagai
        // (bulan, tahun), bukan teks persis — dulu selalu tidak
        // cocok sehingga Bayar & Cetak menolak hasil lunas dan
        // kunci idempotency tidak pernah dilepas.
        fun parsePeriod(v: String): Pair<Int, Int>? {
            val s = norm(v)
            Regex("^(\\d{1,2})/(\\d{4})$").matchEntire(s)?.let {
                val m = it.groupValues[1].toInt()
                val y = it.groupValues[2].toInt()
                return if (m in 1..12 && y in 2000..2100) m to y else null
            }
            val months = listOf("januari", "februari", "maret", "april",
                "mei", "juni", "juli", "agustus", "september",
                "oktober", "november", "desember")
            Regex("^([a-z]+) (\\d{4})$").matchEntire(s)?.let {
                val m = months.indexOf(it.groupValues[1]) + 1
                val y = it.groupValues[2].toInt()
                return if (m in 1..12 && y in 2000..2100) m to y else null
            }
            return null
        }
        val expectedPeriod = parsePeriod(period) ?: return false
        val rm = strictLong(receipt, "periodMonth")
        val ry = strictLong(receipt, "periodYear")
        val receiptPeriod = if (rm != null && ry != null &&
            rm in 1..12 && ry in 2000..2100) rm.toInt() to ry.toInt()
            else parsePeriod(clean(receipt, "period")) ?: return false
        if (receiptPeriod != expectedPeriod) return false
        val receiptAmount = strictMoney(receipt, "amount") ?: return false
        if (amount != null && receiptAmount != amount) return false
        return true
    }

    /** Boolean server ketat: hanya Boolean asli, bukan "true"/1. */
    fun strictBoolean(obj: JSONObject?, key: String): Boolean? =
        if (obj == null || !obj.has(key) || obj.isNull(key)) null
        else obj.opt(key) as? Boolean

    /** String bersih: hanya String asli server. Angka/boolean/
     * objek/array TIDAK diubah jadi teks karangan ("{...}", "true",
     * "123" untuk nama) — hilang/null/"null"/"undefined" = "". */
    fun clean(obj: JSONObject?, key: String): String {
        if (obj == null || obj.isNull(key)) return ""
        val t = (obj.opt(key) as? String)?.trim() ?: return ""
        if (t.equals("null", true) || t.equals("undefined", true) ||
            t.equals("NaN", true) || t == "-") return ""
        // Pesan server (message/error) selalu disaring sebelum
        // tampil di toast/teks; field data lain tidak disentuh.
        return if (key == "message" || key == "error")
            serverToastText(t, "") else t
    }

    /**
     * Pesan server untuk toast: disaring agar null/undefined/NaN,
     * JSON mentah, HTML, SQL/stack trace, dan rahasia
     * (token/password/secret) tidak pernah tampil ke pengguna.
     * Pesan wajar Bahasa Indonesia diteruskan apa adanya
     * (dipotong 240 karakter agar toast terbaca).
     */
    fun serverToastText(raw: String?, fallback: String): String {
        val t = raw?.trim().orEmpty()
            .replace(Regex("[\\u0000-\\u001F\\u007F]"), " ")
            .replace(Regex("\\s+"), " ").trim()
        if (t.isEmpty() || t.equals("null", true) ||
            t.equals("undefined", true) || t.equals("NaN", true) ||
            t == "-" || t.startsWith("{") || t.startsWith("[") ||
            t.startsWith("<")) return fallback
        val lower = t.lowercase()
        val banned = listOf(
            "sqlite", "sqlstate", "syntax error", "stack trace",
            "traceback", "exception:", "error:", "econnrefused",
            "enotfound", "etimedout", "token=", "password=",
            "secret=", "bearer ", "authorization:", "node_modules",
            ".js:", "at object.", "at async", "undefined is not",
            "cannot read propert", "is not a function")
        if (banned.any { lower.contains(it) }) return fallback
        return if (t.length > 240) t.take(237).trimEnd() + "…" else t
    }

    /** Pesan server dari JSON (message/error) siap toast. */
    fun serverMessage(obj: JSONObject?, fallback: String): String {
        val raw = clean(obj, "message").ifBlank { clean(obj, "error") }
        return serverToastText(raw, fallback)
    }

    /** Desimal ketat: Number berhingga atau string desimal polos.
     * "1e999"/Infinity/boolean/teks = null. */
    fun strictDouble(obj: JSONObject?, key: String): Double? {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null
        return when (val v = obj.opt(key)) {
            is Number -> v.toDouble().takeIf { it.isFinite() }
            is String -> v.trim()
                .takeIf { Regex("^-?\\d+(\\.\\d+)?$").matches(it) }
                ?.toDoubleOrNull()?.takeIf { it.isFinite() }
            else -> null
        }
    }

    /** Persen ketat 0..100; di luar itu belum terbaca. */
    fun strictPercent(obj: JSONObject?, key: String): Double? =
        strictDouble(obj, key)?.takeIf { it in 0.0..100.0 }

    /** Hitungan ketat dalam rentang Int. */
    fun strictCountInt(obj: JSONObject?, key: String): Int? =
        strictCount(obj, key)?.takeIf { it <= Int.MAX_VALUE.toLong() }?.toInt()

    /** ID ketat Long positif (notifikasi/cursor). */
    fun strictIdLong(obj: JSONObject?, key: String): Long? =
        strictLong(obj, key)?.takeIf { it > 0 }

    /**
     * Status aktif DB ketat: Boolean asli, 1/0 bulat, atau
     * "1"/"0"/"true"/"false". Nilai lain (2, "yes", 1.5, hilang)
     * = null (belum terbaca), TIDAK ditebak aktif/nonaktif oleh
     * optInt("is_active", 1).
     */
    fun activeFlag(obj: JSONObject?, key: String = "is_active"): Boolean? {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null
        return when (val v = obj.opt(key)) {
            is Boolean -> v
            is Number -> when (strictLong(obj, key)) {
                1L -> true; 0L -> false; else -> null
            }
            is String -> when (v.trim().lowercase()) {
                // Satu definisi token boolean legacy dengan server
                // (utils/moneyStatus.js parseMoneyBoolean).
                "1", "true", "on", "yes", "ya", "aktif" -> true
                "0", "false", "off", "no", "tidak", "nonaktif" -> false
                else -> null
            }
            else -> null
        }
    }

    /** Koordinat sah berpasangan; (0,0)/di luar rentang = null. */
    fun strictCoordinate(obj: JSONObject?, latKey: String = "lat",
                         lngKey: String = "lng"): Pair<Double, Double>? {
        val lat = strictDouble(obj, latKey) ?: return null
        val lng = strictDouble(obj, lngKey) ?: return null
        if (lat !in -90.0..90.0 || lng !in -180.0..180.0 ||
            (lat == 0.0 && lng == 0.0)) return null
        return lat to lng
    }

    /** Meta pagination server: {total,returned,truncated,limit}
     * di meta/pagination (root atau data), atau totalCount lama. */
    data class PageMeta(val total: Long?, val returned: Long?,
                        val truncated: Boolean?, val limit: Long?)

    fun pageMeta(vararg objs: JSONObject?): PageMeta? {
        for (o in objs) {
            if (o == null) continue
            for (src in listOf(o.optJSONObject("meta"),
                               o.optJSONObject("pagination"), o)) {
                if (src == null) continue
                // "total" polos hanya di meta/pagination: di objek
                // data ia bisa berarti total uang, bukan total baris.
                val total = (if (src !== o) strictCount(src, "total") else null)
                    ?: strictCount(src, "totalCount")
                    ?: strictCount(src, "filteredCount")
                val returned = strictCount(src, "returned")
                    ?: strictCount(src, "returnedCount")
                val truncated = strictBoolean(src, "truncated")
                    ?: strictBoolean(src, "partial")
                    ?: strictBoolean(src, "hasMore")
                val limit = strictCount(src, "limit")
                    ?: strictCount(src, "pageSize")
                if (total != null || returned != null ||
                    truncated != null || limit != null)
                    return PageMeta(total, returned, truncated, limit)
            }
        }
        return null
    }

    /**
     * Label pagination jujur, atau null bila daftar terbukti utuh.
     * Meta belum ada + jumlah == limit server yang dikenal =
     * "mungkin sebagian", bukan klaim lengkap.
     */
    fun pageLabel(shown: Int, meta: PageMeta?,
                  knownLimit: Int? = null): String? {
        val total = meta?.total
        if (total != null && total > shown)
            return "Menampilkan $shown dari $total (sebagian); " +
                "yang lebih lama/lainnya tidak ikut daftar ini."
        if (meta?.truncated == true)
            return "Menampilkan $shown (sebagian); " +
                "yang lebih lama/lainnya tidak ikut daftar ini."
        // Terbukti utuh hanya bila total <= tampil atau server
        // tegas truncated=false. Meta ADA tetapi tak lengkap
        // (mis. hanya limit, tanpa total/truncated) BUKAN bukti
        // utuh: jumlah mencapai limit dikenal = mungkin sebagian.
        val provenComplete = (total != null && total <= shown) ||
            meta?.truncated == false
        val effectiveLimit = knownLimit?.toLong() ?: meta?.limit
        if (!provenComplete && effectiveLimit != null &&
            effectiveLimit > 0 && shown >= effectiveLimit)
            return "Menampilkan $shown (mungkin sebagian; server " +
                "membatasi daftar ini). Persempit pencarian bila belum ketemu."
        return null
    }

    /** Status server -> label Indonesia; asing/hilang = belum
     * terbaca, TIDAK tampil Inggris mentah ke pengguna. */
    fun statusLabelId(raw: String?): String =
        when (raw?.trim()?.lowercase()) {
            "pending", "waiting", "queued" -> "Menunggu"
            "processing", "in_progress", "process" -> "Sedang diproses"
            "approved", "approve" -> "Disetujui"
            "rejected", "reject" -> "Ditolak"
            "success", "succeeded", "completed", "complete", "done" -> "Berhasil"
            "failed", "failure", "error" -> "Gagal"
            "paid", "lunas" -> "Lunas"
            "fulfilling" -> "Sedang dibuat"
            "fulfilled" -> "Voucher siap"
            "unpaid", "overdue" -> "Belum bayar"
            "cancelled", "canceled", "cancel" -> "Dibatalkan"
            "refunded", "refund" -> "Dikembalikan"
            "open", "connected", "active", "aktif" -> "Terhubung"
            "closed", "close", "disconnected", "inactive", "nonaktif" -> "Terputus"
            "connecting" -> "Menyambung"
            "qr", "scan_qr", "waiting_qr" -> "Menunggu pindai QR"
            "logged_out", "logout" -> "Keluar dari sesi"
            "resolved", "selesai" -> "Selesai"
            "assigned" -> "Ditugaskan"
            "suspended", "isolated" -> "Terisolir"
            "deferred", "ditangguhkan" -> "Ditangguhkan"
            else -> "status belum terbaca"
        }
}

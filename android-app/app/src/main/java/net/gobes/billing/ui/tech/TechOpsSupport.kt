package net.gobes.billing.ui.tech

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import android.media.ExifInterface
import android.util.Base64
import net.gobes.billing.CustomerApplication
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max

private fun JSONObject.strictStr(key: String): String =
    (opt(key) as? String)?.trim().orEmpty()

/** Hasil HTTP jujur: code 0 = tidak terhubung sama sekali (offline/timeout). */
data class TechApiResult(val code: Int, val json: JSONObject?, val error: String = "") {
    // success wajib eksplisit true; HTTP 200 tanpa success bukan sukses.
    val ok: Boolean get() = code in 200..299 && net.gobes.billing.util.JsonRows.successTrue(json)
    val notImplemented: Boolean get() = code == 404 || code == 501
    val message: String
        // v188: pesan server lewat penyaring manusiawi yang sama
        // (SQL/MikroTik/exception mentah tidak tampil ke teknisi).
        get() = json?.let {
                net.gobes.billing.util.JsonRows.serverToastText(
                        net.gobes.billing.util.JsonRows.clean(it, "message"), "") }
            ?.takeIf { it.isNotBlank() }
            ?: error.takeIf { it.isNotBlank() && !it.equals("null", true) }
            ?: if (code == 0) "Tidak terhubung ke server" else "Server menjawab HTTP $code"
}

/**
 * Klien API teknisi nyata: prefix /api/customer/app/tech/... (routes/customerAPI.js).
 * Foto besar dikirim multipart (parser JSON server dibatasi 1 MB), bukan base64.
 */
object TechOpsApi {
    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .followRedirects(false).followSslRedirects(false)
        // v187: preset LAN/ZeroTier gagal jaringan -> sekali lewat
        // www (server yang sama). GET selalu aman diulang; POST
        // hanya jalur idempotent: sync antrean (clientOpId),
        // absen (clientRequestId), lokasi GPS, darurat massal
        // (clientRequestId). POST lain tidak dialihkan agar tidak
        // dobel (mis. reboot modem, buat tiket).
        .addInterceptor(
            net.gobes.billing.data.pref.WwwFallback.interceptor { req ->
                val path = req.url.encodedPath
                req.method == "GET" ||
                    path.endsWith("/tech/sync") ||
                    path.contains("/tech/attendance/") ||
                    path.endsWith("/tech/location") ||
                    path.endsWith("/tech/location/stop") ||
                    path.endsWith("/tech/emergency")
            })
        .build()

    fun baseUrl(): String =
        CustomerApplication.sessionManager.getServerBaseUrl().trimEnd('/')

    private fun request(path: String): Request.Builder =
        request(path, baseUrl(), CustomerApplication.sessionManager.getAuthToken())

    private fun request(path: String, base: String, token: String): Request.Builder =
        Request.Builder()
            .url(base.trimEnd('/') + path)
            .addHeader("Authorization", "Bearer " + token)
            .addHeader("Accept", "application/json")

    /** Panggil dari Dispatchers.IO. */
    fun get(path: String): TechApiResult {
        val base = baseUrl()
        return execute(request(path, base,
            CustomerApplication.sessionManager.getAuthToken()).build(), base)
    }

    /** Panggil dari Dispatchers.IO. */
    fun post(path: String, body: JSONObject): TechApiResult =
        post(path, body, baseUrl(), CustomerApplication.sessionManager.getAuthToken())

    /** Varian snapshot scope+token antrean SPK (audit 13 #17). */
    fun post(path: String, body: JSONObject, base: String, token: String): TechApiResult =
        execute(request(path, base, token)
            .post(body.toString().toRequestBody("application/json".toMediaType()))
            .build(), base)

    /** Multipart: field teks + berkas foto bukti. Panggil dari IO. */
    fun postMultipart(
        path: String,
        fields: Map<String, String>,
        files: Map<String, File>
    ): TechApiResult = postMultipart(path, fields, files, baseUrl(),
        CustomerApplication.sessionManager.getAuthToken())

    fun postMultipart(
        path: String,
        fields: Map<String, String>,
        files: Map<String, File>,
        base: String, token: String
    ): TechApiResult {
        // Berkas yang dirujuk payload tetapi hilang/kosong di HP TIDAK
        // boleh diam-diam dibuang: server bisa menyatakan sukses tanpa
        // foto bukti. Gagal jujur (code -1) agar antrean tetap utuh.
        val missing = files.entries.filter { !it.value.exists() || it.value.length() <= 0L }
        if (missing.isNotEmpty()) {
            return TechApiResult(
                -1, null,
                "Berkas bukti hilang/kosong di HP: " +
                    missing.joinToString(", ") { it.key } +
                    ". Ambil ulang foto bukti lalu kirim lagi."
            )
        }
        val builder = MultipartBody.Builder().setType(MultipartBody.FORM)
        fields.forEach { (k, v) -> builder.addFormDataPart(k, v) }
        files.forEach { (field, file) ->
            val type = if (file.name.endsWith(".png", true)) "image/png" else "image/jpeg"
            builder.addFormDataPart(field, file.name, file.asRequestBody(type.toMediaType()))
        }
        return execute(request(path, base, token).post(builder.build()).build(), base)
    }

    private fun execute(req: Request, expectedBase: String): TechApiResult {
        if (expectedBase.isBlank()) return TechApiResult(0, null, "Alamat server belum diatur")
        // Kredensial hanya ke origin snapshot request.
        val expectedHost = try {
            java.net.URI(expectedBase).host?.lowercase()
        } catch (_: Exception) { null }
        if (expectedHost.isNullOrBlank() ||
            req.url.host.lowercase() != expectedHost) {
            return TechApiResult(0, null, "Alamat server tidak cocok dengan sesi")
        }
        return try {
            client.newCall(req).execute().use { resp ->
                // Body dibatasi 2 MB: jawaban raksasa tidak OOM.
                var truncated = false
                val text = resp.body?.byteStream()?.use { input ->
                    val out = ByteArrayOutputStream()
                    val buf = ByteArray(16 * 1024)
                    var total = 0
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        total += n
                        if (total > 2 * 1024 * 1024) { truncated = true; break }
                        out.write(buf, 0, n)
                    }
                    out.toString(Charsets.UTF_8.name())
                }.orEmpty()
                if (truncated) return TechApiResult(resp.code, null,
                    "Jawaban server terlalu besar; antrean ditahan")
                val json = try {
                    if (text.isBlank()) null else JSONObject(text)
                } catch (_: Exception) {
                    null
                }
                TechApiResult(resp.code, json, if (json == null && text.isNotBlank()) "Jawaban server bukan JSON" else "")
            }
        } catch (e: Exception) {
            TechApiResult(0, null, "Koneksi ke server gagal. Periksa jaringan lalu coba lagi.")
        }
    }

    /** Unduh streaming speedtest; (byte terbaca, milidetik, http code). Panggil dari IO. */
    fun downloadMeasure(path: String, maxMillis: Long): Triple<Long, Long, Int> {
        val base = baseUrl()
        val token = CustomerApplication.sessionManager.getAuthToken()
        if (base.isBlank()) return Triple(0L, 0L, 0)
        val start = System.currentTimeMillis()
        return try {
            client.newCall(request(path, base, token).build()).execute().use { resp ->
                if (!resp.isSuccessful) return Triple(0L, System.currentTimeMillis() - start, resp.code)
                val input = resp.body?.byteStream() ?: return Triple(0L, 0L, resp.code)
                val buffer = ByteArray(32 * 1024)
                var total = 0L
                while (System.currentTimeMillis() - start < maxMillis) {
                    val read = input.read(buffer)
                    if (read <= 0) break
                    total += read
                }
                Triple(total, max(1L, System.currentTimeMillis() - start), resp.code)
            }
        } catch (_: Exception) {
            Triple(0L, max(1L, System.currentTimeMillis() - start), 0)
        }
    }

    /** Unggah multipart field "file" untuk speedtest; (byte, milidetik, http code). IO. */
    fun uploadMeasure(path: String, bytes: Int): Triple<Long, Long, Int> {
        val base = baseUrl()
        val token = CustomerApplication.sessionManager.getAuthToken()
        if (base.isBlank()) return Triple(0L, 0L, 0)
        val safeBytes = bytes.coerceIn(1, 5 * 1024 * 1024)
        val payload = ByteArray(safeBytes)
        SecureRandom().nextBytes(payload)
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart(
                "file", "speedtest.bin",
                payload.toRequestBody("application/octet-stream".toMediaType())
            )
            .build()
        val start = System.currentTimeMillis()
        return try {
            client.newCall(request(path, base, token).post(body).build()).execute().use { resp ->
                resp.body?.byteStream()?.use { input ->
                    val buf = ByteArray(8192); var total = 0
                    while (total <= 64 * 1024) {
                        val n = input.read(buf); if (n <= 0) break; total += n
                    }
                }
                if (resp.isSuccessful) Triple(safeBytes.toLong(), max(1L, System.currentTimeMillis() - start), resp.code)
                else Triple(0L, max(1L, System.currentTimeMillis() - start), resp.code)
            }
        } catch (_: Exception) {
            Triple(0L, max(1L, System.currentTimeMillis() - start), 0)
        }
    }
}

/**
 * Penyimpanan lokal Teknisi Lengkap: antrean offline idempotent, cache,
 * jadwal lokal, perjalanan/timer, daftar lokal, hemat baterai.
 *
 * Antrean v2: tiap entri = satu operasi sync server
 * (POST /api/customer/app/tech/sync, clientOpId unik) atau kiriman langsung
 * ber-clientRequestId (darurat massal). Foto bukti disimpan sebagai
 * berkas di filesDir, BUKAN base64 di SharedPreferences, lalu dikirim
 * multipart dengan rujukan payload.beforePhotoField/afterPhotoField
 * sesuai kontrak server (signatureField hanya antrean aplikasi lama).
 * Entri hanya dihapus bila server
 * menyatakan ok (termasuk duplicate:true); gagal = tetap antre + lastError.
 */
class TechOpsStore(context: Context) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences("tech_ops", Context.MODE_PRIVATE)
    private val queueDir = File(appContext.filesDir, "tech_ops_queue").apply { mkdirs() }

    companion object {
        // Satu kunci untuk semua instance: enqueue/sync/hapus tidak
        // saling menimpa antrean (race antar coroutine/fragment).
        private val queueLock = java.util.concurrent.locks.ReentrantLock()
        // Sync juga global: dua instance store tidak boleh mengirim
        // antrean yang sama bersamaan (dobel kirim).
        private val syncing = AtomicBoolean(false)
    }

    /** Antrean ter-scope akun+server+role; akun lain tidak mewarisi. */
    private fun queueKey(scope: String =
        CustomerApplication.sessionManager.accountScopeKey()): String =
        "queue_" + scope

    var batterySaver: Boolean
        get() = prefs.getBoolean("battery_saver", false)
        set(value) = prefs.edit().putBoolean("battery_saver", value).apply()

    // Cache ter-scope akun+server: akun lain di HP sama tidak membaca
    // dashboard/stok akun sebelumnya.
    private fun cacheKey(key: String): String =
        "cache_" + CustomerApplication.sessionManager.accountScopeKey() + "_" + key
    fun cache(key: String): String = prefs.getString(cacheKey(key), "") ?: ""
    fun putCache(key: String, value: String): Boolean =
        prefs.edit().putString(cacheKey(key), value.take(500_000))
            .putLong(cacheKey(key) + "_at", System.currentTimeMillis()).commit()
    fun cacheTime(key: String): Long = prefs.getLong(cacheKey(key) + "_at", 0L)

    fun queue(scope: String =
        CustomerApplication.sessionManager.accountScopeKey()): JSONArray {
        queueLock.lock()
        try {
            migrateLegacyQueueLocked(scope)
            val raw = prefs.getString(queueKey(scope), "[]") ?: "[]"
            return try {
                JSONArray(raw)
            } catch (_: Exception) {
                // Antrean rusak JANGAN ditimpa kosong: salinan mentah
                // disimpan commit (kunci unik per isi agar salinan
                // rusak berikutnya tidak menimpa yang lama), dan
                // penanda rusak DITAMPILKAN di kartu antrean sampai
                // teknisi menghapusnya manual sesudah memeriksa.
                if (raw.isBlank() || raw == "[]") return JSONArray()
                val hash = java.security.MessageDigest.getInstance("SHA-256")
                    .digest(raw.toByteArray(Charsets.UTF_8))
                    .take(6).joinToString("") { "%02x".format(it) }
                val marker = JSONArray().put(JSONObject()
                    .put("clientOpId", "corrupt-queue-$hash")
                    .put("label", "⚠️ Antrean terputus rusak tersimpan di HP")
                    .put("type", "corrupt_queue")
                    .put("ticketId", 0)
                    .put("payload", "{}")
                    .put("createdAt", System.currentTimeMillis())
                    .put("attempts", 0)
                    .put("blocked", true)
                    .put("lastError",
                        "Data antrean rusak tidak bisa dibaca dan TIDAK ditimpa; " +
                            "salinannya disimpan di HP. Periksa kiriman lapangan, " +
                            "lalu hapus penanda ini manual bila sudah aman.")
                    .put("dedupeKey", "corrupt-queue-$hash")
                    .put("accountScope", scope))
                // Raw korup dipertahankan di backup hash+umum; kunci
                // utama diganti penanda agar enqueue/sync berikutnya
                // tidak menimpa raw diam-diam.
                val editor = prefs.edit()
                    .putString(queueKey(scope) + "_corrupt_backup_$hash", raw.take(500_000))
                    .putString(queueKey(scope) + "_corrupt_backup", raw.take(500_000))
                    .putString(queueKey(scope), marker.toString())
                val backups = prefs.all.keys.filter {
                    it.startsWith(queueKey(scope) + "_corrupt_backup_")
                }
                if (backups.size >= 3) backups.take(backups.size - 2)
                    .forEach { editor.remove(it) }
                if (!editor.commit()) {
                    android.util.Log.w("TechOpsStore", "Cadangan antrean korup gagal disimpan")
                }
                marker
            }
        } finally { queueLock.unlock() }
    }

    /**
     * Antrean lama tanpa scope diadopsi SEKALI ke akun yang sedang login
     * (perangkat yang sama, agar kiriman lapangan tidak hilang), sesudah
     * itu selalu ter-scope. Kunci lama dihapus agar tidak diadopsi lagi
     * oleh akun berikutnya.
     */
    private fun migrateLegacyQueueLocked(scope: String) {
        val legacy = prefs.getString("queue", null) ?: return
        val editor = prefs.edit().remove("queue")
        if (legacy.isNotBlank() && legacy != "[]") {
            try {
                val merged = JSONArray(prefs.getString(queueKey(scope), "[]") ?: "[]")
                val ids = (0 until merged.length())
                    .mapNotNull { merged.optJSONObject(it)?.strictStr("clientOpId") }.toSet()
                val old = JSONArray(legacy)
                val unclaimed = JSONArray()
                val me = CustomerApplication.sessionManager.getCustomerId().toLong()
                for (i in 0 until old.length()) {
                    val item = old.optJSONObject(i) ?: continue
                    // Adopsi hanya pemilik TERBUKTI (audit 13 #21):
                    // accountScope sama, atau employee/tech id sama sesi.
                    val payload = parsePayload(item)
                    val ownerIds = listOf("employeeId", "technicianId", "techId")
                        .mapNotNull { net.gobes.billing.util.JsonRows.strictIdLong(payload, it) }
                        .distinct()
                    // Owner bertentangan = tidak terbukti (audit 15).
                    val proven = item.strictStr("accountScope") == scope ||
                        (me > 0 && ownerIds.size == 1 && ownerIds.first() == me)
                    if (!proven) { unclaimed.put(item); continue }
                    if (item.strictStr("clientOpId") !in ids) {
                        item.put("accountScope", scope)
                        merged.put(item)
                    }
                }
                editor.putString(queueKey(scope), merged.toString())
                if (unclaimed.length() > 0) {
                    // Backup lama DIGABUNG (dedupe clientOpId/isi),
                    // tidak ditimpa migrasi berikutnya.
                    val priorRaw = prefs.getString("queue_legacy_unclaimed_backup", "[]") ?: "[]"
                    val prior = try { JSONArray(priorRaw) } catch (_: Exception) {
                        editor.putString("queue_legacy_unclaimed_corrupt", priorRaw.take(500_000))
                        JSONArray()
                    }
                    val seen = (0 until prior.length()).mapNotNull {
                        prior.optJSONObject(it)?.strictStr("clientOpId")
                            ?.takeIf { id -> id.isNotEmpty() } }.toMutableSet()
                    for (i in 0 until unclaimed.length()) {
                        val it2 = unclaimed.optJSONObject(i) ?: continue
                        val id = it2.strictStr("clientOpId")
                        if (id.isEmpty() || seen.add(id)) prior.put(it2)
                    }
                    editor.putString("queue_legacy_unclaimed_backup", prior.toString())
                        .putLong("queue_legacy_unclaimed_at", System.currentTimeMillis())
                }
            } catch (_: Exception) {
                editor.putString(queueKey(scope) + "_legacy_backup", legacy.take(500_000))
            }
        }
        if (!editor.commit()) {
            android.util.Log.w("TechOpsStore", "Migrasi antrean lama gagal disimpan")
        }
    }

    /** @return true bila commit benar-benar tersimpan. */
    private fun saveQueue(q: JSONArray, scope: String =
        CustomerApplication.sessionManager.accountScopeKey()): Boolean =
        prefs.edit().putString(queueKey(scope), q.toString()).commit()

    /**
     * Kunci anti-dobel: selesai tiket yang sama, darurat yang sama, dan
     * chat dengan isi sama tidak masuk antrean dua kali (klik dobel /
     * render ulang). ID klien & cap waktu diabaikan.
     */
    /** Sidik isi ternormalisasi + hash berkas (audit 16 #6).
     * ID klien stabil/waktu/GPS sesaat diabaikan sama seperti
     * dedupe; isi yang diperbaiki menghasilkan sidik berbeda. */
    private fun contentFingerprint(
        payload: JSONObject, files: Map<String, ByteArray>
    ): String {
        val seed = normalizedPayload(payload) + ":files[" +
            files.entries.sortedBy { it.key }.joinToString(",") { (field, bytes) ->
                field + ":" + java.security.MessageDigest
                    .getInstance("SHA-256").digest(bytes)
                    .joinToString("") { "%02x".format(it) }
            } + "]"
        return java.security.MessageDigest.getInstance("SHA-256")
            .digest(seed.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    }

    private fun normalizedPayload(payload: JSONObject): String {
        fun norm(value: Any?): String = when (value) {
            is JSONObject -> {
                val skip = setOf(
                    "clientOpId", "clientMessageId", "clientRequestId",
                    "clientEventId", "clientReportId", "clientTicketId",
                    "clientStockReportId", "clientTransferId", "clientRef",
                    "createdAt", "clientCreatedAt", "timestamp", "at",
                    "latitude", "longitude", "lat", "lng", "accuracy",
                    "beforePhotoField", "afterPhotoField", "signatureField",
                    "stockPhotoField", "beforeClientPhotoId",
                    "afterClientPhotoId", "rxClientPhotoId",
                    "speedtestClientPhotoId", "beforePhotoMeta",
                    "afterPhotoMeta", "rxScreenshotMeta",
                    "speedtestScreenshotMeta", "stockPhotoMeta"
                )
                val keys = mutableListOf<String>()
                value.keys().forEach { if (it !in skip) keys.add(it) }
                keys.sorted().joinToString(",", "{", "}") { k ->
                    JSONObject.quote(k) + ":" + norm(value.opt(k))
                }
            }
            is JSONArray -> (0 until value.length())
                .joinToString(",", "[", "]") { norm(value.opt(it)) }
            is String -> JSONObject.quote(value.trim())
            else -> value?.toString() ?: "null"
        }
        return norm(payload)
    }

    private fun dedupeKey(
        type: String, ticketId: Int, payload: JSONObject,
        files: Map<String, ByteArray> = emptyMap()
    ): String {
        fun norm(value: Any?): String =
            if (value is JSONObject) normalizedPayload(value)
            else value?.toString() ?: "null"
        // ID klien stabil = identitas operasi (semua tipe).
        val stableIdKeys = listOf(
            "clientMessageId", "clientEventId", "clientReportId",
            "clientTicketId", "clientStockReportId", "clientTransferId",
            "clientRef", "clientRequestId")
        for (k in stableIdKeys) {
            val v = (payload.opt(k) as? String)?.trim().orEmpty()
            if (v.isNotEmpty()) {
                // Audit 16 #6: selesai tiket dedupe WAJIB memuat
                // sidik isi; edit sesudah ditolak bukan operasi sama.
                return if (type == "ticket_complete")
                    "op:$type:$ticketId:$k:$v:fp:" +
                        contentFingerprint(payload, files)
                else "op:$type:$ticketId:$k:$v"
            }
        }
        val fileHashAll = files.entries.sortedBy { it.key }
            .joinToString(",") { (field, bytes) ->
                field + ":" + java.security.MessageDigest
                    .getInstance("SHA-256").digest(bytes)
                    .joinToString("") { "%02x".format(it) }
            }
        return when {
            // Selesai tiket sama: isi yang berubah (catatan/bahan/foto
            // baru) adalah kiriman berbeda, bukan dobel; yang persis
            // sama baru dianggap klik dobel.
            type == "ticket_complete" -> {
                // Hash berkas ikut: foto bukti berbeda = kiriman
                // berbeda, foto sama persis = klik dobel.
                val fileHash = files.entries.sortedBy { it.key }
                    .joinToString(",") { (field, bytes) ->
                        field + ":" + java.security.MessageDigest
                            .getInstance("SHA-256").digest(bytes)
                            .joinToString("") { "%02x".format(it) }
                    }
                "complete:$ticketId:" + norm(payload) + ":files[$fileHash]"
            }
            // Chat: id pesan klien adalah identitasnya. Pesan sama yang
            // memang dikirim dua kali tidak boleh tertelan dedupe isi.
            type == "chat_message" || type == "ticket_customer_chat" -> {
                val mid = payload.strictStr("clientMessageId").trim()
                if (mid.isNotEmpty()) "chat:$type:$ticketId:$mid"
                else "chat:$type:$ticketId:" +
                    payload.strictStr("message").trim().lowercase() + ":" +
                    payload.strictStr("clientCreatedAt")
            }
            type == "direct" -> "direct:" + norm(payload)
            // Semua operasi lain: dedupe isi ternormalisasi + hash
            // berkas; operasi sah berulang memakai ID klien stabil
            // berbeda di atas.
            else -> "op:$type:$ticketId:" + norm(payload) + ":files[$fileHashAll]"
        }
    }

    private fun existingQueuedId(key: String?, scope: String =
        CustomerApplication.sessionManager.accountScopeKey()): String? {
        if (key.isNullOrEmpty()) return null
        val q = queue(scope)
        for (i in 0 until q.length()) {
            val item = q.optJSONObject(i) ?: continue
            if (item.strictStr("dedupeKey") == key) return item.strictStr("clientOpId")
        }
        return null
    }

    /**
     * Antrekan operasi sync. [files] = nama field multipart -> byte gambar;
     * payload otomatis diberi rujukan <field>Field bila belum ada
     * (beforePhoto -> beforePhotoField, dst).
     * Mengembalikan clientOpId.
     */
    fun enqueueSync(
        label: String,
        type: String,
        ticketId: Int,
        payload: JSONObject,
        files: Map<String, ByteArray> = emptyMap(),
        // Audit 17 #4: scope snapshot pemanggil (absen yang
        // selesai sesudah ganti akun tetap antre di akun asalnya,
        // bukan akun yang sedang aktif saat enqueue berjalan).
        accountScope: String? = null
    ): String {
        val scopeSnapshot = accountScope?.takeIf { it.isNotBlank() }
            ?: CustomerApplication.sessionManager.accountScopeKey()
        if (payload.toString().length > 512 * 1024) {
            throw IllegalStateException("Kiriman terlalu besar; antrean tidak ditambah.")
        }
        files.forEach { (field, bytes) ->
            if (!field.matches(Regex("[A-Za-z0-9_-]{1,64}")) || bytes.size > 10 * 1024 * 1024) {
                throw IllegalStateException("Berkas bukti tidak valid/terlalu besar.")
            }
        }
        val payloadCopy = JSONObject(payload.toString())
        val fingerprint = contentFingerprint(payloadCopy, files)
        val dedupe = dedupeKey(type, ticketId, payloadCopy, files)
        val stableIdKeys = listOf(
            "clientMessageId", "clientEventId", "clientReportId",
            "clientTicketId", "clientStockReportId", "clientTransferId",
            "clientRef", "clientRequestId")
        queueLock.lock()
        try {
            val q0 = queue(scopeSnapshot)
            // Cari item lama: dedupe persis, atau legacy tiket sama
            // + ID stabil sama (dedupe lama belum memuat sidik isi).
            var existing: JSONObject? = null
            var existingIndex = -1
            for (i in 0 until q0.length()) {
                val item = q0.optJSONObject(i) ?: continue
                if (item.strictStr("dedupeKey") == dedupe) {
                    existing = item; existingIndex = i; break
                }
            }
            if (existing == null && type == "ticket_complete") {
                val myStable = stableIdKeys.mapNotNull { k ->
                    (payloadCopy.opt(k) as? String)?.trim()
                        ?.takeIf { it.isNotEmpty() }?.let { k to it }
                }.toMap()
                if (myStable.isNotEmpty()) {
                    for (i in 0 until q0.length()) {
                        val item = q0.optJSONObject(i) ?: continue
                        if (item.strictStr("type") != type) continue
                        if ((net.gobes.billing.util.JsonRows
                                .strictId(item, "ticketId") ?: 0) != ticketId) continue
                        val oldPayload = parsePayload(item)
                        val sameStable = myStable.any { (k, v) ->
                            (oldPayload.opt(k) as? String)?.trim() == v }
                        if (sameStable) { existing = item; existingIndex = i; break }
                    }
                }
            }
            var replaceIndex = -1
            var oldItem: JSONObject? = null
            if (existing != null) {
                val oldFingerprint = existing.strictStr("contentFingerprint")
                val sameContent = existing.strictStr("dedupeKey") == dedupe ||
                    (oldFingerprint.isNotEmpty() && oldFingerprint == fingerprint)
                if (sameContent) return existing.strictStr("clientOpId")
                if (type != "ticket_complete") return existing.strictStr("clientOpId")
                val blocked = net.gobes.billing.util.JsonRows
                    .strictBoolean(existing, "blocked") == true
                if (!blocked) {
                    // Audit 16 #6: edit tidak ditelan diam-diam.
                    throw IllegalStateException(
                        "Penyelesaian tiket ini masih antre dengan isi " +
                            "sebelumnya. Tunggu sinkron selesai, atau hapus " +
                            "antrean lama di kartu antrean, lalu kirim lagi.")
                }
                // Blocked + isi berubah: ganti atomik di posisi sama.
                replaceIndex = existingIndex
                oldItem = existing
                // Rotasi ID stabil: server tidak menganggap kiriman
                // perbaikan duplicate operasi yang ditolak.
                for (k in stableIdKeys) {
                    if ((payloadCopy.opt(k) as? String)?.isNotBlank() == true)
                        payloadCopy.put(k, UUID.randomUUID().toString())
                }
            }
            if (replaceIndex < 0 && q0.length() >= 500) {
                throw IllegalStateException("Antrean terputus penuh (500). Sinkronkan dulu.")
            }
            val clientOpId = UUID.randomUUID().toString()
            val fileNames = JSONObject()
            try {
                files.forEach { (field, bytes) ->
                    val ext = if (bytes.size > 4 && bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte()) "png" else "jpg"
                    val name = "$clientOpId-$field.$ext"
                    val tmp = File(queueDir, "$name.tmp-${UUID.randomUUID()}")
                    java.io.FileOutputStream(tmp).use { out ->
                        out.write(bytes); out.flush(); out.fd.sync()
                    }
                    if (!tmp.renameTo(File(queueDir, name))) {
                        tmp.delete()
                        throw IllegalStateException("Berkas bukti gagal disimpan di HP.")
                    }
                    fileNames.put(field, name)
                    val refKey = field + "Field"
                    if (!payloadCopy.has(refKey)) payloadCopy.put(refKey, field)
                }
            } catch (e: Exception) {
                fileNames.keys().forEach { f ->
                    (fileNames.opt(f) as? String)?.let { queuedFile(it)?.delete() } }
                throw e
            }
            val newDedupe = dedupeKey(type, ticketId, payloadCopy, files)
            val newItem = JSONObject()
                .put("clientOpId", clientOpId)
                .put("label", label)
                .put("type", type)
                .put("ticketId", ticketId)
                .put("payload", payloadCopy.toString())
                .put("files", fileNames)
                .put("createdAt", System.currentTimeMillis())
                .put("attempts", 0)
                .put("blocked", false)
                .put("lastError", "")
                .put("dedupeKey", newDedupe)
                .put("contentFingerprint", fingerprint)
                .put("accountScope", scopeSnapshot)
            val q = queue(scopeSnapshot)
            if (replaceIndex >= 0 && replaceIndex < q.length() &&
                q.optJSONObject(replaceIndex)?.strictStr("clientOpId") ==
                    oldItem?.strictStr("clientOpId")) {
                q.put(replaceIndex, newItem)
            } else if (replaceIndex >= 0) {
                // Posisi berubah di bawah lock tidak mungkin; jaga-jaga:
                // cari ulang ID lama, jangan tambah dobel.
                var placed = false
                for (i in 0 until q.length()) {
                    if (q.optJSONObject(i)?.strictStr("clientOpId") ==
                        oldItem?.strictStr("clientOpId")) {
                        q.put(i, newItem); placed = true; break
                    }
                }
                if (!placed) q.put(newItem)
            } else {
                q.put(newItem)
            }
            val saved = saveQueue(q, scopeSnapshot)
            if (!saved || queue(scopeSnapshot).let { arr -> (0 until arr.length()).none {
                    arr.optJSONObject(it)?.strictStr("clientOpId") == clientOpId } }) {
                fileNames.keys().forEach { f ->
                    (fileNames.opt(f) as? String)?.let { queuedFile(it)?.delete() } }
                throw IllegalStateException(
                    "Antrean terputus GAGAL disimpan di HP (penyimpanan penuh?). " +
                        "Kiriman TIDAK terantre; jangan tutup aplikasi, coba lagi.")
            }
            // Berkas lama dihapus sesudah commit pengganti terbukti.
            if (oldItem != null) deleteQueuedFiles(oldItem)
            return clientOpId
        } finally { queueLock.unlock() }
    }

    /** Antrekan POST langsung yang idempotent lewat clientRequestId di body. */
    fun enqueueDirect(label: String, path: String, body: JSONObject,
        accountScope: String? = null): String {
        val scopeSnapshot = accountScope?.takeIf { it.isNotBlank() }
            ?: CustomerApplication.sessionManager.accountScopeKey()
        if (body.toString().length > 512 * 1024 || queue(scopeSnapshot).length() >= 500) {
            throw IllegalStateException("Antrean terputus penuh/terlalu besar.")
        }
        val bodyCopy = JSONObject(body.toString())
        val existingReqId = (bodyCopy.opt("clientRequestId") as? String)?.trim().orEmpty()
        val dedupe = if (existingReqId.isNotEmpty())
            "direct:$path:clientRequestId:$existingReqId"
        else "direct:$path:" + dedupeKey("direct", 0, bodyCopy)
        existingQueuedId(dedupe, scopeSnapshot)?.let { return it }
        queueLock.lock()
        try {
        existingQueuedId(dedupe, scopeSnapshot)?.let { return it }
        val clientOpId = UUID.randomUUID().toString()
        if (existingReqId.isEmpty()) bodyCopy.put("clientRequestId", clientOpId)
        val q = queue(scopeSnapshot)
        q.put(
            JSONObject()
                .put("clientOpId", clientOpId)
                .put("label", label)
                .put("type", "direct")
                .put("path", path)
                .put("payload", bodyCopy.toString())
                .put("createdAt", System.currentTimeMillis())
                .put("attempts", 0)
                .put("lastError", "")
                .put("dedupeKey", dedupe)
                .put("accountScope", scopeSnapshot)
        )
        if (!saveQueue(q, scopeSnapshot) || queue(scopeSnapshot).let { arr -> (0 until arr.length()).none {
                arr.optJSONObject(it)?.strictStr("clientOpId") == clientOpId } }) {
            throw IllegalStateException(
                "Antrean terputus GAGAL disimpan di HP (penyimpanan penuh?). " +
                    "Kiriman TIDAK terantre; jangan tutup aplikasi, coba lagi.")
        }
        return clientOpId
        } finally { queueLock.unlock() }
    }

    fun removeQueued(clientOpId: String, accountScope: String? = null) {
        val scopeSnapshot = accountScope?.takeIf { it.isNotBlank() }
            ?: CustomerApplication.sessionManager.accountScopeKey()
        queueLock.lock()
        try {
        val q = queue(scopeSnapshot)
        val out = JSONArray()
        val removed = mutableListOf<JSONObject>()
        for (i in 0 until q.length()) {
            val item = q.optJSONObject(i)
            if (item == null) { out.put(q.opt(i)); continue }
            if (item.strictStr("clientOpId") == clientOpId) removed.add(item)
            else out.put(item)
        }
        // Commit antrean DULU, baru hapus berkas/backup (#18).
        if (!saveQueue(out, scopeSnapshot)) throw IllegalStateException(
            "Perubahan antrean gagal disimpan di HP; antrean lama dipertahankan.")
        for (item in removed) {
            deleteQueuedFiles(item)
            if (item.strictStr("type") == "corrupt_queue") {
                val editor = prefs.edit()
                prefs.all.keys.filter {
                    it.startsWith(queueKey(scopeSnapshot) + "_corrupt_backup")
                }.forEach { editor.remove(it) }
                editor.commit()
            }
        }
        } finally { queueLock.unlock() }
    }

    /** Buka blokir item macet agar dicoba lagi (audit 15). */
    fun unblockQueued(clientOpId: String): Boolean {
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        queueLock.lock()
        try {
            val q = queue(scopeSnapshot)
            var changed = false
            for (i in 0 until q.length()) {
                val item = q.optJSONObject(i) ?: continue
                if (item.strictStr("clientOpId") == clientOpId) {
                    // Konflik sidik payload: retry ID sama tidak
                    // akan pernah berhasil; harus hapus antrean lalu
                    // kirim ulang dari form (ID klien baru).
                    if (net.gobes.billing.util.JsonRows
                            .strictBoolean(item, "payloadConflict") == true) {
                        return false
                    }
                    item.put("blocked", false)
                    item.put("attempts", 0)
                    // Jendela umur blocked mulai segar (audit 16 #12).
                    item.put("createdAt", System.currentTimeMillis())
                    item.remove("nextRetryAt")
                    item.put("lastError", "")
                    changed = true
                }
            }
            return changed && saveQueue(q, scopeSnapshot)
        } finally { queueLock.unlock() }
    }

    /** Berkas antrean hanya nama polos di dalam queueDir. Nama
     * berisi path (../) dari data rusak tidak boleh membaca/
     * menghapus berkas di luar folder antrean. */
    private fun queuedFile(name: String): File? {
        val clean = name.trim()
        if (clean.isEmpty() || clean.contains('/') || clean.contains('\\') ||
            clean == "." || clean == "..") return null
        val f = File(queueDir, clean)
        return try {
            if (f.canonicalFile.parentFile == queueDir.canonicalFile) f else null
        } catch (_: Exception) { null }
    }

    private fun deleteQueuedFiles(item: JSONObject) {
        val files = item.optJSONObject("files") ?: return
        files.keys().forEach { field ->
            try {
                (files.opt(field) as? String)?.let { queuedFile(it)?.delete() }
            } catch (_: Exception) {}
        }
    }

    private fun parsePayload(item: JSONObject): JSONObject = try {
        JSONObject((item.opt("payload") as? String)
            ?: (item.opt("body") as? String) ?: "{}")
    } catch (_: Exception) {
        // Payload rusak ditandai; sync menahannya, tidak mengirim
        // operasi kosong yang bisa dinyatakan ok lalu terhapus.
        JSONObject().put("__corruptPayload", true)
    }

    /**
     * Terjemahkan antrean lama (path ops lama dari draf sebelum API nyata ada)
     * ke operasi sync bila fieldnya cukup; selain itu null (tetap antre,
     * tidak dibuang diam-diam, bisa dihapus manual dari halaman).
     */
    private fun translateLegacy(item: JSONObject): JSONObject? {
        val path = item.strictStr("path")
        if (!path.contains("/ops/")) return null
        val body = parsePayload(item)
        val ticketId = net.gobes.billing.util.JsonRows.strictId(body, "ticketId") ?: 0
        val converted = JSONObject(item.toString())
        // ID terjemahan deterministik dari isi legacy (#21): retry
        // menghasilkan ID sama, bukan UUID baru yang menggandakan.
        fun deterministicId(kind: String): String {
            val seed = kind + "|" + path + "|" + ticketId + "|" + body.toString() +
                "|" + item.strictStr("clientOpId")
            val digest = java.security.MessageDigest.getInstance("SHA-256")
                .digest(seed.toByteArray(Charsets.UTF_8))
            return "legacy-" + digest.take(16).joinToString("") { "%02x".format(it) }
        }
        when {
            path.endsWith("/ops/chat/send") -> {
                converted.put("type", "chat_message")
                converted.put("ticketId", ticketId)
                converted.put(
                    "payload",
                    JSONObject()
                        .put("message", body.strictStr("message"))
                        .put("ticketId", ticketId)
                        .put("clientMessageId", deterministicId("chat"))
                        .toString()
                )
            }
            path.endsWith("/ops/daily-report") -> {
                converted.put("type", "daily_report")
                converted.put(
                    "payload",
                    JSONObject()
                        .put("summary", body.strictStr("report").ifEmpty { body.strictStr("summary") })
                        .put("clientReportId", deterministicId("report"))
                        .toString()
                )
            }
            path.endsWith("/ops/task/action") && ticketId > 0 -> {
                val type = when (body.strictStr("action")) {
                    "start_travel" -> "trip_started"
                    "arrived" -> "arrived"
                    "start_work" -> "work_started"
                    else -> return null
                }
                val coord = net.gobes.billing.util.JsonRows.strictCoordinate(body)
                    ?: return null
                converted.put("type", "ticket_event")
                converted.put("ticketId", ticketId)
                converted.put(
                    "payload",
                    JSONObject()
                        .put("type", type)
                        .put("lat", coord.first)
                        .put("lng", coord.second)
                        .put("clientEventId", deterministicId("event"))
                        .toString()
                )
            }
            else -> return null
        }
        if (converted.strictStr("clientOpId").isEmpty()) {
            converted.put("clientOpId", deterministicId("op"))
        }
        converted.remove("path")
        converted.remove("body")
        return converted
    }

    /**
     * Kirim antrean FIFO satu per satu (urutan penting: event sampai harus
     * mendahului selesai). Panggil dari Dispatchers.IO.
     * Mengembalikan (terkirim, sisa).
     */
    fun syncQueue(expectedScope: String? = null): Pair<Int, Int> {
        val session = CustomerApplication.sessionManager
        // Audit 18 #8: scope snapshot pemanggil (postSync) wajib
        // sama dengan sesi kini; akun sudah berganti = antrean
        // scope lama TIDAK dikirim dengan token akun baru dan
        // antrean akun baru tidak ikut tersync oleh pemanggil lama.
        val scopeSnapshot = session.accountScopeKey()
        if (!expectedScope.isNullOrBlank() && expectedScope != scopeSnapshot) {
            return 0 to queue(expectedScope).length()
        }
        val baseSnapshot = session.getServerBaseUrl().trimEnd('/')
        val tokenSnapshot = session.getAuthToken()
        if (!syncing.compareAndSet(false, true)) return 0 to queue(scopeSnapshot).length()
        try {
            var sent = 0
            val snapshot = queue(scopeSnapshot)
            if (snapshot.length() == 0) return 0 to 0
            val myScope = scopeSnapshot
            val remaining = JSONArray()
            val attemptedIds = mutableSetOf<String>()
            val succeededItems = mutableListOf<JSONObject>()
            val blockedTickets = mutableSetOf<Int>()
            // Audit 19 #2: absen masuk, laporan harian, dan absen
            // pulang semua ticketId 0 sehingga dulu tidak ikut
            // rantai penahan per tiket: checkin tertahan
            // (blocked/backoff/ditolak) tetapi checkout sesudahnya
            // tetap dikirim mendahului dan ditolak server. Rantai
            // ticketId 0: attendance_checkin -> daily_report ->
            // attendance_checkout. Satu mata rantai tertahan =
            // mata rantai selevel/sesudahnya menunggu; mata rantai
            // sebelumnya tetap boleh jalan; audit 20 penahan
            // dibatasi per hari sehingga checkin hari berikut
            // jalan walau rantai hari ini tertahan, sedangkan
            // checkout tetap sesudah checkin hari yang sama.
            fun attendanceChainRank(it: JSONObject): Int = when {
                it.strictStr("type") == "attendance_checkin" -> 0
                it.strictStr("type") == "daily_report" ||
                    it.strictStr("path").endsWith("/ops/daily-report") -> 1
                it.strictStr("type") == "attendance_checkout" -> 2
                else -> -1
            }
            fun attendanceChainTs(it: JSONObject): Long {
                val payload = parsePayload(it)
                return net.gobes.billing.util.JsonRows
                    .strictLong(payload, "photoCapturedAt")
                    ?: net.gobes.billing.util.JsonRows
                        .strictLong(it, "createdAt") ?: 0L
            }
            fun attendanceRawChainDay(it: JSONObject): String {
                val payload = parsePayload(it)
                // Audit 21 #7: payload membawa tanggal sesi
                // (sessionDate) eksplisit; checkout dini hari
                // menutup sesi kemarin, bukan sesi hari ini.
                val sessionDate = payload.strictStr("sessionDate")
                if (sessionDate.matches(Regex("\\d{4}-\\d{2}-\\d{2}")))
                    return sessionDate
                val date = payload.strictStr("date")
                if (date.matches(Regex("\\d{4}-\\d{2}-\\d{2}"))) return date
                val ts = attendanceChainTs(it)
                if (ts <= 0) return ""
                return java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US)
                    .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                    .format(java.util.Date(ts))
            }
            fun attendanceChainDay(it: JSONObject): String {
                val day = attendanceRawChainDay(it)
                val rank = attendanceChainRank(it)
                if (rank <= 0 || day.isEmpty()) return day
                val payload = parsePayload(it)
                if (payload.strictStr("sessionDate")
                        .matches(Regex("\\d{4}-\\d{2}-\\d{2}"))) return day
                // Antrean lama tanpa sessionDate: laporan/checkout
                // dini hari D+1 disamakan ke sesi D bila checkin
                // (dan laporan) D masih ada di antrean, agar tidak
                // mendahului mata rantai D yang tertahan. Checkin
                // D+1 yang sah (sebelum item ini) mencegah remap,
                // dan checkin hari berikut sendiri tidak ditahan
                // rantai D (rank 0 hari D+1).
                val fmt = java.text.SimpleDateFormat(
                    "yyyy-MM-dd", java.util.Locale.US).apply {
                    timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                val prevDay = try {
                    val cal = java.util.Calendar.getInstance(
                        java.util.TimeZone.getTimeZone("Asia/Jakarta"))
                    cal.time = fmt.parse(day) ?: return day
                    cal.add(java.util.Calendar.DAY_OF_YEAR, -1)
                    fmt.format(cal.time)
                } catch (_: Exception) { return day }
                val myTs = attendanceChainTs(it)
                var prevChainQueued = false
                var sameDayCheckinBefore = false
                for (j in 0 until snapshot.length()) {
                    val other = snapshot.optJSONObject(j) ?: continue
                    if (other === it) continue
                    val otherRank = attendanceChainRank(other)
                    if (otherRank < 0) continue
                    val otherDay = attendanceRawChainDay(other)
                    if (otherDay == prevDay &&
                        (otherRank == 0 || (rank == 2 && otherRank == 1))) {
                        prevChainQueued = true
                    }
                    if (otherDay == day && otherRank == 0 &&
                        (myTs <= 0L || attendanceChainTs(other) in 1..myTs)) {
                        sameDayCheckinBefore = true
                    }
                }
                return if (prevChainQueued && !sameDayCheckinBefore)
                    prevDay else day
            }
            // Audit 20: penahan rantai PER HARI (tanggal -> rank
            // terendah tertahan). Dulu satu rank global: checkin
            // hari ini tertahan ikut menahan checkin hari berikut.
            val attendanceChainBlockedRank = mutableMapOf<String, Int>()
            fun markHeld(it: JSONObject) {
                val t = net.gobes.billing.util.JsonRows.strictId(it, "ticketId") ?: 0
                if (t > 0) blockedTickets.add(t)
                val rank = attendanceChainRank(it)
                if (rank >= 0) {
                    val day = attendanceChainDay(it)
                    val cur = attendanceChainBlockedRank[day]
                    if (cur == null || rank < cur)
                        attendanceChainBlockedRank[day] = rank
                }
            }
            for (i in 0 until snapshot.length()) {
                // Ganti akun di tengah: batalkan batch, simpan kunci
                // snapshot, jangan kirim dengan token akun baru (#17).
                if (CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot) {
                    for (j in i until snapshot.length()) {
                        snapshot.optJSONObject(j)?.let { remaining.put(it) }
                            ?: remaining.put(snapshot.opt(j))
                    }
                    break
                }
                var item = snapshot.optJSONObject(i)
                if (item == null) {
                    // Baris antrean rusak dipertahankan, bukan hilang.
                    remaining.put(snapshot.opt(i))
                    continue
                }
                // Audit 16 #7: cek ulang antrean terkini sebelum
                // kirim. Dihapus manual selama sync = tidak dikirim
                // dan tidak hidup lagi; versi terkini (unblock/edit
                // manual) yang dipakai.
                val snapshotOpId = item.strictStr("clientOpId")
                if (snapshotOpId.isNotEmpty()) {
                    val current = queue(scopeSnapshot)
                    var fresh: JSONObject? = null
                    for (ci in 0 until current.length()) {
                        val c = current.optJSONObject(ci) ?: continue
                        if (c.strictStr("clientOpId") == snapshotOpId) {
                            fresh = c; break
                        }
                    }
                    if (fresh == null) continue // dihapus manual
                    item = fresh
                }
                val itemTicket = net.gobes.billing.util.JsonRows.strictId(item, "ticketId") ?: 0
                if (itemTicket > 0 && itemTicket in blockedTickets) {
                    remaining.put(item); continue
                }
                // Rantai absen ticketId 0 (audit 19 #2): tertahan
                // mata rantai sebelumnya, atau mata rantai
                // sebelumnya hari yang sama masih antre DI
                // BELAKANG item ini (urutan antre terbalik).
                val chainRank = attendanceChainRank(item)
                if (chainRank >= 0) {
                    val myDay = attendanceChainDay(item)
                    val blockedRank = attendanceChainBlockedRank[myDay]
                    var chainWait = blockedRank != null && chainRank >= blockedRank
                    if (!chainWait && chainRank > 0) {
                        for (j in i + 1 until snapshot.length()) {
                            val later = snapshot.optJSONObject(j) ?: continue
                            val laterRank = attendanceChainRank(later)
                            if (laterRank in 0 until chainRank &&
                                attendanceChainDay(later) == myDay) {
                                chainWait = true
                                break
                            }
                        }
                        if (chainWait) markHeld(item)
                    }
                    if (chainWait) {
                        if (item.strictStr("lastError").isEmpty()) {
                            item.put("lastError",
                                "Menunggu urutan absen: absen masuk, " +
                                    "laporan harian, lalu absen pulang " +
                                    "dikirim berurutan.")
                        }
                        remaining.put(item); continue
                    }
                }
                val itemScope = item.strictStr("accountScope")
                if (itemScope.isNotEmpty() && itemScope != myScope) {
                    remaining.put(item)
                    markHeld(item)
                    continue
                }
                // Hormati blocked + backoff (#19): tidak dikirim
                // otomatis lagi; tetap tampil untuk hapus manual.
                if (net.gobes.billing.util.JsonRows.strictBoolean(item, "blocked") == true &&
                    item.strictStr("type") != "corrupt_queue") {
                    remaining.put(item)
                    markHeld(item)
                    continue
                }
                val nextRetryAt = net.gobes.billing.util.JsonRows
                    .strictLong(item, "nextRetryAt") ?: 0L
                if (nextRetryAt > System.currentTimeMillis()) {
                    remaining.put(item)
                    markHeld(item)
                    continue
                }
                if (item.strictStr("type").isEmpty() && item.strictStr("path").isNotEmpty()) {
                    val translated = translateLegacy(item)
                    if (translated == null) {
                        item.put("lastError", "Format antrean lama tidak bisa diterjemahkan ke API server; hapus manual bila sudah tidak diperlukan.")
                        remaining.put(item)
                        markHeld(item)
                        continue
                    }
                    item = translated
                }
                val type = (item.opt("type") as? String)?.trim().orEmpty()
                if (type == "corrupt_queue") {
                    remaining.put(item)
                    markHeld(item)
                    continue
                }
                val payload = parsePayload(item)
                val myOpId = (item.opt("clientOpId") as? String)?.trim().orEmpty()
                if (net.gobes.billing.util.JsonRows.strictBoolean(payload, "__corruptPayload") == true ||
                    (type != "direct" && myOpId.isEmpty())) {
                    item.put("attempts", minOf(1000L,
                        (net.gobes.billing.util.JsonRows.strictCount(item, "attempts") ?: 0) + 1))
                    item.put("lastError",
                        "Data antrean rusak (payload/ID kosong); ditahan agar tidak hilang. Periksa/hapus manual bila sudah tidak diperlukan.")
                    item.put("blocked", true)
                    remaining.put(item)
                    val bt = net.gobes.billing.util.JsonRows.strictId(item, "ticketId")
                    markHeld(item)
                    continue
                }
                attemptedIds.add(myOpId)
                val result: TechApiResult
                var opOk = false
                var opError = ""
                var opErrorCode = 0
                if (type == "direct") {
                    result = TechOpsApi.post(item.strictStr("path"), payload, baseSnapshot, tokenSnapshot)
                    val wantReqId = payload.strictStr("clientRequestId")
                    val echoReqId = result.json?.optJSONObject("data")
                        ?.strictStr("clientRequestId").orEmpty()
                        .ifBlank { result.json?.strictStr("clientRequestId").orEmpty() }
                    opOk = result.ok && (wantReqId.isBlank() || echoReqId == wantReqId)
                    opError = if (result.ok && !opOk)
                        "Jawaban server tidak menggemakan ID kiriman; antrean ditahan."
                    else result.message
                } else {
                    val operation = JSONObject()
                        .put("clientOpId", item.strictStr("clientOpId"))
                        .put("type", type)
                        .put("payload", payload)
                    val ticketId = net.gobes.billing.util.JsonRows.strictId(item, "ticketId") ?: 0
                    if (ticketId > 0) operation.put("ticketId", ticketId)
                    val operations = JSONArray().put(operation)
                    val fileNames = item.optJSONObject("files")
                    result = if (fileNames != null && fileNames.length() > 0) {
                        val files = mutableMapOf<String, File>()
                        fileNames.keys().forEach { field ->
                            val f = (fileNames.opt(field) as? String)
                                ?.let { queuedFile(it) }
                            // Nama tak sah: berkas kosong penanda agar
                            // postMultipart gagal jujur, antrean utuh.
                            files[field] = f ?: File(queueDir, "__missing__")
                        }
                        TechOpsApi.postMultipart(
                            "/api/customer/app/tech/sync",
                            mapOf("operations" to operations.toString()),
                            files, baseSnapshot, tokenSnapshot
                        )
                    } else {
                        TechOpsApi.post(
                            "/api/customer/app/tech/sync",
                            JSONObject().put("operations", operations),
                            baseSnapshot, tokenSnapshot
                        )
                    }
                    if (result.ok) {
                        // Echo WAJIB cocok: hasil operasi lain tidak
                        // boleh menghapus antrean + berkas bukti ini.
                        val results = result.json?.optJSONObject("data")
                            ?.optJSONArray("results")
                        val mine = results?.let { arr ->
                            (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
                                .firstOrNull {
                                    (it.opt("clientOpId") as? String)?.trim() == myOpId }
                        }
                        opOk = mine != null &&
                            net.gobes.billing.util.JsonRows.clean(mine, "status") == "ok"
                        opErrorCode = net.gobes.billing.util.JsonRows
                            .strictCount(mine, "statusCode")?.toInt() ?: 0
                        opError = net.gobes.billing.util.JsonRows.clean(mine, "error")
                            .ifEmpty { when {
                                mine == null ->
                                    "Jawaban server tidak memuat hasil operasi ini; antrean ditahan."
                                opOk -> ""
                                else -> "Server menolak operasi sync"
                            } }
                    } else {
                        opError = result.message
                    }
                }
                if (opOk) {
                    sent++
                    succeededItems.add(item)
                } else {
                    item.put("attempts", minOf(1000L, (net.gobes.billing.util.JsonRows.strictCount(item, "attempts") ?: 0) + 1))
                    item.put("lastError", opError)
                    remaining.put(item)
                    // Offline/timeout (code 0) atau server 5xx: berhenti,
                    // urutan dijaga dan dicoba lagi nanti. Penolakan pasti
                    // server (4xx / status error per operasi): item ini
                    // ditandai macet tetapi TIDAK memblokir antrean lain;
                    // operasi tiket yang sama sesudahnya tetap ditahan
                    // agar urutan per tiket tidak terbalik.
                    val effectiveCode = if (opErrorCode > 0) opErrorCode else result.code
                    // Audit 29 #4: 403 PER OPERASI (hasil sync
                    // HTTP 200 berisi statusCode 403, atau direct
                    // 403 bukan penolakan peran sesi) bersifat
                    // permanen untuk operasi ini saja (mis. tiket
                    // milik teknisi lain / di luar wilayah). Dulu
                    // semua 403 menghentikan batch + retry tanpa
                    // batas sehingga satu operasi membekukan
                    // seluruh antrean selamanya. Kini operasi itu
                    // blocked terbuka (Coba Lagi/hapus manual),
                    // antrean tiket lain tetap jalan. 401 dan 403
                    // sesi/peran tetap hentikan batch (#19).
                    val auth403 = effectiveCode == 403 &&
                        opError.contains("Hanya Teknisi atau Admin")
                    val perOp403 = effectiveCode == 403 && !auth403 &&
                        (result.ok || type == "direct")
                    val missingFile = result.code == -1
                    if (missingFile) {
                        item.put("blocked", true)
                        item.put("lastError", opError.ifBlank {
                            "Berkas bukti hilang di HP. Ambil ulang foto lalu kirim lagi." })
                        item.remove("nextRetryAt")
                        markHeld(item)
                        continue
                    }
                    val stopBatch = (effectiveCode in setOf(401, 408, 429) ||
                        (effectiveCode == 403 && !perOp403)) ||
                        result.code == 0 || result.code >= 500
                    val attemptsNow = (net.gobes.billing.util.JsonRows
                        .strictCount(item, "attempts") ?: 0).toInt()
                    val backoffMs = when {
                        attemptsNow <= 1 -> 30_000L
                        attemptsNow == 2 -> 60_000L
                        attemptsNow == 3 -> 300_000L
                        else -> 900_000L
                    }
                    item.put("nextRetryAt", System.currentTimeMillis() + backoffMs)
                    if (effectiveCode == 401 ||
                        (effectiveCode == 403 && !perOp403)) {
                        // Audit 20: 401/403 (termasuk laporan
                        // harian/absen) bisa pulih sesudah login
                        // ulang; antrean TIDAK dihapus dan TIDAK
                        // blocked permanen.
                        item.remove("blocked")
                        item.put("lastError", opError.ifBlank {
                            "Sesi ditolak server (HTTP $effectiveCode)." } +
                            " Antrean tidak dihapus; masuk ulang lalu sinkron lagi.")
                    }
                    if (stopBatch) {
                        for (j in i + 1 until snapshot.length()) {
                            snapshot.optJSONObject(j)?.let { remaining.put(it) }
                                ?: remaining.put(snapshot.opt(j))
                        }
                        break
                    }
                    // Audit32: 409 konflik sidik payload (ID klien
                    // sama, isi berbeda) TIDAK bisa pulih dengan
                    // retry ID sama. Langsung blocked terbuka +
                    // tampil jelas; teknisi menghapus antrean ini
                    // lalu mengirim ulang dari form agar ID klien
                    // baru. Bukan retry diam-diam.
                    val payloadConflict = effectiveCode == 409 &&
                        listOf("sudah dipakai", "isi berbeda",
                            "isi operasi berubah", "id baru",
                            "catatan berbeda", "unit serial lain",
                            "transaksi lain", "laporan lain",
                            "tiket lain")
                            .any { it in opError.lowercase() }
                    if (payloadConflict) {
                        item.put("blocked", true)
                        item.put("payloadConflict", true)
                        item.remove("nextRetryAt")
                        item.put("lastError",
                            opError.ifBlank {
                                "Kiriman ditolak: ID sama dengan isi berbeda." } +
                                " Kiriman ini tidak akan terkirim dengan" +
                                " ID yang sama. Hapus antrean ini, lalu" +
                                " kirim ulang dari form agar ID klien baru" +
                                " (atau periksa data di server bila kiriman" +
                                " sebelumnya sudah masuk).")
                        markHeld(item)
                        continue
                    }
                    // 404/409/422 bisa pulih (data belum siap/konflik
                    // sesaat): retry backoff, bukan blocked permanen.
                    val retryable4xx = effectiveCode in setOf(404, 409, 422)
                    if (retryable4xx) {
                        // Audit 16 #12: retryable tidak selamanya;
                        // ambang attempts/umur -> blocked terbuka
                        // dengan tombol Coba Lagi/hapus di kartu.
                        val createdAt = net.gobes.billing.util.JsonRows
                            .strictLong(item, "createdAt") ?: 0L
                        val ageMs = if (createdAt > 0)
                            System.currentTimeMillis() - createdAt else 0L
                        if (attemptsNow >= 8 ||
                            (ageMs > 24 * 60 * 60 * 1000L && attemptsNow >= 3)) {
                            item.put("blocked", true)
                            item.remove("nextRetryAt")
                            item.put("lastError",
                                opError.ifBlank { "Server menolak (HTTP $effectiveCode)." } +
                                    " Sudah dicoba $attemptsNow kali dan tetap " +
                                    "ditolak; tekan Coba Lagi Antrean Ini " +
                                    "sesudah penyebabnya beres, atau hapus antrean ini.")
                        }
                        markHeld(item)
                        continue
                    }
                    val pastiDitolak = effectiveCode in 400..499 ||
                        (result.ok && !opOk && type != "direct")
                    if (!pastiDitolak) {
                        for (j in i + 1 until snapshot.length()) {
                            // Baris korup non-objek dipertahankan
                            // di semua cabang (audit 16 #20).
                            snapshot.optJSONObject(j)?.let { remaining.put(it) }
                                ?: remaining.put(snapshot.opt(j))
                        }
                        break
                    }
                    item.put("blocked", true)
                    item.remove("nextRetryAt")
                    if (perOp403) {
                        item.put("lastError",
                            opError.ifBlank { "Server menolak operasi ini (HTTP 403)." } +
                                " Antrean ini ditahan agar antrean lain tetap jalan;" +
                                " tekan Coba Lagi Antrean Ini sesudah penyebabnya" +
                                " beres, atau hapus antrean ini.")
                    }
                    val blockedTicket = net.gobes.billing.util.JsonRows.strictId(item, "ticketId") ?: 0
                    markHeld(item)
                    if (blockedTicket > 0) {
                        // Tandai operasi tiket sama berikutnya ikut tertahan
                        // pada putaran ini dengan lastError yang jelas.
                        for (j in i + 1 until snapshot.length()) {
                            val next = snapshot.optJSONObject(j) ?: continue
                            if (net.gobes.billing.util.JsonRows.strictId(next, "ticketId") == blockedTicket &&
                                net.gobes.billing.util.JsonRows.strictBoolean(next, "blocked") != true) {
                                next.put("lastError",
                                    "Menunggu operasi tiket ini yang ditolak server: $opError")
                            }
                        }
                    }
                }
            }
            queueLock.lock()
            try {
                // Entri yang masuk SELAMA sync tidak boleh tertimpa.
                val snapshotIds = (0 until snapshot.length())
                    .mapNotNull { snapshot.optJSONObject(it)?.strictStr("clientOpId") }.toSet()
                val now = queue(scopeSnapshot)
                val nowIds = (0 until now.length())
                    .mapNotNull { now.optJSONObject(it)?.strictStr("clientOpId") }.toSet()
                // Entri snapshot yang dihapus manual SELAMA sync tidak
                // boleh hidup lagi dari daftar remaining.
                val nowById = mutableMapOf<String, JSONObject>()
                for (i in 0 until now.length()) {
                    val item = now.optJSONObject(i) ?: continue
                    val id = item.strictStr("clientOpId")
                    if (id.isNotEmpty()) nowById[id] = item
                }
                val kept = JSONArray()
                val keptIds = mutableSetOf<String>()
                for (i in 0 until remaining.length()) {
                    val item = remaining.optJSONObject(i)
                    if (item == null) { kept.put(remaining.opt(i)); continue }
                    val id = (item.opt("clientOpId") as? String)?.trim().orEmpty()
                    if (id.isNotEmpty() && id !in nowIds) continue
                    if (id.isNotEmpty() && id in keptIds) continue
                    if (id.isNotEmpty()) keptIds.add(id)
                    // Audit 16 #7: item belum dicoba memakai versi
                    // terkini agar unblock/edit manual selama sync
                    // menang; item yang dicoba memakai hasil sync.
                    kept.put(if (id.isNotEmpty() && id !in attemptedIds)
                        nowById[id] ?: item else item)
                }
                val snapshotCorrupt = mutableMapOf<String, Int>()
                for (i in 0 until snapshot.length()) {
                    if (snapshot.optJSONObject(i) == null) {
                        val k = snapshot.opt(i)?.toString() ?: "null"
                        snapshotCorrupt[k] = (snapshotCorrupt[k] ?: 0) + 1
                    }
                }
                for (i in 0 until now.length()) {
                    val item = now.optJSONObject(i)
                    if (item == null) {
                        // Baris korup BARU selama sync dipertahankan;
                        // yang sudah di remaining tidak digandakan.
                        val k = now.opt(i)?.toString() ?: "null"
                        val seen = snapshotCorrupt[k] ?: 0
                        if (seen > 0) snapshotCorrupt[k] = seen - 1
                        else kept.put(now.opt(i))
                        continue
                    }
                    val id = item.strictStr("clientOpId")
                    if (id !in snapshotIds && id !in keptIds) kept.put(item)
                }
                if (!saveQueue(kept, scopeSnapshot)) throw IllegalStateException(
                    "Hasil sinkron antrean gagal disimpan di HP; kiriman " +
                        "yang sudah terkirim aman di server (anti-dobel), " +
                        "sisanya dicoba lagi nanti.")
                // Berkas dihapus SESUDAH commit antrean (#18).
                succeededItems.forEach { deleteQueuedFiles(it) }
                return sent to kept.length()
            } finally { queueLock.unlock() }
        } finally {
            syncing.set(false)
        }
    }

    private fun scopedKey(prefix: String, id: Int): String =
        prefix + "_" + CustomerApplication.sessionManager.accountScopeKey() + "_" + id

    fun travel(ticketId: Int): JSONObject = try {
        JSONObject(prefs.getString(scopedKey("travel", ticketId), "{}") ?: "{}")
    } catch (_: Exception) {
        JSONObject()
    }

    fun putTravel(ticketId: Int, value: JSONObject) {
        prefs.edit().putString(scopedKey("travel", ticketId), value.toString()).commit()
    }

    // Draft per akun + tiket: checklist/chat tidak hilang saat pindah
    // langkah/render ulang, dan tidak bocor ke akun/tiket lain. Logout
    // membersihkan awalan draft_/checklist_ dari berkas ini.
    fun draft(key: String): String = prefs.getString(key, "") ?: ""
    fun putDraft(key: String, value: String): Boolean =
        if (value.isEmpty()) prefs.edit().remove(key).commit()
        else prefs.edit().putString(key, value.take(20_000)).commit()
    fun clearDraft(key: String): Boolean = prefs.edit().remove(key).commit()

    fun schedule(ticketId: Int): Long = prefs.getLong(scopedKey("schedule", ticketId), 0L)
    fun putSchedule(ticketId: Int, atMillis: Long): Boolean =
        prefs.edit().putLong(scopedKey("schedule", ticketId), atMillis).commit()
    fun clearSchedule(ticketId: Int): Boolean =
        prefs.edit().remove(scopedKey("schedule", ticketId)).commit()

    // Audit 27 #2: namespace pengingat + data URI per akun/tiket
    // (extras alarm tidak tertimpa pengingat tiket lain).
    private fun reminderRequestCode(scope: String, ticketId: Int): Int =
        net.gobes.billing.service.NotificationPolicy.notificationIdForKey(
            net.gobes.billing.service.NotificationPolicy.NS_REMINDER,
            scope + ":" + ticketId)

    private fun reminderIntent(scope: String, ticketId: Int) =
        android.content.Intent(appContext, TechReminderReceiver::class.java).apply {
            data = net.gobes.billing.service.NotificationPolicy.notifIntentData(
                net.gobes.billing.service.NotificationPolicy.NS_REMINDER,
                scope + ":" + ticketId)
        }

    /** Simpan payload + pasang alarm ter-scope; false = gagal jujur. */
    fun scheduleReminder(ticketId: Int, atMillis: Long,
                         title: String, text: String): Boolean {
        if (ticketId <= 0 || atMillis <= System.currentTimeMillis()) return false
        val scope = CustomerApplication.sessionManager.accountScopeKey()
        val payload = JSONObject().put("ticketId", ticketId)
            .put("at", atMillis).put("title", title.take(200))
            .put("text", text.take(500)).put("scope", scope)
        val saved = prefs.edit()
            .putLong(scopedKey("schedule", ticketId), atMillis)
            .putString(scopedKey("reminder", ticketId), payload.toString())
            .commit()
        if (!saved) return false
        return armReminder(scope, ticketId, atMillis, title, text)
    }

    private fun armReminder(scope: String, ticketId: Int, atMillis: Long,
                            title: String, text: String): Boolean {
        return try {
            val code = reminderRequestCode(scope, ticketId)
            val intent = reminderIntent(scope, ticketId)
                .putExtra("id", code).putExtra("scope", scope)
                .putExtra("ticketId", ticketId)
                .putExtra("title", title.take(200))
                .putExtra("text", text.take(500))
            val pending = android.app.PendingIntent.getBroadcast(
                appContext, code, intent,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT or
                    android.app.PendingIntent.FLAG_IMMUTABLE)
            val alarm = appContext.getSystemService(Context.ALARM_SERVICE)
                as android.app.AlarmManager
            alarm.setAndAllowWhileIdle(
                android.app.AlarmManager.RTC_WAKEUP, atMillis, pending)
            true
        } catch (_: Exception) { false }
    }

    fun cancelReminder(ticketId: Int): Boolean {
        val scope = CustomerApplication.sessionManager.accountScopeKey()
        try {
            val code = reminderRequestCode(scope, ticketId)
            val pending = android.app.PendingIntent.getBroadcast(
                appContext, code, reminderIntent(scope, ticketId),
                android.app.PendingIntent.FLAG_UPDATE_CURRENT or
                    android.app.PendingIntent.FLAG_IMMUTABLE)
            (appContext.getSystemService(Context.ALARM_SERVICE)
                as android.app.AlarmManager).cancel(pending)
        } catch (_: Exception) {}
        return prefs.edit().remove(scopedKey("schedule", ticketId))
            .remove(scopedKey("reminder", ticketId)).commit()
    }

    /** Pasang ulang alarm sesudah boot/update (audit 15). */
    fun rearmReminders(): Int {
        val scope = CustomerApplication.sessionManager.accountScopeKey()
        val prefix = "reminder_" + scope + "_"
        var armed = 0
        val now = System.currentTimeMillis()
        for ((key, value) in prefs.all) {
            if (!key.startsWith(prefix)) continue
            val payload = try { JSONObject(value as? String ?: "{}") }
                catch (_: Exception) { continue }
            val ticketId = net.gobes.billing.util.JsonRows.strictId(payload, "ticketId") ?: 0
            val at = net.gobes.billing.util.JsonRows.strictLong(payload, "at") ?: 0L
            if (ticketId <= 0 || payload.strictStr("scope") != scope) continue
            if (at <= now) {
                prefs.edit().remove(key)
                    .remove(scopedKey("schedule", ticketId)).commit()
                continue
            }
            if (armReminder(scope, ticketId, at,
                    payload.strictStr("title"), payload.strictStr("text"))) armed++
        }
        return armed
    }

    /** Daftar lokal (klaim garansi/alat tertinggal) sebagai JSONArray string. */
    private fun listKey(key: String): String =
        "list_" + CustomerApplication.sessionManager.accountScopeKey() + "_" + key

    fun localList(key: String): JSONArray {
        val raw = prefs.getString(listKey(key), "[]") ?: "[]"
        return try { JSONArray(raw) } catch (_: Exception) {
            prefs.edit().putString(listKey(key) + "_corrupt", raw.take(200_000)).commit()
            JSONArray()
        }
    }

    fun addLocal(key: String, item: JSONObject): Boolean {
        val list = localList(key)
        val out = JSONArray().put(item)
        for (i in 0 until minOf(list.length(), 49)) out.put(list.opt(i))
        return prefs.edit().putString(listKey(key), out.toString()).commit()
    }
}

/** Foto bukti: cap waktu + GPS + nama dibakar langsung ke piksel gambar. */
object TechPhotoUtil {
    /**
     * Cap foto teks UTUH, tidak terpotong di tepi (keluhan Imam):
     * baris panjang dibungkus (word-wrap) ke baris berikutnya dan
     * tinggi pita hitam mengikuti jumlah baris hasil bungkus, bukan
     * dipotong. Kata tunggal yang lebih lebar dari gambar dipecah
     * per karakter agar tetap utuh terbaca.
     */
    /**
     * Decode file kamera/galeri secara sampled: baca bounds dulu,
     * inSampleSize pangkat-2 sampai sisi terpanjang <= [maxSide]*2,
     * lalu scaleDown persis. Foto 50MP tidak pernah jadi bitmap penuh
     * di RAM (akar force close HP kentang). Rotasi EXIF diterapkan
     * agar hasil sesuai tangkapan (tidak miring/terpotong).
     */
    fun decodeSampledFile(file: File, maxSide: Int = 960): Bitmap? {
        return try {
            if (!file.exists() || file.length() <= 0) return null
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(file.absolutePath, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var sample = 1
            while (max(bounds.outWidth, bounds.outHeight) / (sample * 2) >= maxSide) sample *= 2
            val opts = BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = Bitmap.Config.RGB_565
            }
            val decoded = BitmapFactory.decodeFile(file.absolutePath, opts) ?: return null
            val rotated = applyExifRotation(decoded, file)
            val scaled = scaleDown(rotated, maxSide)
            if (scaled !== rotated) try { rotated.recycle() } catch (_: Exception) {}
            scaled
        } catch (_: OutOfMemoryError) { null } catch (_: Exception) { null }
    }

    fun decodeSampledUri(context: Context, uri: Uri, maxSide: Int = 960): Bitmap? {
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            context.contentResolver.openInputStream(uri)?.use {
                BitmapFactory.decodeStream(it, null, bounds)
            }
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var sample = 1
            while (max(bounds.outWidth, bounds.outHeight) / (sample * 2) >= maxSide) sample *= 2
            val opts = BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = Bitmap.Config.RGB_565
            }
            val decoded = context.contentResolver.openInputStream(uri)?.use {
                BitmapFactory.decodeStream(it, null, opts)
            } ?: return null
            val rotated = try {
                context.contentResolver.openInputStream(uri)?.use { input ->
                    rotateByExif(decoded, ExifInterface(input).getAttributeInt(
                        ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL))
                } ?: decoded
            } catch (_: Exception) { decoded }
            val scaled = scaleDown(rotated, maxSide)
            if (scaled !== rotated) try { rotated.recycle() } catch (_: Exception) {}
            scaled
        } catch (_: OutOfMemoryError) { null } catch (_: Exception) { null }
    }

    private fun applyExifRotation(bitmap: Bitmap, file: File): Bitmap {
        return try {
            val orientation = ExifInterface(file.absolutePath).getAttributeInt(
                ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
            rotateByExif(bitmap, orientation)
        } catch (_: Exception) { bitmap }
    }

    private fun rotateByExif(bitmap: Bitmap, orientation: Int): Bitmap {
        val matrix = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
            // Transpose (5): cermin horizontal + putar 270°.
            ExifInterface.ORIENTATION_TRANSPOSE -> {
                matrix.postScale(-1f, 1f); matrix.postRotate(270f)
            }
            // Transverse (7): cermin horizontal + putar 90°.
            ExifInterface.ORIENTATION_TRANSVERSE -> {
                matrix.postScale(-1f, 1f); matrix.postRotate(90f)
            }
            else -> return bitmap
        }
        return try {
            val out = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
            if (out !== bitmap) try { bitmap.recycle() } catch (_: Exception) {}
            out
        } catch (_: OutOfMemoryError) { bitmap } catch (_: Exception) { bitmap }
    }

    /**
     * Cap foto sebagai STRIP DI BAWAH foto, bukan menimpa foto:
     * gambar asli utuh sesuai tangkapan, tidak terpotong, cap tidak
     * menutupi isi. Sisi terpanjang foto maks 1280 (HP kentang aman),
     * aspect ratio dijaga persis.
     */
    /** Watermark aman HP kentang: OOM ditangkap, pemanggil
     * menampilkan pesan jujur dan meminta ambil ulang. */
    fun burnWatermarkSafe(original: Bitmap, lines: List<String>, maxSide: Int = 960): Bitmap? {
        return try {
            burnWatermark(original, lines, maxSide)
        } catch (_: OutOfMemoryError) {
            null
        } catch (_: Exception) {
            null
        }
    }

    fun burnWatermark(original: Bitmap, lines: List<String>, maxSide: Int = 960): Bitmap {
        val scaled = scaleDown(original, maxSide)
        val width = scaled.width
        val fontSize = (width * 0.021f).coerceIn(10f, 24f)
        val padding = fontSize * 0.55f
        val lineGap = fontSize * 0.25f
        val maxTextWidth = (width - padding * 2).coerceAtLeast(1f)
        val textPaint = Paint().apply {
            isAntiAlias = true
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            color = Color.WHITE
        }
        val wrapped = mutableListOf<Pair<String, Int>>()
        lines.forEachIndexed { index, line ->
            textPaint.textSize = if (index == 0) fontSize * 1.05f else fontSize * 0.92f
            wrapLine(line, textPaint, maxTextWidth).forEach { wrapped.add(it to index) }
        }
        val stripHeight = ((fontSize + lineGap) * wrapped.size + padding * 1.4f).toInt()
            .coerceAtLeast(1)
        val out = Bitmap.createBitmap(width, scaled.height + stripHeight, Bitmap.Config.RGB_565)
        val canvas = Canvas(out)
        canvas.drawBitmap(scaled, 0f, 0f, null)
        if (scaled !== original) try { scaled.recycle() } catch (_: Exception) {}
        canvas.drawRect(
            0f, (out.height - stripHeight).toFloat(), width.toFloat(), out.height.toFloat(),
            Paint().apply { color = Color.parseColor("#0B132B"); style = Paint.Style.FILL }
        )
        var y = out.height - stripHeight + padding + fontSize
        wrapped.forEach { (line, index) ->
            textPaint.textSize = if (index == 0) fontSize * 1.05f else fontSize * 0.92f
            textPaint.color = when (index) {
                0 -> Color.parseColor("#7DD3FC")
                lines.lastIndex -> Color.parseColor("#4ADE80")
                else -> Color.WHITE
            }
            canvas.drawText(line, padding, y, textPaint)
            y += fontSize + lineGap
        }
        return out
    }

    /** Pecah [line] menjadi baris-baris yang muat selebar [maxWidth]. */
    private fun wrapLine(line: String, paint: Paint, maxWidth: Float): List<String> {
        if (line.isEmpty()) return listOf("")
        if (paint.measureText(line) <= maxWidth) return listOf(line)
        val out = mutableListOf<String>()
        var current = ""
        for (word in line.split(" ")) {
            var rest = word
            // Kata tunggal kepanjangan: pecah per karakter, jangan dipotong.
            while (paint.measureText(rest) > maxWidth && rest.length > 1) {
                var cut = rest.length - 1
                while (cut > 1 && paint.measureText(rest.substring(0, cut)) > maxWidth) cut--
                if (current.isNotEmpty()) { out.add(current); current = "" }
                out.add(rest.substring(0, cut))
                rest = rest.substring(cut)
            }
            val candidate = if (current.isEmpty()) rest else "$current $rest"
            if (paint.measureText(candidate) <= maxWidth) {
                current = candidate
            } else {
                if (current.isNotEmpty()) out.add(current)
                current = rest
            }
        }
        if (current.isNotEmpty()) out.add(current)
        return out.ifEmpty { listOf(line) }
    }

    fun scaleDown(bitmap: Bitmap, maxSide: Int): Bitmap {
        val longest = max(bitmap.width, bitmap.height)
        if (longest <= maxSide) return bitmap
        val ratio = maxSide.toFloat() / longest
        return try {
            Bitmap.createScaledBitmap(
                bitmap,
                (bitmap.width * ratio).toInt().coerceAtLeast(1),
                (bitmap.height * ratio).toInt().coerceAtLeast(1),
                true
            )
        } catch (_: OutOfMemoryError) {
            bitmap
        }
    }

    fun toBase64DataUri(bitmap: Bitmap, quality: Int = 72): String {
        val stream = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, quality, stream)
        return "data:image/jpeg;base64," +
            Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
    }

    fun toJpegBytes(bitmap: Bitmap, quality: Int = 72): ByteArray {
        val stream = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, quality, stream)
        return stream.toByteArray()
    }

    /** Berkas tujuan kamera penuh (bukan thumbnail TakePicturePreview
     * yang kecil/terpotong). URI FileProvider aman Android 7-14. */
    fun newCameraFile(context: Context, prefix: String): File {
        // filesDir, BUKAN cacheDir: cache bisa dibersihkan sistem
        // saat kamera terbuka di HP RAM/storage kecil sehingga
        // hasil foto hilang dan terbaca seolah dibatalkan.
        val dir = File(context.filesDir, "camera").apply { mkdirs() }
        try {
            val cutoff = System.currentTimeMillis() - 24L * 60L * 60L * 1000L
            dir.listFiles()?.forEach { old ->
                if (old.isFile && old.lastModified() in 1 until cutoff) {
                    try { old.delete() } catch (_: Exception) {}
                }
            }
        } catch (_: Exception) {}
        return File(dir, prefix + "_" + System.currentTimeMillis() + ".jpg")
    }
    fun cameraUri(context: Context, file: File): Uri =
        androidx.core.content.FileProvider.getUriForFile(
            context, context.packageName + ".fileprovider", file)

    fun nowText(): String = wibText(System.currentTimeMillis())
    fun wibText(ms: Long): String =
        SimpleDateFormat("dd/MM/yyyy HH:mm:ss 'WIB'", Locale("id", "ID"))
            .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
            .format(Date(ms))
}

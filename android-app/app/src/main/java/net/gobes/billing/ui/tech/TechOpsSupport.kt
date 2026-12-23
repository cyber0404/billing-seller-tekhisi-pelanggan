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

/** Hasil HTTP jujur: code 0 = tidak terhubung sama sekali (offline/timeout). */
data class TechApiResult(val code: Int, val json: JSONObject?, val error: String = "") {
    // success wajib eksplisit true; HTTP 200 tanpa success bukan sukses.
    val ok: Boolean get() = code in 200..299 && json?.optBoolean("success", false) == true
    val notImplemented: Boolean get() = code == 404 || code == 501
    val message: String
        get() = json?.optString("message")?.trim()
            ?.takeIf { it.isNotBlank() && !it.equals("null", true) && !it.equals("undefined", true) }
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
        .build()

    fun baseUrl(): String =
        CustomerApplication.sessionManager.getServerBaseUrl().trimEnd('/')

    private fun request(path: String): Request.Builder =
        Request.Builder()
            .url(baseUrl() + path)
            .addHeader("Authorization", "Bearer " + CustomerApplication.sessionManager.getAuthToken())
            .addHeader("Accept", "application/json")

    /** Panggil dari Dispatchers.IO. */
    fun get(path: String): TechApiResult = execute(request(path).build())

    /** Panggil dari Dispatchers.IO. */
    fun post(path: String, body: JSONObject): TechApiResult = execute(
        request(path)
            .post(body.toString().toRequestBody("application/json".toMediaType()))
            .build()
    )

    /** Multipart: field teks + berkas foto bukti. Panggil dari IO. */
    fun postMultipart(
        path: String,
        fields: Map<String, String>,
        files: Map<String, File>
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
        return execute(request(path).post(builder.build()).build())
    }

    private fun execute(req: Request): TechApiResult {
        if (baseUrl().isBlank()) return TechApiResult(0, null, "Alamat server belum diatur")
        return try {
            client.newCall(req).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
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
        if (baseUrl().isBlank()) return Triple(0L, 0L, 0)
        val start = System.currentTimeMillis()
        return try {
            client.newCall(request(path).build()).execute().use { resp ->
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
        if (baseUrl().isBlank()) return Triple(0L, 0L, 0)
        val payload = ByteArray(bytes)
        SecureRandom().nextBytes(payload)
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart(
                "file", "speedtest.bin",
                payload.toRequestBody("application/octet-stream".toMediaType())
            )
            .build()
        val start = System.currentTimeMillis()
        return try {
            client.newCall(request(path).post(body).build()).execute().use { resp ->
                resp.body?.string()
                if (resp.isSuccessful) Triple(bytes.toLong(), max(1L, System.currentTimeMillis() - start), resp.code)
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
    private fun queueKey(): String =
        "queue_" + CustomerApplication.sessionManager.accountScopeKey()

    var batterySaver: Boolean
        get() = prefs.getBoolean("battery_saver", false)
        set(value) = prefs.edit().putBoolean("battery_saver", value).apply()

    // Cache ter-scope akun+server: akun lain di HP sama tidak membaca
    // dashboard/stok akun sebelumnya.
    private fun cacheKey(key: String): String =
        "cache_" + CustomerApplication.sessionManager.accountScopeKey() + "_" + key
    fun cache(key: String): String = prefs.getString(cacheKey(key), "") ?: ""
    fun putCache(key: String, value: String) {
        prefs.edit().putString(cacheKey(key), value)
            .putLong(cacheKey(key) + "_at", System.currentTimeMillis()).apply()
    }
    fun cacheTime(key: String): Long = prefs.getLong(cacheKey(key) + "_at", 0L)

    fun queue(): JSONArray {
        queueLock.lock()
        try {
            migrateLegacyQueueLocked()
            val raw = prefs.getString(queueKey(), "[]") ?: "[]"
            return try {
                JSONArray(raw)
            } catch (_: Exception) {
                // Antrean rusak jangan ditimpa kosong diam-diam: simpan
                // salinan mentahnya sekali untuk pemulihan manual.
                if (raw.isNotBlank() && raw != "[]") {
                    prefs.edit().putString(queueKey() + "_corrupt_backup", raw).apply()
                }
                JSONArray()
            }
        } finally { queueLock.unlock() }
    }

    /**
     * Antrean lama tanpa scope diadopsi SEKALI ke akun yang sedang login
     * (perangkat yang sama, agar kiriman lapangan tidak hilang), sesudah
     * itu selalu ter-scope. Kunci lama dihapus agar tidak diadopsi lagi
     * oleh akun berikutnya.
     */
    private fun migrateLegacyQueueLocked() {
        val legacy = prefs.getString("queue", null) ?: return
        val editor = prefs.edit().remove("queue")
        if (legacy.isNotBlank() && legacy != "[]") {
            // Gabung (bukan buang) bila antrean akun sudah berisi:
            // kiriman lapangan lama tidak boleh hilang.
            try {
                val merged = JSONArray(prefs.getString(queueKey(), "[]") ?: "[]")
                val ids = (0 until merged.length())
                    .mapNotNull { merged.optJSONObject(it)?.optString("clientOpId") }.toSet()
                val old = JSONArray(legacy)
                for (i in 0 until old.length()) {
                    val item = old.optJSONObject(i) ?: continue
                    if (item.optString("clientOpId") !in ids) merged.put(item)
                }
                editor.putString(queueKey(), merged.toString())
            } catch (_: Exception) {
                editor.putString(queueKey() + "_legacy_backup", legacy)
            }
        }
        editor.apply()
    }

    private fun saveQueue(q: JSONArray) {
        prefs.edit().putString(queueKey(), q.toString()).commit()
    }

    /**
     * Kunci anti-dobel: selesai tiket yang sama, darurat yang sama, dan
     * chat dengan isi sama tidak masuk antrean dua kali (klik dobel /
     * render ulang). ID klien & cap waktu diabaikan.
     */
    private fun dedupeKey(type: String, ticketId: Int, payload: JSONObject): String? {
        // Normalisasi kanonis: kunci terurut rekursif, field volatil
        // (id klien, waktu, GPS sesaat) dibuang agar klik dobel dengan
        // cap waktu/GPS sedikit beda tetap terdeteksi satu kiriman.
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
        return when {
            // Selesai tiket sama: isi yang berubah (catatan/bahan/foto
            // baru) adalah kiriman berbeda, bukan dobel; yang persis
            // sama baru dianggap klik dobel.
            type == "ticket_complete" -> "complete:$ticketId:" + norm(payload)
            // Chat: id pesan klien adalah identitasnya. Pesan sama yang
            // memang dikirim dua kali tidak boleh tertelan dedupe isi.
            type == "chat_message" || type == "ticket_customer_chat" -> {
                val mid = payload.optString("clientMessageId").trim()
                if (mid.isNotEmpty()) "chat:$type:$ticketId:$mid"
                else "chat:$type:$ticketId:" + payload.optString("message").trim().lowercase()
            }
            type == "direct" -> "direct:" + norm(payload)
            else -> null
        }
    }

    private fun existingQueuedId(key: String?): String? {
        if (key == null) return null
        val q = queue()
        for (i in 0 until q.length()) {
            val item = q.optJSONObject(i) ?: continue
            if (item.optString("dedupeKey") == key) return item.optString("clientOpId")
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
        files: Map<String, ByteArray> = emptyMap()
    ): String {
        val dedupe = dedupeKey(type, ticketId, payload)
        existingQueuedId(dedupe)?.let { return it }
        queueLock.lock()
        try {
        existingQueuedId(dedupe)?.let { return it }
        val clientOpId = UUID.randomUUID().toString()
        val fileNames = JSONObject()
        files.forEach { (field, bytes) ->
            val ext = if (bytes.size > 4 && bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte()) "png" else "jpg"
            val name = "$clientOpId-$field.$ext"
            File(queueDir, name).writeBytes(bytes)
            fileNames.put(field, name)
            val refKey = field + "Field"
            if (!payload.has(refKey)) payload.put(refKey, field)
        }
        val q = queue()
        q.put(
            JSONObject()
                .put("clientOpId", clientOpId)
                .put("label", label)
                .put("type", type)
                .put("ticketId", ticketId)
                .put("payload", payload.toString())
                .put("files", fileNames)
                .put("createdAt", System.currentTimeMillis())
                .put("attempts", 0)
                .put("lastError", "")
                .put("dedupeKey", dedupe ?: "")
                .put("accountScope", CustomerApplication.sessionManager.accountScopeKey())
        )
        saveQueue(q)
        return clientOpId
        } finally { queueLock.unlock() }
    }

    /** Antrekan POST langsung yang idempotent lewat clientRequestId di body. */
    fun enqueueDirect(label: String, path: String, body: JSONObject): String {
        // Darurat massal & POST langsung lain: isi sama = satu antrean.
        val dedupe = "direct:$path:" + dedupeKey("direct", 0, body)
        existingQueuedId(dedupe)?.let { return it }
        queueLock.lock()
        try {
        existingQueuedId(dedupe)?.let { return it }
        val clientOpId = UUID.randomUUID().toString()
        if (!body.has("clientRequestId")) body.put("clientRequestId", clientOpId)
        val q = queue()
        q.put(
            JSONObject()
                .put("clientOpId", clientOpId)
                .put("label", label)
                .put("type", "direct")
                .put("path", path)
                .put("payload", body.toString())
                .put("createdAt", System.currentTimeMillis())
                .put("attempts", 0)
                .put("lastError", "")
                .put("dedupeKey", dedupe)
                .put("accountScope", CustomerApplication.sessionManager.accountScopeKey())
        )
        saveQueue(q)
        return clientOpId
        } finally { queueLock.unlock() }
    }

    fun removeQueued(clientOpId: String) {
        queueLock.lock()
        try {
        val q = queue()
        val out = JSONArray()
        for (i in 0 until q.length()) {
            val item = q.optJSONObject(i) ?: continue
            if (item.optString("clientOpId") == clientOpId) deleteQueuedFiles(item)
            else out.put(item)
        }
        saveQueue(out)
        } finally { queueLock.unlock() }
    }

    private fun deleteQueuedFiles(item: JSONObject) {
        val files = item.optJSONObject("files") ?: return
        files.keys().forEach { field ->
            try { File(queueDir, files.optString(field)).delete() } catch (_: Exception) {}
        }
    }

    private fun parsePayload(item: JSONObject): JSONObject = try {
        JSONObject(item.optString("payload", item.optString("body", "{}")))
    } catch (_: Exception) {
        JSONObject()
    }

    /**
     * Terjemahkan antrean lama (path ops lama dari draf sebelum API nyata ada)
     * ke operasi sync bila fieldnya cukup; selain itu null (tetap antre,
     * tidak dibuang diam-diam, bisa dihapus manual dari halaman).
     */
    private fun translateLegacy(item: JSONObject): JSONObject? {
        val path = item.optString("path")
        if (!path.contains("/ops/")) return null
        val body = parsePayload(item)
        val ticketId = body.optInt("ticketId", 0)
        val converted = JSONObject(item.toString())
        when {
            path.endsWith("/ops/chat/send") -> {
                converted.put("type", "chat_message")
                converted.put("ticketId", ticketId)
                converted.put(
                    "payload",
                    JSONObject()
                        .put("message", body.optString("message"))
                        .put("ticketId", ticketId)
                        .put("clientMessageId", UUID.randomUUID().toString())
                        .toString()
                )
            }
            path.endsWith("/ops/daily-report") -> {
                converted.put("type", "daily_report")
                converted.put(
                    "payload",
                    JSONObject()
                        .put("summary", body.optString("report").ifEmpty { body.optString("summary") })
                        .put("clientReportId", UUID.randomUUID().toString())
                        .toString()
                )
            }
            path.endsWith("/ops/task/action") && ticketId > 0 -> {
                val type = when (body.optString("action")) {
                    "start_travel" -> "trip_started"
                    "arrived" -> "arrived"
                    "start_work" -> "work_started"
                    else -> return null
                }
                if (!body.has("lat") || !body.has("lng")) return null
                converted.put("type", "ticket_event")
                converted.put("ticketId", ticketId)
                converted.put(
                    "payload",
                    JSONObject()
                        .put("type", type)
                        .put("lat", body.optDouble("lat"))
                        .put("lng", body.optDouble("lng"))
                        .put("clientEventId", UUID.randomUUID().toString())
                        .toString()
                )
            }
            else -> return null
        }
        if (converted.optString("clientOpId").isEmpty()) {
            converted.put("clientOpId", UUID.randomUUID().toString())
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
    fun syncQueue(): Pair<Int, Int> {
        if (!syncing.compareAndSet(false, true)) return 0 to queue().length()
        try {
            var sent = 0
            val snapshot = queue()
            if (snapshot.length() == 0) return 0 to 0
            val myScope = CustomerApplication.sessionManager.accountScopeKey()
            val remaining = JSONArray()
            for (i in 0 until snapshot.length()) {
                var item = snapshot.optJSONObject(i) ?: continue
                val itemScope = item.optString("accountScope")
                if (itemScope.isNotEmpty() && itemScope != myScope) {
                    // Milik akun lain: jangan kirim atas nama akun ini.
                    remaining.put(item); continue
                }
                if (item.optString("type").isEmpty() && item.optString("path").isNotEmpty()) {
                    val translated = translateLegacy(item)
                    if (translated == null) {
                        item.put("lastError", "Format antrean lama tidak bisa diterjemahkan ke API server; hapus manual bila sudah tidak diperlukan.")
                        remaining.put(item)
                        continue
                    }
                    item = translated
                }
                val type = item.optString("type")
                val payload = parsePayload(item)
                val result: TechApiResult
                var opOk = false
                var opError = ""
                if (type == "direct") {
                    result = TechOpsApi.post(item.optString("path"), payload)
                    opOk = result.ok
                    opError = result.message
                } else {
                    val operation = JSONObject()
                        .put("clientOpId", item.optString("clientOpId"))
                        .put("type", type)
                        .put("payload", payload)
                    val ticketId = item.optInt("ticketId", 0)
                    if (ticketId > 0) operation.put("ticketId", ticketId)
                    val operations = JSONArray().put(operation)
                    val fileNames = item.optJSONObject("files")
                    result = if (fileNames != null && fileNames.length() > 0) {
                        val files = mutableMapOf<String, File>()
                        fileNames.keys().forEach { field ->
                            files[field] = File(queueDir, fileNames.optString(field))
                        }
                        TechOpsApi.postMultipart(
                            "/api/customer/app/tech/sync",
                            mapOf("operations" to operations.toString()),
                            files
                        )
                    } else {
                        TechOpsApi.post(
                            "/api/customer/app/tech/sync",
                            JSONObject().put("operations", operations)
                        )
                    }
                    if (result.ok) {
                        val first = result.json?.optJSONObject("data")
                            ?.optJSONArray("results")?.optJSONObject(0)
                        opOk = first?.optString("status") == "ok"
                        opError = first?.optString("error").orEmpty()
                            .ifEmpty { if (opOk) "" else "Server menolak operasi sync" }
                    } else {
                        opError = result.message
                    }
                }
                if (opOk) {
                    sent++
                    deleteQueuedFiles(item)
                } else {
                    item.put("attempts", item.optInt("attempts", 0) + 1)
                    item.put("lastError", opError)
                    remaining.put(item)
                    // FIFO ketat: gagal apa pun (offline, server menolak,
                    // berkas hilang) menghentikan antrean di titik ini.
                    // Melompat ke operasi berikutnya bisa membalik urutan
                    // (mis. selesai mendahului event sampai). Entri macet
                    // bisa dihapus manual dari kartu Antrean Offline.
                    for (j in i + 1 until snapshot.length()) {
                        snapshot.optJSONObject(j)?.let { remaining.put(it) }
                    }
                    break
                }
            }
            queueLock.lock()
            try {
                // Entri yang masuk SELAMA sync tidak boleh tertimpa.
                val snapshotIds = (0 until snapshot.length())
                    .mapNotNull { snapshot.optJSONObject(it)?.optString("clientOpId") }.toSet()
                val now = queue()
                val nowIds = (0 until now.length())
                    .mapNotNull { now.optJSONObject(it)?.optString("clientOpId") }.toSet()
                // Entri snapshot yang dihapus manual SELAMA sync tidak
                // boleh hidup lagi dari daftar remaining.
                val kept = JSONArray()
                for (i in 0 until remaining.length()) {
                    val item = remaining.optJSONObject(i) ?: continue
                    val id = item.optString("clientOpId")
                    if (id.isEmpty() || id in nowIds) kept.put(item)
                }
                for (i in 0 until now.length()) {
                    val item = now.optJSONObject(i) ?: continue
                    if (item.optString("clientOpId") !in snapshotIds) kept.put(item)
                }
                saveQueue(kept)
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
    fun putDraft(key: String, value: String) {
        if (value.isEmpty()) prefs.edit().remove(key).commit()
        else prefs.edit().putString(key, value).commit()
    }
    fun clearDraft(key: String) { prefs.edit().remove(key).apply() }

    fun schedule(ticketId: Int): Long = prefs.getLong(scopedKey("schedule", ticketId), 0L)
    fun putSchedule(ticketId: Int, atMillis: Long) {
        prefs.edit().putLong(scopedKey("schedule", ticketId), atMillis).commit()
    }
    fun clearSchedule(ticketId: Int) {
        prefs.edit().remove(scopedKey("schedule", ticketId)).commit()
    }

    /** Daftar lokal (klaim garansi/alat tertinggal) sebagai JSONArray string. */
    private fun listKey(key: String): String =
        "list_" + CustomerApplication.sessionManager.accountScopeKey() + "_" + key

    fun localList(key: String): JSONArray = try {
        JSONArray(prefs.getString(listKey(key), "[]") ?: "[]")
    } catch (_: Exception) {
        JSONArray()
    }

    fun addLocal(key: String, item: JSONObject) {
        val list = localList(key)
        val out = JSONArray().put(item)
        for (i in 0 until minOf(list.length(), 49)) out.put(list.opt(i))
        prefs.edit().putString(listKey(key), out.toString()).commit()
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
    fun decodeSampledFile(file: File, maxSide: Int = 1280): Bitmap? {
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

    fun decodeSampledUri(context: Context, uri: Uri, maxSide: Int = 1280): Bitmap? {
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
    fun burnWatermark(original: Bitmap, lines: List<String>, maxSide: Int = 1280): Bitmap {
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
        return Bitmap.createScaledBitmap(
            bitmap,
            (bitmap.width * ratio).toInt().coerceAtLeast(1),
            (bitmap.height * ratio).toInt().coerceAtLeast(1),
            true
        )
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
        val dir = File(context.cacheDir, "camera").apply { mkdirs() }
        return File(dir, prefix + "_" + System.currentTimeMillis() + ".jpg")
    }
    fun cameraUri(context: Context, file: File): Uri =
        androidx.core.content.FileProvider.getUriForFile(
            context, context.packageName + ".fileprovider", file)

    fun nowText(): String =
        SimpleDateFormat("dd/MM/yyyy HH:mm:ss", Locale("id", "ID")).format(Date())
}

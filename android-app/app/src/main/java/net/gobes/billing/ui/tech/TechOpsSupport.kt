package net.gobes.billing.ui.tech

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Typeface
import android.util.Base64
import android.view.MotionEvent
import android.view.View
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
        get() = json?.optString("message")?.takeIf { it.isNotBlank() }
            ?: error.takeIf { it.isNotBlank() }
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

    /** Multipart: field teks + berkas (foto/tanda tangan). Panggil dari IO. */
    fun postMultipart(
        path: String,
        fields: Map<String, String>,
        files: Map<String, File>
    ): TechApiResult {
        val builder = MultipartBody.Builder().setType(MultipartBody.FORM)
        fields.forEach { (k, v) -> builder.addFormDataPart(k, v) }
        files.forEach { (field, file) ->
            if (file.exists() && file.length() > 0) {
                val type = if (file.name.endsWith(".png", true)) "image/png" else "image/jpeg"
                builder.addFormDataPart(field, file.name, file.asRequestBody(type.toMediaType()))
            }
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
            TechApiResult(0, null, e.message ?: "Koneksi gagal")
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
 * ber-clientRequestId (darurat massal). Foto/tanda tangan disimpan sebagai
 * berkas di filesDir, BUKAN base64 di SharedPreferences, lalu dikirim
 * multipart dengan rujukan payload.beforePhotoField/afterPhotoField/
 * signatureField sesuai kontrak server. Entri hanya dihapus bila server
 * menyatakan ok (termasuk duplicate:true); gagal = tetap antre + lastError.
 */
class TechOpsStore(context: Context) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences("tech_ops", Context.MODE_PRIVATE)
    private val queueDir = File(appContext.filesDir, "tech_ops_queue").apply { mkdirs() }
    private val syncing = AtomicBoolean(false)

    var batterySaver: Boolean
        get() = prefs.getBoolean("battery_saver", false)
        set(value) = prefs.edit().putBoolean("battery_saver", value).apply()

    fun cache(key: String): String = prefs.getString("cache_$key", "") ?: ""
    fun putCache(key: String, value: String) {
        prefs.edit().putString("cache_$key", value)
            .putLong("cache_${key}_at", System.currentTimeMillis()).apply()
    }
    fun cacheTime(key: String): Long = prefs.getLong("cache_${key}_at", 0L)

    fun queue(): JSONArray = try {
        JSONArray(prefs.getString("queue", "[]") ?: "[]")
    } catch (_: Exception) {
        JSONArray()
    }

    private fun saveQueue(q: JSONArray) {
        prefs.edit().putString("queue", q.toString()).apply()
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
        )
        saveQueue(q)
        return clientOpId
    }

    /** Antrekan POST langsung yang idempotent lewat clientRequestId di body. */
    fun enqueueDirect(label: String, path: String, body: JSONObject): String {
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
        )
        saveQueue(q)
        return clientOpId
    }

    fun removeQueued(clientOpId: String) {
        val q = queue()
        val out = JSONArray()
        for (i in 0 until q.length()) {
            val item = q.optJSONObject(i) ?: continue
            if (item.optString("clientOpId") == clientOpId) deleteQueuedFiles(item)
            else out.put(item)
        }
        saveQueue(out)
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
            val remaining = JSONArray()
            for (i in 0 until snapshot.length()) {
                var item = snapshot.optJSONObject(i) ?: continue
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
                    // Offline total: berhenti, sisanya pasti gagal juga dan
                    // urutan FIFO harus dijaga untuk percobaan berikutnya.
                    if (result.code == 0) {
                        for (j in i + 1 until snapshot.length()) {
                            snapshot.optJSONObject(j)?.let { remaining.put(it) }
                        }
                        break
                    }
                }
            }
            saveQueue(remaining)
            return sent to remaining.length()
        } finally {
            syncing.set(false)
        }
    }

    fun travel(ticketId: Int): JSONObject = try {
        JSONObject(prefs.getString("travel_$ticketId", "{}") ?: "{}")
    } catch (_: Exception) {
        JSONObject()
    }

    fun putTravel(ticketId: Int, value: JSONObject) {
        prefs.edit().putString("travel_$ticketId", value.toString()).apply()
    }

    // Draft per akun + tiket: checklist/chat tidak hilang saat pindah
    // langkah/render ulang, dan tidak bocor ke akun/tiket lain. Logout
    // membersihkan awalan draft_/checklist_ dari berkas ini.
    fun draft(key: String): String = prefs.getString(key, "") ?: ""
    fun putDraft(key: String, value: String) {
        if (value.isEmpty()) prefs.edit().remove(key).apply()
        else prefs.edit().putString(key, value).apply()
    }
    fun clearDraft(key: String) { prefs.edit().remove(key).apply() }

    fun schedule(ticketId: Int): Long = prefs.getLong("schedule_$ticketId", 0L)
    fun putSchedule(ticketId: Int, atMillis: Long) {
        prefs.edit().putLong("schedule_$ticketId", atMillis).apply()
    }

    /** Daftar lokal (klaim garansi/alat tertinggal) sebagai JSONArray string. */
    fun localList(key: String): JSONArray = try {
        JSONArray(prefs.getString("list_$key", "[]") ?: "[]")
    } catch (_: Exception) {
        JSONArray()
    }

    fun addLocal(key: String, item: JSONObject) {
        val list = localList(key)
        val out = JSONArray().put(item)
        for (i in 0 until minOf(list.length(), 49)) out.put(list.opt(i))
        prefs.edit().putString("list_$key", out.toString()).apply()
    }
}

/** Foto bukti: cap waktu + GPS + nama dibakar langsung ke piksel gambar. */
object TechPhotoUtil {
    fun burnWatermark(original: Bitmap, lines: List<String>): Bitmap {
        val scaled = scaleDown(original, 1280)
        val mutable = scaled.copy(Bitmap.Config.ARGB_8888, true)
        val canvas = Canvas(mutable)
        val width = mutable.width
        val height = mutable.height
        val fontSize = (width * 0.032f).coerceIn(16f, 44f)
        val padding = fontSize * 0.7f
        val lineGap = fontSize * 0.35f
        val overlayHeight = (fontSize + lineGap) * lines.size + padding * 1.4f
        canvas.drawRect(
            0f, height - overlayHeight, width.toFloat(), height.toFloat(),
            Paint().apply { color = Color.parseColor("#B3000000"); style = Paint.Style.FILL }
        )
        val textPaint = Paint().apply {
            isAntiAlias = true
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            color = Color.WHITE
        }
        var y = height - overlayHeight + padding + fontSize
        lines.forEachIndexed { index, line ->
            textPaint.textSize = if (index == 0) fontSize * 1.05f else fontSize * 0.92f
            textPaint.color = when (index) {
                0 -> Color.parseColor("#7DD3FC")
                lines.lastIndex -> Color.parseColor("#4ADE80")
                else -> Color.WHITE
            }
            canvas.drawText(line, padding, y, textPaint)
            y += fontSize + lineGap
        }
        return mutable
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

    fun nowText(): String =
        SimpleDateFormat("dd/MM/yyyy HH:mm:ss", Locale("id", "ID")).format(Date())
}

/** Kanvas tanda tangan pelanggan: coret dengan jari, bisa dihapus, diekspor PNG. */
class SignatureView(context: Context) : View(context) {
    private val path = Path()
    private val paint = Paint().apply {
        color = Color.parseColor("#0F172A")
        style = Paint.Style.STROKE
        strokeWidth = 6f
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        isAntiAlias = true
    }
    var hasSignature: Boolean = false
        private set
    var onChanged: (() -> Unit)? = null

    init {
        setBackgroundColor(Color.WHITE)
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        canvas.drawPath(path, paint)
        if (!hasSignature) {
            val hint = Paint().apply {
                color = Color.parseColor("#94A3B8")
                textSize = 34f
                isAntiAlias = true
            }
            canvas.drawText("Tanda tangan pelanggan di sini", 28f, height / 2f, hint)
        }
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.action) {
            MotionEvent.ACTION_DOWN -> {
                path.moveTo(event.x, event.y)
                hasSignature = true
                parent?.requestDisallowInterceptTouchEvent(true)
            }
            MotionEvent.ACTION_MOVE -> path.lineTo(event.x, event.y)
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                parent?.requestDisallowInterceptTouchEvent(false)
                onChanged?.invoke()
            }
            else -> return false
        }
        invalidate()
        return true
    }

    fun clear() {
        path.reset()
        hasSignature = false
        invalidate()
        onChanged?.invoke()
    }

    fun toPngBytes(): ByteArray {
        val w = if (width > 0) width else 600
        val h = if (height > 0) height else 300
        val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        canvas.drawColor(Color.WHITE)
        canvas.drawPath(path, paint)
        val stream = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)
        return stream.toByteArray()
    }

    fun toBase64DataUri(): String {
        val w = if (width > 0) width else 600
        val h = if (height > 0) height else 300
        val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        canvas.drawColor(Color.WHITE)
        canvas.drawPath(path, paint)
        val stream = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)
        return "data:image/png;base64," +
            Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
    }
}

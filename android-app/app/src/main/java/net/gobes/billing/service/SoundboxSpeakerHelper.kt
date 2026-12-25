package net.gobes.billing.service

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.audiofx.LoudnessEnhancer
import android.net.Uri
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import android.util.Log
import net.gobes.billing.CustomerApplication
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit
import java.util.Locale

object SoundboxSpeakerHelper {
    private const val TAG = "SoundboxSpeaker"
    private var tts: TextToSpeech? = null
    private var isTtsReady = false
    private var currentMediaPlayer: MediaPlayer? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var pendingLocal: Triple<Context, String, (() -> Unit)?>? = null
    private var pendingError: ((String) -> Unit)? = null
    // Generasi atomik (audit 14): stop/speak bersamaan tidak saling
    // menimpa token; callback lama tidak membunuh suara baru.
    private val speakGeneration = java.util.concurrent.atomic.AtomicInteger(0)
    @Volatile private var pendingCritical = false
    @Volatile private var pendingGeneration = 0

    // Callback terminal pemanggil aktif: pemanggil lain yang
    // menggantikan (generation naik) WAJIB menyelesaikan callback
    // lama tepat sekali, bukan meninggalkannya menggantung
    // (antrean soundbox macet selamanya). Alasan dibedakan lewat
    // awalan pesan error agar antrean bisa memutuskan ulangi
    // kepala (digantikan) vs buang (dihentikan/watchdog).
    const val ERROR_SUPERSEDED = "SUPERSEDED: digantikan suara lain"
    const val ERROR_STOPPED = "STOPPED: suara dihentikan"
    const val ERROR_WATCHDOG = "WATCHDOG: suara tidak selesai tepat waktu"
    private class ActiveCallbacks(
        val onComplete: (() -> Unit)?,
        val onError: ((String) -> Unit)?
    ) {
        val settled = java.util.concurrent.atomic.AtomicBoolean(false)
    }
    @Volatile private var activeCallbacks: ActiveCallbacks? = null

    // Antrean prioritas audit 13 #5/#40: kritis tidak dipotong
    // non-kritis; kritis boleh memotong non-kritis aktif; stop
    // per pemilik (Cindy tidak menghentikan soundbox, sebaliknya).
    // Snapshot kredensial saat antre (audit 15): akun berubah di
    // tengah download tidak mengirim kredensial baru ke base lama.
    private class CredentialSnapshot(
        val scope: String, val baseUrl: String, val voiceToken: String,
        val appToken: String, val cookie: String
    )
    private class SpeechRequest(
        val context: Context, val text: String, val withChime: Boolean,
        val critical: Boolean, val owner: String,
        val onComplete: (() -> Unit)?, val onError: ((String) -> Unit)?,
        val credentials: CredentialSnapshot
    )
    private val speechQueue = mutableListOf<SpeechRequest>()
    private val activeRequest = java.util.concurrent.atomic.AtomicReference<SpeechRequest?>(null)
    @Volatile private var volumeRestore: Triple<Context, Int, Int>? = null

    private fun restoreVolume() {
        val saved = volumeRestore ?: return
        volumeRestore = null
        try {
            val am = saved.first.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            am.setStreamVolume(saved.second, saved.third, 0)
        } catch (_: Exception) {}
    }

    private fun activeScopeKey(): String =
        try { CustomerApplication.sessionManager.accountScopeKey() }
        catch (_: Exception) { "" }

    @Synchronized
    private fun startNextLocked() {
        if (activeRequest.get() != null) return
        // Audit 16 #9: antrean akun lama tidak bunyi sesudah
        // logout/ganti akun. Request bukan scope aktif dibuang +
        // callback diselesaikan tepat sekali (async, di luar lock
        // efektif lewat antrean Main).
        val nowScope = activeScopeKey()
        val stale = speechQueue.filter { it.credentials.scope != nowScope }
        if (stale.isNotEmpty()) {
            speechQueue.removeAll(stale)
            scope.launch {
                stale.forEach {
                    try { it.onError?.invoke(ERROR_STOPPED) } catch (_: Exception) {}
                    try { it.onComplete?.invoke() } catch (_: Exception) {}
                }
            }
        }
        // Kritis pending didahulukan, urutan sesama kritis tetap FIFO.
        val idx = speechQueue.indexOfFirst { it.critical }
            .takeIf { it >= 0 } ?: if (speechQueue.isNotEmpty()) 0 else -1
        if (idx < 0) return
        val req = speechQueue.removeAt(idx)
        if (!activeRequest.compareAndSet(null, req)) { speechQueue.add(0, req); return }
        speakInternal(req.context, req.text, req.withChime, req.critical, req.credentials,
            onComplete = {
                activeRequest.compareAndSet(req, null)
                restoreVolume()
                try { req.onComplete?.invoke() } catch (_: Exception) {}
                synchronized(this) { startNextLocked() }
            },
            onError = { msg -> try { req.onError?.invoke(msg) } catch (_: Exception) {} })
    }

    fun speak(
        context: Context, text: String,
        withChime: Boolean = false, critical: Boolean = false,
        owner: String = "",
        onComplete: (() -> Unit)? = null,
        onError: ((String) -> Unit)? = null
    ) {
        init(context)
        val session = CustomerApplication.sessionManager
        val credentials = CredentialSnapshot(
            try { session.accountScopeKey() } catch (_: Exception) { "" },
            try { session.getServerBaseUrl().trimEnd('/') } catch (_: Exception) { "" },
            try { VoiceApiAuth.effectiveToken(session) } catch (_: Exception) { "" },
            try { session.getAuthToken() } catch (_: Exception) { "" },
            try { session.getWebSessionCookie().trim() } catch (_: Exception) { "" })
        val req = SpeechRequest(context.applicationContext, text.take(2000), withChime,
            critical, owner.ifBlank { "default" }, onComplete, onError, credentials)
        synchronized(this) {
            // Antrean berbatas: non-kritis berlebih ditolak jujur,
            // kritis menggantikan non-kritis tertua.
            if (speechQueue.size >= 50) {
                if (!critical) {
                    try { onError?.invoke("Antrean suara penuh.") } catch (_: Exception) {}
                    try { onComplete?.invoke() } catch (_: Exception) {}
                    return
                }
                val dropIdx = speechQueue.indexOfFirst { !it.critical }
                if (dropIdx >= 0) {
                    val dropped = speechQueue.removeAt(dropIdx)
                    try { dropped.onError?.invoke(ERROR_SUPERSEDED) } catch (_: Exception) {}
                    try { dropped.onComplete?.invoke() } catch (_: Exception) {}
                }
            }
            val active = activeRequest.get()
            if (active != null && critical && !active.critical) {
                // Kritis memotong non-kritis aktif; pending lain tetap antre.
                speechQueue.add(0, req)
                activeRequest.compareAndSet(active, null)
                stopPlaybackInternal(ERROR_SUPERSEDED)
                // Callback aktif lama menyelesaikan dirinya lewat
                // settleActive; mulai kritis sekarang.
                startNextLocked()
            } else {
                speechQueue.add(req)
                startNextLocked()
            }
        }
    }

    /** Audit 16 #9: batalkan semua suara bukan [activeScope]
     * (logout/ganti akun): antrean dibuang, aktif dihentikan,
     * callback tepat sekali, lalu request scope aktif lanjut. */
    fun cancelNotActiveScope(activeScope: String) {
        val removed: List<SpeechRequest>
        val stopActive: Boolean
        synchronized(this) {
            removed = speechQueue.filter { it.credentials.scope != activeScope }
            speechQueue.removeAll(removed)
            stopActive = activeRequest.get()?.let {
                it.credentials.scope != activeScope } == true
            if (stopActive) activeRequest.set(null)
        }
        removed.forEach {
            try { it.onError?.invoke(ERROR_STOPPED) } catch (_: Exception) {}
            try { it.onComplete?.invoke() } catch (_: Exception) {}
        }
        if (stopActive) stopPlaybackInternal(ERROR_STOPPED)
        synchronized(this) { startNextLocked() }
    }

    /** Request owner+scope+teks ini masih aktif/antre? (watchdog) */
    fun isRequestPending(owner: String, scopeKey: String, text: String): Boolean {
        val active = activeRequest.get()
        if (active != null && active.owner == owner &&
            active.credentials.scope == scopeKey && active.text == text)
            return true
        return synchronized(this) {
            speechQueue.any { it.owner == owner &&
                it.credentials.scope == scopeKey && it.text == text }
        }
    }

    /** Stop hanya suara milik [owner]; owner kosong = semua (lama). */
    fun stopCurrentPlayback(owner: String) {
        if (owner.isBlank()) return // owner kosong bukan stop semua
        val removed: List<SpeechRequest>
        val stopActive: Boolean
        synchronized(this) {
            removed = speechQueue.filter { it.owner == owner }
            speechQueue.removeAll(removed)
            stopActive = activeRequest.get()?.owner == owner
            if (stopActive) activeRequest.set(null)
        }
        removed.forEach {
            try { it.onError?.invoke(ERROR_STOPPED) } catch (_: Exception) {}
            try { it.onComplete?.invoke() } catch (_: Exception) {}
        }
        if (stopActive) {
            stopPlaybackInternal(ERROR_STOPPED)
            synchronized(this) { startNextLocked() }
        }
    }

    private fun settleActive(reason: String) {
        val active = activeCallbacks ?: return
        if (!active.settled.compareAndSet(false, true)) return
        if (activeCallbacks === active) activeCallbacks = null
        try { active.onError?.invoke(reason) } catch (_: Exception) {}
        try { active.onComplete?.invoke() } catch (_: Exception) {}
    }

    @Synchronized
    fun init(context: Context) {
        if (tts != null) return
        try {
            tts = TextToSpeech(context.applicationContext) { status ->
                if (status == TextToSpeech.SUCCESS) {
                    val localeId = Locale.forLanguageTag("id-ID")
                    val result = tts?.setLanguage(localeId)
                    if (result == TextToSpeech.LANG_MISSING_DATA || result == TextToSpeech.LANG_NOT_SUPPORTED) {
                        tts?.setLanguage(Locale.getDefault())
                    } else {
                        // Coba aktifkan suara Neural / High-Quality Indonesian jika tersedia di ponsel
                        try {
                            val voices = tts?.voices
                            // Suara lokal saja: suara network bisa diam tanpa data/offline.
                            // Cindy perempuan natural: utamakan nama
                            // perempuan/Gadis/Damayanti + kualitas,
                            // hindari suara laki-laki (Ardi/male).
                            val neural = voices?.filter { it.locale.language == "id" && !it.isNetworkConnectionRequired }
                                ?.maxByOrNull { v ->
                                    val n = v.name.lowercase()
                                    var sc = v.quality
                                    if (listOf("gadis","damayanti","female","woman","perempuan").any { it in n }) sc += 1000
                                    if (listOf("ardi","male","laki").any { it in n }) sc -= 1000
                                    sc
                                }

                            if (neural != null) {
                                tts?.voice = neural
                                Log.i(TAG, "Selected Neural/Network voice: ${neural.name}")
                            }
                        } catch (_: Throwable) {}
                    }
                    tts?.setSpeechRate(0.96f)
                    tts?.setPitch(1.04f)
                    isTtsReady = true
                    Log.i(TAG, "Soundbox TTS Initialized successfully")
                    pendingLocal?.let { (c, t, cb) -> val e = pendingError; val crit = pendingCritical; val gen = pendingGeneration; pendingLocal = null; pendingError = null; speakWithLocalTts(c, t, cb, e, crit, gen) }
                } else {
                    Log.w(TAG, "TTS lokal init gagal status=$status")
                    tts = null; isTtsReady = false
                    val e = pendingError; val cb = pendingLocal?.third
                    pendingLocal = null; pendingError = null
                    e?.invoke("Suara lokal HP tidak tersedia (kode $status). Aktifkan Text-to-Speech Bahasa Indonesia di Pengaturan HP.")
                    cb?.invoke()
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "TTS init error: ${e.message}")
        }
    }

    /**
     * Memainkan bel kasir 2 nada (880Hz -> 1320Hz) sintetis berkualitas tinggi
     */
    fun playChime(critical: Boolean = false) {
        try {
            val sampleRate = 44100
            val dur1 = 0.10 // 880Hz
            val dur2 = 0.40 // 1318.5Hz
            val n1 = (dur1 * sampleRate).toInt()
            val n2 = (dur2 * sampleRate).toInt()
            val total = n1 + n2
            val buffer = ShortArray(total)

            for (i in 0 until n1) {
                val t = i.toDouble() / sampleRate
                val decay = 1.0 - (i.toDouble() / n1) * 0.15
                buffer[i] = (Math.sin(2.0 * Math.PI * 880.0 * t) * Short.MAX_VALUE * 0.4 * decay).toInt().toShort()
            }
            for (i in 0 until n2) {
                val t = i.toDouble() / sampleRate
                val decay = Math.exp(-3.5 * (i.toDouble() / n2))
                buffer[n1 + i] = (Math.sin(2.0 * Math.PI * 1318.5 * t) * Short.MAX_VALUE * 0.45 * decay).toInt().toShort()
            }

            val audioTrack = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(if (critical) AudioAttributes.USAGE_ALARM else AudioAttributes.USAGE_NOTIFICATION_EVENT)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sampleRate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build()
                )
                .setBufferSizeInBytes(total * 2)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .build()

            audioTrack.write(buffer, 0, total)
            // AudioTrack wajib di-release sesudah bunyi (audit 13 #5).
            try {
                audioTrack.notificationMarkerPosition = total
                audioTrack.setPlaybackPositionUpdateListener(
                    object : AudioTrack.OnPlaybackPositionUpdateListener {
                        override fun onMarkerReached(track: AudioTrack?) {
                            try { track?.stop() } catch (_: Exception) {}
                            try { track?.release() } catch (_: Exception) {}
                        }
                        override fun onPeriodicNotification(track: AudioTrack?) {}
                    })
            } catch (_: Exception) {}
            audioTrack.play()
            scope.launch {
                delay(900)
                try { audioTrack.stop() } catch (_: Exception) {}
                try { audioTrack.release() } catch (_: Exception) {}
            }
        } catch (e: Exception) {
            Log.w(TAG, "Chime error: ${e.message}")
        }
    }

    fun stopCurrentPlayback() {
        val removed: List<SpeechRequest>
        synchronized(this) {
            removed = speechQueue.toList(); speechQueue.clear()
            activeRequest.set(null)
        }
        removed.forEach {
            try { it.onError?.invoke(ERROR_STOPPED) } catch (_: Exception) {}
            try { it.onComplete?.invoke() } catch (_: Exception) {}
        }
        stopPlaybackInternal(ERROR_STOPPED)
    }

    /** Watchdog antrean audit 16 #14: HANYA owner ini yang
     * dihentikan. Mengembalikan true bila aktif memang milik
     * [owner]; owner lain (mis. Cindy) tidak dibunuh. */
    fun stopForWatchdog(owner: String = "soundbox"): Boolean {
        val active = activeRequest.get() ?: return false
        if (active.owner != owner) return false
        stopPlaybackInternal(ERROR_WATCHDOG)
        return true
    }

    private fun stopPlaybackInternal(reason: String) {
        // Tangkap hardware LAMA sebelum settle: callback settle bisa
        // memulai suara baru, hardware lama tetap wajib berhenti,
        // hardware baru tidak ikut dihentikan.
        val oldPlayer = currentMediaPlayer
        val token = speakGeneration.incrementAndGet()
        settleActive(reason)
        if (speakGeneration.get() == token) {
            restoreVolume()
            pendingLocal = null; pendingError = null
            try { tts?.stop() } catch (_: Exception) {}
        }
        try { oldPlayer?.stop(); oldPlayer?.release() } catch (_: Exception) {}
        if (currentMediaPlayer === oldPlayer) currentMediaPlayer = null
    }

    /**
     * Memainkan suara AI Neural Indonesia persis seperti yang digunakan di Web Admin.
     * Mengalirkan audio langsung dari server Google ID TTS (/api/voice-assistant/tts).
     * Jika koneksi offline/gagal, otomatis fallback ke TTS lokal dengan suara terbaik.
     */
    private fun speakInternal(
        context: Context,
        text: String,
        withChime: Boolean = false,
        critical: Boolean = false,
        credentials: CredentialSnapshot,
        onComplete: (() -> Unit)? = null,
        onError: ((String) -> Unit)? = null
    ) {
        init(context)
        // Pemanggil sebelumnya diselesaikan tepat sekali
        // (SUPERSEDED), bukan ditinggal menggantung.
        speakGeneration.incrementAndGet()
        settleActive(ERROR_SUPERSEDED)
        pendingLocal = null; pendingError = null
        try { currentMediaPlayer?.stop(); currentMediaPlayer?.release() } catch (_: Exception) {}
        currentMediaPlayer = null
        try { tts?.stop() } catch (_: Exception) {}
        val generation = speakGeneration.incrementAndGet()
        val active = ActiveCallbacks(onComplete, onError)
        activeCallbacks = active
        val wrappedComplete: () -> Unit = {
            if (active.settled.compareAndSet(false, true)) {
                if (activeCallbacks === active) activeCallbacks = null
                restoreVolume()
                try { onComplete?.invoke() } catch (_: Exception) {}
            }
        }
        val wrappedError: (String) -> Unit = { msg ->
            if (!active.settled.get()) {
                try { onError?.invoke(msg) } catch (_: Exception) {}
            }
        }
        // Watchdog internal per generasi (audit 15): utterance/
        // player menggantung dipaksa selesai tepat sekali lalu
        // antrean lanjut, tidak macet selamanya.
        val watchdogMs = (30_000L + text.length * 120L).coerceIn(30_000L, 180_000L)
        scope.launch {
            delay(watchdogMs)
            if (generation == speakGeneration.get() && !active.settled.get()) {
                Log.w(TAG, "Watchdog speaker: paksa selesai generasi $generation")
                stopPlaybackInternal(ERROR_WATCHDOG)
            }
        }
        // Kritis lewat jalur alarm agar terdengar saat HP silent dan
        // jam tenang; volume alarm dinaikkan secukupnya (60%, bukan
        // full) demi kejelasan tanpa memekakkan. Non-kritis jalur media.
        try {
            val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            if (critical) {
                val max = am.getStreamMaxVolume(AudioManager.STREAM_ALARM)
                val target = (max * 0.6f).toInt().coerceAtLeast(1)
                val current = am.getStreamVolume(AudioManager.STREAM_ALARM)
                if (max > 0 && current < target) {
                    // Volume asal dipulihkan sesudah suara selesai (#5).
                    if (volumeRestore == null) volumeRestore = Triple(
                        context.applicationContext, AudioManager.STREAM_ALARM, current)
                    am.setStreamVolume(AudioManager.STREAM_ALARM, target, 0)
                }
            } else {
                val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                val current = am.getStreamVolume(AudioManager.STREAM_MUSIC)
                if (current == 0 && max > 0) {
                    if (volumeRestore == null) volumeRestore = Triple(
                        context.applicationContext, AudioManager.STREAM_MUSIC, current)
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, (max * 0.3f).toInt().coerceAtLeast(1), 0)
                }
            }
        } catch (_: Exception) {}

        scope.launch {
            if (withChime) {
                playChime(critical)
                delay(380)
            }
            if (generation != speakGeneration.get()) { wrappedComplete(); return@launch }
            val clean = cleanForSpeech(text)
            if (clean.isBlank()) {
                wrappedError("Teks suara kosong.")
                wrappedComplete()
                return@launch
            }
            val baseUrl = credentials.baseUrl
            if (baseUrl.isNotBlank()) {
                playFromServerTts(context, clean, credentials, generation, wrappedComplete, wrappedError, critical)
            } else {
                speakWithLocalTts(context, clean, wrappedComplete, wrappedError, critical, generation)
            }
        }
    }

    private fun chunkText(text: String, maxLen: Int): List<String> {
        val out = mutableListOf<String>()
        var cur = ""
        for (word in text.split(Regex("\\s+"))) {
            if (word.isEmpty()) continue
            if (cur.isNotEmpty() && cur.length + 1 + word.length > maxLen) {
                out.add(cur); cur = word
            } else {
                cur = if (cur.isEmpty()) word else "$cur $word"
            }
            // Kata tunggal sangat panjang dipotong paksa.
            while (cur.length > maxLen) {
                var cut = maxLen
                if (cut > 1 && Character.isHighSurrogate(cur[cut - 1])) cut--
                out.add(cur.substring(0, cut)); cur = cur.substring(cut)
            }
        }
        if (cur.isNotBlank()) out.add(cur)
        return out
    }

    private fun isMp3(bytes: ByteArray): Boolean {
        // Header MP3 yang menentukan, bukan ukuran (audit 14):
        // MP3 pendek sah tidak ditolak; HTML/error panjang tidak lolos.
        if (bytes.size < 4) return false
        if (bytes[0] == 'I'.code.toByte() && bytes[1] == 'D'.code.toByte() &&
            bytes[2] == '3'.code.toByte()) return bytes.size > 10
        // Frame sync MPEG audio: 11 bit sync, versi/layer bukan
        // reserved, bitrate index bukan 0/15, sample rate bukan 3.
        if (bytes[0] != 0xFF.toByte() || (bytes[1].toInt() and 0xE0) != 0xE0) return false
        val version = (bytes[1].toInt() shr 3) and 0x3
        val layer = (bytes[1].toInt() shr 1) and 0x3
        val bitrate = (bytes[2].toInt() shr 4) and 0xF
        val sampleRate = (bytes[2].toInt() shr 2) and 0x3
        return version != 1 && layer != 0 && bitrate != 0 && bitrate != 15 &&
            sampleRate != 3
    }

    private fun playFromServerTts(
        context: Context,
        cleanText: String,
        credentials: CredentialSnapshot,
        generation: Int,
        onComplete: (() -> Unit)?,
        onError: ((String) -> Unit)?,
        critical: Boolean = false
    ) {
        // Teks panjang dipecah <=150 karakter per permintaan: URL GET
        // jawaban AI panjang sebelumnya bisa ditolak server/proxy dan
        // suara hilang diam-diam. Audio divalidasi header MP3, redirect
        // login tidak diikuti, token disinkron ulang sekali bila 401/302.
        scope.launch(Dispatchers.IO) {
            val session = CustomerApplication.sessionManager
            val baseUrl = credentials.baseUrl
            val client = OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .followRedirects(false)
                .build()
            var voiceToken = credentials.voiceToken
            var retriedAuth = false
            var lastError = ""

            fun readBounded(resp: okhttp3.Response, maxBytes: Int): ByteArray? {
                val body = resp.body ?: return null
                val declared = body.contentLength()
                if (declared > maxBytes) return null
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(8192)
                body.byteStream().use { input ->
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        if (out.size() + n > maxBytes) return null
                        out.write(buf, 0, n)
                    }
                }
                return out.toByteArray()
            }
            fun download(chunk: String): File? {
                // POST saja (audit 15): teks tidak pernah di URL GET.
                for (path in listOf("/admin/api/voice-assistant/tts", "/api/voice-assistant/tts")) {
                    try {
                        val builder = Request.Builder().url("$baseUrl$path")
                            .post(org.json.JSONObject().put("text", chunk).toString()
                                .toRequestBody("application/json; charset=utf-8".toMediaType()))
                        if (voiceToken.isNotEmpty()) builder.addHeader("x-api-token", voiceToken)
                        if (credentials.appToken.isNotEmpty()) {
                            builder.addHeader("Authorization", "Bearer " + credentials.appToken)
                        }
                        if (credentials.cookie.isNotEmpty()) {
                            builder.addHeader("Cookie", credentials.cookie)
                        }
                        client.newCall(builder.build()).execute().use { resp ->
                            val bytes = if (resp.isSuccessful) readBounded(resp, 512 * 1024) else null
                            if (resp.isSuccessful && bytes != null && isMp3(bytes)) {
                                val tmp = File(context.cacheDir,
                                    "ai_tts_" + java.util.UUID.randomUUID() + ".tmp")
                                val f = File(context.cacheDir,
                                    "ai_tts_" + java.util.UUID.randomUUID() + ".mp3")
                                tmp.writeBytes(bytes)
                                if (!tmp.renameTo(f)) { tmp.delete(); return null }
                                return f
                            }
                            lastError = "$path HTTP ${resp.code}"
                            Log.w(TAG, "Server TTS gagal: $lastError")
                            if ((resp.code == 401 || resp.code == 403 || resp.code in 300..399) &&
                                !retriedAuth &&
                                session.accountScopeKey() == credentials.scope) {
                                retriedAuth = true
                                val synced = VoiceApiAuth.syncTokenFromSettings(
                                    client, baseUrl, session, credentials.scope)
                                if (synced.isNotEmpty() && synced != voiceToken) {
                                    voiceToken = synced
                                    return download(chunk)
                                }
                            }
                        }
                    } catch (e: Exception) {
                        lastError = "$path ${e.message}"
                        Log.w(TAG, "Server TTS error: $lastError")
                    }
                }
                return null
            }

            val chunks = chunkText(cleanText.take(2000), 150).take(14)
            val files = mutableListOf<File>()
            var totalAudioBytes = 0L
            for (chunk in chunks) {
                if (generation != speakGeneration.get()) { files.forEach { it.delete() }; onComplete?.invoke(); return@launch }
                val f = download(chunk)
                if (f == null) break
                totalAudioBytes += f.length()
                if (totalAudioBytes > 4 * 1024 * 1024L) { f.delete(); break }
                files.add(f)
            }
            if (files.size < chunks.size) {
                files.forEach { it.delete() }
                Log.w(TAG, "Server TTS gagal ($lastError), fallback TTS lokal")
                withContext(Dispatchers.Main) {
                    if (generation == speakGeneration.get()) {
                        speakWithLocalTts(context, cleanText, onComplete, { localErr ->
                            onError?.invoke("Suara server gagal ($lastError). $localErr")
                        }, critical, generation)
                    } else onComplete?.invoke()
                }
                return@launch
            }
            withContext(Dispatchers.Main) {
                if (generation == speakGeneration.get()) {
                    playFilesSequentially(context, files, 0, cleanText, generation, onComplete, onError, critical)
                } else { files.forEach { it.delete() }; onComplete?.invoke() }
            }
        }
    }

    private fun playFilesSequentially(
        context: Context,
        files: List<File>,
        index: Int,
        cleanText: String,
        generation: Int,
        onComplete: (() -> Unit)?,
        onError: ((String) -> Unit)?,
        critical: Boolean = false
    ) {
        if (index >= files.size) { onComplete?.invoke(); return }
        val file = files[index]
        val settledFlag = java.util.concurrent.atomic.AtomicBoolean(false)
        var started = false
        var enhancer: LoudnessEnhancer? = null
        fun fail(reason: String) {
            if (!settledFlag.compareAndSet(false, true)) return
            try { enhancer?.release() } catch (_: Exception) {}
            files.forEach { it.delete() }
            if (generation != speakGeneration.get()) { onComplete?.invoke(); return }
            // Satu jalur suara saja: fallback lokal hanya bila audio server
            // belum pernah bunyi. Bila sudah bunyi lalu gagal di tengah,
            // jangan ulangi teks yang sama dengan TTS lokal (dobel).
            if (started || index > 0) {
                Log.w(TAG, "MediaPlayer TTS gagal sesudah bunyi: $reason, tidak fallback agar tidak dobel")
                onError?.invoke("Audio server terputus di tengah ($reason).")
                onComplete?.invoke()
            } else {
                Log.w(TAG, "MediaPlayer TTS gagal: $reason, fallback lokal")
                speakWithLocalTts(context, cleanText, onComplete, { localErr ->
                    onError?.invoke("Audio server tidak bisa diputar ($reason). $localErr")
                }, critical, generation)
            }
        }
        try {
            val player = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .setUsage(if (critical) AudioAttributes.USAGE_ALARM else AudioAttributes.USAGE_MEDIA)
                        .build()
                )
                setVolume(1.0f, 1.0f)
                // Audio TTS server pelan: perkuat gain +6 dB supaya jelas
                // di volume HP normal, tanpa memaksa volume HP full.
                try {
                    enhancer = LoudnessEnhancer(audioSessionId).apply { setTargetGain(600); enabled = true }
                } catch (_: Exception) {}
                setDataSource(file.absolutePath)
                setOnPreparedListener { mp ->
                    if (generation != speakGeneration.get()) { mp.release(); onComplete?.invoke(); return@setOnPreparedListener }
                    started = true; mp.start()
                }
                setOnCompletionListener { mp ->
                    if (!settledFlag.compareAndSet(false, true)) return@setOnCompletionListener
                    try { enhancer?.release() } catch (_: Exception) {}
                    mp.release(); file.delete()
                    if (currentMediaPlayer == mp) currentMediaPlayer = null
                    if (generation == speakGeneration.get()) {
                        playFilesSequentially(context, files, index + 1, cleanText, generation, onComplete, onError, critical)
                    } else onComplete?.invoke()
                }
                setOnErrorListener { mp, what, extra ->
                    try { enhancer?.release() } catch (_: Exception) {}
                    mp.release()
                    if (currentMediaPlayer == mp) currentMediaPlayer = null
                    fail("kode $what/$extra")
                    true
                }
                prepareAsync()
            }
            currentMediaPlayer = player
            // Watchdog hanya bila audio belum mulai bunyi dalam 6 detik.
            // Audio yang sudah bunyi tidak boleh dipotong watchdog, karena
            // fallback lokal sesudahnya membuat suara dobel.
            scope.launch {
                delay(6000)
                if (!started && !settledFlag.get() && generation == speakGeneration.get() && currentMediaPlayer == player) {
                    try { player.release() } catch (_: Exception) {}
                    currentMediaPlayer = null
                    fail("timeout memutar audio")
                }
            }
        } catch (e: Exception) {
            fail(e.message ?: "error pemutar")
        }
    }

    private fun speakWithLocalTts(
        context: Context,
        text: String,
        onComplete: (() -> Unit)?,
        onError: ((String) -> Unit)? = null,
        critical: Boolean = false,
        generation: Int = speakGeneration.get()
    ) {
        if (generation != speakGeneration.get()) { onComplete?.invoke(); return }
        try { currentMediaPlayer?.stop(); currentMediaPlayer?.release() } catch (_: Exception) {}
        currentMediaPlayer = null
        if (!isTtsReady || tts == null) {
            pendingLocal = Triple(context, text, onComplete)
            pendingError = onError
            pendingCritical = critical
            pendingGeneration = generation
            init(context)
            scope.launch {
                delay(5000)
                if (pendingLocal?.second == text && pendingGeneration == generation && !isTtsReady) {
                    pendingLocal = null; pendingError = null
                    Log.w(TAG, "TTS lokal tidak siap dalam 5 detik")
                    onError?.invoke("Suara lokal HP tidak siap. Aktifkan Text-to-Speech Bahasa Indonesia di Pengaturan HP.")
                    onComplete?.invoke()
                }
            }
            return
        }
        // Teks panjang dipecah dan diantrekan; kegagalan utterance
        // dilaporkan, bukan diam.
        val chunks = chunkText(text, 900)
        // Utterance ID unik per generasi (audit 14): callback
        // utterance lama tidak menyelesaikan/mengacaukan suara baru.
        val utterancePrefix = "soundbox_g${generation}_${System.nanoTime()}_"
        val pendingUtterances = java.util.Collections.synchronizedSet(
            chunks.indices.map { utterancePrefix + it }.toMutableSet())
        val startedFlag = java.util.concurrent.atomic.AtomicBoolean(false)
        val reportedFlag = java.util.concurrent.atomic.AtomicBoolean(false)
        fun doneOne(utteranceId: String?) {
            if (utteranceId != null && !pendingUtterances.remove(utteranceId)) return
            if (pendingUtterances.isEmpty()) onComplete?.invoke()
        }
        fun report(msg: String) {
            if (reportedFlag.compareAndSet(false, true)) onError?.invoke(msg)
        }
        try {
            tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {
                    if (utteranceId != null && utteranceId in pendingUtterances) startedFlag.set(true)
                }
                override fun onDone(utteranceId: String?) { scope.launch { doneOne(utteranceId) } }
                override fun onError(utteranceId: String?) {
                    scope.launch { report("Suara lokal HP gagal membacakan teks."); doneOne(utteranceId) }
                }
                override fun onError(utteranceId: String?, errorCode: Int) {
                    scope.launch { report("Suara lokal HP gagal (kode $errorCode). Periksa Text-to-Speech Bahasa Indonesia di Pengaturan HP."); doneOne(utteranceId) }
                }
            })
            val params = android.os.Bundle().apply {
                putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f)
                putInt(TextToSpeech.Engine.KEY_PARAM_STREAM, if (critical) AudioManager.STREAM_ALARM else AudioManager.STREAM_MUSIC)
            }
            chunks.forEachIndexed { i, chunk ->
                val mode = if (i == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
                val r = tts?.speak(chunk, mode, params, utterancePrefix + i)
                if (r == TextToSpeech.ERROR) {
                    report("Suara lokal HP menolak teks. Periksa Text-to-Speech Bahasa Indonesia di Pengaturan HP.")
                    doneOne(utterancePrefix + i)
                }
            }
            scope.launch {
                delay(4000)
                if (!startedFlag.get() && pendingUtterances.isNotEmpty()) {
                    report("Suara tidak mulai dalam 4 detik. Periksa volume media dan Text-to-Speech Bahasa Indonesia di Pengaturan HP.")
                }
            }
            // Watchdog penyelesaian utterance menggantung.
            scope.launch {
                delay((20_000L + text.length * 120L).coerceIn(20_000L, 180_000L))
                if (generation == speakGeneration.get() && pendingUtterances.isNotEmpty()) {
                    try { tts?.stop() } catch (_: Exception) {}
                    pendingUtterances.clear()
                    report("Suara lokal HP tidak selesai tepat waktu.")
                    onComplete?.invoke()
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Local TTS speak error: ${e.message}")
            report("Suara lokal HP error: ${e.message}")
            onComplete?.invoke()
        }
    }

    private fun cleanForSpeech(raw: String): String {
        return raw
            .replace(Regex("```[\\s\\S]*?```"), " ")
            .replace(Regex("`([^`]+)`")) { it.groupValues[1] }
            .replace(Regex("\\[([^\\]]+)\\]\\([^)]+\\)")) { it.groupValues[1] }
            .replace(Regex("<[^>]+>"), " ")
            // Simbol/huruf yang tidak seharusnya dibaca: IP, URL,
            // MAC, kode invoice/voucher/token, nomor pagar.
            .replace(Regex("(?i)https?://\\S+"), " ")
            .replace(Regex("\\b(?:\\d{1,3}\\.){3}\\d{1,3}(?::\\d+)?\\b"), " ")
            .replace(Regex("(?i)\\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\\b"), " ")
            .replace(Regex("#\\d+\\b"), " ")
            .replace(Regex("\\b[A-Z]{2,}-[A-Z0-9]+(?:-[A-Z0-9]+)*\\b"), " ")
            .replace(Regex("(?i)\\b(?=[a-z0-9]*\\d)(?=[a-z0-9]*[a-z])[a-z0-9]{10,}\\b"), " ")
            .replace(Regex("(?i)\\bRp\\.?\\s*([0-9.,]+)")) { it.groupValues[1] + " rupiah" }
            .replace(Regex("(?i)-(\\d+(?:\\.\\d+)?)\\s*(?:dBm)\\b")) {
                "minus " + it.groupValues[1] + " desibel"
            }
            .replace(Regex("(?i)\\b(\\d+(?:\\.\\d+)?)\\s*(?:dBm)\\b")) {
                it.groupValues[1] + " desibel"
            }
            .replace(Regex("\\$\\d+"), " ")
            .replace(Regex("(?i)\\bRX\\s*Power\\b"), "daya sinyal")
            .replace(Regex("(?i)\\bTX\\s*Power\\b"), "daya kirim")
            .replace(Regex("(?i)\\bONU\\b|\\bONT\\b"), "modem")
            .replace(Regex("(?i)\\bPPPoE\\b"), "pe pe po e")
            .replace(Regex("(?i)\\bSSID\\b"), "nama wifi")
            .replace(Regex("(?i)\\bQRIS\\b"), "kris")
            .replace(Regex("[🟢🔴🟡⚪⚫🟠🔵🟣🟥🟩🟦🟧🟨⭕❌✅⚠️💡🤖🧾💳📡📶🔒🔓🔄🔑👉⏱️📱🔧🏷️💾💬⚙️🛡️💰📋🙏✔️✖️]"), " ")
            .replace(Regex("[\\p{So}\\p{Cn}]"), " ")
            .replace(Regex("[*_~#|\\\\^$<>\\[\\]{}()•·▪▫➢➔★☆✓✕✖]"), " ")
            .replace(Regex("[^\\p{L}\\p{N}\\s,.\\?!]"), " ")
            .replace(Regex("\\s+"), " ")
            .trim()
    }

    fun shutdown() {
        stopCurrentPlayback()
        try {
            tts?.stop()
            tts?.shutdown()
            tts = null
            isTtsReady = false
        } catch (_: Exception) {}
    }
}

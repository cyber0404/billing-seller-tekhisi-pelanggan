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
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.net.URLEncoder
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit
import java.util.Locale

object SoundboxSpeakerHelper {
    private const val TAG = "SoundboxSpeaker"
    private var tts: TextToSpeech? = null
    private var isTtsReady = false
    private var currentMediaPlayer: MediaPlayer? = null
    private val scope = CoroutineScope(Dispatchers.Main)
    private var pendingLocal: Triple<Context, String, (() -> Unit)?>? = null
    private var pendingError: ((String) -> Unit)? = null
    @Volatile private var speakGeneration = 0
    @Volatile private var pendingCritical = false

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
                            val neural = voices?.filter { it.locale.language == "id" && !it.isNetworkConnectionRequired }
                                ?.maxByOrNull { it.quality }

                            if (neural != null) {
                                tts?.voice = neural
                                Log.i(TAG, "Selected Neural/Network voice: ${neural.name}")
                            }
                        } catch (_: Throwable) {}
                    }
                    tts?.setSpeechRate(1.0f)
                    tts?.setPitch(1.0f)
                    isTtsReady = true
                    Log.i(TAG, "Soundbox TTS Initialized successfully")
                    pendingLocal?.let { (c, t, cb) -> val e = pendingError; val crit = pendingCritical; pendingLocal = null; pendingError = null; speakWithLocalTts(c, t, cb, e, crit) }
                } else {
                    Log.w(TAG, "TTS lokal init gagal status=$status")
                    tts = null; isTtsReady = false
                    val e = pendingError; pendingLocal = null; pendingError = null
                    e?.invoke("Suara lokal HP tidak tersedia (kode $status). Aktifkan Text-to-Speech Bahasa Indonesia di Pengaturan HP.")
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
            audioTrack.play()
        } catch (e: Exception) {
            Log.w(TAG, "Chime error: ${e.message}")
        }
    }

    fun stopCurrentPlayback() {
        pendingLocal = null; pendingError = null
        try {
            currentMediaPlayer?.stop()
            currentMediaPlayer?.release()
        } catch (_: Exception) {}
        currentMediaPlayer = null

        try {
            tts?.stop()
        } catch (_: Exception) {}
    }

    /**
     * Memainkan suara AI Neural Indonesia persis seperti yang digunakan di Web Admin.
     * Mengalirkan audio langsung dari server Google ID TTS (/api/voice-assistant/tts).
     * Jika koneksi offline/gagal, otomatis fallback ke TTS lokal dengan suara terbaik.
     */
    fun speak(
        context: Context,
        text: String,
        withChime: Boolean = true,
        critical: Boolean = false,
        onComplete: (() -> Unit)? = null,
        onError: ((String) -> Unit)? = null
    ) {
        init(context)
        stopCurrentPlayback()
        val generation = ++speakGeneration
        // Kritis lewat jalur alarm agar terdengar saat HP silent dan
        // jam tenang; volume alarm dinaikkan secukupnya (60%, bukan
        // full) demi kejelasan tanpa memekakkan. Non-kritis jalur media.
        try {
            val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            if (critical) {
                val max = am.getStreamMaxVolume(AudioManager.STREAM_ALARM)
                val target = (max * 0.6f).toInt().coerceAtLeast(1)
                if (max > 0 && am.getStreamVolume(AudioManager.STREAM_ALARM) < target) {
                    am.setStreamVolume(AudioManager.STREAM_ALARM, target, 0)
                }
            } else {
                val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                if (am.getStreamVolume(AudioManager.STREAM_MUSIC) == 0 && max > 0) {
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, (max * 0.3f).toInt().coerceAtLeast(1), 0)
                }
            }
        } catch (_: Exception) {}

        scope.launch {
            if (withChime) {
                playChime(critical)
                delay(380)
            }
            val clean = cleanForSpeech(text)
            if (clean.isBlank()) {
                onError?.invoke("Teks suara kosong.")
                onComplete?.invoke()
                return@launch
            }
            var baseUrl = ""
            try {
                baseUrl = CustomerApplication.sessionManager.getServerBaseUrl().trimEnd('/')
            } catch (_: Exception) {}
            if (baseUrl.isNotBlank()) {
                playFromServerTts(context, clean, baseUrl, generation, onComplete, onError, critical)
            } else {
                speakWithLocalTts(context, clean, onComplete, onError, critical)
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
                out.add(cur.substring(0, maxLen)); cur = cur.substring(maxLen)
            }
        }
        if (cur.isNotBlank()) out.add(cur)
        return out
    }

    private fun isMp3(bytes: ByteArray): Boolean {
        if (bytes.size < 500) return false
        if (bytes[0] == 'I'.code.toByte() && bytes[1] == 'D'.code.toByte() && bytes[2] == '3'.code.toByte()) return true
        return bytes[0] == 0xFF.toByte() && (bytes[1].toInt() and 0xE0) == 0xE0
    }

    private fun playFromServerTts(
        context: Context,
        cleanText: String,
        baseUrl: String,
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
            val client = OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .followRedirects(false)
                .build()
            var voiceToken = VoiceApiAuth.effectiveToken(session)
            var retriedAuth = false
            var lastError = ""

            fun download(chunk: String): File? {
                val encoded = URLEncoder.encode(chunk, "UTF-8")
                for (path in listOf("/admin/api/voice-assistant/tts", "/api/voice-assistant/tts")) {
                    try {
                        val url = "$baseUrl$path?text=$encoded" +
                            if (voiceToken.isNotEmpty()) "&token=" + URLEncoder.encode(voiceToken, "UTF-8") else ""
                        val builder = Request.Builder().url(url)
                        if (voiceToken.isNotEmpty()) builder.addHeader("x-api-token", voiceToken)
                        val appToken = try { session.getAuthToken() } catch (_: Exception) { "" }
                        if (appToken.isNotEmpty()) builder.addHeader("Authorization", "Bearer $appToken")
                        val cookie = session.getWebSessionCookie().trim()
                        if (cookie.isNotEmpty()) builder.addHeader("Cookie", cookie)
                        client.newCall(builder.build()).execute().use { resp ->
                            val bytes = resp.body?.bytes()
                            if (resp.isSuccessful && bytes != null && isMp3(bytes)) {
                                val f = File(context.cacheDir, "ai_tts_${System.currentTimeMillis()}_${chunk.hashCode()}.mp3")
                                f.writeBytes(bytes)
                                return f
                            }
                            lastError = "$path HTTP ${resp.code} ${bytes?.size ?: 0}B"
                            Log.w(TAG, "Server TTS gagal: $lastError")
                            if ((resp.code == 401 || resp.code == 403 || resp.code in 300..399) && !retriedAuth) {
                                retriedAuth = true
                                val synced = VoiceApiAuth.syncTokenFromSettings(client, baseUrl, session)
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

            val chunks = chunkText(cleanText, 150)
            val files = mutableListOf<File>()
            for (chunk in chunks) {
                if (generation != speakGeneration) { files.forEach { it.delete() }; return@launch }
                val f = download(chunk)
                if (f == null) break
                files.add(f)
            }
            if (files.size < chunks.size) {
                files.forEach { it.delete() }
                Log.w(TAG, "Server TTS gagal ($lastError), fallback TTS lokal")
                withContext(Dispatchers.Main) {
                    if (generation == speakGeneration) {
                        speakWithLocalTts(context, cleanText, onComplete, { localErr ->
                            onError?.invoke("Suara server gagal ($lastError). $localErr")
                        }, critical)
                    }
                }
                return@launch
            }
            withContext(Dispatchers.Main) {
                if (generation == speakGeneration) {
                    playFilesSequentially(context, files, 0, cleanText, generation, onComplete, onError, critical)
                } else files.forEach { it.delete() }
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
        var settled = false
        var started = false
        var enhancer: LoudnessEnhancer? = null
        fun fail(reason: String) {
            if (settled) return; settled = true
            files.forEach { it.delete() }
            if (generation != speakGeneration) return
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
                }, critical)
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
                    if (generation != speakGeneration) { mp.release(); return@setOnPreparedListener }
                    started = true; mp.start()
                }
                setOnCompletionListener { mp ->
                    if (settled) return@setOnCompletionListener; settled = true
                    try { enhancer?.release() } catch (_: Exception) {}
                    mp.release(); file.delete()
                    if (currentMediaPlayer == mp) currentMediaPlayer = null
                    if (generation == speakGeneration) {
                        playFilesSequentially(context, files, index + 1, cleanText, generation, onComplete, onError, critical)
                    }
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
                if (!started && !settled && generation == speakGeneration && currentMediaPlayer == player) {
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
        critical: Boolean = false
    ) {
        try { currentMediaPlayer?.stop(); currentMediaPlayer?.release() } catch (_: Exception) {}
        currentMediaPlayer = null
        if (!isTtsReady || tts == null) {
            pendingLocal = Triple(context, text, onComplete)
            pendingError = onError
            pendingCritical = critical
            init(context)
            scope.launch {
                delay(5000)
                if (pendingLocal?.second == text && !isTtsReady) {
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
        var remaining = chunks.size
        var started = false
        var reported = false
        fun doneOne() {
            remaining--
            if (remaining <= 0) onComplete?.invoke()
        }
        fun report(msg: String) {
            if (!reported) { reported = true; onError?.invoke(msg) }
        }
        try {
            tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) { started = true }
                override fun onDone(utteranceId: String?) { scope.launch { doneOne() } }
                override fun onError(utteranceId: String?) {
                    scope.launch { report("Suara lokal HP gagal membacakan teks."); doneOne() }
                }
                override fun onError(utteranceId: String?, errorCode: Int) {
                    scope.launch { report("Suara lokal HP gagal (kode $errorCode). Periksa Text-to-Speech Bahasa Indonesia di Pengaturan HP."); doneOne() }
                }
            })
            val params = android.os.Bundle().apply {
                putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f)
                putInt(TextToSpeech.Engine.KEY_PARAM_STREAM, if (critical) AudioManager.STREAM_ALARM else AudioManager.STREAM_MUSIC)
            }
            chunks.forEachIndexed { i, chunk ->
                val mode = if (i == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
                val r = tts?.speak(chunk, mode, params, "soundbox_${System.currentTimeMillis()}_$i")
                if (r == TextToSpeech.ERROR) {
                    report("Suara lokal HP menolak teks. Periksa Text-to-Speech Bahasa Indonesia di Pengaturan HP.")
                    doneOne()
                }
            }
            scope.launch {
                delay(4000)
                if (!started && remaining > 0) {
                    report("Suara tidak mulai dalam 4 detik. Periksa volume media dan Text-to-Speech Bahasa Indonesia di Pengaturan HP.")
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

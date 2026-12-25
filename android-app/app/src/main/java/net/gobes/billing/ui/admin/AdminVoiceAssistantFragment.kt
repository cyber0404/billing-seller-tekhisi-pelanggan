package net.gobes.billing.ui.admin

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.Manifest
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.*
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.widget.SwitchCompat
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.service.SoundboxSpeakerHelper
import net.gobes.billing.service.VoiceApiAuth
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.dpPx
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AdminVoiceAssistantFragment : Fragment() {

    private fun httpClient() = OkHttpClient.Builder()
        .connectTimeout(25, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        // Endpoint /admin/... menjawab redirect ke halaman login bila sesi
        // tidak diterima; jangan ikuti redirect agar 302 tidak menyamar
        // sebagai jawaban AI sukses (HTML login).
        .followRedirects(false)
        .build()

    private fun getBaseUrl(): String {
        val b = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (b.endsWith("/")) b.dropLast(1) else b
    }

    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    /**
     * Audit 17 #11: callback TTS Cindy settle TEPAT SEKALI.
     * Speaker bisa memanggil onError lalu onComplete (atau
     * sebaliknya) untuk ucapan yang sama; tanpa penjaga ini
     * status/restart wake/toast berjalan dobel.
     */
    // Audit 18 #7: generasi TTS Cindy. Ucapan baru/stop/pindah
    // halaman menaikkan generasi; callback ucapan lama yang
    // datang belakangan tidak menyentuh status/pertanyaan baru.
    @Volatile private var cindyTtsGeneration = 0
    private fun speakCindyOnce(
        ctx: android.content.Context, text: String,
        onComplete: () -> Unit, onError: (String) -> Unit
    ) {
        val myTtsGen = ++cindyTtsGeneration
        val settled = java.util.concurrent.atomic.AtomicBoolean(false)
        fun settleComplete() {
            if (myTtsGen != cindyTtsGeneration) return
            if (settled.compareAndSet(false, true)) onComplete()
        }
        fun settleError(err: String) {
            if (myTtsGen != cindyTtsGeneration) return
            if (settled.compareAndSet(false, true)) onError(err)
        }
        SoundboxSpeakerHelper.speak(ctx, text, withChime = false,
            owner = "cindy",
            onComplete = { settleComplete() },
            onError = { err -> settleError(err) })
    }

    private lateinit var contentContainer: LinearLayout
    private lateinit var transcriptContainer: LinearLayout
    private lateinit var transcriptScroll: ScrollView
    private lateinit var tvOrbStatus: TextView
    private lateinit var orbButton: FrameLayout
    private lateinit var progressBar: ProgressBar

    // Speech-to-Text via RecognizerIntent (tanpa izin rekam untuk
    // ketuk-bola; wake word memakai SpeechRecognizer + izin mic).
    private val speechRecognizerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val matches = result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
        val spokenText = matches?.firstOrNull()?.trim()
        if (result.resultCode == Activity.RESULT_OK && !spokenText.isNullOrEmpty()) {
            sendQuestionToAi(spokenText)
        } else {
            // Batal/tidak terdengar: beri tahu jelas, lingkaran tidak
            // diam membingungkan (terutama teknisi di lapangan).
            if (::tvOrbStatus.isInitialized) {
                tvOrbStatus.text = "Suara tidak terdengar. Ketuk bola lalu bicara dekat HP, atau ketik pertanyaan."
            }
            Toast.makeText(requireContext(),
                "Suara tidak terdengar. Coba lagi di tempat lebih tenang, atau ketik pertanyaan.",
                Toast.LENGTH_LONG).show()
        }
    }

    // ── Wake word "Halo Cindy" ─────────────────────────────────────
    // Batas jujur Android: hanya mendengar selama layar Cindy ini
    // terbuka dan aplikasi di depan. Saat layar mati/aplikasi
    // ditutup tidak mendengar (butuh layanan latar khusus + izin
    // tambahan, tidak dipasang diam-diam).
    private var wakeRecognizer: SpeechRecognizer? = null
    private var wakeEnabled = false
    private var awaitingQuestion = false
    private var wakeRestartCount = 0
    private var wakeWindowStartAt = 0L
    private var questionActive = false
    // Generasi pertanyaan (audit 18 #2): reset questionActive
    // hanya oleh pertanyaan yang memilikinya.
    @Volatile private var questionGeneration = 0
    private var lastGreetingScope = ""
    private var lastGreetingAtMs = 0L
    // Cache jawaban byte-terbatas per akun (audit 15) + TTL 90 detik
    // (audit 16 #11): jawaban basi tidak disajikan lagi. Pertanyaan
    // dinamis (status/angka/waktu) tidak pernah masuk cache.
    private val answerCache = LinkedHashMap<String, Pair<String, Long>>()
    private var answerCacheBytes = 0
    private fun isDynamicQuestion(q: String): Boolean {
        // Perintah dinamis (angka/status berubah) TIDAK pernah
        // masuk cache 90 detik: cek/server/mikrotik/modem/voucher/
        // seller/kasir/system/sistem/jaringan/olt/pppoe/acs/wifi
        // dan kawan-kawannya selalu ditanya segar ke server.
        val t = q.lowercase()
        val tokens = t.split(Regex("[^a-z0-9]+")).filter { it.isNotEmpty() }
            .toSet()
        val dynamicWords = setOf(
            "cek", "server", "mikrotik", "modem", "voucher", "seller",
            "kasir", "system", "sistem", "jaringan", "olt", "pppoe",
            "acs", "wifi", "status", "online", "offline", "tagihan",
            "isolir", "router", "pelanggan", "berapa", "sekarang",
            "stok", "tiket", "omzet", "saldo", "terputus", "terhubung",
            "gangguan", "pembayaran", "lunas", "tunggakan", "absen",
            "terbaru", "terakhir", "kemarin", "besok", "jadwal",
            "sisa", "jumlah", "total", "rx", "sinyal", "redaman",
            "ont", "onu", "hotspot", "barang", "penjualan", "aktif",
            "gudang", "kehadiran", "pendapatan", "agen", "perangkat")
        if (tokens.any { it in dynamicWords }) return true
        return listOf("hari ini", "siapa yang").any { t.contains(it) }
    }
    private fun purgeExpiredAnswerCache(nowMs: Long) {
        val it = answerCache.entries.iterator()
        while (it.hasNext()) {
            val e = it.next()
            if (nowMs - e.value.second > 90_000L) {
                answerCacheBytes -= e.value.first
                    .toByteArray(Charsets.UTF_8).size
                it.remove()
            }
        }
        if (answerCacheBytes < 0) answerCacheBytes = 0
    }
    private var recognizerGeneration = 0
    private var silenceRestartCount = 0
    private var viewGeneration = 0
    fun stopAllVoice() {
        recognizerGeneration++
        cindyTtsGeneration++
        questionGeneration++
        stopWakeListening(keepStatus = true)
        try { SoundboxSpeakerHelper.stopCurrentPlayback("cindy") } catch (_: Exception) {}
        questionActive = false
    }
    private val wakeTimeoutRunnable = Runnable {
        if (wakeEnabled && awaitingQuestion && !questionActive &&
            wakeRecognizer != null) {
            awaitingQuestion = false
            if (::tvOrbStatus.isInitialized && view != null)
                tvOrbStatus.text = "Tidak ada pertanyaan terdengar. Ucapkan ‘Halo Cindy’ lagi."
            restartWake(recognizerGeneration)
        }
    }
    private var wakeButton: Button? = null
    private val wakeHandler = Handler(Looper.getMainLooper())

    private val micPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) startWakeListening()
        else {
            wakeEnabled = false; refreshWakeButton()
            Toast.makeText(requireContext(),
                "Izin mikrofon ditolak, jadi ‘Halo Cindy’ tidak bisa mendengar. Ketuk bola tetap bisa dipakai.",
                Toast.LENGTH_LONG).show()
        }
    }

    private fun refreshWakeButton() {
        wakeButton?.text = if (wakeEnabled)
            "🎧 Mendengarkan ‘Halo Cindy’… ketuk untuk berhenti"
        else "🎧 Dengarkan ‘Halo Cindy’"
    }

    private fun toggleWakeListening() {
        if (wakeEnabled) { stopWakeListening(); return }
        if (!SpeechRecognizer.isRecognitionAvailable(requireContext())) {
            Toast.makeText(requireContext(),
                "Pengenalan suara tidak tersedia di HP ini. Ketuk bola atau ketik pertanyaan.",
                Toast.LENGTH_LONG).show()
            return
        }
        if (ContextCompat.checkSelfPermission(requireContext(), Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED) {
            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        startWakeListening()
    }

    private fun startWakeListening() {
        // Audit 16 #1: hentikan recognizer lama DULU (ia menaikkan
        // recognizerGeneration), baru ambil generasi listener baru.
        // Urutan lama membuat listener baru langsung dianggap basi
        // dan wake word mati total.
        stopWakeRecognizerOnly()
        val myGeneration = ++recognizerGeneration
        silenceRestartCount = 0
        wakeEnabled = true; awaitingQuestion = false
        wakeRestartCount = 0; wakeWindowStartAt = System.currentTimeMillis()
        refreshWakeButton()
        if (::tvOrbStatus.isInitialized) {
            tvOrbStatus.text = "Mendengarkan… ucapkan ‘Halo Cindy’ lalu pertanyaan Anda."
        }
        val recognizer = SpeechRecognizer.createSpeechRecognizer(requireContext())
        wakeRecognizer = recognizer
        recognizer.setRecognitionListener(object : RecognitionListener {
            override fun onResults(results: Bundle?) {
                if (myGeneration != recognizerGeneration) return
                val texts = results?.getStringArrayList(
                    SpeechRecognizer.RESULTS_RECOGNITION).orEmpty()
                    .map { it.trim() }.filter { it.isNotEmpty() }
                if (texts.isNotEmpty()) { wakeRestartCount = 0; silenceRestartCount = 0 }
                // Semua alternatif diperiksa (#39). Audit42 #10:
                // "Halo, Cindy!" sama sahnya dengan "halo cindy".
                val wakePick = Regex(
                    // Audit46 #12: hei/hello/sindi/cindyy/
                    // halocindy hasil STT sama wake word.
                    "(?i)\\b(halo|hai|hei|hello)[\\s,.:;-]*(cindy+|cindi|sindy|sindi)\\b")
                val chosen = if (awaitingQuestion) texts.firstOrNull()
                    else texts.firstOrNull { t ->
                        wakePick.containsMatchIn(t)
                    } ?: texts.firstOrNull()
                handleWakeText(chosen.orEmpty(), myGeneration)
            }
            override fun onError(error: Int) {
                if (myGeneration != recognizerGeneration) return
                if (!wakeEnabled || questionActive) return
                // Hening bukan error (#39).
                if (error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT ||
                    error == SpeechRecognizer.ERROR_NO_MATCH) {
                    silenceRestartCount++
                    if (silenceRestartCount > 30) {
                        stopWakeListening(keepStatus = true)
                        if (::tvOrbStatus.isInitialized) tvOrbStatus.text =
                            "‘Halo Cindy’ berhenti sesudah lama hening. Ketuk tombol dengarkan lagi bila perlu."
                        return
                    }
                    if (::tvOrbStatus.isInitialized) tvOrbStatus.text =
                        if (awaitingQuestion) "Masih mendengarkan pertanyaan…"
                        else "Mendengarkan… ucapkan ‘Halo Cindy’."
                    val backoff = minOf(800L * (1L shl minOf(silenceRestartCount, 3)), 6_000L)
                    wakeHandler.postDelayed(
                        { if (wakeEnabled && !questionActive &&
                            myGeneration == recognizerGeneration) restartWake(myGeneration) },
                        backoff)
                    return
                }
                if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
                    wakeEnabled = false; refreshWakeButton()
                    Toast.makeText(requireContext(),
                        "Izin mikrofon belum diberikan, ‘Halo Cindy’ berhenti mendengar.",
                        Toast.LENGTH_LONG).show()
                    return
                }
                // Hening/timeout: dengarkan lagi dengan backoff
                // membesar + batas restart per menit agar recognizer
                // error tidak berputar panas tanpa henti.
                val nowMs = System.currentTimeMillis()
                if (nowMs - wakeWindowStartAt > 60_000L) {
                    wakeWindowStartAt = nowMs; wakeRestartCount = 0
                }
                wakeRestartCount++
                if (wakeRestartCount > 20) {
                    stopWakeListening()
                    if (::tvOrbStatus.isInitialized) tvOrbStatus.text =
                        "‘Halo Cindy’ berhenti: pengenalan suara error berulang. Ketuk bola atau ketik pertanyaan."
                    Toast.makeText(requireContext(),
                        "Pengenalan suara error berulang, ‘Halo Cindy’ berhenti. Ketuk bola tetap bisa dipakai.",
                        Toast.LENGTH_LONG).show()
                    return
                }
                val backoff = minOf(600L * (1L shl minOf(wakeRestartCount, 4)), 8_000L)
                wakeHandler.postDelayed(
                    { if (wakeEnabled && myGeneration == recognizerGeneration)
                        restartWake(myGeneration) }, backoff)
            }
            override fun onReadyForSpeech(params: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onPartialResults(partialResults: Bundle?) {
                if (myGeneration != recognizerGeneration) return
                val texts = partialResults?.getStringArrayList(
                    SpeechRecognizer.RESULTS_RECOGNITION).orEmpty()
                if (texts.any { it.isNotBlank() }) wakeRestartCount = 0
            }
            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        restartWake(myGeneration)
    }

    private fun restartWake(gen: Int = recognizerGeneration) {
        if (!wakeEnabled || questionActive) return
        if (gen != recognizerGeneration) return
        try {
            wakeRecognizer?.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, "id-ID")
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            })
        } catch (_: Exception) {
            wakeRestartCount++
            if (wakeRestartCount > 20) { stopWakeListening(); return }
            val backoff = minOf(800L * (1L shl minOf(wakeRestartCount, 4)), 8_000L)
            wakeHandler.postDelayed(
                { if (wakeEnabled && gen == recognizerGeneration) restartWake(gen) },
                backoff)
        }
    }

    private fun handleWakeText(text: String, gen: Int = recognizerGeneration) {
        if (!wakeEnabled || gen != recognizerGeneration) return
        val lower = text.lowercase()
        if (awaitingQuestion) {
            val normalized = text.lowercase().replace(Regex("[^a-z0-9 ]"), " ")
                .replace(Regex("\\s+"), " ").trim()
            if (normalized in setOf("ya silakan bertanya", "ya saya dengar silakan bertanya",
                    "silakan bertanya")) {
                restartWake(gen); return
            }
            awaitingQuestion = false
            wakeHandler.removeCallbacks(wakeTimeoutRunnable)
            if (text.isNotBlank()) {
                stopWakeListening(keepStatus = true)
                sendQuestionToAi(text)
                return
            }
            restartWake(gen); return
        }
        // Audit42 #10: tanda baca di antara Halo/Cindy dan
        // sesudahnya ("Halo, Cindy, berapa...?") diterima;
        // sisa pertanyaan dibersihkan dari tanda baca pembuka.
        val wakeRegex = Regex(
            "(?i)\\b(halo|hai|hei|hello)[\\s,.:;-]*(cindy+|cindi|sindy|sindi)\\b") // Audit46 #12
        val match = wakeRegex.find(text)
        if (match == null) { restartWake(gen); return }
        val remainder = text.substring(match.range.last + 1)
            .trim().trim(',', '.', '!', '?', ':', ';', '-', '\u0022', '\'').trim() // Audit46 #12
        if (remainder.length >= 3) {
            stopWakeListening(keepStatus = true)
            sendQuestionToAi(remainder)
            return
        }
        awaitingQuestion = true
        if (::tvOrbStatus.isInitialized) tvOrbStatus.text = "Ya, saya dengar. Silakan bertanya…"
        // Tunggu TTS selesai agar echo sapaan tidak tertangkap (#40);
        // timeout pertanyaan mulai sesudah sapaan.
        val afterGreeting = {
            // Callback TTS sapaan sesi lama tidak menghidupkan
            // sesi wake baru (audit 18 #7).
            if (wakeEnabled && awaitingQuestion && !questionActive &&
                gen == recognizerGeneration) {
                wakeHandler.removeCallbacks(wakeTimeoutRunnable)
                wakeHandler.postDelayed(wakeTimeoutRunnable, 12_000L)
                restartWake(gen)
            }
        }
        speakCindyOnce(requireContext(), "Ya, silakan bertanya.",
            onComplete = afterGreeting,
            onError = { afterGreeting() })
    }

    private fun stopWakeRecognizerOnly() {
        recognizerGeneration++
        try { wakeRecognizer?.cancel() } catch (_: Exception) {}
        try { wakeRecognizer?.destroy() } catch (_: Exception) {}
        wakeRecognizer = null
    }

    private fun stopWakeListening(keepStatus: Boolean = false) {
        wakeEnabled = false; awaitingQuestion = false
        wakeHandler.removeCallbacks(wakeTimeoutRunnable)
        wakeHandler.removeCallbacksAndMessages(null)
        stopWakeRecognizerOnly()
        refreshWakeButton()
        if (!keepStatus && ::tvOrbStatus.isInitialized) {
            tvOrbStatus.text = "Ketuk bola untuk berbicara langsung"
        }
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        val mainLayout = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0F172A"))
            layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        }

        val scroll = ScrollView(requireContext()).apply {
            isFillViewport = true
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
        }
        contentContainer = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 28, 24, 24)
        }
        scroll.addView(contentContainer)
        mainLayout.addView(scroll)

        // Bottom Input Bar
        mainLayout.addView(createBottomInputBar())

        return mainLayout
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)
        SoundboxSpeakerHelper.init(requireContext())
        renderUI()
    }

    private fun renderUI() {
        val ctx = context ?: return
        val session = CustomerApplication.sessionManager
        contentContainer.removeAllViews()

        // 1. Header Title & Subtitle
        contentContainer.addView(TextView(ctx).apply {
            text = "🎙️ Asisten AI GobesNet"
            setTextColor(Color.WHITE); textSize = 22f; typeface = Typeface.DEFAULT_BOLD
            setPaddingDp(0, 0, 0, 4)
        })
        contentContainer.addView(TextView(ctx).apply {
            text = "Asisten cerdas berbasis AI untuk mengecek billing, tagihan, router, pelanggan, & status server secara instan."
            setTextColor(Color.parseColor("#94A3B8")); textSize = 12f
            setPaddingDp(0, 0, 0, 16)
        })

        // 2. THE VOICE ORB CALL STAGE CARD
        val orbCard = CardView(ctx).apply {
            radius = dpPxF(24f)
            setCardBackgroundColor(Color.parseColor("#1E293B"))
            cardElevation = dpPxF(6f)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                setMarginsDp(0, 0, 0, 18)
            }
        }
        val orbInner = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPaddingDp(24, 28, 24, 28)
        }

        // Status Badge Pill
        val badge = TextView(ctx).apply {
            text = "🌸 Suara AI Bahasa Indonesia Siap"
            setTextColor(Color.parseColor("#A7F3D0"))
            textSize = 11f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT)
            setPaddingDp(16, 8, 16, 8)
            val bg = GradientDrawable().apply {
                setColor(Color.parseColor("#064E3B"))
                cornerRadius = dpPxF(999f)
                setStroke(dpPx(2), Color.parseColor("#10B981"))
            }
            background = bg
        }
        orbInner.addView(badge)

        // Central Orb Button
        orbButton = FrameLayout(ctx).apply {
            val size = (110 * resources.displayMetrics.density).toInt()
            layoutParams = LinearLayout.LayoutParams(size, size).apply {
                setMarginsDp(0, 24, 0, 16)
            }
            val orbBg = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                colors = intArrayOf(Color.parseColor("#8B5CF6"), Color.parseColor("#3B82F6"), Color.parseColor("#1E1B4B"))
                gradientType = GradientDrawable.RADIAL_GRADIENT
                gradientRadius = size.toFloat()
            }
            background = orbBg
            elevation = dpPxF(12f)
            isClickable = true
            isFocusable = true
            // Audit41 R2: bola mic terbaca pembaca layar.
            contentDescription = "Ketuk untuk berbicara dengan Cindy memakai mikrofon"
            setOnClickListener {
                stopWakeListening(keepStatus = true)
                SoundboxSpeakerHelper.stopCurrentPlayback("cindy")
                launchSpeechInput()
            }
        }

        val micIcon = ImageView(ctx).apply {
            // Dekoratif: label ada di bola induknya.
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            setImageResource(net.gobes.billing.R.drawable.ic_voice_ai)
            setColorFilter(Color.WHITE)
            val iconSize = (48 * resources.displayMetrics.density).toInt()
            layoutParams = FrameLayout.LayoutParams(iconSize, iconSize, Gravity.CENTER)
        }
        orbButton.addView(micIcon)
        orbInner.addView(orbButton)

        tvOrbStatus = TextView(ctx).apply {
            text = "Ketuk bola untuk berbicara langsung"
            setTextColor(Color.parseColor("#CBD5E1"))
            textSize = 13f
            typeface = Typeface.DEFAULT_BOLD
        }
        orbInner.addView(tvOrbStatus)

        wakeButton = Button(ctx).apply {
            text = "🎧 Dengarkan ‘Halo Cindy’"
            textSize = 12f; typeface = Typeface.DEFAULT_BOLD; isAllCaps = false
            setTextColor(Color.WHITE)
            backgroundTintList = ColorStateList.valueOf(Color.parseColor("#7C3AED"))
            minHeight = (48 * resources.displayMetrics.density).toInt()
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 12, 0, 0) }
            setOnClickListener { toggleWakeListening() }
        }
        orbInner.addView(wakeButton)
        orbInner.addView(TextView(ctx).apply {
            text = "‘Halo Cindy’ hanya mendengar selama layar ini terbuka dan aplikasi di depan; saat layar mati/aplikasi ditutup tidak mendengar."
            setTextColor(Color.parseColor("#94A3B8")); textSize = 11f
            gravity = Gravity.CENTER
            setPaddingDp(8, 8, 8, 0)
        })

        progressBar = ProgressBar(ctx).apply {
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                setMarginsDp(0, 8, 0, 0)
            }
        }
        orbInner.addView(progressBar)

        orbCard.addView(orbInner)
        contentContainer.addView(orbCard)

        // 3. SOUNDBOX KASIR SPEAKER CARD
        val isSoundboxOn = net.gobes.billing.service.NotificationPolicy.isSoundEnabled(requireContext())
        val soundboxCard = CardView(ctx).apply {
            radius = dpPxF(20f)
            setCardBackgroundColor(Color.parseColor("#1E293B"))
            cardElevation = dpPxF(4f)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                setMarginsDp(0, 0, 0, 18)
            }
        }
        val sbInner = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(20, 16, 20, 16)
        }
        val sbHeaderRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val sbTitle = TextView(ctx).apply {
            text = "🔊 Speaker Kasir Soundbox di HP"
            setTextColor(Color.WHITE); textSize = 13f; typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val sbSwitch = SwitchCompat(ctx).apply {
            isChecked = isSoundboxOn
            thumbTintList = ColorStateList.valueOf(if (isSoundboxOn) Color.parseColor("#10B981") else Color.parseColor("#94A3B8"))
            trackTintList = ColorStateList.valueOf(if (isSoundboxOn) Color.parseColor("#065F46") else Color.parseColor("#475569"))
            setOnCheckedChangeListener { _, isChecked ->
                net.gobes.billing.service.NotificationPolicy.setSoundEnabled(requireContext(), isChecked)
                thumbTintList = ColorStateList.valueOf(if (isChecked) Color.parseColor("#10B981") else Color.parseColor("#94A3B8"))
                trackTintList = ColorStateList.valueOf(if (isChecked) Color.parseColor("#065F46") else Color.parseColor("#475569"))
                if (isChecked) {
                    SoundboxSpeakerHelper.speak(ctx, "Speaker kasir soundbox aktif.", owner = "soundbox")
                }
            }
        }
        sbHeaderRow.addView(sbTitle)
        sbHeaderRow.addView(sbSwitch)
        sbInner.addView(sbHeaderRow)

        sbInner.addView(TextView(ctx).apply {
            text = "Saat ada pembayaran QRIS, Bank, atau E-Wallet masuk, HP ini otomatis membunyikan bel kasir dan mengumumkan nominalnya."
            setTextColor(Color.parseColor("#94A3B8")); textSize = 11f
            setPaddingDp(0, 4, 0, 12)
        })

        val btnTestSoundbox = Button(ctx).apply {
            text = "🔔 Uji Suara Kasir"
            setTextColor(Color.WHITE); textSize = 11f; typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = ColorStateList.valueOf(Color.parseColor("#0D9488"))
            setOnClickListener {
                SoundboxSpeakerHelper.speak(ctx, "Uji coba speaker kasir berhasil. Pembayaran sebesar lima puluh ribu rupiah diterima.", owner = "soundbox")
            }
        }
        sbInner.addView(btnTestSoundbox)
        soundboxCard.addView(sbInner)
        contentContainer.addView(soundboxCard)

        // 4. QUICK SUGGESTION CHIPS (Horizontal Scroll)
        contentContainer.addView(TextView(ctx).apply {
            text = "💡 Contoh Pertanyaan Cepat (Ketuk untuk coba)"
            setTextColor(Color.parseColor("#E2E8F0")); textSize = 12f; typeface = Typeface.DEFAULT_BOLD
            setPaddingDp(0, 0, 0, 8)
        })

        val chipsScroll = HorizontalScrollView(ctx).apply {
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                setMarginsDp(0, 0, 0, 18)
            }
        }
        val chipsContainer = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPaddingDp(0, 0, 0, 4)
        }

        // Tombol contoh perintah pendek per peran (Imam 2026-12-25):
        // admin semua, teknisi jaringan tanpa nominal, kasir
        // pembayaran, seller voucher/saldo sendiri. Server tetap
        // menegakkan matriks peran; tombol hanya contoh.
        val chips = when {
            session.isCashier() -> listOf(
                "Tagihan" to "tagihan",
                "Kasir" to "kasir"
            )
            session.getPortalType() ==
                net.gobes.billing.data.pref.SessionManager.PORTAL_AGENT -> listOf(
                "Voucher" to "voucher",
                "Saldo Seller" to "seller"
            )
            session.isTech() -> listOf(
                "Cek" to "cek",
                "Terputus" to "offline",
                "Terhubung" to "online",
                "Server" to "server",
                "MikroTik" to "mikrotik",
                "Modem" to "modem",
                "RX" to "rx",
                "Tiket" to "tiket",
                "Stok" to "stok",
                "Absen" to "absen"
            )
            else -> listOf(
                "Cek" to "cek",
                "Terputus" to "offline",
                "Terhubung" to "online",
                "Server" to "server",
                "MikroTik" to "mikrotik",
                "Modem" to "modem",
                "RX" to "rx",
                "Tiket" to "tiket",
                "Stok" to "stok",
                "Absen" to "absen",
                "Omzet" to "omzet",
                "Tagihan" to "tagihan",
                "Voucher" to "voucher",
                "Seller" to "seller",
                "Kasir" to "kasir"
            )
        }
        for ((label, query) in chips) {
            val chipBtn = TextView(ctx).apply {
                text = label
                setTextColor(Color.WHITE); textSize = 11f; typeface = Typeface.DEFAULT_BOLD
                setPaddingDp(24, 12, 24, 12)
                minHeight = (48 * resources.displayMetrics.density).toInt()
                gravity = Gravity.CENTER
                val chipBg = GradientDrawable().apply {
                    setColor(Color.parseColor("#334155"))
                    cornerRadius = dpPxF(999f)
                }
                background = chipBg
                isClickable = true
                isFocusable = true
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    setMarginsDp(0, 0, 16, 0)
                }
                setOnClickListener {
                    sendQuestionToAi(query)
                }
            }
            chipsContainer.addView(chipBtn)
        }
        chipsScroll.addView(chipsContainer)
        contentContainer.addView(chipsScroll)

        // 5. CONVERSATION TRANSCRIPT
        contentContainer.addView(TextView(ctx).apply {
            text = "💬 Riwayat Percakapan"
            setTextColor(Color.parseColor("#E2E8F0")); textSize = 12f; typeface = Typeface.DEFAULT_BOLD
            setPaddingDp(0, 0, 0, 8)
        })

        transcriptContainer = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(0, 0, 0, 16)
        }
        contentContainer.addView(transcriptContainer)

        // Sapaan mengikuti peran akun yang login (Admin/Teknisi), bukan
        // selalu Administrator.
        val roleLabel = when {
            session.isAdmin() -> "Admin"
            session.isTech() -> "Teknisi"
            session.isCashier() -> "Kasir"
            session.getPortalType() ==
                net.gobes.billing.data.pref.SessionManager.PORTAL_AGENT -> "Seller"
            else -> session.getPortalDisplayName()
        }
        val userName = session.getCustomerName().trim()
            .takeUnless { it.isBlank() || it.equals("Pelanggan", true) }
        // Nama generik (Administrator/Admin/Teknisi) tidak didobel
        // dengan label peran: cukup "Halo Admin", bukan
        // "Halo Admin Administrator".
        val greetingName = when {
            userName == null -> roleLabel
            userName.equals(roleLabel, true) ||
                userName.equals("Administrator", true) ||
                userName.equals("Admin", true) ||
                userName.equals("Teknisi", true) ||
                userName.equals("Kasir", true) -> roleLabel
            userName.startsWith("$roleLabel ", true) -> userName
            else -> "$roleLabel $userName"
        }
        val greetingScope = session.accountScopeKey()
        val nowGreeting = System.currentTimeMillis()
        if (greetingScope == lastGreetingScope &&
            nowGreeting - lastGreetingAtMs < 30_000L) return
        lastGreetingScope = greetingScope
        lastGreetingAtMs = nowGreeting
        addMessageBubble(
            isUser = false,
            message = "Halo $greetingName! Saya Cindy, Asisten AI GobesNet. Silakan ketuk tombol mic di atas atau ketik pertanyaan seputar tagihan, pelanggan isolir, router, atau panduan teknis lainnya.",
            speechText = "Halo $greetingName, saya Cindy, Asisten AI GobesNet. Silakan bicara langsung atau ketik pertanyaan Anda."
        )
    }

    private fun createBottomInputBar(): View {
        val ctx = requireContext()
        val bar = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#1E293B"))
            setPaddingDp(16, 12, 16, 16)
            elevation = dpPxF(16f)
        }

        val btnMic = ImageButton(ctx).apply {
            // Audit41 R2: tombol mic bawah terbaca pembaca layar.
            contentDescription = "Bicara dengan Cindy memakai mikrofon"
            setImageResource(net.gobes.billing.R.drawable.ic_voice_ai)
            setColorFilter(Color.WHITE)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#8B5CF6"))
            }
            val size = (48 * resources.displayMetrics.density).toInt()
            layoutParams = LinearLayout.LayoutParams(size, size).apply {
                setMarginsDp(0, 0, 10, 0)
            }
            setOnClickListener {
                stopWakeListening(keepStatus = true)
                SoundboxSpeakerHelper.stopCurrentPlayback("cindy")
                launchSpeechInput()
            }
        }
        bar.addView(btnMic)

        val etInput = EditText(ctx).apply {
            hint = "Ketik pertanyaan atau tekan mic..."
            setHintTextColor(Color.parseColor("#64748B"))
            setTextColor(Color.WHITE)
            textSize = 13f
            val bg = GradientDrawable().apply {
                setColor(Color.parseColor("#0F172A"))
                cornerRadius = dpPxF(24f)
                setStroke(dpPx(1), Color.parseColor("#334155"))
            }
            background = bg
            setPaddingDp(24, 16, 24, 16)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                setMarginsDp(0, 0, 10, 0)
            }
        }
        bar.addView(etInput)

        val btnSend = Button(ctx).apply {
            text = "Kirim"
            setTextColor(Color.WHITE)
            textSize = 12f
            typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = ColorStateList.valueOf(Color.parseColor("#3B82F6"))
            minHeight = (48 * resources.displayMetrics.density).toInt()
            minWidth = (72 * resources.displayMetrics.density).toInt()
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
            setOnClickListener {
                val q = etInput.text.toString().trim()
                if (q.isNotEmpty()) {
                    etInput.setText("")
                    sendQuestionToAi(q)
                }
            }
        }
        bar.addView(btnSend)

        return bar
    }

    private fun launchSpeechInput() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, "id-ID")
            putExtra(RecognizerIntent.EXTRA_PROMPT, "Silakan bicara sekarang...")
        }
        if (intent.resolveActivity(requireContext().packageManager) == null) {
            tvOrbStatus.text = "Pengenalan suara tidak tersedia di HP ini. Silakan ketik pertanyaan."
            Toast.makeText(requireContext(),
                "Pengenalan suara tidak tersedia di HP ini. Silakan ketik pertanyaan Anda.",
                Toast.LENGTH_LONG).show()
            return
        }
        tvOrbStatus.text = "Mendengarkan… silakan bicara."
        try {
            speechRecognizerLauncher.launch(intent)
        } catch (e: Exception) {
            tvOrbStatus.text = "Pengenalan suara gagal dibuka. Silakan ketik pertanyaan."
            Toast.makeText(requireContext(),
                "Pengenalan suara gagal dibuka. Silakan ketik pertanyaan Anda.",
                Toast.LENGTH_LONG).show()
        }
    }

    // Scope aplikasi pertanyaan Cindy (audit 18 #2): pindah
    // halaman menghancurkan viewLifecycleOwner dan coroutine
    // lama batal di tengah, questionActive macet true selamanya.
    private val questionAppScope = kotlinx.coroutines.CoroutineScope(
        kotlinx.coroutines.SupervisorJob() + Dispatchers.Main)

    private fun sendQuestionToAi(rawQuestion: String) {
        val ctx = context?.applicationContext ?: return
        val question = rawQuestion.trim().take(1000)
        if (question.isEmpty()) return
        if (rawQuestion.trim().length > 1000) {
            Toast.makeText(ctx, "Pertanyaan dipotong 1000 karakter agar tidak terlalu panjang.", Toast.LENGTH_LONG).show()
        }
        // Satu pertanyaan aktif. questionActive diset SEBELUM stop
        // recognizer/playback (audit 15) agar callback stop tidak
        // memulai ulang wake/menimpa pertanyaan ini.
        if (questionActive) {
            Toast.makeText(ctx,
                "Cindy sedang menjawab pertanyaan sebelumnya. Tunggu selesai, lalu bertanya lagi.",
                Toast.LENGTH_LONG).show()
            return
        }
        questionActive = true
        val myQuestionGen = ++questionGeneration
        stopWakeListening(keepStatus = true)
        try { SoundboxSpeakerHelper.stopCurrentPlayback("cindy") } catch (_: Exception) {}
        addMessageBubble(isUser = true, message = question)

        tvOrbStatus.text = "AI sedang berpikir..."
        progressBar.visibility = View.VISIBLE

        val myViewGen = viewGeneration
        val cacheKey = CustomerApplication.sessionManager.accountScopeKey() +
            "\n" + question.lowercase()
        val cacheable = !isDynamicQuestion(question)
        fun finishQuestion() {
            if (myQuestionGen == questionGeneration) questionActive = false
        }
        questionAppScope.launch {
          var speakingStarted = false
          try {
            val cachedAnswer = if (!cacheable) null else
                synchronized(answerCache) {
                    purgeExpiredAnswerCache(System.currentTimeMillis())
                    answerCache[cacheKey]?.first
                }
            val response = if (cachedAnswer != null) {
                JSONObject().put("ok", true).put("text", cachedAnswer)
                    .put("speechText", cachedAnswer)
            } else withContext(Dispatchers.IO) {
                askAiWithAuthRetry(question, ctx)
            }
            if (myQuestionGen != questionGeneration) return@launch
            if (myViewGen != viewGeneration || view == null) {
                // Pindah halaman: jawaban tidak ditampilkan ke
                // view lama, tetapi pertanyaan SELESAI (finally
                // mereset), tidak macet.
                return@launch
            }
            progressBar.visibility = View.GONE

            val isOk = net.gobes.billing.util.JsonRows.okTrue(response)
            if (isOk) {
                val answer = net.gobes.billing.util.JsonRows.clean(response, "text").ifBlank { "Jawaban kosong." }
                if (cacheable) synchronized(answerCache) {
                    val nowMs = System.currentTimeMillis()
                    purgeExpiredAnswerCache(nowMs)
                    val bytes = answer.toByteArray(Charsets.UTF_8).size
                    if (bytes <= 32 * 1024 && !answerCache.containsKey(cacheKey)) {
                        answerCache[cacheKey] = answer to nowMs
                        answerCacheBytes += bytes
                        while (answerCacheBytes > 256 * 1024 && answerCache.isNotEmpty()) {
                            val first = answerCache.entries.first()
                            answerCacheBytes -= first.value.first
                                .toByteArray(Charsets.UTF_8).size
                            answerCache.remove(first.key)
                        }
                    }
                }
                val speech = net.gobes.billing.util.JsonRows.clean(response, "speechText").ifBlank { answer }
                addMessageBubble(isUser = false, message = answer, speechText = speech)
                tvOrbStatus.text = "AI sedang berbicara..."
                speakingStarted = true
                speakCindyOnce(ctx, speech, onComplete = {
                    finishQuestion()
                    if (view != null && myViewGen == viewGeneration)
                        tvOrbStatus.text = "Ketuk bola untuk berbicara langsung"
                }, onError = { err ->
                    finishQuestion()
                    if (view != null && myViewGen == viewGeneration) {
                        tvOrbStatus.text = "Suara gagal: $err"
                        Toast.makeText(ctx, "Suara AI gagal: $err", Toast.LENGTH_LONG).show()
                    }
                })
            } else {
                if (view != null && myViewGen == viewGeneration) {
                    tvOrbStatus.text = "Ketuk bola untuk berbicara langsung"
                    val err = net.gobes.billing.util.JsonRows.clean(response, "error").ifBlank { "Terjadi kesalahan saat memproses pertanyaan." }
                    addMessageBubble(isUser = false, message = "⚠️ $err")
                }
            }
          } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
          } catch (e: Exception) {
            if (view != null && myViewGen == viewGeneration) {
                progressBar.visibility = View.GONE
                tvOrbStatus.text = "Ketuk bola untuk berbicara langsung"
                addMessageBubble(isUser = false,
                    message = "⚠️ Cindy gagal menjawab. Coba lagi.")
            }
          } finally {
            // try/finally generasi (audit 18 #2): semua jalur
            // selain TTS yang sedang bicara mereset penanda;
            // callback TTS mereset lewat finishQuestion.
            if (!speakingStarted) finishQuestion()
          }
        }
    }


    /**
     * Kirim pertanyaan ke Asisten AI server. Jalur utama: cookie sesi web
     * admin yang disimpan saat login (server asli hanya menerima sesi web
     * admin atau token settings `voice_api_token` yang sama persis).
     * Authorization Bearer token aplikasi dan x-api-token (hasil sinkron
     * settings, fallback token bawaan) ikut dikirim. Kedua endpoint dicoba;
     * bila ditolak auth (401 / redirect login), token disinkron ulang dari
     * settings server lalu dicoba sekali lagi. Bila cookie kosong/basi,
     * pesan jujur meminta logout-login ulang sekali agar sesi web terbentuk.
     */
    private fun askAiWithAuthRetry(question: String, appContext: android.content.Context): JSONObject {
        val session = CustomerApplication.sessionManager
        // Audit 19 #7: clientRequestId ROTASI per kirim nyata.
        // Dulu ID per akun+pertanyaan dipakai selamanya sampai
        // sukses, sehingga tanya ulang pertanyaan sama berhari
        // kemudian dianggap duplicate server dan tidak pernah
        // diproses lagi. Retry/touch DI DALAM kiriman ini tetap
        // ID sama; kiriman pengguna berikutnya ID baru. Prefs
        // dibatasi: penanda berstempel waktu, yang lama/legacy
        // tanpa stempel dipangkas, maks 20 entri.
        val dedupePrefs = appContext.getSharedPreferences(
            "cindy_dedupe", android.content.Context.MODE_PRIVATE)
        val questionHash = java.security.MessageDigest.getInstance("SHA-256")
            .digest(question.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        val dedupeKey = session.accountScopeKey() + ":" + questionHash
        val clientRequestId = java.util.UUID.randomUUID().toString()
        run {
            val nowMs = System.currentTimeMillis()
            val editor = dedupePrefs.edit()
            val kept = mutableListOf<Pair<String, Long>>()
            for ((key, value) in dedupePrefs.all) {
                if (key == dedupeKey) continue
                val ts = (value as? String)?.substringAfterLast('|', "")
                    ?.toLongOrNull() ?: 0L
                if (ts <= 0L || nowMs - ts > 10 * 60 * 1000L) {
                    editor.remove(key)
                } else kept.add(key to ts)
            }
            kept.sortByDescending { it.second }
            kept.drop(19).forEach { editor.remove(it.first) }
            editor.putString(dedupeKey, clientRequestId + "|" + nowMs)
            editor.commit()
        }
        val baseSnapshot = getBaseUrl()
        val tokenSnapshot = getToken()
        val cookieSnapshot = session.getWebSessionCookie().trim()
        val roleSnapshot = session.getPortalType()
        val isAdminSnapshot = session.isAdmin()
        val scopeSnapshot = session.accountScopeKey()
        val candidateUrls = listOf(
            "$baseSnapshot/api/voice-assistant/ask",
            "$baseSnapshot/admin/api/voice-assistant/ask"
        )
        val client = httpClient()

        // Hasil satu putaran: JSON sukses, atau null + kode terakhir.
        fun attemptAll(voiceToken: String): Pair<JSONObject?, Int> {
            var lastCode = 0
            for (url in candidateUrls) {
                try {
                    val payload = JSONObject().apply {
                        put("clientRequestId", clientRequestId)
                        put("message", question)
                        // isAdmin mengikuti peran asli; Teknisi tidak
                        // menyamar sebagai Admin ke server.
                        put("isAdmin", isAdminSnapshot)
                        put("role", roleSnapshot)
                    }
                    val body = payload.toString()
                        .toRequestBody("application/json; charset=utf-8".toMediaType())
                    val builder = Request.Builder()
                        .url(url)
                        .addHeader("Content-Type", "application/json")
                        .addHeader("Accept", "application/json")
                        .addHeader("Authorization", "Bearer $tokenSnapshot")
                        .addHeader("x-api-token", voiceToken)
                    if (cookieSnapshot.isNotEmpty()) builder.addHeader("Cookie", cookieSnapshot)
                    client.newCall(builder.post(body).build()).execute().use { resp ->
                        lastCode = resp.code
                        val str = resp.body?.byteStream()?.use { input ->
                            val out = java.io.ByteArrayOutputStream()
                            val buf = ByteArray(8192); var total = 0
                            while (true) {
                                val n = input.read(buf); if (n < 0) break
                                total += n; if (total > 262_144) return@use ""
                                out.write(buf, 0, n)
                            }
                            out.toString("UTF-8")
                        } ?: ""
                        if (resp.isSuccessful) {
                            val json = try { JSONObject(str) } catch (_: Exception) { null }
                            if (json != null && net.gobes.billing.util.JsonRows.okTrue(json)) return Pair(json, lastCode)
                            // 2xx tak terbaca mungkin sudah diproses.
                            return Pair(null, -2)
                        }
                        // Audit 20: 409 pending dikenali eksplisit;
                        // pemanggil poll jawaban ID yang sama.
                        if (resp.code == 409) {
                            val errJson = try { JSONObject(str) } catch (_: Exception) { null }
                            val pending = net.gobes.billing.util.JsonRows
                                .strictBoolean(errJson, "pending") == true ||
                                net.gobes.billing.util.JsonRows.clean(errJson, "code") == "CINDY_PENDING"
                            return Pair(null, if (pending) -3 else 409)
                        }
                        // Endpoint kedua hanya 404/405/auth; 5xx jangan
                        // kirim ulang membabi buta (#41).
                        if (resp.code >= 500) return Pair(null, -2)
                        if (resp.code !in setOf(401, 403, 404, 405) &&
                            resp.code !in 300..399) return Pair(null, resp.code)
                    }
                } catch (e: java.net.SocketTimeoutException) {
                    return Pair(null, -2)
                } catch (e: java.net.ConnectException) {
                    lastCode = 0 // belum sampai server, endpoint lain boleh
                } catch (e: java.net.UnknownHostException) {
                    lastCode = 0
                } catch (_: Exception) {
                    return Pair(null, -2)
                }
            }
            return Pair(null, lastCode)
        }

        fun isAuthFailure(code: Int) = code == 401 || code in 300..399

        var voiceToken = VoiceApiAuth.effectiveToken(session)
        var (result, lastCode) = attemptAll(voiceToken)

        // Ditolak auth: sinkron ulang token dari settings server (bila field
        // voice_api_token tersedia) lalu retry sekali dengan token baru.
        if (result == null && isAuthFailure(lastCode)) {
            val synced = if (session.accountScopeKey() == scopeSnapshot)
                VoiceApiAuth.syncTokenFromSettings(client, baseSnapshot, session, scopeSnapshot) else ""
            if (synced.isNotEmpty() && synced != voiceToken) {
                voiceToken = synced
                val retry = attemptAll(voiceToken)
                result = retry.first
                lastCode = retry.second
            }
        }

        if (result != null) {
            dedupePrefs.edit().remove(dedupeKey).commit()
            return result
        }
        // Audit 20: timeout (-2) atau 409 pending (-3) = sentuh
        // ulang clientRequestId SAMA dan poll jawaban server
        // (maks ~2 menit, jeda 3 detik). ID sama tidak memproses
        // ulang; selesai = jawaban duplicate dari server, gagal
        // pasti di server = klaim dilepas dan poll berikutnya
        // memproses sebagai kiriman yang sama persis satu kali.
        if (lastCode == -2 || lastCode == -3) {
            var pollCode = lastCode
            var waitedMs = 0L
            while (waitedMs < 120_000L) {
                try { Thread.sleep(3_000) } catch (_: Exception) { break }
                waitedMs += 3_000L
                val touch = attemptAll(voiceToken)
                if (touch.first != null) {
                    dedupePrefs.edit().remove(dedupeKey).commit()
                    return touch.first!!
                }
                pollCode = touch.second
                if (pollCode != -3 && pollCode != -2) break
            }
            lastCode = pollCode
        }

        val error = when {
            isAuthFailure(lastCode) && session.getWebSessionCookie().isBlank() ->
                "Sesi web " + session.getPortalDisplayName() + " belum terbentuk di HP ini, jadi server menolak Asisten AI (HTTP $lastCode). " +
                    "Silakan keluar lalu masuk ulang sekali sebagai " + session.getPortalDisplayName() + " agar sesi web terbentuk, kemudian coba lagi."
            isAuthFailure(lastCode) ->
                "Sesi web " + session.getPortalDisplayName() + " tampaknya sudah kedaluwarsa, jadi server menolak Asisten AI (HTTP $lastCode). " +
                    "Silakan keluar lalu masuk ulang sekali sebagai " + session.getPortalDisplayName() + " agar sesi web diperbarui, kemudian coba lagi."
            lastCode == 403 -> "Peran akun ini tidak diizinkan memakai Cindy untuk permintaan itu (HTTP 403). Ini bukan sesi kedaluwarsa; hubungi Admin bila merasa seharusnya boleh."
            lastCode == -3 -> "Pertanyaan masih diproses server sesudah ditunggu. Tidak dikirim ulang agar tidak dobel; tunggu sebentar lalu tanya lagi."
            lastCode == -2 -> "Pertanyaan mungkin sudah diproses server tetapi jawabannya tidak terbaca. Tidak dikirim ulang agar tidak dobel; tunggu sebentar lalu tanya lagi."
            lastCode > 0 -> "Server menolak permintaan Cindy (HTTP $lastCode). Coba lagi; bila tetap gagal, keluar lalu masuk ulang sekali."
            else -> "Koneksi ke server terputus. Periksa internet, lalu coba lagi."
        }
        return JSONObject().apply {
            put("ok", false)
            put("error", error)
        }
    }

    private fun addMessageBubble(isUser: Boolean, message: String, speechText: String = "") {
        val ctx = context ?: return
        if (!::transcriptContainer.isInitialized || view == null) return
        val bubble = CardView(ctx).apply {
            radius = dpPxF(18f)
            setCardBackgroundColor(if (isUser) Color.parseColor("#1D4ED8") else Color.parseColor("#1E293B"))
            cardElevation = dpPxF(2f)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                gravity = if (isUser) Gravity.END else Gravity.START
                setMargins(if (isUser) 48 else 0, 0, if (isUser) 0 else 48, 12)
            }
        }

        val inner = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(20, 14, 20, 14)
        }

        val senderText = TextView(ctx).apply {
            text = if (isUser) "Anda" else "🤖 Asisten AI"
            setTextColor(if (isUser) Color.parseColor("#93C5FD") else Color.parseColor("#10B981"))
            textSize = 11f
            typeface = Typeface.DEFAULT_BOLD
            setPaddingDp(0, 0, 0, 4)
        }
        inner.addView(senderText)

        val msgText = TextView(ctx).apply {
            text = message
            setTextColor(Color.WHITE)
            textSize = 13f
            setLineSpacing(dpPxF(4f), 1.15f)
        }
        inner.addView(msgText)

        // Button to re-play voice if it's an AI message
        if (!isUser && speechText.isNotEmpty()) {
            val btnReplay = TextView(ctx).apply {
                text = "🔊 Putar Suara"
                setTextColor(Color.parseColor("#38BDF8"))
                textSize = 11f
                typeface = Typeface.DEFAULT_BOLD
                setPaddingDp(0, 14, 0, 14)
                minHeight = (48 * resources.displayMetrics.density).toInt()
                isClickable = true
                setOnClickListener {
                    if (questionActive || wakeEnabled) {
                        Toast.makeText(ctx, "Tunggu Cindy selesai / hentikan ‘Halo Cindy’ dulu sebelum memutar ulang.", Toast.LENGTH_LONG).show()
                        return@setOnClickListener
                    }
                    tvOrbStatus.text = "AI sedang berbicara..."
                    speakCindyOnce(ctx, speechText, onComplete = {
                        tvOrbStatus.text = "Ketuk bola untuk berbicara langsung"
                    }, onError = { err ->
                        tvOrbStatus.text = "Suara gagal: $err"
                        Toast.makeText(ctx, "Suara AI gagal: $err", Toast.LENGTH_LONG).show()
                    })
                }
            }
            inner.addView(btnReplay)
        }

        val timeStr = SimpleDateFormat("HH:mm", Locale("id", "ID"))
            .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
            .format(Date()) + " WIB"
        val timeText = TextView(ctx).apply {
            text = timeStr
            setTextColor(Color.parseColor("#64748B"))
            textSize = 11f
            gravity = Gravity.END
            setPaddingDp(0, 4, 0, 0)
        }
        inner.addView(timeText)

        bubble.addView(inner)
        transcriptContainer.addView(bubble)
        while (transcriptContainer.childCount > 50) {
            transcriptContainer.removeViewAt(0)
        }
    }

    override fun onPause() {
        // Wake word berhenti saat layar tidak di depan (batas jujur).
        if (wakeEnabled) stopWakeListening()
        super.onPause()
    }

    override fun onDestroyView() {
        viewGeneration++
        stopAllVoice()
        super.onDestroyView()
    }
}

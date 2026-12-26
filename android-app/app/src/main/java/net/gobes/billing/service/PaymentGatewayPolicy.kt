package net.gobes.billing.service

import java.util.Locale

/**
 * Kebijakan murni gateway pembayaran (tanpa Android, bisa unit-test JVM).
 *
 * Metode AliJaya: APK meneruskan notifikasi aplikasi whitelist apa
 * adanya; server satu-satunya yang memutuskan cocok/review/promo.
 * Karena itu respons server yang sudah MEMUTUSKAN (duplicate,
 * review, ignored/promo, processed belum cocok) adalah selesai di
 * HP: antrean tidak dibakar retry, tidak tampil gagal palsu, dan
 * item belakang tidak ikut tertunda. Retry hanya untuk kegagalan
 * yang belum diputuskan server (jaringan/auth/server error).
 */
object PaymentGatewayPolicy {

    enum class Outcome {
        /** Cocok tepat satu transaksi di server. */
        MATCHED,
        /** Server sudah menerima event ini sebelumnya (selesai). */
        DUPLICATE_DONE,
        /** Event sama masih diproses server: coba lagi nanti,
         *  tetapi lanjutkan item antrean belakang. */
        DUPLICATE_PROCESSING,
        /** Server memasukkan ke review admin (selesai di HP). */
        REVIEW,
        /** Promo/chat diabaikan + tercatat di log server (selesai). */
        IGNORED,
        /** Nominal terbaca, belum cocok tepat satu transaksi;
         *  server sudah antre review, selesai di HP. */
        UNMATCHED_REVIEW,
        /** Belum diputuskan server: item ini retry dengan
         *  backoff, antrean lanjut ke item lain yang jatuh
         *  tempo (tidak head-of-line blocking). */
        RETRY_STOP,
        /** Penolakan pasti payload ini (4xx lain): selesai. */
        TERMINAL_REJECT
    }

    /** Outcome yang mengakhiri item antrean (dihapus dari antrean). */
    fun isTerminal(outcome: Outcome): Boolean = outcome != Outcome.RETRY_STOP &&
        outcome != Outcome.DUPLICATE_PROCESSING

    /**
     * Klasifikasi respons POST /api/webhook/v1/payment-notif.
     * Kontrak server (app-customer.js):
     * - 200 {status:"processed", parsed:true, amount, matched_*_id}
     * - 200 {ok:true, duplicate:true, status:"credited"|"done"|
     *        "processing"|"uncertain"} / {review:true, status:...}
     * - 422 {status:"review", review:true, reason:...}
     * - 422 {status:"ignored", reason:"ad_or_promo_filtered"|...}
     * - 422 {status:"error", reason:"processing_error"} = retry
     */
    fun classify(
        httpCode: Int,
        status: String,
        duplicate: Boolean?,
        review: Boolean?,
        parsed: Boolean?,
        amountPresent: Boolean,
        matchedCount: Int,
        matchedInvalid: Boolean
    ): Outcome {
        val st = status.trim().lowercase(Locale.ROOT)
        // ID cocok rusak = respons tidak bisa dipercaya; jangan
        // nyatakan selesai, coba lagi (server dedupe event_id).
        if (matchedInvalid) return Outcome.RETRY_STOP
        if (httpCode in 200..299 && review == true) return Outcome.REVIEW
        if (httpCode in 200..299 && duplicate == true) {
            return if (st == "processing" || st == "uncertain")
                Outcome.DUPLICATE_PROCESSING else Outcome.DUPLICATE_DONE
        }
        if (st == "review" || review == true) {
            // Review hanya sah dari server yang menjawab 2xx/422;
            // 5xx dengan body mirip tetap kegagalan server.
            if (httpCode in 200..299 || httpCode == 422) return Outcome.REVIEW
            return Outcome.RETRY_STOP
        }
        if (st == "ignored") {
            if (httpCode in 200..299 || httpCode == 422) return Outcome.IGNORED
            return Outcome.RETRY_STOP
        }
        if (httpCode in 200..299 && st == "processed" &&
            parsed == true && amountPresent) {
            return when {
                matchedCount == 1 -> Outcome.MATCHED
                // 0 = belum ada kandidat, >1 = ambigu: dua-duanya
                // sudah diantre review oleh server.
                else -> Outcome.UNMATCHED_REVIEW
            }
        }
        // 401/403/404/422/429 bisa pulih (secret rotasi, endpoint
        // pindah, processing_error, rate limit): retry.
        if (httpCode in 400..499 &&
            httpCode !in setOf(401, 403, 404, 422, 429)) {
            return Outcome.TERMINAL_REJECT
        }
        return Outcome.RETRY_STOP
    }

    /**
     * Antrean hanya diproses saat gateway hidup DAN admin pemilik
     * gateway sedang login di server terkonfigurasi. Gateway mati /
     * logout / login peran lain: antrean DITAHAN apa adanya —
     * attempts tidak dibakar, item tidak dibuang — sampai gateway
     * hidup dan admin login lagi.
     */
    fun canProcessQueue(
        gatewayEnabled: Boolean,
        loggedInAsAdmin: Boolean,
        serverConfigured: Boolean
    ): Boolean = gatewayEnabled && loggedInAsAdmin && serverConfigured

    /** Batas percobaan gagal sebelum item menunggu "Coba lagi". */
    const val MAX_ATTEMPTS = 20

    // Dua preset Imam adalah server fisik yang SAMA: alamat publik
    // dan alamat ZeroTier-nya. Mengganti preset di antara keduanya
    // bukan ganti server: gateway tetap hidup, secret dan antrean
    // tetap (scope sama). Hanya pasangan persis ini yang disamakan;
    // host/skema/port lain tetap server berbeda (reset + alasan).
    private const val PRESET_PUBLIC = "https://www.gobes.my.id"
    private const val PRESET_ZEROTIER = "http://10.243.72.248:3001"

    /**
     * Scope kanonis server untuk gateway/antrean/akun: kedua preset
     * di atas dipetakan ke alamat publiknya (scope lama pengguna
     * preset publik tidak berubah), server lain apa adanya sesudah
     * normalisasi ringan (huruf skema/host, slash akhir, port
     * bawaan skema). Kosong tetap kosong.
     */
    fun canonicalServerScope(server: String): String {
        var clean = server.trim().trimEnd('/')
        if (clean.isEmpty()) return ""
        val schemeEnd = clean.indexOf("://")
        if (schemeEnd > 0) {
            val scheme = clean.substring(0, schemeEnd).lowercase(Locale.ROOT)
            var authority = clean.substring(schemeEnd + 3)
                .substringBefore('/').lowercase(Locale.ROOT)
            // Port bawaan skema tidak membedakan server.
            authority = when {
                scheme == "https" && authority.endsWith(":443") ->
                    authority.dropLast(4)
                scheme == "http" && authority.endsWith(":80") ->
                    authority.dropLast(3)
                else -> authority
            }
            clean = "$scheme://$authority"
        } else {
            clean = clean.lowercase(Locale.ROOT)
        }
        return if (clean == PRESET_ZEROTIER) PRESET_PUBLIC else clean
    }

    /**
     * Bentuk alamat lama server yang sama (untuk memindahkan
     * antrean scope lama preset ZeroTier ke scope kanonis saat
     * upgrade): hanya pasangan preset di atas yang punya bentuk
     * lain, server lain tidak.
     */
    fun legacyServerScopes(server: String): List<String> =
        if (canonicalServerScope(server) == PRESET_PUBLIC)
            listOf(PRESET_PUBLIC, PRESET_ZEROTIER) else emptyList()

    /** Dua alamat menunjuk server yang sama untuk gateway? */
    fun isSameServerScope(first: String, second: String): Boolean =
        canonicalServerScope(first) == canonicalServerScope(second)

    /**
     * Gateway adalah konfigurasi perangkat+server (AliJaya: logout
     * hanya menghapus token/id/nama, gateway tetap hidup). Reset
     * hanya bila server benar-benar berganti; ganti preset publik
     * <-> ZeroTier server yang sama tidak mereset apa pun.
     */
    fun shouldResetGateway(previousServer: String, newServer: String): Boolean =
        !isSameServerScope(previousServer, newServer)

    /**
     * Antrean yang tertahan karena secret kosong wajib dibangunkan
     * begitu secret tersinkron/terisi: secret tidak kosong = bangun
     * (gerbang listener tetap memeriksa gateway hidup + admin
     * login, jadi membangunkan tidak pernah mengirim paksa).
     * Secret kosong hasil sinkron tidak membangunkan apa pun.
     */
    fun shouldWakeQueueAfterSecretSync(syncedSecret: String): Boolean =
        syncedSecret.isNotBlank()

    /**
     * Alamat server disimpan (termasuk ganti preset publik <->
     * ZeroTier server yang sama): antrean dibangunkan agar retry
     * berikutnya memakai alamat TERKINI, bukan menembak alamat
     * lama sampai gagal 20x. Server benar-benar beda pun aman
     * dibangunkan: scope antreannya beda dan gerbang listener
     * (gateway hidup + admin login) tetap yang memutuskan.
     * Alamat kosong tidak membangunkan apa pun.
     */
    fun shouldWakeQueueAfterServerSave(newServer: String): Boolean =
        newServer.isNotBlank()

    /**
     * Jeda bangun ulang antrean yang tertahan konfigurasi belum
     * siap (secret kosong/gagal diambil dari server): naik
     * bertahap 1->30 menit, attempts item TIDAK dibakar. Tanpa
     * jadwal ini antrean bisa tertahan selamanya sampai ada
     * notifikasi/login berikutnya; dengan jadwal ini sinkron
     * secret dicoba lagi sendiri begitu jaringan/server pulih.
     */
    fun heldRetryDelayMs(heldWaits: Int): Long =
        when {
            heldWaits <= 0 -> 60_000L
            heldWaits == 1 -> 120_000L
            heldWaits == 2 -> 300_000L
            heldWaits == 3 -> 600_000L
            else -> 1_800_000L
        }

    /** Backoff item yang gagal belum diputuskan server. */
    fun retryBackoffMs(attempts: Int): Long =
        when {
            attempts <= 0 -> 30_000L
            attempts == 1 -> 60_000L
            attempts == 2 -> 120_000L
            attempts == 3 -> 300_000L
            attempts == 4 -> 600_000L
            else -> 1_800_000L
        }

    /**
     * Indeks item berikutnya yang boleh dicoba sekarang: item
     * pertama yang belum gagal batas dan jadwal ulangnya sudah
     * lewat. Item macet yang masih backoff/gagal batas DILEWATI
     * (skip), bukan menghalangi item belakang yang jatuh tempo.
     * -1 = tidak ada yang jatuh tempo.
     */
    fun dueIndex(
        attempts: List<Int>, nextRetryAt: List<Long>, now: Long
    ): Int {
        for (i in attempts.indices) {
            if (i >= nextRetryAt.size) break
            if (!isFailedAwaitingManualRetry(attempts[i]) &&
                nextRetryAt[i] <= now) return i
        }
        return -1
    }

    /** Item sudah gagal sampai batas dan menunggu "Coba lagi"? */
    fun isFailedAwaitingManualRetry(attempts: Int): Boolean =
        attempts >= MAX_ATTEMPTS

    /**
     * "Coba lagi" manual: hanya item gagal batas yang attempts-nya
     * direset ke 0 (dan jadwalnya dimajukan pemanggil); item lain
     * tidak disentuh agar backoff-nya tidak hilang.
     */
    fun attemptsAfterManualRetry(attempts: Int): Int =
        if (isFailedAwaitingManualRetry(attempts)) 0 else attempts

    /**
     * Respons duplicate yang masih diproses server BUKAN kegagalan:
     * server sudah menerima event ini dan dedupe-nya yang menjaga
     * tidak dobel kredit. Attempts gagal tidak dibakar, berapa pun
     * lama server memproses; item dijadwal ulang saja. Hanya
     * kegagalan yang belum diputuskan server (RETRY_STOP) yang
     * membakar attempts menuju batas gagal.
     */
    fun burnsFailedAttempt(outcome: Outcome): Boolean =
        outcome == Outcome.RETRY_STOP

    fun attemptsAfterOutcome(attempts: Int, outcome: Outcome): Int =
        if (burnsFailedAttempt(outcome)) attempts + 1 else attempts

    /**
     * Jeda jadwal ulang duplicate-processing: naik bertahap menurut
     * berapa kali server menjawab masih memproses (penghitung
     * terpisah dari attempts gagal), berhenti di 30 menit agar
     * server yang macet tidak membangunkan HP terus-menerus.
     */
    fun duplicateProcessingDelayMs(processingWaits: Int): Long =
        when {
            processingWaits <= 0 -> 30_000L
            processingWaits == 1 -> 60_000L
            processingWaits == 2 -> 120_000L
            processingWaits == 3 -> 300_000L
            processingWaits == 4 -> 600_000L
            else -> 1_800_000L
        }

    /**
     * Identitas kejadian untuk event_id server: isi + nominal +
     * waktu notifikasi + kunci instans notifikasi Android.
     * - Repost/update notifikasi yang SAMA (key+postTime sama)
     *   menghasilkan event_id sama -> dedupe di HP dan server.
     * - Pembayaran sah kedua berteks/nominal identik (postTime
     *   atau key beda) menghasilkan event_id BEDA -> tetap
     *   berangkat; server yang memutuskan kredit/review, bukan
     *   hilang diam-diam di HP.
     */
    fun eventId(
        packageName: String,
        normalizedContent: String,
        amountValue: Long,
        postTime: Long,
        notificationKey: String
    ): String {
        val raw = packageName + "|" + normalizedContent + "|" +
            amountValue + "|" + postTime + "|" + notificationKey
        return java.security.MessageDigest.getInstance("SHA-256")
            .digest(raw.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    }
}

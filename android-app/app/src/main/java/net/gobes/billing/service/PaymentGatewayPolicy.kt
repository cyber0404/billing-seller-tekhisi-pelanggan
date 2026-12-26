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
        /** Belum diputuskan server: retry, berhenti agar attempts
         *  semua item tidak terbakar berurutan. */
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

    /**
     * Gateway adalah konfigurasi perangkat+server (AliJaya: logout
     * hanya menghapus token/id/nama, gateway tetap hidup). Reset
     * hanya bila server benar-benar berganti.
     */
    fun shouldResetGateway(previousServer: String, newServer: String): Boolean =
        previousServer.trimEnd('/') != newServer.trimEnd('/')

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

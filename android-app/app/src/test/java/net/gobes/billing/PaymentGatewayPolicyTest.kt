package net.gobes.billing

import net.gobes.billing.service.PaymentGatewayPolicy
import net.gobes.billing.service.PaymentGatewayPolicy.Outcome
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regresi gateway pembayaran 26 Des 2026 (JVM, tanpa emulator):
 * login tidak mematikan gateway, respons duplicate/review/promo
 * server selesai di HP tanpa retry 20x, antrean ditahan saat
 * gateway mati/logout, pembayaran identik kedua tidak tertelan.
 */
class PaymentGatewayPolicyTest {

    private fun classify(
        http: Int, status: String = "", duplicate: Boolean? = null,
        review: Boolean? = null, parsed: Boolean? = null,
        amount: Boolean = false, matched: Int = 0,
        matchedInvalid: Boolean = false
    ) = PaymentGatewayPolicy.classify(
        http, status, duplicate, review, parsed, amount, matched,
        matchedInvalid)

    @Test fun cocokTepatSatuSelesai() {
        assertEquals(Outcome.MATCHED, classify(200, "processed",
            parsed = true, amount = true, matched = 1))
        assertTrue(PaymentGatewayPolicy.isTerminal(Outcome.MATCHED))
    }

    @Test fun duplicateSudahDiputuskanSelesaiTanpaRetry() {
        // Kontrak server: {ok:true, duplicate:true, status:...}
        for (st in listOf("credited", "done", "")) {
            assertEquals(Outcome.DUPLICATE_DONE,
                classify(200, st, duplicate = true))
        }
        assertTrue(PaymentGatewayPolicy.isTerminal(Outcome.DUPLICATE_DONE))
    }

    @Test fun duplicateMasihDiprosesLanjutAntreanBelakang() {
        for (st in listOf("processing", "uncertain")) {
            assertEquals(Outcome.DUPLICATE_PROCESSING,
                classify(200, st, duplicate = true))
        }
        assertFalse(PaymentGatewayPolicy
            .isTerminal(Outcome.DUPLICATE_PROCESSING))
    }

    @Test fun reviewServerSelesaiBukanGagalPalsu() {
        // 422 filtered/unparsed review + 200 review pembayaran kedua.
        assertEquals(Outcome.REVIEW, classify(422, "review",
            review = true, parsed = false, amount = true))
        assertEquals(Outcome.REVIEW, classify(200, "credited",
            duplicate = false, review = true))
        assertTrue(PaymentGatewayPolicy.isTerminal(Outcome.REVIEW))
    }

    @Test fun promoDiabaikanServerSelesai() {
        assertEquals(Outcome.IGNORED, classify(422, "ignored",
            parsed = false))
        assertTrue(PaymentGatewayPolicy.isTerminal(Outcome.IGNORED))
    }

    @Test fun belumCocokMasukReviewServerTidakRetry20x() {
        // 0 kandidat dan >1 kandidat (ambigu): server sudah antre
        // Money Review, HP tidak mengulang 20x.
        assertEquals(Outcome.UNMATCHED_REVIEW, classify(200,
            "processed", parsed = true, amount = true, matched = 0))
        assertEquals(Outcome.UNMATCHED_REVIEW, classify(200,
            "processed", parsed = true, amount = true, matched = 2))
        assertTrue(PaymentGatewayPolicy
            .isTerminal(Outcome.UNMATCHED_REVIEW))
    }

    @Test fun belumDiputuskanServerTetapRetry() {
        assertEquals(Outcome.RETRY_STOP, classify(422, "error"))
        assertEquals(Outcome.RETRY_STOP, classify(503))
        assertEquals(Outcome.RETRY_STOP, classify(401))
        assertEquals(Outcome.RETRY_STOP, classify(403))
        assertEquals(Outcome.RETRY_STOP, classify(429))
        // Respons 200 tanpa bukti processed/matched bukan selesai.
        assertEquals(Outcome.RETRY_STOP, classify(200, "ok"))
        // ID cocok rusak tidak dinyatakan selesai.
        assertEquals(Outcome.RETRY_STOP, classify(200, "processed",
            parsed = true, amount = true, matched = 1,
            matchedInvalid = true))
        // Review/ignored dari 5xx bukan keputusan sah.
        assertEquals(Outcome.RETRY_STOP, classify(500, "review",
            review = true))
        assertEquals(Outcome.RETRY_STOP, classify(500, "ignored"))
        assertFalse(PaymentGatewayPolicy.isTerminal(Outcome.RETRY_STOP))
    }

    @Test fun penolakanPastiSelesai() {
        assertEquals(Outcome.TERMINAL_REJECT, classify(400))
        assertEquals(Outcome.TERMINAL_REJECT, classify(413))
    }

    @Test fun antreanDitahanSaatGatewayMatiAtauLogout() {
        assertTrue(PaymentGatewayPolicy.canProcessQueue(
            gatewayEnabled = true, loggedInAsAdmin = true,
            serverConfigured = true))
        // Gateway mati: tahan.
        assertFalse(PaymentGatewayPolicy.canProcessQueue(
            gatewayEnabled = false, loggedInAsAdmin = true,
            serverConfigured = true))
        // Logout / bukan admin: tahan sampai admin login lagi.
        assertFalse(PaymentGatewayPolicy.canProcessQueue(
            gatewayEnabled = true, loggedInAsAdmin = false,
            serverConfigured = true))
        // Server kosong: tahan.
        assertFalse(PaymentGatewayPolicy.canProcessQueue(
            gatewayEnabled = true, loggedInAsAdmin = true,
            serverConfigured = false))
    }

    @Test fun gatewayHanyaResetBilaServerBenarBenarBerganti() {
        // Login ulang server sama (termasuk beda penulisan slash
        // akhir) tidak boleh mereset gateway.
        assertFalse(PaymentGatewayPolicy.shouldResetGateway(
            "https://www.gobes.my.id", "https://www.gobes.my.id"))
        assertFalse(PaymentGatewayPolicy.shouldResetGateway(
            "https://www.gobes.my.id/", "https://www.gobes.my.id"))
        assertTrue(PaymentGatewayPolicy.shouldResetGateway(
            "https://www.gobes.my.id", "https://server-lain.example"))
        assertTrue(PaymentGatewayPolicy.shouldResetGateway(
            "https://www.gobes.my.id", ""))
        assertTrue(PaymentGatewayPolicy.shouldResetGateway(
            "", "https://www.gobes.my.id"))
    }

    @Test fun pembayaranIdentikKeduaEventIdBeda() {
        val isi = "saldo dana bertambah rp150.123"
        val pertama = PaymentGatewayPolicy.eventId(
            "id.dana", isi, 150123, 1_700_000_000_000, "key-notif-1")
        // Repost notifikasi yang sama: event_id sama (dedupe).
        assertEquals(pertama, PaymentGatewayPolicy.eventId(
            "id.dana", isi, 150123, 1_700_000_000_000, "key-notif-1"))
        // Pembayaran sah kedua, teks+nominal identik, waktu beda.
        assertNotEquals(pertama, PaymentGatewayPolicy.eventId(
            "id.dana", isi, 150123, 1_700_000_060_000, "key-notif-2"))
        // Identik dan bersamaan, instans notifikasi beda.
        assertNotEquals(pertama, PaymentGatewayPolicy.eventId(
            "id.dana", isi, 150123, 1_700_000_000_000, "key-notif-2"))
        // Nominal beda tetap beda.
        assertNotEquals(pertama, PaymentGatewayPolicy.eventId(
            "id.dana", isi, 150124, 1_700_000_000_000, "key-notif-1"))
    }
}

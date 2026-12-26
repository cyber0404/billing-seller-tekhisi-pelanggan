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

    @Test fun presetPublikZeroTierScopeSamaGatewayTidakReset() {
        // Dua preset Imam = server fisik yang sama: ganti preset
        // dua arah tidak mematikan gateway, secret/antrean tetap
        // karena scope kanonisnya sama persis.
        val publik = "https://www.gobes.my.id"
        val zerotier = "http://10.243.72.248:3001"
        assertEquals(
            PaymentGatewayPolicy.canonicalServerScope(publik),
            PaymentGatewayPolicy.canonicalServerScope(zerotier))
        assertTrue(PaymentGatewayPolicy.isSameServerScope(publik, zerotier))
        assertTrue(PaymentGatewayPolicy.isSameServerScope(zerotier, publik))
        assertFalse(PaymentGatewayPolicy.shouldResetGateway(publik, zerotier))
        assertFalse(PaymentGatewayPolicy.shouldResetGateway(zerotier, publik))
        // Varian penulisan preset yang sama tetap satu scope.
        assertFalse(PaymentGatewayPolicy.shouldResetGateway(
            "https://www.gobes.my.id/", "http://10.243.72.248:3001/"))
        assertFalse(PaymentGatewayPolicy.shouldResetGateway(
            "HTTPS://WWW.GOBES.MY.ID:443", zerotier))
        // Scope lama preset ZeroTier dikenali untuk migrasi antrean.
        assertEquals(listOf(publik, zerotier),
            PaymentGatewayPolicy.legacyServerScopes(zerotier))
        assertEquals(listOf(publik, zerotier),
            PaymentGatewayPolicy.legacyServerScopes(publik))
    }

    @Test fun serverBenarBenarBedaTetapResetGateway() {
        // Di luar pasangan preset persis itu, beda host/skema/port
        // tetap ganti server: reset (dengan alasan tampil di UI).
        assertTrue(PaymentGatewayPolicy.shouldResetGateway(
            "https://www.gobes.my.id", "http://10.243.72.248:3002"))
        assertTrue(PaymentGatewayPolicy.shouldResetGateway(
            "http://10.243.72.248:3001", "http://192.168.4.53:3001"))
        assertTrue(PaymentGatewayPolicy.shouldResetGateway(
            "https://www.gobes.my.id", "http://www.gobes.my.id"))
        assertTrue(PaymentGatewayPolicy.shouldResetGateway(
            "https://www.gobes.my.id", "https://gobes.my.id"))
        assertTrue(PaymentGatewayPolicy.shouldResetGateway(
            "http://10.243.72.248:3001", ""))
        assertTrue(PaymentGatewayPolicy.legacyServerScopes(
            "https://server-lain.example").isEmpty())
        // Server lain scope kanonisnya dirinya sendiri.
        assertEquals("https://server-lain.example",
            PaymentGatewayPolicy.canonicalServerScope(
                "https://server-lain.example/"))
    }

    @Test fun antreanDibangunkanSesudahSecretTersinkron() {
        // Secret baru tersinkron/terisi = bangunkan antrean yang
        // tertahan secret kosong; sinkron kosong tidak membangunkan.
        assertTrue(PaymentGatewayPolicy
            .shouldWakeQueueAfterSecretSync("secret-dari-server"))
        assertFalse(PaymentGatewayPolicy.shouldWakeQueueAfterSecretSync(""))
        assertFalse(PaymentGatewayPolicy.shouldWakeQueueAfterSecretSync("   "))
        // Gerbang proses tetap menjaga: wake tidak mengirim paksa
        // saat gateway mati/logout.
        assertFalse(PaymentGatewayPolicy.canProcessQueue(
            gatewayEnabled = false, loggedInAsAdmin = true,
            serverConfigured = true))
        assertFalse(PaymentGatewayPolicy.canProcessQueue(
            gatewayEnabled = true, loggedInAsAdmin = false,
            serverConfigured = true))
    }

    @Test fun duplicateProcessingTidakMembakarAttempts() {
        // Server lama memproses event yang sama: attempts gagal
        // tidak naik berapa pun seringnya, tidak bisa jatuh ke
        // gagal 20x; dedupe server menjaga tidak dobel kredit.
        var attempts = 19
        repeat(50) {
            attempts = PaymentGatewayPolicy.attemptsAfterOutcome(
                attempts, Outcome.DUPLICATE_PROCESSING)
        }
        assertEquals(19, attempts)
        assertFalse(PaymentGatewayPolicy
            .isFailedAwaitingManualRetry(attempts))
        assertFalse(PaymentGatewayPolicy
            .burnsFailedAttempt(Outcome.DUPLICATE_PROCESSING))
        // Kegagalan yang belum diputuskan server tetap membakar.
        assertTrue(PaymentGatewayPolicy
            .burnsFailedAttempt(Outcome.RETRY_STOP))
        assertEquals(20, PaymentGatewayPolicy.attemptsAfterOutcome(
            19, Outcome.RETRY_STOP))
        // Jeda jadwal ulang naik bertahap, berhenti di 30 menit.
        assertEquals(30_000L,
            PaymentGatewayPolicy.duplicateProcessingDelayMs(0))
        assertEquals(60_000L,
            PaymentGatewayPolicy.duplicateProcessingDelayMs(1))
        assertEquals(1_800_000L,
            PaymentGatewayPolicy.duplicateProcessingDelayMs(99))
    }

    @Test fun cobaLagiManualMeresetAttemptsGagalBatas() {
        // Tombol Coba lagi: hanya item gagal batas yang direset,
        // item yang masih backoff biasa tidak disentuh.
        assertTrue(PaymentGatewayPolicy.isFailedAwaitingManualRetry(20))
        assertTrue(PaymentGatewayPolicy.isFailedAwaitingManualRetry(25))
        assertFalse(PaymentGatewayPolicy.isFailedAwaitingManualRetry(19))
        assertEquals(0, PaymentGatewayPolicy.attemptsAfterManualRetry(20))
        assertEquals(0, PaymentGatewayPolicy.attemptsAfterManualRetry(25))
        assertEquals(19, PaymentGatewayPolicy.attemptsAfterManualRetry(19))
        assertEquals(0, PaymentGatewayPolicy.attemptsAfterManualRetry(0))
        assertEquals(20, PaymentGatewayPolicy.MAX_ATTEMPTS)
    }

    @Test fun itemMacetBackoffTidakMenghalangiItemBelakang() {
        // Item pertama macet (masih backoff), item kedua jatuh
        // tempo: yang dipilih item kedua, bukan menunggu item
        // pertama sukses/20x (head-of-line blocking).
        val now = 1_700_000_000_000L
        assertEquals(1, PaymentGatewayPolicy.dueIndex(
            listOf(3, 0), listOf(now + 300_000, 0L), now))
        // Item pertama gagal batas 20x: tetap dilewati.
        assertEquals(1, PaymentGatewayPolicy.dueIndex(
            listOf(20, 0), listOf(0L, 0L), now))
        // Semua backoff/gagal batas: tidak ada yang jatuh tempo.
        assertEquals(-1, PaymentGatewayPolicy.dueIndex(
            listOf(1, 20), listOf(now + 60_000, 0L), now))
        // Urutan normal tetap item pertama yang jatuh tempo.
        assertEquals(0, PaymentGatewayPolicy.dueIndex(
            listOf(0, 0), listOf(0L, 0L), now))
        // Backoff retry naik bertahap, berhenti 30 menit.
        assertEquals(30_000L, PaymentGatewayPolicy.retryBackoffMs(0))
        assertEquals(60_000L, PaymentGatewayPolicy.retryBackoffMs(1))
        assertEquals(1_800_000L, PaymentGatewayPolicy.retryBackoffMs(19))
    }

    @Test fun tertahanSecretKosongPunyaJadwalBangun() {
        // HELD (secret kosong/gagal ambil) dijadwalkan bangun
        // lagi dengan backoff naik, bukan tertahan tanpa jadwal.
        assertEquals(60_000L, PaymentGatewayPolicy.heldRetryDelayMs(0))
        assertEquals(120_000L, PaymentGatewayPolicy.heldRetryDelayMs(1))
        assertEquals(300_000L, PaymentGatewayPolicy.heldRetryDelayMs(2))
        assertEquals(1_800_000L, PaymentGatewayPolicy.heldRetryDelayMs(99))
    }

    @Test fun gantiPresetMembangunkanAntrean() {
        // Simpan alamat preset mana pun membangunkan antrean agar
        // retry memakai alamat terkini; alamat kosong tidak.
        assertTrue(PaymentGatewayPolicy
            .shouldWakeQueueAfterServerSave("https://www.gobes.my.id"))
        assertTrue(PaymentGatewayPolicy
            .shouldWakeQueueAfterServerSave("http://10.243.72.248:3001"))
        assertFalse(PaymentGatewayPolicy.shouldWakeQueueAfterServerSave(""))
        assertFalse(PaymentGatewayPolicy.shouldWakeQueueAfterServerSave("  "))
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

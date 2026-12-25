package net.gobes.billing

import net.gobes.billing.util.DashboardFetchPolicy
import net.gobes.billing.util.DashboardFetchPolicy.Failure
import net.gobes.billing.util.DashboardFetchPolicy.Kind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Dasbor v163: sebab error jujur + fallback LAN->publik + retry sekali. */
class DashboardFetchPolicyTest {
    @Test fun lanTerdeteksiPublikTidak() {
        assertTrue(DashboardFetchPolicy.isLanBase("http://192.168.4.53:3001"))
        assertTrue(DashboardFetchPolicy.isLanBase("http://10.243.72.248:3001"))
        assertTrue(DashboardFetchPolicy.isLanBase("http://172.16.0.5"))
        assertTrue(DashboardFetchPolicy.isLanBase("http://billing-stb3:3001"))
        assertTrue(DashboardFetchPolicy.isLanBase("http://server.local:3001"))
        assertFalse(DashboardFetchPolicy.isLanBase("https://www.gobes.my.id"))
        assertFalse(DashboardFetchPolicy.isLanBase("https://billing.contoh.com"))
        assertFalse(DashboardFetchPolicy.isLanBase("http://8.8.8.8:3001"))
        assertFalse(DashboardFetchPolicy.isLanBase(""))
    }

    @Test fun lanGagalJaringanFallbackPublik() {
        val lan = "http://192.168.4.53:3001"
        assertEquals(
            DashboardFetchPolicy.PUBLIC_BASE,
            DashboardFetchPolicy.retryBase(lan, Failure(Kind.NETWORK)))
        assertEquals(
            DashboardFetchPolicy.PUBLIC_BASE,
            DashboardFetchPolicy.retryBase(lan, Failure(Kind.TIMEOUT)))
    }

    @Test fun publikLainTokenTidakDialihkan() {
        val lain = "https://billing.contoh.com"
        assertEquals(
            lain,
            DashboardFetchPolicy.retryBase(lain, Failure(Kind.NETWORK)))
        assertEquals(
            DashboardFetchPolicy.PUBLIC_BASE,
            DashboardFetchPolicy.retryBase(
                DashboardFetchPolicy.PUBLIC_BASE, Failure(Kind.TIMEOUT)))
    }

    @Test fun http401Dan4xxTidakRetry5xxRetrySekali() {
        val lan = "http://192.168.4.53:3001"
        assertNull(DashboardFetchPolicy.retryBase(lan, Failure(Kind.HTTP, 401)))
        assertNull(DashboardFetchPolicy.retryBase(lan, Failure(Kind.HTTP, 403)))
        assertNull(DashboardFetchPolicy.retryBase(lan, Failure(Kind.HTTP, 404)))
        assertNull(DashboardFetchPolicy.retryBase(lan, Failure(Kind.SESSION, 401)))
        assertEquals(
            lan,
            DashboardFetchPolicy.retryBase(lan, Failure(Kind.HTTP, 503)))
        assertEquals(2, DashboardFetchPolicy.MAX_ATTEMPTS)
        assertEquals(30L, DashboardFetchPolicy.TIMEOUT_SECONDS)
    }

    @Test fun konfigurasiKosongFallbackPublikLainTidak() {
        assertEquals(
            DashboardFetchPolicy.PUBLIC_BASE,
            DashboardFetchPolicy.retryBase("", Failure(Kind.CONFIG)))
        assertEquals(
            DashboardFetchPolicy.PUBLIC_BASE,
            DashboardFetchPolicy.retryBase(
                "http://192.168.4.53:3001", Failure(Kind.CONFIG)))
        assertNull(DashboardFetchPolicy.retryBase(
            "https://billing.contoh.com", Failure(Kind.CONFIG)))
        assertNull(DashboardFetchPolicy.retryBase(
            "http://192.168.4.53:3001", Failure(Kind.PARSE)))
    }

    @Test fun pesanSebabJujur() {
        val sesi = DashboardFetchPolicy.message(Failure(Kind.HTTP, 401))
        assertTrue(sesi.contains("Sesi berakhir"))
        assertTrue(sesi.contains("401"))
        assertTrue(sesi.contains("login ulang"))
        assertTrue(sesi.contains("bukan nol"))

        val timeout = DashboardFetchPolicy.message(
            Failure(Kind.TIMEOUT), fallbackTried = true)
        assertTrue(timeout.contains("30 detik"))
        assertTrue(timeout.contains("timeout"))
        assertTrue(timeout.contains("www.gobes.my.id"))

        val http = DashboardFetchPolicy.message(
            Failure(Kind.HTTP, 503, "Server sibuk"))
        assertTrue(http.contains("HTTP 503"))
        assertTrue(http.contains("Server sibuk"))

        val jaringan = DashboardFetchPolicy.message(Failure(Kind.NETWORK))
        assertTrue(jaringan.contains("Tidak bisa terhubung"))
    }

    @Test fun pesanServerMentahDitolak() {
        assertNull(DashboardFetchPolicy.cleanServerMessage("<html>error</html>"))
        assertNull(DashboardFetchPolicy.cleanServerMessage("{\"success\":false}"))
        assertNull(DashboardFetchPolicy.cleanServerMessage("null"))
        assertEquals(
            "Token tidak valid",
            DashboardFetchPolicy.cleanServerMessage("  Token   tidak valid "))
    }
}

package net.gobes.nocdisplay.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NocServerLogicTest {
    @Test fun serverDomainSajaTanpaLokal() {
        // Keputusan Imam 31 Des 2026: domain dari mana saja, jangan
        // server lokal. Tanpa login, buka langsung wallboard.
        assertEquals(listOf(NocServerLogic.PUBLIC_URL), NocServerLogic.candidates())
        assertEquals("https://www.gobes.my.id/noc?tv=1", NocServerLogic.candidates().first())
        assertFalse(NocServerLogic.candidates().any { it.contains("192.168.") })
    }
    @Test fun proksiHanyaHostGobesHttps() {
        assertTrue(NocServerLogic.isProxiableHttps("https://www.gobes.my.id/api/noc/data"))
        assertFalse(NocServerLogic.isProxiableHttps("http://www.gobes.my.id/noc"))
        assertFalse(NocServerLogic.isProxiableHttps("https://evil.example.com/noc"))
        assertFalse(NocServerLogic.isProxiableHttps("bukan url"))
        // CDN font/ikon wallboard ikut diproksi agar TLS Android 6 lolos.
        assertTrue(NocServerLogic.isProxiableHttps("https://fonts.googleapis.com/css2?family=Inter"))
        assertTrue(NocServerLogic.isProxiableHttps("https://fonts.gstatic.com/s/inter/font.woff2"))
        assertTrue(NocServerLogic.isProxiableHttps("https://cdn.jsdelivr.net/npm/bootstrap-icons/font.woff2"))
        assertFalse(NocServerLogic.isProxiableHttps("https://fonts.googleapis.com.evil.example.com/x"))
    }

    @Test fun sameEndpointAbaikanPath() {
        assertTrue(NocServerLogic.sameEndpoint(
            "https://www.gobes.my.id/noc", "https://www.gobes.my.id/noc?x=1"))
        assertFalse(NocServerLogic.sameEndpoint(
            "https://www.gobes.my.id/noc", "https://gobes.my.id/noc"))
        assertFalse(NocServerLogic.sameEndpoint(null, NocServerLogic.PUBLIC_URL))
    }
    @Test fun navigasiHanyaServerNoc() {
        assertFalse(NocServerLogic.isAllowedNavigation("http://192.168.4.53:3001/noc?tv=1"))
        assertTrue(NocServerLogic.isAllowedNavigation(NocServerLogic.PUBLIC_URL))
        assertTrue(NocServerLogic.isAllowedNavigation("https://gobes.my.id/noc?tv=1"))
        assertFalse(NocServerLogic.isAllowedNavigation("https://evil.example.com/noc"))
        assertFalse(NocServerLogic.isAllowedNavigation("http://www.gobes.my.id/noc"))
        assertFalse(NocServerLogic.isAllowedNavigation("intent://scan#Intent;scheme=zxing;end"))
        assertFalse(NocServerLogic.isAllowedNavigation("file:///etc/passwd"))
        assertFalse(NocServerLogic.isAllowedNavigation(null))
    }

    @Test fun apiDataUrl() {
        assertEquals("https://www.gobes.my.id/api/noc/data",
            NocServerLogic.apiDataUrl(NocServerLogic.PUBLIC_URL))
    }
}

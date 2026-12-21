package net.gobes.nocdisplay.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NocServerLogicTest {
    @Test fun presetLokalDuluLaluPublik() {
        assertEquals(listOf(NocServerLogic.LOCAL_URL, NocServerLogic.PUBLIC_URL),
            NocServerLogic.candidates("https://www.gobes.my.id/noc"))
        assertEquals(listOf(NocServerLogic.LOCAL_URL, NocServerLogic.PUBLIC_URL),
            NocServerLogic.candidates(""))
    }
    @Test fun urlUbahanImamPertama() {
        val c = NocServerLogic.candidates("http://192.168.1.10:3001/noc")
        assertEquals("http://192.168.1.10:3001/noc", c.first())
        assertTrue(c.contains(NocServerLogic.LOCAL_URL))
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
            "http://192.168.4.53:3001/noc", "http://192.168.4.53:3001/noc?x=1"))
        assertFalse(NocServerLogic.sameEndpoint(
            NocServerLogic.LOCAL_URL, NocServerLogic.PUBLIC_URL))
        assertFalse(NocServerLogic.sameEndpoint(null, NocServerLogic.PUBLIC_URL))
    }
    @Test fun apiDataUrl() {
        assertEquals("http://192.168.4.53:3001/api/noc/data",
            NocServerLogic.apiDataUrl(NocServerLogic.LOCAL_URL))
        assertEquals("https://www.gobes.my.id/api/noc/data",
            NocServerLogic.apiDataUrl(NocServerLogic.PUBLIC_URL))
    }
}

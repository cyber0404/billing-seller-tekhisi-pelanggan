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
    }
    @Test fun apiDataUrl() {
        assertEquals("http://192.168.4.53:3001/api/noc/data",
            NocServerLogic.apiDataUrl(NocServerLogic.LOCAL_URL))
        assertEquals("https://www.gobes.my.id/api/noc/data",
            NocServerLogic.apiDataUrl(NocServerLogic.PUBLIC_URL))
    }
}

package net.gobes.nocdisplay.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NocLoadingLogicTest {
    @Test fun endpointDomain() {
        assertEquals(NocLoadingLogic.Endpoint("www.gobes.my.id", 443, true),
            NocLoadingLogic.endpoint(NocServerLogic.PUBLIC_URL))
        assertNull(NocLoadingLogic.endpoint("bukan url"))
    }

    @Test fun timeoutProbeDomain() {
        assertEquals(2_500, NocLoadingLogic.probeTimeoutMs(NocServerLogic.PUBLIC_URL))
    }

    @Test fun retryBackoffTidakSpam() {
        assertEquals(listOf(5, 10, 20, 30, 30),
            (1..5).map { NocLoadingLogic.retryDelaySeconds(it) })
    }

    @Test fun progresDanAsetStatis() {
        assertEquals(0, NocLoadingLogic.progressPercent(-4))
        assertEquals(100, NocLoadingLogic.progressPercent(140))
        assertTrue(NocLoadingLogic.isStaticAsset("https://www.gobes.my.id/js/chart.umd.js"))
        assertFalse(NocLoadingLogic.isStaticAsset("https://www.gobes.my.id/api/noc/data"))
        assertEquals("Memuat wallboard", NocLoadingLogic.stepLabel(2, "server www.gobes.my.id"))
    }

    @Test fun cobaLagiManualTidakSpam() {
        assertTrue(NocLoadingLogic.manualRetryAllowed(0L, 1_000L))
        assertFalse(NocLoadingLogic.manualRetryAllowed(10_000L, 11_000L))
        assertTrue(NocLoadingLogic.manualRetryAllowed(10_000L, 13_000L))
    }

    @Test fun umurCacheAset() {
        assertEquals(3_600, NocLoadingLogic.staticCacheSeconds("https://www.gobes.my.id/js/chart.umd.js"))
        assertEquals(86_400, NocLoadingLogic.staticCacheSeconds("https://www.gobes.my.id/img/logo-gn.png?v=1"))
        assertEquals(0, NocLoadingLogic.staticCacheSeconds("https://www.gobes.my.id/api/noc/data"))
    }
}

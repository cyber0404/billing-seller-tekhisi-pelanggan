package net.gobes.billing

import net.gobes.billing.util.AttendanceFetch
import net.gobes.billing.util.DashboardFetchPolicy
import org.junit.Assert.assertTrue
import org.junit.Test

class AttendanceFetchTest {
    @Test fun sesiBerakhirJujurBukanServerTidakMenjawab() {
        val msg = AttendanceFetch.message(DashboardFetchPolicy.Failure(
            DashboardFetchPolicy.Kind.SESSION, 401,
            "Sesi berakhir (password berubah atau token lama). Login ulang."))
        assertTrue(msg.contains("401"))
        assertTrue(msg.contains("login ulang"))
        assertTrue(!msg.contains("server tidak menjawab"))
    }

    @Test fun httpErrorMenyebutKodeDanPesanServer() {
        val msg = AttendanceFetch.message(DashboardFetchPolicy.Failure(
            DashboardFetchPolicy.Kind.HTTP, 404,
            "Kasir tidak ditemukan/nonaktif."))
        assertTrue(msg.contains("404"))
        assertTrue(msg.contains("Kasir tidak ditemukan"))
    }

    @Test fun timeoutMenyebutDetikDanFallback() {
        val msg = AttendanceFetch.message(DashboardFetchPolicy.Failure(
            DashboardFetchPolicy.Kind.TIMEOUT), fallbackTried = true)
        assertTrue(msg.contains("15 detik"))
        assertTrue(msg.contains("www.gobes.my.id"))
    }
}

package net.gobes.billing

import net.gobes.billing.service.NotificationPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Matriks popup per peran + jam tenang + kritis (JVM, tanpa emulator). */
class NotificationPolicyTest {
    @Test fun adminSemua() {
        assertTrue(NotificationPolicy.roleAllowed("admin", "payment"))
        assertTrue(NotificationPolicy.roleAllowed("admin", "router_down"))
        assertTrue(NotificationPolicy.roleAllowed("admin", "apa_saja"))
    }
    @Test fun teknisiTanpaNominal() {
        assertTrue(NotificationPolicy.roleAllowed("tech", "ticket"))
        assertTrue(NotificationPolicy.roleAllowed("tech", "emergency_mass"))
        assertFalse(NotificationPolicy.roleAllowed("tech", "payment"))
        assertFalse(NotificationPolicy.roleAllowed("tech", "voucher_sale"))
        assertFalse(NotificationPolicy.roleAllowed("tech", "daily_report"))
        assertEquals("Bayar nominal disembunyikan lunas",
            NotificationPolicy.sanitizeForRole("tech", "Bayar Rp 150.000 lunas"))
    }
    @Test fun kasirHanyaPembayaran() {
        assertTrue(NotificationPolicy.roleAllowed("cashier", "payment"))
        assertTrue(NotificationPolicy.roleAllowed("cashier", "topup"))
        assertFalse(NotificationPolicy.roleAllowed("cashier", "router_down"))
        assertFalse(NotificationPolicy.roleAllowed("cashier", "ticket"))
    }
    @Test fun sellerHanyaMiliknya() {
        assertTrue(NotificationPolicy.roleAllowed("agent", "voucher_sale"))
        assertTrue(NotificationPolicy.roleAllowed("agent", "agent_topup"))
        assertTrue(NotificationPolicy.roleAllowed("agent", "balance"))
        assertFalse(NotificationPolicy.roleAllowed("agent", "router_down"))
        assertFalse(NotificationPolicy.roleAllowed("agent", "ticket"))
    }
    @Test fun kritisDanJamTenang() {
        assertTrue(NotificationPolicy.isCritical("login_failed"))
        assertTrue(NotificationPolicy.isCritical("x", "critical"))
        assertFalse(NotificationPolicy.isCritical("payment"))
        assertTrue(NotificationPolicy.isQuiet("payment", "", 23))
        assertTrue(NotificationPolicy.isQuiet("payment", "", 5))
        assertFalse(NotificationPolicy.isQuiet("payment", "", 12))
        assertFalse(NotificationPolicy.isQuiet("router_down", "", 23))
        assertEquals(NotificationPolicy.CHANNEL_QUIET,
            NotificationPolicy.channelFor("payment", "", 23))
    }
    @Test fun teknisiTanpaArtefakDolarSatu() {
        val hasil = NotificationPolicy.sanitizeForRole(
            "tech", "Bayar $1 sebesar 150.000 rupiah lunas")
        assertFalse(hasil.contains("$"))
        assertFalse(hasil.contains("150"))
        assertEquals("Halo Budi",
            NotificationPolicy.sanitizeForRole("admin", "Halo $1 Budi"))
    }
    @Test fun pagiBerikutnyaJamEnamWib() {
        val tz = java.util.TimeZone.getTimeZone("Asia/Jakarta")
        fun at(day: Int, hour: Int): Long {
            val cal = java.util.Calendar.getInstance(tz)
            cal.set(2026, 11, day, hour, 0, 0); cal.set(java.util.Calendar.MILLISECOND, 0)
            return cal.timeInMillis
        }
        // 23.00 -> besok 06.00; 05.00 -> hari ini 06.00.
        assertEquals(at(25, 6), NotificationPolicy.nextMorningMillis(at(24, 23)))
        assertEquals(at(24, 6), NotificationPolicy.nextMorningMillis(at(24, 5)))
    }
}

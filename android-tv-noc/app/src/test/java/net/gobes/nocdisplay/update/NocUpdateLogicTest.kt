package net.gobes.nocdisplay.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Uji logika update online: versi sama (tidak popup), versi lebih
 * tinggi (popup), data rusak, dan URL unduh tidak aman.
 */
class NocUpdateLogicTest {

    private fun check(name: String, condition: Boolean) {
        assertTrue(name, condition)
    }

    @Test
    fun logikaUpdate() {

    // Versi sama / lebih rendah: tidak ada popup.
    check("versi sama tidak update", !NocUpdateLogic.isNewer(5, 5))
    check("versi server lebih rendah tidak update", !NocUpdateLogic.isNewer(4, 5))
    // Versi lebih tinggi: popup.
    check("versi lebih tinggi update", NocUpdateLogic.isNewer(6, 5))
    check("versi terpasang tidak diketahui tidak update", !NocUpdateLogic.isNewer(6, 0))

    val good = "https://raw.githubusercontent.com/cyber0404/billing-seller-tekhisi-pelanggan/main/public/downloads/GobesNet-NOC-TV-v104.apk"
    check("URL GitHub sah", NocUpdateLogic.isAllowedDownloadUrl(good))
    check(
        "URL www.gobes.my.id sah",
        NocUpdateLogic.isAllowedDownloadUrl("https://www.gobes.my.id/downloads/GobesNet-NOC-TV-v104.apk")
    )
    check("HTTP ditolak", !NocUpdateLogic.isAllowedDownloadUrl(good.replace("https://", "http://")))
    check(
        "host asing ditolak",
        !NocUpdateLogic.isAllowedDownloadUrl("https://evil.example.com/downloads/GobesNet-NOC-TV-v104.apk")
    )
    check(
        "repo lain ditolak",
        !NocUpdateLogic.isAllowedDownloadUrl(
            "https://raw.githubusercontent.com/oranglain/repo/main/public/downloads/x.apk"
        )
    )
    check("bukan apk ditolak", !NocUpdateLogic.isAllowedDownloadUrl(good.replace(".apk", ".zip")))
    check("URL kosong ditolak", !NocUpdateLogic.isAllowedDownloadUrl(""))
    check("URL rusak ditolak", !NocUpdateLogic.isAllowedDownloadUrl("bukan url"))

    check(
        "validate sah",
        NocUpdateLogic.validate(5, "1.0.4", good, "catatan")?.versionCode == 5
    )
    check("validate versionCode 0 rusak", NocUpdateLogic.validate(0, "1.0.4", good, "") == null)
    check("validate nama kosong rusak", NocUpdateLogic.validate(5, "", good, "") == null)
    check(
        "validate URL asing rusak",
        NocUpdateLogic.validate(5, "1.0.4", "https://evil.example.com/x.apk", "") == null
    )
    check(
        "catatan kosong diberi bawaan",
        NocUpdateLogic.validate(5, "1.0.4", good, "")!!.releaseNotes.isNotEmpty()
    )

    check(
        "nama file dari URL",
        NocUpdateLogic.safeApkFileName(good, "1.0.4") == "GobesNet-NOC-TV-v104.apk"
    )
    check(
        "nama file traversal dibersihkan",
        !NocUpdateLogic.safeApkFileName("https://www.gobes.my.id/downloads/../../x.apk", "1.0.4")
            .contains("/")
    )
    // sha256 file versi: sah diterima, rusak ditolak, kosong (lama) boleh.
    val sha = "a".repeat(64)
    check("validate sha sah", NocUpdateLogic.validate(5, "1.0.4", good, "", sha)?.sha256 == sha)
    check("validate sha rusak ditolak", NocUpdateLogic.validate(5, "1.0.4", good, "", "xyz") == null)
    check("validate tanpa sha boleh", NocUpdateLogic.validate(5, "1.0.4", good, "") != null)
    check("sha huruf besar dinormalkan",
        NocUpdateLogic.validate(5, "1.0.4", good, "", "A".repeat(64))?.sha256 == sha)
    check("redirect GitHub sah", NocUpdateLogic.isAllowedRedirectHost("objects.githubusercontent.com"))
    // Cek update domain saja, tanpa server lokal (keputusan Imam).
    check("sumber versi domain dulu", NocUpdateLogic.VERSION_URLS.first() == "https://www.gobes.my.id/noc-app-version.json")
    check("sumber versi tanpa lokal", NocUpdateLogic.VERSION_URLS.none { it.contains("192.168.") || it.startsWith("http://") })
    check("redirect asing ditolak", !NocUpdateLogic.isAllowedRedirectHost("evil.example.com"))

    }
}

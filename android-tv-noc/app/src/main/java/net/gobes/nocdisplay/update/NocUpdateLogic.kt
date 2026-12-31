package net.gobes.nocdisplay.update

import java.net.URI

/**
 * Logika murni update online GobesNet NOC TV (tanpa Android) agar bisa
 * diuji di JVM. Pola sama seperti APK Billing, tetapi file versi dan
 * APK-nya terpisah supaya tidak bentrok:
 *   public/noc-app-version.json -> public/downloads/GobesNet-NOC-TV-vNNN.apk
 */
object NocUpdateLogic {

    /** Sumber file versi domain saja, urut prioritas (tanpa lokal). */
    val VERSION_URLS = listOf(
        "https://www.gobes.my.id/noc-app-version.json",
        "https://raw.githubusercontent.com/cyber0404/billing-seller-tekhisi-pelanggan/main/public/noc-app-version.json"
    )

    data class UpdateInfo(
        val versionCode: Int,
        val versionName: String,
        val downloadUrl: String,
        val releaseNotes: String,
        val sha256: String = ""
    )

    /** sha256 sah = 64 heksadesimal; kosong berarti file versi lama. */
    fun isValidSha256(raw: String?): Boolean =
        raw != null && raw.trim().matches(Regex("^[0-9a-fA-F]{64}$"))

    /** Update hanya bila versi server benar-benar lebih tinggi. */
    fun isNewer(serverVersionCode: Int, currentVersionCode: Int): Boolean =
        serverVersionCode > currentVersionCode && currentVersionCode > 0

    /**
     * URL unduh APK hanya boleh HTTPS dari repo GitHub GobesNet atau
     * server www.gobes.my.id, path folder downloads, berakhiran .apk.
     * URL lain (termasuk HTTP dan host asing) ditolak.
     */
    fun isAllowedDownloadUrl(raw: String?): Boolean {
        if (raw.isNullOrBlank()) return false
        val uri = try { URI(raw.trim()) } catch (_: Exception) { return false }
        if (!"https".equals(uri.scheme, ignoreCase = true)) return false
        val host = uri.host?.lowercase() ?: return false
        val path = uri.path ?: return false
        if (!path.lowercase().endsWith(".apk")) return false
        return when (host) {
            "raw.githubusercontent.com" ->
                path.startsWith("/cyber0404/billing-seller-tekhisi-pelanggan/main/public/downloads/")
            "www.gobes.my.id" ->
                path.startsWith("/downloads/")
            else -> false
        }
    }

    /** Host tujuan redirect unduhan GitHub yang masih sah. */
    fun isAllowedRedirectHost(host: String?): Boolean = when (host?.lowercase()) {
        "raw.githubusercontent.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "www.gobes.my.id" -> true
        else -> false
    }

    /** Nama file lokal aman dari URL unduh (tanpa path traversal). */
    fun safeApkFileName(downloadUrl: String, versionName: String): String {
        val fromUrl = try {
            URI(downloadUrl).path?.substringAfterLast('/') ?: ""
        } catch (_: Exception) { "" }
        val cleaned = fromUrl.replace(Regex("[^A-Za-z0-9._-]"), "_")
        return if (cleaned.lowercase().endsWith(".apk") && cleaned.length > 4) {
            cleaned
        } else {
            "GobesNet-NOC-TV-v" + versionName.replace(Regex("[^0-9.]"), "") + ".apk"
        }
    }

    /**
     * Validasi isi file versi yang sudah diparsing (field mentah).
     * Mengembalikan UpdateInfo sah, atau null bila data rusak/tidak aman.
     */
    fun validate(
        versionCode: Int,
        versionName: String?,
        downloadUrl: String?,
        releaseNotes: String?,
        sha256: String? = null
    ): UpdateInfo? {
        if (versionCode <= 0) return null
        val name = versionName?.trim().orEmpty()
        if (name.isEmpty() || name.length > 32) return null
        if (!isAllowedDownloadUrl(downloadUrl)) return null
        // sha256 bila disebut wajib sah; yang rusak = data tidak aman.
        val sha = sha256?.trim().orEmpty()
        if (sha.isNotEmpty() && !isValidSha256(sha)) return null
        val notes = releaseNotes?.trim().orEmpty()
            .ifEmpty { "Pembaruan GobesNet NOC TV." }
            .take(600)
        return UpdateInfo(versionCode, name, downloadUrl!!.trim(), notes, sha.lowercase())
    }
}

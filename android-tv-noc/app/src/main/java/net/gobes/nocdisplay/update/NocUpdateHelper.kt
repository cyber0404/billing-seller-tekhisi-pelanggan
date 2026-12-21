package net.gobes.nocdisplay.update

import android.app.Activity
import android.app.ProgressDialog
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.content.FileProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.gobes.nocdisplay.net.NocTls
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Update online GobesNet NOC TV, pola sama seperti APK Billing:
 * cek file versi -> popup -> unduh APK -> installer Android.
 * Bedanya file versi/APK terpisah (noc-app-version.json) agar tidak
 * bentrok dengan Billing, dan cek otomatis tidak mengganggu wallboard:
 * gagal = diam (log saja), popup hanya bila versi lebih baru, tidak
 * pernah update paksa.
 */
object NocUpdateHelper {

    private const val TAG = "GobesNetNocUpdate"
    private val checking = AtomicBoolean(false)
    private val dialogShowing = AtomicBoolean(false)
    private val autoCheckedThisProcess = AtomicBoolean(false)

    @Volatile private var pendingInstallFile: File? = null
    @Volatile private var pendingInstallPrompted = false

    private fun currentVersion(activity: Activity): Pair<Int, String> = try {
        val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
        val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode.toInt()
        } else {
            @Suppress("DEPRECATION") info.versionCode
        }
        code to (info.versionName ?: "?")
    } catch (_: Exception) {
        0 to "?"
    }

    /**
     * @param manual true bila dari tombol "Cek Update" di Pengaturan
     *   (hasil selalu diberitahukan); false = cek otomatis saat aplikasi
     *   dibuka, sekali per proses, gagal diam-diam.
     * @param onStatus teks status untuk ditampilkan di Pengaturan (manual).
     */
    fun checkForUpdate(
        activity: Activity,
        manual: Boolean,
        onStatus: ((String, Boolean) -> Unit)? = null
    ) {
        if (!manual && !autoCheckedThisProcess.compareAndSet(false, true)) return
        if (!checking.compareAndSet(false, true)) {
            if (manual) onStatus?.invoke("Sedang memeriksa pembaruan...", false)
            return
        }
        if (manual) onStatus?.invoke("Memeriksa pembaruan dari GitHub...", false)

        CoroutineScope(Dispatchers.Main).launch {
            try {
                val info = withContext(Dispatchers.IO) { fetchUpdateInfo(activity) }
                if (activity.isFinishing || activity.isDestroyed) return@launch
                val (currentCode, currentName) = currentVersion(activity)
                when {
                    info == null -> {
                        Log.w(TAG, "Cek update gagal/offline (manual=$manual)")
                        if (manual) {
                            val msg = "Gagal memeriksa pembaruan. Periksa internet TV/STB lalu coba lagi."
                            onStatus?.invoke(msg, true)
                            Toast.makeText(activity, msg, Toast.LENGTH_LONG).show()
                        }
                    }
                    NocUpdateLogic.isNewer(info.versionCode, currentCode) -> {
                        onStatus?.invoke(
                            "Pembaruan tersedia: v${info.versionName} (sekarang v$currentName).",
                            false
                        )
                        showUpdateDialog(activity, info, currentName)
                    }
                    else -> {
                        Log.i(TAG, "Sudah versi terbaru v$currentName (server v${info.versionName})")
                        if (manual) {
                            val msg = "Aplikasi sudah versi terbaru (v$currentName)."
                            onStatus?.invoke(msg, false)
                            Toast.makeText(activity, msg, Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "Cek update error: ${e.message}")
                if (manual && !activity.isFinishing && !activity.isDestroyed) {
                    val msg = "Gagal memeriksa pembaruan. " + NocTls.friendlyError(e)
                    onStatus?.invoke(msg, true)
                    Toast.makeText(activity, msg, Toast.LENGTH_LONG).show()
                }
            } finally {
                checking.set(false)
            }
        }
    }

    /** Ambil + parsir file versi dari sumber pertama yang menjawab sah. */
    private fun fetchUpdateInfo(activity: Activity): NocUpdateLogic.UpdateInfo? {
        for (url in NocUpdateLogic.VERSION_URLS) {
            try {
                val conn = NocTls.apply(activity, URL(url).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 10_000
                    readTimeout = 15_000
                    requestMethod = "GET"
                    setRequestProperty("User-Agent", "GobesNetNocTV")
                    setRequestProperty("Cache-Control", "no-cache")
                }
                try {
                    if (conn.responseCode !in 200..299) continue
                    // Baca terbatas: file versi kecil, respons raksasa
                    // dari server rusak tidak boleh memenuhi memori STB.
                    val body = conn.inputStream.use { input ->
                        val buffer = ByteArray(64_001)
                        var total = 0
                        while (total < buffer.size) {
                            val read = input.read(buffer, total, buffer.size - total)
                            if (read <= 0) break
                            total += read
                        }
                        if (total > 64_000) return@use null
                        String(buffer, 0, total, Charsets.UTF_8)
                    } ?: continue
                    val root = JSONObject(body)
                    val data = root.optJSONObject("data") ?: root
                    val info = NocUpdateLogic.validate(
                        versionCode = data.optInt("versionCode", 0),
                        versionName = data.optString("versionName", ""),
                        downloadUrl = data.optString("downloadUrl", ""),
                        releaseNotes = data.optString("releaseNotes", "")
                    )
                    if (info != null) return info
                    Log.w(TAG, "File versi tidak sah dari $url")
                } finally {
                    conn.disconnect()
                }
            } catch (e: Exception) {
                Log.w(TAG, "Sumber versi gagal $url: ${e.message}")
            }
        }
        return null
    }

    private fun showUpdateDialog(
        activity: Activity,
        info: NocUpdateLogic.UpdateInfo,
        currentName: String
    ) {
        if (!dialogShowing.compareAndSet(false, true)) return
        try {
            AlertDialog.Builder(activity)
                .setTitle("Pembaruan GobesNet NOC TV v${info.versionName}")
                .setMessage(
                    "${info.releaseNotes}\n\n" +
                        "Versi sekarang: v$currentName\n" +
                        "Versi baru: v${info.versionName}\n\n" +
                        "Unduh dan pasang sekarang? Wallboard tetap jalan sampai installer dibuka."
                )
                .setPositiveButton("Update Sekarang") { _, _ ->
                    dialogShowing.set(false)
                    downloadAndInstall(activity, info)
                }
                .setNegativeButton("Nanti") { _, _ -> dialogShowing.set(false) }
                .setCancelable(true)
                .setOnCancelListener { dialogShowing.set(false) }
                .show()
        } catch (e: Exception) {
            dialogShowing.set(false)
            Log.w(TAG, "Popup update gagal tampil: ${e.message}")
        }
    }

    @Suppress("DEPRECATION")
    private fun downloadAndInstall(activity: Activity, info: NocUpdateLogic.UpdateInfo) {
        val progress = ProgressDialog(activity).apply {
            setTitle("Mengunduh Pembaruan v${info.versionName}")
            setMessage("Mengunduh APK GobesNet NOC TV dari GitHub...")
            setProgressStyle(ProgressDialog.STYLE_HORIZONTAL)
            isIndeterminate = false
            max = 100
            setCancelable(false)
            show()
        }

        CoroutineScope(Dispatchers.Main).launch {
            var error: String? = null
            val apkFile = withContext(Dispatchers.IO) {
                try {
                    var lastPct = -1
                    downloadApk(activity, info) { pct ->
                        if (pct != lastPct) {
                            lastPct = pct
                            CoroutineScope(Dispatchers.Main).launch {
                                if (progress.isShowing) progress.progress = pct
                            }
                        }
                    }
                } catch (e: Exception) {
                    error = NocTls.friendlyError(e)
                    null
                }
            }
            try { progress.dismiss() } catch (_: Exception) {}
            if (activity.isFinishing || activity.isDestroyed) return@launch

            if (apkFile == null) {
                val msg = "Gagal mengunduh pembaruan: ${error ?: "file tidak lengkap"}. Coba lagi dari Pengaturan > Cek Update."
                Log.w(TAG, msg)
                Toast.makeText(activity, msg, Toast.LENGTH_LONG).show()
                return@launch
            }
            // Verifikasi paket sebelum installer dibuka: harus aplikasi
            // yang sama dan versi lebih tinggi, bukan APK sembarangan.
            val verifyError = verifyApk(activity, apkFile)
            if (verifyError != null) {
                Log.w(TAG, "APK update ditolak: $verifyError")
                Toast.makeText(activity, "File pembaruan tidak sah: $verifyError", Toast.LENGTH_LONG).show()
                try { apkFile.delete() } catch (_: Exception) {}
                return@launch
            }
            pendingInstallFile = apkFile
            pendingInstallPrompted = false
            promptInstall(activity, apkFile)
        }
    }

    private fun downloadApk(
        activity: Activity,
        info: NocUpdateLogic.UpdateInfo,
        onProgress: (Int) -> Unit
    ): File {
        var url = info.downloadUrl
        var conn: HttpURLConnection? = null
        var finalResponse = false
        // Ikuti redirect manual agar host tujuan tetap terverifikasi.
        for (hop in 0..5) {
            conn?.disconnect()
            conn = NocTls.apply(activity, URL(url).openConnection() as HttpURLConnection).apply {
                connectTimeout = 15_000
                readTimeout = 60_000
                requestMethod = "GET"
                instanceFollowRedirects = false
                setRequestProperty("User-Agent", "GobesNetNocTV")
            }
            val code = conn.responseCode
            if (code in 301..308) {
                val location = conn.getHeaderField("Location")
                    ?: throw IllegalStateException("Redirect unduhan tanpa tujuan (HTTP $code)")
                val next = URL(URL(url), location)
                if (!"https".equals(next.protocol, ignoreCase = true) ||
                    !NocUpdateLogic.isAllowedRedirectHost(next.host)
                ) {
                    throw IllegalStateException("Redirect unduhan ke host tidak dikenal ditolak")
                }
                url = next.toString()
                continue
            }
            if (code !in 200..299) throw IllegalStateException("Server menjawab HTTP $code")
            finalResponse = true
            break
        }
        if (!finalResponse) {
            conn?.disconnect()
            throw IllegalStateException("Redirect unduhan terlalu banyak")
        }
        val connection = conn ?: throw IllegalStateException("Koneksi unduhan gagal")
        try {
            // contentLengthLong baru ada di API 24; Android 6 (API 23)
            // membaca header Content-Length langsung agar tetap Long.
            val total = connection.getHeaderField("Content-Length")?.toLongOrNull() ?: -1L
            val dir = File(activity.cacheDir, "updates").apply { mkdirs() }
            val target = File(dir, NocUpdateLogic.safeApkFileName(info.downloadUrl, info.versionName))
            val part = File(dir, target.name + ".part")
            var downloaded = 0L
            connection.inputStream.use { input ->
                FileOutputStream(part).use { output ->
                    val buffer = ByteArray(32 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        output.write(buffer, 0, read)
                        downloaded += read
                        if (total > 0) onProgress(((downloaded * 100) / total).toInt().coerceIn(0, 100))
                    }
                    output.flush()
                }
            }
            if (downloaded <= 0L || (total > 0 && downloaded < total)) {
                part.delete()
                throw IllegalStateException("Unduhan terputus ($downloaded dari $total byte)")
            }
            // APK adalah ZIP: dua byte pertama wajib "PK".
            val magic = ByteArray(2)
            part.inputStream().use { it.read(magic) }
            if (magic[0] != 'P'.code.toByte() || magic[1] != 'K'.code.toByte()) {
                part.delete()
                throw IllegalStateException("File terunduh bukan APK")
            }
            if (target.exists()) target.delete()
            if (!part.renameTo(target)) {
                part.copyTo(target, overwrite = true)
                part.delete()
            }
            return target
        } finally {
            connection.disconnect()
        }
    }

    private fun verifyApk(activity: Activity, apkFile: File): String? {
        val archive = try {
            activity.packageManager.getPackageArchiveInfo(apkFile.absolutePath, 0)
        } catch (_: Exception) {
            null
        } ?: return "paket tidak terbaca Android"
        if (archive.packageName != activity.packageName) {
            return "paket ${archive.packageName} bukan GobesNet NOC TV"
        }
        val archiveCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            archive.longVersionCode.toInt()
        } else {
            @Suppress("DEPRECATION") archive.versionCode
        }
        val (currentCode, _) = currentVersion(activity)
        if (!NocUpdateLogic.isNewer(archiveCode, currentCode)) {
            return "versi file ($archiveCode) tidak lebih baru dari terpasang ($currentCode)"
        }
        // Tanda tangan harus sama dengan aplikasi terpasang; installer
        // Android juga menolak, tetapi gagal lebih awal lebih jelas.
        return if (sameSigningCertificate(activity, apkFile)) null
        else "tanda tangan file berbeda dari aplikasi terpasang"
    }

    @Suppress("DEPRECATION")
    private fun sameSigningCertificate(activity: Activity, apkFile: File): Boolean {
        return try {
            val pm = activity.packageManager
            val flags = android.content.pm.PackageManager.GET_SIGNATURES
            val installed = pm.getPackageInfo(activity.packageName, flags)
            val archive = pm.getPackageArchiveInfo(apkFile.absolutePath, flags)
                ?: return false
            val installedCerts = installed.signatures?.map {
                java.security.MessageDigest.getInstance("SHA-256")
                    .digest(it.toByteArray()).joinToString("") { b -> "%02x".format(b) }
            }?.toSet().orEmpty()
            val archiveCerts = archive.signatures?.map {
                java.security.MessageDigest.getInstance("SHA-256")
                    .digest(it.toByteArray()).joinToString("") { b -> "%02x".format(b) }
            }?.toSet().orEmpty()
            installedCerts.isNotEmpty() && installedCerts == archiveCerts
        } catch (_: Exception) {
            false
        }
    }

    private fun canInstall(activity: Activity): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
            activity.packageManager.canRequestPackageInstalls()

    private fun promptInstall(activity: Activity, apkFile: File) {
        if (canInstall(activity)) {
            openInstaller(activity, apkFile)
            return
        }
        // Android TV/HP: izin "pasang aplikasi tidak dikenal" per aplikasi.
        AlertDialog.Builder(activity)
            .setTitle("Izinkan Pasang Pembaruan")
            .setMessage(
                "Pembaruan sudah terunduh. Android meminta izin sekali: " +
                    "izinkan GobesNet NOC TV memasang aplikasi, lalu kembali ke aplikasi ini. " +
                    "Installer akan ditawarkan lagi otomatis."
            )
            .setPositiveButton("Buka Pengaturan Izin") { _, _ ->
                try {
                    val intent = Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + activity.packageName)
                    )
                    activity.startActivity(intent)
                } catch (e: Exception) {
                    try {
                        activity.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS))
                    } catch (_: Exception) {
                        Toast.makeText(
                            activity,
                            "Buka Pengaturan TV > Keamanan > izinkan pasang aplikasi untuk GobesNet NOC TV.",
                            Toast.LENGTH_LONG
                        ).show()
                    }
                }
            }
            .setNegativeButton("Nanti", null)
            .setCancelable(true)
            .show()
    }

    /**
     * Dipanggil dari onResume: sesudah Imam memberi izin install dan
     * kembali, tawarkan installer untuk file yang sudah terunduh.
     */
    fun resumePendingInstall(activity: Activity) {
        val file = pendingInstallFile ?: return
        if (!file.exists() || pendingInstallPrompted) return
        if (!canInstall(activity)) return
        pendingInstallPrompted = true
        if (verifyApk(activity, file) != null) {
            pendingInstallFile = null
            return
        }
        AlertDialog.Builder(activity)
            .setTitle("Pembaruan Siap Dipasang")
            .setMessage("Izin sudah diberikan. Pasang pembaruan GobesNet NOC TV sekarang?")
            .setPositiveButton("Pasang Sekarang") { _, _ -> openInstaller(activity, file) }
            .setNegativeButton("Nanti") { _, _ -> pendingInstallPrompted = false }
            .setCancelable(true)
            .show()
    }

    private fun openInstaller(activity: Activity, apkFile: File) {
        try {
            val uri = FileProvider.getUriForFile(
                activity,
                activity.packageName + ".fileprovider",
                apkFile
            )
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivity(intent)
        } catch (e: Exception) {
            Log.w(TAG, "Installer gagal dibuka: ${e.message}")
            Toast.makeText(
                activity,
                "Gagal membuka installer: ${e.message ?: "tidak diketahui"}",
                Toast.LENGTH_LONG
            ).show()
        }
    }
}

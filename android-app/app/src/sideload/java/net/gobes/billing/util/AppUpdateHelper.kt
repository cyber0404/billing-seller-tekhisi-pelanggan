package net.gobes.billing.util

import android.app.Activity
import android.app.ProgressDialog
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.content.FileProvider
import net.gobes.billing.CustomerApplication
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit

// Varian sideload (APK manual): update satu tombol dari server billing.
// Varian Play memakai implementasi terpisah di src/play (update via Play Store).
object AppUpdateHelper {

    // Audit 26 #6: SATU proses update dalam satu waktu. Klik
    // beruntun tombol Profil / cek otomatis MainActivity tidak
    // boleh membuat dialog dobel atau dua unduhan menulis file
    // APK yang sama bersamaan (file korup/sha256 gagal).
    private val checkInFlight = java.util.concurrent.atomic.AtomicBoolean(false)
    private val downloadInFlight = java.util.concurrent.atomic.AtomicBoolean(false)
    private val dialogShowing = java.util.concurrent.atomic.AtomicBoolean(false)

    fun isBusy(): Boolean =
        checkInFlight.get() || downloadInFlight.get() || dialogShowing.get()

    // APK GobesNet sekitar 7 MB; batas keras 64 MB menolak unduhan
    // membengkak/berbahaya sebelum memenuhi penyimpanan HP.
    private const val MAX_APK_BYTES = 64L * 1024 * 1024

    private fun getOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(false).followSslRedirects(false).build()

    private fun validatedDownloadUrl(base: String, raw: String): String? {
        val cleanBase = base.trimEnd('/')
        if (cleanBase.isEmpty()) return null
        val path = when {
            raw.startsWith("/downloads/") -> raw
            raw.startsWith("$cleanBase/downloads/") -> raw.removePrefix(cleanBase)
            else -> return null
        }
        val name = path.removePrefix("/downloads/")
        if (!name.matches(Regex("^[A-Za-z0-9._-]+\\.apk$")) || name.contains("..")) return null
        return cleanBase + path
    }

    fun checkForUpdate(activity: Activity, showToastIfLatest: Boolean = false,
                       onFinished: (() -> Unit)? = null) {
        if (downloadInFlight.get() || dialogShowing.get() ||
            !checkInFlight.compareAndSet(false, true)) {
            if (showToastIfLatest) Toast.makeText(activity,
                "Pemeriksaan/unduhan update sedang berjalan.",
                Toast.LENGTH_SHORT).show()
            onFinished?.invoke()
            return
        }
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        // HANYA server billing (sumber unduhan APK). GitHub TIDAK dicek:
        // GitHub bisa lebih baru dari server sehingga APK menawarkan
        // versi yang file unduhannya belum ada di server -> sha256
        // tidak cocok (kejadian v156). Update ditawarkan sesudah
        // server terupdate, urutan selalu server dulu baru APK.
        val urls = listOf(
            if (base.endsWith("/")) base + "api/customer/app/version" else "$base/api/customer/app/version"
        )

        CoroutineScope(Dispatchers.Main).launch {
          try {
            val result = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder()
                        .url(base.trimEnd('/') + "/api/customer/app/version").build()
                    getOkHttpClient().newCall(req).execute().use { resp ->
                        resp.code to resp.body?.string()
                    }
                } catch (_: Exception) { null }
            }
            fun fail(msg: String) {
                if (showToastIfLatest) Toast.makeText(activity, msg, Toast.LENGTH_LONG).show()
            }
            val root = try { result?.second?.let { JSONObject(it) } } catch (_: Exception) { null }
            if (result == null || root == null ||
                !JsonRows.httpSuccess(result.first, root)) {
                fail("Data pembaruan belum terbaca dari server; versi tidak dinyatakan terbaru.")
                return@launch
            }
            val obj = root.optJSONObject("data")
            val serverVersionCode = JsonRows.strictLong(obj, "versionCode")
            val versionName = (obj?.opt("versionName") as? String)?.takeIf { it.isNotBlank() }
            val downloadUrl = (obj?.opt("downloadUrl") as? String)
                ?.let { validatedDownloadUrl(base, it) }
            val expectedSha256 = (obj?.opt("sha256") as? String)?.lowercase()
                ?.takeIf { it.matches(Regex("^[a-f0-9]{64}$")) }
            val forceUpdate = JsonRows.strictBoolean(obj, "forceUpdate")
            val releaseNotes = ((obj?.opt("releaseNotes") as? String)
                ?: "Pembaruan versi terbaru.").trim().take(280)
            val currentVersionCode = try {
                val pInfo = activity.packageManager.getPackageInfo(activity.packageName, 0)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
                    pInfo.longVersionCode else pInfo.versionCode.toLong()
            } catch (_: Exception) { null }
            if (obj == null || serverVersionCode == null || serverVersionCode <= 0 ||
                serverVersionCode > Int.MAX_VALUE || versionName == null ||
                downloadUrl == null || expectedSha256 == null ||
                forceUpdate == null || currentVersionCode == null) {
                fail("Data pembaruan belum terbaca utuh; update ditolak demi keamanan.")
                return@launch
            }
            val prefs = activity.getSharedPreferences("update_dialog", Context.MODE_PRIVATE)
            val recentlyShown = !forceUpdate && !showToastIfLatest &&
                prefs.getInt("shown_code", -1) == serverVersionCode.toInt() &&
                System.currentTimeMillis() - prefs.getLong("shown_at", 0L) < 24L * 60 * 60 * 1000
            if (serverVersionCode > currentVersionCode && !recentlyShown &&
                !activity.isFinishing && !activity.isDestroyed) {
                // Audit APK 2026-12-27: "sudah tampil" HANYA
                // dicatat sesudah dialog benar-benar tampil
                // (onShow di bawah). Dulu dicatat sebelum show(),
                // jadi dialog yang gagal tampil tetap
                // disembunyikan 24 jam untuk versi yang sama.
                val scroll = android.widget.ScrollView(activity).apply {
                    val tv = android.widget.TextView(activity).apply {
                        text = releaseNotes + "\n\nApakah Anda ingin mengunduh dan memasang pembaruan sekarang?"
                        setPadding(48, 32, 48, 16); textSize = 15f
                    }
                    addView(tv)
                }
                val builder = AlertDialog.Builder(activity)
                    .setTitle("🚀 Pembaruan Aplikasi Tersedia (v" + versionName + ")")
                    .setView(scroll)
                    .setPositiveButton("⬇️ Update Sekarang") { _, _ ->
                        downloadAndInstallApk(activity, downloadUrl,
                            expectedSha256, serverVersionCode, versionName)
                    }
                    .setCancelable(!forceUpdate)
                if (!forceUpdate) builder.setNegativeButton("Nanti", null)
                var shownOk = false
                try {
                    if (!activity.isFinishing && !activity.isDestroyed &&
                        dialogShowing.compareAndSet(false, true)) {
                        val dlg = builder.create()
                        dlg.setOnDismissListener { dialogShowing.set(false) }
                        dlg.setOnShowListener {
                            prefs.edit()
                                .putInt("shown_code", serverVersionCode.toInt())
                                .putLong("shown_at", System.currentTimeMillis())
                                .apply()
                        }
                        dlg.show()
                        shownOk = dlg.isShowing
                        if (!shownOk) dialogShowing.set(false)
                    }
                } catch (_: Exception) { dialogShowing.set(false) }
                if (!shownOk && showToastIfLatest) {
                    Toast.makeText(activity,
                        "Dialog pembaruan gagal tampil; tekan Periksa " +
                        "Pembaruan lagi. Versi baru v" + versionName +
                        " tersedia di server.",
                        Toast.LENGTH_LONG).show()
                }
            } else if (showToastIfLatest &&
                serverVersionCode <= currentVersionCode) {
                Toast.makeText(activity, "Aplikasi Anda sudah versi terbaru (v" +
                    (try { activity.packageManager.getPackageInfo(activity.packageName, 0).versionName }
                     catch (_: Exception) { versionName }) + ")",
                    Toast.LENGTH_SHORT).show()
            }
          } finally {
            checkInFlight.set(false)
            onFinished?.invoke()
          }
        }
    }

    @Suppress("DEPRECATION")
    fun downloadAndInstallApk(activity: Activity, downloadUrl: String,
                              expectedSha256: String,
                              expectedVersionCode: Long,
                              expectedVersionName: String) {
        if (!downloadInFlight.compareAndSet(false, true)) {
            Toast.makeText(activity,
                "Unduhan update sedang berjalan.",
                Toast.LENGTH_SHORT).show()
            return
        }
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        if (validatedDownloadUrl(base, downloadUrl) != downloadUrl ||
            !expectedSha256.matches(Regex("^[a-f0-9]{64}$")) ||
            expectedVersionCode <= 0) {
            Toast.makeText(activity,
                "Data update belum terbaca utuh; unduhan ditolak.",
                Toast.LENGTH_LONG).show()
            downloadInFlight.set(false)
            return
        }
        val progressDialog = try {
            ProgressDialog(activity).apply {
                setTitle("Mengunduh Pembaruan APK")
                setMessage("Sedang mengunduh file versi terbaru dari server...")
                setProgressStyle(ProgressDialog.STYLE_HORIZONTAL)
                isIndeterminate = false
                max = 100
                setCancelable(false)
                show()
            }
        } catch (_: Exception) {
            downloadInFlight.set(false)
            return
        }

        CoroutineScope(Dispatchers.Main).launch {
          try {
            val apkFile = withContext(Dispatchers.IO) {
                try {
                    val client = getOkHttpClient()
                    val req = Request.Builder().url(downloadUrl).build()
                    val resp = client.newCall(req).execute()

                    if (resp.isSuccessful) {
                        val body = resp.body ?: return@withContext null
                        val totalBytes = body.contentLength()
                        if (totalBytes > MAX_APK_BYTES) return@withContext null
                        val inputStream = body.byteStream()

                        val downloadDir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: activity.filesDir
                        // Nama berkas berversi sama server:
                        // GobesNet-Billing-vNNN.apk (dari URL unduhan,
                        // atau dari versionName 1.6.7 -> v167).
                        val urlName = downloadUrl.substringBefore('?')
                            .substringAfterLast('/')
                        val apkName = if (urlName.matches(
                                Regex("^GobesNet-Billing-v\\d+\\.apk$")))
                            urlName
                        else {
                            val digits = expectedVersionName
                                .filter { it.isDigit() }
                            if (digits.isNotEmpty())
                                "GobesNet-Billing-v$digits.apk"
                            else "GobesNet-Billing.apk"
                        }
                        val targetFile = File(downloadDir, apkName)
                        if (targetFile.exists()) targetFile.delete()

                        val outputStream = FileOutputStream(targetFile)
                        val buffer = ByteArray(8192)
                        var bytesRead: Int
                        var downloadedBytes: Long = 0

                        while (inputStream.read(buffer).also { bytesRead = it } != -1) {
                            downloadedBytes += bytesRead
                            if (downloadedBytes > MAX_APK_BYTES) {
                                outputStream.close(); inputStream.close()
                                targetFile.delete()
                                return@withContext null
                            }
                            outputStream.write(buffer, 0, bytesRead)
                            if (totalBytes > 0) {
                                val progress = ((downloadedBytes * 100) / totalBytes).toInt()
                                withContext(Dispatchers.Main) {
                                    progressDialog.progress = progress
                                }
                            }
                        }

                        outputStream.flush()
                        outputStream.close()
                        inputStream.close()
                        targetFile
                    } else null
                } catch (e: Exception) { null }
            }

            try { progressDialog.dismiss() } catch (_: Exception) {}

            if (apkFile != null && apkFile.exists()) {
                // SHA-256 wajib: file rusak/tertukar tidak dipasang.
                run {
                    val actual = withContext(Dispatchers.IO) {
                        try {
                            val digest = java.security.MessageDigest.getInstance("SHA-256")
                            apkFile.inputStream().use { input ->
                                val buf = ByteArray(8192)
                                while (true) { val n = input.read(buf); if (n <= 0) break; digest.update(buf, 0, n) }
                            }
                            digest.digest().joinToString("") { "%02x".format(it) }
                        } catch (_: Exception) { "" }
                    }
                    if (actual != expectedSha256) {
                        try { apkFile.delete() } catch (_: Exception) {}
                        Toast.makeText(activity, "File update tidak cocok (sha256), dibatalkan. Coba lagi.", Toast.LENGTH_LONG).show()
                        return@launch
                    }
                }
                val mismatch = verifyArchive(activity, apkFile, expectedVersionCode, expectedVersionName)
                if (mismatch != null) {
                    try { apkFile.delete() } catch (_: Exception) {}
                    Toast.makeText(activity,
                        "Paket update tidak cocok ($mismatch), dibatalkan.",
                        Toast.LENGTH_LONG).show()
                    return@launch
                }
                installApk(activity, apkFile)
            } else {
                Toast.makeText(activity, "Gagal mengunduh file APK dari server", Toast.LENGTH_LONG).show()
            }
          } finally {
            downloadInFlight.set(false)
          }
        }
    }

    private fun signerHashes(info: android.content.pm.PackageInfo): Set<String> {
        // Gabungan dua sumber: signingInfo (API 28+) dan signatures
        // lama. Untuk berkas arsip, signingInfo bisa kosong/null di
        // sebagian Android (28/29 dan 13 OEM) walau APK sah, jadi
        // satu sumber saja menolak update yang benar (kejadian v177).
        val sigs = mutableListOf<android.content.pm.Signature>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.apkContentsSigners?.let { sigs.addAll(it) }
        }
        @Suppress("DEPRECATION") info.signatures?.let { sigs.addAll(it) }
        return sigs.map { sig ->
            java.security.MessageDigest.getInstance("SHA-256")
                .digest(sig.toByteArray())
                .joinToString("") { "%02x".format(it) }
        }.toSet()
    }

    // Null = cocok; selain itu sebab persisnya untuk pesan ke pemakai.
    private fun verifyArchive(activity: Activity, apkFile: File,
                              expectedVersionCode: Long,
                              expectedVersionName: String): String? {
        return try {
            // WAJIB dua flag sekaligus: getPackageArchiveInfo hanya
            // mengisi signingInfo bila GET_SIGNATURES ikut diminta di
            // sebagian Android (bug platform API 28/29 & 13). Flag
            // modern sendirian -> penandatangan arsip kosong -> update
            // sah ditolak "tidak cocok" (kejadian v177, sha256 lulus).
            @Suppress("DEPRECATION")
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
                android.content.pm.PackageManager.GET_SIGNING_CERTIFICATES or
                    android.content.pm.PackageManager.GET_SIGNATURES
            else android.content.pm.PackageManager.GET_SIGNATURES
            val archive = activity.packageManager
                .getPackageArchiveInfo(apkFile.absolutePath, flags)
                ?: return "berkas APK belum terbaca"
            val installed = activity.packageManager
                .getPackageInfo(activity.packageName, flags)
            val archiveCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
                archive.longVersionCode else archive.versionCode.toLong()
            val installedCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
                installed.longVersionCode else installed.versionCode.toLong()
            when {
                archive.packageName != activity.packageName -> "nama paket beda"
                archiveCode != expectedVersionCode ||
                    archive.versionName != expectedVersionName -> "versi beda dari server"
                archiveCode <= installedCode -> "versi tidak lebih baru"
                signerHashes(archive).isEmpty() -> "penandatangan belum terbaca"
                signerHashes(archive) != signerHashes(installed) -> "penandatangan beda"
                else -> null
            }
        } catch (_: Exception) { "berkas APK belum terbaca" }
    }

    fun installApk(context: Context, apkFile: File) {
        try {
            // Izin "pasang aplikasi tidak dikenal" belum diberikan:
            // arahkan ke pengaturan, jangan gagal diam-diam.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !context.packageManager.canRequestPackageInstalls()
            ) {
                Toast.makeText(context, "Izinkan GobesNet memasang aplikasi, lalu pencet Update lagi.", Toast.LENGTH_LONG).show()
                val settingsIntent = Intent(
                    android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + context.packageName)
                ).apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK }
                context.startActivity(settingsIntent)
                return
            }
            val uri: Uri = FileProvider.getUriForFile(
                context,
                context.packageName + ".fileprovider",
                apkFile
            )

            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK
            }
            context.startActivity(intent)
        } catch (e: Exception) {
            Toast.makeText(context, "Gagal membuka penginstal paket: " + e.message, Toast.LENGTH_LONG).show()
        }
    }
}

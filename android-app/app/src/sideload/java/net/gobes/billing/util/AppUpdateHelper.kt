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

    private fun getOkHttpClient(): OkHttpClient = OkHttpClient.Builder().connectTimeout(20, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).build()

    fun checkForUpdate(activity: Activity, showToastIfLatest: Boolean = false) {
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
            val jsonStr = withContext(Dispatchers.IO) {
                try {
                    val client = getOkHttpClient()
                    // Satu sumber: server billing.
                    var best: String? = null
                    var bestCode = -1
                    for (u in urls) {
                        try {
                            val req = Request.Builder().url(u).build()
                            client.newCall(req).execute().use { resp ->
                                if (resp.isSuccessful) {
                                    val body = resp.body?.string()
                                    val code = try {
                                        JSONObject(body ?: "{}").optJSONObject("data")?.optInt("versionCode", -1) ?: -1
                                    } catch (_: Exception) { -1 }
                                    if (body != null && code > bestCode) { best = body; bestCode = code }
                                }
                            }
                        } catch (_: Exception) {}
                    }
                    best
                } catch (_: Exception) { null }
            }

            if (jsonStr != null) {
                try {
                    val obj = JSONObject(jsonStr).optJSONObject("data")
                    if (obj != null) {
                        val serverVersionCode = obj.optInt("versionCode", 1)
                        val versionName = obj.optString("versionName", "1.0.0")
                        val downloadPath = obj.optString("downloadUrl", "/downloads/gobesnet-billing.apk")
                        val expectedSha256 = obj.optString("sha256", "").trim().lowercase()
                        val releaseNotes = obj.optString("releaseNotes", "Pembaruan versi terbaru.")

                        val currentVersionCode = try {
                            val pInfo = activity.packageManager.getPackageInfo(activity.packageName, 0)
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) pInfo.longVersionCode.toInt() else pInfo.versionCode
                        } catch (_: Exception) { 1 }

                        val forceUpdate = obj.optBoolean("forceUpdate", false)

                        // Update opsional: diam 24 jam untuk versi yang
                        // sama sesudah ditampilkan. Update WAJIB
                        // (forceUpdate) tidak boleh didiamkan: tampil
                        // lagi setiap aplikasi dibuka sampai terpasang.
                        val prefs = activity.getSharedPreferences("update_dialog", Context.MODE_PRIVATE)
                        val recentlyShown = !forceUpdate && !showToastIfLatest &&
                            prefs.getInt("shown_code", -1) == serverVersionCode &&
                            System.currentTimeMillis() - prefs.getLong("shown_at", 0L) < 24L * 60 * 60 * 1000
                        if (serverVersionCode > currentVersionCode && !recentlyShown && !activity.isFinishing && !activity.isDestroyed) {
                            prefs.edit().putInt("shown_code", serverVersionCode)
                                .putLong("shown_at", System.currentTimeMillis()).apply()
                            val builder = AlertDialog.Builder(activity)
                                .setTitle("🚀 Pembaruan Aplikasi Tersedia (v" + versionName + ")")
                                .setMessage(releaseNotes + "\n\nApakah Anda ingin mengunduh dan memasang pembaruan sekarang?")
                                .setPositiveButton("⬇️ Update Sekarang") { _, _ ->
                                    val fullDownloadUrl = if (downloadPath.startsWith("http")) downloadPath else if (base.endsWith("/")) base + downloadPath.removePrefix("/") else "$base$downloadPath"
                                    downloadAndInstallApk(activity, fullDownloadUrl, expectedSha256)
                                }
                                .setCancelable(!forceUpdate)

                            if (!forceUpdate) {
                                builder.setNegativeButton("Nanti", null)
                            }
                            try { if (!activity.isFinishing && !activity.isDestroyed) builder.show() } catch (_: Exception) {}
                        } else if (showToastIfLatest) {
                            Toast.makeText(activity, "Aplikasi Anda sudah versi terbaru (v" +
                                try { activity.packageManager.getPackageInfo(activity.packageName, 0).versionName } catch (_: Exception) { versionName } + ")", Toast.LENGTH_SHORT).show()
                        }
                    }
                } catch (e: Exception) {
                    if (showToastIfLatest) Toast.makeText(activity, "Gagal memeriksa pembaruan: " + e.message, Toast.LENGTH_SHORT).show()
                }
            } else if (showToastIfLatest) {
                Toast.makeText(activity, "Gagal terhubung ke server pembaruan", Toast.LENGTH_SHORT).show()
            }
        }
    }

    @Suppress("DEPRECATION")
    fun downloadAndInstallApk(activity: Activity, downloadUrl: String, expectedSha256: String = "") {
        val progressDialog = ProgressDialog(activity).apply {
            setTitle("Mengunduh Pembaruan APK")
            setMessage("Sedang mengunduh file versi terbaru dari server...")
            setProgressStyle(ProgressDialog.STYLE_HORIZONTAL)
            isIndeterminate = false
            max = 100
            setCancelable(false)
            show()
        }

        CoroutineScope(Dispatchers.Main).launch {
            val apkFile = withContext(Dispatchers.IO) {
                try {
                    val client = getOkHttpClient()
                    val req = Request.Builder().url(downloadUrl).build()
                    val resp = client.newCall(req).execute()

                    if (resp.isSuccessful) {
                        val body = resp.body ?: return@withContext null
                        val totalBytes = body.contentLength()
                        val inputStream = body.byteStream()

                        val downloadDir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: activity.filesDir
                        val targetFile = File(downloadDir, "gobesnet-billing_Update.apk")
                        if (targetFile.exists()) targetFile.delete()

                        val outputStream = FileOutputStream(targetFile)
                        val buffer = ByteArray(8192)
                        var bytesRead: Int
                        var downloadedBytes: Long = 0

                        while (inputStream.read(buffer).also { bytesRead = it } != -1) {
                            outputStream.write(buffer, 0, bytesRead)
                            downloadedBytes += bytesRead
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
                // Verifikasi sha256 bila server mengirimnya: file rusak/
                // tertukar tidak dipasang.
                if (expectedSha256.isNotBlank()) {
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
                installApk(activity, apkFile)
            } else {
                Toast.makeText(activity, "Gagal mengunduh file APK dari server", Toast.LENGTH_LONG).show()
            }
        }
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

package net.gobes.billing.util

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.gobes.billing.BuildConfig
import net.gobes.billing.CustomerApplication
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.TimeUnit

// Update HANYA dari server Billing. Dialog hanya bila versi server
// lebih tinggi dari terpasang, dan tidak berulang tiap buka/login:
// sesudah ditampilkan/ditunda, diam 24 jam untuk versi yang sama.
object AppUpdateHelper {

    // Audit 26 #6: satu cek + satu dialog dalam satu waktu
    // (klik beruntun tombol Profil tidak menumpuk dialog).
    private val checkInFlight = java.util.concurrent.atomic.AtomicBoolean(false)
    private val dialogShowing = java.util.concurrent.atomic.AtomicBoolean(false)

    fun isBusy(): Boolean = checkInFlight.get() || dialogShowing.get()

    fun checkForUpdate(activity: Activity, showToastIfLatest: Boolean = false,
                       onFinished: (() -> Unit)? = null) {
        if (dialogShowing.get() ||
            !checkInFlight.compareAndSet(false, true)) {
            if (showToastIfLatest) Toast.makeText(activity,
                "Pemeriksaan update sedang berjalan.",
                Toast.LENGTH_SHORT).show()
            onFinished?.invoke()
            return
        }
        val base = CustomerApplication.sessionManager.getServerBaseUrl().trimEnd('/')
        CoroutineScope(Dispatchers.Main).launch {
          try {
            val result = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url("$base/api/customer/app/version").build()
                    OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS)
                        .followRedirects(false).followSslRedirects(false).build()
                        .newCall(req).execute().use { resp ->
                            resp.code to resp.body?.string()
                        }
                } catch (_: Exception) { null }
            }
            if (activity.isFinishing || activity.isDestroyed) return@launch
            val root = try { result?.second?.let { JSONObject(it) } }
                catch (_: Exception) { null }
            val obj = if (result != null && root != null &&
                JsonRows.httpSuccess(result.first, root))
                root.optJSONObject("data") else null
            val serverCodeLong = JsonRows.strictLong(obj, "versionCode")
            val forceUpdate = JsonRows.strictBoolean(obj, "forceUpdate")
            val sha = (obj?.opt("sha256") as? String)?.lowercase()
            val rawDownload = obj?.opt("downloadUrl") as? String
            val downloadPath = when {
                rawDownload == null -> null
                rawDownload.startsWith("/downloads/") -> rawDownload
                rawDownload.startsWith("$base/downloads/") ->
                    rawDownload.removePrefix(base)
                else -> null
            }
            val fileName = downloadPath?.removePrefix("/downloads/")
            val dataOk = obj != null && serverCodeLong != null &&
                serverCodeLong in 1..Int.MAX_VALUE.toLong() &&
                forceUpdate != null &&
                sha != null && sha.matches(Regex("^[a-f0-9]{64}$")) &&
                fileName != null &&
                fileName.matches(Regex("^[A-Za-z0-9._-]+\\.apk$")) &&
                !fileName.contains("..") &&
                (obj.opt("versionName") as? String)?.isNotBlank() == true
            if (!dataOk) {
                if (showToastIfLatest) Toast.makeText(activity,
                    "Data pembaruan belum terbaca utuh; versi tidak dinyatakan terbaru.",
                    Toast.LENGTH_LONG).show()
                return@launch
            }
            val serverCode = serverCodeLong!!.toInt()
            if (serverCode <= BuildConfig.VERSION_CODE) {
                if (showToastIfLatest) Toast.makeText(activity,
                    "Aplikasi sudah versi terbaru (v" + BuildConfig.VERSION_NAME + ")",
                    Toast.LENGTH_SHORT).show()
                return@launch
            }
            val prefs = activity.getSharedPreferences("update_dialog", Context.MODE_PRIVATE)
            val lastCode = prefs.getInt("shown_code", -1)
            val lastAt = prefs.getLong("shown_at", 0L)
            if (!forceUpdate!! && !showToastIfLatest && lastCode == serverCode &&
                System.currentTimeMillis() - lastAt < 24L * 60 * 60 * 1000) return@launch
            // Audit APK 2026-12-27: "sudah tampil" hanya dicatat
            // di onShow sesudah dialog benar-benar tampil; gagal
            // tampil tidak menyembunyikan update 24 jam.
            val downloadUrl = base + downloadPath!!
            val builder = AlertDialog.Builder(activity)
                .setTitle("Pembaruan Aplikasi Tersedia (v" + (obj!!.opt("versionName") as String) + ")")
                .setMessage(((obj.opt("releaseNotes") as? String) ?: "Versi baru tersedia dari server Billing.") +
                    "\n\nUnduhan dibuka di browser. Pasang hanya bila nama file dan versi yang terunduh persis v" +
                    (obj.opt("versionName") as String) + " dari server Anda; batalkan bila ukuran file tidak wajar (APK GobesNet sekitar 7 MB).")
                .setPositiveButton("Update dari Server") { _, _ ->
                    try { activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(downloadUrl))) }
                    catch (_: Exception) { Toast.makeText(activity, "Gagal membuka unduhan update", Toast.LENGTH_LONG).show() }
                }
                .apply { if (!forceUpdate!!) setNegativeButton("Nanti", null) }
                .setCancelable(!forceUpdate!!)
            var shownOk = false
            if (!activity.isFinishing && !activity.isDestroyed &&
                dialogShowing.compareAndSet(false, true)) {
                val dlg = builder.create()
                dlg.setOnDismissListener { dialogShowing.set(false) }
                dlg.setOnShowListener {
                    prefs.edit().putInt("shown_code", serverCode)
                        .putLong("shown_at", System.currentTimeMillis())
                        .apply()
                }
                try {
                    dlg.show()
                    shownOk = dlg.isShowing
                    if (!shownOk) dialogShowing.set(false)
                } catch (_: Exception) {
                    dialogShowing.set(false)
                }
            }
            if (!shownOk && showToastIfLatest) {
                Toast.makeText(activity,
                    "Dialog pembaruan gagal tampil; tekan Periksa " +
                    "Pembaruan lagi.",
                    Toast.LENGTH_LONG).show()
            }
          } finally {
            checkInFlight.set(false)
            onFinished?.invoke()
          }
        }
    }
}

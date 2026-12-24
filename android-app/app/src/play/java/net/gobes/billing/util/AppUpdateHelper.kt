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

    fun checkForUpdate(activity: Activity, showToastIfLatest: Boolean = false) {
        val base = CustomerApplication.sessionManager.getServerBaseUrl().trimEnd('/')
        CoroutineScope(Dispatchers.Main).launch {
            val obj = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url("$base/api/customer/app/version").build()
                    OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).build()
                        .newCall(req).execute().use { resp ->
                            if (resp.isSuccessful) resp.body?.string()?.let { JSONObject(it).optJSONObject("data") } else null
                        }
                } catch (_: Exception) { null }
            }
            if (activity.isFinishing || activity.isDestroyed) return@launch
            val serverCode = obj?.optInt("versionCode", -1) ?: -1
            if (obj == null || serverCode <= BuildConfig.VERSION_CODE) {
                if (showToastIfLatest) Toast.makeText(activity,
                    "Aplikasi sudah versi terbaru (v" + BuildConfig.VERSION_NAME + ")",
                    Toast.LENGTH_SHORT).show()
                return@launch
            }
            // Update wajib tidak didiamkan 24 jam; yang opsional boleh.
            val forceUpdate = obj.optBoolean("forceUpdate", false)
            val prefs = activity.getSharedPreferences("update_dialog", Context.MODE_PRIVATE)
            val lastCode = prefs.getInt("shown_code", -1)
            val lastAt = prefs.getLong("shown_at", 0L)
            if (!forceUpdate && !showToastIfLatest && lastCode == serverCode &&
                System.currentTimeMillis() - lastAt < 24L * 60 * 60 * 1000) return@launch
            prefs.edit().putInt("shown_code", serverCode)
                .putLong("shown_at", System.currentTimeMillis()).apply()
            val downloadUrl = obj.optString("downloadUrl", "$base/downloads/gobesnet-billing.apk")
            AlertDialog.Builder(activity)
                .setTitle("Pembaruan Aplikasi Tersedia (v" + obj.optString("versionName") + ")")
                .setMessage(obj.optString("releaseNotes", "Versi baru tersedia dari server Billing."))
                .setPositiveButton("Update dari Server") { _, _ ->
                    try { activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(downloadUrl))) }
                    catch (_: Exception) { Toast.makeText(activity, "Gagal membuka unduhan update", Toast.LENGTH_LONG).show() }
                }
                .apply { if (!forceUpdate) setNegativeButton("Nanti", null) }
                .setCancelable(!forceUpdate)
                .show()
        }
    }
}

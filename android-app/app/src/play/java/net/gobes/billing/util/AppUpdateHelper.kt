package net.gobes.billing.util

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import net.gobes.billing.BuildConfig

// Varian Google Play: pembaruan HANYA lewat Play Store.
// Tidak ada unduh/pasang APK dari luar Play dan tidak ada izin
// REQUEST_INSTALL_PACKAGES di varian ini.
object AppUpdateHelper {

    fun checkForUpdate(activity: Activity, showToastIfLatest: Boolean = false) {
        AlertDialog.Builder(activity)
            .setTitle("Pembaruan Aplikasi")
            .setMessage(
                "Versi terpasang: v" + BuildConfig.VERSION_NAME +
                    ".\n\nPembaruan aplikasi ini dilakukan melalui Google Play Store."
            )
            .setPositiveButton("Buka Play Store") { _, _ -> openPlayStore(activity) }
            .setNegativeButton("Tutup", null)
            .show()
    }

    private fun openPlayStore(activity: Activity) {
        try {
            activity.startActivity(
                Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + activity.packageName))
            )
        } catch (_: Exception) {
            try {
                activity.startActivity(
                    Intent(
                        Intent.ACTION_VIEW,
                        Uri.parse("https://play.google.com/store/apps/details?id=" + activity.packageName)
                    )
                )
            } catch (_: Exception) {
                Toast.makeText(
                    activity,
                    "Google Play Store tidak ditemukan di perangkat ini",
                    Toast.LENGTH_LONG
                ).show()
            }
        }
    }
}

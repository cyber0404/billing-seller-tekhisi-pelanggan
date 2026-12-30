package net.gobes.billing.ui.splash

import android.annotation.SuppressLint
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.appcompat.app.AppCompatActivity
import net.gobes.billing.BuildConfig
import net.gobes.billing.CustomerApplication
import net.gobes.billing.databinding.ActivitySplashBinding
import net.gobes.billing.ui.main.MainActivity
import net.gobes.billing.util.CrashLog

@SuppressLint("CustomSplashScreen")
class SplashActivity : AppCompatActivity() {
    override fun attachBaseContext(newBase: android.content.Context) {
        super.attachBaseContext(net.gobes.billing.util.ThemeManager.wrapFontScale(newBase))
    }

    private lateinit var binding: ActivitySplashBinding

    override fun onCreate(savedInstanceState: Bundle?) {
        // Tema pilihan sebelum frame pertama (tidak berkilat gelap).
        setTheme(net.gobes.billing.util.ThemeManager.windowStyleRes(this))
        super.onCreate(savedInstanceState)
        binding = ActivitySplashBinding.inflate(layoutInflater)
        setContentView(binding.root)
        net.gobes.billing.util.ThemeManager.install(this)

        binding.tvIspName.text = CustomerApplication.sessionManager.getIspName()
        binding.tvVersion.text = "Versi " + BuildConfig.VERSION_NAME + " \u2022 GobesNet \u2022 Created by Cyber 004"

        Thread {
            try {
                val session = CustomerApplication.sessionManager
                val base = session.getServerBaseUrl().removeSuffix("/")
                // TLS diverifikasi sistem; tidak ada trust-all.
                val client = okhttp3.OkHttpClient.Builder()
                    .connectTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
                    .readTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
                    // Preset LAN/ZeroTier gagal jaringan -> coba www
                    // (server fisik sama) agar nama ISP tetap terbaca.
                    .addInterceptor(
                        net.gobes.billing.data.pref.WwwFallback
                            .interceptor { it.method == "GET" })
                    .build()
                val req = okhttp3.Request.Builder().url("$base/api/customer/ping").build()
                val resp = client.newCall(req).execute()
                if (resp.isSuccessful) {
                    val str = resp.body?.string()
                    if (!str.isNullOrBlank()) {
                        val json = org.json.JSONObject(str)
                        val name = net.gobes.billing.util.JsonRows.clean(json, "companyHeader").ifBlank { net.gobes.billing.util.JsonRows.clean(json, "ispName") }.ifBlank { net.gobes.billing.util.JsonRows.clean(json, "appName") }
                        if (name.isNotBlank()) {
                            session.saveIspName(name)
                            runOnUiThread {
                                if (!isFinishing && !isDestroyed) binding.tvIspName.text = name
                            }
                        }
                        val phone = net.gobes.billing.util.JsonRows.clean(json, "companyPhone").ifBlank { net.gobes.billing.util.JsonRows.clean(json, "adminPhone") }
                        if (phone.isNotBlank()) {
                            session.saveAdminPhone(phone)
                        }
                    }
                }
            } catch (_: Exception) {}
        }.start()

        val crash = CrashLog.read(this)
        if (crash != null) {
            CrashLog.clear(this)
            androidx.appcompat.app.AlertDialog.Builder(this)
                .setTitle("Catatan Galat Terakhir")
                .setMessage(crash)
                .setPositiveButton("Lanjut") { _, _ -> lanjut() }
                .setCancelable(false)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
            return
        }
        lanjut()
    }

    private fun lanjut() {
        Handler(Looper.getMainLooper()).postDelayed({
            if (isFinishing || isDestroyed) return@postDelayed
            val session = CustomerApplication.sessionManager
            val targetClass = if (session.isFirstTimeSetup()) {
                net.gobes.billing.ui.server.ServerConfigActivity::class.java
            } else if (!session.isLoggedIn()) {
                net.gobes.billing.ui.login.LoginActivity::class.java
            } else {
                MainActivity::class.java
            }
            startActivity(Intent(this, targetClass))
            finish()
        }, 1200)
    }
}

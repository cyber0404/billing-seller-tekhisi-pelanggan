package net.gobes.billing.ui.splash

import android.annotation.SuppressLint
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.appcompat.app.AppCompatActivity
import net.gobes.billing.CustomerApplication
import net.gobes.billing.databinding.ActivitySplashBinding
import net.gobes.billing.ui.main.MainActivity

@SuppressLint("CustomSplashScreen")
class SplashActivity : AppCompatActivity() {
    private lateinit var binding: ActivitySplashBinding

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivitySplashBinding.inflate(layoutInflater)
        setContentView(binding.root)

        binding.tvIspName.text = CustomerApplication.sessionManager.getIspName()

        Thread {
            try {
                val session = CustomerApplication.sessionManager
                val base = session.getServerBaseUrl().removeSuffix("/")
                // Klien yang sama seperti ApiClient agar server HTTPS
                // self-signed tetap bisa dikenali nama ISP-nya.
                val trustAllCerts = arrayOf<javax.net.ssl.TrustManager>(
                    object : javax.net.ssl.X509TrustManager {
                        override fun checkClientTrusted(chain: Array<out java.security.cert.X509Certificate>?, authType: String?) {}
                        override fun checkServerTrusted(chain: Array<out java.security.cert.X509Certificate>?, authType: String?) {}
                        override fun getAcceptedIssuers(): Array<java.security.cert.X509Certificate> = arrayOf()
                    }
                )
                val sslContext = javax.net.ssl.SSLContext.getInstance("SSL")
                sslContext.init(null, trustAllCerts, java.security.SecureRandom())
                val client = okhttp3.OkHttpClient.Builder()
                    .sslSocketFactory(sslContext.socketFactory, trustAllCerts[0] as javax.net.ssl.X509TrustManager)
                    .hostnameVerifier { _, _ -> true }
                    .connectTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
                    .readTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
                    .build()
                val req = okhttp3.Request.Builder().url("$base/api/customer/ping").build()
                val resp = client.newCall(req).execute()
                if (resp.isSuccessful) {
                    val str = resp.body?.string()
                    if (!str.isNullOrBlank()) {
                        val json = org.json.JSONObject(str)
                        val name = json.optString("companyHeader", json.optString("ispName", json.optString("appName", "")))
                        if (name.isNotBlank()) {
                            session.saveIspName(name)
                            runOnUiThread {
                                binding.tvIspName.text = name
                            }
                        }
                        val phone = json.optString("companyPhone", json.optString("adminPhone", ""))
                        if (phone.isNotBlank()) {
                            session.saveAdminPhone(phone)
                        }
                    }
                }
            } catch (_: Exception) {}
        }.start()

        Handler(Looper.getMainLooper()).postDelayed({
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

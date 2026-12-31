package net.gobes.nocdisplay.net

import android.content.Context
import net.gobes.nocdisplay.R
import java.net.HttpURLConnection
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * Trust store tambahan untuk STB Android 6 yang CA-nya sudah tua.
 *
 * Root CA publik dibundel di res/raw (ISRG/Let's Encrypt, Google Trust
 * Services, DigiCert, USERTrust/Sectigo, SSL.com TLS ECC/RSA Root CA
 * 2022 + ISRG Root YE — rantai www.gobes.my.id saat ini Let's Encrypt
 * YE2 -> Root YE -> ISRG Root X2; Root YE dijadikan anchor agar rantai
 * pendek di Android 6, SSL.com untuk rotasi issuer Cloudflare) dan
 * DIGABUNG dengan trust store
 * sistem: sertifikat tetap divalidasi penuh (rantai + hostname oleh
 * HttpsURLConnection), tidak ada "percaya semua sertifikat".
 * Ini menutup error "Trust anchor for certification path not found"
 * di B860H tanpa melemahkan keamanan.
 */
object NocTls {

    private val ROOT_RES = intArrayOf(
        R.raw.ca_isrg_root_x1,
        R.raw.ca_isrg_root_x2,
        R.raw.ca_gts_root_r1,
        R.raw.ca_gts_root_r3,
        R.raw.ca_gts_root_r4,
        R.raw.ca_digicert_global_root_g2,
        R.raw.ca_usertrust_rsa,
        R.raw.ca_isrg_root_ye,
        R.raw.ca_sslcom_tls_ecc_root_2022,
        R.raw.ca_sslcom_tls_rsa_root_2022
    )

    @Volatile private var cached: SSLContext? = null

    private fun systemTrustManager(): X509TrustManager {
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        tmf.init(null as KeyStore?)
        return tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    private fun bundledTrustManager(context: Context): X509TrustManager {
        val cf = CertificateFactory.getInstance("X.509")
        val ks = KeyStore.getInstance(KeyStore.getDefaultType()).apply { load(null, null) }
        ROOT_RES.forEachIndexed { i, res ->
            context.resources.openRawResource(res).use { input ->
                val cert = cf.generateCertificate(input) as X509Certificate
                ks.setCertificateEntry("gobes-root-$i", cert)
            }
        }
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        tmf.init(ks)
        return tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    /** Lulus bila rantai dipercaya sistem ATAU root bundel. */
    private class CompositeTrustManager(
        private val system: X509TrustManager,
        private val bundled: X509TrustManager
    ) : X509TrustManager {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            try {
                system.checkClientTrusted(chain, authType)
            } catch (e: Exception) {
                bundled.checkClientTrusted(chain, authType)
            }
        }

        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            try {
                system.checkServerTrusted(chain, authType)
            } catch (e: Exception) {
                bundled.checkServerTrusted(chain, authType)
            }
        }

        override fun getAcceptedIssuers(): Array<X509Certificate> =
            system.acceptedIssuers + bundled.acceptedIssuers
    }

    fun sslContext(context: Context): SSLContext {
        cached?.let { return it }
        synchronized(this) {
            cached?.let { return it }
            val ctx = SSLContext.getInstance("TLS")
            ctx.init(
                null,
                arrayOf<TrustManager>(
                    CompositeTrustManager(systemTrustManager(), bundledTrustManager(context.applicationContext))
                ),
                null
            )
            cached = ctx
            return ctx
        }
    }

    /** Pasang trust store gabungan ke koneksi HTTPS (HTTP dibiarkan). */
    fun apply(context: Context, conn: HttpURLConnection): HttpURLConnection {
        if (conn is HttpsURLConnection) {
            conn.sslSocketFactory = sslContext(context).socketFactory
        }
        return conn
    }

    /** Pesan error manusia Indonesia, bukan nama exception Java. */
    fun friendlyError(e: Throwable): String {
        val msg = (e.message ?: "") + " " + e.javaClass.simpleName
        return when {
            msg.contains("Trust anchor", true) ||
                msg.contains("CertPathValidator", true) ||
                msg.contains("SSLHandshake", true) ||
                msg.contains("certificate", true) ->
                "Sertifikat keamanan server tidak dikenali TV ini. Periksa jam/tanggal TV dan internetnya."
            msg.contains("UnknownHost", true) ->
                "Alamat server tidak ditemukan. Periksa internet/DNS TV."
            msg.contains("timed out", true) || msg.contains("SocketTimeout", true) ->
                "Server tidak menjawab (waktu habis). Periksa jaringan TV dan server."
            msg.contains("refused", true) || msg.contains("ConnectException", true) ->
                "Server menolak koneksi. Pastikan server Billing menyala."
            msg.contains("No route", true) || msg.contains("Network is unreachable", true) ->
                "TV tidak terhubung ke jaringan server."
            else -> "Koneksi gagal. Periksa jaringan TV lalu coba lagi."
        }
    }
}

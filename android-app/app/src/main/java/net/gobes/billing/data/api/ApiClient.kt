package net.gobes.billing.data.api

import net.gobes.billing.BuildConfig
import net.gobes.billing.CustomerApplication
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.logging.HttpLoggingInterceptor
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import java.util.concurrent.TimeUnit

object ApiClient {
    private var retrofit: Retrofit? = null
    private var currentBaseUrl: String = ""

    private fun getOkHttpClient(): OkHttpClient {
        val loggingInterceptor = HttpLoggingInterceptor().apply {
            level = HttpLoggingInterceptor.Level.NONE // body memuat password/token
        }

        val authInterceptor = Interceptor { chain ->
            val originalRequest = chain.request()
            val token = CustomerApplication.sessionManager.getAuthToken()

            val requestBuilder = originalRequest.newBuilder()
                .header("Accept", "application/json")
                .header("Content-Type", "application/json")

            val configured = CustomerApplication.sessionManager.getServerBaseUrl()
            val sameOrigin = configured.isNotBlank() &&
                originalRequest.url.toString().startsWith(configured.trimEnd('/') + "/")
            val isLogin = originalRequest.url.encodedPath.endsWith("/login")
            if (!token.isNullOrBlank() && sameOrigin && !isLogin) {
                requestBuilder.header("Authorization", "Bearer $token")
            }

            chain.proceed(requestBuilder.build())
        }

        val builder = OkHttpClient.Builder()
            .addInterceptor(authInterceptor)
            // v187: login preset LAN/ZeroTier yang gagal jaringan
            // dicoba sekali lewat www.gobes.my.id (server yang
            // sama). Hanya jalur login; request pelanggan lain
            // tidak dialihkan diam-diam.
            .addInterceptor(
                net.gobes.billing.data.pref.WwwFallback.interceptor { req ->
                    req.url.encodedPath.endsWith("/login")
                })
            .addInterceptor(loggingInterceptor)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)

        // TLS diverifikasi sistem; tidak ada trust-all. Server LAN HTTP
        // polos tetap jalan lewat network_security_config.

        return builder.build()
    }

    fun getService(): ApiService {
        // getServerBaseUrl() sudah ternormalisasi (skema + host + port saja),
        // sama untuk server upstream maupun GobesNet.
        val configured = CustomerApplication.sessionManager.getServerBaseUrl().trimEnd('/')
        // Belum dikonfigurasi (default netral kosong): placeholder lokal
        // hanya agar Retrofit bisa dibangun; request akan gagal wajar
        // sampai pengguna mengisi server di ServerConfigActivity.
        val cleanUrl = if (configured.isEmpty()) "https://localhost/" else "$configured/"

        if (retrofit == null || currentBaseUrl != cleanUrl) {
            currentBaseUrl = cleanUrl
            retrofit = Retrofit.Builder()
                .baseUrl(cleanUrl)
                .client(getOkHttpClient())
                .addConverterFactory(GsonConverterFactory.create())
                .build()
        }
        return retrofit!!.create(ApiService::class.java)
    }
}

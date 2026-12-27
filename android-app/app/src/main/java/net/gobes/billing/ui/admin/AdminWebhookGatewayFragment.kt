package net.gobes.billing.ui.admin

import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.widget.SwitchCompat
import androidx.cardview.widget.CardView
import androidx.core.app.NotificationManagerCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import net.gobes.billing.CustomerApplication
import net.gobes.billing.service.PaymentNotificationListenerService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AdminWebhookGatewayFragment : Fragment() {

    private fun httpClient() = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false).build()
    private fun getBaseUrl(): String {
        val b = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (b.endsWith("/")) b.dropLast(1) else b
    }
    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var contentContainer: LinearLayout

    // Secret hanya berasal dari server terkonfigurasi (endpoint settings
    // admin, sama di upstream Gobes Net maupun GobesNet) atau isian manual
    // admin. Tidak ada secret bawaan/hardcoded di APK.
    private var serverWebhookConfigured: Boolean? = null
    private var draftUrl: String? = null
    private var draftSecret: String? = null
    private var settingsSeq = 0
    private var logsSeq = 0
    private var logsContainer: LinearLayout? = null

    private data class EwalletOption(
        val name: String,
        val icon: String,
        val packages: List<String>,
        val colorHex: String
    )

    private val ewalletList = listOf(
        EwalletOption("DANA", "🔵", listOf("id.dana"), "#0EA5E9"),
        EwalletOption("GoPay / Gojek / GoBiz", "🟢", listOf("com.gojek.app", "com.gojek.gofoodmerchant", "com.midtrans.gobiz"), "#10B981"),
        EwalletOption("OVO / OVO Merchant", "🟣", listOf("ovo.id", "com.ovo.merchant"), "#8B5CF6"),
        EwalletOption("ShopeePay / ShopeePartner", "🟠", listOf("com.shopee.id", "com.shopee.id.partner"), "#F97316"),
        EwalletOption("BCA Mobile / myBCA / Merchant BCA", "🟦", listOf("com.bca", "com.bca.mybca", "id.co.bca.merchant"), "#2563EB"),
        EwalletOption("Livin' by Mandiri", "🟨", listOf("id.bmri.livin", "com.bankmandiri.mandiriglobalmobile"), "#EAB308"),
        EwalletOption("BRImo (Bank BRI)", "🔷", listOf("id.co.bri.brimo"), "#0284C7"),
        EwalletOption("BNI Mobile / wondr by BNI", "🟧", listOf("src.com.bni", "id.co.bni.wondr"), "#EA580C"),
        EwalletOption("LinkAja", "🟩", listOf("com.telkom.mwallet"), "#16A34A"),
        EwalletOption("SeaBank", "🟡", listOf("com.seabank.mobile"), "#CA8A04"),
        EwalletOption("Bank Jago", "🔵", listOf("com.jago.digitalbanking"), "#0284C7"),
        EwalletOption("Nobu Bank / QRIS", "🔴", listOf("id.co.nobubank.noboneo"), "#DC2626")
    )

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        swipeRefresh = SwipeRefreshLayout(requireContext()).apply { setBackgroundColor(Color.parseColor("#0F172A")) }
        val scroll = ScrollView(requireContext()).apply { isFillViewport = true }
        contentContainer = LinearLayout(requireContext()).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(24, 32, 24, 32) }
        scroll.addView(contentContainer)
        swipeRefresh.addView(scroll)
        swipeRefresh.setOnRefreshListener {
            fetchServerSettings()
        }
        return swipeRefresh
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)
        fetchServerSettings()
    }

    override fun onResume() {
        super.onResume()
        if (::contentContainer.isInitialized && view != null) renderUI()
    }

    private fun isNotificationServiceEnabled(): Boolean {
        val ctx = context ?: return false
        val pkg = ctx.packageName
        val listeners = NotificationManagerCompat.getEnabledListenerPackages(ctx)
        return listeners.contains(pkg)
    }

    private fun isBatteryOptimized(): Boolean {
        val ctx = context ?: return false
        val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            !pm.isIgnoringBatteryOptimizations(ctx.packageName)
        } else {
            false
        }
    }

    private fun fetchServerSettings() {
        if (view == null) return
        val seq = ++settingsSeq
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val json = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url("${getBaseUrl()}/api/customer/app/admin/settings")
                        .addHeader("Authorization", "Bearer ${getToken()}").build()
                    httpClient().newCall(req).execute().use { resp ->
                        resp.body?.string()?.let { resp.code to JSONObject(it) }
                    }
                } catch (_: Exception) { null }
            }
            if (!isAdded || seq != settingsSeq || view == null) return@launch
            val data = if (json != null &&
                net.gobes.billing.util.JsonRows.httpSuccess(json.first, json.second))
                json.second.optJSONObject("data") else null
            serverWebhookConfigured = net.gobes.billing.util.JsonRows
                .strictBoolean(data, "webhook_configured")
            // Admin utama menerima secret dari server terkonfigurasi
            // untuk sinkron; kosong = secret lama dibersihkan.
            if (data != null && data.has("webhook_secret") &&
                !data.isNull("webhook_secret")) {
                (data.opt("webhook_secret") as? String)?.let { synced ->
                    if (synced == synced.trim()) {
                        CustomerApplication.sessionManager.setGatewaySecret(synced)
                        draftSecret = null
                        // Antrean yang tertahan karena secret
                        // kosong dibangunkan sekarang juga, tidak
                        // menunggu notifikasi/login berikutnya.
                        if (net.gobes.billing.service.PaymentGatewayPolicy
                                .shouldWakeQueueAfterSecretSync(synced)) {
                            try {
                                PaymentNotificationListenerService.wakeQueue()
                            } catch (_: Exception) {}
                        }
                    }
                }
            }
            renderUI()
        }
    }

    private fun renderUI() {
        val ctx = context ?: return
        val session = CustomerApplication.sessionManager
        contentContainer.removeAllViews()
        swipeRefresh.isRefreshing = false

        // Header Title
        contentContainer.addView(TextView(ctx).apply {
            text = "⚡ Gerbang Pembayaran Otomatis E-Wallet"
            setTextColor(Color.WHITE); textSize = 20f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 4)
        })
        contentContainer.addView(TextView(ctx).apply {
            text = "Pengganti MacroDroid: Menangkap notifikasi pembayaran QRIS, e-wallet, dan bank langsung di HP ini untuk verifikasi otomatis 24 jam."
            setTextColor(Color.parseColor("#94A3B8")); textSize = 12f; setPaddingDp(0, 0, 0, 16)
        })

        // 1. MASTER SWITCH CARD
        val isEnabled = session.isGatewayEnabled()
        val masterCard = CardView(ctx).apply {
            radius = dpPxF(24f)
            setCardBackgroundColor(if (isEnabled) Color.parseColor("#14532D") else Color.parseColor("#1E293B"))
            cardElevation = dpPxF(4f)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 16) }
        }
        val masterInner = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL; setPaddingDp(24, 20, 24, 20)
        }
        val switchRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
        }
        val titleText = TextView(ctx).apply {
            text = if (isEnabled) "🟢 GATEWAY AKTIF (Mendengarkan Notifikasi)" else "⚪ GATEWAY NONAKTIF"
            setTextColor(Color.WHITE); textSize = 14f; typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val masterSwitch = SwitchCompat(ctx).apply {
            isChecked = isEnabled
            thumbTintList = ColorStateList.valueOf(if (isEnabled) Color.parseColor("#4ADE80") else Color.parseColor("#94A3B8"))
            trackTintList = ColorStateList.valueOf(if (isEnabled) Color.parseColor("#166534") else Color.parseColor("#475569"))
            setOnCheckedChangeListener { _, checked ->
                session.setGatewayEnabled(checked)
                // Dihidupkan lagi = antrean tertahan dilanjutkan.
                if (checked) {
                    try {
                        PaymentNotificationListenerService.wakeQueue()
                    } catch (_: Exception) {}
                }
                renderUI()
                if (checked && !isNotificationServiceEnabled()) {
                    Toast.makeText(ctx, "PENTING: Aktifkan izin 'Akses Notifikasi' agar aplikasi bisa membaca notifikasi e-wallet!", Toast.LENGTH_LONG).show()
                }
            }
        }
        switchRow.addView(titleText)
        switchRow.addView(masterSwitch)
        masterInner.addView(switchRow)

        masterInner.addView(TextView(ctx).apply {
            text = if (isEnabled) "✅ Aplikasi ini sedang aktif memantau notifikasi transaksi finansial yang masuk ke HP ini." else "Aktifkan sakelar di atas jika HP ini digunakan sebagai server penangkap notifikasi pembayaran QRIS/E-Wallet."
            setTextColor(if (isEnabled) Color.parseColor("#DCFCE7") else Color.parseColor("#94A3B8"))
            textSize = 11.5f; setPaddingDp(0, 8, 0, 0)
        })
        // Alasan gateway dimatikan sistem (ganti/kosongkan server)
        // tampil jelas sampai admin menghidupkan lagi — tidak
        // pernah mati diam-diam.
        val resetNotice = session.getGatewayResetNotice()
        if (!isEnabled && resetNotice.isNotBlank()) {
            masterInner.addView(TextView(ctx).apply {
                text = "⚠️ $resetNotice"
                setTextColor(Color.parseColor("#FBBF24"))
                textSize = 11.5f; typeface = Typeface.DEFAULT_BOLD
                setPaddingDp(0, 8, 0, 0)
            })
        }
        masterCard.addView(masterInner)
        contentContainer.addView(masterCard)

        // Kiriman gagal batas (20x) tidak jalan buntu: tombol
        // Coba lagi hanya tampil saat memang ada yang gagal.
        val failedCount = try {
            PaymentNotificationListenerService.failedQueueCount(ctx)
        } catch (_: Exception) { 0 }
        if (failedCount > 0) {
            val retryCard = CardView(ctx).apply {
                radius = dpPxF(20f)
                setCardBackgroundColor(Color.parseColor("#451A03"))
                cardElevation = dpPxF(3f)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT)
                    .apply { setMarginsDp(0, 0, 0, 16) }
            }
            val retryInner = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPaddingDp(24, 20, 24, 20)
            }
            retryInner.addView(TextView(ctx).apply {
                text = "⚠️ $failedCount kiriman pembayaran gagal " +
                    "terkirim 20 kali dan masih tersimpan di antrean HP ini."
                setTextColor(Color.parseColor("#FDE68A")); textSize = 12.5f
                typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 6)
            })
            retryInner.addView(TextView(ctx).apply {
                text = "Pastikan gateway aktif dan server/secret sudah " +
                    "benar, lalu tekan Coba lagi. Kiriman yang sama " +
                    "tidak dikredit dobel; server yang menjaga."
                setTextColor(Color.parseColor("#FCD34D")); textSize = 11.5f
                setPaddingDp(0, 0, 0, 12)
            })
            retryInner.addView(Button(ctx).apply {
                text = "🔁 Coba lagi ($failedCount kiriman gagal)"
                setTextColor(Color.WHITE); textSize = 13f
                typeface = Typeface.DEFAULT_BOLD
                backgroundTintList = ColorStateList.valueOf(
                    Color.parseColor("#D97706"))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT)
                setOnClickListener {
                    val reset = try {
                        PaymentNotificationListenerService
                            .retryFailedManually(ctx)
                    } catch (_: Exception) { 0 }
                    Toast.makeText(ctx,
                        if (reset > 0)
                            "🔁 $reset kiriman gagal dicoba lagi sekarang."
                        else "Tidak ada kiriman gagal yang perlu dicoba lagi.",
                        Toast.LENGTH_LONG).show()
                    renderUI()
                }
            })
            retryCard.addView(retryInner)
            contentContainer.addView(retryCard)
        }

        // 2. PERMISSION STATUS CARD
        val permCard = CardView(ctx).apply {
            radius = dpPxF(20f); setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = dpPxF(3f)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 16) }
        }
        val permInner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(24, 20, 24, 20) }

        permInner.addView(TextView(ctx).apply {
            text = "🛡️ Status Izin Sistem Android"; setTextColor(Color.WHITE); textSize = 14f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 12)
        })

        // Notif Permission
        val notifGranted = isNotificationServiceEnabled()
        val notifRow = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPaddingDp(0, 0, 0, 8) }
        notifRow.addView(TextView(ctx).apply {
            text = if (notifGranted) "✅ Akses Notifikasi: DIIZINKAN" else "⚠️ Akses Notifikasi: BELUM AKTIF"
            setTextColor(if (notifGranted) Color.parseColor("#4ADE80") else Color.parseColor("#F87171"))
            textSize = 12f; typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        })
        val btnNotifPerm = Button(ctx).apply {
            text = if (notifGranted) "Pengaturan" else "Buka Izin"
            textSize = 11f; setTextColor(Color.WHITE)
            backgroundTintList = ColorStateList.valueOf(if (notifGranted) Color.parseColor("#334155") else Color.parseColor("#DC2626"))
            setOnClickListener {
                try {
                    val intent = Intent("android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS")
                    startActivity(intent)
                } catch (e: Exception) {
                    Toast.makeText(ctx, "Buka Pengaturan HP -> Privasi -> Akses Notifikasi", Toast.LENGTH_SHORT).show()
                }
            }
        }
        notifRow.addView(btnNotifPerm)
        permInner.addView(notifRow)

        // Battery Optimization
        val batteryOptimized = isBatteryOptimized()
        val batteryRow = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        batteryRow.addView(TextView(ctx).apply {
            text = if (!batteryOptimized) "✅ Hemat Baterai: BEBAS PEMBATASAN" else "🔋 Baterai: Masih Dibatasi Sistem"
            setTextColor(if (!batteryOptimized) Color.parseColor("#4ADE80") else Color.parseColor("#FBBF24"))
            textSize = 12f; typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        })
        val btnBattery = Button(ctx).apply {
            text = "Atur Baterai"
            textSize = 11f; setTextColor(Color.WHITE)
            backgroundTintList = ColorStateList.valueOf(Color.parseColor("#334155"))
            setOnClickListener {
                var opened = false
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    try {
                        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                            data = Uri.parse("package:${ctx.packageName}")
                        }
                        startActivity(intent)
                        opened = true
                    } catch (_: Exception) {}
                }
                if (!opened) {
                    try {
                        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                            data = Uri.parse("package:${ctx.packageName}")
                        }
                        startActivity(intent)
                        opened = true
                    } catch (_: Exception) {}
                }
                if (!opened) {
                    try {
                        val intent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                        startActivity(intent)
                    } catch (e: Exception) {
                        Toast.makeText(ctx, "Buka Pengaturan HP -> Aplikasi -> GobesNet -> Baterai -> Tidak Dibatasi", Toast.LENGTH_LONG).show()
                    }
                }
            }
        }
        batteryRow.addView(btnBattery)
        permInner.addView(batteryRow)

        permCard.addView(permInner)
        contentContainer.addView(permCard)

        // 3. WEBHOOK LINK & SECRET KEY SETTINGS CARD
        val cfgCard = CardView(ctx).apply {
            radius = dpPxF(20f); setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = dpPxF(3f)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 16) }
        }
        val cfgInner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(24, 20, 24, 20) }

        cfgInner.addView(TextView(ctx).apply {
            text = "🔗 Konfigurasi URL Webhook & Kunci Rahasia"; setTextColor(Color.WHITE); textSize = 14f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 10)
        })

        val defaultWebhookUrl = "${getBaseUrl()}/api/webhook/v1/payment-notif"
        val customUrl = session.getGatewayCustomUrl()
        val currentWebhookUrl = draftUrl ?: if (customUrl.isNotEmpty()) customUrl else defaultWebhookUrl

        cfgInner.addView(TextView(ctx).apply { text = "URL Webhook Server:"; setTextColor(Color.parseColor("#94A3B8")); textSize = 11.5f; setPaddingDp(0, 0, 0, 4) })
        val etWebhookUrl = EditText(ctx).apply {
            setText(currentWebhookUrl)
            setTextColor(Color.WHITE); textSize = 12f
            setBackgroundColor(Color.parseColor("#0F172A"))
            setPaddingDp(20, 16, 20, 16)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 10) }
        }
        cfgInner.addView(etWebhookUrl)

        val currentSecret = draftSecret ?: session.getGatewaySecret()

        cfgInner.addView(TextView(ctx).apply { text = "Kunci Rahasia Webhook (Token Keamanan):"; setTextColor(Color.parseColor("#94A3B8")); textSize = 11.5f; setPaddingDp(0, 0, 0, 4) })
        cfgInner.addView(TextView(ctx).apply {
            text = when (serverWebhookConfigured) {
                true -> "Kunci rahasia tersinkron dari server terkonfigurasi untuk Admin utama. Kolom di bawah tampil utuh khusus admin utama; ubah manual hanya bila memang perlu."
                false -> "⚠️ Server belum mengatur secret webhook. Atur dulu secret di server, lalu muat ulang agar tersinkron."
                null -> "Status secret server belum terbaca; secret lama tidak dinyatakan tersinkron."
            }
            setTextColor(Color.parseColor("#64748B")); textSize = 11f; setPaddingDp(0, 0, 0, 6)
        })
        val etSecretKey = EditText(ctx).apply {
            hint = "Kunci rahasia webhook (tampil utuh khusus admin utama)"
            setHintTextColor(Color.parseColor("#64748B"))
            setText(currentSecret)
            // Tampil utuh khusus admin utama; kasir tersamar.
            inputType = if (net.gobes.billing.util.RoleGuard.isAdmin())
                android.text.InputType.TYPE_CLASS_TEXT
            else android.text.InputType.TYPE_CLASS_TEXT or
                android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
            setTextColor(Color.WHITE); textSize = 12f
            setBackgroundColor(Color.parseColor("#0F172A"))
            setPaddingDp(20, 16, 20, 16)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 12) }
        }
        cfgInner.addView(etSecretKey)

        val btnSaveWebhook = Button(ctx).apply {
            text = "💾 Simpan Pengaturan Webhook"
            setTextColor(Color.WHITE); textSize = 12.5f; typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = ColorStateList.valueOf(Color.parseColor("#0284C7"))
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 8) }
            setOnClickListener {
                val newUrl = etWebhookUrl.text.toString().trim()
                val enteredSecret = etSecretKey.text.toString()
                draftUrl = newUrl; draftSecret = enteredSecret
                val isDefaultUrl = newUrl.isEmpty() || newUrl == defaultWebhookUrl
                if (enteredSecret.isEmpty() || enteredSecret != enteredSecret.trim()) {
                    Toast.makeText(ctx,
                        "Kunci rahasia belum terbaca/kosong atau ber-spasi tepi; muat ulang sinkron dari server.",
                        Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                if (!isDefaultUrl) {
                    // Secret + token login tidak pernah ke URL sembarang.
                    Toast.makeText(ctx,
                        "URL webhook hanya boleh endpoint server terkonfigurasi: $defaultWebhookUrl",
                        Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                session.setGatewayCustomUrl("")
                session.setGatewaySecret(enteredSecret)
                draftUrl = null; draftSecret = null
                // Secret baru terisi manual: antrean tertahan
                // secret kosong langsung dilanjutkan.
                if (net.gobes.billing.service.PaymentGatewayPolicy
                        .shouldWakeQueueAfterSecretSync(enteredSecret)) {
                    try {
                        PaymentNotificationListenerService.wakeQueue()
                    } catch (_: Exception) {}
                }
                Toast.makeText(ctx,
                    "✅ Pengaturan webhook tersimpan untuk server terkonfigurasi.",
                    Toast.LENGTH_LONG).show()
                renderUI()
            }
        }
        cfgInner.addView(btnSaveWebhook)

        // Test Simulation Button
        val btnTestWebhook = Button(ctx).apply {
            text = "🧪 Kirim Notifikasi Uji Coba (Simulasi Rp 10.000)"
            setTextColor(Color.WHITE); textSize = 12f; typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = ColorStateList.valueOf(Color.parseColor("#475569"))
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
            setOnClickListener {
                val testSecret = etSecretKey.text.toString()
                    .ifEmpty { session.getGatewaySecret() }
                val testUrl = etWebhookUrl.text.toString().trim()
                if (testSecret.isEmpty() || testSecret != testSecret.trim()) {
                    Toast.makeText(ctx, "Kunci rahasia belum terbaca; muat ulang sinkron dari server", Toast.LENGTH_LONG).show()
                } else if (testUrl.isNotEmpty() && testUrl != defaultWebhookUrl) {
                    Toast.makeText(ctx, "Uji hanya ke endpoint server terkonfigurasi", Toast.LENGTH_LONG).show()
                } else {
                    testWebhookSimulation(defaultWebhookUrl, testSecret)
                }
            }
        }
        cfgInner.addView(btnTestWebhook)

        cfgCard.addView(cfgInner)
        contentContainer.addView(cfgCard)

        // 4. EWALLET & BANK SELECTION CARD
        val ewalletCard = CardView(ctx).apply {
            radius = dpPxF(20f); setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = dpPxF(3f)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 16) }
        }
        val ewalletInner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(24, 20, 24, 20) }

        ewalletInner.addView(TextView(ctx).apply {
            text = "📱 Pilihan Aplikasi E-Wallet & Bank yang Dimonitor"; setTextColor(Color.WHITE); textSize = 14f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 4)
        })
        ewalletInner.addView(TextView(ctx).apply {
            text = "Centang aplikasi perbankan/e-wallet yang terpasang di HP ini untuk menangkap transfer uang masuk:"; setTextColor(Color.parseColor("#94A3B8")); textSize = 11.5f; setPaddingDp(0, 0, 0, 12)
        })

        val currentSelectedPackages = session.getGatewaySelectedPackages().toMutableSet()

        for (opt in ewalletList) {
            val isChecked = opt.packages.any { currentSelectedPackages.contains(it) }
            val cb = CheckBox(ctx).apply {
                text = "${opt.icon} ${opt.name}"
                setTextColor(Color.WHITE); textSize = 12.5f
                this.isChecked = isChecked
                buttonTintList = ColorStateList.valueOf(Color.parseColor(opt.colorHex))
                setOnCheckedChangeListener { _, checked ->
                    if (checked) {
                        currentSelectedPackages.addAll(opt.packages)
                    } else {
                        currentSelectedPackages.removeAll(opt.packages.toSet())
                    }
                    session.setGatewaySelectedPackages(currentSelectedPackages)
                }
            }
            ewalletInner.addView(cb)
        }

        // Monitor Semua: peringatan keras + konfirmasi SEBELUM aktif.
        val monitorAllChecked = session.isGatewayMonitorAll()
        val cbMonitorAll = CheckBox(ctx).apply {
            text = "🌐 Monitor Semua: Tangkap Semua Notifikasi Lainnya yang Berisi Kata 'Rp' / 'QRIS'"
            setTextColor(Color.parseColor("#38BDF8")); textSize = 12f; typeface = Typeface.DEFAULT_BOLD
            isChecked = monitorAllChecked
            buttonTintList = ColorStateList.valueOf(Color.parseColor("#38BDF8"))
            setPaddingDp(0, 8, 0, 0)
        }
        var monitorAllGuard = false
        cbMonitorAll.setOnCheckedChangeListener { _, checked ->
            if (monitorAllGuard) return@setOnCheckedChangeListener
            if (!checked) {
                session.setGatewayMonitorAll(false)
                renderUI()
                return@setOnCheckedChangeListener
            }
            // Belum disimpan: admin wajib membaca risiko dan
            // menekan tombol paham; batal = tetap mati.
            monitorAllGuard = true
            cbMonitorAll.isChecked = false
            monitorAllGuard = false
            AlertDialog.Builder(ctx)
                .setTitle("⚠️ PERINGATAN KERAS: Monitor Semua")
                .setMessage(
                    "Mode ini menangkap notifikasi dari APLIKASI APA PUN di HP ini " +
                    "(bukan hanya e-wallet/bank yang dicentang di atas) yang berisi " +
                    "kata 'Rp' atau 'QRIS', lalu mencoba mencocokkan nominalnya " +
                    "dengan tagihan pelanggan.\n\n" +
                    "Risikonya: notifikasi belanja pribadi, transfer keluarga, " +
                    "promo, atau aplikasi lain yang nominalnya kebetulan sama " +
                    "bisa ikut terkirim ke server dan mencoba cocok nominal — " +
                    "tagihan bisa teranggap lunas padahal uangnya bukan " +
                    "pembayaran pelanggan.\n\n" +
                    "Aktifkan HANYA bila HP ini khusus untuk menerima " +
                    "pembayaran GobesNet. Bila ragu, batalkan dan centang " +
                    "saja aplikasi e-wallet/bank penerima di atas.")
                .setNegativeButton("Batal, Tetap Mati") { dialog, _ -> dialog.dismiss() }
                .setPositiveButton("Saya Paham, Aktifkan") { _, _ ->
                    session.setGatewayMonitorAll(true)
                    renderUI()
                }
                .setOnCancelListener { /* tetap mati */ }
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        }
        ewalletInner.addView(cbMonitorAll)
        ewalletInner.addView(TextView(ctx).apply {
            text = if (monitorAllChecked)
                "⚠️ Monitor Semua SEDANG AKTIF: notifikasi aplikasi apa pun berisi 'Rp'/'QRIS' bisa mencoba cocok nominal tagihan, termasuk notifikasi pribadi yang nominalnya kebetulan sama. Matikan bila HP ini bukan khusus penerima pembayaran."
            else
                "⚠️ Hati-hati: Monitor Semua menangkap notifikasi aplikasi apa pun berisi 'Rp'/'QRIS' dan mencoba mencocokkan nominalnya ke tagihan. Notifikasi pribadi/promo yang nominalnya kebetulan sama bisa ikut mencoba cocok. Lebih aman centang hanya e-wallet/bank penerima di atas."
            setTextColor(Color.parseColor("#FCA5A5")); textSize = 11.5f
            typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 6, 0, 0)
        })

        ewalletCard.addView(ewalletInner)
        contentContainer.addView(ewalletCard)

        // 5. LIVE CAPTURED LOGS ON THIS DEVICE
        val liveEvents = PaymentNotificationListenerService.recentCapturedEvents.toList().reversed()
        if (liveEvents.isNotEmpty()) {
            contentContainer.addView(TextView(ctx).apply {
                text = "⚡ Terdeteksi di HP Ini (menampilkan ${minOf(5, liveEvents.size)} dari ${liveEvents.size} terakhir" +
                    if (liveEvents.size > 5) ", sebagian)" else ")"; setTextColor(Color.WHITE); textSize = 14f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(4, 8, 0, 8)
            })

            for (ev in liveEvents.take(5)) {
                val card = CardView(ctx).apply {
                    radius = dpPxF(16f); setCardBackgroundColor(Color.parseColor("#0F172A")); cardElevation = dpPxF(2f)
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 8) }
                }
                val inner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(18, 12, 18, 12) }
                inner.addView(TextView(ctx).apply {
                    text = "[${ev.time}] ${ev.service} • ${ev.status}"
                    setTextColor(if (ev.status.contains("Sukses")) Color.parseColor("#4ADE80") else Color.parseColor("#FBBF24"))
                    textSize = 11.5f; typeface = Typeface.DEFAULT_BOLD
                })
                inner.addView(TextView(ctx).apply {
                    text = ev.content
                    setTextColor(Color.parseColor("#CBD5E1")); textSize = 11f; setPaddingDp(0, 4, 0, 0)
                })
                card.addView(inner)
                contentContainer.addView(card)
            }
        }

        // 6. SERVER WEBHOOK LOGS: wadah khusus per render agar
        // jawaban fetch lama tidak menggandakan seksi riwayat.
        val logsBox = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL }
        logsContainer = logsBox
        contentContainer.addView(logsBox)
        fetchServerWebhookLogs(logsBox)
    }

    private fun testWebhookSimulation(endpoint: String, secret: String) {
        val ctx = context ?: return
        swipeRefresh.isRefreshing = true
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    val targetUrl = endpoint
                    val payload = JSONObject().apply {
                        put("service", "TEST_SIMULASI")
                        put("packageName", "net.gobes.billing.test")
                        put("secret_key", secret)
                        put("title", "Simulasi QRIS Masuk")
                        put("content", "Diterima pembayaran QRIS Rp 10.000 dari Pengujian HP Admin")
                        put("timestamp", System.currentTimeMillis())
                    }
                    val body = payload.toString().toRequestBody("application/json; charset=utf-8".toMediaType())
                    val req = Request.Builder().url(targetUrl)
                        .addHeader("Content-Type", "application/json")
                        .addHeader("x-webhook-token", secret)
                        .addHeader("x-webhook-secret", secret)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(body).build()
                    val resp = httpClient().newCall(req).execute()
                    val code = resp.code
                    val b = resp.body?.string() ?: ""
                    Pair(code, b)
                } catch (_: Exception) {
                    Pair(0, "")
                }
            }
            swipeRefresh.isRefreshing = false
            val bodyOk = try {
                val o = JSONObject(result.second)
                net.gobes.billing.util.JsonRows.httpSuccess(result.first, o) ||
                    (result.first in 200..299 &&
                        net.gobes.billing.util.JsonRows.okTrue(o))
            } catch (_: Exception) { false }
            if (bodyOk) {
                Toast.makeText(ctx, "✅ Webhook uji diterima server terkonfigurasi.", Toast.LENGTH_LONG).show()
            } else {
                Toast.makeText(ctx, "❌ Webhook uji belum diterima (HTTP ${result.first}).", Toast.LENGTH_LONG).show()
            }
            renderUI()
        }
    }

    private fun fetchServerWebhookLogs(target: LinearLayout) {
        if (view == null) return
        val seq = ++logsSeq
        val ctx = context ?: return
        viewLifecycleOwner.lifecycleScope.launch {
            val json = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url("${getBaseUrl()}/api/customer/app/admin/webhook/logs")
                        .addHeader("Authorization", "Bearer ${getToken()}").build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string()?.let { JSONObject(it) } else null
                } catch (_: Exception) { null }
            }

            if (seq != logsSeq || view == null ||
                logsContainer !== target || target.parent == null)
                return@launch
            val data = if (net.gobes.billing.util.JsonRows.successTrue(json))
                json?.optJSONArray("data") else null
            if (data == null) {
                target.addView(TextView(ctx).apply {
                    text = "⚠️ Riwayat webhook belum terbaca dari server. Ini bukan berarti riwayat kosong."
                    setTextColor(Color.parseColor("#FCA5A5")); textSize = 13f
                    setPaddingDp(4, 16, 4, 8)
                })
                return@launch
            }
            val (logRows, logSkipped) = AdminCrud.objects(data)
            val logNote = net.gobes.billing.util.JsonRows.pageLabel(
                logRows.size,
                net.gobes.billing.util.JsonRows.pageMeta(json))
            if (logSkipped > 0 || logNote != null)
                target.addView(TextView(ctx).apply {
                    text = listOfNotNull(
                        if (logSkipped > 0)
                            "⚠️ $logSkipped baris riwayat webhook belum terbaca dan tidak ditampilkan." else null,
                        logNote).joinToString("\n")
                    setTextColor(Color.parseColor("#FBBF24")); textSize = 12f
                    typeface = Typeface.DEFAULT_BOLD; setPaddingDp(4, 16, 4, 8) })
            if (logRows.isEmpty() && logSkipped == 0) {
                target.addView(TextView(ctx).apply {
                    text = "Belum ada riwayat webhook di server."
                    setTextColor(Color.parseColor("#94A3B8")); textSize = 13f
                    setPaddingDp(4, 16, 4, 8)
                })
            }
            if (logRows.isNotEmpty()) {
                target.addView(TextView(ctx).apply {
                    text = "📋 Riwayat Webhook di Server (menampilkan ${minOf(10, logRows.size)} dari ${logRows.size} yang dimuat)"
                    setTextColor(Color.WHITE); textSize = 14f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(4, 16, 0, 8)
                })

                for (item in logRows.take(10)) {
                    val service = net.gobes.billing.util.JsonRows.clean(item, "service")
                        .ifBlank { "layanan belum terbaca" }
                    val content = net.gobes.billing.util.JsonRows.clean(item, "content")
                        .ifBlank { "isi notifikasi belum terbaca" }
                    val amount = AdminCrud.moneyOrNull(item, "parsed_amount")
                    // matched_invoice_id ketat: pecahan/teks/negatif
                    // = kecocokan belum terbaca, bukan "Belum Cocok".
                    val matchedInv = net.gobes.billing.util.JsonRows
                        .strictId(item, "matched_invoice_id")
                    val matchedKnownNone = item.has("matched_invoice_id") &&
                        (item.isNull("matched_invoice_id") ||
                            net.gobes.billing.util.JsonRows
                                .strictLong(item, "matched_invoice_id") == 0L)
                    val createdAt = net.gobes.billing.util.JsonRows.clean(item, "created_at")

                    val card = CardView(ctx).apply {
                        radius = dpPxF(16f); setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = dpPxF(2f)
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 8) }
                    }
                    val inner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(18, 12, 18, 12) }

                    val headerRow = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
                    headerRow.addView(TextView(ctx).apply {
                        text = if (amount != null) "[$service] Rp ${String.format("%,d", amount.toLong()).replace(',', '.')}" else "[$service] nominal belum terbaca"
                        setTextColor(Color.parseColor("#38BDF8")); textSize = 12f; typeface = Typeface.DEFAULT_BOLD
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    })
                    headerRow.addView(TextView(ctx).apply {
                        text = when {
                            matchedInv != null -> "✅ Cocok #$matchedInv"
                            matchedKnownNone -> "⚪ Belum Cocok"
                            else -> "❔ Kecocokan belum terbaca" }
                        setTextColor(Color.parseColor(
                            if (matchedInv != null) "#4ADE80" else "#94A3B8"))
                        textSize = 11f; typeface = Typeface.DEFAULT_BOLD
                    })
                    inner.addView(headerRow)

                    inner.addView(TextView(ctx).apply {
                        text = content; setTextColor(Color.parseColor("#CBD5E1")); textSize = 11f; setPaddingDp(0, 4, 0, 2)
                    })
                    inner.addView(TextView(ctx).apply {
                        text = "Waktu: " + net.gobes.billing.util.formatTanggalId(createdAt); setTextColor(Color.parseColor("#64748B")); textSize = 11f
                    })

                    card.addView(inner)
                    target.addView(card)
                }
            }
        }
    }
}

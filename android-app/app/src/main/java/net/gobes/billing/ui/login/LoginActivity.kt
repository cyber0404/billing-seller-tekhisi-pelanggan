package net.gobes.billing.ui.login

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.data.api.ApiClient
import net.gobes.billing.data.pref.SessionManager
import net.gobes.billing.databinding.ActivityLoginBinding
import net.gobes.billing.ui.main.MainActivity
import net.gobes.billing.ui.server.ServerConfigActivity
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanIntentResult
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.setPaddingDp

class LoginActivity : AppCompatActivity() {
    override fun attachBaseContext(newBase: android.content.Context) {
        super.attachBaseContext(net.gobes.billing.util.ThemeManager.wrapFontScale(newBase))
    }

    private lateinit var binding: ActivityLoginBinding

    private val qrScanLauncher = registerForActivityResult(ScanContract()) { result: ScanIntentResult ->
        if (result.contents != null) {
            handleQrCodeResult(result.contents)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // Audit45 integrasi kilatan: latar tema sebelum frame pertama
        setTheme(net.gobes.billing.util.ThemeManager.windowStyleRes(this))
        super.onCreate(savedInstanceState)
        binding = ActivityLoginBinding.inflate(layoutInflater)
        setContentView(binding.root)
        net.gobes.billing.util.ThemeManager.install(this)

        binding.tvServerUrl.text = "Server: " + CustomerApplication.sessionManager.getServerBaseUrl()
        binding.tvFooterVersion.text = "GobesNet Billing v" +
            net.gobes.billing.BuildConfig.VERSION_NAME + " (" +
            net.gobes.billing.BuildConfig.VERSION_CODE + ") • Created by Cyber 004"
        // URL server / Scan QR / Ganti Server tersembunyi dari pelanggan:
        // hanya muncul sesudah tekan lama logo (untuk admin/teknisi).
        binding.ivLogo.setOnLongClickListener {
            val show = binding.layoutServerTools.visibility != View.VISIBLE
            binding.layoutServerTools.visibility = if (show) View.VISIBLE else View.GONE
            binding.tvServerUrl.visibility = if (show) View.VISIBLE else View.GONE
            if (show) Toast.makeText(this, "Pengaturan server ditampilkan.", Toast.LENGTH_SHORT).show()
            true
        }
        // Tampilkan/sembunyikan password.
        var passwordVisible = false
        binding.btnTogglePassword.setOnClickListener {
            passwordVisible = !passwordVisible
            val sel = binding.etPassword.selectionEnd
            binding.etPassword.inputType = if (passwordVisible)
                android.text.InputType.TYPE_CLASS_TEXT or
                    android.text.InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
            else
                android.text.InputType.TYPE_CLASS_TEXT or
                    android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
            binding.etPassword.setSelection(sel.coerceIn(0, binding.etPassword.text.length))
            binding.btnTogglePassword.text =
                if (passwordVisible) "🙈 Sembunyikan Kata sandi" else "👁️ Tampilkan Kata sandi"
        }

        val prefillId = intent.getStringExtra("PREFILL_ID")
        if (!prefillId.isNullOrBlank()) {
            binding.etLoginId.setText(prefillId)
            binding.etPassword.requestFocus()
        }

        binding.btnScanQrLogin.setOnClickListener {
            val options = ScanOptions().apply {
                setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                setPrompt("Arahkan kamera ke QR Code pada stiker modem ONU")
                setCameraId(0)
                setBeepEnabled(true)
                setBarcodeImageEnabled(false)
                setOrientationLocked(false)
            }
            qrScanLauncher.launch(options)
        }

        binding.btnServerSetting.setOnClickListener {
            startActivity(Intent(this, ServerConfigActivity::class.java))
        }

        binding.btnQuickCheckBill.setOnClickListener {
            showQuickCheckBillDialog()
        }

        binding.btnLogin.setOnClickListener {
            val loginId = binding.etLoginId.text.toString().trim()
            val password = binding.etPassword.text.toString() // password tidak di-trim

            if (loginId.isEmpty()) {
                Toast.makeText(this, "Nama pengguna / No. WA / ID harus diisi", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            if (password.isEmpty()) {
                Toast.makeText(this, "Kata sandi / PIN harus diisi", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            doLogin(loginId, password)
        }
    }

    override fun onResume() {
        super.onResume()
        binding.tvServerUrl.text = "Server: " + CustomerApplication.sessionManager.getServerBaseUrl()
    }

    private fun doLogin(loginId: String, pass: String) {
        binding.progressBar.visibility = View.VISIBLE
        binding.btnLogin.isEnabled = false

        lifecycleScope.launch {
            try {
                val body = mapOf(
                    "loginId" to loginId,
                    "password" to pass
                )

                val res = ApiClient.getService().login(body)
                val token = res.body()?.token.orEmpty()
                val role = res.body()?.role.orEmpty()
                val knownRoles = setOf(
                    SessionManager.PORTAL_CUSTOMER, SessionManager.PORTAL_AGENT,
                    SessionManager.PORTAL_TECH, SessionManager.PORTAL_ADMIN,
                    SessionManager.PORTAL_CASHIER, SessionManager.PORTAL_COLLECTOR
                )
                val cust0 = res.body()?.customer
                val user0 = res.body()?.user
                val identityOk = if (role == SessionManager.PORTAL_CUSTOMER) {
                    cust0 != null && user0 == null && cust0.id > 0 &&
                        !cust0.name.isNullOrBlank()
                } else {
                    user0 != null && cust0 == null && user0.id > 0 &&
                        user0.name.isNotBlank() &&
                        (user0.role == null || user0.role == role)
                }
                if (res.isSuccessful && res.body()?.success == true &&
                    token.isNotBlank() && token == token.trim() &&
                    role in knownRoles && identityOk) {
                    val cust = cust0
                    val user = user0

                    val session = CustomerApplication.sessionManager
                    // Akun lama dibersihkan dulu (token, last-id,
                    // draft) agar tidak bocor ke akun baru. Gateway
                    // pembayaran + printer perangkat TIDAK disentuh:
                    // login sukses tidak boleh mematikan gateway.
                    session.clearPreviousAccount()
                    try {
                        android.webkit.CookieManager.getInstance().removeAllCookies(null)
                        android.webkit.CookieManager.getInstance().flush()
                    } catch (_: Exception) {}
                    session.saveConfig(session.getServerBaseUrl(), role)
                    session.saveAuthToken(token)
                    // Sesi web admin untuk polling Soundbox Kasir (suara pembayaran/error/brute force)
                    if (role == SessionManager.PORTAL_ADMIN) {
                        val cookie = net.gobes.billing.service.SoundboxPoller.fetchWebSessionCookie(
                            session.getServerBaseUrl(), loginId, pass
                        )
                        if (cookie.isNotBlank()) session.saveWebSessionCookie(cookie)
                    } else {
                        // Kasir/role lain tidak menyimpan sesi web admin.
                        session.saveWebSessionCookie("")
                    }

                    if (cust != null) {
                        session.saveCustomerInfo(cust.id, cust.name ?: "", cust.phone ?: "")
                    } else if (user != null) {
                        session.saveCustomerInfo(user.id, user.name, user.phone ?: "")
                    }
                    // Antrean gateway yang tertahan saat logout
                    // dilanjutkan sekarang (gerbang listener tetap
                    // memeriksa gateway hidup + peran admin).
                    try {
                        net.gobes.billing.service.PaymentNotificationListenerService.wakeQueue()
                    } catch (_: Exception) {}

                    Toast.makeText(this@LoginActivity, "Masuk berhasil sebagai " + session.getPortalDisplayName() + "!", Toast.LENGTH_SHORT).show()
                    val intent = Intent(this@LoginActivity, MainActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                    }
                    startActivity(intent)
                    finish()
                } else {
                    val err = res.body()?.message?.takeIf { it.isNotBlank() }
                        ?: if (res.isSuccessful && res.body()?.success == true)
                            "Masuk ditolak: server tidak memberi token/peran yang valid."
                        else "Masuk gagal. Nama pengguna atau kata sandi salah."
                    Toast.makeText(this@LoginActivity, err, Toast.LENGTH_LONG).show()
                }
            } catch (_: Exception) {
                Toast.makeText(this@LoginActivity, "Gagal terhubung ke server. Periksa koneksi internet lalu coba lagi.", Toast.LENGTH_LONG).show()
            } finally {
                binding.progressBar.visibility = View.GONE
                binding.btnLogin.isEnabled = true
            }
        }
    }

    private fun handleQrCodeResult(raw: String) {
        val str = raw.trim()
        if (str.isEmpty()) return
        var targetUrl = ""
        var customerId: String? = null
        try {
            if (str.startsWith("{") && str.endsWith("}")) {
                val json = JSONObject(str)
                targetUrl = listOf("url", "server")
                    .firstNotNullOfOrNull { k -> json.opt(k) as? String } ?: ""
                val rawCid = json.opt("cid") ?: json.opt("customerId")
                customerId = when (rawCid) {
                    is String -> rawCid.takeIf { it.matches(Regex("^[A-Za-z0-9._-]{1,64}$")) }
                    is Number -> rawCid.toString().takeIf { it.matches(Regex("^\\d{1,12}$")) }
                    else -> null
                }
            } else if (str.startsWith("http://", true) || str.startsWith("https://", true)) {
                val uri = Uri.parse(str)
                val host = uri.host ?: ""
                if (host.isBlank() || uri.userInfo != null) {
                    Toast.makeText(this, "QR Code bukan alamat server billing yang sah.", Toast.LENGTH_LONG).show()
                    return
                }
                targetUrl = str
                customerId = uri.getQueryParameter("cid")?.takeIf { it.matches(Regex("^[A-Za-z0-9._-]{1,64}$")) }
            } else {
                // Teks/WiFi/voucher sembarang bukan server: tolak,
                // jangan jadikan alamat login.
                Toast.makeText(this, "QR Code bukan alamat server billing. Pindai QR server dari admin.", Toast.LENGTH_LONG).show()
                return
            }
        } catch (_: Exception) {
            Toast.makeText(this, "QR Code tidak terbaca sebagai alamat server.", Toast.LENGTH_LONG).show()
            return
        }
        val cleanUrl = SessionManager.normalizeServerUrl(targetUrl)
        if (cleanUrl.isBlank()) {
            Toast.makeText(this, "Alamat server pada QR tidak sah.", Toast.LENGTH_LONG).show()
            return
        }
        val current = CustomerApplication.sessionManager.getServerBaseUrl()
        fun proceed() = verifyAndSaveQrServer(cleanUrl, customerId)
        if (current.isNotBlank() && current != cleanUrl) {
            androidx.appcompat.app.AlertDialog.Builder(this)
                .setTitle("Ganti Server Masuk?")
                .setMessage("QR menunjuk server:\n$cleanUrl\n\nServer sekarang:\n$current\n\nUsername/kata sandi yang Anda ketik akan dikirim ke server QR tersebut. Lanjutkan hanya bila QR berasal dari admin Anda.")
                .setPositiveButton("Ya, Pakai Server QR") { _, _ -> proceed() }
                .setNegativeButton("Batal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        } else proceed()
    }

    private fun verifyAndSaveQrServer(cleanUrl: String, customerId: String?) {
        Toast.makeText(this, "Menguji server dari QR...", Toast.LENGTH_SHORT).show()
        lifecycleScope.launch {
            var verified: String? = null
            var ispName = ""
            var phone = ""
            withContext(Dispatchers.IO) {
                for (candidate in SessionManager.candidateServerUrls(cleanUrl)) {
                    try {
                        val client = OkHttpClient.Builder().connectTimeout(4, TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false).build()
                        val req = Request.Builder().url("$candidate/api/customer/ping").build()
                        client.newCall(req).execute().use { resp ->
                            val body = resp.body?.string()
                            if (resp.isSuccessful && !body.isNullOrBlank()) {
                                val json = JSONObject(body)
                                if (net.gobes.billing.util.JsonRows.successTrue(json)) {
                                    verified = candidate
                                    // Hanya teks asli; "null"/angka/objek
                                    // tidak disimpan sebagai nama/telepon.
                                    ispName = net.gobes.billing.util.JsonRows
                                        .clean(json, "companyHeader")
                                        .ifBlank { net.gobes.billing.util.JsonRows
                                            .clean(json, "ispName") }
                                    phone = net.gobes.billing.util.JsonRows
                                        .clean(json, "companyPhone")
                                        .ifBlank { net.gobes.billing.util.JsonRows
                                            .clean(json, "adminPhone") }
                                }
                            }
                        }
                    } catch (_: Exception) {}
                    if (verified != null) break
                }
            }
            val okUrl = verified
            if (okUrl == null) {
                // Server lama tidak ditimpa QR yang belum terbukti.
                Toast.makeText(this@LoginActivity,
                    "Server QR tidak menjawab sebagai server billing; server lama tetap dipakai.",
                    Toast.LENGTH_LONG).show()
                return@launch
            }
            CustomerApplication.sessionManager.saveServerBaseUrl(okUrl)
            if (ispName.isNotBlank()) CustomerApplication.sessionManager.saveIspName(ispName)
            if (phone.isNotBlank()) CustomerApplication.sessionManager.saveAdminPhone(phone)
            binding.tvServerUrl.text = "Server: $okUrl"
            if (!customerId.isNullOrBlank()) {
                binding.etLoginId.setText(customerId)
                binding.etPassword.requestFocus()
            }
            Toast.makeText(this@LoginActivity,
                "Terhubung ke ${ispName.ifBlank { "server billing" }}!", Toast.LENGTH_LONG).show()
        }
    }

    private fun showQuickCheckBillDialog() {
        val input = android.widget.EditText(this).apply {
            hint = "Nomor WhatsApp / ID Pelanggan"
            inputType = android.text.InputType.TYPE_CLASS_PHONE
            setTextColor(androidx.core.content.ContextCompat.getColor(this@LoginActivity, net.gobes.billing.R.color.text_white))
            setHintTextColor(androidx.core.content.ContextCompat.getColor(this@LoginActivity, net.gobes.billing.R.color.text_muted))
            setBackgroundColor(androidx.core.content.ContextCompat.getColor(this@LoginActivity, net.gobes.billing.R.color.card_dark))
            setPaddingDp(24, 30, 24, 30)
            textSize = 15f
        }

        val container = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            setPaddingDp(24, 20, 24, 20)
            addView(input)
        }

        val checkDialog = androidx.appcompat.app.AlertDialog.Builder(this)
            .setTitle("🔍 Cek Tagihan & Bayar Cepat")
            .setMessage("Masukkan Nomor WhatsApp atau ID Pelanggan Anda untuk melihat tagihan dan membayar langsung via QRIS tanpa masuk:")
            .setView(container)
            .setPositiveButton("Cari Tagihan") { _, _ ->
                val query = input.text.toString().trim()
                if (query.length < 3) {
                    Toast.makeText(this, "Masukkan nomor HP atau ID yang valid", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                doPublicCheckBill(query)
            }
            .setNegativeButton("Batal", null)
            .create()
        checkDialog.setOnShowListener {
            net.gobes.billing.util.ThemeManager.styleDialog(checkDialog)
        }
        checkDialog.show()
    }

    private fun doPublicCheckBill(query: String) {
        binding.progressBar.visibility = View.VISIBLE
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        val url = base.trimEnd('/') + "/api/customer/public-check-bill"

        lifecycleScope.launch {
            val res = withContext(Dispatchers.IO) {
                try {
                    val client = OkHttpClient.Builder()
                        .connectTimeout(15, TimeUnit.SECONDS)
                        .readTimeout(15, TimeUnit.SECONDS)
                        .followRedirects(false).followSslRedirects(false)
                        // Cek tagihan publik (tanpa token, baca saja):
                        // preset LAN gagal jaringan -> www.
                        .addInterceptor(
                            net.gobes.billing.data.pref.WwwFallback
                                .interceptor {
                                    it.url.encodedPath.endsWith(
                                        "/public-check-bill")
                                })
                        .build()
                    // Query di body POST, bukan URL (tidak masuk log).
                    val payload = JSONObject().put("q", query).toString()
                    val req = Request.Builder().url(url)
                        .post(payload.toRequestBody("application/json".toMediaType()))
                        .build()
                    client.newCall(req).execute().use { resp ->
                        resp.code to resp.body?.string()
                    }
                } catch (_: Exception) { null }
            }
            binding.progressBar.visibility = View.GONE

            if (res?.second != null) {
                try {
                    val json = JSONObject(res.second!!)
                    if (net.gobes.billing.util.JsonRows.httpSuccess(res.first, json)) {
                        val data = json.optJSONObject("data")
                        val cust = data?.optJSONObject("customer")
                        val custName = net.gobes.billing.util.JsonRows.clean(cust, "name")
                            .ifBlank { "Nama belum terbaca" }
                        val custStatus = net.gobes.billing.util.JsonRows.clean(cust, "status").lowercase()
                        val unpaidCount = net.gobes.billing.util.JsonRows.strictCount(data, "unpaidCount")
                        val invoicesArr = data?.optJSONArray("invoices")
                        val (invoiceRows, invoiceSkipped) =
                            net.gobes.billing.util.JsonRows.objects(invoicesArr)
                        // Tertua dulu: periode sah paling awal, lalu ID.
                        val oldestInv = invoiceRows.minWithOrNull(compareBy(
                            { val pm = net.gobes.billing.util.JsonRows.strictLong(it, "periodMonth")
                              val py = net.gobes.billing.util.JsonRows.strictLong(it, "periodYear")
                              if (pm != null && py != null && pm in 1..12 && py in 2000..2100) 0 else 1 },
                            { net.gobes.billing.util.JsonRows.strictLong(it, "periodYear") ?: Long.MAX_VALUE },
                            { net.gobes.billing.util.JsonRows.strictLong(it, "periodMonth") ?: Long.MAX_VALUE },
                            { net.gobes.billing.util.JsonRows.strictId(it, "id") ?: Int.MAX_VALUE }))
                        val invId = oldestInv?.let {
                            net.gobes.billing.util.JsonRows.strictId(it, "id") } ?: 0
                        val totalAmt = oldestInv?.let {
                            net.gobes.billing.util.JsonRows.strictMoney(it, "totalAmount") }
                        val pubToken = oldestInv?.let {
                            net.gobes.billing.util.JsonRows.clean(it, "publicToken") } ?: ""
                        val invStatus = oldestInv?.let {
                            net.gobes.billing.util.JsonRows.invoiceStatus(it) } ?: "unknown"
                        val dataHonest = data != null && cust != null &&
                            unpaidCount != null && invoicesArr != null &&
                            invoiceSkipped == 0 &&
                            unpaidCount == invoiceRows.size.toLong()
                        if (!dataHonest) {
                            // Jumlah/rincian hilang atau tidak cocok:
                            // JANGAN nyatakan aktif/lunas.
                            androidx.appcompat.app.AlertDialog.Builder(this@LoginActivity)
                                .setTitle("📋 Tagihan Belum Terbaca")
                                .setMessage("Rincian tagihan belum terbaca utuh dari server. Layanan tidak dinyatakan aktif/lunas; coba lagi nanti atau hubungi admin.")
                                .setPositiveButton("Mengerti", null)
                                .show()
                                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                        } else if (unpaidCount!! > 0) {
                            if (oldestInv == null || invId <= 0 || pubToken.isBlank() ||
                                invStatus != "unpaid") {
                                androidx.appcompat.app.AlertDialog.Builder(this@LoginActivity)
                                    .setTitle("📋 Tagihan Belum Terbaca")
                                    .setMessage("Ada $unpaidCount tagihan belum lunas, tetapi tagihan tertuanya belum terbaca utuh. Hubungi admin; jangan bayar nominal tebakan.")
                                    .setPositiveButton("Mengerti", null)
                                    .show()
                                    .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                            } else {
                                val fmt = java.text.NumberFormat.getCurrencyInstance(java.util.Locale("id", "ID")).apply { maximumFractionDigits = 0 }
                                val statusNote = when (custStatus) {
                                    "active", "aktif" -> ""
                                    "suspended", "isolated", "terisolir" -> "\n\n⚠️ Status Layanan: TERISOLIR"
                                    "ditangguhkan", "deferred" -> "\n\n⚠️ Status Layanan: DITANGGUHKAN"
                                    else -> "\n\n⚠️ Status layanan belum terbaca"
                                }
                                val countNote = if (unpaidCount > 1)
                                    "\nTagihan tertua dari $unpaidCount tunggakan; QRIS-nya mencakup semua tunggakan." else ""
                                androidx.appcompat.app.AlertDialog.Builder(this@LoginActivity)
                                    .setTitle("📋 Tagihan Ditemukan")
                                    .setMessage("Pelanggan: $custName\nTotal Tagihan: ${totalAmt?.let { fmt.format(it) } ?: "nominal belum terbaca"}$countNote$statusNote\n\nIngin langsung membuka halaman pembayaran QRIS?")
                                    .setPositiveButton("⚡ Bayar Cepat via QRIS") { _, _ ->
                                        val intent = Intent(this@LoginActivity, net.gobes.billing.ui.invoices.PaymentActivity::class.java).apply {
                                            putExtra("invoice_id", invId)
                                            putExtra("public_token", pubToken)
                                        }
                                        startActivity(intent)
                                    }
                                    .setNegativeButton("Tutup", null)
                                    .show()
                                    .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                            }
                        } else {
                            androidx.appcompat.app.AlertDialog.Builder(this@LoginActivity)
                                .setTitle("✅ Tidak Ada Tunggakan Terbaca")
                                .setMessage("Pelanggan: $custName\nTidak ada tagihan tertunggak yang terbaca dari server.")
                                .setPositiveButton("OK", null)
                                .show()
                                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                        }
                    } else {
                        val msg = net.gobes.billing.util.JsonRows.clean(json, "message")
                            .ifBlank { "Data pelanggan tidak ditemukan." }
                        Toast.makeText(this@LoginActivity, msg, Toast.LENGTH_LONG).show()
                    }
                } catch (_: Exception) {
                    Toast.makeText(this@LoginActivity, "Data tagihan belum terbaca dari server. Coba lagi atau hubungi admin.", Toast.LENGTH_SHORT).show()
                }
            } else {
                Toast.makeText(this@LoginActivity, "Gagal menghubungi server billing. Periksa koneksi internet Anda.", Toast.LENGTH_LONG).show()
            }
        }
    }
}

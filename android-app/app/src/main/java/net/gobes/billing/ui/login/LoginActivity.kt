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
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class LoginActivity : AppCompatActivity() {
    private lateinit var binding: ActivityLoginBinding

    private val qrScanLauncher = registerForActivityResult(ScanContract()) { result: ScanIntentResult ->
        if (result.contents != null) {
            handleQrCodeResult(result.contents)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityLoginBinding.inflate(layoutInflater)
        setContentView(binding.root)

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
                if (passwordVisible) "🙈 Sembunyikan Password" else "👁️ Tampilkan Password"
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
            val password = binding.etPassword.text.toString().trim()

            if (loginId.isEmpty()) {
                Toast.makeText(this, "Username / No. WA / ID harus diisi", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            if (password.isEmpty()) {
                Toast.makeText(this, "Password / PIN harus diisi", Toast.LENGTH_SHORT).show()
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
                val token = res.body()?.token?.trim().orEmpty()
                val role = res.body()?.role?.trim().orEmpty()
                val knownRoles = setOf(
                    SessionManager.PORTAL_CUSTOMER, SessionManager.PORTAL_AGENT,
                    SessionManager.PORTAL_TECH, SessionManager.PORTAL_ADMIN,
                    SessionManager.PORTAL_CASHIER, SessionManager.PORTAL_COLLECTOR
                )
                if (res.isSuccessful && res.body()?.success == true && token.isNotBlank() && role in knownRoles) {
                    val cust = res.body()?.customer
                    val user = res.body()?.user

                    val session = CustomerApplication.sessionManager
                    // Akun lama dibersihkan total dulu (token, secret, printer,
                    // last-id, draft) agar tidak bocor ke akun baru.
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
                        session.saveCustomerInfo(cust.id, cust.name, cust.phone)
                    } else if (user != null) {
                        session.saveCustomerInfo(user.id, user.name, user.phone ?: "")
                    }
                    // cust/user kosong: identitas lama sudah dibersihkan,
                    // tidak ada nama/id akun sebelumnya yang tertinggal.

                    Toast.makeText(this@LoginActivity, "Login berhasil sebagai " + session.getPortalDisplayName() + "!", Toast.LENGTH_SHORT).show()
                    val intent = Intent(this@LoginActivity, MainActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                    }
                    startActivity(intent)
                    finish()
                } else {
                    val err = res.body()?.message?.takeIf { it.isNotBlank() }
                        ?: if (res.isSuccessful && res.body()?.success == true)
                            "Login ditolak: server tidak memberi token/peran yang valid."
                        else "Login gagal. Username atau password salah."
                    Toast.makeText(this@LoginActivity, err, Toast.LENGTH_LONG).show()
                }
            } catch (e: Exception) {
                val errMsg = e.message ?: "Koneksi ke server gagal"
                Toast.makeText(this@LoginActivity, "Gagal terhubung: " + errMsg, Toast.LENGTH_LONG).show()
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
                targetUrl = json.optString("url", json.optString("server", ""))
                customerId = if (json.has("cid")) json.optString("cid")
                    else if (json.has("customerId")) json.optString("customerId") else null
            } else if (str.startsWith("http://", true) || str.startsWith("https://", true)) {
                val uri = Uri.parse(str)
                val host = uri.host ?: ""
                if (host.isBlank() || uri.userInfo != null) {
                    Toast.makeText(this, "QR Code bukan alamat server billing yang sah.", Toast.LENGTH_LONG).show()
                    return
                }
                targetUrl = str
                customerId = uri.getQueryParameter("cid")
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
                .setTitle("Ganti Server Login?")
                .setMessage("QR menunjuk server:\n$cleanUrl\n\nServer sekarang:\n$current\n\nUsername/password yang Anda ketik akan dikirim ke server QR tersebut. Lanjutkan hanya bila QR berasal dari admin Anda.")
                .setPositiveButton("Ya, Pakai Server QR") { _, _ -> proceed() }
                .setNegativeButton("Batal", null)
                .show()
        } else proceed()
    }

    private fun verifyAndSaveQrServer(cleanUrl: String, customerId: String?) {
        Toast.makeText(this, "Menguji server $cleanUrl...", Toast.LENGTH_SHORT).show()
        lifecycleScope.launch {
            var verified: String? = null
            var ispName = ""
            var phone = ""
            withContext(Dispatchers.IO) {
                for (candidate in SessionManager.candidateServerUrls(cleanUrl)) {
                    try {
                        val client = OkHttpClient.Builder().connectTimeout(4, TimeUnit.SECONDS).build()
                        val req = Request.Builder().url("$candidate/api/customer/ping").build()
                        client.newCall(req).execute().use { resp ->
                            val body = resp.body?.string()
                            if (resp.isSuccessful && !body.isNullOrBlank()) {
                                val json = JSONObject(body)
                                if (json.optBoolean("success", false)) {
                                    verified = candidate
                                    ispName = json.optString("companyHeader",
                                        json.optString("ispName", ""))
                                    phone = json.optString("companyPhone",
                                        json.optString("adminPhone", ""))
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
                "Terhubung ke ${ispName.ifBlank { okUrl }}!", Toast.LENGTH_LONG).show()
        }
    }

    private fun showQuickCheckBillDialog() {
        val input = android.widget.EditText(this).apply {
            hint = "Nomor WhatsApp / ID Pelanggan"
            inputType = android.text.InputType.TYPE_CLASS_PHONE
            setTextColor(androidx.core.content.ContextCompat.getColor(this@LoginActivity, net.gobes.billing.R.color.text_white))
            setHintTextColor(androidx.core.content.ContextCompat.getColor(this@LoginActivity, net.gobes.billing.R.color.text_muted))
            setBackgroundColor(androidx.core.content.ContextCompat.getColor(this@LoginActivity, net.gobes.billing.R.color.card_dark))
            setPadding(40, 30, 40, 30)
            textSize = 15f
        }

        val container = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            setPadding(50, 20, 50, 20)
            addView(input)
        }

        androidx.appcompat.app.AlertDialog.Builder(this)
            .setTitle("🔍 Cek Tagihan & Bayar Cepat")
            .setMessage("Masukkan Nomor WhatsApp atau ID Pelanggan Anda untuk melihat tagihan dan membayar langsung via QRIS tanpa login:")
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
            .show()
    }

    private fun doPublicCheckBill(query: String) {
        binding.progressBar.visibility = View.VISIBLE
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        val url = if (base.endsWith("/")) base + "api/customer/public-check-bill?q=" + Uri.encode(query)
                  else base + "/api/customer/public-check-bill?q=" + Uri.encode(query)

        lifecycleScope.launch {
            val res = withContext(Dispatchers.IO) {
                try {
                    val client = OkHttpClient.Builder()
                        .connectTimeout(15, TimeUnit.SECONDS)
                        .readTimeout(15, TimeUnit.SECONDS)
                        .build()
                    val req = Request.Builder().url(url).build()
                    val resp = client.newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }
            binding.progressBar.visibility = View.GONE

            if (res != null) {
                try {
                    val json = JSONObject(res)
                    if (json.optBoolean("success")) {
                        val data = json.optJSONObject("data")
                        val cust = data?.optJSONObject("customer")
                        val custName = cust?.optString("name", "Pelanggan") ?: "Pelanggan"
                        val custStatus = cust?.optString("status", "active") ?: "active"
                        val unpaidCount = data?.optInt("unpaidCount", 0) ?: 0
                        val invoices = data?.optJSONArray("invoices")

                        if (unpaidCount > 0 && invoices != null && invoices.length() > 0) {
                            val firstInv = invoices.getJSONObject(0)
                            val invId = firstInv.optInt("id", 0)
                            val totalAmt = firstInv.optDouble("totalAmount", 0.0)
                            val pubToken = firstInv.optString("publicToken", "")

                            val fmt = java.text.NumberFormat.getCurrencyInstance(java.util.Locale("id", "ID"))
                            val statusNote = if (custStatus != "active") "\n\n⚠️ Status Layanan: TERISOLIR" else ""

                            androidx.appcompat.app.AlertDialog.Builder(this@LoginActivity)
                                .setTitle("📋 Tagihan Ditemukan")
                                .setMessage("Pelanggan: $custName\nTotal Tagihan: ${fmt.format(totalAmt)}$statusNote\n\nIngin langsung membuka halaman pembayaran QRIS?")
                                .setPositiveButton("⚡ Bayar Cepat via QRIS") { _, _ ->
                                    val intent = Intent(this@LoginActivity, net.gobes.billing.ui.invoices.PaymentActivity::class.java).apply {
                                        putExtra("invoice_id", invId)
                                        putExtra("public_token", pubToken)
                                    }
                                    startActivity(intent)
                                }
                                .setNegativeButton("Tutup", null)
                                .show()
                        } else {
                            androidx.appcompat.app.AlertDialog.Builder(this@LoginActivity)
                                .setTitle("✅ Layanan Aktif")
                                .setMessage("Pelanggan: $custName\nTidak ada tagihan tertunggak. Seluruh tagihan Anda telah lunas!")
                                .setPositiveButton("OK", null)
                                .show()
                        }
                    } else {
                        val msg = json.optString("message", "Data pelanggan tidak ditemukan.")
                        Toast.makeText(this@LoginActivity, msg, Toast.LENGTH_LONG).show()
                    }
                } catch (e: Exception) {
                    Toast.makeText(this@LoginActivity, "Gagal memproses data tagihan: ${e.message}", Toast.LENGTH_SHORT).show()
                }
            } else {
                Toast.makeText(this@LoginActivity, "Gagal menghubungi server billing. Periksa koneksi internet Anda.", Toast.LENGTH_LONG).show()
            }
        }
    }
}

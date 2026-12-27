package net.gobes.billing.ui.server

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.webkit.CookieManager
import android.widget.ArrayAdapter
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.data.pref.SessionManager
import net.gobes.billing.databinding.ActivityServerConfigBinding
import net.gobes.billing.ui.login.LoginActivity
import net.gobes.billing.ui.main.MainActivity
import net.gobes.billing.util.BluetoothPrinterHelper
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanIntentResult
import com.journeyapps.barcodescanner.ScanOptions
import android.net.Uri
import org.json.JSONObject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit

class ServerConfigActivity : AppCompatActivity() {
    override fun attachBaseContext(newBase: android.content.Context) {
        super.attachBaseContext(net.gobes.billing.util.ThemeManager.wrapFontScale(newBase))
    }

    private lateinit var binding: ActivityServerConfigBinding
    private var pairedPrinters: List<BluetoothPrinterHelper.PairedPrinter> = emptyList()

    private val qrScanLauncher = registerForActivityResult(ScanContract()) { result: ScanIntentResult ->
        if (result.contents != null) {
            handleQrCodeResult(result.contents)
        }
    }

    private val requestBtPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { permissions ->
        val isGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            permissions[Manifest.permission.BLUETOOTH_CONNECT] == true
        } else {
            permissions[Manifest.permission.ACCESS_FINE_LOCATION] == true || permissions[Manifest.permission.BLUETOOTH] == true
        }

        if (isGranted) {
            loadBluetoothPrinters()
            Toast.makeText(this, "Izin Bluetooth berhasil diberikan", Toast.LENGTH_SHORT).show()
        } else {
            Toast.makeText(this, "Izin Bluetooth diperlukan untuk membaca daftar printer", Toast.LENGTH_LONG).show()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // Audit45 integrasi kilatan: latar tema sebelum frame pertama
        setTheme(net.gobes.billing.util.ThemeManager.windowStyleRes(this))
        super.onCreate(savedInstanceState)
        binding = ActivityServerConfigBinding.inflate(layoutInflater)
        setContentView(binding.root)
        net.gobes.billing.util.ThemeManager.install(this)

        val session = CustomerApplication.sessionManager

        // Load existing values
        binding.etServerUrl.setText(session.getServerBaseUrl())

        when (session.getPortalType()) {
            SessionManager.PORTAL_AGENT -> binding.rbAgent.isChecked = true
            SessionManager.PORTAL_TECH -> binding.rbTech.isChecked = true
            SessionManager.PORTAL_ADMIN -> binding.rbAdmin.isChecked = true
            // Kasir punya pilihan sendiri: membuka Pengaturan Server
            // lalu Simpan tidak lagi mengubah peran & memaksa logout.
            SessionManager.PORTAL_CASHIER -> binding.rbCashier.isChecked = true
            SessionManager.PORTAL_COLLECTOR -> binding.rbCollector.isChecked = true
            else -> binding.rbCustomer.isChecked = true
        }

        if (session.isPrinter80mm()) {
            binding.rb80mm.isChecked = true
        } else {
            binding.rb58mm.isChecked = true
        }

        // Izin Bluetooth TIDAK diminta saat layar dibuka (mengganggu
        // kasir tiap masuk); hanya dimuat bila sudah diizinkan, dan
        // diminta sekali saat tombol Pindai Printer ditekan.
        if (hasBtPermissions()) loadBluetoothPrinters()
        updatePreviewUrl()
        updateUnsavedStatus()

        // Ketik manual / preset / hasil tes mengubah kolom:
        // status belum tersimpan langsung diperbarui.
        binding.etServerUrl.addTextChangedListener(
            object : android.text.TextWatcher {
                override fun beforeTextChanged(c: CharSequence?, a: Int, b: Int, d: Int) {}
                override fun onTextChanged(c: CharSequence?, a: Int, b: Int, d: Int) {
                    updatePreviewUrl(); updateUnsavedStatus()
                }
                override fun afterTextChanged(e: android.text.Editable?) {}
            })

        // Radio button changes
        binding.rgPortalType.setOnCheckedChangeListener { _, _ ->
            updatePreviewUrl(); updateUnsavedStatus()
        }

        // QR Code Scanner Button
        binding.btnScanQr.setOnClickListener {
            launchQrScanner()
        }

        // Quick Preset Buttons: server GobesNet Imam
        binding.btnPresetPublic.setOnClickListener {
            binding.etServerUrl.setText("https://www.gobes.my.id")
            updatePreviewUrl(); updateUnsavedStatus()
            testConnection()
        }

        binding.btnPresetLocal.setOnClickListener {
            binding.etServerUrl.setText("http://10.243.72.248:3001")
            updatePreviewUrl(); updateUnsavedStatus()
            testConnection()
        }

        // Test Connection Button
        binding.btnTestConnection.setOnClickListener {
            testConnection()
        }

        // Scan Bluetooth Printers
        binding.btnScanPrinters.setOnClickListener {
            checkAndRequestBtPermissions(force = true)
        }

        // Open Phone's Bluetooth Settings
        binding.btnOpenBtSettings.setOnClickListener {
            try {
                startActivity(Intent(Settings.ACTION_BLUETOOTH_SETTINGS))
            } catch (_: Exception) {
                Toast.makeText(this, "Buka menu Pengaturan Bluetooth di HP Anda", Toast.LENGTH_SHORT).show()
            }
        }

        // Test Print Struk
        binding.btnTestPrint.setOnClickListener {
            val selectedIdx = binding.spPrinters.selectedItemPosition
            if (selectedIdx >= 0 && selectedIdx < pairedPrinters.size) {
                val p = pairedPrinters[selectedIdx]
                val is80mm = binding.rb80mm.isChecked
                lifecycleScope.launch {
                    binding.btnTestPrint.isEnabled = false
                    binding.btnTestPrint.text = " Mencetak..."
                    val res = BluetoothPrinterHelper.printInvoiceReceipt(
                        deviceAddress = p.address,
                        is80mm = is80mm,
                        companyName = session.getStoredIspName().ifBlank { "Gobes Net Created by Cyber 004" },
                        companyAddress = "Tasikmalaya",
                        companyPhone = "082316968658",
                        invoiceNumber = "#TEST-001",
                        customerName = "Tes Cetak Struk",
                        packageName = "Paket Internet 20 Mbps",
                        period = "Agu 2026",
                        amountFormatted = "Rp 150.000",
                        collectorName = "Admin",
                        paymentDate = "24/08/2026 08:00"
                    )
                    binding.btnTestPrint.isEnabled = true
                    binding.btnTestPrint.text = " Tes Cetak Struk Contoh"

                    if (res.isSuccess) {
                        Toast.makeText(this@ServerConfigActivity, "Berhasil mencetak ke ${p.name}", Toast.LENGTH_SHORT).show()
                    } else {
                        Toast.makeText(this@ServerConfigActivity, "Gagal mencetak. Periksa printer Bluetooth lalu coba lagi.", Toast.LENGTH_LONG).show()
                    }
                }
            } else {
                Toast.makeText(this, "Silakan pilih printer Bluetooth yang terpasang", Toast.LENGTH_SHORT).show()
            }
        }

        // Save Button
        binding.btnSave.setOnClickListener {
            val url = binding.etServerUrl.text.toString().trim()
            if (SessionManager.normalizeServerUrl(url).isEmpty()) {
                Toast.makeText(this, "Alamat server tidak boleh kosong", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            val selectedPortal = when (binding.rgPortalType.checkedRadioButtonId) {
                binding.rbAgent.id -> SessionManager.PORTAL_AGENT
                binding.rbTech.id -> SessionManager.PORTAL_TECH
                binding.rbAdmin.id -> SessionManager.PORTAL_ADMIN
                binding.rbCashier.id -> SessionManager.PORTAL_CASHIER
                binding.rbCollector.id -> SessionManager.PORTAL_COLLECTOR
                else -> SessionManager.PORTAL_CUSTOMER
            }

            // Save printer
            val selectedIdx = binding.spPrinters.selectedItemPosition
            if (selectedIdx >= 0 && selectedIdx < pairedPrinters.size) {
                val p = pairedPrinters[selectedIdx]
                session.setPrinter(p.address, p.name, binding.rb80mm.isChecked)
            }

            val newBase = SessionManager.normalizeServerUrl(url)
            val oldBase = SessionManager.normalizeServerUrl(session.getServerBaseUrl())
            val configChanged = newBase != oldBase ||
                selectedPortal != session.getPortalType()
            fun doSave() {
                if (configChanged) {
                    // Cookie sesi lama hanya dibuang bila server/peran
                    // benar-benar berganti (sudah dikonfirmasi pengguna).
                    CookieManager.getInstance().removeAllCookies(null)
                    CookieManager.getInstance().flush()
                }
                session.saveConfig(url, selectedPortal)
                // Alamat tersimpan (termasuk ganti preset
                // www<->ZeroTier server yang sama): bangunkan
                // antrean pembayaran agar retry memakai alamat
                // terkini sekarang juga, bukan alamat lama.
                // Gerbang listener tetap menjaga gateway/login.
                if (net.gobes.billing.service.PaymentGatewayPolicy
                        .shouldWakeQueueAfterServerSave(
                            session.getServerBaseUrl())) {
                    try {
                        net.gobes.billing.service
                            .PaymentNotificationListenerService.wakeQueue()
                    } catch (_: Exception) {}
                }
                Toast.makeText(this, "Pengaturan berhasil disimpan!", Toast.LENGTH_SHORT).show()
                if (!configChanged && session.isLoggedIn()) {
                    // Tidak ada yang berubah: kembali saja, sesi kasir/
                    // peran lain tetap login, tidak dilempar ulang.
                    finish()
                    return
                }
                val targetClass = if (!session.isLoggedIn()) {
                    LoginActivity::class.java
                } else {
                    MainActivity::class.java
                }
                val intent = Intent(this, targetClass).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                }
                startActivity(intent)
                finish()
            }
            if (configChanged && session.isLoggedIn()) {
                androidx.appcompat.app.AlertDialog.Builder(this)
                    .setTitle("Ganti Server / Peran?")
                    .setMessage("Server atau peran berubah, jadi Anda akan keluar dari akun " +
                        session.getPortalDisplayName() + " dan harus masuk ulang. Lanjutkan?")
                    .setPositiveButton("Ya, Ganti & Keluar") { _, _ -> doSave() }
                    .setNegativeButton("Batal", null)
                    .show()
                    .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
            } else doSave()
        }

        // Reset wajib konfirmasi: menghapus sesi login + alamat server.
        binding.btnReset.setOnClickListener {
            androidx.appcompat.app.AlertDialog.Builder(this)
                .setTitle("Reset Pengaturan Server?")
                .setMessage("Alamat server dikosongkan dan sesi masuk di HP ini dihapus. " +
                    "Anda harus mengisi server dan masuk ulang. Data di server tidak terhapus.")
                .setPositiveButton("Ya, Reset") { _, _ ->
                    session.resetToDefault()
                    binding.etServerUrl.setText(SessionManager.DEFAULT_SERVER_URL)
                    binding.rbCustomer.isChecked = true
                    updatePreviewUrl(); updateUnsavedStatus()
                    Toast.makeText(this, "Server dikosongkan, silakan isi alamat server Anda", Toast.LENGTH_SHORT).show()
                }
                .setNegativeButton("Batal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        }
    }

    private fun selectedPortalType(): String =
        when (binding.rgPortalType.checkedRadioButtonId) {
            binding.rbAgent.id -> SessionManager.PORTAL_AGENT
            binding.rbTech.id -> SessionManager.PORTAL_TECH
            binding.rbAdmin.id -> SessionManager.PORTAL_ADMIN
            binding.rbCashier.id -> SessionManager.PORTAL_CASHIER
            binding.rbCollector.id -> SessionManager.PORTAL_COLLECTOR
            else -> SessionManager.PORTAL_CUSTOMER
        }

    /** Audit APK 2026-12-27: preset/ketikan hanya mengisi kolom,
     *  belum dipakai sebelum tombol Simpan ditekan. Tulis jujur
     *  di layar (bukan hanya toast sesaat) agar pengguna awam
     *  tidak mengira server sudah berganti. */
    private fun updateUnsavedStatus() {
        val session = CustomerApplication.sessionManager
        val typed = SessionManager.normalizeServerUrl(
            binding.etServerUrl.text.toString().trim())
        val saved = SessionManager.normalizeServerUrl(
            session.getServerBaseUrl())
        val unsaved = typed != saved ||
            selectedPortalType() != session.getPortalType()
        if (unsaved) {
            binding.tvUnsavedStatus.text =
                "⚠️ BELUM TERSIMPAN — preset/alamat & peran di atas " +
                "baru isian kolom, belum dipakai aplikasi. Tekan " +
                "tombol Simpan di bawah agar benar-benar berganti."
            binding.tvUnsavedStatus.setTextColor(Color.parseColor("#FBBF24"))
            binding.btnSave.text = "💾 Simpan Perubahan (belum tersimpan)"
        } else {
            binding.tvUnsavedStatus.text =
                "✓ Tersimpan: alamat & peran di atas yang sedang dipakai."
            binding.tvUnsavedStatus.setTextColor(Color.parseColor("#4ADE80"))
            binding.btnSave.text = " Simpan & Masuk ke Aplikasi"
        }
    }

    private fun btPermissions(): Array<String> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) arrayOf(
            Manifest.permission.BLUETOOTH_CONNECT,
            Manifest.permission.BLUETOOTH_SCAN
        ) else arrayOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION
        )

    private fun hasBtPermissions(): Boolean =
        btPermissions().all {
            ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED
        }

    private fun checkAndRequestBtPermissions(force: Boolean = false) {
        if (hasBtPermissions()) {
            loadBluetoothPrinters()
            return
        }
        if (!force) return
        val prefs = getSharedPreferences("bt_permission", MODE_PRIVATE)
        val askedBefore = prefs.getBoolean("asked", false)
        val canAskAgain = btPermissions().any {
            androidx.core.app.ActivityCompat.shouldShowRequestPermissionRationale(this, it)
        }
        if (askedBefore && !canAskAgain) {
            // Ditolak permanen: jangan minta berulang (dialog sistem
            // tidak akan muncul); arahkan sekali ke Pengaturan HP.
            androidx.appcompat.app.AlertDialog.Builder(this)
                .setTitle("Izin Bluetooth Dimatikan")
                .setMessage("Izin Bluetooth untuk printer pernah ditolak permanen. " +
                    "Aktifkan di Pengaturan HP > Aplikasi > GobesNet Billing > Izin, lalu kembali dan tekan Pindai Printer.")
                .setPositiveButton("Buka Pengaturan HP") { _, _ ->
                    try {
                        startActivity(Intent(
                            android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:$packageName")))
                    } catch (_: Exception) {
                        Toast.makeText(this, "Buka Pengaturan HP > Aplikasi > GobesNet Billing > Izin", Toast.LENGTH_LONG).show()
                    }
                }
                .setNegativeButton("Nanti Saja", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
            return
        }
        prefs.edit().putBoolean("asked", true).apply()
        requestBtPermissionLauncher.launch(btPermissions())
    }

    private fun loadBluetoothPrinters() {
        pairedPrinters = BluetoothPrinterHelper.getPairedPrinters()
        val session = CustomerApplication.sessionManager

        val items = if (pairedPrinters.isEmpty()) {
            listOf("Tidak ada printer Bluetooth terhubung (tekan Pindai untuk mencari)")
        } else {
            pairedPrinters.map { "${it.name} (${it.address})" }
        }

        // Nama printer + alamat tidak terpotong: teks membungkus
        // sampai 2 baris di tampilan tertutup maupun daftar pilihan.
        val adapter = object : ArrayAdapter<String>(
            this, android.R.layout.simple_spinner_item, items) {
            private fun wrap(v: android.view.View): android.view.View {
                (v as? android.widget.TextView)?.apply {
                    maxLines = 2
                    ellipsize = android.text.TextUtils.TruncateAt.END
                    minHeight = net.gobes.billing.util.dpPx(48)
                    gravity = android.view.Gravity.CENTER_VERTICAL
                    setTextColor(
                        net.gobes.billing.util.ThemeManager.palette(context).text)
                }
                return v
            }
            override fun getView(position: Int, convertView: android.view.View?,
                parent: android.view.ViewGroup): android.view.View =
                wrap(super.getView(position, convertView, parent))
            override fun getDropDownView(position: Int,
                convertView: android.view.View?,
                parent: android.view.ViewGroup): android.view.View =
                wrap(super.getDropDownView(position, convertView, parent))
        }.apply {
            setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        }
        binding.spPrinters.adapter = adapter

        // Select previously saved printer
        val savedMac = session.getPrinterMac()
        if (savedMac.isNotEmpty()) {
            val idx = pairedPrinters.indexOfFirst { it.address.equals(savedMac, ignoreCase = true) }
            if (idx >= 0) binding.spPrinters.setSelection(idx)
        }
    }

    private fun getOkHttpClient(): OkHttpClient =
        // TLS diverifikasi sistem; tidak ada trust-all. Server HTTPS
        // self-signed akan ditolak (disengaja); server LAN HTTP polos
        // tetap bisa diuji lewat network_security_config.
        OkHttpClient.Builder()
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(6, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()


    private data class ProbeResult(val baseUrl: String, val ispName: String, val adminPhone: String = "")

    /**
     * Uji kandidat base URL (hasil normalisasi + skema alternatif) ke endpoint
     * ping yang sama di server upstream maupun GobesNet. Mengembalikan base
     * URL yang terbukti menjawab, atau null bila tidak ada yang terhubung.
     */
    private fun probeServer(rawUrl: String): ProbeResult? {
        val client = getOkHttpClient()
        for (candidate in SessionManager.candidateServerUrls(rawUrl)) {
            try {
                val response = client.newCall(
                    Request.Builder().url("$candidate/api/customer/ping").build()
                ).execute()
                val body = response.body?.string()
                if (response.isSuccessful && !body.isNullOrBlank()) {
                    try {
                        val json = org.json.JSONObject(body)
                        if (net.gobes.billing.util.JsonRows.successTrue(json)) {
                            val isp = net.gobes.billing.util.JsonRows.clean(json, "companyHeader")
                                .ifBlank { net.gobes.billing.util.JsonRows.clean(json, "ispName") }
                                .ifBlank { net.gobes.billing.util.JsonRows.clean(json, "appName") }
                            val phone = net.gobes.billing.util.JsonRows.clean(json, "companyPhone")
                                .ifBlank { net.gobes.billing.util.JsonRows.clean(json, "adminPhone") }
                            // Identitas probe tidak disimpan sebelum
                            // konfigurasi benar-benar diterima pengguna.
                            return ProbeResult(candidate, isp, phone)
                        }
                    } catch (_: Exception) {}
                }
            } catch (_: Exception) {}
        }
        // Tanpa ping billing yang terbukti, server tidak dianggap
        // terhubung (404 dari server sembarang bukan bukti).
        return null
    }

    private fun testConnection() {
        val rawUrl = binding.etServerUrl.text.toString().trim()
        val displayBase = SessionManager.normalizeServerUrl(rawUrl)
        if (displayBase.isEmpty()) {
            binding.tvConnectionStatus.text = "Status: Isi alamat server dulu"
            binding.tvConnectionStatus.setTextColor(Color.parseColor("#EF4444"))
            Toast.makeText(this, "Alamat server tidak boleh kosong", Toast.LENGTH_SHORT).show()
            return
        }

        binding.tvConnectionStatus.text = "Status:  Menghubungkan ke $displayBase..."
        binding.tvConnectionStatus.setTextColor(Color.parseColor("#38BDF8"))

        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                probeServer(rawUrl)
            }

            if (result != null) {
                // Tampilkan/simpan skema yang terbukti bekerja (http/https).
                binding.etServerUrl.setText(result.baseUrl)
                updatePreviewUrl(); updateUnsavedStatus()
                val headerNote = if (result.ispName.isNotEmpty()) " [${result.ispName}]" else ""
                binding.tvConnectionStatus.text = "Status:  TERHUBUNG$headerNote (${result.baseUrl})"
                binding.tvConnectionStatus.setTextColor(Color.parseColor("#10B981"))
            } else {
                binding.tvConnectionStatus.text = "Status:  TERPUTUS / Menunggu Jaringan (Cek URL/Koneksi)"
                binding.tvConnectionStatus.setTextColor(Color.parseColor("#EF4444"))
            }
        }
    }

    private fun updatePreviewUrl() {
        val rawUrl = binding.etServerUrl.text.toString().trim()
        val base = SessionManager.normalizeServerUrl(rawUrl)
        if (base.isEmpty()) {
            binding.tvPreviewUrl.text = "Target: — (isi alamat server dulu)"
            return
        }

        val path = when (binding.rgPortalType.checkedRadioButtonId) {
            binding.rbAgent.id -> "/agent/login"
            binding.rbTech.id -> "/tech/login"
            binding.rbAdmin.id, binding.rbCashier.id -> "/admin/login"
            binding.rbCollector.id -> "/collector/login"
            else -> "/customer/login"
        }

        binding.tvPreviewUrl.text = "Target: $base$path"
    }

    private fun launchQrScanner() {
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
            } else if (str.startsWith("http://", ignoreCase = true) || str.startsWith("https://", ignoreCase = true)) {
                val uri = Uri.parse(str)
                val scheme = uri.scheme ?: "http"
                val host = uri.host ?: ""
                val port = uri.port
                targetUrl = if (port != -1 && port != 80 && port != 443) {
                    "$scheme://$host:$port"
                } else {
                    "$scheme://$host"
                }
                customerId = uri.getQueryParameter("cid")?.takeIf { it.matches(Regex("^[A-Za-z0-9._-]{1,64}$")) }
            } else {
                Toast.makeText(this, "QR Code bukan alamat server billing. Pindai QR server dari admin.", Toast.LENGTH_LONG).show()
                return
            }
        } catch (e: Exception) {
            Toast.makeText(this, "QR Code tidak terbaca sebagai alamat server.", Toast.LENGTH_LONG).show()
            return
        }

        val cleanUrl = SessionManager.normalizeServerUrl(targetUrl)
        if (cleanUrl.isBlank()) {
            Toast.makeText(this, "Alamat server pada QR tidak sah.", Toast.LENGTH_LONG).show()
            return
        }
        val current = CustomerApplication.sessionManager.getServerBaseUrl()
        fun proceed() {
            binding.etServerUrl.setText(cleanUrl)
            updatePreviewUrl()
            testConnectionAndProceed(cleanUrl, customerId)
        }
        // QR pertama pun wajib konfirmasi host: QR sembarang tidak
        // boleh diam-diam menjadi server billing + tujuan login.
        val host = Uri.parse(cleanUrl).host ?: cleanUrl
        val firstTime = current.isBlank()
        androidx.appcompat.app.AlertDialog.Builder(this)
            .setTitle(if (firstTime) "⚠️ Periksa Server dari QR" else "Ganti Server?")
            .setMessage("QR menunjuk server:\n$cleanUrl\nHost: $host\n\n" +
                (if (firstTime)
                    "Ini server pertama untuk aplikasi ini. Lanjutkan HANYA bila QR berasal dari admin/operator Anda. Server palsu bisa mencuri nama pengguna dan kata sandi masuk Anda."
                else
                    "Server sekarang:\n$current\n\nLanjutkan hanya bila QR berasal dari admin Anda. Anda akan keluar dan masuk ulang."))
            .setPositiveButton("Ya, Saya Kenal Server Ini") { _, _ -> proceed() }
            .setNegativeButton("Batal", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }


    private fun testConnectionAndProceed(baseUrl: String, customerId: String?) {
        binding.tvConnectionStatus.text = "Status: Menguji koneksi ke $baseUrl..."
        binding.tvConnectionStatus.setTextColor(Color.parseColor("#38BDF8"))

        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { probeServer(baseUrl) }

            if (result != null) {
                val displayName = if (result.ispName.isNotBlank()) result.ispName else "Server"
                binding.tvConnectionStatus.text = "Status: Terhubung ke $displayName"
                binding.tvConnectionStatus.setTextColor(Color.parseColor("#10B981"))

                // Simpan konfigurasi dengan base URL yang terbukti bekerja
                val session = CustomerApplication.sessionManager
                session.saveServerBaseUrl(result.baseUrl)
                // Server dari QR tersimpan: antrean dibangunkan
                // dengan alamat terkini (gerbang listener tetap
                // menjaga gateway hidup + admin login).
                if (net.gobes.billing.service.PaymentGatewayPolicy
                        .shouldWakeQueueAfterServerSave(result.baseUrl)) {
                    try {
                        net.gobes.billing.service
                            .PaymentNotificationListenerService.wakeQueue()
                    } catch (_: Exception) {}
                }
                if (result.ispName.isNotBlank()) {
                    session.saveIspName(result.ispName)
                }
                if (result.adminPhone.isNotBlank()) {
                    session.saveAdminPhone(result.adminPhone)
                }
                session.setFirstTimeSetup(false)

                Toast.makeText(this@ServerConfigActivity, "Berhasil terhubung ke $displayName!", Toast.LENGTH_SHORT).show()

                // Buka LoginActivity
                val intent = Intent(this@ServerConfigActivity, LoginActivity::class.java).apply {
                    if (!customerId.isNullOrBlank()) {
                        putExtra("PREFILL_ID", customerId)
                    }
                }
                startActivity(intent)
                finish()
            } else {
                binding.tvConnectionStatus.text = "Status: Gagal menghubungi server"
                binding.tvConnectionStatus.setTextColor(Color.parseColor("#EF4444"))
                Toast.makeText(this@ServerConfigActivity, "Server tidak dapat dijangkau. Periksa koneksi internet Anda.", Toast.LENGTH_LONG).show()
            }
        }
    }
}

package net.gobes.nocdisplay.ui

import android.app.Dialog
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.view.View
import android.view.Window
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.gobes.nocdisplay.databinding.DialogSettingsBinding
import net.gobes.nocdisplay.mikrotik.MikrotikRepository
import net.gobes.nocdisplay.net.NocServerLogic
import net.gobes.nocdisplay.net.NocTls
import net.gobes.nocdisplay.settings.AppSettings
import net.gobes.nocdisplay.ui.theme.ThemeMode
import net.gobes.nocdisplay.update.NocUpdateHelper

class SettingsDialog(
    context: Context,
    private val settings: AppSettings,
    private val repository: MikrotikRepository,
    private val onConfigChanged: (themeChanged: Boolean) -> Unit
) : Dialog(context) {

    private lateinit var binding: DialogSettingsBinding
    private var selectedTheme: ThemeMode = settings.themeMode

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        binding = DialogSettingsBinding.inflate(layoutInflater)
        setContentView(binding.root)

        window?.apply {
            setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            setLayout(
                (context.resources.displayMetrics.widthPixels * 0.85).toInt(),
                WindowManager.LayoutParams.WRAP_CONTENT
            )
            // Ensure dialog doesn't get covered by keyboard
            setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_PAN)
        }

        loadCurrentValues()
        setupListeners()
    }

    private fun loadCurrentValues() {
        binding.cbUseWebEngine.isChecked = settings.useWebEngine
        binding.etServerUrl.setText(settings.serverUrl)
        binding.etHost.setText(settings.host)
        binding.etPort.setText(settings.port.toString())
        binding.etUsername.setText(settings.username)
        binding.etPassword.setText(settings.password)
        binding.etWan.setText(settings.wanInterface)
        binding.etInterval.setText((settings.refreshIntervalMs / 1000).toString())
        binding.cbAutoBoot.isChecked = settings.autoStartOnBoot
        selectedTheme = settings.themeMode
        highlightThemeButton()
    }

    private fun setupListeners() {
        // Auto-hide virtual keyboard when moving focus to buttons or checkbox
        val buttonsAndBox = listOf(
            binding.btnCheckUpdate,
            binding.btnSave,
            binding.btnTestConn,
            binding.btnClose,
            binding.cbAutoBoot,
            binding.btnThemeCyberpunk,
            binding.btnThemeMatrix,
            binding.btnThemeSapphire,
            binding.btnThemeAmoled,
            binding.btnThemeAmber
        )
        for (view in buttonsAndBox) {
            view.setOnFocusChangeListener { _, hasFocus ->
                if (hasFocus) {
                    hideKeyboard()
                }
            }
        }

        // IME Action Done on last input fields moves focus to Save button
        binding.etInterval.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) {
                hideKeyboard()
                binding.btnSave.requestFocus()
                true
            } else false
        }

        binding.etPassword.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) {
                hideKeyboard()
                binding.btnSave.requestFocus()
                true
            } else false
        }

        binding.btnThemeCyberpunk.setOnClickListener {
            selectedTheme = ThemeMode.CYBERPUNK_NEON
            highlightThemeButton()
        }
        binding.btnThemeMatrix.setOnClickListener {
            selectedTheme = ThemeMode.EMERALD_MATRIX
            highlightThemeButton()
        }
        binding.btnThemeSapphire.setOnClickListener {
            selectedTheme = ThemeMode.SAPPHIRE_BLUE
            highlightThemeButton()
        }
        binding.btnThemeAmoled.setOnClickListener {
            selectedTheme = ThemeMode.AMOLED_DARK
            highlightThemeButton()
        }
        binding.btnThemeAmber.setOnClickListener {
            selectedTheme = ThemeMode.AMBER_SUNSET
            highlightThemeButton()
        }

        binding.btnTestConn.setOnClickListener {
            hideKeyboard()

            // If Web Engine Mode: test HTTP connection to Server URL
            if (binding.cbUseWebEngine.isChecked) {
                val sUrl = binding.etServerUrl.text.toString().trim()
                if (sUrl.isEmpty() || (!sUrl.startsWith("http://") && !sUrl.startsWith("https://"))) {
                    binding.tvTestStatus.visibility = View.VISIBLE
                    binding.tvTestStatus.setTextColor(Color.parseColor("#EF4444"))
                    binding.tvTestStatus.text = "URL Server tidak valid! Harus diawali http:// atau https://"
                    return@setOnClickListener
                }

                binding.tvTestStatus.visibility = View.VISIBLE
                binding.tvTestStatus.setTextColor(Color.parseColor("#00F2FE"))
                binding.tvTestStatus.text = "Menguji server lokal lalu publik (URL tersimpan: $sUrl)..."

                CoroutineScope(Dispatchers.IO).launch {
                    var lastError: Exception? = null
                    for (candidate in NocServerLogic.candidates(sUrl)) {
                    try {
                        val testUrl = NocServerLogic.apiDataUrl(candidate)
                        val url = java.net.URL(testUrl)
                        val conn = NocTls.apply(context, url.openConnection() as java.net.HttpURLConnection)
                        // MikroTik yang senyap bisa membuat server menjawab
                        // lambat; 4 detik terlalu ketat.
                        conn.connectTimeout = 10000
                        conn.readTimeout = 10000
                        conn.requestMethod = "GET"
                        val code = conn.responseCode
                        val body = try {
                            val stream = if (code in 200..399) conn.inputStream else conn.errorStream
                            stream?.bufferedReader()?.use { it.readText() } ?: ""
                        } catch (_: Exception) { "" }
                        var offlineWarning = ""
                        var serverError = ""
                        try {
                            val json = org.json.JSONObject(body)
                            if (json.optBoolean("offline", false)) {
                                offlineWarning = json.optString("warning", "MikroTik belum terhubung")
                            }
                            serverError = json.optString("error", json.optString("message", ""))
                        } catch (_: Exception) {}
                        withContext(Dispatchers.Main) {
                            when {
                                code in 200..399 && offlineWarning.isNotEmpty() -> {
                                    binding.tvTestStatus.setTextColor(Color.parseColor("#F59E0B"))
                                    binding.tvTestStatus.text =
                                        "⚠ Terhubung ke " + NocServerLogic.label(candidate) + ", MikroTik belum terhubung: $offlineWarning"
                                }
                                code in 200..399 -> {
                                    binding.tvTestStatus.setTextColor(Color.parseColor("#10B981"))
                                    binding.tvTestStatus.text = "✓ Berhasil terhubung ke " + NocServerLogic.label(candidate) + " (HTTP $code)!"
                                }
                                // Server repo asli menjawab 500 JSON
                                // {"error":"Tidak bisa konek ke MikroTik ..."}
                                // saat MikroTik di settings server tak
                                // terjangkau. Itu membuktikan server billing
                                // terhubung; yang belum tersambung hanya
                                // MikroTik-nya. Jangan tolak total: kuning,
                                // Simpan & Terapkan tetap bisa, wallboard
                                // tetap terbuka dan retry berkala.
                                code in listOf(500, 503) && serverError.isNotEmpty() -> {
                                    binding.tvTestStatus.setTextColor(Color.parseColor("#F59E0B"))
                                    binding.tvTestStatus.text =
                                        "⚠ Terhubung ke " + NocServerLogic.label(candidate) + ", MikroTik belum terhubung: $serverError"
                                }
                                else -> {
                                    binding.tvTestStatus.setTextColor(Color.parseColor("#EF4444"))
                                    binding.tvTestStatus.text = if (serverError.isNotEmpty()) {
                                        "✗ Server merespon HTTP $code: $serverError"
                                    } else {
                                        "✗ Server merespon status HTTP $code"
                                    }
                                }
                            }
                        }
                        break
                    } catch (e: Exception) {
                        lastError = e
                        continue
                    }
                    }
                    if (lastError != null && binding.tvTestStatus.text.toString().startsWith("Menguji")) {
                        withContext(Dispatchers.Main) {
                            binding.tvTestStatus.setTextColor(Color.parseColor("#EF4444"))
                            binding.tvTestStatus.text = "✗ " + NocTls.friendlyError(lastError!!) +
                                " Server lokal dan publik sudah dicoba."
                        }
                    }
                }
                return@setOnClickListener
            }

            val host = binding.etHost.text.toString().trim()
            val portStr = binding.etPort.text.toString().trim()
            val port = portStr.toIntOrNull()
            if (port == null || port !in 1..65535) {
                binding.tvTestStatus.visibility = View.VISIBLE
                binding.tvTestStatus.setTextColor(Color.parseColor("#EF4444"))
                binding.tvTestStatus.text = "Port tidak valid! Masukkan angka port 1 - 65535."
                return@setOnClickListener
            }
            val user = binding.etUsername.text.toString().trim()
            val pass = binding.etPassword.text.toString()

            binding.tvTestStatus.visibility = View.VISIBLE
            binding.tvTestStatus.setTextColor(Color.parseColor("#00F2FE"))
            binding.tvTestStatus.text = "Menguji koneksi ke $host:$port..."

            CoroutineScope(Dispatchers.Main).launch {
                val (success, message) = repository.testConnection(host, port, user, pass)
                if (success) {
                    binding.tvTestStatus.setTextColor(Color.parseColor("#10B981"))
                    binding.tvTestStatus.text = "✓ $message"
                } else {
                    binding.tvTestStatus.setTextColor(Color.parseColor("#EF4444"))
                    binding.tvTestStatus.text = "✗ $message"
                }
            }
        }

        binding.btnCheckUpdate.setOnClickListener {
            hideKeyboard()
            val activity = context as? android.app.Activity
            if (activity == null) {
                binding.tvTestStatus.visibility = View.VISIBLE
                binding.tvTestStatus.setTextColor(Color.parseColor("#EF4444"))
                binding.tvTestStatus.text = "Cek update tidak bisa dibuka dari layar ini."
                return@setOnClickListener
            }
            NocUpdateHelper.checkForUpdate(activity, manual = true) { message, isError ->
                binding.tvTestStatus.visibility = View.VISIBLE
                binding.tvTestStatus.setTextColor(
                    Color.parseColor(if (isError) "#EF4444" else "#00F2FE")
                )
                binding.tvTestStatus.text = message
            }
        }

        binding.btnSave.setOnClickListener {
            hideKeyboard()

            // Save Web Engine settings
            val oldWebMode = settings.useWebEngine
            val oldUrl = settings.serverUrl
            settings.useWebEngine = binding.cbUseWebEngine.isChecked
            val inputUrl = binding.etServerUrl.text.toString().trim()
            if (inputUrl.isNotEmpty()) {
                settings.serverUrl = inputUrl
            }

            val host = binding.etHost.text.toString().trim()
            val portStr = binding.etPort.text.toString().trim()
            val port = portStr.toIntOrNull()
            if (!binding.cbUseWebEngine.isChecked && (host.isEmpty() || port == null || port !in 1..65535)) {
                binding.tvTestStatus.visibility = View.VISIBLE
                binding.tvTestStatus.setTextColor(Color.parseColor("#EF4444"))
                binding.tvTestStatus.text = "Host/port MikroTik tidak valid! Port harus angka 1 - 65535."
                return@setOnClickListener
            }
            if (host.isNotEmpty() && port != null && port in 1..65535) {
                settings.host = host
                settings.port = port
            }
            settings.username = binding.etUsername.text.toString().trim()
            settings.password = binding.etPassword.text.toString()
            settings.wanInterface = binding.etWan.text.toString().trim()
            val sec = binding.etInterval.text.toString().trim().toLongOrNull() ?: 2L
            settings.refreshIntervalMs = (sec.coerceAtLeast(1L)) * 1000L

            val oldTheme = settings.themeMode
            settings.themeMode = selectedTheme
            settings.autoStartOnBoot = binding.cbAutoBoot.isChecked

            android.widget.Toast.makeText(
                context,
                if (settings.useWebEngine) "Mode Web NOC aktif: ${settings.serverUrl}" else "Mode Socket aktif: $host:$port",
                android.widget.Toast.LENGTH_SHORT
            ).show()

            val changed = oldTheme != selectedTheme || oldWebMode != settings.useWebEngine || oldUrl != settings.serverUrl
            onConfigChanged(changed)
            dismiss()
        }

        binding.btnClose.setOnClickListener {
            hideKeyboard()
            dismiss()
        }
    }

    private fun hideKeyboard() {
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        val view = currentFocus ?: binding.root
        imm?.hideSoftInputFromWindow(view.windowToken, 0)
    }

    private fun highlightThemeButton() {
        // Tanpa alpha pudar: teks tombol harus terbaca di foto TV.
        // Tema terpilih ditandai centang.
        val buttons = listOf(
            binding.btnThemeCyberpunk to ThemeMode.CYBERPUNK_NEON,
            binding.btnThemeMatrix to ThemeMode.EMERALD_MATRIX,
            binding.btnThemeSapphire to ThemeMode.SAPPHIRE_BLUE,
            binding.btnThemeAmoled to ThemeMode.AMOLED_DARK,
            binding.btnThemeAmber to ThemeMode.AMBER_SUNSET
        )
        for ((button, mode) in buttons) {
            button.alpha = 1.0f
            val base = button.text.toString().removePrefix("✓ ")
            button.text = if (selectedTheme == mode) "✓ $base" else base
        }
    }
}

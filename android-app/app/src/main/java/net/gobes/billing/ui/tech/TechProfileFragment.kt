package net.gobes.billing.ui.tech

import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import androidx.appcompat.app.AlertDialog
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.databinding.FragmentTechProfileBinding
import net.gobes.billing.ui.server.ServerConfigActivity
import net.gobes.billing.ui.login.LoginActivity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class TechProfileFragment : Fragment() {
    private var _binding: FragmentTechProfileBinding? = null
    private val binding get() = _binding!!

    // v188: GET teknisi fallback LAN/ZeroTier -> www sama cek
    // absensi; POST non-idempoten tidak diulang.
    private fun httpClient() = OkHttpClient.Builder()
        .addInterceptor(net.gobes.billing.data.pref.WwwFallback
            .interceptor { req -> req.method == "GET" })
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private fun getBaseUrl(): String {
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (base.endsWith("/")) base.dropLast(1) else base
    }

    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    override fun onCreateView(
        inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?
    ): View {
        _binding = FragmentTechProfileBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        val session = CustomerApplication.sessionManager
        val techName = session.getCustomerName().ifEmpty { "Teknisi Lapangan" }
        binding.tvProfileName.text = techName

        binding.btnPrinterConfig.setOnClickListener {
            startActivity(Intent(context, ServerConfigActivity::class.java))
        }

        // v187: jalan Pengaturan Aplikasi (tema, tulisan, update,
        // notifikasi) dari profil teknisi, agar tombol Pengaturan
        // teknisi tidak nyasar ke profil pelanggan. Layar
        // pengaturan bersama tetap ProfileFragment, tetapi pintu
        // masuk teknisi adalah profil ini dan sapaannya per peran.
        try {
            val column = (binding.root as? android.widget.ScrollView)
                ?.getChildAt(0) as? android.widget.LinearLayout
            if (column != null) {
                val settingsBtn = android.widget.Button(requireContext())
                    .apply {
                        text = "⚙️ Pengaturan Aplikasi " +
                            "(Tema, Tulisan, Update, Notifikasi)"
                        textSize = 14f
                        minHeight = (56 * resources.displayMetrics.density)
                            .toInt()
                        layoutParams = android.widget.LinearLayout
                            .LayoutParams(
                                android.widget.LinearLayout.LayoutParams
                                    .MATCH_PARENT,
                                android.widget.LinearLayout.LayoutParams
                                    .WRAP_CONTENT)
                            .apply {
                                topMargin = (8 * resources
                                    .displayMetrics.density).toInt()
                            }
                        setOnClickListener {
                            parentFragmentManager.beginTransaction()
                                .replace(
                                    net.gobes.billing.R.id.fragment_container,
                                    net.gobes.billing.ui.profile
                                        .ProfileFragment())
                                .addToBackStack(null).commit()
                        }
                    }
                val logoutIndex = column.indexOfChild(binding.btnTechLogout)
                if (logoutIndex >= 0) column.addView(settingsBtn, logoutIndex)
                else column.addView(settingsBtn)
            }
        } catch (_: Exception) {}

        binding.btnTechLogout.setOnClickListener {
            val act = activity ?: return@setOnClickListener
            AlertDialog.Builder(act)
                .setTitle("🚪 Konfirmasi Keluar")
                .setMessage("Apakah Anda yakin ingin keluar dari akun Teknisi?")
                .setPositiveButton("Ya, Keluar") { _, _ ->
                    session.logout()
                    val intent = Intent(act, LoginActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                    }
                    startActivity(intent)
                    act.finish()
                }
                .setNegativeButton("Batal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        }

        fetchProfileStats()
    }

    private var fetchSeq = 0
    private fun fetchProfileStats() {
        if (view == null) return
        val seq = ++fetchSeq
        viewLifecycleOwner.lifecycleScope.launch {
            // Lewat TechOpsApi: preset LAN gagal jaringan dicoba
            // lewat www (server yang sama).
            val responseStr = withContext(Dispatchers.IO) {
                val result = TechOpsApi.get(
                    "/api/customer/app/tech/dashboard")
                if (result.ok) result.json?.toString() else null
            }

            if (_binding == null || seq != fetchSeq || view == null)
                return@launch
            var loaded = false
            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    val data = if (net.gobes.billing.util.JsonRows.successTrue(json))
                        json.optJSONObject("data") else null
                    if (data != null) {
                        loaded = true
                        val tech = data.optJSONObject("tech")
                        if (tech != null) {
                            val name = net.gobes.billing.data.pref.SessionManager
                                .cleanDisplayName(net.gobes.billing.util.JsonRows.clean(tech, "name"))
                                .ifBlank { "Nama teknisi belum terbaca" }
                            val area = net.gobes.billing.util.JsonRows.clean(tech, "area")
                                .ifBlank { "belum diatur — semua area" }
                            binding.tvProfileName.text = name
                            binding.tvProfileArea.text = "📍 Area: $area"
                        }
                        // Statistik ketat: pecahan/teks/negatif =
                        // belum terbaca (—), bukan optInt potong.
                        val stats = data.optJSONObject("stats")
                        binding.tvStatTotalDone.text =
                            net.gobes.billing.util.JsonRows.strictCount(stats, "resolved")
                                ?.toString() ?: "—"
                        // v188: tugas berjalan = ditugaskan +
                        // pending + proses (bukan proses saja).
                        val jr = net.gobes.billing.util.JsonRows
                        val parts = listOf("assigned", "pending",
                            "inProgress").map {
                            jr.strictCount(stats, it) }
                        binding.tvStatActive.text =
                            if (parts.all { it != null })
                                parts.sumOf { it!! }.toString()
                            else "—"
                    }
                } catch (_: Exception) {}
            }
            if (!loaded) {
                binding.tvStatTotalDone.text = "—"
                binding.tvStatActive.text = "—"
            }
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

package net.gobes.billing.ui.home

import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.data.api.ApiClient
import net.gobes.billing.databinding.FragmentHomeBinding
import net.gobes.billing.ui.invoices.PaymentActivity
import net.gobes.billing.ui.tickets.CreateTicketActivity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.NumberFormat
import java.util.Locale

class HomeFragment : Fragment() {
    private var _binding: FragmentHomeBinding? = null
    private val binding get() = _binding!!

    private var latestUnpaidInvoiceId: Int = 0
    private var isOntTr069Connected: Boolean = false

    /** Nilai server yang benar-benar ada; null/"null"/"-"/"N/A" = belum terbaca. */
    private fun cleanValue(value: String?): String? =
        value?.trim()?.takeUnless {
            it.isEmpty() || it == "-" || it.equals("null", true) || it.equals("N/A", true)
        }

    private fun showCommandResult(act: android.app.Activity, ok: Boolean, okTitle: String, message: String) {
        AlertDialog.Builder(act)
            .setTitle(if (ok) okTitle else "⚠️ Perintah Gagal")
            .setMessage(message)
            .setPositiveButton("OK", null)
            .show()
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        _binding = FragmentHomeBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        binding.tvCustomerName.text = CustomerApplication.sessionManager.getCustomerName().ifBlank { "Pelanggan" }

        binding.swipeRefresh.setOnRefreshListener {
            fetchDashboardData()
        }

        setupQuickActions()
        fetchDashboardData()
    }

    private fun setupQuickActions() {
        val openPayment = {
            if (latestUnpaidInvoiceId <= 0) {
                Toast.makeText(context, "Tagihan belum terbaca. Tarik untuk muat ulang dulu.", Toast.LENGTH_LONG).show()
            } else {
                // Bayar cepat = tagihan tertua dulu (dashboard hanya
                // memberi yang terbaru). Gagal ambil daftar = jangan
                // diam-diam membayar yang terbaru.
                viewLifecycleOwner.lifecycleScope.launch {
                    val oldestId = try {
                        val res = ApiClient.getService().getInvoices()
                        if (res.isSuccessful && res.body()?.success == true)
                            res.body()?.data
                                ?.filter { it.status.lowercase() !in setOf("paid", "lunas", "cancelled", "batal") }
                                ?.minWithOrNull(compareBy({ it.periodYear }, { it.periodMonth }, { it.id }))
                                ?.id
                        else null
                    } catch (_: Exception) { null }
                    if (!isAdded) return@launch
                    if (oldestId == null || oldestId <= 0) {
                        Toast.makeText(context,
                            "Daftar tagihan belum terbaca; buka menu Tagihan untuk memilih tagihan tertua.",
                            Toast.LENGTH_LONG).show()
                    } else {
                        startActivity(Intent(context, PaymentActivity::class.java).apply {
                            putExtra("invoice_id", oldestId)
                        })
                    }
                }
            }
        }
        binding.btnQuickPay.setOnClickListener { openPayment() }
        binding.btnIsolationQuickQris.setOnClickListener { openPayment() }

        // Separate action 1: Change SSID Only
        binding.cardChangeSsid.setOnClickListener {
            if (!isOntTr069Connected) {
                Toast.makeText(context, "Modem belum terdeteksi aktif di TR-069; nama WiFi tidak bisa diubah sekarang.", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            showChangeSsidDialog()
        }

        // Separate action 2: Change Password Only
        binding.cardChangePassword.setOnClickListener {
            if (!isOntTr069Connected) {
                Toast.makeText(context, "Modem belum terdeteksi aktif di TR-069; sandi WiFi tidak bisa diubah sekarang.", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            showChangePasswordDialog()
        }

        binding.cardRestartModem.setOnClickListener {
            if (!isOntTr069Connected) {
                Toast.makeText(context, "Modem belum terdeteksi aktif di TR-069 untuk restart langsung.", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            showRestartModemDialog()
        }

        binding.cardSpeedtest.setOnClickListener {
            showInteractiveSpeedtestDialog()
        }

        binding.cardReportTicket.setOnClickListener {
            startActivity(Intent(context, CreateTicketActivity::class.java))
        }


        binding.cardTopupWallet.setOnClickListener {
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, CustomerTopupFragment())
                .addToBackStack(null).commit()
        }
    }

    private fun showChangeSsidDialog() {
        val context = context ?: return
        val currentSsid = cleanValue(binding.tvOntSsid.text.toString())
            ?.takeUnless { it.contains("belum terbaca", true) || it.contains("Tidak Terhubung", true) }
        val defaultSsid = currentSsid ?: ""

        val input = EditText(context).apply {
            hint = "Nama WiFi (SSID) Baru"
            setText(defaultSsid)
            selectAll()
            setTextColor(ContextCompat.getColor(context, R.color.text_white))
            setHintTextColor(ContextCompat.getColor(context, R.color.text_hint))
            setBackgroundColor(ContextCompat.getColor(context, R.color.card_dark))
            setPadding(40, 30, 40, 30)
            textSize = 15f
        }

        val container = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(50, 20, 50, 20)
            addView(input)
        }

        AlertDialog.Builder(context)
            .setTitle(" Ubah Nama WiFi (SSID)")
            .setMessage("Nama WiFi saat ini: " + (currentSsid?.let { "\"$it\"" } ?: "belum terbaca") + "\n\nSilakan ubah nama WiFi baru di bawah lalu simpan. Tombol ini HANYA akan mengubah nama SSID tanpa mengubah kata sandi.")
            .setView(container)
            .setPositiveButton(" Simpan Nama WiFi Saja") { _, _ ->
                val newSsid = input.text.toString().trim()
                if (newSsid.length < 2) {
                    Toast.makeText(context, "Nama WiFi minimal 2 karakter", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                doChangeSsid(newSsid)
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun showChangePasswordDialog() {
        val context = context ?: return

        val input = EditText(context).apply {
            hint = "Sandi WiFi Baru (Min. 8 Karakter)"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setTextColor(ContextCompat.getColor(context, R.color.text_white))
            setHintTextColor(ContextCompat.getColor(context, R.color.text_hint))
            setBackgroundColor(ContextCompat.getColor(context, R.color.card_dark))
            setPadding(40, 30, 40, 30)
            textSize = 15f
        }

        val container = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(50, 20, 50, 20)
            addView(input)
        }

        AlertDialog.Builder(context)
            .setTitle(" Ubah Sandi WiFi (Password)")
            .setMessage("Masukkan kata sandi baru untuk modem rumah Anda (minimal 8 karakter). Tombol ini HANYA akan menyimpan perubahan Sandi WiFi.")
            .setView(container)
            .setPositiveButton(" Simpan Sandi WiFi Saja") { _, _ ->
                val newPass = input.text.toString().trim()
                if (newPass.length < 8) {
                    Toast.makeText(context, "Kata sandi minimal 8 karakter", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                doChangePassword(newPass)
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun doChangeSsid(newSsid: String) {
        val act = activity ?: return
        Toast.makeText(act, "Mengirim perintah ubah Nama WiFi ke modem...", Toast.LENGTH_SHORT).show()
        lifecycleScope.launch {
            try {
                val res = ApiClient.getService().changeWifiSsid(mapOf("ssid" to newSsid))
                val ok = res.isSuccessful && res.body()?.success == true
                if (ok) binding.tvOntSsid.text = newSsid
                showCommandResult(
                    act, ok, "✅ Nama WiFi Berhasil Diubah",
                    if (ok) cleanValue(res.body()?.message) ?: "Nama WiFi berhasil diubah menjadi: $newSsid"
                    else cleanValue(res.body()?.message)
                        ?: "Server menolak perintah ubah Nama WiFi (HTTP ${res.code()}). Nama WiFi TIDAK berubah."
                )
            } catch (e: Exception) {
                showCommandResult(act, false, "",
                    "Perintah ubah Nama WiFi gagal terkirim (${e.message ?: "koneksi gagal"}). Nama WiFi TIDAK berubah, coba lagi saat koneksi normal.")
            }
        }
    }

    private fun doChangePassword(newPass: String) {
        val act = activity ?: return
        Toast.makeText(act, "Mengirim perintah ubah Sandi WiFi ke modem...", Toast.LENGTH_SHORT).show()
        lifecycleScope.launch {
            try {
                val res = ApiClient.getService().changeWifiPassword(mapOf("newPassword" to newPass))
                val ok = res.isSuccessful && res.body()?.success == true
                showCommandResult(
                    act, ok, "✅ Sandi WiFi Berhasil Diubah",
                    if (ok) cleanValue(res.body()?.message) ?: "Sandi WiFi berhasil diperbarui."
                    else cleanValue(res.body()?.message)
                        ?: "Server menolak perintah ubah Sandi WiFi (HTTP ${res.code()}). Sandi WiFi TIDAK berubah."
                )
            } catch (e: Exception) {
                showCommandResult(act, false, "",
                    "Perintah ubah Sandi WiFi gagal terkirim (${e.message ?: "koneksi gagal"}). Sandi WiFi TIDAK berubah, coba lagi saat koneksi normal.")
            }
        }
    }

    private fun showRestartModemDialog() {
        val context = context ?: return
        AlertDialog.Builder(context)
            .setTitle(" Konfirmasi Restart Modem")
            .setMessage("Modem ONT rumah Anda akan dimatikan dan dinyalakan ulang melalui server TR-069. Koneksi internet akan terputus selama 1-2 menit. Lanjutkan?")
            .setPositiveButton("Ya, Restart Sekarang") { _, _ ->
                doRestartModem()
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun doRestartModem() {
        val act = activity ?: return
        Toast.makeText(act, "Mengirim perintah restart ke modem...", Toast.LENGTH_SHORT).show()
        lifecycleScope.launch {
            try {
                val res = ApiClient.getService().rebootModem()
                val ok = res.isSuccessful && res.body()?.success == true
                showCommandResult(
                    act, ok, "✅ Perintah Restart Terkirim",
                    if (ok) cleanValue(res.body()?.message) ?: "Modem sedang melakukan reboot."
                    else cleanValue(res.body()?.message)
                        ?: "Server menolak perintah restart (HTTP ${res.code()}). Modem TIDAK di-restart."
                )
            } catch (e: Exception) {
                showCommandResult(act, false, "",
                    "Perintah restart gagal terkirim (${e.message ?: "koneksi gagal"}). Modem TIDAK di-restart, coba lagi saat koneksi normal.")
            }
        }
    }

    private fun showInteractiveSpeedtestDialog() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val context = context ?: return

        val container = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(50, 30, 50, 30)
            setBackgroundColor(ContextCompat.getColor(context, R.color.card_dark))
        }

        val tvStatus = TextView(context).apply {
            text = " Mengukur latensi ke server GobesNet..."
            setTextColor(ContextCompat.getColor(context, R.color.accent))
            textSize = 14f
        }

        val tvPing = TextView(context).apply {
            text = "Latency: -- ms"
            setTextColor(ContextCompat.getColor(context, R.color.text_white))
            textSize = 16f
            setPadding(0, 15, 0, 0)
        }

        val tvSpeedResult = TextView(context).apply {
            text = "Kecepatan: menunggu hasil ping..."
            setTextColor(ContextCompat.getColor(context, R.color.warning))
            textSize = 16f
            setPadding(0, 10, 0, 0)
        }

        container.addView(tvStatus)
        container.addView(tvPing)
        container.addView(tvSpeedResult)

        AlertDialog.Builder(context)
            .setTitle(" Uji Kecepatan Internet")
            .setView(container)
            .setPositiveButton("Tutup", null)
            .show()

        viewLifecycleOwner.lifecycleScope.launch {
            val startPing = System.currentTimeMillis()
            val pingOk = withContext(Dispatchers.IO) {
                try {
                    val resp = ApiClient.getService().ping()
                    resp.isSuccessful
                } catch (_: Exception) { false }
            }
            val latency = System.currentTimeMillis() - startPing
            if (!pingOk) {
                tvPing.text = " Ping Latency: gagal diukur"
                tvSpeedResult.text = " Kecepatan: belum terbaca"
                tvStatus.text = " Tes gagal: server tidak menjawab. Periksa koneksi lalu coba lagi."
                return@launch
            }
            tvPing.text = " Ping Latency: " + latency + " ms (ke server billing)"
            // Aplikasi belum punya endpoint unduh/unggah speedtest resmi,
            // jadi angka Mbps TIDAK dikarang dari ping.
            tvSpeedResult.text = " Kecepatan unduh/unggah: belum terbaca di aplikasi"
            tvStatus.text = " Tes selesai: latensi terukur nyata di atas."
        }
    }

    private fun fetchDashboardData() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        binding.swipeRefresh.isRefreshing = true

        viewLifecycleOwner.lifecycleScope.launch {
            try {
                val res = ApiClient.getService().getDashboard()
                if (res.isSuccessful && res.body()?.success == true) {
                    val data = res.body()?.data
                    if (data != null) {
                        data.isp?.name?.let { ispName ->
                            if (ispName.isNotBlank()) {
                                CustomerApplication.sessionManager.saveIspName(ispName)
                            }
                        }
                        data.isp?.phone?.let { phone ->
                            if (phone.isNotBlank()) {
                                CustomerApplication.sessionManager.saveAdminPhone(phone)
                            }
                        }
                        binding.tvCustomerName.text = net.gobes.billing.data.pref.SessionManager.cleanDisplayName(data.profile.name).ifBlank { "Nama belum terbaca" }
                        val statusRaw = data.profile.status.trim().lowercase()
                        binding.tvAccountStatus.text = when (statusRaw) {
                            "active", "aktif" -> "🟢 Layanan Aktif"
                            "suspended", "isolated", "terisolir" -> "🔴 Terisolir"
                            "ditangguhkan", "deferred" -> "🟡 Ditangguhkan"
                            else -> "⚪ Status belum terbaca"
                        }
                        binding.tvPackageName.text = cleanValue(data.packageInfo?.name) ?: "Paket belum terbaca"
                        binding.tvSpeed.text = cleanValue(data.packageInfo?.speed)
                            ?.let { "⚡ $it" } ?: "Kecepatan paket belum terbaca"

                        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID"))
                        binding.tvUnpaidCount.text = data.billing.unpaidCount.toString() + " Tagihan Belum Dibayar"
                        binding.tvTotalUnpaid.text = fmt.format(data.billing.totalUnpaidAmount)

                        val isIsolated = statusRaw in setOf("suspended", "isolated", "terisolir")
                        val hasUnpaid = data.billing.unpaidCount > 0

                        if (hasUnpaid) {
                            latestUnpaidInvoiceId = data.billing.latestUnpaidInvoice?.id ?: 0
                            binding.btnQuickPay.visibility = View.VISIBLE
                        } else {
                            binding.btnQuickPay.visibility = View.GONE
                            if (data.billing.totalUnpaidAmount <= 0.0) {
                                binding.tvTotalUnpaid.setTextColor(ContextCompat.getColor(requireContext(), R.color.success))
                                binding.tvTotalUnpaid.text = "Rp 0 (Lunas)"
                            }
                            // Jumlah 0 tetapi nominal > 0 = data server tidak
                            // konsisten; nominal nyata tetap ditampilkan.
                        }

                        if (isIsolated) {
                            binding.cardIsolationAlert.visibility = View.VISIBLE
                            binding.tvIsolationTitle.text = "🚨 STATUS LAYANAN: TERISOLIR"
                            binding.tvIsolationMessage.text = "Koneksi internet dinonaktifkan sementara karena tagihan belum dilunasi. Segera bayar via QRIS untuk membuka isolir secara instan."
                        } else if (hasUnpaid) {
                            binding.cardIsolationAlert.visibility = View.VISIBLE
                            binding.tvIsolationTitle.text = "⚠️ PERINGATAN TAGIHAN JATUH TEMPO"
                            binding.tvIsolationMessage.text = "Anda memiliki ${data.billing.unpaidCount} tagihan belum dibayar. Bayar sekarang via QRIS agar internet Anda tetap lancar."
                        } else {
                            binding.cardIsolationAlert.visibility = View.GONE
                        }

                        if (data.ont != null) {
                            binding.layoutOnt.visibility = View.VISIBLE
                            val custName = data.profile.name
                            val isConnected = data.ont.tr069Connected && data.ont.available
                            isOntTr069Connected = isConnected

                            if (isConnected) {
                                if (data.ont.online) {
                                    binding.tvOntStatusBadge.text = "🟢 MODEM TERHUBUNG"
                                    binding.tvOntStatusBadge.setTextColor(android.graphics.Color.WHITE)
                                    binding.tvOntStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#16A34A"))
                                } else {
                                    binding.tvOntStatusBadge.text = "🔴 MODEM TERPUTUS"
                                    binding.tvOntStatusBadge.setTextColor(android.graphics.Color.WHITE)
                                    binding.tvOntStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#DC2626"))
                                }
                                binding.tvOntSsid.text = cleanValue(data.ont.ssid) ?: "SSID belum terbaca"
                                binding.tvOntModel.text = cleanValue(data.ont.model) ?: "Model belum terbaca"
                                val rx = cleanValue(data.ont.rxPower)
                                binding.tvOntRxPower.text = rx ?: "Belum terbaca"
                                binding.tvOntUptime.text = cleanValue(data.ont.uptime) ?: "Belum terbaca"
                                binding.tvOntPppoe.text = cleanValue(data.ont.pppoeUsername)
                                    ?: cleanValue(data.profile.pppoeUsername) ?: "Belum terbaca"
                                binding.tvOntIp.text = cleanValue(data.ont.ip) ?: "Belum terbaca"

                                binding.cardChangeSsid.alpha = 1.0f
                                binding.cardChangePassword.alpha = 1.0f
                                binding.cardRestartModem.alpha = 1.0f
                            } else {
                                binding.tvOntStatusBadge.text = "⚠️ MODEM BELUM TERHUBUNG"
                                binding.tvOntStatusBadge.setTextColor(android.graphics.Color.WHITE)
                                binding.tvOntStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#D97706"))
                                binding.tvOntSsid.text = "Belum terbaca"
                                binding.tvOntModel.text = "Belum terbaca"
                                binding.tvOntRxPower.text = "Belum terbaca"
                                binding.tvOntUptime.text = "Belum terbaca"
                                binding.tvOntPppoe.text = cleanValue(data.profile.pppoeUsername) ?: "Belum terbaca"
                                binding.tvOntIp.text = "Belum terbaca"

                                binding.cardChangeSsid.alpha = 0.45f
                                binding.cardChangePassword.alpha = 0.45f
                                binding.cardRestartModem.alpha = 0.45f
                            }
                        } else {
                            isOntTr069Connected = false
                            binding.tvOntStatusBadge.text = "⚠️ MODEM BELUM TERBACA"
                            binding.tvOntSsid.text = "Belum terbaca"
                            binding.tvOntModel.text = "Belum terbaca"
                            binding.tvOntRxPower.text = "Belum terbaca"
                            binding.tvOntUptime.text = "Belum terbaca"
                            binding.tvOntPppoe.text = cleanValue(data.profile.pppoeUsername) ?: "Belum terbaca"
                            binding.tvOntIp.text = "Belum terbaca"
                            binding.cardChangeSsid.alpha = 0.45f
                            binding.cardChangePassword.alpha = 0.45f
                            binding.cardRestartModem.alpha = 0.45f
                        }
                    } else {
                        fallbackDefaultValues()
                    }
                } else {
                    fallbackDefaultValues()
                }
            } catch (e: Exception) {
                fallbackDefaultValues()
            } finally {
                if (_binding != null) binding.swipeRefresh.isRefreshing = false
            }
        }
    }

    /** Server tidak menjawab: semua status jujur belum terbaca, BUKAN aktif/lunas. */
    private fun fallbackDefaultValues() {
        val name = CustomerApplication.sessionManager.getCustomerName()
        val displayName = if (name.isNotBlank()) name else "Pelanggan"
        binding.tvCustomerName.text = displayName
        binding.tvAccountStatus.text = "⚪ Status belum terbaca (server tidak menjawab)"
        binding.tvPackageName.text = "Paket belum terbaca"
        binding.tvSpeed.text = "Kecepatan paket belum terbaca"
        binding.tvTotalUnpaid.text = "Belum terbaca"
        binding.tvUnpaidCount.text = "Tagihan belum terbaca — tarik untuk muat ulang"
        binding.btnQuickPay.visibility = View.GONE
        binding.cardIsolationAlert.visibility = View.GONE
        latestUnpaidInvoiceId = 0

        // Nonaktifkan TR-069 saat fallback / offline
        isOntTr069Connected = false
        binding.tvOntStatusBadge.text = "⚠️ MODEM BELUM TERBACA"
        binding.tvOntStatusBadge.setTextColor(android.graphics.Color.WHITE)
        binding.tvOntStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#D97706"))
        binding.tvOntSsid.text = "Belum terbaca"
        binding.tvOntModel.text = "Belum terbaca"
        binding.tvOntRxPower.text = "Belum terbaca"
        binding.tvOntUptime.text = "Belum terbaca"
        binding.tvOntPppoe.text = "Belum terbaca"
        binding.tvOntIp.text = "Belum terbaca"

        binding.cardChangeSsid.alpha = 0.45f
        binding.cardChangePassword.alpha = 0.45f
        binding.cardRestartModem.alpha = 0.45f
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

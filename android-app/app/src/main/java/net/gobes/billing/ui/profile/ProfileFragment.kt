package net.gobes.billing.ui.profile

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Toast
import android.provider.Settings
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.databinding.FragmentProfileBinding
import net.gobes.billing.ui.login.LoginActivity
import net.gobes.billing.ui.server.ServerConfigActivity
import net.gobes.billing.util.AppUpdateHelper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class ProfileFragment : Fragment() {
    private var _binding: FragmentProfileBinding? = null
    private val binding get() = _binding!!

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        _binding = FragmentProfileBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        // Audit38 S1: banner pemeliharaan juga di layar ini
        // (admin/kasir saja; peran lain tidak fetch/polling).
        net.gobes.billing.ui.admin.MaintenanceBanner.attach(this)
        val session = CustomerApplication.sessionManager

        binding.tvProfileSubtitle.text = "Profil " + session.getPortalDisplayName() + " • v" + net.gobes.billing.BuildConfig.VERSION_NAME +
            " (" + net.gobes.billing.BuildConfig.VERSION_CODE + ")"
        binding.tvCustomerName.text = session.getCustomerName()
            .ifBlank { session.getPortalDisplayName() }
        refreshPhoneLabel()
        // Nomor WA admin root tidak ikut respons login server lama:
        // ambil dari /api/customer/ping (companyPhone/adminPhone server).
        if (session.getCustomerPhone().isBlank() && session.getAdminPhone().isBlank())
            fetchAdminPhoneFromServer()
        binding.tvServerUrl.text = "Server: " +
            session.getServerBaseUrl().ifBlank { "belum dikonfigurasi" }
        binding.btnWhatsappCs.text = "💬 Hubungi Admin via WhatsApp"
        binding.btnChangeServer.text = "🔄 Ganti Server / Portal"
        binding.btnLogout.text = "🚪 Keluar Akun"
        binding.tvFooterVersion.text = "GobesNet Billing v" +
            net.gobes.billing.BuildConfig.VERSION_NAME + " (" +
            net.gobes.billing.BuildConfig.VERSION_CODE + ") • Created by Cyber 004"

        // Pemilih tema untuk semua peran (admin/teknisi/seller/kasir/pelanggan).
        binding.themePickerContainer.removeAllViews()
        binding.themePickerContainer.addView(
            net.gobes.billing.util.ThemeManager.buildPicker(requireContext(), { picked ->
                net.gobes.billing.util.ThemeManager.setMode(requireContext(), picked)
                (activity as? net.gobes.billing.ui.main.MainActivity)?.onThemePicked()
                    ?: activity?.recreate()
            }, { scale ->
                net.gobes.billing.util.ThemeManager.setFontScale(requireContext(), scale)
                (activity as? net.gobes.billing.ui.main.MainActivity)?.onFontPicked()
                    ?: activity?.recreate()
            })
        )

        // Riwayat notifikasi lokal + badge dibersihkan saat halaman dibuka.
        try {
            val role = session.getPortalType()
            binding.tvNotificationStatus.text =
                net.gobes.billing.service.NotificationPolicy.historyText(requireContext(), role)
            net.gobes.billing.service.NotificationPolicy.clearUnread(requireContext(), role)
        } catch (_: Exception) {}

        val staff = net.gobes.billing.service.NotificationForegroundService
            .isStaffRole(session.getPortalType())
        binding.cardNotificationSound.visibility = if (staff) View.VISIBLE else View.GONE
        if (staff) {
            refreshNotificationStatus()
            // Saklar suara per akun: Kasir/Seller/Kolektor bisa
            // mematikan suara; popup tetap tampil senyap.
            // Teknisi (Imam 31 Des): saklar dicabut, suara
            // notifikasi jam kerja wajib NYALA tanpa kecuali.
            if (session.isTech()) {
                binding.switchNotificationSound.isChecked = true
                binding.switchNotificationSound.isEnabled = false
                binding.switchNotificationSound.text =
                    "Suara notifikasi teknisi: WAJIB NYALA jam kerja 07.00-21.00"
            } else {
            binding.switchNotificationSound.isChecked =
                net.gobes.billing.service.NotificationPolicy.isSoundEnabled(requireContext())
            binding.switchNotificationSound.text =
                if (binding.switchNotificationSound.isChecked)
                    "Suara notifikasi: NYALA" else "Suara notifikasi: MATI"
            binding.switchNotificationSound.setOnCheckedChangeListener { _, checked ->
                net.gobes.billing.service.NotificationPolicy
                    .setSoundEnabled(requireContext(), checked)
                binding.switchNotificationSound.text =
                    if (checked) "Suara notifikasi: NYALA" else "Suara notifikasi: MATI"
                Toast.makeText(requireContext(),
                    if (checked) "Suara notifikasi dinyalakan."
                    else "Suara notifikasi dimatikan. Popup tetap tampil tanpa bunyi.",
                    Toast.LENGTH_SHORT).show()
            }
            }
            val criticalRole = session.isAdmin() || session.isTech()
            binding.btnTestSound.text =
                if (criticalRole) "Tes Notifikasi & Suara Kritis" else "Tes Suara Pembayaran"
            binding.btnTestSound.setOnClickListener {
                if (!criticalRole) {
                    net.gobes.billing.service.SoundboxSpeakerHelper.speak(
                        requireContext(), "Tes suara pembayaran GobesNet berhasil.")
                } else {
                    val ctx = requireContext()
                    val intent = Intent(ctx, net.gobes.billing.ui.main.MainActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
                    }
                    intent.data = net.gobes.billing.service.NotificationPolicy.notifIntentData(
                        net.gobes.billing.service.NotificationPolicy.NS_TEST_CRITICAL, "test")
                    val pending = android.app.PendingIntent.getActivity(ctx,
                        net.gobes.billing.service.NotificationPolicy.notificationId(
                            net.gobes.billing.service.NotificationPolicy.NS_TEST_CRITICAL, 1), intent,
                        android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE)
                    // Izin notifikasi Android 13+: minta bila belum ada,
                    // tetapi tes suara tetap jalan jalur alarm.
                    if (android.os.Build.VERSION.SDK_INT >= 33 &&
                        !net.gobes.billing.service.NotificationPolicy.hasNotificationPermission(ctx)) {
                        try {
                            requestPermissions(
                                arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 4405)
                        } catch (_: Exception) {}
                    }
                    val msg = net.gobes.billing.service.NotificationPolicy.showTestCritical(ctx, pending)
                    Toast.makeText(ctx, msg, Toast.LENGTH_LONG).show()
                    refreshNotificationStatus()
                }
            }
            binding.btnDndAccess.setOnClickListener {
                val granted = net.gobes.billing.service.NotificationPolicy.hasDndAccess(requireContext())
                if (!net.gobes.billing.service.NotificationPolicy.openDndSettings(requireContext()))
                    Toast.makeText(context, "Buka Pengaturan HP, lalu izinkan Akses Jangan Ganggu untuk GobesNet.", Toast.LENGTH_LONG).show()
                else if (granted)
                    Toast.makeText(context, "Akses Jangan Ganggu sudah DIBERIKAN. Halaman pengaturan dibuka hanya bila ingin mengubahnya.", Toast.LENGTH_LONG).show()
            }
            binding.btnFullScreenAccess.setOnClickListener {
                // Jujur: sudah diizinkan / Android <14 otomatis = pesan
                // jelas, bukan toast membingungkan; Android 14+ belum
                // diizinkan = buka pengaturan USE_FULL_SCREEN_INTENT.
                val msg = net.gobes.billing.service.NotificationPolicy.fullScreenButtonMessage(requireContext())
                if (msg.isNotBlank())
                    Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
            }
        }

        // Audit 26 #6: tombol nonaktif selama cek/unduh update
        // berjalan (guard AppUpdateHelper juga menolak proses
        // kedua), aktif lagi sesudah cek selesai.
        binding.btnCheckUpdate.isEnabled = !AppUpdateHelper.isBusy()
        binding.btnCheckUpdate.setOnClickListener {
            val act = activity ?: return@setOnClickListener
            binding.btnCheckUpdate.isEnabled = false
            AppUpdateHelper.checkForUpdate(act, showToastIfLatest = true) {
                if (_binding != null) {
                    binding.btnCheckUpdate.isEnabled =
                        !AppUpdateHelper.isBusy()
                }
            }
        }

        binding.btnChangeServer.setOnClickListener {
            startActivity(Intent(context, ServerConfigActivity::class.java))
        }

        binding.btnWhatsappCs.setOnClickListener {
            val phone = session.getFormattedAdminPhone()
            if (phone.isNotBlank()) {
                val url = "https://wa.me/" + phone + "?text=" + Uri.encode(waAdminGreeting(session))
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                } catch (_: Exception) {
                    Toast.makeText(context, "Tidak dapat membuka aplikasi WhatsApp.", Toast.LENGTH_SHORT).show()
                }
            } else {
                val act = activity ?: return@setOnClickListener
                val base = session.getServerBaseUrl().removeSuffix("/")
                viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
                    var livePhone = ""
                    try {
                        val client = OkHttpClient.Builder().connectTimeout(4, TimeUnit.SECONDS).build()
                        val req = Request.Builder().url("$base/api/customer/ping").build()
                        val resp = client.newCall(req).execute()
                        val body = resp.body?.string()
                        if (!body.isNullOrBlank()) {
                            val json = JSONObject(body)
                            livePhone = net.gobes.billing.util.JsonRows.clean(json, "companyPhone").ifBlank { net.gobes.billing.util.JsonRows.clean(json, "adminPhone") }
                        }
                    } catch (_: Exception) {}

                    withContext(Dispatchers.Main) {
                        if (livePhone.isNotBlank()) {
                            session.saveAdminPhone(livePhone)
                            val formatted = session.formatWhatsappNumber(livePhone)
                            val url = "https://wa.me/" + formatted + "?text=" + Uri.encode(waAdminGreeting(session))
                            try {
                                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                            } catch (_: Exception) {
                                Toast.makeText(act, "Tidak dapat membuka aplikasi WhatsApp.", Toast.LENGTH_SHORT).show()
                            }
                        } else {
                            Toast.makeText(act, "Nomor WA admin belum diisi di pengaturan server.", Toast.LENGTH_LONG).show()
                        }
                    }
                }
            }
        }

        binding.btnLogout.setOnClickListener {
            androidx.appcompat.app.AlertDialog.Builder(requireContext())
                .setTitle("🚪 Konfirmasi Keluar")
                .setMessage("Keluar dari akun " + session.getPortalDisplayName() +
                    " (" + session.getCustomerName().ifBlank { "pengguna" } + ")? " +
                    "Antrean saat terputus akun ini tetap tersimpan di perangkat dan hanya " +
                    "terkirim bila akun yang sama masuk lagi.")
                .setPositiveButton("Ya, Keluar") { _, _ ->
                    try { net.gobes.billing.service.TechLocationService.stop(requireContext()) } catch (_: Exception) {}
                    try { net.gobes.billing.service.NotificationForegroundService.stop(requireContext()) } catch (_: Exception) {}
                    session.logout()
                    val intent = Intent(context, LoginActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                    }
                    startActivity(intent)
                    activity?.finish()
                }
                .setNegativeButton("Batal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        }
    }

    /** Sapaan WA ke admin sesuai peran; teknisi bukan "pelanggan". */
    private fun waAdminGreeting(
        session: net.gobes.billing.data.pref.SessionManager
    ): String {
        val name = session.getCustomerName().ifBlank { "pengguna" }
        val roleLabel = when (session.getPortalType()) {
            net.gobes.billing.data.pref.SessionManager.PORTAL_TECH ->
                "teknisi"
            net.gobes.billing.data.pref.SessionManager.PORTAL_ADMIN ->
                "admin"
            net.gobes.billing.data.pref.SessionManager.PORTAL_CASHIER ->
                "kasir"
            net.gobes.billing.data.pref.SessionManager.PORTAL_AGENT ->
                "seller"
            net.gobes.billing.data.pref.SessionManager.PORTAL_COLLECTOR ->
                "kolektor"
            else -> "pelanggan"
        }
        return "Halo Admin, saya $roleLabel $name"
    }

    override fun onResume() {
        super.onResume()
        if (_binding != null) {
            binding.btnCheckUpdate.isEnabled =
                !AppUpdateHelper.isBusy()
            // Kembali dari Pengaturan HP: status DND/popup/izin dan nomor
            // WA harus langsung sinkron, bukan menunggu halaman dibuka ulang.
            refreshPhoneLabel()
            refreshNotificationStatus()
            binding.root.post {
                if (_binding != null) { refreshPhoneLabel(); refreshNotificationStatus() }
            }
        }
    }

    /** Nomor tampil: nomor akun; untuk admin root yang respons loginnya
     *  tanpa phone, pakai nomor WA admin dari server (ping). Jujur bila kosong. */
    private fun refreshPhoneLabel() {
        if (_binding == null) return
        val session = CustomerApplication.sessionManager
        val phone = session.getCustomerPhone().trim()
            .ifBlank { session.getAdminPhone().trim() }
        binding.tvCustomerPhone.text = phone.ifBlank {
            if (session.isAdmin()) "Nomor WA admin belum diisi di pengaturan server"
            else "Nomor WA belum terbaca dari server"
        }
    }

    private fun fetchAdminPhoneFromServer() {
        val session = CustomerApplication.sessionManager
        val base = session.getServerBaseUrl().removeSuffix("/")
        if (base.isBlank()) return
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            var livePhone = ""
            try {
                val client = OkHttpClient.Builder().connectTimeout(4, TimeUnit.SECONDS).build()
                val req = Request.Builder().url("$base/api/customer/ping").build()
                client.newCall(req).execute().use { resp ->
                    val body = resp.body?.string()
                    if (resp.isSuccessful && !body.isNullOrBlank()) {
                        val json = JSONObject(body)
                        livePhone = net.gobes.billing.util.JsonRows.clean(json, "companyPhone").ifBlank { net.gobes.billing.util.JsonRows.clean(json, "adminPhone") }
                    }
                }
            } catch (_: Exception) {}
            if (livePhone.isNotBlank()) session.saveAdminPhone(livePhone)
            withContext(Dispatchers.Main) { refreshPhoneLabel() }
        }
    }

    private fun refreshNotificationStatus() {
        val session = CustomerApplication.sessionManager
        if (!net.gobes.billing.service.NotificationForegroundService
                .isStaffRole(session.getPortalType())) return
        val background = if (net.gobes.billing.service.NotificationForegroundService.isRunning)
            "Layanan latar AKTIF: popup/suara hidup saat aplikasi ditutup dan sesudah HP mulai ulang."
        else "Layanan latar belum aktif; buka aplikasi sekali lagi atau izinkan notifikasi/baterai."
        if (!(session.isAdmin() || session.isTech())) {
            val scopeText = when (session.getPortalType()) {
                net.gobes.billing.data.pref.SessionManager.PORTAL_CASHIER ->
                    "Kasir hanya notifikasi pembayaran/tagihan/setoran/top-up."
                net.gobes.billing.data.pref.SessionManager.PORTAL_AGENT ->
                    "Seller hanya voucher/saldo/top-up/PPPoE/stok miliknya."
                else -> "Kolektor hanya setoran/pembayaran miliknya."
            }
            binding.tvNotificationStatus.text = scopeText +
                " Jam tenang 21.00-06.00 WIB popup ditunda sampai pagi.\n" + background
            binding.btnDndAccess.visibility = View.GONE
            binding.btnFullScreenAccess.visibility = View.GONE
        } else {
            net.gobes.billing.service.NotificationPolicy.ensureChannels(requireContext())
            binding.tvNotificationStatus.text =
                (if (session.isAdmin()) "Admin menerima semua notifikasi; popup+bunyi hanya kritis, info lain badge/riwayat."
                 else "Teknisi menerima tugas/tiket/absen/darurat/gangguan tanpa nominal.") +
                " Jam tenang 21.00-06.00 WIB, kritis tetap bunyi.\n" + background + "\n" +
                net.gobes.billing.service.NotificationPolicy.statusText(requireContext())
            binding.btnDndAccess.visibility = View.VISIBLE
            binding.btnDndAccess.text = if (net.gobes.billing.service.NotificationPolicy.hasDndAccess(requireContext()))
                "Pengaturan Izin Jangan Ganggu: DIBERIKAN" else "Pengaturan Izin Jangan Ganggu: BELUM DIBERIKAN"
            binding.btnFullScreenAccess.visibility = View.VISIBLE
            binding.btnFullScreenAccess.text = if (net.gobes.billing.service.NotificationPolicy.canUseFullScreenIntent(requireContext()))
                "Popup Layar Penuh Kritis: DIIZINKAN" else "Pengaturan Popup Layar Penuh Kritis: BELUM DIIZINKAN"
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

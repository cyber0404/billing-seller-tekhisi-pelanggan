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
        val session = CustomerApplication.sessionManager

        binding.tvCustomerName.text = session.getCustomerName()
        binding.tvCustomerPhone.text = session.getCustomerPhone()
        binding.tvServerUrl.text = "Server: " + session.getServerBaseUrl()

        val staff = session.isAdmin() || session.isTech() || session.isCashier()
        binding.cardNotificationSound.visibility = if (staff) View.VISIBLE else View.GONE
        if (staff) {
            val dnd = net.gobes.billing.service.NotificationPolicy.hasDndAccess(requireContext())
            binding.tvNotificationStatus.text = when {
                session.isCashier() -> "Kasir hanya menerima notifikasi pembayaran. Jam tenang 22.00-06.00 tanpa bunyi."
                dnd -> "Admin/Teknisi menerima semua notifikasi. Kritis bunyi keras dan diizinkan menembus Jangan Ganggu."
                else -> "Admin/Teknisi menerima semua notifikasi. Kritis bunyi keras menembus jam tenang aplikasi; untuk menembus Jangan Ganggu, beri izin di bawah."
            }
            binding.btnDndAccess.visibility =
                if (!session.isCashier() && !dnd) View.VISIBLE else View.GONE
            binding.btnTestSound.text =
                if (session.isCashier()) "Tes Suara Pembayaran" else "Tes Suara Kritis"
            binding.btnTestSound.setOnClickListener {
                if (session.isCashier()) {
                    net.gobes.billing.service.SoundboxSpeakerHelper.speak(
                        requireContext(), "Tes suara pembayaran GobesNet berhasil.")
                } else {
                    net.gobes.billing.service.NotificationPolicy.ensureChannels(requireContext())
                    net.gobes.billing.service.SoundboxSpeakerHelper.speak(
                        requireContext(),
                        "Tes suara kritis GobesNet. Peringatan keamanan akan terdengar seperti ini.",
                        critical = true)
                }
            }
            binding.btnDndAccess.setOnClickListener {
                try {
                    startActivity(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS))
                } catch (_: Exception) {
                    Toast.makeText(context, "Buka Pengaturan HP, lalu izinkan Akses Jangan Ganggu untuk GobesNet.", Toast.LENGTH_LONG).show()
                }
            }
        }

        binding.btnCheckUpdate.setOnClickListener {
            val act = activity ?: return@setOnClickListener
            AppUpdateHelper.checkForUpdate(act, showToastIfLatest = true)
        }

        binding.btnChangeServer.setOnClickListener {
            startActivity(Intent(context, ServerConfigActivity::class.java))
        }

        binding.btnWhatsappCs.setOnClickListener {
            val phone = session.getFormattedAdminPhone()
            if (phone.isNotBlank()) {
                val url = "https://wa.me/" + phone + "?text=Halo%20Admin%20saya%20pelanggan%20" + Uri.encode(session.getCustomerName())
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                } catch (_: Exception) {
                    Toast.makeText(context, "Tidak dapat membuka aplikasi WhatsApp.", Toast.LENGTH_SHORT).show()
                }
            } else {
                val act = activity ?: return@setOnClickListener
                val base = session.getServerBaseUrl().removeSuffix("/")
                lifecycleScope.launch(Dispatchers.IO) {
                    var livePhone = ""
                    try {
                        val client = OkHttpClient.Builder().connectTimeout(4, TimeUnit.SECONDS).build()
                        val req = Request.Builder().url("$base/api/customer/ping").build()
                        val resp = client.newCall(req).execute()
                        val body = resp.body?.string()
                        if (!body.isNullOrBlank()) {
                            val json = JSONObject(body)
                            livePhone = json.optString("companyPhone", json.optString("adminPhone", ""))
                        }
                    } catch (_: Exception) {}

                    withContext(Dispatchers.Main) {
                        if (livePhone.isNotBlank()) {
                            session.saveAdminPhone(livePhone)
                            val formatted = session.formatWhatsappNumber(livePhone)
                            val url = "https://wa.me/" + formatted + "?text=Halo%20Admin%20saya%20pelanggan%20" + Uri.encode(session.getCustomerName())
                            try {
                                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                            } catch (_: Exception) {
                                Toast.makeText(act, "Tidak dapat membuka aplikasi WhatsApp.", Toast.LENGTH_SHORT).show()
                            }
                        } else {
                            Toast.makeText(act, "Nomor WhatsApp admin belum dikonfigurasi di server.", Toast.LENGTH_LONG).show()
                        }
                    }
                }
            }
        }

        binding.btnLogout.setOnClickListener {
            session.logout()
            val intent = Intent(context, LoginActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
            }
            startActivity(intent)
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

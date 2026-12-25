package net.gobes.billing.ui.tech

import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.databinding.FragmentTechOltBinding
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
import net.gobes.billing.util.setPaddingDp

class TechOltFragment : Fragment() {
    private var _binding: FragmentTechOltBinding? = null
    private val binding get() = _binding!!

    private fun httpClient() = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private fun getBaseUrl(): String {
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (base.endsWith("/")) base.dropLast(1) else base
    }

    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    private fun readBoundedBody(resp: okhttp3.Response): String? {
        val body = resp.body ?: return null
        return body.byteStream().use { input ->
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(8192); var total = 0
            while (true) {
                val n = input.read(buf); if (n < 0) break
                total += n; if (total > 2_097_152) return@use null
                out.write(buf, 0, n)
            }
            out.toString("UTF-8")
        }
    }

    private fun stableRequestId(key: String): String {
        val prefs = requireContext().getSharedPreferences("tech_olt_req", android.content.Context.MODE_PRIVATE)
        val k = CustomerApplication.sessionManager.accountScopeKey() + "_" + key
        return prefs.getString(k, null)?.takeIf { it.isNotBlank() } ?: run {
            val id = java.util.UUID.randomUUID().toString()
            prefs.edit().putString(k, id).commit(); id
        }
    }
    private fun clearRequestId(key: String) {
        try { requireContext().getSharedPreferences("tech_olt_req", android.content.Context.MODE_PRIVATE)
            .edit().remove(CustomerApplication.sessionManager.accountScopeKey() + "_" + key).commit() } catch (_: Exception) {}
    }


    override fun onCreateView(
        inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?
    ): View {
        _binding = FragmentTechOltBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        // Audit38 S1: banner pemeliharaan juga di layar ini
        // (admin/kasir saja; peran lain tidak fetch/polling).
        net.gobes.billing.ui.admin.MaintenanceBanner.attach(this)

        binding.swipeRefresh.setOnRefreshListener { fetchOlts() }

        binding.btnSendReboot.setOnClickListener {
            val target = binding.etRebootTarget.text.toString().trim()
            if (target.length > 128 || target.any { it.code < 32 }) {
                Toast.makeText(context, "Target mulai ulang tidak sah (terlalu panjang/karakter kontrol).", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            if (target.isBlank()) {
                Toast.makeText(context, "Masukkan PPPoE Nama pengguna atau No. HP pelanggan", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            AlertDialog.Builder(requireContext())
                .setTitle("🔄 Konfirmasi Mulai Ulang Jarak Jauh")
                .setMessage("Kirim perintah mulai ulang modem ONT untuk pelanggan '$target'?")
                .setPositiveButton("Ya, Mulai ulang") { _, _ ->
                    sendRebootCommand(target)
                }
                .setNegativeButton("Batal", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        }

        fetchOlts()
    }

    private val rebootInFlight = mutableSetOf<String>()
    private fun sendRebootCommand(target: String) {
        if (!rebootInFlight.add(target)) {
            Toast.makeText(context, "Mulai ulang target ini sedang dikirim, tunggu sebentar.", Toast.LENGTH_SHORT).show()
            return
        }
        binding.btnSendReboot.isEnabled = false
        binding.btnSendReboot.text = "Mengirim Perintah Mulai ulang..."

        val reqKey = "reboot_$target"
        val clientRequestId = stableRequestId(reqKey)
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        viewLifecycleOwner.lifecycleScope.launch {
            val url = "$baseSnapshot/api/customer/app/tech/tr069/device/reboot"
            val jsonBody = JSONObject().apply {
                put("tag", target)
                put("clientRequestId", clientRequestId)
            }.toString()

            val respStr = withContext(Dispatchers.IO) {
                try {
                    val body = jsonBody.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer $tokenSnapshot")
                        .post(body).build()
                    httpClient().newCall(req).execute().use { resp ->
                        resp.code to readBoundedBody(resp)
                    }
                } catch (_: Exception) { null }
            }

            rebootInFlight.remove(target)
            if (_binding == null ||
                CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot) return@launch
            binding.btnSendReboot.isEnabled = true
            binding.btnSendReboot.text = "Kirim Perintah Mulai ulang"

            if (respStr?.second != null) {
                try {
                    val json = JSONObject(respStr.second!!)
                    val echoTag = net.gobes.billing.util.JsonRows.clean(json, "tag")
                        .ifBlank { net.gobes.billing.util.JsonRows.clean(json.optJSONObject("data"), "tag") }
                    val ok = net.gobes.billing.util.JsonRows.httpSuccess(respStr.first, json) &&
                        (echoTag.isBlank() || echoTag == target)
                    if (ok) clearRequestId(reqKey)
                    val msg = net.gobes.billing.util.JsonRows.clean(json, "message")
                        .ifBlank { if (ok) "Perintah mulai ulang diterima server."
                            else "Server menolak perintah mulai ulang." }
                    AlertDialog.Builder(requireContext())
                        .setTitle(if (ok) "✅ Perintah Berhasil Dikirim" else "⚠️ Mulai ulang Gagal")
                        .setMessage(msg)
                        .setPositiveButton("OK", null)
                        .show()
                        .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                    if (ok) binding.etRebootTarget.text.clear()
                } catch (_: Exception) {
                    // Jawaban tidak terbaca BUKAN bukti terkirim.
                    Toast.makeText(context, "Jawaban server tidak terbaca, mulai ulang belum tentu terkirim. Periksa modem lalu coba lagi bila perlu.", Toast.LENGTH_LONG).show()
                }
            } else {
                Toast.makeText(context, "Gagal mengirim mulai ulang. Pastikan perangkat terhubung di TR-069.", Toast.LENGTH_LONG).show()
            }
        }
    }

    private var fetchSeq = 0
    private fun fetchOlts() {
        if (view == null) return
        val seq = ++fetchSeq
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val url = "$baseSnapshot/api/customer/app/tech/olts"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer $tokenSnapshot")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) readBoundedBody(resp) else null
                } catch (_: Exception) { null }
            }

            if (_binding == null || seq != fetchSeq || view == null ||
                CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot)
                return@launch
            binding.swipeRefresh.isRefreshing = false

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (!net.gobes.billing.util.JsonRows.successTrue(json)) {
                        renderOltError(net.gobes.billing.util.JsonRows
                            .clean(json, "message").ifBlank {
                                "Server menolak memuat daftar OLT." })
                    } else {
                        val oltArr = json.optJSONArray("data")
                        if (oltArr == null) renderOltError("Daftar OLT belum terbaca dari server — ini bukan berarti tidak ada OLT.")
                        else renderOlts(oltArr)
                    }
                } catch (_: Exception) {
                    renderOltError("Jawaban server OLT tidak terbaca.")
                }
            } else {
                renderOltError("Daftar OLT gagal dimuat. Periksa koneksi lalu tarik ke bawah.")
            }
        }
    }

    private fun renderOltError(message: String) {
        if (_binding == null) return
        val container = binding.layoutOltList
        container.removeAllViews()
        container.addView(TextView(context).apply {
            text = "⚠️ $message"
            setTextColor(resources.getColor(R.color.text_muted, null))
            setPaddingDp(10, 10, 10, 10)
        })
    }

    private fun renderOlts(arr: JSONArray) {
        val container = binding.layoutOltList
        container.removeAllViews()

        if (arr.length() == 0) {
            val tv = TextView(context).apply {
                text = "Belum ada OLT yang terkonfigurasi pada server."
                setTextColor(resources.getColor(R.color.text_muted, null))
                setPaddingDp(10, 10, 10, 10)
            }
            container.addView(tv)
            return
        }

        val (oltRows, oltSkipped) = net.gobes.billing.util.JsonRows.objects(arr)
        if (oltSkipped > 0) container.addView(TextView(context).apply {
            text = if (oltRows.isEmpty())
                "⚠️ $oltSkipped baris OLT belum terbaca dari server; ini bukan berarti tidak ada OLT."
                else "⚠️ $oltSkipped baris OLT belum terbaca dan tidak ditampilkan."
            setTextColor(resources.getColor(R.color.text_muted, null))
            setPaddingDp(10, 10, 10, 10)
        })
        val seenOltIds = mutableSetOf<Int>()
        var shownOlt = 0
        for (obj in oltRows) {
            val oltId = net.gobes.billing.util.JsonRows.strictId(obj, "id") ?: 0
            if (oltId > 0 && !seenOltIds.add(oltId)) continue
            shownOlt++
            val name = net.gobes.billing.util.JsonRows.clean(obj, "name").ifBlank { "OLT (nama belum terbaca)" }
            val brand = net.gobes.billing.util.JsonRows.clean(obj, "brand")
                .uppercase().ifEmpty { "merek belum terbaca" }
            // API admin/olts tidak melaporkan jumlah PON/status live;
            // tampilkan apa adanya, jangan dikarang.
            val ponCount = net.gobes.billing.util.JsonRows.strictCountInt(obj, "pon_count")
            val status = when (net.gobes.billing.util.JsonRows.activeFlag(obj, "is_active")) {
                true -> "terdaftar aktif"
                false -> "nonaktif"
                null -> "status belum terbaca"
            }

            val card = CardView(requireContext()).apply {
                radius = dpPxF(12f)
                setCardBackgroundColor(0xFF132742.toInt())
                cardElevation = dpPxF(3f)
                layoutParams = ViewGroup.MarginLayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = (8 * resources.displayMetrics.density).toInt()
                }
            }

            val inner = android.widget.LinearLayout(context).apply {
                orientation = android.widget.LinearLayout.VERTICAL
                setPaddingDp(24, 32, 24, 32)
            }

            val tvTitle = TextView(context).apply {
                text = "📶 $name ($brand)"
                setTextColor(0xFFFFFFFF.toInt())
                textSize = 14f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
            }

            val tvDetail = TextView(context).apply {
                text = "📡 OLT" + (ponCount?.takeIf { it > 0 }?.let { " | PON Port: $it" } ?: " | PON Port: belum terbaca") + " | Status: $status"
                setTextColor(0xFF38BDF8.toInt())
                textSize = 11f
                setPaddingDp(0, 6, 0, 0)
            }

            inner.addView(tvTitle)
            inner.addView(tvDetail)
            card.addView(inner)
            container.addView(card)
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

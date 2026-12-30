package net.gobes.billing.ui.tech

import android.os.Bundle
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.databinding.FragmentTechTr069Binding
import net.gobes.billing.databinding.ItemTechOnuBinding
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
import net.gobes.billing.util.setPaddingDp

class TechTr069Fragment : Fragment() {
    private var _binding: FragmentTechTr069Binding? = null
    private val binding get() = _binding!!

    private var loadSeq = 0
    private var allOnus = mutableListOf<JSONObject>()
    // ACS offline / muat gagal: daftar lama = data terakhir (basi),
    // tombol perintah mati; kosong bukan berarti ONU 0.
    private var dataStale = false
    private var acsOffline = false
    private lateinit var adapter: OnuAdapter
    // Audit35 S4: meta pagination/partial dari server (defensif).
    // Batas server 1000: daftar diterima belum tentu total lengkap.
    private var currentPage = 1
    private var totalPages: Long? = null
    private var hasMorePage = false
    private var pageLimit: Long? = null
    private var nextPageButton: Button? = null

    // v188: GET teknisi fallback LAN/ZeroTier -> www sama cek
    // absensi; POST non-idempoten tidak diulang.
    private fun httpClient() = OkHttpClient.Builder()
        .addInterceptor(net.gobes.billing.data.pref.WwwFallback
            .interceptor { req -> req.method == "GET" })
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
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
    private fun strictStr(obj: JSONObject?, key: String): String =
        net.gobes.billing.util.JsonRows.clean(obj, key)


    override fun onCreateView(
        inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?
    ): View {
        _binding = FragmentTechTr069Binding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        // v188: layar kerja teknisi terkunci sebelum absen
        // masuk hari ini, dari pintu mana pun dibuka.
        if ((activity as? net.gobes.billing.ui.main.MainActivity)
                ?.guardTechAttendancePublic() == false) return
        super.onViewCreated(view, savedInstanceState)
        // Audit38 S1: banner pemeliharaan juga di layar ini
        // (admin/kasir saja; peran lain tidak fetch/polling).
        net.gobes.billing.ui.admin.MaintenanceBanner.attach(this)

        adapter = OnuAdapter(
            onChangeSsid = { onu -> showChangeSsidDialog(onu) },
            onChangePassword = { onu -> showChangePasswordDialog(onu) },
            onReboot = { onu -> showRebootConfirmDialog(onu) }
        )

        binding.rvOnus.layoutManager = LinearLayoutManager(requireContext())
        binding.rvOnus.adapter = adapter
        binding.rvOnus.itemAnimator = null
        binding.rvOnus.setHasFixedSize(false)

        binding.btnOpenOnuMap.setOnClickListener {
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, net.gobes.billing.ui.map.NetworkMapFragment.newInstance("pppoe"))
                .addToBackStack(null)
                .commit()
        }
        binding.btnOpenVoucherMap.setOnClickListener {
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, net.gobes.billing.ui.map.NetworkMapFragment.newInstance("voucher"))
                .addToBackStack(null)
                .commit()
        }

        binding.swipeRefresh.setOnRefreshListener {
            loadTr069Devices(page = 1, append = false)
        }
        // Tombol halaman berikutnya dibuat programatik (layout
        // tidak diubah); hanya tampil bila meta API menyatakan
        // masih ada halaman berikutnya.
        nextPageButton = Button(requireContext()).apply {
            text = "Muat halaman berikutnya"
            textSize = 14f
            isAllCaps = false
            minHeight = net.gobes.billing.util.dpPx(52)
            visibility = View.GONE
            setOnClickListener {
                if (hasMorePage) loadTr069Devices(page = currentPage + 1, append = true)
            }
        }
        (binding.tvTr069Summary.parent as? LinearLayout)?.let { parent ->
            parent.addView(nextPageButton, parent.indexOfChild(binding.tvTr069Summary) + 1)
        }

        binding.etSearchOnu.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                filterList(s.toString())
            }
            override fun afterTextChanged(s: Editable?) {}
        })

        loadTr069Devices()
    }

    private fun loadTr069Devices(page: Int = 1, append: Boolean = false) {
        val seq = ++loadSeq
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                // Parameter page/limit hanya dikirim untuk halaman
                // berikutnya (tombol hanya tampil bila meta API
                // mendukung pagination); muat pertama persis lama.
                val url = if (append) {
                    val limitParam = pageLimit?.takeIf { it > 0 }
                        ?.let { "&limit=$it" } ?: ""
                    "$baseSnapshot/api/customer/app/tech/tr069/devices?page=$page$limitParam"
                } else "$baseSnapshot/api/customer/app/tech/tr069/devices"
                val req = Request.Builder()
                    .url(url)
                    .addHeader("Authorization", "Bearer $tokenSnapshot")
                    .build()
                val resp = httpClient().newCall(req).execute()
                val body = readBoundedBody(resp) ?: ""
                val json = JSONObject(body)

                withContext(Dispatchers.Main) {
                    if (_binding == null || seq != loadSeq ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot) return@withContext
                    binding.swipeRefresh.isRefreshing = false
                    val serverMessage = strictStr(json, "message")
                    // ACS offline bisa datang sebagai success+data[]
                    // (server lama) atau success=false; keduanya BUKAN
                    // bukti ONU 0. acsOffline tegas dari server, pesan
                    // offline/timeout + data kosong sebagai cadangan.
                    val acsOfflineNow =
                        net.gobes.billing.util.JsonRows.strictBoolean(json, "acsOffline") == true ||
                        (json.optJSONArray("data")?.length() == 0 &&
                            (serverMessage.contains("offline", true) ||
                                serverMessage.contains("timeout", true)))
                    if (acsOfflineNow) {
                        acsOffline = true
                        dataStale = allOnus.isNotEmpty()
                        binding.tvTr069Summary.text =
                            "⚠️ ACS belum terhubung (terputus): jumlah ONU belum diketahui, bukan 0." +
                            (if (serverMessage.isNotBlank()) " $serverMessage" else "") +
                            (if (dataStale)
                                " Menampilkan data terakhir; tombol SSID/sandi/mulai ulang dimatikan."
                             else " Daftar kosong ini bukan berarti ONU 0.") +
                            " Tarik ke bawah untuk muat ulang."
                        filterList(binding.etSearchOnu.text.toString())
                    } else if (resp.isSuccessful &&
                        net.gobes.billing.util.JsonRows.successTrue(json)) {
                        acsOffline = false
                        dataStale = false
                        val arr = json.optJSONArray("data")
                            ?: throw Exception("daftar ONU belum terbaca")
                        val (rows, skipped) = net.gobes.billing.util.JsonRows.objects(arr)
                        if (!append) allOnus.clear()
                        val seenTags = allOnus.map {
                            strictStr(it, "tag").ifBlank { strictStr(it, "id") }
                        }.filter { it.isNotBlank() }.toMutableSet()
                        var duplicateRows = 0
                        for (obj in rows) {
                            val rowTag = strictStr(obj, "tag")
                                .ifBlank { strictStr(obj, "id") }
                            if (rowTag.isNotBlank() && !seenTags.add(rowTag)) {
                                duplicateRows++; continue
                            }
                            allOnus.add(obj)
                        }
                        currentPage = page
                        binding.tvTr069Summary.text = buildSummary(json, skipped, duplicateRows)
                        updateNextPageButton(json)
                        filterList(binding.etSearchOnu.text.toString())
                    } else {
                        acsOffline = false
                        dataStale = allOnus.isNotEmpty()
                        binding.tvTr069Summary.text =
                            serverMessage.ifBlank { "Gagal memuat perangkat TR-069." } +
                            (if (dataStale)
                                " Menampilkan data terakhir; tombol SSID/sandi/mulai ulang dimatikan."
                             else " Jumlah ONU belum diketahui, bukan 0.") +
                            " Tarik ke bawah untuk muat ulang."
                        filterList(binding.etSearchOnu.text.toString())
                    }
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    if (_binding == null || seq != loadSeq ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot) return@withContext
                    binding.swipeRefresh.isRefreshing = false
                    dataStale = allOnus.isNotEmpty()
                    binding.tvTr069Summary.text =
                        "Koneksi TR-069 gagal." +
                        (if (dataStale)
                            " Menampilkan data terakhir; tombol SSID/sandi/mulai ulang dimatikan."
                         else " Jumlah ONU belum diketahui, bukan 0.") +
                        " Periksa jaringan lalu tarik ke bawah untuk muat ulang."
                    filterList(binding.etSearchOnu.text.toString())
                }
            }
        }
    }

    /** Objek meta defensif: meta/pagination/root. */
    private fun metaObject(json: JSONObject): JSONObject? =
        json.optJSONObject("meta") ?: json.optJSONObject("pagination") ?: json

    private fun failedServerCount(json: JSONObject): Int {
        for (src in listOf(metaObject(json), json)) {
            if (src == null) continue
            val arr = src.optJSONArray("failedServers")
            if (arr != null) return arr.length()
            val n = net.gobes.billing.util.JsonRows.strictCountInt(src, "failedServers")
                ?: net.gobes.billing.util.JsonRows.strictCountInt(src, "failedServerCount")
            if (n != null) return n
            if (net.gobes.billing.util.JsonRows.strictBoolean(src, "failedServers") == true)
                return 1
        }
        return 0
    }

    private fun partialFlag(json: JSONObject): Boolean {
        for (src in listOf(metaObject(json), json)) {
            if (src == null) continue
            if (net.gobes.billing.util.JsonRows.strictBoolean(src, "partial") == true)
                return true
            if (net.gobes.billing.util.JsonRows.strictBoolean(src, "truncated") == true)
                return true
        }
        return false
    }

    /**
     * Ringkasan jujur Audit35 S4: "Total ONU" hanya bila meta
     * membuktikan lengkap (truncated=false / total <= diterima,
     * tanpa partial/failedServers). Selain itu "ONU diterima"
     * + label sebagian pageLabel (batas server 1000 dikenal).
     */
    private fun buildSummary(json: JSONObject, skipped: Int, duplicateRows: Int): String {
        var onlineCount = 0
        var unknownStatus = 0
        for (obj in allOnus) {
            val st = strictStr(obj, "status").lowercase()
            if (st == "online") onlineCount++
            else if (st != "offline") unknownStatus++
        }
        if (allOnus.isEmpty() && skipped > 0) {
            return "⚠️ Jumlah ONU belum diketahui, bukan 0: $skipped baris ONU belum terbaca dan tidak ditampilkan. Tarik ke bawah untuk muat ulang."
        }
        val meta = net.gobes.billing.util.JsonRows.pageMeta(json)
        val failed = failedServerCount(json)
        val partial = partialFlag(json) || failed > 0
        val provenComplete = !partial &&
            ((meta?.total != null && meta.total <= allOnus.size) ||
                meta?.truncated == false)
        val head = if (provenComplete)
            "Total ONU TR-069: ${allOnus.size}"
        else
            "ONU diterima: ${allOnus.size} (belum tentu total lengkap)"
        val pageNote = net.gobes.billing.util.JsonRows.pageLabel(
            allOnus.size, meta, knownLimit = 1000)
        return head + " | 🟢 Terhubung: $onlineCount" +
            (if (unknownStatus > 0) " | status belum terbaca: $unknownStatus" else "") +
            (if (skipped > 0) " | ⚠️ $skipped baris ONU belum terbaca dan tidak ditampilkan" else "") +
            (if (duplicateRows > 0) " | $duplicateRows baris dobel tidak ditampilkan" else "") +
            (if (pageNote != null) "\n⚠️ $pageNote" else "") +
            (if (partial && pageNote == null)
                "\n⚠️ Daftar sebagian dari server; pencarian hanya di daftar yang diterima."
             else if (partial)
                " Pencarian hanya di daftar yang diterima."
             else "") +
            (if (failed > 0)
                "\n⚠️ $failed server ACS gagal dibaca; ONU dari server itu tidak ikut daftar ini."
             else "")
    }

    /** Tombol pagination hanya bila meta API mendukungnya. */
    private fun updateNextPageButton(json: JSONObject) {
        val metaObj = metaObject(json)
        val meta = net.gobes.billing.util.JsonRows.pageMeta(json)
        pageLimit = meta?.limit
        totalPages = metaObj?.let {
            net.gobes.billing.util.JsonRows.strictCount(it, "totalPages")
                ?: net.gobes.billing.util.JsonRows.strictCount(it, "pages")
        }
        val hasMoreFlag = listOf(metaObj, json).any { src ->
            src != null &&
                (net.gobes.billing.util.JsonRows.strictBoolean(src, "hasMore") == true ||
                    net.gobes.billing.util.JsonRows.strictBoolean(src, "hasNext") == true ||
                    net.gobes.billing.util.JsonRows.strictCount(src, "nextPage") != null)
        }
        hasMorePage = hasMoreFlag ||
            (totalPages != null && currentPage < totalPages!!) ||
            (meta?.total != null && meta.total > allOnus.size &&
                (metaObj?.has("page") == true || metaObj?.has("totalPages") == true))
        nextPageButton?.apply {
            visibility = if (hasMorePage) View.VISIBLE else View.GONE
            text = if (totalPages != null)
                "Muat halaman berikutnya (halaman $currentPage dari $totalPages)"
            else "Muat halaman berikutnya"
        }
    }

    private fun filterList(query: String) {
        val q = query.trim().lowercase()
        val filtered = if (q.isEmpty()) {
            allOnus
        } else {
            allOnus.filter {
                strictStr(it, "customerName").lowercase().contains(q) ||
                strictStr(it, "pppoeUsername").lowercase().contains(q) ||
                strictStr(it, "serialNumber").lowercase().contains(q) ||
                strictStr(it, "ssid").lowercase().contains(q) ||
                strictStr(it, "customerPhone").lowercase().contains(q) ||
                strictStr(it, "model").lowercase().contains(q) ||
                strictStr(it, "manufacturer").lowercase().contains(q)
            }
        }
        adapter.submitList(filtered,
            actionsEnabled = !dataStale && !acsOffline, stale = dataStale)
    }

    private fun commandBlocked(onu: JSONObject): Boolean {
        if (dataStale || acsOffline) {
            Toast.makeText(requireContext(),
                "Data terakhir/ACS terputus; muat ulang dulu sebelum mengirim perintah.",
                Toast.LENGTH_LONG).show(); return true
        }
        if (strictStr(onu, "status").lowercase() != "online") {
            Toast.makeText(requireContext(),
                "Modem bukan terhubung; perintah SSID/sandi/mulai ulang dimatikan.",
                Toast.LENGTH_LONG).show(); return true
        }
        return false
    }

    private fun showChangeSsidDialog(onu: JSONObject) {
        if (commandBlocked(onu)) return
        val ctx = requireContext()
        if (strictStr(onu, "tag").ifBlank { strictStr(onu, "id") }.isBlank()) {
            Toast.makeText(ctx, "Tag modem belum terbaca, SSID tidak bisa diubah.", Toast.LENGTH_LONG).show(); return
        }
        val tag = strictStr(onu, "tag").ifBlank { strictStr(onu, "id") }
        val currentSsid = strictStr(onu, "ssid")
        val custName = strictStr(onu, "customerName").ifBlank { "Nama belum terbaca" }

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 20, 24, 20)
        }

        val etSsid = EditText(ctx).apply {
            hint = "Nama WiFi (SSID) Baru"
            setText(if (currentSsid != "-" && currentSsid.isNotEmpty()) currentSsid else "")
        }

        layout.addView(TextView(ctx).apply {
            text = "Pelanggan: $custName\nMasukkan nama SSID WiFi baru yang diinginkan:"
            setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
        })
        layout.addView(etSsid)

        AlertDialog.Builder(ctx)
            .setTitle("📡 Ubah Nama WiFi (SSID)")
            .setView(layout)
            .setPositiveButton("Simpan ke ONU") { _, _ ->
                val newSsid = etSsid.text.toString().trim()
                if (newSsid.isEmpty() || newSsid.toByteArray(Charsets.UTF_8).size > 32 ||
                    newSsid.any { it.code < 32 }) {
                    Toast.makeText(ctx, "SSID wajib 1-32 byte tanpa karakter kontrol", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                executeChangeSsid(tag, newSsid)
            }
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                        val newSsid = etSsid.text.toString().trim()
                        if (newSsid.isEmpty() || newSsid.toByteArray(Charsets.UTF_8).size > 32 ||
                            newSsid.any { it.code < 32 }) {
                            Toast.makeText(ctx, "SSID wajib 1-32 byte tanpa karakter kontrol", Toast.LENGTH_SHORT).show()
                        } else { dialog.dismiss(); executeChangeSsid(tag, newSsid) }
                    }
                }
                dialog.show()
            }
    }

    private val inFlight = mutableSetOf<String>()
    private fun executeChangeSsid(tag: String, newSsid: String) {
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        if (!inFlight.add("ssid_$tag")) { Toast.makeText(requireContext(), "Perintah sebelumnya masih berjalan", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "$baseSnapshot/api/customer/app/tech/tr069/device/ssid"
                val payload = JSONObject().apply {
                    put("tag", tag)
                    put("ssid", newSsid)
                }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder()
                    .url(url)
                    .addHeader("Authorization", "Bearer $tokenSnapshot")
                    .post(body)
                    .build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(readBoundedBody(resp) ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("ssid_$tag")
                    if (_binding == null ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot)
                        return@withContext
                    val echo = resJson.optJSONObject("data")
                    val echoOk = strictStr(echo, "tag") == tag &&
                        strictStr(echo, "action") == "ssid" &&
                        strictStr(echo, "ssid") == newSsid
                    val ok = resp.isSuccessful &&
                        net.gobes.billing.util.JsonRows.successTrue(resJson) && echoOk
                    // Audit 30: pesan server termasuk sukses
                    // sebagian per band wajib sampai ke teknisi.
                    Toast.makeText(requireContext(), net.gobes.billing.util.JsonRows.serverToastText(strictStr(resJson, "message"), "").takeIf { it.isNotEmpty() } ?: if (ok) "SSID diperbarui" else "SSID belum terbukti berubah; muat ulang perangkat.", Toast.LENGTH_LONG).show()
                    if (ok) loadTr069Devices()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.remove("ssid_$tag")
                    if (_binding == null ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot)
                        return@withContext
                    Toast.makeText(requireContext(), "Gagal terhubung ke server. SSID belum tentu berubah.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun showChangePasswordDialog(onu: JSONObject) {
        if (commandBlocked(onu)) return
        val ctx = requireContext()
        if (strictStr(onu, "tag").ifBlank { strictStr(onu, "id") }.isBlank()) {
            Toast.makeText(ctx, "Tag modem belum terbaca, sandi tidak bisa diubah.", Toast.LENGTH_LONG).show(); return
        }
        val tag = strictStr(onu, "tag").ifBlank { strictStr(onu, "id") }
        val custName = strictStr(onu, "customerName").ifBlank { "Nama belum terbaca" }

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 20, 24, 20)
        }

        val etPass = EditText(ctx).apply {
            hint = "Kata sandi WiFi Baru (min. 8 karakter)"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }

        layout.addView(TextView(ctx).apply {
            text = "Pelanggan: $custName\nMasukkan kata sandi WiFi baru untuk modem:"
            setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
        })
        layout.addView(etPass)

        AlertDialog.Builder(ctx)
            .setTitle("🔑 Ubah Sandi WiFi")
            .setView(layout)
            .setPositiveButton("Simpan ke ONU") { _, _ ->
                // Audit 29 #7: spasi awal/akhir dibuang dulu
                // (sama kanonis server/modem/WA), baru dihitung.
                val newPass = etPass.text.toString().trim()
                if (newPass.length !in 8..63) {
                    Toast.makeText(ctx, "Kata sandi wajib 8-63 karakter (spasi di awal/akhir tidak dihitung)", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                executeChangePassword(tag, newPass)
            }
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                        val newPass = etPass.text.toString().trim()
                        if (newPass.length !in 8..63) {
                            Toast.makeText(ctx, "Kata sandi wajib 8-63 karakter (spasi di awal/akhir tidak dihitung)", Toast.LENGTH_SHORT).show()
                        } else { dialog.dismiss(); executeChangePassword(tag, newPass) }
                    }
                }
                dialog.show()
            }
    }

    private fun executeChangePassword(tag: String, newPass: String) {
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        if (!inFlight.add("pass_$tag")) { Toast.makeText(requireContext(), "Perintah sebelumnya masih berjalan", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "$baseSnapshot/api/customer/app/tech/tr069/device/password"
                val payload = JSONObject().apply {
                    put("tag", tag)
                    put("password", newPass)
                }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder()
                    .url(url)
                    .addHeader("Authorization", "Bearer $tokenSnapshot")
                    .post(body)
                    .build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(readBoundedBody(resp) ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("pass_$tag")
                    if (_binding == null ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot)
                        return@withContext
                    val echo = resJson.optJSONObject("data")
                    val ok = resp.isSuccessful &&
                        net.gobes.billing.util.JsonRows.successTrue(resJson) &&
                        strictStr(echo, "tag") == tag &&
                        strictStr(echo, "action") == "password"
                    Toast.makeText(requireContext(), net.gobes.billing.util.JsonRows.serverToastText(strictStr(resJson, "message"), "").takeIf { it.isNotEmpty() } ?: if (ok) "Kata sandi diperbarui" else "Kata sandi belum terbukti berubah; muat ulang perangkat.", Toast.LENGTH_LONG).show()
                    if (ok) loadTr069Devices()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.remove("pass_$tag")
                    if (_binding == null ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot)
                        return@withContext
                    Toast.makeText(requireContext(), "Gagal terhubung ke server. Kata sandi belum tentu berubah.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun showRebootConfirmDialog(onu: JSONObject) {
        if (commandBlocked(onu)) return
        if (strictStr(onu, "tag").ifBlank { strictStr(onu, "id") }.isBlank()) {
            Toast.makeText(requireContext(), "Tag modem belum terbaca, mulai ulang tidak bisa dikirim.", Toast.LENGTH_LONG).show(); return
        }
        val tag = strictStr(onu, "tag").ifBlank { strictStr(onu, "id") }
        val custName = strictStr(onu, "customerName").ifBlank { "Nama belum terbaca" }
        val sn = strictStr(onu, "serialNumber").ifBlank { "belum terbaca" }

        AlertDialog.Builder(requireContext())
            .setTitle("🔄 Mulai ulang Modem ONT")
            .setMessage("Kirim perintah mulai ulang/mulai ulang ke modem ONU '$custName' (SN: $sn) via TR-069?")
            .setPositiveButton("Mulai ulang Sekarang") { _, _ ->
                executeReboot(tag)
            }
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener {
                    net.gobes.billing.util.ThemeManager.styleDialog(dialog) }
                dialog.show()
            }
    }

    private fun executeReboot(tag: String) {
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        if (!inFlight.add("reboot_$tag")) { Toast.makeText(requireContext(), "Perintah sebelumnya masih berjalan", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "$baseSnapshot/api/customer/app/tech/tr069/device/reboot"
                val payload = JSONObject().apply { put("tag", tag) }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder()
                    .url(url)
                    .addHeader("Authorization", "Bearer $tokenSnapshot")
                    .post(body)
                    .build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(readBoundedBody(resp) ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("reboot_$tag")
                    if (_binding == null ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot)
                        return@withContext
                    val echo = resJson.optJSONObject("data")
                    val ok = resp.isSuccessful &&
                        net.gobes.billing.util.JsonRows.successTrue(resJson) &&
                        strictStr(echo, "tag") == tag &&
                        strictStr(echo, "action") == "reboot"
                    Toast.makeText(requireContext(), if (ok) "Perintah mulai ulang diterima server" else net.gobes.billing.util.JsonRows.serverToastText(strictStr(resJson, "message"), "").takeIf { it.isNotEmpty() } ?: "Mulai ulang belum terbukti terkirim; periksa perangkat.", Toast.LENGTH_LONG).show()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.remove("reboot_$tag")
                    if (_binding == null ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot)
                        return@withContext
                    Toast.makeText(requireContext(), "Gagal terhubung ke server. Mulai ulang belum tentu terkirim.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }

    class OnuAdapter(
        private val onChangeSsid: (JSONObject) -> Unit,
        private val onChangePassword: (JSONObject) -> Unit,
        private val onReboot: (JSONObject) -> Unit
    ) : RecyclerView.Adapter<OnuAdapter.ViewHolder>() {

        private var items = listOf<JSONObject>()
        private var actionsEnabled = true
        private var stale = false

        fun submitList(newList: List<JSONObject>,
            actionsEnabled: Boolean = true, stale: Boolean = false) {
            items = newList
            this.actionsEnabled = actionsEnabled
            this.stale = stale
            notifyDataSetChanged()
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ViewHolder {
            val binding = ItemTechOnuBinding.inflate(LayoutInflater.from(parent.context), parent, false)
            return ViewHolder(binding)
        }

        override fun onBindViewHolder(holder: ViewHolder, position: Int) {
            holder.bind(items[position])
        }

        override fun getItemCount(): Int = items.size

        inner class ViewHolder(private val binding: ItemTechOnuBinding) : RecyclerView.ViewHolder(binding.root) {
            fun bind(item: JSONObject) {
                val ctx = itemView.context
                fun clean(key: String): String {
                    val v = net.gobes.billing.util.JsonRows.clean(item, key).trim()
                    return if (v.equals("null", true) || v == "-" ||
                        v.equals("N/A", true)) "" else v
                }
                val custName = clean("customerName").ifBlank { "Nama belum terbaca" }
                val pppoeUser = clean("pppoeUsername").ifBlank { "belum terbaca" }
                val phone = clean("customerPhone").ifBlank { "nomor belum terbaca" }
                val sn = clean("serialNumber").ifBlank { "belum terbaca" }
                // Placeholder generik server bukan model/pabrikan asli.
                fun deviceText(key: String): String {
                    val v = clean(key)
                    return if (v.lowercase() in setOf("", "0", "ont router",
                        "zte/huawei/fiberhome", "unknown")) "" else v
                }
                val model = listOf(deviceText("manufacturer"), deviceText("model"))
                    .filter { it.isNotBlank() }.distinct()
                    .joinToString(" ")
                    .ifBlank { "Model/pabrikan belum terbaca" }
                val status = clean("status").lowercase()
                val isOnline = status == "online"
                val rxPower = clean("rxPower").ifBlank { "belum terbaca" }
                val ssid = clean("ssid").ifBlank { "belum terbaca" }
                val ip = clean("pppoeIP").ifBlank { "belum terbaca" }
                val uptime = clean("uptime").ifBlank { "belum terbaca" }

                binding.tvOnuCustName.text = custName
                binding.tvOnuPppoeUser.text = "PPPoE: $pppoeUser  |  📞 $phone"
                binding.tvOnuModel.text = model
                binding.tvOnuSn.text = "SN: $sn"
                binding.tvOnuRxPower.text = "📉 Redaman: $rxPower"
                binding.tvOnuSsid.text = "WiFi: $ssid"
                binding.tvOnuIpUptime.text = "🌐 IP: $ip  |  ⏱️ $uptime"

                when {
                    stale && isOnline -> {
                        binding.tvOnuStatusBadge.text = "🟡 DATA TERAKHIR • SEBELUMNYA TERHUBUNG"
                        binding.tvOnuStatusBadge.setTextColor(android.graphics.Color.WHITE)
                        binding.tvOnuStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#B45309"))
                    }
                    stale && status == "offline" -> {
                        binding.tvOnuStatusBadge.text = "🟡 DATA TERAKHIR • SEBELUMNYA TERPUTUS"
                        binding.tvOnuStatusBadge.setTextColor(android.graphics.Color.WHITE)
                        binding.tvOnuStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#B45309"))
                    }
                    stale -> {
                        binding.tvOnuStatusBadge.text = "🟡 DATA TERAKHIR • STATUS BELUM TERBACA"
                        binding.tvOnuStatusBadge.setTextColor(android.graphics.Color.WHITE)
                        binding.tvOnuStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#B45309"))
                    }
                    isOnline -> {
                        binding.tvOnuStatusBadge.text = "🟢 TERHUBUNG"
                        binding.tvOnuStatusBadge.setTextColor(android.graphics.Color.WHITE)
                        binding.tvOnuStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#16A34A"))
                    }
                    status == "offline" -> {
                        binding.tvOnuStatusBadge.text = "🔴 TERPUTUS"
                        binding.tvOnuStatusBadge.setTextColor(android.graphics.Color.WHITE)
                        binding.tvOnuStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#DC2626"))
                    }
                    else -> {
                        binding.tvOnuStatusBadge.text = "❔ STATUS BELUM TERBACA"
                        binding.tvOnuStatusBadge.setTextColor(android.graphics.Color.WHITE)
                        binding.tvOnuStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#475569"))
                    }
                }

                val tagOk = clean("tag").ifBlank { clean("id") }.isNotBlank()
                // Perintah hanya untuk modem TERHUBUNG pada data segar;
                // terputus/belum terbaca/data terakhir = tombol mati.
                val canAct = tagOk && isOnline && actionsEnabled && !stale
                for (btn in listOf(binding.btnChangeSsid, binding.btnChangePassword, binding.btnRebootOnu)) {
                    btn.isEnabled = canAct
                    btn.alpha = 1f
                }
                binding.tvOnuSn.text = "SN: $sn" + when {
                    !tagOk -> " | tag modem belum terbaca"
                    stale -> " | data terakhir, muat ulang dulu"
                    !isOnline -> " | tombol mati: modem bukan terhubung"
                    else -> ""
                }
                binding.btnChangeSsid.setOnClickListener { onChangeSsid(item) }
                binding.btnChangePassword.setOnClickListener { onChangePassword(item) }
                binding.btnRebootOnu.setOnClickListener { onReboot(item) }
            }
        }
    }
}

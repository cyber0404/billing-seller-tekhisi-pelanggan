package net.gobes.billing.ui.tech

import android.content.Context
import android.os.Bundle
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Spinner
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
import net.gobes.billing.databinding.FragmentTechMikrotikBinding
import net.gobes.billing.databinding.ItemTechPppoeBinding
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

class TechMikrotikFragment : Fragment() {
    private var _binding: FragmentTechMikrotikBinding? = null
    private val binding get() = _binding!!

    private var allSecrets = mutableListOf<JSONObject>()
    private var profileList = mutableListOf<String>()
    private var secretsSeq = 0
    private var profilesSeq = 0
    private var routersSeq = 0
    private var secretsSkipped = 0
    private var routersSkipped = 0
    private var profilesSkipped = 0
    // Error/skipped PERSISTEN di ringkasan (bukan toast sesaat /
    // catch diam-diam): daftar sebagian tidak tampil seolah lengkap.
    private var secretsSummary = "Memuat data PPPoE dari MikroTik..."
    private var routersNotice = ""
    private var profilesNotice = ""
    private var secretsNotice = ""

    private fun renderMikrotikSummary() {
        if (_binding == null) return
        binding.tvMikrotikSummary.text = listOf(
            secretsSummary, routersNotice, profilesNotice, secretsNotice
        ).filter { it.isNotBlank() }.joinToString("\n")
    }
    private lateinit var adapter: PppoeAdapter

    // v188: GET teknisi fallback LAN/ZeroTier -> www sama cek
    // absensi; POST non-idempoten tidak diulang.
    private fun httpClient() = OkHttpClient.Builder()
        .addInterceptor(net.gobes.billing.data.pref.WwwFallback
            .interceptor { req -> req.method == "GET" })
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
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

    private var selectedRouterId: Long = 0L
    private var routerOptions = listOf<Pair<Long, String>>()
    private fun routerQuery(): String =
        if (selectedRouterId > 0) "?routerId=$selectedRouterId" else ""


    override fun onCreateView(
        inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?
    ): View {
        _binding = FragmentTechMikrotikBinding.inflate(inflater, container, false)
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

        // Tambah/edit/hapus secret khusus Admin. Teknisi hanya lihat
        // daftar + kick sesi aktif (tindakan lapangan yang aman).
        val canManage = CustomerApplication.sessionManager.isAdmin()
        adapter = PppoeAdapter(
            canManage = canManage,
            onEdit = { secret -> showEditPppoeDialog(secret) },
            onKick = { secret -> showKickConfirmDialog(secret) },
            onDelete = { secret -> showDeleteConfirmDialog(secret) }
        )
        binding.btnAddPppoe.visibility = if (canManage) View.VISIBLE else View.GONE

        binding.rvPppoe.layoutManager = LinearLayoutManager(requireContext())
        binding.rvPppoe.adapter = adapter
        binding.rvPppoe.itemAnimator = null
        binding.rvPppoe.setHasFixedSize(false)

        binding.swipeRefresh.setOnRefreshListener {
            loadRouters(); loadProfiles(); loadPppoeSecrets()
        }

        binding.btnAddPppoe.setOnClickListener {
            showAddPppoeDialog()
        }

        binding.etSearchPppoe.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                filterList(s.toString())
            }
            override fun afterTextChanged(s: Editable?) {}
        })

        binding.tvMikrotikSummary.setOnClickListener { showRouterPicker() }
        loadRouters()
        loadProfiles()
        loadPppoeSecrets()
    }

    private fun showRouterPicker() {
        if (routerOptions.isEmpty()) {
            Toast.makeText(requireContext(),
                "Daftar router belum terbaca. Tarik ke bawah untuk memuat ulang.",
                Toast.LENGTH_LONG).show(); return
        }
        val names = routerOptions.map { it.second }.toTypedArray()
        AlertDialog.Builder(requireContext())
            .setTitle("Pilih Router PPPoE")
            .setItems(names) { _, which ->
                selectedRouterId = routerOptions[which].first
                profileList.clear()
                loadProfiles(); loadPppoeSecrets()
            }
            .create().also { dialog ->
                dialog.setOnShowListener {
                    net.gobes.billing.util.ThemeManager.styleDialog(dialog) }
                dialog.show()
            }
    }

    private fun loadRouters() {
        if (view == null) return
        val seq = ++routersSeq
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val req = Request.Builder()
                    .url("$baseSnapshot/api/customer/app/tech/mikrotik/routers")
                    .addHeader("Authorization", "Bearer $tokenSnapshot").build()
                val resp = httpClient().newCall(req).execute()
                val json = JSONObject(readBoundedBody(resp) ?: "")
                withContext(Dispatchers.Main) {
                    if (_binding == null || seq != routersSeq ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot)
                        return@withContext
                    val arr = if (net.gobes.billing.util.JsonRows
                            .httpSuccess(resp.code, json))
                        json.optJSONArray("data") else null
                    if (arr == null) {
                        routersNotice = "⚠️ Daftar router gagal dimuat: " +
                            net.gobes.billing.util.JsonRows.clean(json, "message")
                                .ifBlank { "daftar router belum terbaca dari server" } +
                            ". Pilihan router belum diketahui, bukan berarti tidak ada router. Tarik ke bawah untuk muat ulang."
                        renderMikrotikSummary()
                        return@withContext
                    }
                    val (rows, skipped) = net.gobes.billing.util.JsonRows.objects(arr)
                    val opts = rows.mapNotNull { row ->
                        val id = net.gobes.billing.util.JsonRows.strictId(row, "id")
                            ?.toLong() ?: return@mapNotNull null
                        val name = net.gobes.billing.util.JsonRows.clean(row, "name")
                            .ifBlank { "Router #$id" }
                        id to name
                    }.distinctBy { it.first }
                    routersSkipped = skipped + (rows.size - opts.size)
                    routerOptions = opts
                    routersNotice = when {
                        routersSkipped > 0 && opts.isEmpty() ->
                            "⚠️ $routersSkipped baris router belum terbaca dan tidak ditampilkan; ini bukan berarti tidak ada router. Tarik ke bawah untuk muat ulang."
                        routersSkipped > 0 ->
                            "⚠️ $routersSkipped baris router belum terbaca/dobel dan tidak ditampilkan di pilihan router."
                        else -> ""
                    }
                    renderMikrotikSummary()
                }
            } catch (_: Exception) {
                withContext(Dispatchers.Main) {
                    if (_binding == null || seq != routersSeq ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot)
                        return@withContext
                    routersNotice = "⚠️ Daftar router gagal dimuat: koneksi ke server gagal. " +
                        "Pilihan router belum diketahui, bukan berarti tidak ada router. Tarik ke bawah untuk muat ulang."
                    renderMikrotikSummary()
                }
            }
        }
    }

    private fun loadProfiles() {
        if (view == null) return
        val seq = ++profilesSeq
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        val routerIdSnapshot = selectedRouterId
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "$baseSnapshot/api/customer/app/tech/mikrotik/profiles" +
                    if (routerIdSnapshot > 0) "?routerId=$routerIdSnapshot" else ""
                val req = Request.Builder()
                    .url(url)
                    .addHeader("Authorization", "Bearer $tokenSnapshot")
                    .build()
                val resp = httpClient().newCall(req).execute()
                val body = readBoundedBody(resp) ?: ""
                val json = JSONObject(body)
                withContext(Dispatchers.Main) {
                    if (_binding == null || seq != profilesSeq ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot ||
                        routerIdSnapshot != selectedRouterId)
                        return@withContext
                    val arr = if (net.gobes.billing.util.JsonRows
                            .httpSuccess(resp.code, json))
                        json.optJSONArray("data") else null
                    if (arr == null) {
                        profilesNotice = "⚠️ Daftar profil gagal dimuat: " +
                            net.gobes.billing.util.JsonRows.clean(json, "message")
                                .ifBlank { "daftar profil belum terbaca dari server" } +
                            (if (profileList.isNotEmpty())
                                ". Profil yang tampil data terakhir (basi)."
                             else ". Profil belum diketahui; tambah secret dimatikan sampai profil terbaca.") +
                            " Tarik ke bawah untuk muat ulang."
                        renderMikrotikSummary()
                        return@withContext
                    }
                    val (rows, skipped) = net.gobes.billing.util.JsonRows.objects(arr)
                    val names = rows.mapNotNull {
                        net.gobes.billing.util.JsonRows.clean(it, "name")
                            .takeIf { n -> n.isNotEmpty() } }.distinct()
                    profilesSkipped = skipped + (rows.size - names.size)
                    // "default" tidak dikarang bila server tidak
                    // mengirimnya; daftar kosong = belum terbaca.
                    profileList.clear(); profileList.addAll(names)
                    profilesNotice = when {
                        names.isEmpty() && profilesSkipped > 0 ->
                            "⚠️ $profilesSkipped baris profil belum terbaca dan tidak ditampilkan; profil belum diketahui, bukan berarti tidak ada profil. Tarik ke bawah untuk muat ulang."
                        names.isEmpty() ->
                            "⚠️ Daftar profil kosong dari server; profil belum diketahui. Tarik ke bawah untuk muat ulang."
                        profilesSkipped > 0 ->
                            "⚠️ $profilesSkipped baris profil belum terbaca/dobel dan tidak ditampilkan di pilihan profil."
                        else -> ""
                    }
                    renderMikrotikSummary()
                }
            } catch (_: Exception) {
                withContext(Dispatchers.Main) {
                    if (_binding == null || seq != profilesSeq ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot ||
                        routerIdSnapshot != selectedRouterId)
                        return@withContext
                    profilesNotice = "⚠️ Daftar profil gagal dimuat: koneksi ke server gagal." +
                        (if (profileList.isNotEmpty())
                            " Profil yang tampil data terakhir (basi)."
                         else " Profil belum diketahui; tambah secret dimatikan sampai profil terbaca.") +
                        " Tarik ke bawah untuk muat ulang."
                    renderMikrotikSummary()
                }
            }
        }
    }

    private fun loadPppoeSecrets() {
        if (view == null) return
        val seq = ++secretsSeq
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        val routerIdSnapshot = selectedRouterId
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "$baseSnapshot/api/customer/app/tech/mikrotik/secrets" + if (routerIdSnapshot > 0) "?routerId=$routerIdSnapshot" else ""
                val req = Request.Builder()
                    .url(url)
                    .addHeader("Authorization", "Bearer $tokenSnapshot")
                    .build()
                val resp = httpClient().newCall(req).execute()
                val body = readBoundedBody(resp) ?: ""
                val json = JSONObject(body)

                withContext(Dispatchers.Main) {
                    if (_binding == null || seq != secretsSeq || view == null ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot ||
                        routerIdSnapshot != selectedRouterId)
                        return@withContext
                    binding.swipeRefresh.isRefreshing = false
                    if (net.gobes.billing.util.JsonRows.httpSuccess(resp.code, json)) {
                        val arr = json.optJSONArray("data")
                            ?: throw Exception("daftar secret belum terbaca")
                        val (rows, skipped) = net.gobes.billing.util.JsonRows.objects(arr)
                        allSecrets.clear()
                        secretsSkipped = skipped
                        var activeCount = 0
                        var unknownCount = 0
                        var disconnectedCount = 0
                        for (obj in rows) {
                            allSecrets.add(obj)
                            // active hilang/rusak != Terputus.
                            when (net.gobes.billing.util.JsonRows
                                    .strictBoolean(obj, "active")) {
                                true -> activeCount++
                                false -> disconnectedCount++
                                null -> unknownCount++
                            }
                        }
                        val routerName = net.gobes.billing.util.JsonRows
                            .clean(json, "routerName").takeIf { it.isNotBlank() }
                        val pageNote = net.gobes.billing.util.JsonRows.pageLabel(
                            allSecrets.size,
                            net.gobes.billing.util.JsonRows.pageMeta(json))
                        secretsNotice = ""
                        secretsSummary =
                            (routerName?.let { "$it • " } ?: "") +
                            if (allSecrets.isEmpty() && skipped > 0)
                                "⚠️ Jumlah secret belum diketahui, bukan 0: $skipped baris secret belum terbaca dan tidak ditampilkan. Tarik ke bawah untuk muat ulang."
                            else
                                "Menampilkan ${allSecrets.size} Akun PPPoE | 🟢 Terhubung: $activeCount | ⚪ Terputus: $disconnectedCount" +
                                (if (unknownCount > 0) " | ❔ Belum terbaca: $unknownCount" else "") +
                                (if (skipped > 0) " | ⚠️ $skipped baris secret belum terbaca dan tidak ditampilkan" else "") +
                                (pageNote?.let { "\n$it" } ?: "")
                        renderMikrotikSummary()
                        filterList(binding.etSearchPppoe.text.toString())
                    } else {
                        val failMsg = net.gobes.billing.util.JsonRows
                            .clean(json, "message").ifBlank { "Gagal memuat PPPoE" }
                        secretsNotice = "⚠️ $failMsg" +
                            (if (allSecrets.isNotEmpty())
                                " Menampilkan data terakhir (basi)."
                             else " Jumlah secret belum diketahui, bukan 0.") +
                            " Tarik ke bawah untuk muat ulang."
                        renderMikrotikSummary()
                        Toast.makeText(requireContext(), failMsg, Toast.LENGTH_SHORT).show()
                    }
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    if (_binding == null || seq != secretsSeq ||
                        CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot ||
                        routerIdSnapshot != selectedRouterId)
                        return@withContext
                    binding.swipeRefresh.isRefreshing = false
                    secretsNotice = "⚠️ Koneksi MikroTik gagal." +
                        (if (allSecrets.isNotEmpty())
                            " Menampilkan data terakhir (basi)."
                         else " Jumlah secret belum diketahui, bukan 0.") +
                        " Periksa jaringan lalu tarik ke bawah untuk muat ulang."
                    renderMikrotikSummary()
                }
            }
        }
    }

    private fun filterList(query: String) {
        val q = query.trim().lowercase()
        val filtered = if (q.isEmpty()) {
            allSecrets
        } else {
            allSecrets.filter {
                listOf("name", "profile", "activeIp").any { k ->
                    net.gobes.billing.util.JsonRows.clean(it, k)
                        .lowercase().contains(q) }
            }
        }
        adapter.submitList(filtered)
    }

    private fun showAddPppoeDialog() {
        if (!CustomerApplication.sessionManager.isAdmin()) {
            Toast.makeText(requireContext(), "Tambah/ubah/hapus secret khusus Admin.", Toast.LENGTH_LONG).show()
            return
        }
        val ctx = requireContext()
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 20, 24, 20)
        }

        val etUser = EditText(ctx).apply { hint = "Nama pengguna PPPoE (cth: pelanggan_12)" }
        val etPass = EditText(ctx).apply { hint = "Kata sandi PPPoE"; inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD }
        val spProfile = Spinner(ctx).apply {
            val list = profileList.toList().ifEmpty { listOf("Profil belum terbaca") }
            val adapter = ArrayAdapter(ctx, android.R.layout.simple_spinner_dropdown_item, list)
            this.adapter = adapter
        }
        val etComment = EditText(ctx).apply { hint = "Catatan / Nama Pelanggan (opsional)" }

        layout.addView(TextView(ctx).apply { text = "Nama pengguna PPPoE:"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(etUser)
        layout.addView(TextView(ctx).apply { text = "Kata sandi PPPoE:"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(etPass)
        layout.addView(TextView(ctx).apply { text = "Profil Paket:"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(spProfile)
        layout.addView(TextView(ctx).apply { text = "Catatan (Comment):"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(etComment)

        AlertDialog.Builder(ctx)
            .setTitle("➕ Tambah Akun PPPoE")
            .setView(layout)
            .setPositiveButton("Simpan ke MikroTik") { _, _ ->
                val username = etUser.text.toString().trim()
                val password = etPass.text.toString()
                val profile = spProfile.selectedItem?.toString().orEmpty()
                val comment = etComment.text.toString().trim()

                if (username.isEmpty() || password.isEmpty()) {
                    Toast.makeText(ctx, "Nama pengguna dan Kata sandi wajib diisi", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                if (profileList.isEmpty()) {
                    Toast.makeText(ctx, "Daftar profil belum termuat dari MikroTik. Tutup, tarik ke bawah untuk memuat ulang, lalu tambah lagi agar paket tidak salah.", Toast.LENGTH_LONG).show()
                    return@setPositiveButton
                }

                executeAddPppoe(username, password, profile, comment)
            }
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                        val username = etUser.text.toString().trim()
                        val password = etPass.text.toString()
                        when {
                            username.isEmpty() || password.isEmpty() ->
                                Toast.makeText(ctx, "Nama pengguna dan Kata sandi wajib diisi", Toast.LENGTH_SHORT).show()
                            profileList.isEmpty() ->
                                Toast.makeText(ctx, "Daftar profil belum termuat. Muat ulang dulu agar paket tidak salah.", Toast.LENGTH_LONG).show()
                            else -> {
                                dialog.dismiss()
                                executeAddPppoe(username, password,
                                    spProfile.selectedItem?.toString().orEmpty(),
                                    etComment.text.toString().trim())
                            }
                        }
                    }
                }
                dialog.show()
            }
    }

    private val inFlight = mutableSetOf<String>()
    private fun echoUsernameOk(resJson: JSONObject, username: String): Boolean {
        val echo = resJson.optJSONObject("data") ?: return false
        val echoed = net.gobes.billing.util.JsonRows.clean(echo, "username")
        return echoed.equals(username.trim(), ignoreCase = true)
    }
    private fun executeAddPppoe(user: String, pass: String, profile: String, comment: String) {
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val routerIdSnapshot = selectedRouterId
        if (!inFlight.add("add_$user")) { Toast.makeText(requireContext(), "Akun PPPoE sedang disimpan, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "$baseSnapshot/api/customer/app/tech/mikrotik/secret/create"
                val payload = JSONObject().apply {
                    put("username", user)
                    put("password", pass)
                    put("profile", profile)
                    put("comment", comment)
                    if (routerIdSnapshot > 0) put("routerId", routerIdSnapshot)
                }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder().url(url)
                    .addHeader("Authorization", "Bearer $tokenSnapshot")
                    .post(body).build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(readBoundedBody(resp) ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("add_$user")
                    if (_binding == null) return@withContext
                    val ok = resp.isSuccessful && net.gobes.billing.util.JsonRows.successTrue(resJson) && echoUsernameOk(resJson, user) && CustomerApplication.sessionManager.accountScopeKey() == scopeSnapshot
                    Toast.makeText(requireContext(), if (ok) net.gobes.billing.util.JsonRows.clean(resJson, "message").ifBlank { "Berhasil" } else "Belum terbukti; muat ulang daftar.", Toast.LENGTH_SHORT).show()
                    if (ok) loadPppoeSecrets()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.remove("add_$user")
                    if (_binding == null) return@withContext
                    Toast.makeText(requireContext(), "Gagal terhubung ke server. Periksa jaringan lalu coba lagi.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun showEditPppoeDialog(secret: JSONObject) {
        if (!CustomerApplication.sessionManager.isAdmin()) {
            Toast.makeText(requireContext(), "Tambah/ubah/hapus secret khusus Admin.", Toast.LENGTH_LONG).show()
            return
        }
        val ctx = requireContext()
        val username = net.gobes.billing.util.JsonRows.clean(secret, "name")
        if (username.isBlank()) {
            Toast.makeText(ctx, "Nama pengguna PPPoE belum terbaca, ubah dimatikan. Muat ulang dulu.",
                Toast.LENGTH_LONG).show(); return
        }
        val currentProfile = net.gobes.billing.util.JsonRows.clean(secret, "profile")

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 20, 24, 20)
        }

        val etPass = EditText(ctx).apply {
            // Password lama tidak ditampilkan terang; kosong = tetap.
            hint = "Kata sandi Baru (kosong = tidak diubah)"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        val spProfile = Spinner(ctx).apply {
            // Profile saat ini WAJIB ada di daftar: bila daftar profile
            // belum termuat / profile dari router lain, pilihan tidak
            // boleh jatuh ke "default" (paket pelanggan turun diam-diam).
            val list = (listOf(currentProfile) + profileList.toList())
                .map { it.trim() }.filter { it.isNotEmpty() }.distinct()
            val adapter = ArrayAdapter(ctx, android.R.layout.simple_spinner_dropdown_item, list)
            this.adapter = adapter
            setSelection(list.indexOf(currentProfile).coerceAtLeast(0))
        }

        layout.addView(TextView(ctx).apply { text = "Kata sandi PPPoE:"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(etPass)
        layout.addView(TextView(ctx).apply { text = "Profil Paket:"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(spProfile)

        AlertDialog.Builder(ctx)
            .setTitle("✏️ Ubah Akun PPPoE: $username")
            .setView(layout)
            .setPositiveButton("Perbarui") { _, _ ->
                // Kosong = password lama tetap (server tidak mengubahnya);
                // password lama memang tidak pernah dikirim ke APK.
                val newPass = etPass.text.toString()
                val newProfile = spProfile.selectedItem?.toString() ?: currentProfile
                executeUpdatePppoe(username, newPass, newProfile)
            }
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener {
                    net.gobes.billing.util.ThemeManager.styleDialog(dialog) }
                dialog.show()
            }
    }

    private fun executeUpdatePppoe(username: String, pass: String, profile: String) {
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val routerIdSnapshot = selectedRouterId
        if (!inFlight.add("upd_$username")) { Toast.makeText(requireContext(), "Perintah sebelumnya masih berjalan, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "$baseSnapshot/api/customer/app/tech/mikrotik/secret/update"
                val payload = JSONObject().apply {
                    put("username", username)
                    put("password", pass)
                    put("profile", profile)
                    if (routerIdSnapshot > 0) put("routerId", routerIdSnapshot)
                }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder().url(url)
                    .addHeader("Authorization", "Bearer $tokenSnapshot")
                    .post(body).build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(readBoundedBody(resp) ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("upd_$username")
                    if (_binding == null) return@withContext
                    val ok = resp.isSuccessful && net.gobes.billing.util.JsonRows.successTrue(resJson) && echoUsernameOk(resJson, username) && CustomerApplication.sessionManager.accountScopeKey() == scopeSnapshot
                    Toast.makeText(requireContext(), if (ok) net.gobes.billing.util.JsonRows.clean(resJson, "message").ifBlank { "Berhasil" } else "Belum terbukti; muat ulang daftar.", Toast.LENGTH_SHORT).show()
                    if (ok) loadPppoeSecrets()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.remove("upd_$username")
                    if (_binding == null) return@withContext
                    Toast.makeText(requireContext(), "Gagal terhubung ke server. Periksa jaringan lalu coba lagi.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun showKickConfirmDialog(secret: JSONObject) {
        val username = net.gobes.billing.util.JsonRows.clean(secret, "name")
        if (username.isBlank()) {
            Toast.makeText(requireContext(),
                "Nama pengguna PPPoE belum terbaca, putuskan dimatikan. Muat ulang dulu.",
                Toast.LENGTH_LONG).show(); return
        }
        AlertDialog.Builder(requireContext())
            .setTitle("⚡ Putuskan Sesi PPPoE")
            .setMessage("Apakah Anda yakin ingin memutus sesi aktif untuk '$username'? Perangkat akan tersambung lagi otomatis.")
            .setPositiveButton("Ya, Putus Sesi") { _, _ ->
                executeKick(username)
            }
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener {
                    net.gobes.billing.util.ThemeManager.styleDialog(dialog) }
                dialog.show()
            }
    }

    private fun executeKick(username: String) {
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val routerIdSnapshot = selectedRouterId
        if (!inFlight.add("kick_$username")) { Toast.makeText(requireContext(), "Perintah sebelumnya masih berjalan, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "$baseSnapshot/api/customer/app/tech/mikrotik/secret/kick"
                val payload = JSONObject().apply { put("username", username); if (routerIdSnapshot > 0) put("routerId", routerIdSnapshot) }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder().url(url)
                    .addHeader("Authorization", "Bearer $tokenSnapshot")
                    .post(body).build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(readBoundedBody(resp) ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("kick_$username")
                    if (_binding == null) return@withContext
                    val ok = resp.isSuccessful && net.gobes.billing.util.JsonRows.successTrue(resJson) && echoUsernameOk(resJson, username) && CustomerApplication.sessionManager.accountScopeKey() == scopeSnapshot
                    Toast.makeText(requireContext(), if (ok) net.gobes.billing.util.JsonRows.clean(resJson, "message").ifBlank { "Berhasil" } else "Belum terbukti; muat ulang daftar.", Toast.LENGTH_SHORT).show()
                    if (ok) loadPppoeSecrets()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.remove("kick_$username")
                    if (_binding == null) return@withContext
                    Toast.makeText(requireContext(), "Gagal terhubung ke server. Periksa jaringan lalu coba lagi.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun showDeleteConfirmDialog(secret: JSONObject) {
        if (!CustomerApplication.sessionManager.isAdmin()) {
            Toast.makeText(requireContext(), "Tambah/ubah/hapus secret khusus Admin.", Toast.LENGTH_LONG).show()
            return
        }
        val username = net.gobes.billing.util.JsonRows.clean(secret, "name")
        if (username.isBlank()) {
            Toast.makeText(requireContext(),
                "Nama pengguna PPPoE belum terbaca, hapus dimatikan. Muat ulang dulu.",
                Toast.LENGTH_LONG).show(); return
        }
        AlertDialog.Builder(requireContext())
            .setTitle("🗑️ Hapus Pengguna PPPoE")
            .setMessage("Apakah Anda yakin ingin menghapus akun PPPoE '$username' dari MikroTik? Tindakan ini tidak dapat dibatalkan.")
            .setPositiveButton("Hapus") { _, _ ->
                executeDelete(username)
            }
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener {
                    net.gobes.billing.util.ThemeManager.styleDialog(dialog) }
                dialog.show()
            }
    }

    private fun executeDelete(username: String) {
        val baseSnapshot = getBaseUrl(); val tokenSnapshot = getToken()
        val scopeSnapshot = CustomerApplication.sessionManager.accountScopeKey()
        val routerIdSnapshot = selectedRouterId
        if (!inFlight.add("del_$username")) { Toast.makeText(requireContext(), "Perintah sebelumnya masih berjalan, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "$baseSnapshot/api/customer/app/tech/mikrotik/secret/delete"
                val payload = JSONObject().apply { put("username", username); if (routerIdSnapshot > 0) put("routerId", routerIdSnapshot) }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder().url(url)
                    .addHeader("Authorization", "Bearer $tokenSnapshot")
                    .post(body).build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(readBoundedBody(resp) ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("del_$username")
                    if (_binding == null) return@withContext
                    val ok = resp.isSuccessful && net.gobes.billing.util.JsonRows.successTrue(resJson) && echoUsernameOk(resJson, username) && CustomerApplication.sessionManager.accountScopeKey() == scopeSnapshot
                    Toast.makeText(requireContext(), if (ok) net.gobes.billing.util.JsonRows.clean(resJson, "message").ifBlank { "Berhasil" } else "Belum terbukti; muat ulang daftar.", Toast.LENGTH_SHORT).show()
                    if (ok) loadPppoeSecrets()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.remove("del_$username")
                    if (_binding == null) return@withContext
                    Toast.makeText(requireContext(), "Gagal terhubung ke server. Periksa jaringan lalu coba lagi.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }

    class PppoeAdapter(
        private val canManage: Boolean,
        private val onEdit: (JSONObject) -> Unit,
        private val onKick: (JSONObject) -> Unit,
        private val onDelete: (JSONObject) -> Unit
    ) : RecyclerView.Adapter<PppoeAdapter.ViewHolder>() {

        private var items = listOf<JSONObject>()

        fun submitList(newList: List<JSONObject>) {
            items = newList
            notifyDataSetChanged()
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ViewHolder {
            val binding = ItemTechPppoeBinding.inflate(LayoutInflater.from(parent.context), parent, false)
            return ViewHolder(binding)
        }

        override fun onBindViewHolder(holder: ViewHolder, position: Int) {
            holder.bind(items[position])
        }

        override fun getItemCount(): Int = items.size

        inner class ViewHolder(private val binding: ItemTechPppoeBinding) : RecyclerView.ViewHolder(binding.root) {
            fun bind(item: JSONObject) {
                val ctx = itemView.context
                val username = net.gobes.billing.util.JsonRows.clean(item, "name")
                    .ifBlank { "belum terbaca" }
                val hasPassword = net.gobes.billing.util.JsonRows
                    .strictBoolean(item, "hasPassword")
                val profile = net.gobes.billing.util.JsonRows.clean(item, "profile")
                    .ifBlank { "belum terbaca" }
                val activeFlag = net.gobes.billing.util.JsonRows
                    .strictBoolean(item, "active")
                val activeUnknown = activeFlag == null
                val isActive = activeFlag == true
                val ip = listOf("activeIp", "ip", "remoteAddress", "remote-address")
                    .firstNotNullOfOrNull { key ->
                        net.gobes.billing.util.JsonRows.clean(item, key)
                            .takeIf { it.matches(Regex("""\d{1,3}(\.\d{1,3}){3}""")) } }
                    ?: "belum terbaca"
                val uptime = net.gobes.billing.util.JsonRows.clean(item, "activeUptime")
                    .ifBlank { "belum terbaca" }

                binding.tvPppoeUser.text = username
                binding.tvPppoeProfile.text = "Profil: $profile"
                // Password tidak pernah tampil terang di daftar.
                binding.tvPppoePassword.visibility = View.VISIBLE
                binding.tvPppoePassword.text = when (hasPassword) {
                    true -> "Pass: ••••••••"
                    false -> "Pass: tidak ada"
                    null -> "Pass: belum terbaca" }

                val disabled = net.gobes.billing.util.JsonRows
                    .strictBoolean(item, "disabled")
                binding.tvPppoeSessionInfo.visibility = View.VISIBLE
                if (isActive) {
                    binding.tvPppoeStatusBadge.text = "🟢 TERHUBUNG"
                    binding.tvPppoeStatusBadge.setTextColor(android.graphics.Color.WHITE)
                    binding.tvPppoeStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#16A34A"))
                    // IP hanya dari sesi aktif; offline tidak menampilkan
                    // remote-address statis seolah IP sesi.
                    binding.tvPppoeSessionInfo.text = "🌐 IP sesi: $ip   |   ⏱️ $uptime"
                    binding.btnKickPppoe.visibility = View.VISIBLE
                } else {
                    binding.tvPppoeStatusBadge.text = when {
                        disabled == true -> "⛔ NONAKTIF"
                        activeUnknown -> "❔ BELUM TERBACA"
                        else -> "⚪ TERPUTUS" }
                    binding.tvPppoeStatusBadge.setTextColor(android.graphics.Color.WHITE)
                    binding.tvPppoeStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#475569"))
                    binding.tvPppoeSessionInfo.text = if (activeUnknown) "🌐 Sesi belum terbaca dari MikroTik" else "🌐 IP sesi: — (terputus)"
                    binding.btnKickPppoe.visibility = View.GONE
                }

                val usernameOk = username != "belum terbaca"
                binding.btnEditPppoe.visibility = if (canManage) View.VISIBLE else View.GONE
                binding.btnDeletePppoe.visibility = if (canManage) View.VISIBLE else View.GONE
                for (btn in listOf(binding.btnEditPppoe, binding.btnKickPppoe,
                    binding.btnDeletePppoe)) {
                    btn.isEnabled = usernameOk
                    btn.alpha = 1f
                }
                binding.btnEditPppoe.setOnClickListener(if (canManage) View.OnClickListener { onEdit(item) } else null)
                binding.btnKickPppoe.setOnClickListener { onKick(item) }
                binding.btnDeletePppoe.setOnClickListener(if (canManage) View.OnClickListener { onDelete(item) } else null)
            }
        }
    }
}

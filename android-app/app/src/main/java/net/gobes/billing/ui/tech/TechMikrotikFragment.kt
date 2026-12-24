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

class TechMikrotikFragment : Fragment() {
    private var _binding: FragmentTechMikrotikBinding? = null
    private val binding get() = _binding!!

    private var allSecrets = mutableListOf<JSONObject>()
    private var profileList = mutableListOf<String>()
    private lateinit var adapter: PppoeAdapter

    private fun httpClient() = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    private fun getBaseUrl(): String {
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (base.endsWith("/")) base.dropLast(1) else base
    }

    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    override fun onCreateView(
        inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?
    ): View {
        _binding = FragmentTechMikrotikBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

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
            loadPppoeSecrets()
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

        loadProfiles()
        loadPppoeSecrets()
    }

    private fun loadProfiles() {
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "${getBaseUrl()}/api/customer/app/tech/mikrotik/profiles"
                val req = Request.Builder()
                    .url(url)
                    .addHeader("Authorization", "Bearer ${getToken()}")
                    .build()
                val resp = httpClient().newCall(req).execute()
                val body = resp.body?.string() ?: ""
                val json = JSONObject(body)
                if (json.optBoolean("success")) {
                    val arr = json.optJSONArray("data") ?: JSONArray()
                    profileList.clear()
                    for (i in 0 until arr.length()) {
                        val p = arr.optJSONObject(i)
                        val name = p?.optString("name") ?: ""
                        if (name.isNotEmpty()) profileList.add(name)
                    }
                    if (!profileList.contains("default")) profileList.add(0, "default")
                }
            } catch (_: Exception) {}
        }
    }

    private fun loadPppoeSecrets() {
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "${getBaseUrl()}/api/customer/app/tech/mikrotik/secrets"
                val req = Request.Builder()
                    .url(url)
                    .addHeader("Authorization", "Bearer ${getToken()}")
                    .build()
                val resp = httpClient().newCall(req).execute()
                val body = resp.body?.string() ?: ""
                val json = JSONObject(body)

                withContext(Dispatchers.Main) {
                    if (_binding == null) return@withContext
                    binding.swipeRefresh.isRefreshing = false
                    if (json.optBoolean("success")) {
                        val arr = json.optJSONArray("data") ?: JSONArray()
                        allSecrets.clear()
                        var activeCount = 0
                        var unknownCount = 0
                        for (i in 0 until arr.length()) {
                            val obj = arr.getJSONObject(i)
                            allSecrets.add(obj)
                            if (obj.isNull("active")) unknownCount++
                            else if (obj.optBoolean("active")) activeCount++
                        }
                        val routerName = json.optString("routerName", "").trim()
                            .takeUnless { it.isBlank() || it.equals("null", true) }
                        binding.tvMikrotikSummary.text =
                            (routerName?.let { "$it • " } ?: "") +
                            "Total Secret: ${allSecrets.size} | 🟢 Terhubung: $activeCount | ⚪ Terputus: ${allSecrets.size - activeCount - unknownCount}" +
                            if (unknownCount > 0) " | ❔ Belum terbaca: $unknownCount" else ""
                        filterList(binding.etSearchPppoe.text.toString())
                    } else {
                        binding.tvMikrotikSummary.text = json.optString("message", "Gagal memuat PPPoE")
                        Toast.makeText(requireContext(), json.optString("message", "").trim().takeIf { it.isNotEmpty() && !it.equals("null", true) } ?: "Gagal memuat PPPoE", Toast.LENGTH_SHORT).show()
                    }
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    if (_binding == null) return@withContext
                    binding.swipeRefresh.isRefreshing = false
                    binding.tvMikrotikSummary.text = "Koneksi MikroTik gagal. Periksa jaringan lalu tarik ke bawah."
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
                it.optString("name").lowercase().contains(q) ||
                it.optString("profile").lowercase().contains(q) ||
                it.optString("comment").lowercase().contains(q) ||
                it.optString("activeIp").lowercase().contains(q)
            }
        }
        adapter.submitList(filtered)
    }

    private fun showAddPppoeDialog() {
        if (!CustomerApplication.sessionManager.isAdmin()) {
            Toast.makeText(requireContext(), "Tambah/edit/hapus secret khusus Admin.", Toast.LENGTH_LONG).show()
            return
        }
        val ctx = requireContext()
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(40, 20, 40, 20)
        }

        val etUser = EditText(ctx).apply { hint = "Username PPPoE (cth: pelanggan_12)" }
        val etPass = EditText(ctx).apply { hint = "Password PPPoE"; inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD }
        val spProfile = Spinner(ctx).apply {
            val list = profileList.toList().ifEmpty { listOf("default") }
            val adapter = ArrayAdapter(ctx, android.R.layout.simple_spinner_dropdown_item, list)
            this.adapter = adapter
        }
        val etComment = EditText(ctx).apply { hint = "Catatan / Nama Pelanggan (opsional)" }

        layout.addView(TextView(ctx).apply { text = "Username PPPoE:"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(etUser)
        layout.addView(TextView(ctx).apply { text = "Password PPPoE:"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(etPass)
        layout.addView(TextView(ctx).apply { text = "Profile Paket:"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(spProfile)
        layout.addView(TextView(ctx).apply { text = "Catatan (Comment):"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(etComment)

        AlertDialog.Builder(ctx)
            .setTitle("➕ Tambah Secret PPPoE")
            .setView(layout)
            .setPositiveButton("Simpan ke MikroTik") { _, _ ->
                val username = etUser.text.toString().trim()
                val password = etPass.text.toString().trim()
                val profile = spProfile.selectedItem?.toString() ?: "default"
                val comment = etComment.text.toString().trim()

                if (username.isEmpty() || password.isEmpty()) {
                    Toast.makeText(ctx, "Username dan Password wajib diisi", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                if (profileList.isEmpty()) {
                    Toast.makeText(ctx, "Daftar profile belum termuat dari MikroTik. Tutup, tarik ke bawah untuk memuat ulang, lalu tambah lagi agar paket tidak salah.", Toast.LENGTH_LONG).show()
                    return@setPositiveButton
                }

                executeAddPppoe(username, password, profile, comment)
            }
            .setNegativeButton("Batal", null)
            .create().also { dialog ->
                dialog.setOnShowListener {
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                        val username = etUser.text.toString().trim()
                        val password = etPass.text.toString().trim()
                        when {
                            username.isEmpty() || password.isEmpty() ->
                                Toast.makeText(ctx, "Username dan Password wajib diisi", Toast.LENGTH_SHORT).show()
                            profileList.isEmpty() ->
                                Toast.makeText(ctx, "Daftar profile belum termuat. Muat ulang dulu agar paket tidak salah.", Toast.LENGTH_LONG).show()
                            else -> {
                                dialog.dismiss()
                                executeAddPppoe(username, password,
                                    spProfile.selectedItem?.toString() ?: "default",
                                    etComment.text.toString().trim())
                            }
                        }
                    }
                }
                dialog.show()
            }
    }

    private val inFlight = mutableSetOf<String>()
    private fun executeAddPppoe(user: String, pass: String, profile: String, comment: String) {
        if (!inFlight.add("add_$user")) { Toast.makeText(requireContext(), "Secret sedang disimpan, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "${getBaseUrl()}/api/customer/app/tech/mikrotik/secret/create"
                val payload = JSONObject().apply {
                    put("username", user)
                    put("password", pass)
                    put("profile", profile)
                    put("comment", comment)
                }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder().url(url)
                    .addHeader("Authorization", "Bearer ${getToken()}")
                    .post(body).build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(resp.body?.string() ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("add_$user")
                    if (_binding == null) return@withContext
                    val ok = resp.isSuccessful && resJson.optBoolean("success", false)
                    Toast.makeText(requireContext(), resJson.optString("message", if (ok) "Selesai" else "Gagal (HTTP ${resp.code})"), Toast.LENGTH_SHORT).show()
                    if (ok) loadPppoeSecrets()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.clear()
                    if (_binding == null) return@withContext
                    Toast.makeText(requireContext(), "Gagal terhubung ke server. Periksa jaringan lalu coba lagi.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun showEditPppoeDialog(secret: JSONObject) {
        if (!CustomerApplication.sessionManager.isAdmin()) {
            Toast.makeText(requireContext(), "Tambah/edit/hapus secret khusus Admin.", Toast.LENGTH_LONG).show()
            return
        }
        val ctx = requireContext()
        val username = secret.optString("name")
        val currentProfile = secret.optString("profile")

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(40, 20, 40, 20)
        }

        val etPass = EditText(ctx).apply {
            // Password lama tidak ditampilkan terang; kosong = tetap.
            hint = "Password Baru (kosong = tidak diubah)"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        val spProfile = Spinner(ctx).apply {
            // Profile saat ini WAJIB ada di daftar: bila daftar profile
            // belum termuat / profile dari router lain, pilihan tidak
            // boleh jatuh ke "default" (paket pelanggan turun diam-diam).
            val list = (listOf(currentProfile) + profileList.toList() + listOf("default"))
                .map { it.trim() }.filter { it.isNotEmpty() }.distinct()
            val adapter = ArrayAdapter(ctx, android.R.layout.simple_spinner_dropdown_item, list)
            this.adapter = adapter
            setSelection(list.indexOf(currentProfile).coerceAtLeast(0))
        }

        layout.addView(TextView(ctx).apply { text = "Password PPPoE:"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(etPass)
        layout.addView(TextView(ctx).apply { text = "Profile Paket:"; setTextColor(ContextCompat.getColor(ctx, R.color.text_muted)) })
        layout.addView(spProfile)

        AlertDialog.Builder(ctx)
            .setTitle("✏️ Edit Secret: $username")
            .setView(layout)
            .setPositiveButton("Perbarui") { _, _ ->
                // Kosong = password lama tetap (server tidak mengubahnya);
                // password lama memang tidak pernah dikirim ke APK.
                val newPass = etPass.text.toString().trim()
                val newProfile = spProfile.selectedItem?.toString() ?: currentProfile
                executeUpdatePppoe(username, newPass, newProfile)
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun executeUpdatePppoe(username: String, pass: String, profile: String) {
        if (!inFlight.add("upd_$username")) { Toast.makeText(requireContext(), "Perintah sebelumnya masih berjalan, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "${getBaseUrl()}/api/customer/app/tech/mikrotik/secret/update"
                val payload = JSONObject().apply {
                    put("username", username)
                    put("password", pass)
                    put("profile", profile)
                }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder().url(url)
                    .addHeader("Authorization", "Bearer ${getToken()}")
                    .post(body).build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(resp.body?.string() ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("upd_$username")
                    if (_binding == null) return@withContext
                    val ok = resp.isSuccessful && resJson.optBoolean("success", false)
                    Toast.makeText(requireContext(), resJson.optString("message", if (ok) "Berhasil" else "Gagal (HTTP ${resp.code})"), Toast.LENGTH_SHORT).show()
                    if (ok) loadPppoeSecrets()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.clear()
                    if (_binding == null) return@withContext
                    Toast.makeText(requireContext(), "Gagal terhubung ke server. Periksa jaringan lalu coba lagi.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun showKickConfirmDialog(secret: JSONObject) {
        val username = secret.optString("name")
        AlertDialog.Builder(requireContext())
            .setTitle("⚡ Kick Sesi PPPoE")
            .setMessage("Apakah Anda yakin ingin memutus sesi aktif untuk '$username'? Perangkat akan reconnect otomatis.")
            .setPositiveButton("Ya, Putus Sesi") { _, _ ->
                executeKick(username)
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun executeKick(username: String) {
        if (!inFlight.add("kick_$username")) { Toast.makeText(requireContext(), "Perintah sebelumnya masih berjalan, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "${getBaseUrl()}/api/customer/app/tech/mikrotik/secret/kick"
                val payload = JSONObject().apply { put("username", username) }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder().url(url)
                    .addHeader("Authorization", "Bearer ${getToken()}")
                    .post(body).build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(resp.body?.string() ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("kick_$username")
                    if (_binding == null) return@withContext
                    val ok = resp.isSuccessful && resJson.optBoolean("success", false)
                    Toast.makeText(requireContext(), resJson.optString("message", if (ok) "Sesi diputus" else "Gagal memutus sesi (HTTP ${resp.code})"), Toast.LENGTH_SHORT).show()
                    if (ok) loadPppoeSecrets()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.clear()
                    if (_binding == null) return@withContext
                    Toast.makeText(requireContext(), "Gagal terhubung ke server. Periksa jaringan lalu coba lagi.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun showDeleteConfirmDialog(secret: JSONObject) {
        if (!CustomerApplication.sessionManager.isAdmin()) {
            Toast.makeText(requireContext(), "Tambah/edit/hapus secret khusus Admin.", Toast.LENGTH_LONG).show()
            return
        }
        val username = secret.optString("name")
        AlertDialog.Builder(requireContext())
            .setTitle("🗑️ Hapus User PPPoE")
            .setMessage("Apakah Anda yakin ingin menghapus secret '$username' dari MikroTik? Tindakan ini tidak dapat dibatalkan.")
            .setPositiveButton("Hapus") { _, _ ->
                executeDelete(username)
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private fun executeDelete(username: String) {
        if (!inFlight.add("del_$username")) { Toast.makeText(requireContext(), "Perintah sebelumnya masih berjalan, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch(Dispatchers.IO) {
            try {
                val url = "${getBaseUrl()}/api/customer/app/tech/mikrotik/secret/delete"
                val payload = JSONObject().apply { put("username", username) }
                val body = payload.toString().toRequestBody("application/json".toMediaType())
                val req = Request.Builder().url(url)
                    .addHeader("Authorization", "Bearer ${getToken()}")
                    .post(body).build()
                val resp = httpClient().newCall(req).execute()
                val resJson = JSONObject(resp.body?.string() ?: "")

                withContext(Dispatchers.Main) {
                    inFlight.remove("del_$username")
                    if (_binding == null) return@withContext
                    val ok = resp.isSuccessful && resJson.optBoolean("success", false)
                    Toast.makeText(requireContext(), resJson.optString("message", if (ok) "Terhapus" else "Gagal (HTTP ${resp.code})"), Toast.LENGTH_SHORT).show()
                    if (ok) loadPppoeSecrets()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    inFlight.clear()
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
                val username = item.optString("name", "").trim().takeIf { it.isNotEmpty() && !it.equals("null", true) } ?: "belum terbaca"
                val hasPassword = item.optBoolean("hasPassword", false)
                val profile = item.optString("profile", "").trim().takeIf { it.isNotEmpty() && !it.equals("null", true) } ?: "belum terbaca"
                val activeUnknown = item.isNull("active")
                val isActive = !activeUnknown && item.optBoolean("active")
                val ip = listOf("activeIp", "ip", "remoteAddress", "remote-address")
                    .firstNotNullOfOrNull { key -> item.optString(key).trim()
                        .takeIf { it.matches(Regex("""\d{1,3}(\.\d{1,3}){3}""")) } }
                    ?: "belum terbaca"
                val uptime = item.optString("activeUptime", "").trim().takeUnless { it.isBlank() || it == "-" || it.equals("null", true) } ?: "belum terbaca"

                binding.tvPppoeUser.text = username
                binding.tvPppoeProfile.text = "Profile: $profile"
                // Password tidak pernah tampil terang di daftar.
                binding.tvPppoePassword.visibility = View.VISIBLE
                binding.tvPppoePassword.text =
                    if (!hasPassword) "Pass: belum terbaca" else "Pass: ••••••••"

                val disabled = item.optBoolean("disabled", false)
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
                    binding.tvPppoeStatusBadge.text = if (disabled) "⛔ NONAKTIF" else if (activeUnknown) "❔ BELUM TERBACA" else "⚪ TERPUTUS"
                    binding.tvPppoeStatusBadge.setTextColor(android.graphics.Color.WHITE)
                    binding.tvPppoeStatusBadge.setBackgroundColor(android.graphics.Color.parseColor("#475569"))
                    binding.tvPppoeSessionInfo.text = if (activeUnknown) "🌐 Sesi belum terbaca dari MikroTik" else "🌐 IP sesi: — (terputus)"
                    binding.btnKickPppoe.visibility = View.GONE
                }

                binding.btnEditPppoe.visibility = if (canManage) View.VISIBLE else View.GONE
                binding.btnDeletePppoe.visibility = if (canManage) View.VISIBLE else View.GONE
                binding.btnEditPppoe.setOnClickListener(if (canManage) View.OnClickListener { onEdit(item) } else null)
                binding.btnKickPppoe.setOnClickListener { onKick(item) }
                binding.btnDeletePppoe.setOnClickListener(if (canManage) View.OnClickListener { onDelete(item) } else null)
            }
        }
    }
}

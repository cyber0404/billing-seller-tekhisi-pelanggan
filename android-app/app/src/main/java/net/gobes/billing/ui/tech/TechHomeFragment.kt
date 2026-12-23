package net.gobes.billing.ui.tech

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.databinding.FragmentTechHomeBinding
import net.gobes.billing.databinding.ItemTechTaskBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

data class TechTaskItem(
    val id: Int,
    val customerName: String,
    val customerPhone: String,
    val customerAddress: String,
    val subject: String,
    val message: String,
    val status: String,
    val notes: String,
    val createdAt: String,
    val isAssignedToMe: Boolean,
    val isOpenPool: Boolean
)

class TechHomeFragment : Fragment() {
    private var _binding: FragmentTechHomeBinding? = null
    private val binding get() = _binding!!

    private var allAssignedTasks = mutableListOf<TechTaskItem>()
    private var allOpenTasks = mutableListOf<TechTaskItem>()
    private var allResolvedTasks = mutableListOf<TechTaskItem>()
    private var displayedTasks = mutableListOf<TechTaskItem>()
    private lateinit var adapter: TechTasksAdapter
    private var currentFilterMode = 0 // 0 = Assigned, 1 = Open Pool, 2 = All, 3 = Resolved

    private val whatsAppCallPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { WhatsAppCall.onPermissionResult(this) }

    private fun httpClient() = OkHttpClient.Builder()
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
        _binding = FragmentTechHomeBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        binding.tvTechName.text = CustomerApplication.sessionManager.getCustomerName().ifBlank { "Teknisi Lapangan" }

        adapter = TechTasksAdapter(
            tasks = displayedTasks,
            onWhatsAppClick = { task -> openWhatsApp(task) },
            onWhatsAppCallClick = { task -> callWhatsApp(task) },
            onMapsClick = { task -> openMaps(task) },
            onActionClick = { task -> handleTaskAction(task) }
        )

        binding.rvTechTasks.layoutManager = LinearLayoutManager(context)
        binding.rvTechTasks.adapter = adapter
        binding.rvTechTasks.itemAnimator = null
        binding.rvTechTasks.setHasFixedSize(false)

        binding.swipeRefresh.setOnRefreshListener { fetchDashboardData() }
        // Footer versi asli dari build, bukan teks karangan.
        binding.tvTechVersion.text =
            "GobesNet Billing v" + net.gobes.billing.BuildConfig.VERSION_NAME +
            " (" + net.gobes.billing.BuildConfig.VERSION_CODE + ") • Created by Cyber 004"
        // Recycler tidak menjebak scroll halaman: tinggi mengikuti layar.
        binding.rvTechTasks.layoutParams = binding.rvTechTasks.layoutParams.apply {
            height = (resources.displayMetrics.heightPixels * 0.62).toInt()
        }


        binding.btnTechMapPppoe.setOnClickListener {
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, net.gobes.billing.ui.map.NetworkMapFragment.newInstance("pppoe"))
                .addToBackStack(null).commit()
        }
        binding.btnTechMapVoucher.setOnClickListener {
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, net.gobes.billing.ui.map.NetworkMapFragment.newInstance("voucher"))
                .addToBackStack(null).commit()
        }

        binding.btnTechMonitor.setOnClickListener {
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, TechMonitorFragment())
                .addToBackStack(null).commit()
        }

        binding.btnTechOps.setOnClickListener {
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, TechOpsFragment())
                .addToBackStack(null).commit()
        }

        binding.btnTechAttendance.setOnClickListener {
            parentFragmentManager.beginTransaction()
                .replace(R.id.fragment_container, TechAttendanceFragment())
                .addToBackStack(null).commit()
        }

        // Langkah 2 tombol besar: langsung ke daftar Tugas Saya di bawah.
        binding.btnTechMyTasks.setOnClickListener {
            currentFilterMode = 0
            updateFilterButtonStyles()
            applyFilter()
            binding.rvTechTasks.post {
                binding.rvTechTasks.smoothScrollToPosition(0)
            }
            Toast.makeText(
                context,
                if (allAssignedTasks.isEmpty()) "Belum ada tugas untuk Anda. Cek Pool Tiket Baru di bawah."
                else "Ini tugas Anda. Tekan tombol besar di kartu untuk mulai.",
                Toast.LENGTH_LONG
            ).show()
        }

        setupFilterButtons()
        fetchDashboardData()
    }

    private fun setupFilterButtons() {
        binding.btnFilterAssigned.setOnClickListener {
            currentFilterMode = 0
            updateFilterButtonStyles()
            applyFilter()
        }
        binding.btnFilterOpen.setOnClickListener {
            currentFilterMode = 1
            updateFilterButtonStyles()
            applyFilter()
        }
        binding.btnFilterAll.setOnClickListener {
            currentFilterMode = 2
            updateFilterButtonStyles()
            applyFilter()
        }
        binding.btnFilterResolved.setOnClickListener {
            currentFilterMode = 3
            updateFilterButtonStyles()
            applyFilter()
        }
    }

    private fun updateFilterButtonStyles() {
        binding.btnFilterAssigned.text = "Tugas Saya (${allAssignedTasks.size})"
        binding.btnFilterOpen.text = "Pool (${allOpenTasks.size})"
        binding.btnFilterAll.text = "Semua (${(allAssignedTasks + allOpenTasks + allResolvedTasks).distinctBy { it.id }.size})"
        binding.btnFilterResolved.text = "Selesai (${allResolvedTasks.size})"
        val activeBg = android.graphics.Color.parseColor("#2563EB")
        val inactiveBg = android.graphics.Color.parseColor("#334155")

        val buttons = listOf(binding.btnFilterAssigned, binding.btnFilterOpen, binding.btnFilterAll, binding.btnFilterResolved)
        for (i in buttons.indices) {
            val isActive = i == currentFilterMode
            buttons[i].backgroundTintList = android.content.res.ColorStateList.valueOf(if (isActive) activeBg else inactiveBg)
            buttons[i].setTextColor(if (isActive) android.graphics.Color.WHITE else android.graphics.Color.parseColor("#CBD5E1"))
        }
    }

    private fun applyFilter() {
        displayedTasks.clear()
        when (currentFilterMode) {
            0 -> displayedTasks.addAll(allAssignedTasks)
            1 -> displayedTasks.addAll(allOpenTasks)
            2 -> {
                // Semua termasuk selesai, anti-dobel per id.
                displayedTasks.addAll(
                    (allAssignedTasks + allOpenTasks + allResolvedTasks).distinctBy { it.id }
                )
            }
            3 -> displayedTasks.addAll(allResolvedTasks)
        }
        adapter.notifyDataSetChanged()

        if (displayedTasks.isEmpty()) {
            binding.layoutEmptyTasks.visibility = View.VISIBLE
            binding.rvTechTasks.visibility = View.GONE
        } else {
            binding.layoutEmptyTasks.visibility = View.GONE
            binding.rvTechTasks.visibility = View.VISIBLE
        }
    }

    private fun fetchDashboardData() {
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val techId = CustomerApplication.sessionManager.getCustomerId()
            // Tanpa id akun jangan pakai id teknisi lain (dulu 1);
            // server mengambil identitas dari token.
            val url = if (techId > 0)
                "${getBaseUrl()}/api/customer/app/tech/dashboard?techId=$techId"
            else "${getBaseUrl()}/api/customer/app/tech/dashboard"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (_: Exception) { null }
            }

            if (_binding == null) return@launch
            binding.swipeRefresh.isRefreshing = false
            if (responseStr == null) {
                Toast.makeText(context, "Data tugas gagal dimuat. Tarik ke bawah untuk mencoba lagi.", Toast.LENGTH_LONG).show()
            }
            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    val data = json.optJSONObject("data")
                    if (data != null) {
                        val tech = data.optJSONObject("tech")
                        if (tech != null) {
                            val name = net.gobes.billing.data.pref.SessionManager.cleanDisplayName(tech.optString("name")).ifBlank { "Teknisi Lapangan" }
                            val area = tech.optString("area", "").trim().takeUnless { it.isBlank() || it.equals("null", true) } ?: "belum diatur"
                            binding.tvTechName.text = name
                            binding.tvTechArea.text = "📍 Area: $area"
                        }


                        allAssignedTasks.clear()
                        val assignedArr = data.optJSONArray("assignedTickets") ?: JSONArray()
                        for (i in 0 until assignedArr.length()) {
                            val item = assignedArr.getJSONObject(i)
                            allAssignedTasks.add(parseTaskItem(item, isAssigned = true, isOpen = false))
                        }

                        allOpenTasks.clear()
                        val openArr = data.optJSONArray("openTickets") ?: JSONArray()
                        for (i in 0 until openArr.length()) {
                            val item = openArr.getJSONObject(i)
                            allOpenTasks.add(parseTaskItem(item, isAssigned = false, isOpen = true))
                        }

                        allResolvedTasks.clear()
                        val resolvedArr = data.optJSONArray("resolvedTickets") ?: JSONArray()
                        for (i in 0 until resolvedArr.length()) {
                            val item = resolvedArr.getJSONObject(i)
                            allResolvedTasks.add(parseTaskItem(item, isAssigned = false, isOpen = false))
                        }

                        // Statistik sesuai daftar yang tampil di tab.
                        binding.tvCountAssigned.text = allAssignedTasks.size.toString()
                        binding.tvCountOpen.text = allOpenTasks.size.toString()
                        binding.tvCountResolved.text = allResolvedTasks.size.toString()
                        updateFilterButtonStyles()
                        applyFilter()
                    }
                } catch (_: Exception) {}
            }
        }
    }

    private fun parseTaskItem(obj: JSONObject, isAssigned: Boolean, isOpen: Boolean): TechTaskItem {
        fun clean(vararg keys: String): String {
            for (key in keys) {
                val v = obj.optString(key, "").trim()
                if (v.isNotEmpty() && !v.equals("null", true) && v != "-") return v
            }
            return ""
        }
        return TechTaskItem(
            id = obj.optInt("id", 0),
            customerName = clean("customer_name").ifBlank { "Nama belum terbaca" },
            customerPhone = clean("customer_phone").ifBlank { "Nomor belum terbaca" },
            customerAddress = clean("customer_address").ifBlank { "Alamat belum terbaca" },
            subject = clean("subject", "title").ifBlank { "Keluhan belum terbaca" },
            message = clean("message", "description").ifBlank { "Isi keluhan belum terbaca" },
            status = clean("status").lowercase(),
            notes = clean("technician_notes"),
            createdAt = clean("created_at").ifBlank { "belum terbaca" },
            isAssignedToMe = isAssigned,
            isOpenPool = isOpen
        )
    }

    private fun openWhatsApp(task: TechTaskItem) {
        val phone = task.customerPhone.replace(Regex("[^0-9]"), "")
        if (phone.isEmpty()) {
            Toast.makeText(context, "Nomor WhatsApp pelanggan tidak tersedia", Toast.LENGTH_SHORT).show()
            return
        }
        val targetPhone = if (phone.startsWith("0")) "62" + phone.substring(1) else phone
        val techName = CustomerApplication.sessionManager.getCustomerName().ifEmpty { "Teknisi" }
        val msg = "Halo Bapak/Ibu ${task.customerName}, saya $techName dari Tim Teknisi ISP GobesNet terkait tiket keluhan #${task.id} (${task.subject}). Apakah saat ini dapat dikunjungi untuk pengecekan?"
        val uri = Uri.parse("https://wa.me/$targetPhone?text=" + URLEncoder.encode(msg, "UTF-8"))
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
            Toast.makeText(context, "Aplikasi WhatsApp tidak ditemukan", Toast.LENGTH_SHORT).show()
        }
    }

    private fun callWhatsApp(task: TechTaskItem) {
        val techName = CustomerApplication.sessionManager.getCustomerName().ifEmpty { "Teknisi" }
        WhatsAppCall.call(
            this,
            task.customerPhone,
            task.customerName,
            "Halo Bapak/Ibu ${task.customerName}, saya $techName dari Tim Teknisi " +
                "GobesNet terkait tiket #${task.id} (${task.subject})."
        ) { permissions -> whatsAppCallPermissionLauncher.launch(permissions) }
    }

    private fun openMaps(task: TechTaskItem) {
        val addr = task.customerAddress
        if (addr.isBlank() || addr == "-" || addr == "Alamat belum terbaca") {
            Toast.makeText(context, "Alamat pelanggan belum tersedia", Toast.LENGTH_SHORT).show()
            return
        }
        val uri = Uri.parse("geo:0,0?q=" + URLEncoder.encode(addr, "UTF-8"))
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
            Toast.makeText(context, "Aplikasi Maps tidak ditemukan", Toast.LENGTH_SHORT).show()
        }
    }

    private fun handleTaskAction(task: TechTaskItem) {
        if (task.isOpenPool) {
            // Ambil tiket
            AlertDialog.Builder(requireContext())
                .setTitle("✋ Ambil Tugas SPK #${task.id}")
                .setMessage("Apakah Anda ingin mengambil tugas keluhan untuk pelanggan ${task.customerName}?")
                .setPositiveButton("Ambil Tugas") { _, _ -> takeTicket(task.id) }
                .setNegativeButton("Batal", null)
                .show()
        } else if (task.status == "open") {
            // Mulai pengerjaan
            updateTicketStatus(task.id, "in_progress", "Mulai pengerjaan oleh teknisi.")
        } else if (task.status == "in_progress") {
            // Selesaikan tiket dengan catatan
            showCompleteDialog(task)
        } else if (task.status in setOf("resolved", "closed", "done", "completed", "selesai")) {
            Toast.makeText(context, "Tiket #${task.id} sudah selesai.", Toast.LENGTH_SHORT).show()
        } else {
            Toast.makeText(context, "Status tiket #${task.id} belum terbaca, muat ulang dulu.", Toast.LENGTH_SHORT).show()
        }
    }

    private fun showCompleteDialog(task: TechTaskItem) {
        // Tidak ada lagi selesai cepat tanpa laporan stok. Setiap
        // perbaikan/pemasangan wajib lewat formulir pengerjaan lengkap:
        // foto, checklist, laporan stok (bahan atau tidak pakai bahan),
        // catatan, dan nama penerima + centang Pekerjaan diterima.
        AlertDialog.Builder(requireContext())
            .setTitle("🧰 Selesaikan Tiket #${task.id}")
            .setMessage(
                "Tiket untuk ${task.customerName} diselesaikan di Teknisi Lengkap. " +
                    "Laporan stok wajib dipilih: ada bahan terpakai (isi barang + jumlah) " +
                    "atau tidak pakai bahan. Tanpa itu tiket tidak bisa selesai."
            )
            .setPositiveButton("Buka Formulir Pengerjaan") { _, _ ->
                val fragment = TechOpsFragment().apply {
                    arguments = Bundle().apply { putInt("initialTicketId", task.id) }
                }
                parentFragmentManager.beginTransaction()
                    .replace(R.id.fragment_container, fragment)
                    .addToBackStack(null).commit()
            }
            .setNegativeButton("Batal", null)
            .show()
    }

    private val inFlight = mutableSetOf<String>()
    private fun takeTicket(ticketId: Int) {
        if (!inFlight.add("take_$ticketId")) { Toast.makeText(context, "Tiket sedang diambil, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch {
            val techId = CustomerApplication.sessionManager.getCustomerId()
            val url = "${getBaseUrl()}/api/customer/app/tech/tickets/take"
            val bodyJson = JSONObject().apply {
                put("ticketId", ticketId)
                if (techId > 0) put("techId", techId)
            }.toString()

            val respStr = withContext(Dispatchers.IO) {
                try {
                    val body = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(body).build()
                    val resp = httpClient().newCall(req).execute()
                    resp.body?.string()
                } catch (_: Exception) { null }
            }

            inFlight.remove("take_$ticketId")
            if (_binding == null) return@launch
            if (respStr != null) {
                try {
                    val json = JSONObject(respStr)
                    val msg = json.optString("message", "").trim().takeIf { it.isNotEmpty() && !it.equals("null", true) }
                        ?: if (json.optBoolean("success", false)) "Tiket #$ticketId berhasil diambil" else "Tiket gagal diambil"
                    if (json.optBoolean("success", false)) {
                        Toast.makeText(context, "✅ $msg", Toast.LENGTH_SHORT).show()
                        fetchDashboardData()
                    } else {
                        Toast.makeText(context, "⚠️ $msg", Toast.LENGTH_LONG).show()
                    }
                } catch (_: Exception) {
                    Toast.makeText(context, "Jawaban server tidak terbaca, tiket belum tentu terambil. Muat ulang.", Toast.LENGTH_LONG).show()
                    fetchDashboardData()
                }
            } else {
                Toast.makeText(context, "Gagal mengambil tiket. Periksa koneksi.", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun updateTicketStatus(ticketId: Int, status: String, notes: String) {
        if (!inFlight.add("status_$ticketId")) { Toast.makeText(context, "Status tiket sedang diperbarui, tunggu sebentar", Toast.LENGTH_SHORT).show(); return }
        viewLifecycleOwner.lifecycleScope.launch {
            val techId = CustomerApplication.sessionManager.getCustomerId()
            val url = "${getBaseUrl()}/api/customer/app/tech/tickets/update"
            val bodyJson = JSONObject().apply {
                put("ticketId", ticketId)
                if (techId > 0) put("techId", techId)
                put("status", status)
                put("notes", notes)
            }.toString()

            val respStr = withContext(Dispatchers.IO) {
                try {
                    val body = bodyJson.toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(body).build()
                    val resp = httpClient().newCall(req).execute()
                    resp.body?.string()
                } catch (_: Exception) { null }
            }

            inFlight.remove("status_$ticketId")
            if (_binding == null) return@launch
            if (respStr != null) {
                try {
                    val json = JSONObject(respStr)
                    val msg = json.optString("message", "").trim().takeIf { it.isNotEmpty() && !it.equals("null", true) }
                        ?: if (json.optBoolean("success", false)) "Status tiket berhasil diperbarui" else "Status tiket gagal diperbarui"
                    if (json.optBoolean("success", false)) {
                        Toast.makeText(context, "✅ $msg", Toast.LENGTH_SHORT).show()
                        fetchDashboardData()
                    } else {
                        Toast.makeText(context, "⚠️ $msg", Toast.LENGTH_LONG).show()
                    }
                } catch (_: Exception) {
                    Toast.makeText(context, "Jawaban server tidak terbaca, status belum tentu berubah. Muat ulang.", Toast.LENGTH_LONG).show()
                    fetchDashboardData()
                }
            } else {
                Toast.makeText(context, "Gagal memperbarui status tiket", Toast.LENGTH_SHORT).show()
            }
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

class TechTasksAdapter(
    private val tasks: List<TechTaskItem>,
    private val onWhatsAppClick: (TechTaskItem) -> Unit,
    private val onWhatsAppCallClick: (TechTaskItem) -> Unit,
    private val onMapsClick: (TechTaskItem) -> Unit,
    private val onActionClick: (TechTaskItem) -> Unit
) : RecyclerView.Adapter<TechTasksAdapter.ViewHolder>() {

    class ViewHolder(val binding: ItemTechTaskBinding) : RecyclerView.ViewHolder(binding.root)

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ViewHolder {
        val binding = ItemTechTaskBinding.inflate(LayoutInflater.from(parent.context), parent, false)
        return ViewHolder(binding)
    }

    override fun onBindViewHolder(holder: ViewHolder, position: Int) {
        val task = tasks[position]
        val b = holder.binding

        b.tvTaskId.text = "Tiket #${task.id}"
        b.tvCustomerName.text = task.customerName
        b.tvCustomerPhone.text = "📞 " + task.customerPhone
        b.tvCustomerAddress.text = "📍 " + task.customerAddress
        b.tvTaskSubject.text = task.subject
        b.tvTaskMessage.text = task.message
        b.tvTaskDate.text = "Waktu: " + task.createdAt

        if (task.notes.isNotBlank() && task.notes != "-") {
            b.tvTaskNotes.visibility = View.VISIBLE
            b.tvTaskNotes.text = "Catatan: " + task.notes
        } else {
            b.tvTaskNotes.visibility = View.GONE
        }

        // Status Badge & Action Button styling
        when (task.status.lowercase()) {
            "resolved", "closed", "done", "completed", "selesai" -> {
                b.tvTaskStatus.text = "🟢 SELESAI"
                b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#16A34A"))
                b.btnTaskAction.text = "✔ Selesai"
                b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#334155"))
                b.btnTaskAction.setTextColor(android.graphics.Color.parseColor("#94A3B8"))
                b.btnTaskAction.isEnabled = false
                b.btnTaskAction.alpha = 0.7f
            }
            "in_progress" -> {
                b.tvTaskStatus.text = "🔵 SEDANG DIKERJAKAN"
                b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#2563EB"))
                b.btnTaskAction.text = "✅ Selesaikan"
                b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#16A34A"))
                b.btnTaskAction.setTextColor(android.graphics.Color.WHITE)
                b.btnTaskAction.isEnabled = true
                b.btnTaskAction.alpha = 1.0f
            }
            else -> {
                if (task.isOpenPool) {
                    b.tvTaskStatus.text = "🟡 POOL BARU"
                    b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                    b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#D97706"))
                    b.btnTaskAction.text = "✋ Ambil Tugas"
                    b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#D97706"))
                    b.btnTaskAction.setTextColor(android.graphics.Color.WHITE)
                } else {
                    b.tvTaskStatus.text = "🟣 DITUGASKAN"
                    b.tvTaskStatus.setTextColor(android.graphics.Color.WHITE)
                    b.tvTaskStatus.setBackgroundColor(android.graphics.Color.parseColor("#7C3AED"))
                    b.btnTaskAction.text = "⚙ Mulai Proses"
                    b.btnTaskAction.backgroundTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.parseColor("#2563EB"))
                    b.btnTaskAction.setTextColor(android.graphics.Color.WHITE)
                }
                b.btnTaskAction.isEnabled = true
                b.btnTaskAction.alpha = 1.0f
            }
        }

        b.btnTaskWhatsapp.setOnClickListener { onWhatsAppClick(task) }
        b.btnTaskWhatsappCall.setOnClickListener { onWhatsAppCallClick(task) }
        b.btnTaskMaps.setOnClickListener { onMapsClick(task) }
        b.btnTaskAction.setOnClickListener { onActionClick(task) }
    }

    override fun getItemCount(): Int = tasks.size
}

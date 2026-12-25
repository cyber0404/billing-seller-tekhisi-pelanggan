package net.gobes.billing.ui.admin

import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.databinding.FragmentAdminBackupBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AdminBackupFragment : Fragment() {
    private var _binding: FragmentAdminBackupBinding? = null
    private val binding get() = _binding!!

    private val colorBg = Color.parseColor("#0F172A")
    private val colorCard = Color.parseColor("#1E293B")
    private val colorWhite = Color.parseColor("#FFFFFF")
    private val colorMuted = Color.parseColor("#94A3B8")
    private val colorAccent = Color.parseColor("#38BDF8")
    private val colorGreen = Color.parseColor("#4ADE80")
    private val colorYellow = Color.parseColor("#FACC15")
    private val colorRed = Color.parseColor("#EF4444")
    private val colorBlue = Color.parseColor("#3B82F6")

    private var backupList = mutableListOf<JSONObject>()
    private var autoBackupInfo: JSONObject? = null
    private var backupTotalSize: Double? = null
    private var backupSkipped = 0
    private var backupStale = false

    private fun httpClient() = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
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
        _binding = FragmentAdminBackupBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)

        binding.swipeRefresh.setOnRefreshListener {
            loadBackups()
        }

        loadBackups()
    }

    private var fetchSeq = 0
    private fun loadBackups() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++fetchSeq
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/backups"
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
            if (seq != fetchSeq || view == null) return@launch
            binding.swipeRefresh.isRefreshing = false

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (!net.gobes.billing.util.JsonRows.successTrue(json)) {
                        renderErrorUI(); return@launch
                    }
                    // Payload server: data = array backup, metadata
                    // (autoBackup/totalSize) di level atas. Bentuk lama
                    // data{backups[],autoBackup,totalSize} tetap diterima.
                    val dataObj = json.optJSONObject("data")
                    val arr = dataObj?.optJSONArray("backups")
                        ?: json.optJSONArray("data")
                        ?: json.optJSONArray("backups")
                        ?: throw Exception("daftar cadangan belum terbaca")
                    autoBackupInfo = dataObj?.optJSONObject("autoBackup")
                        ?: json.optJSONObject("autoBackup")
                    val sizeSrc = when {
                        dataObj?.has("totalSize") == true && !dataObj.isNull("totalSize") -> dataObj
                        json.has("totalSize") && !json.isNull("totalSize") -> json
                        else -> null
                    }
                    backupTotalSize = net.gobes.billing.util.JsonRows.strictCount(sizeSrc, "totalSize")?.toDouble()
                    val (rows, skipped) = AdminCrud.objects(arr)
                    backupList.clear(); backupList.addAll(rows)
                    backupSkipped = skipped
                    backupStale = false
                    renderUI()
                    return@launch
                } catch (_: Exception) {}
            }

            renderErrorUI()
        }
    }

    private fun formatFileSize(sizeObj: Any?): String {
        // Hanya angka byte bulat >= 0; string "999 MB"/negatif/objek
        // bukan ukuran terbaca.
        val n = when (sizeObj) {
            is Number -> sizeObj.toDouble()
                .takeIf { it.isFinite() && it >= 0 && it == Math.floor(it) }
            is String -> sizeObj.trim()
                .takeIf { Regex("^\\d+$").matches(it) }?.toDoubleOrNull()
            else -> null
        } ?: return "ukuran belum terbaca"
        return formatBytes(n)
    }

    private fun formatBytes(bytes: Double): String {
        if (!bytes.isFinite() || bytes < 0) return "ukuran belum terbaca"
        return when {
            bytes >= 1024 * 1024 * 1024 -> String.format(java.util.Locale("id", "ID"), "%.2f GB", bytes / (1024 * 1024 * 1024))
            bytes >= 1024 * 1024 -> String.format(java.util.Locale("id", "ID"), "%.2f MB", bytes / (1024 * 1024))
            bytes >= 1024 -> String.format(java.util.Locale("id", "ID"), "%.1f KB", bytes / 1024)
            else -> "${bytes.toLong()} B"
        }
    }

    /** Tanggal backup -> teks WIB; tidak terbaca = jujur belum terbaca. */
    private fun backupTimeText(backup: JSONObject): Pair<String, Long> {
        val tsKeys = listOf("modifiedTs", "createdTs", "timestamp", "mtime")
        for (k in tsKeys) {
            if (backup.has(k) && !backup.isNull(k)) {
                var ts = net.gobes.billing.util.JsonRows.strictLong(backup, k) ?: 0L
                if (ts in 1..9_999_999_999L) ts *= 1000L
                // Masa depan jauh = cap waktu rusak, bukan backup baru.
                if (ts > 0 && ts <= System.currentTimeMillis() + 86_400_000L)
                    return formatWib(ts) to ts
            }
        }
        val raw = listOf("date", "created_at", "createdAt", "modified")
            .firstNotNullOfOrNull { k ->
                net.gobes.billing.util.JsonRows.clean(backup, k)
                    .takeIf { it.isNotBlank() } }
            ?: return "tanggal belum terbaca" to 0L
        val ms = net.gobes.billing.util.parseTanggalIdMillis(raw)
            ?: return "tanggal belum terbaca" to 0L
        if (ms > System.currentTimeMillis() + 86_400_000L)
            return "tanggal belum terbaca" to 0L
        return formatWib(ms) to ms
    }

    private fun formatWib(ts: Long): String =
        java.text.SimpleDateFormat("d MMM yyyy HH:mm", Locale("id", "ID"))
            .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
            .format(java.util.Date(ts)) + " WIB"

    private fun renderUI() {
        val ctx = context ?: return
        val container = binding.contentContainer
        container.removeAllViews()

        // 1. Header & Action Card
        val headerCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 0, 0, 20) }
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCard)
        }
        val headerLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 28, 24, 28)
        }
        val tvHeaderTitle = TextView(ctx).apply {
            text = "💾 Cadangan Data (Cadangan)"
            setTextColor(colorWhite)
            textSize = 18f
            setTypeface(null, Typeface.BOLD)
        }
        val tvHeaderDesc = TextView(ctx).apply {
            text = "Buat salinan data sistem billing, invoice, dan profil pelanggan untuk menjaga keutuhan data server." +
                "\nTotal ukuran cadangan: " +
                (backupTotalSize?.let { formatBytes(it) } ?: "belum terbaca") +
                "\nBackup otomatis: " + (autoBackupInfo?.let { ab ->
                    val en = net.gobes.billing.util.JsonRows.strictBoolean(ab, "enabled")
                        ?: net.gobes.billing.util.JsonRows.strictBoolean(ab, "active")
                    when (en) {
                        true -> "aktif" + (net.gobes.billing.util.JsonRows
                            .clean(ab, "schedule").takeIf { it.isNotBlank() }
                            ?.let { " ($it)" } ?: " (jadwal belum terbaca)")
                        false -> "nonaktif"
                        null -> "status belum terbaca"
                    }
                } ?: "status belum terbaca")
            setTextColor(colorMuted)
            textSize = 12f
            setPaddingDp(0, 6, 0, 16)
        }

        val btnCreateBackup = Button(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                net.gobes.billing.util.dpPx(56)
            )
            text = "⚡ Buat Cadangan Basis Data Baru Sekarang"
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            setBackgroundColor(colorBlue)
            setTextColor(colorWhite)
            setOnClickListener {
                confirmCreateBackup()
            }
        }

        headerLayout.addView(tvHeaderTitle)
        headerLayout.addView(tvHeaderDesc)
        headerLayout.addView(btnCreateBackup)
        headerCard.addView(headerLayout)
        container.addView(headerCard)

        // Ringkasan status backup (tanggal WIB).
        val summaryCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMarginsDp(0, 0, 0, 20) }
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCard)
        }
        val summaryLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 24, 24, 24)
        }
        // Folder "update" adalah rollback updater, bukan backup yang
        // bisa dipulihkan; jangan dihitung sebagai backup terakhir.
        val restorable = backupList.filter {
            net.gobes.billing.util.JsonRows.clean(it, "type").lowercase() in
                setOf("database", "settings") ||
                net.gobes.billing.util.JsonRows.strictBoolean(it, "restorable") == true
        }
        // Hanya yang TERBUKTI folder update dihitung rollback;
        // tipe tak dikenal bukan karangan rollback.
        val updateCount = backupList.count {
            net.gobes.billing.util.JsonRows.clean(it, "type").lowercase() == "update" }
        val unknownTypeCount = backupList.size - restorable.size - updateCount
        val latest = restorable.maxByOrNull { backupTimeText(it).second }
        val latestTs = latest?.let { backupTimeText(it).second } ?: 0L
        val ageHours = if (latestTs > 0)
            (System.currentTimeMillis() - latestTs) / 3_600_000.0 else -1.0
        val statusText = when {
            backupList.isEmpty() && backupSkipped > 0 ->
                "⚠️ Semua baris cadangan dari server belum terbaca — ini bukan berarti belum ada cadangan. Tarik untuk muat ulang."
            restorable.isEmpty() -> "🚨 Belum ada cadangan basis data/pengaturan. Buat cadangan sekarang."
            latestTs <= 0L -> "⚠️ Ada ${restorable.size} berkas cadangan, tanggal terbaru belum terbaca."
            ageHours > 36 -> "🚨 Cadangan terakhir sudah lama (${ageHours.toInt()} jam lalu), perlu cadangan baru."
            else -> "✅ Cadangan terakhir masih aman."
        }
        summaryLayout.addView(TextView(ctx).apply {
            text = "Ringkasan Status Cadangan"
            setTextColor(colorWhite); textSize = 15f; setTypeface(null, Typeface.BOLD)
        })
        summaryLayout.addView(TextView(ctx).apply {
            text = statusText + "\n" +
                "Terbaru: " + (latest?.let { backupTimeText(it).first } ?: "belum ada") +
                " • Berkas cadangan: ${restorable.size}" +
                (if (updateCount > 0) " • Folder rollback update: $updateCount (bukan cadangan)" else "") +
                (if (unknownTypeCount > 0) " • $unknownTypeCount berkas tipe belum terbaca" else "") +
                (if (backupSkipped > 0) " • $backupSkipped baris cadangan belum terbaca tidak ditampilkan" else "") +
                (if (backupStale) " • ⚠️ Gagal memuat ulang, daftar ini data lama/basi" else "") +
                if (backupList.size > 20) " • ditampilkan 20 terbaru (sebagian)" else ""
            setTextColor(colorMuted); textSize = 12.5f; setPaddingDp(0, 8, 0, 0)
            setLineSpacing(dpPxF(5f), 1f)
        })
        summaryCard.addView(summaryLayout)
        container.addView(summaryCard)

        // 2. Backups List Section
        val tvListTitle = TextView(ctx).apply {
            text = "📦 Berkas Cadangan Tersimpan (${minOf(backupList.size, 20)} dari ${backupList.size})"
            setTextColor(colorAccent)
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setPaddingDp(8, 6, 8, 12)
        }
        container.addView(tvListTitle)

        if (backupList.isEmpty()) {
            val emptyCard = CardView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
                radius = dpPxF(24f)
                setCardBackgroundColor(colorCard)
            }
            val emptyLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                setPaddingDp(24, 32, 24, 32)
            }
            val tvEmpty = TextView(ctx).apply {
                text = if (backupSkipped > 0)
                    "Semua baris cadangan dari server belum terbaca — ini bukan berarti berkas cadangan kosong. Tarik untuk muat ulang."
                    else "Belum ada berkas cadangan yang tersimpan."
                setTextColor(colorMuted)
                textSize = 13f
            }
            emptyLayout.addView(tvEmpty)
            emptyCard.addView(emptyLayout)
            container.addView(emptyCard)
            return
        }

        // List of Backup Cards
        for (backup in backupList.sortedByDescending { backupTimeText(it).second }.take(20)) {
            val name = net.gobes.billing.util.JsonRows.clean(backup, "name")
                .ifBlank { "Nama berkas belum terbaca" }
            val sizeRaw = backup.opt("size")
            val sizeFormatted = formatFileSize(sizeRaw)
            val date = backupTimeText(backup).first

            val card = CardView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMarginsDp(0, 0, 0, 16) }
                radius = dpPxF(24f)
                setCardBackgroundColor(colorCard)
            }

            val cardLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPaddingDp(24, 24, 24, 24)
            }

            // Top Row
            val topRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val tvIcon = TextView(ctx).apply {
                text = "🗄️"
                textSize = 20f
                setPaddingDp(0, 0, 16, 0)
            }
            val tvName = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = name
                setTextColor(colorWhite)
                textSize = 13.5f
                setTypeface(null, Typeface.BOLD)
            }
            val tvSize = TextView(ctx).apply {
                text = sizeFormatted
                setTextColor(colorGreen)
                textSize = 12f
                setTypeface(null, Typeface.BOLD)
            }
            topRow.addView(tvIcon)
            topRow.addView(tvName)
            topRow.addView(tvSize)
            cardLayout.addView(topRow)

            // Date Row
            val typeLabel = when (net.gobes.billing.util.JsonRows.clean(backup, "type").lowercase()) {
                "database" -> "🗄️ Basis data"
                "settings" -> "⚙️ Pengaturan"
                "update" -> "🔄 Rollback update (bukan cadangan)"
                else -> "Jenis belum terbaca"
            }
            val tvDate = TextView(ctx).apply {
                text = "$typeLabel • 📅 Dibuat: $date"
                setTextColor(colorMuted)
                textSize = 11.5f
                setPaddingDp(24, 6, 0, 0)
            }
            cardLayout.addView(tvDate)

            card.addView(cardLayout)
            container.addView(card)
        }
    }

    private fun confirmCreateBackup() {
        val ctx = context ?: return
        AlertDialog.Builder(ctx)
            .setTitle("💾 Konfirmasi Cadangan")
            .setMessage("Apakah Anda yakin ingin membuat cadangan basis data baru sekarang? Proses ini akan membuat snapshot lengkap data sistem.")
            .setPositiveButton("Ya, Buat Cadangan") { _, _ ->
                processCreateBackup()
            }
            .setNegativeButton("Batal", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private var creatingBackup = false
    private fun processCreateBackup() {
        val ctx = context ?: return
        if (creatingBackup) {
            Toast.makeText(ctx, "Cadangan sedang dibuat, tunggu sebentar.", Toast.LENGTH_SHORT).show()
            return
        }
        creatingBackup = true
        Toast.makeText(ctx, "Membuat cadangan basis data di server...", Toast.LENGTH_SHORT).show()
        binding.swipeRefresh.isRefreshing = true

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/backup/create"
            val result = withContext(Dispatchers.IO) {
                try {
                    val emptyBody = "{}".toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(emptyBody).build()
                    httpClient().newCall(req).execute().use { resp ->
                        val parsed = resp.body?.string()?.let {
                            try { JSONObject(it) } catch (_: Exception) { null } }
                        // success=true pada HTTP error bukan sukses.
                        if (resp.isSuccessful) parsed else
                            JSONObject().put("success", false).put("message",
                                net.gobes.billing.util.JsonRows.clean(parsed, "message")
                                    .ifBlank { "Server menjawab HTTP ${resp.code}" })
                    }
                } catch (_: Exception) { null }
            }
            creatingBackup = false
            if (_binding == null) return@launch
            binding.swipeRefresh.isRefreshing = false

            if (net.gobes.billing.util.JsonRows.successTrue(result)) {
                Toast.makeText(ctx, "✅ Cadangan basis data berhasil dibuat!", Toast.LENGTH_LONG).show()
                loadBackups()
            } else {
                Toast.makeText(ctx, net.gobes.billing.util.JsonRows.clean(result, "message")
                    .takeIf { it.isNotBlank() }
                    ?: "Gagal membuat cadangan di server", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun renderErrorUI() {
        if (backupList.isNotEmpty()) {
            backupStale = true
            renderUI()
            return
        }
        val ctx = context ?: return
        val container = binding.contentContainer
        container.removeAllViews()

        val card = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCard)
        }
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPaddingDp(24, 32, 24, 32)
        }
        val tvErr = TextView(ctx).apply {
            text = "⚠️ Gagal mengambil daftar berkas cadangan.\nTarik ke bawah untuk memuat ulang."
            setTextColor(colorMuted)
            textSize = 13f
            gravity = Gravity.CENTER
        }
        val btnRetry = Button(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
            text = "Coba Lagi"
            setTextColor(colorAccent)
            setOnClickListener { loadBackups() }
        }
        layout.addView(tvErr)
        layout.addView(btnRetry)
        card.addView(layout)
        container.addView(card)
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

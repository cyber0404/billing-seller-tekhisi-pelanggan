package net.gobes.billing.ui.admin

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.databinding.FragmentAdminMonitoringBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.dpPx
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AdminMonitoringFragment : Fragment() {

    private var _binding: FragmentAdminMonitoringBinding? = null
    private val binding get() = _binding!!

    private val colorBgDark = Color.parseColor("#0F172A")
    private val colorCardDark = Color.parseColor("#1E293B")
    private val colorTextWhite = Color.parseColor("#FFFFFF")
    private val colorTextMuted = Color.parseColor("#94A3B8")
    private val colorAccent = Color.parseColor("#38BDF8")
    private val colorGreen = Color.parseColor("#4ADE80")
    private val colorYellow = Color.parseColor("#FACC15")
    private val colorRed = Color.parseColor("#EF4444")
    private val colorBlue = Color.parseColor("#3B82F6")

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
        inflater: LayoutInflater,
        container: ViewGroup?,
        savedInstanceState: Bundle?
    ): View {
        _binding = FragmentAdminMonitoringBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)

        binding.swipeRefresh.setColorSchemeColors(colorAccent, colorBlue, colorGreen)
        binding.swipeRefresh.setProgressBackgroundColorSchemeColor(colorCardDark)

        binding.swipeRefresh.setOnRefreshListener {
            loadMonitoringData()
        }

        loadMonitoringData()
    }

    private var fetchSeq = 0
    private fun loadMonitoringData() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val seq = ++fetchSeq
        val ctx = context ?: return
        binding.swipeRefresh.isRefreshing = true

        val container = binding.contentContainer
        container.removeAllViews()

        val pb = ProgressBar(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                setMarginsDp(0, 80, 0, 80)
            }
        }
        container.addView(pb)

        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/monitoring"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder()
                        .url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (e: Exception) {
                    null
                }
            }

            if (seq != fetchSeq || view == null) return@launch
            binding.swipeRefresh.isRefreshing = false
            container.removeView(pb)

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    val data = if (net.gobes.billing.util.JsonRows.successTrue(json))
                        json.optJSONObject("data") else null
                    if (data != null) {
                        renderMonitoring(data)
                        return@launch
                    }
                } catch (e: Exception) {
                    // Fallthrough to error
                }
            }

            renderEmptyState("Gagal memuat status monitoring sistem.")
            if (isAdded) {
                Toast.makeText(ctx, "Gagal mengambil data monitoring", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun renderMonitoring(data: JSONObject) {
        val ctx = context ?: return
        val container = binding.contentContainer
        container.removeAllViews()

        // 1. Header Card
        val headerCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 0, 0, 20)
            }
            radius = dpPxF(24f)
            cardElevation = dpPxF(4f)
            setCardBackgroundColor(colorCardDark)
        }

        val headerLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 28, 24, 28)
        }

        val tvTitle = TextView(ctx).apply {
            text = "📊 Pemantauan Server & Node"
            setTextColor(colorTextWhite)
            textSize = 18f
            setTypeface(null, Typeface.BOLD)
        }

        val tvSub = TextView(ctx).apply {
            val platform = net.gobes.billing.util.JsonRows.clean(data, "platform")
                .ifBlank { "belum terbaca" }
            val nodeVer = net.gobes.billing.util.JsonRows.clean(data, "nodeVersion")
                .ifBlank { "belum terbaca" }
            text = "Platform: $platform • Node: $nodeVer"
            setTextColor(colorTextMuted)
            textSize = 12f
            setPaddingDp(0, 6, 0, 0)
        }

        headerLayout.addView(tvTitle)
        headerLayout.addView(tvSub)
        headerCard.addView(headerLayout)
        container.addView(headerCard)

        // 2. Services Status Card
        val services = data.optJSONObject("services")
        if (services != null) {
            val servicesCard = createCard(ctx)
            val servicesLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPaddingDp(24, 28, 24, 28)
            }

            val tvSecServices = createSectionTitle(ctx, "⚙️ Status Layanan Utama")
            servicesLayout.addView(tvSecServices)

            val mikrotikStatus = net.gobes.billing.util.JsonRows.clean(services, "mikrotik")
                .ifBlank { "unknown" }
            val whatsappStatus = net.gobes.billing.util.JsonRows.clean(services, "whatsapp")
                .ifBlank { "unknown" }
            val databaseStatus = net.gobes.billing.util.JsonRows.clean(services, "database")
                .ifBlank { "unknown" }

            servicesLayout.addView(createServiceRow(ctx, "MikroTik Gateway", mikrotikStatus))
            servicesLayout.addView(createServiceRow(ctx, "Layanan Bot WhatsApp", whatsappStatus))
            servicesLayout.addView(createServiceRow(ctx, "Basis data SQLite/Engine", databaseStatus))

            servicesCard.addView(servicesLayout)
            container.addView(servicesCard)
        } else {
            container.addView(createCard(ctx).apply {
                addView(TextView(ctx).apply {
                    text = "⚙️ Status layanan belum terbaca dari server."
                    setTextColor(colorYellow); textSize = 13f
                    setPaddingDp(24, 20, 24, 20)
                })
            })
        }

        // 3. CPU Card
        val cpu = data.optJSONObject("cpu")
        if (cpu != null) {
            val cpuPercent = net.gobes.billing.util.JsonRows.strictPercent(cpu, "percent")?.toInt()
            val cpuCores = net.gobes.billing.util.JsonRows.strictCountInt(cpu, "cores")?.takeIf { it > 0 }
            val cpuModel = net.gobes.billing.util.JsonRows.clean(cpu, "model")

            val cpuCard = createCard(ctx)
            val cpuLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPaddingDp(24, 28, 24, 28)
            }

            val cpuHeaderRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }

            val tvCpuTitle = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = "🖥️ CPU Processor"
                setTextColor(colorTextWhite)
                textSize = 15f
                setTypeface(null, Typeface.BOLD)
            }

            val tvCpuPercent = TextView(ctx).apply {
                text = cpuPercent?.let { "$it%" } ?: "belum terbaca"
                setTextColor(getMetricColor(cpuPercent))
                textSize = 17f
                setTypeface(null, Typeface.BOLD)
            }

            cpuHeaderRow.addView(tvCpuTitle)
            cpuHeaderRow.addView(tvCpuPercent)
            cpuLayout.addView(cpuHeaderRow)

            val tvCpuModel = TextView(ctx).apply {
                text = cpuModel.ifBlank { "Model CPU belum terbaca" } +
                    " (" + (cpuCores?.toString() ?: "jumlah core belum terbaca") +
                    " Core) • % = rata-rata sejak server menyala, bukan saat ini"
                setTextColor(colorTextMuted)
                textSize = 12f
                setPaddingDp(0, 4, 0, 8)
            }
            cpuLayout.addView(tvCpuModel)

            cpuLayout.addView(createProgressBar(ctx, cpuPercent))

            cpuCard.addView(cpuLayout)
            container.addView(cpuCard)
        } else container.addView(missingCard(ctx, "🖥️ CPU belum terbaca dari server."))

        // 4. Memory (RAM) Card
        val memory = data.optJSONObject("memory")
        if (memory != null) {
            val memPercent = net.gobes.billing.util.JsonRows.strictPercent(memory, "percent")?.toInt()
            val totalMem = net.gobes.billing.util.JsonRows.strictCount(memory, "total")
            val usedMem = net.gobes.billing.util.JsonRows.strictCount(memory, "used")
            val freeMem = net.gobes.billing.util.JsonRows.strictCount(memory, "free")

            val memCard = createCard(ctx)
            val memLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPaddingDp(24, 28, 24, 28)
            }

            val memHeaderRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }

            val tvMemTitle = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = "💾 RAM (Memory)"
                setTextColor(colorTextWhite)
                textSize = 15f
                setTypeface(null, Typeface.BOLD)
            }

            val tvMemPercent = TextView(ctx).apply {
                text = memPercent?.let { "$it%" } ?: "belum terbaca"
                setTextColor(getMetricColor(memPercent))
                textSize = 17f
                setTypeface(null, Typeface.BOLD)
            }

            memHeaderRow.addView(tvMemTitle)
            memHeaderRow.addView(tvMemPercent)
            memLayout.addView(memHeaderRow)

            val tvMemDetails = TextView(ctx).apply {
                text = "Terpakai: " + (usedMem?.let { formatBytes(it) } ?: "belum terbaca") +
                    " / " + (totalMem?.let { formatBytes(it) } ?: "belum terbaca") +
                    " (Tersedia: " + (freeMem?.let { formatBytes(it) } ?: "belum terbaca") + ")"
                setTextColor(colorTextMuted)
                textSize = 12f
                setPaddingDp(0, 4, 0, 8)
            }
            memLayout.addView(tvMemDetails)

            memLayout.addView(createProgressBar(ctx, memPercent))

            memCard.addView(memLayout)
            container.addView(memCard)
        } else container.addView(missingCard(ctx, "💾 RAM belum terbaca dari server."))

        // 5. Disk Storage Card
        val disk = data.optJSONObject("disk")
        if (disk != null) {
            val diskPercent = net.gobes.billing.util.JsonRows.strictPercent(disk, "percent")?.toInt()
            val totalDisk = net.gobes.billing.util.JsonRows.strictCount(disk, "total")
            val usedDisk = net.gobes.billing.util.JsonRows.strictCount(disk, "used")
            val freeDisk = net.gobes.billing.util.JsonRows.strictCount(disk, "free")

            val diskCard = createCard(ctx)
            val diskLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPaddingDp(24, 28, 24, 28)
            }

            val diskHeaderRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }

            val tvDiskTitle = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = "💽 Disk Storage"
                setTextColor(colorTextWhite)
                textSize = 15f
                setTypeface(null, Typeface.BOLD)
            }

            val tvDiskPercent = TextView(ctx).apply {
                text = if (totalDisk != null && totalDisk > 0 && diskPercent != null) "$diskPercent%" else "belum terbaca"
                setTextColor(getMetricColor(diskPercent))
                textSize = 17f
                setTypeface(null, Typeface.BOLD)
            }

            diskHeaderRow.addView(tvDiskTitle)
            diskHeaderRow.addView(tvDiskPercent)
            diskLayout.addView(diskHeaderRow)

            val tvDiskDetails = TextView(ctx).apply {
                text = if (totalDisk != null && totalDisk > 0)
                    "Terpakai: " + (usedDisk?.let { formatBytes(it) } ?: "belum terbaca") +
                    " / " + formatBytes(totalDisk) +
                    " (Bebas: " + (freeDisk?.let { formatBytes(it) } ?: "belum terbaca") + ")"
                    else "Ukuran disk belum terbaca dari server."
                setTextColor(colorTextMuted)
                textSize = 12f
                setPaddingDp(0, 4, 0, 8)
            }
            diskLayout.addView(tvDiskDetails)

            diskLayout.addView(createProgressBar(ctx,
                if (totalDisk != null && totalDisk > 0) diskPercent else null))

            diskCard.addView(diskLayout)
            container.addView(diskCard)
        } else container.addView(missingCard(ctx, "💽 Disk belum terbaca dari server."))

        // 6. Uptime & Node Version Card
        val uptimeSeconds = net.gobes.billing.util.JsonRows.strictCount(data, "uptime")
        val uptimeCard = createCard(ctx)
        val uptimeLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 28, 24, 28)
        }

        val tvUptimeSec = createSectionTitle(ctx, "⏱️ Server Waktu aktif & Lingkungan")
        uptimeLayout.addView(tvUptimeSec)

        val tvUptimeVal = TextView(ctx).apply {
            text = if (uptimeSeconds != null && uptimeSeconds > 0)
                formatUptime(uptimeSeconds) else "Waktu aktif belum terbaca"
            setTextColor(if (uptimeSeconds != null && uptimeSeconds > 0)
                colorGreen else colorTextMuted)
            textSize = 16f
            setTypeface(null, Typeface.BOLD)
            setPaddingDp(0, 4, 0, 6)
        }
        uptimeLayout.addView(tvUptimeVal)

        val tvUptimeDesc = TextView(ctx).apply {
            text = "Waktu nyala server sejak booting terakhir tanpa mulai ulang."
            setTextColor(colorTextMuted)
            textSize = 11.5f
        }
        uptimeLayout.addView(tvUptimeDesc)

        uptimeCard.addView(uptimeLayout)
        container.addView(uptimeCard)
    }

    private fun createCard(ctx: Context): CardView {
        return CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 0, 0, 20)
            }
            radius = dpPxF(24f)
            cardElevation = dpPxF(3f)
            setCardBackgroundColor(colorCardDark)
        }
    }

    private fun createSectionTitle(ctx: Context, title: String): TextView {
        return TextView(ctx).apply {
            text = title
            setTextColor(colorTextWhite)
            textSize = 15f
            setTypeface(null, Typeface.BOLD)
            setPaddingDp(0, 0, 0, 10)
        }
    }

    private fun createServiceRow(ctx: Context, name: String, status: String): LinearLayout {
        val row = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPaddingDp(0, 8, 0, 8)
        }

        val tvName = TextView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            text = name
            setTextColor(colorTextWhite)
            textSize = 13.5f
        }

        // "configured" = terdaftar di database, BUKAN bukti terhubung.
        val isOk = status.equals("ok", true) || status.equals("connected", true) ||
                status.equals("active", true)

        val badgeText = when {
            status.equals("connected", true) -> "● TERHUBUNG"
            status.equals("configured", true) -> "● TERDAFTAR (belum bukti terhubung)"
            status.equals("not_configured", true) -> "○ BELUM DIATUR"
            status.equals("unknown", true) || status.isBlank() || status.equals("null", true) -> "○ BELUM TERBACA"
            status.equals("error", true) -> "● GAGAL DIBACA"
            status.equals("ok", true) -> "● NORMAL"
            status.equals("disconnected", true) -> "● TERPUTUS"
            status.equals("not_available", true) -> "● NONAKTIF"
            else -> "○ BELUM TERBACA"
        }

        val isBad = status.equals("error", true) ||
            status.equals("disconnected", true)
        val badgeColor = when {
            isOk -> colorGreen; isBad -> colorRed; else -> colorTextMuted }
        val badgeBg = Color.parseColor(when {
            isOk -> "#224ADE80"; isBad -> "#22EF4444"; else -> "#2294A3B8" })

        val badgeDrawable = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dpPxF(14f)
            setColor(badgeBg)
        }

        val tvBadge = TextView(ctx).apply {
            text = badgeText
            setTextColor(badgeColor)
            textSize = 11f
            setTypeface(null, Typeface.BOLD)
            setPaddingDp(16, 6, 16, 6)
            background = badgeDrawable
        }

        row.addView(tvName)
        row.addView(tvBadge)
        return row
    }

    private fun missingCard(ctx: Context, text: String): CardView =
        createCard(ctx).apply {
            addView(TextView(ctx).apply {
                this.text = text; setTextColor(colorYellow); textSize = 13f
                setPaddingDp(24, 20, 24, 20)
            })
        }

    private fun createProgressBar(context: Context, percent: Int?): View {
        // Persen hilang = rel netral TANPA isian (bukan penuh,
        // bukan hijau 0%); label teks di atasnya "belum terbaca".
        val safePercent = percent?.coerceIn(0, 100) ?: 0
        val progressColor = getMetricColor(percent)
        val bg = LinearLayout(context).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpPx(9)
            ).apply {
                setMarginsDp(0, 10, 0, 10)
            }
            val bgDrawable = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpPxF(9f)
                setColor(Color.parseColor("#334155"))
            }
            background = bgDrawable
            orientation = LinearLayout.HORIZONTAL
            weightSum = 100f
            contentDescription = percent?.let { "$it persen" }
                ?: "Persentase belum terbaca"
        }

        val fill = View(context).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, safePercent.toFloat())
            val fillDrawable = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpPxF(9f)
                setColor(if (percent == null) Color.parseColor("#475569") else progressColor)
            }
            background = fillDrawable
        }

        val emptySpace = View(context).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, (100 - safePercent).toFloat())
        }

        bg.addView(fill)
        bg.addView(emptySpace)
        return bg
    }

    private fun getMetricColor(percent: Int?): Int {
        return when {
            percent == null -> colorTextMuted
            percent >= 85 -> colorRed
            percent >= 60 -> colorYellow
            else -> colorGreen
        }
    }

    private fun formatBytes(bytes: Long): String {
        if (bytes <= 0) return "0 B"
        val units = arrayOf("B", "KB", "MB", "GB", "TB")
        val digitGroups = (Math.log10(bytes.toDouble()) / Math.log10(1024.0)).toInt()
        val groupIndex = digitGroups.coerceIn(0, units.size - 1)
        val value = bytes / Math.pow(1024.0, groupIndex.toDouble())
        return String.format(java.util.Locale("id", "ID"), "%.1f %s", value, units[groupIndex])
    }

    private fun formatUptime(seconds: Long): String {
        if (seconds <= 0) return "0 Menit"
        val days = seconds / 86400
        val hours = (seconds % 86400) / 3600
        val minutes = (seconds % 3600) / 60
        val secs = seconds % 60
        val parts = mutableListOf<String>()
        if (days > 0) parts.add("$days Hari")
        if (hours > 0) parts.add("$hours Jam")
        if (minutes > 0) parts.add("$minutes Menit")
        if (parts.isEmpty()) parts.add("$secs Detik")
        return parts.joinToString(" ")
    }

    private fun renderEmptyState(message: String) {
        val ctx = context ?: return
        val container = binding.contentContainer

        val emptyCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 40, 0, 0)
            }
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCardDark)
        }

        val emptyLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPaddingDp(24, 32, 24, 32)
        }

        val tvIcon = TextView(ctx).apply {
            text = "📊"
            textSize = 36f
            gravity = Gravity.CENTER
        }

        val tvMsg = TextView(ctx).apply {
            text = message
            setTextColor(colorTextMuted)
            textSize = 13f
            gravity = Gravity.CENTER
            setPaddingDp(0, 16, 0, 0)
        }

        emptyLayout.addView(tvIcon)
        emptyLayout.addView(tvMsg)
        emptyCard.addView(emptyLayout)
        container.addView(emptyCard)
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

package net.gobes.billing.ui.tech

import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.gobes.billing.service.TechMonitorPoller
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.max

/**
 * Dashboard Monitoring Teknisi (v144): user online/offline/terisolir,
 * traffic semua MikroTik (berapa pun) + total, PPPoE/voucher terpisah,
 * grafik traffic 1 jam, OLT/ONU/RX terlemah/PON, offline terlama,
 * sering putus-nyambung, peta gangguan area/ODP, riwayat notifikasi,
 * buat tiket dari user offline, Mode TV NOC.
 * Angka apa adanya dari server; belum terbaca ditampilkan "—".
 */
class TechMonitorFragment : Fragment() {
    private lateinit var root: LinearLayout
    private lateinit var statusText: TextView
    private var data: JSONObject? = null
    private var filterState = "semua"
    private var searchQuery = ""
    private var userVisibleLimit = 20
    private var highlightCustomerId: Long = 0L
    private var scrollView: ScrollView? = null
    private var refreshGen = 0
    private var refreshInFlight = false
    private var searchField: EditText? = null
    private var activeTab = "user"
    private var userSubTab = "pppoe"
    private val expanded = mutableSetOf<String>()
    private val tabDefs = listOf(
        "user" to "👥 Pengguna", "mikrotik" to "📡 MikroTik",
        "olt" to "📶 OLT/ONU", "peta" to "🗺️ Peta"
    )
    private val filterDefs = listOf(
        "semua" to "Semua", "online" to "🟢 Terhubung",
        "offline" to "🔴 Terputus", "isolated" to "⛔ Isolir",
        "unknown" to "⚪ Belum diketahui"
    )
    private var lastSuccessAtMs: Long = 0L
    private var lastRefreshError: String = ""
    private var trafficStaleSinceMs: Long = 0L
    // Sukses trafik terakhir: umur basi dihitung dari sini, bukan
    // dari kegagalan pertama (yang membuat umur tampak lebih muda).
    private var trafficLastSuccessMs: Long = 0L
    private val whatsAppCallPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { WhatsAppCall.onPermissionResult(this) }

    companion object {
        private const val SHELL_COUNT = 7
        fun newInstance(customerId: Long = 0L): TechMonitorFragment =
            TechMonitorFragment().apply {
                arguments = Bundle().apply { putLong("customer_id", customerId) }
            }
        fun newInstance(customerId: Int): TechMonitorFragment =
            newInstance(customerId.toLong())
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        highlightCustomerId = arguments?.getLong("customer_id", 0L)
            ?.takeIf { it > 0 } ?: (arguments?.getInt("customer_id", 0) ?: 0).toLong()
        savedInstanceState?.let { st ->
            activeTab = st.getString("active_tab", activeTab) ?: activeTab
            userSubTab = st.getString("user_sub_tab", userSubTab) ?: userSubTab
            filterState = st.getString("filter_state", filterState) ?: filterState
            searchQuery = st.getString("search_query", searchQuery) ?: searchQuery
            userVisibleLimit = st.getInt("user_limit", userVisibleLimit)
            expanded.clear()
            expanded.addAll(st.getStringArrayList("expanded") ?: emptyList())
        }
        val ctx = requireContext()
        val scroll = ScrollView(ctx).apply { setBackgroundColor(Color.parseColor("#0B132B")) }
        scrollView = scroll
        root = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(14), dp(14), dp(96))
        }
        scroll.addView(root)
        return scroll
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("active_tab", activeTab)
        outState.putString("user_sub_tab", userSubTab)
        outState.putString("filter_state", filterState)
        outState.putString("search_query", searchQuery)
        outState.putInt("user_limit", userVisibleLimit)
        outState.putStringArrayList("expanded", ArrayList(expanded))
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        // v188: layar kerja teknisi terkunci sebelum absen
        // masuk hari ini, dari pintu mana pun dibuka.
        if ((activity as? net.gobes.billing.ui.main.MainActivity)
                ?.guardTechAttendancePublic() == false) return
        super.onViewCreated(view, savedInstanceState)
        buildShell()
        refresh(force = true)
        viewLifecycleOwner.lifecycleScope.launch {
            while (isActive) {
                delay(30_000)
                if (isResumed) refresh(force = false)
            }
        }
        // Trafik ringan tiap 4 detik: angka bergerak nyata, bukan
        // menunggu snapshot penuh 30 detik.
        viewLifecycleOwner.lifecycleScope.launch {
            while (isActive) {
                delay(4_000)
                if (isResumed) refreshTraffic()
            }
        }
    }

    /** Cocok dengan kata pencarian aktif (kosong = semua tampil). */
    private fun matchesSearch(vararg parts: String): Boolean {
        val q = searchQuery.trim().lowercase()
        if (q.isEmpty()) return true
        return parts.joinToString(" ").lowercase().contains(q)
    }

    private fun clean(obj: JSONObject, key: String, fallback: String): String {
        if (obj.isNull(key)) return fallback
        val value = net.gobes.billing.util.JsonRows.clean(obj, key).trim()
        return if (value.isBlank() || value.equals("null", true) || value.equals("N/A", true) || value.equals("undefined", true) || value.equals("NaN", true) || value == "-") fallback else value
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun text(s: String, size: Float = 13f, color: String = "#F8FAFC", bold: Boolean = false): TextView =
        TextView(requireContext()).apply {
            text = s; textSize = size.coerceAtLeast(11f)
            setTextColor(Color.parseColor(color))
            if (bold) setTypeface(typeface, Typeface.BOLD)
        }

    private fun card(): LinearLayout = LinearLayout(requireContext()).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundColor(Color.parseColor("#1E293B"))
        setPadding(dp(12), dp(10), dp(12), dp(10))
        layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = dp(10) }
    }

    private fun sectionTitle(s: String): TextView =
        text(s, 15f, "#38BDF8", true).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(16) }
        }

    private fun button(label: String, color: String, onClick: () -> Unit): Button =
        Button(requireContext()).apply {
            text = label; textSize = 15f; typeface = android.graphics.Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor(color))
            layoutParams = LinearLayout.LayoutParams(0, dp(60), 1f).apply { marginEnd = dp(4) }
            setOnClickListener { onClick() }
        }

    private fun divider(): View = View(requireContext()).apply {
        setBackgroundColor(Color.parseColor("#334155"))
        layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(1)
        ).apply { topMargin = dp(14); bottomMargin = dp(2) }
    }

    private fun section(s: String) {
        root.addView(divider())
        root.addView(sectionTitle(s))
    }

    private fun toggleButton(label: String, key: String): Button =
        Button(requireContext()).apply {
            text = (if (expanded.contains(key)) "▲ Sembunyikan " else "▼ Lihat ") + label
            textSize = 13f; typeface = Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#334155"))
            minHeight = dp(48); setPadding(dp(14), dp(8), dp(14), dp(8))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(8) }
            setOnClickListener {
                if (expanded.contains(key)) expanded.remove(key) else expanded.add(key)
                render()
            }
        }

    private fun updateTabColors() {
        // Audit45 R3: tab/filter tidak hanya beda warna; status
        // terpilih terbaca pembaca layar.
        for ((key, label) in tabDefs) {
            val b = root.findViewWithTag<Button>("tab_$key") ?: continue
            b.isSelected = activeTab == key
            b.contentDescription = "Tab " + label +
                if (b.isSelected) ", terpilih" else ", tidak terpilih"
            b.backgroundTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor(if (activeTab == key) "#1D4ED8" else "#1E293B")
            )
        }
        for ((state, label) in filterDefs) {
            val b = root.findViewWithTag<Button>("filter_$state") ?: continue
            b.isSelected = filterState == state
            b.contentDescription = "Filter pengguna " + label +
                if (b.isSelected) ", terpilih" else ", tidak terpilih"
            b.backgroundTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor(if (filterState == state) "#1D4ED8" else "#334155")
            )
        }
    }

    private fun buildShell() {
        root.removeAllViews()
        root.addView(text("📡 Pemantauan Teknisi", 20f, "#FFFFFF", true))
        statusText = text("Memuat data jaringan…", 12f, "#CBD5E1")
        root.addView(statusText)
        val row = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(8) }
        }
        row.addView(button("🔄 Muat Ulang", "#2563EB") { refresh(force = true) })
        row.addView(button("📺 Mode TV NOC", "#7C3AED") {
            try { startActivity(Intent(requireContext(), TechTvActivity::class.java)) }
            catch (e: Exception) { toast("Mode TV gagal dibuka. Coba lagi.") }
        })
        row.addView(button("🔔 Riwayat", "#0891B2") { showHistory() })
        root.addView(row)

        // Cari di ATAS, dekat judul: ketik langsung menyaring isi tab
        // yang sedang dibuka (User/MikroTik/OLT/Peta), tidak lompat tab.
        val search = EditText(requireContext()).apply {
            searchField = this
            hint = "🔎 Cari di tab ini: nama / PPPoE / IP / area / ODP…"
            contentDescription = "Cari di tab ini: nama, PPPoE, IP, area, atau ODP"
            setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#94A3B8"))
            setBackgroundColor(Color.parseColor("#1E293B")); setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(10) }
            addTextChangedListener(object : TextWatcher {
                override fun afterTextChanged(s: Editable?) {
                    val q = s?.toString().orEmpty()
                    if (q != searchQuery) {
                        searchQuery = q; userVisibleLimit = 20
                        if (activeTab == "user" && userSubTab == "pppoe") renderUserListOnly()
                        else render()
                    }
                }
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            })
        }
        root.addView(search)

        root.addView(text("Filter daftar Pengguna:", 11f, "#94A3B8", true)
            .apply { setPadding(0, dp(8), 0, 0) })
        val chips = HorizontalScrollView(requireContext()).apply { isHorizontalScrollBarEnabled = false }
        val chipRow = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
        for ((state, label) in filterDefs) {
            chipRow.addView(Button(requireContext()).apply {
                tag = "filter_$state"
                text = label; textSize = 13f; typeface = Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, dp(48)
                ).apply { marginEnd = dp(6); topMargin = dp(8) }
                setPadding(dp(14), 0, dp(14), 0); includeFontPadding = false; maxLines = 1
                setOnClickListener {
                    filterState = state; userVisibleLimit = 20; activeTab = "user"; userSubTab = "pppoe"
                    updateTabColors(); render()
                }
            })
        }
        chips.addView(chipRow)
        root.addView(chips)

        // Tab utama: User | MikroTik | OLT/ONU | Peta. Satu tab tampil,
        // halaman tidak lagi memanjang semua bagian sekaligus.
        val tabRow = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(10) }
        }
        for ((key, label) in tabDefs) {
            tabRow.addView(Button(requireContext()).apply {
                tag = "tab_$key"
                text = label; textSize = 13f; typeface = Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
                layoutParams = LinearLayout.LayoutParams(0, dp(52), 1f).apply { marginEnd = dp(4) }
                setPadding(dp(2), 0, dp(2), 0); includeFontPadding = false; maxLines = 2; ellipsize = android.text.TextUtils.TruncateAt.END; isAllCaps = false; setAutoSizeTextTypeUniformWithConfiguration(10, 13, 1, android.util.TypedValue.COMPLEX_UNIT_SP)
                setOnClickListener { activeTab = key; updateTabColors(); render() }
            })
        }
        root.addView(tabRow)
        updateTabColors()
    }

    private fun refresh(force: Boolean) {
        if (refreshInFlight && !force) return
        val gen = ++refreshGen
        val scopeSnapshot = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
        refreshInFlight = true
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/monitoring" + if (force) "?force=1" else "")
            }
            if (gen == refreshGen) refreshInFlight = false
            if (!isAdded || gen != refreshGen ||
                net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot) return@launch
            if (result.ok) {
                data = result.json?.optJSONObject("data")
                lastSuccessAtMs = System.currentTimeMillis()
                trafficLastSuccessMs = lastSuccessAtMs
                lastRefreshError = ""
                render()
            } else {
                lastRefreshError = result.message
                if (data != null) render()
                statusText.text = "⚠️ Gagal memperbarui: ${result.message}" +
                    if (lastSuccessAtMs > 0) " • menampilkan data terakhir ${ageText(lastSuccessAtMs)} (basi)" else ""
                if (data == null && root.findViewWithTag<View>("monitor_error") == null) {
                    root.addView(card().apply {
                        tag = "monitor_error"
                        addView(text("Data monitoring belum bisa dimuat. ${result.message}", 13f, "#FCA5A5"))
                        addView(text("Pastikan server sudah diperbarui dan Anda sudah absen masuk.", 12f, "#CBD5E1"))
                    })
                }
            }
        }
    }

    private var trafficInFlight = false
    private fun refreshTraffic() {
        if (trafficInFlight || data == null) return
        val scopeSnapshot = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
        trafficInFlight = true
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/monitoring/traffic")
            }
            trafficInFlight = false
            if (!isAdded ||
                net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot) return@launch
            if (!result.ok) {
                if (trafficStaleSinceMs == 0L)
                    trafficStaleSinceMs = System.currentTimeMillis()
                // Perbarui label umur basi tiap gagal, jangan beku.
                if (::statusText.isInitialized && data != null) {
                    val since = trafficLastSuccessMs
                        .takeIf { it > 0 } ?: trafficStaleSinceMs
                    statusText.text = "⚠️ Trafik basi: data trafik " +
                        "terakhir ${ageText(since)} • mencoba lagi " +
                        "tiap 4 detik"
                }
                return@launch
            }
            trafficStaleSinceMs = 0L
            trafficLastSuccessMs = System.currentTimeMillis()
            val d = result.json?.optJSONObject("data") ?: return@launch
            val total = d.optJSONObject("trafficTotal")
            fun setTag(tag: String, value: String) {
                (root.findViewWithTag<TextView>(tag))?.text = value
            }
            setTag("traffic_total_wan", trafficLine("🌐 Gabungan Uplink", total?.optJSONObject("combined") ?: total?.optJSONObject("wan")))
            setTag("traffic_total_pppoe", trafficLine("🏠 PPPoE", total?.optJSONObject("pppoe")))
            setTag("traffic_total_voucher", trafficLine("🎟️ Voucher", total?.optJSONObject("voucher")))
            val routers = d.optJSONArray("routers") ?: JSONArray()
            for (i in 0 until routers.length()) {
                val r = routers.optJSONObject(i) ?: continue
                val traffic = r.optJSONObject("traffic")
                val wanName = traffic?.let { if (it.isNull("wanInterface")) "" else clean(it, "wanInterface", "") }
                    ?.trim()?.takeUnless { it.equals("null", true) }?.ifBlank { "belum dipilih" } ?: "belum dipilih"
                setTag("traffic_router_${clean(r, "key", "")}_wan", trafficLine("🌐 Uplink $wanName", traffic?.optJSONObject("wan")))
                for (kind in listOf("pppoe" to "🏠 PPPoE", "voucher" to "🎟️ Voucher")) {
                    val view = root.findViewWithTag<TextView>("traffic_router_${clean(r, "key", "")}_${kind.first}")
                    if (view != null) {
                        val sesi = view.text.toString().substringAfter(" • ", "")
                        view.text = trafficLine(kind.second, traffic?.optJSONObject(kind.first)) +
                            if (sesi.isNotBlank()) " • $sesi" else ""
                    }
                }
            }
            // Grafik ikut bergerak dari sampel nyata server.
            val chartBox = root.findViewWithTag<LinearLayout>("traffic_chart_box")
            val history = d.optJSONArray("trafficHistory")
            if (chartBox != null && history != null) {
                chartBox.removeAllViews()
                chartBox.addView(TrafficChartView(requireContext(), chartPoints(history)).apply {
                    layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(120))
                })
            }
        }
    }

    /** Titik grafik: sampel total; bila total belum ada, gabung sampel
     *  per-router pada waktu yang sama (tetap sampel nyata server). */
    private fun chartPoints(history: JSONArray): List<Triple<Long, Double?, Double?>> {
        val totalPoints = mutableListOf<Triple<Long, Double?, Double?>>()
        val byTs = sortedMapOf<Long, Pair<Double, Double>>()
        val byTsMissing = mutableMapOf<Long, Pair<Boolean, Boolean>>()
        for (i in 0 until history.length()) {
            val h = history.optJSONObject(i) ?: continue
            val rx = bps(h, "rxBps"); val tx = bps(h, "txBps")
            val ts = net.gobes.billing.util.JsonRows.strictLong(h, "ts")
                ?.takeIf { it > 0 } ?: continue
            if (net.gobes.billing.util.JsonRows.clean(h, "routerKey") == "total") {
                totalPoints.add(Triple(ts, rx, tx))
            } else {
                val cur = byTs[ts] ?: (0.0 to 0.0)
                byTs[ts] = (cur.first + (rx ?: 0.0)) to (cur.second + (tx ?: 0.0))
                val miss = byTsMissing[ts] ?: (false to false)
                byTsMissing[ts] = (miss.first || rx == null) to
                    (miss.second || tx == null)
            }
        }
        val sortedTotal = totalPoints.groupBy { it.first }.map { (ts, pts) ->
            // Timestamp dobel: hanya pakai bila semua sepakat; beda = celah.
            val rxs = pts.map { it.second }.distinct()
            val txs = pts.map { it.third }.distinct()
            Triple(ts,
                if (rxs.size == 1) rxs.first() else null,
                if (txs.size == 1) txs.first() else null)
        }.sortedBy { it.first }
        if (sortedTotal.count { it.second != null || it.third != null } >= 2) return sortedTotal
        val aggregate = byTs.map { (ts, v) ->
            val miss = byTsMissing[ts] ?: (true to true)
            Triple(ts,
                if (miss.first) null else v.first,
                if (miss.second) null else v.second)
        }
        return if (aggregate.size > sortedTotal.size) aggregate else sortedTotal
    }

    private fun fmtBps(v: Double?): String {
        if (v == null || !v.isFinite() || v < 0) return "—"
        return when {
            v >= 1_000_000_000 -> String.format(java.util.Locale("id", "ID"), "%.2f Gbps", v / 1e9)
            v >= 1_000_000 -> String.format(java.util.Locale("id", "ID"), "%.1f Mbps", v / 1e6)
            v >= 1_000 -> String.format(java.util.Locale("id", "ID"), "%.0f Kbps", v / 1e3)
            else -> String.format(java.util.Locale("id", "ID"), "%.0f bps", v)
        }
    }
    private fun bps(obj: JSONObject?, key: String): Double? =
        net.gobes.billing.util.JsonRows.strictDouble(obj, key)
            ?.takeIf { it >= 0 }
    private fun boolOrNull(o: JSONObject?, key: String): Boolean? =
        net.gobes.billing.util.JsonRows.strictBoolean(o, key)
    private fun pctText(o: JSONObject?, key: String): String =
        net.gobes.billing.util.JsonRows.strictPercent(o, key)
            ?.let { v -> if (v == Math.floor(v)) "${v.toInt()}%"
                else String.format(java.util.Locale("id", "ID"), "%.1f%%", v) }
            ?: "belum terbaca"
    private fun trafficLine(label: String, obj: JSONObject?): String {
        val rx = bps(obj, "rxBps"); val tx = bps(obj, "txBps")
        val suffix = when {
            rx == null || tx == null -> " (mengukur…)"
            net.gobes.billing.util.JsonRows.strictBoolean(obj, "rateKnown") != true -> " (sebagian)"
            else -> ""
        }
        return "$label ↓ ${fmtBps(rx)}  ↑ ${fmtBps(tx)}$suffix"
    }
    private fun intOrNull(o: JSONObject?, key: String): Int? =
        net.gobes.billing.util.JsonRows.strictCountInt(o, key)
    private fun numText(v: Int?): String = v?.toString() ?: "belum terbaca"

    /** Status OLT mentah server diterjemahkan; asing = belum terbaca,
     *  bukan teks Inggris mentah ke teknisi. */
    private fun oltStatusLabel(raw: String): String =
        when (raw.trim().lowercase()) {
            "online", "up", "connected", "active", "aktif" -> "terhubung"
            "offline", "down", "disconnected", "inactive" -> "terputus"
            "unknown", "" -> "belum diketahui"
            "degraded", "warning", "warn", "partial" -> "terganggu, perlu dicek"
            "critical", "error", "failed" -> "kritis, perlu dicek"
            "stale" -> "data basi"
            "disabled", "nonaktif" -> "nonaktif"
            else -> "status belum terbaca"
        }

    private fun ageText(sinceMs: Long): String {
        val sec = ((System.currentTimeMillis() - sinceMs) / 1000).coerceAtLeast(0)
        return when {
            sec < 60 -> "$sec detik lalu"
            sec < 3600 -> "${sec / 60} menit lalu"
            else -> "${sec / 3600} jam ${(sec % 3600) / 60} menit lalu"
        }
    }

    private fun render() {
        val d = data ?: return
        val savedScrollY = scrollView?.scrollY ?: 0
        val searchHadFocus = searchField?.hasFocus() == true
        val savedSelection = searchField?.selectionStart ?: searchQuery.length
        // Pertahankan shell (judul+cari+filter+tab), gambar ulang isi tab.
        while (root.childCount > SHELL_COUNT) root.removeViewAt(SHELL_COUNT)
        updateTabColors()
        val counts = d.optJSONObject("counts") ?: JSONObject()
        val serverTime = net.gobes.billing.util.JsonRows.strictLong(d, "serverTime")
            ?.takeIf { it > 0 && it <= System.currentTimeMillis() + 300_000L }
        val time = serverTime?.let {
            SimpleDateFormat("HH:mm:ss", Locale("id", "ID"))
                .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                .format(Date(it)) + " WIB" } ?: "belum terbaca"
        val serverAgeSec = serverTime?.let {
            ((System.currentTimeMillis() - it) / 1000).coerceAtLeast(0) } ?: 0L
        statusText.text = "Data jam $time" +
            (if (serverTime != null) " (umur ${ageText(System.currentTimeMillis() - serverAgeSec * 1000)})" else "") +
            " • ${numText(intOrNull(d, "routersConfigured"))} MikroTik • trafik tiap 4 detik" +
            if (trafficStaleSinceMs > 0) " • ⚠️ trafik basi, data terakhir ${ageText(trafficLastSuccessMs.takeIf { it > 0 } ?: trafficStaleSinceMs)}" else ""
        if (lastRefreshError.isNotBlank() && lastSuccessAtMs > 0) {
            root.addView(text("⚠️ Data basi: pembaruan terakhir gagal ($lastRefreshError). " +
                "Angka di bawah dari ${ageText(lastSuccessAtMs)}.", 12f, "#FBBF24", true)
                .apply { setPadding(0, dp(8), 0, 0) })
        } else if (serverAgeSec > 90) {
            root.addView(text("⚠️ Data basi: umur data server ${ageText(System.currentTimeMillis() - serverAgeSec * 1000)}.",
                12f, "#FBBF24", true).apply { setPadding(0, dp(8), 0, 0) })
        }
        val meta = d.optJSONObject("monitoringMeta")
        if (net.gobes.billing.util.JsonRows.strictBoolean(meta, "fallback") == true) {
            root.addView(text("⚠️ " + clean(meta, "label", "Sebagian data dari snapshot NOC cache."), 12f, "#FBBF24", true)
                .apply { setPadding(0, dp(8), 0, 0) })
        }
        when (activeTab) {
            "mikrotik" -> renderMikrotikTab(d, counts)
            "olt" -> renderOltTab(d, counts)
            "peta" -> renderPetaTab(d)
            else -> renderUserTab(d, counts)
        }
        scrollView?.post {
            scrollView?.scrollTo(0, savedScrollY)
            if (searchHadFocus) {
                searchField?.requestFocus()
                val len = searchField?.text?.length ?: 0
                searchField?.setSelection(savedSelection.coerceIn(0, len))
            }
        }
        if (highlightCustomerId > 0) {
            val users = d.optJSONArray("users") ?: JSONArray()
            for (i in 0 until users.length()) {
                val u = users.optJSONObject(i) ?: continue
                if (net.gobes.billing.util.JsonRows.strictIdLong(u, "id") == highlightCustomerId) {
                    highlightCustomerId = 0L
                    showCustomerActions(u)
                    break
                }
            }
        }
    }

    // ── Tab User ──
    private fun renderUserTab(d: JSONObject, counts: JSONObject) {
        // Sub-tab User: PPPoE | Voucher | AP Voucher. Voucher hanya
        // jumlah/sesi, kode/username voucher TIDAK pernah ditampilkan.
        val subRow = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(12) }
        }
        for ((key, label) in listOf("pppoe" to "🏠 PPPoE", "voucher" to "🎟️ Voucher", "ap" to "📡 AP Voucher")) {
            subRow.addView(Button(requireContext()).apply {
                text = label; textSize = 13f; typeface = Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
                backgroundTintList = android.content.res.ColorStateList.valueOf(
                    Color.parseColor(if (userSubTab == key) "#0891B2" else "#1E293B"))
                layoutParams = LinearLayout.LayoutParams(0, dp(48), 1f).apply { marginEnd = dp(4) }
                setPadding(dp(2), 0, dp(2), 0); includeFontPadding = false; maxLines = 1; ellipsize = null; isAllCaps = false; setAutoSizeTextTypeUniformWithConfiguration(11, 13, 1, android.util.TypedValue.COMPLEX_UNIT_SP)
                setOnClickListener { userSubTab = key; render() }
            })
        }
        root.addView(subRow)
        if (userSubTab == "voucher") { renderVoucherSubTab(d, counts); return }
        if (userSubTab == "ap") { renderApSubTab(d, counts); return }
        section("Pelanggan Tagihan (PPPoE)")
        val row = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
        fun stat(label: String, value: Int?, color: String, state: String) {
            val c = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
                setBackgroundColor(Color.parseColor(if (filterState == state) "#164E63" else "#1E293B"))
                setPadding(dp(6), dp(10), dp(6), dp(10))
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    .apply { marginEnd = dp(4) }
                setOnClickListener { filterState = state; userVisibleLimit = 20; updateTabColors(); render() }
            }
            c.addView(text(numText(value), if (value == null) 13f else 22f, color, true).apply { gravity = Gravity.CENTER })
            c.addView(text(label, 11f, "#E2E8F0", true).apply { gravity = Gravity.CENTER })
            row.addView(c)
        }
        stat("🟢 Terhubung", intOrNull(counts, "online"), "#4ADE80", "online")
        stat("🔴 Terputus", intOrNull(counts, "offline"), "#F87171", "offline")
        stat("⛔ Terisolir", intOrNull(counts, "isolated"), "#FBBF24", "isolated")
        stat("👥 Total", intOrNull(counts, "total"), "#38BDF8", "semua")
        root.addView(row)
        val ap = counts.optJSONObject("apVoucher")
        val secret = counts.optJSONObject("pppoeSecrets")
        val modem = d.optJSONObject("modem") ?: d.optJSONObject("olt")?.optJSONObject("modem")
        root.addView(text(
            "Sesi: PPPoE ${numText(intOrNull(counts, "pppoeActive"))} • Voucher ${numText(intOrNull(counts, "voucherActive"))} sesi / ${numText(intOrNull(counts, "voucherUsersOnline"))} user" +
                if ((intOrNull(counts, "unknown") ?: 0) > 0) " • Belum diketahui ${intOrNull(counts, "unknown")}" else "",
            12f, "#CBD5E1"
        ).apply { setPadding(0, dp(6), 0, 0) })
        root.addView(text(
            if (net.gobes.billing.util.JsonRows.strictBoolean(ap, "available") == true && intOrNull(ap, "online") != null)
                "📡 AP Voucher ${numText(intOrNull(ap, "online"))}/${numText(intOrNull(ap, "enabled"))} terhubung • 🔐 Akun PPPoE ${numText(intOrNull(secret, "online"))}/${numText(intOrNull(secret, "total"))}"
            else "📡 AP Voucher belum terbaca",
            12f, "#7DD3FC", true
        ).apply { setPadding(0, dp(4), 0, 0) })
        if (modem != null) {
            root.addView(text(
                "📶 Modem/ONT ${numText(intOrNull(modem, "online"))}/${numText(intOrNull(modem, "total"))} terhubung • terputus ${numText(intOrNull(modem, "offline"))} • lemah ${numText(intOrNull(modem, "weak"))} • kritis ${numText(intOrNull(modem, "critical"))}",
                12f, "#A5B4FC", true
            ).apply { setPadding(0, dp(4), 0, 0) })
        }

        // Hasil cari/filter langsung di bawah ringkasan.
        section(if (searchQuery.isNotBlank()) "Hasil Cari: \"$searchQuery\"" else "Daftar Pengguna")
        val listCard = card()
        listCard.tag = "user_list"
        root.addView(listCard)
        fillUserList(listCard)

        // Offline terlama ringkas: 5 dulu, sisanya dilipat.
        val offlineLongest = d.optJSONArray("offlineLongest") ?: JSONArray()
        if (offlineLongest.length() > 0) {
            section("🔴 Terputus Terlama")
            val c = card()
            val matchedOffline = (0 until offlineLongest.length())
                .mapNotNull { offlineLongest.optJSONObject(it) }
                .filter { u -> matchesSearch(clean(u, "name", ""), clean(u, "pppoeUsername", ""),
                    clean(u, "area", ""), clean(u, "odpName", ""), "terputus") }
            if (matchedOffline.isEmpty())
                c.addView(text("Tidak ada yang cocok pencarian \"$searchQuery\".", 12f, "#94A3B8"))
            val showAll = expanded.contains("offline") || searchQuery.isNotBlank()
            val limit = if (showAll) matchedOffline.size else minOf(5, matchedOffline.size)
            for (i in 0 until limit) {
                val u = matchedOffline[i]
                c.addView(userRow(u, "terputus ${clean(u, "offlineDuration", "")} • ${clean(u, "area", "area belum diatur")}"))
            }
            root.addView(c)
            if (matchedOffline.size > 5 && searchQuery.isBlank())
                root.addView(toggleButton("terputus terlama (${matchedOffline.size})", "offline"))
        }
        val flapping = d.optJSONArray("flapping") ?: JSONArray()
        if (flapping.length() > 0) {
            section("⚠️ Sering Putus-Nyambung (24 jam)")
            val c = card()
            val matchedFlap = (0 until flapping.length())
                .mapNotNull { flapping.optJSONObject(it) }
                .filter { f -> matchesSearch(clean(f, "name", ""), clean(f, "area", ""),
                    clean(f, "pppoeUsername", ""), "putus nyambung") }
            if (matchedFlap.isEmpty())
                c.addView(text("Tidak ada yang cocok pencarian \"$searchQuery\".", 12f, "#94A3B8"))
            val limit = if (expanded.contains("flapping") || searchQuery.isNotBlank())
                matchedFlap.size else minOf(5, matchedFlap.size)
            for (i in 0 until limit) {
                val f = matchedFlap[i]
                c.addView(text("• ${clean(f, "name", "Nama belum terbaca")} (${clean(f, "area", "area belum diatur")}): ${numText(intOrNull(f, "transitions24h"))}x berubah", 13f, "#FBBF24"))
            }
            root.addView(c)
            if (matchedFlap.size > 5 && searchQuery.isBlank())
                root.addView(toggleButton("sering putus-nyambung (${matchedFlap.size})", "flapping"))
        }
    }

    private fun renderVoucherSubTab(d: JSONObject, counts: JSONObject) {
        section("Pengguna Voucher (ringkasan)")
        val c = card()
        c.addView(text("🎟️ ${numText(intOrNull(counts, "voucherUsersOnline"))} user terhubung", 20f, "#38BDF8", true))
        c.addView(text("${numText(intOrNull(counts, "voucherActive"))} sesi hotspot aktif", 14f, "#E2E8F0"))
        val total = d.optJSONObject("trafficTotal")
        c.addView(text(trafficLine("🎟️ Lalu lintas Voucher", total?.optJSONObject("voucher")), 14f, "#E2E8F0")
            .apply { tag = "traffic_total_voucher"; setPadding(0, dp(6), 0, 0) })
        val routers = d.optJSONArray("routers") ?: JSONArray()
        var voucherRoutersShown = 0
        for (i in 0 until routers.length()) {
            val r = routers.optJSONObject(i) ?: continue
            if (clean(r, "role", "") != "voucher" && clean(r, "role", "") != "dual") continue
            if (!matchesSearch(clean(r, "name", ""), "voucher hotspot",
                    when (boolOrNull(r, "connected")) { true -> "terhubung"; false -> "terputus"; null -> "belum terbaca" })) continue
            voucherRoutersShown++
            val sessions = r.optJSONObject("sessions")
            c.addView(text(
                "${when (boolOrNull(r, "connected")) { true -> "🟢"; false -> "🚨"; null -> "❔" }} ${clean(r, "name", "MikroTik Voucher")}: " +
                    "${numText(intOrNull(sessions, "hotspotUsersOnline"))} user • ${numText(intOrNull(sessions, "hotspotOnline"))} sesi",
                13f, "#CBD5E1"
            ).apply { setPadding(0, dp(4), 0, dp(4)) })
        }
        if (voucherRoutersShown == 0 && searchQuery.isNotBlank())
            c.addView(text("Tidak ada MikroTik voucher cocok pencarian \"$searchQuery\".", 12f, "#FBBF24"))
        c.addView(text("Kode/nama pengguna voucher tidak ditampilkan di monitoring teknisi.", 11f, "#94A3B8")
            .apply { setPadding(0, dp(8), 0, 0) })
        root.addView(c)
    }

    private fun renderApSubTab(d: JSONObject, counts: JSONObject) {
        section("AP Voucher")
        val ap = d.optJSONObject("apVoucher")
        val c = card()
        if (net.gobes.billing.util.JsonRows.strictBoolean(ap, "available") != true) {
            c.addView(text("AP Voucher belum terbaca.", 13f, "#FBBF24"))
            root.addView(c); return
        }
        c.addView(text("📡 ${numText(intOrNull(ap, "online"))}/${numText(intOrNull(ap, "enabled"))} AP terhubung", 20f, "#4ADE80", true))
        c.addView(text("Terputus ${numText(intOrNull(ap, "offline"))} • total ${numText(intOrNull(ap, "total"))} • nonaktif ${numText(intOrNull(ap, "disabled"))}", 13f, "#E2E8F0"))
        root.addView(c)
        val items = ap.optJSONArray("items") ?: JSONArray()
        if (items.length() > 0) {
            section("Daftar AP (lokasi)")
            val list = card()
            val matchedAp = (0 until items.length()).mapNotNull { items.optJSONObject(it) }
                .filter { item ->
                    val on = boolOrNull(item, "online") ?: when (
                        clean(item, "status", "").lowercase()) {
                        "online" -> true; "offline" -> false; else -> null }
                    matchesSearch(clean(item, "locationName", ""), clean(item, "displayName", ""),
                        clean(item, "address", ""), clean(item, "odpName", ""),
                        clean(item, "sellerName", ""),
                        when (on) { true -> "terhubung"; false -> "terputus"; null -> "belum terbaca" })
                }
            if (matchedAp.isEmpty())
                list.addView(text("Tidak ada AP cocok pencarian \"$searchQuery\".", 12f, "#FBBF24"))
            val limit = if (expanded.contains("ap_list") || searchQuery.isNotBlank()) matchedAp.size else minOf(8, matchedAp.size)
            for (i in 0 until limit) {
                val item = matchedAp[i]
                val online = boolOrNull(item, "online") ?: when (
                    clean(item, "status", "").lowercase()) {
                    "online" -> true; "offline" -> false; else -> null }
                // Hanya lokasi/status: secret AP & kode voucher tidak tampil.
                list.addView(text(
                    "${when (online) { true -> "🟢"; false -> "🔴"; null -> "❔" }} ${clean(item, "locationName", "AP Voucher")} — ${when (online) { true -> "terhubung"; false -> "terputus"; null -> "status belum terbaca" }}",
                    13f, "#E2E8F0"
                ).apply { setPadding(0, dp(4), 0, dp(4)) })
            }
            root.addView(list)
            if (matchedAp.size > 8 && searchQuery.isBlank()) root.addView(toggleButton("semua AP (${matchedAp.size})", "ap_list"))
        }
    }

    // ── Tab MikroTik ──
    private fun renderMikrotikTab(d: JSONObject, counts: JSONObject) {
        section("Lalu lintas Semua Jaringan")
        val total = d.optJSONObject("trafficTotal")
        val tCard = card()
        tCard.addView(text(trafficLine("🌐 Gabungan Uplink", total?.optJSONObject("combined") ?: total?.optJSONObject("wan")), 15f, "#FFFFFF", true).apply { tag = "traffic_total_wan" })
        tCard.addView(text(trafficLine("🏠 PPPoE", total?.optJSONObject("pppoe")), 13f, "#E2E8F0").apply { tag = "traffic_total_pppoe" })
        tCard.addView(text(trafficLine("🎟️ Voucher", total?.optJSONObject("voucher")), 13f, "#E2E8F0").apply { tag = "traffic_total_voucher" })
        if (net.gobes.billing.util.JsonRows.strictBoolean(total, "partial") == true) {
            tCard.addView(text("⚠️ Lalu lintas gabungan masih sebagian (uplink salah satu MikroTik belum teridentifikasi).", 12f, "#FBBF24", true))
        }
        val history = d.optJSONArray("trafficHistory") ?: JSONArray()
        val points = chartPoints(history)
        tCard.addView(text("Grafik lalu lintas 1 jam terakhir (↓ biru, ↑ hijau)", 12f, "#94A3B8")
            .apply { setPadding(0, dp(8), 0, 0) })
        val chartBox = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL; tag = "traffic_chart_box"
        }
        chartBox.addView(TrafficChartView(requireContext(), points).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(120))
        })
        tCard.addView(chartBox)
        if (points.count { it.second != null || it.third != null } < 2) {
            tCard.addView(text("Sampel grafik sedang dikumpulkan dari server (tiap 20–60 detik).", 11f, "#94A3B8"))
        }
        root.addView(tCard)

        val routers = d.optJSONArray("routers") ?: JSONArray()
        section("MikroTik (${routers.length()}) — PPPoE & Voucher")
        if (routers.length() == 0) {
            root.addView(card().apply {
                addView(text("Belum ada MikroTik aktif terdaftar di server.", 13f, "#FBBF24"))
            })
        }
        var routersShown = 0
        for (i in 0 until routers.length()) {
            val r = routers.optJSONObject(i) ?: continue
            if (!matchesSearch(clean(r, "name", ""), clean(r, "roleLabel", ""),
                    clean(r, "role", ""))) continue
            routersShown++
            val c = card()
            val up = boolOrNull(r, "connected")
            val roleLabel = clean(r, "roleLabel", when (clean(r, "role", "")) {
                "pppoe" -> "PPPoE"; "voucher" -> "Voucher"; "dual" -> "PPPoE + Voucher"; else -> "peran belum terbaca"
            })
            c.addView(text(
                "${when (up) { true -> "🟢"; false -> "🚨"; null -> "❔" }} ${clean(r, "name", "MikroTik")} — $roleLabel" +
                    when (up) { true -> ""; false -> " — MATI/tidak terjangkau"; null -> " — status belum terbaca" },
                15f, if (up == true) "#FFFFFF" else "#F87171", true
            ))
            if (up != true) {
                c.addView(text(clean(r, "error",
                    if (up == false) "Tidak merespons" else "Status koneksi belum terbaca"),
                    12f, "#FCA5A5"))
            } else {
                val billing = r.optJSONObject("billing")
                val sessions = r.optJSONObject("sessions")
                val secrets = r.optJSONObject("secrets")
                val apR = r.optJSONObject("apVoucher")
                // Ringkasan user per-router selalu tampil, tidak dilipat.
                c.addView(text(
                    when (clean(r, "role", "")) {
                        "voucher" -> "🎟️ Pengguna voucher ${numText(intOrNull(sessions, "hotspotUsersOnline"))} terhubung • ${numText(intOrNull(sessions, "hotspotOnline"))} sesi hotspot"
                        "dual" -> "👥 Pelanggan terhubung ${numText(intOrNull(billing, "online"))} • terputus ${numText(intOrNull(billing, "offline"))} • isolir ${numText(intOrNull(billing, "isolated"))} • 🎟️ Voucher ${numText(intOrNull(sessions, "hotspotUsersOnline"))} user"
                        else -> "👥 Pelanggan terhubung ${numText(intOrNull(billing, "online"))} • terputus ${numText(intOrNull(billing, "offline"))} • isolir ${numText(intOrNull(billing, "isolated"))}" +
                            if (apR != null) " • 📡 AP ${numText(intOrNull(apR, "online"))}/${numText(intOrNull(apR, "enabled"))}" else ""
                    },
                    13f, "#7DD3FC", true
                ).apply { setPadding(0, dp(4), 0, 0) })
                val traffic = r.optJSONObject("traffic")
                val wanName = traffic?.let { if (it.isNull("wanInterface")) "" else clean(it, "wanInterface", "") }
                    ?.trim()?.takeUnless { it.equals("null", true) }?.ifBlank { "belum dipilih" } ?: "belum dipilih"
                c.addView(text(trafficLine("🌐 Uplink $wanName", traffic?.optJSONObject("wan")), 13f, "#E2E8F0")
                    .apply { tag = "traffic_router_${clean(r, "key", "")}_wan" })
                c.addView(text(trafficLine("🏠 PPPoE", traffic?.optJSONObject("pppoe")) +
                    " • ${numText(intOrNull(r, "pppoeActive"))} sesi", 13f, "#E2E8F0")
                    .apply { tag = "traffic_router_${clean(r, "key", "")}_pppoe" })
                c.addView(text(trafficLine("🎟️ Voucher", traffic?.optJSONObject("voucher")) +
                    " • ${numText(intOrNull(r, "hotspotActive"))} sesi", 13f, "#E2E8F0")
                    .apply { tag = "traffic_router_${clean(r, "key", "")}_voucher" })
                val cpu = pctText(r, "cpuLoadPercent")
                val ram = pctText(r, "memoryUsedPercent")
                c.addView(text("CPU $cpu • RAM $ram • Sudah hidup ${clean(r, "uptime", "belum terbaca")}", 12f, "#CBD5E1"))
                val detailKey = "router_${clean(r, "key", "")}"
                if (expanded.contains(detailKey)) {
                    c.addView(text("${clean(r, "boardName", "")} ${clean(r, "version", "")} • Akun PPPoE ${numText(intOrNull(secrets, "online"))}/${numText(intOrNull(secrets, "total"))} terhubung", 12f, "#94A3B8"))
                    val health = r.optJSONObject("health")
                    if (net.gobes.billing.util.JsonRows.strictBoolean(health, "available") == true) {
                        val temp = net.gobes.billing.util.JsonRows.strictDouble(health, "temperatureC")
                            ?.takeIf { it in -50.0..150.0 }?.let { "$it°C" } ?: "—"
                        val volt = net.gobes.billing.util.JsonRows.strictDouble(health, "voltageV")
                            ?.takeIf { it in 0.0..100.0 }?.let { "$it V" } ?: "—"
                        c.addView(text("🌡️ Suhu $temp • Voltase $volt", 12f, "#CBD5E1"))
                    } else {
                        c.addView(text("🌡️ Suhu/voltase belum terbaca dari router ini.", 12f, "#94A3B8"))
                    }
                    val ups = r.optJSONObject("ups")
                    if (net.gobes.billing.util.JsonRows.strictBoolean(ups, "available") == true) {
                        c.addView(text(
                            "🔋 UPS ${clean(ups, "name", "UPS")}: " + when {
                                boolOrNull(ups, "online") == null -> "status PLN belum terbaca"
                                boolOrNull(ups, "online") == true -> "PLN normal"
                                else -> "⚠️ pakai baterai"
                            } +
                                " • baterai ${pctText(ups, "batteryChargePercent")}" +
                                " • sisa ${clean(ups, "runtimeLeft", "belum terbaca")}",
                            12f, "#E2E8F0"
                        ))
                    } else {
                        c.addView(text("🔋 ${clean(ups ?: JSONObject(), "reason", "UPS belum terbaca.")}", 12f, "#94A3B8"))
                    }
                    if (!r.isNull("error")) {
                        c.addView(text("⚠️ ${clean(r, "error", "")}", 12f, "#FBBF24"))
                    }
                }
                c.addView(toggleButton("detail ${clean(r, "name", "MikroTik")}", detailKey))
            }
            root.addView(c)
        }

        if (routersShown == 0 && routers.length() > 0) {
            root.addView(card().apply {
                addView(text("Tidak ada MikroTik cocok pencarian \"$searchQuery\".", 13f, "#FBBF24"))
            })
        }
        section("Notifikasi Aplikasi")
        val settings = card()
        val ctx = requireContext()
        settings.addView(CheckBox(ctx).apply {
            text = "Suara menyebut nama user terputus/pulih"
            setTextColor(Color.parseColor("#E2E8F0"))
            isChecked = TechMonitorPoller.isVoiceEnabled(ctx)
            setOnCheckedChangeListener { _, v -> TechMonitorPoller.setVoiceEnabled(ctx, v) }
        })
        TechMonitorPoller.setQuietHoursEnabled(ctx, true)
        settings.addView(CheckBox(ctx).apply {
            text = "Jam tenang malam 21.00–06.00 WIB wajib (kecuali gangguan massal/router mati) — tidak bisa dimatikan"
            setTextColor(Color.parseColor("#E2E8F0"))
            isChecked = true
            isEnabled = false
        })
        settings.addView(text("Terputus lebih dari 5 menit baru dibunyikan. Widget: tahan layar utama → Widget → Pemantauan GobesNet.", 11f, "#94A3B8"))
        root.addView(settings)
    }

    // ── Tab OLT/ONU ──
    private fun renderOltTab(d: JSONObject, counts: JSONObject) {
        section("Kondisi Modem / ONT")
        val olt = d.optJSONObject("olt")
        val modem = d.optJSONObject("modem") ?: olt?.optJSONObject("modem")
        if (net.gobes.billing.util.JsonRows.strictBoolean(olt, "available") != true) {
            root.addView(card().apply {
                addView(text(clean(olt ?: JSONObject(), "reason", "OLT belum terbaca."), 13f, "#FBBF24"))
            })
            return
        }
        // Audit43 S1: 5 kotak sebaris terjepit di HP 320/390;
        // susun 3 + 2 agar label ONU utuh terbaca.
        val row = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
        val row2 = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(4) }
        }
        var statIndex = 0
        fun stat(label: String, value: Int?, color: String) {
            val c = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
                setBackgroundColor(Color.parseColor("#1E293B")); setPadding(dp(4), dp(10), dp(4), dp(10))
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    .apply { marginEnd = dp(4) }
            }
            c.addView(text(numText(value), if (value == null) 12f else 20f, color, true).apply { gravity = Gravity.CENTER })
            c.addView(text(label, 11f, "#E2E8F0", true).apply {
                gravity = Gravity.CENTER; maxLines = 2
            })
            if (statIndex++ < 3) row.addView(c) else row2.addView(c)
        }
        stat("🟢 Terhubung", intOrNull(modem, "online") ?: intOrNull(olt, "online"), "#4ADE80")
        stat("🔴 Terputus", intOrNull(modem, "offline") ?: intOrNull(olt, "offline"), "#F87171")
        stat("🟡 Lemah", intOrNull(modem, "weak"), "#FBBF24")
        stat("🚨 Kritis", intOrNull(modem, "critical"), "#F87171")
        stat("👥 Total", intOrNull(modem, "total") ?: intOrNull(olt, "total"), "#38BDF8")
        root.addView(row); root.addView(row2)
        root.addView(text("Lemah: RX di atas -27 s.d. -25 dBm • Kritis: RX -27 dBm ke bawah" +
            if ((intOrNull(modem, "rxUnknown") ?: 0) > 0) " • RX belum terbaca ${intOrNull(modem, "rxUnknown")}" else "",
            11f, "#94A3B8").apply { setPadding(0, dp(6), 0, 0) })

        if (boolOrNull(olt, "stale") == true || boolOrNull(modem, "stale") == true) {
            val ageMs = listOf(olt, modem).mapNotNull { net.gobes.billing.util.JsonRows.strictCount(it, "ageMs")?.takeIf { v -> v > 0 } }
                .maxOrNull()
            root.addView(text("⚠️ Data OLT basi" +
                (ageMs?.let { " (umur ${ageText(System.currentTimeMillis() - it)})" } ?: "") +
                "; angka modem bisa berubah.", 12f, "#FBBF24", true)
                .apply { setPadding(0, dp(6), 0, 0) })
        }
        val oCard = card()
        val oltsRaw = olt.optJSONArray("olts")
        val olts = oltsRaw ?: JSONArray()
        var oltsShown = 0
        var oltsSkipped = 0
        for (i in 0 until olts.length()) {
            val o = olts.optJSONObject(i)
            if (o == null) { oltsSkipped++; continue }
            if (!matchesSearch(clean(o, "name", ""),
                    oltStatusLabel(clean(o, "status", "")), "olt")) continue
            oltsShown++
            oCard.addView(text(
                "• ${clean(o, "name", "OLT")}: ${oltStatusLabel(clean(o, "status", ""))} ${numText(intOrNull(o, "online"))}/${numText(intOrNull(o, "total"))} ONU" +
                    " • suhu ${clean(o, "temp", "belum terbaca")} • CPU ${clean(o, "cpu", "belum terbaca")}",
                12f, "#E2E8F0"
            ))
        }
        if (oltsRaw == null)
            oCard.addView(text("Daftar OLT belum terbaca dari server; ini bukan berarti tidak ada OLT.", 12f, "#FBBF24"))
        if (oltsSkipped > 0)
            oCard.addView(text("⚠️ $oltsSkipped baris OLT belum terbaca dan tidak ditampilkan.", 12f, "#FBBF24"))
        if (oltsShown == 0 && olts.length() > oltsSkipped)
            oCard.addView(text("Tidak ada OLT cocok pencarian \"$searchQuery\".", 12f, "#FBBF24"))
        root.addView(oCard)

        section("Kapasitas PON")
        val pons = olt.optJSONArray("pons") ?: JSONArray()
        if (pons.length() == 0) {
            root.addView(card().apply { addView(text("Data PON belum terbaca.", 12f, "#94A3B8")) })
        } else {
            val ponCard = card()
            val ponSkipped = (0 until pons.length())
                .count { pons.optJSONObject(it) == null }
            if (ponSkipped > 0) ponCard.addView(text(
                "⚠️ $ponSkipped baris PON belum terbaca dan tidak ditampilkan.",
                12f, "#FBBF24"))
            val ponList = (0 until pons.length()).mapNotNull { pons.optJSONObject(it) }
                .sortedWith(compareBy<JSONObject>(
                    { clean(it, "oltName", "") },
                    { net.gobes.billing.data.pref.SessionManager.naturalPonKey(clean(it, "ponPort", "")).joinToString("|") }
                ))
            for (p in ponList) {
                if (!matchesSearch("PON", clean(p, "ponPort", ""), clean(p, "oltName", ""))) continue
                val cap = if (p.isNull("capacity"))
                    "${numText(intOrNull(p, "onuCount"))} ONU (kapasitas belum diketahui)"
                else "${numText(intOrNull(p, "onuCount"))}/${numText(intOrNull(p, "capacity"))}" +
                    " (" + pctText(p, "usedPercent") + ")"
                // full/nearFull hanya bila Boolean terbukti; persen
                // >=100 juga penuh walau flag hilang.
                val usedPct = net.gobes.billing.util.JsonRows.strictPercent(p, "usedPercent")
                val icon = when {
                    boolOrNull(p, "full") == true || (usedPct ?: 0.0) >= 100.0 -> "🚨"
                    boolOrNull(p, "nearFull") == true || (usedPct ?: 0.0) >= 90.0 -> "⚠️"
                    usedPct == null && boolOrNull(p, "full") == null -> "❔"
                    else -> "🟢"
                }
                val extra = buildString {
                    if ((intOrNull(p, "offline") ?: 0) > 0) append(" • terputus ${intOrNull(p, "offline")}")
                    if ((intOrNull(p, "weak") ?: 0) > 0) append(" • lemah ${intOrNull(p, "weak")}")
                    if ((intOrNull(p, "critical") ?: 0) > 0) append(" • kritis ${intOrNull(p, "critical")}")
                }
                ponCard.addView(text("$icon PON ${clean(p, "ponPort", "belum terbaca")}: $cap$extra", 12f, "#E2E8F0")
                    .apply { setPadding(0, dp(3), 0, dp(3)) })
            }
            root.addView(ponCard)
        }

        fun modemList(title: String, key: String, arr: JSONArray?, color: String) {
            if (arr == null || arr.length() == 0) return
            val modemSkipped = (0 until arr.length())
                .count { arr.optJSONObject(it) == null }
            val matched = (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
                .filter { w -> matchesSearch(clean(w, "displayLabel", ""),
                    clean(w, "name", ""), clean(w, "ponPort", ""),
                    clean(w, "oltName", ""), clean(w, "customerName", ""),
                    when (boolOrNull(w, "online")) { true -> "terhubung"; false -> "terputus"; null -> "belum terbaca" }) }
            section(title)
            if (matched.isEmpty()) {
                root.addView(card().apply {
                    addView(text(
                        if (modemSkipped > 0 && searchQuery.isBlank())
                            "⚠️ $modemSkipped baris modem belum terbaca dan tidak ditampilkan; ini bukan berarti tidak ada modem bermasalah."
                        else "Tidak ada yang cocok pencarian \"$searchQuery\"." +
                            if (modemSkipped > 0)
                                " ($modemSkipped baris modem belum terbaca tidak ditampilkan)" else "",
                        12f, "#FBBF24"))
                })
                return
            }
            val c = card()
            if (modemSkipped > 0) c.addView(text(
                "⚠️ $modemSkipped baris modem belum terbaca dan tidak ditampilkan.",
                12f, "#FBBF24"))
            val limit = if (expanded.contains(key) || searchQuery.isNotBlank())
                matched.size else minOf(5, matched.size)
            for (i in 0 until limit) {
                val w = matched[i]
                val rxDbm = net.gobes.billing.util.JsonRows.strictDouble(w, "rxDbm")?.takeIf { it in -60.0..10.0 }
                c.addView(text(
                    "• ${clean(w, "displayLabel", clean(w, "name", "Belum cocok akun PPPoE"))}: ${rxDbm?.let { "$it dBm" } ?: "RX belum terbaca"}" +
                        " (PON ${clean(w, "ponPort", "belum terbaca")}" +
                        when (boolOrNull(w, "online")) {
                            true -> ""; false -> ", terputus"; null -> ", status belum terbaca" } + ")",
                    12f, color
                ).apply { setPadding(0, dp(3), 0, dp(3)) })
            }
            root.addView(c)
            if (matched.size > 5 && searchQuery.isBlank())
                root.addView(toggleButton("$title (${matched.size})", key))
        }
        modemList("🚨 RX Kritis", "rx_critical", modem?.optJSONArray("criticalList"), "#F87171")
        modemList("🟡 RX Lemah", "rx_weak", modem?.optJSONArray("weakList"), "#FBBF24")
        modemList("🔴 Modem Terputus", "modem_offline", modem?.optJSONArray("offlineList"), "#FCA5A5")
        if ((modem?.optJSONArray("criticalList")?.length() ?: 0) == 0 &&
            (modem?.optJSONArray("weakList")?.length() ?: 0) == 0) {
            modemList("RX Terlemah", "rx_weakest", olt.optJSONArray("weakestRx"), "#E2E8F0")
        }
    }

    // ── Tab Peta ──
    private fun renderPetaTab(d: JSONObject) {
        val outage = d.optJSONObject("outageMap")
        section("🗺️ Gangguan per Area")
        val mapCard = card()
        val areasRaw = outage?.optJSONArray("areas")
        val areas = areasRaw ?: JSONArray()
        if (areasRaw == null) mapCard.addView(text("Data area belum terbaca dari server.", 12f, "#FBBF24"))
        else if (areas.length() == 0) mapCard.addView(text("Belum ada data area.", 12f, "#94A3B8"))
        val areaMatched = (0 until areas.length()).mapNotNull { areas.optJSONObject(it) }
            .filter { a -> matchesSearch(clean(a, "area", ""),
                when { intOrNull(a, "offline") == null -> "status belum terbaca"; intOrNull(a, "offline")!! > 0 -> "gangguan terputus"; else -> "normal terhubung" }) }
        if (areaMatched.isEmpty() && areas.length() > 0)
            mapCard.addView(text("Tidak ada area cocok pencarian \"$searchQuery\".", 12f, "#94A3B8"))
        val areaLimit = if (expanded.contains("areas") || searchQuery.isNotBlank())
            areaMatched.size else minOf(8, areaMatched.size)
        for (i in 0 until areaLimit) {
            val a = areaMatched[i]
            val icon = when {
                intOrNull(a, "offline") == null -> "❔"
                intOrNull(a, "offline")!! >= 5 -> "🚨"
                intOrNull(a, "offline")!! > 0 -> "⚠️"
                else -> "🟢"
            }
            val rowText = text(
                "$icon ${clean(a, "area", "Area belum terbaca")}: terhubung ${numText(intOrNull(a, "online"))} • terputus ${numText(intOrNull(a, "offline"))} • isolir ${numText(intOrNull(a, "isolated"))} / ${numText(intOrNull(a, "total"))}",
                13f, "#E2E8F0"
            ).apply { setPadding(0, dp(4), 0, dp(4)) }
            net.gobes.billing.util.JsonRows.strictCoordinate(a)?.let { (lat, lng) ->
                rowText.setOnClickListener { openMaps(lat, lng, clean(a, "area", "")) }
            }
            mapCard.addView(rowText)
        }
        root.addView(mapCard)
        if (areaMatched.size > 8 && searchQuery.isBlank())
            root.addView(toggleButton("semua area (${areaMatched.size})", "areas"))

        val odpsRaw = outage?.optJSONArray("odps")
        val odps = odpsRaw ?: JSONArray()
        section("ODP (pencet untuk rute)")
        if (odpsRaw == null) {
            root.addView(card().apply { addView(text("Data ODP belum terbaca dari server.", 12f, "#FBBF24")) })
        } else if (odps.length() == 0) {
            root.addView(card().apply { addView(text("Belum ada data ODP.", 12f, "#94A3B8")) })
        } else {
            val odpCard = card()
            val odpMatched = (0 until odps.length()).mapNotNull { odps.optJSONObject(it) }
                .filter { o -> matchesSearch(clean(o, "name", ""), clean(o, "area", ""),
                when { intOrNull(o, "offline") == null -> "status belum terbaca"; intOrNull(o, "offline")!! > 0 -> "gangguan terputus"; else -> "normal terhubung" }) }
            if (odpMatched.isEmpty())
                odpCard.addView(text("Tidak ada ODP cocok pencarian \"$searchQuery\".", 12f, "#94A3B8"))
            val odpLimit = if (expanded.contains("odps") || searchQuery.isNotBlank())
                odpMatched.size else minOf(8, odpMatched.size)
            for (i in 0 until odpLimit) {
                val o = odpMatched[i]
                val icon = when {
                    intOrNull(o, "offline") == null -> "❔"
                    intOrNull(o, "offline")!! >= 5 -> "🚨"
                    intOrNull(o, "offline")!! > 0 -> "⚠️"
                    else -> "🟢"
                }
                val rowText = text(
                    "$icon ${clean(o, "name", "ODP")}: terhubung ${numText(intOrNull(o, "online"))} • terputus ${numText(intOrNull(o, "offline"))} / ${numText(intOrNull(o, "total"))}",
                    13f, "#E2E8F0"
                ).apply { setPadding(0, dp(4), 0, dp(4)) }
                net.gobes.billing.util.JsonRows.strictCoordinate(o)?.let { (lat, lng) ->
                    rowText.setOnClickListener { openMaps(lat, lng, clean(o, "name", "")) }
                }
                odpCard.addView(rowText)
            }
            root.addView(odpCard)
            if (odpMatched.size > 8 && searchQuery.isBlank())
                root.addView(toggleButton("semua ODP (${odpMatched.size})", "odps"))
        }
    }

    private fun renderUserListOnly() {
        val listCard = root.findViewWithTag<LinearLayout>("user_list") ?: return
        fillUserList(listCard)
    }

    private fun fillUserList(listCard: LinearLayout) {
        listCard.removeAllViews()
        val users = data?.optJSONArray("users") ?: JSONArray()
        val q = searchQuery.trim().lowercase()
        val filtered = mutableListOf<JSONObject>()
        for (i in 0 until users.length()) {
            val u = users.optJSONObject(i) ?: continue
            val state = clean(u, "state", "")
            if (filterState == "unknown") {
                if (state in listOf("online", "offline", "isolated")) continue
            } else if (filterState != "semua" && state != filterState) continue
            if (q.isNotEmpty()) {
                val ipText = sessionIp(u) ?: ""
                val stateWords = when (state) {
                    "online" -> "terhubung terhubung"; "offline" -> "terputus terputus"
                    "isolated" -> "isolir terisolir"; else -> "belum diketahui"
                }
                val hay = listOf(
                    clean(u, "name", ""), clean(u, "pppoeUsername", ""), ipText,
                    clean(u, "area", ""), clean(u, "odpName", ""),
                    clean(u, "phone", ""), clean(u, "address", ""),
                    clean(u, "ponPort", ""), clean(u, "routerName", ""), stateWords
                ).joinToString(" ").lowercase()
                if (!hay.contains(q)) continue
            }
            filtered.add(u)
        }
        val shown = minOf(userVisibleLimit, filtered.size)
        listCard.addView(text("Menampilkan $shown dari ${filtered.size} user", 12.5f, "#38BDF8", true).apply { setPadding(0, dp(4), 0, dp(6)) })
        for (u in filtered.take(shown)) {
            val sub = when (clean(u, "state", "")) {
                "offline" -> "terputus ${clean(u, "offlineDuration", "")} • ${clean(u, "area", "area belum diatur")}"
                "isolated" -> "isolir • ${clean(u, "area", "area belum diatur")}"
                "online" -> "terhubung • ${clean(u, "area", "area belum diatur")}"
                else -> "❔ status belum terbaca • ${clean(u, "area", "area belum diatur")}"
            }
            listCard.addView(userRow(u, sub))
        }
        if (filtered.isEmpty()) listCard.addView(text("Tidak ada user pada pencarian/filter ini.", 13f, "#94A3B8"))
        if (shown < filtered.size) {
            listCard.addView(Button(requireContext()).apply {
                text = "Tampilkan Berikutnya (${filtered.size - shown} lagi)"
                textSize = 14f; typeface = android.graphics.Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
                backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#2563EB"))
                minHeight = dp(56); setPadding(dp(16), dp(12), dp(16), dp(12))
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10); bottomMargin = dp(8) }
                setOnClickListener { userVisibleLimit += 20; renderUserListOnly() }
            })
        }
    }

    private fun userRow(u: JSONObject, subtitle: String): TextView {
        val icon = when (clean(u, "state", "")) {
            "online" -> "🟢"; "offline" -> "🔴"; "isolated" -> "⛔"; else -> "❔"
        }
        val ip = sessionIp(u)
        return text("$icon ${net.gobes.billing.data.pref.SessionManager.cleanDisplayName(clean(u, "name", "")).ifBlank { "Nama belum terbaca" }} (${clean(u, "pppoeUsername", "PPPoE belum terbaca")})" +
            (ip?.let { " • IP $it" } ?: " • IP belum terbaca") + "\n   $subtitle", 13f, "#F8FAFC")
            .apply {
                setPadding(0, dp(6), 0, dp(6))
                setOnClickListener { showCustomerActions(u) }
            }
    }

    private fun showCustomerActions(u: JSONObject) {
        val ctx = context ?: return
        val stateLabel = when (clean(u, "state", "")) {
            "online" -> "🟢 Terhubung"; "offline" -> "🔴 Terputus ${clean(u, "offlineDuration", "")}"
            "isolated" -> "⛔ Terisolir"; else -> "❔ Status belum terbaca"
        }
        val detail = StringBuilder()
        detail.append("$stateLabel\n")
        detail.append("PPPoE: ${clean(u, "pppoeUsername", "belum terbaca")}\n")
        detail.append("Area: ${clean(u, "area", "belum diatur")} • ODP: ${clean(u, "odpName", "belum terbaca")} • PON: ${clean(u, "ponPort", "belum terbaca")}\n")
        detail.append("Alamat: ${clean(u, "address", "belum terbaca")}\n")
        detail.append("HP: ${clean(u, "phone", "belum terbaca")}")
        u.optJSONObject("session")?.let {
            detail.append("\nSesi: ${sessionIp(u) ?: "IP belum terbaca"} • lama sesi ${clean(it, "uptime", "belum terbaca")} • ${clean(it, "routerName", "")}")
        }
        val actions = mutableListOf<String>()
        if (clean(u, "state", "") == "offline") actions.add("🎫 Buat tiket gangguan")
        actions.add("💬 Chat WhatsApp pelanggan")
        actions.add("📞 Telepon WA pelanggan")
        actions.add("☎️ Telepon biasa pelanggan")
        actions.add("🗺️ Rute Maps")
        AlertDialog.Builder(ctx)
            .setTitle(net.gobes.billing.data.pref.SessionManager.cleanDisplayName(clean(u, "name", "Nama belum terbaca")))
            .setMessage(detail.toString())
            .setItems(actions.toTypedArray()) { _, which ->
                when (actions[which]) {
                    "🎫 Buat tiket gangguan" -> createTicket(u)
                    "💬 Chat WhatsApp pelanggan" -> openWhatsApp(u)
                    "📞 Telepon WA pelanggan" -> callWhatsApp(u)
                    "☎️ Telepon biasa pelanggan" -> openPhone(u)
                    "🗺️ Rute Maps" -> {
                        val custCoord = net.gobes.billing.util.JsonRows.strictCoordinate(u)
                        val odpCoord = net.gobes.billing.util.JsonRows
                            .strictCoordinate(u, "odpLat", "odpLng")
                        if (custCoord != null) {
                            openMaps(custCoord.first, custCoord.second, clean(u, "name", ""))
                        } else if (odpCoord != null) {
                            openMaps(odpCoord.first, odpCoord.second, clean(u, "odpName", "ODP"))
                        } else {
                            val addr = clean(u, "address", "")
                            if (addr.isBlank()) toast("Koordinat/alamat pelanggan belum tersedia")
                            else try {
                                startActivity(Intent(Intent.ACTION_VIEW,
                                    Uri.parse("geo:0,0?q=" + URLEncoder.encode(addr, "UTF-8"))))
                            } catch (_: Exception) { toast("Aplikasi Maps tidak ditemukan") }
                        }
                    }
                }
            }
            .setNegativeButton("Tutup", null)
            .show()
            .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
    }

    private var ticketCreating = false
    private fun createTicket(u: JSONObject) {
        if (ticketCreating) { toast("Tiket sedang dibuat, tunggu sebentar"); return }
        val custId = net.gobes.billing.util.JsonRows.strictId(u, "id")
        if (custId == null) { toast("ID pelanggan belum terbaca, muat ulang dulu"); return }
        ticketCreating = true
        val scopeSnapshot = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
        val prefs = requireContext().getSharedPreferences("tech_monitor_req", android.content.Context.MODE_PRIVATE)
        val reqKey = scopeSnapshot + "_ticket_" + custId
        val clientRequestId = prefs.getString(reqKey, null)?.takeIf { it.isNotBlank() }
            ?: java.util.UUID.randomUUID().toString().also {
                prefs.edit().putString(reqKey, it).commit() }
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.post("/api/customer/app/tech/monitoring/ticket", JSONObject().apply {
                    put("customerId", custId)
                    put("clientRequestId", clientRequestId)
                })
            }
            ticketCreating = false
            if (!isAdded ||
                net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot) return@launch
            if (result.ok) {
                val echoCust = net.gobes.billing.util.JsonRows.strictId(
                    result.json?.optJSONObject("data"), "customerId")
                    ?: net.gobes.billing.util.JsonRows.strictId(result.json, "customerId")
                if (echoCust != null && echoCust != custId) {
                    toast("Jawaban server tidak cocok pelanggan, tiket belum tentu benar. Muat ulang daftar tugas.")
                    return@launch
                }
                prefs.edit().remove(reqKey).commit()
                val ticket = result.json?.optJSONObject("data")
                val tid = net.gobes.billing.util.JsonRows.strictId(ticket, "id")
                toast(net.gobes.billing.util.JsonRows.clean(result.json, "message")
                    .takeIf { it.isNotBlank() }
                    ?: if (tid != null) "🎫 Tiket #$tid dibuat untuk ${clean(u, "name", "pelanggan")}"
                    else "Tiket dilaporkan dibuat, tetapi nomornya belum terbaca. Muat ulang daftar tugas.")
            } else toast("Gagal buat tiket: ${result.message}")
        }
    }

    private fun openWhatsApp(u: JSONObject) {
        val phone = clean(u, "phone", "").replace(Regex("[^0-9]"), "")
        if (phone.length !in 9..15) { toast("Nomor WhatsApp pelanggan belum terbaca/tidak sah"); return }
        val target = if (phone.startsWith("0")) "62" + phone.substring(1) else phone
        val msg = net.gobes.billing.util.SapaanPelanggan.ensure(clean(u, "name", ""), "Kami dari GobesNet. Koneksi internet Kakak terdeteksi terputus, sedang kami cek. Mohon maaf atas ketidaknyamanan ini, mohon ditunggu ya. Terima kasih.", "gangguan")
        try {
            startActivity(Intent(Intent.ACTION_VIEW,
                Uri.parse("https://wa.me/$target?text=" + URLEncoder.encode(msg, "UTF-8"))))
        } catch (_: Exception) { toast("Aplikasi WhatsApp tidak ditemukan") }
    }

    private fun callWhatsApp(u: JSONObject) {
        WhatsAppCall.call(
            this,
            clean(u, "phone", ""),
            clean(u, "name", ""),
            net.gobes.billing.util.SapaanPelanggan.ensure(clean(u, "name", ""), "Kami dari GobesNet. " +
                "Koneksi internet Anda terdeteksi terputus, sedang kami cek. Mohon ditunggu ya.", "gangguan")
        ) { permissions -> whatsAppCallPermissionLauncher.launch(permissions) }
    }

    private fun openPhone(u: JSONObject) {
        val phone = clean(u, "phone", "").replace(Regex("[^0-9+]"), "")
        if (phone.isEmpty()) { toast("Nomor telepon pelanggan tidak tersedia"); return }
        try { startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:$phone"))) }
        catch (_: Exception) { toast("Aplikasi telepon tidak ditemukan") }
    }

    private fun openMaps(lat: Double, lng: Double, label: String) {
        if (!lat.isFinite() || !lng.isFinite() || lat !in -90.0..90.0 ||
            lng !in -180.0..180.0 || (lat == 0.0 && lng == 0.0)) {
            toast("Koordinat belum terbaca, rute tidak dibuka agar tidak salah tujuan.")
            return
        }
        try {
            startActivity(Intent(Intent.ACTION_VIEW,
                Uri.parse("geo:$lat,$lng?q=$lat,$lng(${URLEncoder.encode(label, "UTF-8")})")))
        } catch (_: Exception) { toast("Aplikasi Maps tidak ditemukan") }
    }

    private fun showHistory() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val scopeSnapshot = net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey()
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/monitoring/events/history?limit=100")
            }
            if (!isAdded ||
                net.gobes.billing.CustomerApplication.sessionManager.accountScopeKey() != scopeSnapshot) return@launch
            val ctx = context ?: return@launch
            if (!result.ok) { toast("Riwayat gagal dimuat: ${result.message}"); return@launch }
            val arr = result.json?.optJSONArray("data") ?: JSONArray()
            val fmt = SimpleDateFormat("dd/MM HH:mm", Locale("id", "ID"))
                .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
            val lines = mutableListOf<String>()
            for (i in 0 until arr.length()) {
                val e = arr.optJSONObject(i) ?: continue
                val ts = net.gobes.billing.util.JsonRows.strictLong(e, "createdTs")?.takeIf { it > 0 } ?: 0L
                val whenText = if (ts > 0) fmt.format(Date(ts)) else "waktu belum terbaca"
                lines.add("$whenText WIB  ${clean(e, "title", "Notifikasi monitoring")}")
            }
            AlertDialog.Builder(ctx)
                .setTitle("🔔 Riwayat Notifikasi Pemantauan")
                .setMessage(if (lines.isEmpty()) "Belum ada riwayat notifikasi." else lines.joinToString("\n\n"))
                .setPositiveButton("Tutup", null)
                .show()
                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
        }
    }

    /** IP sesi hanya bila berbentuk IPv4; field address pelanggan
     *  adalah alamat jalan, BUKAN IP, jadi tidak pernah dipakai. */
    private fun sessionIp(u: JSONObject): String? {
        val candidates = listOf("ip", "pppoeIp", "activeIp", "remoteAddress", "remote-address")
            .map { clean(u, it, "") } +
            listOfNotNull(u.optJSONObject("session")?.let { clean(it, "address", "") })
        return candidates.firstOrNull { it.matches(Regex("""\d{1,3}(\.\d{1,3}){3}""")) }
    }

    private fun toast(msg: String) {
        context?.let { Toast.makeText(it, msg, Toast.LENGTH_LONG).show() }
    }
}

/** Grafik garis traffic 1 jam (download biru, upload hijau), data nyata server. */
class TrafficChartView(
    context: android.content.Context,
    private val points: List<Triple<Long, Double?, Double?>>
) : View(context) {
    // Warna palet tema aktif (Terang/Redup/Gelap), bukan hex gelap keras:
    // garis/label/grid terbaca di semua tema.
    private val palette = net.gobes.billing.util.ThemeManager.palette(context)
    private val density = resources.displayMetrics.density
    private val rxPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = palette.primary; style = Paint.Style.STROKE
        strokeWidth = 2.5f * density; strokeCap = Paint.Cap.ROUND; strokeJoin = Paint.Join.ROUND
    }
    private val txPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor(if (palette.isLight) "#15803D" else "#4ADE80")
        style = Paint.Style.STROKE
        strokeWidth = 2.5f * density; strokeCap = Paint.Cap.ROUND; strokeJoin = Paint.Join.ROUND
    }
    private val gridPaint = Paint().apply {
        color = palette.muted; alpha = 90; strokeWidth = 1f * density
    }
    private val labelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = palette.muted
        // Ukuran label dalam sp (ikut skala font), bukan px mentah.
        textSize = 11f * resources.displayMetrics.scaledDensity
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val w = width.toFloat(); val h = height.toFloat()
        if (w <= 0 || h <= 0) return
        // Ruang label atas/bawah dihitung dari tinggi teks + padding dp,
        // label tidak terpotong tepi grafik.
        val pad = 8f * density
        val labelH = labelPaint.fontMetrics.let { it.descent - it.ascent }
        val top = pad + labelH
        val bottom = h - pad - labelH
        val plotH = (bottom - top).coerceAtLeast(1f)
        for (i in 0..3) {
            val y = top + plotH * i / 3
            canvas.drawLine(pad, y, w - pad, y, gridPaint)
        }
        val known = points.flatMap { listOfNotNull(it.second, it.third) }
        if (known.isEmpty()) {
            val msg = "Menunggu sampel lalu lintas…"
            val x = ((w - labelPaint.measureText(msg)) / 2).coerceAtLeast(pad)
            canvas.drawText(msg, x, h / 2, labelPaint)
            return
        }
        // Jangkar waktu sampel server terakhir, bukan jam HP yang
        // bisa beda: titik tidak hilang keluar grafik.
        val now = maxOf(System.currentTimeMillis(), points.maxOfOrNull { it.first } ?: 0L)
        val from = now - 60 * 60 * 1000L
        val maxV = max(1.0, known.max())
        fun xOf(t: Long): Float =
            pad + ((t - from).toFloat() / (now - from)) * (w - 2 * pad)
        fun yOf(value: Double): Float = bottom - (value / maxV).toFloat() * plotH
        fun path(pick: (Triple<Long, Double?, Double?>) -> Double?): Path {
            val p = Path()
            var started = false
            for (pt in points) {
                val value = pick(pt)
                if (value == null) {
                    // Celah data belum terbaca: garis putus, tidak turun ke 0.
                    started = false
                    continue
                }
                val x = xOf(pt.first); val y = yOf(value)
                if (!started) { p.moveTo(x, y); started = true } else p.lineTo(x, y)
            }
            return p
        }
        canvas.drawPath(path { it.second }, rxPaint)
        canvas.drawPath(path { it.third }, txPaint)
        // Satu sampel saja tetap terlihat sebagai titik nyata.
        if (points.count { it.second != null || it.third != null } == 1) {
            val pt = points.first { it.second != null || it.third != null }
            val x = xOf(pt.first).coerceIn(pad, w - pad)
            for ((value, paint) in listOf(pt.second to rxPaint, pt.third to txPaint)) {
                if (value != null) {
                    canvas.drawCircle(x, yOf(value), 4f * density,
                        Paint(Paint.ANTI_ALIAS_FLAG).apply { color = paint.color; style = Paint.Style.FILL })
                }
            }
        }
        val maxLabel = when {
            maxV >= 1e9 -> String.format(java.util.Locale("id", "ID"), "%.1f Gbps", maxV / 1e9)
            maxV >= 1e6 -> String.format(java.util.Locale("id", "ID"), "%.0f Mbps", maxV / 1e6)
            else -> String.format(java.util.Locale("id", "ID"), "%.0f Kbps", maxV / 1e3)
        }
        val baselineTop = pad - labelPaint.fontMetrics.ascent
        val baselineBottom = h - pad - labelPaint.fontMetrics.descent
        canvas.drawText("maks $maxLabel", pad, baselineTop, labelPaint)
        canvas.drawText("-60 menit", pad, baselineBottom, labelPaint)
        val nowLabel = "sekarang"
        // Rata kanan dari lebar teks terukur: tidak terpotong di HP kecil.
        val nowX = (w - pad - labelPaint.measureText(nowLabel)).coerceAtLeast(pad)
        canvas.drawText(nowLabel, nowX, baselineBottom, labelPaint)
    }
}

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
    private var highlightCustomerId: Int = 0
    private var scrollView: ScrollView? = null
    private var refreshGen = 0
    private var refreshInFlight = false
    private var searchField: EditText? = null
    private var activeTab = "user"
    private var userSubTab = "pppoe"
    private val expanded = mutableSetOf<String>()
    private val tabDefs = listOf(
        "user" to "👥 User", "mikrotik" to "📡 MikroTik",
        "olt" to "📶 OLT/ONU", "peta" to "🗺️ Peta"
    )
    private val filterDefs = listOf(
        "semua" to "Semua", "online" to "🟢 Terhubung",
        "offline" to "🔴 Terputus", "isolated" to "⛔ Isolir"
    )
    private val whatsAppCallPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { WhatsAppCall.onPermissionResult(this) }

    companion object {
        private const val SHELL_COUNT = 6
        fun newInstance(customerId: Int = 0): TechMonitorFragment =
            TechMonitorFragment().apply {
                arguments = Bundle().apply { putInt("customer_id", customerId) }
            }
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        highlightCustomerId = arguments?.getInt("customer_id", 0) ?: 0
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

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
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
        val value = obj.optString(key, "").trim()
        return if (value.isBlank() || value.equals("null", true) || value.equals("N/A", true) || value.equals("undefined", true) || value.equals("NaN", true) || value == "-") fallback else value
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun text(s: String, size: Float = 13f, color: String = "#F8FAFC", bold: Boolean = false): TextView =
        TextView(requireContext()).apply {
            text = s; textSize = size; setTextColor(Color.parseColor(color))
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
        for ((key, _) in tabDefs) {
            val b = root.findViewWithTag<Button>("tab_$key") ?: continue
            b.backgroundTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor(if (activeTab == key) "#2563EB" else "#1E293B")
            )
        }
        for ((state, _) in filterDefs) {
            val b = root.findViewWithTag<Button>("filter_$state") ?: continue
            b.backgroundTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor(if (filterState == state) "#2563EB" else "#334155")
            )
        }
    }

    private fun buildShell() {
        root.removeAllViews()
        root.addView(text("📡 Monitoring Teknisi", 20f, "#FFFFFF", true))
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
                setPadding(dp(2), 0, dp(2), 0); includeFontPadding = false; maxLines = 1
                setOnClickListener { activeTab = key; updateTabColors(); render() }
            })
        }
        root.addView(tabRow)
        updateTabColors()
    }

    private fun refresh(force: Boolean) {
        if (refreshInFlight && !force) return
        val gen = ++refreshGen
        refreshInFlight = true
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/monitoring" + if (force) "?force=1" else "")
            }
            if (gen == refreshGen) refreshInFlight = false
            if (!isAdded || gen != refreshGen) return@launch
            if (result.ok) {
                data = result.json?.optJSONObject("data")
                render()
            } else {
                statusText.text = "⚠️ ${result.message}"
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
        trafficInFlight = true
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/monitoring/traffic")
            }
            trafficInFlight = false
            if (!isAdded || !result.ok) return@launch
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
                val wanName = traffic?.let { if (it.isNull("wanInterface")) "" else it.optString("wanInterface", "") }
                    ?.trim()?.takeUnless { it.equals("null", true) }?.ifBlank { "belum dipilih" } ?: "belum dipilih"
                setTag("traffic_router_${r.optString("key")}_wan", trafficLine("🌐 Uplink $wanName", traffic?.optJSONObject("wan")))
                for (kind in listOf("pppoe" to "🏠 PPPoE", "voucher" to "🎟️ Voucher")) {
                    val view = root.findViewWithTag<TextView>("traffic_router_${r.optString("key")}_${kind.first}")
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
        for (i in 0 until history.length()) {
            val h = history.optJSONObject(i) ?: continue
            val rx = bps(h, "rxBps"); val tx = bps(h, "txBps")
            if (h.optString("routerKey") == "total") {
                totalPoints.add(Triple(h.optLong("ts"), rx, tx))
            } else if (rx != null || tx != null) {
                val cur = byTs[h.optLong("ts")] ?: (0.0 to 0.0)
                byTs[h.optLong("ts")] = (cur.first + (rx ?: 0.0)) to (cur.second + (tx ?: 0.0))
            }
        }
        if (totalPoints.count { it.second != null || it.third != null } >= 2) return totalPoints
        val aggregate = byTs.map { (ts, v) -> Triple(ts, v.first as Double?, v.second as Double?) }
        return if (aggregate.size > totalPoints.size) aggregate else totalPoints
    }

    private fun fmtBps(v: Double?): String {
        if (v == null || v.isNaN()) return "—"
        return when {
            v >= 1_000_000_000 -> String.format(Locale.US, "%.2f Gbps", v / 1e9)
            v >= 1_000_000 -> String.format(Locale.US, "%.1f Mbps", v / 1e6)
            v >= 1_000 -> String.format(Locale.US, "%.0f Kbps", v / 1e3)
            else -> String.format(Locale.US, "%.0f bps", v)
        }
    }
    private fun bps(obj: JSONObject?, key: String): Double? {
        if (obj == null || obj.isNull(key)) return null
        val v = obj.optDouble(key, Double.NaN)
        return if (v.isNaN()) null else v
    }
    private fun trafficLine(label: String, obj: JSONObject?): String {
        val rx = bps(obj, "rxBps"); val tx = bps(obj, "txBps")
        val suffix = when {
            rx == null || tx == null -> " (mengukur…)"
            obj?.optBoolean("rateKnown", false) != true -> " (sebagian)"
            else -> ""
        }
        return "$label ↓ ${fmtBps(rx)}  ↑ ${fmtBps(tx)}$suffix"
    }
    private fun intOrNull(o: JSONObject?, key: String): Int? =
        if (o != null && o.has(key) && !o.isNull(key)) o.optInt(key) else null
    private fun numText(v: Int?): String = v?.toString() ?: "belum terbaca"

    private fun render() {
        val d = data ?: return
        val savedScrollY = scrollView?.scrollY ?: 0
        val searchHadFocus = searchField?.hasFocus() == true
        val savedSelection = searchField?.selectionStart ?: searchQuery.length
        // Pertahankan shell (judul+cari+filter+tab), gambar ulang isi tab.
        while (root.childCount > SHELL_COUNT) root.removeViewAt(SHELL_COUNT)
        updateTabColors()
        val counts = d.optJSONObject("counts") ?: JSONObject()
        val time = SimpleDateFormat("HH:mm:ss", Locale("id", "ID")).apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }.format(Date(d.optLong("serverTime", System.currentTimeMillis()))) + " WIB"
        statusText.text = "Terakhir diperbarui $time • ${d.optInt("routersConfigured", 0)} MikroTik • trafik tiap 4 detik"
        val meta = d.optJSONObject("monitoringMeta")
        if (meta?.optBoolean("fallback", false) == true) {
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
                if (u.optInt("id") == highlightCustomerId) {
                    highlightCustomerId = 0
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
                setPadding(dp(2), 0, dp(2), 0); includeFontPadding = false; maxLines = 1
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
                if ((intOrNull(counts, "unknown") ?: 0) > 0) " • Belum diketahui ${counts.optInt("unknown")}" else "",
            12f, "#CBD5E1"
        ).apply { setPadding(0, dp(6), 0, 0) })
        root.addView(text(
            if (ap?.optBoolean("available", false) == true && intOrNull(ap, "online") != null)
                "📡 AP Voucher ${numText(intOrNull(ap, "online"))}/${numText(intOrNull(ap, "enabled"))} terhubung • 🔐 Secret ${numText(intOrNull(secret, "online"))}/${numText(intOrNull(secret, "total"))}"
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
        section(if (searchQuery.isNotBlank()) "Hasil Cari: \"$searchQuery\"" else "Daftar User")
        val listCard = card()
        listCard.tag = "user_list"
        root.addView(listCard)
        fillUserList(listCard)

        // Offline terlama ringkas: 5 dulu, sisanya dilipat.
        val offlineLongest = d.optJSONArray("offlineLongest") ?: JSONArray()
        if (offlineLongest.length() > 0) {
            section("🔴 Terputus Terlama")
            val c = card()
            val showAll = expanded.contains("offline")
            val limit = if (showAll) offlineLongest.length() else minOf(5, offlineLongest.length())
            for (i in 0 until limit) {
                val u = offlineLongest.optJSONObject(i) ?: continue
                c.addView(userRow(u, "terputus ${clean(u, "offlineDuration", "")} • ${clean(u, "area", "area belum diatur")}"))
            }
            root.addView(c)
            if (offlineLongest.length() > 5) root.addView(toggleButton("terputus terlama (${offlineLongest.length()})", "offline"))
        }
        val flapping = d.optJSONArray("flapping") ?: JSONArray()
        if (flapping.length() > 0) {
            section("⚠️ Sering Putus-Nyambung (24 jam)")
            val c = card()
            val limit = if (expanded.contains("flapping")) flapping.length() else minOf(5, flapping.length())
            for (i in 0 until limit) {
                val f = flapping.optJSONObject(i) ?: continue
                c.addView(text("• ${clean(f, "name", "Nama belum terbaca")} (${clean(f, "area", "area belum diatur")}): ${f.optInt("transitions24h")}x berubah", 13f, "#FBBF24"))
            }
            root.addView(c)
            if (flapping.length() > 5) root.addView(toggleButton("sering putus-nyambung (${flapping.length()})", "flapping"))
        }
    }

    private fun renderVoucherSubTab(d: JSONObject, counts: JSONObject) {
        section("User Voucher (ringkasan)")
        val c = card()
        c.addView(text("🎟️ ${numText(intOrNull(counts, "voucherUsersOnline"))} user terhubung", 20f, "#38BDF8", true))
        c.addView(text("${numText(intOrNull(counts, "voucherActive"))} sesi hotspot aktif", 14f, "#E2E8F0"))
        val total = d.optJSONObject("trafficTotal")
        c.addView(text(trafficLine("🎟️ Traffic Voucher", total?.optJSONObject("voucher")), 14f, "#E2E8F0")
            .apply { tag = "traffic_total_voucher"; setPadding(0, dp(6), 0, 0) })
        val routers = d.optJSONArray("routers") ?: JSONArray()
        for (i in 0 until routers.length()) {
            val r = routers.optJSONObject(i) ?: continue
            if (r.optString("role") != "voucher" && r.optString("role") != "dual") continue
            val sessions = r.optJSONObject("sessions")
            c.addView(text(
                "${if (r.optBoolean("connected", false)) "🟢" else "🚨"} ${clean(r, "name", "MikroTik Voucher")}: " +
                    "${numText(intOrNull(sessions, "hotspotUsersOnline"))} user • ${numText(intOrNull(sessions, "hotspotOnline"))} sesi",
                13f, "#CBD5E1"
            ).apply { setPadding(0, dp(4), 0, dp(4)) })
        }
        c.addView(text("Kode/username voucher tidak ditampilkan di monitoring teknisi.", 11f, "#94A3B8")
            .apply { setPadding(0, dp(8), 0, 0) })
        root.addView(c)
    }

    private fun renderApSubTab(d: JSONObject, counts: JSONObject) {
        section("AP Voucher")
        val ap = d.optJSONObject("apVoucher")
        val c = card()
        if (ap?.optBoolean("available", false) != true) {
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
            val limit = if (expanded.contains("ap_list")) items.length() else minOf(8, items.length())
            for (i in 0 until limit) {
                val item = items.optJSONObject(i) ?: continue
                val online = item.optBoolean("online", false) ||
                    clean(item, "status", "").equals("online", true)
                // Hanya lokasi/status: secret AP & kode voucher tidak tampil.
                list.addView(text(
                    "${if (online) "🟢" else "🔴"} ${clean(item, "locationName", "AP Voucher")} — ${if (online) "terhubung" else "terputus"}",
                    13f, "#E2E8F0"
                ).apply { setPadding(0, dp(4), 0, dp(4)) })
            }
            root.addView(list)
            if (items.length() > 8) root.addView(toggleButton("semua AP (${items.length()})", "ap_list"))
        }
    }

    // ── Tab MikroTik ──
    private fun renderMikrotikTab(d: JSONObject, counts: JSONObject) {
        section("Traffic Semua Jaringan")
        val total = d.optJSONObject("trafficTotal")
        val tCard = card()
        tCard.addView(text(trafficLine("🌐 Gabungan Uplink", total?.optJSONObject("combined") ?: total?.optJSONObject("wan")), 15f, "#FFFFFF", true).apply { tag = "traffic_total_wan" })
        tCard.addView(text(trafficLine("🏠 PPPoE", total?.optJSONObject("pppoe")), 13f, "#E2E8F0").apply { tag = "traffic_total_pppoe" })
        tCard.addView(text(trafficLine("🎟️ Voucher", total?.optJSONObject("voucher")), 13f, "#E2E8F0").apply { tag = "traffic_total_voucher" })
        if (total?.optBoolean("partial", false) == true) {
            tCard.addView(text("⚠️ Traffic gabungan masih sebagian (uplink salah satu MikroTik belum teridentifikasi).", 12f, "#FBBF24", true))
        }
        val history = d.optJSONArray("trafficHistory") ?: JSONArray()
        val points = chartPoints(history)
        tCard.addView(text("Grafik traffic 1 jam terakhir (↓ biru, ↑ hijau)", 12f, "#94A3B8")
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
            val up = r.optBoolean("connected", false)
            val roleLabel = clean(r, "roleLabel", when (r.optString("role")) {
                "pppoe" -> "PPPoE"; "voucher" -> "Voucher"; "dual" -> "PPPoE + Voucher"; else -> "Campuran"
            })
            c.addView(text(
                "${if (up) "🟢" else "🚨"} ${clean(r, "name", "MikroTik")} — $roleLabel" +
                    if (up) "" else " — MATI/tidak terjangkau",
                15f, if (up) "#FFFFFF" else "#F87171", true
            ))
            if (!up) {
                c.addView(text(clean(r, "error", "Tidak merespons"), 12f, "#FCA5A5"))
            } else {
                val billing = r.optJSONObject("billing")
                val sessions = r.optJSONObject("sessions")
                val secrets = r.optJSONObject("secrets")
                val apR = r.optJSONObject("apVoucher")
                // Ringkasan user per-router selalu tampil, tidak dilipat.
                c.addView(text(
                    when (r.optString("role")) {
                        "voucher" -> "🎟️ User voucher ${numText(intOrNull(sessions, "hotspotUsersOnline"))} terhubung • ${numText(intOrNull(sessions, "hotspotOnline"))} sesi hotspot"
                        "dual" -> "👥 Pelanggan terhubung ${numText(intOrNull(billing, "online"))} • terputus ${numText(intOrNull(billing, "offline"))} • isolir ${numText(intOrNull(billing, "isolated"))} • 🎟️ Voucher ${numText(intOrNull(sessions, "hotspotUsersOnline"))} user"
                        else -> "👥 Pelanggan terhubung ${numText(intOrNull(billing, "online"))} • terputus ${numText(intOrNull(billing, "offline"))} • isolir ${numText(intOrNull(billing, "isolated"))}" +
                            if (apR != null) " • 📡 AP ${numText(intOrNull(apR, "online"))}/${numText(intOrNull(apR, "enabled"))}" else ""
                    },
                    13f, "#7DD3FC", true
                ).apply { setPadding(0, dp(4), 0, 0) })
                val traffic = r.optJSONObject("traffic")
                val wanName = traffic?.let { if (it.isNull("wanInterface")) "" else it.optString("wanInterface", "") }
                    ?.trim()?.takeUnless { it.equals("null", true) }?.ifBlank { "belum dipilih" } ?: "belum dipilih"
                c.addView(text(trafficLine("🌐 Uplink $wanName", traffic?.optJSONObject("wan")), 13f, "#E2E8F0")
                    .apply { tag = "traffic_router_${r.optString("key")}_wan" })
                c.addView(text(trafficLine("🏠 PPPoE", traffic?.optJSONObject("pppoe")) +
                    " • ${numText(intOrNull(r, "pppoeActive"))} sesi", 13f, "#E2E8F0")
                    .apply { tag = "traffic_router_${r.optString("key")}_pppoe" })
                c.addView(text(trafficLine("🎟️ Voucher", traffic?.optJSONObject("voucher")) +
                    " • ${numText(intOrNull(r, "hotspotActive"))} sesi", 13f, "#E2E8F0")
                    .apply { tag = "traffic_router_${r.optString("key")}_voucher" })
                val cpu = if (r.isNull("cpuLoadPercent")) "—" else "${r.optDouble("cpuLoadPercent").toInt()}%"
                val ram = if (r.isNull("memoryUsedPercent")) "—" else "${r.optDouble("memoryUsedPercent")}%"
                c.addView(text("CPU $cpu • RAM $ram • Uptime ${clean(r, "uptime", "—")}", 12f, "#CBD5E1"))
                val detailKey = "router_${r.optString("key")}"
                if (expanded.contains(detailKey)) {
                    c.addView(text("${clean(r, "boardName", "")} ${clean(r, "version", "")} • Secret ${numText(intOrNull(secrets, "online"))}/${numText(intOrNull(secrets, "total"))} terhubung", 12f, "#94A3B8"))
                    val health = r.optJSONObject("health")
                    if (health?.optBoolean("available", false) == true) {
                        val temp = if (health.isNull("temperatureC")) "—" else "${health.optDouble("temperatureC")}°C"
                        val volt = if (health.isNull("voltageV")) "—" else "${health.optDouble("voltageV")}V"
                        c.addView(text("🌡️ Suhu $temp • Voltase $volt", 12f, "#CBD5E1"))
                    } else {
                        c.addView(text("🌡️ Suhu/voltase belum terbaca dari router ini.", 12f, "#94A3B8"))
                    }
                    val ups = r.optJSONObject("ups")
                    if (ups?.optBoolean("available", false) == true) {
                        c.addView(text(
                            "🔋 UPS ${clean(ups, "name", "UPS")}: ${if (ups.optBoolean("online", true)) "PLN normal" else "⚠️ pakai baterai"}" +
                                " • baterai ${if (ups.isNull("batteryChargePercent")) "—" else ups.optDouble("batteryChargePercent").toInt().toString() + "%"}" +
                                " • sisa ${clean(ups, "runtimeLeft", "—")}",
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
        settings.addView(CheckBox(ctx).apply {
            text = "Jam tenang malam 22.00–06.00 (kecuali gangguan massal/router mati)"
            setTextColor(Color.parseColor("#E2E8F0"))
            isChecked = TechMonitorPoller.isQuietHoursEnabled(ctx)
            setOnCheckedChangeListener { _, v -> TechMonitorPoller.setQuietHoursEnabled(ctx, v) }
        })
        settings.addView(text("Terputus lebih dari 5 menit baru dibunyikan. Widget: tahan layar utama → Widget → GobesNet Monitoring.", 11f, "#94A3B8"))
        root.addView(settings)
    }

    // ── Tab OLT/ONU ──
    private fun renderOltTab(d: JSONObject, counts: JSONObject) {
        section("Kondisi Modem / ONT")
        val olt = d.optJSONObject("olt")
        val modem = d.optJSONObject("modem") ?: olt?.optJSONObject("modem")
        if (olt?.optBoolean("available", false) != true) {
            root.addView(card().apply {
                addView(text(clean(olt ?: JSONObject(), "reason", "OLT belum terbaca."), 13f, "#FBBF24"))
            })
            return
        }
        val row = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
        fun stat(label: String, value: Int?, color: String) {
            val c = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
                setBackgroundColor(Color.parseColor("#1E293B")); setPadding(dp(4), dp(10), dp(4), dp(10))
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    .apply { marginEnd = dp(4) }
            }
            c.addView(text(numText(value), if (value == null) 12f else 20f, color, true).apply { gravity = Gravity.CENTER })
            c.addView(text(label, 10f, "#E2E8F0", true).apply { gravity = Gravity.CENTER })
            row.addView(c)
        }
        stat("🟢 Terhubung", intOrNull(modem, "online") ?: intOrNull(olt, "online"), "#4ADE80")
        stat("🔴 Terputus", intOrNull(modem, "offline") ?: intOrNull(olt, "offline"), "#F87171")
        stat("🟡 Lemah", intOrNull(modem, "weak"), "#FBBF24")
        stat("🚨 Kritis", intOrNull(modem, "critical"), "#F87171")
        stat("👥 Total", intOrNull(modem, "total") ?: intOrNull(olt, "total"), "#38BDF8")
        root.addView(row)
        root.addView(text("Lemah: RX -27 s.d. -25 dBm • Kritis: RX ≤ -27 dBm" +
            if ((intOrNull(modem, "rxUnknown") ?: 0) > 0) " • RX belum terbaca ${modem?.optInt("rxUnknown")}" else "",
            11f, "#94A3B8").apply { setPadding(0, dp(6), 0, 0) })

        val oCard = card()
        val olts = olt.optJSONArray("olts") ?: JSONArray()
        for (i in 0 until olts.length()) {
            val o = olts.optJSONObject(i) ?: continue
            oCard.addView(text(
                "• ${clean(o, "name", "OLT")}: ${clean(o, "status", "status belum terbaca")} ${numText(intOrNull(o, "online"))}/${numText(intOrNull(o, "total"))} ONU" +
                    " • suhu ${clean(o, "temp", "belum terbaca")} • CPU ${clean(o, "cpu", "belum terbaca")}",
                12f, "#E2E8F0"
            ))
        }
        root.addView(oCard)

        section("Kapasitas PON")
        val pons = olt.optJSONArray("pons") ?: JSONArray()
        if (pons.length() == 0) {
            root.addView(card().apply { addView(text("Data PON belum terbaca.", 12f, "#94A3B8")) })
        } else {
            val ponCard = card()
            val ponList = (0 until pons.length()).mapNotNull { pons.optJSONObject(it) }
                .sortedWith(compareBy<JSONObject>(
                    { clean(it, "oltName", "") },
                    { net.gobes.billing.data.pref.SessionManager.naturalPonKey(clean(it, "ponPort", "")).joinToString("|") }
                ))
            for (p in ponList) {
                if (!matchesSearch("PON", clean(p, "ponPort", ""), clean(p, "oltName", ""))) continue
                val cap = if (p.isNull("capacity")) "${p.optInt("onuCount")} ONU (kapasitas belum diketahui)" else
                    "${p.optInt("onuCount")}/${p.optInt("capacity")} (${p.optDouble("usedPercent")}%)"
                val icon = when {
                    p.optBoolean("full", false) -> "🚨"
                    p.optBoolean("nearFull", false) -> "⚠️"
                    else -> "🟢"
                }
                val extra = buildString {
                    if ((intOrNull(p, "offline") ?: 0) > 0) append(" • terputus ${p.optInt("offline")}")
                    if ((intOrNull(p, "weak") ?: 0) > 0) append(" • lemah ${p.optInt("weak")}")
                    if ((intOrNull(p, "critical") ?: 0) > 0) append(" • kritis ${p.optInt("critical")}")
                }
                ponCard.addView(text("$icon PON ${clean(p, "ponPort", "belum terbaca")}: $cap$extra", 12f, "#E2E8F0")
                    .apply { setPadding(0, dp(3), 0, dp(3)) })
            }
            root.addView(ponCard)
        }

        fun modemList(title: String, key: String, arr: JSONArray?, color: String) {
            if (arr == null || arr.length() == 0) return
            val matched = (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
                .filter { w -> matchesSearch(clean(w, "displayLabel", ""),
                    clean(w, "name", ""), clean(w, "ponPort", "")) }
            section(title)
            if (matched.isEmpty()) {
                root.addView(card().apply {
                    addView(text("Tidak ada yang cocok pencarian \"$searchQuery\".", 12f, "#94A3B8"))
                })
                return
            }
            val c = card()
            val limit = if (expanded.contains(key) || searchQuery.isNotBlank())
                matched.size else minOf(5, matched.size)
            for (i in 0 until limit) {
                val w = matched[i]
                val rxDbm = if (w.isNull("rxDbm")) null else w.optDouble("rxDbm", Double.NaN).takeIf { !it.isNaN() }
                c.addView(text(
                    "• ${clean(w, "displayLabel", clean(w, "name", "Belum cocok secret"))}: ${rxDbm?.let { "$it dBm" } ?: "RX belum terbaca"}" +
                        " (PON ${clean(w, "ponPort", "belum terbaca")}${if (w.optBoolean("online", false)) "" else ", terputus"})",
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
        val areas = outage?.optJSONArray("areas") ?: JSONArray()
        if (areas.length() == 0) mapCard.addView(text("Belum ada data area.", 12f, "#94A3B8"))
        val areaMatched = (0 until areas.length()).mapNotNull { areas.optJSONObject(it) }
            .filter { matchesSearch(clean(it, "area", "")) }
        if (areaMatched.isEmpty() && areas.length() > 0)
            mapCard.addView(text("Tidak ada area cocok pencarian \"$searchQuery\".", 12f, "#94A3B8"))
        val areaLimit = if (expanded.contains("areas") || searchQuery.isNotBlank())
            areaMatched.size else minOf(8, areaMatched.size)
        for (i in 0 until areaLimit) {
            val a = areaMatched[i]
            val icon = when {
                a.optInt("offline") >= 5 -> "🚨"
                a.optInt("offline") > 0 -> "⚠️"
                else -> "🟢"
            }
            val rowText = text(
                "$icon ${clean(a, "area", "Area belum terbaca")}: terhubung ${a.optInt("online")} • terputus ${a.optInt("offline")} • isolir ${a.optInt("isolated")} / ${a.optInt("total")}",
                13f, "#E2E8F0"
            ).apply { setPadding(0, dp(4), 0, dp(4)) }
            if (!a.isNull("lat") && !a.isNull("lng")) {
                rowText.setOnClickListener { openMaps(a.optDouble("lat"), a.optDouble("lng"), a.optString("area")) }
            }
            mapCard.addView(rowText)
        }
        root.addView(mapCard)
        if (areaMatched.size > 8 && searchQuery.isBlank())
            root.addView(toggleButton("semua area (${areaMatched.size})", "areas"))

        val odps = outage?.optJSONArray("odps") ?: JSONArray()
        section("ODP (pencet untuk rute)")
        if (odps.length() == 0) {
            root.addView(card().apply { addView(text("Belum ada data ODP.", 12f, "#94A3B8")) })
        } else {
            val odpCard = card()
            val odpMatched = (0 until odps.length()).mapNotNull { odps.optJSONObject(it) }
                .filter { matchesSearch(clean(it, "name", "")) }
            if (odpMatched.isEmpty())
                odpCard.addView(text("Tidak ada ODP cocok pencarian \"$searchQuery\".", 12f, "#94A3B8"))
            val odpLimit = if (expanded.contains("odps") || searchQuery.isNotBlank())
                odpMatched.size else minOf(8, odpMatched.size)
            for (i in 0 until odpLimit) {
                val o = odpMatched[i]
                val icon = when {
                    o.optInt("offline") >= 5 -> "🚨"
                    o.optInt("offline") > 0 -> "⚠️"
                    else -> "🟢"
                }
                val rowText = text(
                    "$icon ${clean(o, "name", "ODP")}: terhubung ${o.optInt("online")} • terputus ${o.optInt("offline")} / ${o.optInt("total")}",
                    13f, "#E2E8F0"
                ).apply { setPadding(0, dp(4), 0, dp(4)) }
                if (!o.isNull("lat") && !o.isNull("lng")) {
                    rowText.setOnClickListener { openMaps(o.optDouble("lat"), o.optDouble("lng"), o.optString("name")) }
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
            if (filterState != "semua" && u.optString("state") != filterState) continue
            if (q.isNotEmpty()) {
                val ipText = sessionIp(u) ?: ""
                val hay = "${u.optString("name")} ${u.optString("pppoeUsername")} $ipText ${u.optString("area")} ${u.optString("odpName")}".lowercase()
                if (!hay.contains(q)) continue
            }
            filtered.add(u)
        }
        val shown = minOf(userVisibleLimit, filtered.size)
        listCard.addView(text("Menampilkan $shown dari ${filtered.size} user", 12.5f, "#38BDF8", true).apply { setPadding(0, dp(4), 0, dp(6)) })
        for (u in filtered.take(shown)) {
            val sub = when (u.optString("state")) {
                "offline" -> "terputus ${clean(u, "offlineDuration", "")} • ${clean(u, "area", "area belum diatur")}"
                "isolated" -> "isolir • ${clean(u, "area", "area belum diatur")}"
                "online" -> "terhubung • ${clean(u, "area", "area belum diatur")}"
                else -> "belum diketahui • ${clean(u, "area", "area belum diatur")}"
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
        val icon = when (u.optString("state")) {
            "online" -> "🟢"; "offline" -> "🔴"; "isolated" -> "⛔"; else -> "⚪"
        }
        val ip = sessionIp(u)
        return text("$icon ${net.gobes.billing.data.pref.SessionManager.cleanDisplayName(u.optString("name")).ifBlank { "Nama belum terbaca" }} (${clean(u, "pppoeUsername", "PPPoE belum terbaca")})" +
            (ip?.let { " • IP $it" } ?: " • IP belum terbaca") + "\n   $subtitle", 13f, "#F8FAFC")
            .apply {
                setPadding(0, dp(6), 0, dp(6))
                setOnClickListener { showCustomerActions(u) }
            }
    }

    private fun showCustomerActions(u: JSONObject) {
        val ctx = context ?: return
        val stateLabel = when (u.optString("state")) {
            "online" -> "🟢 Terhubung"; "offline" -> "🔴 Terputus ${clean(u, "offlineDuration", "")}"
            "isolated" -> "⛔ Terisolir"; else -> "⚪ Belum diketahui"
        }
        val detail = StringBuilder()
        detail.append("$stateLabel\n")
        detail.append("PPPoE: ${clean(u, "pppoeUsername", "belum terbaca")}\n")
        detail.append("Area: ${clean(u, "area", "belum diatur")} • ODP: ${clean(u, "odpName", "belum terbaca")} • PON: ${clean(u, "ponPort", "belum terbaca")}\n")
        detail.append("Alamat: ${clean(u, "address", "belum terbaca")}\n")
        detail.append("HP: ${clean(u, "phone", "belum terbaca")}")
        u.optJSONObject("session")?.let {
            detail.append("\nSesi: ${sessionIp(u) ?: "IP belum terbaca"} • uptime ${clean(it, "uptime", "belum terbaca")} • ${clean(it, "routerName", "")}")
        }
        val actions = mutableListOf<String>()
        if (u.optString("state") == "offline") actions.add("🎫 Buat tiket gangguan")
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
                        if (!u.isNull("lat") && !u.isNull("lng")) {
                            openMaps(u.optDouble("lat"), u.optDouble("lng"), u.optString("name"))
                        } else if (!u.isNull("odpLat") && !u.isNull("odpLng")) {
                            openMaps(u.optDouble("odpLat"), u.optDouble("odpLng"), u.optString("odpName", "ODP"))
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
    }

    private var ticketCreating = false
    private fun createTicket(u: JSONObject) {
        if (ticketCreating) { toast("Tiket sedang dibuat, tunggu sebentar"); return }
        if (u.optInt("id") <= 0) { toast("ID pelanggan belum terbaca, muat ulang dulu"); return }
        ticketCreating = true
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.post("/api/customer/app/tech/monitoring/ticket", JSONObject().apply {
                    put("customerId", u.optInt("id"))
                })
            }
            ticketCreating = false
            if (!isAdded) return@launch
            if (result.ok) {
                val ticket = result.json?.optJSONObject("data")
                toast(result.json?.optString("message")?.trim()?.takeIf { it.isNotBlank() && !it.equals("null", true) }
                    ?: "🎫 Tiket #${ticket?.optInt("id", 0)} dibuat untuk ${u.optString("name")}")
            } else toast("Gagal buat tiket: ${result.message}")
        }
    }

    private fun openWhatsApp(u: JSONObject) {
        val phone = u.optString("phone", "").replace(Regex("[^0-9]"), "")
        if (phone.isEmpty()) { toast("Nomor WhatsApp pelanggan tidak tersedia"); return }
        val target = if (phone.startsWith("0")) "62" + phone.substring(1) else phone
        val msg = "Halo Bapak/Ibu ${u.optString("name")}, kami dari GobesNet. Koneksi internet Anda terdeteksi offline, sedang kami cek. Mohon ditunggu ya."
        try {
            startActivity(Intent(Intent.ACTION_VIEW,
                Uri.parse("https://wa.me/$target?text=" + URLEncoder.encode(msg, "UTF-8"))))
        } catch (_: Exception) { toast("Aplikasi WhatsApp tidak ditemukan") }
    }

    private fun callWhatsApp(u: JSONObject) {
        WhatsAppCall.call(
            this,
            u.optString("phone", ""),
            u.optString("name"),
            "Halo Bapak/Ibu ${u.optString("name")}, kami dari GobesNet. " +
                "Koneksi internet Anda terdeteksi terputus, sedang kami cek. Mohon ditunggu ya."
        ) { permissions -> whatsAppCallPermissionLauncher.launch(permissions) }
    }

    private fun openPhone(u: JSONObject) {
        val phone = u.optString("phone", "").replace(Regex("[^0-9+]"), "")
        if (phone.isEmpty()) { toast("Nomor telepon pelanggan tidak tersedia"); return }
        try { startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:$phone"))) }
        catch (_: Exception) { toast("Aplikasi telepon tidak ditemukan") }
    }

    private fun openMaps(lat: Double, lng: Double, label: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW,
                Uri.parse("geo:$lat,$lng?q=$lat,$lng(${URLEncoder.encode(label, "UTF-8")})")))
        } catch (_: Exception) { toast("Aplikasi Maps tidak ditemukan") }
    }

    private fun showHistory() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                TechOpsApi.get("/api/customer/app/tech/monitoring/events/history?limit=100")
            }
            if (!isAdded) return@launch
            val ctx = context ?: return@launch
            if (!result.ok) { toast("Riwayat gagal dimuat: ${result.message}"); return@launch }
            val arr = result.json?.optJSONArray("data") ?: JSONArray()
            val fmt = SimpleDateFormat("dd/MM HH:mm", Locale("id", "ID"))
            val lines = mutableListOf<String>()
            for (i in 0 until arr.length()) {
                val e = arr.optJSONObject(i) ?: continue
                lines.add("${fmt.format(Date(e.optLong("createdTs")))}  ${e.optString("title")}")
            }
            AlertDialog.Builder(ctx)
                .setTitle("🔔 Riwayat Notifikasi Monitoring")
                .setMessage(if (lines.isEmpty()) "Belum ada riwayat notifikasi." else lines.joinToString("\n\n"))
                .setPositiveButton("Tutup", null)
                .show()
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
    private val rxPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#38BDF8"); style = Paint.Style.STROKE; strokeWidth = 4f
    }
    private val txPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#4ADE80"); style = Paint.Style.STROKE; strokeWidth = 4f
    }
    private val gridPaint = Paint().apply { color = Color.parseColor("#334155"); strokeWidth = 1f }
    private val labelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#94A3B8"); textSize = 26f
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val w = width.toFloat(); val h = height.toFloat()
        if (w <= 0 || h <= 0) return
        for (i in 1..3) {
            val y = h * i / 4
            canvas.drawLine(0f, y, w, y, gridPaint)
        }
        val known = points.flatMap { listOfNotNull(it.second, it.third) }
        if (known.isEmpty()) {
            canvas.drawText("Menunggu sampel traffic…", 16f, h / 2, labelPaint)
            return
        }
        // Jangkar waktu sampel server terakhir, bukan jam HP yang
        // bisa beda: titik tidak hilang keluar grafik.
        val now = maxOf(System.currentTimeMillis(), points.maxOfOrNull { it.first } ?: 0L)
        val from = now - 60 * 60 * 1000L
        val maxV = max(1.0, known.max())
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
                val x = ((pt.first - from).toFloat() / (now - from)) * w
                val y = h - (value / maxV).toFloat() * (h - 24f) - 8f
                if (!started) { p.moveTo(x, y); started = true } else p.lineTo(x, y)
            }
            return p
        }
        canvas.drawPath(path { it.second }, rxPaint)
        canvas.drawPath(path { it.third }, txPaint)
        // Satu sampel saja tetap terlihat sebagai titik nyata.
        if (points.count { it.second != null || it.third != null } == 1) {
            val pt = points.first { it.second != null || it.third != null }
            val x = ((pt.first - from).toFloat() / (now - from)) * w
            for ((value, paint) in listOf(pt.second to rxPaint, pt.third to txPaint)) {
                if (value != null) {
                    val y = h - (value / maxV).toFloat() * (h - 24f) - 8f
                    canvas.drawCircle(x.coerceIn(8f, w - 8f), y, 7f,
                        Paint(Paint.ANTI_ALIAS_FLAG).apply { color = paint.color; style = Paint.Style.FILL })
                }
            }
        }
        val maxLabel = when {
            maxV >= 1e9 -> String.format(Locale.US, "%.1f Gbps", maxV / 1e9)
            maxV >= 1e6 -> String.format(Locale.US, "%.0f Mbps", maxV / 1e6)
            else -> String.format(Locale.US, "%.0f Kbps", maxV / 1e3)
        }
        canvas.drawText("maks $maxLabel", 12f, 30f, labelPaint)
        canvas.drawText("-60m", 12f, h - 8f, labelPaint)
        canvas.drawText("sekarang", w - 130f, h - 8f, labelPaint)
    }
}

package net.gobes.billing.ui.admin

import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.fragment.app.Fragment
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import net.gobes.billing.data.pref.SessionManager
import net.gobes.billing.ui.tech.TechMikrotikFragment
import net.gobes.billing.ui.tech.TechOdpFragment
import net.gobes.billing.ui.tech.TechOltFragment
import net.gobes.billing.ui.tech.TechTr069Fragment
import net.gobes.billing.util.dpPx
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AdminAllMenusFragment : Fragment() {

    private var searchSeq = 0
    private var currentQuery = ""

    data class MenuItem(val title: String, val category: String, val colorHex: String, val cashierAllowed: Boolean = false, val iconRes: Int = 0, val fragmentProvider: () -> Fragment)

    private val allMenus = listOf(
        // Operasional
        MenuItem("👥 Pelanggan", "UTAMA", "#2563EB", cashierAllowed = true) { AdminCustomersFragment() },
        MenuItem("🧾 Tagihan & Kasir", "UTAMA", "#1D4ED8", cashierAllowed = true) { AdminBillingFragment() },
        MenuItem("📊 Riwayat Bayar", "UTAMA", "#1D4ED8", cashierAllowed = true) { AdminPaidHistoryFragment() },
        MenuItem("📦 Paket Layanan", "UTAMA", "#0369A1") { AdminPackagesFragment() },
        MenuItem("🎫 Tiket Gangguan", "UTAMA", "#0369A1") { AdminTicketsFragment() },
        MenuItem("📍 Area Wilayah", "UTAMA", "#1E40AF") { AdminAreasFragment() },

        // Jaringan — dua peta selalu satu baris berdampingan
        MenuItem("Peta PPPoE", "PEMANTAUAN", "#2563EB", iconRes = R.drawable.ic_menu_map_pppoe) { net.gobes.billing.ui.map.NetworkMapFragment.newInstance("pppoe") },
        MenuItem("Peta Voucher", "PEMANTAUAN", "#047857", iconRes = R.drawable.ic_menu_map_voucher) { net.gobes.billing.ui.map.NetworkMapFragment.newInstance("voucher") },
        MenuItem("⚡ MikroTik Langsung", "PEMANTAUAN", "#0F766E") { TechMikrotikFragment() },
        MenuItem("Daftar Router", "PEMANTAUAN", "#155E75", iconRes = R.drawable.ic_menu_router) { AdminRoutersFragment() },
        MenuItem("📡 OLT PON", "PEMANTAUAN", "#0F766E") { TechOltFragment() },
        MenuItem("🗃️ ODP Lapangan", "PEMANTAUAN", "#155E75") { TechOdpFragment() },
        MenuItem("📡 TR-069 Jarak Jauh", "PEMANTAUAN", "#0369A1") { TechTr069Fragment() },
        MenuItem("🎟️ Voucher Hotspot", "UTAMA", "#047857") { AdminVouchersFragment() },

        // Keuangan
        MenuItem("📈 Laporan Keuangan", "ADMINISTRASI", "#15803D") { AdminReportsFragment() },
        MenuItem("🎟️ Laporan Omzet Voucher", "ADMINISTRASI", "#047857") { AdminVoucherOmzetFragment() },
        MenuItem("💸 Pengeluaran Kas", "ADMINISTRASI", "#DC2626") { AdminExpensesFragment() },
        MenuItem("💵 Pemasukan Kas", "ADMINISTRASI", "#15803D") { AdminCashInFragment() },
        MenuItem("✅ Persetujuan Kolektor", "ADMINISTRASI", "#B45309") { AdminCollectorPaymentsFragment() },

        // Tim & Mitra
        MenuItem("🛠️ Daftar Teknisi", "ADMINISTRASI", "#7C3AED") { AdminTechniciansFragment() },
        MenuItem("Seller Voucher", "ADMINISTRASI", "#9333EA", iconRes = R.drawable.ic_menu_seller) { AdminAgentsFragment() },
        MenuItem("💰 Daftar Kasir", "ADMINISTRASI", "#4F46E5") { AdminCashiersFragment() },
        MenuItem("📍 Absensi Kasir", "ADMINISTRASI", "#0369A1", cashierAllowed = true) { CashierAttendanceFragment() },
        MenuItem("🛵 Kolektor Lapangan", "ADMINISTRASI", "#6D28D9") { AdminCollectorsFragment() },
        MenuItem("📦 Gudang & Stok", "ADMINISTRASI", "#475569") { AdminInventoryFragment() },

        // Server
        MenuItem("🖥️ Kesehatan Server", "PEMANTAUAN", "#334155") { AdminMonitoringFragment() },
        MenuItem("⚡ Gerbang Pembayaran Otomatis", "ADMINISTRASI", "#B45309") { AdminWebhookGatewayFragment() },
        MenuItem("🎙️ Asisten Suara Cindy & Speaker Kasir", "ADMINISTRASI", "#6D28D9") { AdminVoiceAssistantFragment() },
        MenuItem("💬 Bot WhatsApp", "ADMINISTRASI", "#15803D") { AdminWhatsAppFragment() },
        MenuItem("⚙️ Pengaturan Aplikasi", "ADMINISTRASI", "#0F766E", cashierAllowed = true) { net.gobes.billing.ui.profile.ProfileFragment() },
        MenuItem("⚙️ Pengaturan ISP", "ADMINISTRASI", "#475569") { AdminSettingsFragment() },
        MenuItem("💾 Cadangan Basis Data", "ADMINISTRASI", "#2563EB") { AdminBackupFragment() },
        MenuItem("⬆️ Cek Pembaruan Aplikasi", "ADMINISTRASI", "#0369A1", cashierAllowed = true) { net.gobes.billing.ui.profile.ProfileFragment() },
        MenuItem("📋 Catatan Audit", "ADMINISTRASI", "#374151") { AdminAuditLogFragment() }
    )

    private lateinit var contentContainer: LinearLayout
    private lateinit var gridContainer: LinearLayout
    private var globalResults: LinearLayout? = null
    private val searchHandler = android.os.Handler(android.os.Looper.getMainLooper())

    // Favorit + sering dipakai, tersimpan di HP.
    private fun usagePrefs(ctx: android.content.Context) =
        ctx.getSharedPreferences("menu_favorites", android.content.Context.MODE_PRIVATE)
    private fun recordUse(ctx: android.content.Context, title: String) {
        val prefs = usagePrefs(ctx)
        prefs.edit().putInt("count_" + title, prefs.getInt("count_" + title, 0) + 1).apply()
    }
    private fun pinned(ctx: android.content.Context): Set<String> =
        usagePrefs(ctx).getStringSet("pinned", emptySet()) ?: emptySet()
    private fun togglePin(ctx: android.content.Context, title: String): Boolean {
        val prefs = usagePrefs(ctx)
        val set = pinned(ctx).toMutableSet()
        val nowPinned = if (set.contains(title)) { set.remove(title); false } else { set.add(title); true }
        prefs.edit().putStringSet("pinned", set).apply()
        return nowPinned
    }

    /** Cari pelanggan/seller langsung (ketik di Semua Menu), tanpa nomor HP. */
    private fun globalSearch(ctx: android.content.Context, q: String) {
        val container = globalResults ?: return
        val seq = ++searchSeq
        val session = CustomerApplication.sessionManager
        val base = session.getServerBaseUrl().removeSuffix("/")
        if (base.isBlank()) return
        Thread {
            // Provider null = ID belum terbaca: baris tampil
            // dengan peringatan, TIDAK bisa diklik membuka data lain.
            val rows = mutableListOf<Pair<String, (() -> Fragment)?>>()
            var partialNote: String? = null
            var custFailed = false
            var agentFailed = false
            var skippedRows = 0
            fun fetch(url: String): org.json.JSONObject? = try {
                val client = okhttp3.OkHttpClient.Builder()
                    .connectTimeout(6, java.util.concurrent.TimeUnit.SECONDS).build()
                val req = okhttp3.Request.Builder().url(url)
                    .addHeader("Authorization", "Bearer " + session.getAuthToken()).build()
                client.newCall(req).execute().use { resp ->
                    val body = resp.body?.string()
                    if (resp.isSuccessful && !body.isNullOrBlank()) {
                        val json = org.json.JSONObject(body)
                        if (net.gobes.billing.util.JsonRows.successTrue(json) &&
                            json.optJSONArray("data") != null) json else null
                    } else null
                }
            } catch (_: Exception) { null }
            val custJson = fetch(base + "/api/customer/app/admin/customers?limit=20&search=" +
                android.net.Uri.encode(q))
            val custArr = custJson?.optJSONArray("data")
            if (custArr == null) custFailed = true
            custArr?.let { arr ->
                var shownCust = 0
                for (i in 0 until minOf(arr.length(), 5)) {
                    val o = arr.optJSONObject(i)
                    if (o == null) { skippedRows++; continue }
                    shownCust++
                    val name = net.gobes.billing.util.JsonRows.clean(o, "name")
                        .ifBlank { "Nama pelanggan belum terbaca" }
                    val user = net.gobes.billing.util.JsonRows.clean(o, "pppoe_username")
                        .ifBlank { net.gobes.billing.util.JsonRows.clean(o, "username") }
                    val custId = net.gobes.billing.util.JsonRows.strictId(o, "id")
                    val label = "👥 Pelanggan: " + name +
                        (if (user.isNotBlank()) " (@$user)" else "") +
                        (if (custId == null) " — ⚠️ ID belum terbaca, tidak bisa dibuka" else "")
                    rows.add(label to if (custId == null) null else {
                        {
                            AdminCustomersFragment().apply {
                                arguments = android.os.Bundle()
                                    .apply { putLong("customer_id", custId.toLong()) }
                            }
                        }
                    })
                }
                // Maks 5 tampil: hasil lebih dari itu = sebagian.
                val custTotal = net.gobes.billing.util.JsonRows
                    .pageMeta(custJson)?.total
                if (arr.length() > shownCust || (custTotal != null && custTotal > shownCust))
                    partialNote = "Pelanggan: menampilkan maks 5 hasil pertama" +
                        (custTotal?.let { " dari $it yang cocok" } ?: "") +
                        " (sebagian). Persempit kata pencarian bila belum ketemu."
            }
            if (!session.isCashier()) {
                val agentArr = fetch(base + "/api/customer/app/admin/agents")
                    ?.optJSONArray("data")
                if (agentArr == null) agentFailed = true
                agentArr?.let { arr ->
                var shown = 0
                var matched = 0
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i)
                    if (o == null) { skippedRows++; continue }
                    val name = net.gobes.billing.util.JsonRows.clean(o, "name")
                    val user = net.gobes.billing.util.JsonRows.clean(o, "username")
                    if (name.contains(q, true) || user.contains(q, true)) {
                        matched++
                        if (shown >= 5) continue
                        val empId = net.gobes.billing.util.JsonRows.strictId(o, "id")
                        val label = "🎟️ Seller: " +
                            name.ifBlank { "Nama seller belum terbaca" } +
                            (if (user.isNotBlank()) " (@$user)" else "") +
                            (if (empId == null) " — ⚠️ ID belum terbaca, tidak bisa dibuka" else "")
                        rows.add(label to if (empId == null) null else {
                            {
                                AdminAgentsFragment().apply {
                                    arguments = android.os.Bundle()
                                        .apply { putLong("employee_id", empId.toLong()) }
                                }
                            }
                        })
                        shown++
                    }
                }
                if (matched > shown) partialNote = listOfNotNull(partialNote,
                    "Seller: menampilkan maks 5 dari $matched yang cocok (sebagian).")
                    .joinToString("\n")
                }
            }
            activity?.runOnUiThread {
                if (seq != searchSeq || globalResults == null || view == null)
                    return@runOnUiThread
                container.removeAllViews()
                if (rows.isEmpty()) {
                    // Gagal muat dibedakan dari tidak ditemukan.
                    container.addView(TextView(ctx).apply {
                        text = when {
                            custFailed && (agentFailed || session.isCashier()) ->
                                "⚠️ Pencarian pelanggan/seller gagal dimuat dari server; ini bukan berarti tidak ditemukan. Coba lagi."
                            custFailed ->
                                "⚠️ Pencarian pelanggan gagal dimuat; seller tidak ditemukan untuk \"$q\"."
                            agentFailed ->
                                "⚠️ Pencarian seller gagal dimuat; pelanggan tidak ditemukan untuk \"$q\"."
                            skippedRows > 0 ->
                                "⚠️ $skippedRows baris hasil belum terbaca; belum bisa dipastikan tidak ada untuk \"$q\"."
                            else -> "Tidak ditemukan pelanggan/seller untuk \"$q\"."
                        }
                        setTextColor(Color.parseColor("#FBBF24")); textSize = 12.5f
                        setPaddingDp(18, 10, 18, 10)
                        setBackgroundColor(Color.parseColor("#1E293B"))
                    })
                    return@runOnUiThread
                }
                if (custFailed || agentFailed || skippedRows > 0 || partialNote != null)
                    container.addView(TextView(ctx).apply {
                        text = listOfNotNull(
                            if (custFailed || agentFailed || skippedRows > 0)
                                "⚠️ Sebagian pencarian belum terbaca" +
                                (if (custFailed) " (pelanggan gagal dimuat)" else "") +
                                (if (agentFailed) " (seller gagal dimuat)" else "") +
                                (if (skippedRows > 0) " ($skippedRows baris rusak)" else "") +
                                "; hasil di bawah belum tentu lengkap." else null,
                            partialNote).joinToString("\n")
                        setTextColor(Color.parseColor("#FBBF24")); textSize = 12f
                        setPaddingDp(18, 10, 18, 10)
                    })
                container.addView(TextView(ctx).apply {
                    text = "🔎 Hasil Pelanggan / Seller"
                    setTextColor(Color.parseColor("#38BDF8")); textSize = 12.5f
                    typeface = Typeface.DEFAULT_BOLD; setPaddingDp(18, 10, 18, 10)
                    setBackgroundColor(Color.parseColor("#1E293B"))
                })
                for ((label, provider) in rows) {
                    container.addView(Button(ctx).apply {
                        text = label; textSize = 13f; isAllCaps = false
                        gravity = android.view.Gravity.START or android.view.Gravity.CENTER_VERTICAL
                        minHeight = (48 * resources.displayMetrics.density).toInt()
                        setTextColor(Color.WHITE)
                        setBackgroundColor(Color.parseColor("#1E293B"))
                        layoutParams = LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.MATCH_PARENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT
                        ).apply { setMarginsDp(0, 6, 0, 0) }
                        isEnabled = provider != null
                        alpha = 1f
                        setOnClickListener { provider?.let { openFragment(it()) } }
                    })
                }
            }
        }.start()
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        val scroll = ScrollView(requireContext()).apply {
            setBackgroundColor(Color.parseColor("#0F172A"))
            isFillViewport = true
        }
        contentContainer = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL
            val dp = resources.displayMetrics.density
            setPadding((16*dp).toInt(), (16*dp).toInt(), (16*dp).toInt(), (176*dp).toInt())
        }
        scroll.addView(contentContainer)
        return scroll
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)
        val ctx = requireContext()

        contentContainer.addView(TextView(ctx).apply {
            text = if (CustomerApplication.sessionManager.isCashier()) "🧾 Menu Kasir" else "🗂️ Direktori Lengkap Modul"
            setTextColor(Color.WHITE); textSize = 20f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 4)
        })
        contentContainer.addView(TextView(ctx).apply {
            text = if (CustomerApplication.sessionManager.isCashier())
                "Menu kasir hanya pembayaran dan menu aman: billing, riwayat bayar, pelanggan (lihat saja), absensi, pengaturan aplikasi dan update. Laporan omzet/laba, pengeluaran, dan persetujuan khusus Admin."
            else "Akses langsung ke seluruh modul administrator tanpa harus kembali ke beranda."
            setTextColor(Color.parseColor("#94A3B8")); textSize = 12f; setPaddingDp(0, 0, 0, 16)
        })

        // Pemilih tema Gelap/Redup/Terang/Ikut HP (pratinjau warna web).
        contentContainer.addView(
            net.gobes.billing.util.ThemeManager.buildPicker(ctx, { picked ->
                net.gobes.billing.util.ThemeManager.setMode(ctx, picked)
                (activity as? net.gobes.billing.ui.main.MainActivity)?.onThemePicked()
                    ?: activity?.recreate()
            }, { scale ->
                net.gobes.billing.util.ThemeManager.setFontScale(ctx, scale)
                (activity as? net.gobes.billing.ui.main.MainActivity)?.onFontPicked()
                    ?: activity?.recreate()
            }).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMargins(0, 0, 0, (16 * resources.displayMetrics.density).toInt()) }
            }
        )

        val etSearch = EditText(ctx).apply {
            hint = "🔍 Cari menu, pelanggan, atau seller — ketik langsung..."
            contentDescription = "Cari menu, pelanggan, atau seller"
            setHintTextColor(Color.parseColor("#64748B"))
            setTextColor(Color.WHITE); textSize = 13.5f
            setBackgroundColor(Color.parseColor("#1E293B"))
            setPaddingDp(24, 20, 24, 20)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 20) }
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                    val q = s.toString().trim()
                    renderMenuGrid(ctx, q)
                    searchHandler.removeCallbacksAndMessages(null)
                    if (q.length >= 2) searchHandler.postDelayed({ globalSearch(ctx, q) }, 350)
                    else globalResults?.removeAllViews()
                }
                override fun afterTextChanged(s: Editable?) {}
            })
        }
        contentContainer.addView(etSearch)

        globalResults = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        contentContainer.addView(globalResults)
        gridContainer = LinearLayout(ctx).apply {
            id = View.generateViewId()
            orientation = LinearLayout.VERTICAL
        }
        contentContainer.addView(gridContainer)

        renderMenuGrid(ctx, "")
    }

    private fun renderMenuGrid(ctx: android.content.Context, q: String) {
        currentQuery = q
        gridContainer.removeAllViews()

        val roleMenus = if (CustomerApplication.sessionManager.isCashier())
            allMenus.filter { it.cashierAllowed } else allMenus
        val filtered = if (q.isEmpty()) {
            roleMenus
        } else {
            val lower = q.lowercase()
            roleMenus.filter { it.title.lowercase().contains(lower) || it.category.lowercase().contains(lower) }
        }

        // Favorit (tekan lama menu untuk sematkan) + sering dipakai di atas.
        if (q.isEmpty()) {
            val prefs = usagePrefs(ctx)
            val favTitles = (pinned(ctx).toList() + roleMenus
                .sortedByDescending { prefs.getInt("count_" + it.title, 0) }
                .filter { prefs.getInt("count_" + it.title, 0) > 0 }
                .map { it.title }).distinct().take(4)
            val favItems = favTitles.mapNotNull { t -> roleMenus.firstOrNull { it.title == t } }
            if (favItems.isNotEmpty()) {
                gridContainer.addView(TextView(ctx).apply {
                    text = "⭐ Favorit & Sering Dipakai (tekan lama menu untuk sematkan/lepas)"
                    setTextColor(Color.parseColor("#38BDF8")); textSize = 12.5f
                    typeface = Typeface.DEFAULT_BOLD
                    setBackgroundColor(Color.parseColor("#1E293B"))
                    setPaddingDp(18, 10, 18, 10)
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 12, 0, 10) }
                })
                var favRow: LinearLayout? = null
                for (i in favItems.indices) {
                    if (i % 2 == 0) {
                        favRow = LinearLayout(ctx).apply {
                            orientation = LinearLayout.HORIZONTAL
                            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 10) }
                        }
                        gridContainer.addView(favRow)
                    }
                    val item = favItems[i]
                    favRow?.addView(menuButton(ctx, item, i % 2 == 0))
                }
                if (favItems.size % 2 != 0) favRow?.addView(View(ctx).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginStart = dpPx(8) }
                })
            }
        }

        if (filtered.isEmpty()) {
            gridContainer.addView(TextView(ctx).apply {
                text = "Tidak ada menu yang cocok dengan \"$q\". " +
                    "Coba kata lain, atau kosongkan pencarian untuk melihat semua menu."
                setTextColor(Color.parseColor("#FBBF24")); textSize = 13f
                setBackgroundColor(Color.parseColor("#1E293B"))
                setPaddingDp(18, 14, 18, 14)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMarginsDp(0, 12, 0, 10) }
            })
            return
        }

        // Kategori diturunkan dari menu yang tampil, tanpa dobel:
        // dulu daftar tetap berisi ADMINISTRASI 3x sehingga seluruh
        // kategori itu tampil tiga kali berturut-turut.
        val categoryOrder = listOf("UTAMA", "PEMANTAUAN", "ADMINISTRASI")
        val categories = (categoryOrder + filtered.map { it.category }).distinct()
            .filter { cat -> filtered.any { it.category == cat } }

        for (cat in categories) {
            val itemsInCat = filtered.filter { it.category == cat }
            if (itemsInCat.isEmpty()) continue

            // Category Header
            gridContainer.addView(TextView(ctx).apply {
                text = "📌 $cat"
                setTextColor(Color.parseColor("#38BDF8"))
                textSize = 12.5f
                typeface = Typeface.DEFAULT_BOLD
                setBackgroundColor(Color.parseColor("#1E293B"))
                setPaddingDp(18, 10, 18, 10)
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 12, 0, 10) }
            })

            if (cat == "PEMANTAUAN") {
                gridContainer.addView(TextView(ctx).apply {
                    text = "Skematik: Server → OLT → ODC → ODP → Pelanggan / AP Voucher"
                    setTextColor(Color.parseColor("#94A3B8")); textSize = 11.5f
                    setPaddingDp(18, 0, 18, 10)
                })
            }
            // 2 items per row
            var row: LinearLayout? = null
            for (i in itemsInCat.indices) {
                if (i % 2 == 0) {
                    row = LinearLayout(ctx).apply {
                        orientation = LinearLayout.HORIZONTAL
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 10) }
                    }
                    gridContainer.addView(row)
                }

                val item = itemsInCat[i]
                val btn = menuButton(ctx, item, i % 2 == 0)
                row?.addView(btn)
            }

            // If odd count, add invisible dummy
            if (itemsInCat.size % 2 != 0 && row != null) {
                row.addView(View(ctx).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginStart = dpPx(8) }
                })
            }
        }
    }

    private fun menuButton(ctx: android.content.Context, item: MenuItem, left: Boolean): Button =
        Button(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                if (left) marginEnd = dpPx(8) else marginStart = dpPx(8)
            }
            minHeight = (56 * resources.displayMetrics.density).toInt()
            text = item.title
            setTextColor(Color.WHITE)
            textSize = 12.5f
            maxLines = 3
            ellipsize = android.text.TextUtils.TruncateAt.END
            gravity = android.view.Gravity.CENTER
            setPaddingDp(16, 12, 16, 12)
            if (item.iconRes != 0) {
                setCompoundDrawablesWithIntrinsicBounds(item.iconRes, 0, 0, 0)
                compoundDrawablePadding = dpPx(8)
            }
            typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor(item.colorHex))
            setOnClickListener {
                recordUse(ctx, item.title)
                openFragment(item.fragmentProvider())
            }
            setOnLongClickListener {
                val nowPinned = togglePin(ctx, item.title)
                android.widget.Toast.makeText(ctx,
                    if (nowPinned) "⭐ Disematkan ke Favorit: " + item.title
                    else "Favorit dilepas: " + item.title,
                    android.widget.Toast.LENGTH_SHORT).show()
                // Favorit berubah: pencarian yang sedang diketik
                // dipertahankan, tidak direset ke semua menu.
                renderMenuGrid(ctx, currentQuery)
                true
            }
        }

    private fun openFragment(fragment: Fragment) {
        parentFragmentManager.beginTransaction()
            .replace(R.id.fragment_container, fragment)
            .addToBackStack(null)
            .commit()
    }

    override fun onDestroyView() {
        searchSeq++
        super.onDestroyView()
    }
}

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

class AdminAllMenusFragment : Fragment() {

    data class MenuItem(val title: String, val category: String, val colorHex: String, val cashierAllowed: Boolean = false, val iconRes: Int = 0, val fragmentProvider: () -> Fragment)

    private val allMenus = listOf(
        // Operasional
        MenuItem("👥 Pelanggan", "OPERASIONAL", "#2563EB", cashierAllowed = true) { AdminCustomersFragment() },
        MenuItem("🧾 Billing & Kasir", "OPERASIONAL", "#3B82F6", cashierAllowed = true) { AdminBillingFragment() },
        MenuItem("📊 Riwayat Bayar", "OPERASIONAL", "#1D4ED8", cashierAllowed = true) { AdminPaidHistoryFragment() },
        MenuItem("📦 Paket Layanan", "OPERASIONAL", "#0284C7") { AdminPackagesFragment() },
        MenuItem("🎫 Tiket Gangguan", "OPERASIONAL", "#0369A1") { AdminTicketsFragment() },
        MenuItem("📍 Area Wilayah", "OPERASIONAL", "#1E40AF") { AdminAreasFragment() },

        // Jaringan — dua peta selalu satu baris berdampingan
        MenuItem("Peta PPPoE", "JARINGAN", "#2563EB", iconRes = R.drawable.ic_menu_map_pppoe) { net.gobes.billing.ui.map.NetworkMapFragment.newInstance("pppoe") },
        MenuItem("Peta Voucher", "JARINGAN", "#059669", iconRes = R.drawable.ic_menu_map_voucher) { net.gobes.billing.ui.map.NetworkMapFragment.newInstance("voucher") },
        MenuItem("⚡ MikroTik Live", "JARINGAN", "#0D9488") { TechMikrotikFragment() },
        MenuItem("Daftar Router", "JARINGAN", "#0891B2", iconRes = R.drawable.ic_menu_router) { AdminRoutersFragment() },
        MenuItem("📡 OLT PON", "JARINGAN", "#0F766E") { TechOltFragment() },
        MenuItem("🗃️ ODP Lapangan", "JARINGAN", "#155E75") { TechOdpFragment() },
        MenuItem("📡 Remote TR-069", "JARINGAN", "#0284C7") { TechTr069Fragment() },
        MenuItem("🎟️ Voucher Hotspot", "JARINGAN", "#059669", cashierAllowed = true) { AdminVouchersFragment() },

        // Keuangan
        MenuItem("📈 Laporan Keuangan", "KEUANGAN", "#16A34A") { AdminReportsFragment() },
        MenuItem("🎟️ Laporan Omzet Voucher", "KEUANGAN", "#059669") { AdminVoucherOmzetFragment() },
        MenuItem("💸 Pengeluaran Kas", "KEUANGAN", "#DC2626") { AdminExpensesFragment() },
        MenuItem("💵 Pemasukan Kas", "KEUANGAN", "#15803D") { AdminCashInFragment() },
        MenuItem("✅ Approval Kolektor", "KEUANGAN", "#D97706") { AdminCollectorPaymentsFragment() },

        // Tim & Mitra
        MenuItem("🛠️ Daftar Teknisi", "TIM & SELLER", "#7C3AED") { AdminTechniciansFragment() },
        MenuItem("Seller Voucher", "TIM & SELLER", "#9333EA", iconRes = R.drawable.ic_menu_seller) { AdminAgentsFragment() },
        MenuItem("💰 Daftar Kasir", "TIM & SELLER", "#6366F1") { AdminCashiersFragment() },
        MenuItem("📍 Absensi Kasir", "TIM & SELLER", "#0EA5E9", cashierAllowed = true) { CashierAttendanceFragment() },
        MenuItem("🛵 Kolektor Lapangan", "TIM & SELLER", "#6D28D9") { AdminCollectorsFragment() },
        MenuItem("📦 Gudang & Stok", "TIM & SELLER", "#475569") { AdminInventoryFragment() },

        // Server
        MenuItem("🖥️ Server Health", "SERVER & SISTEM", "#334155") { AdminMonitoringFragment() },
        MenuItem("⚡ Auto-Payment Gateway", "SERVER & SISTEM", "#F59E0B") { AdminWebhookGatewayFragment() },
        MenuItem("🎙️ Voice AI & Soundbox", "SERVER & SISTEM", "#8B5CF6") { AdminVoiceAssistantFragment() },
        MenuItem("💬 WhatsApp Bot", "SERVER & SISTEM", "#15803D") { AdminWhatsAppFragment() },
        MenuItem("⚙️ Pengaturan Aplikasi", "SERVER & SISTEM", "#0F766E", cashierAllowed = true) { net.gobes.billing.ui.profile.ProfileFragment() },
        MenuItem("⚙️ Pengaturan ISP", "SERVER & SISTEM", "#475569") { AdminSettingsFragment() },
        MenuItem("💾 Backup DB", "SERVER & SISTEM", "#2563EB") { AdminBackupFragment() },
        MenuItem("⬆️ Cek Update Aplikasi", "SERVER & SISTEM", "#0EA5E9", cashierAllowed = true) { net.gobes.billing.ui.profile.ProfileFragment() },
        MenuItem("📋 Audit Log", "SERVER & SISTEM", "#374151") { AdminAuditLogFragment() }
    )

    private lateinit var contentContainer: LinearLayout
    private lateinit var gridContainer: LinearLayout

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
        val ctx = requireContext()

        contentContainer.addView(TextView(ctx).apply {
            text = if (CustomerApplication.sessionManager.isCashier()) "🧾 Menu Kasir" else "🗂️ Direktori Lengkap Modul"
            setTextColor(Color.WHITE); textSize = 20f; typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 4)
        })
        contentContainer.addView(TextView(ctx).apply {
            text = if (CustomerApplication.sessionManager.isCashier())
                "Menu kasir hanya pembayaran dan menu aman: billing, riwayat bayar, pelanggan (lihat saja), voucher, absensi, pengaturan aplikasi dan update. Laporan omzet/laba, pengeluaran, dan approval khusus Admin."
            else "Akses langsung ke seluruh modul administrator tanpa harus kembali ke beranda."
            setTextColor(Color.parseColor("#94A3B8")); textSize = 12f; setPadding(0, 0, 0, 16)
        })

        val etSearch = EditText(ctx).apply {
            hint = "🔍 Cari modul (cth: mikrotik, kas, wa, odp)..."
            setHintTextColor(Color.parseColor("#64748B"))
            setTextColor(Color.WHITE); textSize = 13.5f
            setBackgroundColor(Color.parseColor("#1E293B"))
            setPadding(24, 20, 24, 20)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 0, 0, 20) }
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                    renderMenuGrid(ctx, s.toString().trim())
                }
                override fun afterTextChanged(s: Editable?) {}
            })
        }
        contentContainer.addView(etSearch)

        gridContainer = LinearLayout(ctx).apply {
            id = View.generateViewId()
            orientation = LinearLayout.VERTICAL
        }
        contentContainer.addView(gridContainer)

        renderMenuGrid(ctx, "")
    }

    private fun renderMenuGrid(ctx: android.content.Context, q: String) {
        gridContainer.removeAllViews()

        val roleMenus = if (CustomerApplication.sessionManager.isCashier())
            allMenus.filter { it.cashierAllowed } else allMenus
        val filtered = if (q.isEmpty()) {
            roleMenus
        } else {
            val lower = q.lowercase()
            roleMenus.filter { it.title.lowercase().contains(lower) || it.category.lowercase().contains(lower) }
        }

        val categories = listOf("OPERASIONAL", "JARINGAN", "KEUANGAN", "TIM & SELLER", "SERVER & SISTEM")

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
                setPadding(18, 10, 18, 10)
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 12, 0, 10) }
            })

            // 2 items per row
            var row: LinearLayout? = null
            for (i in itemsInCat.indices) {
                if (i % 2 == 0) {
                    row = LinearLayout(ctx).apply {
                        orientation = LinearLayout.HORIZONTAL
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 0, 0, 10) }
                    }
                    gridContainer.addView(row)
                }

                val item = itemsInCat[i]
                val btn = Button(ctx).apply {
                    val h = (64 * resources.displayMetrics.density).toInt()
                    layoutParams = LinearLayout.LayoutParams(0, h, 1f).apply {
                        if (i % 2 == 0) marginEnd = 8 else marginStart = 8
                    }
                    text = item.title
                    setTextColor(Color.WHITE)
                    textSize = 12.5f
                    maxLines = 2
                    ellipsize = android.text.TextUtils.TruncateAt.END
                    includeFontPadding = false
                    gravity = android.view.Gravity.CENTER
                    setPadding(24, 12, 24, 12)
                    if (item.iconRes != 0) {
                        setCompoundDrawablesWithIntrinsicBounds(item.iconRes, 0, 0, 0)
                        compoundDrawablePadding = 18
                    }
                    typeface = Typeface.DEFAULT_BOLD
                    backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor(item.colorHex))
                    setOnClickListener {
                        openFragment(item.fragmentProvider())
                    }
                }
                row?.addView(btn)
            }

            // If odd count, add invisible dummy
            if (itemsInCat.size % 2 != 0 && row != null) {
                row.addView(View(ctx).apply {
                    layoutParams = LinearLayout.LayoutParams(0, (64 * resources.displayMetrics.density).toInt(), 1f).apply { marginStart = 8 }
                })
            }
        }
    }

    private fun openFragment(fragment: Fragment) {
        parentFragmentManager.beginTransaction()
            .replace(R.id.fragment_container, fragment)
            .addToBackStack(null)
            .commit()
    }
}

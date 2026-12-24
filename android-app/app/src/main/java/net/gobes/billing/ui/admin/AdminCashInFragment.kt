package net.gobes.billing.ui.admin

import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import net.gobes.billing.CustomerApplication
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.text.NumberFormat
import java.util.Locale
import java.util.concurrent.TimeUnit

class AdminCashInFragment : Fragment() {
    private fun httpClient() = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).build()
    private fun getBaseUrl(): String { val b = CustomerApplication.sessionManager.getServerBaseUrl(); return if (b.endsWith("/")) b.dropLast(1) else b }
    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()
    private val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID"))

    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var contentContainer: LinearLayout

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        swipeRefresh = SwipeRefreshLayout(requireContext()).apply { setBackgroundColor(Color.parseColor("#0F172A")) }
        val scroll = android.widget.ScrollView(requireContext()).apply { isFillViewport = true }
        contentContainer = LinearLayout(requireContext()).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 32, 32, 32) }
        scroll.addView(contentContainer)
        swipeRefresh.addView(scroll)
        swipeRefresh.setOnRefreshListener { fetchData() }
        return swipeRefresh
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        fetchData()
    }

    private fun fetchData() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        if (net.gobes.billing.util.RoleGuard.isCashier()) {
            contentContainer.removeAllViews()
            contentContainer.addView(net.gobes.billing.util.RoleGuard.cashierLockedView(requireContext(), "Pemasukan Kas"))
            return
        }
        val container = contentContainer
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val json = withContext(Dispatchers.IO) { try { val req = Request.Builder().url("${getBaseUrl()}/api/customer/app/admin/cash-in").addHeader("Authorization", "Bearer ${getToken()}").build(); val resp = httpClient().newCall(req).execute(); if (resp.isSuccessful) resp.body?.string()?.let { JSONObject(it) } else null } catch (_: Exception) { null } }
            swipeRefresh.isRefreshing = false; container.removeAllViews(); val ctx = context ?: return@launch
            container.addView(TextView(ctx).apply { text = "💵 Pemasukan Kas Non-Billing"; setTextColor(Color.WHITE); textSize = 18f; typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 8) })
            // Gagal muat TIDAK ditampilkan sebagai Rp0 / belum ada transaksi.
            val data = json?.optJSONObject("data")
            if (json == null || json.optBoolean("success", true) == false || data == null) {
                container.addView(AdminCrud.errorView(ctx,
                    "Pemasukan kas gagal dimuat dari server. Angka bulan ini belum diketahui, bukan Rp0.") { fetchData() })
                return@launch
            }
            val totalMonth = data.optDouble("totalMonth", 0.0)

            // Total Card
            val totCard = CardView(ctx).apply { radius = 24f; setCardBackgroundColor(Color.parseColor("#132742")); cardElevation = 4f; layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 0, 0, 16) } }
            val totInner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(24, 20, 24, 20) }
            totInner.addView(TextView(ctx).apply { text = "Total Pemasukan Kas Bulan Ini"; setTextColor(Color.parseColor("#38BDF8")); textSize = 12f; typeface = Typeface.DEFAULT_BOLD })
            totInner.addView(TextView(ctx).apply { text = fmt.format(totalMonth); setTextColor(Color.WHITE); textSize = 20f; typeface = Typeface.DEFAULT_BOLD; setPadding(0, 4, 0, 0) })
            totCard.addView(totInner); container.addView(totCard)

            container.addView(android.widget.Button(ctx).apply {
                text = "+ Catat Pemasukan Baru"; setTextColor(Color.WHITE); textSize = 13f; typeface = Typeface.DEFAULT_BOLD
                backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#16A34A"))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (48 * ctx.resources.displayMetrics.density).toInt()).apply { setMargins(0, 0, 0, 16) }
                setOnClickListener { AdminCrud.editDialog(this@AdminCashInFragment, "Catat Pemasukan Baru", "/api/customer/app/admin/cash-in/create", null,
                    listOf(AdminCrud.Field("date", "Tanggal", kind = AdminCrud.Kind.DATE, required = true),
                        AdminCrud.Field("category", "Kategori", kind = AdminCrud.Kind.CHOICE,
                            required = true, options = AdminCrud.cashInCategoryOptions),
                        AdminCrud.Field("amount", "Nominal (Rp)", numeric = true, required = true, minValue = 1.0),
                        AdminCrud.Field("description", "Keterangan (minimal 3 huruf)", required = true),
                        AdminCrud.Field("payment_method", "Metode", kind = AdminCrud.Kind.CHOICE,
                            required = true, options = AdminCrud.methodOptions),
                        AdminCrud.Field("confirm_small", "Nominal kecil di bawah Rp1.000 memang benar",
                            kind = AdminCrud.Kind.SWITCH))) { fetchData() } }
            })
            val arr = data.optJSONArray("cashIn") ?: JSONArray()
            if (arr.length() == 0) { container.addView(TextView(ctx).apply { text = "Belum ada transaksi pemasukan kas"; setTextColor(Color.parseColor("#94A3B8")); textSize = 14f; gravity = Gravity.CENTER; setPadding(0, 40, 0, 40) }); return@launch }

            for (i in 0 until arr.length()) {
                val item = arr.getJSONObject(i)
                val card = CardView(ctx).apply { radius = 24f; setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = 4f; layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 0, 0, 12) } }
                val inner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(24, 16, 24, 16) }
                val row1 = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
                row1.addView(TextView(ctx).apply { text = AdminCrud.clean(item, "category", AdminCrud.clean(item, "source", "Pemasukan")); setTextColor(Color.WHITE); textSize = 14f; typeface = Typeface.DEFAULT_BOLD; layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f) })
                row1.addView(TextView(ctx).apply { text = "+${fmt.format(item.optDouble("amount", 0.0))}"; setTextColor(Color.parseColor("#4ADE80")); textSize = 14f; typeface = Typeface.DEFAULT_BOLD })
                inner.addView(row1)
                inner.addView(TextView(ctx).apply { text = AdminCrud.clean(item, "date", "tanggal belum terbaca") + " • " + AdminCrud.methodLabel(AdminCrud.clean(item, "payment_method")) + " • " + AdminCrud.clean(item, "description", "-"); setTextColor(Color.parseColor("#94A3B8")); textSize = 11.5f; setPadding(0, 4, 0, 0) })
                inner.addView(AdminCrud.buttons(ctx,
                    { AdminCrud.editDialog(this@AdminCashInFragment, "Edit Pemasukan", "/api/customer/app/admin/cash-in/${item.optInt("id")}/update", item,
                        listOf(AdminCrud.Field("date", "Tanggal", kind = AdminCrud.Kind.DATE, required = true),
                        AdminCrud.Field("category", "Kategori", kind = AdminCrud.Kind.CHOICE,
                            required = true, options = AdminCrud.cashInCategoryOptions),
                        AdminCrud.Field("amount", "Nominal (Rp)", numeric = true, required = true, minValue = 1.0),
                        AdminCrud.Field("description", "Keterangan (minimal 3 huruf)", required = true),
                        AdminCrud.Field("payment_method", "Metode", kind = AdminCrud.Kind.CHOICE,
                            required = true, options = AdminCrud.methodOptions),
                        AdminCrud.Field("confirm_small", "Nominal kecil di bawah Rp1.000 memang benar",
                            kind = AdminCrud.Kind.SWITCH))) { fetchData() } },
                    { AdminCrud.deleteConfirm(this@AdminCashInFragment, "pemasukan ini", "/api/customer/app/admin/cash-in/${item.optInt("id")}/delete") { fetchData() } }))
                card.addView(inner); container.addView(card)
            }
        }
    }
}

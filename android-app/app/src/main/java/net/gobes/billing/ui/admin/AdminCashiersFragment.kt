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
import java.util.concurrent.TimeUnit

class AdminCashiersFragment : Fragment() {
    private fun httpClient() = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).build()
    private fun getBaseUrl(): String { val b = CustomerApplication.sessionManager.getServerBaseUrl(); return if (b.endsWith("/")) b.dropLast(1) else b }
    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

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
        val container = contentContainer
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val json = withContext(Dispatchers.IO) { try { val req = Request.Builder().url("${getBaseUrl()}/api/customer/app/admin/cashiers").addHeader("Authorization", "Bearer ${getToken()}").build(); val resp = httpClient().newCall(req).execute(); if (resp.isSuccessful) resp.body?.string()?.let { JSONObject(it) } else null } catch (_: Exception) { null } }
            swipeRefresh.isRefreshing = false; container.removeAllViews(); val ctx = context ?: return@launch
            container.addView(TextView(ctx).apply { text = "💰 Daftar Kasir"; setTextColor(Color.WHITE); textSize = 18f; typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 8) })

            val btnAttendance = android.widget.Button(ctx).apply {
                text = "📍 Buka Form Absensi Kasir (Selfie + GPS)"
                setTextColor(Color.WHITE); textSize = 12.5f; typeface = Typeface.DEFAULT_BOLD
                backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#0284C7"))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (48 * ctx.resources.displayMetrics.density).toInt()).apply { setMargins(0, 0, 0, 16) }
                setOnClickListener {
                    parentFragmentManager.beginTransaction()
                        .replace(net.gobes.billing.R.id.fragment_container, CashierAttendanceFragment())
                        .addToBackStack(null)
                        .commit()
                }
            }
            container.addView(btnAttendance)

            container.addView(AdminCrud.addButton(ctx, "➕ Tambah Kasir") {
                AdminCrud.editDialog(this@AdminCashiersFragment, "Tambah Kasir",
                    "/api/customer/app/admin/entity/cashiers/create", null,
                    listOf(AdminCrud.Field("name", "Nama Kasir", required = true),
                        AdminCrud.Field("username", "Username (untuk login)", required = true),
                        AdminCrud.Field("password", "Password", kind = AdminCrud.Kind.PASSWORD, required = true),
                        AdminCrud.Field("phone", "No HP / WhatsApp"),
                        AdminCrud.Field("is_active", "Kasir Aktif", kind = AdminCrud.Kind.SWITCH))) { fetchData() }
            })
            if (json == null || json.optBoolean("success", true) == false) {
                container.addView(AdminCrud.errorView(ctx,
                    "Daftar kasir gagal dimuat dari server. Ini bukan berarti kasir kosong.") { fetchData() })
                return@launch
            }
            val arr = json.optJSONArray("data") ?: JSONArray()
            if (arr.length() == 0) { container.addView(TextView(ctx).apply { text = "Belum ada kasir terdaftar. Tekan Tambah Kasir di atas."; setTextColor(Color.parseColor("#94A3B8")); textSize = 14f; gravity = Gravity.CENTER; setPadding(0, 40, 0, 40) }); return@launch }
            for (i in 0 until arr.length()) {
                val item = arr.getJSONObject(i)
                val card = CardView(ctx).apply { radius = 24f; setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = 4f; layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 0, 0, 12) } }
                val inner = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; setPadding(24, 16, 24, 16); gravity = Gravity.CENTER_VERTICAL }
                inner.addView(LinearLayout(ctx).apply {
                    orientation = LinearLayout.VERTICAL; layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    fun clean(k: String) = item.optString(k, "").trim()
                        .takeUnless { it.equals("null", true) || it == "-" } ?: ""
                    addView(TextView(ctx).apply { text = clean("name").ifBlank { "Nama belum terbaca" }; setTextColor(Color.WHITE); textSize = 14f; typeface = Typeface.DEFAULT_BOLD })
                    addView(TextView(ctx).apply { text = "@${clean("username").ifBlank { "-" }} • ${clean("phone").ifBlank { "HP belum diisi" }}"; setTextColor(Color.parseColor("#94A3B8")); textSize = 11f })
                })
                val active = if (item.has("is_active") && !item.isNull("is_active")) item.optInt("is_active") == 1 else null
                inner.addView(TextView(ctx).apply { text = when (active) { true -> "✅ Aktif"; false -> "❌ Nonaktif"; null -> "Status belum terbaca" }; setTextColor(Color.parseColor(when (active) { true -> "#4ADE80"; false -> "#EF4444"; null -> "#94A3B8" })); textSize = 11f; typeface = Typeface.DEFAULT_BOLD })
                card.addView(inner); container.addView(card)
                container.addView(AdminCrud.buttons(ctx,
                    { AdminCrud.editDialog(this@AdminCashiersFragment, "Edit Kasir", "/api/customer/app/admin/entity/cashiers/${item.optInt("id")}/update", item,
                        listOf(AdminCrud.Field("name", "Nama Kasir", required = true),
                            AdminCrud.Field("username", "Username (untuk login)", required = true),
                            AdminCrud.Field("password", "Password Baru (kosongkan bila tidak diganti)", kind = AdminCrud.Kind.PASSWORD),
                            AdminCrud.Field("phone", "No HP / WhatsApp"),
                            AdminCrud.Field("is_active", "Kasir Aktif", kind = AdminCrud.Kind.SWITCH))) { fetchData() } },
                    { AdminCrud.deleteConfirm(this@AdminCashiersFragment, "kasir ini", "/api/customer/app/admin/entity/cashiers/${item.optInt("id")}/delete") { fetchData() } }))
            }
        }
    }
}

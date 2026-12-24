package net.gobes.billing.ui.admin

import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Spinner
import android.widget.ArrayAdapter
import android.widget.TextView
import android.widget.Toast
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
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

class AdminAuditLogFragment : Fragment() {
    private fun httpClient() = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).build()
    private fun getBaseUrl(): String { val b = CustomerApplication.sessionManager.getServerBaseUrl(); return if (b.endsWith("/")) b.dropLast(1) else b }
    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var contentContainer: LinearLayout
    private var allLogs = JSONArray()
    private var auditQuery = ""
    private var auditCategory = "Semua"
    private var auditLoaded = false

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        swipeRefresh = SwipeRefreshLayout(requireContext()).apply { id = R.id.swipe_refresh; setBackgroundColor(Color.parseColor("#0F172A")) }
        val scroll = android.widget.ScrollView(requireContext()).apply { isFillViewport = true }
        contentContainer = LinearLayout(requireContext()).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 32, 32, 32); id = View.generateViewId() }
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
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val json = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url("${getBaseUrl()}/api/customer/app/admin/audit-logs")
                        .addHeader("Authorization", "Bearer ${getToken()}").build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string()?.let { JSONObject(it) } else null
                } catch (_: Exception) { null }
            }
            swipeRefresh.isRefreshing = false
            auditLoaded = json != null
            allLogs = json?.optJSONArray("data") ?: JSONArray()
            renderLogs()
        }
    }

    private fun parseTime(raw: String): Long {
        val patterns = listOf(
            "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", "yyyy-MM-dd'T'HH:mm:ss'Z'",
            "yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd"
        )
        for (pat in patterns) {
            try {
                val parser = java.text.SimpleDateFormat(pat, Locale.US)
                parser.timeZone = java.util.TimeZone.getTimeZone(
                    if (pat.endsWith("'Z'")) "UTC" else "Asia/Jakarta")
                return parser.parse(raw)?.time ?: continue
            } catch (_: Exception) {}
        }
        return 0L
    }

    private fun categoryOf(action: String): String {
        val a = action.lowercase()
        return when {
            listOf("login", "auth", "password", "brute", "security").any { a.contains(it) } -> "Keamanan"
            listOf("pay", "bayar", "invoice", "tagihan", "topup", "saldo").any { a.contains(it) } -> "Pembayaran"
            listOf("voucher", "seller", "agent").any { a.contains(it) } -> "Voucher/Seller"
            listOf("customer", "pelanggan", "isolir", "suspend").any { a.contains(it) } -> "Pelanggan"
            listOf("backup", "setting", "config", "update", "router", "mikrotik").any { a.contains(it) } -> "Sistem"
            else -> "Lainnya"
        }
    }

    private fun renderLogs() {
        val container = contentContainer
        container.removeAllViews()
        val ctx = context ?: return
        container.addView(TextView(ctx).apply {
            text = "📋 Audit Log"; setTextColor(Color.WHITE); textSize = 18f
            typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 4)
        })
        container.addView(TextView(ctx).apply {
            text = "Menampilkan audit 90 hari terakhir (WIB). Log lebih lama dari 90 hari " +
                "tidak ditampilkan di aplikasi."
            setTextColor(Color.parseColor("#94A3B8")); textSize = 12f; setPadding(0, 0, 0, 12)
        })
        if (!auditLoaded) {
            container.addView(TextView(ctx).apply {
                text = "Audit log belum bisa dimuat dari server. Tarik untuk muat ulang."
                setTextColor(Color.parseColor("#FCA5A5")); textSize = 13f
            })
            return
        }
        // Filter kategori + pencarian
        val categories = listOf("Semua", "Keamanan", "Pembayaran", "Voucher/Seller",
            "Pelanggan", "Sistem", "Lainnya")
        val sp = Spinner(ctx).apply {
            adapter = ArrayAdapter(ctx, android.R.layout.simple_spinner_dropdown_item, categories)
            setSelection(categories.indexOf(auditCategory).coerceAtLeast(0))
            onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
                override fun onItemSelected(p: android.widget.AdapterView<*>?, v: View?, pos: Int, id: Long) {
                    val picked = categories[pos]
                    if (picked != auditCategory) { auditCategory = picked; renderLogs() }
                }
                override fun onNothingSelected(p: android.widget.AdapterView<*>?) {}
            }
        }
        container.addView(sp)
        val etSearch = EditText(ctx).apply {
            hint = "🔎 Cari aksi / pelaku / rincian…"
            setText(auditQuery); setSelection(auditQuery.length)
            setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#64748B"))
            setBackgroundColor(Color.parseColor("#1E293B")); setPadding(24, 20, 24, 20)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 10, 0, 14) }
            addTextChangedListener(object : android.text.TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                    val q = s?.toString().orEmpty()
                    if (q != auditQuery) {
                        auditQuery = q
                        // Render ulang daftar saja lewat renderLogs penuh;
                        // fokus dipertahankan di bawah.
                        post { renderLogs() }
                    }
                }
                override fun afterTextChanged(s: android.text.Editable?) {}
            })
        }
        container.addView(etSearch)
        if (auditQuery.isNotEmpty()) etSearch.post {
            etSearch.requestFocus(); etSearch.setSelection(etSearch.text.length)
        }

        val cutoff = System.currentTimeMillis() - 90L * 24 * 3600 * 1000
        val q = auditQuery.trim().lowercase()
        val items = (0 until allLogs.length()).mapNotNull { allLogs.optJSONObject(it) }
            .filter { item ->
                val ts = parseTime(item.optString("created_at",
                    item.optString("createdAt", item.optString("date", ""))))
                // Tanggal tidak terbaca tetap tampil (tidak dibuang diam-diam).
                ts == 0L || ts >= cutoff
            }
            .filter { item ->
                auditCategory == "Semua" ||
                    categoryOf(item.optString("action")) == auditCategory
            }
            .filter { item ->
                q.isEmpty() || (item.optString("action") + " " +
                    item.optString("performed_by", item.optString("user")) + " " +
                    item.optString("details", item.optString("description")))
                    .lowercase().contains(q)
            }
        container.addView(TextView(ctx).apply {
            text = "${items.size} log pada filter ini (90 hari terakhir)"
            setTextColor(Color.parseColor("#38BDF8")); textSize = 12.5f
            typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 10)
        })
        if (items.isEmpty()) {
            container.addView(TextView(ctx).apply {
                text = "Tidak ada log audit pada filter ini."
                setTextColor(Color.parseColor("#94A3B8")); textSize = 14f
                gravity = Gravity.CENTER; setPadding(0, 40, 0, 40)
            })
            return
        }
        for (item in items.take(200)) {
            val card = CardView(ctx).apply {
                radius = 24f; setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = 4f
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 0, 0, 16) }
            }
            val inner = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL; setPadding(24, 16, 24, 16)
            }
            val action = AdminCrud.clean(item, "action", "-")
            inner.addView(TextView(ctx).apply {
                text = action; setTextColor(Color.WHITE); textSize = 13.5f
                typeface = Typeface.DEFAULT_BOLD
            })
            val rawTime = item.optString("created_at",
                item.optString("createdAt", item.optString("date", "")))
            val ts = parseTime(rawTime)
            val timeText = if (ts > 0)
                java.text.SimpleDateFormat("d MMM yyyy HH:mm", Locale("id", "ID"))
                    .apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
                    .format(java.util.Date(ts)) + " WIB"
            else rawTime.ifBlank { "waktu belum terbaca" }
            val actor = net.gobes.billing.data.pref.SessionManager.cleanDisplayName(
                item.optString("performed_by", item.optString("user")))
                .ifBlank { "belum terbaca" }
            inner.addView(TextView(ctx).apply {
                text = "Oleh: $actor • $timeText • ${categoryOf(action)}"
                setTextColor(Color.parseColor("#94A3B8")); textSize = 11f
            })
            val details = AdminCrud.clean(item, "details", AdminCrud.clean(item, "description"))
            if (details.isNotEmpty() && details != "null") inner.addView(TextView(ctx).apply {
                text = details; setTextColor(Color.parseColor("#CBD5E1"))
                textSize = 11.5f; setPadding(0, 4, 0, 0)
            })
            card.addView(inner)
            container.addView(card)
        }
        if (items.size > 200) container.addView(TextView(ctx).apply {
            text = "Menampilkan 200 dari ${items.size} log (sebagian) — persempit filter."
            setTextColor(Color.parseColor("#FBBF24")); textSize = 12f
            typeface = Typeface.DEFAULT_BOLD
        })
    }
}

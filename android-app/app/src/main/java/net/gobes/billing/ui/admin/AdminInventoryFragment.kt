package net.gobes.billing.ui.admin

import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import net.gobes.billing.CustomerApplication
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Gudang & Inventaris admin: stok gudang, stok per teknisi (barang
 * dibawa siapa), dan serah terima gudang <-> teknisi.
 * Laporan pemakaian teknisi memotong bawaannya dulu di server.
 */
class AdminInventoryFragment : Fragment() {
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

    private fun title(text: String, size: Float = 15f): TextView =
        TextView(requireContext()).apply {
            this.text = text; setTextColor(Color.WHITE); textSize = size
            typeface = Typeface.DEFAULT_BOLD; setPadding(0, 18, 0, 8)
        }

    private fun note(text: String, color: String = "#94A3B8"): TextView =
        TextView(requireContext()).apply {
            this.text = text; setTextColor(Color.parseColor(color)); textSize = 12.5f
            setPadding(0, 0, 0, 10)
        }

    private fun cardBox(bg: String = "#1E293B"): LinearLayout {
        val card = CardView(requireContext()).apply {
            radius = 24f; setCardBackgroundColor(Color.parseColor(bg)); cardElevation = 4f
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMargins(0, 0, 0, 12) }
        }
        val inner = LinearLayout(requireContext()).apply {
            orientation = LinearLayout.VERTICAL; setPadding(24, 16, 24, 16)
        }
        card.addView(inner)
        contentContainer.addView(card)
        return inner
    }

    private fun spinner(labels: List<String>): Spinner {
        val sp = Spinner(requireContext())
        sp.adapter = ArrayAdapter(
            requireContext(), android.R.layout.simple_spinner_dropdown_item, labels
        )
        sp.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { setMargins(0, 4, 0, 8) }
        return sp
    }

    private fun fetchData() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val container = contentContainer
        swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            val json = withContext(Dispatchers.IO) { try { val req = Request.Builder().url("${getBaseUrl()}/api/customer/app/admin/inventory?ts=${System.currentTimeMillis()}").addHeader("Authorization", "Bearer ${getToken()}").addHeader("Cache-Control", "no-cache").build(); val resp = httpClient().newCall(req).execute(); if (resp.isSuccessful) resp.body?.string()?.let { JSONObject(it) } else null } catch (_: Exception) { null } }
            if (!isAdded) return@launch
            swipeRefresh.isRefreshing = false; container.removeAllViews()
            val data = json?.optJSONObject("data")
            val lowStock = data?.optInt("lowStockCount", 0) ?: 0
            val items = data?.optJSONArray("items") ?: JSONArray()
            val technicians = data?.optJSONArray("technicians") ?: JSONArray()
            val holdings = data?.optJSONArray("holdingsByTechnician") ?: JSONArray()

            container.addView(TextView(requireContext()).apply { text = "📦 Gudang & Inventaris"; setTextColor(Color.WHITE); textSize = 18f; typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 4) })
            if (json == null || json.optBoolean("success", true) == false || data == null) {
                container.addView(AdminCrud.errorView(requireContext(),
                    "Data stok gagal dimuat dari server. Keadaan stok belum diketahui, bukan berarti semua aman.") { fetchData() })
                return@launch
            }
            if (lowStock > 0) {
                container.addView(TextView(requireContext()).apply { text = "⚠️ $lowStock barang stok gudang menipis!"; setTextColor(Color.parseColor("#FACC15")); textSize = 12f; typeface = Typeface.DEFAULT_BOLD; setPadding(0, 0, 0, 8) })
            } else {
                container.addView(TextView(requireContext()).apply { text = "Semua stok gudang dalam batas aman"; setTextColor(Color.parseColor("#4ADE80")); textSize = 12f; setPadding(0, 0, 0, 8) })
            }

            container.addView(note("Data sama dengan web: ${items.length()} barang, ${(data?.optJSONArray("categories")?.length() ?: 0)} kategori. Tarik layar untuk refresh."))
            // ── Tambah barang + stok gudang ──
            container.addView(title("➕ Tambah Barang / Stok Gudang"))
            run {
                val box = cardBox()
                box.addView(note("Isi nama barang dan stok awal, lalu simpan. Kategori boleh nama baru. Serial number isi bila barang berserial (stok awal jadi 1)."))
                val etName = input("Nama barang / alat (wajib)")
                val etCat = input("Kategori (mis. Alat, Kabel, Modem)")
                val etUnit = input("Satuan (pcs, meter, roll)").apply { setText("pcs") }
                val etMin = input("Stok minimum", number = true).apply { setText("5") }
                val etQty = input("Stok awal gudang", number = true)
                val etSerial = input("Serial number (bila berserial)")
                listOf(etName, etCat, etUnit, etMin, etQty, etSerial).forEach { box.addView(it) }
                val btnSaveItem = actionButton("💾 Simpan Barang + Stok", "#166534") {}
                btnSaveItem.setOnClickListener {
                    val name = etName.text.toString().trim()
                    val minStock = AdminCrud.parseRupiah(etMin.text.toString())
                    val qty = if (etQty.text.toString().isBlank()) 0L
                        else AdminCrud.parseRupiah(etQty.text.toString())
                    when {
                        name.isEmpty() ->
                            Toast.makeText(requireContext(), "Isi nama barang dulu", Toast.LENGTH_LONG).show()
                        minStock == null ->
                            Toast.makeText(requireContext(), "Stok minimum tidak terbaca. Tulis angka penuh, belum disimpan.", Toast.LENGTH_LONG).show()
                        qty == null ->
                            Toast.makeText(requireContext(), "Stok awal tidak terbaca. Tulis angka penuh, belum disimpan.", Toast.LENGTH_LONG).show()
                        else -> postJson("/api/customer/app/admin/inventory/item", JSONObject()
                            .put("name", name)
                            .put("category_name", etCat.text.toString().trim())
                            .put("unit", etUnit.text.toString().trim().ifEmpty { "pcs" })
                            .put("min_stock", minStock)
                            .put("initial_stock", qty)
                            .put("serial_number", etSerial.text.toString().trim()),
                            listOf(btnSaveItem))
                    }
                }
                box.addView(btnSaveItem)
            }

            // ── Stok per teknisi ──
            container.addView(title("🎒 Stok per Teknisi (dibawa siapa)"))
            if (holdings.length() == 0) {
                container.addView(note("Belum ada barang yang dibawa teknisi. Serahkan lewat form di bawah, atau teknisi mengambil sendiri dari APK-nya."))
            } else {
                for (i in 0 until holdings.length()) {
                    val entry = holdings.optJSONObject(i) ?: continue
                    val box = cardBox("#292018")
                    box.addView(TextView(requireContext()).apply {
                        text = "🎒 ${AdminCrud.clean(entry, "technician_name", "Teknisi")} • ${entry.optInt("item_kinds")} macam • total ${entry.optInt("total_quantity")}"
                        setTextColor(Color.parseColor("#FDE68A")); textSize = 14f; typeface = Typeface.DEFAULT_BOLD
                    })
                    val held = entry.optJSONArray("items") ?: JSONArray()
                    for (j in 0 until held.length()) {
                        val h = held.optJSONObject(j) ?: continue
                        val serials = h.optJSONArray("serial_numbers")?.let { arr ->
                            (0 until arr.length()).map { arr.optString(it) }.filter { it.isNotEmpty() }
                        } ?: emptyList()
                        box.addView(TextView(requireContext()).apply {
                            text = "• ${AdminCrud.clean(h, "item_name", "Barang")}: ${h.optInt("quantity")} ${AdminCrud.clean(h, "unit", "pcs")}" +
                                if (serials.isNotEmpty()) " • SN ${serials.joinToString(", ")}" else ""
                            setTextColor(Color.parseColor("#E2E8F0")); textSize = 12.5f
                        })
                    }
                }
            }

            // ── Serah terima ──
            if (technicians.length() > 0 && items.length() > 0) {
                container.addView(title("🔁 Serah Terima Bawaan Teknisi"))
                val box = cardBox()
                box.addView(note("Pilih teknisi, barang, dan jumlah. Serahkan = gudang berkurang, bawaan teknisi bertambah. Kembalikan = sebaliknya. Laporan pemakaian teknisi memotong bawaannya dulu."))
                val techLabels = (0 until technicians.length()).map {
                    AdminCrud.clean(technicians.optJSONObject(it), "name", "Teknisi")
                }
                val itemLabels = (0 until items.length()).map {
                    val item = items.optJSONObject(it)
                    "${AdminCrud.clean(item, "name", "Barang")} (gudang ${item?.optInt("stock_available", 0)}, dibawa ${item?.optInt("stock_with_technician", 0)} ${AdminCrud.clean(item, "unit", "pcs")})"
                }
                val spTech = spinner(techLabels)
                val spItem = spinner(itemLabels)
                val etQty = EditText(requireContext()).apply {
                    hint = "Jumlah"; inputType = android.text.InputType.TYPE_CLASS_NUMBER
                    setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#64748B"))
                }
                val etSerial = EditText(requireContext()).apply {
                    hint = "Serial number (wajib bila barang berserial)"
                    setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#64748B"))
                }
                box.addView(spTech); box.addView(spItem); box.addView(etQty); box.addView(etSerial)
                val row = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
                val btnIssue = Button(requireContext()).apply {
                    text = "🎒 Serahkan"; setTextColor(Color.WHITE); typeface = Typeface.DEFAULT_BOLD
                    backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#B45309"))
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                        .apply { setMargins(3, 8, 3, 4) }
                    setOnClickListener {
                        transfer(technicians, items, spTech, spItem, etQty, etSerial, issue = true)
                    }
                    minHeight = (52 * resources.displayMetrics.density).toInt()
                }
                val btnReturn = Button(requireContext()).apply {
                    text = "📦 Kembalikan"; setTextColor(Color.WHITE); typeface = Typeface.DEFAULT_BOLD
                    backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#166534"))
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                        .apply { setMargins(3, 8, 3, 4) }
                    setOnClickListener {
                        transfer(technicians, items, spTech, spItem, etQty, etSerial, issue = false)
                    }
                    minHeight = (52 * resources.displayMetrics.density).toInt()
                }
                row.addView(btnIssue); row.addView(btnReturn)
                box.addView(row)
            }

            // ── Daftar barang ──
            container.addView(title("📦 Daftar Barang & Stok Gudang"))
            // Stok >40: pencarian nama/kategori, tampil maks 40 hasil.
            var stockQuery = ""
            val itemsBox = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.VERTICAL
            }
            fun drawItems() {
                itemsBox.removeAllViews()
                val q = stockQuery.trim().lowercase()
                val all = (0 until items.length()).mapNotNull { items.optJSONObject(it) }
                val filtered = if (q.isEmpty()) all else all.filter {
                    (it.optString("name") + " " + it.optString("category_name"))
                        .lowercase().contains(q)
                }
                itemsBox.addView(note("Menampilkan semua ${filtered.size} barang" + if (q.isNotEmpty()) " cocok pencarian." else " dari web."))
                for (item in filtered) {
                    val gudang = item.optInt("stock_available", 0)
                    val dibawa = item.optInt("stock_with_technician", 0)
                    val terpasang = item.optInt("stock_assigned", 0)
                    val minStock = item.optInt("min_stock", 5)
                    val isLow = gudang <= minStock
                    val unit = AdminCrud.clean(item, "unit", "pcs")
                    val box = cardBox(if (isLow) "#2D2418" else "#1E293B")
                    // cardBox menambahkan ke container; pindahkan ke itemsBox
                    container.removeView(box.parent as? View)
                    itemsBox.addView(box.parent as View)
                    box.addView(TextView(requireContext()).apply {
                        text = AdminCrud.clean(item, "name", "Nama barang belum terbaca"); setTextColor(Color.WHITE)
                        textSize = 14f; typeface = Typeface.DEFAULT_BOLD
                    })
                    box.addView(TextView(requireContext()).apply {
                        text = "Kategori: ${AdminCrud.clean(item, "category_name", "belum diatur")} • Satuan: $unit • Min: $minStock"
                        setTextColor(Color.parseColor("#94A3B8")); textSize = 11.5f
                    })
                    box.addView(TextView(requireContext()).apply {
                        text = "Gudang: $gudang $unit" +
                            (if (dibawa > 0) " • 🎒 Dibawa teknisi: $dibawa $unit" else "") +
                            (if (terpasang > 0) " • Terpasang: $terpasang $unit" else "")
                        setTextColor(Color.parseColor(if (isLow) "#FACC15" else "#4ADE80"))
                        textSize = 13f; typeface = Typeface.DEFAULT_BOLD
                    })
                    val itemId = item.optInt("id")
                    val rowBtn = LinearLayout(requireContext()).apply { orientation = LinearLayout.HORIZONTAL }
                    rowBtn.addView(actionButton("➕ Stok", "#166534") {
                        AdminCrud.editDialog(this@AdminInventoryFragment,
                            "Tambah stok ${AdminCrud.clean(item, "name", "barang")}",
                            "/api/customer/app/admin/inventory/stock/add", null,
                            listOf(AdminCrud.Field("item_id", "ID Barang", numeric = true,
                                    required = true, initial = itemId.toString(), hidden = true),
                                AdminCrud.Field("quantity", "Tambah berapa $unit?",
                                    numeric = true, required = true, minValue = 1.0))) { fetchData() }
                    })
                    rowBtn.addView(actionButton("✏️ Edit", "#0284C7") {
                        // category_id dipertahankan server bila tidak dikirim
                        // field kategori; dialog hanya nama/satuan/minimum.
                        AdminCrud.editDialog(this@AdminInventoryFragment, "Edit Barang",
                            "/api/customer/app/admin/inventory/item/$itemId/edit", item,
                            listOf(AdminCrud.Field("name", "Nama Barang", required = true),
                                AdminCrud.Field("unit", "Satuan", required = true),
                                AdminCrud.Field("min_stock", "Stok Minimum", numeric = true,
                                    required = true, minValue = 0.0),
                                AdminCrud.Field("category_id", "Kategori", numeric = true,
                                    hidden = true))) { fetchData() }
                    })
                    rowBtn.addView(actionButton("🗑️ Hapus", "#B91C1C") {
                        androidx.appcompat.app.AlertDialog.Builder(requireContext())
                            .setTitle("Hapus barang?")
                            .setMessage("${AdminCrud.clean(item, "name", "Barang ini")} dihapus permanen. Barang yang masih ada data stoknya ditolak server.")
                            .setPositiveButton("Hapus") { _, _ ->
                                postJson("/api/customer/app/admin/inventory/item/$itemId/delete", JSONObject())
                            }
                            .setNegativeButton("Batal", null).show()
                    })
                    box.addView(rowBtn)
                }
                if (filtered.isEmpty() && items.length() > 0)
                    itemsBox.addView(note("Tidak ada barang cocok pencarian."))
            }
            if (items.length() > 0) {
                val etSearch = EditText(requireContext()).apply {
                    hint = "🔎 Cari stok: nama / kategori…"
                    setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#64748B"))
                    setBackgroundColor(Color.parseColor("#1E293B")); setPadding(24, 20, 24, 20)
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMargins(0, 0, 0, 12) }
                    addTextChangedListener(object : android.text.TextWatcher {
                        override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                        override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {
                            stockQuery = s?.toString().orEmpty(); drawItems()
                        }
                        override fun afterTextChanged(s: android.text.Editable?) {}
                    })
                }
                container.addView(etSearch)
            }
            container.addView(itemsBox)
            drawItems()
            if (items.length() == 0) {
                container.addView(TextView(requireContext()).apply { text = "Belum ada item barang di inventaris"; setTextColor(Color.parseColor("#94A3B8")); textSize = 14f; gravity = Gravity.CENTER; setPadding(0, 24, 0, 24) })
                return@launch
            }
        }
    }

    private fun input(hintText: String, number: Boolean = false): EditText =
        EditText(requireContext()).apply {
            val pal = net.gobes.billing.util.ThemeManager.palette(requireContext())
            hint = hintText; setTextColor(pal.text)
            setHintTextColor(pal.muted)
            minHeight = (52 * resources.displayMetrics.density).toInt()
            if (number) inputType = android.text.InputType.TYPE_CLASS_NUMBER
        }

    private fun actionButton(text: String, color: String, onClick: () -> Unit): Button =
        Button(requireContext()).apply {
            this.text = text; setTextColor(Color.WHITE); typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor(color))
            val h = (52 * resources.displayMetrics.density).toInt()
            minHeight = h; minimumHeight = h
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                .apply { setMargins(3, 8, 3, 4) }
            setOnClickListener { onClick() }
        }

    private var sending = false
    private fun postJson(path: String, body: JSONObject, lockButtons: List<Button> = emptyList()) {
        if (sending) return
        sending = true
        lockButtons.forEach { it.isEnabled = false }
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url("${getBaseUrl()}$path")
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(body.toString().toRequestBody("application/json".toMediaType()))
                        .build()
                    httpClient().newCall(req).execute().use { resp ->
                        val parsed = try { JSONObject(resp.body?.string().orEmpty()) } catch (_: Exception) { null }
                        (resp.isSuccessful && parsed?.optBoolean("success") == true) to
                            (parsed?.optString("message")?.takeIf { it.isNotBlank() }
                                ?: if (resp.isSuccessful) "Berhasil" else "Gagal (${resp.code})")
                    }
                } catch (e: Exception) {
                    false to ("Gagal menghubungi server: " + (e.message ?: "jaringan"))
                }
            }
            sending = false
            lockButtons.forEach { it.isEnabled = true }
            if (!isAdded) return@launch
            Toast.makeText(requireContext(), result.second, Toast.LENGTH_LONG).show()
            if (result.first) fetchData()
        }
    }

    private fun transfer(
        technicians: JSONArray, items: JSONArray,
        spTech: Spinner, spItem: Spinner,
        etQty: EditText, etSerial: EditText, issue: Boolean
    ) {
        val tech = technicians.optJSONObject(spTech.selectedItemPosition)
        val item = items.optJSONObject(spItem.selectedItemPosition)
        val qty = etQty.text.toString().trim().toIntOrNull() ?: 0
        if (tech == null || item == null) {
            Toast.makeText(requireContext(), "Pilih teknisi dan barang dulu", Toast.LENGTH_LONG).show()
            return
        }
        if (qty <= 0) {
            Toast.makeText(requireContext(), "Isi jumlah dulu", Toast.LENGTH_LONG).show()
            return
        }
        val body = JSONObject()
            .put("technicianId", tech.optInt("id"))
            .put("itemId", item.optInt("id"))
            .put("quantity", qty)
            .put("clientRef", UUID.randomUUID().toString())
        val serial = etSerial.text.toString().trim()
        if (serial.isNotEmpty()) body.put("serialNumber", serial)
        val path = if (issue) "/api/customer/app/admin/stock-holdings/issue"
            else "/api/customer/app/admin/stock-holdings/return"
        if (sending) return
        sending = true
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url("${getBaseUrl()}$path")
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(body.toString().toRequestBody("application/json".toMediaType()))
                        .build()
                    httpClient().newCall(req).execute().use { resp ->
                        val text = resp.body?.string().orEmpty()
                        val parsed = try { JSONObject(text) } catch (_: Exception) { null }
                        (resp.isSuccessful && parsed?.optBoolean("success") == true) to
                            (parsed?.optString("message")?.takeIf { it.isNotBlank() }
                                ?: if (resp.isSuccessful) "Berhasil" else "Gagal (${resp.code})")
                    }
                } catch (e: Exception) {
                    false to ("Gagal menghubungi server: " + (e.message ?: "jaringan"))
                }
            }
            sending = false
            if (!isAdded) return@launch
            Toast.makeText(requireContext(), result.second, Toast.LENGTH_LONG).show()
            if (result.first) fetchData()
        }
    }
}

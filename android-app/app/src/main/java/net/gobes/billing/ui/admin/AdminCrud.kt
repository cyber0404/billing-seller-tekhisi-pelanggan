package net.gobes.billing.ui.admin

import android.app.DatePickerDialog
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.text.InputType
import android.view.View
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.gobes.billing.CustomerApplication
import net.gobes.billing.util.ThemeManager
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * CRUD admin bersama: tambah/edit/hapus tersimpan server, sinkron web.
 *
 * Aturan dialog (semua pemakai):
 * - Setiap kolom berlabel jelas di atas isian (bukan hanya hint).
 * - Angka salah ketik ditolak dengan pesan, TIDAK diam-diam jadi Rp0.
 * - Dialog tidak tertutup dan isian tidak hilang bila validasi gagal
 *   atau server menolak; tombol Simpan nonaktif selama mengirim
 *   (anti klik-dobel).
 * - Tanggal/kategori/metode dipilih dari picker berlabel Indonesia,
 *   bukan ketik kode Inggris manual.
 */
object AdminCrud {
    enum class Kind { TEXT, NUMBER, DECIMAL, PASSWORD, CHOICE, DATE, SWITCH }

    data class Field(
        val key: String,
        val label: String,
        val numeric: Boolean = false,
        val kind: Kind? = null,
        val required: Boolean = false,
        /** Pilihan CHOICE: nilai server -> label Indonesia. */
        val options: List<Pair<String, String>> = emptyList(),
        /** Nilai awal pengganti isi item (mis. kecepatan Mbps hasil hitung). */
        val initial: String? = null,
        /** Batas bawah NUMBER/DECIMAL; di bawah ini ditolak dengan pesan. */
        val minValue: Double? = null,
        val hint: String = "",
        /** Tidak ditampilkan, nilai awal tetap dikirim (mis. category_id). */
        val hidden: Boolean = false
    ) {
        val effectiveKind: Kind get() = kind ?: if (numeric) Kind.NUMBER else Kind.TEXT
    }

    /** Metode kas: nilai server tetap, label Indonesia untuk manusia. */
    val methodOptions = listOf(
        "cash" to "Tunai",
        "transfer" to "Transfer Bank",
        "ewallet" to "E-Wallet (DANA/OVO/GoPay)",
        "credit" to "Kredit / Tempo"
    )

    fun methodLabel(code: String?): String =
        methodOptions.firstOrNull { it.first == code?.trim()?.lowercase() }?.second
            ?: cleanText(code).ifBlank { "Tunai" }

    /** Kategori kas masuk, sama persis daftar server. */
    val cashInCategoryOptions = listOf(
        "Modal Usaha" to "Modal Usaha",
        "Penjualan Aset" to "Penjualan Aset",
        "Jasa Lainnya" to "Jasa Lainnya",
        "Lain-lain" to "Lain-lain"
    )

    /** Teks bersih: "null"/"undefined"/"-" dari server tidak pernah tampil mentah. */
    fun cleanText(raw: String?): String {
        val s = raw?.trim().orEmpty()
        return if (s.equals("null", true) || s.equals("undefined", true) ||
            s.equals("NaN", true) || s == "-") "" else s
    }

    fun clean(obj: JSONObject?, key: String, fallback: String = ""): String {
        if (obj == null || obj.isNull(key)) return fallback
        return cleanText(obj.optString(key, "")).ifBlank { fallback }
    }

    /**
     * Angka rupiah ketat: "150000" atau "150.000" sah; huruf/desimal/
     * "150rb" ditolak (null), tidak pernah berubah diam-diam jadi 0.
     */
    fun parseRupiah(raw: String): Long? {
        val s = raw.trim().removePrefix("Rp").removePrefix("rp").trim()
        if (s.isEmpty()) return null
        val digits = when {
            s.all { it.isDigit() } -> s
            Regex("^\\d{1,3}(\\.\\d{3})+$").matches(s) -> s.replace(".", "")
            else -> return null
        }
        return digits.toLongOrNull()
    }

    /** Desimal sederhana: "10", "10.5", "10,5" sah; selain itu null. */
    fun parseDecimal(raw: String): Double? {
        val s = raw.trim().replace(",", ".")
        if (!Regex("^\\d+(\\.\\d+)?$").matches(s)) return null
        return s.toDoubleOrNull()
    }

    private fun post(
        fragment: Fragment, path: String, body: JSONObject,
        onResult: (Boolean, String) -> Unit
    ) {
        val ctx = fragment.context
        if (ctx == null) { onResult(false, "Layar sudah ditutup, coba lagi"); return }
        fragment.viewLifecycleOwner.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    val base = CustomerApplication.sessionManager.getServerBaseUrl().trimEnd('/')
                    val req = Request.Builder().url(base + path)
                        .addHeader("Authorization", "Bearer " + CustomerApplication.sessionManager.getAuthToken())
                        .post(body.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
                        .build()
                    OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS)
                        .build().newCall(req).execute().use { resp ->
                            val parsed = resp.body?.string()?.let {
                                try { JSONObject(it) } catch (_: Exception) { null }
                            }
                            val ok = resp.isSuccessful && parsed?.optBoolean("success") == true
                            val msg = cleanText(parsed?.optString("message", ""))
                                .ifBlank { if (ok) "Tersimpan" else "Server menolak (kode ${resp.code}), periksa isian lalu coba lagi" }
                            ok to msg
                        }
                } catch (_: Exception) {
                    false to "Gagal menghubungi server. Periksa koneksi, isian tetap tersimpan di dialog ini."
                }
            }
            if (fragment.isAdded) onResult(result.first, result.second)
        }
    }

    private class Holder(val field: Field, val read: () -> Pair<String?, Any?>)

    fun editDialog(
        fragment: Fragment, title: String, path: String, item: JSONObject?,
        fields: List<Field>, onDone: () -> Unit
    ) {
        val ctx = fragment.context ?: return
        val pal = ThemeManager.palette(ctx)
        val dp = ctx.resources.displayMetrics.density
        fun d(v: Int) = (v * dp).toInt()

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(d(20), d(8), d(20), d(4))
        }
        val errorText = TextView(ctx).apply {
            setTextColor(Color.parseColor(if (pal.isLight) "#B91C1C" else "#FCA5A5"))
            textSize = 13f; typeface = Typeface.DEFAULT_BOLD
            setPadding(0, d(4), 0, d(8))
            visibility = View.GONE
        }
        layout.addView(errorText)

        val holders = mutableListOf<Holder>()
        for (f in fields) {
            if (f.hidden) {
                val hiddenValue = f.initial ?: clean(item, f.key)
                holders.add(Holder(f) {
                    null to if (f.effectiveKind == Kind.NUMBER)
                        hiddenValue.toLongOrNull() else hiddenValue.ifBlank { null }
                })
                continue
            }
            // SWITCH: labelnya jadi teks centang sendiri, jangan dobel.
            if (f.effectiveKind != Kind.SWITCH) layout.addView(TextView(ctx).apply {
                text = f.label + if (f.required) " *" else ""
                setTextColor(pal.text); textSize = 13f; typeface = Typeface.DEFAULT_BOLD
                setPadding(0, d(10), 0, d(2))
            })
            if (f.hint.isNotBlank()) layout.addView(TextView(ctx).apply {
                text = f.hint; setTextColor(pal.muted); textSize = 11.5f
                setPadding(0, 0, 0, d(2))
            })
            val current = f.initial ?: clean(item, f.key)
            when (f.effectiveKind) {
                Kind.CHOICE -> {
                    val opts = if (current.isNotBlank() && f.options.none { it.first == current })
                        listOf(current to current) + f.options else f.options
                    val spinner = Spinner(ctx).apply {
                        adapter = ArrayAdapter(
                            ctx, android.R.layout.simple_spinner_dropdown_item,
                            opts.map { it.second }
                        )
                        minimumHeight = d(48)
                        val idx = opts.indexOfFirst { it.first == current }
                        if (idx >= 0) setSelection(idx)
                    }
                    layout.addView(spinner)
                    holders.add(Holder(f) {
                        val v = opts.getOrNull(spinner.selectedItemPosition)?.first.orEmpty()
                        if (f.required && v.isBlank()) "${f.label} wajib dipilih" to null
                        else null to v
                    })
                }
                Kind.DATE -> {
                    var value = current.takeIf { Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(it) }
                        ?: SimpleDateFormat("yyyy-MM-dd", Locale.ROOT)
                            .format(Calendar.getInstance().time)
                    val btn = Button(ctx).apply {
                        isAllCaps = false; textSize = 14f
                        minHeight = d(52); minimumHeight = d(52)
                        setTextColor(pal.text)
                        backgroundTintList = android.content.res.ColorStateList.valueOf(pal.bg3)
                    }
                    fun refreshBtn() {
                        btn.text = "📅 " + prettyDate(value) + "  (ketuk untuk ganti)"
                    }
                    refreshBtn()
                    btn.setOnClickListener {
                        val parts = value.split("-")
                        val picker = DatePickerDialog(
                            ctx,
                            { _, y, m, day ->
                                value = String.format(Locale.ROOT, "%04d-%02d-%02d", y, m + 1, day)
                                refreshBtn()
                            },
                            parts[0].toInt(), parts[1].toInt() - 1, parts[2].toInt()
                        )
                        // Tanggal kas tidak boleh masa depan (sama aturan server).
                        picker.datePicker.maxDate = System.currentTimeMillis()
                        picker.show()
                    }
                    layout.addView(btn)
                    holders.add(Holder(f) { null to value })
                }
                Kind.SWITCH -> {
                    val check = CheckBox(ctx).apply {
                        text = f.label
                        setTextColor(pal.text); textSize = 14f
                        minHeight = d(52); setPadding(d(4), d(6), d(4), d(6))
                        isChecked = when {
                            current == "1" || current.equals("true", true) -> true
                            current == "0" || current.equals("false", true) -> false
                            item == null -> true
                            else -> false
                        }
                    }
                    layout.addView(check)
                    holders.add(Holder(f) {
                        // confirm_small dikirim boolean; status aktif 1/0.
                        null to if (f.key == "confirm_small") check.isChecked
                        else if (check.isChecked) 1 else 0
                    })
                }
                else -> {
                    val input = EditText(ctx).apply {
                        hint = f.label
                        setTextColor(pal.text); setHintTextColor(pal.muted)
                        textSize = 15f; minHeight = d(52)
                        inputType = when (f.effectiveKind) {
                            Kind.NUMBER -> InputType.TYPE_CLASS_NUMBER
                            Kind.DECIMAL -> InputType.TYPE_CLASS_NUMBER or
                                InputType.TYPE_NUMBER_FLAG_DECIMAL
                            Kind.PASSWORD -> InputType.TYPE_CLASS_TEXT or
                                InputType.TYPE_TEXT_VARIATION_PASSWORD
                            else -> InputType.TYPE_CLASS_TEXT
                        }
                        // Password tidak pernah diisi ulang dari server.
                        if (f.effectiveKind != Kind.PASSWORD && current.isNotBlank()) {
                            val num = current.toDoubleOrNull()
                            setText(
                                if (f.effectiveKind == Kind.NUMBER && num != null &&
                                    num % 1.0 == 0.0) num.toLong().toString() else current
                            )
                        }
                    }
                    layout.addView(input)
                    holders.add(Holder(f) {
                        val raw = input.text.toString().trim()
                        when (f.effectiveKind) {
                            Kind.NUMBER -> {
                                if (raw.isEmpty()) {
                                    if (f.required) "${f.label} wajib diisi" to null
                                    else null to null
                                } else {
                                    val v = parseRupiah(raw)
                                    when {
                                        v == null ->
                                            "${f.label} tidak terbaca. Tulis angka penuh, contoh 150.000 (tanpa huruf/desimal). Belum disimpan." to null
                                        f.minValue != null && v < f.minValue ->
                                            "${f.label} minimal ${f.minValue.toLong()}. Belum disimpan." to null
                                        else -> null to v
                                    }
                                }
                            }
                            Kind.DECIMAL -> {
                                if (raw.isEmpty()) {
                                    if (f.required) "${f.label} wajib diisi" to null
                                    else null to null
                                } else {
                                    val v = parseDecimal(raw)
                                    when {
                                        v == null ->
                                            "${f.label} tidak terbaca. Tulis angka, contoh 10 atau 10,5. Belum disimpan." to null
                                        f.minValue != null && v < f.minValue ->
                                            "${f.label} minimal ${f.minValue}. Belum disimpan." to null
                                        else -> null to v
                                    }
                                }
                            }
                            Kind.PASSWORD -> when {
                                raw.isEmpty() && f.required ->
                                    "${f.label} wajib diisi" to null
                                raw.isEmpty() -> null to null // kosong = tidak diganti
                                raw.length < 4 ->
                                    "${f.label} minimal 4 karakter" to null
                                else -> null to raw
                            }
                            else -> when {
                                raw.isEmpty() && f.required ->
                                    "${f.label} wajib diisi" to null
                                else -> null to raw
                            }
                        }
                    })
                }
            }
        }

        val scroll = ScrollView(ctx).apply { addView(layout) }
        val dialog = AlertDialog.Builder(ctx)
            .setTitle(title).setView(scroll)
            .setPositiveButton("Simpan", null)
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnShowListener {
            val saveBtn = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val cancelBtn = dialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            saveBtn.minHeight = d(52); cancelBtn.minHeight = d(52)
            saveBtn.setOnClickListener {
                val body = JSONObject()
                for (h in holders) {
                    val (error, value) = h.read()
                    if (error != null) {
                        errorText.text = "⚠️ $error"
                        errorText.visibility = View.VISIBLE
                        return@setOnClickListener
                    }
                    if (value != null) body.put(h.field.key, value)
                }
                errorText.visibility = View.GONE
                // Anti klik-dobel: kunci tombol selama mengirim.
                saveBtn.isEnabled = false; cancelBtn.isEnabled = false
                saveBtn.text = "Menyimpan…"
                post(fragment, path, body) { ok, message ->
                    if (ok) {
                        Toast.makeText(ctx, message, Toast.LENGTH_SHORT).show()
                        dialog.dismiss()
                        onDone()
                    } else {
                        // Server menolak: dialog + isian tetap, pesan jelas.
                        saveBtn.isEnabled = true; cancelBtn.isEnabled = true
                        saveBtn.text = "Simpan"
                        errorText.text = "⚠️ $message"
                        errorText.visibility = View.VISIBLE
                        Toast.makeText(ctx, message, Toast.LENGTH_LONG).show()
                    }
                }
            }
        }
        dialog.show()
    }

    private fun prettyDate(iso: String): String = try {
        val parsed = SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).parse(iso)
        SimpleDateFormat("d MMMM yyyy", Locale("id", "ID")).format(parsed!!)
    } catch (_: Exception) { iso }

    fun deleteConfirm(fragment: Fragment, label: String, path: String, onDone: () -> Unit) {
        val ctx = fragment.context ?: return
        val dialog = AlertDialog.Builder(ctx).setTitle("Hapus $label?")
            .setMessage("Data dihapus/dinonaktifkan dari server dan web. Tidak bisa dibatalkan dari aplikasi.")
            .setPositiveButton("Hapus", null)
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnShowListener {
            val delBtn = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val cancelBtn = dialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            val minH = (52 * ctx.resources.displayMetrics.density).toInt()
            delBtn.minHeight = minH; cancelBtn.minHeight = minH
            delBtn.setOnClickListener {
                delBtn.isEnabled = false; cancelBtn.isEnabled = false
                delBtn.text = "Menghapus…"
                post(fragment, path, JSONObject()) { ok, message ->
                    Toast.makeText(ctx, message, Toast.LENGTH_LONG).show()
                    if (ok) { dialog.dismiss(); onDone() }
                    else {
                        delBtn.isEnabled = true; cancelBtn.isEnabled = true
                        delBtn.text = "Hapus"
                    }
                }
            }
        }
        dialog.show()
    }

    /** Tombol Tambah besar satu baris penuh (min 56dp). */
    fun addButton(ctx: Context, label: String, onClick: () -> Unit): Button =
        Button(ctx).apply {
            text = label; textSize = 14f; isAllCaps = false
            typeface = Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
            backgroundTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor("#16A34A"))
            val h = (56 * ctx.resources.displayMetrics.density).toInt()
            minHeight = h; minimumHeight = h
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { setMargins(0, 0, 0, (12 * ctx.resources.displayMetrics.density).toInt()) }
            setOnClickListener { onClick() }
        }

    /** Keadaan gagal muat jujur + tombol Coba Lagi (bukan kosong palsu). */
    fun errorView(ctx: Context, message: String, onRetry: () -> Unit): LinearLayout {
        val pal = ThemeManager.palette(ctx)
        val box = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER
            setPadding(24, 40, 24, 40)
        }
        box.addView(TextView(ctx).apply {
            text = "⚠️ $message"
            setTextColor(Color.parseColor(if (pal.isLight) "#B91C1C" else "#FCA5A5"))
            textSize = 14f; gravity = android.view.Gravity.CENTER
            setPadding(0, 0, 0, 16)
        })
        box.addView(Button(ctx).apply {
            text = "🔄 Coba Lagi"; textSize = 14f; isAllCaps = false
            typeface = Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
            backgroundTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor("#2563EB"))
            val h = (52 * ctx.resources.displayMetrics.density).toInt()
            minHeight = h; minimumHeight = h
            setPadding(48, 0, 48, 0)
            setOnClickListener { onRetry() }
        })
        return box
    }

    /** Baris tombol Edit | Hapus ringkas, target sentuh min 48dp. */
    fun buttons(ctx: Context, onEdit: () -> Unit, onDelete: () -> Unit): LinearLayout {
        val row = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL; setPadding(0, 10, 0, 0)
        }
        val h = (48 * ctx.resources.displayMetrics.density).toInt()
        fun btn(text: String, color: String, action: () -> Unit) = Button(ctx).apply {
            this.text = text; textSize = 13f; isAllCaps = false
            setTextColor(Color.WHITE); typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor(color))
            minHeight = h; minimumHeight = h
            layoutParams = LinearLayout.LayoutParams(0, h, 1f).apply { setMargins(0, 0, 8, 0) }
            setOnClickListener { action() }
        }
        row.addView(btn("✏️ Edit", "#0284C7", onEdit))
        row.addView(btn("🗑️ Hapus", "#DC2626", onDelete))
        return row
    }
}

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
import net.gobes.billing.util.DialogInputs
import net.gobes.billing.util.SubmitOutcome
import net.gobes.billing.util.SubmitOutcomeClassifier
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
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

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
    // Satu dialog CRUD saja: ketuk dobel Edit/Hapus tidak membuka
    // dua dialog bertumpuk (simpan/hapus bisa jalan dua kali).
    private var activeDialog: AlertDialog? = null
    // Reservasi diambil SEKETIKA saat claim (bukan saat onShow):
    // dua ketukan cepat tidak sama-sama lolos lalu bertumpuk.
    private var dialogClaimed = false
    private fun claimDialog(ctx: Context): Boolean {
        // Dialog lama yang jendelanya sudah lepas (fragment hancur)
        // tidak boleh mengunci semua dialog CRUD berikutnya.
        val stale = activeDialog
        val staleActivity = stale?.context as? android.app.Activity
        if (stale != null && (!stale.isShowing ||
                staleActivity?.isFinishing == true ||
                staleActivity?.isDestroyed == true)) {
            activeDialog = null
        }
        if (dialogClaimed || activeDialog?.isShowing == true) {
            Toast.makeText(ctx, "Dialog lain masih terbuka. Selesaikan atau tutup dulu.",
                Toast.LENGTH_SHORT).show()
            return false
        }
        dialogClaimed = true
        return true
    }
    private fun releaseDialog(dialog: AlertDialog?) {
        if (dialog == null || activeDialog === dialog) {
            activeDialog = null; dialogClaimed = false
        }
    }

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

    /**
     * Nominal jujur: hilang/null/bukan angka = "nominal belum
     * terbaca", BUKAN Rp0. Nol asli dari server tetap Rp0.
     */
    fun moneyOrNull(obj: JSONObject, key: String): Double? {
        // Rupiah ketat: hanya bulat aman (pecahan/teks/boolean =
        // belum terbaca, tidak dibulatkan diam-diam). Tanda boleh
        // negatif di sini (laba/selisih); pemanggil nominal bayar
        // wajib memeriksa > 0 sendiri / JsonRows.strictMoney.
        return net.gobes.billing.util.JsonRows.strictLong(obj, key)?.toDouble()
    }

    fun moneyText(obj: JSONObject, key: String,
                  fmt: java.text.NumberFormat): String {
        val v = moneyOrNull(obj, key) ?: return "nominal belum terbaca"
        return fmt.format(v)
    }

    /** Periode jujur: 0/0 atau tahun mustahil = belum terbaca. */
    fun periodText(obj: JSONObject): String {
        val m = net.gobes.billing.util.JsonRows.strictLong(obj, "period_month") ?: 0
        val y = net.gobes.billing.util.JsonRows.strictLong(obj, "period_year") ?: 0
        return if (m in 1..12 && y in 2000..2100) "$m/$y"
            else "periode belum terbaca"
    }

    fun methodLabel(code: String?): String =
        methodOptions.firstOrNull { it.first == code?.trim()?.lowercase() }?.second
            // Kode asing tidak tampil Inggris mentah.
            ?: "metode belum terbaca"

    /** Kategori kas masuk, sama persis daftar server. */
    val cashInCategoryOptions = listOf(
        "Modal Usaha" to "Modal Usaha",
        "Penjualan Aset" to "Penjualan Aset",
        "Jasa Lainnya" to "Jasa Lainnya",
        "Lain-lain" to "Lain-lain"
    )

    /** Teks bersih: "null"/"undefined"/"-" dari server tidak pernah tampil mentah. */
    fun cleanText(raw: String?): String =
        // Pesan server disaring satu pintu (null/JSON/SQL/stack/
        // rahasia tidak tampil di toast/dialog).
        net.gobes.billing.util.JsonRows.serverToastText(raw, "")

    /**
     * Elemen daftar yang bukan objek (string/angka/null dari server)
     * dilewati + dihitung, TIDAK membuat layar crash (getJSONObject
     * melempar). Pemanggil wajib memberi tahu jumlah yang dilewati.
     */
    fun objects(arr: org.json.JSONArray?): Pair<List<JSONObject>, Int> {
        if (arr == null) return emptyList<JSONObject>() to 0
        val out = mutableListOf<JSONObject>(); var skipped = 0
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i)
            if (o == null) skipped++ else out.add(o)
        }
        return out to skipped
    }

    /** Beri tahu jujur bila ada baris daftar yang belum terbaca. */
    fun warnSkipped(ctx: Context?, skipped: Int, label: String) {
        if (ctx == null || skipped <= 0) return
        Toast.makeText(ctx,
            "⚠️ $skipped baris $label belum terbaca dari server dan tidak ditampilkan. Tarik untuk muat ulang.",
            Toast.LENGTH_LONG).show()
    }

    fun clean(obj: JSONObject?, key: String, fallback: String = ""): String {
        if (obj == null || obj.isNull(key)) return fallback
        // Hanya String asli; angka/boolean/objek bukan teks nama/status.
        val raw = obj.opt(key) as? String ?: return fallback
        // Field data (nama/alamat/isian edit) tidak dipotong/
        // disaring seperti pesan toast; cukup null/undefined/-.
        val t = raw.trim()
        if (t.equals("null", true) || t.equals("undefined", true) ||
            t.equals("NaN", true) || t == "-") return fallback
        return if (key == "message" || key == "error")
            cleanText(t).ifBlank { fallback } else t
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
        onResult: (SubmitOutcome, String) -> Unit
    ) {
        // lifecycle fragment, bukan view: view hancur di tengah kirim
        // tidak membatalkan callback (kunci persisten wajib
        // dibersihkan/ditahan sesuai hasil server).
        fragment.lifecycleScope.launch {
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
                            val outcome = SubmitOutcomeClassifier.classify(resp.code,
                                if (parsed != null && parsed.has("success"))
                                    net.gobes.billing.util.JsonRows.successTrue(parsed) else null)
                            val msg = cleanText(net.gobes.billing.util.JsonRows.clean(parsed, "message"))
                                .ifBlank { if (outcome == SubmitOutcome.SUCCESS) "Tersimpan"
                                    else if (outcome == SubmitOutcome.UNKNOWN)
                                        SubmitOutcomeClassifier.UNKNOWN_HINT
                                    else "Server menolak (kode ${resp.code}), periksa isian lalu coba lagi" }
                            outcome to msg
                        }
                } catch (_: Exception) {
                    SubmitOutcome.UNKNOWN to SubmitOutcomeClassifier.UNKNOWN_HINT
                }
            }
            // Callback selalu dipanggil: kunci persisten wajib
            // dibersihkan/ditahan walau layar sudah lepas.
            onResult(result.first, result.second)
        }
    }

    private class Holder(val field: Field, val read: () -> Pair<String?, Any?>)

    /** Path edit/hapus ber-ID tidak sah (0/negatif) ditolak di
     * pintu bersama: baris ID belum terbaca tidak boleh mengedit
     * atau menghapus data lain/ID 0. */
    private fun badIdPath(path: String): Boolean =
        Regex("/(0|-[0-9]+)/(update|delete|edit)(/|$)").containsMatchIn(path)

    fun editDialog(
        fragment: Fragment, title: String, path: String, item: JSONObject?,
        fields: List<Field>, onDone: () -> Unit
    ) {
        val ctx = fragment.context ?: return
        if (badIdPath(path)) {
            Toast.makeText(ctx, "ID data belum terbaca dari server. Muat ulang dulu; belum diubah.",
                Toast.LENGTH_LONG).show(); return
        }
        if (!claimDialog(ctx)) return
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
                // Angka JSON (category_id dsb) dibaca ketat dari
                // item: clean() hanya String, angka jadi kosong
                // lalu terkirim null/hilang diam-diam.
                val hiddenValue = f.initial ?: when (f.effectiveKind) {
                    Kind.NUMBER -> net.gobes.billing.util.JsonRows
                        .strictLong(item, f.key)?.toString() ?: ""
                    Kind.DECIMAL -> net.gobes.billing.util.JsonRows
                        .strictDouble(item, f.key)?.let { decimalText(it) } ?: ""
                    else -> clean(item, f.key)
                }
                holders.add(Holder(f) {
                    if (f.effectiveKind == Kind.NUMBER) {
                        val v = hiddenValue.trim().toLongOrNull()
                        when {
                            v != null -> null to v
                            hiddenValue.isBlank() && !f.required -> null to null
                            else -> "${f.label} belum terbaca. Muat ulang dulu, belum disimpan." to null
                        }
                    } else null to hiddenValue.ifBlank { null }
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
            // Nilai awal angka dari strictLong/strictDouble:
            // clean() menolak Number JSON sehingga edit paket/
            // pengeluaran/pemasukan/barang nominalnya kosong.
            val current = f.initial ?: when (f.effectiveKind) {
                Kind.NUMBER -> net.gobes.billing.util.JsonRows
                    .strictLong(item, f.key)?.toString() ?: ""
                Kind.DECIMAL -> net.gobes.billing.util.JsonRows
                    .strictDouble(item, f.key)?.let { decimalText(it) } ?: ""
                else -> clean(item, f.key)
            }
            when (f.effectiveKind) {
                Kind.CHOICE -> {
                    // Edit + nilai hilang: placeholder di depan, spinner
                    // TIDAK jatuh ke opsi pertama lalu mengubah
                    // kategori/metode diam-diam. Dibiarkan = field
                    // tidak dikirim (nilai lama dipertahankan) atau
                    // ditolak bila wajib pada data baru.
                    val missingOnEdit = item != null && current.isBlank()
                    // Nilai asing: label Indonesia generik, kode
                    // mentah TIDAK tampil. Nilai tetap dipertahankan
                    // bila dibiarkan (tidak diubah diam-diam).
                    val foreignChoice = current.isNotBlank() &&
                        f.options.none { it.first == current }
                    val baseOpts = if (foreignChoice)
                        listOf(current to "Nilai lama belum terbaca (dibiarkan = tidak diubah)") + f.options
                        else f.options
                    val opts = if (missingOnEdit || (item == null && f.required))
                        listOf("" to "— Pilih ${f.label} —") + baseOpts else baseOpts
                    val spinner = Spinner(ctx).apply {
                        adapter = ArrayAdapter(
                            ctx, android.R.layout.simple_spinner_dropdown_item,
                            opts.map { it.second }
                        )
                        minimumHeight = d(48)
                        val idx = opts.indexOfFirst { it.first == current }
                        setSelection(if (idx >= 0) idx else 0)
                    }
                    if (missingOnEdit || foreignChoice) layout.addView(TextView(ctx).apply {
                        text = "⚠️ ${f.label} lama belum terbaca. Dibiarkan = tidak diubah; pilih hanya bila memang mau diganti."
                        setTextColor(Color.parseColor("#FBBF24")); textSize = 11.5f
                        setPadding(0, 0, 0, d(2))
                    })
                    layout.addView(spinner)
                    holders.add(Holder(f) {
                        val v = opts.getOrNull(spinner.selectedItemPosition)?.first.orEmpty()
                        when {
                            v.isNotBlank() -> null to v
                            missingOnEdit -> null to null
                            f.required -> "${f.label} wajib dipilih" to null
                            else -> null to v
                        }
                    })
                }
                Kind.DATE -> {
                    // Edit + tanggal hilang/rusak: JANGAN diganti hari
                    // ini diam-diam. Dibiarkan = tidak dikirim.
                    val strict = SimpleDateFormat("yyyy-MM-dd", Locale.ROOT)
                        .apply { isLenient = false }
                    val validCurrent = current.takeIf {
                        Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(it) &&
                            try { strict.parse(it); true } catch (_: Exception) { false }
                    }
                    var value: String? = validCurrent
                        ?: if (item == null) SimpleDateFormat("yyyy-MM-dd", Locale.ROOT)
                            .format(Calendar.getInstance().time) else null
                    var touchedDate = false
                    val btn = Button(ctx).apply {
                        isAllCaps = false; textSize = 14f
                        minHeight = d(52); minimumHeight = d(52)
                        setTextColor(pal.text)
                        backgroundTintList = android.content.res.ColorStateList.valueOf(pal.bg3)
                    }
                    fun refreshBtn() {
                        btn.text = if (value == null)
                            "📅 Tanggal lama belum terbaca — ketuk untuk memilih (dibiarkan = tidak diubah)"
                            else "📅 " + prettyDate(value!!) + "  (ketuk untuk ganti)"
                    }
                    refreshBtn()
                    btn.setOnClickListener {
                        val parts = (value ?: SimpleDateFormat("yyyy-MM-dd", Locale.ROOT)
                            .format(Calendar.getInstance().time)).split("-")
                        val picker = DatePickerDialog(
                            ctx,
                            { _, y, m, day ->
                                value = String.format(Locale.ROOT, "%04d-%02d-%02d", y, m + 1, day)
                                touchedDate = true
                                refreshBtn()
                            },
                            parts[0].toInt(), parts[1].toInt() - 1, parts[2].toInt()
                        )
                        // Tanggal kas tidak boleh masa depan (sama aturan server).
                        picker.datePicker.maxDate = System.currentTimeMillis()
                        picker.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(picker) }
                        picker.show()
                    }
                    layout.addView(btn)
                    holders.add(Holder(f) {
                        when {
                            value != null && (item == null || validCurrent != null || touchedDate) ->
                                null to value
                            item != null && !touchedDate -> null to null
                            f.required -> "${f.label} wajib dipilih" to null
                            else -> null to null
                        }
                    })
                }
                Kind.SWITCH -> {
                    // Edit + nilai status hilang/tidak terbaca: JANGAN
                    // menebak nonaktif (dulu centang kosong terkirim 0
                    // dan karyawan diam-diam dinonaktifkan). Bila
                    // dibiarkan, field tidak dikirim = status lama
                    // dipertahankan server; hanya sentuhan pengguna
                    // yang mengubahnya.
                    val flag = if (f.initial != null)
                        net.gobes.billing.util.JsonRows.activeFlag(
                            JSONObject().put(f.key, f.initial), f.key)
                        else net.gobes.billing.util.JsonRows.activeFlag(item, f.key)
                    val known = flag != null
                    var touched = false
                    val isConfirmSmall = f.key == "confirm_small"
                    val check = CheckBox(ctx).apply {
                        text = when {
                            isConfirmSmall -> f.label +
                                " (centang sendiri hanya bila nominal kecil ini memang benar)"
                            item != null && !known ->
                                f.label + " (status belum terbaca — dibiarkan = tidak diubah)"
                            else -> f.label
                        }
                        setTextColor(pal.text); textSize = 14f
                        minHeight = d(52); setPadding(d(4), d(6), d(4), d(6))
                        // confirm_small TIDAK pernah tercentang otomatis:
                        // itu konfirmasi manusia atas nominal kecil.
                        // Status aktif data baru memang mulai aktif.
                        isChecked = when {
                            isConfirmSmall -> false
                            flag != null -> flag
                            // Data baru mulai aktif; edit status tak
                            // terbaca TIDAK ditampilkan aktif karangan
                            // (kosong + label belum terbaca, dibiarkan
                            // = tidak dikirim).
                            item == null -> true
                            else -> false
                        }
                        setOnCheckedChangeListener { _, _ -> touched = true }
                    }
                    layout.addView(check)
                    holders.add(Holder(f) {
                        if (isConfirmSmall) null to check.isChecked
                        else if (item != null && !known && !touched) null to null
                        // confirm_small dikirim boolean; status aktif 1/0.
                        else null to if (f.key == "confirm_small") check.isChecked
                        else if (check.isChecked) 1 else 0
                    })
                }
                else -> {
                    var initialPasswordValue = ""
                    val input = EditText(ctx).apply {
                        hint = f.label
                        setTextColor(pal.text); setHintTextColor(pal.muted)
                        textSize = 15f; minHeight = d(52)
                        // Password tampil UTUH khusus admin utama
                        // (Imam 2026-12-27); kasir tetap tersamar.
                        val passwordVisible = f.effectiveKind == Kind.PASSWORD &&
                            net.gobes.billing.util.RoleGuard.isAdmin()
                        inputType = when (f.effectiveKind) {
                            Kind.NUMBER -> InputType.TYPE_CLASS_NUMBER
                            Kind.DECIMAL -> InputType.TYPE_CLASS_NUMBER or
                                InputType.TYPE_NUMBER_FLAG_DECIMAL
                            Kind.PASSWORD -> if (passwordVisible)
                                InputType.TYPE_CLASS_TEXT
                            else InputType.TYPE_CLASS_TEXT or
                                InputType.TYPE_TEXT_VARIATION_PASSWORD
                            else -> InputType.TYPE_CLASS_TEXT
                        }
                        if (passwordVisible) {
                            // Nilai tersimpan dari server bila dikirim
                            // (password_display/password); kosong =
                            // tidak diganti, tidak dikarang.
                            val stored = clean(item, f.key + "_display")
                                .ifBlank { current }
                            initialPasswordValue = stored
                            if (stored.isNotBlank()) setText(stored)
                        } else if (f.effectiveKind != Kind.PASSWORD && current.isNotBlank()) {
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
                                // Tampil utuh & tidak diubah: tidak
                                // dikirim ulang, validasi sandi baru
                                // tidak mengunci edit kolom lain.
                                raw.isNotEmpty() &&
                                    raw == initialPasswordValue -> null to null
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
                                // Edit, nilai lama kosong/tak terbaca,
                                // dibiarkan kosong: JANGAN kirim ""
                                // yang bisa menghapus nilai server.
                                // Mengosongkan nilai yang tadinya ada
                                // tetap dikirim (sengaja dihapus).
                                raw.isEmpty() && item != null &&
                                    current.isBlank() -> null to null
                                else -> null to raw
                            }
                        }
                    })
                }
            }
        }

        // Semua CREATE (kas, karyawan, area, paket, stok): kunci
        // idempotency PERSISTEN per path+sidik isian. Dialog
        // ditutup/proses mati sesudah hasil tak diketahui tidak
        // membuat kunci baru yang menggandakan data/uang.
        val isCreate = item == null ||
            path.endsWith("/create") || path.endsWith("/stock/add")
        val pendingScope = "crud:" + path
        val scroll = ScrollView(ctx).apply { addView(layout) }
        val dialog = AlertDialog.Builder(ctx)
            .setTitle(title).setView(scroll)
            .setPositiveButton("Simpan", null)
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnDismissListener { releaseDialog(dialog) }
        dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
            activeDialog = dialog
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
                // Audit41 integrasi: JANGAN menimpa saklar
                // konfirmasi harga paket (Audit35) yang dicentang
                // manusia sendiri; confirm=1 hanya bila dialog
                // tidak punya kolom konfirmasi sendiri dan sudah
                // lewat konfirmasi eksplisit di bawah.
                val hasOwnConfirm = holders.any {
                    it.field.key == "confirm_money_settings" }
                if (!hasOwnConfirm) body.put("confirm_money_settings", 1)
                fun doSend() {
                var createIdempotencyKey: String? = null
                if (isCreate) {
                    createIdempotencyKey =
                        net.gobes.billing.util.PendingSubmit.keyFor(
                            pendingScope, path + ":" + body.toString(),
                            "apk-crud-create-")
                    if (createIdempotencyKey == null) {
                        errorText.text = "⚠️ " +
                            net.gobes.billing.util.PendingSubmit.BLOCKED_HINT
                        errorText.visibility = View.VISIBLE
                        return
                    }
                    body.put("idempotency_key", createIdempotencyKey)
                }
                // Dialog tunggu hasil: kunci tombol + isian +
                // tidak bisa ditutup selama mengirim. Gagal =
                // dialog tetap, isian terkunci, coba lagi memakai
                // kunci idempotency yang sama.
                dialog.setCancelable(false)
                dialog.setCanceledOnTouchOutside(false)
                saveBtn.isEnabled = false; cancelBtn.isEnabled = false
                saveBtn.text = "Menyimpan…"
                // Semua dialog (create maupun edit uang) isian
                // dikunci sesudah kirim: retry tidak mengubah
                // nominal diam-diam jadi efek kedua.
                DialogInputs.lock(layout)
                post(fragment, path, body) { outcome, message ->
                    if (isCreate) net.gobes.billing.util.PendingSubmit
                        .clear(pendingScope, outcome)
                    if (!fragment.isAdded || fragment.view == null) {
                        dialog.dismiss(); return@post
                    }
                    if (outcome == SubmitOutcome.SUCCESS) {
                        Toast.makeText(ctx, message, Toast.LENGTH_SHORT).show()
                        dialog.dismiss()
                        onDone()
                    } else {
                        // Penolakan pasti kas: isian dibuka lagi.
                        // Hasil tak diketahui: tetap terkunci, retry
                        // kunci idempotency yang sama.
                        if (outcome == SubmitOutcome.REJECTED)
                            DialogInputs.unlock(layout)
                        dialog.setCancelable(true)
                        dialog.setCanceledOnTouchOutside(true)
                        saveBtn.isEnabled = true; cancelBtn.isEnabled = true
                        saveBtn.text = "Coba Lagi"
                        errorText.text = "⚠️ $message"
                        errorText.visibility = View.VISIBLE
                        Toast.makeText(ctx, message, Toast.LENGTH_LONG).show()
                    }
                }
                }
                // Audit41 integrasi: status aktif/harga/fee yang
                // BENAR berubah wajib konfirmasi eksplisit kedua,
                // sama centang web; confirm tidak diam-diam.
                val sensitiveLabels = mutableListOf<String>()
                if (item != null) {
                    for (h in holders) {
                        val key = h.field.key
                        if (key !in listOf("is_active", "price",
                                "billing_fee") || !body.has(key)) continue
                        // Harga paket: saklar konfirmasi sendiri
                        // sudah jadi konfirmasi manusia + server.
                        if (key == "price" && hasOwnConfirm) continue
                        val newV = body.opt(key)
                        val oldV = item.opt(key)
                        val changed = if (key == "is_active") {
                            val oldFlag = net.gobes.billing.util
                                .JsonRows.activeFlag(item, key)
                            oldFlag != null &&
                                ((newV == 1 || newV == true) != oldFlag)
                        } else {
                            val n = (newV as? Number)?.toDouble()
                            val o = (oldV as? Number)?.toDouble()
                                ?: oldV?.toString()?.toDoubleOrNull()
                            n != null && o != null && n != o
                        }
                        if (changed) sensitiveLabels.add(h.field.label)
                    }
                }
                if (sensitiveLabels.isEmpty()) doSend() else {
                    AlertDialog.Builder(ctx)
                        .setTitle("Konfirmasi perubahan")
                        .setMessage("Anda mengubah " +
                            sensitiveLabels.joinToString(", ") +
                            ". Perubahan ini berpengaruh ke akses/" +
                            "uang. Lanjutkan?")
                        .setPositiveButton("Ya, lanjutkan") { _, _ -> doSend() }
                        .setNegativeButton("Batal", null)
                        .show()
                        .also { ThemeManager.styleDialog(it) }
                }
            }
        }
        dialog.show()
    }

    /** Desimal polos tanpa ekor .0 / notasi ilmiah untuk isian. */
    private fun decimalText(v: Double): String =
        java.math.BigDecimal.valueOf(v).stripTrailingZeros().toPlainString()

    private fun prettyDate(iso: String): String =
        net.gobes.billing.util.formatTanggalId(iso, withTime = false)

    fun deleteConfirm(fragment: Fragment, label: String, path: String,
                      extraBody: JSONObject? = null, requireReason: Boolean = false,
                      soft: Boolean = false,
                      onDone: () -> Unit) {
        val ctx = fragment.context ?: return
        if (badIdPath(path)) {
            Toast.makeText(ctx, "ID data belum terbaca dari server. Muat ulang dulu; belum dihapus.",
                Toast.LENGTH_LONG).show(); return
        }
        if (!claimDialog(ctx)) return
        // Audit35 integrasi: hapus kas wajib alasan + row_version
        // dari data yang dilihat (server menolak tanpa keduanya).
        val reasonInput = if (requireReason) EditText(ctx).apply {
            hint = "Alasan hapus (wajib, minimal 3 huruf)"
            setTextColor(ThemeManager.palette(ctx).text)
            setHintTextColor(ThemeManager.palette(ctx).muted)
            minHeight = (52 * ctx.resources.displayMetrics.density).toInt()
        } else null
        // Audit42 integrasi: hapus ORANG di server = nonaktif
        // (soft), riwayat/saldo utuh dan bisa diaktifkan lagi
        // lewat saklar Aktif. Label tidak boleh menjanjikan
        // hapus permanen/tidak bisa dibatalkan.
        val dialog = AlertDialog.Builder(ctx)
            .setTitle(if (soft) "Nonaktifkan $label?" else "Hapus $label?")
            .setMessage(if (soft)
                "Akun dinonaktifkan dari server dan web. Saldo dan riwayat tetap utuh, dan bisa diaktifkan lagi lewat saklar Aktif saat mengubah data."
                else "Data dihapus dari server dan web. Tidak bisa dibatalkan dari aplikasi." +
                if (requireReason) " Alasan hapus wajib diisi dan tercatat di Log Aktivitas." else "")
            .apply { if (reasonInput != null) setView(reasonInput) }
            .setPositiveButton(if (soft) "Nonaktifkan" else "Hapus", null)
            .setNegativeButton("Batal", null)
            .create()
        dialog.setOnDismissListener { releaseDialog(dialog) }
        dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
            activeDialog = dialog
            val delBtn = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val cancelBtn = dialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            val minH = (52 * ctx.resources.displayMetrics.density).toInt()
            delBtn.minHeight = minH; cancelBtn.minHeight = minH
            delBtn.setOnClickListener {
                val reason = reasonInput?.text?.toString()?.trim().orEmpty()
                if (requireReason && reason.length < 3) {
                    Toast.makeText(ctx, "Alasan hapus wajib diisi (minimal 3 huruf). Belum dihapus.",
                        Toast.LENGTH_LONG).show()
                    reasonInput?.requestFocus()
                    return@setOnClickListener
                }
                // Kunci dialog selama menghapus: ketuk dobel / tombol
                // kembali tidak mengirim hapus kedua.
                dialog.setCancelable(false)
                dialog.setCanceledOnTouchOutside(false)
                delBtn.isEnabled = false; cancelBtn.isEnabled = false
                delBtn.text = if (soft) "Menonaktifkan…" else "Menghapus…"
                val body = JSONObject(extraBody?.toString() ?: "{}")
                // Audit41: klik Hapus dialog konfirmasi = confirm server.
                body.put("confirm_money_settings", 1)
                if (requireReason) body.put("reason", reason)
                post(fragment, path, body) { outcome, message ->
                    if (!fragment.isAdded || fragment.view == null) {
                        dialog.dismiss(); return@post
                    }
                    Toast.makeText(ctx, message, Toast.LENGTH_LONG).show()
                    if (outcome == SubmitOutcome.SUCCESS) { dialog.dismiss(); onDone() }
                    else {
                        dialog.setCancelable(true)
                        dialog.setCanceledOnTouchOutside(true)
                        delBtn.isEnabled = true; cancelBtn.isEnabled = true
                        delBtn.text = if (soft) "Nonaktifkan" else "Hapus"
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
            setPaddingDp(24, 32, 24, 32)
        }
        box.addView(TextView(ctx).apply {
            text = "⚠️ $message"
            setTextColor(Color.parseColor(if (pal.isLight) "#B91C1C" else "#FCA5A5"))
            textSize = 14f; gravity = android.view.Gravity.CENTER
            setPaddingDp(0, 0, 0, 16)
        })
        box.addView(Button(ctx).apply {
            text = "🔄 Coba Lagi"; textSize = 14f; isAllCaps = false
            typeface = Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE)
            backgroundTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor("#2563EB"))
            val h = (52 * ctx.resources.displayMetrics.density).toInt()
            minHeight = h; minimumHeight = h
            setPaddingDp(24, 0, 24, 0)
            setOnClickListener { onRetry() }
        })
        return box
    }

    /** Baris tombol Edit | Hapus ringkas, target sentuh min 48dp. */
    fun buttons(ctx: Context, onEdit: () -> Unit, onDelete: () -> Unit,
                deleteLabel: String = "🗑️ Hapus"): LinearLayout {
        val row = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL; setPaddingDp(0, 10, 0, 0)
        }
        val h = (48 * ctx.resources.displayMetrics.density).toInt()
        fun btn(text: String, color: String, action: () -> Unit) = Button(ctx).apply {
            this.text = text; textSize = 13f; isAllCaps = false
            setTextColor(Color.WHITE); typeface = Typeface.DEFAULT_BOLD
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor(color))
            minHeight = h; minimumHeight = h
            layoutParams = LinearLayout.LayoutParams(0, h, 1f).apply { setMarginsDp(0, 0, 8, 0) }
            setOnClickListener { action() }
        }
        row.addView(btn("✏️ Ubah", "#0284C7", onEdit))
        row.addView(btn(deleteLabel, "#DC2626", onDelete))
        return row
    }
}

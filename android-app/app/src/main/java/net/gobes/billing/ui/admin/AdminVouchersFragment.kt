package net.gobes.billing.ui.admin

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.print.PrintAttributes
import android.print.PrintManager
import android.text.InputType
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.cardview.widget.CardView
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.CustomerApplication
import net.gobes.billing.databinding.FragmentAdminVouchersBinding
import net.gobes.billing.util.BluetoothPrinterHelper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.text.NumberFormat
import java.util.Locale
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.DialogInputs
import net.gobes.billing.util.SubmitOutcome
import net.gobes.billing.util.SubmitOutcomeClassifier
import net.gobes.billing.util.dpPx
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class AdminVouchersFragment : Fragment() {

    private var _binding: FragmentAdminVouchersBinding? = null
    private val binding get() = _binding!!

    private val colorBgDark = Color.parseColor("#0F172A")
    private val colorCardDark = Color.parseColor("#1E293B")
    private val colorCardInner = Color.parseColor("#0F172A")
    private val colorTextWhite = Color.parseColor("#FFFFFF")
    private val colorTextMuted = Color.parseColor("#94A3B8")
    private val colorAccent = Color.parseColor("#38BDF8")
    private val colorGreen = Color.parseColor("#4ADE80")
    private val colorYellow = Color.parseColor("#FACC15")
    private val colorRed = Color.parseColor("#EF4444")
    private val colorBlue = Color.parseColor("#3B82F6")

    private val batchesList = mutableListOf<JSONObject>()
    private var totalVouchersCount = -1
    private var unsoldVouchersCount = -1
    // Terjual/terpakai dari server (data.sold), BUKAN total-sisa
    // (selisih itu ikut menghitung belum-terverifikasi/legacy).
    private var soldVouchersCount = -1
    private var batchSkipped = 0
    private var batchPageNote: String? = null
    private var stockSourceNote: String? = null
    private var loadSeq = 0
    private var optionsSeq = 0

    /** String server KETAT: hanya String asli; angka/boolean/objek
     * bukan teks karangan, "null"/"undefined" = kosong. */
    private fun cleanServer(obj: JSONObject?, key: String): String =
        net.gobes.billing.util.JsonRows.clean(obj, key)
    /** Kode/password ketat tetapi "-" sah sebagai kredensial. */
    private fun strictCred(obj: JSONObject?, key: String): String {
        val t = (obj?.opt(key) as? String)?.trim() ?: return ""
        return if (t.equals("null", true) || t.equals("undefined", true)) "" else t
    }
    private fun validityText(obj: JSONObject?): String =
        cleanServer(obj, "validity_label").ifBlank { cleanServer(obj, "validity") }

    // Options cache
    private var cachedRouters = JSONArray()
    private var cachedSellers = JSONArray()
    private var cachedProfiles = JSONArray()
    // Tanpa karangan: belum terbaca = kosong, label jujur di UI.
    private var cachedCompanyName = ""
    private var cachedCompanyPhone = ""
    private var cachedHotspotDns = ""
    private var cachedDefaultComment = ""

    private fun httpClient() = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    private fun getBaseUrl(): String {
        val base = CustomerApplication.sessionManager.getServerBaseUrl()
        return if (base.endsWith("/")) base.dropLast(1) else base
    }

    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()

    override fun onCreateView(
        inflater: LayoutInflater,
        container: ViewGroup?,
        savedInstanceState: Bundle?
    ): View {
        _binding = FragmentAdminVouchersBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        MaintenanceBanner.attach(this)

        binding.swipeRefresh.setColorSchemeColors(colorAccent, colorBlue, colorGreen)
        binding.swipeRefresh.setProgressBackgroundColorSchemeColor(colorCardDark)

        binding.swipeRefresh.setOnRefreshListener {
            loadVouchers()
        }

        // Kasir TANPA bikin voucher (keputusan Imam): tombol
        // disembunyikan dan dialog dijaga, kasir hanya lihat stok.
        binding.btnCreateVoucher.visibility =
            if (net.gobes.billing.util.RoleGuard.isCashier())
                View.GONE else View.VISIBLE
        binding.btnCreateVoucher.setOnClickListener {
            showCreateVoucherDialog()
        }

        loadVouchers()
    }

    private fun loadVouchers() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        val ctx = context ?: return
        val seq = ++loadSeq
        binding.swipeRefresh.isRefreshing = true

        val container = binding.contentContainer
        container.removeAllViews()

        val pb = ProgressBar(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                setMarginsDp(0, 80, 0, 80)
            }
        }
        container.addView(pb)

        viewLifecycleOwner.lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/vouchers"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder()
                        .url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    httpClient().newCall(req).execute().use { resp ->
                        resp.code to resp.body?.string()
                    }
                } catch (e: Exception) {
                    null
                }
            }

            if (seq != loadSeq || _binding == null || view == null) return@launch
            binding.swipeRefresh.isRefreshing = false
            container.removeView(pb)

            if (responseStr?.second != null) {
                try {
                    val json = JSONObject(responseStr.second!!)
                    if (!net.gobes.billing.util.JsonRows.httpSuccess(responseStr.first, json))
                        throw Exception("daftar voucher ditolak server")
                    val data = json.optJSONObject("data")
                    if (data != null) {
                        totalVouchersCount = net.gobes.billing.util.JsonRows.strictCountInt(data, "totalVouchers") ?: -1
                        unsoldVouchersCount = net.gobes.billing.util.JsonRows.strictCountInt(data, "unsold") ?: -1
                        soldVouchersCount = net.gobes.billing.util.JsonRows.strictCountInt(data, "sold")
                            ?: net.gobes.billing.util.JsonRows.strictCountInt(
                                data.optJSONObject("recordedStock"), "sold") ?: -1
                        // Sumber stok dibedakan tegas: angka ringkasan
                        // = batch tercatat database Billing; stok
                        // MikroTik (termasuk generate Mikhmon langsung)
                        // terpisah dan bisa belum terbaca.
                        val mt = data.optJSONObject("mikrotikStock")
                        val mtAvail = net.gobes.billing.util.JsonRows
                            .strictCountInt(mt, "availableStock")
                        val mtTotal = net.gobes.billing.util.JsonRows
                            .strictCountInt(mt, "total")
                        stockSourceNote = "Angka di atas: batch tercatat di basis data Billing. " +
                            when {
                                mt == null -> "Stok MikroTik Voucher belum terbaca."
                                mtAvail != null && mtTotal != null ->
                                    "Stok MikroTik Voucher (sumber terpisah): sisa siap $mtAvail dari total $mtTotal user hotspot."
                                else -> cleanServer(mt, "partialLabel")
                                    .ifBlank { "Stok MikroTik Voucher belum terbaca." }
                                    .replaceFirstChar { it.uppercase() } + "."
                            }

                        val bArr = data.optJSONArray("batches")
                            ?: throw Exception("daftar batch voucher belum terbaca")
                        val (rows, skipped) = AdminCrud.objects(bArr)
                        batchesList.clear(); batchesList.addAll(rows)
                        batchSkipped = skipped
                        // Server membatasi 50 batch terbaru.
                        batchPageNote = net.gobes.billing.util.JsonRows.pageLabel(
                            rows.size,
                            net.gobes.billing.util.JsonRows.pageMeta(json, data),
                            knownLimit = 50)
                        AdminCrud.warnSkipped(context, skipped, "batch voucher")

                        renderVouchers()
                        return@launch
                    }
                } catch (e: Exception) {
                    // Fallthrough
                }
            }

            renderEmptyState("Gagal memuat data voucher hotspot.")
            if (isAdded) {
                Toast.makeText(ctx, "Gagal memuat data voucher", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun renderVouchers() {
        val ctx = context ?: return
        val container = binding.contentContainer
        container.removeAllViews()

        val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }
        fmt.maximumFractionDigits = 0

        val soldCount = soldVouchersCount

        // 1. Summary Card
        val summaryCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 0, 0, 20)
            }
            radius = dpPxF(24f)
            cardElevation = dpPxF(4f)
            setCardBackgroundColor(colorCardDark)
        }

        val summaryLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 28, 24, 28)
        }

        val tvTitle = TextView(ctx).apply {
            text = "🎫 Manajemen Voucher Hotspot"
            setTextColor(colorTextWhite)
            textSize = 17f
            setTypeface(null, Typeface.BOLD)
            setPaddingDp(0, 0, 0, 16)
        }
        summaryLayout.addView(tvTitle)

        val statsRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            weightSum = 3f
        }

        statsRow.addView(createStatBox(ctx, "Total Batch (DB)", if (totalVouchersCount >= 0) "$totalVouchersCount" else "belum terbaca", colorAccent, Color.parseColor("#1538BDF8"), 0, 4))
        statsRow.addView(createStatBox(ctx, "Terpakai (DB)", if (soldCount >= 0) "$soldCount" else "belum terbaca", colorGreen, Color.parseColor("#154ADE80"), 4, 4))
        statsRow.addView(createStatBox(ctx, "Sisa Siap (DB)", if (unsoldVouchersCount >= 0) "$unsoldVouchersCount" else "belum terbaca", colorYellow, Color.parseColor("#15FACC15"), 4, 0))

        summaryLayout.addView(statsRow)
        stockSourceNote?.let { note ->
            summaryLayout.addView(TextView(ctx).apply {
                text = note
                setTextColor(colorTextMuted); textSize = 11.5f
                setPaddingDp(0, 10, 0, 0)
            })
        }
        summaryCard.addView(summaryLayout)
        container.addView(summaryCard)

        if (net.gobes.billing.util.RoleGuard.isCashier()) {
            container.addView(TextView(ctx).apply {
                text = "Kasir hanya melihat stok voucher. " +
                    "Membuat voucher (satuan maupun batch), kode batch, cetak batch, seller, dan hapus batch khusus admin."
                setTextColor(colorTextMuted); textSize = 13f; setPaddingDp(8, 6, 8, 14)
            })
            return
        }

        // Section Title
        val tvSection = TextView(ctx).apply {
            text = "📦 Daftar Batch Voucher (${batchesList.size} dimuat" +
                (if (batchPageNote != null) ", sebagian" else "") + ")"
            setTextColor(colorTextWhite)
            textSize = 16f
            setTypeface(null, Typeface.BOLD)
            setPaddingDp(8, 6, 0, 14)
        }
        container.addView(tvSection)
        val batchNotes = listOfNotNull(batchPageNote,
            if (batchSkipped > 0)
                "⚠️ $batchSkipped baris batch voucher belum terbaca dan tidak ditampilkan."
            else null)
        if (batchNotes.isNotEmpty()) container.addView(TextView(ctx).apply {
            text = batchNotes.joinToString("\n")
            setTextColor(colorYellow); textSize = 12f
            setTypeface(null, Typeface.BOLD); setPaddingDp(8, 0, 8, 12)
        })

        if (batchesList.isEmpty()) {
            renderEmptyState(
                if (batchSkipped > 0)
                    "⚠️ Semua baris batch voucher belum terbaca ($batchSkipped baris rusak) — ini BUKAN berarti belum ada batch. Tarik untuk muat ulang."
                else "Belum ada batch voucher yang dicetak. Tekan tombol \"➕ Buat Voucher\" di atas untuk memulai.")
            return
        }

        // List Batches
        for (batch in batchesList) {
            val batchId = net.gobes.billing.util.JsonRows.strictId(batch, "batch_id")
                ?: net.gobes.billing.util.JsonRows.strictId(batch, "id") ?: 0
            val profileName = net.gobes.billing.util.JsonRows.clean(batch, "profile_name")
                .ifBlank { "profil belum terbaca" }
            val priceFormatted = AdminCrud.moneyText(batch, "price", fmt)
            val validity = net.gobes.billing.util.JsonRows.clean(batch, "validity")
                .ifBlank { "masa aktif belum terbaca" }
            val totalCount = net.gobes.billing.util.JsonRows.strictCount(batch, "total_count")
            val batchSoldCount = net.gobes.billing.util.JsonRows.strictCount(batch, "sold_count")
            // Seller pemilik batch (Imam 2026-12-28): tampil di kartu,
            // kosong = Stok admin, tidak ditebak dari pembuat.
            val batchSeller = net.gobes.billing.util.JsonRows.clean(batch, "sellerName")
                .ifBlank { net.gobes.billing.util.JsonRows.clean(batch, "seller_name") }
                .ifBlank { net.gobes.billing.util.JsonRows.clean(batch, "seller") }
            val batchRemaining = net.gobes.billing.util.JsonRows.strictCount(batch, "remaining_count")
                ?: if (totalCount != null && batchSoldCount != null)
                    maxOf(0, totalCount - batchSoldCount) else null
            val createdAt = net.gobes.billing.util.JsonRows.clean(batch, "created_at")
            // Status batch wajib tampil; aksi cetak/salin hanya
            // siap/sebagian, hapus tidak saat sedang sinkron.
            val batchStatus = net.gobes.billing.util.JsonRows.clean(batch, "status").lowercase()
            val batchStatusLabel = when (batchStatus) {
                "creating", "pending", "processing" -> "sedang sinkron ke MikroTik"
                "completed", "ready", "success", "done" -> "siap"
                "partial" -> "sebagian berhasil"
                "failed" -> "gagal"
                else -> "status belum terbaca"
            }
            val batchPrintable = batchId > 0 && batchStatus in
                setOf("completed", "ready", "success", "done", "partial")

            val card = CardView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    setMarginsDp(0, 0, 0, 18)
                }
                radius = dpPxF(20f)
                cardElevation = dpPxF(3f)
                setCardBackgroundColor(colorCardDark)
            }

            val cardLayout = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPaddingDp(24, 20, 24, 20)
            }

            // Top Row: Profile Name & Batch ID Badge
            val topRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }

            val tvProfile = TextView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = "🎟️ $profileName"
                setTextColor(colorTextWhite)
                textSize = 15.5f
                setTypeface(null, Typeface.BOLD)
            }

            val batchBadgeDrawable = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpPxF(14f)
                setColor(Color.parseColor("#2238BDF8"))
            }

            val tvBatchBadge = TextView(ctx).apply {
                text = if (batchId > 0) "Batch #$batchId" else "Batch belum terbaca"
                setTextColor(colorAccent)
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setPaddingDp(16, 6, 16, 6)
                background = batchBadgeDrawable
            }

            topRow.addView(tvProfile)
            topRow.addView(tvBatchBadge)
            cardLayout.addView(topRow)

            // Price & Validity Row
            val priceRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPaddingDp(0, 8, 0, 8)
            }

            val tvPrice = TextView(ctx).apply {
                text = priceFormatted
                setTextColor(colorGreen)
                textSize = 16f
                setTypeface(null, Typeface.BOLD)
            }

            val tvValidity = TextView(ctx).apply {
                text = " • ⏱️ $validity"
                setTextColor(colorTextMuted)
                textSize = 12f
                setPaddingDp(4, 0, 0, 0)
            }

            priceRow.addView(tvPrice)
            priceRow.addView(tvValidity)
            cardLayout.addView(priceRow)

            // Progress Bar
            val percent = if (totalCount != null && batchSoldCount != null &&
                totalCount > 0 && batchSoldCount <= totalCount)
                ((batchSoldCount.toDouble() / totalCount) * 100).toInt() else null
            val tvProgress = TextView(ctx).apply {
                text = "Seller: " + batchSeller.ifBlank { "Stok admin" } + "\n" +
                    "Status batch: $batchStatusLabel\n" +
                    if (percent != null) "Terpakai: $batchSoldCount dari $totalCount voucher • Sisa ${batchRemaining ?: "?"} ($percent%)"
                    else "Terpakai: belum terbaca"
                setTextColor(colorTextMuted)
                textSize = 11.5f
            }
            cardLayout.addView(tvProgress)
            cardLayout.addView(createProgressBar(ctx, percent, colorGreen))

            // Footer Created At
            val tvDate = TextView(ctx).apply {
                text = "📅 Dibuat: " + net.gobes.billing.util.formatTanggalId(createdAt)
                setTextColor(colorTextMuted)
                textSize = 11f
                setPaddingDp(0, 2, 0, 12)
            }
            cardLayout.addView(tvDate)

            // ACTION BUTTONS ROW (Print A4, Bluetooth Thermal, Copy, Delete)
            val actionRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPaddingDp(0, 4, 0, 0)
            }

            // 1. Button Cetak / PDF A4
            val btnPrintA4 = Button(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    setMarginsDp(0, 0, 6, 0)
                }
                text = if (batchId > 0) "📄 PDF A4" else "📄 PDF A4 (ID belum terbaca)"
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setTextColor(colorTextWhite)
                background = GradientDrawable().apply {
                    cornerRadius = dpPxF(14f)
                    setColor(Color.parseColor("#2563EB"))
                }
                isEnabled = batchPrintable
                setOnClickListener {
                    if (batchPrintable) printBatchA4(batchId)
                    else Toast.makeText(ctx, "Batch $batchStatusLabel; cetak A4 belum aman.", Toast.LENGTH_LONG).show()
                }
            }

            // 2. Button Cetak Bluetooth Bersambung
            val btnPrintThermal = Button(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    setMarginsDp(3, 0, 3, 0)
                }
                text = if (batchId > 0) "🖨️ Thermal" else "🖨️ Thermal (ID belum terbaca)"
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setTextColor(colorTextWhite)
                background = GradientDrawable().apply {
                    cornerRadius = dpPxF(14f)
                    setColor(Color.parseColor("#059669"))
                }
                isEnabled = batchPrintable
                setOnClickListener {
                    if (batchPrintable) showPrintBatchThermalDialog(batchId, profileName, priceFormatted, validity)
                    else Toast.makeText(ctx, "Batch $batchStatusLabel; cetak thermal belum aman.", Toast.LENGTH_LONG).show()
                }
            }

            // 3. Button Salin Kode
            val btnCopy = Button(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 0.8f).apply {
                    setMarginsDp(3, 0, 3, 0)
                }
                text = if (batchId > 0) "📋 Salin" else "📋 Salin (ID belum terbaca)"
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setTextColor(colorTextWhite)
                background = GradientDrawable().apply {
                    cornerRadius = dpPxF(14f)
                    setColor(Color.parseColor("#475569"))
                }
                isEnabled = batchPrintable
                setOnClickListener {
                    if (batchPrintable) copyBatchCodes(batchId)
                    else Toast.makeText(ctx, "Batch $batchStatusLabel; salin kode belum aman.", Toast.LENGTH_LONG).show()
                }
            }

            // 4. Button Hapus Batch
            val btnDelete = Button(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 0.7f).apply {
                    setMarginsDp(6, 0, 0, 0)
                }
                text = if (batchId > 0) "🗑️ Hapus" else "🗑️ Hapus (ID belum terbaca)"
                textSize = 13f
                setTextColor(colorRed)
                background = GradientDrawable().apply {
                    cornerRadius = dpPxF(14f)
                    setColor(Color.parseColor("#25EF4444"))
                }
                isEnabled = batchId > 0 && batchStatus !in
                    setOf("creating", "pending", "processing")
                setOnClickListener {
                    if (batchId > 0) confirmDeleteBatch(batchId, profileName,
                        net.gobes.billing.util.JsonRows.strictCount(batch, "used_count") ?: batchSoldCount ?: 0,
                        net.gobes.billing.util.JsonRows.strictCount(batch, "receivable_due") ?: 0)
                }
            }

            actionRow.addView(btnPrintA4)
            actionRow.addView(btnPrintThermal)
            actionRow.addView(btnCopy)
            // Hapus batch voucher khusus Admin, bukan Kasir.
            if (!net.gobes.billing.util.RoleGuard.isCashier()) actionRow.addView(btnDelete)
            cardLayout.addView(actionRow)

            card.addView(cardLayout)
            container.addView(card)
        }
    }

    // ─── CREATE VOUCHER DIALOG (SINGLE & BATCH) ─────────────────────────────
    private fun showCreateVoucherDialog() {
        if (net.gobes.billing.util.RoleGuard.isCashier()) {
            Toast.makeText(context,
                "Kasir hanya melihat stok voucher; membuat voucher khusus admin.",
                Toast.LENGTH_LONG).show()
            return
        }
        val ctx = context ?: return
        val optSeq = ++optionsSeq

        val loadingDialog = AlertDialog.Builder(ctx)
            .setMessage("Mengambil profil MikroTik...")
            .setCancelable(false)
            .create()
        loadingDialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(loadingDialog);
        }
        loadingDialog.show()

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/vouchers/options"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder()
                        .url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (e: Exception) {
                    null
                }
            }

            loadingDialog.dismiss()
            if (optSeq != optionsSeq || view == null) return@launch

            if (responseStr == null) {
                Toast.makeText(ctx, "Gagal mengambil data dari server", Toast.LENGTH_SHORT).show()
                return@launch
            }

            try {
                val json = JSONObject(responseStr)
                val data = if (net.gobes.billing.util.JsonRows.successTrue(json))
                    json.optJSONObject("data") else null
                if (data == null) {
                    Toast.makeText(ctx, "Respon server tidak valid/belum terbaca. Muat ulang dulu.", Toast.LENGTH_SHORT).show()
                    return@launch
                }

                // Elemen non-objek dibuang di sumber agar indeks
                // spinner profile/router/seller tetap sejajar dengan
                // data yang dipilih (tidak salah router/seller).
                fun onlyObjects(arr: org.json.JSONArray?, label: String): org.json.JSONArray {
                    val (rows, skipped) = AdminCrud.objects(arr)
                    AdminCrud.warnSkipped(ctx, skipped, label)
                    return org.json.JSONArray(rows)
                }
                cachedRouters = onlyObjects(data.optJSONArray("routers"), "router")
                cachedSellers = onlyObjects(
                    data.optJSONArray("sellers") ?: data.optJSONArray("agents"), "seller")
                if (cachedSellers.length() == 0) {
                    // Options server tidak mengirim sellers; ambil dari
                    // endpoint agents (seller aktif saja) agar spinner
                    // tidak kosong selain "Tanpa seller".
                    cachedSellers = withContext(Dispatchers.IO) {
                        try {
                            val req = Request.Builder()
                                .url("${getBaseUrl()}/api/customer/app/admin/agents")
                                .addHeader("Authorization", "Bearer ${getToken()}")
                                .build()
                            httpClient().newCall(req).execute().use { resp ->
                                val body = resp.body?.string()
                                if (!resp.isSuccessful || body.isNullOrBlank()) JSONArray()
                                else {
                                    val all = JSONObject(body).optJSONArray("data")
                                        ?: JSONArray()
                                    val active = JSONArray()
                                    for (i in 0 until all.length()) {
                                        val a = all.optJSONObject(i) ?: continue
                                        // Hanya seller yang TERBUKTI aktif;
                                        // status hilang/rusak tidak dipilih.
                                        val on = net.gobes.billing.util.JsonRows.activeFlag(a) == true
                                        if (on) active.put(a)
                                    }
                                    active
                                }
                            }
                        } catch (_: Exception) { JSONArray() }
                    }
                }
                cachedProfiles = onlyObjects(data.optJSONArray("profiles"), "profil hotspot")
                cachedCompanyName = cleanServer(data, "companyName")
                cachedCompanyPhone = cleanServer(data, "companyPhone")
                cachedHotspotDns = cleanServer(data, "hotspotDns")
                    .let { if (it.equals("wifi.id", true)) "" else it }
                cachedDefaultComment = cleanServer(data, "defaultComment")

                if (cachedProfiles.length() == 0) {
                    Toast.makeText(ctx, if (data.optJSONArray("profiles") == null)
                        "Daftar profil hotspot belum terbaca dari server. Muat ulang dulu."
                        else "Tidak ada Profil Pengguna Hotspot di MikroTik", Toast.LENGTH_LONG).show()
                    return@launch
                }

                renderCreateVoucherModal()
            } catch (_: Exception) {
                Toast.makeText(ctx, "Data voucher belum terbaca dari server. Tarik untuk muat ulang.", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun renderCreateVoucherModal() {
        if (net.gobes.billing.util.RoleGuard.isCashier()) return
        val ctx = context ?: return

        val scroll = ScrollView(ctx).apply {
            setPaddingDp(24, 20, 24, 16)
        }
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
        }
        scroll.addView(layout)

        // Containers for Single vs Batch
        val singleContainer = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
        }
        val batchContainer = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
        }

        // Mode Switch (Single vs Batch) Segmented Tabs
        layout.addView(createFieldLabel(ctx, "Tipe Pembuatan Voucher:"))

        var isBatchMode = false

        val tabModeContainer = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 4, 0, 14)
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpPxF(16f)
                setColor(Color.parseColor("#0F172A"))
                setStroke(dpPx(2), Color.parseColor("#334155"))
            }
            setPaddingDp(6, 6, 6, 6)
        }

        val btnTabSingle = TextView(ctx).apply {
            text = "🎯 Satuan (1 Voucher)"
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPaddingDp(16, 22, 16, 22)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

        val btnTabBatch = TextView(ctx).apply {
            text = "📦 Banyak (Batch)"
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPaddingDp(16, 22, 16, 22)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

        fun updateModeTabs() {
            if (!isBatchMode) {
                btnTabSingle.setTextColor(Color.WHITE)
                btnTabSingle.background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpPxF(12f)
                    setColor(Color.parseColor("#2563EB"))
                }
                btnTabBatch.setTextColor(Color.parseColor("#94A3B8"))
                btnTabBatch.background = null

                singleContainer.visibility = View.VISIBLE
                batchContainer.visibility = View.GONE
            } else {
                btnTabBatch.setTextColor(Color.WHITE)
                btnTabBatch.background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpPxF(12f)
                    setColor(Color.parseColor("#2563EB"))
                }
                btnTabSingle.setTextColor(Color.parseColor("#94A3B8"))
                btnTabSingle.background = null

                singleContainer.visibility = View.GONE
                batchContainer.visibility = View.VISIBLE
            }
        }

        btnTabSingle.setOnClickListener {
            if (isBatchMode) {
                isBatchMode = false
                updateModeTabs()
            }
        }

        btnTabBatch.setOnClickListener {
            if (!isBatchMode) {
                isBatchMode = true
                updateModeTabs()
            }
        }

        tabModeContainer.addView(btnTabSingle)
        tabModeContainer.addView(btnTabBatch)
        layout.addView(tabModeContainer)
        updateModeTabs()

        // Profile MikroTik Selector
        layout.addView(createFieldLabel(ctx, "Pilih Profil Hotspot (MikroTik):"))

        val profileNames = mutableListOf<String>()
        for (i in 0 until cachedProfiles.length()) {
            val p = cachedProfiles.optJSONObject(i)
            val name = cleanServer(p, "name").ifBlank { "profil belum terbaca" }
            val price = p?.let { AdminCrud.moneyOrNull(it, "price") }
            val valText = validityText(p)
            val priceStr = if (price != null && price > 0) " - Rp " + NumberFormat.getNumberInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(price) else ""
            val durStr = if (valText.isNotEmpty()) " ($valText)" else ""
            profileNames.add("$name$priceStr$durStr")
        }

        val spProfile = Spinner(ctx).apply {
            background = createInputBackground()
            setPaddingDp(16, 16, 16, 16)
            adapter = createDarkSpinnerAdapter(ctx, profileNames)
        }
        layout.addView(spProfile)

        // Router Tujuan: default MikroTik Voucher, TIDAK diam-diam PPPoE.
        layout.addView(createFieldLabel(ctx, "Router Tujuan:"))
        val routerNames = mutableListOf<String>()
        var defaultRouterIdx = 0
        for (i in 0 until cachedRouters.length()) {
            val r = cachedRouters.optJSONObject(i)
            val rName = net.gobes.billing.data.pref.SessionManager.cleanDisplayName(
                cleanServer(r, "name")).ifBlank { "Router ${net.gobes.billing.util.JsonRows.strictId(r, "id") ?: "belum terbaca"}" }
            val rRole = listOf("role", "type", "kind", "purpose")
                .firstNotNullOfOrNull { k -> cleanServer(r, k).takeIf { it.isNotBlank() } } ?: ""
            val rRoleLabel = when (rRole.lowercase()) {
                "voucher", "hotspot" -> "Router Voucher"
                "pppoe" -> "Router PPPoE"
                "" -> ""
                else -> "peran router belum terbaca"
            }
            routerNames.add(if (rRoleLabel.isNotBlank()) "$rName ($rRoleLabel)" else rName)
            val hay = (rName + " " + rRole).lowercase()
            if (hay.contains("voucher") || hay.contains("hotspot")) defaultRouterIdx = routerNames.lastIndex
        }
        if (routerNames.isEmpty()) routerNames.add("Router belum terbaca")
        val spRouter = Spinner(ctx).apply {
            background = createInputBackground()
            setPaddingDp(16, 16, 16, 16)
            adapter = createDarkSpinnerAdapter(ctx, routerNames)
            setSelection(defaultRouterIdx)
        }
        layout.addView(spRouter)
        fun selectedRouterId(): Int =
            net.gobes.billing.util.JsonRows.strictId(cachedRouters.optJSONObject(spRouter.selectedItemPosition), "id") ?: 0

        // Seller pemilik batch (omzet seller): kosong = admin sendiri.
        layout.addView(createFieldLabel(ctx, "Seller:"))
        val sellerNames = mutableListOf("Tanpa seller (admin)")
        for (i in 0 until cachedSellers.length()) {
            val a = cachedSellers.optJSONObject(i)
            sellerNames.add(
                net.gobes.billing.data.pref.SessionManager.cleanDisplayName(
                    cleanServer(a, "name").ifBlank { cleanServer(a, "username") })
                    .ifBlank { "Seller ${net.gobes.billing.util.JsonRows.strictId(a, "id") ?: "belum terbaca"}" })
        }
        val spSeller = Spinner(ctx).apply {
            background = createInputBackground()
            setPaddingDp(16, 16, 16, 16)
            adapter = createDarkSpinnerAdapter(ctx, sellerNames)
            setSelection(0)
        }
        layout.addView(spSeller)
        fun selectedSellerId(): Int {
            val idx = spSeller.selectedItemPosition - 1
            return if (idx >= 0) net.gobes.billing.util.JsonRows.strictId(cachedSellers.optJSONObject(idx), "id") ?: 0 else 0
        }

        // Price & Validity inputs
        layout.addView(createFieldLabel(ctx, "Harga Jual (Rp):"))

        val etPrice = EditText(ctx).apply {
            background = createInputBackground()
            setTextColor(colorTextWhite)
            inputType = InputType.TYPE_CLASS_NUMBER
            setPaddingDp(24, 20, 24, 20)
            hint = "Contoh: 5000"
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 13.5f
        }
        layout.addView(etPrice)

        layout.addView(createFieldLabel(ctx, "Alasan Harga Beda Paket:"))
        val etPriceOverrideReason = EditText(ctx).apply {
            background = createInputBackground()
            setTextColor(colorTextWhite)
            setPaddingDp(24, 20, 24, 20)
            hint = "Wajib bila harga diubah dari harga paket"
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 13.5f
        }
        layout.addView(etPriceOverrideReason)

        layout.addView(createFieldLabel(ctx, "Masa Aktif / Limit Waktu (Contoh: 2h, 1d, 30d):"))

        val etValidity = EditText(ctx).apply {
            background = createInputBackground()
            setTextColor(colorTextWhite)
            setPaddingDp(24, 20, 24, 20)
            hint = "Contoh: 1d atau 2h"
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 13.5f
        }
        layout.addView(etValidity)

        // Comment MikroTik
        layout.addView(createFieldLabel(ctx, "Komentar MikroTik (Comment):"))

        val etComment = EditText(ctx).apply {
            background = createInputBackground()
            setTextColor(colorTextWhite)
            setPaddingDp(24, 20, 24, 20)
            setText(cachedDefaultComment)
            hint = "Contoh: vc-admin-12.09.26"
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 13.5f
        }
        layout.addView(etComment)

        // Listener to auto-fill price and validity when profile changed
        spProfile.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                if (position in 0 until cachedProfiles.length()) {
                    val p = cachedProfiles.optJSONObject(position) ?: return
                    val pr = AdminCrud.moneyOrNull(p, "price")
                    val valText = validityText(p)
                    if (pr != null && pr > 0) etPrice.setText(pr.toInt().toString()) else etPrice.setText("")
                    if (valText.isNotEmpty()) etValidity.setText(valText)
                }
            }
            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }

        // ── POPULATE SINGLE MODE FIELDS ─────────────────────────────
        singleContainer.addView(createFieldLabel(ctx, "Metode Kode Voucher:"))

        var isSingleManual = false

        val tabSingleMethod = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 4, 0, 10)
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpPxF(14f)
                setColor(Color.parseColor("#0F172A"))
                setStroke(dpPx(2), Color.parseColor("#334155"))
            }
            setPaddingDp(5, 5, 5, 5)
        }

        val btnTabAuto = TextView(ctx).apply {
            text = "⚡ Otomatis"
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPaddingDp(12, 18, 12, 18)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

        val btnTabManual = TextView(ctx).apply {
            text = "✏️ Manual (Pengguna & Kata sandi)"
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPaddingDp(12, 18, 12, 18)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

        // Manual Fields
        val manualContainer = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
        }

        val tvUserLabel = createFieldLabel(ctx, "Nama pengguna / Kode Voucher:")
        val etUser = EditText(ctx).apply {
            background = createInputBackground()
            setTextColor(colorTextWhite)
            setPaddingDp(24, 20, 24, 20)
            hint = "Masukkan nama pengguna voucher"
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 13.5f
        }
        val tvPassLabel = createFieldLabel(ctx, "Kata sandi (Opsional, kosongkan jika = nama pengguna):")
        val etPass = EditText(ctx).apply {
            background = createInputBackground()
            setTextColor(colorTextWhite)
            setPaddingDp(24, 20, 24, 20)
            hint = "Sama dengan nama pengguna jika kosong"
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 13.5f
        }
        manualContainer.addView(tvUserLabel)
        manualContainer.addView(etUser)
        manualContainer.addView(tvPassLabel)
        manualContainer.addView(etPass)

        fun updateSingleMethodTabs() {
            if (!isSingleManual) {
                btnTabAuto.setTextColor(Color.WHITE)
                btnTabAuto.background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpPxF(10f)
                    setColor(Color.parseColor("#0284C7"))
                }
                btnTabManual.setTextColor(Color.parseColor("#94A3B8"))
                btnTabManual.background = null
                manualContainer.visibility = View.GONE
            } else {
                btnTabManual.setTextColor(Color.WHITE)
                btnTabManual.background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpPxF(10f)
                    setColor(Color.parseColor("#0284C7"))
                }
                btnTabAuto.setTextColor(Color.parseColor("#94A3B8"))
                btnTabAuto.background = null
                manualContainer.visibility = View.VISIBLE
            }
        }

        btnTabAuto.setOnClickListener {
            if (isSingleManual) {
                isSingleManual = false
                updateSingleMethodTabs()
            }
        }

        btnTabManual.setOnClickListener {
            if (!isSingleManual) {
                isSingleManual = true
                updateSingleMethodTabs()
            }
        }

        tabSingleMethod.addView(btnTabAuto)
        tabSingleMethod.addView(btnTabManual)
        singleContainer.addView(tabSingleMethod)
        updateSingleMethodTabs()

        singleContainer.addView(manualContainer)

        // Buyer Phone (for WhatsApp)
        val tvBuyerPhone = createFieldLabel(ctx, "No. WhatsApp Pembeli (Opsional untuk kirim WA):")
        val etBuyerPhone = EditText(ctx).apply {
            background = createInputBackground()
            setTextColor(colorTextWhite)
            inputType = InputType.TYPE_CLASS_PHONE
            setPaddingDp(24, 20, 24, 20)
            hint = "Contoh: 081234567890"
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 13.5f
        }
        singleContainer.addView(tvBuyerPhone)
        singleContainer.addView(etBuyerPhone)

        layout.addView(singleContainer)

        // ── POPULATE BATCH MODE FIELDS ──────────────────────────────
        val tvQtyLabel = createFieldLabel(ctx, "Jumlah Voucher:")
        val etQty = EditText(ctx).apply {
            background = createInputBackground()
            setTextColor(colorTextWhite)
            inputType = InputType.TYPE_CLASS_NUMBER
            setPaddingDp(24, 20, 24, 20)
            setText("32")
            textSize = 13.5f
        }
        batchContainer.addView(tvQtyLabel)
        batchContainer.addView(etQty)

        val tvPrefixLabel = createFieldLabel(ctx, "Prefix Kode (Opsional):")
        val etPrefix = EditText(ctx).apply {
            background = createInputBackground()
            setTextColor(colorTextWhite)
            setPaddingDp(24, 20, 24, 20)
            hint = "Contoh: VC"
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 13.5f
        }
        batchContainer.addView(tvPrefixLabel)
        batchContainer.addView(etPrefix)

        val tvCodeLenLabel = createFieldLabel(ctx, "Panjang Karakter Kode:")
        val spCodeLen = Spinner(ctx).apply {
            background = createInputBackground()
            setPaddingDp(16, 16, 16, 16)
            adapter = createDarkSpinnerAdapter(ctx, listOf("4 Karakter", "5 Karakter", "6 Karakter", "7 Karakter", "8 Karakter", "9 Karakter", "10 Karakter", "11 Karakter", "12 Karakter"))
            setSelection(2) // 6 karakter default Imam
        }
        batchContainer.addView(tvCodeLenLabel)
        batchContainer.addView(spCodeLen)

        val tvCharsetLabel = createFieldLabel(ctx, "Kombinasi Karakter:")
        val spCharset = Spinner(ctx).apply {
            background = createInputBackground()
            setPaddingDp(16, 16, 16, 16)
            adapter = createDarkSpinnerAdapter(ctx, listOf("Angka Saja (123456)", "Huruf Kecil & Angka (ab12cd)", "Huruf Besar & Angka (AB12CD)"))
            setSelection(1) // Default Imam: Huruf & Angka
        }
        batchContainer.addView(tvCharsetLabel)
        batchContainer.addView(spCharset)

        val tvBatchMode = createFieldLabel(ctx, "Format Masuk:")
        val spMode = Spinner(ctx).apply {
            background = createInputBackground()
            setPaddingDp(16, 16, 16, 16)
            adapter = createDarkSpinnerAdapter(ctx, listOf("Nama pengguna = Kata sandi (Voucher)", "Nama pengguna & Kata sandi Berbeda (Anggota)"))
            setSelection(0)
        }
        batchContainer.addView(tvBatchMode)
        batchContainer.addView(spMode)

        layout.addView(batchContainer)

        // Trigger initial profile selection filling
        if (cachedProfiles.length() > 0) {
            val p0 = cachedProfiles.optJSONObject(0) ?: org.json.JSONObject()
            val pr = AdminCrud.moneyOrNull(p0, "price")
            val vt = validityText(p0)
            if (pr != null && pr > 0) etPrice.setText(pr.toInt().toString()) else etPrice.setText("")
            if (vt.isNotEmpty()) etValidity.setText(vt)
        }

        // Kunci idempotency STABIL per dialog (satuan & batch
        // terpisah): retry/timeout dialog yang sama memakai kunci
        // yang sama, voucher tidak dobel. Dialog menunggu hasil:
        // tidak ditutup sebelum server menjawab.
        val singleScope = "voucher-single"
        val batchScope = "voucher-batch"
        val dialog = AlertDialog.Builder(ctx)
            .setCustomTitle(createCustomDialogHeader(ctx, "➕ Buat Voucher Hotspot"))
            .setView(scroll)
            .setPositiveButton("Simpan & Buat", null)
            .setNegativeButton("Batal", null)
            .create()

        dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
            styleDialog(dialog, positiveColor = colorAccent, negativeColor = colorTextMuted)
            val btnPositive = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            val btnNegative = dialog.getButton(AlertDialog.BUTTON_NEGATIVE)
            btnPositive.setOnClickListener {
                val selProfileIdx = spProfile.selectedItemPosition
                if (selProfileIdx < 0 || selProfileIdx >= cachedProfiles.length()) {
                    Toast.makeText(ctx, "Pilih profil terlebih dahulu", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                val selectedProfile = cleanServer(
                    cachedProfiles.optJSONObject(selProfileIdx), "name")
                if (selectedProfile.isBlank()) {
                    Toast.makeText(ctx, "Profil belum terbaca. Muat ulang daftar profil dulu.", Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                val priceVal = etPrice.text.toString().trim().toDoubleOrNull() ?: 0.0
                val validityVal = etValidity.text.toString().trim()
                val priceOverrideReason =
                    etPriceOverrideReason.text.toString().trim()
                val profilePrice = AdminCrud.moneyOrNull(
                    cachedProfiles.optJSONObject(selProfileIdx), "price")
                if (!net.gobes.billing.util.RoleGuard.isCashier() &&
                    profilePrice != null && profilePrice > 0 &&
                    priceVal != profilePrice &&
                    priceOverrideReason.length < 3) {
                    Toast.makeText(ctx,
                        "Harga berbeda dari harga paket; alasan harga beda paket wajib diisi.",
                        Toast.LENGTH_LONG).show()
                    etPriceOverrideReason.requestFocus()
                    return@setOnClickListener
                }

                if (!isBatchMode) {
                    // Single voucher creation
                    val u = if (isSingleManual) etUser.text.toString().trim() else ""
                    val p = if (isSingleManual) etPass.text.toString().trim() else ""
                    val buyerPhone = etBuyerPhone.text.toString().trim()

                    if (isSingleManual && u.isEmpty()) {
                        Toast.makeText(ctx, "Nama pengguna manual wajib diisi", Toast.LENGTH_SHORT).show()
                        return@setOnClickListener
                    }

                    val commentVal = etComment.text.toString().trim()
                    // Dialog tunggu hasil: kunci tombol+isian,
                    // tidak bisa ditutup selama proses. Gagal =
                    // dialog tetap, isian terkunci, coba lagi
                    // memakai kunci idempotency yang sama.
                    val singleIdempotencyKey = net.gobes.billing.util.PendingSubmit.keyFor(
                        singleScope,
                        "$selectedProfile:$priceVal:$priceOverrideReason:$validityVal:$u:$p:$buyerPhone:$commentVal:${selectedRouterId()}:${selectedSellerId()}",
                        "apk-voucher-single-")
                    if (singleIdempotencyKey == null) {
                        Toast.makeText(ctx, net.gobes.billing.util.PendingSubmit.BLOCKED_HINT,
                            Toast.LENGTH_LONG).show()
                        return@setOnClickListener
                    }
                    dialog.setCancelable(false)
                    dialog.setCanceledOnTouchOutside(false)
                    btnPositive.isEnabled = false; btnNegative.isEnabled = false
                    btnPositive.text = "Membuat…"
                    DialogInputs.lock(layout)
                    executeCreateSingleVoucher(selectedProfile, priceVal, validityVal, u, p, buyerPhone, commentVal, selectedRouterId(), selectedSellerId(), singleIdempotencyKey, priceOverrideReason = priceOverrideReason) { outcome ->
                        net.gobes.billing.util.PendingSubmit.clear(singleScope, outcome)
                        if (outcome == SubmitOutcome.SUCCESS) { if (dialog.isShowing) dialog.dismiss() }
                        else {
                            if (outcome == SubmitOutcome.REJECTED) DialogInputs.unlock(layout)
                            dialog.setCancelable(true)
                            dialog.setCanceledOnTouchOutside(true)
                            btnPositive.isEnabled = true; btnNegative.isEnabled = true
                            btnPositive.text = "Coba Lagi"
                        }
                    }
                } else {
                    // Batch voucher creation
                    val qty = etQty.text.toString().trim().toIntOrNull() ?: 0
                    if (qty <= 0) {
                        Toast.makeText(ctx, "Jumlah voucher minimal 1", Toast.LENGTH_SHORT).show()
                        return@setOnClickListener
                    }
                    val prefix = etPrefix.text.toString().trim()
                    val len = spCodeLen.selectedItemPosition + 4 // 4 to 12
                    // Label -> charset server: Angka=numbers,
                    // Huruf Kecil=alphanumeric_lower, Besar=alphanumeric_upper.
                    val charset = when (spCharset.selectedItemPosition) {
                        1 -> "alphanumeric_lower"
                        2 -> "alphanumeric_upper"
                        else -> "numbers"
                    }
                    val mode = if (spMode.selectedItemPosition == 1) "member" else "voucher"
                    val commentVal = etComment.text.toString().trim()

                    val batchIdempotencyKey = net.gobes.billing.util.PendingSubmit.keyFor(
                        batchScope,
                        "$selectedProfile:$qty:$prefix:$len:$charset:$mode:$priceVal:$priceOverrideReason:$validityVal:$commentVal:${selectedRouterId()}:${selectedSellerId()}",
                        "apk-voucher-batch-")
                    if (batchIdempotencyKey == null) {
                        Toast.makeText(ctx, net.gobes.billing.util.PendingSubmit.BLOCKED_HINT,
                            Toast.LENGTH_LONG).show()
                        return@setOnClickListener
                    }
                    dialog.setCancelable(false)
                    dialog.setCanceledOnTouchOutside(false)
                    btnPositive.isEnabled = false; btnNegative.isEnabled = false
                    btnPositive.text = "Membuat…"
                    DialogInputs.lock(layout)
                    executeCreateBatchVouchers(selectedProfile, qty, prefix, len, charset, mode, priceVal, validityVal, commentVal, selectedRouterId(), selectedSellerId(), batchIdempotencyKey, priceOverrideReason = priceOverrideReason) { outcome ->
                        net.gobes.billing.util.PendingSubmit.clear(batchScope, outcome)
                        if (outcome == SubmitOutcome.SUCCESS) { if (dialog.isShowing) dialog.dismiss() }
                        else {
                            if (outcome == SubmitOutcome.REJECTED) DialogInputs.unlock(layout)
                            dialog.setCancelable(true)
                            dialog.setCanceledOnTouchOutside(true)
                            btnPositive.isEnabled = true; btnNegative.isEnabled = true
                            btnPositive.text = "Coba Lagi"
                        }
                    }
                }
            }
        }

        dialog.show()
    }

    /**
     * Dialog konfirmasi 409 server (inti kode lemah / router
     * PPPoE): server BELUM membuat voucher. "Tetap Buat" mengirim
     * ulang isian + kunci idempotency yang SAMA dengan flag
     * konfirmasi; "Batal" tidak membuat apa pun dan membuka lagi
     * isian dialog asal. Tidak pernah dikonfirmasi otomatis.
     */
    private fun showVoucherConfirmDialog(
        title: String,
        message: String,
        onConfirm: () -> Unit,
        onCancel: () -> Unit
    ) {
        val ctx = context ?: run { onCancel(); return }
        val confirmDialog = AlertDialog.Builder(ctx)
            .setCustomTitle(createCustomDialogHeader(ctx, title))
            .setMessage(message)
            .setCancelable(false)
            .setPositiveButton("Tetap Buat") { _, _ -> onConfirm() }
            .setNegativeButton("Batal") { _, _ -> onCancel() }
            .create()
        confirmDialog.setOnShowListener {
            net.gobes.billing.util.ThemeManager.styleDialog(confirmDialog)
            styleDialog(confirmDialog,
                positiveColor = Color.parseColor("#F59E0B"),
                negativeColor = colorTextMuted)
            confirmDialog.findViewById<TextView>(android.R.id.message)
                ?.setTextColor(Color.parseColor("#E2E8F0"))
        }
        confirmDialog.show()
    }

    private fun executeCreateSingleVoucher(
        profile: String,
        price: Double,
        validity: String,
        username: String,
        password: String,
        buyerPhone: String,
        comment: String = "",
        routerId: Int = 0,
        sellerId: Int = 0,
        idempotencyKey: String,
        priceOverrideReason: String = "",
        confirmWeakVoucherCode: Boolean = false,
        confirmWeakVoucherFingerprint: String = "",
        confirmPppoeRouterForRouterId: Int = 0,
        onResult: (SubmitOutcome) -> Unit = {}
    ) {
        val ctx = context ?: run { onResult(SubmitOutcome.REJECTED); return }

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/vouchers/create-single"
            val payload = JSONObject().apply {
                put("profile", profile)
                put("idempotency_key", idempotencyKey)
                if (!net.gobes.billing.util.RoleGuard.isCashier()) {
                    put("price", price)
                    if (priceOverrideReason.isNotBlank()) {
                        put("price_override_reason", priceOverrideReason)
                    }
                    put("validity", validity)
                    if (username.isNotEmpty()) put("username", username)
                    if (password.isNotEmpty()) put("password", password)
                    if (comment.isNotEmpty()) put("comment", comment)
                }
                if (buyerPhone.isNotEmpty()) put("buyerPhone", buyerPhone)
                // Generate otomatis satuan: default 6 karakter angka saja.
                if (username.isEmpty()) {
                    put("codeLength", 6)
                    put("charset", "numbers")
                }
                if (routerId > 0) put("routerId", routerId)
                if (sellerId > 0) put("sellerId", sellerId)
                if (confirmWeakVoucherCode) {
                    put("confirmWeakVoucherCode", true)
                    if (confirmWeakVoucherFingerprint.isNotBlank()) {
                        put("confirmWeakVoucherFingerprint",
                            confirmWeakVoucherFingerprint)
                    }
                }
                if (confirmPppoeRouterForRouterId > 0) {
                    put("confirmPppoeRouter", true)
                    put("confirmPppoeRouterForRouterId",
                        confirmPppoeRouterForRouterId)
                }
            }

            val (httpCode, resultStr) = withContext(Dispatchers.IO) {
                try {
                    val mediaType = "application/json; charset=utf-8".toMediaType()
                    val body = payload.toString().toRequestBody(mediaType)
                    val req = Request.Builder()
                        .url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(body)
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    Pair(resp.code, resp.body?.string())
                } catch (e: Exception) {
                    Pair(null, null)
                }
            }

            if (resultStr != null) {
                try {
                    val json = JSONObject(resultStr)
                    if (httpCode != null &&
                        net.gobes.billing.util.JsonRows.httpSuccess(httpCode, json)) {
                        val vData = json.optJSONObject("data")
                        fun vc(k: String) = net.gobes.billing.util.JsonRows.clean(vData, k)
                        val expectedPrice = price.takeIf { it > 0 && it == Math.floor(it) }?.toLong()
                        val voucherMatches = vData != null &&
                            vc("code").isNotBlank() && vc("password").isNotBlank() &&
                            vc("profile").equals(profile.trim(), true) &&
                            vc("status").equals("completed", true) &&
                            (username.isEmpty() || vc("code") == username) &&
                            (password.isEmpty() || vc("password") == password) &&
                            (net.gobes.billing.util.RoleGuard.isCashier() ||
                                (expectedPrice != null &&
                                    net.gobes.billing.util.JsonRows.strictMoney(vData, "price") == expectedPrice &&
                                    vc("validity").equals(validity.trim(), true))) &&
                            (routerId <= 0 ||
                                net.gobes.billing.util.JsonRows.strictId(vData, "routerId") == routerId) &&
                            (buyerPhone.isEmpty() ||
                                vc("buyerPhone").replace(Regex("[^0-9]"), "")
                                    .endsWith(buyerPhone.replace(Regex("[^0-9]"), "").takeLast(9)))
                        loadVouchers()
                        if (!voucherMatches) {
                            Toast.makeText(ctx,
                                "Voucher dilaporkan berhasil tetapi rinciannya belum terbaca cocok; jangan buat lagi, periksa daftar voucher dulu.",
                                Toast.LENGTH_LONG).show()
                            onResult(SubmitOutcome.UNKNOWN)
                            return@launch
                        }
                        onResult(SubmitOutcome.SUCCESS)
                        showSingleVoucherSuccessDialog(vData!!)
                        return@launch
                    } else if (httpCode == 409 &&
                        cleanServer(json, "code") ==
                            "WEAK_VOUCHER_CODE_CONFIRM_REQUIRED" &&
                        !confirmWeakVoucherCode &&
                        !net.gobes.billing.util.RoleGuard.isCashier()) {
                        // Inti lemah: belum ada voucher. Konfirmasi
                        // eksplisit, kirim ulang kunci yang sama.
                        showVoucherConfirmDialog(
                            "⚠️ Inti Kode Mudah Ditebak",
                            cleanServer(json, "message").ifBlank {
                                "Inti acak kode voucher terlalu pendek " +
                                    "sehingga mudah ditebak."
                            } + "\n\nTetap buat voucher dengan kode " +
                                "yang mudah ditebak ini? Pilih Batal " +
                                "untuk memperpanjang kode (lebih aman). " +
                                "Batal tidak membuat voucher.",
                            onConfirm = {
                                executeCreateSingleVoucher(profile, price,
                                    validity, username, password, buyerPhone,
                                    comment, routerId, sellerId,
                                    idempotencyKey,
                                    priceOverrideReason = priceOverrideReason,
                                    confirmWeakVoucherCode = true,
                                    confirmWeakVoucherFingerprint =
                                        cleanServer(json, "confirmFingerprint"),
                                    confirmPppoeRouterForRouterId =
                                        confirmPppoeRouterForRouterId,
                                    onResult = onResult)
                            },
                            onCancel = { onResult(SubmitOutcome.REJECTED) })
                        return@launch
                    } else if (httpCode == 409 &&
                        cleanServer(json, "code") ==
                            "VOUCHER_ROUTER_CONFIRM_REQUIRED" &&
                        confirmPppoeRouterForRouterId <= 0) {
                        // Router PPPoE/belum teridentifikasi: belum
                        // ada voucher. Kasir tidak boleh mengonfirmasi
                        // (server menolak); admin konfirmasi terikat
                        // routerId persis, kunci yang sama.
                        val confirmRouterId =
                            net.gobes.billing.util.JsonRows.strictId(
                                json, "routerId") ?: routerId
                        if (net.gobes.billing.util.RoleGuard.isCashier() ||
                            confirmRouterId <= 0) {
                            Toast.makeText(ctx,
                                cleanServer(json, "message").ifBlank {
                                    "Tujuan bukan MikroTik Voucher."
                                } + " Voucher tidak dibuat; pilih " +
                                    "MikroTik Voucher sebagai Router Tujuan.",
                                Toast.LENGTH_LONG).show()
                            onResult(SubmitOutcome.REJECTED)
                            return@launch
                        }
                        showVoucherConfirmDialog(
                            "⚠️ Tujuan Bukan MikroTik Voucher",
                            cleanServer(json, "message").ifBlank {
                                "Tujuan terpilih bukan MikroTik Voucher."
                            } + "\n\nTetap buat voucher di router itu? " +
                                "Voucher di sana tidak akan bisa dipakai " +
                                "di jaringan voucher. Batal tidak " +
                                "membuat voucher.",
                            onConfirm = {
                                executeCreateSingleVoucher(profile, price,
                                    validity, username, password, buyerPhone,
                                    comment, routerId, sellerId,
                                    idempotencyKey,
                                    priceOverrideReason = priceOverrideReason,
                                    confirmWeakVoucherCode =
                                        confirmWeakVoucherCode,
                                    confirmWeakVoucherFingerprint =
                                        confirmWeakVoucherFingerprint,
                                    confirmPppoeRouterForRouterId =
                                        confirmRouterId,
                                    onResult = onResult)
                            },
                            onCancel = { onResult(SubmitOutcome.REJECTED) })
                        return@launch
                    } else {
                        val outcome = SubmitOutcomeClassifier.classify(httpCode,
                            net.gobes.billing.util.JsonRows.strictBoolean(json, "success"))
                        Toast.makeText(ctx, cleanServer(json, "message")
                            .ifBlank { "Gagal membuat voucher" } +
                            if (outcome == SubmitOutcome.UNKNOWN) " " + SubmitOutcomeClassifier.UNKNOWN_HINT else "",
                            Toast.LENGTH_LONG).show()
                        onResult(outcome)
                        return@launch
                    }
                } catch (e: Exception) {
                    // Fallthrough
                }
            }

            Toast.makeText(ctx, SubmitOutcomeClassifier.UNKNOWN_HINT, Toast.LENGTH_LONG).show()
            onResult(SubmitOutcome.UNKNOWN)
        }
    }

    private fun showSingleVoucherSuccessDialog(vData: JSONObject) {
        val ctx = context ?: return

        val code = strictCred(vData, "code")
        // Password hilang = belum terbaca, TIDAK ditebak = kode.
        val pass = strictCred(vData, "password")
        val credValid = code.isNotEmpty() && pass.isNotEmpty()
        val profile = cleanServer(vData, "profile").ifBlank { "profil belum terbaca" }
        val priceFormatted = cleanServer(vData, "priceFormatted")
            .ifBlank { "harga belum terbaca" }
        val validity = cleanServer(vData, "validity")
            .ifBlank { "masa aktif belum terbaca" }
        val buyerPhone = cleanServer(vData, "buyerPhone")
        val companyName = cleanServer(vData, "companyName")
            .ifBlank { cachedCompanyName }
            .ifBlank { "nama perusahaan belum terbaca" }
        val companyPhone = cleanServer(vData, "companyPhone")
            .ifBlank { cachedCompanyPhone }
        val hotspotDns = cleanServer(vData, "hotspotDns")
            .ifBlank { cachedHotspotDns }
            .let { if (it.equals("wifi.id", true)) "" else it }

        val isSame = credValid && code == pass

        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 20, 24, 20)
        }

        // Voucher Preview Card
        val previewCard = CardView(ctx).apply {
            radius = dpPxF(16f)
            setCardBackgroundColor(colorCardDark)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 0, 0, 20)
            }
        }

        val cardLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 20, 24, 20)
        }

        val tvComp = TextView(ctx).apply {
            text = "🏢 $companyName"
            setTextColor(colorAccent)
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
        }
        val tvPkg = TextView(ctx).apply {
            text = "Paket: $profile • $priceFormatted"
            setTextColor(colorGreen)
            textSize = 15f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPaddingDp(0, 4, 0, 0)
        }
        val tvVal = TextView(ctx).apply {
            text = "Masa Aktif: $validity"
            setTextColor(colorTextMuted)
            textSize = 12f
            gravity = Gravity.CENTER
            setPaddingDp(0, 2, 0, 12)
        }

        val codeBox = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpPxF(12f)
                setColor(colorCardInner)
            }
            setPaddingDp(20, 16, 20, 16)
        }

        if (isSame) {
            val tvCodePrompt = TextView(ctx).apply {
                text = "KODE LOGIN VOUCHER"
                setTextColor(colorTextMuted)
                textSize = 11f
                gravity = Gravity.CENTER
            }
            val tvCodeVal = TextView(ctx).apply {
                text = code
                setTextColor(colorAccent)
                textSize = 24f
                setTypeface(null, Typeface.BOLD)
                gravity = Gravity.CENTER
                setPaddingDp(0, 4, 0, 0)
            }
            codeBox.addView(tvCodePrompt)
            codeBox.addView(tvCodeVal)
        } else {
            val tvU = TextView(ctx).apply {
                text = "Nama pengguna: $code"
                setTextColor(colorAccent)
                textSize = 17f
                setTypeface(null, Typeface.BOLD)
            }
            val tvP = TextView(ctx).apply {
                text = if (pass.isEmpty()) "Kata sandi: belum terbaca" else "Kata sandi: $pass"
                setTextColor(colorYellow)
                textSize = 17f
                setTypeface(null, Typeface.BOLD)
                setPaddingDp(0, 4, 0, 0)
            }
            codeBox.addView(tvU)
            codeBox.addView(tvP)
        }

        cardLayout.addView(tvComp)
        cardLayout.addView(tvPkg)
        cardLayout.addView(tvVal)
        cardLayout.addView(codeBox)

        val hasDns = hotspotDns.isNotEmpty() && hotspotDns != "wifi.id"
        if (hasDns) {
            val tvLoginUrl = TextView(ctx).apply {
                text = "🌐 Masuk: http://$hotspotDns"
                setTextColor(colorTextMuted)
                textSize = 11.5f
                gravity = Gravity.CENTER
                setPaddingDp(0, 12, 0, 0)
            }
            cardLayout.addView(tvLoginUrl)
        }

        previewCard.addView(cardLayout)
        layout.addView(previewCard)

        // Action Buttons: Print BT & WhatsApp
        val btnPrintBT = Button(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpPx(48)
            ).apply {
                setMarginsDp(0, 0, 0, 10)
            }
            text = "🖨️ Cetak Struk Bluetooth"
            setTextColor(colorTextWhite)
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            background = GradientDrawable().apply {
                cornerRadius = dpPxF(14f)
                setColor(Color.parseColor("#059669"))
            }
            setOnClickListener {
                if (!credValid) {
                    Toast.makeText(ctx, "Kode/kata sandi voucher belum terbaca — cetak dibatalkan agar tidak mencetak kredensial tebakan.", Toast.LENGTH_LONG).show()
                } else printSingleVoucherBT(companyName, profile, code, pass, priceFormatted, validity, companyPhone, hotspotDns)
            }
        }
        layout.addView(btnPrintBT)

        val btnSendWA = Button(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpPx(48)
            ).apply {
                setMarginsDp(0, 0, 0, 10)
            }
            text = if (buyerPhone.isNotEmpty()) "💬 Kirim WhatsApp ($buyerPhone)" else "💬 Kirim via WhatsApp"
            setTextColor(colorTextWhite)
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            background = GradientDrawable().apply {
                cornerRadius = dpPxF(14f)
                setColor(Color.parseColor("#2563EB"))
            }
            setOnClickListener {
                if (!credValid) {
                    Toast.makeText(ctx, "Kode/kata sandi voucher belum terbaca — WA tidak dikirim agar tidak mengirim kredensial tebakan.", Toast.LENGTH_LONG).show()
                } else promptSendWhatsApp(code, pass, profile, validity, priceFormatted, buyerPhone, companyName, hotspotDns, companyPhone,
                    batchId = net.gobes.billing.util.JsonRows.strictId(vData, "batchId") ?: 0,
                    routerId = net.gobes.billing.util.JsonRows.strictId(vData, "routerId") ?: 0)
            }
        }
        layout.addView(btnSendWA)

        val btnCopy = Button(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpPx(48)
            )
            text = "📋 Salin Teks Voucher"
            setTextColor(colorTextWhite)
            textSize = 12f
            background = GradientDrawable().apply {
                cornerRadius = dpPxF(14f)
                setColor(Color.parseColor("#334155"))
            }
            setOnClickListener {
                if (!credValid) {
                    Toast.makeText(ctx, "Kode/kata sandi voucher belum terbaca — tidak disalin agar tidak menyalin kredensial tebakan.", Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                val clip = if (isSame) "Kode: $code | Paket: $profile | Harga: $priceFormatted" else "Pengguna: $code | Kata sandi: $pass | Paket: $profile | Harga: $priceFormatted"
                val clipboard = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                clipboard.setPrimaryClip(ClipData.newPlainText("Voucher", clip))
                Toast.makeText(ctx, "Teks voucher disalin ke clipboard!", Toast.LENGTH_SHORT).show()
            }
        }
        layout.addView(btnCopy)

        val succDialog = AlertDialog.Builder(ctx)
            .setCustomTitle(createCustomDialogHeader(ctx, "🎉 Voucher Berhasil Dibuat!"))
            .setView(layout)
            .setPositiveButton("Selesai", null)
            .create()

        succDialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(succDialog);
            styleDialog(succDialog, positiveColor = colorAccent)
        }
        succDialog.show()
    }

    private fun printSingleVoucherBT(
        companyName: String,
        profile: String,
        code: String,
        pass: String,
        priceFormatted: String,
        validity: String,
        contact: String,
        hotspotDns: String
    ) {
        val ctx = context ?: return
        val printers = BluetoothPrinterHelper.getPairedPrinters()
        if (printers.isEmpty()) {
            Toast.makeText(ctx, "Tidak ada printer bluetooth terpasang di HP ini. Pasangkan terlebih dahulu di Bluetooth Android.", Toast.LENGTH_LONG).show()
            return
        }

        if (printers.size == 1) {
            doPrintSingleVoucher(printers[0].address, false, companyName, profile, code, pass, priceFormatted, validity, contact, hotspotDns)
        } else {
            val names = printers.map { "${it.name} (${it.address})" }.toTypedArray()
            val printerDialog = AlertDialog.Builder(ctx)
                .setCustomTitle(createCustomDialogHeader(ctx, "Pilih Printer Thermal"))
                .setItems(names) { _, which ->
                    doPrintSingleVoucher(printers[which].address, false, companyName, profile, code, pass, priceFormatted, validity, contact, hotspotDns)
                }
                .setNegativeButton("Batal", null)
                .create()

            printerDialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(printerDialog);
                styleDialog(printerDialog)
            }
            printerDialog.show()
        }
    }

    private fun doPrintSingleVoucher(
        deviceAddress: String,
        is80mm: Boolean,
        companyName: String,
        packageName: String,
        voucherCode: String,
        voucherPass: String,
        priceFormatted: String,
        validity: String,
        contact: String,
        hotspotDns: String
    ) {
        val ctx = context ?: return
        Toast.makeText(ctx, "Mencetak voucher ke printer...", Toast.LENGTH_SHORT).show()

        lifecycleScope.launch {
            val res = BluetoothPrinterHelper.printVoucherTicket(
                deviceAddress = deviceAddress,
                is80mm = is80mm,
                companyName = companyName,
                packageName = packageName,
                voucherCode = voucherCode,
                voucherPass = voucherPass,
                priceFormatted = priceFormatted,
                validity = validity,
                contact = contact,
                hotspotDns = hotspotDns
            )
            if (res.isSuccess) {
                Toast.makeText(ctx, "Struk voucher berhasil dicetak!", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(ctx, "Gagal mencetak voucher. Periksa printer Bluetooth lalu coba lagi.", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun executeCreateBatchVouchers(
        profile: String,
        qty: Int,
        prefix: String,
        codeLength: Int,
        charset: String,
        mode: String,
        price: Double,
        validity: String,
        comment: String = "",
        routerId: Int = 0,
        sellerId: Int = 0,
        idempotencyKey: String,
        priceOverrideReason: String = "",
        confirmWeakVoucherCode: Boolean = false,
        confirmWeakVoucherFingerprint: String = "",
        confirmPppoeRouterForRouterId: Int = 0,
        onResult: (SubmitOutcome) -> Unit = {}
    ) {
        val ctx = context ?: run { onResult(SubmitOutcome.REJECTED); return }

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/vouchers/create-batch"
            val payload = JSONObject().apply {
                put("profile", profile)
                put("idempotency_key", idempotencyKey)
                put("qty", qty)
                put("prefix", prefix)
                put("codeLength", codeLength)
                put("charset", charset)
                put("mode", mode)
                put("price", price)
                if (priceOverrideReason.isNotBlank()) {
                    put("price_override_reason", priceOverrideReason)
                }
                put("validity", validity)
                if (comment.isNotEmpty()) put("comment", comment)
                if (routerId > 0) put("routerId", routerId)
                if (sellerId > 0) put("sellerId", sellerId)
                if (confirmWeakVoucherCode) {
                    put("confirmWeakVoucherCode", true)
                    if (confirmWeakVoucherFingerprint.isNotBlank()) {
                        put("confirmWeakVoucherFingerprint",
                            confirmWeakVoucherFingerprint)
                    }
                }
                if (confirmPppoeRouterForRouterId > 0) {
                    put("confirmPppoeRouter", true)
                    put("confirmPppoeRouterForRouterId",
                        confirmPppoeRouterForRouterId)
                }
            }

            val (httpCode, resultStr) = withContext(Dispatchers.IO) {
                try {
                    val mediaType = "application/json; charset=utf-8".toMediaType()
                    val body = payload.toString().toRequestBody(mediaType)
                    val req = Request.Builder()
                        .url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(body)
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    Pair(resp.code, resp.body?.string())
                } catch (e: Exception) {
                    Pair(null, null)
                }
            }

            if (resultStr != null) {
                try {
                    val json = JSONObject(resultStr)
                    if (net.gobes.billing.util.JsonRows.successTrue(json)) {
                        val batchData = json.optJSONObject("data")
                        val newBatchId = net.gobes.billing.util.JsonRows.strictId(batchData, "batchId") ?: 0
                        val newBatchStatus = net.gobes.billing.util.JsonRows.clean(batchData, "status").lowercase()
                        loadVouchers() // Reload list

                        val newBatchStatusLabel = when (newBatchStatus) {
                            "completed", "ready", "success", "done" -> "siap"
                            "partial" -> "sebagian berhasil"
                            "failed" -> "gagal"
                            "creating", "pending", "processing" -> "sedang sinkron ke MikroTik"
                            else -> "status belum terbaca"
                        }
                        val batchSuccessDialog = AlertDialog.Builder(ctx)
                            .setCustomTitle(createCustomDialogHeader(ctx, "Batch Tersimpan — Sinkron MikroTik"))
                            .setMessage("Batch " + (if (newBatchId > 0) "#$newBatchId" else "belum terbaca") +
                                " sebanyak $qty voucher tersimpan" +
                                if (newBatchStatus in setOf("completed", "ready", "success", "done", "partial"))
                                    " dan statusnya $newBatchStatusLabel."
                                else " dan statusnya $newBatchStatusLabel. Periksa status batch (siap / sebagian berhasil / gagal) sebelum mencetak/menjual.")
                            .setPositiveButton(
                                if (newBatchStatus in setOf("completed", "ready", "success", "done", "partial"))
                                    "📄 Cetak A4 PDF" else "Periksa Status Batch") { _, _ ->
                                if (newBatchStatus in setOf("completed", "ready", "success", "done", "partial")) {
                                    if (newBatchId > 0) printBatchA4(newBatchId)
                                } else loadVouchers()
                            }
                            .setNeutralButton("Muat Ulang Daftar") { _, _ -> loadVouchers() }
                            .setNegativeButton("Nanti", null)
                            .create()

                        batchSuccessDialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(batchSuccessDialog);
                            styleDialog(batchSuccessDialog, positiveColor = Color.parseColor("#38BDF8"), neutralColor = Color.parseColor("#4ADE80"), negativeColor = colorTextMuted)
                            batchSuccessDialog.findViewById<TextView>(android.R.id.message)?.setTextColor(Color.parseColor("#E2E8F0"))
                        }
                        onResult(SubmitOutcome.SUCCESS)
                        batchSuccessDialog.show()
                        return@launch
                    } else if (httpCode == 409 &&
                        cleanServer(json, "code") ==
                            "WEAK_VOUCHER_CODE_CONFIRM_REQUIRED" &&
                        !confirmWeakVoucherCode) {
                        showVoucherConfirmDialog(
                            "⚠️ Inti Kode Mudah Ditebak",
                            cleanServer(json, "message").ifBlank {
                                "Inti acak kode voucher terlalu pendek " +
                                    "sehingga mudah ditebak."
                            } + "\n\nTetap buat batch dengan kode yang " +
                                "mudah ditebak ini? Pilih Batal untuk " +
                                "memperpanjang kode atau mengurangi " +
                                "prefix (lebih aman). Batal tidak " +
                                "membuat batch.",
                            onConfirm = {
                                executeCreateBatchVouchers(profile, qty,
                                    prefix, codeLength, charset, mode,
                                    price, validity, comment, routerId,
                                    sellerId, idempotencyKey,
                                    priceOverrideReason = priceOverrideReason,
                                    confirmWeakVoucherCode = true,
                                    confirmWeakVoucherFingerprint =
                                        cleanServer(json, "confirmFingerprint"),
                                    confirmPppoeRouterForRouterId =
                                        confirmPppoeRouterForRouterId,
                                    onResult = onResult)
                            },
                            onCancel = { onResult(SubmitOutcome.REJECTED) })
                        return@launch
                    } else if (httpCode == 409 &&
                        cleanServer(json, "code") ==
                            "VOUCHER_ROUTER_CONFIRM_REQUIRED" &&
                        confirmPppoeRouterForRouterId <= 0) {
                        val confirmRouterId =
                            net.gobes.billing.util.JsonRows.strictId(
                                json, "routerId") ?: routerId
                        if (confirmRouterId <= 0) {
                            Toast.makeText(ctx,
                                cleanServer(json, "message").ifBlank {
                                    "Tujuan bukan MikroTik Voucher."
                                } + " Batch tidak dibuat; pilih " +
                                    "MikroTik Voucher sebagai Router Tujuan.",
                                Toast.LENGTH_LONG).show()
                            onResult(SubmitOutcome.REJECTED)
                            return@launch
                        }
                        showVoucherConfirmDialog(
                            "⚠️ Tujuan Bukan MikroTik Voucher",
                            cleanServer(json, "message").ifBlank {
                                "Tujuan terpilih bukan MikroTik Voucher."
                            } + "\n\nTetap buat batch di router itu? " +
                                "Voucher di sana tidak akan bisa dipakai " +
                                "di jaringan voucher. Batal tidak " +
                                "membuat batch.",
                            onConfirm = {
                                executeCreateBatchVouchers(profile, qty,
                                    prefix, codeLength, charset, mode,
                                    price, validity, comment, routerId,
                                    sellerId, idempotencyKey,
                                    priceOverrideReason = priceOverrideReason,
                                    confirmWeakVoucherCode =
                                        confirmWeakVoucherCode,
                                    confirmWeakVoucherFingerprint =
                                        confirmWeakVoucherFingerprint,
                                    confirmPppoeRouterForRouterId =
                                        confirmRouterId,
                                    onResult = onResult)
                            },
                            onCancel = { onResult(SubmitOutcome.REJECTED) })
                        return@launch
                    } else {
                        val outcome = SubmitOutcomeClassifier.classify(httpCode,
                            net.gobes.billing.util.JsonRows.strictBoolean(json, "success"))
                        Toast.makeText(ctx, cleanServer(json, "message")
                            .ifBlank { "Gagal membuat batch" } +
                            if (outcome == SubmitOutcome.UNKNOWN) " " + SubmitOutcomeClassifier.UNKNOWN_HINT else "",
                            Toast.LENGTH_LONG).show()
                        onResult(outcome)
                        return@launch
                    }
                } catch (e: Exception) {
                    // Fallthrough
                }
            }

            Toast.makeText(ctx, SubmitOutcomeClassifier.UNKNOWN_HINT, Toast.LENGTH_LONG).show()
            onResult(SubmitOutcome.UNKNOWN)
        }
    }

    // ─── PRINT BATCH A4 VIA ANDROID PRINTMANAGER ────────────────────────────
    @SuppressLint("SetJavaScriptEnabled")
    private fun printA4Html(ctx: Context, batchId: Int, html: String) {
        val webView = WebView(ctx)
        webView.settings.javaScriptEnabled = false
        webView.settings.allowFileAccess = false
        webView.settings.allowContentAccess = false
        @Suppress("DEPRECATION")
        webView.settings.allowFileAccessFromFileURLs = false
        @Suppress("DEPRECATION")
        webView.settings.allowUniversalAccessFromFileURLs = false
        webView.settings.mixedContentMode =
            android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
        webView.settings.setSupportMultipleWindows(false)
        try { webView.removeJavascriptInterface("AndroidPrinter") } catch (_: Exception) {}
        android.webkit.CookieManager.getInstance()
            .setAcceptThirdPartyCookies(webView, false)
        var printed = false
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?, request: android.webkit.WebResourceRequest?
            ): Boolean = true

            override fun onPageFinished(view: WebView?, url: String?) {
                if (printed) return
                printed = true
                try {
                    val printManager = ctx.getSystemService(Context.PRINT_SERVICE) as? PrintManager
                    val jobName = "Voucher-Hotspot-Batch-$batchId"
                    val printAdapter = webView.createPrintDocumentAdapter(jobName)
                    val printAttributes = PrintAttributes.Builder()
                        .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                        .build()
                    printManager?.print(jobName, printAdapter, printAttributes)
                } catch (e: Exception) {
                    Toast.makeText(ctx, "Gagal membuka print dialog.", Toast.LENGTH_SHORT).show()
                }
            }
            override fun onReceivedError(view: WebView?,
                request: android.webkit.WebResourceRequest?,
                error: android.webkit.WebResourceError?) {
                Toast.makeText(ctx, "Dokumen A4 gagal dimuat; tidak dicetak.", Toast.LENGTH_LONG).show()
            }
        }
        webView.loadDataWithBaseURL(getBaseUrl() + "/", html,
            "text/html", "UTF-8", null)
    }

    private fun printBatchA4(batchId: Int) {
        val ctx = context ?: return
        // Token tidak boleh di URL cetak; HTML diambil dengan header
        // Authorization lalu dimuat ke WebView untuk dicetak.
        val printUrl = "${getBaseUrl()}/api/customer/app/admin/vouchers/batch/$batchId/print"

        val options = arrayOf("🖨️ Cetak / Simpan PDF A4 (Ala Mikhmon)", "🌐 Buka di Browser HP")
        val a4Dialog = AlertDialog.Builder(ctx)
            .setCustomTitle(createCustomDialogHeader(ctx, "Cetak / Ekspor PDF A4"))
            .setItems(options) { _, which ->
                if (which == 0) {
                    val progress = AlertDialog.Builder(ctx)
                        .setMessage("Menyiapkan dokumen A4...")
                        .setCancelable(false)
                        .create()
                    progress.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(progress);
                    }
                    progress.show()

                    if (batchId <= 0) {
                        progress.dismiss()
                        Toast.makeText(ctx, "ID batch belum terbaca; A4 tidak dicetak.", Toast.LENGTH_LONG).show()
                        return@setItems
                    }
                    lifecycleScope.launch {
                        data class A4Doc(val code: Int?, val html: String?,
                            val batchHeader: String?, val printable: Int?,
                            val skipped: Int?, val contentType: String?)
                        val doc = withContext(Dispatchers.IO) {
                            try {
                                val req = Request.Builder().url(printUrl)
                                    .addHeader("Authorization", "Bearer ${getToken()}")
                                    .build()
                                httpClient().newCall(req).execute().use { resp ->
                                    A4Doc(resp.code, resp.body?.string(),
                                        resp.header("X-Batch-Id"),
                                        resp.header("X-Printable-Count")?.toIntOrNull(),
                                        resp.header("X-Skipped-Count")?.toIntOrNull(),
                                        resp.header("Content-Type"))
                                }
                            } catch (_: Exception) {
                                A4Doc(null, null, null, null, null, null)
                            }
                        }
                        val code = doc.code; val html = doc.html
                        val a4Ok = code != null && code in 200..299 &&
                            !html.isNullOrBlank() &&
                            doc.contentType?.contains("text/html", true) == true &&
                            doc.batchHeader?.toIntOrNull() == batchId &&
                            (doc.printable ?: 0) > 0 && doc.skipped != null &&
                            html.contains("Vouchers #$batchId")
                        if (!a4Ok || html == null) {
                            progress.dismiss()
                            Toast.makeText(ctx,
                                "Dokumen A4 belum terbaca/terverifikasi dari server (HTTP ${code ?: "tidak diketahui"}). Halaman error/masuk tidak dicetak; muat ulang daftar batch.",
                                Toast.LENGTH_LONG).show()
                            return@launch
                        }
                        if ((doc.skipped ?: 0) > 0) {
                            progress.dismiss()
                            val liveCtx = context ?: return@launch
                            AlertDialog.Builder(liveCtx)
                                .setTitle("Sebagian voucher dilewati")
                                .setMessage("${doc.printable} voucher siap dicetak, ${doc.skipped} dilewati (kode/kata sandi/status belum siap). Cetak yang siap saja?")
                                .setPositiveButton("Cetak yang siap") { _, _ ->
                                    printA4Html(liveCtx, batchId, html)
                                }
                                .setNegativeButton("Batal", null)
                                .show()
                                .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                            return@launch
                        }
                        progress.dismiss()
                        printA4Html(ctx, batchId, html)
                    }
                } else {
                    Toast.makeText(ctx, "Cetak batch hanya dari aplikasi agar token tidak masuk URL browser.", Toast.LENGTH_LONG).show()
                }
            }
            .setNegativeButton("Batal", null)
            .create()

        a4Dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(a4Dialog);
            styleDialog(a4Dialog)
        }
        a4Dialog.show()
    }

    // ─── CONTINUOUS THERMAL BLUETOOTH PRINTING FOR BATCH ────────────────────
    private fun showPrintBatchThermalDialog(
        batchId: Int,
        profileName: String,
        priceFormatted: String,
        validity: String
    ) {
        val ctx = context ?: return

        val printers = BluetoothPrinterHelper.getPairedPrinters()
        if (printers.isEmpty()) {
            Toast.makeText(ctx, "Belum ada printer thermal yang terpasang di HP. Pasangkan printer Bluetooth di pengaturan HP Anda terlebih dahulu.", Toast.LENGTH_LONG).show()
            return
        }

        val progress = AlertDialog.Builder(ctx)
            .setMessage("Mengambil data voucher batch #$batchId...")
            .setCancelable(false)
            .create()
        progress.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(progress);
        }
        progress.show()

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/vouchers/batch/$batchId/vouchers"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder()
                        .url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (e: Exception) {
                    null
                }
            }

            progress.dismiss()

            if (responseStr == null) {
                Toast.makeText(ctx, "Gagal memuat data voucher untuk dicetak", Toast.LENGTH_SHORT).show()
                return@launch
            }

            try {
                val json = JSONObject(responseStr)
                if (!net.gobes.billing.util.JsonRows.successTrue(json)) {
                    Toast.makeText(ctx, "Daftar voucher batch ditolak/belum terbaca dari server; tidak dicetak.", Toast.LENGTH_LONG).show()
                    return@launch
                }
                val data = json.optJSONObject("data")
                val vArr = data?.optJSONArray("vouchers") ?: run {
                    Toast.makeText(ctx, "Daftar voucher batch belum terbaca dari server. Ini bukan berarti batch kosong.", Toast.LENGTH_LONG).show()
                    return@launch
                }
                val batchObj = data?.optJSONObject("batch")
                val respBatchId = net.gobes.billing.util.JsonRows.strictId(batchObj, "id")
                    ?: net.gobes.billing.util.JsonRows.strictId(batchObj, "batch_id")
                if (respBatchId != batchId) {
                    Toast.makeText(ctx, "Data batch yang diterima bukan batch ini/belum terbaca; cetak dibatalkan.", Toast.LENGTH_LONG).show()
                    return@launch
                }
                val respPrice = net.gobes.billing.util.JsonRows
                    .strictMoney(batchObj, "price")?.let {
                        NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }.format(it)
                    }
                val respProfile = net.gobes.billing.util.JsonRows.clean(batchObj, "profile_name")
                val respValidity = net.gobes.billing.util.JsonRows.clean(batchObj, "validity")
                val companyName = net.gobes.billing.util.JsonRows.clean(data, "companyName")
                    .ifBlank { cachedCompanyName }
                    .ifBlank { "nama perusahaan belum terbaca" }
                val companyPhone = net.gobes.billing.util.JsonRows.clean(data, "companyPhone")
                    .ifBlank { cachedCompanyPhone }
                // Host dari response batch ini; cache lama tidak
                // dipakai diam-diam bila response kosong.
                val hotspotDns = net.gobes.billing.util.JsonRows.clean(data, "hotspotDns")
                    .let { if (it.equals("wifi.id", true)) "" else it }
                if (hotspotDns.isBlank()) {
                    // QR tanpa host benar bisa scan ke tujuan salah.
                    Toast.makeText(ctx,
                        "Host hotspot belum terbaca: cetak QR dibatalkan agar pindai-masuk tidak salah. Periksa pengaturan hotspot dulu.",
                        Toast.LENGTH_LONG).show()
                    return@launch
                }

                if (vArr.length() == 0) {
                    Toast.makeText(ctx, "Tidak ada voucher pada batch ini", Toast.LENGTH_SHORT).show()
                    return@launch
                }

                val allVouchers = mutableListOf<Pair<String, String>>()
                val unusedVouchers = mutableListOf<Pair<String, String>>()

                val (voucherRows, voucherSkipped) = AdminCrud.objects(vArr)
                AdminCrud.warnSkipped(ctx, voucherSkipped, "voucher batch")
                var credSkipped = 0
                var statusSkipped = 0
                for (v in voucherRows) {
                    val c = strictCred(v, "code")
                    val p = strictCred(v, "password")
                    // Password hilang: voucher dilewati, tidak dicetak
                    // dengan password tebakan = kode.
                    if (c.isEmpty() || p.isEmpty()) { credSkipped++; continue }
                    val st = net.gobes.billing.util.JsonRows.clean(v, "status").lowercase()
                    val usedAt = net.gobes.billing.util.JsonRows.clean(v, "used_at")
                    // Printable hanya status siap dikenal & belum
                    // terpakai; missing/failed/pending/asing disaring.
                    if (st !in setOf("created", "ready", "seen", "unused") ||
                        usedAt.isNotBlank()) { statusSkipped++; continue }
                    val pair = Pair(c, p)
                    if (allVouchers.any { it.first == c }) {
                        credSkipped++; continue
                    }
                    allVouchers.add(pair)
                    unusedVouchers.add(pair)
                }

                if (credSkipped > 0 || statusSkipped > 0) Toast.makeText(ctx,
                    "${credSkipped + statusSkipped} voucher dilewati (kode/kata sandi/status belum siap).",
                    Toast.LENGTH_LONG).show()
                if (allVouchers.isEmpty()) {
                    Toast.makeText(ctx, "Tidak ada voucher berkode+kata sandi lengkap untuk dicetak.", Toast.LENGTH_LONG).show()
                    return@launch
                }
                // Render Print Dialog Options
                val printOptionsLayout = LinearLayout(ctx).apply {
                    orientation = LinearLayout.VERTICAL
                    setPaddingDp(24, 20, 24, 16)
                }

                val printerNames = printers.map { "${it.name} (${it.address})" }
                val spPrinter = Spinner(ctx).apply {
                    background = createInputBackground()
                    setPaddingDp(16, 16, 16, 16)
                    adapter = createDarkSpinnerAdapter(ctx, printerNames)
                }
                printOptionsLayout.addView(createFieldLabel(ctx, "Pilih Printer Bluetooth:"))
                printOptionsLayout.addView(spPrinter)

                val targetOptions = listOf(
                    "Semua Voucher (${allVouchers.size} voucher)",
                    "Hanya Belum Terpakai (${unusedVouchers.size} voucher)",
                    "10 Voucher Pertama",
                    "20 Voucher Pertama"
                )
                val spTarget = Spinner(ctx).apply {
                    background = createInputBackground()
                    setPaddingDp(16, 16, 16, 16)
                    adapter = createDarkSpinnerAdapter(ctx, targetOptions)
                }
                printOptionsLayout.addView(createFieldLabel(ctx, "Voucher yang Dicetak:"))
                printOptionsLayout.addView(spTarget)

                val spPaper = Spinner(ctx).apply {
                    background = createInputBackground()
                    setPaddingDp(16, 16, 16, 16)
                    adapter = createDarkSpinnerAdapter(ctx, listOf("58mm (Standar Portabel)", "80mm (Printer Kasir Besar)"))
                }
                printOptionsLayout.addView(createFieldLabel(ctx, "Lebar Kertas Printer:"))
                printOptionsLayout.addView(spPaper)

                val printDialog = AlertDialog.Builder(ctx)
                    .setCustomTitle(createCustomDialogHeader(ctx, "🖨️ Cetak Bluetooth Bersambung"))
                    .setView(printOptionsLayout)
                    .setPositiveButton("Mulai Cetak") { _, _ ->
                        val selPrinter = printers.getOrNull(spPrinter.selectedItemPosition)
                            ?: run {
                                Toast.makeText(ctx, "Printer belum terbaca; pilih ulang printer.", Toast.LENGTH_LONG).show()
                                return@setPositiveButton
                            }
                        val is80mm = spPaper.selectedItemPosition == 1
                        val selectedList = when (spTarget.selectedItemPosition) {
                            1 -> unusedVouchers
                            2 -> allVouchers.take(10)
                            3 -> allVouchers.take(20)
                            else -> allVouchers
                        }

                        if (selectedList.isEmpty()) {
                            Toast.makeText(ctx, "Tidak ada voucher yang memenuhi kriteria", Toast.LENGTH_SHORT).show()
                            return@setPositiveButton
                        }

                        startContinuousThermalPrinting(
                            printer = selPrinter,
                            is80mm = is80mm,
                            vouchers = selectedList,
                            companyName = companyName,
                            profileName = respProfile.ifBlank { profileName },
                            priceFormatted = respPrice ?: priceFormatted,
                            validity = respValidity.ifBlank { validity },
                            contact = companyPhone,
                            hotspotDns = hotspotDns
                        )
                    }
                    .setNegativeButton("Batal", null)
                    .create()

                printDialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(printDialog);
                    styleDialog(printDialog, positiveColor = Color.parseColor("#059669"))
                }
                printDialog.show()

            } catch (_: Exception) {
                Toast.makeText(ctx, "Data voucher belum terbaca dari server. Tarik untuk muat ulang.", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun startContinuousThermalPrinting(
        printer: BluetoothPrinterHelper.PairedPrinter,
        is80mm: Boolean,
        vouchers: List<Pair<String, String>>,
        companyName: String,
        profileName: String,
        priceFormatted: String,
        validity: String,
        contact: String,
        hotspotDns: String
    ) {
        val ctx = context ?: return

        val progressView = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 30, 24, 30)
            gravity = Gravity.CENTER
        }
        val pb = ProgressBar(ctx)
        val tvStatus = TextView(ctx).apply {
            text = "Menghubungkan ke ${printer.name}..."
            setTextColor(colorTextWhite)
            textSize = 14f
            setPaddingDp(0, 16, 0, 0)
            gravity = Gravity.CENTER
        }
        progressView.addView(pb)
        progressView.addView(tvStatus)

        val progressDialog = AlertDialog.Builder(ctx)
            .setCustomTitle(createCustomDialogHeader(ctx, "Mencetak Bersambung..."))
            .setView(progressView)
            .setCancelable(false)
            .create()
        progressDialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(progressDialog);
        }
        progressDialog.show()

        lifecycleScope.launch {
            val res = BluetoothPrinterHelper.printVoucherBatchContinuous(
                deviceAddress = printer.address,
                is80mm = is80mm,
                companyName = companyName,
                packageName = profileName,
                priceFormatted = priceFormatted,
                validity = validity,
                contact = contact,
                hotspotDns = hotspotDns,
                vouchers = vouchers,
                onProgress = { cur, tot ->
                    tvStatus.post {
                        tvStatus.text = "Mencetak voucher $cur dari $tot...\n(Jangan matikan printer)"
                    }
                }
            )

            progressDialog.dismiss()

            if (res.isSuccess) {
                val printedCount = res.getOrDefault(vouchers.size)
                    .coerceIn(0, vouchers.size)
                Toast.makeText(ctx, "✅ Berhasil mencetak $printedCount dari ${vouchers.size} voucher bersambung!", Toast.LENGTH_LONG).show()
            } else {
                val errDialog = AlertDialog.Builder(ctx)
                    .setCustomTitle(createCustomDialogHeader(ctx, "Gagal Cetak Bluetooth"))
                    .setMessage("Koneksi printer Bluetooth gagal. Periksa printer menyala dan terpasang, lalu coba lagi.")
                    .setPositiveButton("Tutup", null)
                    .create()
                errDialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(errDialog);
                    styleDialog(errDialog, positiveColor = colorRed)
                    errDialog.findViewById<TextView>(android.R.id.message)?.setTextColor(Color.parseColor("#E2E8F0"))
                }
                errDialog.show()
            }
        }
    }

    // ─── COPY BATCH CODES ───────────────────────────────────────────────────
    private fun copyBatchCodes(batchId: Int) {
        val ctx = context ?: return

        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/vouchers/batch/$batchId/vouchers"
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder()
                        .url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    if (resp.isSuccessful) resp.body?.string() else null
                } catch (e: Exception) {
                    null
                }
            }

            if (responseStr != null) {
                try {
                    val json = JSONObject(responseStr)
                    if (!net.gobes.billing.util.JsonRows.successTrue(json))
                        throw Exception("daftar voucher ditolak server")
                    val data = json.optJSONObject("data")
                    val vArr = data?.optJSONArray("vouchers")
                        ?: throw Exception("daftar voucher belum terbaca")
                    val batch = data?.optJSONObject("batch")
                    val respBatchId = net.gobes.billing.util.JsonRows.strictId(batch, "id")
                        ?: net.gobes.billing.util.JsonRows.strictId(batch, "batch_id")
                    if (respBatchId != batchId)
                        throw Exception("batch tidak cocok/belum terbaca")
                    val profile = net.gobes.billing.util.JsonRows.clean(batch, "profile_name")
                        .ifBlank { "profil belum terbaca" }

                    val sb = StringBuilder()
                    sb.append("🎫 DAFTAR VOUCHER BATCH #$batchId ($profile)\n\n")

                    val (voucherRows, voucherSkipped) = AdminCrud.objects(vArr)
                    AdminCrud.warnSkipped(ctx, voucherSkipped, "voucher batch")
                    var copied = 0
                    var credSkipped = 0
                    var statusSkipped = 0
                    for (v in voucherRows) {
                        val code = strictCred(v, "code")
                        val pass = strictCred(v, "password")
                        if (code.isEmpty() || pass.isEmpty()) { credSkipped++; continue }
                        val vst = net.gobes.billing.util.JsonRows.clean(v, "status").lowercase()
                        if (vst !in setOf("created", "ready", "seen", "unused") ||
                            net.gobes.billing.util.JsonRows.clean(v, "used_at").isNotBlank()) {
                            statusSkipped++; continue
                        }
                        copied++
                        if (code == pass) {
                            sb.append("$copied. Kode: $code\n")
                        } else {
                            sb.append("$copied. Pengguna: $code | Kata sandi: $pass\n")
                        }
                    }
                    if (copied == 0) throw Exception("kode/kata sandi voucher belum terbaca")

                    val clipboard = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    clipboard.setPrimaryClip(ClipData.newPlainText("Vouchers Batch #$batchId", sb.toString()))
                    Toast.makeText(ctx, "✅ $copied voucher disalin" +
                        if (credSkipped + statusSkipped > 0)
                            "; ${credSkipped + statusSkipped} dilewati (kode/kata sandi/status belum siap)." else ".",
                        Toast.LENGTH_LONG).show()
                    return@launch
                } catch (e: Exception) {
                    // Fallthrough
                }
            }

            Toast.makeText(ctx, "Gagal mengambil kode voucher", Toast.LENGTH_SHORT).show()
        }
    }

    // ─── DELETE BATCH ───────────────────────────────────────────────────────
    private fun confirmDeleteBatch(batchId: Int, profileName: String,
                                   usedCount: Long = 0, receivableDue: Long = 0,
                                   presetReason: String = "", notice: String = "",
                                   foreignCodes: List<String> = emptyList(),
                                   presetConfirmUsed: Boolean = false,
                                   presetConfirmReceivable: Boolean = false) {
        if (net.gobes.billing.util.RoleGuard.isCashier()) return
        val ctx = context ?: return
        val rp = NumberFormat.getNumberInstance(Locale("id", "ID"))
        val layout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 16, 24, 8)
        }
        layout.addView(TextView(ctx).apply {
            text = "Voucher dalam paket \"$profileName\" pada batch ini akan " +
                "dihapus dari sistem dan MikroTik, lalu diverifikasi hilang. " +
                "Bila gagal, batch tidak dihapus."
            setTextColor(Color.parseColor("#E2E8F0")); textSize = 14f
        })
        if (notice.isNotBlank()) layout.addView(TextView(ctx).apply {
            text = notice; setTextColor(colorYellow); textSize = 13.5f
            setPaddingDp(0, 12, 0, 0)
        })
        val reasonInput = EditText(ctx).apply {
            hint = "Alasan hapus batch (wajib)"
            setText(presetReason)
            setTextColor(colorTextWhite); setHintTextColor(colorTextMuted)
            inputType = InputType.TYPE_CLASS_TEXT
        }
        layout.addView(reasonInput)
        val confirmUsedBox = CheckBox(ctx).apply {
            text = "Batch ini punya $usedCount voucher TERPAKAI; menghapusnya " +
                "menghapus riwayat omzet. Saya paham dan tetap menghapus batch ini."
            setTextColor(Color.parseColor("#E2E8F0")); textSize = 13.5f
            visibility = if (usedCount > 0) View.VISIBLE else View.GONE
            isChecked = presetConfirmUsed
        }
        layout.addView(confirmUsedBox)
        val confirmReceivableBox = CheckBox(ctx).apply {
            text = "Batch ini masih piutang seller Rp ${rp.format(receivableDue)} " +
                "belum setor. Menghapus batch akan menghapus/diikhlaskan piutang " +
                "itu, dan penghapusan piutang akan tercatat. Saya setuju " +
                "piutang itu dihapus/diikhlaskan."
            setTextColor(Color.parseColor("#E2E8F0")); textSize = 13.5f
            visibility = if (receivableDue > 0) View.VISIBLE else View.GONE
            isChecked = presetConfirmReceivable
        }
        layout.addView(confirmReceivableBox)
        val confirmForeignBox = CheckBox(ctx).apply {
            text = "${foreignCodes.size} kode di MikroTik comment-nya bukan " +
                "milik batch ini (${foreignCodes.joinToString(", ")}). User " +
                "itu TIDAK akan dihapus; hanya batch Billing yang dihapus. " +
                "Saya paham kode itu tetap ada di MikroTik."
            setTextColor(Color.parseColor("#E2E8F0")); textSize = 13.5f
            visibility = if (foreignCodes.isNotEmpty()) View.VISIBLE else View.GONE
        }
        layout.addView(confirmForeignBox)
        val errorText = TextView(ctx).apply {
            setTextColor(colorRed); textSize = 13.5f
            visibility = View.GONE; setPaddingDp(0, 10, 0, 0)
        }
        layout.addView(errorText)
        val scroll = ScrollView(ctx).apply { addView(layout) }
        val delDialog = AlertDialog.Builder(ctx)
            .setCustomTitle(createCustomDialogHeader(ctx, "Hapus Batch #$batchId?"))
            .setView(scroll)
            .setPositiveButton("Hapus Batch", null)
            .setNegativeButton("Batal", null)
            .create()
        delDialog.setOnShowListener {
            net.gobes.billing.util.ThemeManager.styleDialog(delDialog)
            styleDialog(delDialog, positiveColor = colorRed, negativeColor = colorTextMuted)
            delDialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val reason = reasonInput.text.toString().trim()
                fun fail(msg: String) {
                    errorText.text = msg; errorText.visibility = View.VISIBLE
                }
                when {
                    reason.length < 3 ->
                        fail("Alasan hapus batch wajib diisi (minimal 3 karakter). Batch tidak dihapus.")
                    usedCount > 0 && !confirmUsedBox.isChecked ->
                        fail("Centang persetujuan penghapusan riwayat omzet dulu, atau Batal.")
                    receivableDue > 0 && !confirmReceivableBox.isChecked ->
                        fail("Batch ini masih piutang seller Rp ${rp.format(receivableDue)} belum setor. Centang persetujuan penghapusan piutang dulu, atau Batal.")
                    foreignCodes.isNotEmpty() && !confirmForeignBox.isChecked ->
                        fail("Kode ${foreignCodes.joinToString(", ")} comment-nya bukan milik batch ini dan tidak akan dihapus. Centang persetujuan membiarkan user itu di MikroTik dulu, atau Batal.")
                    else -> {
                        delDialog.dismiss()
                        executeDeleteBatch(batchId, profileName, reason,
                            confirmUsedBox.isChecked, confirmReceivableBox.isChecked,
                            usedCount, receivableDue, confirmForeignBox.isChecked)
                    }
                }
            }
        }
        delDialog.show()
    }

    private fun executeDeleteBatch(batchId: Int, profileName: String, reason: String,
                                   confirmUsed: Boolean, confirmReceivable: Boolean,
                                   usedCount: Long, receivableDue: Long,
                                   confirmSkipForeign: Boolean = false) {
        val ctx = context ?: return
        val progress = AlertDialog.Builder(ctx)
            .setMessage("Menghapus batch voucher...")
            .setCancelable(false)
            .create()
        progress.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(progress) }
        progress.show()
        lifecycleScope.launch {
            val url = "${getBaseUrl()}/api/customer/app/admin/vouchers/batch/$batchId"
            val payload = JSONObject()
                .put("reason", reason)
                .put("confirm_used", if (confirmUsed) "1" else "")
                .put("confirm_receivable_writeoff", if (confirmReceivable) "1" else "")
                .put("confirm_skip_foreign", if (confirmSkipForeign) "1" else "")
                .toString()
            val responseStr = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder()
                        .url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .delete(payload.toRequestBody("application/json".toMediaType()))
                        .build()
                    httpClient().newCall(req).execute().use { resp ->
                        resp.code to resp.body?.string()
                    }
                } catch (e: Exception) {
                    null
                }
            }
            progress.dismiss()
            val deleteJson = responseStr?.second?.let {
                try { JSONObject(it) } catch (_: Exception) { null } }
            val data = deleteJson?.optJSONObject("data") ?: deleteJson
            fun count(k: String) = net.gobes.billing.util.JsonRows.strictCount(data, k)
            val deletedCount = count("deletedVouchers") ?: count("deletedMikrotikUsers")
            val verified = count("verifiedMissingMikrotikUsers")
            val skippedForeign = count("skippedForeignMikrotikUsers") ?: 0
            val deleteOk = responseStr != null &&
                net.gobes.billing.util.JsonRows.httpSuccess(responseStr.first, deleteJson) &&
                net.gobes.billing.util.JsonRows.strictId(data, "deletedBatchId") == batchId &&
                deletedCount != null && verified != null &&
                (count("deletedVouchers") == null ||
                    verified + skippedForeign == count("deletedVouchers"))
            if (deleteOk) {
                Toast.makeText(ctx, "Batch #$batchId berhasil dihapus" +
                    if (skippedForeign > 0)
                        "; $skippedForeign kode bukan milik batch dibiarkan di MikroTik"
                    else " dan terverifikasi hilang dari MikroTik",
                    Toast.LENGTH_LONG).show()
                loadVouchers()
            } else if (responseStr?.first == 409 && deleteJson != null &&
                net.gobes.billing.util.JsonRows.clean(deleteJson, "code") in setOf(
                    "BATCH_RECEIVABLE_WRITEOFF_CONFIRM_REQUIRED",
                    "BATCH_USED_CONFIRM_REQUIRED",
                    "BATCH_USED_MIKROTIK_CONFIRM_REQUIRED",
                    "BATCH_FOREIGN_USER_CONFIRM_REQUIRED")) {
                // Konfirmasi yang belum tampil: buka lagi dialog yang
                // sama dengan centangnya, alasan tetap, tanpa toast mentah.
                confirmDeleteBatch(batchId, profileName,
                    maxOf(usedCount,
                        net.gobes.billing.util.JsonRows.strictCount(deleteJson, "usedCount") ?: 0),
                    maxOf(receivableDue,
                        net.gobes.billing.util.JsonRows.strictCount(deleteJson, "receivableDue") ?: 0),
                    presetReason = reason,
                    notice = net.gobes.billing.util.JsonRows.clean(deleteJson, "message"),
                    foreignCodes = deleteJson.optJSONArray("foreignCodes")?.let { arr ->
                        (0 until arr.length()).mapNotNull {
                            arr.optString(it).takeIf { c -> c.isNotBlank() } }
                    } ?: emptyList(),
                    presetConfirmUsed = confirmUsed,
                    presetConfirmReceivable = confirmReceivable)
            } else {
                Toast.makeText(ctx,
                    net.gobes.billing.util.JsonRows.clean(deleteJson, "message")
                        .ifBlank { "Hasil hapus batch belum terbaca cocok; muat ulang daftar sebelum mencoba lagi." },
                    Toast.LENGTH_LONG).show()
                loadVouchers()
            }
        }
    }

    // ─── WHATSAPP SHARING HELPERS ───────────────────────────────────────────
    private fun promptSendWhatsApp(
        code: String,
        pass: String,
        profile: String,
        validity: String,
        price: String,
        initialPhone: String,
        companyName: String,
        hotspotDns: String,
        companyPhone: String,
        batchId: Int = 0,
        routerId: Int = 0
    ) {
        // Satu kunci per dialog: klik dobel/retry dialog yang sama
        // tidak mengirim WA dua kali.
        val sendWaIdempotencyKey = "apk-voucher-send-wa-" + java.util.UUID.randomUUID().toString()
        val ctx = context ?: return

        val container = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 24, 24, 24)
        }

        val tvDesc = TextView(ctx).apply {
            text = "Kirim voucher ke pembeli menggunakan Gateway WhatsApp server (otomatis) atau buka aplikasi WhatsApp di perangkat ini."
            setTextColor(colorTextMuted)
            textSize = 12f
            setPaddingDp(0, 0, 0, 16)
        }
        container.addView(tvDesc)

        val tvLabel = TextView(ctx).apply {
            text = "Nomor WhatsApp Pembeli:"
            setTextColor(colorTextWhite)
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            setPaddingDp(0, 0, 0, 8)
        }
        container.addView(tvLabel)

        val etPhone = EditText(ctx).apply {
            hint = "Contoh: 08123456789"
            inputType = InputType.TYPE_CLASS_PHONE
            background = createInputBackground()
            setTextColor(colorTextWhite)
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 14f
            setPaddingDp(24, 20, 24, 20)
            if (initialPhone.isNotEmpty()) {
                setText(initialPhone)
            }
        }
        container.addView(etPhone)

        val spacer = View(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dpPx(12))
        }
        container.addView(spacer)

        // Action Buttons: Server Gateway & Local App
        val btnServerGateway = Button(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpPx(48)
            ).apply {
                setMarginsDp(0, 0, 0, 12)
            }
            text = "🚀 Kirim via Gateway WhatsApp"
            setTextColor(colorTextWhite)
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            background = GradientDrawable().apply {
                cornerRadius = dpPxF(14f)
                setColor(Color.parseColor("#059669")) // Emerald green
            }
        }
        container.addView(btnServerGateway)

        val btnLocalWA = Button(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpPx(48)
            ).apply {
                setMarginsDp(0, 0, 0, 4)
            }
            text = "💬 Buka Aplikasi WhatsApp HP"
            setTextColor(colorTextWhite)
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            background = GradientDrawable().apply {
                cornerRadius = dpPxF(14f)
                setColor(Color.parseColor("#2563EB")) // Blue
            }
        }
        container.addView(btnLocalWA)

        val dialog = AlertDialog.Builder(ctx)
            .setCustomTitle(createCustomDialogHeader(ctx, "Kirim Voucher WhatsApp"))
            .setView(container)
            .setNegativeButton("Tutup", null)
            .create()

        dialog.setOnShowListener { net.gobes.billing.util.ThemeManager.styleDialog(dialog);
            styleDialog(dialog, negativeColor = colorTextMuted)
        }

        btnServerGateway.setOnClickListener {
            val phone = etPhone.text.toString().trim()
            if (phone.isEmpty()) {
                Toast.makeText(ctx, "Nomor WhatsApp belum diisi", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            btnServerGateway.isEnabled = false
            btnServerGateway.text = "Mengirim via Server..."

            sendVoucherViaServerGateway(phone, code, pass, profile, validity, price,
                batchId, routerId, sendWaIdempotencyKey) { ok, msg ->
                if (!isAdded) return@sendVoucherViaServerGateway
                btnServerGateway.isEnabled = true
                btnServerGateway.text = "🚀 Kirim via Gateway WhatsApp"

                if (ok) {
                    Toast.makeText(ctx, "✅ $msg", Toast.LENGTH_LONG).show()
                    dialog.dismiss()
                } else {
                    AlertDialog.Builder(ctx)
                        .setTitle("Gagal Kirim WhatsApp")
                        .setMessage(msg)
                        .setPositiveButton("OK", null)
                        .show()
                        .also { net.gobes.billing.util.ThemeManager.styleDialog(it) }
                }
            }
        }

        btnLocalWA.setOnClickListener {
            val phone = etPhone.text.toString().trim()
            if (phone.isEmpty()) {
                Toast.makeText(ctx, "Nomor WhatsApp belum diisi", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            openWhatsAppVoucher(phone, code, pass, profile, validity, price, companyName, hotspotDns, companyPhone)
            dialog.dismiss()
        }

        dialog.show()
    }

    private fun sendVoucherViaServerGateway(
        phone: String,
        code: String,
        pass: String,
        profile: String,
        validity: String,
        price: String,
        batchId: Int = 0,
        routerId: Int = 0,
        idempotencyKey: String = "",
        onComplete: (Boolean, String) -> Unit
    ) {
        lifecycleScope.launch {
            val res = withContext(Dispatchers.IO) {
                try {
                    val url = "${getBaseUrl()}/api/customer/app/admin/vouchers/send-wa"
                    val bodyJson = JSONObject().apply {
                        put("phone", phone)
                        put("code", code)
                        put("password", pass)
                        put("profile", profile)
                        put("validity", validity)
                        put("price", price)
                        // Baris terpilih persis: kode sama di batch/router
                        // lain tidak boleh tertukar di server.
                        if (batchId > 0) put("batchId", batchId)
                        if (routerId > 0) put("routerId", routerId)
                        if (idempotencyKey.isNotBlank()) put("idempotency_key", idempotencyKey)
                    }
                    val reqBody = bodyJson.toString().toRequestBody("application/json".toMediaType())
                    val req = Request.Builder()
                        .url(url)
                        .addHeader("Authorization", "Bearer ${getToken()}")
                        .post(reqBody)
                        .build()
                    val resp = httpClient().newCall(req).execute()
                    val respStr = resp.body?.string() ?: ""
                    val json = try { JSONObject(respStr) } catch (_: Exception) { null }
                    val data = json?.optJSONObject("data")
                    val expectedPhone = phone.replace(Regex("[^0-9]"), "")
                        .let { if (it.startsWith("0")) "62" + it.drop(1) else it }
                    val ok = net.gobes.billing.util.JsonRows.httpSuccess(resp.code, json) &&
                        net.gobes.billing.util.JsonRows.strictBoolean(json, "waSent") == true &&
                        net.gobes.billing.util.JsonRows.clean(data, "code") == code &&
                        net.gobes.billing.util.JsonRows.clean(data, "phone") == expectedPhone &&
                        (batchId <= 0 || net.gobes.billing.util.JsonRows.strictId(data, "batchId") == batchId) &&
                        (routerId <= 0 || net.gobes.billing.util.JsonRows.strictId(data, "routerId") == routerId)
                    val msg = net.gobes.billing.util.JsonRows.clean(json, "message")
                        .ifBlank { if (ok) "Voucher berhasil dikirim" else "Voucher belum terkirim; periksa koneksi WhatsApp server." }
                    Pair(ok, msg)
                } catch (_: Exception) {
                    Pair(false, "Koneksi ke server gagal; voucher belum terkirim.")
                }
            }
            onComplete(res.first, res.second)
        }
    }

    private fun openWhatsAppVoucher(
        phone: String,
        code: String,
        pass: String,
        profile: String,
        validity: String,
        price: String,
        companyName: String,
        hotspotDns: String,
        companyPhone: String
    ) {
        try {
            var p = phone.replace(Regex("[^0-9]"), "")
            if (p.startsWith("08")) p = "62" + p.substring(1)
            if (!p.startsWith("62")) p = "62" + p

            val msg = StringBuilder().apply {
                append("🎫 *VOUCHER INTERNET HOTSPOT*\n")
                append("--------------------------------\n")
                append("🏢 *$companyName*\n")
                append("📦 *Paket:* $profile\n")
                append("⏱️ *Masa Aktif:* $validity\n")
                append("💰 *Tarif:* $price\n\n")

                if (code == pass) {
                    append("👤 *Kode Masuk:* `$code`\n\n")
                } else {
                    append("👤 *Nama pengguna:* `$code`\n")
                    append("🔑 *Kata sandi:* `$pass`\n\n")
                }

                if (hotspotDns.isNotEmpty() && hotspotDns != "wifi.id") {
                    append("🌐 *Masuk URL:* http://$hotspotDns\n")
                }
                if (companyPhone.isNotEmpty()) {
                    append("📞 *Bantuan / CS:* $companyPhone\n")
                }
                append("--------------------------------\n")
                append("Sambungkan perangkat ke WiFi, masukkan kode masuk di atas. Terima kasih!")
            }.toString()

            val intent = Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/$p?text=${Uri.encode(net.gobes.billing.util.SapaanPelanggan.ensure("", msg, "voucher"))}"))
            startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(context, "Aplikasi WhatsApp tidak ditemukan", Toast.LENGTH_SHORT).show()
        }
    }

    // ─── UI UTILS ───────────────────────────────────────────────────────────
    private fun createInputBackground(): GradientDrawable {
        return GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dpPxF(14f)
            setColor(Color.parseColor("#0F172A"))
            setStroke(dpPx(2), Color.parseColor("#334155"))
        }
    }

    private fun createCustomDialogHeader(ctx: Context, title: String): View {
        return LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPaddingDp(24, 32, 24, 16)
            addView(TextView(ctx).apply {
                text = title
                textSize = 17.5f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.WHITE)
            })
        }
    }

    private fun createFieldLabel(ctx: Context, text: String): TextView {
        return TextView(ctx).apply {
            this.text = text
            setTextColor(Color.parseColor("#E2E8F0")) // Slate 200
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            setPaddingDp(0, 14, 0, 6)
        }
    }

    private fun styleRadioButton(rb: RadioButton) {
        rb.setTextColor(net.gobes.billing.util.ThemeManager.palette(rb.context).text)
        rb.textSize = 13.5f
        rb.buttonTintList = ColorStateList.valueOf(Color.parseColor("#38BDF8"))
    }

    private fun createDarkSpinnerAdapter(ctx: Context, items: List<String>): ArrayAdapter<String> {
        return object : ArrayAdapter<String>(ctx, android.R.layout.simple_spinner_item, items) {
            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
                val v = super.getView(position, convertView, parent)
                (v as? TextView)?.apply {
                    setTextColor(net.gobes.billing.util.ThemeManager.palette(ctx).text)
                    textSize = 13.5f
                    setTypeface(null, Typeface.BOLD)
                }
                return v
            }

            override fun getDropDownView(position: Int, convertView: View?, parent: ViewGroup): View {
                val v = super.getDropDownView(position, convertView, parent)
                (v as? TextView)?.apply {
                    val pal = net.gobes.billing.util.ThemeManager.palette(ctx)
                    setTextColor(pal.text)
                    textSize = 13.5f
                    setBackgroundColor(pal.bg2)
                    setPaddingDp(24, 28, 24, 28)
                }
                return v
            }
        }.apply {
            setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        }
    }

    /** Warna tombol pilihan dialog saja; latar + pemetaan tema
     * terakhir selalu ThemeManager (satu jalur, anti gelap-di-gelap). */
    private fun styleDialog(
        dialog: AlertDialog,
        positiveColor: Int = Color.parseColor("#38BDF8"),
        negativeColor: Int = Color.parseColor("#94A3B8"),
        neutralColor: Int = Color.parseColor("#4ADE80")
    ) {
        dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.apply {
            setTextColor(positiveColor)
            textSize = 13.5f
            setTypeface(null, Typeface.BOLD)
        }
        dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.apply {
            setTextColor(negativeColor)
            textSize = 13.5f
        }
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL)?.apply {
            setTextColor(neutralColor)
            textSize = 13.5f
        }
        net.gobes.billing.util.ThemeManager.styleDialog(dialog)
    }

    private fun createStatBox(
        ctx: Context,
        title: String,
        value: String,
        textColor: Int,
        bgColor: Int,
        marginLeft: Int,
        marginRight: Int
    ): LinearLayout {
        return LinearLayout(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                setMarginsDp(marginLeft, 0, marginRight, 0)
            }
            orientation = LinearLayout.VERTICAL
            val bgDrawable = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpPxF(14f)
                setColor(bgColor)
            }
            background = bgDrawable
            setPaddingDp(14, 16, 14, 16)

            val tvTitle = TextView(ctx).apply {
                text = title
                setTextColor(colorTextMuted)
                textSize = 11f
            }

            val tvVal = TextView(ctx).apply {
                text = value
                setTextColor(textColor)
                textSize = 16f
                setTypeface(null, Typeface.BOLD)
                setPaddingDp(0, 4, 0, 0)
            }

            addView(tvTitle)
            addView(tvVal)
        }
    }

    private fun createProgressBar(context: Context, percent: Int?, progressColor: Int): View {
        // Belum terbaca BUKAN 0%: rel netral TANPA isian penuh; label teks
        // "Terjual: belum terbaca" membedakannya dari 0%.
        val safePercent = percent?.coerceIn(0, 100) ?: 0
        val bg = LinearLayout(context).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpPx(7)
            ).apply {
                setMarginsDp(0, 8, 0, 8)
            }
            val bgDrawable = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpPxF(7f)
                setColor(Color.parseColor("#334155"))
            }
            background = bgDrawable
            orientation = LinearLayout.HORIZONTAL
            weightSum = 100f
            contentDescription = percent?.let { "$it persen terjual" }
                ?: "Persentase terjual belum terbaca"
        }

        val fill = View(context).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, safePercent.toFloat())
            val fillDrawable = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpPxF(7f)
                setColor(if (percent == null) Color.parseColor("#475569") else progressColor)
            }
            background = fillDrawable
        }

        val emptySpace = View(context).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, (100 - safePercent).toFloat())
        }

        bg.addView(fill)
        bg.addView(emptySpace)
        return bg
    }

    private fun renderEmptyState(message: String) {
        val ctx = context ?: return
        val container = binding.contentContainer

        val emptyCard = CardView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMarginsDp(0, 40, 0, 0)
            }
            radius = dpPxF(24f)
            setCardBackgroundColor(colorCardDark)
        }

        val emptyLayout = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPaddingDp(24, 32, 24, 32)
        }

        val tvIcon = TextView(ctx).apply {
            text = "🎫"
            textSize = 36f
            gravity = Gravity.CENTER
        }

        val tvMsg = TextView(ctx).apply {
            text = message
            setTextColor(colorTextMuted)
            textSize = 13f
            gravity = Gravity.CENTER
            setPaddingDp(0, 16, 0, 0)
        }

        emptyLayout.addView(tvIcon)
        emptyLayout.addView(tvMsg)
        emptyCard.addView(emptyLayout)
        container.addView(emptyCard)
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}


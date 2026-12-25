package net.gobes.billing.ui.home

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.cardview.widget.CardView
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import net.gobes.billing.CustomerApplication
import net.gobes.billing.R
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.text.NumberFormat
import java.util.Locale
import java.util.concurrent.TimeUnit
import net.gobes.billing.util.dpPx
import net.gobes.billing.util.dpPxF
import net.gobes.billing.util.setMarginsDp
import net.gobes.billing.util.setPaddingDp

class CustomerTopupFragment : Fragment() {
    private fun httpClient() = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).build()
    private fun getBaseUrl(): String { val b = CustomerApplication.sessionManager.getServerBaseUrl(); return if (b.endsWith("/")) b.dropLast(1) else b }
    private fun getToken(): String = CustomerApplication.sessionManager.getAuthToken()
    private val fmt = NumberFormat.getCurrencyInstance(Locale("id", "ID")).apply { maximumFractionDigits = 0 }

    private var activeTopupId: Int = 0
    private var pollingJob: Job? = null
    private var creating = false
    // Kunci idempotency stabil selama topup pending/belum pasti:
    // retry nominal sama mengembalikan topup yang sama, bukan
    // membuat pending baru berkode unik lain.
    private var pendingIdempotencyKey: String? = null
    private var pendingAmount: Int = 0
    // Persisten per akun: fragment/proses mati tidak menghilangkan
    // kunci+nominal+ID topup pending (tidak membuat topup dobel).
    private fun persistPending() {
        val sm = CustomerApplication.sessionManager
        val key = pendingIdempotencyKey
        if (key.isNullOrBlank() || pendingAmount <= 0) {
            sm.clearPendingSubmit("customer-topup"); return
        }
        sm.savePendingSubmit("customer-topup", JSONObject()
            .put("key", key).put("amount", pendingAmount)
            .put("topupId", activeTopupId).toString())
    }
    private fun restorePending() {
        val saved = CustomerApplication.sessionManager
            .getPendingSubmit("customer-topup")
        if (saved.isBlank()) return
        try {
            val o = JSONObject(saved)
            val key = net.gobes.billing.util.JsonRows.clean(o, "key")
            val amt = (net.gobes.billing.util.JsonRows.strictLong(o, "amount") ?: 0).toInt()
            if (key.isNotBlank() && amt >= 10000) {
                pendingIdempotencyKey = key; pendingAmount = amt
                activeTopupId = net.gobes.billing.util.JsonRows.strictId(o, "topupId") ?: 0
            }
        } catch (_: Exception) {}
    }
    private fun clearPending() {
        pendingIdempotencyKey = null; pendingAmount = 0
        CustomerApplication.sessionManager.clearPendingSubmit("customer-topup")
    }
    // Generasi request/polling/encode: hasil lama tidak menimpa
    // QR/status request baru atau keadaan terminal.
    private var topupSeq = 0
    private var swipeRef: SwipeRefreshLayout? = null
    private lateinit var etCustomAmount: EditText
    private lateinit var qrisContainer: LinearLayout
    private lateinit var ivQris: ImageView
    private lateinit var tvQrisTotal: TextView
    private lateinit var tvQrisStatus: TextView

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        val swipe = SwipeRefreshLayout(requireContext()).apply { setBackgroundColor(Color.parseColor("#0F172A")) }
        val scroll = android.widget.ScrollView(requireContext())
        val content = LinearLayout(requireContext()).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(24, 32, 24, 32) }
        scroll.addView(content); swipe.addView(scroll)
        restorePending()
        buildUI(content)
        swipeRef = swipe
        if (pendingIdempotencyKey != null) {
            etCustomAmount.setText(pendingAmount.toString())
            qrisContainer.visibility = View.VISIBLE
            tvQrisTotal.text = "Total bayar: belum terbaca"
            tvQrisStatus.text = "Topup sebelumnya masih menunggu/belum pasti (" +
                fmt.format(pendingAmount) + "). Tekan nominal yang sama untuk " +
                "melanjutkan QR yang sama; jangan buat topup baru."
            tvQrisStatus.setTextColor(Color.parseColor("#D97706"))
            if (activeTopupId > 0) startPolling(activeTopupId, immediate = true)
        }
        // Tarik-refresh = cek status topup pending sekarang juga
        // (dulu tidak melakukan apa-apa).
        swipe.setOnRefreshListener { refreshPendingStatus() }
        return swipe
    }

    private fun buildUI(container: LinearLayout) {
        val ctx = requireContext()
        container.addView(TextView(ctx).apply { text = "💳 Isi Saldo Dompet (QRIS)"; setTextColor(Color.WHITE); textSize = 18f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 4) })
        container.addView(TextView(ctx).apply { text = "Top-up saldo otomatis menggunakan QRIS (BCA, Mandiri, BRI, GoPay, OVO, DANA, ShopeePay)."; setTextColor(Color.parseColor("#94A3B8")); textSize = 12f; setPaddingDp(0, 0, 0, 16) })

        val card = CardView(ctx).apply { radius = dpPxF(24f); setCardBackgroundColor(Color.parseColor("#1E293B")); cardElevation = dpPxF(4f); layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT) }
        val inner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPaddingDp(24, 24, 24, 24) }

        inner.addView(TextView(ctx).apply { text = "PILIH NOMINAL TOP-UP"; setTextColor(Color.parseColor("#38BDF8")); textSize = 11.5f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 10) })

        val amounts = listOf(10000, 20000, 50000, 100000, 200000, 500000)
        val grid1 = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        val grid2 = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 8, 0, 16) } }

        fun makeChip(amt: Int): Button {
            return Button(ctx).apply {
                text = fmt.format(amt).replace(",00", "")
                setBackgroundColor(Color.parseColor("#334155"))
                setTextColor(Color.WHITE); textSize = 11f; typeface = Typeface.DEFAULT_BOLD
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { setMarginsDp(4, 0, 4, 0) }
                setOnClickListener { etCustomAmount.setText(amt.toString()); requestQris(amt) }
            }
        }

        for (i in 0 until 3) grid1.addView(makeChip(amounts[i]))
        for (i in 3 until 6) grid2.addView(makeChip(amounts[i]))
        inner.addView(grid1); inner.addView(grid2)

        inner.addView(TextView(ctx).apply { text = "ATAU MASUKKAN NOMINAL LAIN"; setTextColor(Color.parseColor("#94A3B8")); textSize = 11f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 6) })
        etCustomAmount = EditText(ctx).apply {
            hint = "Min. Rp 10.000"; setTextColor(Color.WHITE); setHintTextColor(Color.parseColor("#64748B")); textSize = 15f
            background = ContextCompat.getDrawable(ctx, R.drawable.bg_input_field); setPaddingDp(24, 18, 24, 18)
            inputType = android.text.InputType.TYPE_CLASS_NUMBER
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 0, 0, 12) }
        }
        inner.addView(etCustomAmount)

        val btnGen = Button(ctx).apply {
            text = "⚡ Tampilkan QRIS Pembayaran"; setBackgroundColor(Color.parseColor("#2563EB")); setTextColor(Color.WHITE); textSize = 13f; typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
            setOnClickListener {
                val amt = etCustomAmount.text.toString().toIntOrNull() ?: 0
                if (amt < 10000) { Toast.makeText(ctx, "Minimal top-up adalah Rp 10.000", Toast.LENGTH_SHORT).show(); return@setOnClickListener }
                requestQris(amt)
            }
        }
        inner.addView(btnGen)
        card.addView(inner)
        container.addView(card)

        // QRIS Display Container
        qrisContainer = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL
            visibility = View.GONE; setPaddingDp(24, 24, 24, 24)
        }

        val qrisCard = CardView(ctx).apply {
            radius = dpPxF(24f); setCardBackgroundColor(Color.WHITE); cardElevation = dpPxF(6f)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { setMarginsDp(0, 20, 0, 0) }
        }
        val qrisInner = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL; setPaddingDp(24, 24, 24, 24) }

        tvQrisTotal = TextView(ctx).apply { text = "Total bayar: nominal belum terbaca"; setTextColor(Color.BLACK); textSize = 18f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 0, 0, 8) }
        qrisInner.addView(tvQrisTotal)

        ivQris = ImageView(ctx).apply {
            contentDescription = "Kode QRIS isi saldo, pindai untuk membayar"
            layoutParams = LinearLayout.LayoutParams(dpPx(220), dpPx(220))
        }
        qrisInner.addView(ivQris)

        tvQrisStatus = TextView(ctx).apply { text = "⏳ Menunggu Pembayaran via QRIS..."; setTextColor(Color.parseColor("#D97706")); textSize = 12.5f; typeface = Typeface.DEFAULT_BOLD; setPaddingDp(0, 12, 0, 4) }
        qrisInner.addView(tvQrisStatus)

        qrisCard.addView(qrisInner)
        qrisContainer.addView(qrisCard)
        container.addView(qrisContainer)
    }

    private fun hideQrisImage() {
        try { ivQris.setImageBitmap(null) } catch (_: Exception) {}
        ivQris.visibility = View.GONE
    }

    private fun refreshPendingStatus() {
        if (activeTopupId <= 0) {
            swipeRef?.isRefreshing = false
            context?.let { Toast.makeText(it,
                "Belum ada isi saldo menunggu pembayaran. Pilih nominal untuk membuat QRIS.",
                Toast.LENGTH_SHORT).show() }
            return
        }
        swipeRef?.isRefreshing = false
        tvQrisStatus.text = "⏳ Memeriksa status pembayaran…"
        startPolling(activeTopupId, immediate = true)
    }

    // Teks server ketat: hanya String asli, "null"/"undefined"/
    // "NaN"/"-" bukan status/QR/pesan yang sah.
    private fun cleanQr(obj: JSONObject?, key: String): String =
        net.gobes.billing.util.JsonRows.clean(obj, key)

    private fun strictLong(obj: JSONObject, key: String): Long? {
        if (!obj.has(key) || obj.isNull(key)) return null
        return when (val v = obj.opt(key)) {
            is Number -> v.toLong().takeIf { it > 0 && v.toDouble() == it.toDouble() }
            is String -> v.trim().toLongOrNull()?.takeIf { it > 0 }
            else -> null
        }
    }

    private fun requestQris(amount: Int) {
        if (creating) return
        // Kunci pending/belum pasti + nominal berbeda: jangan ganti
        // kunci diam-diam (hasil lama bisa dobel).
        if (pendingIdempotencyKey != null && pendingAmount != amount) {
            context?.let { Toast.makeText(it,
                "Topup sebelumnya masih menunggu/belum pasti. Tekan nominal yang sama (${fmt.format(pendingAmount)}) untuk melanjutkan, atau tunggu sampai berhasil/kedaluwarsa sebelum ganti nominal.",
                Toast.LENGTH_LONG).show() }
            return
        }
        creating = true
        val mySeq = ++topupSeq
        pollingJob?.cancel()
        val idempotencyKey = pendingIdempotencyKey
            ?: ("apk-customer-topup-" + java.util.UUID.randomUUID().toString())
                .also { pendingIdempotencyKey = it; pendingAmount = amount; persistPending() }
        hideQrisImage()
        qrisContainer.visibility = View.GONE
        val ctx = context ?: run { creating = false; return }
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    val body = JSONObject().put("amount", amount)
                        .put("idempotency_key", idempotencyKey)
                        .toString().toRequestBody("application/json".toMediaType())
                    val req = Request.Builder().url("${getBaseUrl()}/api/customer/app/customer/topup/create")
                        .addHeader("Authorization", "Bearer ${getToken()}").post(body).build()
                    httpClient().newCall(req).execute().use { resp ->
                        val parsed = try {
                            resp.body?.string()?.let { JSONObject(it) }
                        } catch (_: Exception) { null }
                        resp.code to parsed
                    }
                } catch (_: Exception) { null to null }
            }
            creating = false
            if (!isAdded || mySeq != topupSeq) return@launch
            val httpCode = result.first
            val json = result.second
            val success = if (json?.has("success") == true)
                net.gobes.billing.util.JsonRows.successTrue(json) else null
            val outcome = net.gobes.billing.util.SubmitOutcomeClassifier
                .classify(httpCode, success)
            if (outcome != net.gobes.billing.util.SubmitOutcome.SUCCESS) {
                hideQrisImage()
                qrisContainer.visibility = View.GONE
                // Hanya penolakan PASTI melepas kunci. 409/5xx/tanpa
                // jawaban = hasil belum pasti, kunci dipertahankan.
                if (outcome == net.gobes.billing.util.SubmitOutcome.REJECTED) {
                    clearPending()
                }
                val msg = cleanQr(json, "message")
                    .ifBlank { "Gagal membuat QRIS." }
                val hint = if (outcome == net.gobes.billing.util.SubmitOutcome.UNKNOWN)
                    " Hasil belum pasti; tekan nominal yang sama untuk mencoba lagi tanpa membuat topup dobel."
                    else ""
                Toast.makeText(ctx, "❌ $msg$hint", Toast.LENGTH_LONG).show()
                return@launch
            }
            val data = json?.optJSONObject("data")
            val topupId = data?.let { strictLong(it, "topupId")?.toInt() }
            if (data == null || topupId == null) {
                hideQrisImage()
                qrisContainer.visibility = View.VISIBLE
                tvQrisTotal.text = "Total bayar: nominal belum terbaca"
                tvQrisStatus.text = "⚠️ Topup dilaporkan berhasil tetapi ID/nominalnya belum terbaca. Jangan bayar dan jangan buat topup baru dulu; tekan nominal yang sama untuk mencoba lagi atau hubungi admin."
                tvQrisStatus.setTextColor(Color.parseColor("#DC2626"))
                return@launch
            }
            activeTopupId = topupId; persistPending()
            val status = cleanQr(data, "status").lowercase()
            val totalAmount = strictLong(data, "totalAmount")
            val qrisStr = cleanQr(data, "qrisString")
            qrisContainer.visibility = View.VISIBLE
            tvQrisTotal.text = totalAmount?.let { "Total Bayar: ${fmt.format(it)}" }
                ?: "Total bayar: nominal belum terbaca"
            hideQrisImage()
            when {
                status in setOf("paid", "lunas", "success", "settlement") -> {
                    clearPending()
                    tvQrisStatus.text = "✅ PEMBAYARAN BERHASIL! SALDO BERTAMBAH"
                    tvQrisStatus.setTextColor(Color.parseColor("#16A34A"))
                    return@launch
                }
                status in setOf("refunded", "expired", "failed", "cancelled", "canceled", "deny") -> {
                    clearPending()
                    tvQrisStatus.text = if (status == "expired")
                        "❌ QRIS kedaluwarsa. Buat topup baru." else "❌ Topup gagal/dibatalkan. Buat topup baru."
                    tvQrisStatus.setTextColor(Color.parseColor("#DC2626"))
                    return@launch
                }
            }
            if (status !in setOf("pending", "waiting", "unpaid")) {
                // Status kosong/asing: QR tidak dinyatakan aman.
                tvQrisStatus.text = "⚠️ Status topup belum terbaca dari server. Jangan bayar dulu; tekan nominal yang sama untuk memuat ulang atau hubungi admin."
                tvQrisStatus.setTextColor(Color.parseColor("#DC2626"))
            } else if (totalAmount == null) {
                tvQrisStatus.text = "⚠️ Nominal belum terbaca dari server. Jangan bayar dulu; tekan nominal yang sama untuk memuat ulang atau hubungi admin."
                tvQrisStatus.setTextColor(Color.parseColor("#DC2626"))
            } else if (qrisStr.isEmpty()) {
                tvQrisStatus.text = "⚠️ QR belum terbaca dari server. Jangan bayar dulu; tekan nominal yang sama untuk memuat ulang atau hubungi admin."
                tvQrisStatus.setTextColor(Color.parseColor("#DC2626"))
            } else {
                tvQrisStatus.text = "⏳ Menunggu Pembayaran via QRIS..."
                tvQrisStatus.setTextColor(Color.parseColor("#D97706"))
                // Encode 600x600 di IO, bukan main thread; hasil
                // hanya tampil bila generasi+topup masih aktif.
                val bmp = withContext(Dispatchers.IO) {
                    try {
                        val bitMatrix = QRCodeWriter()
                            .encode(qrisStr, BarcodeFormat.QR_CODE, 600, 600)
                        val b = Bitmap.createBitmap(bitMatrix.width,
                            bitMatrix.height, Bitmap.Config.RGB_565)
                        for (x in 0 until bitMatrix.width) {
                            for (y in 0 until bitMatrix.height) {
                                b.setPixel(x, y, if (bitMatrix.get(x, y))
                                    Color.BLACK else Color.WHITE)
                            }
                        }
                        b
                    } catch (_: Exception) { null }
                      catch (_: OutOfMemoryError) { null }
                }
                if (!isAdded || mySeq != topupSeq || activeTopupId != topupId) {
                    try { bmp?.recycle() } catch (_: Exception) {}
                    return@launch
                }
                if (bmp != null) {
                    ivQris.setImageBitmap(bmp)
                    ivQris.visibility = View.VISIBLE
                } else {
                    hideQrisImage()
                    tvQrisStatus.text = "⚠️ QR gagal ditampilkan. Jangan bayar dulu; tekan nominal yang sama untuk memuat ulang atau hubungi admin."
                    tvQrisStatus.setTextColor(Color.parseColor("#DC2626"))
                }
            }
            startPolling(activeTopupId)
        }
    }

    private fun startPolling(topupId: Int, immediate: Boolean = false) {
        if (view == null || topupId <= 0) return
        pollingJob?.cancel()
        val mySeq = topupSeq
        pollingJob = viewLifecycleOwner.lifecycleScope.launch {
            var tries = 0
            var terminal = false
            while (isActive && tries < 100) {
                tries++
                if (!(immediate && tries == 1)) delay(3000)
                if (mySeq != topupSeq || activeTopupId != topupId) break
                val statusJson = withContext(Dispatchers.IO) {
                    try {
                        val req = Request.Builder().url("${getBaseUrl()}/api/customer/app/customer/topup/status/$topupId")
                            .addHeader("Authorization", "Bearer ${getToken()}").build()
                        httpClient().newCall(req).execute().use { resp ->
                            if (resp.isSuccessful) resp.body?.string()?.let { JSONObject(it) } else null
                        }
                    } catch (_: Exception) { null }
                }
                if (!isAdded || mySeq != topupSeq || activeTopupId != topupId) break
                val data = if (net.gobes.billing.util.JsonRows.successTrue(statusJson))
                    statusJson?.optJSONObject("data") else null
                val respId = data?.let { strictLong(it, "id")?.toInt() }
                if (respId != topupId) continue
                val st = cleanQr(data, "status").lowercase()
                    .takeIf { it.isNotEmpty() }
                if (st == "paid" || st == "lunas" || st == "success" || st == "settlement") {
                    terminal = true
                    topupSeq++
                    clearPending()
                    hideQrisImage()
                    tvQrisStatus.text = "✅ PEMBAYARAN BERHASIL! SALDO BERTAMBAH"
                    tvQrisStatus.setTextColor(Color.parseColor("#16A34A"))
                    Toast.makeText(context, "🎉 Isi saldo berhasil!", Toast.LENGTH_LONG).show()
                    break
                }
                if (st in setOf("refunded", "expired", "failed", "cancelled", "canceled", "deny")) {
                    terminal = true
                    topupSeq++
                    clearPending()
                    hideQrisImage()
                    tvQrisStatus.text = if (st == "expired")
                        "❌ QRIS kedaluwarsa. Buat topup baru." else "❌ Topup gagal/dibatalkan. Buat topup baru."
                    tvQrisStatus.setTextColor(Color.parseColor("#DC2626"))
                    break
                }
            }
            if (!terminal && tries >= 100 && isAdded && mySeq == topupSeq)
                tvQrisStatus.text = "⏳ Belum terkonfirmasi. Saldo bertambah otomatis bila pembayaran masuk; tarik muat ulang untuk cek lagi."
        }
    }

    override fun onDestroyView() {
        pollingJob?.cancel()
        super.onDestroyView()
    }
}

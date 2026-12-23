package net.gobes.billing.ui.admin

import android.content.Context
import android.graphics.Color
import android.text.InputType
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.gobes.billing.CustomerApplication
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/** CRUD admin bersama: edit/hapus tersimpan server, sinkron web. */
object AdminCrud {
    data class Field(val key: String, val label: String, val numeric: Boolean = false)

    private fun post(fragment: Fragment, path: String, body: JSONObject, onDone: () -> Unit) {
        val ctx = fragment.context ?: return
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
                            resp.body?.string()?.let { JSONObject(it) }
                        }
                } catch (_: Exception) { null }
            }
            if (result?.optBoolean("success") == true) {
                Toast.makeText(ctx, result.optString("message", "Tersimpan"), Toast.LENGTH_SHORT).show()
                onDone()
            } else {
                Toast.makeText(ctx, result?.optString("message")?.takeIf { it.isNotBlank() }
                    ?: "Gagal menyimpan, coba lagi", Toast.LENGTH_LONG).show()
            }
        }
    }

    fun editDialog(fragment: Fragment, title: String, path: String, item: JSONObject?,
                   fields: List<Field>, onDone: () -> Unit) {
        val ctx = fragment.context ?: return
        val layout = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(48, 24, 48, 8) }
        val inputs = fields.map { f ->
            EditText(ctx).apply {
                hint = f.label
                if (f.numeric) inputType = InputType.TYPE_CLASS_NUMBER
                val v = item?.opt(f.key)
                if (v != null && v != JSONObject.NULL) setText(
                    if (v is Number && v.toDouble() % 1.0 == 0.0) v.toLong().toString() else v.toString())
                layout.addView(this)
            }
        }
        AlertDialog.Builder(ctx).setTitle(title).setView(layout)
            .setPositiveButton("Simpan") { _, _ ->
                val body = JSONObject()
                fields.forEachIndexed { i, f ->
                    val raw = inputs[i].text.toString().trim()
                    if (f.numeric) body.put(f.key, raw.toLongOrNull() ?: 0L) else body.put(f.key, raw)
                }
                post(fragment, path, body, onDone)
            }
            .setNegativeButton("Batal", null).show()
    }

    fun deleteConfirm(fragment: Fragment, label: String, path: String, onDone: () -> Unit) {
        val ctx = fragment.context ?: return
        AlertDialog.Builder(ctx).setTitle("Hapus $label?")
            .setMessage("Data dihapus dari server dan web. Tidak bisa dibatalkan.")
            .setPositiveButton("Hapus") { _, _ -> post(fragment, path, JSONObject(), onDone) }
            .setNegativeButton("Batal", null).show()
    }

    /** Baris tombol Edit | Hapus ringkas. */
    fun buttons(ctx: Context, onEdit: () -> Unit, onDelete: () -> Unit): LinearLayout {
        val row = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, 10, 0, 0) }
        fun btn(text: String, color: String, action: () -> Unit) = Button(ctx).apply {
            this.text = text; textSize = 12f; setTextColor(Color.WHITE)
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor(color))
            layoutParams = LinearLayout.LayoutParams(0, (44 * ctx.resources.displayMetrics.density).toInt(), 1f)
                .apply { setMargins(0, 0, 8, 0) }
            setOnClickListener { action() }
        }
        row.addView(btn("✏️ Edit", "#0284C7", onEdit))
        row.addView(btn("🗑️ Hapus", "#DC2626", onDelete))
        return row
    }
}

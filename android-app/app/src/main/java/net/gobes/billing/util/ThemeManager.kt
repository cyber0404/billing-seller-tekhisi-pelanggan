package net.gobes.billing.util

import android.app.Activity
import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.ImageView
import android.widget.LinearLayout
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable as GD
import androidx.appcompat.app.AppCompatDelegate
import androidx.cardview.widget.CardView
import androidx.core.graphics.ColorUtils
import com.google.android.material.button.MaterialButton

/**
 * Tema Gelap / Redup / Terang (+ Ikut HP), palet sama persis web Billing
 * (public/css/admin.css html[data-theme=dark|dim|light]). Default Redup,
 * tersimpan di HP (SharedPreferences), berlaku semua peran.
 *
 * Layar lama memakai warna hex tetap; tema diterapkan dengan memetakan
 * warna lama ke peran palet (bg/bg2/bg3/teks/muted/aksen) pada pohon view,
 * status bar, dan bottom nav. Dialog bawaan mengikuti mode malam
 * AppCompatDelegate. Teks di atas tombol berwarna jenuh tetap putih agar
 * kontras tidak hilang di tema Terang.
 */
object ThemeManager {
    const val MODE_DARK = "dark"
    const val MODE_DIM = "dim"
    const val MODE_LIGHT = "light"
    const val MODE_SYSTEM = "system"

    data class Palette(
        val bg: Int, val bg2: Int, val bg3: Int,
        val text: Int, val muted: Int, val primary: Int, val isLight: Boolean
    )

    // Palet web Billing (admin.css), jangan diubah tanpa menyamakan web.
    val DARK = Palette(c("#0B1220"), c("#111A2E"), c("#1A2742"), c("#E8EEF7"), c("#9FB0C3"), c("#38BDF8"), false)
    val DIM = Palette(c("#1C2739"), c("#24334D"), c("#2D405F"), c("#EEF4FB"), c("#B8C7DA"), c("#38BDF8"), false)
    val LIGHT = Palette(c("#F4F1E8"), c("#FFFDF7"), c("#EDE8DA"), c("#1E293B"), c("#5B6B7F"), c("#2563EB"), true)

    private fun c(hex: String): Int = Color.parseColor(hex)

    fun mode(context: Context): String =
        context.getSharedPreferences("gobes_theme", Context.MODE_PRIVATE)
            .getString("mode", MODE_DIM) ?: MODE_DIM

    fun setMode(context: Context, mode: String) {
        context.getSharedPreferences("gobes_theme", Context.MODE_PRIVATE)
            .edit().putString("mode", mode).apply()
        applyNightMode(context)
    }

    fun palette(context: Context): Palette = when (mode(context)) {
        MODE_DARK -> DARK
        MODE_LIGHT -> LIGHT
        MODE_SYSTEM -> if (isSystemNight(context)) DARK else LIGHT
        else -> DIM
    }

    /** Ukuran tulisan Normal (1.0) / Besar (1.15), tersimpan di HP. */
    fun fontScale(context: Context): Float =
        context.getSharedPreferences("gobes_theme", Context.MODE_PRIVATE)
            .getFloat("font_scale", 1.0f)
    fun setFontScale(context: Context, scale: Float) {
        context.getSharedPreferences("gobes_theme", Context.MODE_PRIVATE)
            .edit().putFloat("font_scale", scale).apply()
    }
    fun wrapFontScale(base: Context): Context {
        val scale = fontScale(base)
        if (scale == 1.0f) return base
        val config = Configuration(base.resources.configuration)
        config.fontScale = scale
        return base.createConfigurationContext(config)
    }

    fun paletteFor(mode: String, context: Context): Palette = when (mode) {
        MODE_DARK -> DARK
        MODE_LIGHT -> LIGHT
        MODE_SYSTEM -> if (isSystemNight(context)) DARK else LIGHT
        else -> DIM
    }

    private fun isSystemNight(context: Context): Boolean =
        (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES

    /** Dialog/menu bawaan Material ikut terang/gelap tema terpilih. */
    fun applyNightMode(context: Context) {
        AppCompatDelegate.setDefaultNightMode(
            when (mode(context)) {
                MODE_LIGHT -> AppCompatDelegate.MODE_NIGHT_NO
                MODE_SYSTEM -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
                else -> AppCompatDelegate.MODE_NIGHT_YES
            }
        )
    }

    fun applyToActivity(activity: Activity) {
        val p = palette(activity)
        try {
            activity.window.statusBarColor = p.bg2
            activity.window.navigationBarColor = p.bg2
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                var flags = activity.window.decorView.systemUiVisibility
                flags = if (p.isLight)
                    flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                else flags and View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR.inv()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    flags = if (p.isLight)
                        flags or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
                    else flags and View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR.inv()
                }
                @Suppress("DEPRECATION")
                activity.window.decorView.systemUiVisibility = flags
            }
            activity.window.setBackgroundDrawable(ColorDrawable(p.bg))
        } catch (_: Exception) {}
        applyToViewTree(activity.window.decorView, p)
    }

    // Warna lama -> peran palet.
    private fun bgMap(p: Palette): Map<Int, Int> = mapOf(
        c("#0F172A") to p.bg, c("#0B132B") to p.bg, c("#050B1D") to p.bg,
        c("#0B1220") to p.bg, c("#101827") to p.bg2, c("#131D31") to p.bg2,
        c("#1E293B") to p.bg2, c("#1C2541") to p.bg2, c("#111C38") to p.bg2,
        c("#132742") to p.bg2, c("#161B22") to p.bg2, c("#111A2E") to p.bg2,
        c("#334155") to p.bg3, c("#1A2742") to p.bg3, c("#21262D") to p.bg3,
        // Lencana tint gelap -> tint terang di tema Terang, tetap di gelap/redup.
        c("#153728") to if (p.isLight) c("#DCFCE7") else c("#153728"),
        c("#371515") to if (p.isLight) c("#FEE2E2") else c("#371515"),
        c("#372E15") to if (p.isLight) c("#FEF3C7") else c("#372E15"),
        c("#3B1020") to if (p.isLight) c("#FFF1F2") else c("#3B1020"),
        c("#292018") to if (p.isLight) c("#FEF3C7") else c("#292018"),
        c("#2D2418") to if (p.isLight) c("#FEF3C7") else c("#2D2418"),
        c("#451A03") to if (p.isLight) c("#FFEDD5") else c("#451A03"),
        c("#450A0A") to if (p.isLight) c("#FEE2E2") else c("#450A0A"),
        c("#713F12") to if (p.isLight) c("#FEF9C3") else c("#713F12"),
        c("#7F1D1D") to if (p.isLight) c("#FEE2E2") else c("#7F1D1D"),
        c("#253347") to p.bg2, c("#0B1120") to p.bg, c("#1C2541") to p.bg2
    )

    private fun textMap(p: Palette): Map<Int, Int> = mapOf(
        c("#FFFFFF") to p.text, c("#E2E8F0") to p.text, c("#F8FAFC") to p.text,
        c("#E8EEF7") to p.text, c("#EEF4FB") to p.text,
        c("#94A3B8") to p.muted, c("#CBD5E1") to p.muted, c("#64748B") to p.muted,
        c("#9FB0C3") to p.muted, c("#B8C7DA") to p.muted,
        c("#38BDF8") to if (p.isLight) c("#0369A1") else p.primary,
        c("#7DD3FC") to if (p.isLight) c("#0369A1") else p.primary,
        c("#4ADE80") to if (p.isLight) c("#15803D") else c("#4ADE80"),
        c("#FACC15") to if (p.isLight) c("#B45309") else c("#FACC15"),
        c("#FBBF24") to if (p.isLight) c("#B45309") else c("#FBBF24"),
        c("#FDE68A") to if (p.isLight) c("#92400E") else c("#FDE68A"),
        c("#F87171") to if (p.isLight) c("#B91C1C") else c("#F87171"),
        c("#FCA5A5") to if (p.isLight) c("#B91C1C") else c("#FCA5A5"),
        c("#FECACA") to if (p.isLight) c("#991B1B") else c("#FECACA"),
        c("#FECDD3") to if (p.isLight) c("#9F1239") else c("#FECDD3")
    )

    fun applyToViewTree(root: View, p: Palette) {
        val bg = bgMap(p)
        val tx = textMap(p)
        fun walk(v: View) {
            try {
                // Latar
                when (val d = v.background) {
                    is ColorDrawable -> bg[d.color]?.let { if (it != d.color) v.setBackgroundColor(it) }
                    is GradientDrawable -> {
                        val col = try { d.color?.defaultColor } catch (_: Exception) { null }
                        if (col != null) bg[col]?.let { if (it != col) d.setColor(it) }
                    }
                }
                if (v is CardView) {
                    val col = v.cardBackgroundColor.defaultColor
                    bg[col]?.let { if (it != col) v.setCardBackgroundColor(it) }
                }
                if (v is MaterialButton) {
                    val tint = v.backgroundTintList?.defaultColor
                    if (tint != null) bg[tint]?.let {
                        if (it != tint) v.backgroundTintList = ColorStateList.valueOf(it)
                    }
                }
                // Ikon: tint putih/pudar lama dipetakan ke palet agar
                // tidak hilang di tema Terang (FAB mic dikecualikan:
                // ikon putih di atas ungu jenuh tetap kontras).
                if (v is ImageView && v !is com.google.android.material.floatingactionbutton.FloatingActionButton) {
                    val tint = v.imageTintList?.defaultColor
                    if (tint != null) tx[tint]?.let {
                        if (it != tint) v.imageTintList = ColorStateList.valueOf(it)
                    }
                }
                // Teks: tombol berlatar jenuh/gelap tetap putih (kontras).
                if (v is TextView) {
                    // Teks di atas latar jenuh/gelap (tombol/header biru)
                    // tetap putih, tidak dipetakan jadi teks gelap.
                    val onSaturatedButton = run {
                        val tint = (v as? MaterialButton)?.backgroundTintList?.defaultColor
                        val back = (v.background as? ColorDrawable)?.color
                        val col = tint ?: back
                        col != null && ColorUtils.calculateLuminance(col) < 0.35 &&
                            bg[col] == null
                    }
                    if (!onSaturatedButton) {
                        val cur = v.currentTextColor
                        tx[cur]?.let { if (it != cur) v.setTextColor(it) }
                        if (v is EditText) {
                            val hint = v.currentHintTextColor
                            tx[hint]?.let { if (it != hint) v.setHintTextColor(it) }
                        }
                    }
                }
            } catch (_: Exception) {}
            if (v is ViewGroup) for (i in 0 until v.childCount) walk(v.getChildAt(i))
        }
        walk(root)
    }

    /** Pemilih tema dengan pratinjau warna (bg/kartu/aksen) tiap pilihan. */
    fun buildPicker(context: Context, onPicked: (String) -> Unit, onFontPicked: (Float) -> Unit = {}): View {
        val dp = context.resources.displayMetrics.density
        fun d(v: Int) = (v * dp).toInt()
        val current = mode(context)
        val p = palette(context)
        val root = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(d(14), d(12), d(14), d(12))
            background = GD().apply { setColor(p.bg2); cornerRadius = d(14).toFloat() }
        }
        root.addView(TextView(context).apply {
            text = "🎨 Tampilan — Warna Tema"
            setTextColor(p.text); textSize = 14f; typeface = Typeface.DEFAULT_BOLD
        })
        root.addView(TextView(context).apply {
            text = "Palet sama dengan web Billing. Tersimpan di HP ini untuk semua peran."
            setTextColor(p.muted); textSize = 11.5f; setPadding(0, d(2), 0, d(10))
        })
        val options = listOf(
            MODE_DIM to "Redup", MODE_DARK to "Gelap",
            MODE_LIGHT to "Terang", MODE_SYSTEM to "Ikut HP"
        )
        for ((value, label) in options) {
            val pal = paletteFor(value, context)
            val selected = value == current
            val row = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = android.view.Gravity.CENTER_VERTICAL
                setPadding(d(12), d(10), d(12), d(10))
                background = GD().apply {
                    setColor(pal.bg); cornerRadius = d(12).toFloat()
                    if (selected) setStroke(d(2), pal.primary)
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { setMargins(0, 0, 0, d(8)) }
                isClickable = true; isFocusable = true
                contentDescription = "Tema $label" + if (selected) ", terpilih" else ""
                setOnClickListener { onPicked(value) }
            }
            // Pratinjau: lingkaran bg, kartu, aksen.
            for (col in listOf(pal.bg2, pal.bg3, pal.primary)) {
                row.addView(View(context).apply {
                    layoutParams = LinearLayout.LayoutParams(d(22), d(22))
                        .apply { marginEnd = d(6) }
                    background = GD().apply {
                        shape = GD.OVAL; setColor(col)
                        setStroke(d(1), pal.muted)
                    }
                })
            }
            row.addView(TextView(context).apply {
                text = label + if (value == MODE_DIM) " (bawaan)" else ""
                setTextColor(pal.text); textSize = 13.5f
                typeface = if (selected) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            if (selected) row.addView(TextView(context).apply {
                text = "✓ Terpilih"; setTextColor(pal.primary)
                textSize = 12f; typeface = Typeface.DEFAULT_BOLD
            })
            root.addView(row)
        }
        root.addView(TextView(context).apply {
            text = "Ukuran Tulisan"
            setTextColor(p.text); textSize = 13f; typeface = Typeface.DEFAULT_BOLD
            setPadding(0, d(6), 0, d(8))
        })
        val fontRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        for ((scale, label) in listOf(1.0f to "Normal", 1.15f to "Besar")) {
            val selected = fontScale(context) == scale
            fontRow.addView(Button(context).apply {
                text = (if (selected) "✓ " else "") + label
                textSize = if (scale > 1f) 15f else 13f
                isAllCaps = false
                minHeight = d(48); minimumHeight = d(48)
                setTextColor(if (selected) Color.WHITE else p.text)
                backgroundTintList = ColorStateList.valueOf(if (selected) p.primary else p.bg3)
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    .apply { marginEnd = d(8) }
                setOnClickListener { onFontPicked(scale) }
            })
        }
        root.addView(fontRow)
        return root
    }
}

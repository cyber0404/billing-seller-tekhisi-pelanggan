package net.gobes.billing.util

import android.app.Activity
import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.content.res.Resources
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.ImageView
import android.widget.LinearLayout
import android.webkit.WebView
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable as GD
import androidx.appcompat.app.AppCompatDelegate
import androidx.cardview.widget.CardView
import androidx.core.graphics.ColorUtils


/** dp -> pixel layar. Satu-satunya jalan ukuran programatik: jangan
 * menulis pixel mentah (setPadding(32,...) menyusut di HP rapat). */
fun dpPx(dp: Int): Int = (dp * Resources.getSystem().displayMetrics.density).toInt()
fun dpPxF(dp: Float): Float = dp * Resources.getSystem().displayMetrics.density
fun View.setPaddingDp(left: Int, top: Int, right: Int, bottom: Int) =
    setPadding(dpPx(left), dpPx(top), dpPx(right), dpPx(bottom))
fun ViewGroup.MarginLayoutParams.setMarginsDp(left: Int, top: Int, right: Int, bottom: Int) =
    setMargins(dpPx(left), dpPx(top), dpPx(right), dpPx(bottom))

/**
 * Parser tanggal server KETAT satu-satunya: non-lenient (bulan 13 /
 * 31 Feb TIDAK bergeser jadi tanggal lain), seluruh teks wajib
 * habis terparse (sisa sampah di belakang = rusak), zona polos
 * (tanpa offset) = Asia/Jakarta, 'Z' = UTC, offset eksplisit
 * dihormati. Rusak/hilang = null (belum terbaca), bukan tebakan.
 */
fun parseTanggalIdMillis(raw: String?): Long? {
    val v = raw?.trim().orEmpty()
    if (v.isBlank() || v == "-" || v.equals("null", true) ||
        v.equals("undefined", true)) return null
    // (pola, zona parser; null = offset di dalam teks)
    val patterns = listOf<Pair<String, String?>>(
        "yyyy-MM-dd'T'HH:mm:ss.SSSXXX" to null,
        "yyyy-MM-dd'T'HH:mm:ssXXX" to null,
        "yyyy-MM-dd HH:mm:ssXXX" to null,
        "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'" to "UTC",
        "yyyy-MM-dd'T'HH:mm:ss'Z'" to "UTC",
        "yyyy-MM-dd'T'HH:mm:ss.SSS" to "Asia/Jakarta",
        "yyyy-MM-dd'T'HH:mm:ss" to "Asia/Jakarta",
        "yyyy-MM-dd'T'HH:mm" to "Asia/Jakarta",
        "yyyy-MM-dd HH:mm:ss" to "Asia/Jakarta",
        "yyyy-MM-dd HH:mm" to "Asia/Jakarta",
        "yyyy-MM-dd" to "Asia/Jakarta"
    )
    for ((pat, zone) in patterns) {
        try {
            val parser = java.text.SimpleDateFormat(pat, java.util.Locale.ROOT)
                .apply { isLenient = false }
            if (zone != null) parser.timeZone = java.util.TimeZone.getTimeZone(zone)
            val pos = java.text.ParsePosition(0)
            val parsed = parser.parse(v, pos) ?: continue
            if (pos.index != v.length) continue
            val year = java.util.Calendar.getInstance(
                java.util.TimeZone.getTimeZone("Asia/Jakarta")
            ).apply { timeInMillis = parsed.time }.get(java.util.Calendar.YEAR)
            if (year !in 1990..2100) continue
            return parsed.time
        } catch (_: Exception) { /* coba pola berikut */ }
    }
    return null
}

/** Tanggal server -> tampilan Indonesia WIB; rusak = jujur belum
 * terbaca, bukan tanggal mentah/Inggris/geseran lenient. */
fun formatTanggalId(raw: String?, withTime: Boolean = true): String {
    val ms = parseTanggalIdMillis(raw) ?: return "tanggal belum terbaca"
    val hasTime = raw?.contains(Regex("[T ]\\d{2}:\\d{2}")) == true
    val out = java.text.SimpleDateFormat(
        if (withTime && hasTime) "d MMMM yyyy, HH.mm" else "d MMMM yyyy",
        java.util.Locale("id", "ID")
    ).apply { timeZone = java.util.TimeZone.getTimeZone("Asia/Jakarta") }
    return out.format(java.util.Date(ms)) +
        if (withTime && hasTime) " WIB" else ""
}

/** Desimal tampilan Indonesia (koma): kecepatan/jarak/ukuran/persen.
 * Koordinat GPS pengecualian (titik, format data) dan tidak ditampilkan
 * mentah ke pengguna. */
fun formatDesimalId(value: Double, decimals: Int = 1): String =
    String.format(java.util.Locale("id", "ID"), "%.${decimals}f", value)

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
    val LIGHT = Palette(c("#F4F1E8"), c("#FFFDF7"), c("#EDE8DA"), c("#1E293B"), c("#52637A"), c("#2563EB"), true)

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
    /** Tema web Billing (app-theme) dari pilihan APK: Ikut HP
     * diterjemahkan ke Gelap/Terang nyata, bukan 'system' mentah. */
    fun webTheme(context: Context): String = when (mode(context)) {
        MODE_DARK -> "dark"
        MODE_LIGHT -> "light"
        MODE_SYSTEM -> if (isSystemNight(context)) "dark" else "light"
        else -> "dim"
    }

    /** Tulisan Besar APK (1,15) -> textZoom WebView 115; Normal 100. */
    fun webTextZoom(context: Context): Int =
        (fontScale(context) * 100).toInt().coerceIn(100, 115)

    /** Teruskan tema + ukuran tulisan APK ke halaman web di WebView
     * (peta/Main/NOC TV): tulis app-theme ke localStorage halaman,
     * pasang atribut tema di tempat, kabari grafik lewat event
     * gobes-theme-change. Tanpa reload: atribut hanya diganti bila
     * beda, jadi memanggil ini tiap onPageFinished tidak berputar. */
    fun applyToWebView(webView: WebView) {
        try {
            webView.settings.textZoom = webTextZoom(webView.context)
            val t = webTheme(webView.context)
            webView.evaluateJavascript(
                "(function(){try{var t='$t';" +
                    "if(localStorage.getItem('app-theme')!==t)" +
                    "localStorage.setItem('app-theme',t);" +
                    "localStorage.setItem('gobes-theme-mode','manual');" +
                    "var d=document.documentElement;" +
                    "if(d.getAttribute('data-theme')!==t)" +
                    "d.setAttribute('data-theme',t);" +
                    "if(d.getAttribute('data-app-theme')!==t)" +
                    "d.setAttribute('data-app-theme',t);" +
                    "d.classList.toggle('light-theme',t==='light');" +
                    "if(document.body)document.body.classList" +
                    ".toggle('light-theme',t==='light');" +
                    // Label/ikon tombol tema web ikut tema APK,
                    // tidak basi: semua varian (admin gobes-ui,
                    // peran theme_bootstrap, login/isolated).
                    "var L={light:'Terang',dim:'Redup',dark:'Gelap'}[t];" +
                    "if(document.querySelectorAll){" +
                    "var q=function(sel){return document.querySelectorAll(sel);};" +
                    "Array.prototype.forEach.call(" +
                    "q('.gobes-theme-label,.gobes-role-theme-label,#themeLabel')," +
                    "function(e){e.textContent=L;});" +
                    "var ic=t==='light'?'bi-sun-fill':" +
                    "t==='dim'?'bi-cloud-moon-fill':'bi-moon-stars-fill';" +
                    "Array.prototype.forEach.call(q('.theme-toggle-icon')," +
                    "function(e){e.className='bi '+ic+' theme-toggle-icon';});" +
                    "Array.prototype.forEach.call(q('#themeToggle i')," +
                    "function(e){e.className='bi '+ic;});" +
                    "Array.prototype.forEach.call(" +
                    "q('.theme-toggle-btn,.gobes-role-theme-btn,#themeToggle')," +
                    "function(b){b.title='Tema: '+L+' (tekan ganti)';" +
                    "b.setAttribute('aria-label'," +
                    "'Tema '+L+', tekan untuk ganti tema');});" +
                    "}" +
                    "window.dispatchEvent(new CustomEvent(" +
                    "'gobes-theme-change',{detail:{theme:t}}));" +
                    "}catch(e){}})()",
                null
            )
        } catch (_: Exception) {}
    }

    fun wrapFontScale(base: Context): Context {
        val scale = fontScale(base)
        if (scale == 1.0f) return base
        val config = Configuration(base.resources.configuration)
        // Besar = 1,15x tulisan HP saat ini, bukan menimpa setelan
        // aksesibilitas HP (yang sudah besar tidak boleh menyusut).
        config.fontScale = (config.fontScale * scale).coerceAtMost(1.6f)
        return base.createConfigurationContext(config)
    }

    // Audit34 #13: listener layout per activity dicatat agar
    // bisa dilepas (destroy/detach/install ulang), tidak
    // menumpuk dan tidak memindai pohon selamanya.
    private val installListeners =
        java.util.WeakHashMap<Activity,
            android.view.ViewTreeObserver.OnGlobalLayoutListener>()

    /** Pasang tema + tulisan ke activity mana pun (Splash/Login/
     * Server/Payment/kritis/dialog ikut), termasuk view yang baru
     * dirender sesudah data datang. Layout beruntun di-debounce:
     * pewarnaan jalan sekali sesudah layout tenang, dan hanya
     * view baru/berubah yang diwarnai (sidik jari per view). */
    fun install(activity: Activity) {
        applyToActivity(activity)
        uninstall(activity)
        val decor = activity.window.decorView
        var pending: Runnable? = null
        val listener =
            android.view.ViewTreeObserver.OnGlobalLayoutListener {
                if (activity.isFinishing || activity.isDestroyed) {
                    uninstall(activity)
                    return@OnGlobalLayoutListener
                }
                pending?.let { decor.removeCallbacks(it) }
                val run = Runnable {
                    pending = null
                    if (!activity.isFinishing && !activity.isDestroyed) {
                        applyToViewTree(decor, palette(activity))
                    }
                }
                pending = run
                decor.postDelayed(run, 350)
            }
        installListeners[activity] = listener
        decor.viewTreeObserver.addOnGlobalLayoutListener(listener)
        decor.addOnAttachStateChangeListener(
            object : View.OnAttachStateChangeListener {
                override fun onViewAttachedToWindow(v: View) {}
                override fun onViewDetachedFromWindow(v: View) {
                    pending?.let { decor.removeCallbacks(it) }
                    uninstall(activity)
                    decor.removeOnAttachStateChangeListener(this)
                }
            })
    }

    /** Lepas listener tema activity (panggil di onDestroy). */
    fun uninstall(activity: Activity) {
        val listener = installListeners.remove(activity) ?: return
        try {
            val observer = activity.window.decorView.viewTreeObserver
            if (observer.isAlive) {
                observer.removeOnGlobalLayoutListener(listener)
            }
        } catch (_: Exception) {}
    }

    fun paletteFor(mode: String, context: Context): Palette = when (mode) {
        MODE_DARK -> DARK
        MODE_LIGHT -> LIGHT
        MODE_SYSTEM -> if (isSystemNight(context)) DARK else LIGHT
        else -> DIM
    }

    /** Audit45 R4: latar jendela frame pertama ikut tema pilihan.
     * Tema manifest berlatar gelap tetap: recreate ganti ukuran
     * tulisan di tema Terang/Redup berkilat gelap sebelum
     * applyToActivity jalan. Activity memasang style ini sebelum
     * super.onCreate/setContentView. */
    fun windowStyleRes(context: Context): Int = when (mode(context)) {
        MODE_LIGHT -> net.gobes.billing.R.style.Theme_GobesNetBilling_Light
        MODE_DARK -> net.gobes.billing.R.style.Theme_GobesNetBilling_Dark
        MODE_SYSTEM -> if (isSystemNight(context))
            net.gobes.billing.R.style.Theme_GobesNetBilling_Dark
            else net.gobes.billing.R.style.Theme_GobesNetBilling_Light
        else -> net.gobes.billing.R.style.Theme_GobesNetBilling_Dim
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
        c("#253347") to p.bg2, c("#0B1120") to p.bg, c("#1C2541") to p.bg2,
        // Warna palet tema lain -> peran yang sama, agar ganti tema
        // di tempat (tanpa recreate) tidak menyisakan warna tema lama.
        c("#1C2739") to p.bg, c("#F4F1E8") to p.bg,
        // Putih murni TIDAK dipetakan: kartu QR harus tetap putih.
        c("#24334D") to p.bg2, c("#FFFDF7") to p.bg2,
        c("#2D405F") to p.bg3, c("#EDE8DA") to p.bg3,
        // Audit16: kolom ketik + kontainer/lencana gelap yang dulu
        // tak terpetakan (teks anak gelap di atasnya saat Terang).
        c("#1A2639") to p.bg3,
        c("#0C2D3D") to if (p.isLight) c("#E0F2FE") else c("#0C2D3D"),
        c("#14532D") to if (p.isLight) c("#DCFCE7") else c("#14532D"),
        c("#854D0E") to if (p.isLight) c("#FEF3C7") else c("#854D0E"),
        c("#991B1B") to if (p.isLight) c("#FEE2E2") else c("#991B1B"),
        c("#164E63") to if (p.isLight) c("#CFFAFE") else c("#164E63"),
        c("#132034") to p.bg3, c("#102A1E") to if (p.isLight) c("#DCFCE7") else c("#102A1E"),
        c("#23354E") to p.bg3, c("#1B3A57") to p.bg2,
        c("#27272A") to if (p.isLight) c("#E7E5E4") else c("#27272A"),
        c("#1E1B4B") to if (p.isLight) c("#EDE9FE") else c("#1E1B4B"),
        c("#064E3B") to if (p.isLight) c("#D1FAE5") else c("#064E3B"),
        c("#134E4A") to if (p.isLight) c("#CCFBF1") else c("#134E4A"),
        c("#78350F") to if (p.isLight) c("#FEF3C7") else c("#78350F"),
        c("#166534") to if (p.isLight) c("#DCFCE7") else c("#166534"),
        c("#581C87") to if (p.isLight) c("#F3E8FF") else c("#581C87"),
        c("#155E75") to if (p.isLight) c("#CFFAFE") else c("#155E75"),
        c("#374151") to p.bg3, c("#475569") to p.bg3,
        // Tint terang hasil petakan di atas -> kembali gelap di Gelap/Redup
        // (ganti tema di tempat tanpa recreate).
        c("#E0F2FE") to if (p.isLight) c("#E0F2FE") else c("#0C2D3D"),
        c("#CFFAFE") to if (p.isLight) c("#CFFAFE") else c("#164E63"),
        c("#D1FAE5") to if (p.isLight) c("#D1FAE5") else c("#064E3B"),
        c("#CCFBF1") to if (p.isLight) c("#CCFBF1") else c("#134E4A"),
        c("#EDE9FE") to if (p.isLight) c("#EDE9FE") else c("#1E1B4B"),
        c("#F3E8FF") to if (p.isLight) c("#F3E8FF") else c("#581C87"),
        c("#E7E5E4") to if (p.isLight) c("#E7E5E4") else c("#27272A"),
        // Latar jenuh terang -> versi gelap agar teks putih kontras
        // >= 4,5 di semua tema (tombol/lencana berwarna).
        c("#16A34A") to c("#15803D"), c("#22C55E") to c("#15803D"),
        c("#DC2626") to c("#B91C1C"), c("#D97706") to c("#B45309"),
        c("#0284C7") to c("#0369A1"), c("#0EA5E9") to c("#0369A1"),
        c("#059669") to c("#047857"), c("#0D9488") to c("#0F766E"),
        c("#0891B2") to c("#155E75"), c("#EA580C") to c("#C2410C"),
        c("#F97316") to c("#C2410C"), c("#EAB308") to c("#854D0E"),
        c("#CA8A04") to c("#854D0E"), c("#7C3AED") to c("#6D28D9"),
        c("#9333EA") to c("#7E22CE"), c("#6366F1") to c("#4F46E5"),
        // Audit26: menuButton/tint lama tak terpetakan (putih < 4,5).
        c("#3B82F6") to c("#1D4ED8"), c("#F59E0B") to c("#B45309"),
        c("#8B5CF6") to c("#6D28D9"), c("#EF4444") to c("#B91C1C"),
        c("#10B981") to c("#047857"), c("#25D366") to c("#15803D"),
        c("#4F46E5") to c("#4F46E5"),
        c("#1E40AF") to c("#1E40AF"), c("#1E3A8A") to c("#1E3A8A"),
        // Tint lencana terang -> kembali gelap di tema Gelap/Redup.
        c("#DCFCE7") to if (p.isLight) c("#DCFCE7") else c("#153728"),
        c("#FEE2E2") to if (p.isLight) c("#FEE2E2") else c("#371515"),
        c("#FEF3C7") to if (p.isLight) c("#FEF3C7") else c("#372E15"),
        c("#FFF1F2") to if (p.isLight) c("#FFF1F2") else c("#3B1020"),
        c("#FFEDD5") to if (p.isLight) c("#FFEDD5") else c("#451A03"),
        c("#FEF9C3") to if (p.isLight) c("#FEF9C3") else c("#713F12")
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
        c("#FECDD3") to if (p.isLight) c("#9F1239") else c("#FECDD3"),
        // Teks/muted palet tema lain -> peran sama (ganti tema di tempat).
        c("#1E293B") to p.text, c("#5B6B7F") to p.muted, c("#52637A") to p.muted,
        // Warna status: versi terang cukup kontras di latar terang,
        // versi cerah kembali di latar gelap.
        c("#10B981") to if (p.isLight) c("#047857") else c("#10B981"),
        c("#047857") to if (p.isLight) c("#047857") else c("#10B981"),
        c("#EF4444") to if (p.isLight) c("#B91C1C") else c("#F87171"),
        c("#B91C1C") to if (p.isLight) c("#B91C1C") else c("#F87171"),
        c("#F59E0B") to if (p.isLight) c("#B45309") else c("#FBBF24"),
        c("#D97706") to if (p.isLight) c("#B45309") else c("#FBBF24"),
        c("#B45309") to if (p.isLight) c("#B45309") else c("#FBBF24"),
        c("#8B5CF6") to if (p.isLight) c("#6D28D9") else c("#A78BFA"),
        c("#A78BFA") to if (p.isLight) c("#6D28D9") else c("#A78BFA"),
        c("#6D28D9") to if (p.isLight) c("#6D28D9") else c("#A78BFA"),
        c("#3B82F6") to if (p.isLight) c("#1D4ED8") else c("#7DD3FC"),
        c("#93C5FD") to if (p.isLight) c("#1D4ED8") else c("#93C5FD"),
        c("#1D4ED8") to if (p.isLight) c("#1D4ED8") else c("#7DD3FC"),
        c("#0369A1") to if (p.isLight) c("#0369A1") else p.primary,
        c("#2563EB") to if (p.isLight) c("#1D4ED8") else p.primary,
        c("#15803D") to if (p.isLight) c("#15803D") else c("#4ADE80"),
        c("#92400E") to if (p.isLight) c("#92400E") else c("#FDE68A"),
        c("#991B1B") to if (p.isLight) c("#991B1B") else c("#FECACA"),
        c("#9F1239") to if (p.isLight) c("#9F1239") else c("#FECDD3"),
        c("#A7F3D0") to if (p.isLight) c("#065F46") else c("#A7F3D0"),
        c("#065F46") to if (p.isLight) c("#065F46") else c("#A7F3D0"),
        // Audit16: warna teks/icon jenuh + pastel yang dulu tak
        // terpetakan; versi Terang cukup gelap, versi gelap cerah.
        c("#16A34A") to if (p.isLight) c("#15803D") else c("#4ADE80"),
        c("#22C55E") to if (p.isLight) c("#15803D") else c("#4ADE80"),
        c("#DC2626") to if (p.isLight) c("#B91C1C") else c("#F87171"),
        c("#0284C7") to if (p.isLight) c("#0369A1") else c("#38BDF8"),
        c("#0EA5E9") to if (p.isLight) c("#0369A1") else c("#38BDF8"),
        c("#60A5FA") to if (p.isLight) c("#1D4ED8") else c("#93C5FD"),
        c("#059669") to if (p.isLight) c("#047857") else c("#34D399"),
        c("#34D399") to if (p.isLight) c("#047857") else c("#34D399"),
        c("#0D9488") to if (p.isLight) c("#0F766E") else c("#2DD4BF"),
        c("#0F766E") to if (p.isLight) c("#0F766E") else c("#2DD4BF"),
        c("#0891B2") to if (p.isLight) c("#155E75") else c("#22D3EE"),
        c("#7C3AED") to if (p.isLight) c("#6D28D9") else c("#A78BFA"),
        c("#9333EA") to if (p.isLight) c("#7E22CE") else c("#C084FC"),
        c("#6366F1") to if (p.isLight) c("#4338CA") else c("#A5B4FC"),
        c("#A5B4FC") to if (p.isLight) c("#4338CA") else c("#A5B4FC"),
        c("#475569") to if (p.isLight) c("#475569") else c("#CBD5E1"),
        c("#EA580C") to if (p.isLight) c("#C2410C") else c("#FB923C"),
        c("#F97316") to if (p.isLight) c("#C2410C") else c("#FB923C"),
        c("#EAB308") to if (p.isLight) c("#854D0E") else c("#FACC15"),
        c("#CA8A04") to if (p.isLight) c("#854D0E") else c("#FACC15"),
        c("#166534") to if (p.isLight) c("#166534") else c("#86EFAC"),
        c("#14532D") to if (p.isLight) c("#14532D") else c("#86EFAC"),
        c("#854D0E") to if (p.isLight) c("#854D0E") else c("#FDE68A"),
        c("#164E63") to if (p.isLight) c("#164E63") else c("#A5F3FC"),
        c("#0C2D3D") to if (p.isLight) c("#0C2D3D") else c("#BAE6FD")
    )

    // Tombol berlatar jenuh gelap tetap berwarna di semua tema
    // (teks putihnya sudah kontras); yang dipetakan ke tint terang
    // hanya kontainer/kartu/lencana, bukan tint tombol.
    private val saturatedButtonBg = setOf(
        "#0C2D3D", "#14532D", "#854D0E", "#991B1B", "#164E63",
        "#166534", "#581C87", "#155E75", "#064E3B", "#134E4A",
        "#78350F", "#1E3A8A", "#1E40AF", "#7F1D1D", "#450A0A",
        "#451A03", "#713F12", "#15803D", "#B91C1C", "#B45309",
        "#0369A1", "#047857", "#0F766E", "#C2410C", "#6D28D9",
        "#7E22CE", "#4F46E5", "#2563EB", "#1D4ED8", "#DC2626"
    ).map { c(it) }.toSet()

    /** Cari petakan warna; alfa dipertahankan (mis. #1538BDF8). */
    private fun mapped(map: Map<Int, Int>, color: Int): Int? {
        map[color]?.let { return it }
        val alpha = Color.alpha(color)
        if (alpha == 255) return null
        val rgb = Color.rgb(Color.red(color), Color.green(color), Color.blue(color))
        val hit = map[rgb] ?: return null
        return Color.argb(alpha, Color.red(hit), Color.green(hit), Color.blue(hit))
    }

    private val textMapDim by lazy { textMap(DIM) }
    private val textMapLight by lazy { textMap(LIGHT) }
    // Peta warna dibangun sekali per palet (dulu ~150
    // Color.parseColor tiap apply, tiap layout ter-throttle).
    private val bgMaps = java.util.WeakHashMap<Palette, Map<Int, Int>>()
    private val textMaps = java.util.WeakHashMap<Palette, Map<Int, Int>>()
    private fun bgMapCached(p: Palette): Map<Int, Int> =
        synchronized(bgMaps) { bgMaps.getOrPut(p) { bgMap(p) } }
    private fun textMapCached(p: Palette): Map<Int, Int> =
        synchronized(textMaps) { textMaps.getOrPut(p) { textMap(p) } }

    private fun contrast(a: Int, b: Int): Double =
        ColorUtils.calculateContrast(a, b)

    /** Warna teks yang terbaca di atas latar efektif: kandidat hasil
     * petakan tema dipakai bila kontras >= 4,5; bila tidak (kontainer
     * gelap di tema Terang / tint terang di tema Gelap), dipilih
     * varian terang/gelap dari warna asal, terakhir putih/hitam
     * yang kontrasnya paling tinggi. */
    private fun readableText(
        original: Int, candidate: Int, bg: Int?, p: Palette
    ): Int {
        if (bg == null || Color.alpha(bg) < 200) return candidate
        if (contrast(candidate, bg) >= 4.5) return candidate
        val darkBg = ColorUtils.calculateLuminance(bg) < 0.18
        val variants = listOf(
            if (darkBg) textMapDim[original] else textMapLight[original],
            if (darkBg) Color.WHITE else p.text,
            if (darkBg) c("#F8FAFC") else c("#1E293B")
        )
        for (v in variants) {
            if (v != null && contrast(v, bg) >= 4.5) return v
        }
        return if (contrast(Color.WHITE, bg) >= contrast(c("#1E293B"), bg))
            Color.WHITE else c("#1E293B")
    }

    /** Stroke GradientDrawable ikut dipetakan (kolom ketik/lencana):
     * lebar asli dipertahankan lewat refleksi state drawable;
     * gagal refleksi pada kolom ketik = garis 1dp warna muted. */
    private val gradientStateField by lazy {
        GradientDrawable::class.java
            .getDeclaredField("mGradientState").apply { isAccessible = true }
    }

    private fun remapStroke(d: GradientDrawable, bg: Map<Int, Int>, p: Palette) {
        try {
            val state = gradientStateField.get(d) ?: return
            val colorsField = state.javaClass
                .getDeclaredField("mStrokeColors").apply { isAccessible = true }
            val widthField = state.javaClass
                .getDeclaredField("mStrokeWidth").apply { isAccessible = true }
            val stroke = (colorsField.get(state) as? ColorStateList)
                ?.defaultColor ?: return
            val width = widthField.getInt(state)
            if (width <= 0) return
            val hit = mapped(bg, stroke) ?: mapped(textMapCached(p), stroke)
                ?: if (p.isLight) c("#94A3B8") else p.muted
            if (hit != stroke) d.setStroke(width, hit)
        } catch (_: Exception) {
            try {
                val fill = d.color?.defaultColor
                if (fill != null && mapped(bg, fill) != null)
                    d.setStroke(dpPx(1), if (p.isLight) c("#94A3B8") else p.muted)
            } catch (_: Exception) {}
        }
    }

    // Sidik jari warna per view sesudah diwarnai (Audit34
    // #13): layout berikutnya hanya mewarnai view BARU atau
    // yang warnanya berubah sejak pewarnaan terakhir; view
    // yang sama persis dilewati tanpa refleksi/kontras/setter.
    // Anak tetap dikunjungi agar view baru di subtree ketemu.
    private data class AppliedMark(val palette: Palette,
        val fingerprint: Int)
    private val appliedMarks =
        java.util.WeakHashMap<View, AppliedMark>()

    private fun colorFingerprint(v: View): Int {
        var h = v.javaClass.name.hashCode()
        when (val d = v.background) {
            is ColorDrawable -> h = h * 31 + d.color
            is GradientDrawable -> {
                val grad = try { d.colors } catch (_: Exception) { null }
                h = if (grad != null && grad.isNotEmpty()) {
                    h * 31 + grad.contentHashCode()
                } else {
                    val col = try { d.color?.defaultColor }
                        catch (_: Exception) { null }
                    h * 31 + (col ?: 0)
                }
            }
            else -> h = h * 31 + (d?.javaClass?.name?.hashCode() ?: 0)
        }
        if (v is CardView) {
            h = h * 31 + v.cardBackgroundColor.defaultColor
        }
        if (v is Button) {
            h = h * 31 + (v.backgroundTintList?.defaultColor ?: 0)
        }
        if (v is ImageView) {
            h = h * 31 + (v.imageTintList?.defaultColor ?: 0)
        }
        if (v is TextView) {
            h = h * 31 + v.currentTextColor
            if (v is EditText) h = h * 31 + v.currentHintTextColor
        }
        return h
    }

    /** Warna latar sendiri saat ini (murah, tanpa setter). */
    private fun ownBackgroundColor(v: View): Int? {
        if (v is CardView) return v.cardBackgroundColor.defaultColor
        if (v is Button) {
            v.backgroundTintList?.defaultColor?.let { return it }
        }
        return when (val d = v.background) {
            is ColorDrawable -> d.color
            is GradientDrawable -> {
                val grad = try { d.colors } catch (_: Exception) { null }
                if (grad != null && grad.isNotEmpty()) grad.first()
                else try { d.color?.defaultColor }
                    catch (_: Exception) { null }
            }
            else -> null
        }
    }

    /** Audit44 S1: chip filter terpilih/tidak dibedakan warna latar
     * + teks kontras >= 4,5 di semua tema, BUKAN alpha (alpha 0,6
     * membuat teks chip tak terpilih pudar di Gelap/Redup/Terang).
     * Terpilih: putih di biru pekat; tidak: teks palet di bg3. */
    fun styleFilterChip(button: Button, selected: Boolean) {
        val p = palette(button.context)
        button.alpha = 1f
        button.isSelected = selected
        // Audit45 R3: chip filter dibedakan warna saja dulu;
        // pembaca layar kini mendengar label + status terpilih.
        val label = button.text?.toString()?.trim().orEmpty()
        if (label.isNotEmpty()) button.contentDescription =
            "Filter " + label + if (selected) ", terpilih" else ", tidak terpilih"
        button.backgroundTintList = ColorStateList.valueOf(
            if (selected) c("#1D4ED8") else p.bg3)
        button.setTextColor(if (selected) Color.WHITE else p.text)
    }

    fun applyToViewTree(root: View, p: Palette) {
        val bg = bgMapCached(p)
        val tx = textMapCached(p)
        // Iteratif (bukan rekursi): pohon dalam tidak menumpuk
        // stack di HP kentang.
        val stack = java.util.ArrayDeque<Pair<View, Int?>>()
        stack.push(root to null)
        while (!stack.isEmpty()) {
            val (v, inheritedBg) = stack.pop()
            // Audit44 S1: alpha nonaktif/tak terpilih tidak boleh
            // memudarkan teks/ikon (kontras jatuh di semua tema);
            // keadaan nonaktif ditunjukkan isEnabled + label/warna.
            if (v.alpha < 1f) v.alpha = 1f
            // Audit46 label APK: kolom ketik ber-hint saja kehilangan
            // nama sesudah terisi; hint deskriptif jadi nama aksesibel
            // (contoh isian bukan label, tidak dipakai).
            if (v is EditText && v.contentDescription.isNullOrBlank()) {
                val hintLabel = v.hint?.toString()?.trim().orEmpty()
                if (hintLabel.isNotEmpty() &&
                    !hintLabel.startsWith("Contoh", true) &&
                    !hintLabel.startsWith("Cth", true) &&
                    !hintLabel.startsWith("Min.", true)
                ) v.contentDescription = hintLabel
            }
            var effectiveBg = inheritedBg
            val before = colorFingerprint(v)
            val mark = synchronized(appliedMarks) { appliedMarks[v] }
            if (mark != null && mark.palette == p &&
                    mark.fingerprint == before) {
                // Sudah diwarnai palet ini dan tidak berubah:
                // lewati pewarnaan, tetap kunjungi anak dengan
                // latar efektif view ini (anak baru butuh itu
                // untuk kontras teksnya).
                effectiveBg = ownBackgroundColor(v) ?: inheritedBg
            } else {
            try {
                // Latar sendiri (sesudah dipetakan) jadi latar efektif
                // anak; latar tak terpetakan tetap diwariskan apa adanya
                // agar teks anak disesuaikan ke latar induknya.
                when (val d = v.background) {
                    is ColorDrawable -> {
                        val hit = mapped(bg, d.color)
                        if (hit != null && hit != d.color) v.setBackgroundColor(hit)
                        effectiveBg = hit ?: d.color
                    }
                    is GradientDrawable -> {
                        val grad = try { d.colors } catch (_: Exception) { null }
                        if (grad != null && grad.isNotEmpty()) {
                            val mappedGrad = grad.map { mapped(bg, it) ?: it }
                                .toIntArray()
                            if (!mappedGrad.contentEquals(grad))
                                try { d.colors = mappedGrad } catch (_: Exception) {}
                            effectiveBg = mappedGrad.first()
                        } else {
                            val col = try { d.color?.defaultColor }
                                catch (_: Exception) { null }
                            if (col != null) {
                                val hit = mapped(bg, col)
                                if (hit != null && hit != col) d.setColor(hit)
                                effectiveBg = hit ?: col
                            }
                        }
                        remapStroke(d, bg, p)
                    }
                }
                if (v is CardView) {
                    val col = v.cardBackgroundColor.defaultColor
                    val hit = mapped(bg, col)
                    if (hit != null && hit != col) v.setCardBackgroundColor(hit)
                    effectiveBg = hit ?: col
                }
                // Tint tombol: netral/palet dipetakan, jenuh gelap tetap.
                val tint = if (v is Button) v.backgroundTintList?.defaultColor else null
                if (tint != null) {
                    if (tint in saturatedButtonBg) {
                        effectiveBg = tint
                    } else {
                        val hit = mapped(bg, tint)
                        if (hit != null && hit != tint)
                            v.backgroundTintList = ColorStateList.valueOf(hit)
                        effectiveBg = hit ?: tint
                    }
                }
                // Ikon: tint dipetakan lalu dicek kontras ke latar efektif
                // (FAB mic dikecualikan: putih di atas ungu jenuh).
                if (v is ImageView && v !is
                    com.google.android.material.floatingactionbutton.FloatingActionButton) {
                    val iconTint = v.imageTintList?.defaultColor
                    if (iconTint != null) {
                        val candidate = mapped(tx, iconTint) ?: iconTint
                        val readable = readableText(iconTint, candidate, effectiveBg, p)
                        if (readable != iconTint)
                            v.imageTintList = ColorStateList.valueOf(readable)
                    }
                }
                if (v is TextView) {
                    val cur = v.currentTextColor
                    val candidate = mapped(tx, cur) ?: cur
                    val readable = readableText(cur, candidate, effectiveBg, p)
                    if (readable != cur) v.setTextColor(readable)
                    if (v is EditText) {
                        val hint = v.currentHintTextColor
                        val hintCandidate = mapped(tx, hint) ?: hint
                        val hintReadable =
                            readableText(hint, hintCandidate, effectiveBg, p)
                        if (hintReadable != hint) v.setHintTextColor(hintReadable)
                    }
                }
            } catch (_: Exception) {}
            synchronized(appliedMarks) {
                appliedMarks[v] = AppliedMark(p, colorFingerprint(v))
            }
            }
            if (v is ViewGroup) {
                for (i in v.childCount - 1 downTo 0) {
                    stack.push(v.getChildAt(i) to effectiveBg)
                }
            }
        }
    }

    /** Isi dialog custom ikut tema + tombol dialog minimal 48dp.
     * Satu-satunya jalur gaya dialog: latar jendela dari palet tema,
     * isi + tombol dipetakan terakhir di sini. Pemanggil TIDAK boleh
     * menimpa latar/warna tombol sesudah ini (gelap-di-gelap).
     * Audit43: SEMUA dialog APK (pesan biasa, isi custom,
     * pemilih tanggal/jam, progress) lewat jalur ini agar latar,
     * isi, dan tombol 48dp konsisten di semua tema. */
    fun styleDialog(dialog: android.app.Dialog) {
        try {
            val p = palette(dialog.context)
            dialog.window?.setBackgroundDrawable(GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpPxF(20f)
                setColor(p.bg2)
                setStroke(dpPx(1), if (p.isLight) c("#CBD5E1") else p.bg3)
            })
            dialog.window?.decorView?.let { applyToViewTree(it, p) }
            val alert = dialog as? androidx.appcompat.app.AlertDialog
            for (which in intArrayOf(
                android.content.DialogInterface.BUTTON_POSITIVE,
                android.content.DialogInterface.BUTTON_NEGATIVE,
                android.content.DialogInterface.BUTTON_NEUTRAL
            )) {
                alert?.getButton(which)?.apply {
                    minHeight = dpPx(48); minimumHeight = dpPx(48)
                    isAllCaps = false
                    // Audit43 integrasi: label tombol panjang di HP
                    // sempit membungkus, tidak terpotong ellipsis.
                    isSingleLine = false
                    maxLines = 3
                    ellipsize = null
                    // Warna tombol yang sudah dipilih pemanggil
                    // (mis. merah hapus) dipetakan ke palet dan dicek
                    // kontrasnya ke latar dialog, bukan ditimpa polos.
                    val cur = currentTextColor
                    val candidate = mapped(textMapCached(p), cur) ?: cur
                    setTextColor(readableText(cur, candidate, p.bg2, p))
                }
            }
        } catch (_: Exception) {}
    }

    /** Pemilih tema dengan pratinjau warna (bg/kartu/aksen) tiap pilihan. */
    fun buildPicker(context: Context, onPicked: (String) -> Unit, onFontPicked: (Float) -> Unit = {}): View {
        // Pemilih membangun ulang dirinya sesudah ganti tema/
        // tulisan: dulu `selected` tertangkap saat build pertama,
        // jadi sesudah ganti, baris lama tidak bisa diklik lagi
        // (macet) dan tanda Terpilih basi.
        val holder = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
        }
        fun render() {
            holder.removeAllViews()
            holder.addView(buildPickerContent(context,
                { picked -> onPicked(picked); render() },
                { scale -> onFontPicked(scale); render() }))
        }
        render()
        return holder
    }

    private fun buildPickerContent(context: Context, onPicked: (String) -> Unit, onFontPicked: (Float) -> Unit = {}): View {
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
                setOnClickListener { if (!selected) onPicked(value) }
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
                // Audit45 R4: terpilih biru pekat (putih di primary
                // langit Gelap/Redup kontrasnya jatuh), bukan p.primary.
                backgroundTintList = ColorStateList.valueOf(
                    if (selected) c("#1D4ED8") else p.bg3)
                isSelected = selected
                contentDescription = "Ukuran tulisan " + label +
                    if (selected) ", terpilih" else ", tidak terpilih"
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    .apply { marginEnd = d(8) }
                // Audit45 R4: klik ukuran yang sudah terpilih dulu
                // tetap setFontScale+recreate = layar berkilat tanpa
                // perubahan apa pun. Sekarang no-op.
                setOnClickListener { if (!selected) onFontPicked(scale) }
            })
        }
        root.addView(fontRow)
        return root
    }
}

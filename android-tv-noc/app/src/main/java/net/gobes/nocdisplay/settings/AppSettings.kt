package net.gobes.nocdisplay.settings

import android.content.Context
import android.content.SharedPreferences

/**
 * Pengaturan APK NOC TV v1.1.1: WebView saja.
 *
 * Tidak ada lagi login/input MikroTik, URL server, port, username,
 * password, atau interface. Server tetap domain www.gobes.my.id
 * (lihat NocServerLogic). Yang disimpan hanya tema wallboard dan
 * pilihan mulai otomatis saat STB menyala.
 */
class AppSettings(context: Context) {

    private val prefs: SharedPreferences =
        context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)

    init {
        // Bersihkan sisa pengaturan lama (termasuk password MikroTik
        // yang pernah tersimpan) agar tidak tertinggal di STB.
        val legacy = listOf(
            "pref_host", "pref_port", "pref_username", "pref_password",
            "pref_wan_interface", "pref_refresh_ms", "pref_server_url",
            "pref_use_web_engine", "pref_theme_mode"
        ).filter { prefs.contains(it) }
        if (legacy.isNotEmpty()) {
            prefs.edit().apply { legacy.forEach { remove(it) } }.apply()
        }
    }

    /** Tema wallboard web: cyberpunk/matrix/sapphire/amoled/amber. */
    var webTheme: String
        get() = prefs.getString(KEY_WEB_THEME, DEFAULT_THEME) ?: DEFAULT_THEME
        set(value) = prefs.edit().putString(KEY_WEB_THEME, value).apply()

    var autoStartOnBoot: Boolean
        get() = prefs.getBoolean(KEY_AUTO_BOOT, true)
        set(value) = prefs.edit().putBoolean(KEY_AUTO_BOOT, value).apply()

    /** Id pembayaran suara terakhir (kontrak voice-data, anti-dobel). */
    var lastVoicePaymentId: String
        get() = prefs.getString(KEY_LAST_PAYMENT_ID, "") ?: ""
        set(value) = prefs.edit().putString(KEY_LAST_PAYMENT_ID, value).apply()

    /** Id summary per jam terakhir yang sudah ditangani. */
    var lastSummaryId: String
        get() = prefs.getString(KEY_LAST_SUMMARY_ID, "") ?: ""
        set(value) = prefs.edit().putString(KEY_LAST_SUMMARY_ID, value).apply()

    /** Bisu suara wallboard (tombol MUTE remote / menu Suara). */
    var muted: Boolean
        get() = prefs.getBoolean(KEY_MUTED, false)
        set(value) = prefs.edit().putBoolean(KEY_MUTED, value).apply()

    companion object {
        const val DEFAULT_THEME = "cyberpunk"
        private const val PREF_NAME = "gobesnet_noc_tv_prefs"
        private const val KEY_WEB_THEME = "pref_web_theme"
        private const val KEY_AUTO_BOOT = "pref_auto_boot"
        private const val KEY_MUTED = "pref_muted"
        private const val KEY_LAST_PAYMENT_ID = "pref_last_voice_payment_id"
        private const val KEY_LAST_SUMMARY_ID = "pref_last_summary_id"
    }
}

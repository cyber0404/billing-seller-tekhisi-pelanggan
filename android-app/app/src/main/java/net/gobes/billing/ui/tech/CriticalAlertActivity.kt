package net.gobes.billing.ui.tech

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import net.gobes.billing.util.setPaddingDp

/**
 * Layar peringatan kritis layar penuh (Admin/Teknisi): tampil di atas
 * layar kunci dan menyalakan layar. Suara HANYA satu jalur (TTS kritis
 * jalur alarm) agar tidak dobel dengan bunyi channel notifikasi.
 */
class CriticalAlertActivity : AppCompatActivity() {
    override fun attachBaseContext(newBase: android.content.Context) {
        super.attachBaseContext(net.gobes.billing.util.ThemeManager.wrapFontScale(newBase))
    }


    companion object {
        const val EXTRA_TITLE = "critical_title"
        const val EXTRA_MESSAGE = "critical_message"
        const val EXTRA_SPEAK = "critical_speak"
        const val EXTRA_ALERT_ID = "critical_alert_id"
        const val EXTRA_TYPE = "critical_type"

        fun intent(
            context: Context, title: String, message: String,
            speak: Boolean = true, alertId: String = "", type: String = ""
        ): Intent =
            Intent(context, CriticalAlertActivity::class.java).apply {
                putExtra(EXTRA_TITLE, title.take(300))
                putExtra(EXTRA_MESSAGE, message.take(2000))
                putExtra(EXTRA_SPEAK, speak)
                putExtra(EXTRA_ALERT_ID, alertId.take(300))
                putExtra(EXTRA_TYPE, type.take(80))
                // Data unik per alert: PendingIntent tidak saling timpa.
                if (alertId.isNotBlank()) {
                    data = android.net.Uri.parse("gobesnet://critical/" +
                        android.net.Uri.encode(alertId))
                }
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
    }

    private var spoken = false

    override fun onCreate(savedInstanceState: Bundle?) {
        setTheme(net.gobes.billing.util.ThemeManager.windowStyleRes(this))
        super.onCreate(savedInstanceState)
        // Tampil di atas layar kunci + layar menyala (API baru & lama).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
            try {
                (getSystemService(KEYGUARD_SERVICE) as? KeyguardManager)
                    ?.requestDismissKeyguard(this, null)
            } catch (_: Exception) {}
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                    WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD
            )
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        // Sanitasi peran untuk TAMPILAN dan suara (audit 15: urutan
        // argumen sanitizeForRole(role, text) yang benar, berbatas).
        val role = net.gobes.billing.CustomerApplication
            .sessionManager.getPortalType()
        val title = net.gobes.billing.service.NotificationPolicy.sanitizeForRole(
            role,
            intent.getStringExtra(EXTRA_TITLE)?.take(300)?.takeIf { it.isNotBlank() }
                ?: "Peringatan Kritis GobesNet")
        val message = net.gobes.billing.service.NotificationPolicy.sanitizeForRole(
            role,
            intent.getStringExtra(EXTRA_MESSAGE)?.take(2000)?.takeIf { it.isNotBlank() }
                ?: "Ada kejadian kritis yang perlu diperiksa.")

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#450A0A"))
            setPaddingDp(24, 32, 24, 32)
        }
        root.addView(TextView(this).apply {
            text = "🚨"
            textSize = 56f
            gravity = Gravity.CENTER
        })
        root.addView(TextView(this).apply {
            text = title
            setTextColor(Color.WHITE)
            textSize = 26f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPaddingDp(0, 16, 0, 12)
        })
        root.addView(TextView(this).apply {
            text = message
            setTextColor(Color.parseColor("#FECACA"))
            textSize = 17f
            gravity = Gravity.CENTER
            setPaddingDp(0, 0, 0, 32)
        })
        root.addView(Button(this).apply {
            text = "Saya Mengerti"
            textSize = 17f
            typeface = Typeface.DEFAULT_BOLD
            setOnClickListener { finish() }
        })
        root.addView(Button(this).apply {
            text = "Buka Aplikasi"
            textSize = 15f
            setOnClickListener {
                try {
                    startActivity(Intent(this@CriticalAlertActivity,
                        net.gobes.billing.ui.main.MainActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                            Intent.FLAG_ACTIVITY_CLEAR_TOP or
                            Intent.FLAG_ACTIVITY_SINGLE_TOP
                        // Deep link per JENIS kritis (audit 14):
                        // monitoring hanya untuk monitoring; keamanan/
                        // backup/WA membuka tujuan terkait. Extra
                        // route ditangani MainActivity.
                        val type = (this@CriticalAlertActivity.intent
                            .getStringExtra(EXTRA_TYPE) ?: "").take(80).lowercase()
                        // Route allowlist persis/prefix (audit 15).
                        val route = when {
                            type in setOf("login_failed", "security_alert") ||
                                type.startsWith("brute") || type.startsWith("security") -> "security"
                            type == "backup_failed" || type.startsWith("backup_") -> "backup"
                            type in setOf("wa_down", "wa_up") ||
                                type.startsWith("whatsapp") -> "whatsapp"
                            type == "test_critical" ||
                                type.startsWith("monitoring_") ||
                                type.startsWith("ap_voucher_") ||
                                type.startsWith("router_") ||
                                type.startsWith("pon_") ||
                                type in setOf("mass_offline", "mass_online",
                                    "emergency", "emergency_mass", "outage_mass",
                                    "network_outage", "user_offline", "user_online") -> "monitoring"
                            else -> "notifications"
                        }
                        putExtra("open_route", route)
                        putExtra("critical_type", type)
                        if (route == "monitoring") putExtra("open_monitoring", true)
                    })
                } catch (_: Exception) {}
                finish()
            }
        })
        // Pesan panjang bisa discroll, tombol tetap terjangkau.
        setContentView(ScrollView(this).apply {
            setBackgroundColor(Color.parseColor("#450A0A"))
            isFillViewport = true
            addView(root)
        })
        net.gobes.billing.util.ThemeManager.install(this)

        // Satu jalur suara saja, tepat sekali per tampil; rotasi/
        // recreate tidak mengulang suara yang sama.
        spoken = savedInstanceState?.getBoolean("spoken", false) ?: false
        // Spoken per ALERT ID persisten (audit 14): redelivery alert
        // sama tidak mengulang; alert berbeda tetap bersuara; tes
        // memakai ID unik per tekan.
        val alertId = (intent.getStringExtra(EXTRA_ALERT_ID) ?: "").take(300)
        // Spoken per akun + hash ID (audit 15): ID ber-koma tidak
        // merusak dedupe, akun lain tidak mewarisi.
        val scope = net.gobes.billing.CustomerApplication
            .sessionManager.accountScopeKey()
        val spokenPrefs = getSharedPreferences(
            "critical_spoken_" + scope, Context.MODE_PRIVATE)
        fun alertHash(id: String): String =
            java.security.MessageDigest.getInstance("SHA-256")
                .digest(id.toByteArray(Charsets.UTF_8)).take(12)
                .joinToString("") { "%02x".format(it) }
        // Audit 18 #10: penanda bersuara TIDAK ditulis final
        // sebelum terbukti. State claimed -> queued -> spoken
        // per hash alert; crash/gagal sesudah claimed/queued
        // bisa pulih (claimed >2 menit, queued >5 menit, atau
        // timestamp masa depan/rusak), spoken tidak diulang
        // 24 jam. Dulu hash ditulis sebelum speak: TTS gagal/
        // proses mati = alert tidak pernah bersuara lagi.
        val hash = if (alertId.isNotBlank()) alertHash(alertId) else ""
        fun readState(): Pair<String, Long> {
            if (hash.isBlank()) return "" to 0L
            val raw = spokenPrefs.getString("state:" + hash, "") ?: ""
            val parts = raw.split("|")
            return (parts.getOrNull(0) ?: "") to
                (parts.getOrNull(1)?.toLongOrNull() ?: 0L)
        }
        fun writeState(state: String): Boolean {
            if (hash.isBlank()) return true
            val editor = spokenPrefs.edit()
                .putString("state:" + hash,
                    state + "|" + System.currentTimeMillis())
            // Berbatas: buang state tertua selain yang ini.
            val stateKeys = spokenPrefs.all.keys
                .filter { it.startsWith("state:") && it != "state:" + hash }
            if (stateKeys.size > 200) {
                stateKeys.take(stateKeys.size - 200)
                    .forEach { editor.remove(it) }
            }
            return editor.commit()
        }
        fun clearState() {
            if (hash.isNotBlank()) {
                spokenPrefs.edit().remove("state:" + hash).commit()
            }
        }
        val (prevState, prevAt) = readState()
        val nowMs = System.currentTimeMillis()
        val futureOrCorrupt = prevAt <= 0L || prevAt > nowMs + 5 * 60 * 1000L
        // Migrasi penanda lama "hashes" = sudah spoken.
        val legacySpoken = hash.isNotBlank() &&
            hash in (spokenPrefs.getString("hashes", "") ?: "")
                .split(",").filter { it.isNotBlank() }
        val alreadySpoken = legacySpoken || when (prevState) {
            "spoken" -> !futureOrCorrupt && nowMs - prevAt <= 24 * 60 * 60 * 1000L
            "claimed" -> !futureOrCorrupt && nowMs - prevAt <= 2 * 60 * 1000L
            "queued" -> !futureOrCorrupt && nowMs - prevAt <= 5 * 60 * 1000L
            else -> false
        }
        if (!spoken && !alreadySpoken && intent.getBooleanExtra(EXTRA_SPEAK, true)) {
            spoken = true
            if (!writeState("claimed")) {
                // Klaim tidak terbukti tersimpan: tetap bunyikan
                // (kritis tidak boleh diam), dedupe rotasi dari
                // savedInstanceState spoken.
                android.util.Log.w("CriticalAlert", "Klaim suara kritis gagal disimpan")
            }
            try {
                val speech = ("$title. $message").take(400)
                writeState("queued")
                net.gobes.billing.service.SoundboxSpeakerHelper.speak(
                    this, speech, critical = true,
                    onComplete = { writeState("spoken") },
                    onError = { msg ->
                        if (!msg.startsWith("SUPERSEDED")) {
                            val rang = net.gobes.billing.service.NotificationPolicy
                                .playRingtoneFallback(this, critical = true)
                            // Ringtone terbukti bunyi = spoken;
                            // gagal total = lepas klaim agar
                            // redelivery berikutnya mencoba lagi.
                            if (rang) writeState("spoken") else clearState()
                        } else {
                            // Digantikan suara lain: belum terbukti
                            // alert ini bersuara, lepas klaim.
                            clearState()
                        }
                    }
                )
            } catch (_: Exception) {
                val rang = net.gobes.billing.service.NotificationPolicy
                    .playRingtoneFallback(this, critical = true)
                if (rang) writeState("spoken") else clearState()
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean("spoken", spoken)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        spoken = false
        recreate()
    }
}

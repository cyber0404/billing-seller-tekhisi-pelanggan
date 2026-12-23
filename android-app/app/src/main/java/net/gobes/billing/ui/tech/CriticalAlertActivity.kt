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
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity

/**
 * Layar peringatan kritis layar penuh (Admin/Teknisi): tampil di atas
 * layar kunci dan menyalakan layar. Suara HANYA satu jalur (TTS kritis
 * jalur alarm) agar tidak dobel dengan bunyi channel notifikasi.
 */
class CriticalAlertActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_TITLE = "critical_title"
        const val EXTRA_MESSAGE = "critical_message"
        const val EXTRA_SPEAK = "critical_speak"

        fun intent(context: Context, title: String, message: String, speak: Boolean = true): Intent =
            Intent(context, CriticalAlertActivity::class.java).apply {
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_MESSAGE, message)
                putExtra(EXTRA_SPEAK, speak)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
    }

    private var spoken = false

    override fun onCreate(savedInstanceState: Bundle?) {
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

        val title = intent.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() }
            ?: "Peringatan Kritis GobesNet"
        val message = intent.getStringExtra(EXTRA_MESSAGE)?.takeIf { it.isNotBlank() }
            ?: "Ada kejadian kritis yang perlu diperiksa."

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#450A0A"))
            setPadding(56, 56, 56, 56)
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
            setPadding(0, 16, 0, 12)
        })
        root.addView(TextView(this).apply {
            text = message
            setTextColor(Color.parseColor("#FECACA"))
            textSize = 17f
            gravity = Gravity.CENTER
            setPadding(0, 0, 0, 32)
        })
        root.addView(Button(this).apply {
            text = "Saya Mengerti"
            textSize = 17f
            typeface = Typeface.DEFAULT_BOLD
            setOnClickListener { finish() }
        })
        setContentView(root)

        // Satu jalur suara saja, tepat sekali per tampil; rotasi/
        // recreate tidak mengulang suara yang sama.
        spoken = savedInstanceState?.getBoolean("spoken", false) ?: false
        if (!spoken && intent.getBooleanExtra(EXTRA_SPEAK, true)) {
            spoken = true
            try {
                net.gobes.billing.service.SoundboxSpeakerHelper.speak(
                    this, "$title. $message", critical = true
                )
            } catch (_: Exception) {}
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

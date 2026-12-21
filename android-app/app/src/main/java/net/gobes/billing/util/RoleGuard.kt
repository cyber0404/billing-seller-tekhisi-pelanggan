package net.gobes.billing.util

import android.content.Context
import android.graphics.Color
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import net.gobes.billing.CustomerApplication

/**
 * Kunci UI per peran (pengaman tampilan; server tetap otoritas akhir).
 * Kasir hanya pembayaran + menu aman: laporan omzet/laba, pengeluaran,
 * pemasukan kas, approval kolektor, dan kelola paket khusus Admin.
 */
object RoleGuard {
    fun isCashier(): Boolean = CustomerApplication.sessionManager.isCashier()
    fun isAdmin(): Boolean = CustomerApplication.sessionManager.isAdmin()

    /** Layar terkunci jujur untuk menu khusus Admin yang dibuka Kasir. */
    fun cashierLockedView(context: Context, menuName: String): View =
        LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#0F172A"))
            setPadding(48, 48, 48, 48)
            addView(TextView(context).apply {
                text = "🔒 $menuName khusus Admin"
                setTextColor(Color.WHITE); textSize = 18f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
            })
            addView(TextView(context).apply {
                text = "Akun Kasir hanya untuk pembayaran dan menu aman " +
                    "(billing, riwayat bayar, pelanggan lihat saja, voucher, absensi, pengaturan aplikasi)."
                setTextColor(Color.parseColor("#94A3B8")); textSize = 13f
                gravity = Gravity.CENTER
                setPadding(0, 16, 0, 0)
            })
        }
}

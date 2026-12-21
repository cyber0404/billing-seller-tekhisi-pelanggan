package net.gobes.billing.util

import android.content.Context
import android.util.AttributeSet
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.AbsListView
import android.widget.HorizontalScrollView
import android.widget.ScrollView
import androidx.core.widget.NestedScrollView
import androidx.recyclerview.widget.RecyclerView
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout

/**
 * SwipeRefreshLayout yang sadar daftar bersarang.
 *
 * Banyak layar memakai pola SwipeRefreshLayout > LinearLayout (header tetap)
 * > ScrollView/RecyclerView. Bawaan SwipeRefreshLayout hanya memeriksa anak
 * langsungnya; karena anak langsungnya LinearLayout yang tidak bisa scroll,
 * setiap tarikan ke bawah dianggap pull-to-refresh walaupun daftar sedang
 * digeser ke atas dari posisi tengah. Akibatnya scroll ke atas tersendat dan
 * spinner refresh muncul menimpa judul.
 *
 * Kelas ini memeriksa semua turunan yang bisa scroll vertikal: pull-to-refresh
 * hanya aktif bila tidak ada daftar yang masih bisa digeser ke atas.
 */
class NestedSwipeRefreshLayout @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : SwipeRefreshLayout(context, attrs) {

    override fun canChildScrollUp(): Boolean {
        return hasScrollableChildThatCanScrollUp(this) || super.canChildScrollUp()
    }

    private fun hasScrollableChildThatCanScrollUp(view: View): Boolean {
        if (view !== this && view.isShown && view.height > 0 && isVerticalScrollable(view)) {
            if (view.canScrollVertically(-1)) return true
        }
        if (view is ViewGroup) {
            for (i in 0 until view.childCount) {
                if (hasScrollableChildThatCanScrollUp(view.getChildAt(i))) return true
            }
        }
        return false
    }

    private fun isVerticalScrollable(view: View): Boolean {
        if (view is HorizontalScrollView) return false
        return view is ScrollView ||
            view is NestedScrollView ||
            view is RecyclerView ||
            view is AbsListView ||
            view is WebView
    }
}

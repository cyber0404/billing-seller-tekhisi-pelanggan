package net.gobes.billing.ui.tickets

import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import androidx.appcompat.app.AlertDialog
import android.widget.TextView
import android.widget.Toast
import androidx.cardview.widget.CardView
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import net.gobes.billing.R
import net.gobes.billing.data.api.ApiClient
import net.gobes.billing.databinding.FragmentTicketsBinding
import kotlinx.coroutines.launch

class TicketsFragment : Fragment() {
    private var _binding: FragmentTicketsBinding? = null
    private val binding get() = _binding!!

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View {
        _binding = FragmentTicketsBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        binding.btnCreateTicket.setOnClickListener {
            startActivity(Intent(context, CreateTicketActivity::class.java))
        }

        binding.swipeRefresh.setOnRefreshListener { loadTickets() }
        loadTickets()
    }

    override fun onResume() {
        super.onResume()
        loadTickets()
    }

    private fun loadTickets() {
        if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
        binding.swipeRefresh.isRefreshing = true
        viewLifecycleOwner.lifecycleScope.launch {
            try {
                val res = ApiClient.getService().getTickets()
                binding.layoutTicketList.removeAllViews()

                if (res.isSuccessful && res.body()?.success == true) {
                    val list = res.body()?.data ?: emptyList()
                    binding.tvEmpty.visibility = if (list.isEmpty()) View.VISIBLE else View.GONE

                    val ctx = context ?: return@launch

                    for (t in list) {
                        val card = CardView(ctx).apply {
                            radius = 28f
                            setCardBackgroundColor(ContextCompat.getColor(ctx, R.color.card_dark))
                            val params = LinearLayout.LayoutParams(
                                LinearLayout.LayoutParams.MATCH_PARENT,
                                LinearLayout.LayoutParams.WRAP_CONTENT
                            ).apply { setMargins(0, 0, 0, 24) }
                            layoutParams = params
                        }

                        val inner = LinearLayout(ctx).apply {
                            orientation = LinearLayout.VERTICAL
                            setPadding(32, 28, 32, 28)
                        }

                        val statusStr = when (t.status.lowercase()) {
                            "closed", "selesai" -> " Selesai"
                            "in_progress", "proses" -> " Sedang Dikerjakan"
                            else -> " Menunggu Teknisi"
                        }

                        val tvHeader = TextView(ctx).apply {
                            text = t.ticketNo + "  " + statusStr
                            setTextColor(ContextCompat.getColor(ctx, R.color.accent))
                            textSize = 12f
                            setTypeface(typeface, android.graphics.Typeface.BOLD)
                        }

                        val tvTitle = TextView(ctx).apply {
                            text = t.title
                            setTextColor(ContextCompat.getColor(ctx, R.color.text_white))
                            textSize = 15f
                            setTypeface(typeface, android.graphics.Typeface.BOLD)
                            setPadding(0, 6, 0, 4)
                        }

                        val tvDesc = TextView(ctx).apply {
                            text = t.description
                            setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
                            textSize = 12f
                        }

                        val etaText = t.eta?.eta_text?.takeIf { it.isNotBlank() }
                        if (etaText != null || !t.technicianName.isNullOrBlank()) {
                            val tvEta = TextView(ctx).apply {
                                text = buildString {
                                    if (!t.technicianName.isNullOrBlank()) {
                                        append("Teknisi: ").append(t.technicianName)
                                    }
                                    if (etaText != null) {
                                        if (isNotEmpty()) append("\n")
                                        append("🛵 ")
                                        if (t.eta?.state == "en_route") append("Perkiraan tiba: ")
                                        append(etaText)
                                    }
                                }
                                setTextColor(ContextCompat.getColor(ctx, R.color.accent))
                                textSize = 12f
                                setPadding(0, 8, 0, 0)
                            }
                            inner.addView(tvEta)
                        }

                        val tvDate = TextView(ctx).apply {
                            text = "Dilaporkan: " + t.createdAt
                            setTextColor(ContextCompat.getColor(ctx, R.color.text_muted))
                            textSize = 11f
                            setPadding(0, 10, 0, 0)
                        }

                        val unread = t.unreadChatCount ?: 0
                        val btnChat = Button(ctx).apply {
                            text = if (unread > 0) "💬 Chat Teknisi ($unread baru)" else "💬 Chat Teknisi"
                            setOnClickListener { openTicketChat(t.id, t.title) }
                        }

                        inner.addView(tvHeader)
                        inner.addView(tvTitle)
                        inner.addView(tvDesc)
                        inner.addView(tvDate)
                        inner.addView(btnChat)

                        card.addView(inner)
                        binding.layoutTicketList.addView(card)
                    }
                } else {
                    binding.tvEmpty.visibility = View.VISIBLE
                }
            } catch (e: Exception) {
                Toast.makeText(context, "Error: " + e.message, Toast.LENGTH_SHORT).show()
                binding.tvEmpty.visibility = View.VISIBLE
            } finally {
                binding.swipeRefresh.isRefreshing = false
            }
        }
    }

    // Chat pelanggan <-> teknisi per tiket; admin melihat semua percakapan.
    private fun openTicketChat(ticketId: Int, title: String) {
        val ctx = context ?: return
        val listBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(36, 20, 36, 8) }
        val scroll = ScrollView(ctx).apply { addView(listBox) }
        val input = EditText(ctx).apply { hint = "Tulis pesan untuk teknisi…" }
        val rootBox = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            addView(scroll, LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 700))
            addView(input)
            addView(TextView(ctx).apply {
                text = "Percakapan ini juga dapat dilihat admin Gobes Net."
                textSize = 11f
                setPadding(36, 4, 36, 12)
            })
        }
        fun render(messages: List<net.gobes.billing.data.model.TicketChatMessage>) {
            listBox.removeAllViews()
            if (messages.isEmpty()) {
                listBox.addView(TextView(ctx).apply {
                    text = "Belum ada pesan. Tulis pesan pertama untuk teknisi."
                    textSize = 13f
                })
            }
            for (m in messages) {
                val label = when (m.senderRole) {
                    "customer" -> "Anda"
                    "admin" -> "Admin"
                    else -> "Teknisi"
                }
                listBox.addView(TextView(ctx).apply {
                    text = "${m.senderName ?: label} ($label): ${m.message}\n${m.createdAt ?: ""}"
                    textSize = 13f
                    setPadding(18, 12, 18, 12)
                })
            }
            scroll.post { scroll.fullScroll(View.FOCUS_DOWN) }
        }
        fun load() {
            if (view == null) return // view sudah dihancurkan (back stack); jangan sentuh viewLifecycleOwner
            viewLifecycleOwner.lifecycleScope.launch {
                try {
                    val res = ApiClient.getService().getTicketChat(ticketId)
                    if (res.isSuccessful && res.body()?.success == true) {
                        render(res.body()?.data ?: emptyList())
                        ApiClient.getService().markTicketChatRead(ticketId, emptyMap())
                    } else {
                        Toast.makeText(ctx, "Gagal memuat chat", Toast.LENGTH_SHORT).show()
                    }
                } catch (e: Exception) {
                    Toast.makeText(ctx, "Error: " + e.message, Toast.LENGTH_SHORT).show()
                }
            }
        }
        AlertDialog.Builder(ctx)
            .setTitle("💬 Chat Teknisi — $title")
            .setView(rootBox)
            .setPositiveButton("Kirim") { _, _ ->
                val message = input.text.toString().trim()
                if (message.isEmpty()) {
                    Toast.makeText(ctx, "Pesan kosong", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                lifecycleScope.launch {
                    try {
                        val res = ApiClient.getService().sendTicketChat(
                            ticketId,
                            mapOf(
                                "message" to message,
                                "clientMessageId" to "cust-$ticketId-${System.currentTimeMillis()}"
                            )
                        )
                        if (res.isSuccessful && res.body()?.success == true) {
                            Toast.makeText(ctx, "Pesan terkirim ke teknisi", Toast.LENGTH_SHORT).show()
                            loadTickets()
                        } else {
                            Toast.makeText(ctx, "Gagal mengirim pesan", Toast.LENGTH_SHORT).show()
                        }
                    } catch (e: Exception) {
                        Toast.makeText(ctx, "Error: " + e.message, Toast.LENGTH_SHORT).show()
                    }
                }
            }
            .setNeutralButton("Muat Ulang") { _, _ -> load() }
            .setNegativeButton("Tutup", null)
            .show()
        load()
    }

    override fun onDestroyView() {
        super.onDestroyView()
        _binding = null
    }
}

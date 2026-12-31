package net.gobes.billing.util

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothSocket
import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.OutputStream
import java.nio.charset.Charset
import java.util.UUID

object BluetoothPrinterHelper {
    private const val TAG = "BluetoothPrinterHelper"
    // Kredit kecil di kaki semua struk (20 huruf, muat kertas 58mm/32 kolom).
    private const val CREDIT_LINE = "Created by Cyber 004"
    private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")

    // ESC/POS Commands
    private val ESC_INIT = byteArrayOf(0x1B, 0x40)
    private val ESC_CODEPAGE_USA = byteArrayOf(0x1B, 0x74, 0x00) // Page 0 PC437
    private val ESC_ALIGN_LEFT = byteArrayOf(0x1B, 0x61, 0x00)
    private val ESC_ALIGN_CENTER = byteArrayOf(0x1B, 0x61, 0x01)
    private val ESC_ALIGN_RIGHT = byteArrayOf(0x1B, 0x61, 0x02)
    private val ESC_BOLD_ON = byteArrayOf(0x1B, 0x45, 0x01)
    private val ESC_BOLD_OFF = byteArrayOf(0x1B, 0x45, 0x00)
    private val ESC_FONT_LARGE = byteArrayOf(0x1D, 0x21, 0x11)
    private val ESC_FONT_NORMAL = byteArrayOf(0x1D, 0x21, 0x00)
    private val ESC_FEED_LINES = byteArrayOf(0x1B, 0x64, 0x04) // Feed 4 lines

    data class PairedPrinter(val name: String, val address: String)

    @SuppressLint("MissingPermission")
    fun getPairedPrinters(): List<PairedPrinter> {
        val adapter = BluetoothAdapter.getDefaultAdapter() ?: return emptyList()
        val list = mutableListOf<PairedPrinter>()
        try {
            val paired = adapter.bondedDevices
            if (paired != null) {
                for (device in paired) {
                    val name = device.name?.trim()
                ?.takeUnless { it.isEmpty() || it.equals("null", true) }
                ?: "Printer belum terbaca"
                    list.add(PairedPrinter(name, device.address))
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Gagal membaca printer terpasang", e)
        }
        return list
    }

    @SuppressLint("MissingPermission")
    suspend fun printInvoiceReceipt(
        deviceAddress: String,
        is80mm: Boolean,
        companyName: String,
        companyAddress: String,
        companyPhone: String,
        invoiceNumber: String,
        customerName: String,
        packageName: String,
        period: String,
        amountFormatted: String,
        collectorName: String,
        paymentDate: String
    ): Result<Boolean> = withContext(Dispatchers.IO) {
        // Struk LUNAS ketat: nomor/nama/nominal pola rupiah wajib
        // terbaca SEBELUM koneksi printer; "null"/teks bebas ditolak.
        fun badText(v: String): Boolean {
            val s = v.trim()
            return s.isEmpty() || s.equals("null", true) ||
                s.equals("undefined", true) || s.equals("NaN", true) ||
                s == "-" || s.contains("belum terbaca", true)
        }
        val amountMatch = Regex("^(?:Rp[\\s\\u00A0]*)?([0-9]{1,3}(\\.[0-9]{3})*|[0-9]+)(,00)?$")
            .matchEntire(amountFormatted.trim())
        val amountOk = amountMatch?.groupValues?.get(1)
            ?.replace(".", "")?.toLongOrNull()?.let { it > 0 } == true
        if (badText(invoiceNumber) || badText(customerName) || !amountOk) {
            return@withContext Result.failure(Exception(
                "Nomor/nama/nominal struk belum terbaca; cetak dibatalkan"))
        }
        val adapter = BluetoothAdapter.getDefaultAdapter()
            ?: return@withContext Result.failure(Exception("Bluetooth tidak tersedia di HP ini"))

        if (!adapter.isEnabled) {
            return@withContext Result.failure(Exception("Bluetooth belum aktif di HP"))
        }

        var socket: BluetoothSocket? = null
        var outputStream: OutputStream? = null

        try {
            val device: BluetoothDevice = adapter.getRemoteDevice(deviceAddress)
            adapter.cancelDiscovery()

            // Try standard SPP first, fallback to reflection channel 1
            socket = try {
                val s = device.createRfcommSocketToServiceRecord(SPP_UUID)
                s.connect()
                s
            } catch (_: Exception) {
                val m = device.javaClass.getMethod("createRfcommSocket", Int::class.javaPrimitiveType)
                val s = m.invoke(device, 1) as BluetoothSocket
                s.connect()
                s
            }

            outputStream = socket.outputStream

            val width = if (is80mm) 48 else 32
            val charset = Charset.forName("ISO-8859-1")

            // Initialize Printer
            outputStream.write(ESC_INIT)
            outputStream.write(ESC_CODEPAGE_USA)

            // Header (Centered)
            outputStream.write(ESC_ALIGN_CENTER)
            outputStream.write(ESC_BOLD_ON)
            outputStream.write(ESC_FONT_LARGE)
            outputStream.write("$companyName\n".toByteArray(charset))
            outputStream.write(ESC_FONT_NORMAL)
            outputStream.write(ESC_BOLD_OFF)

            if (companyAddress.isNotEmpty()) {
                outputStream.write("$companyAddress\n".toByteArray(charset))
            }
            if (companyPhone.isNotEmpty()) {
                outputStream.write("Telp/WA: $companyPhone\n".toByteArray(charset))
            }

            // Divider
            outputStream.write(createDashedLine(width).toByteArray(charset))

            // Subtitle
            outputStream.write(ESC_BOLD_ON)
            outputStream.write("STRUK BUKTI PEMBAYARAN\n".toByteArray(charset))
            outputStream.write(ESC_BOLD_OFF)
            outputStream.write(createDashedLine(width).toByteArray(charset))

            // Left-aligned details
            outputStream.write(ESC_ALIGN_LEFT)
            outputStream.write(formatTwoColumns("No. Faktur", invoiceNumber, width).toByteArray(charset))
            outputStream.write(formatTwoColumns("Waktu", paymentDate, width).toByteArray(charset))
            outputStream.write(formatTwoColumns("Petugas", collectorName, width).toByteArray(charset))
            outputStream.write(createDashedLine(width).toByteArray(charset))

            outputStream.write(formatTwoColumns("Pelanggan", customerName, width).toByteArray(charset))
            outputStream.write(formatTwoColumns("Paket", packageName, width).toByteArray(charset))
            outputStream.write(formatTwoColumns("Periode", period, width).toByteArray(charset))
            outputStream.write(createDashedLine(width).toByteArray(charset))

            // Total (Centered Box)
            outputStream.write(ESC_ALIGN_CENTER)
            outputStream.write("TOTAL PEMBAYARAN\n".toByteArray(charset))
            outputStream.write(ESC_BOLD_ON)
            outputStream.write(ESC_FONT_LARGE)
            outputStream.write("$amountFormatted\n".toByteArray(charset))
            outputStream.write(ESC_FONT_NORMAL)
            outputStream.write("*** LUNAS ***\n".toByteArray(charset))
            outputStream.write(ESC_BOLD_OFF)

            outputStream.write(createDashedLine(width).toByteArray(charset))
            outputStream.write("Simpan struk ini sebagai bukti\npembayaran yang sah.\nTerima Kasih!\n".toByteArray(charset))
            outputStream.write("$CREDIT_LINE\n".toByteArray(charset))
            
            // Feed Paper Command
            outputStream.write(ESC_FEED_LINES)
            outputStream.write(byteArrayOf(0x0A, 0x0A, 0x0A, 0x0A))

            outputStream.flush()

            // Wait for transmission to printer hardware buffer before closing socket
            Thread.sleep(800)

            Result.success(true)
        } catch (e: Exception) {
            Log.e(TAG, "Gagal mencetak struk", e)
            Result.failure(e)
        } finally {
            try { outputStream?.close() } catch (_: Exception) {}
            try { socket?.close() } catch (_: Exception) {}
        }
    }

    @SuppressLint("MissingPermission")
    suspend fun printVoucherTicket(
        deviceAddress: String,
        is80mm: Boolean,
        companyName: String,
        packageName: String,
        voucherCode: String,
        voucherPass: String,
        priceFormatted: String,
        validity: String,
        contact: String,
        hotspotDns: String = ""
    ): Result<Boolean> = withContext(Dispatchers.IO) {
        // Thermal hanya kredensial valid: kosong/"null" ditolak
        // SEBELUM koneksi printer, tidak ditebak = kode.
        fun badCred(v: String): Boolean {
            val t = v.trim()
            return t.isEmpty() || t.equals("null", true) || t.equals("undefined", true)
        }
        if (badCred(voucherCode) || badCred(voucherPass)) {
            return@withContext Result.failure(
                Exception("Kode/kata sandi voucher belum terbaca; cetak dibatalkan"))
        }
        val adapter = BluetoothAdapter.getDefaultAdapter()
            ?: return@withContext Result.failure(Exception("Bluetooth tidak tersedia di HP ini"))

        if (!adapter.isEnabled) {
            return@withContext Result.failure(Exception("Bluetooth belum aktif di HP"))
        }

        var socket: BluetoothSocket? = null
        var outputStream: OutputStream? = null

        try {
            val device: BluetoothDevice = adapter.getRemoteDevice(deviceAddress)
            adapter.cancelDiscovery()

            socket = try {
                val s = device.createRfcommSocketToServiceRecord(SPP_UUID)
                s.connect()
                s
            } catch (_: Exception) {
                val m = device.javaClass.getMethod("createRfcommSocket", Int::class.javaPrimitiveType)
                val s = m.invoke(device, 1) as BluetoothSocket
                s.connect()
                s
            }

            outputStream = socket.outputStream

            val width = if (is80mm) 48 else 32
            val charset = Charset.forName("ISO-8859-1")

            // Initialize
            outputStream.write(ESC_INIT)
            outputStream.write(ESC_CODEPAGE_USA)

            // Header
            outputStream.write(ESC_ALIGN_CENTER)
            outputStream.write(ESC_BOLD_ON)
            outputStream.write("$companyName\n".toByteArray(charset))
            outputStream.write(ESC_BOLD_OFF)
            outputStream.write("VOUCHER INTERNET HOTSPOT\n".toByteArray(charset))
            outputStream.write(createDashedLine(width).toByteArray(charset))

            // Package & Price
            outputStream.write(ESC_BOLD_ON)
            outputStream.write("$packageName - $priceFormatted\n".toByteArray(charset))
            outputStream.write("Masa Aktif: $validity\n".toByteArray(charset))
            outputStream.write(ESC_BOLD_OFF)
            outputStream.write(createDashedLine(width).toByteArray(charset))

            // Code
            if (voucherCode == voucherPass) {
                outputStream.write("KODE LOGIN VOUCHER:\n".toByteArray(charset))
                outputStream.write(ESC_BOLD_ON)
                outputStream.write(ESC_FONT_LARGE)
                outputStream.write("$voucherCode\n".toByteArray(charset))
                outputStream.write(ESC_FONT_NORMAL)
                outputStream.write(ESC_BOLD_OFF)
            } else {
                outputStream.write(ESC_ALIGN_LEFT)
                outputStream.write(ESC_BOLD_ON)
                outputStream.write("Nama pengguna : $voucherCode\n".toByteArray(charset))
                outputStream.write("Kata sandi : $voucherPass\n".toByteArray(charset))
                outputStream.write(ESC_BOLD_OFF)
                outputStream.write(ESC_ALIGN_CENTER)
            }

            outputStream.write(createDashedLine(width).toByteArray(charset))
            if (hotspotDns.isNotEmpty()) {
                outputStream.write("Masuk: $hotspotDns\n".toByteArray(charset))
            } else {
                outputStream.write("Hubungkan ke WiFi & masukkan kode.\n".toByteArray(charset))
            }
            if (contact.isNotEmpty()) {
                outputStream.write("CS/WA: $contact\n".toByteArray(charset))
            }
            outputStream.write("$CREDIT_LINE\n".toByteArray(charset))

            outputStream.write(ESC_FEED_LINES)
            outputStream.write(byteArrayOf(0x0A, 0x0A, 0x0A, 0x0A))

            outputStream.flush()
            Thread.sleep(800)

            Result.success(true)
        } catch (e: Exception) {
            Log.e(TAG, "Gagal mencetak voucher", e)
            Result.failure(e)
        } finally {
            try { outputStream?.close() } catch (_: Exception) {}
            try { socket?.close() } catch (_: Exception) {}
        }
    }

    @SuppressLint("MissingPermission")
    suspend fun printVoucherBatchContinuous(
        deviceAddress: String,
        is80mm: Boolean,
        companyName: String,
        packageName: String,
        priceFormatted: String,
        validity: String,
        contact: String,
        hotspotDns: String,
        vouchers: List<Pair<String, String>>,
        onProgress: ((current: Int, total: Int) -> Unit)? = null
    ): Result<Int> = withContext(Dispatchers.IO) {
        // Validasi SEMUA dulu: batch tidak tercetak sebagian lalu
        // berhenti; kredensial hilang tidak ditebak.
        fun badCred(v: String): Boolean {
            val t = v.trim()
            return t.isEmpty() || t.equals("null", true) || t.equals("undefined", true)
        }
        val invalidCount = vouchers.count { badCred(it.first) || badCred(it.second) }
        if (vouchers.isEmpty() || invalidCount > 0) {
            return@withContext Result.failure(Exception(
                if (vouchers.isEmpty()) "Tidak ada voucher untuk dicetak"
                else "$invalidCount voucher kode/kata sandi-nya belum terbaca; batch tidak dicetak agar tidak ada kredensial tebakan"))
        }
        val adapter = BluetoothAdapter.getDefaultAdapter()
            ?: return@withContext Result.failure(Exception("Bluetooth tidak tersedia di HP ini"))

        if (!adapter.isEnabled) {
            return@withContext Result.failure(Exception("Bluetooth belum aktif di HP"))
        }

        var socket: BluetoothSocket? = null
        var outputStream: OutputStream? = null

        try {
            val device: BluetoothDevice = adapter.getRemoteDevice(deviceAddress)
            adapter.cancelDiscovery()

            socket = try {
                val s = device.createRfcommSocketToServiceRecord(SPP_UUID)
                s.connect()
                s
            } catch (_: Exception) {
                val m = device.javaClass.getMethod("createRfcommSocket", Int::class.javaPrimitiveType)
                val s = m.invoke(device, 1) as BluetoothSocket
                s.connect()
                s
            }

            outputStream = socket.outputStream

            val width = if (is80mm) 48 else 32
            val charset = Charset.forName("ISO-8859-1")

            // Initialize
            outputStream.write(ESC_INIT)
            outputStream.write(ESC_CODEPAGE_USA)

            var printedCount = 0
            val total = vouchers.size

            for ((index, voucher) in vouchers.withIndex()) {
                val (code, pass) = voucher
                val isSame = code == pass

                // Ticket Header
                outputStream.write(ESC_ALIGN_CENTER)
                outputStream.write(ESC_BOLD_ON)
                outputStream.write("$companyName\n".toByteArray(charset))
                outputStream.write(ESC_BOLD_OFF)
                outputStream.write("VOUCHER INTERNET HOTSPOT\n".toByteArray(charset))
                outputStream.write(createDashedLine(width).toByteArray(charset))

                // Package & Price
                outputStream.write(ESC_BOLD_ON)
                outputStream.write("$packageName - $priceFormatted\n".toByteArray(charset))
                outputStream.write("Masa Aktif: $validity\n".toByteArray(charset))
                outputStream.write(ESC_BOLD_OFF)
                outputStream.write(createDashedLine(width).toByteArray(charset))

                // Credentials
                if (isSame) {
                    outputStream.write("KODE LOGIN VOUCHER:\n".toByteArray(charset))
                    outputStream.write(ESC_BOLD_ON)
                    outputStream.write(ESC_FONT_LARGE)
                    outputStream.write("$code\n".toByteArray(charset))
                    outputStream.write(ESC_FONT_NORMAL)
                    outputStream.write(ESC_BOLD_OFF)
                } else {
                    outputStream.write(ESC_ALIGN_LEFT)
                    outputStream.write(ESC_BOLD_ON)
                    outputStream.write("Nama pengguna : $code\n".toByteArray(charset))
                    outputStream.write("Kata sandi : $pass\n".toByteArray(charset))
                    outputStream.write(ESC_BOLD_OFF)
                    outputStream.write(ESC_ALIGN_CENTER)
                }

                outputStream.write(createDashedLine(width).toByteArray(charset))
                if (hotspotDns.isNotEmpty()) {
                    outputStream.write("Masuk: $hotspotDns\n".toByteArray(charset))
                } else {
                    outputStream.write("Hubungkan ke WiFi & masukkan kode.\n".toByteArray(charset))
                }
                if (contact.isNotEmpty()) {
                    outputStream.write("CS/WA: $contact\n".toByteArray(charset))
                }

                outputStream.write("$CREDIT_LINE\n".toByteArray(charset))

                // Tear line between continuous tickets
                outputStream.write("- - - - - - - - - - - - - - - -\n".toByteArray(charset))
                outputStream.write(byteArrayOf(0x0A, 0x0A))
                outputStream.flush()

                printedCount++
                onProgress?.invoke(printedCount, total)

                // Brief pause to allow thermal print head to keep up without buffer dropping
                Thread.sleep(180)
            }

            // Final feed lines after last ticket
            outputStream.write(ESC_FEED_LINES)
            outputStream.write(byteArrayOf(0x0A, 0x0A))
            outputStream.flush()
            Thread.sleep(500)

            Result.success(printedCount)
        } catch (e: Exception) {
            Log.e(TAG, "Gagal mencetak voucher bersambung", e)
            Result.failure(e)
        } finally {
            try { outputStream?.close() } catch (_: Exception) {}
            try { socket?.close() } catch (_: Exception) {}
        }
    }

    fun centerText(text: String, width: Int = 32): String {
        if (text.length >= width) return text
        val pad = (width - text.length) / 2
        return " ".repeat(pad) + text
    }

    /** Lebar kolom ikut printer: 58mm=32, 80mm=48. */
    fun columns(is80mm: Boolean): Int = if (is80mm) 48 else 32

    /** Bungkus teks panjang mengikuti lebar printer. */
    fun wrapText(text: String, width: Int): List<String> {
        val out = mutableListOf<String>()
        var line = ""
        for (word in text.split(Regex("\\s+")).filter { it.isNotBlank() }) {
            if (line.isEmpty()) line = word
            else if (line.length + 1 + word.length <= width) line += " " + word
            else { out.add(line); line = word }
            while (line.length > width) {
                out.add(line.substring(0, width)); line = line.substring(width)
            }
        }
        if (line.isNotEmpty()) out.add(line)
        return out.ifEmpty { listOf("") }
    }

    /**
     * Baris struk voucher seller lengkap mengikuti lebar printer:
     * paket, masa aktif manusia, kode tunggal bila sama, SSID,
     * cara login, Total = harga pembeli (bukan potong saldo).
     * QR dicetak terpisah ESC/POS bila printer mendukung.
     */
    fun voucherReceiptLines(is80mm: Boolean, ispName: String,
        title: String, profile: String, validity: String,
        code: String, pass: String, totalPrice: String,
        agentName: String, extraTop: List<String> = emptyList(),
        statusLine: String = ""): List<String> {
        val w = columns(is80mm)
        val sep = "=".repeat(w); val dash = "-".repeat(w)
        val lines = mutableListOf<String>()
        lines.add(sep)
        lines.addAll(wrapText(ispName, w).map { centerText(it, w) })
        lines.add(centerText(title, w))
        lines.add(sep)
        lines.addAll(extraTop.flatMap { wrapText(it, w) })
        if (profile.isNotBlank()) lines.addAll(wrapText("Paket     : $profile", w))
        if (validity.isNotBlank()) lines.addAll(wrapText(
            "Masa Aktif: ${VoucherWaShare.humanValidity(validity)}", w))
        lines.add(dash)
        if (pass.isBlank() || pass == code) {
            lines.addAll(wrapText("KODE VOUCHER: $code", w))
        } else {
            lines.addAll(wrapText("Nama pengguna: $code", w))
            lines.addAll(wrapText("Kata sandi   : $pass", w))
        }
        lines.add(dash)
        lines.addAll(wrapText("WiFi (SSID): gobes.net.wifi.id", w))
        lines.addAll(wrapText("Cara login: sambungkan HP ke WiFi " +
            "gobes.net.wifi.id, buka halaman login hotspot, " +
            "lalu masukkan kode voucher di atas.", w))
        lines.add(dash)
        lines.addAll(wrapText("Total     : $totalPrice", w))
        if (agentName.isNotBlank())
            lines.addAll(wrapText("Agen      : $agentName", w))
        if (statusLine.isNotBlank()) lines.addAll(wrapText(statusLine, w))
        lines.add(sep)
        lines.add(centerText("Terima kasih & Selamat Internetan!", w))
        lines.add(sep)
        return lines
    }

    /** Perintah QR ESC/POS standar (GS ( k). Printer tanpa QR
     *  mengabaikan/menolak perintah ini; teks cara login tetap
     *  tercetak sehingga struk tetap bisa dipakai manual. */
    fun escPosQr(payload: String): ByteArray {
        val data = payload.toByteArray(Charset.forName("ISO-8859-1"))
        val storeLen = data.size + 3
        val out = mutableListOf<Byte>()
        fun add(vararg b: Int) { b.forEach { out.add(it.toByte()) } }
        add(0x1B, 0x61, 0x01) // tengah
        add(0x1D, 0x28, 0x6B, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00) // model 2
        add(0x1D, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x43, 0x06) // ukuran modul 6
        add(0x1D, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x45, 0x31) // koreksi M
        add(0x1D, 0x28, 0x6B, storeLen and 0xFF, (storeLen shr 8) and 0xFF,
            0x31, 0x50, 0x30)
        data.forEach { out.add(it) }
        add(0x1D, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x51, 0x30) // cetak QR
        add(0x0A)
        add(0x1B, 0x61, 0x00) // kiri lagi
        return out.toByteArray()
    }

    @SuppressLint("MissingPermission")
    fun printRawLines(
        context: android.content.Context, deviceAddress: String, lines: List<String>,
        qrPayload: String? = null,
        onResult: ((Boolean, String) -> Unit)? = null
    ) {
        fun report(ok: Boolean, msg: String) {
            onResult?.let { cb ->
                android.os.Handler(android.os.Looper.getMainLooper()).post { cb(ok, msg) }
            }
        }
        if (deviceAddress.isBlank()) { report(false, "Printer belum dipilih."); return }
        Thread {
            val adapter = BluetoothAdapter.getDefaultAdapter()
            if (adapter == null) { report(false, "Bluetooth tidak tersedia di HP ini."); return@Thread }
            if (!adapter.isEnabled) { report(false, "Bluetooth mati. Nyalakan Bluetooth lalu coba lagi."); return@Thread }

            var socket: BluetoothSocket? = null
            var outputStream: OutputStream? = null

            try {
                val device: BluetoothDevice = adapter.getRemoteDevice(deviceAddress)
                adapter.cancelDiscovery()

                socket = try {
                    val s = device.createRfcommSocketToServiceRecord(SPP_UUID)
                    s.connect()
                    s
                } catch (_: Exception) {
                    val m = device.javaClass.getMethod("createRfcommSocket", Int::class.javaPrimitiveType)
                    val s = m.invoke(device, 1) as BluetoothSocket
                    s.connect()
                    s
                }

                outputStream = socket.outputStream
                val charset = Charset.forName("ISO-8859-1")

                outputStream.write(ESC_INIT)
                outputStream.write(ESC_CODEPAGE_USA)

                // Baris kosong di ekor dibuang agar kredit jadi kaki struk.
                for (line in lines.dropLastWhile { it.isBlank() }) {
                    outputStream.write("$line\n".toByteArray(charset))
                }
                // QR masuk hotspot sesudah teks (bila printer dukung).
                if (!qrPayload.isNullOrBlank()) {
                    try {
                        outputStream.write(escPosQr(qrPayload))
                        outputStream.write(
                            "Pindai QR untuk masuk\n".toByteArray(charset))
                    } catch (_: Exception) { }
                }
                outputStream.write(ESC_ALIGN_CENTER)
                outputStream.write("$CREDIT_LINE\n".toByteArray(charset))

                outputStream.write(ESC_FEED_LINES)
                outputStream.write(byteArrayOf(0x0A, 0x0A, 0x0A, 0x0A))
                outputStream.flush()
                Thread.sleep(800)
                report(true, "Struk terkirim ke printer.")
            } catch (e: Exception) {
                Log.e(TAG, "Gagal mencetak baris mentah", e)
                report(false, "Gagal mencetak. Periksa printer Bluetooth lalu coba lagi.")
            } finally {
                try { outputStream?.close() } catch (_: Exception) {}
                try { socket?.close() } catch (_: Exception) {}
            }
        }.start()
    }

    private fun createDashedLine(width: Int): String {
        return "-".repeat(width) + "\n"
    }

    private fun formatTwoColumns(left: String, right: String, totalWidth: Int): String {
        val maxLeft = (totalWidth * 0.45).toInt()
        val trimmedLeft = if (left.length > maxLeft) left.substring(0, maxLeft) else left
        val spacesCount = totalWidth - trimmedLeft.length - right.length
        val spaces = if (spacesCount > 0) " ".repeat(spacesCount) else " "
        return "$trimmedLeft$spaces$right\n"
    }
}
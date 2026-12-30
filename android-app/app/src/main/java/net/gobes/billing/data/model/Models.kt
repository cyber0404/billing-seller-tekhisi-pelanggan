package net.gobes.billing.data.model

import com.google.gson.annotations.SerializedName

data class User(
    val id: Int,
    val name: String,
    val phone: String? = null,
    val username: String? = null,
    val role: String? = null
)

data class ApiResponse<T>(
    val success: Boolean,
    val message: String?,
    val token: String?,
    val role: String? = null,
    val data: T?,
    val customer: Customer? = null,
    val user: User? = null
)

data class ServerConfig(
    val appName: String,
    val companyHeader: String,
    val companyPhone: String,
    val companyEmail: String,
    val companyAddress: String,
    val operationalHours: String
)

data class Customer(
    val id: Int,
    val name: String?,
    val phone: String?,
    @SerializedName("pppoeUsername") val pppoeUsername: String?,
    val address: String?,
    val status: String?,
    @SerializedName("isolateDay") val isolateDay: Int?,
    @SerializedName("installDate") val installDate: String?,
    @SerializedName("expiredAt") val expiredAt: String?,
    val balance: Double?
)

data class Package(
    val id: Int,
    val name: String?,
    val price: Double?,
    val speed: String?,
    @SerializedName("billingType") val billingType: String
)

data class OntInfo(
    // Hilang dari JSON = belum diketahui, bukan online/available.
    val available: Boolean? = null,
    val online: Boolean? = null,
    val tr069Connected: Boolean? = null,
    val model: String? = null,
    val serialNumber: String? = null,
    val softwareVersion: String? = null,
    val pppoeUsername: String? = null,
    val ip: String? = null,
    val rxPower: String? = null,
    val ssid: String? = null,
    val uptime: String? = null
)

data class BillingSummary(
    // Hilang/rusak = null (belum terbaca), bukan 0/lunas.
    val unpaidCount: Int? = null,
    val totalUnpaidAmount: Double? = null,
    val latestUnpaidInvoice: Invoice? = null
)

data class IspInfo(
    val name: String? = null,
    val phone: String? = null,
    val address: String? = null,
    val tagline: String? = null
)

data class DashboardData(
    val profile: Customer,
    @SerializedName("package") val packageInfo: Package?,
    val billing: BillingSummary,
    val ont: OntInfo?,
    val isp: IspInfo? = null
)

data class Invoice(
    val id: Int,
    val invoiceNo: String?,
    val periodMonth: Int?,
    val periodYear: Int?,
    val amount: Double?,
    val status: String?,
    val paidAt: String?,
    val paymentGateway: String?,
    val notes: String?,
    val createdAt: String?
)

data class PaymentResponse(
    val invoiceId: Int,
    val gateway: String,
    val method: String,
    val orderId: String,
    val paymentLink: String?,
    val qrUrl: String?
)

data class PaymentStatusResponse(
    val invoiceId: Int,
    val status: String,
    val isPaid: Boolean,
    val paidAt: String?,
    val paymentGateway: String?
)

data class VoucherPackage(
    val id: Int,
    val name: String,
    val profileName: String,
    val price: Double,
    val validity: String,
    val description: String?
)

data class TicketEta(
    val state: String?,
    val eta_minutes: Int?,
    val eta_text: String?,
    val arrival_at: String?,
    val technician_name: String?
)

data class Ticket(
    // Semua nullable: Gson menyuntik null untuk field hilang walau
    // tipe non-null, lalu .lowercase()/teks crash. Pemanggil wajib
    // menampilkan "belum terbaca", bukan mengarang.
    val id: Int?,
    val ticketNo: String?,
    val title: String?,
    val description: String?,
    val status: String?,
    val priority: String?,
    val technicianName: String?,
    // v187: jenis/kategori + jadwal tiket; customerId null =
    // tugas umum tanpa pelanggan (server mengirim apa adanya).
    val customerId: Int? = null,
    val category: String? = null,
    @SerializedName("jenis") val jenis: String? = null,
    @SerializedName("scheduled_at") val scheduledAt: String? = null,
    @SerializedName("due_at") val dueAt: String? = null,
    val eta: TicketEta?,
    val unreadChatCount: Int? = 0,
    val createdAt: String?,
    val updatedAt: String?
)

data class TicketChatMessage(
    val id: Int?,
    val ticketId: Int?,
    val senderRole: String?,
    val senderName: String?,
    val message: String?,
    val createdAt: String?
)

'use strict';
/**
 * Penerima peringatan keamanan/brute-force.
 * Semua nomor admin terdaftar + semua teknisi aktif, dinormalisasi dan
 * didedupe agar nomor yang sama (08... vs 628...) hanya dikirim sekali.
 */
function parsePhoneList(input) {
  if (Array.isArray(input)) return input.flatMap(parsePhoneList);
  if (input && typeof input === 'object') {
    return parsePhoneList(input.phone || input.number || input.whatsapp || '');
  }
  if (input === null || input === undefined) return [];
  return String(input).split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
}

function normalizeSecurityPhone(raw) {
  let digits = String(raw || '').replace(/@.*$/, '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  else if (digits.startsWith('8')) digits = '62' + digits;
  // Nomor WA Indonesia wajar: 628 + 7..12 digit berikutnya.
  if (!/^628\d{7,12}$/.test(digits)) return '';
  return digits;
}

function collectSecurityAlertRecipients({ adminNumbers, legacyAdminNumbers, adminPhone, companyPhone, technicians } = {}) {
  const admin = [
    ...parsePhoneList(adminNumbers),
    ...parsePhoneList(legacyAdminNumbers),
    ...parsePhoneList(adminPhone),
    ...parsePhoneList(companyPhone)
  ].map(normalizeSecurityPhone).filter(Boolean);

  const activeTechnicians = (Array.isArray(technicians) ? technicians : [])
    .filter((t) => !t || typeof t !== 'object' || t.is_active === undefined || Number(t.is_active) === 1)
    .flatMap(parsePhoneList)
    .map(normalizeSecurityPhone)
    .filter(Boolean);

  const adminUnique = [...new Set(admin)];
  const technicianUnique = [...new Set(activeTechnicians)];
  const recipients = [...new Set([...adminUnique, ...technicianUnique])];
  return {
    recipients,
    adminRecipients: adminUnique,
    technicianRecipients: technicianUnique,
    technicianOnlyRecipients: technicianUnique.filter((p) => !adminUnique.includes(p))
  };
}

module.exports = { parsePhoneList, normalizeSecurityPhone, collectSecurityAlertRecipients };

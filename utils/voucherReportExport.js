'use strict';
/**
 * Ekspor CSV Laporan Omzet Voucher (/admin/agents/reports.csv).
 *
 * Helper murni dari objek report buildVoucherSalesReport yang sama
 * dengan layar/cetak: baris = allFilteredRows (seluruh hasil
 * filter seller/hari/bulan/tahun/sumber/Cari Kode, bukan halaman
 * layar), total = filteredTotal, keterangan router sumber + umur
 * cache Mikhmon + cakupan owner + label sebagian ikut sebagai
 * baris komentar #. Harga belum terbaca dikosongkan, bukan Rp0;
 * Rp0 eksplisit tetap 0.
 *
 * Integrasi route (parent, routes/adminPortal.js di luar scope
 * penulis helper ini): ganti penyusunan CSV inline di
 * GET /agents/reports.csv dengan
 *   const { buildAgentReportCsv } =
 *     require('../utils/voucherReportExport');
 *   res.send('\uFEFF' + buildAgentReportCsv(report,
 *     { sellerName: seller ? seller.name : null }));
 * Parameter query yang diteruskan ke getVoucherSalesReport tetap
 * persis yang ada (year/month/day/agentId/source/q), sama dengan
 * tautan CSV di views/admin/agent_reports.ejs yang kini dibangun
 * ulang dari form filter + Cari Kode saat diklik.
 */

function csvCell(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return '"' + String(v) + '"';
  }
  let t = String(v ?? '');
  const stripped = t.replace(/^[\s\t\r\n]+/, '');
  const isPlainNumber = /^-?\d+(\.\d+)?$/.test(stripped);
  if (!isPlainNumber && /^[=+\-@\t\r]/.test(stripped)) t = "'" + t;
  else if (/^[\t\r]/.test(t)) t = "'" + t;
  return '"' + t.replace(/"/g, '""') + '"';
}

function noticeLine(text) {
  return '# ' + String(text || '').replace(/[\r\n]+/g, ' ') + '\n';
}

/** Label filter persis layar: seller, periode, sumber, Cari Kode. */
function agentReportFilterLabel(report, opts = {}) {
  const r = report || {};
  const sellerName = String(opts.sellerName || '').trim();
  const parts = [];
  if (sellerName) parts.push(`Seller: ${sellerName}`);
  else if (r.agentId) parts.push(`Seller ID: ${r.agentId}`);
  else parts.push('Seller: semua seller');
  if (r.year && r.month) {
    parts.push('Periode: ' + (r.day ? `${r.day}/` : '') +
      `${String(r.month).padStart(2, '0')}/${r.year}`);
  }
  if (r.source) {
    parts.push('Sumber: ' +
      ((r.sourceLabels || {})[r.source] || r.source));
  } else if (!r.agentId) {
    parts.push('Sumber: semua sumber');
  }
  const q = String(r.q || '').trim();
  parts.push(q ? `Cari Kode: ${q}` : 'Cari Kode: -');
  return parts.join(' • ');
}

function isSubtotalFilter(report) {
  const r = report || {};
  return Boolean(r.agentId || r.source || String(r.q || '').trim()
    || r.day);
}

function buildAgentReportCsv(report, opts = {}) {
  const r = report || {};
  const rows = Array.isArray(r.allFilteredRows) ? r.allFilteredRows : [];
  let csv = 'No,Tanggal,Jam,Username,Profil,Seller,Sumber,Komentar,Harga\n';
  // Keterangan lingkup selalu ikut, walau laporan lengkap: berkas
  // CSV yang terlepas dari layar tetap menyebut router sumber,
  // filter/Cari Kode yang sama, umur cache, dan cakupan owner.
  csv += noticeLine('Filter: ' + agentReportFilterLabel(r, opts));
  if (r.reportScopeLabel) csv += noticeLine(r.reportScopeLabel);
  else if (r.sourceRouterLabel) {
    csv += noticeLine('Router sumber: ' + r.sourceRouterLabel);
  }
  const notice = r.csvNotice && r.reportScopeLabel
    ? String(r.csvNotice).replace(r.reportScopeLabel, '').trim()
    : r.csvNotice;
  if (notice) {
    csv += noticeLine(notice);
  } else if (r.partialLabel) {
    csv += noticeLine('BELUM LENGKAP: ' + r.partialLabel);
  }
  rows.forEach((row, i) => {
    const sourceLabel = row.reversal
      ? 'Reversal (mengurangi omzet)'
      : row.source === 'seller-generate'
        ? (row.recorded
          ? 'Buat sendiri tercatat (harga jual)'
          : 'Aktivasi buat sendiri belum tercatat (harga profil Mikhmon)')
        : ((r.sourceLabels || {})[row.source] || 'Sumber belum terbaca');
    csv += [i + 1, row.date, row.time || '', row.username,
      row.profile || '', row.agentName || '', sourceLabel,
      row.comment || '',
      row.amountKnown ? row.amount : ''].map(csvCell).join(',') + '\n';
  });
  csv += ['', '', '', '', '', '', '',
    isSubtotalFilter(r) ? 'SUBTOTAL SESUAI FILTER' : 'TOTAL',
    r.filteredTotal ? r.filteredTotal.amount : '']
    .map(csvCell).join(',') + '\n';
  const rec = r.reconciliation;
  if (rec && rec.reportAvailable && !r.agentId) {
    const line = (label, count, amount) => {
      csv += ['', '', '', '', '', '', '', label,
        amount === null || amount === undefined ? '' : amount]
        .map(csvCell).join(',') + ` # ${count} transaksi\n`;
    };
    csv += '\nREKONSILIASI BILLING VS MIKHMON (periode, sebelum filter sumber/cari)\n';
    line('Total Mikhmon mentah', rec.mikhmonRawCount, rec.mikhmonRawAmount);
    line('Duplikat script persis dikeluarkan', rec.duplicatesReport,
      -rec.duplicatesReportAmount);
    line('Selisih harga jual tercatat vs harga profil',
      rec.priceDifferenceCount, rec.priceDifference);
    line('Tercatat periode ini belum teraktivasi periode ini',
      rec.recordedUnmatchedCount, rec.recordedUnmatchedAmount);
    line('Aktivasi tercatat di luar periode',
      rec.matchedOutsidePeriodCount, -rec.matchedOutsidePeriodAmount);
    line('Reversal periode ini (seller/refund publik)',
      rec.reversalCount || 0, -(rec.reversalAmount || 0));
    line('Total Billing bersih', rec.billingCount, rec.billingAmount);
    line('Sisa belum jelas (wajib 0)', 0, rec.residual);
  }
  const attr = r.attribution;
  if (attr && !r.agentId) {
    csv += '\nDEKOMPOSISI OMZET PERIODE (sebelum filter sumber/cari)\n';
    const dline = (label, bucket) => {
      csv += ['', '', '', '', '', '', '', label,
        bucket ? bucket.amount : ''].map(csvCell).join(',')
        + ` # ${bucket ? bucket.count : 0} transaksi\n`;
    };
    dline('Tercatat Billing bersih', attr.recorded);
    dline('Aktivasi Mikhmon belum tercatat', attr.activationUnrecorded);
    dline('Omzet seller cocok (termasuk Seller tidak tercatat)', attr.seller);
    dline('Omzet bukan seller (publik/admin/belum cocok/belum diketahui)',
      attr.nonSeller);
    dline('Di antaranya belum cocok seller', attr.unmatched);
    dline('Total omzet', attr.total);
    csv += ['', '', '', '', '', '', '', 'Sisa dekomposisi (wajib 0)',
      attr.residual].map(csvCell).join(',') + '\n';
  }
  if ((r.unmatched || []).length && !r.agentId) {
    csv += '\nBELUM COCOK SELLER (rincian nama di comment, tidak ditebak)\n';
    csv += 'Nama di Comment,Alasan,Batch,Profil,Durasi,Transaksi,Omzet,Contoh Comment\n';
    for (const g of r.unmatched) {
      csv += [g.name, g.reason, (g.batches || []).join(' '),
        (g.profiles || []).join(' '), (g.validities || []).join(' '),
        g.count, g.amount, (g.comments || [])[0] || '']
        .map(csvCell).join(',') + '\n';
    }
  }
  return csv;
}

module.exports = { buildAgentReportCsv, agentReportFilterLabel, csvCell };

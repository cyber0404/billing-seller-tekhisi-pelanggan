'use strict';
/* Tes Cindy perintah pendek + matriks peran (Imam 2026-12-25).
   Fixture murni: snapshot + db palsu, tanpa jaringan/model AI. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const cindy = require('../services/cindyCommandService');

let pass = 0; let fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ok -', name); }
  catch (e) { fail++; console.log('  GAGAL -', name, ':', e.message); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log('  ok -', name); }
  catch (e) { fail++; console.log('  GAGAL -', name, ':', e.message); }
}

const NOW = Date.parse('2026-12-25T04:30:00Z'); // 11.30 WIB
const snapshot = {
  generatedAt: NOW - 10000,
  custStats: { total: 150, active: 143, suspended: 7 },
  acs: { available: true, total: 230, online: 210, offline: 20,
    onlineViaPppoe: 143, weak: 5, critical: 2, rxKnown: 220, rxUnknown: 10 },
  olt: { total: 230, online: 225, offline: 5 },
  routers: { available: true,
    pppoe: [{ id: 1, name: 'Router PPPoE Fiktif' }],
    voucher: [{ id: 2, name: 'Router Voucher Fiktif' }],
    unknown: [] },
  finance: { todayRevenue: 1500000, thisMonth: 20000000,
    voucherIncome: 3000000,
    received: { total: { today: { amount: 1500000 },
      month: { amount: 20000000 } },
      voucher: { today: { amount: 200000 }, month: { amount: 3000000 } } } }
};
const fakeDb = {
  prepare(sql) {
    return {
      all() {
        if (sql.includes('FROM tickets')) return [
          { status: 'open', subject: 'Internet putus', customer_name: 'Pelanggan Fiktif' },
          { status: 'in_progress', subject: 'Redaman jelek', customer_name: 'Warga Fiktif' }];
        if (sql.includes('inventory_items')) return [
          { name: 'ONT Fiktif', unit: 'pcs', min_stock: 5, qty: 2 },
          { name: 'Kabel Fiktif', unit: 'meter', min_stock: 10, qty: 3 }];
        if (sql.includes('FROM attendance')) return [
          { employee_type: 'technician', employee_name: 'Teknisi Fiktif', status: 'checked_in' }];
        return [];
      },
      get(...params) {
        // COUNT terpisah: total jauh di atas LIMIT contoh.
        if (sql.includes('FROM tickets')) return { total: 25, waiting: 20, progress: 5 };
        if (sql.includes('inventory_items')) return { total: 40, low: 9 };
        if (sql.includes('FROM attendance')) return { total: 12, still: 8 };
        if (sql.includes("status,''))) = 'unpaid'")) return { count: 9, customers: 8, amount: 1350000 };
        if (sql.includes("IN ('paid','lunas')")) return { count: 4, amount: 600000 };
        if (sql.includes('FROM agents WHERE id')) {
          return params[0] === 7
            ? { name: 'Seller Fiktif', balance: 250000, is_active: 1 } : null;
        }
        if (sql.includes('agent_transactions')) return {
          today_count: 3, today_amount: 45000, month_count: 40, month_amount: 600000 };
        if (sql.includes('FROM agents')) return { count: 12, balance: 5000000 };
        return null;
      }
    };
  }
};
const deps = { db: fakeDb, now: () => NOW,
  getSnapshot: async () => snapshot,
  os: { totalmem: () => 4 * 1073741824, freemem: () => 1.5 * 1073741824,
    uptime: () => 90061, loadavg: () => [0.42] } };

(async () => {
  console.log('Parse perintah pendek:');
  for (const [q, want] of [['cek', 'cek'], ['cek server', 'server'],
      ['server', 'server'], ['cek Offline', 'offline'], ['offline', 'offline'],
      ['Halo Cindy, cek', 'cek'], ['halo cindy offline', 'offline'],
      ['cek modem', 'modem'], ['rx', 'rx'], ['cek redaman', 'rx'],
      ['mikrotik', 'mikrotik'], ['tiket', 'tiket'], ['stok', 'stok'],
      ['absen', 'absen'], ['omzet', 'omzet'], ['tagihan', 'tagihan'],
      ['voucher', 'voucher'], ['seller', 'seller'], ['kasir', 'kasir'],
      ['online', 'online'],
      ['cek dong', 'cek'], ['tolong cek server', 'server'],
      ['cek system', 'server'], ['cek sistem', 'server'],
      ['cek jaringan', 'cek'], ['saldo saya', 'seller'],
      ['voucher saya', 'voucher'], ['tiket aktif', 'tiket'],
      ['cek olt', 'olt'], ['cek pppoe', 'pppoe'], ['cek acs', 'acs'],
      ['cek wifi', 'wifi'], ['stok barang', 'stok'],
      ['halo cindy tolong cek server dong', 'server']]) {
    check(`"${q}" -> ${want}`, () =>
      assert.strictEqual(cindy.parseShortCommand(q), want));
  }
  for (const q of ['cek modem Budi', 'modem pelanggan Susanti',
      'cek tagihan Budi', 'halo apa kabar', 'buatkan voucher untuk Budi']) {
    check(`"${q}" bukan perintah pendek (jalur AI lama)`, () =>
      assert.strictEqual(cindy.parseShortCommand(q), null));
  }

  console.log('Admin full:');
  for (const q of ['cek', 'cek server', 'server', 'mikrotik', 'offline',
      'online', 'modem', 'rx', 'tiket', 'stok', 'absen', 'omzet',
      'tagihan', 'voucher', 'seller', 'kasir', 'olt', 'pppoe',
      'acs', 'wifi']) {
    await checkAsync(`admin "${q}" dijawab`, async () => {
      const r = await cindy.handleShortCommand(q, { role: 'admin' }, deps);
      assert.ok(r && r.handled && !r.denied && r.reply.length > 10, JSON.stringify(r));
    });
  }
  await checkAsync('root sama admin (cek server tidak 403)', async () => {
    const r = await cindy.handleShortCommand('cek server', { role: 'root' }, deps);
    assert.ok(r.handled && !r.denied && /Server berjalan/.test(r.reply));
  });
  await checkAsync('admin cek = ringkasan + jam terakhir', async () => {
    const r = await cindy.handleShortCommand('cek', { role: 'admin' }, deps);
    assert.ok(/Ringkasan jaringan/.test(r.reply));
    assert.ok(/terakhir diperbarui jam 11\.29\.50 WIB \(10 detik lalu\)/.test(r.reply), r.reply);
  });

  console.log('Teknisi jaringan semua area tanpa nominal:');
  for (const q of ['cek', 'cek offline', 'offline', 'online', 'mikrotik',
      'modem', 'rx', 'tiket', 'stok', 'absen', 'server', 'cek server',
      'cek system', 'cek sistem', 'cek jaringan', 'cek olt',
      'cek pppoe', 'cek acs', 'cek wifi', 'tiket aktif',
      'stok barang']) {
    await checkAsync(`teknisi "${q}" dijawab tanpa Rp`, async () => {
      const r = await cindy.handleShortCommand(q,
        { role: 'tech', senderName: 'Teknisi Fiktif' }, deps);
      assert.ok(r.handled && !r.denied, JSON.stringify(r));
      assert.ok(!/Rp\s/.test(r.reply), 'nominal bocor: ' + r.reply);
      assert.ok(!/wilayah|area Anda/i.test(r.reply), r.reply);
    });
  }
  await checkAsync('teknisi cek offline bukan nama teknisi sbg pelanggan', async () => {
    const r = await cindy.handleShortCommand('cek Offline',
      { role: 'tech', senderName: 'Teknisi Fiktif' }, deps);
    assert.ok(/Modem offline 20 dari 230/.test(r.reply), r.reply);
    assert.ok(!r.reply.includes('Teknisi Fiktif'), r.reply);
  });
  for (const q of ['omzet', 'tagihan', 'voucher', 'seller', 'kasir']) {
    await checkAsync(`teknisi "${q}" ditolak sopan`, async () => {
      const r = await cindy.handleShortCommand(q, { role: 'tech' }, deps);
      assert.ok(r.handled && r.denied, JSON.stringify(r));
    });
  }

  await checkAsync('hitungan tidak terpotong LIMIT (COUNT terpisah)', async () => {
    const t = await cindy.handleShortCommand('tiket', { role: 'admin' }, deps);
    assert.ok(/Tiket aktif 25/.test(t.reply), t.reply);
    const st = await cindy.handleShortCommand('stok', { role: 'admin' }, deps);
    assert.ok(/40 jenis/.test(st.reply) && /stok menipis 9 jenis/.test(st.reply), st.reply);
    const ab = await cindy.handleShortCommand('absen', { role: 'tech' }, deps);
    assert.ok(/Absen teknisi masuk hari ini 12/.test(ab.reply), ab.reply);
  });
  await checkAsync('mikrotik menyebut router PPPoE+Voucher snapshot', async () => {
    const r = await cindy.handleShortCommand('mikrotik', { role: 'tech' }, deps);
    assert.ok(/Router PPPoE Fiktif/.test(r.reply), r.reply);
    assert.ok(/Router Voucher Fiktif/.test(r.reply), r.reply);
  });
  await checkAsync('mikrotik snapshot kosong jujur belum terbaca', async () => {
    const d = { ...deps, getSnapshot: async () => ({ ...snapshot,
      routers: { available: false, pppoe: [], voucher: [], unknown: [] } }) };
    const r = await cindy.handleShortCommand('mikrotik', { role: 'tech' }, d);
    assert.ok(/belum terbaca/.test(r.reply), r.reply);
  });
  await checkAsync('cek server ambang berat tidak selalu normal', async () => {
    const d = { ...deps, cpuCount: 2,
      os: { totalmem: () => 100, freemem: () => 5, uptime: () => 60,
        loadavg: () => [9] },
      statfs: () => ({ blocks: 100, bavail: 5 }) };
    const r = await cindy.handleShortCommand('cek server', { role: 'tech' }, d);
    assert.ok(/perlu perhatian/.test(r.reply), r.reply);
    assert.ok(!/berjalan normal/.test(r.reply), r.reply);
    assert.ok(!/Rp\s/.test(r.reply), r.reply);
  });

  console.log('Kasir pembayaran:');
  for (const q of ['tagihan', 'kasir']) {
    await checkAsync(`kasir "${q}" dijawab nominal pembayaran`, async () => {
      const r = await cindy.handleShortCommand(q, { role: 'cashier' }, deps);
      assert.ok(r.handled && !r.denied && /Rp/.test(r.reply), r.reply);
    });
  }
  for (const q of ['cek', 'offline', 'server', 'omzet', 'seller']) {
    await checkAsync(`kasir "${q}" ditolak`, async () => {
      const r = await cindy.handleShortCommand(q, { role: 'cashier' }, deps);
      assert.ok(r.handled && r.denied, JSON.stringify(r));
    });
  }

  console.log('Seller data sendiri:');
  await checkAsync('seller voucher = saldo+penjualan sendiri', async () => {
    const r = await cindy.handleShortCommand('voucher',
      { role: 'seller', agentId: 7 }, deps);
    assert.ok(/Saldo seller Anda Rp 250\.000/.test(r.reply), r.reply);
    assert.ok(/hari ini 3 voucher/.test(r.reply), r.reply);
  });
  await checkAsync('seller tanpa id terbaca jujur, bukan data orang lain', async () => {
    const r = await cindy.handleShortCommand('seller',
      { role: 'agent', agentId: null }, deps);
    assert.ok(/belum terbaca/.test(r.reply), r.reply);
    assert.ok(!/250/.test(r.reply), r.reply);
  });
  for (const q of ['cek', 'offline', 'server', 'omzet', 'tagihan', 'kasir']) {
    await checkAsync(`seller "${q}" ditolak`, async () => {
      const r = await cindy.handleShortCommand(q,
        { role: 'seller', agentId: 7 }, deps);
      assert.ok(r.handled && r.denied, JSON.stringify(r));
    });
  }
  await checkAsync('pelanggan/token layanan tidak ditangani di sini', async () => {
    assert.strictEqual(await cindy.handleShortCommand('cek',
      { role: 'customer' }, deps), null);
    assert.strictEqual(await cindy.handleShortCommand('cek',
      { role: 'voice_service' }, deps), null);
  });

  console.log('Data belum terbaca jujur:');
  const emptyDeps = { ...deps, getSnapshot: async () => ({
    generatedAt: NOW - 3600000, custStats: {},
    acs: { available: false, pending: true, total: null, online: null,
      offline: null, weak: null },
    olt: { pending: true, total: null }, finance: {} }) };
  await checkAsync('offline belum terbaca bukan nol + jam terakhir', async () => {
    const r = await cindy.handleShortCommand('offline',
      { role: 'tech' }, emptyDeps);
    assert.ok(/belum terbaca/.test(r.reply), r.reply);
    assert.ok(!/offline 0/.test(r.reply), r.reply);
    assert.ok(/1 jam lalu/.test(r.reply), r.reply);
  });
  await checkAsync('jawaban tanpa emoji/IP/kode', async () => {
    const r = await cindy.handleShortCommand('cek', { role: 'admin' }, deps);
    assert.ok(!/\d{1,3}(\.\d{1,3}){3}/.test(r.reply), r.reply);
    assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(r.reply), r.reply);
  });

  console.log('Jalur auth/403 + APK (statik):');
  const root = path.join(__dirname, '..');
  const app = fs.readFileSync(path.join(root, 'app-customer.js'), 'utf8');
  const portal = fs.readFileSync(path.join(root, 'routes/adminPortal.js'), 'utf8');
  const frag = fs.readFileSync(path.join(root,
    'android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVoiceAssistantFragment.kt'), 'utf8');
  const main = fs.readFileSync(path.join(root,
    'android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt'), 'utf8');
  const tts = fs.readFileSync(path.join(root, 'services/voiceTtsService.js'), 'utf8');
  check('premium lock tidak menolak root/seller staf terbukti', () =>
    assert.ok(app.includes("['admin', 'root', 'tech', 'cashier', 'seller', 'agent']")));
  check('token seller/agent diterima Cindy app-customer', () =>
    assert.ok(app.includes("'agent', 'seller'") && app.includes("'agents'")));
  check('token Bearer menang atas cookie basi (app-customer)', () => {
    const fn = app.slice(app.indexOf('function requireVoiceApiAuth'));
    assert.ok(fn.indexOf('verifyVoiceStaffToken(candidate)') <
      fn.indexOf('req.session?.isCashier'));
  });
  check('root tidak dianggap token layanan', () =>
    assert.ok(app.includes("!['admin', 'root'].includes(req.voiceRole)")));
  check('adminPortal token dulu + seller + menu access', () => {
    const fn = portal.slice(portal.indexOf('function requireAdminOrVoiceToken'));
    assert.ok(fn.indexOf('verifyApiToken') < fn.indexOf('req.session?.isCashier'));
    assert.ok(portal.includes("['admin', 'tech', 'cashier', 'seller']"));
  });
  check('tombol contoh perintah per peran di APK', () => {
    for (const w of ['"Cek" to "cek"', '"Terputus" to "offline"',
        '"Terhubung" to "online"',
        '"Server" to "server"', '"Tagihan" to "tagihan"',
        '"Saldo Seller" to "seller"']) assert.ok(frag.includes(w), w);
    // Chip Server juga untuk teknisi (blok chip teknisi).
    const techChips = frag.slice(frag.indexOf('val chips = when'));
    assert.ok(techChips.includes('"Server" to "server"'));
  });
  check('wake word Halo Cindy ada', () =>
    assert.ok(frag.includes('Halo Cindy')));
  check('Back Cindy tidak keluar aplikasi', () =>
    assert.ok(main.includes('Back di Cindy tidak keluar aplikasi') &&
      main.includes('currentFrag is AdminVoiceAssistantFragment')));
  check('mic Cindy kasir+seller', () =>
    assert.ok(main.includes('session.isCashier()') &&
      main.includes('PORTAL_AGENT')));
  check('suara tanpa IP/kode', () =>
    assert.ok(tts.includes('alamat jaringan') && tts.includes('kode\\s+kode')));

  console.log(`\n${pass} lulus, ${fail} gagal`);
  process.exit(fail ? 1 : 0);
})();

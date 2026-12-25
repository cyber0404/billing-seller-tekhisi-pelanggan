const snmp = require('net-snmp');
const net = require('net');
const Database = require('better-sqlite3');
const path = require('path');
const winston = require('winston');
const axios = require('axios');
const genieacs = require('../config/genieacs');

// Logger configuration
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [
    new winston.transports.File({ filename: 'logs/error.log', level: 'error', maxsize: 5*1024*1024, maxFiles: 5 }),
    new winston.transports.File({ filename: 'logs/combined.log', maxsize: 5*1024*1024, maxFiles: 5 }),
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      )
    })
  ]
});

const dbPath = path.join(__dirname, '../database/billing.db');
const db = new Database(dbPath);
try { db.function('NOW_LOCAL', () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Jakarta' }).replace('T', ' ')); } catch (_) {}

/**
 * Profil SNMP per brand OLT
 * Setiap profil mendefinisikan OID tabel untuk status, nama, dan cara deteksi.
 */
const BRAND_PROFILES = {
  hioso: [
    {
      name: 'HIOSO_EPON_C',
      status_table: '1.3.6.1.4.1.25355.3.2.6.3.2.1.39',
      name_table:   '1.3.6.1.4.1.25355.3.2.6.3.2.1.37',
      sn_table:     '1.3.6.1.4.1.25355.3.2.6.3.2.1.11',
      mac_table:    '1.3.6.1.4.1.25355.3.2.6.3.2.1.12', // OLT_OID_REFERENCE 2.1
      tx_power_table: '1.3.6.1.4.1.25355.3.2.6.14.2.1.4',
      rx_power_table: '1.3.6.1.4.1.25355.3.2.6.14.2.1.8',
      probe_oid:    '1.3.6.1.4.1.25355.3.2.6.3.2.1.39',
      /** OLT_OID_REFERENCE: integer meter (bukan per 0,1 m seperti ZTE/Huawei) */
      distance_table: '1.3.6.1.4.1.25355.3.2.6.3.2.1.25',
      distance_tenths_meter: false,
    },
    {
      name: 'HIOSO_EPON_B',
      status_table: '1.3.6.1.4.1.3320.101.10.1.1.26',
      name_table:   '1.3.6.1.4.1.3320.101.10.1.1.79',
      sn_table:     '1.3.6.1.4.1.3320.101.10.1.1.3',
      tx_power_table: '1.3.6.1.4.1.3320.101.10.5.1.5',
      rx_power_table: '1.3.6.1.4.1.3320.101.10.5.1.6',
      offline_reason_table: '1.3.6.1.4.1.3320.101.11.1.1.11',
      probe_oid:    '1.3.6.1.4.1.3320.101.10.1.1.26',
    },
    {
      name: 'HIOSO_GPON',
      status_table: '1.3.6.1.4.1.25355.3.3.1.1.1.11',
      name_table:   '1.3.6.1.4.1.25355.3.3.1.1.1.2',
      sn_table:     '1.3.6.1.4.1.25355.3.3.1.1.1.5',
      tx_power_table: '1.3.6.1.4.1.25355.3.3.1.1.4.1.2',
      rx_power_table: '1.3.6.1.4.1.25355.3.3.1.1.4.1.1',
      probe_oid:    '1.3.6.1.4.1.25355.3.3.1.1.1.11',
    },
  ],
  hsgq: [
    {
      // HSGQ-E04ID EPON keluarga MIB enterprise 50224 (terbukti live 2026-12-16)
      name: 'HSGQ_E04ID_50224',
      status_table: '1.3.6.1.4.1.50224.3.3.2.1.3',
      name_table:   '1.3.6.1.4.1.50224.3.3.2.1.2',
      sn_table:     '1.3.6.1.4.1.50224.3.3.2.1.7',
      tx_power_table: '1.3.6.1.4.1.50224.3.3.3.1.5',
      rx_power_table: '1.3.6.1.4.1.50224.3.3.3.1.4',
      distance_table: '1.3.6.1.4.1.50224.3.3.2.1.15',
      distance_tenths_meter: false,
      power_divisor: 100,
      probe_oid:    '1.3.6.1.4.1.50224.3.3.2.1.3',
    },
    {
      name: 'HSGQ_EPON',
      status_table: '1.3.6.1.4.1.3320.101.10.1.1.26',
      name_table:   '1.3.6.1.4.1.3320.101.10.1.1.79',
      sn_table:     '1.3.6.1.4.1.3320.101.10.1.1.3',
      tx_power_table: '1.3.6.1.4.1.3320.101.10.5.1.5',
      rx_power_table: '1.3.6.1.4.1.3320.101.10.5.1.6',
      offline_reason_table: '1.3.6.1.4.1.3320.101.11.1.1.11',
      probe_oid:    '1.3.6.1.4.1.3320.101.10.1.1.26',
    },
    {
      // HSGQ EPON keluarga MIB 25355 (tree sama HIOSO_EPON_C, OLT_OID_REFERENCE 2.1)
      name: 'HSGQ_EPON_25355',
      status_table: '1.3.6.1.4.1.25355.3.2.6.3.2.1.39',
      name_table:   '1.3.6.1.4.1.25355.3.2.6.3.2.1.37',
      sn_table:     '1.3.6.1.4.1.25355.3.2.6.3.2.1.11',
      mac_table:    '1.3.6.1.4.1.25355.3.2.6.3.2.1.12',
      tx_power_table: '1.3.6.1.4.1.25355.3.2.6.14.2.1.4',
      rx_power_table: '1.3.6.1.4.1.25355.3.2.6.14.2.1.8',
      probe_oid:    '1.3.6.1.4.1.25355.3.2.6.3.2.1.39',
      distance_table: '1.3.6.1.4.1.25355.3.2.6.3.2.1.25',
      distance_tenths_meter: false,
    },
    {
      // HSGQ GPON keluarga MIB 25355.3.3 (tree sama HIOSO_GPON, OLT_OID_REFERENCE 2.5)
      name: 'HSGQ_GPON',
      status_table: '1.3.6.1.4.1.25355.3.3.1.1.1.11',
      name_table:   '1.3.6.1.4.1.25355.3.3.1.1.1.2',
      sn_table:     '1.3.6.1.4.1.25355.3.3.1.1.1.5',
      tx_power_table: '1.3.6.1.4.1.25355.3.3.1.1.4.1.2',
      rx_power_table: '1.3.6.1.4.1.25355.3.3.1.1.4.1.1',
      probe_oid:    '1.3.6.1.4.1.25355.3.3.1.1.1.11',
    },
  ],
  zte: [
    {
      name: 'ZTE_GPON_C300',
      status_table: '1.3.6.1.4.1.3902.1082.500.10.2.3.3.1.9',
      name_table:   '1.3.6.1.4.1.3902.1082.500.10.2.3.3.1.2',
      sn_table:     '1.3.6.1.4.1.3902.1082.500.10.2.3.3.1.6',
      tx_power_table: '1.3.6.1.4.1.3902.1015.1010.11.2.1.1', // TX Optical power (0.01 dBm)
      rx_power_table: '1.3.6.1.4.1.3902.1015.1010.11.2.1.2', // RX Optical power (0.01 dBm)
      offline_reason_table: '1.3.6.1.4.1.3902.1082.500.10.2.3.8.1.7',
      probe_oid:    '1.3.6.1.4.1.3902.1082.500.10.2.3.3.1.9',
      unauth_sn_table: '1.3.6.1.4.1.3902.1012.3.13.3.1.2',
      unauth_type_table: '1.3.6.1.4.1.3902.1012.3.13.3.1.10',
      distance_table: '1.3.6.1.4.1.3902.1015.1010.11.2.1.4',
      distance_tenths_meter: true,
      firmware_table: '1.3.6.1.4.1.3902.1015.1010.11.2.1.5',
      uptime_table:   '1.3.6.1.4.1.3902.1015.1010.11.2.1.6',
    },
    {
      name: 'ZTE_GPON_C600',
      status_table: '1.3.6.1.4.1.3902.1082.500.12.2.3.3.1.10',
      name_table:   '1.3.6.1.4.1.3902.1082.500.12.2.3.3.1.2',
      sn_table:     '1.3.6.1.4.1.3902.1082.500.12.2.3.3.1.3',
      tx_power_table: '1.3.6.1.4.1.3902.1082.500.12.2.3.7.1.2',
      rx_power_table: '1.3.6.1.4.1.3902.1082.500.12.2.3.7.1.3',
      offline_reason_table: '1.3.6.1.4.1.3902.1082.500.12.2.3.8.1.7',
      probe_oid:    '1.3.6.1.4.1.3902.1082.500.12.2.3.3.1.10',
      unauth_sn_table: '1.3.6.1.4.1.3902.1082.500.12.2.3.11.1.2',
      unauth_type_table: '1.3.6.1.4.1.3902.1082.500.12.2.3.11.1.10',
    },
    {
      name: 'ZTE_GPON_OLD',
      status_table: '1.3.6.1.4.1.3902.1012.3.28.2.1.4',
      name_table:   '1.3.6.1.4.1.3902.1082.500.10.2.3.3.1.2',
      sn_table:     '1.3.6.1.4.1.3902.1082.500.10.2.3.3.1.6',
      tx_power_table: '1.3.6.1.4.1.3902.1015.1010.11.2.1.1',
      rx_power_table: '1.3.6.1.4.1.3902.1015.1010.11.2.1.2',
      probe_oid:    '1.3.6.1.4.1.3902.1012.3.28.2.1.4',
      unauth_sn_table: '1.3.6.1.4.1.3902.1012.3.13.3.1.2',
    }
  ],
  vsol: [
    {
      name: 'VSOL_EPON',
      status_table: '1.3.6.1.4.1.37950.1.1.5.13.1.1.4',
      name_table:   '1.3.6.1.4.1.37950.1.1.5.13.1.1.10',
      sn_table:     '1.3.6.1.4.1.37950.1.1.5.13.1.1.2',
      tx_power_table: '1.3.6.1.4.1.37950.1.1.5.13.1.1.20', // 0.1 dBm
      rx_power_table: '1.3.6.1.4.1.37950.1.1.5.13.1.1.21', // 0.1 dBm
      probe_oid:    '1.3.6.1.4.1.37950.1.1.5.13.1.1.4',
    },
  ],
  huawei: [
    {
      name: 'HUAWEI_GPON',
      status_table: '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.11',
      name_table:   '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.3',
      sn_table:     '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.9',
      tx_power_table: '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.3', // 0.01 dBm
      rx_power_table: '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.4', // 0.01 dBm
      offline_reason_table: '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.24',
      probe_oid:    '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.11',
      unauth_sn_table: '1.3.6.1.4.1.2011.6.128.1.1.2.45.1.4',
      unauth_type_table: '1.3.6.1.4.1.2011.6.128.1.1.2.45.1.5',
      distance_table: '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.20',
      distance_tenths_meter: true,
      firmware_table: '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.10',
      uptime_table:   '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.15',
    }
  ],
  fiberhome: [
    {
      name: 'FIBERHOME_GPON',
      status_table: '1.3.6.1.4.1.27332.1.1.1.8.1.7',
      name_table:   '1.3.6.1.4.1.27332.1.1.1.8.1.3',
      sn_table:     '1.3.6.1.4.1.27332.1.1.1.8.1.4',
      tx_power_table: '1.3.6.1.4.1.27332.1.1.1.11.1.3',
      rx_power_table: '1.3.6.1.4.1.27332.1.1.1.11.1.4',
      probe_oid:    '1.3.6.1.4.1.27332.1.1.1.8.1.7',
      unauth_sn_table: '1.3.6.1.4.1.27332.1.1.1.1.1.1.10',
    }
  ],
  bdcom: [
    {
      name: 'BDCOM_GPON',
      status_table: '1.3.6.1.4.1.3320.101.10.1.1.7',
      name_table:   '1.3.6.1.4.1.3320.101.10.1.1.3',
      sn_table:     '1.3.6.1.4.1.3320.101.10.1.1.4',
      tx_power_table: '1.3.6.1.4.1.3320.101.10.3.1.3',
      rx_power_table: '1.3.6.1.4.1.3320.101.10.3.1.4',
      probe_oid:    '1.3.6.1.4.1.3320.101.10.1.1.7',
    },
    {
      // BDCOM EPON tree 3320 terverifikasi OLT_OID_REFERENCE 2.4
      name: 'BDCOM_EPON_CTC',
      status_table: '1.3.6.1.4.1.3320.101.10.1.1.26',
      name_table:   '1.3.6.1.4.1.3320.101.10.1.1.79',
      sn_table:     '1.3.6.1.4.1.3320.101.10.1.1.3',
      tx_power_table: '1.3.6.1.4.1.3320.101.10.5.1.5',
      rx_power_table: '1.3.6.1.4.1.3320.101.10.5.1.6',
      offline_reason_table: '1.3.6.1.4.1.3320.101.11.1.1.11',
      probe_oid:    '1.3.6.1.4.1.3320.101.10.1.1.26',
    }
  ],
  cdata: [
    {
      name: 'CDATA_EPON',
      status_table: '1.3.6.1.4.1.34592.1.3.100.12.1.1.1.15',
      name_table:   '1.3.6.1.4.1.34592.1.3.100.12.1.1.1.10',
      sn_table:     '1.3.6.1.4.1.34592.1.3.100.12.1.1.1.2', // LLID / MAC table (bukan .10)
      tx_power_table: '1.3.6.1.4.1.34592.1.3.100.12.1.1.1.20',
      rx_power_table: '1.3.6.1.4.1.34592.1.3.100.12.1.1.1.21', // 0.1 dBm
      probe_oid:    '1.3.6.1.4.1.34592.1.3.100.12.1.1.1.15',
    },
    {
      // C-Data GPON tree 25355.3.3 terverifikasi OLT_OID_REFERENCE 2.5
      name: 'CDATA_GPON',
      status_table: '1.3.6.1.4.1.25355.3.3.1.1.1.11',
      name_table:   '1.3.6.1.4.1.25355.3.3.1.1.1.2',
      sn_table:     '1.3.6.1.4.1.25355.3.3.1.1.1.5',
      tx_power_table: '1.3.6.1.4.1.25355.3.3.1.1.4.1.2',
      rx_power_table: '1.3.6.1.4.1.25355.3.3.1.1.4.1.1',
      probe_oid:    '1.3.6.1.4.1.25355.3.3.1.1.1.11',
    }
  ],
  generic: [
    {
      name: 'GENERIC_EPON_CTC',
      status_table: '1.3.6.1.4.1.3320.101.10.1.1.26',
      name_table:   '1.3.6.1.4.1.3320.101.10.1.1.79',
      sn_table:     '1.3.6.1.4.1.3320.101.10.1.1.3',
      tx_power_table: '1.3.6.1.4.1.3320.101.10.5.1.5',
      rx_power_table: '1.3.6.1.4.1.3320.101.10.5.1.6',
      probe_oid:    '1.3.6.1.4.1.3320.101.10.1.1.26',
    },
    {
      name: 'GENERIC_GPON_STD',
      status_table: '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.11',
      name_table:   '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.3',
      sn_table:     '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.9',
      tx_power_table: '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.3',
      rx_power_table: '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.4',
      probe_oid:    '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.11',
    },
    {
      // Generik EPON keluarga 25355 (OLT_OID_REFERENCE 2.1)
      name: 'GENERIC_EPON_25355',
      status_table: '1.3.6.1.4.1.25355.3.2.6.3.2.1.39',
      name_table:   '1.3.6.1.4.1.25355.3.2.6.3.2.1.37',
      sn_table:     '1.3.6.1.4.1.25355.3.2.6.3.2.1.11',
      mac_table:    '1.3.6.1.4.1.25355.3.2.6.3.2.1.12',
      tx_power_table: '1.3.6.1.4.1.25355.3.2.6.14.2.1.4',
      rx_power_table: '1.3.6.1.4.1.25355.3.2.6.14.2.1.8',
      probe_oid:    '1.3.6.1.4.1.25355.3.2.6.3.2.1.39',
      distance_table: '1.3.6.1.4.1.25355.3.2.6.3.2.1.25',
      distance_tenths_meter: false,
    },
    {
      // Generik GPON keluarga 25355.3.3 (OLT_OID_REFERENCE 2.5)
      name: 'GENERIC_GPON_25355',
      status_table: '1.3.6.1.4.1.25355.3.3.1.1.1.11',
      name_table:   '1.3.6.1.4.1.25355.3.3.1.1.1.2',
      sn_table:     '1.3.6.1.4.1.25355.3.3.1.1.1.5',
      tx_power_table: '1.3.6.1.4.1.25355.3.3.1.1.4.1.2',
      rx_power_table: '1.3.6.1.4.1.25355.3.3.1.1.4.1.1',
      probe_oid:    '1.3.6.1.4.1.25355.3.3.1.1.1.11',
    }
  ]
};

// Metadata per profil: tipe PON + skala RX/TX mentah -> dBm.
// power_divider null = skala tidak terverifikasi di repo, pakai auto-scale
// plausibilitas (jangan menebak divider tetap). Sumber divider:
// 25355 EPON float dBm langsung =1, 3320 =10, 25355 GPON =100
// (OLT_OID_REFERENCE bag.3/6); ZTE/Huawei 0.01 dBm, VSOL/C-Data EPON
// 0.1 dBm (komentar OID profil di atas).
const PROFILE_META = {
  HIOSO_EPON_C:      { pon_type: 'EPON', power_divider: 1 },
  HIOSO_EPON_B:      { pon_type: 'EPON', power_divider: 10 },
  HIOSO_GPON:        { pon_type: 'GPON', power_divider: 100 },
  HSGQ_E04ID_50224:  { pon_type: 'EPON', power_divider: 100 },
  HSGQ_EPON:         { pon_type: 'EPON', power_divider: 10 },
  HSGQ_EPON_25355:   { pon_type: 'EPON', power_divider: 1 },
  HSGQ_GPON:         { pon_type: 'GPON', power_divider: 100 },
  ZTE_GPON_C300:     { pon_type: 'GPON', power_divider: 100 },
  ZTE_GPON_C600:     { pon_type: 'GPON', power_divider: 100 },
  ZTE_GPON_OLD:      { pon_type: 'GPON', power_divider: 100 },
  VSOL_EPON:         { pon_type: 'EPON', power_divider: 10 },
  HUAWEI_GPON:       { pon_type: 'GPON', power_divider: 100 },
  FIBERHOME_GPON:    { pon_type: 'GPON', power_divider: null },
  BDCOM_GPON:        { pon_type: 'GPON', power_divider: null },
  BDCOM_EPON_CTC:    { pon_type: 'EPON', power_divider: 10 },
  CDATA_EPON:        { pon_type: 'EPON', power_divider: 10 },
  CDATA_GPON:        { pon_type: 'GPON', power_divider: 100 },
  GENERIC_EPON_CTC:  { pon_type: 'EPON', power_divider: 10 },
  GENERIC_GPON_STD:  { pon_type: 'GPON', power_divider: 100 },
  GENERIC_EPON_25355:{ pon_type: 'EPON', power_divider: 1 },
  GENERIC_GPON_25355:{ pon_type: 'GPON', power_divider: 100 },
};
for (const list of Object.values(BRAND_PROFILES)) {
  for (const prof of list) Object.assign(prof, PROFILE_META[prof.name] || { pon_type: null, power_divider: null });
}

// Nilai status yang dianggap "online" per brand
const ONLINE_VALUES = {
  hioso: [1, 3, 4],
  hsgq:  [1, 3, 4],
  zte:   [1, 3, 'working', 'online'],
  vsol:  [1, 3, 4],
  huawei: [5, 1, 'active', 'online'], // 5: operation
  fiberhome: [1, 2, 3],
  bdcom: [1, 2, 3],
  cdata: [1, 3],
  generic: [1, 2, 3, 4, 5, 'online', 'active', 'working'],
};

const getOnlineValues = (brandKey, profile) => {
  const base = ONLINE_VALUES[brandKey] || [1, 3];
  const profileName = String(profile?.name || '').toLowerCase();
  const nameOid = String(profile?.name_table || '');
  const isHiosoGpon = (brandKey === 'hioso' || brandKey === 'hsgq')
    && (profileName.includes('gpon') || nameOid.includes('.25355.3.3.'));
  if (isHiosoGpon) return [2, 3, 4];
  return base;
};

/**
 * OID sistem per brand untuk mengambil metrics hardware.
 * Semua diambil dengan snmp.get (bukan walk).
 */
const SYSTEM_OIDS = {
  hioso: {
    temp:      '1.3.6.1.4.1.25355.3.2.1.1.1.0',  // Suhu (°C)
    cpu:       '1.3.6.1.4.1.25355.3.2.1.1.2.0',  // CPU Usage (%)
    ram:       '1.3.6.1.4.1.25355.3.2.1.1.3.0',  // RAM Usage (%)
    uplink_rx: '1.3.6.1.2.1.31.1.1.1.6.1',       // ifHCInOctets (uplink port 1)
    uplink_tx: '1.3.6.1.2.1.31.1.1.1.10.1',      // ifHCOutOctets (uplink port 1)
  },
  hsgq: {
    temp:      '1.3.6.1.4.1.3320.101.11.1.12.1', // Temp sensor
    cpu:       '1.3.6.1.4.1.3320.101.11.1.13.1', // CPU Usage
    ram:       '1.3.6.1.4.1.3320.101.11.1.14.1', // RAM Usage
    uplink_rx: '1.3.6.1.2.1.31.1.1.1.6.1',
    uplink_tx: '1.3.6.1.2.1.31.1.1.1.10.1',
  },
  zte: {
    temp:      '1.3.6.1.4.1.3902.1082.500.10.2.2.4.1.19.1.1.1', // Temp sensor (zxAnCardCpuTemp)
    cpu:       '1.3.6.1.4.1.3902.1082.500.10.2.2.4.1.10.1.1.1', // CPU Usage
    ram:       '1.3.6.1.4.1.3902.1082.500.10.2.2.4.1.11.1.1.1', // RAM Usage
    uplink_rx: '1.3.6.1.2.1.31.1.1.1.6.1',
    uplink_tx: '1.3.6.1.2.1.31.1.1.1.10.1',
  },
  vsol: {
    temp:      '1.3.6.1.4.1.37950.1.1.5.1.1.11',
    cpu:       '1.3.6.1.4.1.37950.1.1.5.1.1.2',
    ram:       '1.3.6.1.4.1.37950.1.1.5.1.1.4',
    uplink_rx: '1.3.6.1.2.1.31.1.1.1.6.1',
    uplink_tx: '1.3.6.1.2.1.31.1.1.1.10.1',
  },
  huawei: {
    temp:      '1.3.6.1.4.1.2011.6.128.1.1.2.23.1.13.0.0', // Suhu (°C)
    cpu:       '1.3.6.1.4.1.2011.6.128.1.1.2.23.1.14.0.0', // CPU (%)
    ram:       '1.3.6.1.4.1.2011.6.128.1.1.2.23.1.15.0.0', // RAM (%)
    uplink_rx: '1.3.6.1.2.1.31.1.1.1.6.1',
    uplink_tx: '1.3.6.1.2.1.31.1.1.1.10.1',
  },
  fiberhome: {
    temp:      '1.3.6.1.4.1.27332.1.1.1.9.1.11.1.1', // Suhu (°C)
    cpu:       '1.3.6.1.4.1.27332.1.1.1.9.1.12.1.1', // CPU (%)
    ram:       '1.3.6.1.4.1.27332.1.1.1.9.1.14.1.1', // RAM (%)
    uplink_rx: '1.3.6.1.2.1.31.1.1.1.6.1',
    uplink_tx: '1.3.6.1.2.1.31.1.1.1.10.1',
  },
  bdcom: {
    temp:      '1.3.6.1.4.1.3320.101.11.1.12.1', // Suhu (°C)
    cpu:       '1.3.6.1.4.1.3320.101.11.1.13.1', // CPU (%)
    ram:       '1.3.6.1.4.1.3320.101.11.1.14.1', // RAM (%)
    uplink_rx: '1.3.6.1.2.1.31.1.1.1.6.1',
    uplink_tx: '1.3.6.1.2.1.31.1.1.1.10.1',
  },
  cdata: {
    temp:      '1.3.6.1.4.1.34592.1.3.100.1.1.1.2.0',
    cpu:       '1.3.6.1.4.1.34592.1.3.100.1.1.1.3.0',
    ram:       '1.3.6.1.4.1.34592.1.3.100.1.1.1.4.0',
    uplink_rx: '1.3.6.1.2.1.31.1.1.1.6.1',
    uplink_tx: '1.3.6.1.2.1.31.1.1.1.10.1',
  },
};

const CARD_OIDS = {
  zte: {
    type:   '1.3.6.1.4.1.3902.1082.500.10.2.2.4.1.4',
    status: '1.3.6.1.4.1.3902.1082.500.10.2.2.4.1.6',
    ports:  '1.3.6.1.4.1.3902.1082.500.10.2.2.4.1.7',
    cpu:    '1.3.6.1.4.1.3902.1082.500.10.2.2.4.1.10',
    ram:    '1.3.6.1.4.1.3902.1082.500.10.2.2.4.1.11',
    serial: '1.3.6.1.4.1.3902.1082.500.10.2.2.4.1.12',
  },
  huawei: {
    type:   '1.3.6.1.4.1.2011.6.128.1.1.2.23.1.4',
    status: '1.3.6.1.4.1.2011.6.128.1.1.2.23.1.6',
    ports:  '1.3.6.1.4.1.2011.6.128.1.1.2.23.1.3',
    cpu:    '1.3.6.1.4.1.2011.6.128.1.1.2.23.1.14',
    ram:    '1.3.6.1.4.1.2011.6.128.1.1.2.23.1.15',
    serial: '1.3.6.1.4.1.2011.6.128.1.1.2.23.1.9',
  },
  fiberhome: {
    type:   '1.3.6.1.4.1.27332.1.1.1.9.1.3',
    status: '1.3.6.1.4.1.27332.1.1.1.9.1.5',
    ports:  '1.3.6.1.4.1.27332.1.1.1.9.1.6',
    cpu:    '1.3.6.1.4.1.27332.1.1.1.9.1.12',
    ram:    '1.3.6.1.4.1.27332.1.1.1.9.1.14',
    serial: '1.3.6.1.4.1.27332.1.1.1.9.1.8',
  },
  bdcom: {
    type:   '1.3.6.1.4.1.3320.101.11.1.3',
    status: '1.3.6.1.4.1.3320.101.11.1.5',
    ports:  '1.3.6.1.4.1.3320.101.11.1.6',
    cpu:    '1.3.6.1.4.1.3320.101.11.1.13',
    ram:    '1.3.6.1.4.1.3320.101.11.1.14',
    serial: '1.3.6.1.4.1.3320.101.11.1.8',
  }
};

const CARD_STATUS_MAP = {
  1: 'INSERVICE',
  2: 'STANDBY',
  3: 'OFFLINE',
  4: 'FAILED',
  5: 'INIT',
};

// ─── AUTO-DETECT MERK + TYPE (sysDescr / sysObjectID) ───────────────────────
// OID identitas standar SNMPv2-MIB (OLT_OID_REFERENCE bag.5.1 + sysObjectID).
const IDENTITY_OIDS = {
  sysDescr:    '1.3.6.1.2.1.1.1.0',
  sysObjectId: '1.3.6.1.2.1.1.2.0',
  sysUpTime:   '1.3.6.1.2.1.1.3.0',
  sysName:     '1.3.6.1.2.1.1.5.0',
};

// Enterprise number (1.3.6.1.4.1.<n>) dari OID profil yang sudah ada di repo.
// 25355 & 3320 dipakai beberapa merk (Hioso/C-Data/HSGQ, BDCOM/HSGQ/Hioso-B)
// sehingga hanya jadi kandidat, bukan vonis merk; sysDescr yang menentukan.
const ENTERPRISE_BRANDS = {
  25355: ['hioso', 'cdata', 'hsgq'],
  3320:  ['bdcom', 'hsgq', 'hioso'],
  3902:  ['zte'],
  2011:  ['huawei'],
  37950: ['vsol'],
  27332: ['fiberhome'],
  34592: ['cdata'],
};

const BRAND_KEYWORDS = [
  ['hsgq',      /\bhsgq\b/i],
  ['hioso',     /\bhioso\b/i],
  ['vsol',      /\bv[- ]?sol\b/i],
  ['zte',       /\bzte\b/i],
  ['huawei',    /\bhuawei\b/i],
  ['fiberhome', /fiber\s*home/i],
  ['bdcom',     /\bbdcom\b/i],
  ['cdata',     /c[- ]?data/i],
];

const normalizeBrandKey = (brand) => {
  const b = String(brand || '').trim().toLowerCase();
  if (!b) return 'auto';
  if (b === 'v-sol' || b === 'v_sol') return 'vsol';
  if (b === 'c-data' || b === 'c_data') return 'cdata';
  return b;
};

const enterpriseOfOid = (oid) => {
  const m = String(oid || '').replace(/^iso\./, '1.').replace(/^\./, '')
    .match(/^1\.3\.6\.1\.4\.1\.(\d+)(?:\.|$)/);
  return m ? Number(m[1]) : null;
};

/**
 * Deteksi merk + tipe PON dari identitas SNMP. Murni (tanpa I/O) agar bisa
 * diuji fixture. Tidak menebak: merk hanya dari kata kunci sysDescr/sysName
 * atau enterprise yang unik; tipe hanya dari kata EPON/GPON eksplisit
 * (HA7304 = EPON terverifikasi OLT_OID_REFERENCE). Selain itu null.
 */
const detectOltIdentity = (identity = {}) => {
  const sysDescr = identity.sysDescr != null ? String(identity.sysDescr).trim() : null;
  const sysName  = identity.sysName != null ? String(identity.sysName).trim() : null;
  const sysObjectId = identity.sysObjectId != null
    ? String(identity.sysObjectId).replace(/^iso\./, '1.').replace(/^\./, '').trim() : null;
  const text = [sysDescr, sysName].filter(Boolean).join(' ');

  let brand = null;
  let source = null;
  for (const [key, re] of BRAND_KEYWORDS) {
    if (re.test(text)) { brand = key; source = 'sysDescr'; break; }
  }
  const enterprise = enterpriseOfOid(sysObjectId);
  const candidates = enterprise != null ? (ENTERPRISE_BRANDS[enterprise] || []) : [];
  if (!brand && candidates.length === 1) { brand = candidates[0]; source = 'sysObjectID'; }

  let ponType = null;
  if (/\bgpon\b/i.test(text)) ponType = 'GPON';
  else if (/\bepon\b/i.test(text) || /ha7304/i.test(text)) ponType = 'EPON';

  return {
    brand,                       // null bila tidak yakin
    pon_type: ponType,           // null bila tidak disebut perangkat
    candidates,                  // kandidat dari enterprise sysObjectID
    enterprise,
    source,                      // 'sysDescr' | 'sysObjectID' | null
    sysDescr: sysDescr || null,
    sysObjectId: sysObjectId || null,
    sysName: sysName || null,
  };
};

/**
 * Urutkan semua profil untuk probing: merk terdeteksi + tipe cocok dulu,
 * lalu merk terdeteksi, merk pilihan user + tipe, merk pilihan user,
 * kandidat enterprise, generik, sisanya. Stabil di dalam tier yang sama
 * sehingga urutan lama dipertahankan bila tidak ada identitas.
 */
const orderProfilesForProbe = (selectedBrand, identity) => {
  const selected = normalizeBrandKey(selectedBrand);
  const detected = identity && identity.brand ? identity.brand : null;
  const ponType = identity && identity.pon_type ? identity.pon_type : null;
  const candidates = (identity && identity.candidates) || [];

  const all = [];
  for (const [brandKey, list] of Object.entries(BRAND_PROFILES)) {
    for (const prof of list) all.push({ ...prof, __brandKey: brandKey });
  }
  const tier = (prof) => {
    const b = prof.__brandKey;
    const ponMatch = ponType && prof.pon_type === ponType;
    if (detected && b === detected) return ponMatch ? 0 : 1;
    if (b === selected) return ponMatch ? 2 : 3;
    if (candidates.includes(b)) return ponMatch ? 4 : 5;
    if (b === 'generic') return ponMatch ? 6 : 7;
    return ponMatch ? 8 : 9;
  };
  return all
    .map((prof, i) => ({ prof, i, t: tier(prof) }))
    .sort((a, b) => (a.t - b.t) || (a.i - b.i))
    .map(x => x.prof);
};

// OID sistem mengikuti keluarga MIB profil aktif, bukan label merk saja:
// mis. HSGQ tree 25355 memakai OID sistem keluarga 25355 (hioso), HSGQ
// tree 3320 memakai OID 3320. Fallback generik = IF-MIB/HOST-RESOURCES
// yang sudah ditangani fetchSystemMetrics.
const systemOidsForProfile = (brandKey, profile) => {
  const ent = enterpriseOfOid(profile && (profile.status_table || profile.probe_oid));
  if (ent === 25355) return SYSTEM_OIDS.hioso;
  if (ent === 3320) return SYSTEM_OIDS[brandKey] && enterpriseOfOid(SYSTEM_OIDS[brandKey].temp) === 3320
    ? SYSTEM_OIDS[brandKey] : SYSTEM_OIDS.hsgq;
  if (ent === 2011) return SYSTEM_OIDS.huawei;
  return SYSTEM_OIDS[brandKey] || null;
};


// ─── Keamanan & cache ───────────────────────────────────────────────────────
// Community/password tidak boleh bocor lewat pesan error ke UI/log respons.
function maskSecret(text, secret) {
  let out = String(text == null ? '' : text);
  const value = String(secret || '');
  if (value && value !== 'public') out = out.split(value).join('••••••');
  return out;
}
const statsCacheGenerations = new Map();
let statsCacheClearer = null;
function invalidateOltStats(id) {
  if (id === undefined || id === null || id === '') {
    for (const key of [...statsCacheGenerations.keys()]) {
      statsCacheGenerations.set(key, (statsCacheGenerations.get(key) || 0) + 1);
    }
    statsCacheGenerations.set('*', (statsCacheGenerations.get('*') || 0) + 1);
    if (statsCacheClearer) statsCacheClearer(null);
    return;
  }
  const key = String(id);
  statsCacheGenerations.set(key, (statsCacheGenerations.get(key) || 0) + 1);
  if (statsCacheClearer) statsCacheClearer(key);
}
function statsGeneration(id) {
  return (statsCacheGenerations.get(String(id)) || 0) + (statsCacheGenerations.get('*') || 0);
}

// ─── DB CRUD ────────────────────────────────────────────────────────────────

function getAllOlts() {
  return db.prepare('SELECT * FROM olts ORDER BY created_at DESC').all();
}

function getActiveOlts() {
  return db.prepare('SELECT * FROM olts WHERE is_active = 1').all();
}

function getOltById(id) {
  return db.prepare('SELECT * FROM olts WHERE id = ?').get(id);
}

function createOlt(data) {
  const result = createOltRow(data);
  invalidateOltStats();
  return result;
}
function createOltRow(data) {
  const apiBase = String(data.api_base_url || '').trim();
  const telnetPort = parseInt(data.telnet_port, 10);
  const stmt = db.prepare(`
    INSERT INTO olts (name, host, snmp_community, snmp_port, brand, description, is_active, web_user, web_password, api_base_url, telnet_port, enable_password)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  return stmt.run(
    data.name,
    data.host,
    data.snmp_community || 'public',
    data.snmp_port || 161,
    data.brand || 'hioso',
    data.description || '',
    data.is_active === undefined ? 1 : (data.is_active === 1 || data.is_active === '1' || data.is_active === true ? 1 : 0),
    data.web_user || '',
    data.web_password || '',
    apiBase || null,
    Number.isFinite(telnetPort) && telnetPort > 0 ? telnetPort : 23,
    data.enable_password != null && String(data.enable_password).length ? String(data.enable_password) : null
  );
}

function updateOlt(id, data) {
  const result = updateOltRow(id, data);
  invalidateOltStats(id);
  return result;
}
function updateOltRow(id, data) {
  const prev = getOltById(id);
  const apiBase = String(data.api_base_url || '').trim();
  const telnetPort = parseInt(data.telnet_port, 10);
  const enablePass = String(data.enable_password || '').trim().length > 0
    ? String(data.enable_password).trim()
    : (prev && prev.enable_password) || null;
  const stmt = db.prepare(`
    UPDATE olts 
    SET name = ?, host = ?, snmp_community = ?, snmp_port = ?, brand = ?, description = ?, is_active = ?, web_user = ?, web_password = ?, api_base_url = ?, telnet_port = ?, enable_password = ?
    WHERE id = ?
  `);
  return stmt.run(
    data.name,
    data.host,
    // Kosong = tidak diubah: form edit tidak lagi menerima community/
    // password tersimpan dari server, jadi kosong tidak boleh menghapusnya.
    String(data.snmp_community || '').length ? data.snmp_community : ((prev && prev.snmp_community) || 'public'),
    data.snmp_port,
    data.brand,
    data.description,
    (data.is_active === 1 || data.is_active === '1' || data.is_active === true) ? 1 : 0,
    data.web_user || '',
    String(data.web_password || '').length ? data.web_password : ((prev && prev.web_password) || ''),
    apiBase || null,
    Number.isFinite(telnetPort) && telnetPort > 0 ? telnetPort : 23,
    enablePass,
    id
  );
}

function deleteOlt(id) {
  const result = db.prepare('DELETE FROM olts WHERE id = ?').run(id);
  invalidateOltStats(id);
  return result;
}

// ─── SNMP HELPERS ────────────────────────────────────────────────────────────

/**
 * Normalisasi OID: hapus prefix 'iso.' atau awalan '1.' yang ganda
 */
const normalizeOid = (oid) => {
  if (!oid) return '';
  return oid.replace(/^iso\./, '1.').replace(/^\./, '');
};

/**
 * Ekstrak suffix index dari OID yang di-walk
 */
const extractIdx = (rawOid, baseOid) => {
  const normRaw  = normalizeOid(rawOid);
  const normBase = normalizeOid(baseOid);
  if (normRaw.startsWith(normBase + '.')) {
    return normRaw.substring(normBase.length + 1);
  }
  if (normRaw.startsWith(normBase)) {
    return normRaw.substring(normBase.length).replace(/^\./, '');
  }
  // fallback
  return rawOid.split('.').slice(-1)[0];
};

/**
 * Cek apakah OID yang di-return masih di bawah baseOid
 */
const oidUnderBase = (rawOid, baseOid) => {
  const normRaw  = normalizeOid(rawOid);
  const normBase = normalizeOid(baseOid);
  return normRaw.startsWith(normBase + '.') || normRaw === normBase;
};

function formatSnWithColons(val) {
  if (!val || typeof val !== 'string') return val;
  const clean = val.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  // Jika 12 karakter hex (MAC address format MikroTik, misal 2C334187A820 -> 2C:33:41:87:A8:20)
  if (/^[0-9A-F]{12}$/.test(clean)) {
    return clean.match(/.{1,2}/g).join(':');
  }
  // Jika 16 karakter hex (8 bytes GPON hex)
  if (/^[0-9A-F]{16}$/.test(clean)) {
    return clean.match(/.{1,2}/g).join(':');
  }
  return val;
}

const decodeSn = (val) => {
  if (!val) return 'N/A';
  let res = '';
  if (Buffer.isBuffer(val)) {
    const ascii = val.toString('utf8').replace(/\0/g, '').trim();
    const looksAscii = ascii.length >= 4 && /^[\x20-\x7E]+$/.test(ascii);
    res = looksAscii ? ascii.toUpperCase() : val.toString('hex').toUpperCase();
  } else {
    res = val.toString().toUpperCase();
  }
  return formatSnWithColons(res);
};

/**
 * SN di SNMP sering jadi hex rapat (mis. 88D2742B900D); di CLI OLT bisa ditampilkan bertitik dua (88:D2:74:2B:90:0D).
 * Untuk perintah otorisasi, keduanya harus jadi bentuk yang sama (hex huruf besar tanpa separator, atau SN GPON vendor).
 */
function normalizeSnForOltProvision(sn) {
  const raw = String(sn == null ? '' : sn).trim();
  if (!raw) return raw;
  const alnum = raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (/^[A-F0-9]+$/.test(alnum) && (alnum.length === 12 || alnum.length === 16)) return alnum;
  if (/^[A-Z]{4}/.test(alnum) && alnum.length >= 8) return alnum;
  return alnum;
}

const decodeUptime = (ticks) => {
  if (!ticks) return 'N/A';
  let seconds = Math.floor(ticks / 100);
  const days = Math.floor(seconds / 86400);
  seconds %= 86400;
  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;
  const minutes = Math.floor(seconds / 60);
  return `${days}d ${hours}h ${minutes}m`;
};

const hiosoOnuIdFromIndex = (index) => {
  if (index == null) return null;
  const s = String(index).trim();
  if (!s) return null;

  if (s.includes('.')) {
    const parts = s.split('.').filter(Boolean);
    if (parts.length >= 2) {
      const onu = parseInt(parts[parts.length - 1], 10);
      const port = parseInt(parts[parts.length - 2], 10);
      if (Number.isFinite(port) && Number.isFinite(onu)) return `0/${port}:${onu}`;
    }
    return null;
  }

  const intIdx = parseInt(s, 10);
  if (!Number.isFinite(intIdx)) return null;
  let port = (intIdx >> 16) & 0xff;
  if (port === 0 || port > 16) port = (intIdx >> 8) & 0xff;
  const onu = intIdx & 0xff;
  if (port === 0) return null;
  return `0/${port}:${onu}`;
};

const telnetReadUntil = (socket, matcher, timeoutMs) => {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      const s = chunk.toString('utf8');
      buf += s;
      if (buf.includes('--More--') || buf.includes('--Press Enter--') || buf.includes('Enter Key To Continue')) {
        socket.write(' ');
      }
      if (typeof matcher === 'function' ? matcher(buf) : matcher.test(buf)) {
        cleanup();
        resolve(buf);
      }
    };
    const onErr = (e) => { cleanup(); reject(e); };
    const onClose = () => { cleanup(); reject(new Error('Telnet connection closed')); };
    const t = setTimeout(() => { cleanup(); reject(new Error('Telnet timeout')); }, timeoutMs);
    const cleanup = () => {
      clearTimeout(t);
      socket.off('data', onData);
      socket.off('error', onErr);
      socket.off('close', onClose);
    };
    socket.on('data', onData);
    socket.on('error', onErr);
    socket.on('close', onClose);
  });
};

const telnetLoginAndRun = async (host, user, pass, commands, opts = {}) => {
  const telnetPort = Number(opts.port) > 0 ? Number(opts.port) : 23;
  const enablePassword = opts.enablePassword != null && String(opts.enablePassword).length > 0
    ? String(opts.enablePassword)
    : null;

  const socket = new net.Socket();
  socket.setTimeout(15000);

  await new Promise((resolve, reject) => {
    socket.connect(telnetPort, host, resolve);
    socket.once('error', reject);
  });

  const promptRe = /[>#]\s*$/m;
  const loginRe = /(login|username)\s*[:>]\s*$/im;
  const passRe = /(password|passwd)\s*[:>]\s*$/im;

  let banner = '';
  try {
    banner = await telnetReadUntil(socket, (b) => loginRe.test(b) || passRe.test(b) || promptRe.test(b), 8000);
  } catch (e) {
    socket.destroy();
    throw e;
  }

  if (loginRe.test(banner)) {
    socket.write(String(user || 'admin') + '\r\n');
    await telnetReadUntil(socket, passRe, 8000);
    socket.write(String(pass || 'admin') + '\r\n');
    await telnetReadUntil(socket, promptRe, 8000);
  } else if (passRe.test(banner)) {
    socket.write(String(pass || 'admin') + '\r\n');
    await telnetReadUntil(socket, promptRe, 8000);
  } else if (promptRe.test(banner)) {
  } else {
    socket.destroy();
    throw new Error('Telnet prompt not detected');
  }

  if (enablePassword) {
    try {
      socket.write('enable\r\n');
      const enBuf = await telnetReadUntil(socket, (b) => /password\s*[:>]\s*$/im.test(b) || promptRe.test(b), 12000);
      if (/password\s*[:>]\s*$/im.test(enBuf)) {
        socket.write(enablePassword + '\r\n');
        await telnetReadUntil(socket, promptRe, 12000);
      }
    } catch (e) {
      socket.destroy();
      throw new Error('Telnet enable gagal: ' + (e.message || String(e)));
    }
  }

  let cmdList = Array.isArray(commands) ? [...commands] : [];
  while (cmdList.length && /^enable\s*$/i.test(String(cmdList[0]).trim())) {
    cmdList.shift();
  }

  const outputs = [];
  for (const cmd of cmdList) {
    socket.write(cmd + '\r\n');
    const out = await telnetReadUntil(socket, promptRe, 15000);
    outputs.push(out);
  }

  socket.end();
  socket.destroy();
  return outputs.join('\n');
};

const isOnlineStatus = (s) => {
  if (!s) return false;
  const lower = String(s).trim().toLowerCase();
  if (lower === 'down' || lower === 'offline' || lower === 'disable' || lower === 'poweroff' || lower === 'los') return false;
  return lower === 'up' || lower === 'online' || lower.includes('on') || lower.includes('active') || lower.includes('working') || lower.includes('ctcnegdone');
};

const HIOSO_OPTICAL_CACHE = new Map();
const OPTICAL_CACHE_TTL_MS = 5 * 60 * 1000;

const parseHiosoOnuTable = (text) => {
  if (!text) return [];
  const lines = String(text).split(/\r?\n/);
  const rows = [];

  for (const line of lines) {
    const t = line.trim();
    if (!/^0\/\d+:\d+/.test(t)) continue;
    const parts = t.split(/\s+/);
    if (parts.length >= 20) {
      // 22-column legacy format
      const id = parts[0];
      const name = parts[1];
      const mac = parts[2];
      const status = parts[3];
      const fwVersion = parts[4];
      const chipId = parts[5];
      const ports = parts[6];
      const rtt = parts[7];
      const distance = parts[8];
      const ctcStatus = parts[9];
      const ctcVer = parts[10];
      const activate = parts[11];
      const temperature = parts[12];
      const txPower = parts[13];
      const rxPower = parts[14];
      const onlineTime = parts[15] + ' ' + parts[16];
      const offlineTime = parts[17] + ' ' + parts[18];
      const offlineReason = parts[19];
      const deregisterCnt = parts[parts.length - 1];
      const online = parts.slice(20, parts.length - 1).join(' ');

      rows.push({
        id,
        name: name === 'NA' ? null : name,
        mac: formatSnWithColons(mac),
        status,
        fwVersion,
        chipId,
        ports,
        rtt,
        distance,
        ctcStatus,
        ctcVer,
        activate,
        temperature,
        txPower,
        rxPower,
        onlineTime,
        offlineTime,
        offlineReason,
        online,
        deregisterCnt,
      });
    } else if (parts.length >= 10) {
      // 12-column modern format (HA7304 / HA7308)
      // OnuId MacAddress Status Firmware ChipId Ge Fe Pots CtcStatus CtcVer Activate Uptime [Name]
      const id = parts[0];
      const mac = parts[1];
      const rawStatus = parts[2];
      const isOnline = isOnlineStatus(rawStatus);
      const fwVersion = parts[3];
      const chipId = parts[4];
      const ports = (parts[5] || '0') + '/' + (parts[6] || '0');
      const ctcStatus = parts[8];
      const ctcVer = parts[9];
      const activate = parts[10];
      const uptime = parts[11] || '-';
      const name = parts.length > 12 ? parts.slice(12).join(' ') : null;

      rows.push({
        id,
        name: name === 'NA' || !name ? null : name,
        mac: formatSnWithColons(mac),
        status: isOnline ? 'Online' : 'Offline',
        rawStatus,
        fwVersion,
        chipId,
        ports,
        distance: '-',
        ctcStatus,
        ctcVer,
        activate,
        uptime,
        onlineTime: uptime,
        txPower: 'N/A',
        rxPower: 'N/A'
      });
    }
  }

  return rows;
};

const fetchHiosoOnuDetailViaTelnet = async (olt, full = false, stats = null) => {
  const user = olt.web_user || 'admin';
  const pass = olt.web_password || 'admin';
  const enablePassword = olt.enable_password || pass || 'admin';
  const telnetPort = olt.telnet_port || 23;

  const socket = new net.Socket();
  socket.setTimeout(full ? 60000 : 20000);

  const promptRe = /[>#]\s*$/m;
  const loginRe = /(login|username)\s*[:>]\s*$/im;
  const passRe = /(password|passwd)\s*[:>]\s*$/im;

  try {
    await new Promise((resolve, reject) => {
      socket.connect(telnetPort, olt.host, resolve);
      socket.once('error', reject);
    });

    const banner = await telnetReadUntil(socket, (b) => loginRe.test(b) || passRe.test(b) || promptRe.test(b), 6000);
    if (loginRe.test(banner)) {
      socket.write(String(user) + '\r\n');
      await telnetReadUntil(socket, passRe, 6000);
      socket.write(String(pass) + '\r\n');
      await telnetReadUntil(socket, promptRe, 6000);
    } else if (passRe.test(banner)) {
      socket.write(String(pass) + '\r\n');
      await telnetReadUntil(socket, promptRe, 6000);
    }

    if (enablePassword) {
      socket.write('enable\r\n');
      const enBuf = await telnetReadUntil(socket, (b) => /password\s*[:>]\s*$/im.test(b) || promptRe.test(b), 6000);
      if (/password\s*[:>]\s*$/im.test(enBuf)) {
        socket.write(enablePassword + '\r\n');
        await telnetReadUntil(socket, promptRe, 6000);
      }
    }

    socket.write('terminal length 0\r\n');
    await telnetReadUntil(socket, promptRe, 3000);

    // Ambil system metrics (CPU, RAM, Uptime, Suhu modul OLT) jika stats disediakan
    if (stats) {
      try {
        socket.write('show cpu resource\r\n');
        const cpuOut = await telnetReadUntil(socket, promptRe, 3000);
        const cpuMatch = cpuOut.match(/CPU usage\s*:\s*(\d+)%/i);
        if (cpuMatch) stats.cpu = `${cpuMatch[1]}%`;
        const ramMatch = cpuOut.match(/Memory usage\s*:\s*([\d\.]+)%/i);
        if (ramMatch) stats.ram = `${Math.round(parseFloat(ramMatch[1]))}%`;
        const uptimeMatch = cpuOut.match(/OS up time\s*:\s*([^\r\n]+)/i);
        if (uptimeMatch) stats.uptime = uptimeMatch[1].trim();

        socket.write('show epon 0/1 optical-ddm\r\n');
        const tempOut = await telnetReadUntil(socket, promptRe, 3000);
        const tempMatch = tempOut.match(/Temperature\s*:\s*([\d\.]+)\s*C/i);
        if (tempMatch) stats.temp = `${parseFloat(tempMatch[1]).toFixed(0)}°C`;
      } catch (eMetrics) {
        logger.debug(`[oltService] Metrics fetch in telnet session: ${eMetrics.message}`);
      }
    }

    // Ambil daftar ONU dari semua port EPON (0/1 - 0/4)
    const allInfoLines = [];
    for (let port = 1; port <= 4; port++) {
      socket.write(`show onu info epon 0/${port} all\r\n`);
      const res = await telnetReadUntil(socket, promptRe, 8000);
      allInfoLines.push(res);
    }

    const rows = parseHiosoOnuTable(allInfoLines.join('\n'));
    if (!rows || rows.length === 0) {
      try { socket.destroy(); } catch (e) {}
      return null;
    }

    // Ambil optical DDM untuk ONU yang Online. Jarak TIDAK diestimasi dari
    // RX (angka karangan); hanya jarak terukur dari CLI yang ditampilkan.
    const now = Date.now();
    const opticalDeadline = now + 25000; // max 25 detik

    for (const row of rows) {
      const cacheKey = `${olt.id}:${row.id}`;
      const cached = HIOSO_OPTICAL_CACHE.get(cacheKey);

      if (isOnlineStatus(row.status)) {
        if (cached && (now - cached.updatedAt < OPTICAL_CACHE_TTL_MS)) {
          row.txPower = cached.tx;
          row.rxPower = cached.rx;
          row.distance = cached.distance;
        } else if (full && Date.now() < opticalDeadline) {
          const m = String(row.id).match(/^0\/(\d+):(\d+)/);
          if (m) {
            try {
              socket.write(`show onu optical-ddm epon 0/${m[1]} ${m[2]}\r\n`);
              const ddmOut = await telnetReadUntil(socket, promptRe, 1500);
              const txM = ddmOut.match(/TxPower\s*:\s*([-\d\.]+)\s*dBm/i);
              const rxM = ddmOut.match(/RxPower\s*:\s*([-\d\.]+)\s*dBm/i);

              if (txM) row.txPower = `${txM[1]} dBm`;
              if (rxM) row.rxPower = `${rxM[1]} dBm`;

              HIOSO_OPTICAL_CACHE.set(cacheKey, {
                tx: row.txPower || 'N/A',
                rx: row.rxPower || 'N/A',
                distance: row.distance || '-',
                updatedAt: Date.now()
              });
            } catch (errOpt) {
              logger.debug(`[oltService] Optical DDM fetch error for ${row.id}: ${errOpt.message}`);
            }
          }
        } else if (cached) {
          row.txPower = cached.tx;
          row.rxPower = cached.rx;
          row.distance = cached.distance;
        }
      } else {
        row.txPower = 'N/A';
        row.rxPower = 'N/A';
        row.distance = '-';
      }
    }

    try { socket.end(); } catch (e) {}
    return rows;
  } catch (err) {
    try { socket.destroy(); } catch (e) {}
    logger.warn(`[oltService] fetchHiosoOnuDetailViaTelnet failed: ${err.message}`);
    return null;
  }
};

// ─── CORE SNMP FUNCTIONS ─────────────────────────────────────────────────────

const slowWalk = async (session, baseOid, maxEntries = 5000) => {
  const results  = {};
  let walkCount  = 0;

  return new Promise((resolve) => {
    session.subtree(
      baseOid,
      20, // maxRepetitions (GETBULK size)
      (varbinds) => {
        for (const vb of varbinds) {
          if (!vb || vb.oid == null) continue;
          if (snmp.isVarbindError(vb)) continue;
          if (!oidUnderBase(vb.oid, baseOid)) continue;

          const idx = extractIdx(vb.oid, baseOid);
          results[idx] = vb.value;
          walkCount++;
          if (walkCount >= maxEntries) {
            break;
          }
        }
      },
      (error) => {
        // Resolve results when done, ignoring errors
        resolve(results);
      }
    );
  });
};

const walkSample = async (session, baseOid, maxItems = 3) => {
  let currentOid = baseOid;
  let count = 0;
  const values = [];

  while (count < maxItems) {
    try {
      const vb = await new Promise((rv, rj) => {
        session.getNext([currentOid], (err, vbs) => {
          if (err) rj(err);
          else rv(vbs[0]);
        });
      });

      if (!vb || vb.oid == null) break;
      if (vb.type === snmp.ObjectType.EndOfMibView || vb.type === snmp.ObjectType.NoSuchObject || vb.type === snmp.ObjectType.NoSuchInstance) break;
      if (!oidUnderBase(vb.oid, baseOid)) break;

      values.push(vb.value);
      currentOid = normalizeOid(vb.oid);
      count++;
    } catch (e) {
      break;
    }
  }

  return values;
};

/**
 * Test apakah sebuah OID probe memberikan respons SNMP getNext yang valid
 */
const probeOid = async (session, oid) => {
  try {
    const vb = await new Promise((rv, rj) => {
      session.getNext([oid], (err, vbs) => {
        if (err) rj(err);
        else rv(vbs[0]);
      });
    });
    if (!vb || vb.type === snmp.ObjectType.EndOfMibView || vb.type === snmp.ObjectType.NoSuchObject) return false;
    // Cek apakah hasil masih di bawah OID ini atau sub-treenya ada data
    return oidUnderBase(vb.oid, oid);
  } catch (e) {
    return false;
  }
};

/**
 * Ambil satu atau beberapa OID sekaligus menggunakan snmp.get.
 * Kembalikan array nilai (atau null jika error/tidak ada).
 */
const snmpGet = async (session, oids) => {
  try {
    const vbs = await new Promise((rv, rj) => {
      session.get(oids, (err, result) => {
        if (err) rj(err);
        else rv(result);
      });
    });
    return vbs.map(vb => {
      if (!vb || vb.type === snmp.ObjectType.NoSuchObject ||
          vb.type === snmp.ObjectType.NoSuchInstance ||
          vb.type === snmp.ObjectType.EndOfMibView) return null;
      return vb.value;
    });
  } catch (e) {
    return oids.map(() => null);
  }
};

const bufferToInt = (val) => {
  if (val == null) return null;
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') {
    if (val <= BigInt(Number.MAX_SAFE_INTEGER) && val >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(val);
    return null;
  }
  if (typeof val === 'string') {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  if (Buffer.isBuffer(val)) {
    if (val.length === 1) return val.readUInt8(0);
    if (val.length === 2) return val.readInt16BE(0);
    if (val.length === 4) return val.readInt32BE(0);
    if (val.length === 8) {
      try {
        const bi = val.readBigUInt64BE(0);
        if (bi <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(bi);
      } catch (e) {}
      return null;
    }
    const s = val.toString();
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

const bufferToCounterBigInt = (val) => {
  if (val == null) return null;
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    return BigInt(Math.max(0, Math.floor(val)));
  }
  if (typeof val === 'string') {
    try {
      if (val.trim() === '') return null;
      return BigInt(val);
    } catch (e) {
      return null;
    }
  }
  if (Buffer.isBuffer(val)) {
    if (val.length === 8) {
      try { return val.readBigUInt64BE(0); } catch (e) { return null; }
    }
    if (val.length === 4) {
      try { return BigInt(val.readUInt32BE(0)); } catch (e) { return null; }
    }
    const s = val.toString();
    try { return BigInt(s); } catch (e) { return null; }
  }
  return null;
};

const getByIdx = (map, idx) => {
  if (!map) return undefined;
  if (map[idx] != null) return map[idx];
  if (map[idx + '.0.0'] != null) return map[idx + '.0.0'];

  const keys = Object.keys(map);
  if (keys.length === 0) return undefined;

  const idxParts = String(idx).split('.').filter(Boolean);
  const maxSegments = Math.min(6, idxParts.length);

  for (let seg = 2; seg <= maxSegments; seg++) {
    const suffix = '.' + idxParts.slice(-seg).join('.');
    const matches = keys.filter(k => k.endsWith(suffix));
    if (matches.length === 1) return map[matches[0]];
  }

  return undefined;
};

const toSigned16 = (n) => {
  if (!Number.isFinite(n)) return null;
  const u = n & 0xffff;
  return u > 0x7fff ? u - 0x10000 : u;
};

const pickFirstPlausible = (candidates) => {
  for (const v of candidates) {
    if (!Number.isFinite(v)) continue;
    if (v < -50 || v > 10) continue;
    if (v > 0) continue;
    return v;
  }
  return null;
};

/**
 * Decode RX/TX mentah SNMP -> dBm, atau null bila tidak tersedia/tidak masuk
 * akal (jangan mengarang angka). Urutan:
 * 1. String float ("-18.50") = dBm final (keluarga 25355 EPON).
 * 2. Integer + power_divider profil terverifikasi -> raw/divider.
 * 3. Integer tanpa divider terverifikasi -> skala pertama yang plausibel
 *    di rentang -50..+10 dBm (memperbaiki TX 208 yang dulu jadi 20.80).
 * Sentinel 0 / 65535 / 32767 = tidak ada data -> null.
 */
const decodePowerDbm = (brand, raw, profile) => {
  if (raw == null) return null;
  const plausible = (v) => Number.isFinite(v) && v >= -50 && v <= 10;

  if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
    const text = (Buffer.isBuffer(raw) ? raw.toString('utf8') : raw).replace(/\0/g, '').trim();
    if (!text || /^(n\/?a|null|-+)$/i.test(text)) return null;
    if (/^[+-]?\d+\.\d+$/.test(text)) {
      const v = Number(text);
      return plausible(v) ? v : null;
    }
    if (!/^[+-]?\d+$/.test(text)) return null;
    raw = Number(text);
  }
  if (typeof raw === 'number' && !Number.isInteger(raw)) {
    return plausible(raw) ? raw : null;
  }

  const n = bufferToInt(raw);
  if (n == null || n === 0 || n === 65535 || n === 32767) return null;
  const signed = (n > 32767 && n <= 65535) ? toSigned16(n) : n;
  if (signed == null || signed === 0) return null;

  const divider = profile && profile.power_divider;
  if (divider) {
    const v = signed / divider;
    return plausible(v) ? Math.round(v * 100) / 100 : null;
  }
  for (const d of [1, 10, 100, 1000]) {
    const v = signed / d;
    if (plausible(v)) return Math.round(v * 100) / 100;
  }
  return null;
};

const computeRxDbm = (brand, raw, profile) => decodePowerDbm(brand, raw, profile);

const safeToString = (val) => {
  if (val == null) return null;
  if (typeof val === 'string') return val;
  if (typeof val === 'number') return String(val);
  if (typeof val === 'bigint') return val.toString();
  if (Buffer.isBuffer(val)) return val.toString();
  return String(val);
};

const walkValues = async (session, baseOid) => Object.values(await slowWalk(session, baseOid));

const isLikelySn = (sample) => {
  if (sample == null) return false;
  let s = safeToString(sample);
  if (!s) return false;
  s = s.replace(/["']/g, '').replace(/\s+/g, '').trim();
  if (s.length < 6) return false;
  if (/(registered|offline|active|online|down|up|power|alarm)/i.test(s)) return false;
  return true;
};

const pickSnTable = async (session, activeProfile) => {
  if (activeProfile.sn_table) {
    try {
      const m = await slowWalk(session, activeProfile.sn_table);
      if (m && Object.keys(m).length > 0) {
        return { oid: activeProfile.sn_table, map: m };
      }
    } catch (e) {}
  }

  const nameOid = activeProfile.name_table || '';
  const lastDot = nameOid.lastIndexOf('.');
  const parentBranch = lastDot > 0 ? nameOid.slice(0, lastDot) : nameOid;

  const candidates = [
    activeProfile.sn_table,
    `${parentBranch}.11`,
    '1.3.6.1.4.1.25355.3.2.10.1.1.2',
    `${parentBranch}.12`,
    `${parentBranch}.2`,
    '1.3.6.1.4.1.25355.3.2.1.2.1.2',
    '1.3.6.1.4.1.25355.3.2.6.1.1.18',
    '1.3.6.1.4.1.25355.3.2.6.3.2.1.12',
    '1.3.6.1.4.1.25355.3.2.6.1.1.2.1.6',
    '1.3.6.1.4.1.25355.3.3.1.1.1.5',
    '1.3.6.1.4.1.3320.101.10.1.1.3',
  ].filter(Boolean);

  const seen = new Set();
  const unique = [];
  for (const oid of candidates) {
    const n = normalizeOid(oid);
    if (seen.has(n)) continue;
    seen.add(n);
    unique.push(oid);
  }

  for (const oid of unique) {
    const samples = await walkSample(session, oid, 2);
    if (samples.length === 0) continue;
    if (!isLikelySn(samples[0])) continue;
    const m = await slowWalk(session, oid);
    return { oid, map: m };
  }

  return { oid: activeProfile.sn_table || null, map: {} };
};

const parseSignal = (val) => {
  if (val == null) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'bigint') return null;
  const s = safeToString(val);
  if (!s) return null;
  const m = s.match(/[-+]?\d*\.?\d+/);
  if (!m) return null;
  const num = Number(m[0]);
  if (!Number.isFinite(num)) return null;
  const abs = Math.abs(num);
  if (abs > 500) return num / 100;
  if (abs > 50) return num / 10;
  return num;
};

const getHrCpuPercent = async (session) => {
  const values = await walkValues(session, '1.3.6.1.2.1.25.3.3.1.2');
  const nums = values.map(v => bufferToInt(v)).filter(v => Number.isFinite(v));
  if (nums.length === 0) return null;
  const avg = nums.reduce((s, v) => s + v, 0) / nums.length;
  return Math.max(0, Math.min(100, Math.round(avg)));
};

const getHrRamPercent = async (session) => {
  // Fast path: try direct GET on common hrStorage indices first (1, 3, 6, 7)
  // hrStorageSize and hrStorageUsed with allocation unit 1024 bytes
  const fastOids = [
    '1.3.6.1.2.1.25.2.2.0',         // hrMemorySize (total KB)
    '1.3.6.1.2.1.25.2.3.1.4.1',     // hrStorageAllocationUnits.1
    '1.3.6.1.2.1.25.2.3.1.5.1',     // hrStorageSize.1
    '1.3.6.1.2.1.25.2.3.1.6.1',     // hrStorageUsed.1
    '1.3.6.1.2.1.25.2.3.1.2.1',     // hrStorageType.1 (OID value)
  ];
  try {
    const vbs = await snmpGet(session, fastOids);
    const totalKb   = bufferToInt(vbs[0]);
    const allocUnit = bufferToInt(vbs[1]);
    const size      = bufferToInt(vbs[2]);
    const used      = bufferToInt(vbs[3]);

    if (Number.isFinite(totalKb) && totalKb > 0 &&
        Number.isFinite(allocUnit) && allocUnit > 0 &&
        Number.isFinite(size) && size > 0 &&
        Number.isFinite(used)) {
      // size/used are in allocation units
      const usedKb = (used * allocUnit) / 1024;
      const pct = Math.round((usedKb / totalKb) * 100);
      return Math.max(0, Math.min(100, pct));
    }
    // Fallback: size as a percentage directly
    if (Number.isFinite(size) && size > 0 && Number.isFinite(used)) {
      return Math.max(0, Math.min(100, Math.round((used / size) * 100)));
    }
  } catch (e) {
    // fall through to slow path
  }

  // Slow path: full walk (for other brands)
  const descrMap = await slowWalk(session, '1.3.6.1.2.1.25.2.3.1.3');
  const typeMap  = await slowWalk(session, '1.3.6.1.2.1.25.2.3.1.2');
  const sizeMap  = await slowWalk(session, '1.3.6.1.2.1.25.2.3.1.5');
  const usedMap  = await slowWalk(session, '1.3.6.1.2.1.25.2.3.1.6');

  const hrStorageRamType = '1.3.6.1.2.1.25.2.1.2';

  const indices = new Set([
    ...Object.keys(descrMap),
    ...Object.keys(typeMap),
    ...Object.keys(sizeMap),
    ...Object.keys(usedMap),
  ]);

  let best = null;

  for (const idx of indices) {
    const descr = (safeToString(descrMap[idx]) || '').toLowerCase();
    const type  = safeToString(typeMap[idx]) || '';
    const size  = bufferToInt(sizeMap[idx]);
    const used  = bufferToInt(usedMap[idx]);
    if (!Number.isFinite(size) || !Number.isFinite(used) || size <= 0) continue;

    const isRam = type.includes(hrStorageRamType) || descr.includes('ram') || descr.includes('memory') || descr.includes('mem');
    if (!isRam) continue;

    const pct = Math.round((used / size) * 100);
    const entry = { pct, size, used };
    if (!best) best = entry;
    else if (entry.size > best.size) best = entry;
  }

  if (!best) return null;
  return Math.max(0, Math.min(100, best.pct));
};

const getEntityTemperatureC = async (session) => {
  const typeMap = await slowWalk(session, '1.3.6.1.2.1.99.1.1.1.1');
  const valueMap = await slowWalk(session, '1.3.6.1.2.1.99.1.1.1.4');
  const precisionMap = await slowWalk(session, '1.3.6.1.2.1.99.1.1.1.3');

  const indices = new Set([
    ...Object.keys(typeMap),
    ...Object.keys(valueMap),
    ...Object.keys(precisionMap),
  ]);

  const candidates = [];

  for (const idx of indices) {
    const t = bufferToInt(typeMap[idx]);
    if (t !== 8) continue;
    const v = bufferToInt(valueMap[idx]);
    const p = bufferToInt(precisionMap[idx]);
    if (!Number.isFinite(v) || !Number.isFinite(p)) continue;
    const c = v / Math.pow(10, p);
    if (Number.isFinite(c) && c >= -20 && c <= 120) candidates.push(c);
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b - a);
  return candidates[0];
};

const autoPickUplinkCandidates = async (session) => {
  const ifNameMap = await slowWalk(session, '1.3.6.1.2.1.31.1.1.1.1');
  const ifDescrMap = await slowWalk(session, '1.3.6.1.2.1.2.2.1.2');
  const ifOperMap = await slowWalk(session, '1.3.6.1.2.1.2.2.1.8');
  const ifHighSpeedMap = await slowWalk(session, '1.3.6.1.2.1.31.1.1.1.15');
  const ifSpeedMap = await slowWalk(session, '1.3.6.1.2.1.2.2.1.5');

  const indices = new Set([
    ...Object.keys(ifNameMap),
    ...Object.keys(ifDescrMap),
    ...Object.keys(ifOperMap),
    ...Object.keys(ifHighSpeedMap),
    ...Object.keys(ifSpeedMap),
  ]);

  const candidates = [];

  for (const idx of indices) {
    const name = (safeToString(ifNameMap[idx]) || safeToString(ifDescrMap[idx]) || '').toLowerCase();
    const oper = bufferToInt(ifOperMap[idx]);
    const hs = bufferToInt(ifHighSpeedMap[idx]);
    const sp = bufferToInt(ifSpeedMap[idx]);
    const speedScore = Number.isFinite(hs) && hs > 0 ? hs : (Number.isFinite(sp) ? (sp / 1_000_000) : 0);

    let nameScore = 0;
    if (name.includes('uplink')) nameScore += 50;
    if (name.includes('trunk')) nameScore += 30;
    if (name.includes('xge')) nameScore += 25;
    if (name.includes('10g')) nameScore += 25;
    if (name.includes('ge')) nameScore += 10;
    if (name.includes('eth')) nameScore += 5;
    if (name.includes('gpon') || name.includes('epon') || name.includes('pon') || name.includes('onu') || name.includes('llid')) nameScore -= 35;
    if (name.includes('mgmt') || name.includes('loopback') || name.includes('null')) nameScore -= 50;

    const operScore = oper === 1 ? 20 : 0;
    const score = nameScore + operScore + Math.min(100, speedScore);
    candidates.push({ idx, score, name });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
};

const autoPickUplinkIfIndex = async (session) => {
  const candidates = await autoPickUplinkCandidates(session);
  return candidates[0]?.idx || null;
};

const uplinkCache = new Map();

/**
 * Rate traffic uplink dari delta counter dua kali baca.
 * null = tidak terbaca, BUKAN 0: counter kosong, delta mustahil
 * (reset/wrap), atau delta tepat 0 dalam jendela ukur (counter tidak
 * bergerak — pada OLT ber-ONU online itu berarti counter arah tersebut
 * tidak ter-update/tidak disediakan, bukan bukti traffic keluar 0).
 */
function uplinkTrafficRates(first, second, seconds) {
  const wrap64 = BigInt(1) << BigInt(64);
  const rateOf = (a, b) => {
    if (a == null || b == null || !(seconds > 0)) return null;
    let delta = b - a;
    if (delta < BigInt(0)) delta = delta + wrap64;
    if (delta === BigInt(0)) return null;
    const rate = Number(delta) / seconds;
    return Number.isFinite(rate) && rate > 0 && rate <= 12.5e9
      ? Math.round(rate) : null;
  };
  return {
    rx: rateOf(first && first.rx, second && second.rx),
    tx: rateOf(first && first.tx, second && second.tx),
  };
}

const pickUplinkIfIndexByTraffic = async (session, oltId) => {
  if (oltId) {
    const now = Date.now();
    const cached = uplinkCache.get(oltId);
    if (cached && (now - cached.timestamp < 3600000)) { // 1 hour cache
      return cached.ifIndex;
    }
  }

  const candidates = await autoPickUplinkCandidates(session);
  if (candidates.length === 0) return null;

  const top = candidates.slice(0, 6);
  let best = null;

  for (const c of top) {
    const first = await readInterfaceOctets(session, c.idx);
    await new Promise(rv => setTimeout(rv, 100)); // Jedah scan lebih cepat (100ms)
    const second = await readInterfaceOctets(session, c.idx);

    const wrap64 = BigInt(1) << BigInt(64);
    let sum = BigInt(0);
    let ok = false;

    if (first.rx != null && second.rx != null) {
      let d = second.rx - first.rx;
      if (d < BigInt(0)) d = d + wrap64;
      if (d > BigInt(0)) ok = true;
      sum += d;
    }
    if (first.tx != null && second.tx != null) {
      let d = second.tx - first.tx;
      if (d < BigInt(0)) d = d + wrap64;
      if (d > BigInt(0)) ok = true;
      sum += d;
    }

    if (!ok) continue;
    if (!best || sum > best.sum) best = { idx: c.idx, sum };
  }

  // Tidak ada kandidat yang counter-nya bergerak = uplink belum
  // teridentifikasi. Jangan menebak kandidat pertama: hasilnya
  // traffic 0 palsu. null membuat UI jujur "tidak terbaca dari OLT".
  const ifIndex = best?.idx || null;
  if (oltId && ifIndex) {
    uplinkCache.set(oltId, { ifIndex, timestamp: Date.now() });
  }
  return ifIndex;
};

const readInterfaceOctets = async (session, ifIndex) => {
  const [hcIn, hcOut] = await snmpGet(session, [
    `1.3.6.1.2.1.31.1.1.1.6.${ifIndex}`,
    `1.3.6.1.2.1.31.1.1.1.10.${ifIndex}`,
  ]);

  let rx = bufferToCounterBigInt(hcIn);
  let tx = bufferToCounterBigInt(hcOut);

  if (rx == null || tx == null) {
    const [in32, out32] = await snmpGet(session, [
      `1.3.6.1.2.1.2.2.1.10.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.16.${ifIndex}`,
    ]);
    if (rx == null) rx = bufferToCounterBigInt(in32);
    if (tx == null) tx = bufferToCounterBigInt(out32);
  }

  return {
    rx,
    tx,
  };
};

/**
 * Ambil CPU, RAM, Suhu modul optik, dan Uptime via Telnet CLI untuk Hioso / HSGQ.
 * Berfungsi sebagai fallback handal jika OLT tidak mendukung OID Suhu/CPU vendor via SNMP.
 */
const fetchHiosoSystemMetricsViaTelnet = async (olt, stats) => {
  if (!olt || !olt.host) return;
  const user = olt.web_user || 'admin';
  const pass = olt.web_password || 'admin';
  const cmds = [
    'show cpu resource',
    'show epon 0/1 optical-ddm'
  ];
  try {
    const out = await telnetLoginAndRun(olt.host, user, pass, cmds, {
      port: olt.telnet_port || 23,
      enablePassword: olt.enable_password || pass || 'admin'
    });
    if (!out) return;

    if (stats.cpu === 'N/A' || !stats.cpu || stats.cpu === '-') {
      const cpuMatch = out.match(/CPU usage\s*:\s*(\d+)%/i);
      if (cpuMatch) stats.cpu = `${cpuMatch[1]}%`;
    }

    if (stats.ram === 'N/A' || !stats.ram || stats.ram === '-') {
      const ramMatch = out.match(/Memory usage\s*:\s*([\d\.]+)%/i);
      if (ramMatch) stats.ram = `${Math.round(parseFloat(ramMatch[1]))}%`;
    }

    if (stats.temp === 'N/A' || !stats.temp || stats.temp === '-') {
      const tempMatch = out.match(/Temperature\s*:\s*([\d\.]+)\s*C/i);
      if (tempMatch) stats.temp = `${parseFloat(tempMatch[1]).toFixed(0)}°C`;
    }

    if (stats.uptime === 'N/A' || !stats.uptime || stats.uptime === '-') {
      const uptimeMatch = out.match(/OS up time\s*:\s*([^\r\n]+)/i);
      if (uptimeMatch) stats.uptime = uptimeMatch[1].trim();
    }
  } catch (e) {
    logger.debug(`[oltService] fetchHiosoSystemMetricsViaTelnet: ${e.message}`);
  }
};

/**
 * Ambil system metrics (temp, cpu, ram, uplink) untuk brand tertentu.
 * Mengisi field stats secara langsung.
 */
const fetchSystemMetrics = async (session, brandKey, stats, oltOrId, profile) => {
  // Profil generik/tidak dikenal: hanya OID standar IF-MIB, suhu/CPU/RAM
  // diisi dari ENTITY/HOST-RESOURCES-MIB di bawah bila perangkat mendukung.
  const oids = systemOidsForProfile(brandKey, profile) || {
    temp: null, cpu: null, ram: null,
    uplink_rx: '1.3.6.1.2.1.31.1.1.1.6.1',
    uplink_tx: '1.3.6.1.2.1.31.1.1.1.10.1',
  };
  const oltId = (oltOrId && typeof oltOrId === 'object') ? oltOrId.id : oltOrId;
  try {
    const wanted = [oids.temp, oids.cpu, oids.ram, oids.uplink_rx, oids.uplink_tx];
    const got = await snmpGet(session, wanted.map(o => o || '1.3.6.1.2.1.1.3.0'));
    const [temp, cpu, ram, rx, tx] = wanted.map((o, i) => (o ? got[i] : null));
    const tempN = bufferToInt(temp);
    const cpuN  = bufferToInt(cpu);
    const ramN  = bufferToInt(ram);
    if (Number.isFinite(tempN) && tempN >= -20 && tempN <= 120 && tempN !== 0) stats.temp = `${tempN}°C`;
    if (cpuN  != null) stats.cpu  = `${cpuN}%`;
    if (ramN  != null) stats.ram  = `${ramN}%`;
    if (stats.temp === 'N/A') {
      const c = await getEntityTemperatureC(session);
      if (c != null) stats.temp = `${c.toFixed(1)}°C`;
    }

    const ifIndex = await pickUplinkIfIndexByTraffic(session, oltId);
    if (ifIndex) {
      const first = await readInterfaceOctets(session, ifIndex);
      await new Promise(rv => setTimeout(rv, 800));
      const second = await readInterfaceOctets(session, ifIndex);

      // Rate hanya dari delta counter yang benar-benar terbaca dua kali.
      // Counter mentah bukan rate; delta 0/mustahil = null (tidak terbaca).
      const rates = uplinkTrafficRates(first, second, 0.8);
      stats.uplink_rx = rates.rx;
      stats.uplink_tx = rates.tx;
    }
    // Tanpa interface uplink yang teridentifikasi, traffic tidak terukur:
    // biarkan null (UI: "tidak terbaca dari OLT"), bukan 0 B/s palsu.

    if (stats.cpu === 'N/A') {
      const hrCpu = await getHrCpuPercent(session);
      if (hrCpu != null) stats.cpu = `${hrCpu}%`;
    }
    if (stats.ram === 'N/A') {
      const hrRam = await getHrRamPercent(session);
      if (hrRam != null) stats.ram = `${hrRam}%`;
    }

    // Telnet Fallback untuk Suhu/CPU/RAM pada Hioso/HSGQ jika SNMP tidak menyediakan
    if (stats.cpu === 'N/A' || stats.ram === 'N/A' || stats.temp === 'N/A') {
      if (brandKey === 'hioso' || brandKey === 'hsgq') {
        const oltObj = (oltOrId && typeof oltOrId === 'object') ? oltOrId : getOltById(oltOrId);
        if (oltObj) {
          await fetchHiosoSystemMetricsViaTelnet(oltObj, stats);
        }
      }
    }
  } catch (e) {
  }
};

/**
 * Ambil daftar card/board OLT.
 */
const fetchCardMetrics = async (session, brandKey, stats) => {
  const oids = CARD_OIDS[brandKey];
  if (!oids) return;

  try {
    const typeMap   = await slowWalk(session, oids.type);
    const statusMap = await slowWalk(session, oids.status);
    const portMap   = await slowWalk(session, oids.ports);
    const serialMap = await slowWalk(session, oids.serial);
    const cpuMap    = await slowWalk(session, oids.cpu);
    const ramMap    = await slowWalk(session, oids.ram);

    const cards = [];
    const indices = Object.keys(typeMap);

    for (const idx of indices) {
      const type = safeToString(typeMap[idx]);
      if (!type || type === '0') continue;

      const statusNum = bufferToInt(statusMap[idx]);
      const statusText = CARD_STATUS_MAP[statusNum] || (statusNum != null ? String(statusNum) : 'UNKNOWN');
      
      const cpuVal = bufferToInt(cpuMap[idx]);
      const ramVal = bufferToInt(ramMap[idx]);

      cards.push({
        index: idx,
        type: type,
        status: statusText,
        ports: bufferToInt(portMap[idx]) || 0,
        serial: decodeSn(serialMap[idx]),
        cpu: cpuVal != null ? `${cpuVal}%` : 'N/A',
        ram: ramVal != null ? `${ramVal}%` : 'N/A',
      });
    }

    if (cards.length > 0) {
      stats.cards = cards.sort((a, b) => String(a.index).localeCompare(String(b.index), undefined, { numeric: true }));
    }
  } catch (e) {
    logger.error(`fetchCardMetrics error: ${e.message}`);
  }
};

/**
 * Ambil daftar ONU yang belum diotorisasi (Unregistered).
 */
const fetchUnauthOnus = async (session, profile, stats) => {
  if (!profile.unauth_sn_table) return;

  try {
    const snMap = await slowWalk(session, profile.unauth_sn_table);
    let typeMap = {};
    if (profile.unauth_type_table) {
      typeMap = await slowWalk(session, profile.unauth_type_table);
    }

    const indices = Object.keys(snMap);
    for (const idx of indices) {
      const sn = decodeSn(snMap[idx]);
      if (!sn || sn === 'N/A') continue;

      const type = safeToString(typeMap[idx]) || 'GENERIC';
      const onuId = hiosoOnuIdFromIndex(idx);

      stats.unauth_onus.push({
        index: idx,
        id: onuId || idx,
        sn: sn,
        type: type
      });
    }
  } catch (e) {
    logger.error(`fetchUnauthOnus error: ${e.message}`);
  }
};

// String dBm untuk UI lama, atau null jujur bila data tidak tersedia.
const decodeRxPower = (brand, val, profile) => {
  const rx = decodePowerDbm(brand, val, profile);
  if (rx == null) return null;
  return rx.toFixed(2);
};

function translateOfflineReason(brand, rawValue) {
  if (rawValue == null) return null;
  const valNum = bufferToInt(rawValue);
  if (valNum == null) {
    const valStr = String(rawValue).trim().toLowerCase();
    if (valStr.includes('dying_gasp') || valStr.includes('power_off') || valStr.includes('poweroff')) {
      return 'Mati Listrik / Adaptor Dicabut';
    }
    if (valStr.includes('los') || valStr.includes('wire_down') || valStr.includes('link_down')) {
      return 'Kabel Fiber Optik Putus (LOS)';
    }
    if (valStr.includes('mpcp') || valStr.includes('timeout') || valStr.includes('unregister')) {
      return 'Koneksi Terputus / Redaman Drop';
    }
    if (valStr.includes('manual') || valStr.includes('deactive')) {
      return 'Dimatikan dari OLT (Deactive)';
    }
    return valStr;
  }

  const bKey = String(brand || '').toLowerCase();
  
  if (bKey === 'zte') {
    switch (valNum) {
      case 2:
      case 3:
        return 'Kabel Fiber Optik Putus (LOS)';
      case 4:
        return 'Loss of Frame (Gangguan Sinyal)';
      case 5:
        return 'Signal Failure (Gangguan Sinyal)';
      case 8:
        return 'Gagal Otorisasi / Registrasi';
      case 9:
        return 'Mati Listrik / Adaptor Dicabut';
      case 10:
        return 'Dimatikan dari OLT (Deactive)';
      case 12:
        return 'ONU Reboot';
      case 13:
        return 'ONU Dimatikan';
      default:
        return `Penyebab Lain (${valNum})`;
    }
  }

  if (bKey === 'huawei') {
    switch (valNum) {
      case 1:
      case 2:
        return 'Kabel Fiber Optik Putus (LOS)';
      case 3:
        return 'Loss of Frame (Gangguan Sinyal)';
      case 4:
        return 'Signal Failure (Gangguan Sinyal)';
      case 7:
        return 'Gagal Deaktivasi';
      case 8:
        return 'Dimatikan dari OLT (Deactive)';
      case 9:
        return 'ONU Reboot / Reset';
      case 10:
        return 'ONU Re-registrasi';
      case 13:
        return 'Mati Listrik / Adaptor Dicabut';
      case 31:
      case 32:
      case 33:
        return 'Reset oleh Pelanggan (Tombol/Sistem)';
      case 30:
        return 'Modul Optik Dimatikan';
      default:
        return `Penyebab Lain (${valNum})`;
    }
  }

  if (bKey === 'hioso' || bKey === 'hsgq') {
    switch (valNum) {
      case 2:
        return 'Normal / Berhasil Terkoneksi';
      case 3:
        return 'Koneksi Terputus (MPCP Down)';
      case 4:
        return 'Gangguan Link (OAM Down)';
      case 7:
        return 'Dimatikan dari OLT (Admin Down)';
      case 8:
        return 'Kabel Fiber Optik Putus (Wire Down)';
      case 9:
        return 'Mati Listrik / Adaptor Dicabut (Power Off)';
      case 255:
        return 'Penyebab tidak diketahui';
      default:
        return `Penyebab Lain (${valNum})`;
    }
  }

  return `Kode (${valNum})`;
}

/**
 * Uraikan index SNMP ONU -> port PON + nomor ONU.
 * Index bertitik board.pon.onu (keluarga 25355/3320, OLT_OID_REFERENCE
 * bag.7); index integer tunggal memakai encoding per merk yang sudah ada
 * (decodeOltSnmpIndex). Tidak bisa diuraikan -> null, bukan tebakan.
 */
const parseOnuIndex = (brand, index, profile) => {
  const text = String(index == null ? '' : index).trim();
  if (!text) return { pon_port: null, onu_id: null, id: null };
  if (text.includes('.')) {
    const parts = text.split('.').filter(Boolean).map(x => parseInt(x, 10));
    if (parts.length >= 2 && parts.every(Number.isFinite)) {
      const onuId = parts[parts.length - 1];
      const ponPort = parts[parts.length - 2];
      return { pon_port: ponPort, onu_id: onuId, id: `0/${ponPort}:${onuId}` };
    }
    return { pon_port: null, onu_id: null, id: null };
  }
  const n = parseInt(text, 10);
  if (!Number.isFinite(n)) return { pon_port: null, onu_id: null, id: null };
  if (profile && profile.name === 'HSGQ_E04ID_50224' && n >= 16777472) {
    const off = n - 16777472;
    const ponPort = Math.floor(off / 256) + 1;
    const onuId = off - (ponPort - 1) * 256 + 1;
    return { pon_port: ponPort, onu_id: onuId, id: `${ponPort}/${onuId}` };
  }
  const decoded = decodeOltSnmpIndex(brand, text);
  const ponPort = parseInt(decoded.port, 10);
  const onuId = parseInt(decoded.onuId, 10);
  if (!Number.isFinite(ponPort) || !Number.isFinite(onuId) || ponPort <= 0) {
    return { pon_port: null, onu_id: null, id: null };
  }
  return { pon_port: ponPort, onu_id: onuId, id: `0/${ponPort}:${onuId}` };
};

const cleanOnuText = (raw) => {
  if (raw == null) return null;
  const text = (Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw))
    .replace(/\0/g, '').trim();
  if (!text || /^(na|n\/?a|null|-+)$/i.test(text)) return null;
  return text;
};

/**
 * Bangun satu record ONU dari hasil walk SNMP. Field yang tidak tersedia
 * di perangkat = null (nama/SN/MAC/RX/TX/jarak/firmware/uptime/alasan),
 * tidak diisi nama/angka karangan. rx/tx/distance tetap string untuk UI
 * lama; rx_dbm/tx_dbm/distance_m numerik (atau null) untuk konsumen baru.
 */
const buildOnuRecord = ({ brand, profile, index, statusRaw, nameRaw, snRaw, macRaw,
                          rxRaw, txRaw, distRaw, fwRaw, upRaw, reasonRaw }) => {
  const onlineVals = getOnlineValues(brand, profile);
  const stInt = bufferToInt(statusRaw);
  const stStr = statusRaw == null ? '' : String(
    Buffer.isBuffer(statusRaw) ? statusRaw.toString('utf8') : statusRaw
  ).trim().toLowerCase();
  const online = stInt != null
    ? onlineVals.includes(stInt)
    : ['online', 'up', 'on', 'operation', 'active', 'working'].includes(stStr);

  const name = cleanOnuText(nameRaw);
  const snText = cleanOnuText(snRaw);
  const sn = snText ? decodeSn(snRaw) : null;
  const macText = cleanOnuText(macRaw);
  let mac = macText ? decodeSn(macRaw) : null;
  if (!mac && sn && /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(sn)) mac = sn; // SN EPON = MAC

  const rxDbm = decodePowerDbm(brand, rxRaw, profile);
  const txDbm = decodePowerDbm(brand, txRaw, profile);

  let distanceM = null;
  const distInt = bufferToInt(distRaw);
  if (profile && profile.distance_table && distInt != null && distInt > 0) {
    distanceM = profile.distance_tenths_meter === false ? distInt : distInt / 10;
  }

  const firmware = cleanOnuText(fwRaw);
  const upTicks = bufferToInt(upRaw);
  const parsed = parseOnuIndex(brand, index, profile);
  const offlineReason = online ? null : translateOfflineReason(brand, reasonRaw);

  return {
    index: String(index),
    id: parsed.id,
    pon_port: parsed.pon_port,
    onu_id: parsed.onu_id,
    name,
    sn: sn && sn !== 'N/A' ? sn : null,
    serial: sn && sn !== 'N/A' ? sn : null,
    mac: mac && mac !== 'N/A' ? mac : null,
    status: online ? 'Online' : 'Offline',
    online,
    status_raw: stInt != null ? stInt : (stStr || null),
    offline_reason: offlineReason || null,
    tx: txDbm == null ? null : `${txDbm.toFixed(2)} dBm`,
    rx: rxDbm == null ? null : `${rxDbm.toFixed(2)} dBm`,
    tx_dbm: txDbm,
    rx_dbm: rxDbm,
    distance: distanceM == null ? null : `${distanceM} m`,
    distance_m: distanceM,
    firmware,
    uptime: upTicks ? decodeUptime(upTicks) : null,
  };
};

// ─── MAIN: getOltStats ────────────────────────────────────────────────────────

async function limitConcurrency(tasks, limit) {
  const results = [];
  const executing = new Set();
  for (const task of tasks) {
    const p = Promise.resolve().then(() => task());
    results.push(p);
    executing.add(p);
    const clean = () => executing.delete(p);
    p.then(clean, clean);
    if (executing.size >= limit) {
      await Promise.race(executing);
    }
  }
  return Promise.all(results);
}

// Definisi sinyal optik yang dipakai konsisten dashboard/OLT/NOC:
// Sinyal Lemah (warning) = Rx <= -25 dBm; Kritis (alarm NOC) = Rx <= -27 dBm
// (subset sinyal lemah). Rx di luar rentang masuk akal (-50, 0) = tidak
// terbaca, bukan lemah dan bukan sehat.
const WEAK_RX_THRESHOLD_DBM = -25;
const CRITICAL_RX_THRESHOLD_DBM = -27;
const isWeakRx = (rx) => {
  const n = typeof rx === 'number' ? rx : parseFloat(rx);
  return Number.isFinite(n) && n > -50 && n < 0 && n <= WEAK_RX_THRESHOLD_DBM;
};
const countWeakRx = (values) => {
  const known = (values || []).filter((v) => {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) && n > -50 && n < 0;
  });
  // Tidak ada Rx yang terbaca = jumlah lemah tidak diketahui (null),
  // jangan tampilkan 0 seolah semua sinyal sehat.
  return known.length ? known.filter(isWeakRx).length : null;
};

const statsCache = new Map();
const pendingPromises = new Map();
statsCacheClearer = (id) => {
  if (id === null) { statsCache.clear(); return; }
  for (const key of [...statsCache.keys()]) {
    if (key.startsWith(String(id) + ':')) statsCache.delete(key);
  }
};

// Setiap hasil diberi penanda umur data: cached_at (kapan data diambil),
// cache_age_ms, stale (melewati TTL / sedang refresh latar), from_cache.
// UI wajib menampilkan umur ini agar cache basi tidak terlihat segar.
function annotateStats(data, timestamp, stale, fromCache) {
  if (!data || typeof data !== 'object') return data;
  const age = Math.max(0, Date.now() - timestamp);
  return {
    ...data,
    cached_at: new Date(timestamp).toISOString(),
    cache_age_ms: age,
    stale: Boolean(stale),
    from_cache: Boolean(fromCache)
  };
}

async function getOltStats(id, full = false, opts = {}) {
  const cacheKey = `${id}:${full}`;
  const now = Date.now();
  const cached = statsCache.get(cacheKey);
  const cacheDuration = full ? 30000 : 10000; // Imam 2026-12-25: tabel penuh ikut irama snapshot 30 detik (stale-while-revalidate, UI tidak menunggu SNMP); ringkasan 10 detik
  const generation = statsGeneration(id);

  const forceRefresh = Boolean(opts && opts.forceRefresh);
  // Cache-saja (tick warmer snapshot): cache yang ada dipakai
  // berlabel stale, tanpa walk SNMP latar saat idle. Belum ada
  // cache sama sekali = fetch sekali (dingin).
  if (!forceRefresh && opts && opts.cacheOnly && cached) {
    return annotateStats(cached.data, cached.timestamp,
      now - cached.timestamp >= cacheDuration, true);
  }
  if (!forceRefresh && cached && (now - cached.timestamp < cacheDuration)) {
    return annotateStats(cached.data, cached.timestamp, false, true);
  }
  if (!forceRefresh && cached && !pendingPromises.has(cacheKey)) {
    // Stale-while-revalidate: tampilkan data terakhir seketika, refresh di latar.
    // Hasil latar hanya disimpan bila tidak ada mutasi (invalidasi) di tengah.
    const bg = (async () => {
      try {
        const r = await getOltStatsInternal(id, full);
        const fetchedAt = Date.now();
        if (r && !r.error && statsGeneration(id) === generation) {
          statsCache.set(cacheKey, { data: r, timestamp: fetchedAt });
        }
        return annotateStats(r, fetchedAt, false, false);
      } catch (e) {
        return annotateStats(cached.data, cached.timestamp, true, true);
      } finally { pendingPromises.delete(cacheKey); }
    })();
    pendingPromises.set(cacheKey, bg);
    return annotateStats(cached.data, cached.timestamp, true, true);
  }
  if (!forceRefresh && cached) return annotateStats(cached.data, cached.timestamp, true, true);

  if (pendingPromises.has(cacheKey)) {
    logger.info(`[oltService] Coalescing concurrent stats request for OLT ${id} (full: ${full})`);
    return pendingPromises.get(cacheKey);
  }

  const promise = (async () => {
    try {
      const result = await getOltStatsInternal(id, full);
      const fetchedAt = Date.now();
      if (result && !result.error && statsGeneration(id) === generation) {
        statsCache.set(cacheKey, { data: result, timestamp: fetchedAt });
      }
      return annotateStats(result, fetchedAt, false, false);
    } finally {
      pendingPromises.delete(cacheKey);
    }
  })();

  pendingPromises.set(cacheKey, promise);
  return promise;
}

// Baris CLI Telnet Hioso/HSGQ -> record ONU yang sama bentuknya dengan SNMP.
// Yang tidak terukur = null; alasan offline hanya bila CLI menyebutkannya.
const telnetRowsToOnus = (rows, brandKey) => (rows || []).map((r) => {
  const online = isOnlineStatus(r.status);
  const numOrNull = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
  };
  const txDbm = numOrNull(r.txPower || r.tx);
  const rxDbm = numOrNull(r.rxPower || r.rx);
  let distanceM = null;
  const distText = cleanOnuText(r.distance);
  if (distText) {
    const m = distText.match(/^([\d.]+)\s*(km|m)?$/i);
    if (m) distanceM = parseFloat(m[1]) * (/km/i.test(m[2] || '') ? 1000 : 1);
  }
  const parsed = parseOnuIndex(brandKey, String(r.id || '').replace(/^0\//, '').replace(':', '.'));
  const mac = r.mac ? formatSnWithColons(r.mac) : null;
  return {
    index: r.id || null,
    id: r.id || parsed.id,
    pon_port: parsed.pon_port,
    onu_id: parsed.onu_id,
    name: cleanOnuText(r.name),
    sn: mac,
    serial: mac,
    mac,
    status: online ? 'Online' : 'Offline',
    online,
    status_raw: r.rawStatus || r.status || null,
    offline_reason: online ? null : translateOfflineReason(brandKey, r.offlineReason || null),
    tx: txDbm == null ? null : `${txDbm.toFixed(2)} dBm`,
    rx: rxDbm == null ? null : `${rxDbm.toFixed(2)} dBm`,
    tx_dbm: txDbm,
    rx_dbm: rxDbm,
    distance: distanceM == null ? null : `${distanceM} m`,
    distance_m: distanceM,
    firmware: cleanOnuText(r.fwVersion),
    uptime: cleanOnuText(r.uptime || r.onlineTime),
  };
});

/**
 * Fallback generik SNMP (IF-MIB standar) bila tidak ada profil ONU yang
 * cocok: perangkat tetap dilaporkan Online + daftar port apa adanya,
 * jumlah ONU null (tidak diketahui), bukan 0 karangan.
 */
const fetchGenericIfMib = async (session, stats) => {
  const [descrMap, operMap, nameMap] = await Promise.all([
    slowWalk(session, '1.3.6.1.2.1.2.2.1.2'),   // ifDescr
    slowWalk(session, '1.3.6.1.2.1.2.2.1.8'),   // ifOperStatus
    slowWalk(session, '1.3.6.1.2.1.31.1.1.1.1'), // ifName
  ]);
  const indices = new Set([...Object.keys(descrMap), ...Object.keys(nameMap)]);
  stats.ports = [...indices].map(idx => ({
    index: idx,
    name: cleanOnuText(nameMap[idx]) || cleanOnuText(descrMap[idx]),
    oper_status: bufferToInt(operMap[idx]) === 1 ? 'up'
      : bufferToInt(operMap[idx]) === 2 ? 'down' : null,
  })).sort((a, b) => String(a.index).localeCompare(String(b.index), undefined, { numeric: true }));
  stats.activeProfile = { name: 'GENERIC_IFMIB', pon_type: null, probe_oid: null };
  stats.profile_name = 'GENERIC_IFMIB';
  stats.onus_total = null;
  stats.onus_online = null;
  stats.onus_offline = null;
  stats.onus_weak = null;
  stats.warning = 'Profil tabel ONU tidak dikenali; menampilkan data generik SNMP (IF-MIB). Jumlah ONU tidak diketahui.';
  return stats;
};

async function getOltStatsInternal(id, full = false) {
  const olt = getOltById(id);
  if (!olt) return null;

  const stats = {
    id:          olt.id,
    name:        olt.name,
    host:        olt.host,
    brand:       olt.brand,
    status:      'Offline',
    error:       null,
    uptime:      'N/A',
    temp:        'N/A',
    cpu:         'N/A',
    ram:         'N/A',
    // null sampai benar-benar terbaca: OLT gagal/timeout tidak
    // boleh tampil 0 ONU seolah memang tidak ada pelanggan.
    onus_total:  null,
    onus_online: null,
    onus_offline: null,
    onus_weak:   null, // diisi hanya bila Rx benar-benar terbaca
    weak_rx_threshold_dbm: WEAK_RX_THRESHOLD_DBM,
    onus:        [],
    unauth_onus: [],
    cards:       [],
    voltage:     'N/A',
    // null = traffic belum/tidak terukur dari OLT (termasuk delta counter
    // tepat 0); tidak pernah 0 palsu.
    uplink_rx:   null,
    uplink_tx:   null,
    // Hasil auto-detect identitas SNMP (null = belum/tidak diketahui)
    detected_brand: null,
    detected_pon_type: null,
    detection_source: null,
    profile_name: null,
    pon_type: null,
    sys_descr: null,
    sys_object_id: null,
    sys_name: null,
    ports: [],
    warning: null,
  };

  const community  = olt.snmp_community || 'public';
  const brandKey   = normalizeBrandKey(olt.brand || 'hioso');

  const session = snmp.createSession(olt.host, community, {
    port:     olt.snmp_port || 161,
    timeout:  full ? 3500 : 2500,
    retries:  1,
    version:  snmp.Version2c,
  });

  session.on('error', (err) => {
    logger.warn(`[SNMP Session Error] OLT ${olt.host}: ${err.message}`);
  });

  let isResolved = false;

  return new Promise((resolve) => {
    const safeResolve = (data) => {
      if (isResolved) return;
      isResolved = true;
      if (data && data.error) data.error = maskSecret(data.error, community);
      if (data && data.warning) data.warning = maskSecret(data.warning, community);
      clearTimeout(globalTimeout);
      try { session.close(); } catch (e) {}
      resolve(data);
    };

    const timeoutMs = full ? 90000 : 20000;
    const globalTimeout = setTimeout(() => {
      stats.error = `Koneksi Timeout (${Math.round(timeoutMs / 1000)}s) - OLT ${olt.host} tidak merespons SNMP/Telnet`;
      safeResolve(stats);
    }, timeoutMs);

    (async () => {
      try {
        // 1. Cek koneksi dasar + identitas (uptime, sysDescr, sysObjectID, sysName)
        const uptimeVbs = await new Promise(rv => {
          session.get([
            IDENTITY_OIDS.sysUpTime, IDENTITY_OIDS.sysDescr,
            IDENTITY_OIDS.sysObjectId, IDENTITY_OIDS.sysName,
          ], (err, vbs) => {
            if (err) {
              stats.error = err.message;
              rv([]);
            } else rv(vbs);
          });
        });
        const identityValue = (vb) => {
          if (!vb || snmp.isVarbindError(vb) || vb.value == null) return null;
          return Buffer.isBuffer(vb.value)
            ? vb.value.toString('utf8').replace(/\0/g, '').trim()
            : String(vb.value).trim();
        };
        const identity = detectOltIdentity({
          sysDescr: identityValue(uptimeVbs[1]),
          sysObjectId: identityValue(uptimeVbs[2]),
          sysName: identityValue(uptimeVbs[3]),
        });
        stats.detected_brand = identity.brand;
        stats.detected_pon_type = identity.pon_type;
        stats.detection_source = identity.source;
        stats.sys_descr = identity.sysDescr;
        stats.sys_object_id = identity.sysObjectId;
        stats.sys_name = identity.sysName;

        if (!uptimeVbs[0] || uptimeVbs[0].type === snmp.ObjectType.NoSuchObject || uptimeVbs[0].type === snmp.ObjectType.EndOfMibView) {
          // Telnet Fallback for HIOSO/HSGQ if SNMP is not enabled
          if (brandKey === 'hioso' || brandKey === 'hsgq') {
            const telnetData = await fetchHiosoOnuDetailViaTelnet(olt, full, stats);
            if (telnetData && telnetData.length > 0) {
              stats.status = 'Online';
              stats.error = null;
              stats.onus_total = telnetData.length;
              stats.onus_online = telnetData.filter(r => isOnlineStatus(r.status)).length;
              stats.onus_offline = stats.onus_total - stats.onus_online;
              stats.onus_weak = countWeakRx(telnetData.map(r => r.rxPower || r.rx));
              // Jalur Telnet tidak punya profil SNMP: tipe PON dari
              // deteksi identitas, bukan null (kapasitas PON NOC
              // bergantung padanya).
              stats.pon_type = stats.detected_pon_type || stats.pon_type || null;
              if (!stats.profile_name) stats.profile_name = 'TELNET_CLI';

              if (full) {
                stats.onus = enrichOnusWithCustomerData(telnetRowsToOnus(telnetData, brandKey));
              }
              if (stats.cpu === 'N/A' || stats.temp === 'N/A' || stats.uptime === 'N/A') {
                await fetchHiosoSystemMetricsViaTelnet(olt, stats);
              }
              safeResolve(stats);
              return;
            }
          }

          stats.error = `Tidak dapat terhubung ke OLT ${olt.host}:${olt.snmp_port || 161} (${stats.error || 'Offline / Socket Closed'}). Pastikan IP OLT aktif & Community string (••••••) benar.`;
          safeResolve(stats);
          return;
        }

        stats.uptime = decodeUptime(uptimeVbs[0].value);
        stats.status = 'Online';

        // 3. Deteksi profil yang cocok: identitas sysDescr/sysObjectID
        // menentukan urutan probe, probe OID membuktikan tabelnya ada.
        let activeProfile = null;
        for (const profile of orderProfilesForProbe(brandKey, identity)) {
          const ok = await probeOid(session, profile.probe_oid);
          if (ok) {
            activeProfile = profile;
            break;
          }
        }

        if (!activeProfile) {
          // Telnet Fallback if profile not matched
          if (brandKey === 'hioso' || brandKey === 'hsgq'
              || identity.brand === 'hioso' || identity.brand === 'hsgq') {
            const telnetData = await fetchHiosoOnuDetailViaTelnet(olt, full, stats);
            if (telnetData && telnetData.length > 0) {
              stats.status = 'Online';
              stats.error = null;
              stats.onus_total = telnetData.length;
              stats.onus_online = telnetData.filter(r => isOnlineStatus(r.status)).length;
              stats.onus_offline = stats.onus_total - stats.onus_online;
              stats.onus_weak = countWeakRx(telnetData.map(r => r.rxPower || r.rx));
              // Jalur Telnet tidak punya profil SNMP: tipe PON dari
              // deteksi identitas, bukan null (kapasitas PON NOC
              // bergantung padanya).
              stats.pon_type = stats.detected_pon_type || stats.pon_type || null;
              if (!stats.profile_name) stats.profile_name = 'TELNET_CLI';

              if (full) {
                stats.onus = enrichOnusWithCustomerData(telnetRowsToOnus(telnetData, brandKey));
              }
              if (stats.cpu === 'N/A' || stats.temp === 'N/A' || stats.uptime === 'N/A') {
                await fetchHiosoSystemMetricsViaTelnet(olt, stats);
              }
              safeResolve(stats);
              return;
            }
          }

          // Fallback generik SNMP: tetap Online + port IF-MIB apa adanya,
          // jumlah ONU null (tidak diketahui), bukan error/angka karangan.
          await fetchGenericIfMib(session, stats);
          await fetchSystemMetrics(session, brandKey, stats, olt, null);
          safeResolve(stats);
          return;
        }

        const detectedBrandKey = activeProfile.__brandKey || brandKey;
        stats.activeProfile = activeProfile;
        stats.profile_name = activeProfile.name;
        stats.pon_type = activeProfile.pon_type || null;
        if (!stats.detected_brand) stats.detected_brand = detectedBrandKey;
        stats.systemOids = systemOidsForProfile(detectedBrandKey, activeProfile);
        stats.cardOids = CARD_OIDS[detectedBrandKey] || null;
        stats.snmpConfig = {
          host: olt.host,
          port: olt.snmp_port || 161,
          community: '••••••',
          brand: olt.brand
        };

        // Start system metrics concurrently
        const systemMetricsPromise = fetchSystemMetrics(session, detectedBrandKey, stats, olt, activeProfile);

        // 4. Mode Counter (ZTE)
        if (activeProfile.is_counter) {
          const [onlineMap, totalMap] = await Promise.all([
            slowWalk(session, activeProfile.status_table),
            slowWalk(session, activeProfile.name_table)
          ]);

          stats.onus_online  = Object.values(onlineMap).reduce((s, v) => s + (bufferToInt(v) || 0), 0);
          stats.onus_total   = Object.values(totalMap).reduce((s, v) => s + (bufferToInt(v) || 0), 0);
          stats.onus_offline = Math.max(0, stats.onus_total - stats.onus_online);
          stats.onus_weak = null; // mode counter tidak membaca Rx per ONU

          await systemMetricsPromise;
          safeResolve(stats);
          return;
        }

        // 5. Mode Table (Hioso, VSOL, HSGQ, etc)
        let statusMap;
        let nameMap;
        if (activeProfile.name === 'HSGQ_E04ID_50224') {
          // Walk status/name E04ID mudah timeout parsial lewat latensi tinggi:
          // sesi khusus timeout 10s, ulangi gabung maks 3x sampai tidak bertambah.
          const walkSession = snmp.createSession(olt.host, community, {
            port: olt.snmp_port || 161, timeout: 10000, retries: 1, version: snmp.Version2c,
          });
          walkSession.on('error', (err) => {
            logger.warn(`[SNMP WalkSession Error] OLT ${olt.host}: ${err.message}`);
          });
          const walkFull = async (oid) => {
            let merged = {};
            for (let attempt = 0; attempt < 3; attempt++) {
              const part = await slowWalk(walkSession, oid);
              const before = Object.keys(merged).length;
              merged = Object.assign(merged, part);
              if (Object.keys(part).length % 20 !== 0) break;
              if (Object.keys(merged).length === before) break;
            }
            return merged;
          };
          try {
            statusMap = await walkFull(activeProfile.status_table);
            nameMap = await walkFull(activeProfile.name_table);
          } finally {
            try { walkSession.close(); } catch (e) {}
          }
        } else {
          [statusMap, nameMap] = await Promise.all([
            slowWalk(session, activeProfile.status_table),
            slowWalk(session, activeProfile.name_table)
          ]);
        }

        let snMap = {};
        let macMap = {};
        let rxMap = {};
        let txMap = {};
        let distMap = {};
        let fwMap = {};
        let upMap = {};
        let reasonMap = {};

        // OPTIMIZATION: Only fetch detailed metrics if full=true
        // Summary mode: skip rx/tx/distance/firmware/uptime/reason walks
        // This makes summary 5-10x faster
        if (full) {
          // For Hioso/HSGQ, rx/tx DDM walks take ~33s (OLT measures all 256 slots on demand).
          // Use a dedicated slow session (30s timeout, 0 retries) and walk them SEQUENTIALLY
          // AFTER the fast walks complete. This prevents packet loss from concurrent walking.
          const isSlowDdmBrand = (detectedBrandKey === 'hioso' || detectedBrandKey === 'hsgq');

          if (isSlowDdmBrand && (activeProfile.rx_power_table || activeProfile.tx_power_table)) {
            // --- Phase 1: Fast walks (status already done, now sn + distance + card + unauth) ---
            const fastTasks = [];
            fastTasks.push(() => fetchCardMetrics(session, detectedBrandKey, stats));
            fastTasks.push(() => fetchUnauthOnus(session, activeProfile, stats));
            fastTasks.push(() => pickSnTable(session, activeProfile).then(res => snMap = res.map || {}));
            if (activeProfile.mac_table) {
              fastTasks.push(() => slowWalk(session, activeProfile.mac_table).then(res => macMap = res));
            }
            if (activeProfile.distance_table) {
              fastTasks.push(() => slowWalk(session, activeProfile.distance_table).then(res => distMap = res));
            }
            if (activeProfile.firmware_table) {
              fastTasks.push(() => slowWalk(session, activeProfile.firmware_table).then(res => fwMap = res));
            }
            if (activeProfile.uptime_table) {
              fastTasks.push(() => slowWalk(session, activeProfile.uptime_table).then(res => upMap = res));
            }
            if (activeProfile.offline_reason_table) {
              fastTasks.push(() => slowWalk(session, activeProfile.offline_reason_table).then(res => reasonMap = res));
            }
            await limitConcurrency(fastTasks, 2);

            // --- Phase 2: Slow DDM walks on dedicated session (sequential, high timeout) ---
            const slowSession = snmp.createSession(olt.host, community, {
              port:    olt.snmp_port || 161,
              timeout: 30000, // 30s per GETBULK batch — DDM on Hioso needs long timeouts
              retries: 0,     // No retries; a retry on a 30s timeout would kill the budget
              version: snmp.Version2c,
            });
            slowSession.on('error', (err) => {
              logger.warn(`[SNMP SlowSession Error] OLT ${olt.host}: ${err.message}`);
            });
            try {
              if (activeProfile.rx_power_table) {
                logger.info(`[oltService] Walking rx_power_table for OLT ${olt.host} (slow DDM session)`);
                rxMap = await slowWalk(slowSession, activeProfile.rx_power_table);
                logger.info(`[oltService] rx_power_table done, ${Object.keys(rxMap).length} entries`);
              }
              if (activeProfile.tx_power_table) {
                logger.info(`[oltService] Walking tx_power_table for OLT ${olt.host} (slow DDM session)`);
                txMap = await slowWalk(slowSession, activeProfile.tx_power_table);
                logger.info(`[oltService] tx_power_table done, ${Object.keys(txMap).length} entries`);
              }

              // Gap-fill: Hioso OLT truncates walk responses but individual GET works for all slots.
              // Find indices present in statusMap but missing from rxMap/txMap, then GET them directly.
              const statusIndices = Object.keys(statusMap);
              const missingRx = activeProfile.rx_power_table
                ? statusIndices.filter(idx => rxMap[idx] == null)
                : [];
              const missingTx = activeProfile.tx_power_table
                ? statusIndices.filter(idx => txMap[idx] == null)
                : [];

              if (missingRx.length > 0 || missingTx.length > 0) {
                logger.info(`[oltService] Gap-filling DDM: ${missingRx.length} rx + ${missingTx.length} tx missing, fetching via GET`);

                // Build OID list for batch GET (up to 50 per request)
                const batchGet = async (oidBase, indices, targetMap) => {
                  const BATCH = 50;
                  for (let i = 0; i < indices.length; i += BATCH) {
                    const batch = indices.slice(i, i + BATCH);
                    const oids = batch.map(idx => `${oidBase}.${idx}`);
                    await new Promise(rv => {
                      slowSession.get(oids, (err, vbs) => {
                        if (err) { rv(); return; }
                        for (const vb of vbs) {
                          if (!vb || snmp.isVarbindError(vb)) continue;
                          const suffix = vb.oid.split(oidBase + '.')[1];
                          if (!suffix) continue;
                          const val = Buffer.isBuffer(vb.value)
                            ? vb.value.toString('utf8').replace(/\0/g,'').trim()
                            : String(vb.value).trim();
                          if (val && val !== 'null' && val !== '0') {
                            targetMap[suffix] = vb.value; // store raw for decoding
                          }
                        }
                        rv();
                      });
                    });
                  }
                };

                await batchGet(activeProfile.rx_power_table, missingRx, rxMap);
                await batchGet(activeProfile.tx_power_table, missingTx, txMap);
                logger.info(`[oltService] Gap-fill done, rx now ${Object.keys(rxMap).length}, tx now ${Object.keys(txMap).length}`);
              }
            } catch (ddmErr) {
              logger.warn(`[oltService] DDM walk failed for OLT ${olt.host}: ${ddmErr.message}`);
            } finally {
              try { slowSession.close(); } catch (e) {}
            }

          } else {
            // --- Standard path for all other brands ---
            const tasks = [];
            tasks.push(() => fetchCardMetrics(session, detectedBrandKey, stats));
            tasks.push(() => fetchUnauthOnus(session, activeProfile, stats));
            tasks.push(() => pickSnTable(session, activeProfile).then(res => snMap = res.map || {}));
            if (activeProfile.mac_table) {
              tasks.push(() => slowWalk(session, activeProfile.mac_table).then(res => macMap = res));
            }
            if (activeProfile.rx_power_table) {
              tasks.push(() => slowWalk(session, activeProfile.rx_power_table).then(res => rxMap = res));
            }
            if (activeProfile.tx_power_table) {
              tasks.push(() => slowWalk(session, activeProfile.tx_power_table).then(res => txMap = res));
            }
            if (activeProfile.distance_table) {
              tasks.push(() => slowWalk(session, activeProfile.distance_table).then(res => distMap = res));
            }
            if (activeProfile.firmware_table) {
              tasks.push(() => slowWalk(session, activeProfile.firmware_table).then(res => fwMap = res));
            }
            if (activeProfile.uptime_table) {
              tasks.push(() => slowWalk(session, activeProfile.uptime_table).then(res => upMap = res));
            }
            if (activeProfile.offline_reason_table) {
              tasks.push(() => slowWalk(session, activeProfile.offline_reason_table).then(res => reasonMap = res));
            }

            // OPTIMIZATION: Tune concurrency per brand
            // ZTE handles 5, others 3-4
            const concurrencyMap = {
              'zte': 5,
              'huawei': 4,
              'hioso': 2,
              'vsol': 4,
              'cdata': 3,
              'hsgq': 2
            };
            const concurrency = concurrencyMap[detectedBrandKey] || 4;
            await limitConcurrency(tasks, concurrency);
          }
        }

        await systemMetricsPromise;

        const allIndices = new Set([...Object.keys(statusMap), ...Object.keys(nameMap)]);
        stats.onus_total = allIndices.size;
        
        const onus = [];
        const rxValues = [];
        stats.onus_online = 0;
        stats.onus_offline = 0;

        for (const idx of allIndices) {
          const record = buildOnuRecord({
            brand: detectedBrandKey,
            profile: activeProfile,
            index: idx,
            statusRaw: getByIdx(statusMap, idx),
            nameRaw: getByIdx(nameMap, idx),
            snRaw: getByIdx(snMap, idx),
            macRaw: getByIdx(macMap, idx),
            rxRaw: getByIdx(rxMap, idx),
            txRaw: getByIdx(txMap, idx),
            distRaw: getByIdx(distMap, idx),
            fwRaw: getByIdx(fwMap, idx),
            upRaw: getByIdx(upMap, idx),
            reasonRaw: getByIdx(reasonMap, idx),
          });

          if (record.online) stats.onus_online++;
          else stats.onus_offline++;
          if (record.rx_dbm != null) rxValues.push(record.rx_dbm);
          if (full) onus.push(record);
        }

        stats.onus_weak = full ? countWeakRx(rxValues) : null; // summary tidak walk Rx
        stats.onus = enrichOnusWithCustomerData(onus.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))));
        safeResolve(stats);
      } catch (err) {
        stats.error = err.message;
        safeResolve(stats);
      }
    })();
  });
}

function enrichOnusWithCustomerData(onus) {
  if (!Array.isArray(onus) || onus.length === 0) return onus;
  try {
    const custs = db.prepare(`
      SELECT id, name, pppoe_username, mac_address, genieacs_tag, phone
      FROM customers
    `).all() || [];

    const pppoeMap = new Map();
    const macMap = new Map();
    const tagMap = new Map();
    const nameMap = new Map();
    let apMap = new Map();
    try {
      const aps = db.prepare(`SELECT secret_name AS secret, location_name FROM ap_voucher_profiles`).all() || [];
      apMap = new Map(aps.filter(a => a.secret).map(a => [String(a.secret).trim().toLowerCase(), a]));
    } catch (_) {}

    for (const c of custs) {
      if (c.pppoe_username) pppoeMap.set(String(c.pppoe_username).trim().toLowerCase(), c);
      if (c.mac_address) {
        const rawMac = String(c.mac_address).replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
        if (rawMac) macMap.set(rawMac, c);
      }
      if (c.genieacs_tag) tagMap.set(String(c.genieacs_tag).trim().toLowerCase(), c);
      if (c.name) nameMap.set(String(c.name).trim().toLowerCase(), c);
    }

    for (const onu of onus) {
      const snClean = String(onu.sn || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      const nameClean = String(onu.name || '').trim().toLowerCase();

      let matched = null;
      if (snClean && macMap.has(snClean)) matched = macMap.get(snClean);
      else if (snClean && tagMap.has(snClean)) matched = tagMap.get(snClean);
      else if (nameClean && pppoeMap.has(nameClean)) matched = pppoeMap.get(nameClean);
      else if (nameClean && nameMap.has(nameClean)) matched = nameMap.get(nameClean);
      else if (snClean.length >= 6) {
        for (const [mac, c] of macMap.entries()) {
          if (mac.length >= 8 && (snClean.includes(mac) || mac.includes(snClean))) {
            matched = c;
            break;
          }
        }
        if (!matched) {
          for (const [tag, c] of tagMap.entries()) {
            if (tag.length >= 8 && (tag.toLowerCase().includes(snClean) || snClean.includes(tag.toLowerCase()))) {
              matched = c;
              break;
            }
          }
        }
      }

      if (matched) {
        onu.customer_id = matched.id;
        onu.customer_name = matched.name;
        onu.customer_phone = matched.phone || null;
        onu.pppoe_username = matched.pppoe_username || null;
        onu.secret = matched.pppoe_username || null;
      } else if (nameClean && apMap.has(nameClean)) {
        const ap = apMap.get(nameClean);
        onu.ap_location = ap.location_name || null;
        onu.secret = onu.name || null;
        onu.is_ap_voucher = true;
      } else if (nameClean) {
        onu.secret = onu.name || null;
      }
    }
  } catch (e) {
    logger.warn(`[OLT] Error enriching ONUs with customer data: ${e.message}`);
  }
  return onus;
}

// ─── ONU ACTIONS ─────────────────────────────────────────────────────────────

function decodeOltSnmpIndex(brand, index) {
  const idxNum = parseInt(index, 10);
  if (!Number.isFinite(idxNum)) {
    const s = String(index || '');
    let frame = '0', board = '1', port = '1', onuId = '1';
    const parts = s.split(/[/: ]+/).filter(Boolean);
    if (parts.length >= 3) {
      board = parts[parts.length - 3];
      port = parts[parts.length - 2];
      onuId = parts[parts.length - 1];
    }
    return { frame, board, port, onuId };
  }

  const bKey = String(brand || '').toLowerCase();
  if (bKey === 'zte') {
    const board = (idxNum >> 16) & 0xFF;
    const port = (idxNum >> 8) & 0xFF;
    const onuId = idxNum & 0xFF;
    return { frame: '0', board: String(board), port: String(port), onuId: String(onuId) };
  } else if (bKey === 'huawei') {
    const frame = (idxNum >> 21) & 0x1F;
    const slot = (idxNum >> 16) & 0x1F;
    const port = (idxNum >> 8) & 0xFF;
    const onuId = idxNum & 0xFF;
    return { frame: String(frame), board: String(slot), port: String(port), onuId: String(onuId) };
  } else {
    let port = (idxNum >> 16) & 0xFF;
    if (port === 0 || port > 16) port = (idxNum >> 8) & 0xFF;
    const onuId = idxNum & 0xFF;
    return { frame: '0', board: '0', port: String(port), onuId: String(onuId) };
  }
}

async function rebootOnu(oltId, index) {
  try { return await rebootOnuInternal(oltId, index); }
  finally { invalidateOltStats(oltId); }
}
async function rebootOnuInternal(oltId, index) {
  const olt = getOltById(oltId);
  if (!olt) throw new Error('OLT tidak ditemukan');

  const brand = (olt.brand || 'hioso').toLowerCase();
  if (brand === 'zte' || brand === 'huawei') {
    const onuProvisionSvc = require('./onuProvisionService');
    const oltConfig = {
      vendor: olt.brand,
      host: olt.host,
      username: olt.web_user,
      password: olt.web_password
    };
    const portVal = parseInt(olt.telnet_port, 10);
    oltConfig.port = (Number.isFinite(portVal) && portVal > 0) ? portVal : 22;
    
    const parsed = decodeOltSnmpIndex(olt.brand, index);
    return await onuProvisionSvc.rebootONU(oltConfig, olt.brand, parsed);
  }

  const community = olt.snmp_community || 'public';
  const session = snmp.createSession(olt.host, community, { port: olt.snmp_port || 161, version: snmp.Version2c });
  const oid = `1.3.6.1.4.1.25355.3.2.6.3.2.1.40.${index}`;
  return new Promise((resolve, reject) => {
    session.set([{ oid, type: snmp.ASN1.Integer, value: 1 }], (error) => {
      session.close();
      if (error) reject(error);
      else resolve(true);
    });
  });
}

async function renameOnu(oltId, index, newName) {
  try { return await renameOnuInternal(oltId, index, newName); }
  finally { invalidateOltStats(oltId); }
}
async function renameOnuInternal(oltId, index, newName) {
  const olt = getOltById(oltId);
  if (!olt) throw new Error('OLT tidak ditemukan');

  const brand = (olt.brand || 'hioso').toLowerCase();
  if (brand === 'zte' || brand === 'huawei') {
    const onuProvisionSvc = require('./onuProvisionService');
    const oltConfig = {
      vendor: olt.brand,
      host: olt.host,
      username: olt.web_user,
      password: olt.web_password
    };
    const portVal = parseInt(olt.telnet_port, 10);
    oltConfig.port = (Number.isFinite(portVal) && portVal > 0) ? portVal : 22;
    
    const parsed = decodeOltSnmpIndex(olt.brand, index);
    parsed.newName = newName;
    return await onuProvisionSvc.renameONU(oltConfig, olt.brand, parsed);
  }

  const community = olt.snmp_community || 'public';
  const session = snmp.createSession(olt.host, community, { port: olt.snmp_port || 161, version: snmp.Version2c });
  const oid = `1.3.6.1.4.1.25355.3.2.6.3.2.1.37.${index}`;
  return new Promise((resolve, reject) => {
    session.set([{ oid, type: snmp.ASN1.OctetString, value: newName }], (error) => {
      session.close();
      if (error) reject(error);
      else resolve(true);
    });
  });
}

/**
 * Otorisasi ONU (Provisioning) via Telnet CLI.
 */
async function authorizeOnu(oltId, data) {
  try { return await authorizeOnuInternal(oltId, data); }
  finally { invalidateOltStats(oltId); }
}
async function authorizeOnuInternal(oltId, data) {
  const olt = getOltById(oltId);
  if (!olt) throw new Error('OLT tidak ditemukan');

  const brand = (olt.brand || 'hioso').toLowerCase();
  const { index, sn, name, vlan } = data;
  const snCli = normalizeSnForOltProvision(sn);

  // Parsing index (format ZTE: 1/board/port:onuId)
  let board = 1, port = 1, onuId = 1;
  if (index.includes('/')) {
    const parts = index.split(/[/: ]+/).filter(Boolean);
    if (parts.length >= 3) {
      board = parts[parts.length - 3];
      port = parts[parts.length - 2];
      onuId = parts[parts.length - 1];
    }
  }

  const cmds = [];
  if (brand === 'zte') {
    cmds.push('enable');
    cmds.push('configure terminal');
    cmds.push(`interface gpon-olt_1/${board}/${port}`);
    cmds.push(`onu ${onuId} type ALL sn ${snCli}`);
    cmds.push('exit');
    cmds.push(`interface gpon-onu_1/${board}/${port}:${onuId}`);
    if (name) cmds.push(`name ${name}`);
    cmds.push('tcont 1 profile UP-100M'); // Default profile
    cmds.push('gemport 1 tcont 1');
    if (vlan) cmds.push(`service-port 1 vport 1 user-vlan ${vlan} vlan ${vlan}`);
    cmds.push('exit');
    cmds.push('end');
    cmds.push('write');
  } else if (brand === 'huawei') {
    cmds.push('enable');
    cmds.push('config');
    cmds.push(`interface gpon 0/${board}`);
    cmds.push(`ont add ${port} ${onuId} sn-auth ${snCli} omci ont-lineprofile-id 1 ont-srvprofile-id 1`);
    if (name) cmds.push(`ont name ${port} ${onuId} "${name}"`);
    cmds.push('quit');
    if (vlan) cmds.push(`service-port vlan ${vlan} gpon 0/${board}/${port} ont ${onuId} gemport 1 multi-service user-vlan ${vlan}`);
    cmds.push('save');
  } else {
    throw new Error(`Fitur otorisasi otomatis belum didukung untuk brand ${brand}`);
  }

  return await telnetLoginAndRun(olt.host, olt.web_user, olt.web_password, cmds, telnetOptsFromOlt(olt));
}

/**
 * Cari data tambahan ONU dari ACS (WiFi, Client Count, dll)
 */
async function enrichOnusWithAcsData(onus) {
  try {
    logger.info(`[ACS-Sync] Memulai sinkronisasi data untuk ${onus.length} ONU`);
    const acsDevices = await genieacs.getDevices();
    if (!acsDevices || !acsDevices.length) {
      logger.warn('[ACS-Sync] Tidak ada perangkat ditemukan di GenieACS');
      return onus;
    }

    const normalizeSN = (sn) => String(sn || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

    for (const onu of onus) {
      const targetSn = normalizeSN(onu.sn);
      if (!targetSn || targetSn === '-') continue;

      logger.debug(`[ACS-Sync] Mencari SN: ${targetSn}`);

      // Cari device di ACS berdasarkan SN (fuzzy match)
      const acsDev = acsDevices.find(d => {
        const sn1 = d.Device?.DeviceInfo?.SerialNumber?._value;
        const sn2 = d.InternetGatewayDevice?.DeviceInfo?.SerialNumber?._value;
        const sn3 = d._id;
        
        const acsSn = normalizeSN(sn1 || sn2 || sn3);
        const match = acsSn.includes(targetSn) || targetSn.includes(acsSn);
        if (match) logger.info(`[ACS-Sync] Match Found: ${targetSn} matches ${acsSn} (ID: ${d._id})`);
        return match;
      });

      if (acsDev) {
        // Ambil SSID (Cek beberapa path umum)
        const ssid = 
          acsDev.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.SSID?._value ||
          acsDev.Device?.WiFi?.SSID?.['1']?.SSID?._value || 
          acsDev.Device?.WiFi?.SSID?.['1']?.SSID || 
          acsDev.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['5']?.SSID?._value || '-';
        
        onu.wifi_ssid = ssid;
        
        // Hitung Client Connected (Sum up all radios if possible)
        let associations = 0;
        const paths = [
          'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.TotalAssociations',
          'InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.TotalAssociations',
          'Device.WiFi.AccessPoint.1.AssociatedDeviceNumberOfEntries',
          'Device.WiFi.AccessPoint.2.AssociatedDeviceNumberOfEntries',
          'InternetGatewayDevice.LANDevice.1.Hosts.HostNumberOfEntries',
          'Device.Hosts.HostNumberOfEntries'
        ];

        for (const p of paths) {
          const val = getNestedValue(acsDev, p);
          if (val !== undefined && val !== null) {
            associations += parseInt(val) || 0;
          }
        }
        
        onu.client_count = associations;
        onu.acs_id = acsDev._id;
        logger.info(`[ACS-Sync] Updated ${onu.sn}: SSID=${onu.wifi_ssid}, Users=${onu.client_count}`);
      }
    }
  } catch (e) {
    logger.error(`[ACS-Sync] Error: ${e.message}`);
  }
  return onus;
}

function getNestedValue(obj, path) {
  return path.split('.').reduce((prev, curr) => {
    if (prev && prev[curr] !== undefined) {
      const val = prev[curr];
      return (val && val._value !== undefined) ? val._value : val;
    }
    return undefined;
  }, obj);
}

function parseZteOnuIndex(index) {
  let board = 1;
  let port = 1;
  let onuId = 1;
  const s = String(index || '');
  if (s.includes('/')) {
    const parts = s.split(/[/: ]+/).filter(Boolean);
    if (parts.length >= 3) {
      board = parts[parts.length - 3];
      port = parts[parts.length - 2];
      onuId = parts[parts.length - 1];
    }
  }
  return { board: String(board), port: String(port), onuId: String(onuId) };
}

const telnetOptsFromOlt = (olt) => ({
  port: Number(olt.telnet_port) > 0 ? Number(olt.telnet_port) : 23,
  enablePassword: olt.enable_password != null && String(olt.enable_password).length > 0 ? String(olt.enable_password) : null
});

/**
 * Delegasi VLAN / service-port ke [go-api-c320](https://github.com/s4lfanet/go-api-c320) — POST /api/v1/vlan/onu
 * Format pon_port: rack/shelf/slot (contoh 1/2/7) dari indeks gpon-onu_1/2/7:5
 */
async function configureZteWanViaGoApi(oltId, data) {
  const olt = getOltById(oltId);
  if (!olt) throw new Error('OLT tidak ditemukan');

  const base = String(olt.api_base_url || '').trim().replace(/\/+$/, '');
  if (!base) {
    throw new Error('Isi "API Base URL" pada data OLT (contoh http://10.0.0.5:8081) agar metode Go API dapat memanggil go-api-c320.');
  }

  const mode = String(data.mode || 'Bridge');
  if (mode === 'PPPoE') {
    throw new Error('Integrasi REST ini memetakan ke VLAN/service-port go-api-c320. Untuk PPPoE gunakan Telnet CLI (OMCI) atau TR069.');
  }

  const { board, port, onuId } = parseZteOnuIndex(data.index);
  const ponPort = `1/${board}/${port}`;
  if (!/^\d+\/\d+\/\d+$/.test(ponPort)) {
    throw new Error('Indeks ONU tidak valid untuk Go API (butuh slot/port/onu, mis. gpon-onu_1/2/7:5 → pon_port 1/2/7).');
  }

  const onu_id = parseInt(String(onuId), 10);
  if (!Number.isFinite(onu_id) || onu_id < 1 || onu_id > 128) {
    throw new Error('ONU ID tidak valid (1–128).');
  }

  const svlan = parseInt(String(data.vlan != null ? data.vlan : data.svlan), 10);
  const cvlanIn = data.cvlan != null && String(data.cvlan).trim() !== '' ? parseInt(String(data.cvlan), 10) : NaN;
  const cvlan = Number.isFinite(cvlanIn) ? cvlanIn : svlan;

  if (!Number.isFinite(svlan) || svlan < 1 || svlan > 4094) {
    throw new Error('VLAN / SVLAN harus antara 1 dan 4094.');
  }

  const vlan_mode = String(data.vlan_mode || 'tag').toLowerCase();
  const allowed = ['tag', 'translation', 'transparent'];
  if (!allowed.includes(vlan_mode)) {
    throw new Error('vlan_mode harus: tag, translation, atau transparent (sesuai go-api-c320).');
  }

  if (vlan_mode === 'translation' && (!Number.isFinite(cvlan) || cvlan < 1)) {
    throw new Error('Mode translation membutuhkan CVLAN.');
  }

  const priority = Number.isFinite(parseInt(data.priority, 10)) ? parseInt(data.priority, 10) : 0;
  if (priority < 0 || priority > 7) {
    throw new Error('Priority harus 0–7.');
  }

  const url = `${base}/api/v1/vlan/onu`;
  const body = {
    pon_port: ponPort,
    onu_id,
    svlan,
    cvlan: vlan_mode === 'translation' ? cvlan : (Number.isFinite(cvlan) ? cvlan : svlan),
    vlan_mode,
    priority
  };

  const res = await axios.post(url, body, {
    timeout: 90000,
    headers: { 'Content-Type': 'application/json' },
    validateStatus: () => true
  });

  const payload = res.data;
  const httpOk = res.status >= 200 && res.status < 300;
  const apiCode = payload != null && payload.code != null ? Number(payload.code) : null;
  if (!httpOk || (apiCode != null && apiCode >= 400)) {
    const msg = payload?.message || payload?.status || payload?.error || `HTTP ${res.status}`;
    throw new Error(`go-api-c320: ${msg}`);
  }

  return typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
}

/**
 * Konfigurasi WAN ONU via TR069 (GenieACS).
 */
async function configureWanViaAcs(sn, data) {
  try { return await configureWanViaAcsInternal(sn, data); }
  finally { invalidateOltStats(); }
}
async function configureWanViaAcsInternal(sn, data) {
  const acsDevices = await genieacs.getDevices();
  const acsDev = acsDevices.find(d => d._id.includes(sn) || (d.Device?.DeviceInfo?.SerialNumber?._value && d.Device.DeviceInfo.SerialNumber._value.includes(sn)));
  
  if (!acsDev) throw new Error(`Perangkat dengan SN ${sn} tidak ditemukan di ACS.`);

  const { mode, vlan, username, password, lans, ssids } = data;
  const params = {};

  // Helper to build binding strings
  // Typical formats: "LAN1,LAN2" or "WLAN1,WLAN2"
  const lanBind = lans ? lans.split(',').map(l => `LAN${l}`).join(',') : '';
  const ssidBind = ssids ? ssids.split(',').map(s => `WLAN${s}`).join(',') : '';

  if (mode === 'PPPoE') {
    const basePath = "InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.";
    params[`${basePath}Enable`] = true;
    params[`${basePath}ConnectionType`] = "IP_Routed";
    params[`${basePath}Name`] = "INTERNET";
    params[`${basePath}Username`] = username;
    params[`${basePath}Password`] = password;
    if (vlan) {
      params[`${basePath}VLANID`] = vlan;
    }
    // LAN & SSID Binding for Broadcom/Typical ONUs
    if (lanBind) params[`${basePath}X_BROADCOM_COM_LANBind`] = lanBind;
    if (ssidBind) params[`${basePath}X_BROADCOM_COM_WLANBind`] = ssidBind;
    
  } else {
    const basePath = "InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.";
    params[`${basePath}Enable`] = true;
    params[`${basePath}ConnectionType`] = "IP_Bridged";
    if (vlan) {
      params[`${basePath}VLANID`] = vlan;
    }
    // LAN & SSID Binding
    if (lanBind) params[`${basePath}X_BROADCOM_COM_LANBind`] = lanBind;
    if (ssidBind) params[`${basePath}X_BROADCOM_COM_WLANBind`] = ssidBind;
  }

  return await genieacs.setParameterValues(acsDev._id, params);
}

/**
 * Konfigurasi WAN ONU (PPPoE / Bridge) via Telnet CLI.
 */
 async function configureOnuWan(oltId, data) {
  try { return await configureOnuWanInternal(oltId, data); }
  finally { invalidateOltStats(oltId); }
}
async function configureOnuWanInternal(oltId, data) {
  const olt = getOltById(oltId);
  if (!olt) throw new Error('OLT tidak ditemukan');

  const brand = (olt.brand || 'hioso').toLowerCase();
  const method = String(data.method || 'telnet').toLowerCase();

  if (method === 'go-api' && brand !== 'zte') {
    throw new Error('Metode REST (go-api-c320) hanya untuk OLT brand ZTE.');
  }
  if (brand === 'zte' && method === 'go-api') {
    return configureZteWanViaGoApi(oltId, data);
  }

  const { index, mode, vlan, username, password, lans, ssids } = data;

  // Parsing index
  let board = 1, port = 1, onuId = 1;
  if (index.includes('/')) {
    const parts = index.split(/[/: ]+/).filter(Boolean);
    if (parts.length >= 3) {
      board = parts[parts.length - 3];
      port = parts[parts.length - 2];
      onuId = parts[parts.length - 1];
    }
  }

  const cmds = [];
  if (brand === 'zte') {
    cmds.push('enable');
    cmds.push('configure terminal');
    
    if (mode === 'PPPoE') {
      // ZTE C300/C320 PPPoE Config via OMCI (pon-onu-mng)
      cmds.push(`pon-onu-mng gpon-onu_1/${board}/${port}:${onuId}`);
      
      // 1. Configure WAN IP with PPPoE
      // Note: vlan here is used as vlan-profile name. Usually named 'VLAN100' or just '100'
      cmds.push(`wan-ip 1 mode pppoe username ${username} password ${password} vlan-profile ${vlan} host 1`);
      
      // 2. Binding LAN & SSID
      if (lans || ssids) {
        let bindCmd = `wan 1`;
        if (lans) bindCmd += ` ethuni ${lans}`;
        if (ssids) bindCmd += ` ssid ${ssids}`;
        bindCmd += ` service internet host 1`;
        cmds.push(bindCmd);
      }
      
      cmds.push('exit');
      
      // OLT side service-port
      cmds.push(`interface gpon-onu_1/${board}/${port}:${onuId}`);
      cmds.push(`service-port 1 vport 1 user-vlan ${vlan} vlan ${vlan}`);
    } else {
      // Bridge Mode
      cmds.push(`pon-onu-mng gpon-onu_1/${board}/${port}:${onuId}`);
      
      // Tagging each selected port to the target VLAN
      if (vlan) {
        if (lans) {
          lans.split(',').forEach(l => {
            cmds.push(`vlan port eth_0/${l} mode tag vlan ${vlan}`);
          });
        }
        if (ssids) {
          ssids.split(',').forEach(s => {
            cmds.push(`vlan port wifi_0/${s} mode tag vlan ${vlan}`);
          });
        }
      }
      
      cmds.push('exit');
      
      // OLT side service-port
      cmds.push(`interface gpon-onu_1/${board}/${port}:${onuId}`);
      cmds.push(`service-port 1 vport 1 user-vlan ${vlan} vlan ${vlan}`);
    }
    
    cmds.push('exit');
    cmds.push('end');
    cmds.push('write');
    return await telnetLoginAndRun(olt.host, olt.web_user, olt.web_password, cmds, telnetOptsFromOlt(olt));
  } else if (brand === 'huawei') {
     cmds.push('enable');
     cmds.push('config');
     if (mode === 'PPPoE') {
       // Huawei usually configures WAN via OMCI/TR069, but basic service-port is needed
       cmds.push(`service-port vlan ${vlan} gpon 0/${board}/${port} ont ${onuId} gemport 1 multi-service user-vlan ${vlan}`);
     } else {
       cmds.push(`service-port vlan ${vlan} gpon 0/${board}/${port} ont ${onuId} gemport 1 multi-service user-vlan ${vlan}`);
     }
     cmds.push('save');
   } else {
     throw new Error(`Fitur konfigurasi WAN belum didukung untuk brand ${brand}`);
   }
 
   return await telnetLoginAndRun(olt.host, olt.web_user, olt.web_password, cmds, telnetOptsFromOlt(olt));
 }
 
 async function getAllOltsStats(full = false, opts = {}) {
   const olts = getActiveOlts();
   if (!olts || olts.length === 0) {
     return {
       is_all: true,
       onus_total: null,
       onus_online: null,
       onus_offline: null,
       onus_weak: null,
       weak_rx_threshold_dbm: WEAK_RX_THRESHOLD_DBM,
       onus: [],
       unauth_onus: [],
       olts_summary: [],
       error: 'Tidak ada OLT aktif',
       errors: [],
       cached_at: null, cache_age_ms: null, stale: false
     };
   }

   const results = await Promise.all(olts.map(o => getOltStats(o.id, full, opts)));

   let onus_total = 0;
   let onus_online = 0;
   let onus_offline = 0;
   let onus_weak = 0;
   let weakKnown = true;
   let totalsComplete = true;
   let uplink_rx = null;
   let uplink_tx = null;
   const allOnus = [];
   const allUnauth = [];
   const olts_summary = [];

   const tempValues = [];
   const cpuValues = [];
   const ramValues = [];
   const errors = [];
   let oldestCachedAt = null;
   let maxCacheAgeMs = null;
   let anyStale = false;

   for (let i = 0; i < results.length; i++) {
     const s = results[i];
     const oltInfo = olts[i];
     if (!s) {
       const message = 'Data OLT belum terbaca';
       errors.push({ id: oltInfo.id, name: oltInfo.name, host: oltInfo.host, error: message });
       totalsComplete = false;
       olts_summary.push({
         id: oltInfo.id, name: oltInfo.name, host: oltInfo.host, brand: oltInfo.brand,
         status: 'Offline', onus_total: null, onus_online: null, onus_offline: null,
         onus_weak: null, temp: null, cpu: null, ram: null, uptime: null,
         uplink_rx: null, uplink_tx: null, error: message,
         cached_at: null, cache_age_ms: null, stale: false,
         detected_brand: null, detected_pon_type: null,
         detection_source: null, profile_name: null, pon_type: null
       });
       continue;
     }
     if (s) {
       if (s.error) errors.push({ id: oltInfo.id, name: oltInfo.name, host: oltInfo.host, error: maskSecret(s.error, oltInfo.snmp_community) });
       if (s.cached_at && (!oldestCachedAt || s.cached_at < oldestCachedAt)) oldestCachedAt = s.cached_at;
       if (typeof s.cache_age_ms === 'number') maxCacheAgeMs = Math.max(maxCacheAgeMs || 0, s.cache_age_ms);
       if (s.stale) anyStale = true;
       // Satu OLT belum terbaca = total gabungan belum terbaca,
      // bukan jumlah sebagian yang terlihat seperti total utuh.
      if (typeof s.onus_total !== 'number' || typeof s.onus_online !== 'number' ||
          typeof s.onus_offline !== 'number') totalsComplete = false;
      onus_total += (s.onus_total || 0);
       onus_online += (s.onus_online || 0);
       onus_offline += (s.onus_offline || 0);
       if (typeof s.onus_weak === 'number') onus_weak += s.onus_weak;
       else weakKnown = false;
       if (typeof s.uplink_rx === 'number') uplink_rx = (uplink_rx || 0) + s.uplink_rx;
       if (typeof s.uplink_tx === 'number') uplink_tx = (uplink_tx || 0) + s.uplink_tx;

       const tN = parseFloat(s.temp);
       if (Number.isFinite(tN) && tN > 0) tempValues.push(tN);
       const cN = parseFloat(s.cpu);
       if (Number.isFinite(cN) && cN >= 0) cpuValues.push(cN);
       const rN = parseFloat(s.ram);
       if (Number.isFinite(rN) && rN > 0) ramValues.push(rN);

       olts_summary.push({
         id: oltInfo.id,
         name: oltInfo.name,
         host: oltInfo.host,
         brand: oltInfo.brand,
         status: s.status,
         onus_total: s.onus_total,
         onus_online: s.onus_online,
         onus_offline: s.onus_offline,
         onus_weak: s.onus_weak,
         temp: s.temp,
         cpu: s.cpu,
         ram: s.ram,
         uptime: s.uptime,
         uplink_rx: typeof s.uplink_rx === 'number' ? s.uplink_rx : null,
         uplink_tx: typeof s.uplink_tx === 'number' ? s.uplink_tx : null,
         error: s.error ? maskSecret(s.error, oltInfo.snmp_community) : null,
         cached_at: s.cached_at || null,
         cache_age_ms: s.cache_age_ms ?? null,
         stale: Boolean(s.stale),
         detected_brand: s.detected_brand || null,
         detected_pon_type: s.detected_pon_type || null,
         detection_source: s.detection_source || null,
         profile_name: s.profile_name || null,
         pon_type: s.pon_type || s.detected_pon_type || null,
         activeProfile: s.activeProfile || null,
         systemOids: s.systemOids || null,
         snmpConfig: s.snmpConfig || null
       });

       if (Array.isArray(s.onus)) {
         s.onus.forEach(onu => {
           allOnus.push({ ...onu, olt_id: oltInfo.id, olt_name: oltInfo.name });
         });
       }

       if (Array.isArray(s.unauth_onus)) {
         s.unauth_onus.forEach(u => {
           allUnauth.push({ ...u, olt_id: oltInfo.id, olt_name: oltInfo.name });
         });
       }
     }
   }

   let temp = 'N/A';
   let cpu = 'N/A';
   let ram = 'N/A';
   let uptime = 'Multi-OLT Active';

   if (olts_summary.length === 1) {
     const s0 = olts_summary[0];
     temp = s0.temp || 'N/A';
     cpu = s0.cpu || 'N/A';
     ram = s0.ram || 'N/A';
     uptime = s0.uptime || 'N/A';
   } else if (olts_summary.length > 1) {
     if (tempValues.length > 0) {
       const avgT = Math.round(tempValues.reduce((a, b) => a + b, 0) / tempValues.length);
       temp = `${avgT}°C (rata-rata)`;
     }
     if (cpuValues.length > 0) {
       const avgC = Math.round(cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length);
       cpu = `${avgC}% (rata-rata)`;
     }
     if (ramValues.length > 0) {
       const avgR = Math.round(ramValues.reduce((a, b) => a + b, 0) / ramValues.length);
       ram = `${avgR}% (rata-rata)`;
     }
     const onlineCount = olts_summary.filter(o => o.status === 'Online').length;
     uptime = `${onlineCount}/${olts_summary.length} OLT Online`;
   }

   return {
     is_all: true,
     partial: !totalsComplete || errors.length > 0,
     onus_total: totalsComplete ? onus_total : null,
     onus_online: totalsComplete ? onus_online : null,
     onus_offline: totalsComplete ? onus_offline : null,
     onus_weak: weakKnown ? onus_weak : null,
     weak_rx_threshold_dbm: WEAK_RX_THRESHOLD_DBM,
     critical_rx_threshold_dbm: CRITICAL_RX_THRESHOLD_DBM,
     temp,
     cpu,
     ram,
     uptime,
     uplink_rx,
     uplink_tx,
     onus: allOnus,
     unauth_onus: allUnauth,
     olts_summary,
     // Error agregat tidak menelan error per OLT: errors[] per perangkat,
     // error = ringkasan jujur bila ada OLT gagal (null bila semua sehat).
     errors,
     error: errors.length
       ? errors.length + ' dari ' + olts.length + ' OLT belum terbaca: ' +
         errors.map((e) => e.name + ' (' + e.error + ')').join('; ')
       : null,
     cached_at: oldestCachedAt,
     cache_age_ms: maxCacheAgeMs,
     stale: anyStale
   };
 }

 async function testOltConnection(data) {
   const host = String(data.host || '').trim();
   const snmpPort = parseInt(data.snmp_port, 10) || 161;
   const snmpCommunity = String(data.snmp_community || 'public').trim();
   const brand = normalizeBrandKey(data.brand || 'auto');
   const telnetPort = parseInt(data.telnet_port, 10) || 23;
   const webUser = String(data.web_user || 'admin').trim();
   const webPassword = String(data.web_password || 'admin').trim();
   const enablePassword = data.enable_password ? String(data.enable_password).trim() : null;

   if (!host) {
     return { success: false, message: 'Host/IP OLT harus diisi.' };
   }

   const result = {
     success: false,
     host,
     snmp: { ok: false, error: null, uptime: null, sysDescr: null, sysObjectId: null, detectedBrand: null, detectedPonType: null, profile: null, ponType: null, onus: null },
     telnet: { ok: false, error: null },
     messages: []
   };

   // 1. Test SNMP v2c
   try {
     const session = snmp.createSession(host, snmpCommunity, {
       port: snmpPort,
       timeout: 3000,
       retries: 1,
       version: snmp.Version2c
     });

     const vbs = await new Promise((resolve) => {
       session.get([
         IDENTITY_OIDS.sysUpTime, IDENTITY_OIDS.sysDescr,
         IDENTITY_OIDS.sysObjectId, IDENTITY_OIDS.sysName,
       ], (err, res) => {
         if (err) resolve(null);
         else resolve(res);
       });
     });

     if (vbs && vbs[0] && !snmp.isVarbindError(vbs[0])) {
       result.snmp.ok = true;
       result.snmp.uptime = decodeUptime(vbs[0].value);
       const identityValue = (vb) => {
         if (!vb || snmp.isVarbindError(vb) || vb.value == null) return null;
         return Buffer.isBuffer(vb.value)
           ? vb.value.toString('utf8').replace(/\0/g, '').trim()
           : String(vb.value).trim();
       };
       const identity = detectOltIdentity({
         sysDescr: identityValue(vbs[1]),
         sysObjectId: identityValue(vbs[2]),
         sysName: identityValue(vbs[3]),
       });
       result.snmp.sysDescr = identity.sysDescr;
       result.snmp.sysObjectId = identity.sysObjectId;
       result.snmp.detectedBrand = identity.brand;
       result.snmp.detectedPonType = identity.pon_type;

       // Probe profil mengikuti urutan auto-detect identitas
       for (const p of orderProfilesForProbe(brand, identity)) {
         const ok = await probeOid(session, p.probe_oid);
         if (ok) {
           result.snmp.profile = p.name;
           result.snmp.ponType = p.pon_type || null;
           if (!result.snmp.detectedBrand) result.snmp.detectedBrand = p.__brandKey;
           try {
             const statusMap = await slowWalk(session, p.status_table, 500);
             result.snmp.onus = Object.keys(statusMap).length;
           } catch (e) {}
           break;
         }
       }
       const onuText = result.snmp.onus == null ? 'jumlah ONU tidak diketahui' : `${result.snmp.onus} ONU`;
       result.messages.push(`SNMP OK (Uptime: ${result.snmp.uptime}, Terdeteksi: ${(result.snmp.detectedBrand || 'tidak diketahui').toUpperCase()}${result.snmp.ponType ? ' ' + result.snmp.ponType : ''}, Profil: ${result.snmp.profile || 'Generik IF-MIB'}, ${onuText})`);
     } else {
       result.snmp.error = 'Tidak ada respon SNMP. Pastikan Service SNMP di OLT sudah Aktif dan IP/Community benar.';
     }
     try { session.close(); } catch (e) {}
   } catch (e) {
     result.snmp.error = e.message;
   }

   // 2. Test Telnet
   try {
     await telnetLoginAndRun(host, webUser, webPassword, ['show version'], {
       port: telnetPort,
       enablePassword
     });
     result.telnet.ok = true;
     result.messages.push('Telnet CLI OK (Login Berhasil)');
   } catch (e) {
     result.telnet.error = e.message;
   }

   result.success = result.snmp.ok || result.telnet.ok;
   result.message = result.messages.join(' | ') || (result.snmp.error || result.telnet.error || 'Gagal terhubung ke OLT');
   return result;
 }

 module.exports = {
  getAllOlts, getActiveOlts, getOltById, createOlt, updateOlt, deleteOlt, getOltStats, getAllOltsStats, testOltConnection, rebootOnu, renameOnu, authorizeOnu,
  configureOnuWan, configureZteWanViaGoApi, configureWanViaAcs, invalidateOltStats, maskSecret,
  // Untuk uji fixture SNMP dummy (scripts/test-olt-profiles.js)
  _internals: {
    BRAND_PROFILES, PROFILE_META, IDENTITY_OIDS,
    detectOltIdentity, orderProfilesForProbe, normalizeBrandKey,
    decodePowerDbm, buildOnuRecord, parseOnuIndex, telnetRowsToOnus,
    getOnlineValues, systemOidsForProfile,
    WEAK_RX_THRESHOLD_DBM, CRITICAL_RX_THRESHOLD_DBM, isWeakRx, countWeakRx,
    uplinkTrafficRates,
  },
};

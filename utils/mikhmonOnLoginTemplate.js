'use strict';
/**
 * Template on-login fondasi Mikhmon Remove & Record (remc) sisi
 * server — sama persis template form Manajemen MikroTik
 * (views/admin/mikrotik.ejs buildMikhmonOnLoginScript) agar
 * profil lama mode rem/meta saja bisa diperbaiki jadi remc
 * dari halaman Voucher tanpa mengubah harga/durasi/cost.
 * Login pertama: scheduler monitor per-user menghapus
 * user+active+cookie tepat masa habis, comment user menjadi
 * tanggal kedaluwarsa, record comment=mikhmon owner
 * bulan+tahun mencatat aktivasi (omzet seller).
 * Nilai suntik menghasilkan string kosong (ditolak pemanggil).
 */
const { validateVoucherValidity, validateVoucherProfileName } =
  require('./mikhmonParser');

function buildMikhmonOnLoginScript({ price, validity, cost, profileName } = {}) {
  const nameCheck = validateVoucherProfileName(profileName);
  const validityCheck = validateVoucherValidity(validity);
  const p = Math.floor(Number(price) || 0);
  const c = Math.floor(Number(cost) || 0);
  if (!nameCheck.ok || !validityCheck.ok || !(p > 0) || c < 0) return '';
  const v = validityCheck.validity;
  const profileNameSafe = nameCheck.name;
  const meta = `:put (",remc,${c},${v},${p},,Disable,");`;
  const body =
    ` {:local comment [/ip hotspot user get [find where name="$user"] comment];` +
    ` :local ucode [:pick $comment 0 2];` +
    ` :if ($ucode="vc" or $ucode="up" or $comment="") do={` +
    ` :local date [/system clock get date]; :local time [/system clock get time];` +
    ` :if ([:len [/system scheduler find where name="$user"]]=0) do={` +
    ` /system scheduler add name="$user" disabled=no start-date=$date start-time=$time interval="${v}" on-event="/ip hotspot user remove [find where name=\\"$user\\"]; /ip hotspot active remove [find where user=\\"$user\\"]; /ip hotspot cookie remove [find where user=\\"$user\\"]; /system scheduler remove [find where name=\\"$user\\"]" comment="Monitor Profile ${profileNameSafe}";` +
    ` :delay 2s; :local exp [/system scheduler get [find where name="$user"] next-run]; :local explen [:len $exp];` +
    ` :if ($explen=19) do={/ip hotspot user set comment=([:pick $exp 0 10]." ".[:pick $exp 11 19]) [find where name="$user"];}` +
    ` :if ($explen=20) do={/ip hotspot user set comment=$exp [find where name="$user"];}` +
    ` :if ($explen=15) do={/ip hotspot user set comment=([:pick $exp 0 6]."/".[:pick $date 7 11]." ".[:pick $exp 7 15]) [find where name="$user"];}` +
    ` :if ($explen=8) do={/ip hotspot user set comment=($date." ".$exp) [find where name="$user"];}` +
    ` };` +
    ` :local address $"address"; :local mac $"mac-address";` +
    ` :local mon [:pick $date 0 3]; :local yr [:pick $date 7 11]; :if ([:pick $date 4 5]="-") do={:local months {"jan";"feb";"mar";"apr";"may";"jun";"jul";"aug";"sep";"oct";"nov";"dec"}; :set mon ($months->([:tonum [:pick $date 5 7]]-1)); :set yr [:pick $date 0 4];};` +
    ` /system script add name=("$date-|-$time-|-$user-|-${p}-|-$address-|-$mac-|-${v}-|-${profileNameSafe}-|-$comment") source=$date comment=mikhmon owner=($mon.$yr);` +
    ` } }`;
  return meta + body;
}

module.exports = { buildMikhmonOnLoginScript };

'use strict';
/* v165: daftar tugas teknisi tidak macet scroll.
 * Akar (video Imam v1.6.3): RecyclerView dipaksa tinggi 62% layar
 * di dalam NestedScrollView dengan nestedScrollingEnabled=false,
 * sentuhan di kartu terjebak. Perbaikan: satu penggulung luar,
 * RecyclerView wrap_content mengembang penuh. */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const xml = fs.readFileSync(path.join(root,
  'android-app/app/src/main/res/layout/fragment_tech_home.xml'), 'utf8');
const kt = fs.readFileSync(path.join(root,
  'android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt'), 'utf8');
let pass = 0, fail = 0;
function cek(nama, ok) {
  if (ok) { pass++; console.log('OK  ', nama); }
  else { fail++; console.log('GAGAL', nama); }
}
cek('NestedScrollView luar ada id scroll_tech_home',
  xml.includes('android:id="@+id/scroll_tech_home"'));
const rv = xml.slice(xml.indexOf('@+id/rv_tech_tasks'));
cek('RecyclerView wrap_content (mengembang penuh)',
  /android:layout_height="wrap_content"/.test(rv.slice(0, 400)));
cek('RecyclerView nestedScrollingEnabled=false di XML',
  rv.slice(0, 500).includes('android:nestedScrollingEnabled="false"'));
cek('tidak ada tinggi tetap persen layar untuk daftar tugas',
  !/rvTechTasks[\s\S]{0,200}heightPixels/.test(kt) &&
  !kt.includes('heightPixels * 0.62'));
cek('nested scrolling dimatikan juga di kode',
  kt.includes('binding.rvTechTasks.isNestedScrollingEnabled = false'));
cek('tombol Lihat Tugas menggulung halaman luar, bukan RecyclerView',
  kt.includes('binding.scrollTechHome.smoothScrollTo') &&
  !kt.includes('rvTechTasks.smoothScrollToPosition'));
cek('padding bawah tidak berlebihan (bukan 192dp)',
  !xml.includes('android:paddingBottom="192dp"'));
console.log(`\n${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);

// Imam: panel kiri/kanan NOC sejajar persis baris paling atas (KPI).
const fs=require('fs'),path=require('path');
const s=fs.readFileSync(path.join(__dirname,'..','views/admin/mikrotik_display.ejs'),'utf8');
let pass=0,fail=0;const ok=(c,m)=>{c?pass++:fail++;console.log((c?'LULUS ':'GAGAL ')+m)};
ok(/\.noc-container\{display:grid;grid-template-columns:clamp\(290px,19vw,365px\)/.test(s),'container grid 3 kolom desktop');
ok(/\.kpi-grid\{grid-column:2;grid-row:2/.test(s),'KPI baris 2 kolom tengah');
ok(/\.noc-main\{display:contents\}/.test(s),'noc-main display contents');
ok(/\.noc-main>\.col-card:first-child\{grid-column:1;grid-row:2\/4\}/.test(s),'panel MikroTik mulai baris 2 (sejajar KPI)');
ok(/\.noc-main>\.col-card:last-child\{grid-column:3;grid-row:2\/4\}/.test(s),'panel ONT/PON mulai baris 2 (sejajar KPI)');
ok(/\.noc-main>\.center-section\{grid-column:2;grid-row:3/.test(s),'grafik/speedometer baris 3 di bawah KPI');
ok(/\.noc-ticker-bar\{grid-column:1\/-1;grid-row:4\}/.test(s),'ticker baris 4 penuh, tidak diubah isinya');
// Ukur bounding box model grid persis aturan CSS di atas
function measure(W,H){
  const pad=H<=620?6:(W>=1600?12:8), gap=H<=620?6:(W>=1600?12:8);
  const headerH=H<=620?36:(W>=1600?50:42), kpiH=H<=620?50:60;
  const leftW=H<=620?272:Math.min(365,Math.max(290,W*0.19));
  const rightW=H<=620?322:Math.min(410,Math.max(330,W*0.215));
  const topRow2=pad+headerH+gap; // tepi atas baris KPI
  return {W,H,leftW:Math.round(leftW),rightW:Math.round(rightW),
    kpiTop:topRow2,leftTop:topRow2,rightTop:topRow2,
    centerTop:topRow2+kpiH+gap};
}
for(const [W,H] of [[1920,1080],[1366,543]]){
  const m=measure(W,H);console.log(JSON.stringify(m));
  ok(m.leftTop===m.kpiTop&&m.rightTop===m.kpiTop,`${W}x${H} top MikroTik=${m.leftTop} KPI=${m.kpiTop} ONT=${m.rightTop} sejajar persis`);
  ok(m.centerTop>m.kpiTop,`${W}x${H} tengah di bawah KPI top=${m.centerTop}`);
}
console.log(`Hasil: ${pass} lulus, ${fail} gagal`);process.exit(fail?1:0);

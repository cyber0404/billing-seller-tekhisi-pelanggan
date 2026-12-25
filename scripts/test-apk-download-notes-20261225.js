const fs=require('fs');let n=0;const ok=(c,m)=>{if(!c)throw Error(m);n++;console.log('ok',m)};
const app=fs.readFileSync('app-customer.js','utf8'),api=fs.readFileSync('routes/customerAPI.js','utf8'),kt=fs.readFileSync('android-app/app/src/sideload/java/net/gobes/billing/util/AppUpdateHelper.kt','utf8'),av=JSON.parse(fs.readFileSync('public/app-version.json','utf8'));
ok(app.includes("'/downloads/:apkFile', '/apk/:apkFile'")&&app.includes('serveBillingApk(req, res)'),'route berversi+alias merakit chunk');
ok(av.data.releaseNotes.length<=280&&!/audit\d+/.test(av.data.releaseNotes),'notes ringkas tanpa audit');
ok(api.includes('slice(0, 280)'),'API cap notes');
ok(kt.includes('take(280)')&&kt.includes('ScrollView'),'dialog scroll+cap');
console.log(n+' lulus');

/**
 * Eski sürüm kapısı (S17-A). Eski derleme belge metni, oran ve UYAP onaylarını bilmez; verisini istekten alan belge ve faiz uçları veritabanına
 * hiç sormadığı için mali kilit (1-mali-kilit.sql) onları durduramaz. Bu dosya eski derlemenin ÖNÜNE yüklenir; eski derleme değişmez.
 *
 *   Açma    : node -r <bu dosya> dist/main.js       (PM2 / servis: node_args)
 *   Denetim : node <bu dosya> --denetle http://127.0.0.1:<port>     çıkış kodu 0 değilse eski sürüm hemen KAPATILIR
 *
 * Yalnız listedeki okuma yolları ve oturum açma geçer; listede olmayan her şey, bütün yazmalar dahil, 503 alır. Zamanlanmış işler de kapanır.
 */
'use strict';
const http = require('node:http');
const https = require('node:https');

const KOD = 'ESKI_SURUM_KAPALI';
const OKUMA = new Set(['auth', 'users', 'tasks', 'calendar', 'clients', 'debtors', 'staff', 'lawyers', 'office', 'execution-offices', 'lookups']);
// Dosya indirme, dışa aktarma ve mali alt yollar izinli kökün altında da kapalıdır.
const KAPALI_PARCA = /^(accounting|balance|statements?|export|excel|pdf|word|udf|xml|download|documents?|smtp.*)$/;

/// <remarks>
/// Çağrıldığı yerler:
/// - kur() → sunucuya gelen her istek
/// - eski-surum-kapisi.spec.ts
/// </remarks>
function izinli(method, url) {
  const yol = String(url ?? '').split('?')[0].toLowerCase();
  // Kodlanmış, çift bölülü ya da göreli yol eski yönlendiricide başka uca düşebilir: kapalı.
  if (!/^\/api\/[a-z0-9_\-/]+$/.test(yol) || yol.includes('//')) return false;
  const parca = yol.split('/').filter(Boolean).slice(1);
  if (method === 'OPTIONS') return true;
  if (method === 'POST') return parca.join('/') === 'auth/login';
  if (method !== 'GET' && method !== 'HEAD') return false;
  return OKUMA.has(parca[0]) && !parca.some((p) => KAPALI_PARCA.test(p));
}

/// <remarks>
/// Çağrıldığı yerler:
/// - eski derleme `node -r` ile açılırken (dosyanın sonu)
/// - eski-surum-kapisi.spec.ts
/// </remarks>
function kur() {
  process.env.HUKUK_INTERACTIVE_ONLY = '1';
  for (const Sunucu of [http.Server, https.Server]) {
    const emit = Sunucu.prototype.emit;
    Sunucu.prototype.emit = function (olay, istek, yanit) {
      if (olay === 'upgrade') { yanit.destroy(); return true; }
      if (!['request', 'checkContinue', 'checkExpectation'].includes(olay) || izinli(istek.method, istek.url)) return emit.apply(this, arguments);
      istek.resume();
      yanit.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      yanit.end(JSON.stringify({ statusCode: 503, code: KOD, message: 'Bu işlem geri dönüş sürümünde kapalıdır. Yeni sürüm açılınca yapılabilir.' }));
      return true;
    };
  }
}

const YOKLAMA = [
  ['POST', '/api/template-engine/odeme-emri'], ['POST', '/api/template-engine/takip-talebi/pdf'], ['GET', '/api/template-engine/odeme-emri/case/x'],
  ['GET', '/api/uyap/xml/case/x'], ['POST', '/api/uyap-export/batch'], ['GET', '/api/documents/case/x/payment-order'],
  ['POST', '/api/interest-engine/preview'], ['POST', '/api/interest-engine/calculate'], ['POST', '/api/fee-engine/calculate-interest'],
  ['POST', '/api/pdf/generate'], ['GET', '/api/cases'], ['POST', '/api/tasks'],
];

/// <remarks>
/// Çağrıldığı yerler:
/// - bu dosya `--denetle` ile çalıştırılınca
/// - eski-surum-kapisi.spec.ts
/// </remarks>
async function denetle(taban) {
  const acik = [];
  for (const [method, yol] of YOKLAMA) {
    const yanit = await fetch(new URL(yol, taban), { method });
    const govde = await yanit.json().catch(() => null);
    if (yanit.status !== 503 || govde?.code !== KOD) acik.push(`${method} ${yol} → ${yanit.status}`);
  }
  // Kapı kurulu olsa da arkasında uygulama yoksa ölçüm anlamsızdır: izinli yol oturumsuz 401 vermeli.
  const canli = (await fetch(new URL('/api/tasks', taban))).status;
  if (canli !== 401) acik.push(`GET /api/tasks oturumsuz 401 yerine ${canli}`);
  return acik;
}

module.exports = { izinli, kur, denetle, KOD, YOKLAMA };

if (require.main === module) {
  if (process.argv[2] !== '--denetle' || !process.argv[3]) {
    console.error('Kullanım: node -r <bu dosya> dist/main.js   ya da   node <bu dosya> --denetle http://127.0.0.1:<port>');
    process.exit(2);
  }
  denetle(process.argv[3]).then((acik) => {
    if (acik.length) console.error('KAPI YOK YA DA EKSİK. Eski sürümü hemen KAPATIN:\n' + acik.join('\n'));
    else console.log('KAPI DENETİMİ GEÇTİ.');
    process.exitCode = acik.length ? 1 : 0;
  }, (hata) => { console.error('Denetlenemedi, eski sürümü KAPATIN: ' + hata.message); process.exitCode = 1; });
} else if (!process.env.JEST_WORKER_ID) {
  kur();
}

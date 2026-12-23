#!/usr/bin/env node
'use strict';
/**
 * Yayın kontrol listesi: Redis (K-EK-15).
 *
 * Redis yokken müvekkil bilgi formu açılmaz (503); bu yüzden Redis yayının ön koşuludur.
 *
 * 1. Yayından önce, sürümün derlenmiş `apps/api` dizininde ve API ile aynı ortamda çalıştırın:
 *      node --env-file=.env scripts/release-check-redis.cjs
 *    "GEÇTİ" ve çıkış kodu 0 alınmadan yayına geçilmez.
 * 2. API başladıktan sonra günlüğünde PUBLIC_INTAKE_REDIS_DOWN satırı olmamalı. API aynı denetimi 30 saniyede bir yineler.
 *
 * API'nin kendi ayarı ve kendi denetimi kullanılır. Adres ve parola yazdırılmaz; yazılan anahtarlar bir saniyede silinir.
 */
const { resolve } = require('node:path');

const { isPublicIntakeRedisReady } = require(
  resolve('dist/apps/api/src/modules/client-intake-public/public-intake-rate-limit.store.js'),
);

isPublicIntakeRedisReady().then((ready) => {
  console.log(
    ready
      ? 'GEÇTİ: Redis çalışıyor; müvekkil bilgi formu açılabilir.'
      : 'GEÇMEDİ: Redis kullanılamıyor; müvekkiller bilgi formunu açamaz. Redis servisini ve PUBLIC_INTAKE_REDIS_URL / REDIS_URL ayarını denetleyip yeniden çalıştırın.',
  );
  process.exitCode = ready ? 0 : 1;
});

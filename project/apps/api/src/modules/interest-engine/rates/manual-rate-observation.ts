/**
 * TCMB veri servisi çalışmadığında resmî sayfadan ELLE doğrulanan gözlemin dosya biçimi ve denetimi (saf; ağ ve veritabanı yok).
 *
 * Depodaki tarihçe değişmez; dosya yalnız ondan SONRAKİ TCMB değişikliklerini ve yeni TTK m.1530 yıllarını ekler. Dosya örneği:
 * {
 *   "sayfa": { "adres": "https://www.tcmb.gov.tr/...", "sha256": "<sayfanın özeti>", "gorulmeTarihi": "2027-01-11" },
 *   "gorulenSonGun": "2027-01-11",
 *   "degisiklikler": [{ "yururluk": "2027-01-01", "reeskont": 36.75, "avans": 37.75, "resmiGazete": { "tarih": "2027-01-01", "sayi": "00000" } }],
 *   "ttk1530": [{ "yil": 2027, "oran": 40, "asgariGiderim": 1000, "adres": "https://www.resmigazete.gov.tr/...", "resmiGazete": { "tarih": "2027-01-02", "sayi": "00000" } }]
 * }
 * (Örnekteki sayılar yer tutucudur.) Yılbaşı adayı `gorulenSonGun` 31 Aralık ya da sonrasıysa oluşur; oran sonradan geriye dönük
 * düzeltilirse yeni aday hazırlanıp onaylanır.
 *
 * <remarks>Çağrıldığı yer: scripts/seed-interest-rates.ts --gozlem-dosyasi.</remarks>
 */
import type { TcmbRateChange } from './derive-3095-rates';
import type { Ttk1530YearRate } from './ttk-1530-rate-table';
import type { RateObservations } from './verified-rate-catalog';

const isDay = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
const isPercent = (value: unknown): value is number => typeof value === 'number' && value > 0 && value < 100;
const hostIs = (value: unknown, host: string): boolean => {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' && (url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
};

export class ManualObservationError extends Error {
  constructor(message: string) {
    super(`Gözlem dosyası kabul edilmedi: ${message}`);
    this.name = 'ManualObservationError';
  }
}

export function applyManualObservation(base: RateObservations, input: unknown, today: string): RateObservations {
  const need = (ok: unknown, message: string): void => { if (!ok) throw new ManualObservationError(message); };
  const gazetteOf = (value: any): readonly [string, string] => {
    need(isDay(value?.tarih) && value.tarih <= today && /\d/.test(String(value?.sayi ?? '')), 'her satırda Resmî Gazete tarihi ve sayısı gerekir.');
    return [value.tarih, String(value.sayi)];
  };
  const file = input as any;
  const page = file?.sayfa;
  need(page && hostIs(page.adres, 'tcmb.gov.tr'), 'görülen TCMB sayfasının adresi gerekir.');
  need(/^[0-9a-f]{64}$/.test(page.sha256 ?? ''), 'sayfanın SHA-256 özeti gerekir.');
  need(isDay(page.gorulmeTarihi) && page.gorulmeTarihi <= today, 'görülme tarihi bugünden ileri olamaz.');
  need(isDay(file.gorulenSonGun) && file.gorulenSonGun <= page.gorulmeTarihi, 'görülen son gün, sayfanın görüldüğü günden ileri olamaz.');
  need(file.gorulenSonGun >= base.history.observedThrough, 'görülen son gün, depodaki tarihçeden eski.');

  let last = base.history.changes[base.history.changes.length - 1]?.from ?? '';
  const changes = (file.degisiklikler ?? []).map((row: any): TcmbRateChange => {
    need(isDay(row?.yururluk) && row.yururluk > last && row.yururluk <= file.gorulenSonGun, 'değişiklikler depodaki son değişiklikten sonra ve tarih sırasıyla olmalı.');
    // Depodaki gözlem bu günü zaten kapsıyordu: yeni satır eski bir türetmeyi değiştirirdi
    need(row.yururluk > base.history.observedThrough, `${row.yururluk} günü depodaki tarihçede zaten görülmüş; geriye dönük düzeltme önce tarihçeye işlenmeli.`);
    need(isPercent(row.reeskont) && isPercent(row.avans), 'reeskont ve avans oranı yüzde olarak gerekir.');
    last = row.yururluk;
    return { from: row.yururluk, reeskont: row.reeskont, avans: row.avans, gazette: gazetteOf(row.resmiGazete) };
  });

  let lastYear = base.ttk1530[base.ttk1530.length - 1]?.year ?? 0;
  const years = (file.ttk1530 ?? []).map((row: any): Ttk1530YearRate => {
    need(Number.isInteger(row?.yil) && row.yil === lastYear + 1 && `${row.yil}-01-01` <= today, 'TTK m.1530 yılları sırayla ve yıl başladıktan sonra eklenir.');
    need(isPercent(row.oran), 'TTK m.1530 oranı yüzde olarak gerekir.');
    need(typeof row.asgariGiderim === 'number' && row.asgariGiderim > 0, 'TTK m.1530 asgari giderim tutarı TL olarak gerekir.');
    need(hostIs(row.adres, 'resmigazete.gov.tr'), 'TTK m.1530 tebliğinin Resmî Gazete adresi gerekir.');
    lastYear = row.yil;
    return { year: row.yil, percent: row.oran, minimumRecovery: row.asgariGiderim, gazette: gazetteOf(row.resmiGazete), url: row.adres };
  });

  return {
    history: { observedThrough: file.gorulenSonGun, changes: [...base.history.changes, ...changes] },
    historyVerifiedAt: page.gorulmeTarihi,
    ttk1530: [...base.ttk1530, ...years],
    ttk1530VerifiedAt: years.length > 0 ? page.gorulmeTarihi : base.ttk1530VerifiedAt,
  };
}

/**
 * CodeQL js/polynomial-redos (#33–#46): kural tabanlı OCR kalıpları doğrusal sürede, ESKİ ifadelerle aynı sonucu verir.
 * Aşağıdaki `ESKI` ifadeleri değişiklikten önceki kaynağın aynısıdır ve yalnız karşılaştırma içindir.
 */

// ocr.service içe aktarması pdf-poppler'i yükler (win32/darwin dışında süreci kapatır); bu spec dönüşüm yapmaz.
jest.mock('pdf-poppler', () => ({
  convert: async () => { throw new Error('pdf-poppler is stubbed in unit tests'); },
}));

import { OcrService } from '../ocr.service';
import {
  BAR_NUMBER_PATTERN, COUNTERPARTY_PATTERN, DEBT_AMOUNT_PATTERN, EXTERNAL_AMOUNT_PATTERN, EXTERNAL_CASE_NO_PATTERN,
  VKN_PATTERN, YEVMIYE_PATTERN, findCompanyName, findEnforcementOffice, findLawyerNames, findNotaryNumber,
} from '../ocr-text-patterns';

const ESKI = {
  vkn: /vergi\s*(?:no|numarası|kimlik)\s*[:\s]*(\d{10})/i,
  yevmiye: /yevmiye\s*(?:no|numarası)?\s*[:\s]*(\d+)/i,
  baro: /(?:baro\s*(?:sicil)?\s*(?:no|numarası)?)\s*[:\s]*(\d+)/i,
  borcTutar: /(?:toplam|tutar|bedel|miktar)\s*[:\s]*([0-9.,]+)\s*(?:tl|₺|türk lirası)/i,
  disDosyaNo: /(?:Dosya\s*(?:No|Numarası)?|Esas\s*No)\s*[:\s]*(\d{4}\/\d+)/i,
  disTutar: /(?:toplam|alacak|tutar|borç)\s*[:\s]*([\d.,]+)\s*(?:TL|TRY|₺|USD|\$|EUR|€)/i,
  karsiTaraf: /(?:borçlu|davalı)\s*[:\s]*([A-ZĞÜŞİÖÇ][a-zğüşıöç]+(?:\s+[A-ZĞÜŞİÖÇ][a-zğüşıöç]+)*)/i,
  noter: /(\d+)\.\s*noter/i,
  sirket: /([A-ZĞÜŞİÖÇ][A-ZĞÜŞİÖÇa-zğüşıöç\s]+(?:A\.?Ş\.?|LTD\.?\s*ŞTİ\.?|ANONİM\s*ŞİRKETİ|LİMİTED\s*ŞİRKETİ))/i,
  icraSayili: /(\d+)\.\s*İcra\s*(?:Dairesi|Müdürlüğü)/i,
  icraAdli: /([\wğüşıöçĞÜŞİÖÇ\s]+)\s*İcra\s*(?:Dairesi|Müdürlüğü)/i,
};
const eskiAvukatlar = (text: string): string[] =>
  Array.from(text.matchAll(/(?:av\.|avukat)\s*([A-ZĞÜŞİÖÇ][a-zğüşıöç]+\s+[A-ZĞÜŞİÖÇ][a-zğüşıöç]+)/gi), (m) => m[1]);

const ifadeCiftleri: Array<[string, RegExp, RegExp]> = [
  ['VKN', ESKI.vkn, VKN_PATTERN], ['yevmiye', ESKI.yevmiye, YEVMIYE_PATTERN], ['baro sicil', ESKI.baro, BAR_NUMBER_PATTERN],
  ['borç tutarı', ESKI.borcTutar, DEBT_AMOUNT_PATTERN], ['dış dosya no', ESKI.disDosyaNo, EXTERNAL_CASE_NO_PATTERN],
  ['dış dosya tutarı', ESKI.disTutar, EXTERNAL_AMOUNT_PATTERN], ['karşı taraf', ESKI.karsiTaraf, COUNTERPARTY_PATTERN],
];
const aramalar: Array<[string, (t: string) => unknown, (t: string) => unknown]> = [
  ['noter', (t) => t.match(ESKI.noter)?.[1], findNotaryNumber],
  ['şirket', (t) => t.match(ESKI.sirket)?.[1], findCompanyName],
  ['icra dairesi', (t) => (t.match(ESKI.icraSayili) || t.match(ESKI.icraAdli))?.[0], findEnforcementOffice],
  ['avukat', eskiAvukatlar, findLawyerNames],
];

// Sabit tohumlu üreteç: her koşuda aynı metinler.
const uretec = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const PARCALAR = [
  'vergi', 'Vergi', 'no', 'NO', 'numarası', 'kimlik', '1234567890', '12', '7', '2026/15', '1.250,50', ':', ' ', '  ', '\n', '\t', '.', ',', '-',
  'yevmiye', 'baro', 'Baro', 'sicil', 'toplam', 'tutar', 'bedel', 'alacak', 'borç', 'TL', '₺', 'türk lirası', 'USD', '$', '€', 'EUR',
  'Dosya', 'Esas', 'No', 'borçlu', 'davalı', 'Örnek', 'İnci', 'ışık', 'Çınar', 'a', 'A', 'i', 'ı', 'İ', 'noter', 'Noter', 'NOTER',
  'A.Ş.', 'AŞ', 'a.ş', 'LTD.', 'LTD', 'ŞTİ.', 'şti', 'ANONİM', 'ŞİRKETİ', 'LİMİTED', 'Ticaret', 'İcra', 'icra', 'Dairesi', 'Müdürlüğü',
  'av.', 'Av.', 'avukat', 'Avukat', 'avukata', '_', '9', 'vergi no', 'vergi kimlik no: 1234567890', '3. Noter', '5.İcra Dairesi', '. noter',
];

describe('OCR metin kalıpları — eski sonuçlarla eşitlik', () => {
  const rastgele = uretec(20261224);
  const metinler = Array.from({ length: 60_000 }, () => {
    const n = 1 + Math.floor(rastgele() * 14);
    const bosluk = rastgele() < 0.5 ? ' ' : '';
    return Array.from({ length: n }, () => PARCALAR[Math.floor(rastgele() * PARCALAR.length)]).join(bosluk);
  });

  it.each(ifadeCiftleri)('%s: 60.000 metinde tam eşleşme ve yakalanan değer aynıdır', (_ad, eski, yeni) => {
    let eslesen = 0;
    for (const metin of metinler) {
      const once = metin.match(eski);
      const sonra = metin.match(yeni);
      if (once) eslesen++;
      if (once?.index !== sonra?.index || once?.[0] !== sonra?.[0] || once?.[1] !== sonra?.[1]) {
        throw new Error(`Fark: ${JSON.stringify(metin)} ${JSON.stringify(once)} ${JSON.stringify(sonra)}`);
      }
    }
    expect(eslesen).toBeGreaterThan(20); // karşılaştırma boş değil
  });

  it.each(aramalar)('%s: 60.000 metinde bulunan değer aynıdır', (_ad, eski, yeni) => {
    let eslesen = 0;
    for (const metin of metinler) {
      const once = eski(metin);
      const sonra = yeni(metin);
      if (Array.isArray(once) ? once.length : once) eslesen++;
      if (JSON.stringify(once) !== JSON.stringify(sonra)) {
        throw new Error(`Fark: ${JSON.stringify(metin)} ${JSON.stringify(once)} ${JSON.stringify(sonra)}`);
      }
    }
    expect(eslesen).toBeGreaterThan(20);
  });
});

describe('OCR kural yolu — uzun ve tekrarlı metin sunucuyu bekletmez', () => {
  const servis = new OcrService({ get: () => undefined } as never) as unknown as Record<string, (text: string) => unknown>;
  // Boylar eski ifadelerin bir saniyeyi aştığı boylardır (500 boşluk "baro" araması için 8 sn sürüyordu).
  const kotuMetinler: Array<[string, string]> = [
    ['rakam dizisi', '0'.repeat(50_000)],
    ['harf dizisi + unvan başı', 'a'.repeat(50_000) + ' LTD İcra'],
    ['av.a + avukata', 'av.a' + 'avukata'.repeat(20_000)],
    ['avukat dizisi + boşluk', 'avukat'.repeat(5_000) + ' '.repeat(50_000)],
    ['vergi no + boşluk', 'vergi no' + '\t'.repeat(50_000)],
    ['yevmiye + boşluk', 'yevmiye' + '\t'.repeat(2_000)],
    ['baro + boşluk', 'baro' + '\t'.repeat(300)],
    ['dosya + boşluk', 'dosya' + '\t'.repeat(2_000)],
    ['borçlu tutar + boşluk', 'borçlu tutar' + '\t'.repeat(50_000)],
  ];

  it.each(kotuMetinler)('%s', (_ad, metin) => {
    for (const yontem of ['parsePoaWithRules', 'parseDebtDocumentWithRules', 'parseExternalCaseWithRules']) {
      const basla = process.hrtime.bigint();
      servis[yontem](metin);
      const ms = Number(process.hrtime.bigint() - basla) / 1e6;
      if (ms > 1_000) throw new Error(`${yontem} ${Math.round(ms)} ms sürdü`);
    }
  });
});

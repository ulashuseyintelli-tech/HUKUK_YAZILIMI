/**
 * Avukat onayı isteyen belge metinlerinin kaydı (owner kararları 31.12.2026, sorular 6-B, 11, 12-A, 19-A, 43). SAF.
 *
 * Belge bu metinleri yalnız buradan basar. Özet, basılan parçaların tamamından hesaplanır: tek harf değişse önceki onay geçmez.
 * Metni değiştiren `version`'ı da artırır; eski sürüm onay geçmişinde kalır. Onayın kendisi veritabanındadır (`DocumentTextApproval`).
 */
import { createHash } from 'node:crypto';
import { isEnforcementLetterKey } from './enforcement-letter-texts';
import { OFFICIAL_TEXT_VERSIONS, officialText, officialTextTitle, type OfficialTextKey } from './official-notice-texts';

/** Faiz ve alacak cümleleri; parçaları aşağıdadır. */
const WRITTEN_TEXT_KEYS = [
  'FAIZ_KARMA',
  'FAIZ_VADELERI_FARKLI',
  'FAIZ_KALEM_KALEM',
  'FAIZ_BITIS_GUNU',
  'FAIZ_DONEMLI_ORAN',
  'FAIZ_ORAN_DONEMLERI',
  'FAIZ_TEK_ORAN',
  'DOVIZ_TL_IKI_DONEM',
  'ISLEMIS_FAIZ',
  'TASLAK_ISLEMIS_FAIZ',
  'CEK_TAZMINATI_SORUMLUSU',
] as const;
export type WrittenTextKey = (typeof WRITTEN_TEXT_KEYS)[number];
export type DocumentTextKey = WrittenTextKey | OfficialTextKey;

/** Onay isteyen bütün metinler: yukarıdaki cümleler ile ödeme emri, icra emri ve 89 ihbarnamelerinin yasal ihtarları, haciz ve satış belgeleri (S44-A). */
export const DOCUMENT_TEXT_KEYS: readonly DocumentTextKey[] = [...WRITTEN_TEXT_KEYS, ...(Object.keys(OFFICIAL_TEXT_VERSIONS) as OfficialTextKey[])];
export const isOfficialTextKey = (key: DocumentTextKey): key is OfficialTextKey => key in OFFICIAL_TEXT_VERSIONS;

interface ApprovableText {
  readonly version: string;
  readonly title: string;
  /** Metnin ne zaman basıldığı; onay ekranında gösterilir. */
  readonly usedWhen: string;
  readonly basis: string;
  /** Metin onaysızken belge onsuz da doğruysa belge durmaz; yalnız bu açıklama yazılmaz. */
  readonly explanationOnly?: true;
}
interface DocumentTextDefinition extends ApprovableText {
  readonly parts: Readonly<Record<string, string>>;
}

const define = <T extends Record<WrittenTextKey, DocumentTextDefinition>>(texts: T): T => texts;

export const DOCUMENT_TEXTS = define({
  FAIZ_KARMA: {
    version: '2026-12-31.1',
    title: 'Faizli ve faizsiz kalem birlikte',
    usedWhen: 'Dosyada faiz istenen ve istenmeyen kalemler birlikteyse ya da yan alacağa da aynı faiz isteniyorsa',
    basis: 'Soru 11 (önceki: 53-A)',
    parts: {
      costs: 'icra gideri ve vek.ücr. ile',
      costsWithPenalty: 'icra gideri, vek.ücr. ve %10 çek tazminatı ile',
      demand: '{giderler} tahsili{devam}; yalnız {tutar} tutarındaki kısmına ({kalemler}) {baslangic} tarihinden itibaren {oran} faiz işletilmesi talebidir.',
      rest: ' Kalan {tutar} ({kalemler}) için faiz istenmemektedir.',
    },
  },
  FAIZ_VADELERI_FARKLI: {
    version: '2026-12-31.1',
    title: 'Faizi farklı günlerde başlayan kalemler',
    usedWhen: 'Aynı tür ve orandaki kalemlerin faizi takipten sonra farklı günlerde başlıyorsa',
    basis: 'Soru 43',
    parts: { start: '{tutar} için {baslangic}', separator: ', ' },
  },
  FAIZ_KALEM_KALEM: {
    version: '2026-12-31.1',
    title: 'Faizin kalem kalem yazılması',
    usedWhen: 'Kalemlerin faiz türü ya da oranı birbirinden farklıysa',
    basis: 'Soru 19-A',
    parts: {
      clause: ' ve aşağıda kalem kalem yazılı faizi',
      intro: ' Faiz istemi:',
      line: ' {sira}) {tutar} ({kalem}) için {baslangic} tarihinden itibaren {oran} faiz',
      separator: ';',
      end: '.',
      tlLabel: '{kalem}, Türk Lirası karşılığı',
      without: ' {liste} için faiz istenmemektedir.',
      withoutItem: '{tutar} ({kalem})',
    },
  },
  FAIZ_BITIS_GUNU: {
    version: '2027-01-01.2',
    title: 'Faizi belirli bir günde biten kalem',
    usedWhen: 'Kalemin kayıtlı faiz bitiş günü varsa',
    basis: 'Soru 19-A',
    parts: {
      line: ' {sira}) {tutar} ({kalem}) için {baslangic} tarihinden {bitis} tarihine kadar (bu gün hariç) {oran} faiz',
      ended: ' {sira}) {tutar} ({kalem}) için {bitis} tarihinden itibaren (bu gün dahil) faiz istenmemektedir',
      accrued: ' Faizi takip gününden önce biten alacağın işlemiş faizinde uygulanan oran: {liste}.',
      accruedItem: '{tutar} ({kalem}) için {donemler}',
      accruedPeriod: '{gun} - {bitis} arasında (son gün hariç) yıllık %{oran}',
      separator: ', ',
      itemSeparator: '; ',
    },
  },
  FAIZ_DONEMLI_ORAN: {
    version: '2026-12-31.1',
    title: 'Sözleşme oranı takipten sonra değişen kalem',
    usedWhen: 'Kalemin sözleşme oranı takipten sonraki dönemlerde değişiyorsa',
    basis: 'Soru 19-A',
    parts: { rate: 'YILLIK {donemler} ({tur})', period: '{gun} gününden itibaren %{oran}', separator: ', ' },
  },
  FAIZ_ORAN_DONEMLERI: {
    version: '2026-12-31.1',
    title: 'İşlemiş faizin dönemsel oranları',
    usedWhen: 'Takip gününe kadar oran değiştiyse işlemiş faizin hangi oranlarla hesaplandığını açıklar',
    basis: 'Soru 19-A',
    explanationOnly: true,
    parts: {
      statement: ' Takip gününe kadar işlemiş faiz şu yıllık oranlarla hesaplanmıştır: {liste}.',
      item: '{tutar} ({kalem}) için {donemler}',
      period: '{gun} gününden itibaren %{oran}',
      separator: ', ',
      itemSeparator: '; ',
    },
  },
  FAIZ_TEK_ORAN: {
    version: '2027-01-01.1',
    title: 'İşlemiş faizin değişmeyen oranı',
    usedWhen: 'Takip gününe kadar oran değişmediyse işlemiş faizin hangi oranla hesaplandığını açıklar; oran doğrulanmış oran kaydından geliyorsa yazılır',
    basis: 'Soru 19-A',
    explanationOnly: true,
    parts: {
      statement: ' Takip gününe kadar oranı değişmeyen işlemiş faizin yıllık oranı: {liste}.',
      item: '{tutar} ({kalem}) için {donemler}',
      period: '{gun} gününden itibaren %{oran}',
      separator: ', ',
      itemSeparator: '; ',
    },
  },
  DOVIZ_TL_IKI_DONEM: {
    version: '2027-01-01.1',
    title: 'Takipte Türk Lirasına çevrilen döviz alacağının iki faiz dönemi',
    usedWhen: 'Takip günü kuruyla çevrilen alacağın faizi takipten önce başlıyorsa',
    basis: 'Soru 6-B',
    parts: {
      row: 'İşlemiş döviz faizi ({baslangic} - {takip})',
      statement:
        ' Takip gününe kadar işlemiş {tutar} döviz faizi ({liste}) ayrı alacak kalemi olarak yazılmış ve asıl alacakla birlikte takip günündeki kurla Türk Lirasına çevrilmiştir. Takip gününden sonra döviz faizi istenmemekte; yalnız asıl alacağın Türk Lirası karşılığına yukarıda yazılı faiz istenmektedir.',
      item: '{anapara} asıl alacak için {donemler}',
      period: '{gun} gününden itibaren yıllık %{oran}',
      separator: ', ',
      itemSeparator: '; ',
    },
  },
  ISLEMIS_FAIZ: {
    version: '2026-12-31.1',
    title: 'İşlemiş faiz satırı',
    usedWhen: 'Faiz takip gününden önce başlıyorsa, takip gününe kadar işlemiş faiz ayrı alacak satırı olarak yazılır',
    basis: 'Soru 13-A',
    parts: { row: 'İşlemiş faiz ({baslangic} - {bitis})' },
  },
  TASLAK_ISLEMIS_FAIZ: {
    version: '2026-12-31.1',
    title: 'Taslakta işlemiş faiz notu',
    usedWhen: 'Kaydedilmemiş takip talebi taslağında faiz vadeden isteniyorsa',
    basis: 'Soru 13-A',
    parts: { note: 'Taslakta vadeden takip gününe kadar işlemiş faizin tutarı yoktur; dosya kaydedilince belgeye ayrı alacak kalemi olarak yazılır.' },
  },
  CEK_TAZMINATI_SORUMLUSU: {
    version: '2026-12-31.1',
    title: 'Çek tazminatının kimden istendiği',
    usedWhen: 'Çek tazminatı istenen dosyada çeki düzenleyen ile onun avalisti dışında bir borçlu da (ciranta, kefil, müşterek borçlu, lehdar ya da düzenleyen olduğu belirlenemeyen borçlu) takip ediliyorsa; takip talebi ve ödeme emrinde',
    basis: 'TTK m. 783/3, 810, 702/1 ve 818/1-g; Yargıtay 12. HD, 2022/10853 E., 2023/3478 K.',
    parts: { note: 'Çek tazminatı yalnız çeki düzenleyen (keşideci) ile onun lehine aval veren borçludan istenmektedir; öteki borçlulardan istenmemektedir.' },
  },
});

/// <remarks>Çağrıldığı yerler: isTextApproved(), DocumentTextApprovalService (liste ve karar), textPendingError(), pendingTexts().</remarks>
export function documentText(key: DocumentTextKey): ApprovableText {
  if (!isOfficialTextKey(key)) return DOCUMENT_TEXTS[key];
  const { version, basis } = OFFICIAL_TEXT_VERSIONS[key];
  if (isEnforcementLetterKey(key)) return { version, basis, title: officialTextTitle(key), usedWhen: 'Belgenin sabit metni; { } içindeki yerler dosyadan doldurulur. Belge bu metin onaylanmadan yalnız taslak olarak görülebilir' };
  return { version, basis, title: officialTextTitle(key), usedWhen: 'Bu belgenin borçluya ya da üçüncü kişiye bildirdiği yasal süre ve sonuçlar; belge bu metin onaylanmadan hiçbir biçimde alınamaz' };
}

/** Metnin değişmez kimliği: parçaların adı ve harfi harfine içeriği. */
/// <remarks>Çağrıldığı yerler: isTextApproved(), DocumentTextApprovalService, TemplateEngineService.generateDataHash().</remarks>
export function documentTextDigest(key: DocumentTextKey): string {
  if (isOfficialTextKey(key)) return createHash('sha256').update(JSON.stringify([key, officialText(key)])).digest('hex');
  const parts = Object.entries(DOCUMENT_TEXTS[key].parts).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash('sha256').update(JSON.stringify([key, parts])).digest('hex');
}

/** `{ad}` yerlerini doldurur; karşılığı olmayan yer kalırsa belge basılmaz. */
export function fillText(template: string, values: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    if (values[name] === undefined) throw new Error(`Belge metninde karşılığı olmayan yer: ${name}`);
    return String(values[name]);
  });
}

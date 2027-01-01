import type { NoticePart } from './payment-order-notice';
import { templateTotalsBucket } from './template-case-classification';

/**
 * Haciz müzekkeresi (banka, araç, taşınmaz), satış talebi ve alacak haczi talebinin sabit metni. SAF.
 *
 * Belge, onay ekranı ve sürüm özeti aynı satırları okur; belgede yazan söz ayrıca bir yerde tutulmaz. `{...}` yerleri dosyadan dolar,
 * `*...*` arası kalın basılır.
 */
export type EnforcementLetterKey = 'HACIZ_BANKA' | 'HACIZ_ARAC' | 'HACIZ_TASINMAZ' | 'SATIS_TALEBI' | 'ALACAK_HACZI_TALEBI';
export type SeizureTarget = 'BANK' | 'VEHICLE' | 'PROPERTY' | 'SALARY';

const CLOSING = 'Gereğini saygılarımla arz ederim.';

const seizure = (request: string, amount = '{tutar}') => ({
  title: 'HACİZ MÜZEKKERESİ',
  intro: 'Dairemizin yukarıda numarası yazılı dosyasından alacaklı {alacaklı} tarafından borçlu {borçlu} aleyhine başlatılan icra takibinde;',
  request: `Borçlunun ${amount} tutarındaki borcundan dolayı ${request} rica olunur.`,
});

/** Takip ve haciz gideri sayılan kalem türleri; çek tazminatı, cezai şart, vergi ve öteki kalemler gider diye yazılmaz. */
const EXPENSE_TYPES = new Set(['EXPENSE', 'MASRAF', 'FEE', 'HARC', 'ATTORNEY_FEE', 'VEKALET_UCRETI', 'YARGILAMA_GIDERI']);
const SCOPE_PARTS = [['faiz', 'faizden'], ['giderler', 'giderlerden'], ['diğer alacaklar', 'diğer alacaklardan']] as const;

/** Yazılan tutarın kapsamı: "faiz ve giderler dahil" yalnız tutarda ikisi de varsa yazılır. */
function scopePhrase(hasPrincipal: boolean, included: readonly boolean[]): string {
  const parts = SCOPE_PARTS.filter((_part, index) => included[index]);
  if (parts.length === 0) return 'yalnız asıl alacaktan oluşan';
  const words = parts.map(([plain, from], index) => (hasPrincipal || index < parts.length - 1 ? plain : from));
  const list = [words.slice(0, -1).join(', '), words[words.length - 1]].filter(Boolean).join(' ve ');
  return hasPrincipal ? `${list} dahil` : `${parts.length === 1 ? 'yalnız ' : ''}${list} oluşan`;
}

const COMBINATIONS = [[false, false, false], [true, false, false], [false, true, false], [false, false, true], [true, true, false], [true, false, true], [false, true, true], [true, true, true]] as const;
/** Belgeye yazılabilen bütün kapsam sözleri; onay metninde hepsi görünür. */
export const AMOUNT_SCOPES: readonly string[] = Object.freeze([...new Set([true, false].flatMap((principal) => COMBINATIONS.map((parts) => scopePhrase(principal, parts))))]);

/** Asıl alacak ve faiz dışındaki borcun içeriği: takip gideri olan ve olmayan bölüm. */
export interface FeeParts { readonly costs: number; readonly others: number }

/** Ödeme görmemiş kalemlerde bu ayrım kalemin kendi tutarından okunur. */
/// <remarks>Çağrıldığı yerler: readCaseDocumentAmounts() (motorun bakiye çıkarmadığı dosya).</remarks>
export const feePartsOf = (items: ReadonlyArray<{ type: string; amount: number }>): FeeParts => {
  const sum = (isCost: boolean) => items.reduce((total, { type, amount }) =>
    total + (templateTotalsBucket(type) === 'fees' && EXPENSE_TYPES.has(String(type).toUpperCase()) === isCost ? amount : 0), 0);
  return { costs: sum(true), others: sum(false) };
};

/** Belge tutarının kapsamı, dosya hesabının kalan tutarlarından; kapanmış kalem kapsama girmez. Yeni hesap yapmaz. */
/// <remarks>Çağrıldığı yerler: DocumentService.prepareDocumentData().</remarks>
export function amountScope(amounts: { principal: number; interest: number | null; expenses: number; feeParts?: FeeParts }): string {
  const { principal, interest, expenses, feeParts: parts } = amounts;
  // Ayrım bilinmiyor ya da toplamı tutmuyorsa gider denmez: "diğer alacaklar" yazılır
  const known = parts !== undefined && Math.abs(parts.costs + parts.others - expenses) < 0.01;
  return scopePhrase(principal > 0, [Number(interest) > 0, known && parts.costs >= 0.01, known ? parts.others >= 0.01 : expenses > 0]);
}

const SCOPE_NOTE = `{kapsam}, tutarın içeriğine göre: ${AMOUNT_SCOPES.map((text) => `"${text}"`).join('; ')}.`;
/** Tutarın kapsamını yazan metnin onay ekranındaki açıklaması. */
/// <remarks>Çağrıldığı yerler: enforcementLetterText(); officialText() (89 ihbarnameleri).</remarks>
export const scopeNote = (letter: Readonly<Record<string, string>>): string[] => (Object.values(letter).some((text) => text.includes('{kapsam}')) ? [SCOPE_NOTE] : []);

/** Maaş müzekkeresinin talep cümlesi, işverenin ödevleriyle birlikte `MAAS_HACZI` metninde onaya sunulur. */
export const SEIZURE_LETTERS = Object.freeze({
  BANK: seizure('borçlu adına bankanızda bulunan hesaplara bu tutarla sınırlı olarak haciz konulması', '{kapsam} {tutar}'),
  VEHICLE: seizure('borçlu adına kayıtlı {araç} üzerine haciz şerhi konulması'),
  PROPERTY: { ...seizure('borçlu adına kayıtlı {taşınmaz} üzerine haciz şerhi konulması'), address: 'Alacaklının tebliğe yarar adresi: {alacaklı adresi}.' },
  SALARY: seizure("borçluya ödenen maaş ve ücretin 1/4'üne haciz konulması"),
}) satisfies Readonly<Record<SeizureTarget, ReturnType<typeof seizure> & { address?: string }>>;

const SALE_CASE = 'Dairenizin yukarıda numarası yazılı dosyasından alacaklı {alacaklı} vekili olarak, borçlu {borçlu} hakkında haczedilen ve aşağıda belirtilen';

/** Gider cümlesi yalnız yatırıldığı bildirildiyse basılır. */
export const SALE_REQUEST_LETTER = Object.freeze({
  title: 'SATIŞ TALEBİ',
  request: `${SALE_CASE} malların kıymet takdirinin yapılmasını ve satışını talep ediyorum.`,
  vehicleRequest: `${SALE_CASE} aracın muhafaza altına alınmasını, kıymet takdirinin yapılmasını ve satışını talep ediyorum.`,
  expenses: 'Kıymet takdiri ve satış giderlerinin tamamı peşin olarak yatırılmıştır.',
  vehicleExpenses: 'Muhafaza, kıymet takdiri ve satış giderlerinin tamamı peşin olarak yatırılmıştır.',
  closing: CLOSING,
});

/** Satışı istenen malın türü: araçta muhafaza, kıymet takdiri ve satış birlikte istenir (İİK m. 106). */
export const SALE_ASSET_KINDS = ['ARAC', 'DIGER'] as const;
export type SaleAssetKind = (typeof SALE_ASSET_KINDS)[number];

export const RECEIVABLE_SEIZURE_LETTER = Object.freeze({
  title: 'ALACAK HACZİ TALEBİ',
  subtitle: '(Dosya Haczi - İİK m. 78, 85)',
  finding: 'Dairenizin yukarıda numarası yazılı dosyasında alacaklı *{alacaklı}* vekili olarak; borçlu *{borçlu}* hakkındaki takipte, borçlunun *{öteki icra dairesi}* *{öteki dosya no}* sayılı dosyasında alacaklı olduğu ve *{karşı borçlu}* tarafından ödenecek *{öteki dosyadaki alacak}* tutarında alacağı bulunduğu tespit edilmiştir.',
  request: 'Bu alacağın, borçlunun {kapsam} *{tutar}* tutarındaki borcuyla sınırlı olarak haczini, haczin anılan dosyaya bildirilmesini ve tahsil edilecek paranın dairenizin banka hesabına gönderilmesini talep ederim.',
  closing: CLOSING,
});

/** Sabit metnin parçaları; karşılığı verilmeyen yer kalırsa belge basılmaz. */
/// <remarks>Çağrıldığı yerler: letterText(); TemplateService.getAlacakHacziTalebiTemplate(), getIhbarname89_1Template(), getIhbarname89_2Template(), getIhbarname89_3Template().</remarks>
export function letterParts(template: string, values: Readonly<Record<string, string>>): NoticePart[] {
  return template.split('*').map((part, index) => {
    const text = part.replace(/\{([^}]+)\}/g, (_match, name: string) => {
      if (values[name] === undefined) throw new Error(`Belge metninde karşılığı olmayan yer: ${name}`);
      return values[name];
    });
    return index % 2 === 1 ? { text, bold: true } : { text };
  });
}

/// <remarks>Çağrıldığı yerler: TemplateService.getSeizureNoticeTemplate(), getSaleRequestTemplate(); AiDocumentService.getTemplate().</remarks>
export const letterText = (template: string, values: Readonly<Record<string, string>>): string => letterParts(template, values).map(({ text }) => text).join('');

const SOURCES: Readonly<Record<EnforcementLetterKey, Readonly<Record<string, string>>>> = Object.freeze({
  HACIZ_BANKA: SEIZURE_LETTERS.BANK,
  HACIZ_ARAC: SEIZURE_LETTERS.VEHICLE,
  HACIZ_TASINMAZ: SEIZURE_LETTERS.PROPERTY,
  SATIS_TALEBI: SALE_REQUEST_LETTER,
  ALACAK_HACZI_TALEBI: RECEIVABLE_SEIZURE_LETTER,
});

export const isEnforcementLetterKey = (key: string): key is EnforcementLetterKey => key in SOURCES;

/** Onaya sunulan tam metin: belgedeki sırayla, dosyadan dolan yerler `{...}` olarak. */
/// <remarks>Çağrıldığı yerler: officialText() → sürüm özeti ve Ayarlar > Belge Metinleri.</remarks>
export const enforcementLetterText = (key: EnforcementLetterKey): string => {
  if (key !== 'SATIS_TALEBI') return [plainLetter(SOURCES[key]), ...scopeNote(SOURCES[key])].join('\n');
  const { title, request, vehicleRequest, expenses, vehicleExpenses, closing } = SALE_REQUEST_LETTER;
  return [title, 'Araç dışındaki mallarda:', request, 'Giderlerin yatırıldığı bildirilmişse ayrıca:', expenses, 'Araçta:', vehicleRequest, 'Giderlerin yatırıldığı bildirilmişse ayrıca:', vehicleExpenses, closing].join('\n');
};

/// <remarks>Çağrıldığı yerler: enforcementLetterText(); officialText() (maaş haczi ve 89 ihbarnameleri).</remarks>
export const plainLetter = (letter: Readonly<Record<string, string>>): string => Object.values(letter).join('\n').replace(/\*/g, '');

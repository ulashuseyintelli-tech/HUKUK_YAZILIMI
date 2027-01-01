import type { NoticePart } from './payment-order-notice';

/**
 * Haciz müzekkeresi (banka, araç, taşınmaz), satış talebi ve alacak haczi talebinin sabit metni. SAF.
 *
 * Belge, onay ekranı ve sürüm özeti aynı satırları okur; belgede yazan söz ayrıca bir yerde tutulmaz. `{...}` yerleri dosyadan dolar,
 * `*...*` arası kalın basılır.
 */
export type EnforcementLetterKey = 'HACIZ_BANKA' | 'HACIZ_ARAC' | 'HACIZ_TASINMAZ' | 'SATIS_TALEBI' | 'ALACAK_HACZI_TALEBI';
export type SeizureTarget = 'BANK' | 'VEHICLE' | 'PROPERTY' | 'SALARY';

const CLOSING = 'Gereğini saygılarımla arz ederim.';

const seizure = (request: string) => ({
  title: 'HACİZ MÜZEKKERESİ',
  intro: 'Dairemizin yukarıda numarası yazılı dosyasından alacaklı {alacaklı} tarafından borçlu {borçlu} aleyhine başlatılan icra takibinde;',
  request: `Borçlunun {tutar} tutarındaki borcundan dolayı ${request} rica olunur.`,
});

/** Maaş müzekkeresinin talep cümlesi, işverenin ödevleriyle birlikte `MAAS_HACZI` metninde onaya sunulur. */
export const SEIZURE_LETTERS = Object.freeze({
  BANK: seizure('borçlu adına bankanızda bulunan tüm hesaplara haciz konulması'),
  VEHICLE: seizure('borçlu adına kayıtlı {araç} üzerine haciz şerhi konulması'),
  PROPERTY: seizure('borçlu adına kayıtlı {taşınmaz} üzerine haciz şerhi konulması'),
  SALARY: seizure("borçluya ödenen maaş ve ücretin 1/4'üne haciz konulması"),
}) satisfies Readonly<Record<SeizureTarget, ReturnType<typeof seizure>>>;

export const SALE_REQUEST_LETTER = Object.freeze({
  title: 'SATIŞ TALEBİ',
  request: 'Dairenizin yukarıda numarası yazılı dosyasından alacaklı {alacaklı} vekili olarak, borçlu {borçlu} hakkında haczedilen ve aşağıda belirtilen malların satışını talep ediyorum.',
  closing: CLOSING,
});

export const RECEIVABLE_SEIZURE_LETTER = Object.freeze({
  title: 'ALACAK HACZİ TALEBİ',
  subtitle: '(Dosya Haczi - İİK m. 89)',
  intro: 'Dairemizin yukarıda numarası yazılı dosyasından alacaklı *{alacaklı}* tarafından borçlu *{borçlu}* aleyhine başlatılan icra takibinde;',
  finding: 'Borçlumuz *{borçlu}* hakkında, dairenizin *{öteki dosya no}* sayılı dosyasında *ALACAKLI* sıfatıyla kayıtlı olduğu ve *{karşı borçlu}* tarafından ödenecek *{öteki dosyadaki alacak}* tutarında alacağı bulunduğu tespit edilmiştir.',
  request: 'Borçlumuzun *{tutar}* tutarındaki borcundan dolayı, yukarıda belirtilen dosyadaki alacağı üzerine *HACİZ KONULMASINI* ve tahsil edilecek paranın dairemize gönderilmesini talep ederiz.',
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
export const enforcementLetterText = (key: EnforcementLetterKey): string => plainLetter(SOURCES[key]);

/// <remarks>Çağrıldığı yerler: enforcementLetterText(); officialText() (maaş haczi ve 89 ihbarnameleri).</remarks>
export const plainLetter = (letter: Readonly<Record<string, string>>): string => Object.values(letter).join('\n').replace(/\*/g, '');

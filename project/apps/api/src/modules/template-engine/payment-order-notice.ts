import { BadRequestException } from '@nestjs/common';
import { resolveLegalPeriodRule } from '../legal-deadline/legal-period-rule-matrix';
import { isKambiyoKind, type ProceedingClassificationSource, type ProceedingSelection } from './template-case-classification';

/**
 * Ödeme emrinin yasal süreleri ve ihtar metni: metin şablonları, PDF ödeme emri, kayıtlı şablon denetimi ve hazır taslak aynı
 * kaynaktan okur. SAF: veritabanına erişmez.
 *
 * Resmî metin: 2004 sayılı İcra ve İflas Kanunu, mevzuat.gov.tr (MevzuatNo=2004), 31.12.2026'da okundu.
 *  - Genel haciz yolu m. 60, 62: ödeme ve itiraz 7 gün. Kambiyo haciz yolu m. 168: ödeme 10, itiraz ve şikâyet 5 gün.
 *  - Taşınır rehni m. 146: ödeme 15 gün, itiraz 7 gün; itiraz edilmez ve ödenmezse rehin satılır. m. 147: itiraz icra dairesine.
 *  - İpotek (ödeme emri) m. 149/b: ödeme 30 gün, itiraz 7 gün; m. 150: rehin hakkı itiraz konusu yapılamaz.
 *  - Adi iflas m. 155: ödeme ve itiraz 7 gün, icra dairesine dilekçeyle; konkordato teklif edilebileceği yazılır.
 *  - Kambiyo iflas m. 171: ödeme, itiraz ve şikâyet 5 gün, icra dairesine dilekçeyle.
 * Haciz ve iflas yollarının günleri var olan süre tablosundan gelir; tabloda bilerek yer almayan rehin ve ipotek burada yazılıdır.
 */
export type PaymentOrderPath = 'ILAMSIZ' | 'KAMBIYO' | 'TASINIR_REHNI' | 'IPOTEK' | 'IFLAS_ADI' | 'IFLAS_KAMBIYO';

export interface PaymentOrderPeriods {
  readonly payment: number;
  readonly objection: number;
}

const fromMatrix = (...key: Parameters<typeof resolveLegalPeriodRule>): PaymentOrderPeriods => {
  const rule = resolveLegalPeriodRule(...key);
  if (!rule?.paymentDays || !rule.objectionDays) throw new Error(`Ödeme emri süresi tabloda yok: ${key.join(':')}`);
  return { payment: rule.paymentDays, objection: rule.objectionDays };
};

export const PAYMENT_ORDER_PERIODS: Readonly<Record<PaymentOrderPath, PaymentOrderPeriods>> = Object.freeze({
  ILAMSIZ: fromMatrix('GENERAL_EXECUTION'),
  KAMBIYO: fromMatrix('CAMBIO'),
  TASINIR_REHNI: { payment: 15, objection: 7 },
  IPOTEK: { payment: 30, objection: 7 },
  IFLAS_ADI: fromMatrix('BANKRUPTCY', 'ORDINARY'),
  IFLAS_KAMBIYO: fromMatrix('BANKRUPTCY', 'CAMBIO'),
});

export type SpecialPaymentOrderPath = Exclude<PaymentOrderPath, 'ILAMSIZ' | 'KAMBIYO'>;
export const SPECIAL_PATH_TITLES: Readonly<Record<SpecialPaymentOrderPath, string>> = Object.freeze({
  TASINIR_REHNI: 'Taşınır Rehninin Paraya Çevrilmesi Yolu',
  IPOTEK: 'İpoteğin Paraya Çevrilmesi Yolu',
  IFLAS_ADI: 'Genel İflas Yolu',
  IFLAS_KAMBIYO: 'Kambiyo Senetlerine Mahsus İflas Yolu',
});
export const isSpecialPaymentOrderPath = (path: PaymentOrderPath): path is SpecialPaymentOrderPath => path in SPECIAL_PATH_TITLES;

export interface NoticePart {
  readonly text: string;
  readonly bold?: boolean;
}

const PAY = ' içinde yukarıda yazılı borcu ve takip masraflarını icra dairesinin banka hesabına ödemeniz';

/**
 * Mal beyanı ihtarı: tazyik m. 76'daki koşullarla, cezalandırma ihtarı m. 32 ve m. 60/4'ün emrettiği sözlerle. Beyanda bulunmama suçunu
 * düzenleyen m. 337/1 Anayasa Mahkemesi'nce iptal edildiğinden (28.02.2008, E. 2006/71, K. 2008/69) ceza maddesine atıf yapılmaz.
 */
export const DECLARATION_OF_ASSETS =
  'mal beyanında bulunmanız, bulunmazsanız alacaklının talebi üzerine, bir defaya mahsus ve üç ayı geçmemek üzere hapisle tazyik olunacağınız (İİK m. 76), mal beyanında bulunmaz ya da gerçeğe aykırı beyanda bulunursanız ayrıca hapisle cezalandırılacağınız';

/** İhtar paragrafı, parça parça (`bold`: koyu basılan süre). */
/// <remarks>
/// Çağrıldığı yerler:
///  - paymentOrderNoticeText(), TemplateService.getPaymentOrderTemplate()
/// </remarks>
export function paymentOrderNotice(path: PaymentOrderPath): readonly NoticePart[] {
  const { payment, objection } = PAYMENT_ORDER_PERIODS[path];
  const t = (text: string): NoticePart => ({ text });
  const gun = (days: number): NoticePart => ({ text: `${days} GÜN`, bold: true });
  const start = [t('İşbu ödeme emrinin tebliğinden itibaren '), gun(payment)];
  switch (path) {
    case 'ILAMSIZ':
      return [
        ...start, t(`${PAY}; borcun tamamına veya bir kısmına ya da alacaklının takip hakkına itirazınız varsa bunu `), { text: 'aynı süre içinde', bold: true },
        t(' icra dairesine bildirmeniz; takibin dayandığı senetteki imza size ait değilse bunu yine bu süre içinde ayrıca ve açıkça bildirmeniz, aksi halde senedin icra takibinde sizden sadır sayılacağı; imzayı reddederseniz icra mahkemesi önündeki duruşmada hazır bulunmanız, bulunmazsanız itirazınızın geçici olarak kaldırılacağı; '),
        t(`senede veya borca itiraz etmezseniz aynı süre içinde İİK m. 74 gereğince ${DECLARATION_OF_ASSETS}; itirazla birlikte yurt içinde bir adres bildirmek zorunda olduğunuz; borç ödenmez veya itiraz olunmazsa cebri icraya devam olunacağı ihtar olunur.`),
      ];
    case 'KAMBIYO':
      return [
        ...start, t(`${PAY}; takibin dayanağı senet kambiyo senedi niteliğinde değilse `), gun(objection),
        t(' içinde icra mahkemesine şikâyet etmeniz; senetteki imza size ait değilse bunu '), gun(objection),
        t(' içinde açıkça bir dilekçe ile icra mahkemesine bildirmeniz; borçlu olmadığınıza, borcun ödendiğine, süre verildiğine, zamanaşımına ya da yetkiye ilişkin itirazınızı sebepleriyle birlikte '), gun(objection),
        t(' içinde bir dilekçe ile icra mahkemesine bildirmeniz; itiraz etmez ve borcu ödemezseniz '), gun(payment),
        t(' içinde mal beyanında bulunmanız gerektiği, icra mahkemesinden itirazınızın kabulüne dair karar getirmediğiniz takdirde cebri icraya devam olunacağı ihtar olunur.'),
      ];
    case 'TASINIR_REHNI':
      return [
        ...start, t(`${PAY}; borca ya da rehin hakkına itirazınız varsa bunu `), gun(objection), t(' içinde açıkça icra dairesine bildirmeniz gerektiği; '), gun(objection),
        t(' içinde itiraz olunmaz ve '), gun(payment), t(' içinde borç ödenmezse rehnin satılacağı ihtar olunur.'),
      ];
    case 'IPOTEK':
      return [
        ...start, t(`${PAY}; borca itirazınız varsa bunu `), gun(objection), t(' içinde icra dairesine bildirmeniz gerektiği, rehin hakkının itiraz konusu yapılamayacağı; '), gun(objection),
        t(' içinde itiraz olunmaz ve '), gun(payment), t(' içinde borç ödenmezse alacaklının taşınmazın satışını isteyebileceği ihtar olunur.'),
      ];
    case 'IFLAS_ADI':
      return [
        ...start, t(`${PAY}; borcunuz olmadığına ya da iflasa tabi kimselerden bulunmadığınıza dair itirazınız varsa bunu `), gun(objection),
        t(' içinde dilekçe ile icra dairesine bildirmeniz gerektiği; borç bu süre içinde ödenmediği takdirde alacaklının mahkemeye başvurarak iflasınızı isteyebileceği, konkordato teklif edebileceğiniz ihtar olunur.'),
      ];
    case 'IFLAS_KAMBIYO':
      return [
        ...start, t(`${PAY}; kambiyo senedine ve borca dair her türlü itiraz ve şikâyetinizi sebepleriyle birlikte, karşı tarafa tebliğ edilecek nüshadan bir fazla dilekçe ile `), gun(objection),
        t(' içinde icra dairesine bildirmeniz gerektiği; '), gun(payment), t(' içinde borç ödenmez, itiraz ve şikâyet de edilmezse alacaklının ticaret mahkemesinden iflasınızı isteyebileceği ihtar olunur.'),
      ];
  }
}

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService (rehin / ipotek / iflas ödeme emri metni), AiDocumentService.generateFromTemplate()
/// </remarks>
export const paymentOrderNoticeText = (path: PaymentOrderPath): string => paymentOrderNotice(path).map(({ text }) => text).join('');

export const PAYMENT_ORDER_PATH_UNCLEAR_CODE = 'ODEME_EMRI_SURESI_BELIRSIZ';
const unclear = (message: string) => new BadRequestException({ code: PAYMENT_ORDER_PATH_UNCLEAR_CODE, message });

type Mark = SpecialPaymentOrderPath | 'REHIN' | 'IFLAS' | 'KAMU_ALACAGI';
/** `REHIN` ve `IFLAS`: yolun ailesini söyler, hangi türü olduğunu söylemez. */
const MARKS: Readonly<Record<string, Mark>> = {
  REHIN_TASINIR: 'TASINIR_REHNI', FORM_8: 'TASINIR_REHNI', FORM_44: 'TASINIR_REHNI',
  REHIN_TASINMAZ: 'IPOTEK', IPOTEK: 'IPOTEK', MORTGAGE: 'IPOTEK', MORTGAGE_JUDGMENT: 'IPOTEK', FORM_6: 'IPOTEK', FORM_9: 'IPOTEK',
  REHIN: 'REHIN', IPOTEK_REHIN: 'REHIN', PLEDGE: 'REHIN',
  IFLAS_ADI: 'IFLAS_ADI', FORM_11: 'IFLAS_ADI', IFLAS_KAMBIYO: 'IFLAS_KAMBIYO', FORM_12: 'IFLAS_KAMBIYO',
  IFLAS: 'IFLAS', BANKRUPTCY: 'IFLAS',
  PUBLIC_RECEIVABLE: 'KAMU_ALACAGI',
};
const GENERAL_LABELS = new Set(['GENERAL_EXECUTION', 'ILAMSIZ', 'ILAMSIZ_GENEL', 'GENEL_ICRA']);
const KAMBIYO_LABELS = new Set(['CAMBIO', 'KAMBIYO', 'KAMBIYO_CEK', 'KAMBIYO_SENET']);

export interface PaymentOrderSource extends ProceedingClassificationSource {
  readonly bankruptcyType?: string | null;
  readonly judgmentExecutionType?: string | null;
}

const upper = (value: unknown) => String(value ?? '').trim().toUpperCase();
const selectedLabels = (s: PaymentOrderSource) => [s.proceedingType, s.takipTuruCode, s.subType, s.formType?.code, s.formType?.procedureType].map(upper);

function specialMarks(source: PaymentOrderSource): Set<Mark> {
  const marks = new Set([...selectedLabels(source), upper(source.type), upper(source.executionPath), upper(source.judgmentExecutionType)].flatMap((label) => MARKS[label] ?? []));
  if (upper(source.proceedingType) === 'BANKRUPTCY') {
    if (upper(source.bankruptcyType) === 'ORDINARY') marks.add('IFLAS_ADI');
    if (upper(source.bankruptcyType) === 'CAMBIO') marks.add('IFLAS_KAMBIYO');
  }
  return marks;
}

/**
 * Ödeme emrinin hangi yolun süreleriyle yazılacağı. Rehin, ipotek ya da iflas diyen kayıt varsa türü açık olmalıdır; türü belli
 * değilse ya da kayıtlar çelişiyorsa belge durur, süre tahmin edilmez.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - assertCaseDocumentRequirements(), assertClientDraftRequirements(), readPaymentOrderPath(), AiDocumentService.generateFromTemplate()
///  - TemplateEngineService.getCaseData(), generateOdemeEmri()
/// </remarks>
export function resolvePaymentOrderPath(source: PaymentOrderSource, selection: Pick<ProceedingSelection, 'kind'>): PaymentOrderPath {
  const marks = specialMarks(source);
  if (marks.size === 0) return isKambiyoKind(selection.kind) ? 'KAMBIYO' : 'ILAMSIZ';
  if (marks.has('KAMU_ALACAGI')) throw unclear('6183 sayılı Kanun kapsamındaki kamu alacağı takibinde ödeme emri üretimi kapalıdır; belge üretilmedi. Takip türü yanlış seçildiyse düzeltip yeniden deneyin.');

  const kambiyo = Boolean(source.formType?.isKambiyo) || selectedLabels(source).some((label) => KAMBIYO_LABELS.has(label));
  const general = selectedLabels(source).some((label) => GENERAL_LABELS.has(label));
  const pledge = (['TASINIR_REHNI', 'IPOTEK'] as const).filter((mark) => marks.has(mark));
  const bankruptcy = (['IFLAS_ADI', 'IFLAS_KAMBIYO'] as const).filter((mark) => marks.has(mark));
  const isPledge = pledge.length > 0 || marks.has('REHIN');
  const isBankruptcy = bankruptcy.length > 0 || marks.has('IFLAS');
  const conflict = unclear('Dosyadaki takip türü, takip yolu ve form birbiriyle uyuşmuyor; ödeme emrinin yasal süreleri buna göre değiştiği için belge üretilmedi. Takip türünü ve takip yolunu düzeltip yeniden deneyin.');
  if (isPledge && isBankruptcy) throw conflict;

  if (isPledge) {
    if (kambiyo || pledge.length > 1) throw conflict;
    if (source.formType?.hasJudgment) {
      throw new BadRequestException({ code: 'ILAMLI_TAKIPTE_ICRA_EMRI', message: 'Seçilen form ilamlı rehin / ipotek takibidir; borçluya ödeme emri değil icra emri gönderilir. Ödeme emri üretilmedi.' });
    }
    if (pledge.length === 1) return pledge[0];
    throw unclear('Dosyada rehin yolu seçilmiş ama taşınır rehni mi ipotek mi olduğu yazılmamış; ödeme süresi buna göre değiştiği için belge üretilmedi. Takip türünü "Taşınır rehni" ya da "İpotek" olarak seçip yeniden deneyin.');
  }

  const paths = new Set<'IFLAS_ADI' | 'IFLAS_KAMBIYO'>([...bankruptcy, ...(kambiyo ? (['IFLAS_KAMBIYO'] as const) : []), ...(general ? (['IFLAS_ADI'] as const) : [])]);
  if (paths.size > 1) throw conflict;
  if (paths.size === 1) return [...paths][0];
  throw unclear('Dosyada iflas yolu seçilmiş ama adi iflas mı kambiyo iflas mı olduğu yazılmamış; ödeme süresi buna göre değiştiği için belge üretilmedi. Takip türünü seçip yeniden deneyin.');
}

export const EXECUTION_PATH_UNCLEAR_CODE = 'TAKIP_YOLU_BELIRSIZ';
const EXECUTION_PATH_LABELS: Readonly<Record<string, string>> = {
  HACIZ: 'HACİZ', HACIZ_TAHLIYE: 'HACİZ, TAHLİYE', TAHLIYE: 'TAHLİYE', IFLAS: 'İFLAS', REHIN: 'REHİN', IPOTEK: 'İPOTEK',
};
/** Takip talebinin 9. maddesinde yazan ad (metin, PDF ve Word aynı adı basar). */
export const executionPathLabel = (path: string | null | undefined): string => EXECUTION_PATH_LABELS[path || 'HACIZ'] ?? String(path);

/**
 * Takip talebinin 9. maddesine ("hangi takip yolunu seçtiği") yazılacak yol; ödeme emrinin süresiyle aynı kayıtlardan okunur.
 * `Case.executionPath` seçilmediğinde HACIZ yazılı kalır: takip türü ya da form rehin, ipotek yahut iflas diyorsa o esas alınır,
 * kayıtlar çelişiyorsa belge durur.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() (dosyadan belge), resolveDraftInterest() (dosyasız takip talebi taslağı)
/// </remarks>
export function filingExecutionPath(source: PaymentOrderSource): string {
  const recorded = upper(source.executionPath) || 'HACIZ';
  const marks = specialMarks(source);
  const pledge = (['TASINIR_REHNI', 'IPOTEK'] as const).filter((mark) => marks.has(mark));
  const isPledge = pledge.length > 0 || marks.has('REHIN');
  const isBankruptcy = marks.has('IFLAS') || marks.has('IFLAS_ADI') || marks.has('IFLAS_KAMBIYO');
  if (!isPledge && !isBankruptcy) return recorded;
  const kambiyo = Boolean(source.formType?.isKambiyo) || selectedLabels(source).some((label) => KAMBIYO_LABELS.has(label));
  if ((isPledge && (isBankruptcy || pledge.length > 1 || kambiyo)) || recorded.includes('TAHLIYE')) {
    throw new BadRequestException({
      code: EXECUTION_PATH_UNCLEAR_CODE,
      message: 'Dosyadaki takip türü, takip yolu ve form birbiriyle uyuşmuyor; takip talebine hangi takip yolunun yazılacağı belirlenemediği için belge üretilmedi. Takip türünü ve takip yolunu düzeltip yeniden deneyin.',
    });
  }
  if (isBankruptcy) return 'IFLAS';
  return pledge[0] === 'IPOTEK' ? 'IPOTEK' : 'REHIN';
}

/**
 * İcra emri metni para alacağı ilamına göre yazılıdır (m. 32, 7 gün). Rehin, ipotek ve iflas yolunun icra emri metni yoktur
 * (ör. ipotekte süre 30 gündür, m. 149); bu dosyada icra emri çıkmaz.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - assertCaseDocumentRequirements()
/// </remarks>
export function assertExecutionOrderPeriodKnown(source: PaymentOrderSource): void {
  const marks = specialMarks(source);
  if (marks.size === 0) return;
  if (marks.has('KAMU_ALACAGI')) {
    throw new BadRequestException({ code: 'ICRA_EMRI_SURESI_BELIRSIZ', message: '6183 sayılı Kanun kapsamındaki kamu alacağı takibinde icra emri düzenlenmez; belge üretilmedi. Takip türü yanlış seçildiyse düzeltip yeniden deneyin.' });
  }
  throw new BadRequestException({
    code: 'ICRA_EMRI_SURESI_BELIRSIZ',
    message: 'Rehin, ipotek ve iflas yolundaki dosya için icra emri metni hazır değil; eldeki metin yalnız para alacağı ilamına göre yazılı ve bu yolda süresi doğru olmayabilir. Belge üretilmedi.',
  });
}

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  bir: 1, iki: 2, üç: 3, dört: 4, beş: 5, altı: 6, yedi: 7, sekiz: 8, dokuz: 9, on: 10, yirmi: 20, otuz: 30, kırk: 40, elli: 50, altmış: 60, yetmiş: 70, seksen: 80, doksan: 90, yüz: 100,
  uc: 3, dort: 4, bes: 5, alti: 6, kirk: 40, altmis: 60, yetmis: 70, yuz: 100, // Türkçe harfsiz yazılış
};
const WORD = `(?:${Object.keys(NUMBER_WORDS).sort((a, b) => b.length - a.length).join('|')})`;
const NUMBER = String.raw`(?:[\d§¤][\d§¤.,/-]*|(?<!\p{L})${WORD}(?:\s*${WORD})*(?!\p{L}))`;
const LONGER = String.raw`(?:hafta|ay|saat)\p{L}*\s+(?:i[çc]inde|zarf[ıi]nda|s[üu]re\p{L}*)`;
/** Sayı (rakam, yazı ya da yer tutucu), isteğe bağlı ayraç içi, isteğe bağlı "iş / takvim" ve birim. */
const PERIOD = new RegExp(String.raw`(${NUMBER})?\s*-?\s*(?:\(([^)]*)\)\s*)?(i[şs]\s*|takvim\s+|tam\s+)?(gün(?:ü)?|${LONGER})`, 'gu');
/** "01.02.2026 günü": süre değil tarih. */
const isDate = (number: string | undefined, unit: string): boolean => unit === 'günü' && /^(?:\d+[./-]\d+[./-]\d+|¤)$/.test(number ?? '');
const ENTITIES: Readonly<Record<string, string>> = { uuml: 'ü', ccedil: 'ç', ouml: 'ö', Uuml: 'Ü', Ccedil: 'Ç', Ouml: 'Ö' };

const INLINE_TAGS = new Set(['b', 'i', 'u', 'em', 'strong', 'span', 'font', 'sup', 'sub', 'small', 'mark']);
/** HTML işaretlerini tek geçişte okur: satır içi işaret sayıyı bölmez (1<b>7</b> → 17), ötekiler boşluktur. Sonuç yalnız okunur, belgeye yazılmaz. */
function withoutTags(content: string): string {
  const parts: string[] = [];
  let from = 0;
  for (let open = content.indexOf('<'); open >= 0; open = content.indexOf('<', Math.max(from, open + 1))) {
    if (!/[a-z/!?]/i.test(content[open + 1] ?? '')) continue; // "süre < 10 gün": işaret değil, metin
    const close = content.indexOf('>', open);
    if (close < 0) break;
    const name = /^\/?([a-z][a-z\d]*)/i.exec(content.slice(open + 1, Math.min(close, open + 20)))?.[1].toLowerCase();
    parts.push(content.slice(from, open), name && INLINE_TAGS.has(name) ? '' : ' ');
    from = close + 1;
  }
  return parts.join('') + content.slice(from);
}

/** Şablonun okunan metni: HTML işareti ve varlığı arkasına saklanan sayı da görünür. */
const readable = (content: string): string =>
  withoutTags(content)
    .replace(/&#x([\da-f]{1,5});/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16))).replace(/&#(\d{1,6});/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&(\w+);/g, (_m, name: string) => ENTITIES[name] ?? ' ')
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '').normalize('NFKC').toLocaleLowerCase('tr-TR').replace(/gun/g, 'gün');

const numberOf = (text: string): number | null => {
  if (/^\d+$/.test(text)) return Number(text);
  const words: string[] = text.match(new RegExp(WORD, 'gu')) ?? [];
  return words.length > 0 && words.join('') === text.replace(/\s+/g, '') ? words.reduce((sum, word) => sum + NUMBER_WORDS[word], 0) : null;
};

/** Şablonda yasal sürenin ve ihtar paragrafının yazılacağı yer tutucular; değeri dosyanın takip yolundan gelir. */
/// <remarks>
/// Çağrıldığı yerler:
///  - DocumentTemplateService.generateDocument()
/// </remarks>
export const paymentOrderPeriodVariables = (path: PaymentOrderPath): { paymentDays: string; objectionDays: string; paymentOrderNotice: string } =>
  ({ paymentDays: String(PAYMENT_ORDER_PERIODS[path].payment), objectionDays: String(PAYMENT_ORDER_PERIODS[path].objection), paymentOrderNotice: paymentOrderNoticeText(path) });
export const PERIOD_PLACEHOLDER = /\{\{\s*(?:paymentDays|objectionDays|paymentOrderNotice)\b/;

/**
 * Kayıtlı ödeme emri şablonunun süresi dosyanın takip yoluna uymuyorsa ya da okunamıyorsa belge durur. Ödeme ve itiraz süresi farklı olan
 * yolda elle yazılmış sayının hangi süreye ait olduğu metinden doğrulanamaz; orada süre yalnız yer tutucudan yazılır.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - DocumentTemplateService.generateDocument()
/// </remarks>
export function assertStoredPeriodsMatch(templateContent: string, path: PaymentOrderPath): void {
  const { payment, objection } = PAYMENT_ORDER_PERIODS[path];
  // § yasal sürenin yer tutucusudur; ¤ başka yer tutucudur, basacağı sayı bilinmez
  const text = readable(templateContent.replace(/\{\{\s*paymentOrderNotice\s*\}\}/g, ' § gün ').replace(/\{\{\s*(?:paymentDays|objectionDays)\s*\}\}/g, '§').replace(/\{\{([^}]*)\}\}/g, (_m, inner: string) => (inner.includes('?') ? ` ${inner} ¤` : '¤')));
  const periods = [...text.matchAll(PERIOD)].filter(([, number, inside, , unit]) => !isDate(number, unit) && (number || (inside && numberOf(inside.trim()) !== null)));
  const ok = periods.every(([, number, inside, dayKind, unit]) => {
    const inDays = unit.startsWith('gün') && !/^i/.test(dayKind ?? '');
    if (number === '§' && inside === undefined && inDays) return true;
    return inDays && payment === objection && [number, inside].every((part) => part === undefined || numberOf(part.trim()) === payment);
  });
  if (ok && (!isSpecialPaymentOrderPath(path) || periods.length > 0)) return;
  throw new BadRequestException({
    code: 'SABLON_SURESI_UYUSMUYOR',
    message: `Kayıtlı ödeme emri şablonundaki süre bu dosyanın takip yoluna uymuyor ya da doğrulanamıyor (ödeme ${payment} gün, itiraz ${objection} gün). Belge üretilmedi; ödeme emrini dosya sayfasından alın ya da şablonda süreyi elle yazmak yerine {{paymentOrderNotice}} alanını (hazır ihtar paragrafı) veya {{paymentDays}} ve {{objectionDays}} alanlarını kullanın.`,
  });
}

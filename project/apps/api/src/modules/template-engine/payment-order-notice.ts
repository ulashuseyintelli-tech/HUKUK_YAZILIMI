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
        ...start, t(`${PAY}, senetteki imzaya, borcun tamamına veya bir kısmına ya da alacaklının takip hakkına itirazınız varsa bunu `), { text: 'aynı süre içinde', bold: true },
        t(' icra dairesine bildirmeniz, itiraz etmezseniz yine bu süre içinde mal beyanında bulunmanız gerektiği, borç ödenmez veya itiraz olunmazsa cebri icraya devam olunacağı ihtar olunur.'),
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
  if (marks.has('KAMU_ALACAGI')) throw unclear('Kamu alacağı takibinde ödeme emrinin süreleri doğrulanamadığı için belge üretilmedi. Takip türünü kontrol edin.');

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

/**
 * İcra emri metni para alacağı ilamına göre yazılıdır (m. 32, 7 gün). Rehin, ipotek ve iflas yolunun icra emri metni yoktur
 * (ör. ipotekte süre 30 gündür, m. 149); bu dosyada icra emri çıkmaz.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - assertCaseDocumentRequirements()
/// </remarks>
export function assertExecutionOrderPeriodKnown(source: PaymentOrderSource): void {
  if (specialMarks(source).size === 0) return;
  throw new BadRequestException({
    code: 'ICRA_EMRI_SURESI_BELIRSIZ',
    message: 'Rehin, ipotek ve iflas yolundaki dosya için icra emri metni hazır değil; eldeki metin 7 günlük süre yazıyor ve bu yolda doğru olmayabilir. Belge üretilmedi.',
  });
}

/** Kayıtlı ödeme emri şablonunda, dosyanın takip yoluna ait olmayan bir gün sayısı yazıyorsa belge durur. */
/// <remarks>
/// Çağrıldığı yerler:
///  - DocumentTemplateService.generateDocument()
/// </remarks>
export function assertStoredPeriodsMatch(templateContent: string, path: PaymentOrderPath): void {
  const { payment, objection } = PAYMENT_ORDER_PERIODS[path];
  const written = [...templateContent.matchAll(/(\d+)\s*(?:\([^)\d]*\)\s*)?g[üÜuU]n/gi)].map((match) => Number(match[1]));
  if (written.every((days) => days === payment || days === objection) && (!isSpecialPaymentOrderPath(path) || written.length > 0)) return;
  throw new BadRequestException({
    code: 'SABLON_SURESI_UYUSMUYOR',
    message: `Kayıtlı ödeme emri şablonundaki süre bu dosyanın takip yoluna uymuyor (ödeme ${payment} gün, itiraz ${objection} gün). Belge üretilmedi; ödeme emrini dosya sayfasından alın.`,
  });
}

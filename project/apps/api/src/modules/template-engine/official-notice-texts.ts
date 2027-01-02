import { createHash } from 'node:crypto';
import { GARNISHMENT_NOTICE_PERIODS, PLEDGE_PERIOD_TYPES, resolveLegalPeriodRule } from '../legal-deadline/legal-period-rule-matrix';
import { enforcementLetterText, isEnforcementLetterKey, plainLetter, scopeNote, SEIZURE_LETTERS, type EnforcementLetterKey } from './enforcement-letter-texts';
import { DECLARATION_OF_ASSETS, paymentOrderNoticeText, type NoticePart, type PaymentOrderPath } from './payment-order-notice';

/**
 * Yaptırım ve sorumluluk bildiren resmî ihtar metinleri: icra emri, 89/1, 89/2, 89/3 (ödeme emri: `payment-order-notice`) ve hepsinin
 * sürüm kaydı. SAF: veritabanına erişmez. Süreler ortak tablodan gelir.
 *
 * Kaynak (mevzuat.gov.tr, 31.12.2026'da okundu):
 *  - 2004 sayılı İcra ve İflas Kanunu (MevzuatNo=2004) m. 32, 60, 74, 76, 89, 149, 150/h, 150/ı, 338, 344.
 *  - İcra ve İflas Kanunu Yönetmeliği (MevzuatNo=8043) m. 42-44 ve eki Örnek 4-5, 6, 7, 20, 21, 21/a, 44 (değişik: RG 16.04.2013, 28620).
 */
const t = (text: string): NoticePart => ({ text });
const b = (text: string): NoticePart => ({ text, bold: true });
const plain = (parts: readonly NoticePart[]): string => parts.map(({ text }) => text).join('');

const DAY_WORDS: Readonly<Record<number, string>> = { 7: 'yedi', 15: 'onbeş', 20: 'yirmi' };
/** "7 (yedi) gün": yazıyla karşılığı bilinmeyen sayı basılmaz. */
function days(count: number): string {
  if (!DAY_WORDS[count]) throw new Error(`İhtar metninde yazıyla karşılığı olmayan süre: ${count}`);
  return `${count} (${DAY_WORDS[count]}) gün`;
}

const executionDays = (...key: Parameters<typeof resolveLegalPeriodRule>): number => {
  const found = resolveLegalPeriodRule(...key)?.performanceDays;
  if (!found) throw new Error(`İcra emrinin süresi tabloda yok: ${key.join(':')}`);
  return found;
};
const EXECUTION_ORDER_DAYS = executionDays('JUDGMENT_ENFORCEMENT', 'MONEY_OR_SECURITY');
const PLEDGE_EXECUTION_DAYS = Object.freeze({
  IPOTEK: executionDays('MORTGAGE', PLEDGE_PERIOD_TYPES.MORTGAGE_EXECUTION_ORDER),
  TASINIR_REHNI: executionDays('PLEDGE', PLEDGE_PERIOD_TYPES.MOVABLE_EXECUTION_ORDER),
});

/** Para alacağı ilamının icra emri ihtarı (m. 32, Örnek 4-5); nafakada m. 344 şikâyet koşuluyla eklenir. */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getIcraEmriTemplate(), getIcraEmriNafakaTemplate(); officialText()
/// </remarks>
export function executionOrderNoticeText(kind: 'PARA' | 'NAFAKA'): string {
  const alimony = kind === 'NAFAKA'
    ? '; nafakaya ilişkin kararın gereğini yerine getirmezseniz alacaklının şikâyeti üzerine İİK m. 344 gereğince üç aya kadar tazyik hapsine karar verileceği, hapsin uygulanmasına başlandıktan sonra kararın gereği yerine getirilirse tahliye edileceğiniz'
    : '';
  return `Yukarıda yazılı ${kind === 'NAFAKA' ? 'nafaka' : 'ilam'} alacağını ve takip giderlerini işbu icra emrinin tebliğinden itibaren ${EXECUTION_ORDER_DAYS} GÜN içinde icra dairesinin banka hesabına ödemeniz; bu süre içinde ödemez ve icra mahkemesinden veya istinaf, temyiz ya da yargılamanın iadesi yoluyla ait olduğu mahkemeden icranın geri bırakılmasına dair bir karar getirmediğiniz takdirde cebri icra yapılacağı; yine bu süre içinde İİK m. 74 gereğince ${DECLARATION_OF_ASSETS}${alimony} ihtar olunur.`;
}

/** Rehnin paraya çevrilmesi yoluyla takipte icra emri ihtarı: ipotek m. 149 (Örnek 6), ilamlı taşınır rehni m. 150/h (Örnek 44). */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getPledgeExecutionOrderTemplate(); officialText()
/// </remarks>
export function pledgeExecutionOrderNoticeText(path: 'IPOTEK' | 'TASINIR_REHNI'): string {
  const isMortgage = path === 'IPOTEK';
  const court = isMortgage ? 'icra mahkemesinden' : 'icra mahkemesinden veya istinaf, temyiz ya da yargılamanın iadesi yoluyla ait olduğu mahkemeden';
  return `Yukarıda yazılı borcu ve takip giderlerini işbu icra emrinin tebliğinden itibaren ${PLEDGE_EXECUTION_DAYS[path]} GÜN içinde icra dairesinin banka hesabına ödemeniz; bu süre içinde borç ödenmez ve ${court} icranın geri bırakılmasına dair bir karar getirilmezse alacaklının ${isMortgage ? 'taşınmazın' : 'rehnedilmiş malın'} satışını isteyebileceği ihtar olunur.`;
}

const OBJECTION_GROUNDS =
  'borcunuz olmadığı veya malın yedinizde bulunmadığı, haciz ihbarnamesinin tebliğinden önce borcun ödendiği, malın istihlak edildiği veya kusurunuz olmaksızın telef olduğu, malın borçluya ait olmadığı veya size rehnedildiği ya da alacağın borçluya veya emrettiği yere verildiği gibi bir iddianız varsa';

/** Maaş ve ücret haczinde işverene yazılan kanuni ödevler (m. 355, 356). Belgeye yalnız onaylıysa basılır. */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateService.getSeizureNoticeTemplate() (maaş haczi); officialText()
/// </remarks>
export const salarySeizureNoticeText = (): string =>
  'İİK m. 355 gereğince haczin icra edildiğini ve borçlunun maaş ve ücretinin miktarını en geç bir hafta içinde icra dairesine bildirmeniz; borç bitinceye kadar haczolunan miktarı kesip hemen icra dairesine göndermeniz; borçlunun maaş, ücret veya görevindeki değişikliği ya da hizmetine son verildiğini derhal icra dairesine bildirmeniz; borçlu maaş veya ücretini başka bir şubeden almaya başlarsa o şubeyi veya amirini de hacizden haberdar etmeniz gerekir. İİK m. 356 gereğince kesilmeyen veya ilk vasıta ile gönderilmeyen para, ayrıca mahkemeden hüküm alınmasına gerek kalmaksızın, sorumluların maaşlarından veya sair mallarından alınır.';

export type GarnishmentNoticeStage = '89_1' | '89_2' | '89_3';

/** 89/2 ve 89/3: önceki ihbarnamenin konusu (Yönetmelik m. 43, 44). Tutar belge gününün borcudur, önceki ihbarnamedeki tutar diye sunulmaz. */
const GARNISHED_DEBT = 'borçlunun {gün} günü itibarıyla {kapsam} *{tutar}* tutarındaki borcu için tarafınız {hak ve alacak} üzerine konulan hacze ilişkin';
const GARNISHMENT_CASE = 'Dairemizin yukarıda numarası yazılı dosyasından alacaklı *{alacaklı}* tarafından borçlu *{borçlu}* aleyhine başlatılan icra takibinde';

/** Haciz ihbarnamelerinin başlığı ve ihtardan önceki cümleleri; `*...*` arası kalın basılır, `{...}` yerleri dosyadan dolar. */
/// <remarks>Çağrıldığı yerler: TemplateService.getIhbarname89_1Template(), getIhbarname89_2Template(), getIhbarname89_3Template(); officialText().</remarks>
export const GARNISHMENT_LETTERS = Object.freeze({
  '89_1': {
    title: 'BİRİNCİ HACİZ İHBARNAMESİ (89/1)',
    subtitle: '(İİK m. 89/1)',
    intro: `${GARNISHMENT_CASE};`,
    finding: 'Borçlunun {kapsam} *{tutar}* tutarındaki borcundan dolayı, borçlunun tarafınız {hak ve alacak} üzerine bu tutarla sınırlı olarak haciz konulmuştur.',
  },
  '89_2': {
    title: 'İKİNCİ HACİZ İHBARNAMESİ (89/2)',
    subtitle: '(İİK m. 89/3)',
    intro: `${GARNISHMENT_CASE}, ${GARNISHED_DEBT} Birinci Haciz İhbarnamesi (89/1) size *{birinci ihbarnamenin tebliğ tarihi}* tarihinde tebliğ edilmiştir.`,
  },
  '89_3': {
    title: 'ÜÇÜNCÜ HACİZ İHBARNAMESİ (89/3)',
    subtitle: '(İİK m. 89/3)',
    intro: `${GARNISHMENT_CASE}, ${GARNISHED_DEBT} İkinci Haciz İhbarnamesi (89/2) size *{ikinci ihbarnamenin tebliğ tarihi}* tarihinde tebliğ edilmiş; süresi içinde itiraz etmediğiniz, borcu ödemediğiniz veya malı teslim etmediğiniz için borç zimmetinizde, mal yedinizde sayılmıştır.`,
  },
}) satisfies Readonly<Record<GarnishmentNoticeStage, Readonly<Record<string, string>>>>;

/** Haczedilen hakkın üçüncü kişinin türüne göre yazılışı. */
const GARNISHED_RIGHTS: Readonly<Record<'BANKA' | 'ISVEREN' | 'KIRACI' | 'DIGER', readonly [kind: string, text: string]>> = Object.freeze({
  BANKA: ['banka', 'nezdinde bulunan mevduat, hak ve alacakları'],
  ISVEREN: ['işveren', "nezdinde bulunan maaş ve ücret alacaklarının 1/4'ü"],
  KIRACI: ['kiracı', 'nezdinde bulunan kira alacakları'],
  DIGER: ['öteki üçüncü kişiler', 'nezdinde bulunan hak ve alacakları'],
});

/// <remarks>Çağrıldığı yerler: TemplateService.getIhbarname89_1Template(), getIhbarname89_2Template(), getIhbarname89_3Template().</remarks>
export const garnishedRights = (type: string): string => (Object.prototype.hasOwnProperty.call(GARNISHED_RIGHTS, type) ? GARNISHED_RIGHTS[type as keyof typeof GARNISHED_RIGHTS] : GARNISHED_RIGHTS.DIGER)[1];

/** Haciz ihbarnamelerinin ihtar paragrafı (m. 89; Yönetmelik m. 42-44; Örnek 20, 21, 21/a). */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateService.getIhbarname89_1Template(), getIhbarname89_2Template(), getIhbarname89_3Template(); officialText()
/// </remarks>
export function garnishmentNotice(stage: GarnishmentNoticeStage): readonly NoticePart[] {
  const { first, second, third, actionProof } = GARNISHMENT_NOTICE_PERIODS;
  switch (stage) {
    case '89_1':
      return [
        t('Bundan böyle borcunuzu ancak icra dairesinin banka hesabına ödeyebileceğiniz, borçluya yapılan ödemenin geçerli olmayacağı; haczedilen taşınır malı ancak icra dairesine teslim edebileceğiniz ve borçluya vermemeniz, aksi halde malın bedelini icra dairesine ödemek zorunda kalacağınız; '),
        t(`${OBJECTION_GROUNDS} bunu bu ihbarnamenin tebliğinden itibaren `), b(days(first)),
        t(' içinde yazılı veya sözlü olarak icra dairesine bildirmeniz, aksi halde borcun zimmetinizde, malın yedinizde sayılacağı ihtar olunur.'),
      ];
    case '89_2':
      return [
        t('Birinci haciz ihbarnamesine süresi içinde itiraz edilmediğinden borç zimmetinizde, mal yedinizde sayılmıştır. '),
        t(`${OBJECTION_GROUNDS.replace(/^b/, 'B')} bu ihbarnamenin tebliğinden itibaren `), b(days(second)),
        t(' içinde yazılı veya sözlü olarak icra dairesine itirazda bulunmanız; itirazda bulunmadığınız takdirde zimmetinizde sayılan borcu aynı '), b(days(second)), t(' içinde icra dairesinin banka hesabına yatırmanız veya yedinizde sayılan malı icra dairesine teslim etmeniz gerekir. İtiraz etmez, ödemez ve malı teslim etmezseniz üçüncü bir bildirimle, bu bildirimin tebliğinden itibaren '),
        b(days(third)), t(' içinde ödeme, teslim veya menfi tespit davası açmanız istenecek; bunlar yapılmazsa borcu ödemeye veya malı teslime zorlanacağınız ihtar olunur (İİK m. 89/3).'),
      ];
    case '89_3':
      return [
        t('İşbu Üçüncü Haciz İhbarnamesinin tebliğinden itibaren '), b(days(third)),
        t(' içinde borcu icra dairesinin banka hesabına yatırmanız, yedinizde sayılan malı icra dairesine teslim etmeniz ya da icra takibinin yapıldığı veya yerleşim yerinizin bulunduğu yer mahkemesinde menfi tespit davası açmanız gerekir. Aksi halde zimmetinizde sayılan borcu ödemeye veya yedinizde sayılan malı teslime zorlanacağınız ihtar olunur (İİK m. 89/3). '),
        t(`Menfi tespit davası açarsanız, dava açtığınıza dair belgeyi bu ihbarnamenin tebliğinden itibaren ${days(actionProof)} içinde icra dairesine teslim etmeniz gerekir; bu durumda hakkınızdaki cebri icra işlemleri karar kesinleşinceye kadar durur.`),
      ];
  }
}

/** İİK m. 89'un 2-5. fıkraları, resmî metinden (değişiklik notları çıkarıldı). */
const ARTICLE_89_PARAGRAPHS: readonly string[] = [
  'Üçüncü şahıs; borcu olmadığı veya malın yedinde bulunmadığı veya haciz ihbarnamesinin tebliğinden önce borç ödenmiş veya mal istihlak edilmiş veya kusuru olmaksızın telef olmuş veya malın borçluya ait olmadığı veya malın kendisine rehnedilmiş olduğu veya alacak borçluya veya emrettiği yere verilmiş olduğu gibi bir iddiada ise, keyfiyeti, haciz ihbarnamesinin kendisine tebliğinden itibaren yedi gün içinde icra dairesine yazılı veya sözlü olarak bildirmeye mecburdur.',
  'Üçüncü şahıs, haciz ihbarnamesinin kendisine tebliğinden itibaren yedi gün içinde itiraz etmezse, mal yedinde veya borç zimmetinde sayılır ve kendisine gönderilen haciz ihbarnamesine süresinde itiraz etmediği, bu nedenle de malın yedinde veya borcun zimmetinde sayıldığı ikinci bir ihbarname ile bildirilir. Bu ikinci ihbarnamede ayrıca, üçüncü şahsın ihbarnamenin kendisine tebliğinden itibaren yedi gün içinde ikinci fıkrada belirtilen sebeplerle itirazda bulunması, itirazda bulunmadığı takdirde zimmetinde sayılan borcu icra dairesine ödemesi veya yedinde sayılan malı icra dairesine teslim etmesi istenir. İkinci ihbarnameye süresi içinde itiraz etmeyen ve zimmetinde sayılan borcu icra dairesine ödemeyen veya yedinde sayılan malı icra dairesine teslim etmeyen üçüncü şahsa onbeş gün içinde parayı icra dairesine ödemesi veya yedinde sayılan malı teslim etmesi yahut bu süre içinde menfi tespit davası açması, aksi takdirde zimmetinde sayılan borcu ödemeye veya yedinde sayılan malı teslime zorlanacağı bildirilir. Bu bildirimi alan üçüncü şahıs, icra takibinin yapıldığı veya yerleşim yerinin bulunduğu yer mahkemesinde süresi içinde menfi tespit davası açtığına dair belgeyi bildirimin yapıldığı tarihten itibaren yirmi gün içinde ilgili icra dairesine teslim ettiği takdirde, hakkında yürütülen cebri icra işlemleri menfi tespit davası sonunda verilen kararın kesinleşmesine kadar durur. Bu süre içinde 106 ncı maddede belirtilen süreler işlemez. Bu davada üçüncü şahıs, takip borçlusuna borçlu olmadığını veya malın takip borçlusuna ait olmadığını ispat etmeye mecburdur. Üçüncü şahıs açtığı bu davayı kaybederse, mahkemece, dava konusu şeyin yüzde yirmisinden aşağı olmamak üzere bir tazminata mahkûm edilir. Bu fıkraya göre açılacak menfi tespit davaları maktu harca tabidir.',
  'Üçüncü şahıs, haciz ihbarnamesine müddeti içinde itiraz ederse, alacaklı, üçüncü şahsın verdiği cevabın aksini icra mahkemesinde ispat ederek üçüncü şahsın 338 inci maddenin 1 inci fıkrası hükmüne göre cezalandırılmasını ve ayrıca tazminata mahküm edilmesini istiyebilir. İcra mahkemesi, tazminat hakkındaki davayı genel hükümlere göre halleder.',
  'Üçüncü şahıs, kusuru olmaksızın bir mani sebebiyle müddeti içinde haciz ihbarnamesine itiraz etmediği takdirde 65 inci madde hükmü uygulanır. Her hâlde üçüncü şahıs, borçlu ile kötü niyetli alacaklıya karşı dava açarak ödemek zorunda kaldığı paranın veya teslim ettiği malın iadesini isteyebilir.',
];

/** İhbarnameyle birlikte muhataba bildirilen kanun fıkraları: 89/1 ve 89/2'de 2-5, 89/3'te 3-5 (Yönetmelik m. 42-44). */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateService.getIhbarname89_1Template(), getIhbarname89_2Template(), getIhbarname89_3Template(); officialText()
/// </remarks>
export const garnishmentStatute = (stage: GarnishmentNoticeStage): { readonly title: string; readonly paragraphs: readonly string[] } =>
  stage === '89_3'
    ? { title: 'İcra ve İflas Kanunu m. 89, 3-5. fıkralar', paragraphs: ARTICLE_89_PARAGRAPHS.slice(1) }
    : { title: 'İcra ve İflas Kanunu m. 89, 2-5. fıkralar', paragraphs: ARTICLE_89_PARAGRAPHS };

export type OfficialTextKey = `ODEME_EMRI_${PaymentOrderPath}` | 'ICRA_EMRI_PARA' | 'ICRA_EMRI_NAFAKA' | 'ICRA_EMRI_IPOTEK' | 'ICRA_EMRI_TASINIR_REHNI' | `IHBARNAME_${GarnishmentNoticeStage}` | 'MAAS_HACZI' | EnforcementLetterKey;

export interface OfficialTextVersion {
  /** Metin değişince artar; `digest` uymuyorsa test düşer. */
  readonly version: string;
  readonly digest: string;
  /** Onay verisi burada TUTULMAZ: onay owner'ın sürüme verdiği ayrı kayıttır. Bu alan yalnız depodaki başlangıç durumudur. */
  readonly approval: 'ONAY_BEKLIYOR';
  readonly basis: string;
}

const pending = (version: string, digest: string, basis: string): OfficialTextVersion => Object.freeze({ version, digest, approval: 'ONAY_BEKLIYOR', basis });

const LETTER_BASIS = 'Belgenin bugünkü metni; metinde kanun maddesi yazılı değil';
const NOTICE_PARTIES = 'taraf ve vekil adresleri belgede ayrıca yazılır';

/**
 * Resmî ihtar metinlerinin sürüm kaydı. Depoda hiçbiri onaylı değildir (S44-A: "Nihai metinler onayıma sunulsun"); onay büro başına
 * `DocumentTextApproval` kaydıdır ve onay yokken metin hiçbir yoldan basılmaz.
 */
export const OFFICIAL_TEXT_VERSIONS: Readonly<Record<OfficialTextKey, OfficialTextVersion>> = Object.freeze({
  ODEME_EMRI_ILAMSIZ: pending('2027-01-01.1', '8f6fcec1ea0fe501', 'İİK m. 60, 62, 74, 76; Yönetmelik m. 29, Örnek 7'),
  ODEME_EMRI_KAMBIYO: pending('2026-12-31.2', '2478d03c5a290007', 'İİK m. 74, 75, 76, 168; Yönetmelik Örnek 10'),
  ODEME_EMRI_TASINIR_REHNI: pending('2026-12-31.2', '68e2eb7ab6191508', 'İİK m. 146, 147; Yönetmelik Örnek 8'),
  ODEME_EMRI_IPOTEK: pending('2026-12-31.2', '7023fd23e0de673e', 'İİK m. 149/b, 150; Yönetmelik Örnek 9'),
  ODEME_EMRI_IFLAS_ADI: pending('2026-12-31.1', 'b6c52ea747f5cce3', 'İİK m. 155; Yönetmelik Örnek 11'),
  ODEME_EMRI_IFLAS_KAMBIYO: pending('2026-12-31.2', 'b4fff1fff053dee3', 'İİK m. 171; Yönetmelik Örnek 12'),
  ICRA_EMRI_PARA: pending('2026-12-31.1', '5d9248565864b36e', 'İİK m. 32, 74, 76; Yönetmelik Örnek 4-5'),
  ICRA_EMRI_NAFAKA: pending('2026-12-31.1', '312fc924e5315a1b', 'İİK m. 32, 74, 76, 344; Yönetmelik Örnek 4-5'),
  ICRA_EMRI_IPOTEK: pending('2026-12-31.2', 'bece81bae27779d4', 'İİK m. 149, 150/ı; Yönetmelik Örnek 6'),
  ICRA_EMRI_TASINIR_REHNI: pending('2026-12-31.2', '0e808a2c301d41d8', 'İİK m. 150/h; Yönetmelik Örnek 44'),
  IHBARNAME_89_1: pending('2027-01-01.2', 'f8839d860b90a30d', `İİK m. 83, 85, 89/1-5; İş Kanunu m. 35; Yönetmelik m. 42, Örnek 20 (${NOTICE_PARTIES})`),
  IHBARNAME_89_2: pending('2027-01-01.2', 'f5e3b3d4cde7c521', `İİK m. 89/3; Yönetmelik m. 43, Örnek 21 (${NOTICE_PARTIES})`),
  IHBARNAME_89_3: pending('2027-01-01.2', '72be1cabda02a90a', `İİK m. 9, 89/3; Yönetmelik m. 44, Örnek 21/a (${NOTICE_PARTIES})`),
  MAAS_HACZI: pending('2027-01-01.3', 'ced969dedc6db16c', 'İşverenin ödevleri: İİK m. 355, 356; talep cümlesinde kanun maddesi yazılı değil'),
  HACIZ_BANKA: pending('2027-01-01.2', '287cbc754d4c21ec', 'Haczin tutarla sınırı: İİK m. 85/1'),
  HACIZ_ARAC: pending('2027-01-01.1', '74cc9e43d8b74857', LETTER_BASIS),
  HACIZ_TASINMAZ: pending('2027-01-01.2', 'a95f7f5a92baa3f4', 'Alacaklının tebliğe yarar adresi: İİK m. 91/1'),
  SATIS_TALEBI: pending('2027-01-01.2', 'd46b1ef36398ea03', 'Satış, kıymet takdiri, muhafaza ve peşin gider: İİK m. 106'),
  ALACAK_HACZI_TALEBI: pending('2027-01-01.2', '7f276da2b0ba2668', 'İİK m. 78, 79, 85'),
});

/** Sürüm kaydının kapsadığı tam metin. */
/// <remarks>
/// Çağrıldığı yerler:
///  - officialTextDigest(); onay ekranı ve sürüm testi
/// </remarks>
export function officialText(key: OfficialTextKey): string {
  if (key === 'MAAS_HACZI') return [plainLetter(SEIZURE_LETTERS.SALARY), salarySeizureNoticeText()].join('\n');
  if (isEnforcementLetterKey(key)) return enforcementLetterText(key);
  if (key === 'ICRA_EMRI_PARA') return executionOrderNoticeText('PARA');
  if (key === 'ICRA_EMRI_NAFAKA') return executionOrderNoticeText('NAFAKA');
  if (key === 'ICRA_EMRI_IPOTEK') return pledgeExecutionOrderNoticeText('IPOTEK');
  if (key === 'ICRA_EMRI_TASINIR_REHNI') return pledgeExecutionOrderNoticeText('TASINIR_REHNI');
  if (key.startsWith('IHBARNAME_')) {
    const stage = key.slice('IHBARNAME_'.length) as GarnishmentNoticeStage;
    const rights = [`{hak ve alacak}, üçüncü kişinin türüne göre: ${Object.values(GARNISHED_RIGHTS).map(([kind, text]) => `${kind} için "${text}"`).join('; ')}.`];
    return [plainLetter(GARNISHMENT_LETTERS[stage]), ...scopeNote(GARNISHMENT_LETTERS[stage]), ...rights, plain(garnishmentNotice(stage)), garnishmentStatute(stage).title, ...garnishmentStatute(stage).paragraphs].join('\n');
  }
  return paymentOrderNoticeText(key.slice('ODEME_EMRI_'.length) as PaymentOrderPath);
}

/** Metnin özeti: sürüm artırılmadan metin değiştirilirse kayıtla uyuşmaz. */
export const officialTextDigest = (key: OfficialTextKey): string => createHash('sha256').update(officialText(key), 'utf8').digest('hex').slice(0, 16);

const TITLES: Readonly<Record<OfficialTextKey, string>> = Object.freeze({
  ODEME_EMRI_ILAMSIZ: 'Ödeme emri ihtarı: ilamsız takip (Örnek 7)',
  ODEME_EMRI_KAMBIYO: 'Ödeme emri ihtarı: kambiyo takibi (Örnek 10)',
  ODEME_EMRI_TASINIR_REHNI: 'Ödeme emri ihtarı: taşınır rehni (Örnek 8)',
  ODEME_EMRI_IPOTEK: 'Ödeme emri ihtarı: ipotek (Örnek 9)',
  ODEME_EMRI_IFLAS_ADI: 'Ödeme emri ihtarı: iflas yolu (Örnek 11)',
  ODEME_EMRI_IFLAS_KAMBIYO: 'Ödeme emri ihtarı: kambiyoda iflas yolu (Örnek 12)',
  ICRA_EMRI_PARA: 'İcra emri ihtarı: para alacağı (Örnek 4-5)',
  ICRA_EMRI_NAFAKA: 'İcra emri ihtarı: nafaka (Örnek 4-5)',
  ICRA_EMRI_IPOTEK: 'İcra emri ihtarı: ipotek (Örnek 6)',
  ICRA_EMRI_TASINIR_REHNI: 'İcra emri ihtarı: taşınır rehni (Örnek 44)',
  IHBARNAME_89_1: '89/1 haciz ihbarnamesi (Örnek 20)',
  IHBARNAME_89_2: '89/2 haciz ihbarnamesi (Örnek 21)',
  IHBARNAME_89_3: '89/3 haciz ihbarnamesi (Örnek 21/a)',
  MAAS_HACZI: 'Maaş ve ücret haczi müzekkeresi: talep ve işverenin ödevleri',
  HACIZ_BANKA: 'Banka haczi müzekkeresi',
  HACIZ_ARAC: 'Araç haczi müzekkeresi',
  HACIZ_TASINMAZ: 'Taşınmaz haczi müzekkeresi',
  SATIS_TALEBI: 'Satış talebi',
  ALACAK_HACZI_TALEBI: 'Alacak haczi talebi (dosya haczi)',
});

/// <remarks>Çağrıldığı yerler: documentText() → Ayarlar > Belge Metinleri ve onay bekleyen metin uyarıları.</remarks>
export const officialTextTitle = (key: OfficialTextKey): string => TITLES[key];

export interface OfficialTextNotice {
  readonly key: OfficialTextKey;
  readonly version: string;
  readonly approval: 'ONAYLI' | OfficialTextVersion['approval'];
  readonly message: string;
}

/** Ekrana giden sürüm ve onay bilgisi. `approved`: büronun bu sürüme verdiği geçerli onay (`readApprovedTexts`). */
/// <remarks>
/// Çağrıldığı yerler:
///  - DocumentTemplateService.findOfficialTextNotice(), ThirdPartyService.getThirdPartiesWithStatus()
/// </remarks>
export function officialTextNotice(key: OfficialTextKey, approved: boolean): OfficialTextNotice {
  const { version } = OFFICIAL_TEXT_VERSIONS[key];
  return approved
    ? { key, version, approval: 'ONAYLI', message: `Bu belgedeki yasal ihtar metni (sürüm ${version}) onaylı.` }
    : { key, version, approval: 'ONAY_BEKLIYOR', message: `Bu belge alınamıyor: yasal ihtar metni (sürüm ${version}) onay bekliyor. Metni büronun mali yetki sahibi Belge Metinleri ekranından onaylayabilir.` };
}

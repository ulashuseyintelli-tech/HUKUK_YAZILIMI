/**
 * Karşılıksız çek şikâyetinin kapıları: hangi çek için hazırlandığı ve suçun kurucu bilgileri. SAF.
 *
 * Resmî metinler mevzuat.gov.tr'den 31.12.2026'da okundu: 5941 s. Çek Kanunu m. 5/1 (her çek ayrı suçtur; çek, üzerindeki düzenleme
 * tarihine göre kanuni ibraz süresinde ibraz edilmiş olmalı), m. 5/2 (tüzel kişide sorumlu gerçek kişidir), geçici m. 3/5 (düzenleme
 * tarihinden önceki ibraz 31.12.2028'e kadar geçersizdir); 6102 s. TTK m. 796 (ibraz süresi on gün, bir ay, üç ay), m. 816/2 (tatil).
 */
import { BadRequestException } from '@nestjs/common';
import { addCalendarDays, officialHolidayOf, showDay } from '../legal-deadline/execution-period';

export interface ComplaintCheck {
  readonly id?: string;
  readonly type: string;
  readonly serialNo?: string;
  readonly bankName?: string;
  readonly amount?: string;
  readonly currency?: string;
  readonly issueDate?: string;
  readonly presentationDate?: string;
  readonly isBounced?: boolean;
  readonly bounceDate?: string;
}

/**
 * Şikâyete konu çek. Dosyada birden çok karşılıksız çek varsa ilki seçilmez: her çek ayrı suçtur, kullanıcıya sorulur. Karşılıksız çek
 * yoksa ilk çek döner; eksiği `complaintCheckProblems` söyler. Dosyada çek yoksa undefined.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.generateKarsiliksizCekSikayetFromCase().</remarks>
export function pickComplaintCheck<T extends ComplaintCheck>(instruments: readonly T[], instrumentId?: string): T | undefined {
  const checks = instruments.filter(({ type }) => type === 'CEK');
  if (instrumentId) {
    const chosen = checks.find(({ id }) => id === instrumentId);
    if (!chosen) throw new BadRequestException({ code: 'CEK_DOSYADA_YOK', message: 'Şikâyet dilekçesi hazırlanmadı: seçilen çek bu dosyada kayıtlı değil.' });
    return chosen;
  }
  const bounced = checks.filter(({ isBounced }) => isBounced);
  if (bounced.length > 1) {
    throw new BadRequestException({
      code: 'CEK_SECILMEDI',
      message: `Şikâyet dilekçesi hazırlanmadı: dosyada karşılıksız işlemi yapılmış ${bounced.length} çek var ve her çek ayrı şikâyet konusudur (5941 sayılı Kanun m. 5/1). Dilekçenin hangi çek için hazırlanacağını seçin; öteki çekler için ayrıca dilekçe alın.`,
      cekler: bounced.map(({ id, serialNo, bankName, amount, currency, bounceDate }) => ({ id, serialNo, bankName, amount, currency, bounceDate })),
    });
  }
  return bounced[0] ?? checks[0];
}

const at = (day: string) => new Date(`${day}T00:00:00.000Z`);
const show = (day: string) => showDay(at(day));

/** Ay olarak belirlenen sürenin son günü; o ayda aynı gün yoksa ayın son günü. */
function addMonths(day: Date, months: number): Date {
  const result = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + months, 1));
  const lastOfMonth = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day.getUTCDate(), lastOfMonth));
  return result;
}

/** Son gün iş günü değilse izleyen ilk iş günü; cumartesi de iş günü sayılmaz ki süresindeki ibraz geç denmesin. */
function nextWorkday(day: Date): string {
  let last = day;
  while (last.getUTCDay() === 6 || officialHolidayOf(last)) last = addCalendarDays(last, 1);
  return last.toISOString().slice(0, 10);
}

/**
 * Çek kaydının dilekçeyi durduran eksikleri ve kullanıcının denetlemesi gereken noktalar. İbraz süresi çekin düzenlendiği ve ödeneceği
 * yere bağlıdır; bu yerler kayıtlı olmadığından on günü aşan ibrazda uyarılır, en uzun süreyi (üç ay) aşan ibrazda durulur.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.complaintDrawerOf().</remarks>
export function complaintCheckProblems({ isBounced, bounceDate, presentationDate, issueDate, bankName }: ComplaintCheck): { missing: string[]; warnings: string[] } {
  const missing = [
    ...(isBounced && bounceDate ? [] : ['çek hakkında yapılan "karşılıksızdır işlemi" ve günü']),
    ...(presentationDate ? [] : ['çekin ibraz günü ve bu günün dayanağı']),
    ...(issueDate ? [] : ['çekin keşide günü']),
    ...(bankName?.trim() ? [] : ['çekin muhatap bankası (muhatap banka adı)']),
  ];
  const warnings: string[] = [];
  if (presentationDate && bounceDate && bounceDate < presentationDate) {
    missing.push(`"karşılıksızdır işlemi" günü (${show(bounceDate)}) ibraz gününden (${show(presentationDate)}) önce yazılmış`);
  }
  if (presentationDate && issueDate) {
    const issued = at(issueDate);
    const days = `düzenleme günü ${show(issueDate)}, ibraz günü ${show(presentationDate)}`;
    if (presentationDate < issueDate) {
      missing.push(`çek, üzerindeki düzenleme gününden önce ibraz edilmiş görünüyor (${days}); böyle bir ibraz geçersizdir ve suç oluşmaz (5941 sayılı Kanun m. 5/1 ve geçici m. 3/5)`);
    } else if (presentationDate > nextWorkday(addMonths(issued, 3))) {
      missing.push(`çek kanuni ibraz süresi geçtikten sonra ibraz edilmiş görünüyor (${days}); en uzun ibraz süresi üç aydır, süresinde ibraz edilmeyen çekte suç oluşmaz (TTK m. 796, 5941 sayılı Kanun m. 5/1)`);
    } else if (presentationDate > nextWorkday(addCalendarDays(issued, 10))) {
      warnings.push(
        `İbraz süresini kontrol edin: ${days}. Süre, çek düzenlendiği yerde ödenecekse on gün, başka yerde ödenecekse bir ay, düzenlenme ve ödeme yeri ayrı kıtalardaysa üç aydır (TTK m. 796). ${
          presentationDate > nextWorkday(addMonths(issued, 1)) ? 'Bu çek bir aydan sonra ibraz edilmiş; yalnız ayrı kıta hâlinde süresindedir.' : 'Bu çek on günden sonra ibraz edilmiş; yalnız başka yerde ödenecekse süresindedir.'
        } Süresinde ibraz edilmeyen çekte suç oluşmaz (5941 sayılı Kanun m. 5/1).`,
      );
    }
  }
  return { missing, warnings };
}

/** Şirket çekinde sanık yerine yazılan, doldurulacak yer; sorumlu gerçek kişi programda kayıtlı değildir. */
export const COMPANY_ACCUSED_PLACEHOLDER = '[TÜZEL KİŞİNİN MALİ İŞLERİNİ YÜRÜTMEKLE GÖREVLİ YÖNETİM ORGANI ÜYESİNİN ADI SOYADI, T.C. KİMLİK NO, ADRESİ - böyle bir üye belirlenmemişse yönetim organını oluşturan gerçek kişi ya da kişiler]';

/// <remarks>Çağrıldığı yerler: TemplateEngineService.complaintDrawerOf().</remarks>
export const companyAccusedWarning = (companyName: string): string =>
  `Çek bir tüzel kişiye ait: ${companyName} sanık olarak yazılmadı. Sorumlu olan gerçek kişi, tüzel kişinin mali işlerini yürütmekle görevlendirilen yönetim organı üyesi, böyle bir belirleme yoksa yönetim organını oluşturan gerçek kişilerdir (5941 sayılı Kanun m. 5/2). Bu kişiyi ticaret sicilinden belirleyip dilekçedeki köşeli ayraçlı yere yazın.`;

const ACCUSED_LINES = /^(SANIK +: )(\{\{debtor\.name\}\}\{\{debtor\.number\}\})\n( +)(\{\{debtor\.address\}\})$/m;
const ACCUSED_SENTENCE = '1. Sanık {{debtor.name}}{{debtor.number}}, ';

/** Şirket çekinin dilekçe metni: sanığın yeri boş, çek hesabı sahibi şirket ayrı yazılır. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.generateKarsiliksizCekSikayet().</remarks>
export function companyDrawerComplaint(content: string): string {
  const written = content
    .replace(ACCUSED_LINES, (_match, head: string, party: string, pad: string, address: string) => `${head}${COMPANY_ACCUSED_PLACEHOLDER}\n${pad}Çek hesabı sahibi tüzel kişi: ${party}\n${pad}${address}`)
    .replace(ACCUSED_SENTENCE, () => '1. Sanığın, çek karşılığını ilgili banka hesabında bulundurmakla yükümlü olduğu (5941 sayılı Kanun m. 5/2) {{debtor.name}}{{debtor.number}}, ');
  if (!written.includes(COMPANY_ACCUSED_PLACEHOLDER) || written.includes(ACCUSED_SENTENCE)) {
    throw new BadRequestException({ code: 'SABLON_ALANI_BOS_KALDI', message: 'Dilekçede sanığın yazılacağı yer bulunamadı. Belge hazırlanmadı; bu durumu yazılım destek kişisine bildirin.' });
  }
  return written;
}

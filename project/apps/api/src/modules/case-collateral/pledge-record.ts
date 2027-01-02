import { BadRequestException } from '@nestjs/common';
import { collateralRows } from '../../common/f03-read-fields';
import { isoCalendarDay } from '../../common/calendar-day.validator';
import { turkeyToday } from '../../common/turkey-calendar';

/**
 * Rehinli takipte belgeye yazılacak rehin bilgisi (S45-A, owner 31.12.2026). SAF çözücü; yalnız `readPledgeRows` veritabanı okur.
 *
 * Kaynak: 2004 sayılı İcra ve İflas Kanunu, mevzuat.gov.tr (MevzuatNo=2004), 31.12.2026'da okundu.
 *  - m. 145: takip talebinde merhun, rehni veren ya da mülkiyeti kazanan üçüncü kişi ve sonra gelen rehin hakkı sahibi yazılır.
 *  - m. 146, 149, 149/b: üçüncü kişi rehin malikine de ayrıca ödeme / icra emri gönderilir.
 *  - m. 149: akit tablosu kayıtsız şartsız para borcu ikrarı içeriyorsa icra emri; m. 149/b: öteki muaccel alacaklarda ödeme emri.
 *  - m. 150/ı: kredi ipoteğinde hesap özeti ya da ihtarın noterden tebliğini gösteren suretle m. 149 uygulanır.
 *  - m. 23: ticari işletme rehni, alacak ve sair haklar üzerindeki rehin taşınır rehnidir.
 * Boş alan tahmin edilmez; belge nedeniyle durur.
 */
export const MORTGAGE_DEED_NATURES = ['KAYITSIZ_SARTSIZ_IKRAR', 'KREDI_HESAP_OZETI', 'DIGER'] as const;
export type MortgageDeedNature = (typeof MORTGAGE_DEED_NATURES)[number];
export const PLEDGE_OWNER_STATUSES = ['BORCLU', 'UCUNCU_KISI_REHIN_VERDI', 'MULKIYET_UCUNCU_KISIYE_GECTI'] as const;
export type PledgeOwnerStatus = (typeof PLEDGE_OWNER_STATUSES)[number];

export type PledgePath = 'TASINIR_REHNI' | 'IPOTEK';

export interface PledgeRow {
  readonly collateralType?: string | null;
  readonly description?: string | null;
  readonly tapuInfo?: string | null;
  readonly vehiclePlate?: string | null;
  readonly registrationDate?: Date | string | null;
  readonly registrationNo?: string | null;
  readonly registrationOffice?: string | null;
  readonly mortgageDeedNature?: string | null;
  readonly accountStatementServedAt?: Date | string | null;
  readonly ownerStatus?: string | null;
  readonly ownerName?: string | null;
  readonly ownerAddress?: string | null;
  readonly subsequentCreditor?: string | null;
  readonly subsequentAddress?: string | null;
}

export interface PledgeInfo {
  readonly type: 'REHIN' | 'IPOTEK';
  readonly description: string;
  readonly ownerName?: string;
  readonly ownerAddress?: string;
  readonly subsequentCreditor?: string;
  readonly subsequentAddress?: string;
  /** Belgeye basılan satırlar: rehnedilen, dayanak belge, üçüncü kişi malik, sonra gelen rehin hakkı sahibi. */
  readonly lines: readonly string[];
}

export const PLEDGE_MISSING_CODE = 'REHIN_BILGISI_EKSIK';
export const MORTGAGE_NATURE_UNCLEAR_CODE = 'IPOTEK_NITELIGI_BELIRSIZ';
export const MORTGAGE_EXECUTION_ORDER_CODE = 'IPOTEKTE_ICRA_EMRI';
export const MORTGAGE_PAYMENT_ORDER_CODE = 'IPOTEKTE_ODEME_EMRI';

const MOVABLE_TYPES = new Set(['TASIT_REHNI', 'TICARI_REHIN', 'ALACAK_REHNI', 'MENKUL_REHIN']);
const WHERE = 'Dosya sayfasındaki "Rehin ve ipotek bilgisi" bölümünü tamamlayıp yeniden deneyin.';
const stop = (code: string, message: string, extra: Record<string, unknown> = {}) => new BadRequestException({ code, message, ...extra });
const text = (value: unknown): string => String(value ?? '').trim();
const isNature = (value: string): value is MortgageDeedNature => (MORTGAGE_DEED_NATURES as readonly string[]).includes(value);

function dayText(value: Date | string | null | undefined): string {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10).split('-').reverse().join('.') : '';
}

const rowsOf = (rows: readonly PledgeRow[], path: PledgePath) =>
  rows.filter(({ collateralType }) => (path === 'IPOTEK' ? collateralType === 'IPOTEK' : MOVABLE_TYPES.has(String(collateralType))));

/** Dosyadaki ipotek kayıtlarının tek niteliği; hiçbiri yazılmamışsa, biri boşsa ya da farklıysalar null. */
/// <remarks>
/// Çağrıldığı yerler:
///  - assertMortgageOrder(), assertCaseDocumentRequirements(), TemplateEngineService.getCaseData(), ProceedingClassificationService.resolveProceedingClassification()
/// </remarks>
export function mortgageDeedNature(rows: readonly PledgeRow[]): MortgageDeedNature | null {
  const natures = new Set(rowsOf(rows, 'IPOTEK').map((row) => text(row.mortgageDeedNature)));
  const [only = ''] = natures;
  return natures.size === 1 && isNature(only) ? only : null;
}

/** Kayıtların hepsi aynı aileden ise o yol; kayıt yoksa, karışıksa ya da türü "Diğer" ise null. */
/// <remarks>
/// Çağrıldığı yerler:
///  - casePledgeInfo(), ProceedingClassificationService.resolveProceedingClassification()
/// </remarks>
export const pledgePathOfRows = (rows: readonly PledgeRow[]): PledgePath | null =>
  (['TASINIR_REHNI', 'IPOTEK'] as const).find((path) => rows.length > 0 && rowsOf(rows, path).length === rows.length) ?? null;

/** İpotekte hangi emrin gönderileceği akit tablosunun niteliğinden gelir (m. 149, 149/b, 150/ı); istenen belge buna uymuyorsa durur. */
/// <remarks>
/// Çağrıldığı yerler:
///  - casePledgeInfo()
/// </remarks>
export function assertMortgageOrder(rows: readonly PledgeRow[], documentType: 'odeme-emri' | 'icra-emri'): void {
  if (rowsOf(rows, 'IPOTEK').length === 0) throw pledgeMissing(['ipotek kaydı']);
  const nature = mortgageDeedNature(rows);
  if (!nature) throw mortgageNatureUnclear();
  if (nature === 'DIGER' && documentType === 'icra-emri') {
    throw stop(MORTGAGE_PAYMENT_ORDER_CODE, 'Akit tablosu kayıtsız şartsız para borcu ikrarı içermiyor; bu ipotekte icra emri değil ödeme emri gönderilir (İİK m. 149/b). İcra emri üretilmedi.');
  }
  if (nature !== 'DIGER' && documentType === 'odeme-emri') {
    throw stop(MORTGAGE_EXECUTION_ORDER_CODE, `Bu ipotekte ödeme emri değil icra emri gönderilir (İİK ${nature === 'KREDI_HESAP_OZETI' ? 'm. 150/ı, 149' : 'm. 149'}). Ödeme emri üretilmedi; icra emri alın.`);
  }
}

/** Akit tablosunun niteliği yazılmamış ipotek. Çağrıldığı yerler: assertMortgageOrder(), assertCaseDocumentRequirements(). */
export const mortgageNatureUnclear = (): BadRequestException =>
  stop(MORTGAGE_NATURE_UNCLEAR_CODE, `İpotek akit tablosunun niteliği yazılmamış ya da ipotek kayıtlarında farklı yazılmış; ödeme emri mi icra emri mi gönderileceği (İİK m. 149, 149/b) buna bağlı olduğu için belge üretilmedi. Alacak ya da ipotek ilamla tespit edilmişse (İİK m. 150/h) bu belge henüz hazırlanamıyor. ${WHERE}`);

export function pledgeMissing(missing: readonly string[]): BadRequestException {
  return stop(PLEDGE_MISSING_CODE, `Rehin bilgisi eksik olduğu için belge üretilmedi. Eksik: ${missing.join(', ')}. ${WHERE}`, { eksikAlanlar: [...missing] });
}

/**
 * Belgeye yazılacak rehin bilgisi. Rehnedilen ve malik her belgede, ipotek belgesinin tarihi ödeme / icra emrinde zorunludur
 * (Örnek 6 ve 9, 5. satır). Üçüncü kişi malikin ve sonra gelen rehin hakkı sahibinin adı adresiyle birlikte yazılır.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - casePledgeInfo()
/// </remarks>
export function resolvePledgeInfo(rows: readonly PledgeRow[], path: PledgePath, documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri'): PledgeInfo {
  const isMortgage = path === 'IPOTEK';
  const relevant = rowsOf(rows, path);
  if (relevant.length === 0) throw pledgeMissing([isMortgage ? 'ipotek kaydı' : 'taşınır rehni kaydı (rehin türüyle)']);
  const missing = new Set<string>();
  const lines: string[] = [];
  for (const row of relevant) {
    const description = text(row.description);
    if (!description) missing.add('rehnedilenin ne olduğu');
    const detail = isMortgage ? text(row.tapuInfo) : text(row.vehiclePlate);
    lines.push(`Rehnedilen: ${description}${detail && !description.includes(detail) ? ` (${isMortgage ? 'tapu' : 'plaka'}: ${detail})` : ''}`);

    if (documentType !== 'takip-talebi') {
      const deed = [text(row.registrationOffice), dayText(row.registrationDate), text(row.registrationNo) && `No: ${text(row.registrationNo)}`].filter(Boolean).join(', ');
      if (isMortgage && !dayText(row.registrationDate)) missing.add('ipotek belgesinin tarihi');
      if (deed) lines.push(`${isMortgage ? 'İpotek belgesi' : 'Rehin tescili'}: ${deed}`);
    }
    if (isMortgage && documentType === 'icra-emri' && text(row.mortgageDeedNature) === 'KREDI_HESAP_OZETI') {
      const served = dayText(row.accountStatementServedAt);
      if (!served) missing.add('hesap özeti ya da ihtarın noterden tebliğ günü (İİK m. 150/ı)');
      lines.push(`Hesap özeti / ihtarın noter aracılığıyla tebliğ günü: ${served}`);
    }

    const status = text(row.ownerStatus) as PledgeOwnerStatus;
    if (!PLEDGE_OWNER_STATUSES.includes(status)) missing.add('rehnedilenin maliki (borçlu ya da üçüncü kişi)');
    else if (status !== 'BORCLU') {
      if (!text(row.ownerName)) missing.add('üçüncü kişi malikin adı');
      if (!text(row.ownerAddress)) missing.add('üçüncü kişi malikin adresi');
      lines.push(`${status === 'UCUNCU_KISI_REHIN_VERDI' ? 'Rehni veren üçüncü kişi' : 'Mülkiyeti kazanan üçüncü kişi'}: ${text(row.ownerName)}, Adres: ${text(row.ownerAddress)}`);
    }
    if (text(row.subsequentCreditor) || text(row.subsequentAddress)) {
      if (!text(row.subsequentCreditor)) missing.add('sonra gelen rehin hakkı sahibinin adı');
      if (!text(row.subsequentAddress)) missing.add('sonra gelen rehin hakkı sahibinin adresi');
      lines.push(`Sonra gelen rehin hakkı sahibi: ${text(row.subsequentCreditor)}, Adres: ${text(row.subsequentAddress)}`);
    }
  }
  if (missing.size > 0) throw pledgeMissing([...missing]);
  if (documentType !== 'takip-talebi' && relevant.some((row) => row.ownerStatus !== 'BORCLU')) {
    lines.push(`Bu ${documentType === 'icra-emri' ? 'icra' : 'ödeme'} emri, rehin maliki üçüncü kişiye de ayrıca gönderilir (İİK m. ${isMortgage ? (documentType === 'icra-emri' ? '149' : '149/b') : documentType === 'icra-emri' ? '150/h' : '146'}).`);
  }
  const joined = (pick: (row: PledgeRow) => unknown) => [...new Set(relevant.map((row) => text(pick(row))).filter(Boolean))].join('; ');
  const optional = {
    ownerName: joined((row) => (row.ownerStatus === 'BORCLU' ? '' : row.ownerName)), ownerAddress: joined((row) => (row.ownerStatus === 'BORCLU' ? '' : row.ownerAddress)),
    subsequentCreditor: joined((row) => row.subsequentCreditor), subsequentAddress: joined((row) => row.subsequentAddress),
  };
  return {
    type: isMortgage ? 'IPOTEK' : 'REHIN', description: joined((row) => row.description),
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value)), lines,
  };
}

/** Dosyanın rehin kayıtları, kararlı sırayla; kiracı süzgeci zorunludur. */
/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData(), readPaymentOrderPledge(), ProceedingClassificationService.resolveProceedingClassification()
/// </remarks>
export async function readPledgeRows(prisma: unknown, tenantId: string, caseId: string): Promise<PledgeRow[]> {
  const { caseCollateral } = prisma as { caseCollateral: { findMany(args: unknown): Promise<PledgeRow[]> } };
  return caseCollateral.findMany(collateralRows({ where: { tenantId, caseId }, orderBy: [{ rank: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] }));
}

export interface PledgeFields {
  mortgageDeedNature?: string | null;
  accountStatementServedAt?: string | Date | null;
  ownerStatus?: string | null;
  ownerName?: string | null;
  ownerAddress?: string | null;
  subsequentCreditor?: string | null;
  subsequentAddress?: string | null;
}

/**
 * Ekrandan gelen rehin bilgisi: tanınmayan değer reddedilir, gönderilmeyen alan değişmez. Malik borçluysa üçüncü kişi bilgisi,
 * kredi ipoteği değilse tebliğ günü silinir; belgede çelişkili kayıt kalmaz. `isPledgorDebtor` eski alandır, malikle eş tutulur.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - CaseCollateralService.create(), update()
/// </remarks>
export function pledgeWriteData(dto: PledgeFields, collateralType: string, current: PledgeFields = {}): Record<string, string | Date | boolean | null> {
  const invalid = (message: string) => stop('REHIN_BILGISI_GECERSIZ', message);
  const data: Record<string, string | Date | boolean | null> = {};
  for (const key of ['mortgageDeedNature', 'ownerStatus', 'ownerName', 'ownerAddress', 'subsequentCreditor', 'subsequentAddress'] as const) {
    if (dto[key] !== undefined) data[key] = text(dto[key]) || null;
  }
  if (dto.accountStatementServedAt !== undefined) {
    const given = dto.accountStatementServedAt;
    const day = given ? isoCalendarDay(given instanceof Date ? given.toISOString() : given) : null;
    if (given && (!day || day > turkeyToday())) throw invalid('Noterden tebliğ günü geçerli bir tarih olmalı ve ileri tarih olmamalıdır.');
    data.accountStatementServedAt = day ? new Date(`${day}T00:00:00.000Z`) : null;
  }
  if (data.mortgageDeedNature && !isNature(String(data.mortgageDeedNature))) throw invalid('İpotek akit tablosunun niteliği listeden seçilmelidir.');
  if (data.ownerStatus && !(PLEDGE_OWNER_STATUSES as readonly unknown[]).includes(data.ownerStatus)) throw invalid('Rehnedilenin maliki listeden seçilmelidir.');
  if (data.mortgageDeedNature && collateralType !== 'IPOTEK') throw invalid('Akit tablosunun niteliği yalnız ipotek kaydında seçilebilir.');

  const nature = data.mortgageDeedNature !== undefined ? data.mortgageDeedNature : (current.mortgageDeedNature ?? null);
  if (collateralType !== 'IPOTEK' && nature) data.mortgageDeedNature = null;
  if (nature !== 'KREDI_HESAP_OZETI' && (data.accountStatementServedAt || current.accountStatementServedAt)) data.accountStatementServedAt = null;
  if (data.ownerStatus === 'BORCLU') Object.assign(data, { ownerName: null, ownerAddress: null, isPledgorDebtor: true });
  if (data.ownerStatus === 'UCUNCU_KISI_REHIN_VERDI') data.isPledgorDebtor = false;
  return data;
}

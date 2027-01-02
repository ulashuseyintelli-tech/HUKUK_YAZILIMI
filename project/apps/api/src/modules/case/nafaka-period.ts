import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/**
 * S27 — nafaka ay ay ayrı alacak kalemidir; her ayın vadesi, faiz başlangıcı ve tahsilatı kendi kaleminde durur.
 * Anahtar: `tür:etiket:YYYY-MM` (etiket aynı türden birden çok nafakayı ayırır, boş olabilir). Aynı anahtar bir dosyada bir kez bulunur.
 *
 * Bir ayın nafakası muaccel olmadan faiz işlemez; başlangıç vadeden önce olamaz. Vadeden sonraki başlangıç (ör. ilamdaki gün) kabul edilir.
 */
export const NAFAKA_PERIOD_KEY = /^(YOKSULLUK|ISTIRAK|TEDBIR|DIGER):[^:]{0,40}:\d{4}-(0[1-9]|1[0-2])$/;

export interface NafakaPeriodInput {
  type?: string;
  nafakaPeriodKey?: string | null;
  currency?: string | null;
  dueDate?: string | Date | null;
  interestAccrualStatus?: string | null;
  noInterestReason?: string | null;
  interestType?: string | null;
  interestTypeCode?: string | null;
  interestStartDate?: string | Date | null;
}

const dayOf = (value: string | Date): string => (value instanceof Date ? value.toISOString() : value).slice(0, 10);
const reject = (code: string, message: string): never => {
  throw new BadRequestException({ code, message });
};

export const nafakaMonthOf = (key: string): string => key.slice(-7);

/** Faiz başlangıcı ayın vadesinden önceyse reddeder. Çağrıldığı yerler: assertNafakaPeriods(), assertNafakaClaimChange() */
export function assertNafakaInterestStart(key: unknown, dueDate: unknown, interestStartDate: unknown): void {
  if (!key || !dueDate || !interestStartDate) return;
  if (dayOf(interestStartDate as string) < dayOf(dueDate as string)) {
    reject('NAFAKA_FAIZ_VADEDEN_ONCE', `${nafakaMonthOf(String(key))} nafakasında faiz, o ayın vadesinden önce başlatılamaz.`);
  }
}

/**
 * Kayıtlı aylık nafaka kaleminin değişikliği: kalem, açılışta aranan tür, para birimi ve vade kuralını korur. Anahtarsız kaleme karışmaz.
 *
 * <remarks>Çağrıldığı yerler: ClaimItemService (PUT /claim-items/:id) ve OfficeApprovalDomainSyncService (onayın yürütülmesi)</remarks>
 */
export function assertNafakaClaimChange(key: unknown, next: { itemType: unknown; currency: unknown; dueDate: unknown; interestStartDate: unknown }): void {
  if (!key) return;
  const month = nafakaMonthOf(String(key));
  if (next.itemType !== 'PRINCIPAL') reject('NAFAKA_KALEM_TURU', `${month} nafakasının kalem türü değiştirilemez. Kalem yanlışsa iptal edip doğru türle yeniden ekleyin.`);
  if (next.currency && next.currency !== 'TRY') reject('NAFAKA_PARA_BIRIMI', 'Nafaka alacağı yalnız Türk Lirası olarak yazılır.');
  if (!next.dueDate) reject('NAFAKA_VADESI_GEREKLI', `${month} nafakasının vadesi boşaltılamaz; doğru günü yazın.`);
  if (dayOf(next.dueDate as string) < `${month}-01`) reject('NAFAKA_VADESI_AYDAN_ONCE', `${month} nafakasının vadesi o aydan önce olamaz.`);
  assertNafakaInterestStart(key, next.dueDate, next.interestStartDate);
}

/**
 * Dosya kalemi isteği kayıtlı nafaka ayını değiştiremez; aynı ayı yineleyen istek kabul edilir.
 *
 * <remarks>Çağrıldığı yerler: CaseService.updateDueCoreInTx() → PATCH /cases/:id/dues/:dueId ve onay yürütmesi</remarks>
 */
export function assertNafakaMonthUnchanged(recorded: string | null | undefined, requested: string | null | undefined): void {
  if (requested === undefined || (requested ?? null) === (recorded ?? null)) return;
  throw new ConflictException({
    code: 'NAFAKA_AYI_DEGISTIRILEMEZ',
    message: 'Kayıtlı kalemin nafaka ayı ya da türü değiştirilemez. Kalemi iptal edip doğru ayla yeniden ekleyin. Hiçbir kayıt değiştirilmedi.',
  });
}

/**
 * Aylık nafaka satırlarının kabul kuralları; anahtarsız satıra dokunmaz.
 *
 * <remarks>Çağrıldığı yerler: CaseService.assertDueCreationAdmission() → POST /cases, POST /cases/:id/dues ve onay yürütmesi</remarks>
 */
export function assertNafakaPeriods(dues: readonly NafakaPeriodInput[]): void {
  const seen = new Set<string>();
  for (const due of dues) {
    const key = due.nafakaPeriodKey;
    if (key === undefined || key === null) continue;
    if (!NAFAKA_PERIOD_KEY.test(key)) reject('NAFAKA_AYI_GECERSIZ', 'Nafaka ayı ya da türü geçersiz.');
    const month = nafakaMonthOf(key);
    if (due.type !== 'PRINCIPAL') reject('NAFAKA_KALEM_TURU', 'Aylık nafaka yalnız asıl alacak kalemi olarak yazılır.');
    if (due.currency && due.currency !== 'TRY') reject('NAFAKA_PARA_BIRIMI', 'Nafaka alacağı yalnız Türk Lirası olarak yazılır.');
    if (seen.has(key)) reject('NAFAKA_AYI_YINELENDI', `${month} nafakası listede iki kez yazılmış.`);
    seen.add(key);
    if (!due.dueDate || dayOf(due.dueDate) < `${month}-01`) reject('NAFAKA_VADESI_AYDAN_ONCE', `${month} nafakasının vadesi o aydan önce olamaz.`);
    if (due.interestAccrualStatus === 'NO_INTEREST') {
      if (!due.noInterestReason?.trim()) reject('NAFAKA_FAIZSIZLIK_GEREKCESI_GEREKLI', `${month} nafakasında faiz istenmiyorsa gerekçesini yazın.`);
    } else if (!due.interestTypeCode && !due.interestType) {
      reject('NAFAKA_FAIZ_SECIMI_GEREKLI', `${month} nafakasında faiz türünü seçin ya da gerekçesiyle faiz istenmediğini yazın.`);
    }
    assertNafakaInterestStart(key, due.dueDate, due.interestStartDate);
  }
}

/**
 * Ay dosyada zaten kalem olarak ya da eski nafaka takvim satırı olarak duruyorsa reddeder: aynı ay iki kez istenmez.
 *
 * <remarks>Çağrıldığı yerler: CaseService.createDue(), CaseService.applyApprovedDueCreateInTx()</remarks>
 */
export async function assertNafakaMonthFree(tx: Prisma.TransactionClient, tenantId: string, caseId: string, key?: string | null): Promise<void> {
  if (!key) return;
  const month = nafakaMonthOf(key);
  const recorded = await tx.claimItem.findFirst({ where: { tenantId, caseId, nafakaPeriodKey: key, status: { not: 'CANCELLED' } }, select: { id: true } });
  if (recorded) throw new ConflictException({ code: 'NAFAKA_AYI_KAYITLI', message: `${month} nafakası dosyada zaten kayıtlı.` });
  const [year, no] = month.split('-').map(Number);
  // Takvim satırı zamanlayıcının çalıştığı anla yazılır; ay sınırı Türkiye saatine göredir
  const start = new Date(Date.UTC(year, no - 1, 1, -3));
  const end = new Date(Date.UTC(year, no, 1, -3));
  const calendar = await tx.due.findFirst({ where: { caseId, case: { tenantId }, type: 'NAFAKA', dueDate: { gte: start, lt: end } }, select: { id: true } });
  if (calendar) {
    throw new ConflictException({ code: 'NAFAKA_AYI_TAKVIM_SATIRI', message: `${month} için dosyada nafaka takvim satırı var. Önce o satırı silin; aynı ay iki kez istenmez.` });
  }
}

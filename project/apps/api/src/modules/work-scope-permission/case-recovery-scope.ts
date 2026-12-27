import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { CLIENT_FINANCE_SCOPE_DENIED, isClientFinanceHidden, withFinanceCases } from './client-finance-scope';

/**
 * Owner kararı 27.12.2026, soru 61 (A) — borçludan tahsilat ve ondan hesaplanan her değer (kalan borç, mahsup, borç bakiyesi, kapak
 * hesabı, fazla ödeme, defter, risk puanı) müvekkil mali iznine bağlıdır. İzin kuralı `client-finance-scope.ts`'tedir; burada yalnız
 * karma yanıtlarda hangi alanların kapandığı yazılır.
 *
 * Gizlenen alan her zaman null'dur ve `recoveryHidden` taşır: tahsilat olsun olmasın yanıt aynıdır, sıfır ya da "kayıt yok" anlamı
 * taşımaz. Takipte istenen tutar (asıl alacak, talep edilen kalemler) tahsilat değildir; gizlenmez.
 */
type Db = Prisma.TransactionClient;
export const RECOVERY_HIDDEN = { recoveryHidden: true } as const;

/** Dosyanın tahsilat bilgisi bu kişiden gizli mi? */
export const caseRecoveryHidden = (db: Db | undefined, tenantId: string, userId: string | null | undefined, caseId: string): Promise<boolean> =>
  isClientFinanceHidden(db, tenantId, userId, { cases: { id: caseId } });

/** Takipte duran kalemin iki durumu: "tahsil edildi" ancak tam tahsilatla yazılır (soru 41-A), ayrımın kendisi tahsilatı söyler. */
export const DEMANDED_CLAIM_STATUSES = ['ACTIVE', 'COLLECTED'] as const;
export const isDemandedClaim = (status: unknown): boolean => (DEMANDED_CLAIM_STATUSES as readonly unknown[]).includes(status);

/** Alacak kalemi: tahsil edilen tutar, ödemenin gününü ve tutarını taşıyan ödeme kuru, mahsupla birlikte değişen güncelleme anı ve "tahsil edildi" ayrımı kapanır; iptal ve feragat görünür. */
export const hideClaimRecovery = <T extends object>(item: T) => ({
  ...item, collectedAmount: null, paymentConversions: null, updatedAt: null, ...(isDemandedClaim((item as { status?: unknown }).status) ? { status: null } : {}), ...RECOVERY_HIDDEN,
});

/** Dosya ayrıntısı: takipte istenen tutar kalır; tahsilat, mahsup ve tahsilat oranından hesaplanan risk kapanır. */
export const hideCaseRecovery = <C extends object, E extends { action: string }>(row: { claimItems: C[]; lifecycleEvents: E[] }) => ({
  collections: null, claimItems: row.claimItems.map(hideClaimRecovery), riskScore: null, riskReports: null,
  lifecycleEvents: row.lifecycleEvents.filter((event) => !RECOVERY_LIFECYCLE_ACTIONS.includes(event.action)), ...RECOVERY_HIDDEN,
});

/** Haciz konan haricî dosya: durum tahsilatla kendiliğinden değişir; not ve kapanış nedeni tahsilatı anlatır. */
export const hideExternalCaseRecovery = <T extends object>(row: T) => ({
  ...row, receivedAmount: null, lastReceivedAt: null, attachmentStatus: null, statusSource: null, statusChangedAt: null, statusChangedBy: null,
  statusOccurredAt: null, closureReason: null, notes: null, updatedAt: null, allowedManualTransitions: [], canManualClose: false, ...RECOVERY_HIDDEN,
});

/**
 * Birden çok dosyanın tahsilat listesi / toplamı: yalnız izinli dosyalar. `hidden` = süzgeçte izinsiz dosya var (ekran bunu yazar).
 * Hiç izinli dosyası olmayan kişi sıfır değil, izin reddi alır. İki ölçü de dosya sayısıdır; tahsilat var mı yok mu sonucu değiştirmez.
 */
export async function recoveryReportScope(
  db: Db | undefined, tenantId: string, userId: string | null | undefined, caseFilter: Prisma.CaseWhereInput | undefined,
): Promise<{ filter: Prisma.CaseWhereInput; hidden: boolean }> {
  const filter = await withFinanceCases(db, tenantId, userId, caseFilter);
  const hidden = await isClientFinanceHidden(db, tenantId, userId, { cases: caseFilter ?? {} });
  if (hidden && !(db && (await db.case.findFirst({ where: { AND: [{ tenantId }, filter] }, select: { id: true } })))) {
    throw new ForbiddenException(CLIENT_FINANCE_SCOPE_DENIED);
  }
  return { filter, hidden };
}

/** Büro ya da grup toplamı: süzgeçteki dosyalardan biri bile izinsizse tek sayı olarak gösterilmez. */
export const recoveryTotalHidden = (db: Db | undefined, tenantId: string, userId: string | null | undefined, caseFilter?: Prisma.CaseWhereInput): Promise<boolean> =>
  isClientFinanceHidden(db, tenantId, userId, { cases: caseFilter ?? {} });

/** Tahsilat ve mahsup olayları: dosya çizelgesinde `type`, olay kuyruğunda `EVENT_PUBLISHED:<tür>`. */
export const RECOVERY_EVENT_TYPES = [
  'PAYMENT_RECEIVED', 'PAYMENT_REVERSED', 'PAYMENT_ALLOCATION_COMPLETED', 'OVERPAYMENT_BLOCKED', 'OVERPAYMENT_RECORDED', 'CLAIM_ITEM_COLLECTED',
] as const;
/** Dosya geçmişinin (CaseLifecycle) tahsilat hareketleri. */
export const RECOVERY_LIFECYCLE_ACTIONS = ['TAHSILAT', 'COLLECTION_ADDED'];

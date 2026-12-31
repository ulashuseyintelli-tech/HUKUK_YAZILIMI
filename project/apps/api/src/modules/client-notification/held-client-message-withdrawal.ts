import type { Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';

type Db = Prisma.TransactionClient;
type HeldRow = { type: string; clientId: string; dedupeKey: string | null };

/** `NotificationDispatcherService.buildDedupeKey` biçimi: şablon:tür:kimlik:sıra. */
export const heldMessageRef = (dedupeKey: string | null): { refType: string; refId: string } => {
  const [, refType = '', refId = ''] = dedupeKey?.split(':') ?? [];
  return { refType, refId };
};

/** Gönderimi başlamış (`PENDING`) ve gönderilmiş satıra dokunulmaz. Eşzamanlı gönderim satır kilidinde bekler (HeldClientMessageService.send). */
const withdraw = (tx: Db, tenantId: string, where: Prisma.ClientNotificationWhereInput) =>
  tx.clientNotification.updateMany({ where: { tenantId, status: { in: ['QUEUED', 'FAILED'] }, ...where }, data: { status: 'CANCELLED', errorMessage: null } });

/**
 * Onayla geri alınan ödemenin avukat onayı bekleyen "ödemeniz alınmıştır" iletisi geri çekilir.
 * <remarks>Çağrıldığı yer: ExpenseRequestService.applyApprovedPaymentCorrection.</remarks>
 */
export async function withdrawPaymentMessage(tx: Db, tenantId: string, paymentId: string): Promise<void> {
  await withdraw(tx, tenantId, { type: 'PAYMENT_INFO', dedupeKey: { in: ['PAYMENT_RECEIVED', 'PARTIAL_PAYMENT_BALANCE'].map((code) => `${code}:ExpensePayment:${paymentId}:1`) } });
}

/**
 * Müvekkili düzeltilen masrafın eski müvekkile hazırlanmış iletisi geri çekilir. Yeni müvekkile ileti hazırlanmaz.
 * <remarks>Çağrıldığı yer: BalanceLedgerOwnerService.applyApproved.</remarks>
 */
export async function withdrawExpenseMessage(tx: Db, tenantId: string, balanceLedgerId: string, ownerClientId: string): Promise<void> {
  await withdraw(tx, tenantId, { type: 'MASRAF_GERCEKLESEN', dedupeKey: `EXPENSE_ACTUAL_POSTED:BalanceLedger:${balanceLedgerId}:1`, clientId: { not: ownerClientId } });
}

/**
 * İletinin dayandığı ödeme geri alındı mı ya da masrafın son sahibi başka müvekkil mi? Satırın durumundan bağımsız ölçülür: kural
 * yazılmadan önce düzeltilmiş kaydın iletisi ve düzeltmeden sonra yazılan satır da yakalanır. Kısıtlı profilde sahip kaydı okunamaz;
 * orada gönderim zaten kapalıdır.
 * <remarks>Çağrıldığı yer: HeldClientMessageService.isClosed.</remarks>
 */
export async function isRecordCorrected(db: Db, tenantId: string, row: HeldRow): Promise<boolean> {
  if (limited) return false;
  const { refType, refId } = heldMessageRef(row.dedupeKey);
  if (row.type === 'PAYMENT_INFO' && refType === 'ExpensePayment') {
    return !!(await db.expensePaymentReversal.findFirst({ where: { tenantId, expensePaymentId: refId, kind: 'REVERSAL', status: 'COMPLETED' }, select: { id: true } }));
  }
  if (row.type === 'MASRAF_GERCEKLESEN' && refType === 'BalanceLedger') {
    const owner = await db.balanceLedgerOwner.findFirst({ where: { tenantId, balanceLedgerId: refId }, orderBy: { version: 'desc' }, select: { clientId: true } });
    return !!owner && owner.clientId !== row.clientId;
  }
  return false;
}

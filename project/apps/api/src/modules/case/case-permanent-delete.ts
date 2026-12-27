import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@prisma/client';
import { lockCaseOrderForChange } from '../../common/case-task-order';
import { expenseCaseLinkWhere, expenseFlagScopeWhere, type ExpenseViewScopeResolver } from '../expense-request/expense-view-scope';
import { isOfficeFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { resolveWorkScope } from '../work-scope-permission/work-scope-permission.service';

/**
 * Owner kararı 27.12.2026, soru 68 (B) ve "Mali hareket bulunan dosyalarda kalıcı silme olmayacak" — kuralın TEK yeri.
 *
 * 1. Önce izin: büronun BÜTÜN müvekkillerinin mali izni aranır (soru 14-A ve 61-A). Eksikse ret, hareket olsun olmasın aynıdır; hareket
 *    sorgusu yapılmaz.
 * 2. Sonra hareket: bir tane bile varsa dosya da, dosyanın alacak / teminat / ilam / masraf kayıtları da kalıcı silinmez.
 *
 * Kalıcı silen yeni bir yol bu dosyayı çağırmazsa `case-permanent-delete.static-guard.spec.ts` düşer.
 */
type Tx = Prisma.TransactionClient;

export const PERMANENT_DELETE_SCOPE_DENIED = {
  code: 'PERMANENT_DELETE_FINANCE_SCOPE_DENIED',
  // Hareketin varlığı, türü ve hangi iznin eksik olduğu yazılmaz; cümle bu reddi alan herkes için doğrudur.
  message:
    'Kalıcı silme için büronun bütün müvekkillerinin mali bilgilerini ve dosyanın bütün masraflarını görme izni gerekir; bu koşul sağlanmıyor. ' +
    'Bu ileti dosyada mali kayıt bulunduğu anlamına gelmez. Müvekkil mali iznini büronun mali yetki sahibi kişi kartından müvekkil bazında verir. ' +
    'Silmeden de ilerleyebilirsiniz: dosyayı kapatın ya da arşivleyin, hatalı kaydı düzeltin.',
} as const;

/**
 * Dosyada mali hareket var mı: tahsilat, defter, avans, ödeme, mahsup, dağıtım, müvekkile ödeme, yevmiye, eşleşmiş banka hareketi,
 * ekstre, ödenmiş haciz masrafı, yatırılmış teminat, haricî dosyadan alınan para ya da "sahibi bekleyen gider" (soru 14-A). İptal edilmiş /
 * ters kaydedilmiş hareket de geçmiştir, sayılır.
 */
export async function caseHasFinancialMovement(db: Tx, tenantId: string, caseId: string): Promise<boolean> {
  const where = { tenantId, caseId };
  const counts = await Promise.all([
    db.collection.count({ where }),
    db.ledgerEntry.count({ where }),
    db.balanceLedger.count({ where: { tenantId, caseBalance: { caseId } } }),
    db.caseBalance.count({ where: { ...where, balance: { not: 0 } } }),
    db.expensePayment.count({ where: { expenseRequest: where } }),
    db.expenseRequest.count({ where: { ...where, paidTotal: { gt: 0 } } }),
    db.clientOffset.count({ where: { tenantId, OR: [{ payableCaseId: caseId }, { expenseCaseId: caseId }] } }),
    db.clientPayout.count({ where }),
    db.clientPayoutManualReversal.count({ where }),
    db.collectionDisposition.count({ where }),
    db.accountingJournalEntry.count({ where: { tenantId, OR: [{ caseId }, { lines: { some: { caseId } } }] } }),
    db.bankTransaction.count({ where: { tenantId, matchedCaseId: caseId } }),
    db.clientStatementLine.count({ where: { caseId, statement: { tenantId } } }),
    db.clientStatement.count({ where }),
    db.externalCase.count({ where: { tenantId, caseDebtor: { caseId }, receivedAmount: { gt: 0 } } }),
    db.unownedExpense.count({ where }),
    db.precautionaryCost.count({ where: { tenantId, precautionaryOrder: { caseId }, OR: [{ isPaid: true }, { paidAt: { not: null } }, { paidAmount: { gt: 0 } }] } }),
    db.precautionaryOrder.count({ where: { ...where, securityDepositPaidAt: { not: null } } }),
  ]);
  return counts.some((count) => count > 0);
}

/**
 * Silme izni; HİÇBİR kayda bakmadan verilir, yani ret kayıt varken ve yokken aynıdır. Sahibi yazılmamış kaydın (soru 14-A) varlığını yalnız
 * büronun bütün müvekkillerine mali izni olan görebildiğinden ölçü dosyanın müvekkilleri değil bütün bürodur: dar ölçüde izinli kişinin
 * yanıtı gizli gider yokken "silindi", varken ret olurdu. Masraf görünüm bayrağı açıkken büro geneli masraf izni ya da dosya bağı da aranır.
 *
 * <remarks>Çağrıldığı yerler: CaseService.delete (işlem öncesi ve dosya kilidi altında), assertCaseRecordRemovable.</remarks>
 */
export async function assertPermanentDeleteAllowedFor(db: Tx, tenantId: string, actorUserId: string | null | undefined, caseId: string): Promise<void> {
  if (await isOfficeFinanceHidden(db, tenantId, actorUserId)) throw new ForbiddenException(PERMANENT_DELETE_SCOPE_DENIED);
  if (!(await expenseFlagScopeWhere(db, { resolve: resolveWorkScope as ExpenseViewScopeResolver['resolve'] }, tenantId, actorUserId))) return;
  if (!(await db.case.count({ where: { id: caseId, AND: [expenseCaseLinkWhere(tenantId, actorUserId!)] } }))) {
    throw new ForbiddenException(PERMANENT_DELETE_SCOPE_DENIED);
  }
}

/**
 * Dosyaya bağlı bir kaydın kalıcı silinmesinden ÖNCE, aynı işlemde çağrılır. Dosya ve avans hesabı satırı kilitlenir: denetimle silme
 * arasına yeni tahsilat, masraf ya da avans hareketi giremez. `instead` = silme yerine izlenecek yol.
 *
 * <remarks>
 * Çağrıldığı yerler: removeCaseRecord (çek / senet, ilam, kira, teminat), PrecautionaryOrderService.delete / deleteCost,
 * CaseService.deleteDue / applyApprovedDueDeleteInTx.
 * </remarks>
 */
export async function assertCaseRecordRemovable(tx: Tx, input: { tenantId: string; actorUserId: string | null | undefined; caseId: string; instead: string }): Promise<void> {
  const { tenantId, actorUserId, caseId, instead } = input;
  await lockCaseOrderForChange(tx, [caseId]);
  await tx.$queryRaw`SELECT "id" FROM "Case" WHERE "tenantId" = ${tenantId} AND "id" = ${caseId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "CaseBalance" WHERE "tenantId" = ${tenantId} AND "caseId" = ${caseId} FOR UPDATE`;
  await assertPermanentDeleteAllowedFor(tx, tenantId, actorUserId, caseId);
  if (await caseHasFinancialMovement(tx, tenantId, caseId)) {
    throw new ConflictException({
      code: 'CASE_RECORD_DELETE_FINANCIAL_MOVEMENT',
      message: `Bu dosyada mali hareket var; dosyanın kayıtları kalıcı olarak silinemez. ${instead}`,
    });
  }
}

type RecordModel = 'caseInstrument' | 'caseJudgment' | 'caseLease' | 'caseCollateral';
const RECORD_LABEL: Record<RecordModel, string> = { caseInstrument: 'Çek / senet', caseJudgment: 'İlam', caseLease: 'Kira sözleşmesi', caseCollateral: 'Teminat' };

/** Dosya kaydını (çek / senet, ilam, kira, teminat) kapıdan geçirip aynı işlemde siler. Çağıranlar: dört servisin remove() yöntemi. */
export async function removeCaseRecord<T>(prisma: PrismaClient, model: RecordModel, input: { tenantId: string; id: string; caseId: string; actorUserId?: string }): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await assertCaseRecordRemovable(tx, { ...input, actorUserId: input.actorUserId, instead: 'Kayıt yanlışsa düzenleyip doğru bilgiyi yazın; geçersizse not alanında nedenini belirtin.' });
    const table = (tx as unknown as Record<RecordModel, { deleteMany(args: object): Promise<{ count: number }>; findFirst(args: object): Promise<T | null> }>)[model];
    const where = { id: input.id, tenantId: input.tenantId };
    const row = await table.findFirst({ where });
    if (!row || !(await table.deleteMany({ where })).count) throw new NotFoundException(`${RECORD_LABEL[model]} kaydı bulunamadı`);
    return row;
  });
}

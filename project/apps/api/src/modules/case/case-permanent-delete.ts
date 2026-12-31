import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma, type PrismaClient } from '@prisma/client';
import { lockCaseOrderForChange } from '../../common/case-task-order';
import { expenseCaseLinkWhere, expenseFlagScopeWhere, type ExpenseViewScopeResolver } from '../expense-request/expense-view-scope';
import { isClientFinanceHidden, isOfficeFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { resolveWorkScope } from '../work-scope-permission/work-scope-permission.service';

/**
 * Owner kararı 27.12.2026, soru 68 (B) ve "Mali hareket bulunan dosyalarda kalıcı silme olmayacak" — kuralın TEK yeri.
 *
 * 1. Önce izin: DOSYADAKİ bütün müvekkillerin mali izni aranır (owner'ın seçtiği 68-B metni). Eksikse ret, hareket olsun olmasın aynıdır;
 *    hareket sorgusu yapılmaz. Müvekkili yazılmamış boş taslakta aranacak müvekkil yoktur, silinebilir.
 * 2. Sonra hareket: bir tane bile varsa dosya da, dosyanın alacak / teminat / ilam / masraf kayıtları da kalıcı silinmez.
 * 3. Kişinin göremediği hareket (sahibi bekleyen gider, soru 14-A; müvekkilsiz taslaktaki her hareket) silmeyi yine durdurur, ama ret onu
 *    söylemez: mali olmayan korumalı kayıtların verdiği genel yanıt döner.
 *
 * Kalıcı silen yeni bir yol bu dosyayı çağırmazsa `case-permanent-delete.static-guard.spec.ts` düşer.
 */
type Tx = Prisma.TransactionClient;

export const PERMANENT_DELETE_SCOPE_DENIED = {
  code: 'PERMANENT_DELETE_FINANCE_SCOPE_DENIED',
  // Hareketin varlığı, türü ve hangi iznin eksik olduğu yazılmaz; cümle bu reddi alan herkes için doğrudur. İzni mali yetki sahibi verir (soru 51-B).
  message:
    'Kalıcı silme için dosyadaki bütün müvekkillerin mali bilgilerini ve dosyanın bütün masraflarını görme izni gerekir; bu koşul sağlanmıyor. ' +
    'Bu ileti dosyada mali kayıt bulunduğu anlamına gelmez. Müvekkil mali iznini büronun mali yetki sahibi kişi kartından müvekkil bazında verir. ' +
    'Silmeden de ilerleyebilirsiniz: dosyayı kapatın ya da arşivleyin, hatalı kaydı düzeltin.',
} as const;

/** Göremediği hareketi ya da mali olmayan korumalı bir bağ yüzünden silemeyen kişiye verilen ortak ret; hangisi olduğu yazılmaz. */
export const CASE_DELETE_RESTRICTED_RELATION = {
  code: 'CASE_DELETE_RESTRICTED_RELATION',
  message:
    'Dosya silinemez: dosyaya bağlı korumalı kayıtlar var (ör. müvekkil ekstresi, onay talebi ya da bilgi formu). İz taşıyan dosyalar kalıcı silinemez; kapatma veya arşivleme kullanın.',
} as const;

/**
 * Silmeye izinli kişinin görebildiği mali kayıtlar: `OFFICE` hepsi; `CASE` dosyanın kayıtları, sahibi bekleyen gider HARİÇ (soru 14-A);
 * `NONE` müvekkili yazılmamış taslak, mali kaydın hiçbiri.
 */
export type PermanentDeleteView = 'OFFICE' | 'CASE' | 'NONE';

/** Müvekkili yazılmamış dosya. Ayrılmış müvekkilden kalan talep / ekstre burada aranmaz: silmeyi yine durdurur, ama adı yazılmadan. */
async function hasNoClient(db: Tx, tenantId: string, caseId: string): Promise<boolean> {
  return (await db.case.count({
    where: { id: caseId, tenantId, clientId: null, caseClients: { none: {} } },
  })) === 1;
}

/**
 * Dosyada mali hareket var mı: tahsilat, defter, avans, ödeme, mahsup, dağıtım, müvekkile ödeme, yevmiye, eşleşmiş banka hareketi,
 * ekstre, ödenmiş haciz masrafı, yatırılmış teminat, haricî dosyadan alınan para, büronun üstlendiği avans
 * eksiği (S33-A) ya da "sahibi bekleyen gider" (soru 14-A). İptal edilmiş /
 * ters kaydedilmiş hareket de geçmiştir, sayılır. `except: 'UNOWNED'` yalnız reddin METNİNİ seçmek içindir, silme kararında kullanılmaz.
 */
export async function caseHasFinancialMovement(db: Tx, tenantId: string, caseId: string, except?: 'UNOWNED'): Promise<boolean> {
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
    except === 'UNOWNED' ? 0 : db.unownedExpense.count({ where }),
    db.officeLoss.count({ where }),
    db.precautionaryCost.count({ where: { tenantId, precautionaryOrder: { caseId }, OR: [{ isPaid: true }, { paidAt: { not: null } }, { paidAmount: { gt: 0 } }] } }),
    db.precautionaryOrder.count({ where: { ...where, securityDepositPaidAt: { not: null } } }),
    db.caseSecurityDeposit.count({ where }), // soru 25-A: teminat kaydı da korunur
  ]);
  return counts.some((count) => count > 0);
}

/**
 * Silme izni (soru 68-B): dosyadaki bütün müvekkillerin mali izni. İzin reddi hareket sayılmadan verilir, yani hareket varken ve yokken aynıdır.
 * Masraf görünüm bayrağı açıkken büro geneli masraf izni ya da dosya bağı da aranır. Müvekkili yazılmamış taslakta aranacak izin yoktur.
 * Dönen değer, izinli kişiye reddin nedeninin ne kadarının yazılabileceğidir.
 *
 * <remarks>Çağrıldığı yerler: CaseService.delete (işlem öncesi ve dosya kilidi altında), assertCaseRecordRemovable.</remarks>
 */
export async function assertPermanentDeleteAllowedFor(db: Tx, tenantId: string, actorUserId: string | null | undefined, caseId: string): Promise<PermanentDeleteView> {
  const office = !(await isOfficeFinanceHidden(db, tenantId, actorUserId));
  if (!office && (await isClientFinanceHidden(db, tenantId, actorUserId, { cases: { id: caseId } }))) {
    if (await hasNoClient(db, tenantId, caseId)) return 'NONE';
    throw new ForbiddenException(PERMANENT_DELETE_SCOPE_DENIED);
  }
  const view: PermanentDeleteView = office ? 'OFFICE' : 'CASE';
  if (!(await expenseFlagScopeWhere(db, { resolve: resolveWorkScope as ExpenseViewScopeResolver['resolve'] }, tenantId, actorUserId))) return view;
  if (!(await db.case.count({ where: { id: caseId, AND: [expenseCaseLinkWhere(tenantId, actorUserId!)] } }))) {
    throw new ForbiddenException(PERMANENT_DELETE_SCOPE_DENIED);
  }
  return view;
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
  const view = await assertPermanentDeleteAllowedFor(tx, tenantId, actorUserId, caseId);
  // Müvekkili yazılmamış dosyada ödenmemiş masraf talebi de durdurur: ayrılmış müvekkilden kalmıştır, kişi göremez.
  const leftover = view === 'NONE' && (await tx.expenseRequest.count({ where: { tenantId, caseId } })) > 0;
  if (leftover || (await caseHasFinancialMovement(tx, tenantId, caseId))) {
    // Bütün kayıtları göremeyen kişiye tek ret: gördüğü hareket de, varlığı gizli "sahibi bekleyen gider" de aynı yanıtı verir.
    if (view !== 'OFFICE') {
      throw new ConflictException({
        code: 'CASE_RECORD_DELETE_RESTRICTED',
        message: `Bu dosyanın kayıtları kalıcı olarak silinemez: dosyada mali hareket ya da silmeyi engelleyen başka bir korumalı kayıt var. ${instead}`,
      });
    }
    throw new ConflictException({
      code: 'CASE_RECORD_DELETE_FINANCIAL_MOVEMENT',
      message: `Bu dosyada mali hareket var; dosyanın kayıtları kalıcı olarak silinemez. ${instead}`,
    });
  }
}

type RecordModel = 'caseInstrument' | 'caseJudgment' | 'caseLease' | 'caseCollateral';
const RECORD_LABEL: Record<RecordModel, string> = { caseInstrument: 'Çek / senet', caseJudgment: 'İlam', caseLease: 'Kira sözleşmesi', caseCollateral: 'Teminat' };

/**
 * Silme izinin türü, eylemi ve değeri yazılan alanlar: tür, tutar, oran, gün ve belge numarası. Kişi, kimlik, adres, açıklama ve not yazılmaz
 * (bu dosyada adı geçmeyen alan ize girmez).
 */
const RECORD_TRACE: Record<RecordModel, { entityType: string; action: string; fields: readonly string[] }> = {
  caseInstrument: {
    entityType: 'CaseInstrument', action: 'CASE_INSTRUMENT_DELETED',
    fields: ['instrumentType', 'serialNo', 'amount', 'currency', 'issueDate', 'maturityDate', 'presentmentDate', 'isProtested', 'protestDate', 'isBounced', 'bounceDate', 'documentId'],
  },
  caseJudgment: {
    entityType: 'CaseJudgment', action: 'CASE_JUDGMENT_DELETED',
    fields: ['caseNo', 'decisionNo', 'decisionDate', 'judgmentAmount', 'currency', 'interestType', 'interestRate', 'interestStartDate', 'isFinalized', 'finalizationDate',
      'nafakaType', 'monthlyNafaka', 'nafakaStartDate', 'documentId'],
  },
  caseLease: {
    entityType: 'CaseLease', action: 'CASE_LEASE_DELETED',
    fields: ['contractDate', 'startDate', 'endDate', 'monthlyRent', 'currency', 'paymentDay', 'propertyType', 'evictionReason', 'evictionCommitmentDate', 'evictionNoticeDate', 'documentId'],
  },
  caseCollateral: {
    entityType: 'CaseCollateral', action: 'CASE_COLLATERAL_DELETED',
    fields: ['collateralType', 'collateralAmount', 'currency', 'accountStatementServedAt', 'registrationDate', 'registrationNo', 'rank', 'documentId'],
  },
};
const traceValue = (value: unknown): Prisma.InputJsonValue | null => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (Prisma.Decimal.isDecimal(value)) return value.toFixed(2);
  return (value ?? null) as Prisma.InputJsonValue | null;
};

/** Dosya kaydını (çek / senet, ilam, kira, teminat) kapıdan geçirip siler ve silinen değerleri aynı işlemde ize yazar; iz yazılamazsa kayıt silinmez. Çağıranlar: dört servisin remove() yöntemi. */
export async function removeCaseRecord<T>(prisma: PrismaClient, model: RecordModel, input: { tenantId: string; id: string; caseId: string; actorUserId?: string }): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await assertCaseRecordRemovable(tx, { ...input, actorUserId: input.actorUserId, instead: 'Kayıt yanlışsa düzenleyip doğru bilgiyi yazın; geçersizse not alanında nedenini belirtin.' });
    const table = (tx as unknown as Record<RecordModel, { deleteMany(args: object): Promise<{ count: number }>; findFirst(args: object): Promise<T | null> }>)[model];
    const where = { id: input.id, tenantId: input.tenantId };
    const { entityType, action, fields } = RECORD_TRACE[model];
    // Eşzamanlı düzeltme satırı kilitler; kilit alındıktan sonra okunan değer silinen değerdir.
    await tx.$queryRaw`SELECT "id" FROM ${Prisma.raw(`"${entityType}"`)} WHERE "id" = ${input.id} AND "tenantId" = ${input.tenantId} FOR UPDATE`;
    const row = await table.findFirst({ where });
    if (!row || !(await table.deleteMany({ where })).count) throw new NotFoundException(`${RECORD_LABEL[model]} kaydı bulunamadı`);
    const values = row as Record<string, unknown>;
    await tx.auditLog.create({
      data: {
        tenantId: input.tenantId, userId: input.actorUserId, action, entityType, entityId: input.id, description: `${RECORD_LABEL[model]} kaydı silindi`,
        oldValues: Object.fromEntries(fields.map((key) => [key, traceValue(values[key])])) as Prisma.InputJsonObject, metadata: { caseId: input.caseId },
      },
    });
    return row;
  });
}

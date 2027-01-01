import { Prisma, type PrismaClient } from '@prisma/client';
import type { ClientFinanceWorld } from '../../modules/work-scope-permission/__tests__/client-finance-world.fixture';

const D = (value: number) => new Prisma.Decimal(value);

/** Kısıtlı profilde bugün okunamayan kayıtların hepsi dolu bir dosya: mahsuplu tahsilat, düzeltilmiş ve düzeltilmemiş masraf ödemesi, sonucu belirsiz gönderim, teminat, kur. */
export async function seedRestrictedReads(db: PrismaClient, w: ClientFinanceWorld) {
  // Ürün modülleri burada yüklenir: kısıtlı profil bayrağı yüklenirken okunur, dünya onu `start()` içinde kurar
  const { ExpenseRequestService } = await import('../../modules/expense-request/expense-request.service');
  const { EXPENSE_SEND_CLOSED, legacyExpenseSendNotificationKey } = await import('../../modules/client-notification/expense-send-approval.service');
  const { tenantId } = w;
  const caseId = w.ka;
  const actor = w.admin.userId;
  await w.allow(w.admin, w.a);
  await w.seedLateFinanceRecords();

  // Borç özeti ikinci dosyada ölçülür: ilkinde yabancı paralı ödeme vardır, toplam orada bilerek hesaplanmaz
  const debtCaseId = w.kaa;
  const payments = await db.ledgerEntry.findMany({ where: { caseId: debtCaseId, entryType: 'PAYMENT', status: 'CONFIRMED' } });
  const claim = await db.claimItem.create({
    data: {
      tenantId, caseId: debtCaseId, itemType: 'PRINCIPAL', originalAmount: D(60777.43), demandedAmount: D(60777.43), amount: D(60777.43), collectedAmount: payments.reduce((sum, row) => sum.plus(row.amount), D(0)), currency: 'TRY', dueDate: new Date('2026-01-05'),
      description: 'Sentetik alacak', interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik karar', noInterestConfirmedById: w.second.userId, noInterestConfirmedAt: new Date('2026-03-02'),
    } as never,
  });
  await db.ledgerAllocation.createMany({ data: payments.map((row) => ({ ledgerEntryId: row.id, claimItemId: claim.id, amount: row.amount, allocationOrder: 1 })) });

  // Avansa yazılmış iki masraf ödemesi: biri düzeltilmiş (ters kayıtlı), biri düzeltilebilir
  const balance = await db.caseBalance.findUniqueOrThrow({ where: { caseId } });
  const service = w.app.get(ExpenseRequestService, { strict: false }) as unknown as { buildExpensePaymentRecordedJournalDraft(...args: unknown[]): { lines: Record<string, unknown>[]; entryType: string } };
  const expense = await db.expenseRequest.create({
    data: {
      tenantId, caseId, clientId: w.a, createdById: actor, totalAmount: D(2000), paidTotal: D(777.43), status: 'SENT', sentAt: new Date(),
      requestItems: { create: [{ itemCode: 'TEBLIGAT_GIDERI', label: 'Sentetik kalem', suggestedAmount: D(2000), finalAmount: D(2000) }] },
    } as never,
  });
  const post = async (amount: number, day: string) => {
    const payment = await db.expensePayment.create({ data: { expenseRequestId: expense.id, amount: D(amount), paymentDate: new Date(day), method: 'CASH', matchedById: actor } });
    const credit = await db.balanceLedger.create({ data: { tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: D(amount), source: `expense_payment:${payment.id}`, sourceId: payment.id, createdById: actor } });
    await db.balanceLedgerOwner.create({ data: { tenantId, balanceLedgerId: credit.id, clientId: w.a, basis: 'SELECTED', createdById: actor } });
    const { lines } = service.buildExpensePaymentRecordedJournalDraft(tenantId, actor, expense, payment);
    const journal = await db.accountingJournalEntry.create({
      data: { tenantId, caseId, entryType: 'EXPENSE_PAYMENT_RECORDED', sourceType: 'EXPENSE_PAYMENT', sourceId: payment.id, sourceAction: 'recorded', idempotencyKey: `odeme-${payment.id}`, postedById: actor, lines: { create: lines as never } },
    });
    return { payment, credit, journal, lines };
  };
  const reversed = await post(333.17, '2026-10-01');
  await post(777.43, '2026-10-02');
  const debit = await db.balanceLedger.create({
    data: { tenantId, caseBalanceId: balance.id, type: 'DEBIT', amount: D(-333.17), source: `expense_payment:${reversed.payment.id}:reversal`, sourceId: reversed.payment.id, createdById: actor },
  });
  await db.balanceLedgerOwner.create({ data: { tenantId, balanceLedgerId: debit.id, clientId: w.a, basis: 'SELECTED', createdById: actor } });
  const mirror = await db.accountingJournalEntry.create({
    data: {
      tenantId, caseId, entryType: 'ACCOUNTING_JOURNAL_REVERSAL', sourceType: 'ACCOUNTING_JOURNAL_ENTRY', sourceId: reversed.journal.id, sourceAction: 'reversal', idempotencyKey: `ters-${reversed.payment.id}`, postedById: actor,
      reversalOfEntryId: reversed.journal.id, lines: { create: reversed.lines.map((line) => ({ ...line, direction: line.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT' })) as never },
    },
  });
  const reversal = await db.expensePaymentReversal.create({
    data: {
      tenantId, expensePaymentId: reversed.payment.id, expenseRequestId: expense.id, status: 'COMPLETED', amount: D(333.17), originalJournalEntryId: reversed.journal.id, reversalJournalEntryId: mirror.id,
      originalBalanceLedgerId: reversed.credit.id, reversalBalanceLedgerId: debit.id, idempotencyKey: `ters-${reversed.payment.id}`, reason: 'Sentetik düzeltme', requestedById: actor, completedAt: new Date('2026-10-03'),
    },
  });
  await db.expenseAuditLog.create({
    data: {
      expenseRequestId: expense.id, action: 'PAYMENT_REVERSED', userId: actor,
      details: { expensePaymentReversalId: reversal.id, expensePaymentId: reversed.payment.id, originalJournalEntryId: reversed.journal.id, reversalJournalEntryId: mirror.id, originalBalanceLedgerId: reversed.credit.id, reversalBalanceLedgerId: debit.id },
    },
  });

  // Sonucu belirsiz kalıp kullanıcının kapattığı gönderim: kapanışın günü ve nedeni masrafın denetim izindedir
  const notification = await db.clientNotification.create({
    data: { tenantId, clientId: w.a, caseId, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'Sentetik', body: 'Sentetik', status: 'PENDING', sentById: actor, dedupeKey: legacyExpenseSendNotificationKey(expense.id) },
  });
  await db.expenseAuditLog.create({ data: { expenseRequestId: expense.id, action: EXPENSE_SEND_CLOSED, userId: actor, details: { notificationId: notification.id, reason: 'Sentetik kapatma' } } });
  // Döviz alacağına TL ödeme: defter satırı ürünün yazdığı gibi alacağın para birimindedir
  const lira = await db.collection.create({
    data: {
      tenantId, caseId, idempotencyKey: `fx-tl-${w.suffix}`, amount: D(4200), currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', sourceType: 'MANUAL', status: 'CONFIRMED', confirmedAt: new Date(), date: new Date('2026-11-05'), createdById: actor,
    } as never,
  });
  const converted = await db.ledgerEntry.create({ data: { tenantId, caseId, collectionId: lira.id, entryType: 'PAYMENT', status: 'CONFIRMED', amount: D(100), currency: 'USD', entryDate: new Date('2026-11-05') } });
  await db.collectionFxConversion.create({
    data: {
      tenantId, caseId, collectionId: lira.id, ledgerEntryId: converted.id, paymentDate: new Date('2026-11-05'), paymentAmount: D(4200), paymentCurrency: 'TRY', debtCurrency: 'USD', debtAmount: D(100),
      rateType: 'DOVIZ_SATIS', rate: D(42), rateDate: new Date('2026-11-05'), rateSource: 'Sentetik kur kaynağı', allocatedAmount: D(100), remainderAmount: D(0), createdById: actor,
    },
  });
  return { caseId, debtCaseId, expenseId: expense.id };
}

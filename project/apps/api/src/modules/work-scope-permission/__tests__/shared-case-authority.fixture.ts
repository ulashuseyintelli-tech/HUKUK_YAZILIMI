import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { D, type RemainingWorld, seedPostedDisposition } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ClientFinanceWorld, FINANCE_KEY, type Person } from './client-finance-world.fixture';

export type Row = Record<string, any>;
export type Reply = { status: number; body: Row };

/**
 * İki müvekkilli taze ortak dosya, `ClientFinanceWorld` bürosunda (gerçek AppModule + oturum jetonu). Yetki değişiklikleri buradaki yollarla,
 * yani ürünün kendi uçlarından yapılır; dosya ve açılış tutarları doğrudan yazılır.
 * A: ödenecek 5.000,00 · masraf 1.000,00 · avans 1.888,54. B: ödenecek 777,43 · masraf 666,31 · avans 555,27.
 */
export class SharedCase {
  a!: string; b!: string; linkA!: string; linkB!: string; caseId!: string; expenseA!: string; expenseB!: string;

  constructor(readonly w: ClientFinanceWorld, private readonly db: PrismaClient) {}

  async open(people: Person[]): Promise<this> {
    const { db, w } = this;
    const { tenantId } = w;
    const tag = randomUUID().slice(0, 8);
    const client = async (lastName: string) => (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName, displayName: `Sentetik ${lastName} ${tag}` } })).id;
    [this.a, this.b] = [await client('Ortaka'), await client('Ortakb')];
    this.caseId = (await db.case.create({ data: { tenantId, type: 'GENERAL_EXECUTION', fileNumber: `ORT-${tag}`, clientId: this.a, currency: 'TRY', createdById: w.admin.userId } as never })).id;
    for (const { lawyerId } of people) await db.caseLawyer.create({ data: { caseId: this.caseId, lawyerId } });
    const link = async (clientId: string, role: 'ALACAKLI' | 'ORTAK_ALACAKLI') => (await db.caseClient.create({ data: { caseId: this.caseId, clientId, role } })).id;
    [this.linkA, this.linkB] = [await link(this.a, 'ALACAKLI'), await link(this.b, 'ORTAK_ALACAKLI')];
    const expense = async (clientId: string, amount: number) => (await db.expenseRequest.create({
      data: { tenantId, caseId: this.caseId, clientId, createdById: w.admin.userId, totalAmount: D(amount), paidTotal: D(0), currency: 'TRY', status: 'SENT', expenseApprovalStatus: 'APPROVED' } as never,
    })).id;
    [this.expenseA, this.expenseB] = [await expense(this.a, 1000), await expense(this.b, 666.31)];
    await seedClaimItem(db, this.seed(this.linkA), 'ATTORNEY_FEE', 9000, INTEREST_FREE);
    await this.receive(this.linkA, 5000);
    await this.receive(this.linkB, 777.43);
    const balance = await db.caseBalance.create({ data: { tenantId, caseId: this.caseId, balance: D(2443.81), currency: 'TRY' } });
    for (const [clientId, amount] of [[this.a, 1888.54], [this.b, 555.27]] as const) {
      const row = await db.balanceLedger.create({ data: { tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: D(amount), currency: 'TRY', source: 'manual', createdById: w.admin.userId } });
      await db.balanceLedgerOwner.create({ data: { tenantId, balanceLedgerId: row.id, clientId, basis: 'SELECTED', createdById: w.admin.userId } });
    }
    return this;
  }

  private seed(caseClientId: string): RemainingWorld {
    const { tenantId, suffix, admin } = this.w;
    return { tenantId, foreignTenantId: '', adminId: admin.userId, foreignAdminId: '', clientId: this.a, caseId: this.caseId, caseClientId, expenseRequestId: this.expenseA, suffix, currency: 'TRY' };
  }
  /** Müvekkile ödenecek pay: kayda geçmiş dağıtım. */
  receive(caseClientId: string, amount: number) { return seedPostedDisposition(this.db, this.seed(caseClientId), [{ type: 'CLIENT_PAYABLE', amount }]); }

  payout(caseClientId: string, amount: number, idempotencyKey: string = randomUUID()): Row { return { caseId: this.caseId, caseClientId, amount: amount.toFixed(2), currency: 'TRY', idempotencyKey }; }
  offset(amount: number, idempotencyKey: string = randomUUID()): Row {
    return { clientId: this.b, currency: 'TRY', payableCaseId: this.caseId, payableCaseClientId: this.linkB, expenseCaseId: this.caseId, expenseRequestId: this.expenseB, amount: amount.toFixed(2), idempotencyKey };
  }
  payment(amount: number, idempotencyKey: string = randomUUID()): Row { return { amount, paymentDate: '2026-02-01T10:00:00.000Z', method: 'BANK_TRANSFER', idempotencyKey }; }

  /** B adına beş para yazımı: her biri aynı anahtarla yinelenebilir. `finalize` onaylı ödemenin kimliğini ister. */
  writes(finalizeId: string, payout: Row): Record<string, (who: Person) => Promise<Reply>> {
    const { w, caseId } = this;
    const [offset, payment, creditKey, debitKey, actualKey] = [this.offset(77.41), this.payment(222.23), randomUUID(), randomUUID(), randomUUID()];
    const balance = (path: string, key: string, body: Row) => async (who: Person) => w.post(who, `/cases/${caseId}/balance/${path}`, body).set('Idempotency-Key', key);
    return {
      'ödeme kesinleştirme': async (who) => w.post(who, `/client-payouts/${finalizeId}/finalize`, payout),
      mahsup: async (who) => w.post(who, '/client-offsets', offset),
      'masraf ödemesi': async (who) => w.post(who, `/expense-requests/${this.expenseB}/payment`, payment),
      'avans girişi': balance('credit', creditKey, { amount: 33.19, currency: 'TRY', source: 'manual', clientId: this.b }),
      'avans çıkışı': balance('debit', debitKey, { amount: 44.17, currency: 'TRY', source: 'manual', clientId: this.b }),
      'gerçekleşen gider': async (who) => w.post(who, `/cases/${caseId}/balance/expense-actual`, { amount: 55.13, currency: 'TRY', postingKey: actualKey, clientId: this.b }),
    };
  }

  /** Bu dosyanın bütün para satırları ve onayları; reddin değiştirmemesi gereken her şey. */
  async trace(): Promise<Row> {
    const { db, caseId } = this;
    const orderBy = { id: 'asc' } as const;
    return JSON.parse(JSON.stringify({
      balance: await db.caseBalance.findUnique({ where: { caseId } }),
      ledger: await db.balanceLedger.findMany({ where: { caseBalance: { caseId } }, orderBy }),
      payouts: await db.clientPayout.findMany({ where: { caseId }, orderBy }),
      allocations: await db.clientPayoutAllocation.findMany({ where: { caseId }, orderBy }),
      offsets: await db.clientOffset.findMany({ where: { payableCaseId: caseId }, orderBy }),
      payments: await db.expensePayment.findMany({ where: { expenseRequest: { caseId } }, orderBy }),
      expenses: await db.expenseRequest.findMany({ where: { caseId }, orderBy }),
      journals: await db.accountingJournalEntry.findMany({ where: { caseId }, orderBy }),
      approvals: await db.officeApprovalRequest.findMany({ where: { tenantId: this.w.tenantId, savedIntent: { path: ['caseId'], equals: caseId } }, orderBy }),
    }));
  }

  /** Para satırlarının sayısı (yazım bir kez mi oldu). */
  async counts(): Promise<Row> {
    const { ledger, payouts, allocations, offsets, payments, journals } = await this.trace();
    return { ledger: ledger.length, payouts: payouts.length, allocations: allocations.length, offsets: offsets.length, payments: payments.length, journals: journals.length };
  }
}

const PATH = '/office/view-all-permissions';
/** Yetki ekranının uçları. */
export const permissionApi = (w: ClientFinanceWorld) => {
  const body = (card: Person, key: string, extra: object = {}) => ({ personType: 'lawyer', personId: card.lawyerId, key, reason: 'Sentetik gerekçe', ...extra });
  return {
    give: (who: Person, card: Person, key: string, extra: object = {}) => w.post(who, PATH, body(card, key, { effect: 'ALLOW', ...extra })),
    take: (who: Person, card: Person, key: string) => w.post(who, `${PATH}/revoke`, body(card, key)),
    active: async (db: PrismaClient, card: Person, key: string) => (await db.permissionGrant.findMany({
      where: { tenantId: w.tenantId, subjectUserId: card.userId, permissionKey: key, OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }] }, orderBy: { id: 'asc' },
    })).map((row) => row.effect),
  };
};
export { FINANCE_KEY };

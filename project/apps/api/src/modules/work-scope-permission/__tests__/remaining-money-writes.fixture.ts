import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { D } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import type { ClientFinanceWorld, Person } from './client-finance-world.fixture';
import type { Reply, Row, SharedCase } from './shared-case-authority.fixture';

type Run = (who?: Person) => Promise<Reply>;
export interface RemainingWrite {
  /** Yazımın izin denetiminden sonra yazdığı ilk tablo: test bu tabloyu yazmaya kapatınca istek orada bekler. */
  table: string;
  /** İzni geri alınmış kişinin yanıt durumu (giriş kapısıyla aynı). */
  refused: 403 | 404;
  /** Yalnız giriş kapısının durumu ayrıysa: karar motoru kapalı talebi "yok" sayar (404), dağıtım ucunun kapısı 403 verir; ikisi de tutar söylemez. */
  gate?: 403;
  /** Yazımı `islemci` değil, ikinci mali yetkili yapar (karar uçları: talep edenden ayrı kişi). */
  bySecond?: true;
  /** Büronun bütün müvekkillerinin izni aranır. */
  office?: true;
  prepare: () => Promise<Run>;
}

/**
 * Ortak dosyada (`SharedCase`) para ya da para talebi yazan ÖTEKİ uçlar: ödeme, mahsup ve avans dışında kalan bütün yazımlar.
 * Hazırlık satırları doğrudan yazılır; ölçülen istek ürünün kendi ucudur. Ürün modülü yüklemez (kısıtlı profil bayrağı önce konur).
 * Kısıtlı kurulumda ürünün hazırlık adımları da kapalıdır: `done` isteği atlar, uç o adımın kaydı olmadan çağrılır.
 */
export class RemainingMoneyWrites {
  constructor(private readonly w: ClientFinanceWorld, private readonly db: PrismaClient, private readonly c: SharedCase, private readonly doer: Person) {}

  private send(method: 'post' | 'put' | 'patch', path: string, body: Row, by = this.doer): Run {
    return async (who = by) => {
      if (method === 'post') return this.w.post(who, path, body);
      return request(this.w.server)[method](`/api${path}`).set('Authorization', `Bearer ${who.token}`).send(body);
    };
  }

  private get base() { return { tenantId: this.w.tenantId, caseId: this.c.caseId }; }

  private async collection(amount: number): Promise<string> {
    return (await this.db.collection.create({
      data: {
        ...this.base, idempotencyKey: `kalan-${randomUUID()}`, amount: D(amount), currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', sourceType: 'MANUAL',
        status: 'CONFIRMED', confirmedAt: new Date(), date: new Date(), createdById: this.w.admin.userId,
      } as never,
    })).id;
  }
  private async debtor(): Promise<string> {
    const debtorId = (await this.db.debtor.create({ data: { tenantId: this.w.tenantId, type: 'INDIVIDUAL', name: 'Sentetik Borçlu' } })).id;
    return (await this.db.caseDebtor.create({ data: { caseId: this.c.caseId, debtorId } })).id;
  }
  private async evidence(caseId = this.c.caseId): Promise<string> {
    return (await this.db.caseDocument.create({ data: { caseId, documentType: 'OTHER', title: 'Sentetik dayanak' } })).id;
  }
  private async held(amount: number): Promise<string> {
    return (await this.db.collectionDisposition.create({
      data: {
        ...this.base, collectionId: await this.collection(amount), beneficiaryScope: 'SINGLE_CASE_CLIENT', caseClientId: this.c.linkB,
        status: 'HELD_PENDING_DISTRIBUTION', totalAmount: D(amount), currency: 'TRY', createdById: this.w.admin.userId,
      } as never,
    })).id;
  }
  private async done(run: Run, who?: Person): Promise<Row> {
    if (this.w.limited) return { id: 'hazirlanamaz', journalEntryId: 'hazirlanamaz' };
    const res = await run(who);
    if (res.status !== 201) throw new Error(`Hazırlık isteği ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body;
  }
  private async orMissing(row: Promise<{ id: string } | null>): Promise<{ id: string }> {
    const found = await row;
    if (!found && !this.w.limited) throw new Error('Hazırlık kaydı bulunamadı');
    return found ?? { id: 'hazirlanamaz' };
  }
  private readonly line = (type: string, amount: number) => ({ lines: [{ type, amount: amount.toFixed(2), caseClientId: this.c.linkB }] });
  private async recommended(type = 'CLIENT_PAYABLE'): Promise<string> {
    const id = await this.held(88.41);
    await this.done(this.send('post', `/collection-dispositions/${id}/recommend`, this.line(type, 88.41)));
    return id;
  }
  private async approved(type?: string): Promise<string> {
    const id = await this.recommended(type);
    await this.done(this.send('post', `/collection-dispositions/${id}/approve`, {}, this.w.second));
    return id;
  }
  private async agreement(): Promise<string> {
    return (await this.db.caseFeeAgreement.create({
      data: { tenantId: this.w.tenantId, caseClientId: this.c.linkB, feeType: 'FLAT_AMOUNT', flatAmount: D(321.43), status: 'ACTIVE', effectiveFrom: new Date(), createdById: this.w.admin.userId } as never,
    })).id;
  }
  private receipt(extra: Row = {}): Row {
    return { idempotencyKey: `tahsilat-${randomUUID()}`, amount: 111.13, type: 'TAHSILAT', channel: 'BANKA', date: '2026-02-10', ...extra };
  }
  private expense(extra: Row = {}): Row {
    return { caseId: this.c.caseId, clientId: this.c.b, items: [{ type: 'TEBLIGAT_GIDERI', description: 'Sentetik gider', amount: 91.17 }], idempotencyKey: `masraf-${randomUUID()}`, ...extra };
  }
  private journal(evidenceRef: string): Row {
    const ref = { caseId: this.c.caseId, clientId: this.c.b, caseClientId: this.c.linkB };
    return {
      idempotencyKey: `yevmiye-${randomUUID()}`, sourceName: 'sentetik', reason: 'Sentetik düzeltme gerekçesi', caseId: this.c.caseId, evidenceRef, amount: '66.71', currency: 'TRY',
      lines: [{ accountCode: 'CASH_CLEARING', direction: 'DEBIT', amount: '66.71', ...ref }, { accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', amount: '66.71', ...ref }],
    };
  }

  readonly all: Record<string, RemainingWrite> = {
    'tahsilat girişi': { table: 'Collection', refused: 403, prepare: async () => this.send('post', '/collections', this.receipt({ caseId: this.c.caseId, type: 'BANK_TRANSFER' })) },
    'dosyadan tahsilat girişi': { table: 'Collection', refused: 403, prepare: async () => this.send('post', `/cases/${this.c.caseId}/collections`, this.receipt()) },
    'haricî dosyadan tahsilat': {
      table: 'Collection', refused: 403,
      prepare: async () => {
        const { id } = await this.db.externalCase.create({
          data: { tenantId: this.w.tenantId, caseDebtorId: await this.debtor(), externalOffice: 'Sentetik Daire', externalCaseNo: `H-${randomUUID().slice(0, 8)}`, counterpartyName: 'Sentetik', claimAmount: D(900), attachmentStatus: 'HACIZ_KONDU', attachedAt: new Date('2026-01-01') } as never,
        });
        return this.send('post', `/external-cases/${id}/collection`, { idempotencyKey: `harici-${randomUUID()}`, amount: 112.13, date: '2026-02-11' });
      },
    },
    'banka hareketi eşleştirme': {
      table: 'Collection', refused: 403,
      prepare: async () => {
        const { tenantId } = this.w;
        const account = await this.db.bankAccount.create({ data: { tenantId, bankCode: '0001', bankName: 'Test Bankası', iban: `TR${randomUUID()}`, ownerType: 'TENANT', ownerName: 'Sentetik' } });
        const observedAt = new Date('2026-02-01T09:30:00.000Z');
        const evidence = await this.db.bankSettlementEvidence.create({
          data: { tenantId, idempotencyKey: randomUUID(), source: 'SETTLEMENT_VERIFIER', outcome: 'SETTLED', evidenceReference: `kanit:${randomUUID()}`, evidenceHash: 'a'.repeat(64), actorId: 'sentetik', observedAt, recordedAt: observedAt },
        });
        const { id } = await this.db.bankTransaction.create({
          data: {
            tenantId, bankAccountId: account.id, transactionDate: observedAt, amount: D(113.13), currency: 'TRY', transactionType: 'INCOMING', candidateStatus: 'SETTLED',
            referenceNo: `REF-${randomUUID()}`, settlementEvidenceId: evidence.id, externalSettledAt: observedAt,
          },
        });
        return this.send('post', `/bank/transactions/${id}/match`, { caseId: this.c.caseId });
      },
    },
    'bekletilen mahsubu tamamlama': {
      table: 'LedgerEntry', refused: 403,
      prepare: async () => {
        const caseDebtorId = await this.debtor();
        const item = await seedClaimItem(this.db, this.base, 'PRINCIPAL', 5000, { interestAccrualStatus: 'UNKNOWN' });
        const { id } = await this.done(this.send('post', `/cases/${this.c.caseId}/collections`, this.receipt()));
        if (!this.w.limited && (await this.db.collectionAllocationHold.findUnique({ where: { collectionId: id } }))?.status !== 'HELD') throw new Error('Mahsup bekletilmedi');
        await this.db.claimItem.update({ where: { id: item }, data: INTEREST_FREE as never });
        return this.send('post', `/cases/${this.c.caseId}/collections/${id}/allocation/complete`, { caseDebtorId });
      },
    },
    'tahsilat değişikliği': { table: 'Collection', refused: 403, prepare: async () => this.send('put', `/collections/${await this.collection(114.13)}`, { description: 'sentetik düzeltme' }) },
    'dosyadan tahsilat değişikliği': {
      table: 'Collection', refused: 403, prepare: async () => this.send('patch', `/cases/${this.c.caseId}/collections/${await this.collection(115.13)}`, { description: 'sentetik düzeltme' }),
    },
    'tahsilat iptali talebi': {
      table: 'OfficeApprovalRequest', refused: 403, prepare: async () => this.send('post', `/collections/${await this.collection(116.13)}/cancel`, { cancelReason: 'sentetik iptal' }),
    },
    'dosyadan tahsilat iptali talebi': {
      table: 'OfficeApprovalRequest', refused: 403, prepare: async () => this.send('post', `/cases/${this.c.caseId}/collections/${await this.collection(117.13)}/cancel`, { reason: 'sentetik iptal' }),
    },
    'tahsilat iptali onayı': {
      table: 'OfficeApprovalRequest', refused: 404, bySecond: true,
      prepare: async () => {
        const { id: collectionId } = await this.done(this.send('post', `/cases/${this.c.caseId}/collections`, this.receipt({ amount: 118.13 })));
        await this.done(this.send('post', `/collections/${collectionId}/cancel`, { cancelReason: 'sentetik iptal' }));
        const { id } = await this.orMissing(this.db.officeApprovalRequest.findFirst({ where: { tenantId: this.w.tenantId, targetRef: collectionId, status: 'PENDING_APPROVAL' } }));
        return this.send('post', `/office-approvals/${id}/approve`, {}, this.w.second);
      },
    },
    'dağıtım önerisi': {
      table: 'OfficeApprovalRequest', refused: 403, prepare: async () => this.send('post', `/collection-dispositions/${await this.held(88.41)}/recommend`, this.line('CLIENT_PAYABLE', 88.41)),
    },
    'dağıtım onayı': {
      table: 'OfficeApprovalRequest', refused: 404, gate: 403, bySecond: true, prepare: async () => this.send('post', `/collection-dispositions/${await this.recommended()}/approve`, {}, this.w.second),
    },
    'dağıtımın işlenmesi': { table: 'CollectionDisposition', refused: 403, prepare: async () => this.send('post', `/collection-dispositions/${await this.approved()}/post`, {}) },
    'masraf talebi': { table: 'ExpenseRequest', refused: 403, prepare: async () => this.send('post', '/expense-requests', this.expense()) },
    'büronun karşıladığı masraf': { table: 'ExpenseRequest', refused: 403, prepare: async () => this.send('post', '/expense-requests', this.expense({ paidByLawyer: true })) },
    'paketten masraf talebi': {
      table: 'ExpenseRequest', refused: 403, prepare: async () => async () => {
        // Öneri istek anında borçlu sayısından kurulur: aynı dosyadaki öteki yazımlar borçlu ekleyince sabit tutar eski kalır ve yazım hiç ölçülmez.
        const debtors = await this.db.caseDebtor.count({ where: { caseId: this.c.caseId } });
        return this.send('post', '/expense-requests/from-package', this.expense({
          packageCode: 'TEBLIGAT', items: [{ itemCode: 'TEBLIGAT_GIDERI', label: 'Sentetik gider', suggestedAmount: 300 * (debtors || 1), finalAmount: 91.17 }],
        }))();
      },
    },
    'açılış masraf seti': { table: 'ExpenseRequest', refused: 403, prepare: async () => {
      await this.db.case.update({ where: { id: this.c.caseId }, data: { principalAmount: 10_000 } }); // açılış seti asıl alacak ister
      return this.send('post', `/expense-requests/case/${this.c.caseId}/opening`, { clientId: this.c.a });
    } },
    'aşama masraf seti': {
      table: 'ExpenseRequest', refused: 403,
      prepare: async () => this.send('post', `/expense-requests/case/${this.c.caseId}/stage/RE_NOTIFICATION`, { clientId: this.c.b, idempotencyKey: `asama-${randomUUID()}` }),
    },
    'masraf ödemesini geri alma talebi': {
      table: 'OfficeApprovalRequest', refused: 404,
      prepare: async () => {
        await this.done(this.send('post', `/expense-requests/${this.c.expenseB}/payment`, this.c.payment(222.23)));
        const { id } = await this.orMissing(this.db.expensePayment.findFirst({ where: { expenseRequestId: this.c.expenseB } }));
        return this.send('post', `/expense-requests/${this.c.expenseB}/payments/${id}/reverse`, { reason: 'Sentetik düzeltme gerekçesi', documentId: await this.evidence() });
      },
    },
    'müvekkile ödeme talebi': { table: 'OfficeApprovalRequest', refused: 403, prepare: async () => this.send('post', '/client-payouts/request', this.c.payout(this.c.linkB, 101.11)) },
    'ücret sözleşmesi açma': {
      table: 'CaseFeeAgreement', refused: 403, prepare: async () => this.send('post', '/case-fee-agreements', { caseClientId: this.c.linkB, feeType: 'FLAT_AMOUNT', flatAmount: '322.43' }),
    },
    'ücret sözleşmesi değiştirme': { table: 'CaseFeeAgreement', refused: 403, prepare: async () => this.send('post', `/case-fee-agreements/${await this.agreement()}`, { feeType: 'FLAT_AMOUNT', flatAmount: '323.43' }) },
    'ücret sözleşmesi sonlandırma': { table: 'CaseFeeAgreement', refused: 403, prepare: async () => this.send('post', `/case-fee-agreements/${await this.agreement()}/terminate`, {}) },
    'elle ters kayıt kapanışı': {
      table: 'ClientPayoutManualReversal', refused: 403,
      prepare: async () => {
        // Owner kararı S16-A: iade, hangi ödemenin geri geldiği ve dosyada kayıtlı dayanak evrak olmadan kapanmaz.
        const row = { ...this.base, caseClientId: this.c.linkB, amount: D(75.37), currency: 'TRY' };
        const payout = await this.db.clientPayout.create({ data: { ...row, idempotencyKey: `iade-${randomUUID()}`, paidById: this.w.admin.userId } });
        const { id } = await this.db.clientPayoutManualReversal.create({ data: { ...row, clientPayoutId: payout.id, dedupeKey: randomUUID() } });
        return this.send('post', `/client-payout-manual-reversals/${id}/close`, { closureMethod: 'REFUND', closureNote: 'Sentetik iade belgesi', evidenceRef: await this.evidence() });
      },
    },
    'avans farkı talebi': {
      table: 'OfficeApprovalRequest', refused: 403,
      prepare: async () => {
        await this.db.caseBalance.update({ where: { caseId: this.c.caseId }, data: { balance: { decrement: D(88.13) } } });
        return this.send('post', `/cases/${this.c.caseId}/balance/difference`, { clientId: this.c.b, amount: '88.13', reason: 'Sentetik gerekçe', documentRef: await this.evidence() });
      },
    },
    'avans sahibi atama talebi': {
      table: 'OfficeApprovalRequest', refused: 403,
      prepare: async () => {
        const balance = await this.db.caseBalance.update({ where: { caseId: this.c.caseId }, data: { balance: { increment: D(87.13) } } });
        const { id } = await this.db.balanceLedger.create({ data: { tenantId: this.w.tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: D(87.13), currency: 'TRY', source: 'manual' } });
        return this.send('post', `/cases/${this.c.caseId}/balance/ledger/${id}/owner`, { clientId: this.c.b, reason: 'Sentetik gerekçe', documentRef: await this.evidence() });
      },
    },
    'avans mahsubunu ayırma talebi': {
      table: 'OfficeApprovalRequest', refused: 403,
      prepare: async () => {
        const id = await this.approved('OFFSET_CLIENT_ADVANCE');
        await this.done(this.send('post', `/collection-dispositions/${id}/post`, {}));
        const row = await this.orMissing(this.db.balanceLedger.findFirst({ where: { caseBalance: { caseId: this.c.caseId }, source: { startsWith: 'disposition_line:' } } }));
        return this.send('post', `/cases/${this.c.caseId}/balance/ledger/${row.id}/offset-split`, {
          closedAmount: '80.41', freeAmount: '8.00', reason: 'Sentetik ayrım gerekçesi', documentRef: await this.evidence(), clientNamedInDocument: true,
        });
      },
    },
    'sahibi bekleyen gider talebi': {
      table: 'OfficeApprovalRequest', refused: 403, office: true,
      prepare: async () => {
        const { id } = await this.db.case.create({ data: { tenantId: this.w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `SHB-${randomUUID().slice(0, 8)}`, currency: 'TRY', createdById: this.w.admin.userId } as never });
        await this.db.caseLawyer.create({ data: { caseId: id, lawyerId: this.doer.lawyerId } });
        return this.send('post', `/cases/${id}/unowned-expenses`, {
          amount: '89.13', currency: 'TRY', expenseDate: '2026-02-20', description: 'Sentetik makbuz', reason: 'Sentetik gerekçe', documentRef: await this.evidence(id),
        });
      },
    },
    // Owner kararı S16-A: ikisi de yalnız onay talebi açar; fişi ikinci kişinin onayı yazar.
    'elle yevmiye': { table: 'OfficeApprovalRequest', refused: 403, prepare: async () => this.send('post', '/accounting-journal/entries/manual-adjustments', this.journal(await this.evidence())) },
    'yevmiye ters kaydı': {
      table: 'OfficeApprovalRequest', refused: 403,
      prepare: async () => {
        const { tenantId } = this.w;
        const ref = { tenantId, amount: '66.71', caseId: this.c.caseId, clientId: this.c.b, caseClientId: this.c.linkB };
        const key = `yevmiye-${randomUUID()}`;
        const { id } = await this.db.accountingJournalEntry.create({ data: {
          tenantId, caseId: this.c.caseId, entryType: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT', sourceType: 'ACCOUNTING_JOURNAL_ENTRY', sourceId: key, sourceAction: 'manual-adjustment', idempotencyKey: key, postedById: this.doer.userId,
          lines: { create: [{ ...ref, lineNo: 1, accountCode: 'CASH_CLEARING', direction: 'DEBIT' }, { ...ref, lineNo: 2, accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT' }] },
        } });
        return this.send('post', `/accounting-journal/entries/${id}/reverse`, { reason: 'Sentetik ters kayıt gerekçesi', caseId: this.c.caseId, evidenceRef: await this.evidence() });
      },
    },
  };

  /** Bu yazımların bırakabileceği bütün izler (büro genelinde); ortak dosyanın öteki para satırları dahil. */
  async trace(): Promise<Row> {
    const { db, w: { tenantId } } = this;
    const where = { tenantId };
    const orderBy = { id: 'asc' } as const;
    return JSON.parse(JSON.stringify({
      ...(await this.c.trace()),
      collections: await db.collection.findMany({ where, orderBy }),
      ledgerEntries: await db.ledgerEntry.findMany({ where, orderBy }),
      holds: await db.collectionAllocationHold.findMany({ where, orderBy }),
      dispositions: await db.collectionDisposition.findMany({ where, include: { lines: { orderBy } }, orderBy }),
      allExpenses: await db.expenseRequest.findMany({ where, include: { requestItems: { orderBy } }, orderBy }),
      agreements: await db.caseFeeAgreement.findMany({ where, orderBy }),
      manualReversals: await db.clientPayoutManualReversal.findMany({ where, orderBy }),
      bank: await db.bankTransaction.findMany({ where, orderBy }),
      external: await db.externalCase.findMany({ where, orderBy }),
      allJournals: await db.accountingJournalEntry.findMany({ where, include: { lines: { orderBy } }, orderBy }),
      allApprovals: await db.officeApprovalRequest.findMany({ where, orderBy }),
    }, (_key, value) => (typeof value === 'bigint' ? String(value) : value)));
  }
}

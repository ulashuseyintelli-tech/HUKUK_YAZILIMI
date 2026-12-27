import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { ClientFinanceWorld, Person } from '../../work-scope-permission/__tests__/client-finance-world.fixture';

const D = (value: number) => new Prisma.Decimal(value);
export type CancelFile = { caseId: string; clients: string[]; links: string[]; caseDebtorId: string };

/**
 * Tahsilat iptalinin UÇTAN UCA dünyası: tahsilat, dağıtım, iptal talebi ve ikinci kişinin onayı ürünün kendi uçlarından geçer.
 * `drain` çağrılmadıkça olay kuyruğu işlenmez; testler iptal ile kuyruğun işlenmesi arasındaki ânı böyle ölçer. Bütün kayıtlar sentetiktir.
 */
export class CollectionCancelWorld extends ClientFinanceWorld {
  constructor(db: PrismaClient, url: string) { super(db, url, false); }

  override async start() {
    await super.start();
    await this.appoint(this.admin, this.second);
  }

  /** Kendi müvekkilleri olan yeni dosya; talep eden (admin) ve ikinci kişi (second) bütün müvekkilleri görür. */
  async file(clientCount = 1): Promise<CancelFile> {
    const { db, tenantId } = this;
    const tag = randomUUID().slice(0, 8);
    const clients: string[] = [];
    for (let i = 0; i < clientCount; i++) clients.push((await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: `M${i}${tag}` } })).id);
    for (const who of [this.admin, this.second]) for (const clientId of clients) await this.allow(who, clientId);
    const caseId = (await db.case.create({
      data: { tenantId, fileNumber: `IPT-${tag}`, type: 'GENERAL_EXECUTION', status: 'ACTIVE', clientId: clients[0], currency: 'TRY', createdById: this.admin.userId } as never,
    })).id;
    for (const who of [this.admin, this.second]) await db.caseLawyer.create({ data: { caseId, lawyerId: who.lawyerId, casePermissions: { canEditFinance: true } } });
    const links: string[] = [];
    for (const [i, clientId] of clients.entries()) links.push((await db.caseClient.create({ data: { caseId, clientId, role: i ? 'ORTAK_ALACAKLI' : 'ALACAKLI' } })).id);
    const debtorId = (await db.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: `Sentetik Borçlu ${tag}` } })).id;
    const caseDebtorId = (await db.caseDebtor.create({ data: { caseId, debtorId } })).id;
    await db.claimItem.create({
      data: {
        tenantId, caseId, itemType: 'PRINCIPAL', originalAmount: D(90000), demandedAmount: D(90000), amount: D(90000), currency: 'TRY', dueDate: new Date('2026-01-05'), description: 'Sentetik alacak',
        interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik karar', noInterestConfirmedById: this.second.userId, noInterestConfirmedAt: new Date('2026-03-02'),
      } as never,
    });
    return { caseId, clients, links, caseDebtorId };
  }

  private async ok(who: Person, path: string, body: object) {
    const res = await this.post(who, path, body);
    if (res.status !== 201 && res.status !== 200) throw new Error(`${path} → ${res.status} ${res.text}`);
    return res.body;
  }

  remove(who: Person, path: string) { return request(this.server).delete(`/api${path}`).set('Authorization', `Bearer ${who.token}`); }

  /** Olay kuyruğunu zamanlanmış işin yöntemiyle, yalnız bu büro için boşaltır. */
  async drain() {
    const { ActionHandlerService } = await import('../../icrabot/v28-engine/action-handler.service');
    return this.app.get(ActionHandlerService, { strict: false }).processPendingActions({ kind: 'tenant', tenantId: this.tenantId }, 500);
  }

  /** Dosyaya tahsilat + kesinleşmiş dağıtım (öneri → ikinci kişinin onayı → kesinleştirme). Kimlikleri döner. */
  async distributed(file: CancelFile, amount: number, type: string, client = 0, extra: { expenseRequestId?: string } = {}) {
    await this.ok(this.admin, `/cases/${file.caseId}/collections`, { idempotencyKey: randomUUID(), amount, type: 'TAHSILAT', channel: 'BANKA', date: '2026-11-10' });
    await this.drain();
    const held = await this.db.collectionDisposition.findFirstOrThrow({ where: { caseId: file.caseId, status: 'HELD_PENDING_DISTRIBUTION' } });
    await this.ok(this.admin, `/collection-dispositions/${held.id}/recommend`, { lines: [{ type, amount: String(amount), caseClientId: file.links[client], ...extra }] });
    await this.ok(this.second, `/collection-dispositions/${held.id}/approve`, {});
    await this.ok(this.admin, `/collection-dispositions/${held.id}/post`, {});
    return { dispositionId: held.id, collectionId: held.collectionId };
  }

  /** Dağıtım onayı verilmiş, gönderilmiş, ödenmemiş ve işlemi bekleten (BLOCKING) masraf talebi. */
  async expense(file: CancelFile, amount: number, client = 0): Promise<string> {
    return (await this.db.expenseRequest.create({
      data: {
        tenantId: this.tenantId, caseId: file.caseId, clientId: file.clients[client], createdById: this.admin.userId, totalAmount: D(amount), currency: 'TRY',
        status: 'SENT', sentAt: new Date(), expenseApprovalStatus: 'APPROVED', gateType: 'BLOCKING',
        requestItems: { create: [{ itemCode: 'TEBLIGAT_GIDERI', label: 'Sentetik kalem', suggestedAmount: D(amount), finalAmount: D(amount) }] },
      } as never,
    })).id;
  }

  /** Dosyanın borçlusuna bağlı haricî dosya (alacak haczi); durumu elle `HACIZ_KONDU` yapılmış. */
  async external(file: CancelFile, claimAmount = 777.43): Promise<string> {
    return (await this.db.externalCase.create({
      data: {
        tenantId: this.tenantId, caseDebtorId: file.caseDebtorId, externalOffice: 'Sentetik Dış İcra', externalCaseNo: `2026/${randomUUID().slice(0, 6)}`,
        counterpartyName: 'Sentetik karşı taraf', claimAmount: D(claimAmount), claimCurrency: 'TRY', attachmentStatus: 'HACIZ_KONDU', statusSource: 'MANUAL',
      },
    })).id;
  }

  /** Haricî dosyaya tahsilat: gerçek uç. */
  receive(externalId: string, amount: number, date: string, key: string = randomUUID()) {
    return this.post(this.admin, `/external-cases/${externalId}/collection`, { idempotencyKey: key, amount, date });
  }

  /** Genel tahsilat ucundan, kaynağı haricî dosya diye yazılan tahsilat. */
  receiveDirect(caseId: string, sourceId: string, amount: number) {
    return this.post(this.admin, '/collections', { caseId, idempotencyKey: randomUUID(), amount, type: 'OTHER', channel: 'ICRA_DAIRESI', date: '2026-12-01', sourceType: 'EXTERNAL_CASE', sourceId });
  }

  async received(externalId: string, amount: number, date: string, key?: string): Promise<string> {
    const res = await this.receive(externalId, amount, date, key);
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return (await this.db.collection.findFirstOrThrow({ where: { sourceId: { startsWith: `${externalId}:` } }, orderBy: { createdAt: 'desc' } })).id;
  }

  /** İptal talebi (admin); onay kaydının kimliğini döner. */
  async requestCancel(collectionId: string): Promise<string> {
    return (await this.ok(this.admin, `/collections/${collectionId}/cancel`, { cancelReason: 'Sentetik iptal gerekçesi' })).approvalRequestId;
  }
  approve(approvalId: string) { return this.post(this.second, `/office-approvals/${approvalId}/approve`, {}); }

  /** İptal: talep + ikinci kişinin onayı. */
  async cancel(collectionId: string) {
    const res = await this.approve(await this.requestCancel(collectionId));
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    expect((await this.db.collection.findUniqueOrThrow({ where: { id: collectionId } })).status).toBe('CANCELLED');
  }

  async evidence(caseId: string): Promise<string> {
    return (await this.db.caseDocument.create({ data: { caseId, documentType: 'OTHER', title: 'Sentetik dekont' } })).id;
  }
}

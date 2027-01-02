import { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance, revokeClientFinance } from '../../../../test/finance-access';
import { buildScopeApp, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CASE_VIEW_ALL_KEY } from '../../case/case-view-scope';
import { ClientApprovalModule } from '../../client-approval/client-approval.module';
import { ClientSettlementModule } from '../../client-settlement/client-settlement.module';
import { ClientStatementModule } from '../../client-statement/client-statement.module';
import {
  cleanupRemainingWorld, createRemainingWorld, createWorldPartner, createWorldUser, RemainingWorld, seedApprovedReimbursement,
} from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { syntheticTckn } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { CaseBalanceModule } from '../case-balance.module';

/**
 * Karar 20 (MÜVEKKİL BAZI) HTTP + PostgreSQL testlerinin ORTAK düzeneği: gerçek modüller, iki müvekkilli dosya (A = dünyanın müvekkili,
 * B = ortak alacaklı) ve boş avans hesabı. Bütün kayıtlar sentetiktir; her test kendi bürosunda çalışır ve onu siler.
 * Ürün kodundan yeni ad içe aktarmaz: aynı dosyalar düzeltmesiz ağaçta da derlenir (kırmızı koşu).
 *
 * Mali izin (owner kararı 27.12.2026, soru 17-B / 51-B): düzenek kimseye kendiliğinden izin YAZMAZ; test `useAdvanceLimitWorld(...)` ile
 * açıkça seçer (bkz. `AdvanceFinance`). Sonradan açılan hesap hiçbir seçenekte izin almaz; gerekiyorsa `grantFinance`, izni eksik kişi için `revokeFinance`.
 *
 * Kullanan spec `jest.mock('pdf-poppler', …)` çağrısını KENDİSİ yazmalıdır (paket Linux'ta yükleme anında process.exit(1) verir).
 */
export type Row = Record<string, any>;
export type SpendPath = 'debit' | 'expense-actual';
/**
 * `none`: kimsede mali izin yok · `admin`: yalnız yetkili hesap, dosyanın müvekkillerinin (sonradan `addClient` ile eklenen dahil) mali
 * iznini taşır · `approval`: ayrıca yetkili hesap mali yetki sahibi, `secondPartner()` izni olan ikinci mali yetkilidir.
 * `none` dışında `restrictedPartner()` / `restrictedApprover()` da mali izin alır: onlarda ölçülen kısıt masraf görünümüdür.
 */
export type AdvanceFinance = 'none' | 'admin' | 'approval';
export const SPEND_PATHS: SpendPath[] = ['debit', 'expense-actual'];
export const CLIENT_REFUSED = 'ADVANCE_CLIENT_INSUFFICIENT';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Client advance limit requires disposable TEST_DATABASE_URL in CI.');
/** Tek kullanımlık veritabanı yoksa atlanır (CI'da hata verir). */
export const describeAdvanceDb = url ? describe : describe.skip;

export class AdvanceLimitWorld {
  db!: PrismaClient;
  app!: INestApplication;
  w!: RemainingWorld;
  /** Ortak dosyanın müvekkilleri ve B'nin dosya bağı; B yalnız `addB()` sonrası vardır. */
  a!: string;
  b!: string;
  linkB!: string;
  readonly http = scopeHttp(() => this.app);
  /** Bu dünyada mali izni açıkça verilmiş hesaplar; eklenen müvekkilin izni de yalnız bunlara yazılır. */
  private financeViewers: string[] = [];

  constructor(private readonly finance: AdvanceFinance = 'none') {}

  /** Dünyanın para birimi; TRY dışında avans hesabı da o para birimindedir. */
  async reset(currency: 'TRY' | 'USD' | 'EUR' = 'TRY') {
    if (this.w) await this.clean();
    this.w = await createRemainingWorld(this.db, { currency });
    this.a = this.w.clientId;
    // Yetkili hesap dosyanın avukatıdır (dosya görünüm kapsamı açık testler için).
    const lawyer = await this.db.lawyer.findFirstOrThrow({ where: { tenantId: this.w.tenantId, userId: this.w.adminId } });
    await this.db.caseLawyer.create({ data: { caseId: this.w.caseId, lawyerId: lawyer.id } });
    this.financeViewers = [];
    if (this.finance !== 'none') await this.grantFinance(this.w.adminId);
    if (this.finance === 'approval') await appointFinanceManager(this.db, this.w.tenantId, this.w.adminId);
  }

  /** Adı verilen hesaplara, dünyanın şimdiki ve sonradan eklenecek müvekkillerinin mali bilgisini görme izni. */
  async grantFinance(...userIds: string[]) {
    const clients = await this.db.client.findMany({ where: { tenantId: this.w.tenantId }, select: { id: true } });
    for (const userId of userIds) await grantClientFinance(this.db, this.w.tenantId, userId, ...clients.map((client) => client.id));
    this.financeViewers.push(...userIds);
  }

  /** Tek müvekkilin iznini geri alır: "izni eksik kişi" testleri için. */
  async revokeFinance(userId: string, clientId: string) {
    await revokeClientFinance(this.db, this.w.tenantId, userId, clientId);
  }

  async clean() {
    const { tenantId } = this.w;
    await this.db.clientStatementLine.deleteMany({ where: { statement: { tenantId } } });
    await this.db.clientStatement.deleteMany({ where: { tenantId } });
    await this.db.clientNotification.deleteMany({ where: { tenantId } });
    await this.db.clientApprovalRequest.deleteMany({ where: { tenantId } });
    await this.db.caseLawyer.deleteMany({ where: { case: { tenantId } } });
    await cleanupRemainingWorld(this.db, this.w);
    expect(await this.db.tenant.count({ where: { id: tenantId } })).toBe(0);
  }

  async addClient(lastName: string, role = 'ORTAK_ALACAKLI') {
    const { id } = await this.db.client.create({ data: { tenantId: this.w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName } });
    const link = await this.db.caseClient.create({ data: { caseId: this.w.caseId, clientId: id, role } });
    for (const userId of this.financeViewers) await grantClientFinance(this.db, this.w.tenantId, userId, id);
    return { id, link: link.id };
  }

  async addB() {
    ({ id: this.b, link: this.linkB } = await this.addClient('Ortakalacakli'));
  }

  private get currency() { return this.w.currency ?? 'TRY'; }

  /** Avans hareketi isteği; `expense-actual` anahtarı gövdede, ötekilerinki başlıkta taşınır. */
  write(path: 'credit' | SpendPath, clientId: string | undefined, amount: number, options: { key?: string; actor?: string; body?: Row } = {}) {
    const key = options.key ?? randomUUID();
    return request(this.app.getHttpServer())
      .post(`/cases/${this.w.caseId}/balance/${path}`)
      .set('x-test-user-id', options.actor ?? this.w.adminId)
      .set('Idempotency-Key', key)
      .send({ amount, currency: this.currency, ...(clientId ? { clientId } : {}), ...(path === 'expense-actual' ? { postingKey: key } : { source: 'manual' }), ...options.body });
  }

  async credit(clientId: string | undefined, amount: number): Promise<string> {
    const res = await this.write('credit', clientId, amount);
    expect([res.status, res.body.code]).toEqual([201, undefined]);
    return res.body.ledgerId;
  }

  /** Açılış: `opening(400, 5000)` → A 400, B 5.000 (sahipli avanslar, gerçek uçtan). */
  async opening(a: number, b: number) {
    await this.addB();
    if (a > 0) await this.credit(this.a, a);
    if (b > 0) await this.credit(this.b, b);
  }

  /** Eski satır: doğrudan yazılır, dosya bakiyesi birlikte oynar. `owner` yoksa sahibi belirsizdir. */
  async legacy(amount: number, owner: string | null = null, data: Row = {}): Promise<string> {
    const balance = await this.db.caseBalance.update({ where: { caseId: this.w.caseId }, data: { balance: { increment: amount } } });
    const row = await this.db.balanceLedger.create({
      data: {
        tenantId: this.w.tenantId, caseBalanceId: balance.id, type: amount < 0 ? 'DEBIT' : 'CREDIT', amount: new Prisma.Decimal(amount),
        currency: this.currency, source: 'manual', ...data,
      } as never,
    });
    if (owner) {
      await this.db.balanceLedgerOwner.create({
        data: { tenantId: this.w.tenantId, balanceLedgerId: row.id, clientId: owner, basis: 'SELECTED', createdById: this.w.adminId },
      });
    }
    return row.id;
  }

  /** Belgeli sahip ataması / düzeltmesinin talebi; `extra` gövdeye eklenir / üzerine yazar. */
  async requestOwner(ledgerId: string, clientId: string, extra: Row = {}, actor = this.w.adminId) {
    return this.http.post(actor, `/cases/${this.w.caseId}/balance/ledger/${ledgerId}/owner`, {
      clientId, reason: 'Sentetik gerekçe', documentRef: extra.documentRef ?? await this.evidence(), ...extra,
    });
  }

  /** Atama uçtan uca: talep + ikinci kişinin onayı. Reddedilen adımın yanıtını döner. */
  async assign(ledgerId: string, clientId: string, supersedesId?: string, extra: Row = {}): Promise<{ status: number; body: Row }> {
    const requested = await this.requestOwner(ledgerId, clientId, { ...(supersedesId ? { supersedesId } : {}), ...extra });
    if (requested.status !== 201) return requested;
    expect(requested.body.status).toBe('PENDING_APPROVAL');
    return this.approve(requested.body.officeApprovalRequestId);
  }

  /** A'nın masraf talebine gerçek ödeme (avansına girer); ödeme kimliğini döner. */
  async payA(amount: number): Promise<string> {
    const res = await this.http.post(this.w.adminId, `/expense-requests/${this.w.expenseRequestId}/payment`, {
      amount, paymentDate: '2026-02-01T10:00:00.000Z', method: 'BANK_TRANSFER', idempotencyKey: `k20-${randomUUID()}`,
    });
    expect([res.status, res.body.code]).toEqual([201, undefined]);
    return (await this.db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: this.w.expenseRequestId }, orderBy: { createdAt: 'desc' } })).id;
  }

  /** Belgesiz, tek kişilik düzeltme isteği; owner kararı 27.12.2026 (soru 80) gereği hiçbir durumda yazmaz (yanıtı denetlemez). */
  reversePayment(paymentId: string) {
    return this.http.post(this.w.adminId, `/expense-requests/${this.w.expenseRequestId}/payments/${paymentId}/reverse`, { reason: 'Sentetik düzeltme gerekçesi' });
  }

  private approver?: { tenantId: string; id: string };

  /** Talep edenden farklı, kimliği kanıtlı ikinci onaycı; her dünyada bir kez kurulur. */
  async secondPartner(): Promise<string> {
    if (this.approver?.tenantId !== this.w.tenantId) {
      this.approver = { tenantId: this.w.tenantId, id: await createWorldPartner(this.db, this.w, 'ikinci') };
      if (this.finance === 'approval') {
        await this.grantFinance(this.approver.id);
        await appointSecondFinanceApprover(this.db, this.w.tenantId, this.approver.id);
      }
    }
    return this.approver.id;
  }

  /** Dosyaya kayıtlı sentetik evrak. */
  async evidence(title = 'Sentetik dekont', caseId = this.w.caseId): Promise<string> {
    return (await this.db.caseDocument.create({ data: { caseId, documentType: 'OTHER', title } })).id;
  }

  /** Ödeme düzeltmesinin talebi: belge verilir, kayıt yazılmaz. */
  requestCorrection(paymentId: string, documentId: string, actor = this.w.adminId, requestId = this.w.expenseRequestId) {
    return this.http.post(actor, `/expense-requests/${requestId}/payments/${paymentId}/reverse`, { reason: 'Sentetik düzeltme gerekçesi', documentId });
  }

  async approve(approvalId: string, actor?: string) {
    return this.http.post(actor ?? await this.secondPartner(), `/office-approvals/${approvalId}/approve`, {});
  }

  /** Bekleyen düzeltme talebini açar, onay kaydının kimliğini döner; yarış testleri yalnız onayı yarıştırır. */
  async pendingCorrection(paymentId: string, requestId?: string): Promise<string> {
    const requested = await this.requestCorrection(paymentId, await this.evidence(), this.w.adminId, requestId);
    expect([requested.status, requested.body.status]).toEqual([201, 'PENDING_APPROVAL']);
    return requested.body.officeApprovalRequestId;
  }

  /** Belgeli düzeltmeyi uçtan uca yürütür: talep + ikinci kişinin onayı. */
  async correctPayment(paymentId: string, requestId?: string): Promise<{ status: number; body: Row }> {
    const approved = await this.approve(await this.pendingCorrection(paymentId, requestId));
    expect([approved.status, approved.body.message]).toEqual([201, undefined]);
    return approved;
  }

  /** B lehine dağıtım avans mahsubu: gerçek kesinleştirme ucu; defter satırı doğar, dosya bakiyesi artmaz (karar 68). */
  async postOffsetForB(amount: number) {
    if (this.finance === 'approval') await this.secondPartner(); // soru 51-B: kesinleştirme ikinci mali yetkili ister
    const id = await seedApprovedReimbursement(this.db, this.w, 100, amount);
    await this.db.collectionDisposition.update({ where: { id }, data: { beneficiaryScope: 'CASE_CREDITOR_CLUSTER', caseClientId: null } });
    await this.db.collectionDispositionLine.updateMany({ where: { dispositionId: id, type: 'OFFSET_CLIENT_ADVANCE' }, data: { caseClientId: this.linkB } });
    const res = await this.http.post(this.w.adminId, `/collection-dispositions/${id}/post`, {});
    expect([res.status, res.body.code]).toEqual([201, undefined]);
  }

  /** Dosyayı gören, bütün masraflarını göremeyen ortak (ADMIN hesabı); yalnız masraf görünüm bayrağı açıkken kısıtlıdır. */
  async restrictedPartner(): Promise<string> {
    const userId = await createWorldUser(this.db, this.w, 'kisitli', 'ADMIN');
    await this.db.lawyer.create({ data: { tenantId: this.w.tenantId, userId, name: 'Synthetic', surname: 'kisitli', lawyerRank: 'PARTNER' } });
    await this.db.permissionGrant.create({ data: { tenantId: this.w.tenantId, subjectUserId: userId, permissionKey: CASE_VIEW_ALL_KEY, effect: 'ALLOW', scope: 'GLOBAL' } });
    if (this.finance !== 'none') await this.grantFinance(userId); // ölçülen kısıt masraf görünümüdür, mali izin değil
    return userId;
  }

  /** Onay yetkisi ve kimliği tam, yalnız masraf görünümü kısıtlı onaycı. */
  async restrictedApprover(): Promise<string> {
    const userId = await this.restrictedPartner();
    await this.db.lawyer.updateMany({ where: { userId }, data: { tckn: syntheticTckn(77) } });
    if (this.finance === 'approval') await appointSecondFinanceApprover(this.db, this.w.tenantId, userId); // `secondPartner` sonradan kurulursa hak ona geçer
    return userId;
  }

  /** Büro geneli görünüm izni (dosya ya da masraf). */
  async grantView(userId: string, permissionKey: string): Promise<void> {
    await this.db.permissionGrant.create({ data: { tenantId: this.w.tenantId, subjectUserId: userId, permissionKey, effect: 'ALLOW', scope: 'GLOBAL' } });
  }

  /** Soru 51 (B): yetkili hesap mali yetki sahibi, `secondPartner` ikinci mali yetkili olur. Hak adları kısıtlı profil bayrağını erken okutmamak için yazılıdır. */
  async appointFinanceApprovers(): Promise<void> {
    const { tenantId, adminId } = this.w;
    if (!(await this.db.permissionGrant.count({ where: { tenantId, permissionKey: 'office.client_finance.manage' } }))) await this.grantView(adminId, 'office.client_finance.manage');
    await this.grantView(await this.secondPartner(), 'office.finance.second_approver');
  }

  async dropSecondFinanceApprover(): Promise<void> {
    await this.db.permissionGrant.deleteMany({ where: { tenantId: this.w.tenantId, permissionKey: 'office.finance.second_approver' } });
  }

  /** İkinci mali yetkili yokken onay kapalıdır; belirlenince aynı onay geçer. */
  async approveOnceAppointed(approvalId: string, actor: string): Promise<void> {
    await this.dropSecondFinanceApprover();
    const closed = await this.approve(approvalId, actor);
    expect([closed.status, closed.body.code]).toEqual([409, 'SECOND_FINANCE_APPROVER_MISSING']);
    await this.appointFinanceApprovers();
    expect((await this.approve(approvalId, actor)).status).toBe(201);
  }

  async fileBalance(): Promise<number> {
    return Number((await this.db.caseBalance.findUniqueOrThrow({ where: { caseId: this.w.caseId } })).balance);
  }

  /** Reddin değiştirmemesi gereken her şey: hesap, defter, sahip kaydı, yevmiye, bildirim. */
  async snapshot() {
    const where = { tenantId: this.w.tenantId };
    const orderBy = { id: 'asc' } as const;
    return JSON.parse(JSON.stringify({
      account: await this.db.caseBalance.findUniqueOrThrow({ where: { caseId: this.w.caseId } }),
      ledger: await this.db.balanceLedger.findMany({ where, orderBy }),
      owners: await this.db.balanceLedgerOwner.findMany({ where, orderBy }),
      journals: await this.db.accountingJournalEntry.findMany({ where, orderBy, include: { lines: { orderBy } } }),
      notifications: await this.db.clientNotification.findMany({ where, orderBy }),
    }));
  }

  /** Müvekkil gider sınırı reddi: 400 + kod, hiçbir kayıt değişmez. Gövdeyi döner. */
  async expectClientRefused(path: SpendPath, clientId: string, amount: number, key?: string): Promise<Row> {
    const before = await this.snapshot();
    const res = await this.write(path, clientId, amount, { key });
    expect([path, res.status, res.body.code]).toEqual([path, 400, CLIENT_REFUSED]);
    expect(await this.snapshot()).toEqual(before);
    return res.body;
  }

  async expectSpent(path: SpendPath, clientId: string | undefined, amount: number, key?: string): Promise<Row> {
    const before = await this.fileBalance();
    const res = await this.write(path, clientId, amount, { key });
    expect([path, res.status, res.body.message]).toEqual([path, 201, undefined]);
    expect(await this.fileBalance()).toBeCloseTo(before - amount, 2);
    return res.body;
  }

  /** Dosya ekstresinde müvekkilin avans etkisi: kapanış − (A için dünyanın 5.000 ödenecek payı). */
  async statementAdvance(clientId: string): Promise<number> {
    const day = 86_400_000;
    const res = await this.http.post(this.w.adminId, `/client-statements/case/${this.w.caseId}`, {
      periodStart: new Date(Date.now() - 30 * day).toISOString(), periodEnd: new Date(Date.now() + day).toISOString(), clientId,
    });
    expect([res.status, res.body.code]).toEqual([201, undefined]);
    return Number(res.body.closingBalance) - (clientId === this.a ? 5000 : 0);
  }

  /** Avans hareketleri ekranının gösterdiği kullanılabilir tutarlar (müvekkil → tutar). */
  async shownAdvances(): Promise<Record<string, string | undefined>> {
    const res = await this.http.get(this.w.adminId, `/cases/${this.w.caseId}/balance/ownership`);
    expect(res.status).toBe(200);
    return Object.fromEntries(res.body.clients.map((client: Row) => [client.id, client.availableAdvance]));
  }
}

/** Uygulamayı ve her test için taze dünyayı kurar; `describeAdvanceDb` gövdesinde BİR kez çağrılır. */
export function useAdvanceLimitWorld(finance: AdvanceFinance = 'none'): AdvanceLimitWorld {
  const world = new AdvanceLimitWorld(finance);
  beforeAll(async () => {
    world.db = new PrismaClient({ datasources: { db: { url } } });
    await world.db.$connect();
    world.app = await buildScopeApp(() => world.db, [ExpenseRequestModule, ClientSettlementModule, ClientStatementModule, CaseBalanceModule, ClientApprovalModule]);
  });
  afterAll(async () => {
    await world.app?.close();
    await world.db?.$disconnect();
  });
  beforeEach(() => world.reset());
  afterEach(async () => {
    await world.clean();
    world.w = undefined as never;
  });
  return world;
}

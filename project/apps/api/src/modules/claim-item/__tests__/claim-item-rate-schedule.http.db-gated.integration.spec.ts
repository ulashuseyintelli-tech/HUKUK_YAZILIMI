import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { OfficeApprovalExecutionStatus, OfficeApprovalStatus, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { InterestEngineModule } from '../../interest-engine/interest-engine.module';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { ClaimItemModule } from '../claim-item.module';

/**
 * R06 faiz MOTOR — alacağa bağlı oran çizelgesi ve ödeme çevrimi: GERÇEK HTTP (PUT /claim-items/:id) + yazma kapısı + iki kişi
 * onayı + PostgreSQL. Onaysız yazılmaz; geçersiz ya da başka dosyaya ait kayıt talep bile oluşturmaz. Tutarlar sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('CLAIM-ITEM-RATE-SCHEDULE DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

const PRODUCTION_VALIDATION_OPTIONS = { whitelist: true, forbidNonWhitelisted: true, transform: true } as const;

/** JwtStrategy → validateUser sözleşmesi: req.user DB'den okunan tam User satırı; pasif kullanıcı reddedilir. */
class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) }, include: { tenant: true } });
    if (!user || !user.isActive) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

describeWithDisposableDb('ClaimItem oran çizelgesi / ödeme çevrimi — HTTP + onay (PostgreSQL)', () => {
  jest.setTimeout(60_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  let approvals: OfficeApprovalService;
  const tenantIds = new Set<string>();
  const officeIds = new Set<string>();

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), ErrorLogModule, InterestEngineModule, ClaimItemModule],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(new DbUserIdentityGuard(() => prisma))
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(PRODUCTION_VALIDATION_OPTIONS));
    await app.init();
    approvals = app.get(OfficeApprovalService);
  });

  afterAll(async () => {
    await app?.close();
    await prisma.rateSchedule.deleteMany({ where: { tenantId: { in: [...officeIds] } } }).catch(() => undefined);
    for (const tenantId of tenantIds) {
      await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  type Fixture = Awaited<ReturnType<typeof fixture>>;

  async function fixture(label: string, itemSeed: Record<string, unknown> = {}) {
    const suffix = randomUUID().slice(0, 8);
    const tenantId = `test-ci-rs-${label}-${suffix}`;
    tenantIds.add(tenantId);
    await prisma.tenant.create({ data: { id: tenantId, name: `CI RS ${label}`, slug: tenantId } });
    const office = await prisma.office.create({ data: { tenantId, name: `CI RS office ${label}` } });
    const requesterUser = await prisma.user.create({
      data: { tenantId, email: `rs-req-${suffix}@example.test`, name: 'Req', surname: 'Lawyer', role: 'USER' },
    });
    const requesterLawyer = await prisma.lawyer.create({
      data: { tenantId, officeId: office.id, userId: requesterUser.id, name: 'Req', surname: 'Lawyer', lawyerRank: 'LAWYER', tckn: '10000000146' },
    });
    const approverUser = await prisma.user.create({
      data: { tenantId, email: `rs-appr-${suffix}@example.test`, name: 'Appr', surname: 'Partner', role: 'ADMIN' },
    });
    await prisma.lawyer.create({
      data: { tenantId, officeId: office.id, userId: approverUser.id, name: 'Appr', surname: 'Partner', lawyerRank: 'PARTNER', tckn: '20000000046' },
    });
    // Soru 17-B ve 51-B: mali yazım müvekkil izni, onay mali yetki sahibini ve ikinci mali yetkiliyi ister; ikisi de açıkça verilir.
    const client = await prisma.client.create({ data: { tenantId, type: 'COMPANY', name: `Sentetik müvekkil ${suffix}` } as never });
    for (const id of [requesterUser.id, approverUser.id]) await grantClientFinance(prisma, tenantId, id, client.id);
    await appointFinanceManager(prisma, tenantId, requesterUser.id);
    await appointSecondFinanceApprover(prisma, tenantId, approverUser.id);
    const legalCase = await prisma.case.create({
      data: { tenantId, fileNumber: `CI-RS-${label}-${suffix}`, type: 'GENERAL_EXECUTION', currency: (itemSeed.currency as 'TRY') ?? 'USD', clientId: client.id },
    });
    await prisma.caseLawyer.create({
      data: { caseId: legalCase.id, lawyerId: requesterLawyer.id, casePermissions: { canEditFinance: true } },
    });
    const item = await prisma.claimItem.create({
      data: {
        tenantId,
        caseId: legalCase.id,
        itemType: 'PRINCIPAL',
        originalAmount: 1000,
        demandedAmount: 1000,
        amount: 1000,
        currency: 'USD',
        description: 'Sentetik döviz alacağı',
        interestAccrualStatus: 'UNKNOWN',
        liableDebtorIds: [],
        ...itemSeed,
      },
    });
    return { tenantId, caseId: legalCase.id, claimItemId: item.id, requesterUserId: requesterUser.id, approverUserId: approverUser.id };
  }

  const put = (f: Fixture, body: Record<string, unknown>, userId = f.requesterUserId, id = f.claimItemId) =>
    request(app.getHttpServer()).put(`/claim-items/${id}`).set('x-test-user-id', userId).send(body);
  const row = (id: string) => prisma.claimItem.findUniqueOrThrow({ where: { id } });
  const requests = (tenantId: string) => prisma.officeApprovalRequest.count({ where: { tenantId } });

  const bankRow = { kind: 'DOVIZ_BANKA', validFrom: '2025-01-01', validTo: '2025-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı 1' };

  const ttk = { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'FATURA', basisDate: '2025-01-05', sourceReference: 'Sentetik fatura 7' };

  async function approve(f: Fixture, body: Record<string, unknown>) {
    const res = await put(f, body);
    expect([res.status, res.body.message]).toEqual([200, undefined]);
    expect(res.body.data).toEqual(expect.objectContaining({ applied: false, approvalRequired: true }));
    const stored = await prisma.officeApprovalRequest.findUniqueOrThrow({ where: { id: res.body.data.approvalRequestId } });
    const pending = await row(f.claimItemId);
    await approvals.approve(stored.id, f.approverUserId);
    const executed = await prisma.officeApprovalRequest.findUniqueOrThrow({ where: { id: stored.id } });
    expect([executed.status, executed.executionStatus]).toEqual([OfficeApprovalStatus.APPROVED, OfficeApprovalExecutionStatus.SUCCEEDED]);
    return { intent: stored.savedIntent as any, pending, after: await row(f.claimItemId) };
  }

  it('çizelge onaydan önce yazılmaz, onayla kanonik biçimde yazılır; boş liste onayla kaldırır; önceki değer talepte kalır', async () => {
    const f = await fixture('cizelge');
    const written = await approve(f, { interestRateSchedule: [bankRow] });
    const stored = [{ ...bankRow, currency: 'USD' }];
    expect(written.pending.interestRateSchedule).toBeNull();
    expect(written.intent.proposedPatch).toEqual({ interestRateSchedule: stored });
    expect(written.after.interestRateSchedule).toEqual(stored);
    expect(Number(written.after.amount)).toBe(1000);

    const removed = await approve(f, { interestRateSchedule: [] });
    expect(removed.intent.currentSnapshot.interestRateSchedule).toEqual(stored);
    expect(removed.after.interestRateSchedule).toBeNull();
  });

  it('TTK 1530 koşulları onaydan önce yazılmaz, onayla yazılır; null onayla kaldırır; önceki değer talepte kalır', async () => {
    const f = await fixture('ttk');
    const written = await approve(f, { ttk1530Terms: ttk });
    expect(written.pending.ttk1530Terms).toBeNull();
    // Alan boşken talep görüntüsüne girmez: bu alandan önce açılmış talepler geçerli kalır
    expect('ttk1530Terms' in written.intent.currentSnapshot).toBe(false);
    expect(written.after.ttk1530Terms).toEqual(ttk);
    const removed = await approve(f, { ttk1530Terms: null });
    expect(removed.intent.currentSnapshot.ttk1530Terms).toEqual(ttk);
    expect(removed.after.ttk1530Terms).toBeNull();
  });

  describe('S23: iki faiz hesabı ve gerekçeli seçim', () => {
    const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
    const contract = { currency: 'TRY', interestAccrualStatus: 'ACCRUES', interestTypeCode: 'CONTRACTUAL', interestRate: 60, interestStartDate: day('2025-01-01'), interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE' };
    const reasoned = { reason: 'Sentetik seçim gerekçesi', sourceReference: 'Sözleşme m.7' };
    const read = (f: Fixture, userId = f.requesterUserId) =>
      request(app.getHttpServer()).get(`/claim-items/${f.claimItemId}/interest-alternatives?asOfDate=2025-07-01`).set('x-test-user-id', userId);
    const legalRate = async (tenantId: string) => {
      const office = await prisma.office.findFirstOrThrow({ where: { tenantId } });
      officeIds.add(office.id);
      await sentetikOranYaz(prisma, {
        data: {
          ...SENTETIK_DOGRULAMA, tenantId: office.id, interestType: 'LEGAL_3095', annualRate: '0.240000', validFrom: day('2024-06-01'), validTo: SENTETIK_ORAN_SONU,
          source: 'MANUAL', sourceRef: 'sentetik test oranı', versionHash: `secim-${randomUUID()}`,
        },
      });
    };

    it.each([false, true])('faiz takip gününden, önceki dönem işlemiş faiz kalemiyle istenmişse sınır kaydın başladığı günün oranıyla ölçülür (iki taraf tacir: %s)', async (bothMerchants) => {
      const f = await fixture(`islemis-${bothMerchants}`, { ...contract, amount: 177_777.43, originalAmount: 177_777.43, demandedAmount: 177_777.43, interestRate: 20, interestStartDate: day('2025-06-01'), interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' });
      await prisma.case.update({ where: { id: f.caseId }, data: { caseDate: day('2025-06-01') } });
      await legalRate(f.tenantId);
      const office = await prisma.office.findFirstOrThrow({ where: { tenantId: f.tenantId } });
      await sentetikOranYaz(prisma, {
        data: {
          ...SENTETIK_DOGRULAMA, tenantId: office.id, interestType: 'LEGAL_3095', annualRate: '0.090000', validFrom: day('2006-01-01'), validTo: day('2024-05-31'),
          source: 'MANUAL', sourceRef: 'sentetik test oranı', versionHash: `islemis-${randomUUID()}`,
        },
      });
      expect((await read(f)).body.data).toMatchObject({ kind: null, alternatives: [] });
      await prisma.claimItem.create({
        data: {
          tenantId: f.tenantId, caseId: f.caseId, itemType: 'INTEREST', originalAmount: 50_111.43, demandedAmount: 50_111.43, amount: 50_111.43, currency: 'TRY', liableDebtorIds: [],
          interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik', noInterestConfirmedById: f.requesterUserId, noInterestConfirmedAt: new Date(), interestStartDate: day('2023-03-17'), interestEndDate: day('2025-06-01'),
        },
      });
      const got = await read(f);
      expect(got.body.data.alternatives.map((a: any) => a.ratePercent)).toEqual([20, 13.5, 18]);
      // 177.777,43 × 30 / 365 × oran
      expect(got.body.data.alternatives.map((a: any) => a.interest)).toEqual([2_922.37, 1_972.6, 2_630.13]);

      const first = await approve(f, { interestChoice: { ...reasoned, chosen: 'SINIR_ORANI', bothMerchants, rateKind: 'AKDI' } });
      // S23-A: işlemiş faiz kaydı iptal edilince ölçü günü değişir; sınır emrediciyse hesap yeni seçime kadar durur
      const skipped = async () => (await app.get(CaseBalanceService).computeCaseBalance(f.tenantId, f.caseId, '2025-07-01')).currencyResults[0].skippedReason ?? null;
      expect([Number(first.after.interestRate), await skipped()]).toEqual([13.5, null]);
      await prisma.claimItem.updateMany({ where: { caseId: f.caseId, itemType: 'INTEREST' }, data: { status: 'CANCELLED' } });
      expect(await skipped()).toBe(bothMerchants ? null : 'INTEREST_UNRESOLVED');
      if (!bothMerchants) {
        // Sözleşmedeki asıl oran (%20) önceki sınır seçimiyle kaybolmaz; yeni sınırın (%36) içinde olduğundan seçilebilir
        expect((await read(f)).body.data).toMatchObject({ contractRateUnknown: false, alternatives: [{ code: 'YAZILI_ORAN', ratePercent: 20, interest: 2_922.37 }, { code: 'KAYITLI_ORAN', ratePercent: 13.5, interest: 1_972.6 }], difference: 949.77 });
        const renewed = await approve(f, { interestChoice: { ...reasoned, chosen: 'YAZILI_ORAN', bothMerchants, rateKind: 'AKDI' } });
        expect(renewed.after.interestChoice).toMatchObject({ measuredOn: '2025-06-01', legalRatePercent: 24, contractRatePercent: 20 });
        expect([Number(renewed.after.interestRate), await skipped()]).toEqual([20, null]);
      }
      await prisma.claimItem.updateMany({ where: { caseId: f.caseId, itemType: 'INTEREST' }, data: { status: 'ACTIVE' } });
      await prisma.claimItem.update({ where: { id: f.claimItemId }, data: { interestRate: 20 } });

      // DOG-1: sınır seçildikten sonra kaydın gününde başlayan ikinci alacak eklenmesi yazılı sınırı gevşetmez
      const chosen = await approve(f, { interestChoice: { ...reasoned, chosen: 'SINIR_ORANI', bothMerchants, rateKind: 'AKDI' } });
      expect(Number(chosen.after.interestRate)).toBe(13.5);
      await prisma.claimItem.create({
        data: {
          tenantId: f.tenantId, caseId: f.caseId, itemType: 'PRINCIPAL', originalAmount: 100.43, demandedAmount: 100.43, amount: 100.43, currency: 'TRY', liableDebtorIds: [],
          interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDate: day('2023-03-17'), interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE',
        },
      });
      if (bothMerchants) {
        // KAP-1: ticari iş beyanında sınır uygulanmaz; yazılan artış hesaplanır, sınır aşılırsa istenen yeni seçim yapılabilir
        const totals = async () => {
          const got = (await app.get(CaseBalanceService).computeCaseBalance(f.tenantId, f.caseId, '2025-07-01')).currencyResults[0];
          return [got.skippedReason ?? null, got.result?.totalInterest ?? null];
        };
        // Yalnız bu kalemin faizi artar: 177.777,43 × 30 / 365 × (%20 − %13,5) = 2.922,37 − 1.972,60
        const before = (await totals())[1] as number;
        expect(Number((await approve(f, { interestRate: 20 })).after.interestRate)).toBe(20);
        const [skipped, after] = await totals();
        expect([skipped, Math.round(((after as number) - before) * 100) / 100]).toEqual([null, 949.77]);
        expect((await read(f)).body.data).toMatchObject({ kind: null, reason: expect.stringContaining('sınırlarını aşmıyor') });
        await approve(f, { interestRate: 40 });
        expect(await totals()).toEqual(['INTEREST_UNRESOLVED', null]);
        // Oran seçimden sonra değiştiğinden asıl oranı avukat bildirir; bildirim hem okumada hem talepte geçer
        expect((await read(f)).body.data).toMatchObject({ contractRateUnknown: true, earlierRatePercents: [20] });
        const stated = await request(app.getHttpServer()).get(`/claim-items/${f.claimItemId}/interest-alternatives?asOfDate=2025-07-01&contractRatePercent=40`).set('x-test-user-id', f.requesterUserId);
        expect(stated.body.data).toMatchObject({ contractRateUnknown: false, alternatives: [{ code: 'YAZILI_ORAN', ratePercent: 40 }, { code: 'SINIR_ORANI', ratePercent: 36 }] });
        const corrected = await approve(f, { interestChoice: { ...reasoned, chosen: 'YAZILI_ORAN', bothMerchants: true, rateKind: 'AKDI', contractRatePercent: 40 } });
        expect(corrected.after.interestChoice).toMatchObject({ contractRatePercent: 40, earlierRatePercents: [20] });
        expect((await totals())[0]).toBeNull();
        return;
      }
      const opened = await requests(f.tenantId);
      for (const interestRate of [20, 36]) {
        const raised = await put(f, { interestRate });
        expect([interestRate, raised.status, raised.body.code]).toEqual([interestRate, 400, 'EMREDICI_SINIR_ASILAMAZ']);
      }
      expect([await requests(f.tenantId), Number((await row(f.claimItemId)).interestRate)]).toEqual([opened, 13.5]);
      expect(Number((await approve(f, { interestRate: 12 })).after.interestRate)).toBe(12);
    });

    /** Ticari olmayan işte %48 seçilir; sonra işlemiş faiz kaydının gününde başlayan ikinci alacak eklenir ve ölçü belirsizleşir. */
    async function undecided(label: string, extra: Record<string, unknown> = {}) {
      const f = await fixture(label, { ...contract, amount: 177_777.43, originalAmount: 177_777.43, demandedAmount: 177_777.43, interestRate: 100, interestStartDate: day('2025-06-01'), ...extra });
      await prisma.case.update({ where: { id: f.caseId }, data: { caseDate: day('2025-06-01') } });
      const office = await prisma.office.findFirstOrThrow({ where: { tenantId: f.tenantId } });
      officeIds.add(office.id);
      for (const [annualRate, validFrom, validTo] of [['0.240000', day('2024-06-01'), day('2025-04-30')], ['0.294000', day('2025-05-01'), SENTETIK_ORAN_SONU]] as const) {
        await sentetikOranYaz(prisma, {
          data: { ...SENTETIK_DOGRULAMA, tenantId: office.id, interestType: 'LEGAL_3095', annualRate, validFrom, validTo, source: 'MANUAL', sourceRef: 'sentetik test oranı', versionHash: `belirsiz-${randomUUID()}` },
        });
      }
      const started = { tenantId: f.tenantId, caseId: f.caseId, currency: 'TRY' as const, liableDebtorIds: [], interestStartDate: day('2025-02-01') };
      await prisma.claimItem.create({
        data: {
          ...started, itemType: 'INTEREST', originalAmount: 50_111.43, demandedAmount: 50_111.43, amount: 50_111.43, interestEndDate: day('2025-06-01'),
          interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik', noInterestConfirmedById: f.requesterUserId, noInterestConfirmedAt: new Date(),
        },
      });
      const choice = { ...reasoned, chosen: 'SINIR_ORANI', bothMerchants: false, rateKind: 'TEMERRUT' };
      const first = await approve(f, { interestChoice: choice });
      await prisma.claimItem.create({
        data: { ...started, itemType: 'PRINCIPAL', originalAmount: 100.43, demandedAmount: 100.43, amount: 100.43, interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE' },
      });
      return { f, first, choice };
    }

    it('ölçü günü ikinci alacakla belirsizleşince denetlenen oranı aşan seçenek ne sunulur ne kabul edilir; gün yazılınca seçim açılır', async () => {
      const { f, first, choice } = await undecided('belirsiz', { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' });
      expect([Number(first.after.interestRate), first.after.interestChoice]).toEqual([48, expect.objectContaining({ measuredOn: '2025-02-01', legalRatePercent: 24, contractRatePercent: 100 })]);

      expect((await read(f)).body.data).toMatchObject({ kind: null, alternatives: [], reason: expect.stringContaining('01.02.2025 gününde başlayan') });
      const opened = await requests(f.tenantId);
      for (const body of [
        { interestRate: 58.8 }, { interestChoice: choice }, { interestChoice: { ...choice, rateKind: 'AKDI' } },
        { interestChoice: { ...choice, chosen: 'YAZILI_ORAN' } }, { interestChoice: { ...choice, contractRatePercent: 58.8, chosen: 'YAZILI_ORAN' } },
      ]) {
        const raised = await put(f, body);
        expect([raised.status, raised.body.code]).toEqual([400, 'EMREDICI_SINIR_ASILAMAZ']);
      }
      expect([await requests(f.tenantId), Number((await row(f.claimItemId)).interestRate)]).toEqual([opened, 48]);

      // Faizin gerçekten başladığı gün yazılınca ölçü kesinleşir; %24 kanuni oranla sınır %36 / %48'dir
      await prisma.claimItem.update({ where: { id: f.claimItemId }, data: { interestStartDate: day('2025-02-01'), interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE' } });
      expect((await read(f)).body.data.alternatives.map((a: any) => a.ratePercent)).toEqual([100, 36, 48]);
      const over = await put(f, { interestChoice: { ...choice, chosen: 'YAZILI_ORAN' } });
      expect([over.status, over.body.code]).toEqual([400, 'EMREDICI_SINIR_ASILAMAZ']);
      const renewed = await approve(f, { interestChoice: choice });
      expect([Number(renewed.after.interestRate), renewed.after.interestChoice]).toEqual([48, expect.objectContaining({ measuredOn: '2025-02-01', contractRatePercent: 100 })]);
    });

    it('faiz başlangıcı zaten doğruysa ret gerçeğe aykırı gün yazmaya yönlendirmez; oran elle düşürülebilir, hesap sürer', async () => {
      const { f, choice } = await undecided('dogru-gun');
      const advice = 'kalemde zaten yazılıysa o günü değiştirmeyin';
      expect((await read(f)).body.data).toMatchObject({ kind: null, alternatives: [], reason: expect.stringContaining(advice) });
      const opened = await requests(f.tenantId);
      for (const chosen of ['YAZILI_ORAN', 'KAYITLI_ORAN', 'SINIR_ORANI']) {
        const refused = await put(f, { interestChoice: { ...choice, chosen, bothMerchants: true } });
        expect([refused.status, refused.body.code, refused.body.message]).toEqual([400, 'EMREDICI_SINIR_ASILAMAZ', expect.stringContaining(advice)]);
        expect(refused.body.message).toContain('ticari iş beyanı ölçü kesinleşene kadar değiştirilemez');
      }
      const raised = await put(f, { interestRate: 58.8 });
      expect([raised.status, raised.body.message]).toEqual([400, expect.stringContaining(advice)]);
      expect(await requests(f.tenantId)).toBe(opened);

      // Metnin söylediği iki yol gerçekten açıktır
      const total = async () => (await app.get(CaseBalanceService).computeCaseBalance(f.tenantId, f.caseId, '2025-07-01')).currencyResults[0].result?.totalInterest ?? null;
      const before = await total();
      expect(before).not.toBeNull();
      const lowered = await approve(f, { interestRate: 40 });
      expect([Number(lowered.after.interestRate), lowered.after.interestStartDate]).toEqual([40, day('2025-06-01')]);
      expect(await total()).toBeLessThan(before as number);
    });

    /** İstek kabul edilirse ikinci kişi onaylar; edilmezse ret kodu döner ve kalem değişmez. */
    const attempt = async (f: Fixture, body: Record<string, unknown>) => {
      const before = await row(f.claimItemId);
      const res = await put(f, body);
      if (res.status !== 200) {
        expect(await row(f.claimItemId)).toEqual(before);
        return res.body.code ?? res.body.message;
      }
      await approvals.approve(res.body.data.approvalRequestId, f.approverUserId);
      return 'YAZILDI';
    };
    const interestOf = async (f: Fixture) => {
      const got = (await app.get(CaseBalanceService).computeCaseBalance(f.tenantId, f.caseId, '2025-07-01')).currencyResults[0];
      return got.skippedReason ?? Math.round((got.result?.segments ?? []).filter((s) => s.claimBucketId === f.claimItemId).reduce((sum, s) => sum + s.segmentInterest, 0) * 100) / 100;
    };
    const toTtk = { interestTypeCode: 'TTK_1530', ttk1530Terms: ttk };
    const back = (interestRate: number) => ({ interestTypeCode: 'CONTRACTUAL', interestRate, ttk1530Terms: null });
    const refusal = 'EMREDICI_SINIR_ASILAMAZ';

    it.each(['kesin', 'belirsiz'])('ölçü %s: TTK 1530 seçimiyle dolaşılıp dönülünce de denetlenen sınırı aşan oran yazılamaz; yazılmışsa işletilmez', async (measure) => {
      let f: Fixture;
      if (measure === 'belirsiz') ({ f } = await undecided('ttk-dolambac', { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' }));
      else {
        f = await fixture('ttk-kesin', { ...contract, amount: 177_777.43, originalAmount: 177_777.43, demandedAmount: 177_777.43, interestRate: 100 });
        await legalRate(f.tenantId);
        await approve(f, { interestChoice: { ...reasoned, chosen: 'SINIR_ORANI', bothMerchants: false, rateKind: 'TEMERRUT' } });
      }
      const before = await interestOf(f);
      // 177.777,43 × 181 / 365 × %48 · 177.777,43 × 30 / 365 × %48
      expect(before).toBe(measure === 'kesin' ? 42_315.9 : 7_013.68);
      const log: unknown[] = [];
      for (const body of [toTtk, { interestChoice: { ...reasoned, chosen: 'AVANS' } }, back(100), { interestChoice: { ...reasoned, chosen: 'TTK_1530' } }, back(100), back(58.8), back(48)]) log.push(await attempt(f, body));
      expect(log).toEqual(['YAZILDI', 'YAZILDI', refusal, 'YAZILDI', refusal, refusal, 'YAZILDI']);
      const saved = await row(f.claimItemId);
      expect([Number(saved.interestRate), saved.interestChoice]).toEqual([48, expect.objectContaining({ kind: 'TTK1530_AVANS', limitChoice: expect.objectContaining({ kind: 'TBK_SINIR', bothMerchants: false, maxRatePercent: 48 }) })]);
      expect(await interestOf(f)).toBe(before);
      await prisma.claimItem.update({ where: { id: f.claimItemId }, data: { interestRate: 100 } });
      expect(await interestOf(f)).toBe('INTEREST_UNRESOLVED');
    });

    it('ölçü belirsizken çizelgenin satırı başka faiz türü altında ya da üç adımda yükseltilemez; kayda girmişse hesap durur', async () => {
      const line = (kind: string, annualRatePercent: number, validFrom: string, validTo: string | null) => ({ kind, validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik m.7' });
      const rows = (akdi: number, temerrut: number) => [line('AKDI', akdi, '2025-02-01', '2025-06-10'), line('TEMERRUT', temerrut, '2025-06-11', null)];
      const { f, first } = await undecided('cizelge-dolambac', { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE', interestRateSchedule: rows(100, 100).map((r) => ({ ...r, currency: 'TRY' })) });
      expect((first.after.interestRateSchedule as any[]).map((r) => r.annualRatePercent)).toEqual([36, 48]);
      const before = await interestOf(f);
      const log: unknown[] = [];
      for (const body of [
        { interestRateSchedule: rows(44.1, 48) },
        { interestTypeCode: 'LEGAL_3095', interestRateSchedule: rows(48, 48) },
        { interestTypeCode: 'LEGAL_3095' },
        { interestRateSchedule: rows(48, 48) },
        { interestTypeCode: 'CONTRACTUAL', interestRate: 48, interestRateSchedule: rows(44.1, 58.8) },
        { interestTypeCode: 'CONTRACTUAL', interestRate: 48 },
      ]) log.push(await attempt(f, body));
      expect(log).toEqual([refusal, refusal, 'YAZILDI', refusal, refusal, 'YAZILDI']);
      expect(await interestOf(f)).toBe(before);
      await prisma.claimItem.update({ where: { id: f.claimItemId }, data: { interestRateSchedule: rows(44.1, 58.8).map((r) => ({ ...r, currency: 'TRY' })) } });
      expect(await interestOf(f)).toBe('INTEREST_UNRESOLVED');
    });

    describe('sınır sonradan düşerse: işlemeyen sözleşme satırı kanuni / avans faizli kalemi durdurmaz', () => {
      const line = (kind: string, annualRatePercent: number, validFrom: string, validTo: string | null) => ({ kind, validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik m.7' });
      const rows = (akdi: number, temerrut: number) => [line('AKDI', akdi, '2025-01-01', '2025-06-10'), line('TEMERRUT', temerrut, '2025-06-11', null)];
      // 177.777,43 × 181 / 365 × %24
      const LEGAL_INTEREST = 21_157.95;
      /** Ölçü günü kesin; kanuni oran %24, 31.05.2024'e kadar %9. Seçim çizelgeyi %36 / %48'e indirir. */
      async function lowered(label: string) {
        const f = await fixture(label, { ...contract, amount: 177_777.43, originalAmount: 177_777.43, demandedAmount: 177_777.43, interestRate: 100, interestRateSchedule: rows(100, 100).map((r) => ({ ...r, currency: 'TRY' })) });
        await legalRate(f.tenantId);
        await prisma.case.update({ where: { id: f.caseId }, data: { caseDate: day('2025-01-01') } });
        const office = await prisma.office.findFirstOrThrow({ where: { tenantId: f.tenantId } });
        await sentetikOranYaz(prisma, {
          data: { ...SENTETIK_DOGRULAMA, tenantId: office.id, interestType: 'LEGAL_3095', annualRate: '0.090000', validFrom: day('2020-01-01'), validTo: day('2024-05-31'), source: 'MANUAL', sourceRef: 'sentetik test oranı', versionHash: `dusen-${randomUUID()}` },
        });
        const first = await approve(f, { interestChoice: { ...reasoned, chosen: 'SINIR_ORANI', bothMerchants: false } });
        expect((first.after.interestRateSchedule as any[]).map((r) => r.annualRatePercent)).toEqual([36, 48]);
        return f;
      }
      /** 01.05.2024 başlangıçlı işlemiş faiz kaydı: ölçü günü %9 kanuni oranlı güne, sınır %13,5 / %18'e iner. */
      const earlierInterest = (f: Fixture) => prisma.claimItem.create({
        data: {
          tenantId: f.tenantId, caseId: f.caseId, currency: 'TRY', liableDebtorIds: [], itemType: 'INTEREST', originalAmount: 5_011.43, demandedAmount: 5_011.43, amount: 5_011.43, interestStartDate: day('2024-05-01'), interestEndDate: day('2025-01-01'),
          interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik', noInterestConfirmedById: f.requesterUserId, noInterestConfirmedAt: new Date(),
        },
      });

      it('kanuni faizli kalemin hesabı sürer; satır yükseltilemez, sözleşme faizine o satırlarla dönülemez', async () => {
        const f = await lowered('dusen-sinir');
        expect([await attempt(f, { interestTypeCode: 'LEGAL_3095' }), await interestOf(f)]).toEqual(['YAZILDI', LEGAL_INTEREST]);
        await earlierInterest(f);
        expect(await interestOf(f)).toBe(LEGAL_INTEREST);
        const log: unknown[] = [];
        for (const body of [{ interestRateSchedule: rows(40, 48) }, { interestRateSchedule: rows(36, 48).slice(0, 1) }, { interestTypeCode: 'CONTRACTUAL', interestRate: 48 }]) log.push(await attempt(f, body));
        expect([log, await interestOf(f)]).toEqual([[refusal, refusal, refusal], LEGAL_INTEREST]);
        // Temerrüt satırı başka yoldan silinirse akdi satır işlemeye başlar ve hesap durur
        await prisma.claimItem.update({ where: { id: f.claimItemId }, data: { interestRateSchedule: rows(36, 48).slice(0, 1).map((r) => ({ ...r, currency: 'TRY' })) } });
        expect(await interestOf(f)).toBe('INTEREST_UNRESOLVED');
      });

      it('kanuni faizli kalemde faizin başlangıç günü düzeltilebilir', async () => {
        const f = await lowered('dusen-gun');
        expect([await attempt(f, { interestTypeCode: 'LEGAL_3095' }), await attempt(f, { interestStartDate: '2024-05-01' })]).toEqual(['YAZILDI', 'YAZILDI']);
        // 177.777,43 × 31 / 365 × %9 + 177.777,43 × 395 / 365 × %24
        expect(await interestOf(f)).toBe(47_532.33);
      });

      it('sınırı düştüğü için duran sözleşme faizli kalem kanuni ve avans faizine geçebilir', async () => {
        const f = await lowered('dusen-tur');
        await earlierInterest(f);
        expect(await interestOf(f)).toBe('INTEREST_UNRESOLVED');
        expect([await attempt(f, { interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2' }), await attempt(f, { interestTypeCode: 'LEGAL_3095' }), await interestOf(f)]).toEqual(['YAZILDI', 'YAZILDI', LEGAL_INTEREST]);
      });
    });

    it('denetlenmiş temerrüt oranı varken yazılan akdi satırın reddi, yazılabilecek akdi oranı söyler', async () => {
      const { f } = await undecided('akdi-gerekce', { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' });
      const akdi = (annualRatePercent: number) => ({ interestTypeCode: 'LEGAL_3095', interestRateSchedule: [{ kind: 'AKDI', validFrom: '2025-02-01', validTo: null, annualRatePercent, sourceReference: 'Sentetik m.7' }] });
      const over = await put(f, akdi(44));
      expect([over.status, over.body.code, over.body.message]).toEqual([400, refusal, expect.stringContaining('denetlenen orandan (akdi faizde en çok %36) yüksek yazılamaz')]);
      expect(await attempt(f, akdi(36))).toBe('YAZILDI');
    });

    it('faizi belirsize çevirip eski tür adıyla geri yazmak, başlangıcı ya da faizsizlik beyanını araya sokmak da sınırı aşırmaz', async () => {
      const { f } = await undecided('tur-dolambac', { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' });
      const start = { interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE', interestAccrualStatus: 'ACCRUES' };
      const rows = [{ kind: 'AKDI', validFrom: '2025-02-01', validTo: null, annualRatePercent: 100, sourceReference: 'Sentetik m.7' }];
      const cleared = { interestTypeCode: null, interestType: null, interestRate: null };
      const log: unknown[] = [];
      for (const body of [
        { interestAccrualStatus: 'UNKNOWN', ...cleared }, { interestRateSchedule: rows },
        { ...start, interestType: 'SABIT', interestRate: 100 }, { ...start, interestTypeCode: 'COMMERCIAL_FIXED', interestRate: 100 },
        { interestAccrualStatus: 'NO_INTEREST', ...cleared, interestStartDate: null, interestStartDateProvenance: null, noInterestReason: 'Sentetik beyan' }, { interestRateSchedule: rows },
        { ...start, interestType: 'SABIT', interestRate: 58.8 }, { ...start, interestType: 'SABIT', interestRate: 48 },
      ]) log.push(await attempt(f, body));
      expect(log).toEqual(['YAZILDI', refusal, refusal, refusal, 'YAZILDI', refusal, refusal, 'YAZILDI']);
      expect(await interestOf(f)).toBe(7_013.68);
    });

    it('iki hesap okunur, okuma yazmaz; sınırdaki oran iki kişi onayıyla yazılır; sonra sınır üstü oran yazılamaz', async () => {
      const f = await fixture('secim', contract);
      await legalRate(f.tenantId);
      const before = await row(f.claimItemId);
      const got = await read(f);
      expect([got.status, got.body.message]).toEqual([200, undefined]);
      expect(got.body.data).toMatchObject({ kind: 'TBK_SINIR', rateKindRequired: true });
      expect(got.body.data.alternatives.map((a: any) => a.ratePercent)).toEqual([60, 36, 48]);
      expect(await row(f.claimItemId)).toEqual(before);

      const refused = await put(f, { interestChoice: { ...reasoned, chosen: 'YAZILI_ORAN', bothMerchants: false, rateKind: 'TEMERRUT' } });
      expect([refused.status, refused.body.code, await requests(f.tenantId)]).toEqual([400, 'EMREDICI_SINIR_ASILAMAZ', 0]);

      const written = await approve(f, { interestChoice: { ...reasoned, chosen: 'SINIR_ORANI', bothMerchants: false, rateKind: 'TEMERRUT' } });
      expect([Number(written.pending.interestRate), written.pending.interestChoice]).toEqual([60, null]);
      expect(written.intent.currentSnapshot.interestRate).toBeTruthy();
      expect('interestChoice' in written.intent.currentSnapshot).toBe(false);
      expect(Number(written.after.interestRate)).toBe(48);
      expect(written.after.interestChoice).toMatchObject({ chosen: 'SINIR_ORANI', reason: reasoned.reason, decidedById: f.requesterUserId, compared: [{ code: 'YAZILI_ORAN' }, { code: 'SINIR_ORANI' }] });

      const raised = await put(f, { interestRate: 60 });
      expect([raised.status, raised.body.code]).toEqual([400, 'EMREDICI_SINIR_ASILAMAZ']);
    });

    it('istemci tutar ya da karar veren yazamaz; mali izni ya da kapsamı olmayan kişi hesabı okuyamaz', async () => {
      const f = await fixture('secim-izin', contract);
      const other = await fixture('secim-diger', contract);
      const forged = await put(f, { interestChoice: { ...reasoned, chosen: 'SINIR_ORANI', bothMerchants: false, rateKind: 'AKDI', decidedById: 'baska' } });
      expect(forged.status).toBe(400);
      const outsider = await prisma.user.create({ data: { tenantId: f.tenantId, email: `rs-out-${randomUUID()}@example.test`, name: 'Out', surname: 'Sider', role: 'USER' } });
      expect([403, 404]).toContain((await read(f, outsider.id)).status);
      expect((await read(f, other.requesterUserId)).status).toBe(404);
    });
  });

  it('S26: TL mevduat banka yazısı yalnız mevduat türünde yazılır; satır dururken tür değiştirilemez', async () => {
    const deposit = { kind: 'MEVDUAT_BANKA', validFrom: '2025-01-01', validTo: '2025-12-31', annualRatePercent: 36.5, sourceReference: 'Sentetik banka yazısı 2' };
    const f = await fixture('mevduat', {
      currency: 'TRY', interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDate: new Date('2025-01-01T00:00:00.000Z'), interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE',
    });
    const refused = await put(f, { interestRateSchedule: [deposit] });
    expect([refused.status, refused.body.message]).toEqual([400, expect.stringContaining('yalnız TL mevduat faizi türünde')]);
    expect((await approve(f, { interestTypeCode: 'MEVDUAT_TL_BANKALARCA' })).after.interestTypeCode).toBe('MEVDUAT_TL_BANKALARCA');
    expect((await put(f, { interestRateSchedule: [{ ...deposit, kind: 'AKDI' }] })).status).toBe(400);
    expect((await approve(f, { interestRateSchedule: [deposit] })).after.interestRateSchedule).toEqual([{ ...deposit, currency: 'TRY' }]);
    const back = await put(f, { interestTypeCode: 'LEGAL_3095' });
    expect([back.status, await requests(f.tenantId)]).toEqual([400, 2]);
  });

  it('ilam faizinin dayanağı onayla yazılır, boş metin onayla kaldırır', async () => {
    const f = await fixture('ilam', { itemType: 'ATTORNEY_FEE', attorneyFeeBasis: 'JUDGMENT_AWARDED' });
    const written = await approve(f, { judgmentInterestSource: ' Sentetik ilam hüküm fıkrası 3 ' });
    expect([written.pending.judgmentInterestSource, written.after.judgmentInterestSource]).toEqual([null, 'Sentetik ilam hüküm fıkrası 3']);
    expect((await approve(f, { judgmentInterestSource: '' })).after.judgmentInterestSource).toBeNull();
  });

  it.each([
    ['ilam faizinin dayanağı çok kısa', { judgmentInterestSource: 'x' }, 'Yazılı kaynak'],
    ['kaynaksız', { interestRateSchedule: [{ ...bankRow, sourceReference: ' ' }] }, 'Yazılı kaynak'],
    ['bitişi yazılmamış banka yazısı', { interestRateSchedule: [{ ...bankRow, validTo: null }] }, 'bitiş günü'],
    ['çakışan dönem', { interestRateSchedule: [bankRow, { ...bankRow, validFrom: '2025-06-01' }] }, 'çakışıyor'],
    ['TTK 1530: ifa onaylanmamış', { ttk1530Terms: { ...ttk, creditorPerformed: false } }, 'kendi borcunu yerine getirdiğini'],
    ['TTK 1530: bilinmeyen dayanak', { ttk1530Terms: { ...ttk, basis: 'IHTAR' } }, 'basis'],
    ['bilinmeyen tür', { interestRateSchedule: [{ ...bankRow, kind: 'TCMB' }] }, 'kind'],
    ['dosyada olmayan ödeme', { paymentConversions: [{ paymentId: 'yok', paymentCurrency: 'TRY', rateDate: '2025-01-11', rate: 40, sourceReference: 'Sentetik bülten' }] }, 'bulunamadı'],
  ])('ret: %s → 400, talep oluşmaz', async (_name, body, text) => {
    const f = await fixture('ret');
    const res = await put(f, body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain(text);
    expect(await requests(f.tenantId)).toBe(0);
  });

  it('ödeme çevrimi: aynı dosyanın ödemesi için onayla yazılır; başka dosyanın ödemesi ve sonraki kur günü reddedilir', async () => {
    const f = await fixture('kur');
    const other = await fixture('kur-b');
    const pay = (owner: Fixture) => prisma.ledgerEntry.create({
      data: { tenantId: owner.tenantId, caseId: owner.caseId, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 10_000, currency: 'TRY', entryDate: new Date('2025-01-11T09:00:00Z') },
    });
    const [own, foreign] = [await pay(f), await pay(other)];
    const conversion = (paymentId: string, rateDate = '2025-01-11') => ({ paymentConversions: [{ paymentId, paymentCurrency: 'TRY', rateDate, rate: 40, sourceReference: 'Sentetik kur bülteni' }] });
    expect((await put(f, conversion(foreign.id))).status).toBe(400);
    expect((await put(f, conversion(own.id, '2025-01-12'))).status).toBe(400);
    expect(await requests(f.tenantId)).toBe(0);
    const { after } = await approve(f, conversion(own.id));
    expect(after.paymentConversions).toEqual([{ ...conversion(own.id).paymentConversions[0], paymentDate: '2025-01-11', paymentAmount: 10_000 }]);
  });

  it('ekrandan seçilen tahsilat, motorun tanıdığı defter kimliğiyle yazılır; aynı ödeme iki kimlikle iki kez yazılamaz', async () => {
    const f = await fixture('kur-tahsilat');
    const day = new Date('2025-01-11T09:00:00Z');
    const collection = await prisma.collection.create({
      data: { tenantId: f.tenantId, caseId: f.caseId, amount: 777.43, currency: 'TRY', type: 'CASH', channel: 'NAKIT', date: day, status: 'CONFIRMED', idempotencyKey: `test:${randomUUID()}` } as never,
    });
    const entry = await prisma.ledgerEntry.create({
      data: { tenantId: f.tenantId, caseId: f.caseId, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 777.43, currency: 'TRY', entryDate: day, collectionId: collection.id },
    });
    const line = (paymentId: string) => ({ paymentId, paymentCurrency: 'TRY', rateDate: '2025-01-11', rate: 40, sourceReference: 'Sentetik kur bülteni' });
    expect((await put(f, { paymentConversions: [line(collection.id), line(entry.id)] })).status).toBe(400);
    const { after } = await approve(f, { paymentConversions: [line(collection.id)] });
    expect(after.paymentConversions).toEqual([expect.objectContaining({ paymentId: entry.id, paymentAmount: 777.43 })]);
  });

  it('mali izni olmayan kişi alacak kaleminde ödeme kurunu (ödemenin günü ve tutarı) göremez', async () => {
    const f = await fixture('gizli', {
      paymentConversions: [{ paymentId: 'sentetik-odeme', paymentCurrency: 'TRY', rateDate: '2025-03-03', rate: 40, sourceReference: 'Sentetik bülten', paymentDate: '2025-03-04', paymentAmount: 777.43 }],
    });
    const stranger = await prisma.user.create({ data: { tenantId: f.tenantId, email: `rs-str-${randomUUID()}@example.test`, name: 'Str', surname: 'User', role: 'ADMIN' } });
    for (const path of [`/claim-items/case/${f.caseId}`, `/claim-items/${f.claimItemId}`]) {
      const read = (userId: string) => request(app.getHttpServer()).get(path).set('x-test-user-id', userId);
      const hidden = await read(stranger.id);
      expect(hidden.status).toBe(200);
      expect(JSON.stringify(hidden.body)).not.toMatch(/777\.43|2025-03-04|sentetik-odeme/);
      expect(JSON.stringify((await read(f.requesterUserId)).body)).toContain('777.43');
    }
  });

  it('çizelge yazılıyken para birimi değiştirilemez', async () => {
    const f = await fixture('para', { interestRateSchedule: [{ ...bankRow, currency: 'USD' }] });
    const res = await put(f, { currency: 'TRY' });
    expect(res.status).toBe(400);
    expect(await requests(f.tenantId)).toBe(0);
  });

  it('kiracı sınırı: başka kiracının kullanıcısı çizelge yazamaz', async () => {
    const f = await fixture('own');
    const other = await fixture('other');
    expect([403, 404]).toContain((await put(f, { interestRateSchedule: [bankRow] }, other.requesterUserId)).status);
    expect(await requests(f.tenantId)).toBe(0);
  });
});

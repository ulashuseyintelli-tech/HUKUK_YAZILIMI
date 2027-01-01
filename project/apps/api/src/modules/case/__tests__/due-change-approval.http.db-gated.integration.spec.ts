jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in this spec'); } }));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { OfficeApprovalExecutionStatus, OfficeApprovalStatus, Prisma, PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { approvedDueIdOf } from '../../../../test/due-create-approval-fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ClaimItemModule } from '../../claim-item/claim-item.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { syntheticTckn } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { UyapCaseMapperService } from '../../uyap-export/uyap-case-mapper.service';
import { CaseModule } from '../case.module';
import { OFFICE_NO_INTEREST_REASON } from '../../claim-item/interest-accrual-policy';

/**
 * Due (dosya kalemi) EKLEME ve kaleme ULAŞMAYAN etkili Due değişiklikleri iki kişi onayına tabidir — owner kararı
 * 19.11.2026. GERÇEK HTTP (POST / PATCH / DELETE /cases/:id/dues[/:dueId]) + gerçek onay servisi (talep eden ≠
 * onaylayan) + disposable PostgreSQL. Tutar, tarih ve adlar SENTETİK.
 *
 * Kanıtlanan:
 *  A. Talep: istek Due satırı da kanonik kalem de OLUŞTURMAZ; mevcut yüksek etkili kalem değişikliği onayına talep
 *     açar (aynı işlem kodu, hedef dosya). Onaylanmamış kalem etkin borca girmez (bakiye ve hesap özeti değişmez).
 *     Geçersiz istek ve yetkisiz hesap talep açamaz. Aynı içerikli bekleyen talep ikinci kez açılmaz.
 *  B. Onay: talep eden kendi talebini onaylayamaz; başka yetkili hesabın onayında Due + bağlı kanonik kalem köprüden
 *     oluşur ve o andan itibaren borca girer; kalem üretmeyen türde yalnız Due oluşur. Ret / iptal hiçbir kayıt
 *     oluşturmaz. Değiştirerek onay desteklenmez. Talepten sonra kabul kuralı bozulduysa yürütme reddedilir ve talep
 *     onay bekler durumda kalır. Eşzamanlı iki onay tek kalem üretir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('DUE-CREATE-APPROVAL DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;
const PRODUCTION_VALIDATION_OPTIONS = { whitelist: true, forbidNonWhitelisted: true, transform: true } as const;
const AS_OF = '2026-01-10';

/**
 * "UYAP'a Aktar" XML'inin alacak kalemi eşlemesi Due SATIRINDAN okur (`mapDuesToAlacakKalemleri`); saf eşleme, veritabanı
 * kullanmaz. Due'nun türü / tutarı değişmeden UYAP `tur` ve tutarı değişmez.
 */
const uyapKalemi = (due: unknown): { tur: string; tutar: number } =>
  (new UyapCaseMapperService(undefined as never) as any).mapDuesToAlacakKalemleri([(due as any)?.interestType ? { ...(due as object), interestStartDate: new Date(AS_OF) } : due])[0]; // faiz günü eksik satır yazılmaz (27.12.2026)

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

describeWithDisposableDb('Due ekleme iki kişi onayına tabidir — HTTP + gerçek onay (disposable PostgreSQL)', () => {
  jest.setTimeout(240_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  let approvals: OfficeApprovalService;
  const tenantIds = new Set<string>();
  const officeIds = new Set<string>();

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        StorageModule,
        ErrorLogModule,
        MetricsRegistryModule,
        CaseModule,
        ClaimItemModule,
      ],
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

  const http = () => request(app.getHttpServer());
  const post = (path: string, userId: string, body: Record<string, unknown>) => http().post(path).set('x-test-user-id', userId).send(body);
  const patch = (path: string, userId: string, body: Record<string, unknown>) => http().patch(path).set('x-test-user-id', userId).send(body);
  const put = (path: string, userId: string, body: Record<string, unknown>) => http().put(path).set('x-test-user-id', userId).send(body);
  const del = (path: string, userId: string) => http().delete(path).set('x-test-user-id', userId);
  const get = (path: string, userId: string, query: Record<string, string> = {}) => http().get(path).query(query).set('x-test-user-id', userId);

  const ASIL_ALACAK = { type: 'PRINCIPAL', amount: 1000, dueDate: '2025-01-15', interestType: 'YASAL', description: 'Sentetik asıl alacak' };

  async function fixture(label: string) {
    const suffix = randomUUID().slice(0, 8);
    const tenantId = `test-due-create-${label}-${suffix}`;
    tenantIds.add(tenantId);
    await prisma.tenant.create({ data: { id: tenantId, name: `Due ekleme ${label}`, slug: tenantId } });
    const office = await prisma.office.create({ data: { tenantId, name: `Sentetik büro ${label}` } });
    officeIds.add(office.id);
    await sentetikOranYaz(prisma, {
      data: {
        ...SENTETIK_DOGRULAMA,
        tenantId: office.id,
        interestType: 'LEGAL_3095',
        validFrom: new Date('2024-01-01T00:00:00.000Z'),
        validTo: SENTETIK_ORAN_SONU,
        annualRate: '0.120000',
        source: 'MANUAL',
        sourceRef: 'sentetik test oranı',
        versionHash: `due-create-${suffix}`,
      },
    });
    // B03-b: onaya giden taraflar kimliği kanıtlı kişi olmalı (kartta geçerli TCKN); numaralar üretilmiştir.
    let kisi = 0;
    const mkLawyer = async (key: string, role: 'USER' | 'ADMIN' | 'VIEWER', rank: 'LAWYER' | 'AUTHORIZED' | 'PARTNER') => {
      const user = await prisma.user.create({ data: { tenantId, email: `dc-${key}-${suffix}@example.test`, name: 'Sentetik', surname: key, role } });
      const lawyer = await prisma.lawyer.create({ data: { tenantId, officeId: office.id, userId: user.id, name: 'Sentetik', surname: key, lawyerRank: rank, tckn: syntheticTckn(++kisi) } });
      return { userId: user.id, lawyerId: lawyer.id };
    };
    const yetkili = await mkLawyer('Yetkili', 'USER', 'AUTHORIZED');
    const onayci = await mkLawyer('Onayci', 'ADMIN', 'PARTNER');
    const ikinciOnayci = await mkLawyer('IkinciOnayci', 'USER', 'PARTNER');
    const izinsiz = await mkLawyer('Izinsiz', 'USER', 'AUTHORIZED');
    const atanmamis = await mkLawyer('Atanmamis', 'USER', 'AUTHORIZED');
    const izleyici = await mkLawyer('Izleyici', 'VIEWER', 'LAWYER');
    const otherTenant = await prisma.tenant.create({ data: { name: `Due ekleme öteki ${label}`, slug: `test-due-create-oteki-${label}-${suffix}` } });
    tenantIds.add(otherTenant.id);
    const yabanci = await prisma.user.create({ data: { tenantId: otherTenant.id, email: `dc-yabanci-${suffix}@example.test`, name: 'Sentetik', surname: 'Yabanci', role: 'ADMIN' } });

    // Müvekkilin mali iznini büronun ölçülen kişileri taşır (soru 17-B). İki onaycı mali yetki sahibi ve ikinci mali yetkilidir (soru 51-B).
    const clientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', name: `Sentetik müvekkil ${suffix}` } })).id;
    for (const { userId } of [yetkili, onayci, ikinciOnayci, izinsiz, atanmamis, izleyici]) await grantClientFinance(prisma, tenantId, userId, clientId);
    await appointFinanceManager(prisma, tenantId, onayci.userId);
    await appointSecondFinanceApprover(prisma, tenantId, ikinciOnayci.userId);
    const legalCase = await prisma.case.create({
      data: { tenantId, fileNumber: `DC-${label}-${suffix}`, clientId, type: 'GENERAL_EXECUTION', currency: 'TRY', caseDate: new Date('2025-06-01T00:00:00.000Z') } as never,
    });
    await prisma.caseLawyer.create({ data: { caseId: legalCase.id, lawyerId: onayci.lawyerId, role: 'RESPONSIBLE', isResponsible: true } });
    await prisma.caseLawyer.create({ data: { caseId: legalCase.id, lawyerId: yetkili.lawyerId, role: 'ASSIGNED', casePermissions: { canEditFinance: true } } });
    await prisma.caseLawyer.create({ data: { caseId: legalCase.id, lawyerId: izinsiz.lawyerId, role: 'ASSIGNED', casePermissions: { canEditFinance: false } } });
    await prisma.caseLawyer.create({ data: { caseId: legalCase.id, lawyerId: izleyici.lawyerId, role: 'ASSIGNED', casePermissions: { canEditFinance: true } } });
    return {
      tenantId, caseId: legalCase.id, duesPath: `/cases/${legalCase.id}/dues`,
      yetkili, onayci, ikinciOnayci, izinsiz, atanmamis, izleyici, yabanciUserId: yabanci.id,
    };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  const withoutGeneratedAt = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withoutGeneratedAt);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([key]) => key !== 'generatedAt')
          .map(([key, inner]) => [key, withoutGeneratedAt(inner)]),
      );
    }
    return value;
  };

  /** Motorun okuduğu bakiye görünümü + hesap özeti (okuma uçları; yazım yapmaz). */
  async function balanceView(f: Fixture) {
    const view = await get(`/interest-engine/case/${f.caseId}/balance/display`, f.yetkili.userId, { asOfDate: AS_OF });
    const summary = await get(`/cases/${f.caseId}/calculation-summary`, f.yetkili.userId, { date: AS_OF });
    if (view.status !== 200 || summary.status !== 200) {
      throw new Error(`bakiye okunamadı: ${view.status} / ${summary.status} ${JSON.stringify(view.body).slice(0, 300)}`);
    }
    return { view: withoutGeneratedAt(view.body) as any, summary: withoutGeneratedAt(summary.body) as any };
  }

  const rows = async (f: Fixture) => ({
    dues: await prisma.due.findMany({ where: { caseId: f.caseId }, orderBy: { createdAt: 'asc' } }),
    claims: await prisma.claimItem.findMany({ where: { caseId: f.caseId }, orderBy: { createdAt: 'asc' } }),
    requests: await prisma.officeApprovalRequest.findMany({ where: { tenantId: f.tenantId }, orderBy: { createdAt: 'asc' } }),
  });

  /** Kabul edilen ekleme talebi (202 + approvalRequired) → talep kimliği. */
  async function requestId(res: request.Response): Promise<string> {
    if (res.status !== 202 || res.body?.approvalRequired !== true || res.body?.applied !== false) {
      throw new Error(`ekleme talebi beklenirdi: ${res.status} ${JSON.stringify(res.body)}`);
    }
    return res.body.approvalRequestId as string;
  }

  describe('A. Talep — hiçbir kayıt oluşmaz', () => {
    it('yetkili istek Due / kalem oluşturmaz; mevcut onaya talep açar; bakiye ve hesap özeti değişmez', async () => {
      const f = await fixture('talep');
      const before = await balanceView(f);

      const res = await post(f.duesPath, f.yetkili.userId, ASIL_ALACAK);
      const id = await requestId(res);
      expect(res.body.status).toBe(OfficeApprovalStatus.PENDING_APPROVAL);
      expect(res.body.message).toContain('onaya gönderildi');
      expect(res.body.id).toBeUndefined(); // Due kimliği yok: kalem oluşmadı

      const { dues, claims, requests } = await rows(f);
      expect([dues.length, claims.length, requests.length]).toEqual([0, 0, 1]);
      expect(requests[0]).toMatchObject({
        id,
        actionCode: 'CLAIM_ITEM_HIGH_IMPACT_CHANGE',
        targetType: 'CLAIM_ITEM_CASE',
        targetRef: f.caseId,
        requesterUserId: f.yetkili.userId,
        status: OfficeApprovalStatus.PENDING_APPROVAL,
        executionStatus: OfficeApprovalExecutionStatus.NOT_RUN,
      });
      expect(requests[0].savedIntent).toEqual({
        version: 'CASE_DUE_CHANGE_V1',
        operation: 'DUE_CREATE',
        caseId: f.caseId,
        // Para birimi talep anında dosyanınkiyle çözülür; istekte olmayan alan niyete girmez.
        due: { ...ASIL_ALACAK, currency: 'TRY' },
        reason: expect.stringContaining('iki kişi onayı'),
      });
      // Onaylanmamış kalem etkin borca girmez.
      expect(await balanceView(f)).toEqual(before);
    });

    it('aynı içerikli bekleyen talep ikinci kez açılmaz; farklı içerik ayrı talep açar', async () => {
      const f = await fixture('yinele');
      const first = await requestId(await post(f.duesPath, f.yetkili.userId, ASIL_ALACAK));
      const again = await requestId(await post(f.duesPath, f.yetkili.userId, { ...ASIL_ALACAK }));
      expect(again).toBe(first);
      const other = await requestId(await post(f.duesPath, f.yetkili.userId, { ...ASIL_ALACAK, amount: 1500 }));
      expect(other).not.toBe(first);
      const { dues, claims, requests } = await rows(f);
      expect([dues.length, claims.length, requests.length]).toEqual([0, 0, 2]);
    });

    it('bekleyen talebin yinelenmesi yeni talep açılmış gibi bildirilmez; reddedilen talepten sonra yenisi gönderilmiş sayılır', async () => {
      const f = await fixture('yinele-ileti');
      const send = async () => { const res = await post(f.duesPath, f.yetkili.userId, ASIL_ALACAK); expect(res.status).toBe(202); return res.body; };
      const first = await send();
      expect([first.alreadyPending, /onaya gönderildi/.test(first.message)]).toEqual([undefined, true]);
      const again = await send();
      expect([again.approvalRequestId, again.alreadyPending, again.approvalRequired, again.applied]).toEqual([first.approvalRequestId, true, true, false]);
      expect(again.message).toMatch(/zaten onay bekliyor.*yeni talep açılmadı/);
      expect((await rows(f)).requests).toHaveLength(1);
      expect((await post(`/office-approvals/${first.approvalRequestId}/reject`, f.onayci.userId, { note: 'Sentetik ret' })).status).toBe(201);
      const later = await send();
      expect([later.approvalRequestId === first.approvalRequestId, later.alreadyPending]).toEqual([false, undefined]);
    });

    it('geçersiz istek talep açamaz (tür, para birimi, Due ucundan "faiz işler")', async () => {
      const f = await fixture('gecersiz');
      const cases: Array<[Record<string, unknown>, number, string | undefined]> = [
        [{ type: 'OTHER', amount: 100, dueDate: '2025-02-02' }, 400, 'UNSUPPORTED_COMPONENT'],
        [{ ...ASIL_ALACAK, currency: 'USD' }, 400, 'CASE_CLAIM_CURRENCY_MISMATCH'],
        [{ ...ASIL_ALACAK, interestAccrualStatus: 'ACCRUES' }, 400, undefined],
      ];
      for (const [body, status, code] of cases) {
        const res = await post(f.duesPath, f.yetkili.userId, body);
        expect([res.status, code ? res.body.code : null]).toEqual([status, code ?? null]);
      }
      const { dues, claims, requests } = await rows(f);
      expect([dues.length, claims.length, requests.length]).toEqual([0, 0, 0]);
    });

    it('dosyada mali yazma yetkisi olmayan hesap talep açamaz', async () => {
      const f = await fixture('yetki');
      const denied: Array<[string, number, string | undefined]> = [
        [f.atanmamis.userId, 403, 'DUE_WRITE_FORBIDDEN'],
        [f.izinsiz.userId, 403, 'DUE_WRITE_FORBIDDEN'],
        [f.izleyici.userId, 403, 'VIEWER_WRITE_DENIED'],
        [f.yabanciUserId, 404, undefined],
      ];
      for (const [userId, status, code] of denied) {
        const res = await post(f.duesPath, userId, ASIL_ALACAK);
        expect([res.status, code ? res.body.code : null]).toEqual([status, code ?? null]);
      }
      const { dues, claims, requests } = await rows(f);
      expect([dues.length, claims.length, requests.length]).toEqual([0, 0, 0]);
    });
  });

  describe('B. Onay — kalem ikinci kişinin onayında oluşur', () => {
    it('talep eden kendi talebini onaylayamaz; başka yetkilinin onayında Due + bağlı kalem oluşur ve borca girer', async () => {
      const f = await fixture('onay');
      const before = await balanceView(f);
      const id = await requestId(await post(f.duesPath, f.yetkili.userId, ASIL_ALACAK));

      await expect(approvals.approve(id, f.yetkili.userId)).rejects.toBeDefined();
      expect((await rows(f)).dues).toHaveLength(0);
      expect(await balanceView(f)).toEqual(before);

      const decided = await approvals.approve(id, f.onayci.userId);
      expect([decided.status, decided.executionStatus]).toEqual([OfficeApprovalStatus.APPROVED, OfficeApprovalExecutionStatus.SUCCEEDED]);

      const { dues, claims } = await rows(f);
      expect([dues.length, claims.length]).toEqual([1, 1]);
      expect(dues[0]).toMatchObject({ type: 'PRINCIPAL', description: 'Sentetik asıl alacak', currency: 'TRY', sortOrder: 1 });
      expect(Number(dues[0].amount)).toBe(1000);
      expect(claims[0]).toMatchObject({ status: 'ACTIVE', itemType: 'PRINCIPAL', currency: 'TRY', interestAccrualStatus: 'UNKNOWN' });
      expect(Number(claims[0].amount)).toBe(1000);
      expect((claims[0].metadata as { dueSync?: { sourceDueId?: string } }).dueSync?.sourceDueId).toBe(dues[0].id);
      expect(await approvedDueIdOf(prisma, f.tenantId, id)).toBe(dues[0].id);

      // Köprü kaydında başlatan TALEP EDEN; yürütme kaydında onaylayan ve talep kimliği.
      const created = await prisma.auditLog.findMany({ where: { tenantId: f.tenantId, action: 'CLAIM_ITEM_SYSTEM_CREATED', entityId: claims[0].id } });
      expect(created.map((row) => row.userId)).toEqual([f.yetkili.userId]);
      const applied = await prisma.auditLog.findMany({ where: { tenantId: f.tenantId, action: 'CASE_DUE_CREATE_APPROVED_APPLIED' } });
      expect(applied).toHaveLength(1);
      expect(applied[0]).toMatchObject({ userId: f.onayci.userId, entityId: f.caseId });
      expect(applied[0].metadata).toMatchObject({ approvalRequestId: id, requesterUserId: f.yetkili.userId, dueId: dues[0].id, claimItemId: claims[0].id });

      // Onaydan sonra borca girer.
      const after = await balanceView(f);
      expect(after).not.toEqual(before);
      expect(Number(after.summary.asilAlacak)).toBe(1000);
    });

    it('S24: faiz seçilmeden eklenen masraf büro tercihiyle faizsiz istenir; gerekçe talepte ve onaylanan kalemde yazılır', async () => {
      const f = await fixture('s24');
      const id = await requestId(await post(f.duesPath, f.yetkili.userId, { type: 'EXPENSE', amount: 777.43, dueDate: '2025-02-02' }));
      expect((await rows(f)).requests[0].savedIntent).toMatchObject({ due: { interestAccrualStatus: 'NO_INTEREST', noInterestReason: OFFICE_NO_INTEREST_REASON } });
      await approvals.approve(id, f.onayci.userId);
      const [claim] = (await rows(f)).claims;
      expect(claim).toMatchObject({ itemType: 'EXPENSE', interestAccrualStatus: 'NO_INTEREST', noInterestReason: OFFICE_NO_INTEREST_REASON });
      expect(claim.noInterestConfirmedById).not.toBeNull();
    });

    it('kalem üretmeyen türde (nafaka) onay yalnız Due oluşturur', async () => {
      const f = await fixture('nafaka');
      const id = await requestId(await post(f.duesPath, f.yetkili.userId, { type: 'NAFAKA', amount: 300, dueDate: '2025-05-05', description: 'Sentetik nafaka taksiti' }));
      expect((await rows(f)).dues).toHaveLength(0);
      await approvals.approve(id, f.onayci.userId);
      const { dues, claims } = await rows(f);
      expect([dues.length, claims.length]).toEqual([1, 0]);
      expect(dues[0]).toMatchObject({ type: 'NAFAKA', description: 'Sentetik nafaka taksiti' });
    });

    it('S27: aylık nafaka onayda ayrı alacak kalemi olur; aynı ay ikinci kez ve takvim satırı varken istenemez', async () => {
      const f = await fixture('nafaka-ay');
      const ay = (month: string, extra: Record<string, unknown> = {}) => ({
        type: 'PRINCIPAL', description: `Nafaka ${month}`, amount: 777.43, dueDate: `${month}-05`, nafakaPeriodKey: `ISTIRAK:1. çocuk:${month}`,
        interestTypeCode: 'LEGAL_3095', interestStartDate: `${month}-05`, ...extra,
      });
      const ocak = await requestId(await post(f.duesPath, f.yetkili.userId, ay('2025-01')));
      const ocakTekrar = await requestId(await post(f.duesPath, f.yetkili.userId, ay('2025-01', { amount: 777.44 })));
      const subat = await requestId(await post(f.duesPath, f.yetkili.userId, ay('2025-02', { interestTypeCode: undefined, interestStartDate: undefined, interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe' })));
      const onayla = (id: string) => post(`/office-approvals/${id}/approve`, f.onayci.userId, {});
      expect((await onayla(ocak)).status).toBe(201);
      expect((await onayla(subat)).status).toBe(201);
      const ikinci = await onayla(ocakTekrar);
      expect({ status: ikinci.status, code: ikinci.body?.code }).toEqual({ status: 409, code: 'NAFAKA_AYI_KAYITLI' });

      const { dues, claims } = await rows(f);
      expect(dues.map((due) => due.type)).toEqual(['PRINCIPAL', 'PRINCIPAL']);
      expect(claims.map((item) => [item.nafakaPeriodKey, item.itemType, item.dueDate?.toISOString().slice(0, 10), item.interestStartDate?.toISOString().slice(0, 10) ?? null, item.interestAccrualStatus, item.noInterestReason])).toEqual([
        ['ISTIRAK:1. çocuk:2025-01', 'PRINCIPAL', '2025-01-05', '2025-01-05', 'UNKNOWN', null],
        ['ISTIRAK:1. çocuk:2025-02', 'PRINCIPAL', '2025-02-05', null, 'NO_INTEREST', 'Sentetik gerekçe'],
      ]);

      const yeniden = await post(f.duesPath, f.yetkili.userId, ay('2025-01'));
      expect({ status: yeniden.status, code: yeniden.body?.code }).toEqual({ status: 409, code: 'NAFAKA_AYI_KAYITLI' });
      await prisma.due.create({ data: { caseId: f.caseId, type: 'NAFAKA', description: 'Mart 2025 Nafaka', amount: 777.43, dueDate: new Date('2025-03-01T05:00:00.000Z') } });
      const mart = await post(f.duesPath, f.yetkili.userId, ay('2025-03'));
      expect({ status: mart.status, code: mart.body?.code }).toEqual({ status: 409, code: 'NAFAKA_AYI_TAKVIM_SATIRI' });

      // Veritabanı da ikinci kaydı kabul etmez; iptal edilen kalem ayı serbest bırakır
      const { id: _id, createdAt: _c, updatedAt: _u, metadata: _m, ...kopya } = claims[0];
      await expect(prisma.claimItem.create({ data: kopya as never })).rejects.toThrow(/Unique constraint/);
      await prisma.claimItem.update({ where: { id: claims[0].id }, data: { status: 'CANCELLED' } });
      await expect(prisma.claimItem.create({ data: kopya as never })).resolves.toMatchObject({ nafakaPeriodKey: 'ISTIRAK:1. çocuk:2025-01' });
    });

    it('kayıtlı nafaka kaleminin türü, vadesi ve ayı sessizce ya da onayda çökerek değişmez: istek anında nedeniyle durur', async () => {
      const f = await fixture('nafaka-degisiklik');
      const nafaka = { type: 'PRINCIPAL', description: 'Nafaka 2025-01', amount: 777.43, dueDate: '2025-01-05', nafakaPeriodKey: 'ISTIRAK:1. çocuk:2025-01', interestTypeCode: 'LEGAL_3095', interestStartDate: '2025-01-05' };
      const onayla = (id: string) => post(`/office-approvals/${id}/approve`, f.onayci.userId, {});
      expect((await onayla(await requestId(await post(f.duesPath, f.yetkili.userId, nafaka)))).status).toBe(201);
      const before = await rows(f);
      const kalem = `/claim-items/${before.claims[0].id}`;
      for (const [body, code] of [[{ itemType: 'EXPENSE' }, 'NAFAKA_KALEM_TURU'], [{ dueDate: '2024-12-31' }, 'NAFAKA_VADESI_AYDAN_ONCE'], [{ dueDate: null }, 'NAFAKA_VADESI_GEREKLI']] as const) {
        const res = await http().put(kalem).set('x-test-user-id', f.yetkili.userId).send(body);
        expect([res.status, res.body.code]).toEqual([400, code]);
      }
      const due = `${f.duesPath}/${before.dues[0].id}`;
      for (const nafakaPeriodKey of ['ISTIRAK:1. çocuk:2025-02', 'TEDBIR:1. çocuk:2025-01', null]) {
        const res = await patch(due, f.yetkili.userId, { nafakaPeriodKey, description: 'değişmemeli' });
        expect([res.status, res.body.code]).toEqual([409, 'NAFAKA_AYI_DEGISTIRILEMEZ']);
      }
      expect(await rows(f)).toEqual(before);
      expect((await patch(due, f.yetkili.userId, { nafakaPeriodKey: nafaka.nafakaPeriodKey, description: 'Ocak nafakası' })).status).toBe(200);

      // Kural eklenmeden önce açılmış talep onayda 500 vermez: nedenini söyler, kalem değişmez, talep reddedilebilir kalır
      expect((await http().put(kalem).set('x-test-user-id', f.yetkili.userId).send({ dueDate: '2025-01-04', interestStartDate: '2025-01-05' })).status).toBe(200);
      const eski = await prisma.officeApprovalRequest.findFirstOrThrow({ where: { tenantId: f.tenantId, status: OfficeApprovalStatus.PENDING_APPROVAL } });
      const intent = eski.savedIntent as { proposedPatch: Record<string, unknown> };
      await prisma.officeApprovalRequest.update({ where: { id: eski.id }, data: { savedIntent: { ...intent, proposedPatch: { itemType: 'EXPENSE' } } as never } });
      const onay = await onayla(eski.id);
      expect([onay.status, onay.body.code]).toEqual([400, 'NAFAKA_KALEM_TURU']);
      expect((await prisma.claimItem.findUniqueOrThrow({ where: { id: before.claims[0].id } })).itemType).toBe('PRINCIPAL');
      expect((await approvals.reject(eski.id, f.onayci.userId, 'Sentetik ret')).status).toBe(OfficeApprovalStatus.REJECTED);
    });

    it('vekâlet ücreti ve komisyon dayanağı dosya kaleminden sessizce yok sayılmaz', async () => {
      const f = await fixture('dayanak');
      const id = await requestId(await post(f.duesPath, f.yetkili.userId, { type: 'KOMISYON', description: 'Sentetik komisyon', amount: 77.43, dueDate: '2025-01-15', commissionBasis: 'KAMBIYO_SENEDI', interestAccrualStatus: 'UNKNOWN' }));
      expect((await post(`/office-approvals/${id}/approve`, f.onayci.userId, {})).status).toBe(201);
      const { dues, claims } = await rows(f);
      expect(claims[0].commissionBasis).toBe('KAMBIYO_SENEDI');
      const res = await patch(`${f.duesPath}/${dues[0].id}`, f.yetkili.userId, { commissionBasis: 'DIGER' });
      expect([res.status, res.body.code, res.body.fields]).toEqual([409, 'DUE_CHANGE_REQUIRES_CLAIM_ITEM_APPROVAL', ['commissionBasis']]);
      expect((await patch(`${f.duesPath}/${dues[0].id}`, f.yetkili.userId, { commissionBasis: 'KAMBIYO_SENEDI', description: 'Komisyon' })).status).toBe(200);
    });

    it('ret ve iptal hiçbir kayıt oluşturmaz; sonuçlanan talepten sonra aynı kalem yeniden istenebilir', async () => {
      const f = await fixture('ret');
      const rejected = await requestId(await post(f.duesPath, f.yetkili.userId, ASIL_ALACAK));
      await approvals.reject(rejected, f.onayci.userId, 'Sentetik ret gerekçesi');
      const cancelled = await requestId(await post(f.duesPath, f.yetkili.userId, ASIL_ALACAK));
      expect(cancelled).not.toBe(rejected); // sonuçlanan talebin anahtarı boşaldı
      await approvals.cancel(cancelled, f.yetkili.userId);

      const { dues, claims, requests } = await rows(f);
      expect([dues.length, claims.length]).toEqual([0, 0]);
      expect(requests.map((row) => row.status)).toEqual([OfficeApprovalStatus.REJECTED, OfficeApprovalStatus.CANCELLED]);
      expect(requests.every((row) => row.executionStatus === OfficeApprovalExecutionStatus.NOT_RUN)).toBe(true);
    });

    it('değiştirerek onay desteklenmez; talep onay bekler durumda kalır', async () => {
      const f = await fixture('degistir');
      const id = await requestId(await post(f.duesPath, f.yetkili.userId, ASIL_ALACAK));
      await expect(
        approvals.approveWithChanges(id, f.onayci.userId, { version: 'CASE_DUE_CHANGE_V1', operation: 'DUE_CREATE', caseId: f.caseId, due: { ...ASIL_ALACAK, amount: 9, currency: 'TRY' } }),
      ).rejects.toThrow('değiştirilerek onaylanamaz');
      const { dues, requests } = await rows(f);
      expect(dues).toHaveLength(0);
      expect(requests[0].status).toBe(OfficeApprovalStatus.PENDING_APPROVAL);
    });

    it('talepten sonra kabul kuralı bozulduysa (dosya para birimi değişti) yürütme reddedilir; talep bekler, kayıt oluşmaz', async () => {
      const f = await fixture('bayat');
      const id = await requestId(await post(f.duesPath, f.yetkili.userId, ASIL_ALACAK));
      await prisma.case.update({ where: { id: f.caseId }, data: { currency: 'USD' } as never });

      await expect(approvals.approve(id, f.onayci.userId)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'CASE_CLAIM_CURRENCY_MISMATCH' }) });
      const { dues, claims, requests } = await rows(f);
      expect([dues.length, claims.length]).toEqual([0, 0]);
      expect([requests[0].status, requests[0].executionStatus]).toEqual([OfficeApprovalStatus.PENDING_APPROVAL, OfficeApprovalExecutionStatus.NOT_RUN]);

      // Kural yeniden sağlanınca aynı talep onaylanabilir.
      await prisma.case.update({ where: { id: f.caseId }, data: { currency: 'TRY' } as never });
      await approvals.approve(id, f.onayci.userId);
      expect((await rows(f)).dues).toHaveLength(1);
    });

    it('eşzamanlı iki onay tek Due ve tek kalem üretir', async () => {
      const f = await fixture('esonay');
      const id = await requestId(await post(f.duesPath, f.yetkili.userId, ASIL_ALACAK));
      const results = await Promise.allSettled([approvals.approve(id, f.onayci.userId), approvals.approve(id, f.ikinciOnayci.userId)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const { dues, claims, requests } = await rows(f);
      expect([dues.length, claims.length]).toEqual([1, 1]);
      expect([requests[0].status, requests[0].executionStatus]).toEqual([OfficeApprovalStatus.APPROVED, OfficeApprovalExecutionStatus.SUCCEEDED]);
    });

    it('iki ayrı talep sırayla onaylanınca sıra numaraları çakışmaz', async () => {
      const f = await fixture('sira');
      const first = await requestId(await post(f.duesPath, f.yetkili.userId, ASIL_ALACAK));
      const second = await requestId(await post(f.duesPath, f.yetkili.userId, { type: 'EXPENSE', amount: 50, dueDate: '2025-04-04', description: 'Sentetik masraf' }));
      await approvals.approve(second, f.onayci.userId);
      await approvals.approve(first, f.onayci.userId);
      const { dues, claims } = await rows(f);
      expect(dues.map((due) => [due.type, due.sortOrder])).toEqual([['EXPENSE', 1], ['PRINCIPAL', 2]]);
      expect(claims.map((claim) => claim.itemType).sort()).toEqual(['EXPENSE', 'PRINCIPAL']);
    });
  });

  /** Hazırlık: ekleme talebi → onaycının onayı → oluşan Due (üretimdeki yol). */
  async function addApproved(f: Fixture, due: Record<string, unknown>) {
    const id = await requestId(await post(f.duesPath, f.yetkili.userId, due));
    await approvals.approve(id, f.onayci.userId);
    const dueId = await approvedDueIdOf(prisma, f.tenantId, id);
    return { dueId, path: `${f.duesPath}/${dueId}` };
  }
  const dueRow = (id: string) => prisma.due.findUnique({ where: { id } });
  const res_message = (res: request.Response): string => String(res.body?.message ?? '');
  /** Onaya giden değişiklik / silme (202 + approvalRequired) → talep kimliği. */
  function changeRequestId(res: request.Response, fields?: string[]): string {
    if (res.status !== 202 || res.body?.approvalRequired !== true || res.body?.applied !== false) {
      throw new Error(`onay talebi beklenirdi: ${res.status} ${JSON.stringify(res.body)}`);
    }
    if (fields) expect(res.body.fields).toEqual(fields);
    return res.body.approvalRequestId as string;
  }

  describe('C. Kaleme ulaşmayan alt tür değişikliği — bağlı kalemli Due', () => {
    it('asıl alacak → kira: onaylanana kadar Due, hesap özeti ve UYAP eşlemesi değişmez; onayda yalnız Due değişir', async () => {
      const f = await fixture('alttur');
      const { dueId, path } = await addApproved(f, ASIL_ALACAK);
      const claimBefore = await prisma.claimItem.findFirstOrThrow({ where: { caseId: f.caseId } });
      const before = await balanceView(f);
      expect(Number(before.summary.asilAlacak)).toBe(1000);

      const res = await patch(path, f.yetkili.userId, { type: 'KIRA' });
      const id = changeRequestId(res, ['type']);
      expect(res.body.message).toContain('onaya gönderildi');
      const pending = await prisma.officeApprovalRequest.findUniqueOrThrow({ where: { id } });
      expect(pending).toMatchObject({ actionCode: 'CLAIM_ITEM_HIGH_IMPACT_CHANGE', targetType: 'CLAIM_ITEM_CASE', targetRef: f.caseId, status: OfficeApprovalStatus.PENDING_APPROVAL });
      expect(pending.savedIntent).toMatchObject({
        version: 'CASE_DUE_CHANGE_V1', operation: 'DUE_UPDATE', dueId, patch: { type: 'KIRA' }, effectiveFields: ['type'],
        before: expect.objectContaining({ type: 'PRINCIPAL', amount: '1000.00', currency: 'TRY' }),
      });
      // Onaylanmadan: hiçbir çıktı değişmez.
      expect((await dueRow(dueId))!.type).toBe('PRINCIPAL');
      expect(await balanceView(f)).toEqual(before);

      // Talep eden onaylayamaz; başka yetkili onaylar.
      await expect(approvals.approve(id, f.yetkili.userId)).rejects.toBeDefined();
      expect((await dueRow(dueId))!.type).toBe('PRINCIPAL');
      const decided = await approvals.approve(id, f.onayci.userId);
      expect([decided.status, decided.executionStatus]).toEqual([OfficeApprovalStatus.APPROVED, OfficeApprovalExecutionStatus.SUCCEEDED]);

      expect((await dueRow(dueId))!.type).toBe('KIRA');
      expect(await prisma.claimItem.findUniqueOrThrow({ where: { id: claimBefore.id } })).toEqual(claimBefore); // kaleme ulaşmaz
      // Hesap özeti kalemi okuyan motordan gelir: kalem değişmediği için asıl alacak borç raporundaki gibi 1.000 kalır.
      expect(Number((await balanceView(f)).summary.asilAlacak)).toBe(1000);
      const applied = await prisma.auditLog.findMany({ where: { tenantId: f.tenantId, action: 'CASE_DUE_UPDATE_APPROVED_APPLIED' } });
      expect(applied).toHaveLength(1);
      expect(applied[0]).toMatchObject({ userId: f.onayci.userId });
      expect(applied[0].metadata).toMatchObject({ approvalRequestId: id, requesterUserId: f.yetkili.userId, dueId, fields: ['type'] });
    });

    it('asıl alacak → prim: UYAP alacak türü ancak onaydan sonra değişir', async () => {
      const f = await fixture('prim');
      const { dueId, path } = await addApproved(f, ASIL_ALACAK);
      expect(uyapKalemi(await dueRow(dueId))).toMatchObject({ tur: 'ASIL_ALACAK', tutar: 1000 });

      const id = changeRequestId(await patch(path, f.yetkili.userId, { type: 'PRIM' }), ['type']);
      expect(uyapKalemi(await dueRow(dueId)).tur).toBe('ASIL_ALACAK'); // talep UYAP çıktısını değiştirmez
      await approvals.approve(id, f.onayci.userId);
      expect(uyapKalemi(await dueRow(dueId)).tur).toBe('DIGER');
    });

    it('alt tür + açıklama birlikte: kısmi yazım yok; onayda ikisi birlikte uygulanır ve açıklama kaleme yansır', async () => {
      const f = await fixture('karma');
      const { dueId, path } = await addApproved(f, ASIL_ALACAK);
      const id = changeRequestId(await patch(path, f.yetkili.userId, { type: 'AIDAT', description: 'Sentetik aidat alacağı' }), ['type']);
      const untouched = await dueRow(dueId);
      expect([untouched!.type, untouched!.description]).toEqual(['PRINCIPAL', 'Sentetik asıl alacak']);

      await approvals.approve(id, f.onayci.userId);
      const [due, claim] = [await dueRow(dueId), await prisma.claimItem.findFirstOrThrow({ where: { caseId: f.caseId } })];
      expect([due!.type, due!.description, claim.itemType, claim.description]).toEqual(['AIDAT', 'Sentetik aidat alacağı', 'PRINCIPAL', 'Sentetik aidat alacağı']);
    });

    it('bekleyen talep varken farklı içerik reddedilir, aynı içerik aynı talebi döner; ret ve iptal Due\'yu değiştirmez', async () => {
      const f = await fixture('bekleyen');
      const { dueId, path } = await addApproved(f, ASIL_ALACAK);
      const first = changeRequestId(await patch(path, f.yetkili.userId, { type: 'KIRA' }));
      expect(changeRequestId(await patch(path, f.yetkili.userId, { type: 'KIRA' }))).toBe(first);
      const conflict = await patch(path, f.yetkili.userId, { type: 'AIDAT' });
      expect([conflict.status, conflict.body.code]).toEqual([409, 'DUE_CHANGE_PENDING_CONFLICT']);
      // Açıklayıcı alan bekleyen talebi etkilemez ve doğrudan yazılır.
      expect((await patch(path, f.yetkili.userId, { isPrimary: true })).status).toBe(200);

      await approvals.reject(first, f.onayci.userId, 'Sentetik ret gerekçesi');
      expect((await dueRow(dueId))!.type).toBe('PRINCIPAL');
      const second = changeRequestId(await patch(path, f.yetkili.userId, { type: 'AIDAT' }));
      expect(second).not.toBe(first);
      await approvals.cancel(second, f.yetkili.userId);
      expect((await dueRow(dueId))!.type).toBe('PRINCIPAL');
    });

    it('talepten sonra Due değiştiyse onay uygulanmaz (talep bekler); kalem türünü değiştiren tür yine kalem ekranına yönlenir', async () => {
      const f = await fixture('bayatguncelleme');
      const { dueId, path } = await addApproved(f, ASIL_ALACAK);
      const claim = await prisma.claimItem.findFirstOrThrow({ where: { caseId: f.caseId } });
      const id = changeRequestId(await patch(path, f.yetkili.userId, { type: 'KIRA' }));

      // Kalem ekranından onaylı tutar değişikliği, ardından Due'nun onaylı değere yakınsaması (onaysız kabul edilir).
      const amountRequest = await put(`/claim-items/${claim.id}`, f.yetkili.userId, { amount: 1200 });
      await approvals.approve(amountRequest.body.data.approvalRequestId, f.onayci.userId);
      expect((await patch(path, f.yetkili.userId, { amount: 1200 })).status).toBe(200);

      await expect(approvals.approve(id, f.onayci.userId)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'DUE_CHANGE_STALE' }) });
      const [due, requestRow] = [await dueRow(dueId), await prisma.officeApprovalRequest.findUniqueOrThrow({ where: { id } })];
      expect([due!.type, Number(due!.amount)]).toEqual(['PRINCIPAL', 1200]);
      expect([requestRow.status, requestRow.executionStatus]).toEqual([OfficeApprovalStatus.PENDING_APPROVAL, OfficeApprovalExecutionStatus.NOT_RUN]);

      // Kalem türünü değiştiren tür (asıl alacak → masraf) onay talebi AÇMAZ: mevcut 409 + kalem ekranı yönlendirmesi.
      const reaching = await patch(path, f.yetkili.userId, { type: 'EXPENSE' });
      expect([reaching.status, reaching.body.code]).toEqual([409, 'DUE_CHANGE_REQUIRES_CLAIM_ITEM_APPROVAL']);
    });
  });

  describe('S26. TTK m.1530/7 asgari giderim — tutar onaylı ilandan, ayrı kalem', () => {
    const YOL = (f: Fixture) => `${f.duesPath}/minimum-recovery`;
    const KOSUL = { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'ODEME_SURESI', basisDate: '2025-01-15', sourceReference: 'Sentetik sözleşme' };

    async function alacak(f: Fixture, terms: unknown = KOSUL) {
      return prisma.claimItem.create({
        data: {
          tenantId: f.tenantId, caseId: f.caseId, itemType: 'PRINCIPAL', amount: 1000, originalAmount: 1000, demandedAmount: 1000, currency: 'TRY', status: 'ACTIVE',
          interestTypeCode: 'TTK_1530', interestAccrualStatus: 'ACCRUES', interestStartDate: new Date('2025-01-16T00:00:00.000Z'), interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE',
          ...(terms ? { ttk1530Terms: terms as any } : {}),
        } as never,
      });
    }
    async function onayliTutar(f: Fixture, year: number, status = 'ONAYLANDI', amount = '777.43') {
      const office = await prisma.office.findUniqueOrThrow({ where: { tenantId: f.tenantId } });
      const icerik = Buffer.from(randomUUID());
      const belge = await prisma.rateSourceDocument.create({
        data: { tenantId: office.id, fileName: 'sentetik.pdf', mimeType: 'application/pdf', sha256: createHash('sha256').update(icerik).digest('hex'), sizeBytes: icerik.length, content: icerik, addedBy: f.onayci.userId },
      });
      // Aynı döneme iki onaylı tutar düşemez: önceki, onay yolundaki gibi (supersedeAmounts) aynı işlemde yerini yenisine bırakır.
      const id = randomUUID();
      const donem = { validFrom: new Date(`${year}-01-01T00:00:00.000Z`), validTo: new Date(`${year}-12-31T00:00:00.000Z`) };
      await prisma.$transaction(async (tx) => {
        if (status === 'ONAYLANDI') {
          await tx.rateProposal.updateMany({
            where: { tenantId: office.id, kind: 'TTK_1530_ASGARI_GIDERIM', status, validFrom: { lte: donem.validTo }, validTo: { gte: donem.validFrom } },
            data: { status: 'YERINE_GECILDI', supersededById: id },
          });
        }
        await tx.rateProposal.create({
          data: {
            id, sourceDocumentId: belge.id, tenantId: office.id, kind: 'TTK_1530_ASGARI_GIDERIM', ...donem, amount,
            source: 'RESMI_GAZETE', sourceRef: 'Sentetik ilan', sourceUrl: 'https://example.test/ilan', verifiedAt: new Date(), verificationMethod: 'Sentetik', calculationMethod: 'Sentetik',
            origin: 'ELLE', preparedBy: f.onayci.userId, preparedReason: 'Sentetik', status, decidedById: f.onayci.userId, decidedAt: new Date(), decisionReason: 'Sentetik',
          },
        });
      });
    }

    it('onaylı tutar ikinci kişinin onayıyla ayrı kalem olur; istemcinin tutarı kabul edilmez; ikinci kez istenmez', async () => {
      const f = await fixture('giderim');
      const claim = await alacak(f);
      await onayliTutar(f, 2025);
      expect((await post(YOL(f), f.yetkili.userId, { claimItemId: claim.id, year: 2025, amount: 9999 })).status).toBe(400);

      const id = await requestId(await post(YOL(f), f.yetkili.userId, { claimItemId: claim.id, year: 2025 }));
      expect((await rows(f)).dues).toHaveLength(0);
      const pending = await post(YOL(f), f.yetkili.userId, { claimItemId: claim.id, year: 2025 });
      expect([pending.status, pending.body.code]).toEqual([409, 'MINIMUM_RECOVERY_ALREADY_REQUESTED']);

      await approvals.approve(id, f.onayci.userId);
      const { dues, claims } = await rows(f);
      expect(dues.map((due) => [due.type, Number(due.amount)])).toEqual([['TAZMINAT', 777.43]]);
      expect(claims.filter((row) => row.id !== claim.id).map((row) => [row.itemType, Number(row.amount), row.currency, row.interestTypeCode])).toEqual([['PENALTY', 777.43, 'TRY', null]]);
      expect((await post(YOL(f), f.yetkili.userId, { claimItemId: claim.id, year: 2025 })).body.message).toContain('zaten yazılmış');
    });

    it.each<[string, (f: Fixture, claimId: string) => Promise<unknown>, string]>([
      ['alacağın faiz türü onayla avansa çevrilmiş', async (f, id) => {
        const change = await put(`/claim-items/${id}`, f.yetkili.userId, { interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2' });
        await approvals.approve(change.body.data.approvalRequestId, f.onayci.userId);
      }, 'TTK m.1530 faizi seçili'],
      ['alacak iptal edilmiş', (_f, id) => prisma.claimItem.update({ where: { id }, data: { status: 'CANCELLED' } }), 'açık bir asıl alacağa'],
      ['koşul kaydı silinmiş', (_f, id) => prisma.claimItem.update({ where: { id }, data: { ttk1530Terms: Prisma.DbNull } }), 'koşulları onaylanmış'],
      ['faizin başlangıcı değişmiş', (_f, id) => prisma.claimItem.update({ where: { id }, data: { interestStartDate: new Date('2025-02-16T00:00:00.000Z') } }), 'yeniden talep açın'],
      ['yılın onaylı tutarı değişmiş', async (f) => {
        // Düzeltilen tutarda eski aday yerine geçilmiş sayılır; aynı yıla iki onaylı tutar düşemez (RateProposalService.supersedeAmounts)
        const { id: officeId } = await prisma.office.findUniqueOrThrow({ where: { tenantId: f.tenantId } });
        await prisma.rateProposal.updateMany({ where: { tenantId: officeId, kind: 'TTK_1530_ASGARI_GIDERIM' }, data: { status: 'YERINE_GECILDI', supersededById: randomUUID() } });
        await onayliTutar(f, 2025, 'ONAYLANDI', '888.19');
      }, 'yeniden talep açın'],
    ])('talepten sonra %s ise onay borca kalem eklemez', async (_ad, degistir, ileti) => {
      const f = await fixture('giderimbayat');
      const claim = await alacak(f);
      await onayliTutar(f, 2025);
      const id = await requestId(await post(YOL(f), f.yetkili.userId, { claimItemId: claim.id, year: 2025 }));
      await degistir(f, claim.id);

      await expect(approvals.approve(id, f.onayci.userId)).rejects.toThrow(ileti);
      const after = await rows(f);
      expect([after.dues.length, after.claims.length]).toEqual([0, 1]);
      expect(after.requests.find((row) => row.id === id)).toMatchObject({ status: OfficeApprovalStatus.PENDING_APPROVAL, executionStatus: OfficeApprovalExecutionStatus.NOT_RUN });
    });

    it('yazılmış giderimin belge numarası hiçbir yoldan değiştirilemez; ikinci giderim istenemez', async () => {
      const f = await fixture('giderimnumara');
      const claim = await alacak(f);
      await onayliTutar(f, 2025);
      await approvals.approve(await requestId(await post(YOL(f), f.yetkili.userId, { claimItemId: claim.id, year: 2025 })), f.onayci.userId);
      const giderim = (await rows(f)).claims.find((row) => row.id !== claim.id)!;
      const talepSayisi = (await rows(f)).requests.length;
      const degistir = (id: string, body: Record<string, unknown>, userId = f.yetkili.userId) => put(`/claim-items/${id}`, userId, body);

      for (const [id, body] of [
        [giderim.id, { referenceNo: 'Sentetik başka no' }],
        [giderim.id, { referenceNo: 'Sentetik başka no', dueDate: '2025-02-01' }],
        [claim.id, { referenceNo: giderim.referenceNo }],
      ] as Array<[string, Record<string, unknown>]>) {
        const res = await degistir(id, body);
        expect([res.status, res.body.code]).toEqual([409, 'MINIMUM_RECOVERY_REFERENCE_LOCKED']);
      }
      expect((await degistir(giderim.id, { referenceNo: 'Sentetik başka no' }, f.izinsiz.userId)).status).toBe(403);
      const { claims, requests } = await rows(f);
      expect([claims.find((row) => row.id === giderim.id)?.referenceNo, claims.find((row) => row.id === claim.id)?.referenceNo, requests.length]).toEqual([giderim.referenceNo, null, talepSayisi]);
      expect((await post(YOL(f), f.yetkili.userId, { claimItemId: claim.id, year: 2025 })).body.message).toContain('zaten yazılmış');

      // Numarayı değiştirmeyen düzeltmeler ve öteki kalemlerin numarası serbesttir
      expect((await degistir(giderim.id, { referenceNo: giderim.referenceNo, sortOrder: 7 })).status).toBe(200);
      expect((await degistir(claim.id, { referenceNo: 'Sentetik fatura 1' })).status).toBe(200);
    });

    it('numara değişikliği taşıyan eski talep onayda da uygulanmaz', async () => {
      const f = await fixture('giderimeski');
      const claim = await alacak(f);
      await onayliTutar(f, 2025);
      await approvals.approve(await requestId(await post(YOL(f), f.yetkili.userId, { claimItemId: claim.id, year: 2025 })), f.onayci.userId);
      const giderim = (await rows(f)).claims.find((row) => row.id !== claim.id)!;
      const res = await put(`/claim-items/${giderim.id}`, f.yetkili.userId, { dueDate: '2025-02-01' });
      const id = res.body.data.approvalRequestId as string;
      const { savedIntent } = await prisma.officeApprovalRequest.findUniqueOrThrow({ where: { id } });
      const eski = savedIntent as any;
      await prisma.officeApprovalRequest.update({ where: { id }, data: { savedIntent: { ...eski, proposedPatch: { ...eski.proposedPatch, referenceNo: 'Sentetik başka no' } } } });
      await expect(approvals.approve(id, f.onayci.userId)).rejects.toMatchObject({ response: { code: 'MINIMUM_RECOVERY_REFERENCE_LOCKED' } });
      expect((await prisma.claimItem.findUniqueOrThrow({ where: { id: giderim.id } })).referenceNo).toBe(giderim.referenceNo);
    });

    it('giderim belge numarası genel kalem ekleme ucundan kullanılamaz', async () => {
      const f = await fixture('giderimdogrudan');
      const claim = await alacak(f);
      await onayliTutar(f, 2025);
      const res = await post(f.duesPath, f.yetkili.userId, { type: 'TAZMINAT', amount: 9999, dueDate: '2025-01-16', description: 'Sentetik', sourceDocumentNo: `TTK 1530/7 giderim: ${claim.id}` });
      expect([res.status, res.body.code]).toEqual([409, 'MINIMUM_RECOVERY_CHANGED']);
      expect((await rows(f)).requests).toHaveLength(0);
    });

    it('onaysız tutar, koşulsuz alacak, gecikmeden önceki yıl ve yetkisiz hesap talep açamaz', async () => {
      const f = await fixture('giderimret');
      const claim = await alacak(f);
      await onayliTutar(f, 2025, 'BEKLIYOR');
      await onayliTutar(f, 2024);
      const message = async (claimItemId: string, year: number) => {
        const res = await post(YOL(f), f.yetkili.userId, { claimItemId, year });
        expect(res.status).toBe(400);
        return res.body.message as string;
      };
      expect(await message(claim.id, 2025)).toContain('Başka yılın tutarı kullanılmaz');
      expect(await message(claim.id, 2024)).toContain('gecikmenin başladığı yıldan önce');
      expect(await message((await alacak(f, null)).id, 2025)).toContain('koşulları onaylanmış');
      for (const [userId, status] of [[f.izinsiz.userId, 403], [f.atanmamis.userId, 403], [f.izleyici.userId, 403], [f.yabanciUserId, 404]] as Array<[string, number]>) {
        expect((await post(YOL(f), userId, { claimItemId: claim.id, year: 2025 })).status).toBe(status);
      }
      expect((await rows(f)).requests).toHaveLength(0);
    });
  });

  describe('D. Bağlı kalemi olmayan Due (nafaka) — değişiklik ve silme', () => {
    const NAFAKA = { type: 'NAFAKA', amount: 300, dueDate: '2025-05-05', description: 'Sentetik nafaka taksiti' };

    it('tutar / vade değişikliği onaya talep olur; UYAP tutarı ancak onaydan sonra değişir; açıklayıcı alanlar doğrudan yazılır', async () => {
      const f = await fixture('nafakaguncelle');
      const { dueId, path } = await addApproved(f, NAFAKA);
      expect(uyapKalemi(await dueRow(dueId))).toMatchObject({ tur: 'ASIL_ALACAK', tutar: 300 });

      const id = changeRequestId(await patch(path, f.yetkili.userId, { amount: 350, dueDate: '2025-06-05' }), ['amount', 'dueDate']);
      expect(uyapKalemi(await dueRow(dueId)).tutar).toBe(300);

      // Açıklayıcı alanlar onaya bağlı değildir.
      const direct = await patch(path, f.yetkili.userId, { description: 'Sentetik nafaka (düzeltildi)', isPrimary: true, hasKdv: false, sourceDocumentNo: 'SENTETIK-BELGE' });
      expect(direct.status).toBe(200);
      expect(await dueRow(dueId)).toMatchObject({ description: 'Sentetik nafaka (düzeltildi)', isPrimary: true, sourceDocumentNo: 'SENTETIK-BELGE' });

      await approvals.approve(id, f.onayci.userId);
      const due = await dueRow(dueId);
      expect([Number(due!.amount), due!.dueDate.toISOString().slice(0, 10), due!.description]).toEqual([350, '2025-06-05', 'Sentetik nafaka (düzeltildi)']);
      expect(uyapKalemi(due).tutar).toBe(350);
      expect(await prisma.claimItem.count({ where: { caseId: f.caseId } })).toBe(0);
    });

    it('silme onaya talep olur; onaylanana kadar Due yerinde kalır; talepten sonra Due değiştiyse silme uygulanmaz', async () => {
      const f = await fixture('nafakasil');
      const kept = await addApproved(f, NAFAKA);
      const removed = await addApproved(f, { ...NAFAKA, amount: 400, description: 'Sentetik nafaka taksiti 2' });

      const id = changeRequestId(await del(removed.path, f.yetkili.userId));
      expect(res_message(await del(removed.path, f.yetkili.userId))).toContain('onaya gönderildi'); // aynı talep
      expect(await dueRow(removed.dueId)).not.toBeNull();
      await approvals.approve(id, f.onayci.userId);
      expect(await dueRow(removed.dueId)).toBeNull();
      const applied = await prisma.auditLog.findMany({ where: { tenantId: f.tenantId, action: 'CASE_DUE_DELETE_APPROVED_APPLIED' } });
      expect(applied.map((row) => [row.userId, (row.metadata as { dueId?: string }).dueId])).toEqual([[f.onayci.userId, removed.dueId]]);

      // Bayat silme talebi: talepten sonra tutar onayla değişti → silme uygulanmaz, Due yerinde.
      const staleDelete = changeRequestId(await del(kept.path, f.yetkili.userId));
      const amount = changeRequestId(await patch(kept.path, f.yetkili.userId, { amount: 325 }), ['amount']);
      await approvals.approve(amount, f.onayci.userId);
      await expect(approvals.approve(staleDelete, f.onayci.userId)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'DUE_CHANGE_STALE' }) });
      expect(Number((await dueRow(kept.dueId))!.amount)).toBe(325);
    });

    it('yetkisiz hesap talep açamaz; hiçbir kayıt değişmez', async () => {
      const f = await fixture('nafakayetki');
      const { dueId, path } = await addApproved(f, NAFAKA);
      const requestsBefore = await prisma.officeApprovalRequest.count({ where: { tenantId: f.tenantId } });
      for (const [userId, status] of [[f.izinsiz.userId, 403], [f.atanmamis.userId, 403], [f.izleyici.userId, 403], [f.yabanciUserId, 404]] as Array<[string, number]>) {
        expect((await patch(path, userId, { amount: 999 })).status).toBe(status);
        expect((await del(path, userId)).status).toBe(status);
      }
      expect(await prisma.officeApprovalRequest.count({ where: { tenantId: f.tenantId } })).toBe(requestsBefore);
      expect(Number((await dueRow(dueId))!.amount)).toBe(300);
    });
  });
});

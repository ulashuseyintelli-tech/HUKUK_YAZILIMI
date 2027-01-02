// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir
// (CI emsali: expense-distribution-decision.http.db-gated.integration.spec.ts).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { LawyerRank, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AutomationModule } from '../../automation/automation.module';
import { CaseModule } from '../../case/case.module';
import { CASE_VIEW_ALL_KEY, CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { OfficeApprovalModule } from '../../office-approval/office-approval.module';
import { StageTriggerModule } from '../../stage-trigger/stage-trigger.module';
import { SYSTEM_EXPENSE_REQUESTER } from '../expense-request.service';
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from '../expense-view-scope';
import { OPENING_EXPENSE_TARGET_MISSING_STEP } from '../opening-expense-requirement';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';
import { useTariff2026 } from '../../tariff/__tests__/tariff-2026.fixture';

useTariff2026();

/**
 * F06 R03 PR-5 — masraf dağıtım kararında GÖRÜNÜRLÜK ve masraf HEDEFİ tutarlılığı. GERÇEK HTTP + disposable PostgreSQL.
 *
 *  A. `GET /expense-requests/by-case/:caseId` satırındaki `distributionDecision.independentApproverCount`, gerçek kararın
 *     (`POST /expense-requests/:id/approve`) kabul ettiği KİŞİ sayısıyla AYNIDIR: her hesap gerçekten karar vermeyi dener,
 *     kabul edilen kişiler sayılır ve okuma alanıyla karşılaştırılır (sayım ≠ karar olursa test düşer). Aynı ölçüm her
 *     hesabın kendi okumasındaki `canDecide` değerini de karşılaştırır (FINAL R03 D06-3).
 *  B. Karardan sonra: karar veren adı, karar zamanı, ret gerekçesi; başka büroya sızıntı yok; kapsam dışı aktör satırı görmez.
 *  C. FINAL R03 F06R03-S9-172: `GET /expense-requests/pending-distribution-decisions` kullanıcının görebildiği bekleyen kararlar.
 *  D. F05 süreli onay devri (ApprovalDelegation) yalnız masraf GÖNDERİM onayını ve durum değişikliğini açar: devirle
 *     yetkilenen kişi gönderim onayını VEREBİLİR (pozitif kontrol), dağıtım kararını VEREMEZ ve sayıma GİRMEZ.
 *  E. Masraf kapısı uçlarında "müvekkil atanmış" bilgisi kanonik masraf hedefinden (alacaklı CaseClient) okunur.
 *
 * Kimlik numaraları sentetiktir (denetim hanesi kuralını sağlayan üretilmiş değerler; gerçek kişi değildir). Test hesapları
 * işlevsel sınamadır.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('EXPENSE-DISTRIBUTION-VISIBILITY DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

/** Denetim hanesi kuralını sağlayan üretilmiş kimlik numarası (ilk dokuz hane verilir). */
function syntheticTckn(first9: string): string {
  const d = first9.split('').map(Number);
  const odd = d[0] + d[2] + d[4] + d[6] + d[8];
  const even = d[1] + d[3] + d[5] + d[7];
  const d10 = (((odd * 7 - even) % 10) + 10) % 10;
  const d11 = (d.reduce((a, b) => a + b, 0) + d10) % 10;
  return first9 + String(d10) + String(d11);
}
const tc = (n: number) => syntheticTckn(String(100000000 + n * 1111111));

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

type AccountSpec = {
  key: string;
  role?: 'ADMIN' | 'USER' | 'VIEWER';
  lawyer?: { rank: LawyerRank; tckn?: string; delegate?: boolean };
  staff?: { tckn?: string };
  inactive?: boolean;
  /** Dosyaya avukat olarak bağlanmasın (masraf görünüm kapsamı dışı aktör). */
  unlinked?: boolean;
  /** Kişi etiketi: aynı gerçek kişinin hesapları aynı etiketi taşır (varsayılan: hesap anahtarı). */
  person?: string;
};
/** Mali izinler (owner kararı 27.12.2026, soru 17-B / 51-B): müvekkili görenler, mali yetki sahibi ve ikinci mali yetkili. Her büro adıyla seçer. */
type FinanceSpec = { goren: string[]; sahip?: string; ikinci?: string };
type OfficeFixture = { tenantId: string; ids: Record<string, string>; person: Record<string, string>; clientId: string; caseId: string };

type DecisionView = { independentApproverCount: number | null; canDecide: boolean; decidedByName: string | null; decidedAt: string | null; rejectionNote: string | null; rejectionNoteRecorded: boolean };

describeWithDisposableDb('F06 R03 PR-5 — dağıtım kararı görünürlüğü ve masraf hedefi (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(300_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  const suffix = randomUUID().slice(0, 8);
  const tenants: string[] = [];

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    const identity = new DbUserIdentityGuard(() => prisma);
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule, AutomationModule, StageTriggerModule, OfficeApprovalModule],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(identity)
      .overrideGuard(AuthGuard('jwt'))
      .useValue(identity)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await app.listen(0, '127.0.0.1');
    for (const job of app.get(SchedulerRegistry, { strict: false }).getCronJobs().values()) job.stop();
  });

  afterAll(async () => {
    await app?.close();
    for (const tenantId of tenants) {
      await prisma.approvalDelegation.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await sentetikOranSil(prisma, [tenantId]);
      await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  const http = () => request(app.getHttpServer());
  const post = (userId: string, path: string, body: object = {}) => http().post(path).set('x-test-user-id', userId).send(body);
  const get = (userId: string, path: string) => http().get(path).set('x-test-user-id', userId);

  /** Bir büro: hesaplar + büro kaydı + tek alacaklı müvekkilli TL dosya (dosyayı kartsız ADMIN açar). */
  async function office(label: string, accounts: AccountSpec[], mali: FinanceSpec, caseBody: Record<string, unknown> = {}): Promise<OfficeFixture> {
    const tenantId = `test-ci-pr5-${label}-${suffix}`;
    tenants.push(tenantId);
    await prisma.tenant.create({ data: { id: tenantId, name: `CI PR5 ${label}`, slug: tenantId } });
    const { id: officeId } = await prisma.office.create({ data: { tenantId, name: 'Sentetik büro' } });
    await sentetikOranSatirlari(prisma, tenantId);
    const fx: OfficeFixture = { tenantId, ids: {}, person: {}, clientId: '', caseId: '' };
    for (const spec of [{ key: 'ADMIN', role: 'ADMIN' as const }, ...accounts]) {
      const user = await prisma.user.create({
        data: { tenantId, email: `pr5-${spec.key.toLowerCase()}-${label}-${suffix}@example.test`, name: spec.key, surname: 'PR5', role: spec.role ?? 'USER' },
      });
      const card = spec as AccountSpec;
      if (card.lawyer) {
        await prisma.lawyer.create({
          data: {
            tenantId, officeId, userId: user.id, name: spec.key, surname: 'PR5', lawyerRank: card.lawyer.rank,
            tckn: card.lawyer.tckn ?? null, canApproveOfficeActions: card.lawyer.delegate === true,
          },
        });
      }
      if (card.staff) {
        await prisma.staffMember.create({ data: { tenantId, userId: user.id, firstName: spec.key, lastName: 'PR5', staffType: 'MUHASEBE', tckn: card.staff.tckn ?? null } });
      }
      fx.ids[spec.key] = user.id;
      fx.person[spec.key] = card.person ?? spec.key;
    }
    fx.clientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'PR5 müvekkil', displayName: 'PR5 müvekkil', email: 'alici@example.test' } })).id;
    fx.caseId = await openCase(fx, label, caseBody);
    for (const key of mali.goren) await grantClientFinance(prisma, tenantId, fx.ids[key], fx.clientId);
    if (mali.sahip && mali.ikinci) await authority(fx, mali.sahip, mali.ikinci);
    for (const spec of accounts) {
      if (!spec.lawyer || spec.unlinked) continue;
      const lawyer = await prisma.lawyer.findUniqueOrThrow({ where: { userId: fx.ids[spec.key] } });
      await prisma.caseLawyer.create({ data: { caseId: fx.caseId, lawyerId: lawyer.id } });
    }
    // Hesap pasifliği kurulumdan SONRA verilir (dosya bağları kurulabilsin).
    for (const spec of accounts) {
      if (spec.inactive) await prisma.user.update({ where: { id: fx.ids[spec.key] }, data: { isActive: false } });
    }
    return fx;
  }

  /** Soru 51 (B): dağıtımı yalnız bu iki kişi onaylayabilir. */
  async function authority(fx: OfficeFixture, sahip: string, ikinci: string) {
    await appointFinanceManager(prisma, fx.tenantId, fx.ids[sahip]);
    await appointSecondFinanceApprover(prisma, fx.tenantId, fx.ids[ikinci]);
  }

  async function openCase(fx: Pick<OfficeFixture, 'ids' | 'clientId'>, label: string, body: Record<string, unknown> = {}) {
    const res = await post(fx.ids.ADMIN, '/cases', {
      fileNumber: `CI-PR5-${label}-${suffix}`,
      type: 'GENERAL_EXECUTION',
      interestType: 'YASAL',
      startDate: '2026-02-01',
      currency: 'TRY',
      creditors: [{ id: fx.clientId, type: 'COMPANY', name: 'PR5 müvekkil' }],
      dues: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 100_000, dueDate: '2026-01-15' }],
      ...body,
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  /** Kontrollü masraf talebi (kurulum: doğrudan veritabanı). */
  const makeRow = async (fx: OfficeFixture, createdById: string, data: Record<string, unknown> = {}) =>
    (
      await prisma.expenseRequest.create({
        data: {
          tenantId: fx.tenantId, caseId: fx.caseId, clientId: fx.clientId, createdById, totalAmount: 500, currency: 'TRY',
          stageCode: 'RE_NOTIFICATION', gateType: 'NON_BLOCKING', ...data,
        } as never,
      })
    ).id;

  const approve = (userId: string, id: string) => post(userId, `/expense-requests/${id}/approve`, {});
  const reject = (userId: string, id: string, note = 'PR5 gerekçe') => post(userId, `/expense-requests/${id}/reject`, { note });

  const snapshot = async (id: string) => {
    const row = await prisma.expenseRequest.findUniqueOrThrow({ where: { id }, include: { auditLogs: true } });
    return { approval: row.expenseApprovalStatus, approvedById: row.approvedById, approvedAt: row.approvedAt, audits: row.auditLogs.length };
  };
  const PENDING = { approval: 'PENDING_APPROVAL', approvedById: null, approvedAt: null, audits: 0 };

  const rowsOf = async (fx: OfficeFixture, as = fx.ids.ADMIN, caseId = fx.caseId) => {
    const res = await get(as, `/expense-requests/by-case/${caseId}`);
    expect(res.status).toBe(200);
    return res.body as Array<Record<string, unknown> & { id: string; distributionDecision: DecisionView }>;
  };
  const viewOf = async (fx: OfficeFixture, id: string, as = fx.ids.ADMIN) => {
    const row = (await rowsOf(fx, as)).find((r) => r.id === id);
    if (!row) throw new Error(`satır okunamadı: ${id}`);
    return row.distributionDecision;
  };

  /**
   * ÖLÇÜM: bürodaki HER hesap, aynı talep edenle açılmış kendi taze talebine gerçek `approve` çağrısı yapar. Kabul edilen
   * hesapların KİŞİ kümesi ile okuma alanındaki sayı karşılaştırılır. Reddedilen her çağrıda yazım olmadığı doğrulanır.
   */
  async function measure(fx: OfficeFixture, createdById: string, readAs = fx.ids.ADMIN) {
    const probe = await makeRow(fx, createdById);
    const count = (await viewOf(fx, probe, readAs)).independentApproverCount;
    const accepted: string[] = [];
    const refused: Record<string, string> = {};
    for (const key of Object.keys(fx.ids)) {
      const id = await makeRow(fx, createdById);
      // FINAL R03 D06-3: okuyanın gördüğü `canDecide`, aynı hesabın gerçek karar denemesinin sonucuyla AYNIDIR.
      const read = await get(fx.ids[key], `/expense-requests/by-case/${fx.caseId}`);
      const seen = read.status === 200 ? (read.body as Array<{ id: string; distributionDecision: DecisionView }>).find((r) => r.id === id) : undefined;
      const res = await approve(fx.ids[key], id);
      expect({ key, canDecide: seen?.distributionDecision.canDecide ?? false }).toEqual({ key, canDecide: res.status === 201 });
      if (res.status === 201) {
        accepted.push(key);
        expect(await snapshot(id)).toMatchObject({ approval: 'APPROVED', approvedById: fx.ids[key], audits: 1 });
      } else {
        refused[key] = `${res.status}:${res.body?.code ?? ''}`;
        expect(await snapshot(id)).toEqual(PENDING);
      }
    }
    return { count, accepted: accepted.sort(), acceptedPersons: new Set(accepted.map((key) => fx.person[key])).size, refused };
  }

  // ───────────────────────── A. Uygun bağımsız onaycı sayısı ─────────────────────────
  describe('A — bağımsız onaycı sayısı gerçek kararla aynıdır', () => {
    let tek: OfficeFixture;
    let cok: OfficeFixture;

    beforeAll(async () => {
      // "tek": bürodaki tek onaycı KİŞİ talep edenin kendisidir (iki hesabı var).
      tek = await office('tek', [
        { key: 'TALEP', lawyer: { rank: 'PARTNER', tckn: tc(1) }, person: 'P1' },
        { key: 'TALEP_IKINCI', lawyer: { rank: 'PARTNER', tckn: tc(1) }, person: 'P1' },
        { key: 'AVUKAT', lawyer: { rank: 'LAWYER', tckn: tc(2) } },
        { key: 'YONETICI', lawyer: { rank: 'MANAGER', tckn: tc(3) } },
        { key: 'PERSONEL', staff: { tckn: tc(4) } },
        { key: 'IZLEYICI', role: 'VIEWER', lawyer: { rank: 'PARTNER', tckn: tc(5) } },
        { key: 'PASIF', lawyer: { rank: 'PARTNER', tckn: tc(6) }, inactive: true },
      ], { goren: ['ADMIN', 'TALEP', 'TALEP_IKINCI', 'AVUKAT', 'YONETICI', 'PERSONEL', 'IZLEYICI', 'PASIF'], sahip: 'TALEP', ikinci: 'AVUKAT' });
      cok = await office('cok', [
        { key: 'TALEP', lawyer: { rank: 'PARTNER', tckn: tc(1) }, person: 'P1' },
        { key: 'ORTAK_A', lawyer: { rank: 'PARTNER', tckn: tc(2) }, person: 'P2' },
        { key: 'ORTAK_A_IKINCI', lawyer: { rank: 'PARTNER', tckn: tc(2) }, person: 'P2' },
        { key: 'ORTAK_B', lawyer: { rank: 'PARTNER', tckn: tc(3) } },
        { key: 'DELEGE', lawyer: { rank: 'LAWYER', delegate: true } }, // kimlik numarasız, yetki verilmiş avukat
        { key: 'AVUKAT', lawyer: { rank: 'LAWYER', tckn: tc(4) } },
        { key: 'PERSONEL_TALEP', staff: { tckn: tc(3) }, person: 'ORTAK_B' }, // ORTAK_B ile AYNI kişinin personel hesabı
      ], { goren: ['ADMIN', 'TALEP', 'ORTAK_A', 'ORTAK_A_IKINCI', 'ORTAK_B', 'DELEGE', 'AVUKAT', 'PERSONEL_TALEP'], sahip: 'ORTAK_A', ikinci: 'ORTAK_B' });
    });

    it('0 onaycı: tek onaycı kişi talep edense sayı 0 ve gerçekte de HİÇ KİMSE karar veremez', async () => {
      const m = await measure(tek, tek.ids.TALEP);
      expect(m).toMatchObject({ count: 0, accepted: [], acceptedPersons: 0 });
      expect(m.refused).toEqual({
        ADMIN: '403:EXPENSE_APPROVER_NOT_ELIGIBLE',
        TALEP: '400:SELF_APPROVAL_FORBIDDEN',
        TALEP_IKINCI: '403:FINANCE_APPROVER_NOT_AUTHORIZED', // soru 51 (B): mali onay hakkı kişiye değil hesaba yazılır
        AVUKAT: '403:EXPENSE_APPROVER_NOT_ELIGIBLE',
        YONETICI: '403:EXPENSE_APPROVER_NOT_ELIGIBLE',
        PERSONEL: '403:EXPENSE_APPROVER_NOT_ELIGIBLE',
        IZLEYICI: '403:VIEWER_WRITE_DENIED',
        PASIF: '401:',
      });
    });

    it('1 onaycı: talep eden onaycı değilse tek onaycı kişi sayılır; yalnız mali onay hakkının yazıldığı hesabı karar verebilir (soru 51-B)', async () => {
      const m = await measure(tek, tek.ids.AVUKAT);
      expect(m).toMatchObject({ count: 1, accepted: ['TALEP'], acceptedPersons: 1 });
      expect(m.refused.TALEP_IKINCI).toBe('403:FINANCE_APPROVER_NOT_AUTHORIZED');
    });

    it("sunucunun ürettiği ('system') talepte dışlanan yoktur: mali onay hakkı olan bütün büro onaycıları sayılır (soru 51-B)", async () => {
      const single = await measure(tek, SYSTEM_EXPENSE_REQUESTER);
      expect(single).toMatchObject({ count: 1, accepted: ['TALEP'], acceptedPersons: 1 });
      const many = await measure(cok, SYSTEM_EXPENSE_REQUESTER);
      expect(many).toMatchObject({ count: 2, accepted: ['ORTAK_A', 'ORTAK_B'], acceptedPersons: 2 });
      expect([many.refused.TALEP, many.refused.ORTAK_A_IKINCI]).toEqual(['403:FINANCE_APPROVER_NOT_AUTHORIZED', '403:FINANCE_APPROVER_NOT_AUTHORIZED']);
    });

    it('çok onaycı: talep eden dışlanır; kimlik numarasız yetkili avukat SAYILMAZ ve gerçekten karar veremez (S34, B2)', async () => {
      const m = await measure(cok, cok.ids.TALEP);
      expect(m).toMatchObject({ count: 2, accepted: ['ORTAK_A', 'ORTAK_B'], acceptedPersons: 2 });
      // Soru 51 (B): mali onay hakkı, kimlik kanıtından ve öz-onaydan önce aranır.
      expect([m.refused.DELEGE, m.refused.TALEP, m.refused.ORTAK_A_IKINCI]).toEqual(['403:FINANCE_APPROVER_NOT_AUTHORIZED', '403:FINANCE_APPROVER_NOT_AUTHORIZED', '403:FINANCE_APPROVER_NOT_AUTHORIZED']);
      // Talep eden mali yetki sahibi olsa da dışlanır; hak yazılsa da kimliği kanıtsız kişi ikinci mali yetkili sayılmaz.
      try {
        await authority(cok, 'TALEP', 'ORTAK_A');
        const own = await measure(cok, cok.ids.TALEP);
        expect(own).toMatchObject({ count: 1, accepted: ['ORTAK_A'], acceptedPersons: 1 });
        expect(own.refused.TALEP).toBe('400:SELF_APPROVAL_FORBIDDEN');
        await authority(cok, 'ORTAK_A', 'DELEGE');
        const unproven = await measure(cok, cok.ids.TALEP);
        expect(unproven).toMatchObject({ count: 0, accepted: [], acceptedPersons: 0 });
        expect([unproven.refused.DELEGE, unproven.refused.ORTAK_A]).toEqual(['409:SECOND_FINANCE_APPROVER_MISSING', '409:SECOND_FINANCE_APPROVER_MISSING']);
      } finally {
        await authority(cok, 'ORTAK_A', 'ORTAK_B');
      }
    });

    it('talep eden personel hesabı, aynı kişinin ortak hesabını dışlar (kişi düzeyi); kimlik numarasız talep edenin talebi karara kapalıdır, sayı 0 değil "sayılamadı"dır (S34, B2)', async () => {
      const staff = await measure(cok, cok.ids.PERSONEL_TALEP);
      expect(staff).toMatchObject({ count: 1, accepted: ['ORTAK_A'], acceptedPersons: 1 });
      expect(staff.refused.ORTAK_B).toBe('400:SELF_APPROVAL_FORBIDDEN');

      const delegate = await measure(cok, cok.ids.DELEGE);
      expect(delegate).toMatchObject({ count: null, accepted: [], acceptedPersons: 0 });
      expect(delegate.refused).toMatchObject({ TALEP: '403:FINANCE_APPROVER_NOT_AUTHORIZED', ORTAK_A: '403:APPROVAL_IDENTITY_UNPROVEN', ORTAK_B: '403:APPROVAL_IDENTITY_UNPROVEN', DELEGE: '403:FINANCE_APPROVER_NOT_AUTHORIZED' });
      const waiting = await makeRow(cok, cok.ids.DELEGE);
      expect(await viewOf(cok, waiting)).toMatchObject({ requesterIdentityUnproven: true, canDecide: false });
    });

    it('masraf görünüm kapsamı açıkken (K-EK-01): talebi göremeyen onaycı 404 alır ve SAYILMAZ; dosyaya bağlı ya da büro geneli izinli onaycı sayılır', async () => {
      const kapsam = await office('kapsam', [
        { key: 'TALEP', lawyer: { rank: 'PARTNER', tckn: tc(1) } },
        { key: 'BAGLI', lawyer: { rank: 'PARTNER', tckn: tc(2) } },
        { key: 'IZINLI', lawyer: { rank: 'PARTNER', tckn: tc(3) }, unlinked: true },
        { key: 'KAPSAM_DISI', lawyer: { rank: 'PARTNER', tckn: tc(4) }, unlinked: true },
      ], { goren: ['ADMIN', 'TALEP', 'BAGLI', 'IZINLI', 'KAPSAM_DISI'] });
      const { tenantId, ids } = kapsam;
      await prisma.permissionGrant.create({ data: { tenantId, subjectUserId: ids.IZINLI, permissionKey: EXPENSE_VIEW_ALL_KEY, effect: 'ALLOW', scope: 'GLOBAL' } as never });
      /** Soru 51 (B): aynı anda en çok iki kişi onaylayabilir; her ölçüm hangi iki kişinin hak taşıdığını yazar. */
      const run = async (sahip: string, ikinci: string) => {
        await authority(kapsam, sahip, ikinci);
        return measure(kapsam, ids.TALEP, ids.TALEP);
      };
      const previous = process.env[EXPENSE_VIEW_SCOPE_FLAG];
      try {
        delete process.env[EXPENSE_VIEW_SCOPE_FLAG];
        expect(await run('BAGLI', 'KAPSAM_DISI')).toMatchObject({ count: 2, accepted: ['BAGLI', 'KAPSAM_DISI'], acceptedPersons: 2 });
        expect(await run('IZINLI', 'KAPSAM_DISI')).toMatchObject({ count: 2, accepted: ['IZINLI', 'KAPSAM_DISI'], acceptedPersons: 2 });

        process.env[EXPENSE_VIEW_SCOPE_FLAG] = 'true';
        for (const visible of ['BAGLI', 'IZINLI']) {
          const scoped = await run(visible, 'KAPSAM_DISI');
          expect(scoped).toMatchObject({ count: 1, accepted: [visible], acceptedPersons: 1 });
          expect(scoped.refused.KAPSAM_DISI).toBe('404:');
        }
        expect(await run('BAGLI', 'IZINLI')).toMatchObject({ count: 2, accepted: ['BAGLI', 'IZINLI'], acceptedPersons: 2 });

        // Talebi gören bağımsız onaycı kalmazsa sayı 0'dır (ekrandaki "uygun bağımsız onaycı yok" uyarısının kaynağı).
        await prisma.permissionGrant.deleteMany({ where: { tenantId, permissionKey: EXPENSE_VIEW_ALL_KEY } }); // mali izinler durur
        await prisma.caseLawyer.deleteMany({ where: { caseId: kapsam.caseId, lawyer: { userId: ids.BAGLI } } });
        expect(await run('BAGLI', 'IZINLI')).toMatchObject({ count: 0, accepted: [], acceptedPersons: 0 });
      } finally {
        if (previous === undefined) delete process.env[EXPENSE_VIEW_SCOPE_FLAG];
        else process.env[EXPENSE_VIEW_SCOPE_FLAG] = previous;
      }
    });

    it('sayım, yazma kapısının birleşik kapsamını kullanır: masraf ve dosya bayrağının dört durumunda da gerçek kararla aynıdır', async () => {
      const ortak = (key: string, n: number, unlinked = true): AccountSpec => ({ key, lawyer: { rank: 'PARTNER', tckn: tc(n) }, unlinked });
      const fx = await office('birlesik', [
        ortak('TALEP', 1, false), ortak('BAGLI', 2, false), ortak('ACAN', 3), ortak('MASRAF_IZINLI', 4), ortak('IKI_IZINLI', 5), ortak('ILISKISIZ', 6),
      ], { goren: ['ADMIN', 'TALEP', 'BAGLI', 'ACAN', 'MASRAF_IZINLI', 'IKI_IZINLI', 'ILISKISIZ'] });
      const { tenantId, ids } = fx;
      await prisma.case.update({ where: { id: fx.caseId }, data: { createdById: ids.ACAN } });
      for (const [subjectUserId, permissionKey] of [[ids.MASRAF_IZINLI, EXPENSE_VIEW_ALL_KEY], [ids.IKI_IZINLI, EXPENSE_VIEW_ALL_KEY], [ids.IKI_IZINLI, CASE_VIEW_ALL_KEY]]) {
        await prisma.permissionGrant.create({ data: { tenantId, subjectUserId, permissionKey, effect: 'ALLOW', scope: 'GLOBAL' } as never });
      }
      const flags = [EXPENSE_VIEW_SCOPE_FLAG, CASE_VIEW_SCOPE_FLAG];
      const previous = flags.map((name) => process.env[name]);
      const set = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
      try {
        for (const [expense, caseView, accepted] of [
          ['true', 'true', ['BAGLI', 'IKI_IZINLI']],
          ['true', undefined, ['BAGLI', 'IKI_IZINLI', 'MASRAF_IZINLI']],
          [undefined, 'true', ['ACAN', 'BAGLI', 'IKI_IZINLI']],
          [undefined, undefined, ['ACAN', 'BAGLI', 'IKI_IZINLI', 'ILISKISIZ', 'MASRAF_IZINLI']],
        ] as Array<[string | undefined, string | undefined, string[]]>) {
          set(flags[0], expense);
          set(flags[1], caseView);
          // Soru 51 (B): onay hakkı iki kişiliktir; beş aday ikişer ikişer hak sahibi yapılır, birleşik sonuç eski listeyle aynı kalır.
          const seen = new Set<string>();
          for (const [sahip, ikinci] of [['BAGLI', 'IKI_IZINLI'], ['ACAN', 'MASRAF_IZINLI'], ['ILISKISIZ', 'BAGLI']]) {
            await authority(fx, sahip, ikinci);
            const m = await measure(fx, ids.TALEP, ids.TALEP);
            const expected = [sahip, ikinci].filter((key) => accepted.includes(key)).sort();
            expect({ expense, caseView, count: m.count, accepted: m.accepted }).toEqual({ expense, caseView, count: expected.length, accepted: expected });
            m.accepted.forEach((key) => seen.add(key));
          }
          expect({ expense, caseView, accepted: [...seen].sort() }).toEqual({ expense, caseView, accepted });
        }
      } finally {
        flags.forEach((name, i) => set(name, previous[i]));
      }
    });

    it('sayım yalnız kararı bekleyen ve iptal edilmemiş talepte üretilir; yanıt aday kimliği / adı taşımaz; mevcut alanlar aynen kalır', async () => {
      const pendingId = await makeRow(cok, cok.ids.TALEP);
      const cancelledId = await makeRow(cok, cok.ids.TALEP, { status: 'CANCELLED' });
      const rows = await rowsOf(cok);
      const pending = rows.find((r) => r.id === pendingId)!;
      const cancelled = rows.find((r) => r.id === cancelledId)!;

      expect(pending.distributionDecision).toEqual({ independentApproverCount: 2, canDecide: false, decidedByName: null, decidedAt: null, rejectionNote: null, rejectionNoteRecorded: false });
      expect(cancelled.distributionDecision).toEqual({ independentApproverCount: null, canDecide: false, decidedByName: null, decidedAt: null, rejectionNote: null, rejectionNoteRecorded: false });
      expect(pending).toMatchObject({ expenseApprovalStatus: 'PENDING_APPROVAL', status: 'PENDING', createdById: cok.ids.TALEP, approvedById: null, client: { id: cok.clientId } });
      // Kişisel veri: yalnız SAYI. Onaycı adaylarının hesap kimliği, adı ya da kimlik numarası yanıtta yok.
      const body = JSON.stringify(pending.distributionDecision);
      for (const key of ['ORTAK_A', 'ORTAK_B', 'DELEGE']) expect(body).not.toContain(cok.ids[key]);
      expect(JSON.stringify(rows)).not.toMatch(/tckn/i);
      expect(JSON.stringify(rows)).not.toContain(tc(2));
    });
  });

  // ───────────────────────── B. Karar veren, zaman, gerekçe ─────────────────────────
  describe('B — karar veren, karar zamanı, ret gerekçesi', () => {
    let fx: OfficeFixture;
    let other: OfficeFixture;

    beforeAll(async () => {
      fx = await office('karar', [
        { key: 'TALEP', lawyer: { rank: 'LAWYER', tckn: tc(1) } },
        { key: 'ORTAK_A', lawyer: { rank: 'PARTNER', tckn: tc(2) } },
        { key: 'ORTAK_B', lawyer: { rank: 'PARTNER', tckn: tc(3) } },
        { key: 'DIS_AVUKAT', lawyer: { rank: 'LAWYER', tckn: tc(4) }, unlinked: true },
        { key: 'EKIP_AVUKATI', lawyer: { rank: 'LAWYER', tckn: tc(5) } },
        { key: 'PERSONEL', staff: { tckn: tc(6) } },
        { key: 'IZLEYICI', role: 'VIEWER', lawyer: { rank: 'PARTNER', tckn: tc(7) } },
      ], { goren: ['ADMIN', 'TALEP', 'ORTAK_A', 'ORTAK_B', 'DIS_AVUKAT', 'EKIP_AVUKATI', 'PERSONEL', 'IZLEYICI'], sahip: 'ORTAK_A', ikinci: 'ORTAK_B' });
      other = await office('diger', [{ key: 'TALEP', lawyer: { rank: 'LAWYER', tckn: tc(1) } }, { key: 'ORTAK_A', lawyer: { rank: 'PARTNER', tckn: tc(2) } }],
        { goren: ['ADMIN', 'ORTAK_A'], sahip: 'ORTAK_A', ikinci: 'TALEP' });
    });

    it('onay sonrası: karar veren adı + karar zamanı; gerekçe yok; sayım artık üretilmez', async () => {
      const id = await makeRow(fx, fx.ids.TALEP);
      expect((await approve(fx.ids.ORTAK_A, id)).status).toBe(201);
      const stored = await prisma.expenseRequest.findUniqueOrThrow({ where: { id } });

      expect(await viewOf(fx, id)).toEqual({
        independentApproverCount: null,
        canDecide: false,
        decidedByName: 'ORTAK_A PR5',
        decidedAt: stored.approvedAt!.toISOString(),
        rejectionNote: null,
        rejectionNoteRecorded: false,
      });
    });

    it('ret sonrası: karar veren adı + karar zamanı + gerekçe (denetim kaydındaki not)', async () => {
      const id = await makeRow(fx, fx.ids.TALEP);
      expect((await reject(fx.ids.ORTAK_B, id, '  Belge eksik: dekont yok  ')).status).toBe(201);
      const stored = await prisma.expenseRequest.findUniqueOrThrow({ where: { id } });

      const expected = { independentApproverCount: null, canDecide: false, decidedByName: 'ORTAK_B PR5', decidedAt: stored.approvedAt!.toISOString(), rejectionNoteRecorded: true };
      expect(await viewOf(fx, id, fx.ids.ORTAK_A)).toEqual({ ...expected, rejectionNote: 'Belge eksik: dekont yok' });
      // FINAL R03 D06-2: talebin sahibi olmayan ve karar yetkisi bulunmayan kullanıcı yalnız sonucu ve "kayıtlı" bilgisini görür.
      expect(await viewOf(fx, id)).toEqual({ ...expected, rejectionNote: null });
    });

    it('gerekçe EN SON dağıtım reddinden okunur; başka kapsamdaki ret kaydı gerekçe sayılmaz', async () => {
      const id = await makeRow(fx, fx.ids.TALEP);
      expect((await reject(fx.ids.ORTAK_A, id, 'Gerçek gerekçe')).status).toBe(201);
      // Daha yeni ama dağıtım kapsamında OLMAYAN kayıt (kurulum: doğrudan veritabanı) gerekçeyi değiştirmez.
      await prisma.expenseAuditLog.create({
        data: { expenseRequestId: id, action: 'APPROVAL_REJECTED', details: { scope: 'BASKA', note: 'başka eksen' }, userId: fx.ids.ORTAK_A, createdAt: new Date(Date.now() + 60_000) },
      });
      expect((await viewOf(fx, id, fx.ids.TALEP)).rejectionNote).toBe('Gerçek gerekçe');
    });

    it('karar veren hesap bulunamazsa ad null; zaman ve durum yine okunur', async () => {
      const id = await makeRow(fx, fx.ids.TALEP, { expenseApprovalStatus: 'APPROVED', approvedAt: new Date('2026-05-06T07:08:09.000Z'), approvedById: 'pr5-olmayan-hesap' });
      expect(await viewOf(fx, id)).toEqual({ independentApproverCount: null, canDecide: false, decidedByName: null, decidedAt: '2026-05-06T07:08:09.000Z', rejectionNote: null, rejectionNoteRecorded: false });
    });

    it('başka büronun hesabı karar veren olarak yazılmışsa adı SIZMAZ (ad yalnız aynı bürodan çözülür)', async () => {
      const id = await makeRow(fx, fx.ids.TALEP, { expenseApprovalStatus: 'APPROVED', approvedAt: new Date('2026-05-06T07:08:09.000Z'), approvedById: other.ids.ORTAK_A });
      expect((await viewOf(fx, id)).decidedByName).toBeNull();
    });

    it('FINAL R03 D06-2: gerekçe metni yalnız talebi oluşturana ve dağıtım kararı yetkisi olana gider; öteki kullanıcının hiçbir okumasında yer almaz; denetim kaydı değişmez', async () => {
      const SECRET = 'Yalnız ilgilisine gerekçe';
      const id = await makeRow(fx, fx.ids.TALEP);
      const refused = await reject(fx.ids.ORTAK_A, id, SECRET);
      expect(refused.status).toBe(201);
      const audits = () => prisma.expenseAuditLog.findMany({ where: { expenseRequestId: id }, orderBy: { id: 'asc' } });
      const before = await audits();
      expect(before.map((a) => a.details)).toEqual([{ scope: 'DISTRIBUTION', note: SECRET }]);

      for (const key of ['TALEP', 'ORTAK_A', 'ORTAK_B']) {
        expect(await viewOf(fx, id, fx.ids[key])).toMatchObject({ rejectionNote: SECRET, rejectionNoteRecorded: true });
      }
      for (const key of ['EKIP_AVUKATI', 'PERSONEL', 'IZLEYICI', 'ADMIN']) {
        const as = fx.ids[key];
        const view = await viewOf(fx, id, as);
        // Sonuç açık kalır: karar, kararı veren, zamanı.
        expect({ key, ...view }).toEqual({ key, independentApproverCount: null, canDecide: false, decidedByName: 'ORTAK_A PR5', decidedAt: expect.any(String), rejectionNote: null, rejectionNoteRecorded: true });
        for (const path of [
          `/by-case/${fx.caseId}`, '', `?caseId=${fx.caseId}`, `/${id}`, `/${id}/three-view`, `/case/${fx.caseId}/three-view`, `/case/${fx.caseId}/details`,
          `/case/${fx.caseId}/summary`, `/case/${fx.caseId}/finance-items`, `/client/${fx.clientId}/requests`, '/pending-tasks', '/due-reminders?days=365',
        ]) {
          const res = await get(as, `/expense-requests${path}`);
          expect({ key, path, leaked: JSON.stringify(res.body).includes(SECRET) || (res.text ?? '').includes(SECRET) }).toEqual({ key, path, leaked: false });
        }
      }
      // Yetkisi olmayan kullanıcının ret denemesi de var olan gerekçeyi geri vermez.
      expect(JSON.stringify((await reject(fx.ids.EKIP_AVUKATI, id, 'deneme')).body)).not.toContain(SECRET);
      // Gerekçe genel büro denetim kaydına kopyalanmaz.
      expect(JSON.stringify(await prisma.auditLog.findMany({ where: { tenantId: fx.tenantId } }))).not.toContain(SECRET);
      expect(await audits()).toEqual(before);
    });

    it('büro sınırı: başka büronun kullanıcısı bu dosyanın satırlarını ve karar alanlarını okuyamaz', async () => {
      const id = await makeRow(fx, fx.ids.TALEP);
      expect((await reject(fx.ids.ORTAK_A, id, 'Büro içi gerekçe')).status).toBe(201);

      const res = await get(other.ids.ORTAK_A, `/expense-requests/by-case/${fx.caseId}`);
      expect({ status: res.status, body: res.body }).toEqual({ status: 200, body: [] });
      expect(JSON.stringify(res.body)).not.toContain('Büro içi gerekçe');
    });

    it('sayım başka büronun onaycılarını saymaz', async () => {
      // "diger" büroda tek ortak var; "karar" bürosunun iki ortağı oraya sayılmaz (ve tersi).
      const here = await makeRow(fx, fx.ids.TALEP);
      const there = await makeRow(other, other.ids.TALEP);
      expect((await viewOf(fx, here)).independentApproverCount).toBe(2);
      expect((await viewOf(other, there)).independentApproverCount).toBe(1);
      // Başka büronun onaycısı bu talebe karar veremez (politika kapısı ya da büro kapsamlı okuma reddeder).
      expect([403, 404]).toContain((await approve(fx.ids.ORTAK_A, there)).status);
      expect(await snapshot(there)).toEqual(PENDING);
    });

    it('masraf görünüm kapsamı açıkken kapsam dışı aktör satırı (ve karar alanlarını) görmez; dosyaya bağlı aktör görür', async () => {
      const id = await makeRow(fx, fx.ids.TALEP);
      expect((await reject(fx.ids.ORTAK_A, id, 'Kapsam içi gerekçe')).status).toBe(201);
      const previous = process.env[EXPENSE_VIEW_SCOPE_FLAG];
      process.env[EXPENSE_VIEW_SCOPE_FLAG] = 'true';
      try {
        const outside = await get(fx.ids.DIS_AVUKAT, `/expense-requests/by-case/${fx.caseId}`);
        expect({ status: outside.status, body: outside.body }).toEqual({ status: 200, body: [] });

        const inside = (await rowsOf(fx, fx.ids.ORTAK_B)).find((r) => r.id === id);
        expect(inside?.distributionDecision).toMatchObject({ decidedByName: 'ORTAK_A PR5', rejectionNote: 'Kapsam içi gerekçe' });
      } finally {
        if (previous === undefined) delete process.env[EXPENSE_VIEW_SCOPE_FLAG];
        else process.env[EXPENSE_VIEW_SCOPE_FLAG] = previous;
      }
    });
  });

  // ───────────────────────── C. Bekleyen kararların toplu listesi ─────────────────────────
  describe('C — FINAL R03 F06R03-S9-172: bekleyen dağıtım kararlarının toplu listesi', () => {
    let fx: OfficeFixture;
    let other: OfficeFixture;
    let secondCaseId: string;
    let previous: Array<string | undefined>;
    const FLAGS = [EXPENSE_VIEW_SCOPE_FLAG, CASE_VIEW_SCOPE_FLAG];
    const setFlags = (value: string | undefined) => FLAGS.forEach((name) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; });

    const list = async (as: string, query = '') => {
      const res = await get(as, `/expense-requests/pending-distribution-decisions${query}`);
      expect(res.status).toBe(200);
      return res.body as { items: Array<Record<string, any> & { id: string; caseId: string }>; total: number; page: number; limit: number };
    };
    /** Aynı kullanıcının dosya ekranlarında (by-case) gördüğü bekleyen talepler. */
    const pendingOnCases = async (as: string, caseIds: string[]) => {
      const rows = (await Promise.all(caseIds.map((id) => rowsOf(fx, as, id)))).flat();
      return rows.filter((r) => r.expenseApprovalStatus === 'PENDING_APPROVAL' && r.status !== 'CANCELLED');
    };

    beforeAll(async () => {
      previous = FLAGS.map((name) => process.env[name]);
      setFlags(undefined);
      fx = await office('liste', [
        { key: 'TALEP', lawyer: { rank: 'PARTNER', tckn: tc(1) } },
        { key: 'ORTAK', lawyer: { rank: 'PARTNER', tckn: tc(2) } },
        { key: 'DIS_ORTAK', lawyer: { rank: 'PARTNER', tckn: tc(3) }, unlinked: true },
        { key: 'IZLEYICI', role: 'VIEWER', lawyer: { rank: 'PARTNER', tckn: tc(4) } },
      ], { goren: ['ADMIN', 'TALEP', 'ORTAK', 'DIS_ORTAK', 'IZLEYICI'], sahip: 'ORTAK', ikinci: 'DIS_ORTAK' });
      other = await office('liste-diger', [{ key: 'ORTAK', lawyer: { rank: 'PARTNER', tckn: tc(5) } }], { goren: ['ORTAK'] });
      secondCaseId = await openCase(fx, 'liste-2');
      // Dosya açılışının masraf talebi yanıttan SONRA yazılır; sayımlar yarışmasın diye üç dosyanınki beklenir.
      const openings = () => prisma.expenseRequest.count({ where: { caseId: { in: [fx.caseId, secondCaseId, other.caseId] }, stageCode: 'OPENING' } });
      for (let i = 0; i < 100 && (await openings()) < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await openings()).toBe(3);
      const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 10, minute));
      for (let i = 0; i < 3; i += 1) await makeRow(fx, fx.ids.TALEP, { createdAt: at(i), totalAmount: 100 + i });
      await makeRow({ ...fx, caseId: secondCaseId }, fx.ids.ADMIN, { createdAt: at(3), currency: 'USD', status: 'SENT' });
      await makeRow(fx, fx.ids.TALEP, { status: 'CANCELLED' });
      await makeRow(fx, fx.ids.TALEP, { expenseApprovalStatus: 'APPROVED', approvedAt: at(9), approvedById: fx.ids.ORTAK });
      await makeRow(fx, fx.ids.TALEP, { expenseApprovalStatus: 'REJECTED', approvedAt: at(9), approvedById: fx.ids.ORTAK });
      await makeRow(other, other.ids.ADMIN);
    });
    beforeEach(() => setFlags(undefined));
    afterAll(() => FLAGS.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; }));

    it('listedeki sayı ve satırlar, aynı kullanıcının dosyalarda gördüğü bekleyenlerle aynıdır; iptal, karara bağlanmış ve başka büronun talebi yok', async () => {
      const seen = await list(fx.ids.ORTAK, '?limit=100');
      const expected = await pendingOnCases(fx.ids.ORTAK, [fx.caseId, secondCaseId]);
      expect(seen.total).toBe(expected.length);
      expect(seen.items.map((i) => i.id).sort()).toEqual(expected.map((r) => r.id).sort());
      // "Karar verebilir" bilgisi dosya ekranındakiyle aynıdır.
      expect(Object.fromEntries(seen.items.map((i) => [i.id, i.canDecide]))).toEqual(Object.fromEntries(expected.map((r) => [r.id, r.distributionDecision.canDecide])));
      expect(await prisma.expenseRequest.count({ where: { id: { in: seen.items.map((i) => i.id) }, tenantId: { not: fx.tenantId } } })).toBe(0);
      expect((await list(other.ids.ORTAK, '?limit=100')).items.every((i) => i.caseId === other.caseId)).toBe(true);
    });

    it('satır dosyayı bulmaya yetecek bilgiyi taşır; en eski önce; kişisel veri ve kapalı alan taşımaz', async () => {
      const { items } = await list(fx.ids.ORTAK, '?limit=100');
      const mine = items.filter((i) => new Date(i.createdAt).getUTCFullYear() === 2026 && new Date(i.createdAt).getUTCMonth() === 0);
      expect(mine.map((i) => [Number(i.totalAmount), i.currency])).toEqual([[100, 'TRY'], [101, 'TRY'], [102, 'TRY'], [500, 'USD']]);
      expect(Object.keys(mine[0]).sort()).toEqual(['canDecide', 'caseId', 'clientName', 'createdAt', 'currency', 'executionFileNumber', 'fileNumber', 'id', 'independentApproverCount', 'totalAmount']);
      expect(mine[0]).toMatchObject({ caseId: fx.caseId, fileNumber: `CI-PR5-liste-${suffix}`, clientName: 'PR5 müvekkil', independentApproverCount: 2, canDecide: true });
      // Talebi oluşturan ve görüntüleyici aynı satırı görür ama karar veremez.
      for (const key of ['TALEP', 'IZLEYICI']) {
        expect((await list(fx.ids[key], '?limit=100')).items.find((i) => i.id === mine[0].id)).toMatchObject({ canDecide: false });
      }
    });

    it('iki görünüm kapsamı açıkken yalnız görülebilen dosyaların talepleri sayılır ve listelenir', async () => {
      setFlags('true');
      const linked = await list(fx.ids.ORTAK, '?limit=100');
      expect(new Set(linked.items.map((i) => i.caseId))).toEqual(new Set([fx.caseId]));
      expect(linked.total).toBe((await pendingOnCases(fx.ids.ORTAK, [fx.caseId])).length);
      expect(await list(fx.ids.DIS_ORTAK)).toEqual({ items: [], total: 0, page: 1, limit: 20 });
      // Tek kapsam açıkken de aynı kural: görülemeyen dosya listeye girmez.
      for (const flag of FLAGS) {
        setFlags(undefined);
        process.env[flag] = 'true';
        expect({ flag, total: (await list(fx.ids.DIS_ORTAK)).total }).toEqual({ flag, total: 0 });
      }
    });

    it('sayfalama: sayfalar birbirini tamamlar, toplam her sayfada aynıdır, son sayfadan sonrası boştur', async () => {
      const all = await list(fx.ids.ORTAK, '?limit=100');
      const pages = [];
      for (let page = 1; page <= Math.ceil(all.total / 2) + 1; page += 1) pages.push(await list(fx.ids.ORTAK, `?page=${page}&limit=2`));
      expect(pages.flatMap((p) => p.items.map((i) => i.id))).toEqual(all.items.map((i) => i.id));
      expect(new Set(pages.map((p) => p.total))).toEqual(new Set([all.total]));
      expect(pages.at(-1)!.items).toEqual([]);
      for (const query of ['page=0', 'page=x', 'page=1.5', 'limit=0', 'limit=101', 'limit=abc', 'page=1&page=2']) {
        expect({ query, status: (await get(fx.ids.ORTAK, `/expense-requests/pending-distribution-decisions?${query}`)).status }).toEqual({ query, status: 400 });
      }
    });

    it('okuma kayıt yazmaz; karar dosyadaki uçtan verilince talep listeden ve sayıdan düşer', async () => {
      const before = await list(fx.ids.ORTAK, '?limit=100');
      const target = before.items.find((i) => i.canDecide)!;
      expect(await snapshot(target.id)).toEqual(PENDING);
      expect((await approve(fx.ids.ORTAK, target.id)).status).toBe(201);
      const after = await list(fx.ids.ORTAK, '?limit=100');
      expect(after.total).toBe(before.total - 1);
      expect(after.items.map((i) => i.id)).toEqual(before.items.map((i) => i.id).filter((id) => id !== target.id));
    });
  });

  // ───────────────────────── D. Onay devri dağıtım kararını açmaz ─────────────────────────
  describe('D — F05 süreli onay devriyle yetkilenen kişi dağıtım kararında reddedilir', () => {
    let fx: OfficeFixture;
    let delegationId: string;

    const makeSendable = (createdById: string) =>
      makeRow(fx, createdById, {
        totalAmount: 100,
        requestItems: { create: { itemCode: 'TEBLIGAT', label: 'Tebligat gideri', suggestedAmount: 100, finalAmount: 100, sortOrder: 0 } },
      });

    beforeAll(async () => {
      fx = await office('devir', [
        { key: 'TALEP', lawyer: { rank: 'LAWYER', tckn: tc(1) } },
        { key: 'ORTAK', lawyer: { rank: 'PARTNER', tckn: tc(2) } },
        { key: 'DEVIRLI', lawyer: { rank: 'LAWYER', tckn: tc(3) } }, // doğrudan büro onaycısı DEĞİL; gönderim onayı için ikinci mali yetkili
      ], { goren: ['ADMIN', 'TALEP', 'ORTAK', 'DEVIRLI'], sahip: 'ORTAK', ikinci: 'DEVIRLI' });
      await prisma.office.update({
        where: { tenantId: fx.tenantId },
        data: { bankAccounts: { create: { bankName: 'Sentetik', accountName: 'Sentetik büro', iban: 'TR000000000000000000000001', isDefault: true } } },
      });
      await prisma.messageTemplate.create({
        data: { tenantId: fx.tenantId, code: 'EXPENSE_REQUEST', name: 'PR5', category: 'EXPENSE_REQUEST', subject: '{{caseFileNumber}} - Masraf', body: '{{items}}\n{{totalAmount}}\n{{dueDate}}\n{{officeIban}}' },
      });
    });

    it('devirden ÖNCE: sayım yalnız doğrudan onaycıyı sayar (1)', async () => {
      expect((await viewOf(fx, await makeRow(fx, fx.ids.TALEP))).independentApproverCount).toBe(1);
    });

    it('devir F05 ucuyla kurulur ve ETKİNDİR: devirli kişi masraf GÖNDERİM onayını verebilir (pozitif kontrol)', async () => {
      const created = await post(fx.ids.ORTAK, '/approval-delegations', {
        delegateUserId: fx.ids.DEVIRLI,
        actionCodes: ['EXPENSE_REQUEST_SEND', 'CHANGE_STATUS'],
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      expect(created.status).toBe(201);
      delegationId = created.body.data.id as string;
      const list = await get(fx.ids.DEVIRLI, '/approval-delegations');
      expect(list.body.data).toEqual([expect.objectContaining({ id: delegationId, delegatorUserId: fx.ids.ORTAK, delegateUserId: fx.ids.DEVIRLI, status: 'ACTIVE' })]);

      // Aynı dosyanın masraf talebi için gönderim onayı istenir; devirli kişi DEVİR yetkisiyle onaylar.
      const expenseId = await makeSendable(fx.ids.TALEP);
      const sent = await post(fx.ids.TALEP, `/expense-requests/${expenseId}/send-email`);
      expect({ status: sent.status, approvalRequired: sent.body?.approvalRequired }).toEqual({ status: 201, approvalRequired: true });
      const approvalId = sent.body.approvalRequestId as string;
      expect((await post(fx.ids.DEVIRLI, `/office-approvals/${approvalId}/approve`)).status).toBe(201);
      const evidence = await prisma.auditLog.findFirstOrThrow({
        where: { tenantId: fx.tenantId, entityType: 'OFFICE_APPROVAL', entityId: approvalId, action: 'OFFICE_APPROVAL_APPROVED' },
      });
      expect(evidence).toMatchObject({ userId: fx.ids.DEVIRLI, metadata: { authority: 'DELEGATED', delegationId, delegatorUserId: fx.ids.ORTAK } });
      // Gönderim onayı dağıtım eksenini DEĞİŞTİRMEZ.
      expect((await prisma.expenseRequest.findUniqueOrThrow({ where: { id: expenseId } })).expenseApprovalStatus).toBe('PENDING_APPROVAL');
    });

    it('aynı devirli kişi DAĞITIM kararını veremez: approve ve reject 403 EXPENSE_APPROVER_NOT_ELIGIBLE; durum ve denetim değişmez', async () => {
      expect(delegationId).toEqual(expect.any(String));
      const active = await prisma.approvalDelegation.findUniqueOrThrow({ where: { id: delegationId } });
      expect(active.revokedAt).toBeNull();

      // Gönderim onayı verilen talebin kendisi de dahil: devir dağıtım kararına taşınmaz.
      for (const createdById of [fx.ids.TALEP, SYSTEM_EXPENSE_REQUESTER]) {
        const id = await makeSendable(createdById);
        for (const res of [await approve(fx.ids.DEVIRLI, id), await reject(fx.ids.DEVIRLI, id)]) {
          expect({ status: res.status, code: res.body?.code }).toEqual({ status: 403, code: 'EXPENSE_APPROVER_NOT_ELIGIBLE' });
        }
        expect(await snapshot(id)).toEqual(PENDING);
        expect(await prisma.expenseAuditLog.count({ where: { expenseRequestId: id, action: { startsWith: 'APPROVAL_' } } })).toBe(0);
      }
    });

    it('sayım devirli kişiyi SAYMAZ: devir etkinken de 1; ölçüm gerçek kararla aynı (yalnız doğrudan onaycı kabul edilir)', async () => {
      const m = await measure(fx, fx.ids.TALEP);
      expect(m).toMatchObject({ count: 1, accepted: ['ORTAK'], acceptedPersons: 1 });
      expect(m.refused.DEVIRLI).toBe('403:EXPENSE_APPROVER_NOT_ELIGIBLE');

      // Doğrudan onaycı talep edenin kendisiyse: devirli kişi bağımsız onaycı SAYILMAZ → 0.
      const own = await measure(fx, fx.ids.ORTAK);
      expect(own).toMatchObject({ count: 0, accepted: [], acceptedPersons: 0 });
      expect(own.refused).toMatchObject({ ORTAK: '400:SELF_APPROVAL_FORBIDDEN', DEVIRLI: '403:EXPENSE_APPROVER_NOT_ELIGIBLE' });
    });
  });

  // ───────────────────────── E. Açılış masrafı şartının kaynağı ─────────────────────────
  describe('E — masraf kapısı "müvekkil atanmış" bilgisini kanonik masraf hedefinden okur', () => {
    let fx: OfficeFixture;
    const READY = { isBlocked: false, blockingExpenses: [], totalPending: 0 };

    beforeAll(async () => {
      fx = await office('hedef', [], { goren: ['ADMIN'] });
    });

    /** Dövizli dosya; ardından eski kaynak (`Case.clientId`) ve kanonik kaynak (alacaklı CaseClient) AYRI AYRI ayarlanır. */
    const usdCase = async (label: string, shape: { caseClientId: boolean; creditorLink: boolean }) => {
      const caseId = await openCase(fx, `hedef-${label}`, { currency: 'USD', subCategory: 'DOVIZ', dues: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 10_000, dueDate: '2026-01-15' }] });
      await prisma.case.update({ where: { id: caseId }, data: { clientId: shape.caseClientId ? fx.clientId : null } });
      if (!shape.creditorLink) await prisma.caseClient.deleteMany({ where: { caseId } });
      const links = await prisma.caseClient.findMany({ where: { caseId }, select: { clientId: true, role: true } });
      expect(links).toEqual(shape.creditorLink ? [{ clientId: fx.clientId, role: 'ALACAKLI' }] : []);
      expect((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).clientId).toBe(shape.caseClientId ? fx.clientId : null);
      expect(await prisma.expenseRequest.count({ where: { caseId } })).toBe(0);
      return caseId;
    };
    const read = async (caseId: string) => ({
      gate: (await get(fx.ids.ADMIN, `/expense-requests/case/${caseId}/gate-status`)).body as Record<string, any>,
      summary: (await get(fx.ids.ADMIN, `/expense-requests/case/${caseId}/gate-summary`)).body as Record<string, any>,
      submit: (await get(fx.ids.ADMIN, `/expense-requests/case/${caseId}/can-perform/SUBMIT`)).body as Record<string, any>,
    });

    it.each([
      ['Case.clientId dolu + alacaklı ilişkisi var', { caseClientId: true, creditorLink: true }, true],
      ['Case.clientId BOŞ + alacaklı ilişkisi var (davranış değişti: artık kilitli)', { caseClientId: false, creditorLink: true }, true],
      ['Case.clientId dolu + alacaklı ilişkisi YOK (davranış değişti: artık kilitli değil)', { caseClientId: true, creditorLink: false }, false],
    ])('%s', async (_name, shape, blocked) => {
      const caseId = await usdCase(`${shape.caseClientId ? 'dolu' : 'bos'}-${shape.creditorLink ? 'bagli' : 'bagsiz'}`, shape);
      const { gate, summary, submit } = await read(caseId);

      if (!blocked) {
        expect(gate).toEqual(READY);
        expect(summary).toMatchObject({ isBlocked: false, canSubmitToUyap: true, message: 'UYAP işlemleri için hazır.' });
        expect(submit).toMatchObject({ canPerform: true });
        return;
      }
      expect(gate).toMatchObject({ isBlocked: true, blockingExpenses: [], totalPending: 0, openingExpense: { status: 'NOT_DETERMINED', clientAssigned: true } });
      // Hedef VAR: tamamlama yolu "alacaklı müvekkil bağlanmalı" adımıyla BAŞLAMAZ.
      expect(String(gate.openingExpense.completionPath).startsWith(OPENING_EXPENSE_TARGET_MISSING_STEP)).toBe(false);
      expect(gate.message).not.toContain('müvekkil atanmamış');
      expect(summary).toMatchObject({ isBlocked: true, canSubmitToUyap: false, canSendNotification: false, openingExpense: { clientAssigned: true } });
      expect(submit).toMatchObject({ canPerform: false });
    });

    it('Case.clientId BOŞ + alacaklı ilişkisi YOK: müvekkili yazılı olmayan dosyanın masraf kapısı herkese kapalıdır (owner kararı 27.12.2026, soru 17-B)', async () => {
      const caseId = await usdCase('bos-bagsiz', { caseClientId: false, creditorLink: false });
      for (const path of ['gate-status', 'gate-summary', 'can-perform/SUBMIT']) {
        const res = await get(fx.ids.ADMIN, `/expense-requests/case/${caseId}/${path}`);
        expect({ path, status: res.status, code: res.body?.code }).toEqual({ path, status: 403, code: 'CLIENT_FINANCE_SCOPE_DENIED' });
      }
    });

    it('kapı ile masraf yazım yolu AYNI kaynağı kullanır: hedefsiz dosyada talep oluşturulamaz (409 EXPENSE_TARGET_MISSING), hedefli dosyada oluşturulur', async () => {
      const item = { type: 'BASVURMA_HARCI', description: 'PR5 elle talep', amount: 120 };
      const noTarget = await usdCase('yazim-hedefsiz', { caseClientId: true, creditorLink: false });
      const refused = await post(fx.ids.ADMIN, '/expense-requests', { idempotencyKey: randomUUID(), caseId: noTarget, items: [item] });
      expect({ status: refused.status, code: refused.body?.code }).toEqual({ status: 409, code: 'EXPENSE_TARGET_MISSING' });

      const withTarget = await usdCase('yazim-hedefli', { caseClientId: false, creditorLink: true });
      const created = await post(fx.ids.ADMIN, '/expense-requests', { idempotencyKey: randomUUID(), caseId: withTarget, items: [item] });
      expect(created.status).toBe(201);
      expect((await prisma.expenseRequest.findUniqueOrThrow({ where: { id: created.body.id } })).clientId).toBe(fx.clientId);
    });

    it('başka büronun alacaklı ilişkisi hedef sayılmaz; başka büronun kullanıcısı kapıyı okuyamaz', async () => {
      const foreign = await office('hedef-diger', [], { goren: [] });
      const caseId = await usdCase('yabanci', { caseClientId: false, creditorLink: false });
      // Dosyaya başka büronun müvekkili alacaklı olarak bağlanmış olsa da (kurulum: doğrudan veritabanı) bu büro için hedef yoktur.
      await prisma.caseClient.create({ data: { caseId, clientId: foreign.clientId, role: 'ALACAKLI' } });
      await grantClientFinance(prisma, fx.tenantId, fx.ids.ADMIN, foreign.clientId); // ölçülen kural mali izin değil, hedefin bürosudur
      expect((await read(caseId)).gate).toEqual(READY);

      const denied = await get(foreign.ids.ADMIN, `/expense-requests/case/${caseId}/gate-status`);
      expect(denied.status).toBe(404);
    });
  });
});

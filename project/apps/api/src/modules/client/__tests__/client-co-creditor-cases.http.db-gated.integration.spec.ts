// ClientController grafiği (PoaService vb.) `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir.
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CASE_VIEW_ALL_KEY, CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import { CaseViewScopeService } from '../../case/case-view-scope.service';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ClientCasesReadService } from '../client-cases-read.service';
import { ClientController } from '../client.controller';
import { ClientService } from '../client.service';
import { grantClientFinance } from '../../../../test/finance-access';

/**
 * F06 R03 PR-6 (owner kararı CL-R06) — ortak alacaklı gösterimi: gerçek HTTP + tek kullanımlık PostgreSQL.
 *
 * Kural: müvekkilin dosyası = `Case.clientId` o müvekkil YA DA `CaseClient`'ta ALACAKLI / ORTAK_ALACAKLI.
 * Ölçülen okuma noktaları: GET /clients (`_count.cases`, liste + arama) ve GET /clients/:clientId/cases.
 * Bütün veri sentetiktir. Kod okuması erişim kanıtı değildir; bu spec yalnız yalıtılmış DB'deki davranışı ölçer.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('CL-R06 co-creditor display requires TEST_DATABASE_URL in CI.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaService) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
    if (!user || !user.isActive) throw new UnauthorizedException();
    req.user = user; // gerçek rol (VIEWER dahil); sahte yükseltilmiş iddia yok
    return true;
  }
}

describeDb('CL-R06 ortak alacaklı gösterimi — müvekkil dosya sayısı ve müvekkilin dosyaları (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const suffix = randomUUID().slice(0, 8);
  const T = `test-clr06-a-${suffix}`;
  const F = `test-clr06-b-${suffix}`;
  const originalFlag = process.env[CASE_VIEW_SCOPE_FLAG];
  let db: PrismaService;
  let app: INestApplication;
  let scopeService: CaseViewScopeService;

  const client: Record<string, string> = {};
  const k: Record<string, string> = {};
  const u: Record<string, string> = {};
  const DAY = 24 * 60 * 60 * 1000;

  const get = (actor: string, path: string) => request(app.getHttpServer()).get(path).set('x-test-user-id', actor);
  const withFlag = async <R>(value: 'true' | undefined, run: () => Promise<R>): Promise<R> => {
    const before = process.env[CASE_VIEW_SCOPE_FLAG];
    if (value === undefined) delete process.env[CASE_VIEW_SCOPE_FLAG];
    else process.env[CASE_VIEW_SCOPE_FLAG] = value;
    try {
      return await run();
    } finally {
      if (before === undefined) delete process.env[CASE_VIEW_SCOPE_FLAG];
      else process.env[CASE_VIEW_SCOPE_FLAG] = before;
    }
  };
  const idsOf = (body: { cases: Array<{ id: string }> }) => body.cases.map((row) => row.id);
  const keyOf = (id: string) => Object.entries(k).find(([, value]) => value === id)?.[0] ?? id;
  const keysOf = (body: { cases: Array<{ id: string }> }) => idsOf(body).map(keyOf);

  beforeAll(async () => {
    delete process.env[CASE_VIEW_SCOPE_FLAG]; // varsayılan: bayrak KAPALI; açık senaryolar withFlag ile
    db = new PrismaService({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    scopeService = new CaseViewScopeService(db, new WorkScopePermissionService(db, new AuditService(db)));
    const identity = new DbUserIdentityGuard(() => db);
    const moduleRef = await Test.createTestingModule({
      controllers: [ClientController],
      providers: [
        { provide: ClientService, useFactory: () => new ClientService(db, new AuditService(db), {} as never, undefined, undefined, undefined, scopeService) },
        { provide: ClientIntakeLinkService, useValue: {} },
        { provide: ClientCasesReadService, useFactory: () => new ClientCasesReadService(db, scopeService) },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(identity)
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();

    for (const id of [T, F]) await db.tenant.create({ data: { id, slug: id, name: 'Sentetik CL-R06 bürosu' } });

    const mkClient = async (key: string, tenantId: string) => {
      client[key] = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', name: `CLR06 ${key} ${suffix}` } })).id;
    };
    for (const key of ['A', 'B', 'C', 'D', 'E', 'G']) await mkClient(key, T);
    await mkClient('AF', F);

    const mkActor = async (key: string, kind: 'lawyer' | 'staff', tenantId = T, role: 'USER' | 'VIEWER' = 'USER') => {
      const user = await db.user.create({ data: { tenantId, role, email: `${key}-${suffix}@example.test`, name: 'Sentetik', surname: key } });
      u[key] = user.id;
      if (kind === 'lawyer') return (await db.lawyer.create({ data: { tenantId, userId: user.id, name: 'Sentetik', surname: key } })).id;
      return (await db.staffMember.create({ data: { tenantId, userId: user.id, firstName: 'Sentetik', lastName: key, staffType: 'DIGER' } })).id;
    };
    const L = {
      full: await mkActor('full', 'lawyer'),
      creator: await mkActor('creator', 'lawyer'),
      allow: await mkActor('allow', 'lawyer'),
      viewer: await mkActor('viewer', 'lawyer', T, 'VIEWER'),
      outsider: await mkActor('outsider', 'lawyer'),
      dActor: await mkActor('dActor', 'lawyer'),
      foreign: await mkActor('foreign', 'lawyer', F),
    };
    const S = { narrow: await mkActor('narrow', 'staff') };

    // updatedAt açıkça verilir → sıralama (updatedAt desc) kararlı biçimde ölçülür.
    const base = Date.now();
    let order = 0;
    const mkCase = async (key: string, tenantId: string, data: Record<string, unknown> = {}) => {
      order += 1;
      k[key] = (
        await db.case.create({
          data: { tenantId, fileNumber: `CLR06-${key}-${suffix}`, type: 'GENERAL_EXECUTION', updatedAt: new Date(base - order * 60_000), ...data } as never,
        })
      ).id;
    };
    const link = (caseKey: string, clientKey: string, role?: string) =>
      db.caseClient.create({ data: { caseId: k[caseKey], clientId: client[clientKey], ...(role ? { role } : {}) } });

    // (1) A birincil + CaseClient ALACAKLI
    await mkCase('k1', T, { clientId: client.A, principalAmount: 1234.5 });
    await link('k1', 'A', 'ALACAKLI');
    // (2) B birincil + A ORTAK_ALACAKLI (tutarlı: D05-3 iki satırda da dosyanın bütünü)
    await mkCase('k2', T, { clientId: client.B, principalAmount: 900 });
    await link('k2', 'B', 'ALACAKLI');
    await link('k2', 'A', 'ORTAK_ALACAKLI');
    // (3) Case.clientId = NULL + A ORTAK_ALACAKLI (boş değer tuzağı)
    await mkCase('k3', T, { clientId: null });
    await link('k3', 'A', 'ORTAK_ALACAKLI');
    // (4) Case.clientId = NULL + A ALACAKLI; oluşturan = creator
    await mkCase('k4', T, { clientId: null, createdById: u.creator });
    await link('k4', 'A', 'ALACAKLI');
    // (5) A yalnız Case.clientId ile bağlı; CaseClient satırı YOK
    await mkCase('k5', T, { clientId: client.A });
    // (6) A ve C alacaklı OLMAYAN rolde — sayılmaz, listelenmez
    await mkCase('k6', T, { clientId: client.B });
    await link('k6', 'B', 'ALACAKLI');
    await link('k6', 'A', 'MUDAHIL');
    await link('k6', 'C', 'MUDAHIL');
    // (7) arşivli: listede de sayımda da yok (FINAL-R03 D05-5: tek tanım)
    await mkCase('k7', T, { clientId: client.A, isArchived: true });
    await link('k7', 'A', 'ALACAKLI');
    await mkCase('k7b', T, { clientId: null, isArchived: true });
    await link('k7b', 'A', 'ORTAK_ALACAKLI');
    // (8) başka büro: aynı desen + büro A müvekkilini başka büronun dosyasına bağlayan satır (büro sınırı sınaması)
    await mkCase('f1', F, { clientId: client.AF });
    await link('f1', 'AF', 'ALACAKLI');
    await mkCase('f2', F, { clientId: null });
    await link('f2', 'A', 'ORTAK_ALACAKLI');
    await link('f2', 'AF', 'ORTAK_ALACAKLI');
    // NOT ölçümü için: D'nin biri görünür, biri bütün ilişki alanları BOŞ dosyası; E'nin tek, boş alanlı ama kapsamdaki dosyası
    await mkCase('d1', T, { clientId: client.D });
    await link('d1', 'D', 'ALACAKLI');
    await mkCase('d2', T, { clientId: null });
    await link('d2', 'D', 'ORTAK_ALACAKLI');
    await mkCase('e1', T, { clientId: null });
    await link('e1', 'E', 'ORTAK_ALACAKLI');
    // G: birincil müvekkilin KENDİ CaseClient satırı alacaklı olmayan rolde → dosya yalnız birincil yoldan, bir kez sayılır
    await mkCase('g1', T, { clientId: client.G });
    await link('g1', 'G', 'MUDAHIL');

    const onCase = (caseKey: string, lawyerId: string) => db.caseLawyer.create({ data: { caseId: k[caseKey], lawyerId } });
    for (const key of ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k7b']) {
      await onCase(key, L.full);
      await onCase(key, L.viewer);
    }
    await onCase('g1', L.full);
    await onCase('k1', L.creator);
    await onCase('k1', L.allow);
    await onCase('d1', L.dActor);
    await onCase('e1', L.dActor);
    await onCase('f1', L.foreign);
    await onCase('f2', L.foreign);
    await db.caseStaff.create({ data: { caseId: k.k3, staffMemberId: S.narrow, roleOnCase: 'KONTROL', canView: true } });
    await db.permissionGrant.create({ data: { tenantId: T, subjectUserId: u.allow, permissionKey: CASE_VIEW_ALL_KEY, effect: 'ALLOW', scope: 'GLOBAL' } });

    // Soru 61 (A): tahsilat toplamını yalnız dosyanın bütün müvekkillerine mali izinli kişi görür. k2: A + B; k3: A.
    await grantClientFinance(db, T, u.full, client.A, client.B);
    await grantClientFinance(db, T, u.narrow, client.A);

    // Finansal özet (k3; Case.clientId boş): alacak kalemleri, tahsilatlar (bekletmesiz / HELD / HELD olmayan bekletme / iptal), masraf, son işlem.
    for (const demandedAmount of [700, 50]) {
      await db.claimItem.create({ data: { tenantId: T, caseId: k.k3, itemType: 'PRINCIPAL', originalAmount: demandedAmount, demandedAmount, amount: demandedAmount } as never });
    }
    const collection = async (amount: number, status: 'CONFIRMED' | 'CANCELLED', hold?: 'HELD' | 'REVERSED', caseKey = 'k3') => {
      const row = await db.collection.create({
        data: { tenantId: T, caseId: k[caseKey], amount, type: 'TAHSILAT', date: new Date(base - DAY), idempotencyKey: `clr06-${randomUUID()}`, status } as never,
      });
      if (hold) {
        await db.collectionAllocationHold.create({
          data: { tenantId: T, caseId: k[caseKey], collectionId: row.id, amount, holdReason: 'ON_BEHALF_DEBTOR_REQUIRED', status: hold, ...(hold === 'REVERSED' ? { reversedAt: new Date(base) } : {}) } as never,
        });
      }
    };
    await collection(100, 'CONFIRMED'); // bekletme satırı YOK (boş ilişki) → sayılmalı
    await collection(50, 'CONFIRMED', 'HELD'); // mahsubu bekliyor → sayılmaz
    await collection(20, 'CONFIRMED', 'REVERSED'); // bekletme satırı var ama HELD değil → sayılır
    await collection(7, 'CANCELLED'); // iptal → sayılmaz
    await collection(300, 'CONFIRMED', undefined, 'k2');
    await db.expenseRequest.create({ data: { tenantId: T, caseId: k.k3, clientId: client.A, createdById: u.full, totalAmount: 30, paidTotal: 10, currency: 'TRY' } as never });
    await db.caseLifecycle.create({ data: { caseId: k.k3, stage: 'INITIAL', action: 'TEBLIGAT', createdAt: new Date(base - 10 * DAY) } });
    await db.caseLifecycle.create({ data: { caseId: k.k3, stage: 'INITIAL', action: 'NOT_EKLENDI', createdAt: new Date(base) } }); // "son işlem" kümesinde değil
  });

  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[CASE_VIEW_SCOPE_FLAG];
    else process.env[CASE_VIEW_SCOPE_FLAG] = originalFlag;
    await app?.close();
    if (db) {
      for (const tenantId of [T, F]) {
        await db.permissionGrant.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.collectionAllocationHold.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.collection.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.expenseRequest.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.claimItem.deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
      for (const tenantId of [T, F]) {
        await db.case.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.client.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.staffMember.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.lawyer.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
      }
      await db.$disconnect();
    }
  });

  describe('GET /clients/:clientId/cases — müvekkilin dosyaları', () => {
    it('liste ve total TAM beklenen dosyalar: boş Case.clientId (3) ve (4) DÜŞMEZ; her dosya bir kez; sıra updatedAt desc', async () => {
      const res = await get(u.full, `/clients/${client.A}/cases?limit=100`).expect(200);
      expect(keysOf(res.body)).toEqual(['k1', 'k2', 'k3', 'k4', 'k5']);
      expect(res.body.total).toBe(5);
      expect(res.body).toMatchObject({ page: 1, limit: 100 });
      expect(new Set(idsOf(res.body)).size).toBe(5);
      // alacaklı olmayan rol (6), arşivli (7) ve başka büronun dosyaları (8) yok
      for (const hidden of ['k6', 'k7', 'k7b', 'f1', 'f2']) expect(idsOf(res.body)).not.toContain(k[hidden]);
    });

    it('clientRole: CaseClient rolü; yalnız Case.clientId ile bağlı dosyada ALACAKLI', async () => {
      const res = await get(u.full, `/clients/${client.A}/cases?limit=100`).expect(200);
      const roles = Object.fromEntries(res.body.cases.map((row: { id: string; clientRole: string }) => [keyOf(row.id), row.clientRole]));
      expect(roles).toEqual({ k1: 'ALACAKLI', k2: 'ORTAK_ALACAKLI', k3: 'ORTAK_ALACAKLI', k4: 'ALACAKLI', k5: 'ALACAKLI' });
      const forB = await get(u.full, `/clients/${client.B}/cases`).expect(200);
      expect(keysOf(forB.body)).toEqual(['k2', 'k6']);
      expect(forB.body.total).toBe(2);
      expect(forB.body.cases.map((row: { clientRole: string }) => row.clientRole)).toEqual(['ALACAKLI', 'ALACAKLI']);
    });

    it('satır yalnız seçilmiş alanları taşır; finansal özet dosya listesi tanımlarıyla (bekletmesiz tahsilat DÜŞMEZ, HELD sayılmaz)', async () => {
      const res = await get(u.full, `/clients/${client.A}/cases?limit=100`).expect(200);
      const row = (key: string) => res.body.cases.find((item: { id: string }) => item.id === k[key]);
      expect(Object.keys(row('k3')).sort()).toEqual(
        ['caseDate', 'caseStatus', 'claimTotals', 'clientRole', 'currency', 'daysUntilPassive', 'expenseCollected', 'expenseTotals', 'fileNumber', 'hasMultipleCreditors', 'id', 'lastActionDate',
          'lastAutoActionAt', 'principalAmount', 'status', 'totalClaim', 'totalCollected', 'totalExpense', 'updatedAt'],
      );
      expect(row('k3')).toMatchObject({
        fileNumber: `CLR06-k3-${suffix}`, status: 'ACTIVE', currency: 'TRY', principalAmount: null,
        totalClaim: 750, // alacak kalemi var → talep tutarları toplamı
        totalCollected: 120, // 100 (bekletme satırı yok) + 20 (bekletme HELD değil); 50 HELD ve 7 iptal hariç
        totalExpense: 30, expenseCollected: 10,
        daysUntilPassive: 355, // 365 − 10 gün (TEBLIGAT); kümede olmayan olay "son işlem" sayılmaz
      });
      expect(typeof row('k3').lastActionDate).toBe('string');
      expect(row('k1')).toMatchObject({ principalAmount: 1234.5, totalClaim: 1234.5, totalCollected: 0, totalExpense: 0, expenseCollected: 0, lastActionDate: null, daysUntilPassive: null });
    });

    describe('FINAL R01 D05-3 (owner kararı: B) — çok alacaklı dosya satırı', () => {
      type Row = { id: string; hasMultipleCreditors: boolean; totalClaim: number; totalCollected: number };
      const rowsOf = async (clientId: string, actor = u.full) => {
        const res = await get(actor, `/clients/${clientId}/cases?limit=100`).expect(200);
        return { text: res.text, byKey: Object.fromEntries((res.body.cases as Row[]).map((row) => [keyOf(row.id), row])) };
      };
      const flags = (rows: { byKey: Record<string, Row> }) => Object.fromEntries(Object.entries(rows.byKey).map(([key, row]) => [key, row.hasMultipleCreditors]));

      it('satır dosyanın birden çok alacaklısı olduğunu bildirir; tek alacaklıda ve müdahil tarafta bildirmez', async () => {
        // k2: B birincil + A ortak. k3: A "ortak alacaklı" rolünde; öteki alacaklı müvekkil olarak kayıtlı değil.
        expect(flags(await rowsOf(client.A))).toEqual({ k1: false, k2: true, k3: true, k4: false, k5: false });
        expect(flags(await rowsOf(client.B))).toEqual({ k2: true, k6: false }); // birincil alacaklının satırı da; k6: müdahiller alacaklı değil
        expect(flags(await rowsOf(client.G))).toEqual({ g1: false });
      });

      it('pay hesaplanmaz: iki alacaklının satırında da dosyanın bütün tutarı; öteki alacaklının kimliği dönmez', async () => {
        const [forA, forB] = [await rowsOf(client.A), await rowsOf(client.B)];
        for (const row of [forA.byKey.k2, forB.byKey.k2]) expect(row).toMatchObject({ totalClaim: 900, totalCollected: 300 });
        expect(forA.text).not.toContain(client.B);
        expect(forB.text).not.toContain(client.A);
      });

      it('birincil müvekkil yalnız Case.clientId ile, öteki alacaklı CaseClient ile bağlıysa iki satır da çok alacaklıdır', async () => {
        const lawyer = await db.lawyer.findFirstOrThrow({ where: { userId: u.dActor } });
        const { id } = await db.case.create({
          data: {
            tenantId: T, fileNumber: `CLR06-iki-${suffix}`, type: 'GENERAL_EXECUTION', clientId: client.D,
            caseClients: { create: { clientId: client.E, role: 'ALACAKLI' } }, lawyers: { create: { lawyerId: lawyer.id } },
          } as never,
        });
        try {
          for (const clientId of [client.D, client.E]) expect((await rowsOf(clientId, u.dActor)).byKey[id]).toMatchObject({ hasMultipleCreditors: true });
        } finally {
          await db.case.delete({ where: { id } });
        }
      });
    });

    it('sayfalama: total aynı where ile; sayfalar ayrık ve birleşimi tam küme', async () => {
      const pages = [] as string[][];
      for (const page of [1, 2, 3]) {
        const res = await get(u.full, `/clients/${client.A}/cases?limit=2&page=${page}`).expect(200);
        expect(res.body.total).toBe(5);
        pages.push(keysOf(res.body));
      }
      expect(pages).toEqual([['k1', 'k2'], ['k3', 'k4'], ['k5']]);
      expect((await get(u.full, `/clients/${client.A}/cases?limit=2&page=9`).expect(200)).body).toMatchObject({ cases: [], total: 5 });
    });

    it.each(['limit=0', 'limit=201', 'limit=501', 'limit=abc', 'limit=-1', 'limit=1.5', 'page=0', 'page=x', 'page=100001', 'page=999999999&limit=200', 'page=999999999&limit=500', 'page=99999999999999999999'])('geçersiz %s → 400', async (query) => {
      await get(u.full, `/clients/${client.A}/cases?${query}`).expect(400);
    });

    it('dosyası olmayan (alacaklı rolü bulunmayan) müvekkil: boş liste, total 0', async () => {
      const res = await get(u.full, `/clients/${client.C}/cases`).expect(200);
      expect(res.body).toMatchObject({ cases: [], total: 0 });
    });

    it('başka büro / kapsam dışı / yok: mevcut müvekkil okuma uçlarıyla AYNI 404; gövdede dosya verisi yok', async () => {
      const cases: Array<[string, string]> = [
        [u.foreign, client.A], // başka büronun aktörü (kendi bürosunda A'ya bağlı dosyada avukat olsa da)
        [u.full, client.AF], // başka büronun müvekkili
        [u.outsider, client.A], // aynı büro, müvekkilin hiçbir dosyasında değil
        [u.full, `yok-${suffix}`],
      ];
      for (const [actor, target] of cases) {
        const res = await get(actor, `/clients/${target}/cases`).expect(404);
        const reference = await get(actor, `/clients/${target}/operating-snapshot`).expect(404);
        expect(res.body).toEqual(reference.body);
        expect(JSON.stringify(res.body)).not.toContain('CLR06-');
      }
      // başka büronun aktörü kendi müvekkilini okur; büro A'nın dosyaları sızmaz
      const own = await get(u.foreign, `/clients/${client.AF}/cases`).expect(200);
      expect(keysOf(own.body)).toEqual(['f1', 'f2']);
    });

    it('pasif müvekkil: mevcut uçlarla aynı 404', async () => {
      const passive = await db.client.create({ data: { tenantId: T, type: 'INDIVIDUAL', name: `CLR06 pasif ${suffix}`, isActive: false } });
      const row = await db.case.create({ data: { tenantId: T, fileNumber: `CLR06-pasif-${suffix}`, type: 'GENERAL_EXECUTION', clientId: passive.id } });
      await db.caseClient.create({ data: { caseId: row.id, clientId: passive.id } });
      const lawyer = await db.lawyer.findFirstOrThrow({ where: { userId: u.full } });
      await db.caseLawyer.create({ data: { caseId: row.id, lawyerId: lawyer.id } });
      const res = await get(u.full, `/clients/${passive.id}/cases`).expect(404);
      expect(res.body).toEqual((await get(u.full, `/clients/${passive.id}/operating-snapshot`).expect(404)).body);
    });

    it('VIEWER: mevcut müvekkil okuma kapısı aynen geçerli (dosyada atanmış olsa da 403; yeni uç kapıyı genişletmez)', async () => {
      const res = await get(u.viewer, `/clients/${client.A}/cases`).expect(403);
      const reference = await get(u.viewer, `/clients/${client.A}/operating-snapshot`).expect(403);
      expect(res.body).toEqual(reference.body);
      await get(u.viewer, '/clients').expect(403);
    });
  });

  describe('GET /clients — `_count.cases` (liste ve arama)', () => {
    const countsFrom = (rows: Array<{ id: string; _count?: { cases: number } }>) =>
      Object.fromEntries(Object.entries(client).filter(([, id]) => rows.some((row) => row.id === id)).map(([key, id]) => [key, rows.find((row) => row.id === id)?._count?.cases]));

    it('liste: A, B, C için kurala göre ayrık dosya sayısı (arşivli, başka büro ve alacaklı olmayan rol hariç)', async () => {
      const rows = (await get(u.full, '/clients').expect(200)).body.data;
      // A: k1,k2,k3,k4,k5; arşivli k7,k7b sayılmaz (D05-5). B: k2,k6. C: yalnız MUDAHIL → 0.
      // G: Case.clientId = G, kendi CaseClient satırı MUDAHIL → birincil yoldan tam 1.
      expect(countsFrom(rows)).toEqual({ A: 5, B: 2, C: 0, G: 1 });
      for (const row of rows) expect(Object.keys(row._count)).toEqual(['cases']);
      const forG = await get(u.full, `/clients/${client.G}/cases`).expect(200);
      expect(forG.body).toMatchObject({ total: 1, cases: [{ id: k.g1, clientRole: 'ALACAKLI' }] });
    });

    it('sayfa üst sınırındaki geçerli istek 200 (boş sayfa); taşma 500 üretmez', async () => {
      const res = await get(u.full, `/clients/${client.A}/cases?page=100000&limit=200`).expect(200);
      expect(res.body).toMatchObject({ cases: [], total: 5, page: 100000, limit: 200 });
    });

    it('arama yolu aynı sayıları verir', async () => {
      const rows = (await get(u.full, `/clients?search=${suffix}`).expect(200)).body.data;
      expect(countsFrom(rows)).toEqual({ A: 5, B: 2, C: 0, G: 1 });
    });

    it('müvekkil sayısından bağımsız sabit sorgu: liste için TEK sayım sorgusu; belleğe CaseClient / Case satırı çekilmez', async () => {
      const raw = jest.spyOn(db, '$queryRaw');
      const memberships = jest.spyOn(db.caseClient, 'findMany');
      const groupBy = jest.spyOn(db.case, 'groupBy');
      try {
        const rows = (await get(u.full, '/clients').expect(200)).body.data;
        expect(rows.length).toBeGreaterThanOrEqual(4);
        expect(raw).toHaveBeenCalledTimes(1);
        expect(memberships).not.toHaveBeenCalled();
        expect(groupBy).not.toHaveBeenCalled();
      } finally {
        raw.mockRestore();
        memberships.mockRestore();
        groupBy.mockRestore();
      }
    });

    it('başka büro: büro A müvekkili başka büronun listesinde yok; başka büronun dosyası A sayısına girmez', async () => {
      const rows = (await get(u.foreign, '/clients').expect(200)).body.data;
      expect(rows.map((row: { id: string }) => row.id)).toEqual([client.AF]);
      expect(rows[0]._count.cases).toBe(2); // f1 (birincil) + f2 (ortak alacaklı, Case.clientId boş)
    });
  });

  describe('dosya görünüm kapsamı bayrağı AÇIK — Prisma NOT / boş değer tuzağı', () => {
    it('dar kapsamlı aktör yalnız kapsamındaki dosyayı alır; Case.clientId boş ama kapsamdaki dosya DÜŞMEZ', async () => {
      await withFlag('true', async () => {
        const narrow = await get(u.narrow, `/clients/${client.A}/cases?limit=100`).expect(200);
        expect(keysOf(narrow.body)).toEqual(['k3']); // personel canView; Case.clientId = NULL, sorumlu / oluşturan alanları NULL
        expect(narrow.body.total).toBe(1);
        expect(narrow.body.cases[0]).toMatchObject({ clientRole: 'ORTAK_ALACAKLI', totalCollected: 120 });

        const creator = await get(u.creator, `/clients/${client.A}/cases?limit=100`).expect(200);
        expect(keysOf(creator.body)).toEqual(['k1', 'k4']); // k1: dosya avukatı; k4: oluşturan (Case.clientId = NULL)
        expect(creator.body.total).toBe(2);
      });
    });

    it('büro geneli izin (ALLOW) → daraltma yok; bayrak KAPALI → dar aktör de bütün dosyaları görür (bugünkü davranış)', async () => {
      await withFlag('true', async () => {
        const res = await get(u.allow, `/clients/${client.A}/cases?limit=100`).expect(200);
        expect(keysOf(res.body)).toEqual(['k1', 'k2', 'k3', 'k4', 'k5']);
      });
      const off = await get(u.narrow, `/clients/${client.A}/cases?limit=100`).expect(200);
      expect(keysOf(off.body)).toEqual(['k1', 'k2', 'k3', 'k4', 'k5']);
    });

    it('bayrak açık + kapsam servisi yok → 403 (fail-closed); sorgu kurulmaz', async () => {
      await withFlag('true', async () => {
        const bare = new ClientCasesReadService(db);
        const find = jest.spyOn(db.case, 'findMany');
        try {
          await expect(bare.listClientCases(client.A, T, u.full)).rejects.toMatchObject({ status: 403, response: { code: 'CASE_VIEW_SCOPE_UNRESOLVED' } });
          expect(find).not.toHaveBeenCalled();
        } finally {
          find.mockRestore();
        }
      });
    });

    it('D05-5: `_count.cases` dosya görünüm kapsamıyla DARALIR (müvekkil ekranındaki total ile aynı)', async () => {
      await withFlag('true', async () => {
        const rows = (await get(u.narrow, '/clients').expect(200)).body.data;
        expect(rows.find((row: { id: string }) => row.id === client.A)._count.cases).toBe(1); // yalnız k3
      });
    });

    it('kapsam dışı, bütün ilişki alanları boş dosya yeni uçta GELMEZ; kapsamdaki boş alanlı dosya gelir', async () => {
      await withFlag('true', async () => {
        const forD = await get(u.dActor, `/clients/${client.D}/cases`).expect(200);
        expect(keysOf(forD.body)).toEqual(['d1']);
        expect(forD.body.total).toBe(1);
        const forE = await get(u.dActor, `/clients/${client.E}/cases`).expect(200);
        expect(keysOf(forE.body)).toEqual(['e1']);
      });
    });

    /**
     * ÖLÇÜM (bu PR'da değişmeyen komşu kod): CaseViewScopeService.assertAllClientCasesVisible `NOT: scope` kullanır.
     * Yeni uç bu kapıyı ÇAĞIRMAZ. Aşağıdaki iddialar kapının gerçek veritabanındaki bugünkü davranışını sabitler.
     */
    it('ölçüm — assertAllClientCasesVisible (NOT: scope) boş alanlı dosyada', async () => {
      await withFlag('true', async () => {
        // Kapı önce müvekkil mali iznini sorar: izinsiz kişi dosyaların durumunu öğrenemez; gizli dosya denetimi yalnız izinli kişide ölçülür.
        await expect(scopeService.assertAllClientCasesVisible(T, u.dActor, client.E)).rejects.toMatchObject({ response: { code: 'CLIENT_FINANCE_SCOPE_DENIED' } });
        await grantClientFinance(db, T, u.dActor, client.D, client.E);
        // E: tek dosyası boş alanlı ama aktörün kapsamında → gizli dosya yok → geçer.
        await expect(scopeService.assertAllClientCasesVisible(T, u.dActor, client.E)).resolves.toBeUndefined();
        // D: d2 kapsam dışı ve Case.clientId / sorumlu / oluşturan alanlarının HEPSİ boş → gizli dosya VAR → 403 beklenir.
        await expect(scopeService.assertAllClientCasesVisible(T, u.dActor, client.D)).rejects.toMatchObject({ status: 403, response: { code: 'CASE_VIEW_SCOPE_CLIENT_TOTAL' } });
      });
    });
  });
});

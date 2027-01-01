// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir.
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
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AutomationModule } from '../../automation/automation.module';
import { CaseModule } from '../../case/case.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { grantClientFinance } from '../../../../test/finance-access';
import { useTariff2026 } from '../../tariff/__tests__/tariff-2026.fixture';

useTariff2026();

/**
 * Elle ve paket masraf talebi — İSTEK ANAHTARI (F06 R03 PR-1). GERÇEK HTTP + disposable PostgreSQL, sentetik veri.
 *
 * Ölçülen kusur (main 7f842f6a5): POST /expense-requests ve POST /expense-requests/from-package anahtar almıyor; aynı
 * gövdenin tekrarı ikinci talebi, ikinci RECORDED günlüğünü ve (avukat karşıladıysa) ikinci bakiye kredisini yazıyor.
 *
 * Sözleşme: anahtar bu iki uçta zorunlu (eksik → 400); aynı anahtar + içerik tek talep (`idempotentReplay`); farklı içerik /
 * hedef → 409 IDEMPOTENCY_KEY_CONFLICT; iptal edilmiş talebin anahtarı → 409 IDEMPOTENCY_KEY_CANCELLED; `automation:` öneki
 * üç kullanıcı ucunda (elle, paket, aşama) 400; iki ayrı meşru anahtar iki talep yazar (genel "ikinci talep yasağı" yok).
 * Paket yolunun kalem satırı / paket kodu yazmama davranışı DEĞİŞMEZ.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('USER-EXPENSE-IDEMPOTENCY DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

const PRODUCTION_VALIDATION_OPTIONS = { whitelist: true, forbidNonWhitelisted: true, transform: true } as const;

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

describeWithDisposableDb('Elle ve paket masraf talebi istek anahtarı — tekrar, çakışma, eşzamanlılık (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(300_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  let tenantId: string;
  let otherTenantId: string;
  let adminId: string;
  let viewerId: string;
  let otherAdminId: string;
  let clientId: string;
  let secondClientId: string;
  let caseId: string;
  let twoCreditorCaseId: string;
  const suffix = randomUUID().slice(0, 8);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    const identity = new DbUserIdentityGuard(() => prisma);
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule, AutomationModule],
    })
      .overrideGuard(JwtAuthGuard).useValue(identity)
      .overrideGuard(AuthGuard('jwt')).useValue(identity)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(PRODUCTION_VALIDATION_OPTIONS));
    await app.init();
    // Eşzamanlı isteklerde supertest'in paylaşılan sunucuyu kapatmaması için uygulama kendi portunda dinler.
    await app.listen(0, '127.0.0.1');
    for (const job of app.get(SchedulerRegistry, { strict: false }).getCronJobs().values()) job.stop();

    tenantId = `test-ci-ueik-${suffix}`;
    otherTenantId = `test-ci-ueik-b-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI UEIK', slug: tenantId } });
    await prisma.tenant.create({ data: { id: otherTenantId, name: 'CI UEIK B', slug: otherTenantId } });
    adminId = (await prisma.user.create({ data: { tenantId, email: `admin-ueik-${suffix}@example.test`, name: 'admin', surname: 'UEIK', role: 'ADMIN' } })).id;
    // F07 K12 / K5: iptal ve avukatın karşıladığı talep ortak / yönetici yetkisi ister.
    await prisma.lawyer.create({ data: { tenantId, userId: adminId, name: 'admin', surname: 'UEIK', lawyerRank: 'PARTNER' } });
    viewerId = (await prisma.user.create({ data: { tenantId, email: `viewer-ueik-${suffix}@example.test`, name: 'viewer', surname: 'UEIK', role: 'VIEWER' } })).id;
    otherAdminId = (await prisma.user.create({ data: { tenantId: otherTenantId, email: `admin-ueik-b-${suffix}@example.test`, name: 'adminb', surname: 'UEIK', role: 'ADMIN' } })).id;
    clientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'UEIK müvekkil', displayName: 'UEIK müvekkil' } })).id;
    secondClientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'UEIK ikinci', displayName: 'UEIK ikinci' } })).id;
    // Soru 17 (B): aktörler iki müvekkili de görür; ret yalnız rol, büro ya da anahtar kuralındandır
    for (const [office, actor] of [[tenantId, adminId], [tenantId, viewerId], [otherTenantId, otherAdminId]]) await grantClientFinance(prisma, office, actor, clientId, secondClientId);

    // Büronun paketleri: öneri denetimi tarifede olmayan kalemi pakette arar
    for (const code of [`UEIK-SENTETIK-${suffix}`, `UEIK-BASKA-${suffix}`]) {
      await prisma.costPackage.create({ data: { tenantId, code, name: 'Sentetik paket', items: { create: [{ itemCode: 'DIGER', label: 'Sentetik diğer', defaultAmount: 40, sortOrder: 1 }] } } });
    }

    caseId = await openCase('tek');
    twoCreditorCaseId = await openCase('cift');
    await prisma.caseClient.create({ data: { caseId: twoCreditorCaseId, clientId: secondClientId, role: 'ORTAK_ALACAKLI', assignedById: adminId } });
  });

  afterAll(async () => {
    await app?.close();
    for (const id of [tenantId, otherTenantId]) {
      await prisma.auditLog.deleteMany({ where: { tenantId: id } }).catch(() => undefined);
      await prisma.costPackage.deleteMany({ where: { tenantId: id } }).catch(() => undefined);
      await prisma.tenant.deleteMany({ where: { id } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  const postAs = (userId: string, path: string, body: object) => request(app.getHttpServer()).post(path).set('x-test-user-id', userId).send(body);
  const brief = (res: request.Response) => ({ status: res.status, code: res.body?.code });
  const newKey = (label: string) => `ueik-${label}-${randomUUID()}`;

  async function openCase(label: string): Promise<string> {
    const res = await postAs(adminId, '/cases', {
      fileNumber: `CI-UEIK-${label}-${suffix}`,
      type: 'GENERAL_EXECUTION',
      interestType: 'YASAL',
      startDate: '2026-02-01',
      currency: 'TRY',
      creditors: [{ id: clientId, type: 'COMPANY', name: 'UEIK müvekkil' }],
      dues: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 1_000, dueDate: '2026-01-15' }],
    });
    expect({ label, status: res.status }).toEqual({ label, status: 201 });
    const id = res.body.id as string;
    // Dosya açılışındaki arka plan açılış talebi bitene dek sınırlı bekleme: sonraki sayımlar karışmasın.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const rows = await prisma.expenseRequest.count({ where: { caseId: id, stageCode: 'OPENING' } });
      const journals = await prisma.accountingJournalEntry.count({ where: { caseId: id, sourceType: 'EXPENSE_REQUEST' } });
      if (rows > 0 && journals >= rows) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return id;
  }

  const manualBody = (overrides: Record<string, unknown> = {}) => ({
    caseId,
    clientId,
    items: [
      { type: 'TEBLIGAT_GIDERI', description: 'Sentetik tebligat', amount: 120 },
      { type: 'DIGER', description: 'Sentetik diğer', amount: 30 },
    ],
    dueDate: '2026-03-01',
    ...overrides,
  });
  const packageBody = (overrides: Record<string, unknown> = {}) => ({
    caseId,
    clientId,
    packageCode: `UEIK-SENTETIK-${suffix}`,
    items: [
      { itemCode: 'TEBLIGAT_GIDERI', label: 'Sentetik tebligat', suggestedAmount: 300, finalAmount: 110 },
      { itemCode: 'DIGER', label: 'Sentetik diğer', suggestedAmount: 40, finalAmount: 40 },
    ],
    dueDate: '2026-03-01',
    ...overrides,
  });
  const manual = (body: object, userId = adminId) => postAs(userId, '/expense-requests', body);
  const fromPackage = (body: object, userId = adminId) => postAs(userId, '/expense-requests/from-package', body);

  /** Bir dosyanın elle / paket talepleri (aşama kodu olmayanlar) için yazma izi. */
  const footprint = async (targetCaseId = caseId) => {
    const requests = await prisma.expenseRequest.findMany({ where: { caseId: targetCaseId, stageCode: null }, include: { requestItems: true }, orderBy: { createdAt: 'asc' } });
    const ids = requests.map((row) => row.id);
    return {
      requests,
      count: requests.length,
      items: requests.reduce((sum, row) => sum + row.requestItems.length, 0),
      journals: await prisma.accountingJournalEntry.count({ where: { caseId: targetCaseId, sourceType: 'EXPENSE_REQUEST', sourceId: { in: ids } } }),
      credits: await prisma.balanceLedger.count({ where: { tenantId, caseBalance: { caseId: targetCaseId }, type: 'CREDIT' } }),
      balance: (await prisma.caseBalance.findUnique({ where: { caseId: targetCaseId } }))?.balance.toString() ?? null,
    };
  };
  const delta = (after: Awaited<ReturnType<typeof footprint>>, before: Awaited<ReturnType<typeof footprint>>) => ({
    count: after.count - before.count, items: after.items - before.items, journals: after.journals - before.journals, credits: after.credits - before.credits,
  });

  describe('Elle talep (POST /expense-requests)', () => {
    it('ARDIŞIK TEKRAR: aynı anahtar + içerik iki kez → tek talep, tek kalem seti, tek RECORDED; ikinci yanıt aynı talebi tekrar olarak döndürür', async () => {
      const key = newKey('manual-seq');
      const before = await footprint();

      const first = await manual(manualBody({ idempotencyKey: key }));
      const second = await manual(manualBody({ idempotencyKey: key }));

      expect({ first: brief(first), second: brief(second) }).toEqual({ first: { status: 201, code: undefined }, second: { status: 201, code: undefined } });
      expect({ first: first.body.idempotentReplay, second: second.body.idempotentReplay, same: second.body.id === first.body.id }).toEqual({ first: false, second: true, same: true });
      expect(second.body.client).toEqual(expect.objectContaining({ id: clientId }));
      expect(delta(await footprint(), before)).toEqual({ count: 1, items: 2, journals: 1, credits: 0 });
      const row = await prisma.expenseRequest.findUniqueOrThrow({ where: { id: first.body.id } });
      expect(row).toEqual(expect.objectContaining({ idempotencyKey: key, status: 'PENDING', clientId, createdById: adminId }));
      expect(row.requestFingerprint).toMatch(/^[0-9a-f]{64}$/);
      // FINAL-R01 A-05: oluşturma denetime BİR kez yazılır; tekrar ikinci satır yazmaz.
      expect(await prisma.expenseAuditLog.findMany({ where: { expenseRequestId: row.id }, select: { action: true, userId: true, details: true } }))
        .toEqual([{ action: 'CREATED', userId: adminId, details: { source: 'MANUAL', itemCount: 2, totalAmount: 150 } }]);
    });

    it('EŞZAMANLI: aynı anahtarla 3 eşzamanlı istek → tek talep; yalnız biri yeni yazımdır', async () => {
      const key = newKey('manual-conc');
      const before = await footprint();

      const results = await Promise.all([0, 1, 2].map(() => manual(manualBody({ idempotencyKey: key }))));

      expect(results.map((res) => res.status)).toEqual([201, 201, 201]);
      expect(new Set(results.map((res) => res.body.id)).size).toBe(1);
      expect(results.filter((res) => res.body.idempotentReplay === false)).toHaveLength(1);
      expect(delta(await footprint(), before)).toEqual({ count: 1, items: 2, journals: 1, credits: 0 });
    });

    it('AVUKAT KARŞILADI: ardışık + eşzamanlı tekrar tek LAWYER_PAID talep ve TEK bakiye kredisi yazar', async () => {
      const key = newKey('manual-lawyer');
      const before = await footprint();
      const body = manualBody({ idempotencyKey: key, paidByLawyer: true });

      const first = await manual(body);
      const rest = await Promise.all([manual(body), manual(body)]);

      expect([first.status, ...rest.map((res) => res.status)]).toEqual([201, 201, 201]);
      expect(new Set([first.body.id, ...rest.map((res) => res.body.id)]).size).toBe(1);
      expect(first.body.status).toBe('LAWYER_PAID');
      const after = await footprint();
      expect(delta(after, before)).toEqual({ count: 1, items: 2, journals: 1, credits: 1 });
      expect(Number(after.balance) - Number(before.balance ?? 0)).toBe(150);
    });

    it('İKİ MEŞRU ANAHTAR: aynı içerik iki ayrı anahtarla iki talep yazar (genel "ikinci talep yasağı" yok)', async () => {
      const before = await footprint();

      const a = await manual(manualBody({ idempotencyKey: newKey('legit-a') }));
      const b = await manual(manualBody({ idempotencyKey: newKey('legit-b') }));

      expect({ a: a.status, b: b.status, distinct: a.body.id !== b.body.id }).toEqual({ a: 201, b: 201, distinct: true });
      expect(delta(await footprint(), before)).toEqual({ count: 2, items: 4, journals: 2, credits: 0 });
    });

    it('FARKLI İÇERİK: aynı anahtar değişen kalem, tutar, vade, paidByLawyer ya da yol ile gelirse 409 IDEMPOTENCY_KEY_CONFLICT; kayıt yazılmaz', async () => {
      const key = newKey('manual-conflict');
      expect((await manual(manualBody({ idempotencyKey: key }))).status).toBe(201);
      const before = await footprint();

      const attempts = await Promise.all([
        manual(manualBody({ idempotencyKey: key, items: [{ type: 'TEBLIGAT_GIDERI', description: 'Sentetik tebligat', amount: 121 }, { type: 'DIGER', description: 'Sentetik diğer', amount: 30 }] })),
        manual(manualBody({ idempotencyKey: key, items: [{ type: 'TEBLIGAT_GIDERI', description: 'Sentetik tebligat', amount: 120 }] })),
        manual(manualBody({ idempotencyKey: key, dueDate: '2026-03-02' })),
        manual(manualBody({ idempotencyKey: key, paidByLawyer: true })),
        fromPackage(packageBody({ idempotencyKey: key })),
        postAs(adminId, `/expense-requests/case/${caseId}/stage/RE_NOTIFICATION`, { idempotencyKey: key }),
      ]);

      expect(attempts.map(brief)).toEqual(Array.from({ length: 6 }, () => ({ status: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' })));
      const after = await footprint();
      expect(delta(after, before)).toEqual({ count: 0, items: 0, journals: 0, credits: 0 });
      expect(await prisma.expenseRequest.count({ where: { tenantId, idempotencyKey: key } })).toBe(1);
    });

    it('KURUŞ: ikiden çok ondalık haneli ya da sınırı aşan kalem 400 alır, kayıt yazılmaz; toplam kaydedilen kalemlerin tam toplamıdır', async () => {
      const before = await footprint();
      const line = (amount: number) => ({ type: 'DIGER', description: 'Sentetik kalem', amount });
      for (const items of [Array.from({ length: 5 }, () => line(1.234)), [line(100), line(0.001)], [line(10_000_000_000_000)], [line(9_999_999_999_999), line(9_999_999_999_999)]]) {
        const res = await manual(manualBody({ idempotencyKey: newKey('kurus-ret'), items }));
        expect([res.status, res.body.code]).toEqual([400, 'EXPENSE_ITEM_AMOUNT_INVALID']);
        expect(res.body.message).toMatch(/iki ondalık/);
      }
      expect(delta(await footprint(), before)).toEqual({ count: 0, items: 0, journals: 0, credits: 0 });

      const res = await manual(manualBody({ idempotencyKey: newKey('kurus'), paidByLawyer: true, items: [line(0.1), line(0.2)] }));
      expect(res.status).toBe(201);
      const row = await prisma.expenseRequest.findUniqueOrThrow({ where: { id: res.body.id }, include: { requestItems: true } });
      expect([row.totalAmount.toString(), row.requestItems.map((item) => item.finalAmount.toString()).sort()]).toEqual(['0.3', ['0.1', '0.2']]);
      expect((await prisma.expenseAuditLog.findFirstOrThrow({ where: { expenseRequestId: row.id, action: 'CREATED' } })).details).toMatchObject({ totalAmount: 0.3 });
    });

    it('KALEM SIRASI: aynı kalemlerin sırası değişse de aynı işlemdir (kanonik sıra) → tekrar', async () => {
      const key = newKey('manual-order');
      const first = await manual(manualBody({ idempotencyKey: key }));
      const reordered = await manual(manualBody({ idempotencyKey: key, items: [...manualBody().items].reverse() }));

      expect({ first: first.status, reordered: reordered.status, same: reordered.body.id === first.body.id, replay: reordered.body.idempotentReplay }).toEqual({ first: 201, reordered: 201, same: true, replay: true });
    });

    it('KURUŞLU KALEM SIRASI: 0,1 + 0,2 + 0,3 kalemleri ters sırayla gelse de tekrar sayılır (toplam sıraya bağlı değil)', async () => {
      const key = newKey('manual-cents');
      const items = [0.1, 0.2, 0.3].map((amount, index) => ({ type: 'DIGER', description: `Sentetik kuruş ${index}`, amount }));
      const first = await manual(manualBody({ idempotencyKey: key, items }));
      const reordered = await manual(manualBody({ idempotencyKey: key, items: [...items].reverse() }));

      expect({ first: first.status, reordered: reordered.status, same: reordered.body.id === first.body.id, replay: reordered.body.idempotentReplay }).toEqual({ first: 201, reordered: 201, same: true, replay: true });
    });

    it('BAŞKA DOSYA: aynı büroda aynı anahtar başka dosya için gelirse 409; o dosyaya talep yazılmaz, yanıtta ilk talep dönmez', async () => {
      const key = newKey('manual-other-case');
      const first = await manual(manualBody({ idempotencyKey: key }));
      expect(first.status).toBe(201);
      const before = await footprint(twoCreditorCaseId);

      const other = await manual(manualBody({ caseId: twoCreditorCaseId, clientId, idempotencyKey: key }));

      expect({ status: other.status, code: other.body.code, id: other.body.id }).toEqual({ status: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', id: undefined });
      expect(await footprint(twoCreditorCaseId)).toEqual(before);
    });

    it('FARKLI HEDEF: iki alacaklılı dosyada aynı anahtar başka hedefle gelirse 409; ilk hedefin talebi değişmez', async () => {
      const key = newKey('manual-target');
      const first = await manual(manualBody({ caseId: twoCreditorCaseId, clientId, idempotencyKey: key }));
      expect(first.status).toBe(201);
      const before = await footprint(twoCreditorCaseId);

      const otherTarget = await manual(manualBody({ caseId: twoCreditorCaseId, clientId: secondClientId, idempotencyKey: key }));
      const sameTarget = await manual(manualBody({ caseId: twoCreditorCaseId, clientId, idempotencyKey: key }));

      expect(brief(otherTarget)).toEqual({ status: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
      expect({ status: sameTarget.status, replay: sameTarget.body.idempotentReplay, id: sameTarget.body.id }).toEqual({ status: 201, replay: true, id: first.body.id });
      expect(delta(await footprint(twoCreditorCaseId), before)).toEqual({ count: 0, items: 0, journals: 0, credits: 0 });
      expect((await prisma.expenseRequest.findUniqueOrThrow({ where: { id: first.body.id } })).clientId).toBe(clientId);
    });

    it('İPTAL SONRASI: iptal edilen talebin anahtarı 409 IDEMPOTENCY_KEY_CANCELLED; yeni anahtar yeni talep yazar', async () => {
      const key = newKey('manual-cancel');
      const first = await manual(manualBody({ idempotencyKey: key }));
      expect(first.status).toBe(201);
      const cancelled = await postAs(adminId, `/expense-requests/${first.body.id}/cancel`, { reason: 'Sentetik iptal gerekçesi' });
      expect(cancelled.status).toBe(201);
      const before = await footprint();

      const again = await manual(manualBody({ idempotencyKey: key }));
      const fresh = await manual(manualBody({ idempotencyKey: newKey('manual-after-cancel') }));

      expect(brief(again)).toEqual({ status: 409, code: 'IDEMPOTENCY_KEY_CANCELLED' });
      expect(fresh.status).toBe(201);
      expect(delta(await footprint(), before).count).toBe(1);
    });

    it('ANAHTAR ZORUNLU / GEÇERSİZ / AYRILMIŞ: eksik → 400 REQUIRED, bozuk → 400 INVALID, automation: → 400 RESERVED; kayıt yazılmaz', async () => {
      const before = await footprint();

      const missing = await manual(manualBody());
      const explicitNull = await manual(manualBody({ idempotencyKey: null }));
      const invalid = await Promise.all(['', '   ', 'x'.repeat(129), 'boşluklu anahtar', 12345].map((value) => manual(manualBody({ idempotencyKey: value }))));
      const reserved = await Promise.all(['automation:NOTIFICATION_EXPIRED:n1', 'AUTOMATION:x'].map((value) => manual(manualBody({ idempotencyKey: value }))));

      expect([brief(missing), brief(explicitNull)]).toEqual([{ status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' }, { status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' }]);
      expect(invalid.map(brief)).toEqual(Array.from({ length: 5 }, () => ({ status: 400, code: 'IDEMPOTENCY_KEY_INVALID' })));
      expect(reserved.map(brief)).toEqual(Array.from({ length: 2 }, () => ({ status: 400, code: 'IDEMPOTENCY_KEY_RESERVED' })));
      expect(delta(await footprint(), before)).toEqual({ count: 0, items: 0, journals: 0, credits: 0 });
    });

    it('YETKİ VE BÜRO: VIEWER ilk çağrıda ve mevcut anahtarla tekrarda 403; başka büro aynı anahtarla bu dosyaya 404 alır, talep sızmaz', async () => {
      const key = newKey('manual-auth');
      const first = await manual(manualBody({ idempotencyKey: key }));
      expect(first.status).toBe(201);
      const before = await footprint();

      const viewerFresh = await manual(manualBody({ idempotencyKey: newKey('viewer') }), viewerId);
      const viewerReplay = await manual(manualBody({ idempotencyKey: key }), viewerId);
      const foreign = await manual(manualBody({ idempotencyKey: key }), otherAdminId);

      expect({ viewerFresh: viewerFresh.status, viewerReplay: viewerReplay.status, foreign: foreign.status }).toEqual({ viewerFresh: 403, viewerReplay: 403, foreign: 404 });
      expect(JSON.stringify(foreign.body)).not.toContain(first.body.id);
      expect(delta(await footprint(), before)).toEqual({ count: 0, items: 0, journals: 0, credits: 0 });
    });
  });

  describe('Paket talebi (POST /expense-requests/from-package)', () => {
    it('TEK ÇAĞRI ÖLÇÜMÜ + ARDIŞIK TEKRAR: tekrar, tek çağrının yazdığından fazlasını yazmaz; kalem satırları ve paket kodu bir kez yazılır', async () => {
      const before = await footprint();
      const single = await fromPackage(packageBody({ idempotencyKey: newKey('package-single') }));
      expect(single.status).toBe(201);
      const singleCall = delta(await footprint(), before);
      // FINAL R03 F06R03-S9-169: paket talebi kalem satırlarını ve paket kodunu yazar.
      expect(singleCall).toEqual({ count: 1, items: 2, journals: 1, credits: 0 });

      const key = newKey('package-seq');
      const mid = await footprint();
      const first = await fromPackage(packageBody({ idempotencyKey: key }));
      const second = await fromPackage(packageBody({ idempotencyKey: key }));

      expect({ first: brief(first), second: brief(second) }).toEqual({ first: { status: 201, code: undefined }, second: { status: 201, code: undefined } });
      expect({ first: first.body.idempotentReplay, second: second.body.idempotentReplay, same: second.body.id === first.body.id }).toEqual({ first: false, second: true, same: true });
      expect(delta(await footprint(), mid)).toEqual(singleCall);
      const row = await prisma.expenseRequest.findUniqueOrThrow({ where: { id: first.body.id }, include: { requestItems: true } });
      expect({ packageCode: row.packageCode, items: row.requestItems.length, total: row.totalAmount.toString(), key: row.idempotencyKey }).toEqual({ packageCode: `UEIK-SENTETIK-${suffix}`, items: 2, total: '150', key });
      // FINAL-R01 A-05: paket yolu da oluşturmayı bir kez denetime yazar.
      expect(await prisma.expenseAuditLog.findMany({ where: { expenseRequestId: row.id }, select: { action: true, userId: true, details: true } }))
        .toEqual([{ action: 'CREATED', userId: adminId, details: { source: 'PACKAGE', packageCode: `UEIK-SENTETIK-${suffix}`, itemCount: 2, totalAmount: 150 } }]);
    });

    it('EŞZAMANLI + AVUKAT KARŞILADI: aynı anahtarla 3 eşzamanlı istek tek talep ve tek bakiye kredisi yazar', async () => {
      const key = newKey('package-conc');
      const before = await footprint();
      const body = packageBody({ idempotencyKey: key, paidByLawyer: true });

      const results = await Promise.all([0, 1, 2].map(() => fromPackage(body)));

      expect(results.map((res) => res.status)).toEqual([201, 201, 201]);
      expect(new Set(results.map((res) => res.body.id)).size).toBe(1);
      expect(results.filter((res) => res.body.idempotentReplay === false)).toHaveLength(1);
      expect(delta(await footprint(), before)).toEqual({ count: 1, items: 2, journals: 1, credits: 1 });
    });

    it('FARKLI İÇERİK / HEDEF: aynı anahtar başka paket kodu, kalem tutarı ya da hedefle gelirse 409; iptal edilmiş anahtar 409 CANCELLED', async () => {
      const key = newKey('package-conflict');
      const first = await fromPackage(packageBody({ caseId: twoCreditorCaseId, idempotencyKey: key }));
      expect(first.status).toBe(201);
      const before = await footprint(twoCreditorCaseId);

      const attempts = await Promise.all([
        fromPackage(packageBody({ caseId: twoCreditorCaseId, idempotencyKey: key, packageCode: `UEIK-BASKA-${suffix}` })),
        fromPackage(packageBody({ caseId: twoCreditorCaseId, idempotencyKey: key, items: [{ itemCode: 'TEBLIGAT_GIDERI', label: 'Sentetik tebligat', suggestedAmount: 300, finalAmount: 111 }, { itemCode: 'DIGER', label: 'Sentetik diğer', suggestedAmount: 40, finalAmount: 40 }] })),
        fromPackage(packageBody({ caseId: twoCreditorCaseId, idempotencyKey: key, clientId: secondClientId })),
        manual(manualBody({ caseId: twoCreditorCaseId, idempotencyKey: key })),
      ]);
      expect(attempts.map(brief)).toEqual(Array.from({ length: 4 }, () => ({ status: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' })));
      expect(delta(await footprint(twoCreditorCaseId), before)).toEqual({ count: 0, items: 0, journals: 0, credits: 0 });

      expect((await postAs(adminId, `/expense-requests/${first.body.id}/cancel`, { reason: 'Sentetik iptal gerekçesi' })).status).toBe(201);
      expect(brief(await fromPackage(packageBody({ caseId: twoCreditorCaseId, idempotencyKey: key })))).toEqual({ status: 409, code: 'IDEMPOTENCY_KEY_CANCELLED' });
    });

    it('ANAHTAR ZORUNLU / AYRILMIŞ: eksik → 400 REQUIRED, automation: → 400 RESERVED; iki meşru anahtar iki talep yazar', async () => {
      const before = await footprint();

      expect(brief(await fromPackage(packageBody()))).toEqual({ status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' });
      expect(brief(await fromPackage(packageBody({ idempotencyKey: 'automation:x' })))).toEqual({ status: 400, code: 'IDEMPOTENCY_KEY_RESERVED' });
      expect(delta(await footprint(), before).count).toBe(0);

      const a = await fromPackage(packageBody({ idempotencyKey: newKey('package-legit-a') }));
      const b = await fromPackage(packageBody({ idempotencyKey: newKey('package-legit-b') }));
      expect({ a: a.status, b: b.status, distinct: a.body.id !== b.body.id }).toEqual({ a: 201, b: 201, distinct: true });
      expect(delta(await footprint(), before).count).toBe(2);
    });
  });

  describe('Aşama ucu (POST /expense-requests/case/:caseId/stage/:stageCode)', () => {
    it('automation: önekli anahtar 400 IDEMPOTENCY_KEY_RESERVED; kayıt yazılmaz; anahtarsız ve olağan anahtarlı çağrı bugünkü gibi çalışır', async () => {
      const stage = (body?: object) => postAs(adminId, `/expense-requests/case/${caseId}/stage/RE_NOTIFICATION`, body ?? {});
      const count = () => prisma.expenseRequest.count({ where: { caseId, stageCode: 'RE_NOTIFICATION' } });
      const before = await count();

      const reserved = await stage({ idempotencyKey: 'automation:NOTIFICATION_EXPIRED:sentetik' });
      expect(brief(reserved)).toEqual({ status: 400, code: 'IDEMPOTENCY_KEY_RESERVED' });
      expect(await count()).toBe(before);

      const key = newKey('stage-ok');
      const keyed = await stage({ idempotencyKey: key });
      const replay = await stage({ idempotencyKey: key });
      const keyless = await stage();
      expect({ keyed: keyed.status, replay: replay.body.idempotentReplay, keyless: keyless.status }).toEqual({ keyed: 201, replay: true, keyless: 201 });
      expect(keyless.body).not.toHaveProperty('idempotentReplay');
      expect(await count()).toBe(before + 2);
    });
  });
});

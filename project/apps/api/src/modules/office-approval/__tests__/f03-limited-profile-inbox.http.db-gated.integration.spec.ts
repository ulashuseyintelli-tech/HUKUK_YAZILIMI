// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in unit tests'); } }));

import type { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { f03TestRole } from '../../../common/__tests__/f03-test-role';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';
import { syntheticTckn } from './synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover } from '../../../../test/finance-access';

/**
 * FINAL R03 / O2 (sonradan eklenen) — kısıtlı profilde onay okumaları. Rolün `ApprovalDelegation` tablosunda okuma hakkı yoktur;
 * süreli devir bu profilde yoktur sayılır ve tablo HİÇ sorgulanmaz. Gerçek HTTP + yalnız belgeli hakları taşıyan gerçek rol.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Kısıtlı profil onay kutusu testi CI ortamında TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('O2 — kısıtlı profilde GET /office-approvals/inbox, /mine, /:id', () => {
  jest.setTimeout(120_000);
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const f03 = f03TestRole(db, TEST_DB_URL!);
  const tenantId = `test-o2f03-${f03.suffix}`;
  const statements: string[] = [];
  const original = { ...process.env };
  let restricted: PrismaClient<Prisma.PrismaClientOptions, 'query'>;
  let app: INestApplication;
  let http: ReturnType<typeof import('../../../../test/p3-scope-world')['scopeHttp']>;
  let limited: boolean;
  let talep: string;
  let ortak: string;
  let requestId: string;

  beforeAll(async () => {
    await f03.create();
    Object.assign(process.env, { DATABASE_URL: f03.url, HUKUK_F03_LIMITED_WRITES: '1', HUKUK_INTERACTIVE_ONLY: '1' });
    // Profil içe aktarma anında okunur; uygulama bu yüzden ortam kurulduktan SONRA yüklenir.
    const world = await import('../../../../test/p3-scope-world');
    const { OfficeApprovalModule } = await import('../office-approval.module');
    const { PrismaService } = await import('../../../prisma/prisma.service');
    limited = (await import('../../../common/f03-boundary')).limited;
    restricted = new PrismaClient({ datasources: { db: { url: f03.url } }, log: [{ emit: 'event', level: 'query' }] });
    restricted.$on('query', (event) => { statements.push(event.query); });
    app = await world.buildScopeApp(() => db, [OfficeApprovalModule]);
    // Uygulamanın istemcisi rolün bağlantısıdır; sorguları saymak için olay yayan istemciye yönlendirilir.
    const prisma = app.get(PrismaService, { strict: false }) as unknown as Record<string, unknown>;
    for (const model of ['approvalDelegation', 'officeApprovalRequest'] as const) {
      Object.defineProperty(prisma, model, { value: restricted[model], configurable: true });
    }
    http = world.scopeHttp(() => app);

    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const office = await db.office.create({ data: { tenantId, name: 'Sentetik büro' } });
    const person = async (key: string, rank: 'LAWYER' | 'PARTNER', n: number) => {
      const user = await db.user.create({ data: { tenantId, email: `o2f03-${key}-${f03.suffix}@example.test`, name: key, surname: 'Test', role: 'USER' } });
      await db.lawyer.create({ data: { tenantId, officeId: office.id, userId: user.id, name: key, surname: 'Test', lawyerRank: rank, tckn: syntheticTckn(n) } });
      return user.id;
    };
    talep = await person('talep', 'LAWYER', 1);
    ortak = await person('ortak', 'PARTNER', 2);
    // Soru 51-B: onaycı sayılmayan ayrı kişi mali yetki sahibi, ortak ikinci mali yetkilidir.
    await appointFinanceManager(db, tenantId, await person('mali', 'LAWYER', 3));
    await appointSecondFinanceApprover(db, tenantId, ortak);
    const caseId = (await db.case.create({ data: { tenantId, fileNumber: `O2F03-${f03.suffix}`, type: 'GENERAL_EXECUTION' } })).id;
    const savedIntent = { status: 'DERDEST' };
    requestId = (await db.officeApprovalRequest.create({
      data: { tenantId, actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: caseId, requesterUserId: talep, savedIntent, payloadHash: stableJsonHash(savedIntent), idempotencyKey: randomUUID() },
    })).id;
  });

  afterAll(async () => {
    try {
      await app?.close();
      await restricted?.$disconnect();
      for (const key of ['DATABASE_URL', 'HUKUK_F03_LIMITED_WRITES', 'HUKUK_INTERACTIVE_ONLY']) {
        if (original[key] === undefined) delete process.env[key];
        else process.env[key] = original[key];
      }
      const own = { where: { tenantId } };
      delete process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;
      await db.permissionGrant.deleteMany(own);
      await db.officeApprovalRequest.deleteMany(own);
      await db.caseLawyer.deleteMany({ where: { case: { tenantId } } });
      await db.case.deleteMany(own);
      await db.auditLog.deleteMany(own);
      await db.lawyer.deleteMany(own);
      await db.user.deleteMany(own);
      await db.office.deleteMany(own);
      await db.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await f03.drop();
      await db.$disconnect();
    }
  });

  it('ön koşul: profil kısıtlıdır ve rol devir tablosunu gerçekten okuyamaz', async () => {
    expect(limited).toBe(true);
    await expect(restricted.approvalDelegation.findFirst()).rejects.toThrow('42501');
  });

  it.each([
    ['ortak avukatın kutusu', () => ortak, () => '/office-approvals/inbox'],
    ['talep edenin listesi', () => talep, () => '/office-approvals/mine'],
    ['talebin ayrıntısı', () => ortak, () => `/office-approvals/${requestId}`],
  ])('%s → 200; onaycı sayısı gelir, devir tablosu sorgulanmaz', async (_label, actor, path) => {
    statements.length = 0;
    const res = await http.get(actor(), path());
    expect([res.status, res.body.code]).toEqual([200, undefined]);
    const row = Array.isArray(res.body.data) ? res.body.data[0] : res.body.data;
    expect(row).toMatchObject({ id: requestId, independentApproverCount: 1 });
    await restricted.officeApprovalRequest.count(); // işaret sorgusu: önceki sorgu olayları gelmiştir
    expect(statements.some((q) => q.includes('"OfficeApprovalRequest"'))).toBe(true);
    expect(statements.filter((q) => q.includes('"ApprovalDelegation"'))).toEqual([]);
  });

  it('Y-8 dosya kapsamı açıkken: kutu yine açılır; dosyası bu rolle okunamayan mali bildirim gizli kalır, veritabanı rolü reddi oluşmaz', async () => {
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = 'true';
    try {
      const { targetRef } = await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: requestId } });
      const card = await db.lawyer.findUniqueOrThrow({ where: { userId: ortak } });
      expect((await http.get(ortak, '/office-approvals/inbox')).body.data).toEqual([]);
      await db.caseLawyer.create({ data: { caseId: targetRef, lawyerId: card.id } });
      await db.officeApprovalRequest.create({
        data: {
          tenantId, actionCode: 'CLIENT_FINANCIAL_DISCLOSURE_APPROVE', targetType: 'ClientFinancialDisclosureVersion', targetRef: randomUUID(),
          requesterUserId: talep, savedIntent: { caseId: targetRef }, payloadHash: 'x',
        },
      });
      const res = await http.get(ortak, '/office-approvals/inbox');
      expect([res.status, res.body.data.map((row: { id: string }) => row.id)]).toEqual([200, [requestId]]);
      expect(res.body.data[0].independentApproverCount).toBe(1);
      const own = (await http.get(talep, '/office-approvals/mine')).body.data as Array<{ actionCode: string }>;
      expect(own).toHaveLength(2);
      // Kayıt silinmiş değildir, yalnız bu rolle okunamaz ve genel kutudan geri çekilemez: neden uydurulmaz, "sayılamadı" döner.
      const disclosure = own.find((row) => row.actionCode === 'CLIENT_FINANCIAL_DISCLOSURE_APPROVE');
      expect(disclosure).toMatchObject({ independentApproverCount: null, canDecide: false, canCancel: false });
      expect(disclosure).not.toHaveProperty('blockedReason');
    } finally {
      delete process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;
    }
  });

  it('ikinci mali yetkili yokken bildirimin nedeni odur; okunamayan kayıt "dosya bulunamadı" diye yazılmaz (soru 51-B)', async () => {
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = 'true';
    await appointSecondFinanceApprover(db, tenantId, null);
    try {
      const own = (await http.get(talep, '/office-approvals/mine')).body.data as Array<{ actionCode: string }>;
      expect(own.find((row) => row.actionCode === 'CLIENT_FINANCIAL_DISCLOSURE_APPROVE')).toMatchObject({
        independentApproverCount: null, canDecide: false, canCancel: false, blockedReason: 'NO_SECOND_FINANCE_APPROVER',
      });
    } finally {
      await appointSecondFinanceApprover(db, tenantId, ortak);
      delete process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;
    }
  });

  it('onay yetkisi olmayan kişi (devir de yoktur) kutuda bugünkü yetki reddini alır; veritabanı rolü reddi değil', async () => {
    const res = await http.get(talep, '/office-approvals/inbox');
    expect([res.status, res.body.code]).toEqual([403, 'OFFICE_APPROVAL_NOT_ELIGIBLE']);
  });
});

/**
 * Çek / senet kaydının yazımı: tutar, para birimi, tür ve tarih denetlenir; oluşturma ve düzeltme denetim izi bırakır.
 * Gerçek HTTP ve PostgreSQL; bütün kayıtlar sentetiktir.
 */
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { buildScopeApp, createScopeWorld, ScopeWorld } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuditModule } from '../../audit/audit.module';
import { removeCaseRecord } from '../../case/case-permanent-delete';
import { CaseInstrumentModule } from '../case-instrument.module';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Çek / senet yazım testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const describeDb = url ? describe : describe.skip;

describeDb('çek / senet yazımı: denetim ve iz (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const send = (verb: 'post' | 'put', path: string, body: object) =>
    request(app.getHttpServer())[verb](`/case-instruments${path}`).set('x-test-user-id', w.u.admin).send(body);
  const base = () => ({ caseId: w.c.c4, instrumentType: 'CEK', serialNo: 'SENTETIK-1', issueDate: '2026-01-15', amount: 777.43 });
  const rows = () => db.caseInstrument.findMany({ where: { tenantId: w.tA }, orderBy: { id: 'asc' } });
  const trail = () => db.auditLog.findMany({ where: { tenantId: w.tA, entityType: 'CaseInstrument' }, orderBy: { createdAt: 'asc' } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, CaseInstrumentModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, 'senet');
  });
  beforeEach(async () => {
    await db.caseInstrument.deleteMany({ where: { tenantId: w.tA } });
    await db.auditLog.deleteMany({ where: { tenantId: w.tA } });
  });
  afterAll(async () => {
    await app?.close();
    await db?.caseInstrument.deleteMany({ where: { tenantId: w?.tA } });
    await w?.cleanup();
    await db?.$disconnect();
  });

  const INVALID: [string, object][] = [
    ['negatif tutar', { amount: -777.43 }], ['sıfır tutar', { amount: 0 }], ['kuruştan küçük tutar', { amount: 777.431 }],
    ['sütuna sığmayan tutar', { amount: 1e14 }], ['metin tutar', { amount: '777.43' }], ['boş tutar', { amount: null }],
    ['olmayan gün', { issueDate: '2026-02-30' }], ['saatli olmayan gün', { issueDate: '2026-02-30T00:00:00.000Z' }], ['sayı gün', { issueDate: 20260115 }],
    ['olmayan vade', { maturityDate: '2026-02-30' }], ['olmayan protesto günü', { protestDate: '2026-13-01' }], ['nesne karşılıksız günü', { bounceDate: {} }],
    ['bilinmeyen para birimi', { currency: 'ZZZZ' }], ['boş para birimi', { currency: null }], ['bilinmeyen tür', { instrumentType: 'BASKA' }],
    ['boş seri no', { serialNo: '  ' }], ['sayı seri no', { serialNo: 5 }], ['nesne banka', { bankName: { a: 1 } }], ['liste not', { notes: ['a'] }],
    ['metin protesto', { isProtested: 'evet' }], ['metin ciranta', { endorsers: 'a' }], ['nesne aval', { avals: { a: 1 } }],
    ['bilinmeyen alan', { bilinmeyen: 'a' }],
    ...['+012026-01-01', '-000001-01-01', '12026-01-01', '1', '2026', '2026-01', '0000-01-01', '01.02.2026', '9999-12-31T23:00:00Z'].flatMap((value): [string, object][] => [
      [`düzenleme günü ${value}`, { issueDate: value }], [`vade ${value}`, { maturityDate: value }],
    ]),
  ];
  it.each(INVALID)('%s: oluşturma ve düzeltme 400; kayıt ve iz değişmez', async (_name, body) => {
    const created = await send('post', '', { ...base(), ...body });
    expect(created.status).toBe(400);
    expect(await rows()).toEqual([]);
    const stored = await db.caseInstrument.create({ data: { ...base(), tenantId: w.tA, issueDate: new Date('2026-01-15') } as never });
    expect((await send('put', `/${stored.id}`, body)).status).toBe(400);
    expect(await rows()).toEqual([stored]);
    expect(await trail()).toEqual([]);
  });

  it('kayıt ve düzeltme kim, eski ve yeni tutar, para birimi, gün ile iz bırakır; kişi bilgisi ize yazılmaz', async () => {
    const created = await send('post', '', { ...base(), drawerName: 'Sentetik Keşideci', maturityDate: '' });
    expect([created.status, created.body.currency, created.body.issueDate, created.body.maturityDate]).toEqual([201, 'TRY', '2026-01-15T00:00:00.000Z', null]);
    const id = created.body.id;
    expect((await send('put', `/${id}`, { ...base(), amount: 888.44, currency: 'USD', maturityDate: '2026-03-01', drawerName: 'Sentetik Başka', endorsers: null })).status).toBe(200);
    expect(await trail()).toMatchObject([
      { action: 'CASE_INSTRUMENT_CREATED', userId: w.u.admin, entityId: id, oldValues: null, newValues: { amount: '777.43', currency: 'TRY', issueDate: '2026-01-15', maturityDate: null, instrumentType: 'CEK' }, metadata: { caseId: w.c.c4 } },
      { action: 'CASE_INSTRUMENT_UPDATED', userId: w.u.admin, entityId: id, oldValues: { amount: '777.43', currency: 'TRY', maturityDate: null }, newValues: { amount: '888.44', currency: 'USD', maturityDate: '2026-03-01' }, metadata: { caseId: w.c.c4, changedFields: ['maturityDate', 'amount', 'currency', 'drawerName'] } },
    ]);
    expect(JSON.stringify(await trail())).not.toMatch(/Sentetik (Keşideci|Başka)/);
    // Aynı değerleri geri göndermek değişiklik değildir.
    expect((await send('put', `/${id}`, { amount: 888.44, currency: 'USD' })).status).toBe(200);
    expect(await trail()).toHaveLength(2);
  });

  it('silme kim, hangi dosya ve silinen tür, tutar, para birimi, gün ile iz bırakır; kişi bilgisi ize yazılmaz', async () => {
    const created = await send('post', '', { ...base(), drawerName: 'Sentetik Keşideci', drawerIdentity: '10000000146', notes: 'Sentetik not' });
    const removed = await request(app.getHttpServer()).delete(`/case-instruments/${created.body.id}`).set('x-test-user-id', w.u.admin);
    expect(removed.status).toBe(200);
    expect(await rows()).toEqual([]);
    expect((await trail())[1]).toMatchObject({
      action: 'CASE_INSTRUMENT_DELETED', userId: w.u.admin, entityId: created.body.id, newValues: null, metadata: { caseId: w.c.c4 },
      oldValues: { serialNo: 'SENTETIK-1', instrumentType: 'CEK', amount: '777.43', currency: 'TRY', issueDate: '2026-01-15', maturityDate: null },
    });
    expect(await trail()).toHaveLength(2);
    expect(JSON.stringify(await trail())).not.toMatch(/Keşideci|10000000146|Sentetik not/);
    // Olmayan kaydın silinmesi iz bırakmaz.
    expect((await request(app.getHttpServer()).delete(`/case-instruments/${created.body.id}`).set('x-test-user-id', w.u.admin)).status).toBe(404);
    expect(await trail()).toHaveLength(2);
  });

  it('ilam, kira ve teminat silmesi de aynı izi bırakır', async () => {
    const day = new Date('2026-01-15');
    const key = { tenantId: w.tA, caseId: w.c.c4 };
    const cases = [
      ['caseJudgment', 'CaseJudgment', 'CASE_JUDGMENT_DELETED', (await db.caseJudgment.create({ data: { ...key, courtName: 'Sentetik Mahkeme', decisionDate: day, judgmentAmount: 777.43, notes: 'Gizli not' } })).id, { judgmentAmount: '777.43', decisionDate: '2026-01-15' }],
      ['caseLease', 'CaseLease', 'CASE_LEASE_DELETED', (await db.caseLease.create({ data: { ...key, startDate: day, monthlyRent: 777.43, propertyAddress: 'Gizli adres', landlordName: 'Gizli kişi' } })).id, { monthlyRent: '777.43', startDate: '2026-01-15' }],
      ['caseCollateral', 'CaseCollateral', 'CASE_COLLATERAL_DELETED', (await db.caseCollateral.create({ data: { ...key, collateralType: 'IPOTEK', description: 'Gizli açıklama', collateralAmount: 777.43, pledgorName: 'Gizli kişi' } })).id, { collateralType: 'IPOTEK', collateralAmount: '777.43' }],
    ] as const;
    for (const [model, entityType, action, id, oldValues] of cases) {
      await removeCaseRecord(db, model, { ...key, id, actorUserId: w.u.admin });
      const found = await db.auditLog.findMany({ where: { tenantId: w.tA, entityType, entityId: id } });
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ action, userId: w.u.admin, oldValues, metadata: { caseId: w.c.c4 } });
      expect(JSON.stringify(found)).not.toContain('Gizli');
    }
  });

  it('iz yazılamazsa kayıt değişmez', async () => {
    const stored = await db.caseInstrument.create({ data: { ...base(), tenantId: w.tA, issueDate: new Date('2026-01-15') } as never });
    await db.$executeRawUnsafe(`ALTER TABLE "AuditLog" ADD CONSTRAINT "sentetik_senet_izi" CHECK ("action" NOT LIKE 'CASE_INSTRUMENT_%') NOT VALID`);
    try {
      expect((await send('put', `/${stored.id}`, { amount: 888.44 })).status).toBe(500);
      expect((await send('post', '', { ...base(), serialNo: 'SENTETIK-2' })).status).toBe(500);
      expect((await request(app.getHttpServer()).delete(`/case-instruments/${stored.id}`).set('x-test-user-id', w.u.admin)).status).toBe(500);
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT "sentetik_senet_izi"');
    }
    expect(await rows()).toEqual([stored]);
  });
});

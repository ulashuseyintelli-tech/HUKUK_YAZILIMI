import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { buildScopeApp } from '../../../../../test/p3-scope-world';
import { onayliAday, onayliOranSil } from '../../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { RateScheduleService } from '../../rate-schedule.service';
import { InterestTypeCode } from '../../types/domain.types';
import { InterestEngineModule } from '../../interest-engine.module';
import { appointFinanceManager } from '../../../../../test/finance-access';
import { RATE_READ_KEY } from '../rate-table-permission';
import { verifiedRateCatalog } from '../verified-rate-catalog';

/** Salt okunur oran listesi: gerçek HTTP + tek kullanımlık PostgreSQL. */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('RATE-LIST DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('GET /interest-rates (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let db: PrismaClient;
  let app: INestApplication;
  const tenants: string[] = [];

  const world = async () => {
    const tenantId = `test-oranliste-${randomUUID().slice(0, 8)}`;
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik büro' } })).id;
    const user = async (role: string) => (await db.user.create({ data: { tenantId, email: `${role}-${randomUUID()}@example.test`, name: 'S', surname: role, role, passwordHash: 'x' } as never })).id;
    return { tenantId, officeId, admin: await user('ADMIN'), user: await user('USER') };
  };
  const list = (userId: string) => request(app.getHttpServer()).get('/interest-rates').set('x-test-user-id', userId);
  const grant = (tenantId: string, subjectUserId: string, permissionKey: string, effect: 'ALLOW' | 'DENY') =>
    db.permissionGrant.create({ data: { tenantId, subjectUserId, permissionKey, effect, scope: 'GLOBAL', validFrom: new Date('2020-01-01') } as never });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    app = await buildScopeApp(() => db, [InterestEngineModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db.permissionGrant.deleteMany({ where: { tenantId: { in: tenants } } });
    await onayliOranSil(db, tenants);
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  it('kendi bürosunun satırlarını kaynağı, doğrulama tarihi ve geçmişiyle verir; başka büronunkini vermez', async () => {
    const [own, other] = [await world(), await world()];
    const legal = verifiedRateCatalog(InterestTypeCode.LEGAL_3095);
    const service = new RateScheduleService(db as never);
    await service.addRate(await onayliAday(db, own.officeId, legal[legal.length - 1], own.admin), own.officeId, { actor: 'test', approvedById: own.admin, reason: 'ilk yükleme' });
    await service.addRate(await onayliAday(db, other.officeId, legal[0], other.admin), other.officeId, { actor: 'test', approvedById: other.admin });

    const response = await list(own.user);
    expect(response.status).toBe(200);
    const type = response.body.types.find((t: { interestType: string }) => t.interestType === 'LEGAL_3095');
    expect(type.rows).toEqual([expect.objectContaining({
      validFrom: '2026-07-31', validTo: '2026-12-31', annualRate: 0.31, status: 'KULLANILIR', verifiedAt: '2026-12-27', gazetteNumber: legal[legal.length - 1].gazetteNumber,
      sourceUrl: expect.stringContaining('tcmb.gov.tr'), verificationMethod: 'TCMB oranından kanundaki dönem kuralıyla hesaplandı',
      calculationMethod: 'REESKONT_YUZDE_80', approvedBy: 'S ADMIN', approvedAt: expect.any(String), recordedAt: expect.any(String), changeReason: 'ilk yükleme', previousRateId: null,
    })]);
    expect(type.history).toEqual([expect.objectContaining({ action: 'EKLENDI', reason: 'ilk yükleme', annualRate: 0.31 })]);
    expect(response.text).not.toContain(other.officeId);
  });

  it('değiştirme izni kimseye kendiliğinden verilmez (yönetici dahil); yalnız mali yetki sahibinde görünür; eski anahtar hak sağlamaz; okuma reddi ekranı kapatır', async () => {
    const w = await world();
    expect((await list(w.admin)).body.canChange).toBe(false);
    expect((await list(w.user)).body.canChange).toBe(false);
    await grant(w.tenantId, w.user, 'interest.rates.change', 'ALLOW');
    expect((await list(w.user)).body.canChange).toBe(false);
    await appointFinanceManager(db, w.tenantId, w.user);
    expect((await list(w.user)).body.canChange).toBe(true);
    expect((await list(w.admin)).body.canChange).toBe(false);
    await grant(w.tenantId, w.user, RATE_READ_KEY, 'DENY');
    const denied = await list(w.user);
    expect(denied.status).toBe(403);
    expect(denied.body.message).toContain('Faiz oranlarını görme izniniz kapatılmış');
  });

  it('oran satırına doğrudan yazan uç yoktur', async () => {
    const w = await world();
    await appointFinanceManager(db, w.tenantId, w.admin);
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      for (const path of ['/interest-rates', '/interest-rates/x', '/interest-engine/rates', '/interest-engine/rates/seed', '/interest-engine/rates/sync-tcmb']) {
        expect((await request(app.getHttpServer())[method](path).set('x-test-user-id', w.admin).send({})).status).toBe(404);
      }
    }
    expect(await db.rateSchedule.count({ where: { tenantId: w.officeId } })).toBe(0);
  });
});

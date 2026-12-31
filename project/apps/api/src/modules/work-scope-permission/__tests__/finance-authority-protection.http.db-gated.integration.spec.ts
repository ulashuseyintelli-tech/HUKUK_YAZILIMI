/**
 * Owner kararı 31.12.2026, S39 (A) — gönderim sunucusu (SMTP / SMS) ayarını ve mali yetki sahibi ile ikinci mali yetkilinin yetkisini
 * etkileyen alanları yalnız mali yetki sahibi değiştirir. Yönetici rolü yetmez; ikinci mali yetkili kendi yetkisini de değiştiremez.
 * Kişilerin tümü sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { SECOND_FINANCE_APPROVER_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Mali yetkili koruma testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('S39 — gönderim ayarı ve mali yetkililerin yetki alanları (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const savedKey = process.env.CREDENTIAL_ENCRYPTION_KEY;
  let other: Person;
  let plain: Person;
  let clerk: Person;

  const put = (who: Person, path: string, body: object) => request(w.server).put(`/api${path}`).set('Authorization', `Bearer ${who.token}`).send(body);
  const del = (who: Person, path: string) => request(w.server).delete(`/api${path}`).set('Authorization', `Bearer ${who.token}`).send({});
  const outcome = (res: { status: number; body: { code?: string } }) => [res.status, res.body.code];
  const office = () => db.office.findUniqueOrThrow({ where: { tenantId: w.tenantId } });
  const card = (person: Person) => db.lawyer.findUniqueOrThrow({ where: { id: person.lawyerId } });
  const PROTECTED = [403, 'FINANCE_AUTHORITY_ACCOUNT_PROTECTED'];

  beforeAll(async () => {
    process.env.CREDENTIAL_ENCRYPTION_KEY = 'a'.repeat(64);
    await w.start();
    other = await w.person('digeryonetici', 'ADMIN', 'PARTNER', '40000000082');
    plain = await w.person('siradan', 'USER', 'LAWYER', '50000000050');
    const email = `muhasebe-${randomUUID().slice(0, 8)}@example.test`;
    const user = await db.user.create({ data: { tenantId: w.tenantId, email, name: 'Sentetik', surname: 'Muhasebe', role: 'USER' } as never });
    const staff = await db.staffMember.create({ data: { tenantId: w.tenantId, userId: user.id, firstName: 'Sentetik', lastName: 'Muhasebe', staffType: 'MUHASEBE', tckn: '60000000018' } as never });
    const token = w.app.get(JwtService, { strict: false }).sign({ sub: user.id, tenantId: w.tenantId, email, role: 'USER', tokenVersion: user.tokenVersion });
    clerk = { userId: user.id, lawyerId: staff.id, token };
  });
  afterAll(async () => {
    if (savedKey === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY; else process.env.CREDENTIAL_ENCRYPTION_KEY = savedKey;
    await w.stop();
    await db.$disconnect();
  });
  beforeEach(async () => {
    await w.revokeAll();
    await w.appoint(w.admin, w.second);
  });

  it.each([
    ['smtp', { smtpHost: 'baska.example.test', smtpFromEmail: 'baska@example.test' }],
    ['sms', { smsProvider: 'NETGSM', smsSender: 'BASKA' }],
  ])('%s ayarını yalnız mali yetki sahibi değiştirir; yönetici ve ikinci mali yetkili değiştiremez', async (kind, body) => {
    await w.get(w.admin, '/office');
    const before = await office();
    for (const who of [other, w.second]) expect((await put(who, `/office/${kind}-settings`, body)).status).toBe(403);
    expect(outcome(await put(other, `/office/${kind}-settings`, body))).toEqual([403, 'FINANCE_MANAGER_REQUIRED_FOR_MESSAGING']);
    expect(await office()).toEqual(before);
    const access = async (who: Person) => { const res = await w.get(who, '/office/view-all-permissions/finance-manager'); return [res.status, res.body.canManage, res.body.managerAssigned]; };
    expect(await access(other)).toEqual([200, false, true]);
    expect(await access(w.admin)).toEqual([200, true, true]);
    expect(await access(w.partner)).toEqual([403, undefined, undefined]);
    expect((await put(w.admin, `/office/${kind}-settings`, body)).status).toBe(200);
    expect(await office()).toMatchObject(body);
    // Kurulumda mali yetki sahibi tanımlanmadıysa ayar kimse tarafından değiştirilemez.
    await w.revokeAll();
    expect((await put(w.admin, `/office/${kind}-settings`, body)).status).toBe(403);
  });

  it.each([
    ['rütbe', { lawyerRank: 'LAWYER' }], ['görev', { role: 'INTERN' }], ['onay delegasyonu', { canApproveOfficeActions: true }],
    ['yetki kilidi', { permissionsLocked: true }], ['varsayılan izin', { defaultPermissions: { canView: false } }],
    ['başkasının iznini değiştirme', { canModifyOtherPermissions: true }], ['TCKN', { tckn: '70000000086' }],
  ])('mali yetkililerin avukat kartında %s alanını başka yönetici ve ikinci yetkilinin kendisi değiştiremez', async (_name, body) => {
    for (const target of [w.admin, w.second]) {
      const before = await card(target);
      expect(outcome(await put(other, `/lawyers/${target.lawyerId}`, body))).toEqual(PROTECTED);
      expect(await card(target)).toEqual(before);
    }
    const before = await card(w.second);
    expect((await put(w.second, `/lawyers/${w.second.lawyerId}`, body)).status).toBe(403);
    expect(await card(w.second)).toEqual(before);
  });

  it('koruma yalnız mali yetkilileri ve yalnız yetki alanlarını kapsar; sahip değiştirebilir', async () => {
    expect((await put(other, `/lawyers/${w.second.lawyerId}`, { phone: '02120000000' })).status).toBe(200);
    // Form kartın tamamını geri gönderir: değişmeyen yetki alanı ret nedeni değildir.
    expect((await put(other, `/lawyers/${w.second.lawyerId}`, { phone: '02120000001', lawyerRank: 'PARTNER', role: (await card(w.second)).role })).status).toBe(200);
    expect((await put(other, `/lawyers/${plain.lawyerId}`, { lawyerRank: 'MANAGER' })).status).toBe(200);
    expect((await put(w.admin, `/lawyers/${w.second.lawyerId}`, { lawyerRank: 'MANAGER' })).status).toBe(200);
    expect((await card(w.second)).lawyerRank).toBe('MANAGER');
    expect((await put(w.admin, `/lawyers/${w.second.lawyerId}`, { lawyerRank: 'PARTNER' })).status).toBe(200);
  });

  it('personel ikinci mali yetkilinin kartındaki görev, izin ve TCKN alanları da korunur', async () => {
    await w.revokeAll();
    await w.appoint(w.admin, clerk);
    const read = () => db.staffMember.findUniqueOrThrow({ where: { id: clerk.lawyerId } });
    for (const body of [{ staffType: 'SEKRETER' }, { canSeeFinance: true }, { canApproveFinance: true }, { canEditCase: true }, { tckn: '70000000086' }]) {
      const before = await read();
      expect([body, ...outcome(await put(other, `/staff/${clerk.lawyerId}`, body))]).toEqual([body, ...PROTECTED]);
      expect(await read()).toEqual(before);
    }
    expect((await put(other, `/staff/${clerk.lawyerId}`, { phone: '02120000002' })).status).toBe(200);
    expect((await put(w.admin, `/staff/${clerk.lawyerId}`, { canSeeFinance: true })).status).toBe(200);
  });

  it('ikinci mali yetkilinin hesabını başka yönetici kapatamaz (dondurma, pasifleştirme); sahip kapatır', async () => {
    const lawyerFreeze = `/office-lifecycle/people/LAWYER/${w.second.lawyerId}/freeze-access`;
    expect(outcome(await w.post(other, lawyerFreeze, {}))).toEqual(PROTECTED);
    expect(outcome(await del(other, `/lawyers/${w.second.lawyerId}`))).toEqual(PROTECTED);
    expect((await db.user.findUniqueOrThrow({ where: { id: w.second.userId } })).isActive).toBe(true);
    await w.revokeAll();
    await w.appoint(w.admin, clerk);
    expect(outcome(await del(other, `/staff/${clerk.lawyerId}`))).toEqual(PROTECTED);
    expect(outcome(await w.post(other, `/office-lifecycle/people/STAFF/${clerk.lawyerId}/freeze-access`, {}))).toEqual(PROTECTED);
    expect(await db.permissionGrant.count({ where: { tenantId: w.tenantId, permissionKey: SECOND_FINANCE_APPROVER_KEY, validUntil: null } })).toBe(1);
    expect((await w.post(w.admin, `/office-lifecycle/people/STAFF/${clerk.lawyerId}/freeze-access`, {})).status).toBeLessThan(300);
    expect((await db.user.findUniqueOrThrow({ where: { id: clerk.userId } })).isActive).toBe(false);
  });
});

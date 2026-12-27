/**
 * Owner kararı 27.12.2026, soru 51 (B) — müvekkil mali iznini yalnız mali yetki sahibi verir; yönetici rolü yetmez.
 * Yan yollar gerçek HTTP ile denenir: kendine / başkasına izin, toplu izin, anahtarı biçim oyunuyla yazma, izin yazan öteki uçlar,
 * kart bağlama, hesap kapatma, davet ve parola sıfırlama, kişi kartından rol / e-posta değiştirme. Ayrıca izin ve rol değişikliği eski jetonla da hemen işler.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CLIENT_FINANCE_MANAGE_KEY, SECOND_FINANCE_APPROVER_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, FINANCE_KEY, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Mali yetki testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';

dbDescribe('Soru 51 (B) — mali yetki sahibi (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const saved = process.env[SWITCH];
  /** Mali yetki sahibi olmayan ikinci yönetici: hem ADMIN hesabı hem ortak. */
  let other: Person;

  beforeAll(async () => { await w.start(); other = await w.person('digeryonetici', 'ADMIN', 'PARTNER', '40000000082'); });
  afterAll(async () => { process.env[SWITCH] = saved; await w.stop(); await db.$disconnect(); });
  beforeEach(async () => { delete process.env[SWITCH]; await w.revokeAll(); });

  const PATH = '/office/view-all-permissions';
  const body = (card: Person, key: unknown, extra: object = {}) => ({ personType: 'lawyer', personId: card.lawyerId, key, ...extra });
  const grant = (who: Person, card: Person, key: unknown, extra: object = {}) => w.post(who, PATH, body(card, key, { effect: 'ALLOW', ...extra }));
  const revoke = (who: Person, card: Person, key: unknown) => w.post(who, `${PATH}/revoke`, body(card, key));
  const outcome = (res: { status: number; body: { code?: string } }) => [res.status, res.body.code];
  const DENIED = [403, 'CLIENT_FINANCE_MANAGER_REQUIRED'];
  /** Büronun bütün izin satırları, değişiklik karşılaştırması için. */
  const rows = async () => (await db.permissionGrant.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } })).map((row) => `${row.id}|${row.subjectUserId}|${row.permissionKey}|${row.effect}|${row.validUntil?.toISOString() ?? ''}`);
  const sees = async (who: Person, caseId: string) => (await w.get(who, `/expense-requests/case/${caseId}/summary`)).status === 200;

  it('mali yetki sahibi kurulmamışsa hiçbir yönetici mali izin veremez ve geri alamaz', async () => {
    await w.allow(w.partner, w.a);
    const before = await rows();
    for (const admin of [w.admin, other]) {
      expect(outcome(await grant(admin, admin, FINANCE_KEY(w.a)))).toEqual(DENIED);
      expect(outcome(await grant(admin, w.partner, FINANCE_KEY(w.b)))).toEqual(DENIED);
      expect(outcome(await revoke(admin, w.partner, FINANCE_KEY(w.a)))).toEqual(DENIED);
      expect(outcome(await grant(admin, w.partner, SECOND_FINANCE_APPROVER_KEY))).toEqual(DENIED);
    }
    expect(await rows()).toEqual(before);
    // Mali olmayan izinler yönetici yetkisinde kalır.
    expect((await grant(w.admin, w.partner, 'office.case_tasks.create')).status).toBe(201);
  });

  it('sahip dışındaki yönetici kendine, başkasına, toplu olarak ya da ret / süre biçiminde izin yazamaz; sahip yazar', async () => {
    await w.appoint(w.admin);
    await w.allow(w.partner, w.a);
    const before = await rows();
    const later = new Date(Date.now() + 86_400_000).toISOString();
    for (const card of [other, w.partner, w.admin, w.second]) for (const client of [w.a, w.b]) {
      expect(outcome(await grant(other, card, FINANCE_KEY(client)))).toEqual(DENIED);
      expect(outcome(await grant(other, card, FINANCE_KEY(client), { effect: 'DENY' }))).toEqual(DENIED);
      expect(outcome(await grant(other, card, FINANCE_KEY(client), { validUntil: later }))).toEqual(DENIED);
      expect(outcome(await revoke(other, card, FINANCE_KEY(client)))).toEqual(DENIED);
    }
    // Ret, müvekkilin ya da kişinin var olup olmadığını söylemez.
    expect(outcome(await grant(other, w.partner, FINANCE_KEY('olmayan-muvekkil')))).toEqual(DENIED);
    expect(outcome(await grant(other, { ...w.partner, lawyerId: 'olmayan-kart' }, FINANCE_KEY(w.a)))).toEqual(DENIED);
    expect(await rows()).toEqual(before);
    expect((await grant(w.admin, w.second, FINANCE_KEY(w.a))).status).toBe(201);
    expect(await sees(w.second, w.ka)).toBe(true);
  });

  it('eşzamanlı istekler de mali izin yazamaz', async () => {
    await w.appoint(w.admin);
    const before = await rows();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => grant(other, i % 2 ? other : w.partner, FINANCE_KEY(i % 4 < 2 ? w.a : w.b))));
    expect(results.map(outcome)).toEqual(results.map(() => DENIED));
    expect(await rows()).toEqual(before);
  });

  it('mali yetki hakkı hiçbir uçtan verilemez, uzatılamaz, geri alınamaz; anahtar biçim oyunuyla da yazılamaz', async () => {
    await w.appoint(w.admin);
    const before = await rows();
    const M = CLIENT_FINANCE_MANAGE_KEY;
    const tricks: unknown[] = [
      M, M.toUpperCase(), ` ${M}`, `${M} `, `${M}\n`, `${M}:`, `${M}:${w.a}`, [M], { key: M }, `office.client_finance.view:${w.a} `, 'office.client_finance.view:', 'office.client_finance.view:*',
      `office.client_finance.view:${w.a},${w.b}`, `office.client_finance.view:${w.a}/../manage`, 'office.client_finance.*', 'office.*', '*', '', null, 1, true,
      'office.client_fınance.manage', 'office.finance.second_approver ', 'OFFICE.FINANCE.SECOND_APPROVER',
    ];
    for (const who of [w.admin, other]) for (const key of tricks) {
      for (const res of [await grant(who, other, key), await grant(who, w.admin, key, { effect: 'DENY' }), await revoke(who, w.admin, key)]) {
        // Biçimi mali anahtar olan ama müvekkili bulunmayan istek yetkiliye 404, yetkisize 403 verir; hiçbiri satır yazmaz.
        expect([JSON.stringify(key), [400, 403, 404].includes(res.status)]).toEqual([JSON.stringify(key), true]);
      }
    }
    expect(await rows()).toEqual(before);
  });

  it('izin kaydı yazan öteki uçlar mali anahtar kabul etmez', async () => {
    await w.appoint(w.admin);
    const before = await rows();
    const extra = { permissionKey: CLIENT_FINANCE_MANAGE_KEY, key: FINANCE_KEY(w.a), reason: 'Sentetik deneme gerekçesi', validFrom: new Date().toISOString(), validUntil: new Date(Date.now() + 86_400_000).toISOString() };
    const staff = await db.staffMember.create({ data: { tenantId: w.tenantId, firstName: 'Sentetik', lastName: 'Personel', staffType: 'OFIS_KATIBI' } as never });
    for (const path of [
      `/client-notifications/history-audit-permissions/${other.userId}`, `/client-notifications/history-audit-permissions/${w.admin.userId}/revoke`,
      `/client-intake-review-permissions/${other.userId}`, `/client-intake-review-permissions/${w.admin.userId}/revoke`,
      `/office-contact/permissions/staff/${staff.id}`, `/office-contact/permissions/staff/${staff.id}/revoke`,
    ]) {
      for (const permissionKey of [CLIENT_FINANCE_MANAGE_KEY, SECOND_FINANCE_APPROVER_KEY, FINANCE_KEY(w.a)]) {
        const res = await w.post(other, path, { ...extra, permissionKey });
        expect([path, res.status >= 400 && res.status < 500]).toEqual([path, true]);
      }
    }
    expect(await rows()).toEqual(before);
  });

  it('aynı anda iki sahip, açık ret, süresi geçmiş kayıt ya da kapalı hesap: hak kapalıdır', async () => {
    const closed = async () => expect(outcome(await grant(w.admin, w.partner, FINANCE_KEY(w.a)))).toEqual(DENIED);
    await w.appoint(w.admin); await w.appoint(other);
    await closed();
    expect(outcome(await grant(other, w.partner, FINANCE_KEY(w.a)))).toEqual(DENIED);
    await w.revokeAll(); await w.appoint(w.admin);
    await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: w.admin.userId, permissionKey: CLIENT_FINANCE_MANAGE_KEY, scope: 'GLOBAL', effect: 'DENY', grantedByUserId: w.admin.userId } });
    await closed();
    await w.revokeAll(); await w.appoint(w.admin);
    await db.permissionGrant.updateMany({ where: { tenantId: w.tenantId }, data: { validUntil: new Date(Date.now() - 1000) } });
    await closed();
    await w.revokeAll(); await w.appoint(w.admin);
    await db.user.update({ where: { id: w.admin.userId }, data: { isActive: false } });
    try { expect((await grant(w.admin, w.partner, FINANCE_KEY(w.a))).status).toBe(401); expect(outcome(await grant(other, w.partner, FINANCE_KEY(w.a)))).toEqual(DENIED); }
    finally { await db.user.update({ where: { id: w.admin.userId }, data: { isActive: true } }); }
    // Aynı kişinin iki satırı tek sahiptir.
    await w.revokeAll(); await w.appoint(w.admin); await w.appoint(w.admin);
    expect((await grant(w.admin, w.partner, FINANCE_KEY(w.a))).status).toBe(201);
  });

  it('kişi kartı sahip ya da ikinci mali yetkili hesabına başkasınca bağlanamaz; bağlı hesabın kartı değiştirilemez', async () => {
    const card = await db.lawyer.create({ data: { tenantId: w.tenantId, name: 'Sentetik', surname: 'Bossuz', lawyerRank: 'PARTNER', tckn: '50000000050' } });
    const account = (name: string) => db.user.create({ data: { tenantId: w.tenantId, email: `${name}-${w.suffix}@example.test`, name: 'Sentetik', surname: name, role: 'ADMIN', passwordHash: 'x' } });
    const link = (userId: string) => w.post(other, '/auth/account-card-links', { userId, lawyerId: card.id });
    for (const key of [CLIENT_FINANCE_MANAGE_KEY, SECOND_FINANCE_APPROVER_KEY]) {
      const holder = await account(`kartsiz-${key.slice(-6)}`);
      await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: holder.id, permissionKey: key, scope: 'GLOBAL', effect: 'ALLOW', grantedByUserId: holder.id } });
      expect(outcome(await link(holder.id))).toEqual([403, 'FINANCE_AUTHORITY_ACCOUNT_PROTECTED']);
    }
    await w.appoint(w.admin);
    // Kartı olan hesaplar: ne sahibin ne de kendi hesabı başka karta geçer.
    for (const id of [w.admin.userId, other.userId]) expect((await link(id)).status).toBe(409);
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: card.id } })).userId).toBeNull();
    // Kartın hesap bağı kişi düzenleme ucundan yazılamaz.
    const res = await request(w.server).patch(`/api/lawyers/${w.admin.lawyerId}`).set('Authorization', `Bearer ${other.token}`).send({ userId: other.userId });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: w.admin.lawyerId } })).userId).toBe(w.admin.userId);
  });

  it('yönetici, sahibin hesabını kapatamaz; davet, parola sıfırlama, rol ya da e-posta yoluyla devralamaz', async () => {
    await w.appoint(w.admin);
    const account = () => db.user.findUniqueOrThrow({ where: { id: w.admin.userId }, select: { email: true, role: true, isActive: true, passwordHash: true, tokenVersion: true } });
    const [before, grants] = [await account(), await rows()];
    const send = (method: 'patch' | 'put' | 'delete', path: string, data: object = {}) => request(w.server)[method](`/api${path}`).set('Authorization', `Bearer ${other.token}`).send(data);

    const removed = await send('delete', `/lawyers/${w.admin.lawyerId}`);
    expect(outcome(removed)).toEqual([409, 'FINANCE_MANAGER_ACCOUNT_PROTECTED']);
    expect(outcome(await w.post(other, `/office-lifecycle/people/LAWYER/${w.admin.lawyerId}/freeze-access`, {}))).toEqual([409, 'FINANCE_MANAGER_ACCOUNT_PROTECTED']);

    process.env.LOGIN_INVITE_PROVISIONING_ENABLED = 'true';
    // Kendi e-postasıyla ve başka e-postayla: sahibin hesabına ya da kartına yeni davet açılamaz.
    for (const [email, role] of [[before.email, 'USER'], [before.email, 'ADMIN'], [`yeni-${w.suffix}@example.test`, 'USER']]) {
      const invite = await w.post(other, '/auth/invites', { email, role, lawyerId: w.admin.lawyerId });
      expect(invite.status).toBe(409);
    }
    delete process.env.LOGIN_INVITE_PROVISIONING_ENABLED;
    expect(await db.userInvite.count({ where: { tenantId: w.tenantId } })).toBe(0);
    const forgot = await w.post(other, '/auth/forgot-password', { email: before.email, tenantSlug: w.tenantId });
    expect(forgot.text).not.toMatch(/token/i);
    expect((await w.post(other, '/auth/reset-password', { token: 'a'.repeat(64), password: 'Sentetik-Parola-1', passwordConfirmation: 'Sentetik-Parola-1' })).status).toBe(400);
    for (const data of [{ role: 'VIEWER' }, { email: `ele-gecir-${w.suffix}@example.test` }, { isActive: false }, { lawyerRank: 'LAWYER' }]) {
      for (const method of ['patch', 'put'] as const) await send(method, `/lawyers/${w.admin.lawyerId}`, data);
    }
    expect(await account()).toEqual(before);
    expect(await rows()).toEqual(grants);
    // Hesap ve hak ayakta: sahip izin vermeyi sürdürür.
    expect((await grant(w.admin, w.partner, FINANCE_KEY(w.a))).status).toBe(201);
  });

  it('izin geri alınınca, rol düşünce ve hesap kapanınca eski jeton hemen etkisizleşir', async () => {
    await w.appoint(w.admin);
    await w.allow(w.partner, w.a);
    expect(await sees(w.partner, w.ka)).toBe(true);
    expect((await revoke(w.admin, w.partner, FINANCE_KEY(w.a))).status).toBe(201);
    expect(await sees(w.partner, w.ka)).toBe(false);
    // Yönetici rolü düşen sahip, aynı jetonla izin veremez.
    await db.user.update({ where: { id: w.admin.userId }, data: { role: 'USER' } });
    try { expect(outcome(await grant(w.admin, w.partner, FINANCE_KEY(w.a)))).toEqual([403, 'WORK_SCOPE_ADMIN_REQUIRED']); }
    finally { await db.user.update({ where: { id: w.admin.userId }, data: { role: 'ADMIN' } }); }
    // Mali yetki kurulum adımıyla kaldırılınca aynı jetonla kapanır.
    await db.permissionGrant.updateMany({ where: { tenantId: w.tenantId, permissionKey: CLIENT_FINANCE_MANAGE_KEY }, data: { validUntil: new Date(Date.now() - 1000) } });
    expect(outcome(await grant(w.admin, w.partner, FINANCE_KEY(w.a)))).toEqual(DENIED);
    await w.allow(w.second, w.a);
    expect(await sees(w.second, w.ka)).toBe(true);
    await db.user.update({ where: { id: w.second.userId }, data: { isActive: false } });
    try { expect((await w.get(w.second, `/expense-requests/case/${w.ka}/summary`)).status).toBe(401); }
    finally { await db.user.update({ where: { id: w.second.userId }, data: { isActive: true } }); }
    await db.user.update({ where: { id: w.second.userId }, data: { tokenVersion: { increment: 1 } } });
    try { expect((await w.get(w.second, `/expense-requests/case/${w.ka}/summary`)).status).toBe(401); }
    finally { await db.user.update({ where: { id: w.second.userId }, data: { tokenVersion: { decrement: 1 } } }); }
  });
});

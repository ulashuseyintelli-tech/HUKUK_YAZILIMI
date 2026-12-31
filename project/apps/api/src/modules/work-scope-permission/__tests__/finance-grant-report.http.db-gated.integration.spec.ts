/**
 * Owner kararı 31.12.2026, S17 (A) — eski mali izinler listelensin. Salt okunur rapor: etkin her mali izin, onu kimin verdiği, bugünkü
 * mali yetki sahibinin verip vermediği ve kişi kartında kalan eski mali işaretler. Yalnız mali yetki sahibi okur.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CLIENT_FINANCE_MANAGE_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, FINANCE_KEY, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Mali izin raporu testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const PATH = '/office/view-all-permissions/finance-grants';

dbDescribe('S17 — mali izin raporu (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  let other: Person;

  beforeAll(async () => { await w.start(); other = await w.person('digeryonetici', 'ADMIN', 'PARTNER', '40000000082'); });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  it('mali yetki sahibi olmayan yönetici, ortak ve ikinci mali yetkili raporu okuyamaz; sahip yoksa kimse okuyamaz', async () => {
    await w.appoint(w.admin, w.second);
    for (const who of [other, w.partner, w.second]) expect((await w.get(who, PATH)).status).toBe(403);
    await w.revokeAll();
    expect((await w.get(w.admin, PATH)).status).toBe(403);
  });

  it('sahibin vermediği eski izni işaretler; süresi dolanı saymaz; kapalı hesabı ve eski işaretleri yazar; hiçbir şeyi değiştirmez', async () => {
    await w.revokeAll();
    await w.appoint(w.admin, w.second);
    const row = (subject: Person, by: Person, more: object = {}) => db.permissionGrant.create({
      data: { tenantId: w.tenantId, subjectUserId: subject.userId, permissionKey: FINANCE_KEY(w.a), scope: 'GLOBAL', effect: 'ALLOW', grantedByUserId: by.userId, ...more },
    });
    const past = new Date(Date.now() - 86_400_000);
    const old = await row(w.partner, other, { reason: 'Eski kayıt', validFrom: past });
    const own = await row(other, w.admin, { effect: 'DENY' });
    const ended = await row(w.partner, w.admin, { validFrom: past, validUntil: past });
    const staff = await db.staffMember.create({ data: { tenantId: w.tenantId, firstName: 'Sentetik', lastName: `Eskiisaret-${randomUUID().slice(0, 6)}`, staffType: 'MUHASEBE', canSeeFinance: true, canApproveFinance: true } as never });
    await db.user.update({ where: { id: w.partner.userId }, data: { isActive: false } });
    try {
      const before = await db.permissionGrant.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } });
      const res = await w.get(w.admin, PATH);
      expect(res.status).toBe(200);
      const byId = new Map(res.body.grants.map((item: { id: string }) => [item.id, item]));
      expect(byId.get(old.id)).toMatchObject({ kind: 'CLIENT_VIEW', effect: 'ALLOW', byManager: false, accountActive: false, reason: 'Eski kayıt', until: null });
      expect((byId.get(old.id) as { clientName: string }).clientName).toBeTruthy();
      expect(byId.get(own.id)).toMatchObject({ kind: 'CLIENT_VIEW', effect: 'DENY', byManager: true, accountActive: true });
      expect(byId.has(ended.id)).toBe(false);
      expect(res.body.grants.filter((item: { kind: string }) => item.kind === 'SECOND_APPROVER')).toHaveLength(1);
      expect(res.body.grants.filter((item: { kind: string }) => item.kind === 'MANAGER')).toHaveLength(1);
      expect(res.body.legacy).toContainEqual(expect.objectContaining({ cardType: 'STAFF', cardId: staff.id, flags: ['canSeeFinance', 'canApproveFinance'] }));
      expect(await db.permissionGrant.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } })).toEqual(before);
    } finally {
      await db.user.update({ where: { id: w.partner.userId }, data: { isActive: true } });
    }
  });

  it('dosyada mali düzenleme izni olan avukat dosya sayısıyla görünür; başka büronun kaydı görünmez', async () => {
    await w.revokeAll();
    await w.appoint(w.admin);
    const link = await db.caseLawyer.findFirstOrThrow({ where: { case: { tenantId: w.tenantId } } });
    const saved = link.casePermissions;
    await db.caseLawyer.update({ where: { id: link.id }, data: { casePermissions: { canEditFinance: true } } });
    const foreign = await db.tenant.create({ data: { name: 'Yabancı', slug: `yabanci-${randomUUID()}` } as never });
    try {
      const stranger = await db.user.create({ data: { tenantId: foreign.id, email: `${randomUUID()}@example.test`, name: 'Yabancı', surname: 'Kişi', role: 'ADMIN' } as never });
      const grant = await db.permissionGrant.create({ data: { tenantId: foreign.id, subjectUserId: stranger.id, permissionKey: CLIENT_FINANCE_MANAGE_KEY, scope: 'GLOBAL', effect: 'ALLOW', grantedByUserId: stranger.id } });
      const { body } = await w.get(w.admin, PATH);
      expect(body.legacy).toContainEqual(expect.objectContaining({ cardType: 'LAWYER', cardId: link.lawyerId, flags: ['canEditFinance'], caseCount: 1 }));
      expect(JSON.stringify(body)).not.toContain(grant.id);
    } finally {
      await db.caseLawyer.update({ where: { id: link.id }, data: { casePermissions: saved ?? undefined } });
      await db.permissionGrant.deleteMany({ where: { tenantId: foreign.id } });
      await db.user.deleteMany({ where: { tenantId: foreign.id } });
      await db.tenant.delete({ where: { id: foreign.id } });
    }
  });
});

/**
 * Owner kararı 27.12.2026, soru 17 (B) — müvekkilin mali bilgisine giden iki dolaylı yol:
 *  1. Portal hesabı: parolayı belirleyen kişi portala girebilir; açma, parola belirleme ve yeniden açma mali izin ister. Kapatma istemez.
 *  2. Ekstre adresi: ekstre müvekkilin kayıtlı e-postasına gider; alıcıyı değiştiren güncelleme mali izin ister, başka alanlar istemez.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { lockFinanceAuthorityInTx } from '../second-finance-approver';
import { ClientFinanceWorld, FINANCE_KEY } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Portal / ekstre adresi testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('Portal hesabı ve ekstre adresi müvekkil mali izni ister (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  let clientId: string;
  const address = (tag: string) => `${tag}-${clientId.slice(-8)}@example.test`;

  beforeAll(async () => { await w.start(); });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  beforeEach(async () => {
    await w.revokeAll();
    clientId = (await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: `Müvekkil ${randomUUID().slice(0, 6)}` } })).id;
    await db.client.update({ where: { id: clientId }, data: { email: address('eski'), contacts: { create: [{ type: 'EMAIL', value: address('eski'), isPrimary: true }] } } });
    // Müvekkil kapsamı ayrı kuraldır: aktör müvekkilin dosyasında görevlidir, yalnız mali izni eksiktir.
    await db.case.create({ data: {
      tenantId: w.tenantId, fileNumber: `PA-${clientId.slice(-8)}`, type: 'GENERAL_EXECUTION', clientId, createdById: w.admin.userId,
      caseClients: { create: [{ clientId, role: 'ALACAKLI' }] }, lawyers: { create: [{ lawyerId: w.admin.lawyerId }] },
    } as never });
  });

  describe('portal hesabı', () => {
    const open = (tag = 'portal') => w.post(w.admin, '/portal/admin/create-user', { clientId, email: address(tag), password: `Sentetik-${tag}-1` });
    const close = () => w.post(w.admin, '/portal/admin/disable-user', { clientId });
    const accounts = () => db.clientPortalUser.findMany({ where: { clientId }, select: { id: true, email: true, isActive: true, passwordHash: true, tokenVersion: true } });
    const refused = { status: 403, code: 'CLIENT_FINANCE_SCOPE_DENIED' };
    const short = (res: { status: number; body: any }) => ({ status: res.status, code: res.body.code });

    it('izni olmayan yetkili hesap açamaz; izin verilince açar', async () => {
      const res = await open();
      expect(short(res)).toEqual(refused);
      expect(res.body.message).toMatch(/mali/);
      expect(await accounts()).toEqual([]);
      expect((await db.client.findUniqueOrThrow({ where: { id: clientId } })).hasPortalAccess).toBe(false);
      await w.allow(w.admin, clientId);
      expect((await open()).status).toBe(201);
      expect(await accounts()).toHaveLength(1);
    });

    it('izni olmayan yetkili kapalı hesabı yeni parolayla yeniden açamaz; kapatma izin istemez', async () => {
      await w.allow(w.admin, clientId);
      expect((await open()).status).toBe(201);
      await w.revokeAll();
      expect((await close()).status).toBe(201);
      const closed = await accounts();
      expect(closed.map((row) => row.isActive)).toEqual([false]);
      expect(short(await open())).toEqual(refused);
      expect(await accounts()).toEqual(closed);
      await w.allow(w.admin, clientId);
      expect((await open()).status).toBe(201);
      expect((await accounts()).map((row) => row.isActive)).toEqual([true]);
    });

    it('istek yoldayken izin geri alınırsa hesap açılmaz', async () => {
      await w.allow(w.admin, clientId);
      let opening!: Promise<{ status: number; body: any }>;
      await db.$transaction(async (tx) => {
        await lockFinanceAuthorityInTx(tx, w.tenantId, 'CHANGE');
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        opening = Promise.resolve(open());
        let waiting = 0;
        for (let i = 0; i < 400 && !waiting; i += 1) {
          [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(waiting).toBeGreaterThan(0);
        expect((await tx.permissionGrant.deleteMany({ where: { tenantId: w.tenantId, subjectUserId: w.admin.userId, permissionKey: FINANCE_KEY(clientId) } })).count).toBe(1);
      }, { timeout: 30_000 });
      expect(short(await opening)).toEqual(refused);
      expect(await accounts()).toEqual([]);
    });
  });

  describe('ekstrenin gideceği adres', () => {
    const state = () => db.client.findUniqueOrThrow({ where: { id: clientId }, select: { email: true, version: true, notes: true, contacts: { select: { type: true, value: true, isPrimary: true }, orderBy: { value: 'asc' } } } });
    const update = async (data: Record<string, unknown>) => {
      const { version } = await state();
      return request(w.server).put(`/api/clients/${clientId}`).set('Authorization', `Bearer ${w.admin.token}`).send({ ...data, expectedVersion: version });
    };

    it.each([
      ['e-posta alanı', () => ({ email: address('yeni') })],
      ['e-posta listesi', () => ({ emails: [{ value: address('yeni'), isPrimary: true }] })],
      ['ikinci birincil adres', () => ({ emails: [{ value: address('eski'), isPrimary: true }, { value: address('yeni'), isPrimary: true }] })],
      ['telefon satırında e-posta türü', () => ({ phones: [{ type: 'EMAIL', value: address('yeni'), isPrimary: true }] })],
    ])('%s: izni olmayan kişi alıcıyı değiştiremez', async (_name, body) => {
      const before = await state();
      const res = await update({ ...body(), notes: 'sentetik not' });
      // Reddedilen istek hiçbir alanı yazmaz.
      expect([res.status, res.body.code]).toEqual([403, 'CLIENT_FINANCE_SCOPE_DENIED']);
      expect(await state()).toEqual(before);
    });

    it('adres değişmeyen güncelleme izin istemez; e-posta geri gönderilse de', async () => {
      expect((await update({ notes: 'birinci not' })).status).toBe(200);
      expect((await update({ email: address('eski'), emails: [{ value: address('eski'), isPrimary: true }], notes: 'ikinci not' })).status).toBe(200);
      expect(await state()).toMatchObject({ email: address('eski'), notes: 'ikinci not' });
    });

    it('izinli kişi adresi değiştirir', async () => {
      await w.allow(w.admin, clientId);
      expect((await update({ email: address('yeni'), emails: [{ value: address('yeni'), isPrimary: true }] })).status).toBe(200);
      expect((await state()).contacts.filter((row) => row.type === 'EMAIL').map((row) => row.value)).toEqual([address('yeni')]);
    });
  });
});

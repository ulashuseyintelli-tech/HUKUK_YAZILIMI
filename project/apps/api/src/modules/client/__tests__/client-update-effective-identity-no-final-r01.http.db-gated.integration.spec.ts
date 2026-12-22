jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('No external renderer in effective identity acceptance'); } }));
/**
 * FINAL-R01 B06-b — birleşik kimlik (`identityNo`) YAZILACAK SON değerlerden hesaplanır: gerçek HTTP + PostgreSQL.
 *
 * Ölçülen kusur: `ClientService.update` birleşik kimliği yalnız GELEN alanlardan hesaplıyordu
 * (`data.tckn || data.vkn || data.identityNo`). Hem TCKN hem VKN taşıyan kayıtta yalnız TCKN
 * boşaltılınca ifade `undefined` oluyor ve `identityNo` silinen TCKN değerinde kalıyordu; yalnız
 * VKN değişince de TCKN dururken `identityNo` VKN'ye dönüyordu.
 *
 * Kural DEĞİŞMEZ: tckn → vkn → serbest değer. Kimlik alanı (tckn / vkn) taşımayan istekte davranış
 * aynen korunur. Eski bayat satırların toplu onarımı bu testin ve düzeltmenin kapsamı DIŞINDADIR.
 * Kimlik değerleri yalnız denetim hanesi kuralını sağlayan ÜRETİLMİŞ sayılardır (gerçek kişi verisi değildir).
 */
import { randomUUID } from 'node:crypto';
import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ClientController } from '../client.controller';
import { ClientService } from '../client.service';
import { AuditService } from '../../audit/audit.service';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('FINAL-R01 B06-b effective identity acceptance requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/** Denetim hanesi kuralını sağlayan üretilmiş TCKN (ilk dokuz hane verilir). */
function syntheticTckn(first9: string): string {
  const d = first9.split('').map(Number);
  const odd = d[0] + d[2] + d[4] + d[6] + d[8];
  const even = d[1] + d[3] + d[5] + d[7];
  const d10 = (((odd * 7 - even) % 10) + 10) % 10;
  const d11 = (d.reduce((a, b) => a + b, 0) + d10) % 10;
  return first9 + String(d10) + String(d11);
}

/** Denetim hanesi kuralını sağlayan üretilmiş VKN (ilk dokuz hane verilir). */
function syntheticVkn(first9: string): string {
  const v = first9.split('').map(Number);
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    const tmp = (v[i] + 9 - i) % 10;
    sum = (sum + (tmp === 9 ? tmp : (tmp * Math.pow(2, 9 - i)) % 9)) % 10;
  }
  return first9 + String(sum === 0 ? 0 : 10 - sum);
}

/** Her test kendi kimliklerini üretir (aktif kimlik tekilliği dizini kiracı içinde geçerlidir). */
function nineDigits(lead: string): string {
  return lead + String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
}

dbDescribe('FINAL-R01 B06-b — birleşik kimlik yazılacak son değerlerden hesaplanır (gerçek HTTP / PostgreSQL)', () => {
  let db: PrismaService, app: INestApplication;
  let tenant: string, adminId: string, caseId: string, lawyerId: string;
  let tckn: string, vkn: string;
  const passport = 'P7654321', phone = '+905551112233', email = 'synthetic@example.test';

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } }); await db.$connect();
    const module = await Test.createTestingModule({ controllers: [ClientController], providers: [
      { provide: ClientService, useFactory: () => new ClientService(db, new AuditService(db), {} as any) },
      { provide: ClientIntakeLinkService, useValue: {} },
    ] }).overrideGuard(JwtAuthGuard).useValue({ async canActivate(context: any) {
      const req = context.switchToHttp().getRequest();
      const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
      if (!user) throw new UnauthorizedException();
      req.user = user; return true;
    } }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init(); await app.listen(0, '127.0.0.1');
  });

  beforeEach(async () => {
    tenant = `finr01b06b-${randomUUID()}`;
    tckn = syntheticTckn(nineDigits('1'));
    vkn = syntheticVkn(nineDigits('2'));
    await db.tenant.create({ data: { id: tenant, slug: tenant, name: 'Sentetik FINAL-R01 B06-b' } });
    const admin = await db.user.create({ data: { tenantId: tenant, role: 'ADMIN', email: `${randomUUID()}@example.test`, name: 'Sentetik', surname: 'Yonetici' } });
    lawyerId = (await db.lawyer.create({ data: { tenantId: tenant, userId: admin.id, name: 'Sentetik', surname: 'Avukat', lawyerRank: 'PARTNER' } })).id;
    adminId = admin.id;
    caseId = '';
  });
  afterEach(async () => { jest.restoreAllMocks(); await db.tenant.delete({ where: { id: tenant } }); });
  afterAll(async () => { await app?.close(); await db?.$disconnect(); });

  /** Aktörün nesne kapsamına giren (dosyasına bağlı) sentetik müvekkil. */
  async function seedClient(identity: { tckn?: string; vkn?: string; identityNo?: string | null }) {
    const id = (await db.client.create({ data: {
      tenantId: tenant, type: 'INDIVIDUAL', name: 'Sentetik Muvekkil', firstName: 'Sentetik', lastName: 'Muvekkil',
      // İletişim bilgisi dolu: güncelleme sonrası iletişim takip görevi doğmaz (bu testin konusu değil).
      email, phone, contacts: { create: [{ type: 'EMAIL', value: email }, { type: 'MOBILE', value: phone }] },
      ...identity,
    } })).id;
    if (!caseId) {
      caseId = (await db.case.create({ data: { tenantId: tenant, clientId: id, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } })).id;
      await db.caseLawyer.create({ data: { caseId, lawyerId } });
    }
    await db.caseClient.create({ data: { caseId, clientId: id } });
    return id;
  }
  const row = (id: string) => db.client.findUniqueOrThrow({ where: { id }, select: { tckn: true, vkn: true, identityNo: true, version: true, firstName: true, notes: true } });
  const put = (id: string, body: Record<string, unknown>) => http(app.getHttpServer()).put(`/clients/${id}`).set('x-test-user-id', adminId).send(body);
  /** İki kimlikli kayıt: birleşik kimlik kural gereği TCKN'dir. */
  const seedDual = () => seedClient({ tckn, vkn, identityNo: tckn });

  describe('OLUMLU — iki kimlikli kayıt', () => {
    it('yalnız TCKN boşaltılır → birleşik kimlik VKN olur (silinen TCKN değerinde kalmaz)', async () => {
      const id = await seedDual();
      const before = await row(id);
      await put(id, { tckn: '', expectedVersion: before.version }).expect(200);
      const after = await row(id);
      expect(after.tckn).toBe('');
      expect(after.vkn).toBe(vkn);
      expect(after.identityNo).toBe(vkn);
      expect(after.identityNo).not.toBe(tckn);
      expect(after.version).toBe(before.version + 1);
    });

    it('yalnız VKN değişir, TCKN durur → birleşik kimlik TCKN kalır', async () => {
      const id = await seedDual();
      const before = await row(id);
      const nextVkn = syntheticVkn(nineDigits('3'));
      await put(id, { vkn: nextVkn, expectedVersion: before.version }).expect(200);
      const after = await row(id);
      expect(after.vkn).toBe(nextVkn);
      expect(after.tckn).toBe(tckn);
      expect(after.identityNo).toBe(tckn);
    });

    it('yalnız VKN boşaltılır → birleşik kimlik TCKN kalır', async () => {
      const id = await seedDual();
      const before = await row(id);
      await put(id, { vkn: '', expectedVersion: before.version }).expect(200);
      expect(await row(id)).toMatchObject({ tckn, vkn: '', identityNo: tckn });
    });

    it('ikisi de boşaltılır → birleşik kimlik boş olur', async () => {
      const id = await seedDual();
      const before = await row(id);
      await put(id, { tckn: '', vkn: '', expectedVersion: before.version }).expect(200);
      expect(await row(id)).toMatchObject({ tckn: '', vkn: '', identityNo: '' });
    });

    it('TCKN yeni değerle değişir → birleşik kimlik yeni TCKN olur (mevcut davranış korunur)', async () => {
      const id = await seedDual();
      const before = await row(id);
      const nextTckn = syntheticTckn(nineDigits('4'));
      await put(id, { tckn: nextTckn, expectedVersion: before.version }).expect(200);
      expect(await row(id)).toMatchObject({ tckn: nextTckn, vkn, identityNo: nextTckn });
    });
  });

  describe('OLUMLU — tek kimlikli kayıt', () => {
    it('TCKN boşaltılır, birleşik kimlik gönderilmez → TCKN\'den türemiş bayat değer kalmaz', async () => {
      const id = await seedClient({ tckn, identityNo: tckn });
      const before = await row(id);
      await put(id, { tckn: '', expectedVersion: before.version }).expect(200);
      expect(await row(id)).toMatchObject({ tckn: '', identityNo: '' });
    });

    it('sihirbaz penceresinin yolu (tckn + identityNo birlikte boş) aynen çalışır', async () => {
      const id = await seedClient({ tckn, identityNo: tckn });
      const before = await row(id);
      await put(id, { tckn: '', identityNo: '', expectedVersion: before.version }).expect(200);
      expect(await row(id)).toMatchObject({ tckn: '', identityNo: '' });
    });
  });

  describe('KARŞI ÖRNEK — dokunulmaması gerekenler', () => {
    it('kimlik alanı taşımayan güncelleme iki kimlikli kayıtta birleşik kimliğe dokunmaz', async () => {
      const id = await seedDual();
      const before = await row(id);
      await put(id, { notes: 'Sentetik not', expectedVersion: before.version }).expect(200);
      expect(await row(id)).toMatchObject({ tckn, vkn, identityNo: tckn, notes: 'Sentetik not' });
    });

    it('TCKN / VKN\'si olmayan kayıttaki serbest birleşik kimlik başka alan güncellenince korunur', async () => {
      const id = await seedClient({ identityNo: passport });
      const before = await row(id);
      await put(id, { firstName: 'Guncel', expectedVersion: before.version }).expect(200);
      expect(await row(id)).toMatchObject({ firstName: 'Guncel', identityNo: passport });
    });

    it('serbest birleşik kimlik, boş TCKN / VKN taşıyan istekte de korunur (TCKN / VKN\'den türememiştir)', async () => {
      const id = await seedClient({ identityNo: passport });
      const before = await row(id);
      await put(id, { tckn: '', vkn: '', expectedVersion: before.version }).expect(200);
      expect((await row(id)).identityNo).toBe(passport);
    });

    it('kimlik alanı taşımayan istekte gönderilen serbest birleşik kimlik aynen yazılır (mevcut davranış)', async () => {
      const id = await seedClient({ identityNo: passport });
      const before = await row(id);
      await put(id, { identityNo: 'P1234567', expectedVersion: before.version }).expect(200);
      expect((await row(id)).identityNo).toBe('P1234567');
    });

    it('sürüm çakışması davranışı değişmez: bayat sürümle 409, kayıt değişmez', async () => {
      const id = await seedDual();
      const before = await row(id);
      const res = await put(id, { tckn: '', expectedVersion: before.version + 7 }).expect(409);
      expect(res.body).toMatchObject({ code: 'CLIENT_VERSION_CONFLICT' });
      expect(await row(id)).toEqual(before);
    });
  });
});

/**
 * F03 kısıtlı profil — veritabanı rolü mahsup defterini ("LedgerAllocation") okuyamadığında iki okuma ucu
 * (GET /cases/:id/debtor-balances, GET /cases/:id/claim-liability) 500 değil, F03 sınırının açık 403 kodunu verir.
 *
 * Düzenek: gerçek denetleyici + servis + genel hata süzgeci (HTTP), tek kullanımlık PostgreSQL ve yalnız bu test
 * veritabanında izinli, oturum AÇAMAYAN sentetik bir rol (bağlantı başlangıcında `role` ile üstlenilir; parola yoktur).
 * Rol iki ucun okuduğu öteki tabloları okur; mahsup defterine tablo ya da sütun izni YOKTUR. Kabul edilen davranış
 * izin EKLEMEZ. Adlar ve tutarlar SENTETİK. Kimlik kapısı taklittir; JWT burada doğrulanmaz.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));
// Gerçek sınır modülü bir kez, kısıtlı kurulumun ortam değerleriyle değerlendirilir.
jest.mock('../../../common/f03-boundary', () => {
  const initial = process.env;
  process.env = { ...initial, HUKUK_F03_LIMITED_WRITES: '1', HUKUK_INTERACTIVE_ONLY: '1' };
  try {
    return jest.requireActual('../../../common/f03-boundary');
  } finally {
    process.env = initial;
  }
});

import { randomUUID } from 'node:crypto';
import { ExecutionContext, INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import * as policy from '../../../common/f03-boundary';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ErrorLogService } from '../../error-log/error-log.service';
import { AllExceptionsFilter } from '../../error-log/filters/all-exceptions.filter';
import { ErrorFloodGuard } from '../../error-log/internal/error-flood-guard';
import { CaseController } from '../case.controller';
import { CaseService } from '../case.service';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('F03 mahsup defteri okuma sınırı: CI, onaylı TEST_DATABASE_URL ister (atlama kabul değildir).');
}
const describeDb = TEST_DB_URL ? describe : describe.skip;

const UCLAR = ['debtor-balances', 'claim-liability'] as const;
/** İki ucun okuduğu ÖTEKİ tablolar. Liste eksik kalırsa test 500 ile kırılır (yeni okuma = profil değişikliği ister). */
const OKUNAN_TABLOLAR = [
  'Case', 'CaseDebtor', 'Debtor', 'ClaimItem', 'ClaimItemLiabilitySet', 'ClaimItemLiabilityParty',
  'Collection', 'CollectionAllocationHold', 'CollectionOverpayment', 'LedgerEntry',
];

describeDb('F03 kısıtlı profil: mahsup defteri okuması reddedilince açık 403 (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);

  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const role = `f03_test_${suffix}`;
  const tenantA = `test-f03-ledger-a-${suffix}`;
  const tenantB = `test-f03-ledger-b-${suffix}`;
  const errorLog = jest.fn().mockResolvedValue(undefined);
  const sql: string[] = [];

  let full: PrismaClient;
  let restricted: PrismaClient;
  let fullApp: INestApplication;
  let restrictedApp: INestApplication;
  let kalemli: string;
  let kalemsiz: string;
  let oteki: string;

  async function open(db: PrismaClient): Promise<INestApplication> {
    const identity = {
      canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest();
        req.user = { id: 'synthetic-user', role: 'ADMIN', tenantId: String(req.headers['x-test-tenant']) };
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [CaseController],
      providers: [
        // Bu iki okuma yalnız veritabanı istemcisini kullanır (kardeş emsal: debtor-ledger-balance-stable-order).
        { provide: CaseService, useValue: Object.assign(Object.create(CaseService.prototype), { prisma: db }) },
        {
          provide: APP_FILTER,
          useValue: new AllExceptionsFilter({ log: errorLog } as unknown as ErrorLogService, new ErrorFloodGuard()),
        },
      ],
    }).useMocker(() => ({})).overrideGuard(JwtAuthGuard).useValue(identity).compile();
    const app = moduleRef.createNestApplication();
    app.useLogger(false);
    await app.init();
    return app;
  }

  const get = (app: INestApplication, caseId: string, uc: string, tenantId = tenantA) =>
    request(app.getHttpServer()).get(`/cases/${caseId}/${uc}`).set('x-test-tenant', tenantId);

  const canReadLedger = async () => (await full.$queryRaw<{ tablo: boolean; sutun: boolean }[]>`
    SELECT has_table_privilege(${role}, 'public."LedgerAllocation"', 'SELECT') AS tablo,
           has_any_column_privilege(${role}, 'public."LedgerAllocation"', 'SELECT') AS sutun`)[0];

  beforeAll(async () => {
    full = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await full.$connect();
    await full.$executeRawUnsafe(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`);
    await full.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
    for (const table of OKUNAN_TABLOLAR) {
      await full.$executeRawUnsafe(`GRANT SELECT ON public."${table}" TO "${role}"`);
    }
    const url = new URL(TEST_DB_URL);
    url.searchParams.set('options', `-c role=${role}`);
    const client = new PrismaClient({ datasources: { db: { url: url.toString() } }, log: [{ emit: 'event', level: 'query' }] });
    client.$on('query', (event) => { sql.push(event.query); });
    restricted = client as unknown as PrismaClient;
    await restricted.$connect();

    for (const id of [tenantA, tenantB]) await full.tenant.create({ data: { id, slug: id, name: 'Sentetik büro' } });
    const dosya = async (tenantId: string, key: string) => (await full.case.create({
      data: { tenantId, fileNumber: `F03-${key}-${suffix}`, type: 'GENERAL_EXECUTION', currency: 'TRY' },
    })).id;
    kalemli = await dosya(tenantA, 'KALEMLI');
    kalemsiz = await dosya(tenantA, 'KALEMSIZ');
    oteki = await dosya(tenantB, 'OTEKI');
    for (const [tenantId, caseId] of [[tenantA, kalemli], [tenantB, oteki]] as const) {
      const debtor = await full.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Sentetik Borçlu' } });
      await full.caseDebtor.create({ data: { caseId, debtorId: debtor.id, role: 'ASIL_BORCLU' } });
      const item = await full.claimItem.create({
        data: {
          tenantId, caseId, itemType: 'PRINCIPAL', description: 'Sentetik asıl alacak', currency: 'TRY', sortOrder: 1,
          originalAmount: '1000.00', demandedAmount: '1000.00', amount: '1000.00', collectedAmount: '70.00', isAllDebtorsLiable: true,
        },
      });
      await full.ledgerEntry.create({
        data: {
          tenantId, caseId, entryType: 'PAYMENT', amount: '70.00', currency: 'TRY', status: 'CONFIRMED',
          allocations: { create: { claimItemId: item.id, amount: '70.00', allocationOrder: 1 } },
        },
      });
    }
    fullApp = await open(full);
    restrictedApp = await open(restricted);
  });

  beforeEach(() => { errorLog.mockClear(); sql.length = 0; });
  afterEach(() => { Object.assign(policy, { limited: true }); });

  afterAll(async () => {
    await restrictedApp?.close();
    await fullApp?.close();
    await restricted?.$disconnect();
    if (!full) return;
    const where = { tenantId: { in: [tenantA, tenantB] } };
    await full.ledgerEntry.deleteMany({ where });
    await full.claimItem.deleteMany({ where });
    await full.case.deleteMany({ where });
    await full.debtor.deleteMany({ where });
    await full.tenant.deleteMany({ where: { id: { in: [tenantA, tenantB] } } });
    // Rol küme düzeyindedir: izinleri ve kendisi bu koşuyla birlikte kalkar.
    await full.$executeRawUnsafe(`DROP OWNED BY "${role}"`);
    await full.$executeRawUnsafe(`DROP ROLE "${role}"`);
    await full.$disconnect();
  });

  it('düzenek: profil gerçek ortam değerleriyle kısıtlı, bağlantı kısıtlı rolde ve ret veritabanından gelir (42501)', async () => {
    expect(policy.limited).toBe(true);
    const [kim] = await restricted.$queryRaw<{ rol: string; yetkili: boolean }[]>`
      SELECT current_user::text AS rol, (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS yetkili`;
    expect(kim).toEqual({ rol: role, yetkili: false });
    expect(await canReadLedger()).toEqual({ tablo: false, sutun: false });
    await expect(restricted.ledgerAllocation.findMany()).rejects.toThrow('42501');
  });

  it.each(UCLAR)('%s: rol mahsup defterini okuyamazsa 500 değil açık 403; tutar sızmaz, hata kaydı ve izin eklenmez', async (uc) => {
    const res = await get(restrictedApp, kalemli, uc);
    expect(sql.some((query) => query.includes('"LedgerAllocation"'))).toBe(true);
    expect({ status: res.status, body: res.body }).toEqual({
      status: 403,
      body: {
        code: 'F03_READ_ONLY',
        message: 'Bu profilde mahsup defteri okumaya kapalı. Kalem bazlı borç ve borçlu sorumluluğu gösterilemez.',
      },
    });
    expect(errorLog).not.toHaveBeenCalled();
    expect(await canReadLedger()).toEqual({ tablo: false, sutun: false });
  });

  it.each(UCLAR)('%s: defter okuması gerektirmeyen (kalemsiz) dosya 200 kalır', async (uc) => {
    const res = await get(restrictedApp, kalemsiz, uc);
    expect(res.status).toBe(200);
    expect(sql.some((query) => query.includes('"LedgerAllocation"'))).toBe(false);
  });

  it.each(UCLAR)('%s: başka büronun dosyası defter okunmadan 404 verir (403 varlık bildirmez)', async (uc) => {
    const res = await get(restrictedApp, oteki, uc);
    expect(res.status).toBe(404);
    expect(sql.some((query) => query.includes('"LedgerAllocation"'))).toBe(false);
  });

  it.each(UCLAR)('%s: rol okuyabiliyorsa kısıtlı profil okumayı kapatmaz; yanıt tam profille aynıdır', async (uc) => {
    const kisitli = await get(fullApp, kalemli, uc);
    Object.assign(policy, { limited: false });
    const tam = await get(fullApp, kalemli, uc);
    expect([kisitli.status, tam.status]).toEqual([200, 200]);
    expect(kisitli.body).toEqual(tam.body);
    expect(tam.body.dosyaKalani).toEqual([{ paraBirimi: 'TRY', kalan: 930 }]);
  });

  it.each(UCLAR)('%s: tam profilde aynı ret gizlenmez; 500 kalır ve hata kaydına düşer', async (uc) => {
    Object.assign(policy, { limited: false });
    const res = await get(restrictedApp, kalemli, uc);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ statusCode: 500, message: 'Internal server error' });
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it.each(UCLAR)('%s: başka bir tablonun reddi 403 sayılmaz; 500 kalır', async (uc) => {
    await full.$executeRawUnsafe(`REVOKE SELECT ON public."ClaimItemLiabilitySet" FROM "${role}"`);
    try {
      const res = await get(restrictedApp, kalemli, uc);
      expect(res.status).toBe(500);
      expect(errorLog).toHaveBeenCalledTimes(1);
    } finally {
      await full.$executeRawUnsafe(`GRANT SELECT ON public."ClaimItemLiabilitySet" TO "${role}"`);
    }
  });
});

// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { grantClientFinance } from '../../../../../test/finance-access';
import { sentetikOranYaz } from '../../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { StorageModule } from '../../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../../case/case.module';
import { ErrorLogModule } from '../../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../../metrics-registry/metrics-registry.module';
import { day } from './r06f-balance.fixture';
import { KATALOG, REFERANS_SENARYOLARI, motorMetni, motorSonucu, motoruCalistir, siniflandir, urunKaydi, type UrunKaydi } from './faiz-referans.bridge';
import { BAGLANAMAYAN, UYUSMAYAN } from './faiz-referans.farklar';

/**
 * Bağımsız faiz referansı ↔ gerçek HTTP + PostgreSQL: kayıtlar tabloya yazılır, oranlar doğrulanmış katalogdan rate_schedule'a
 * konur, bakiye uçtan okunur. Kayıt denetiminin reddettiği senaryolar tabloya yazılamadığı için burada yoktur. Dosyalar sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('FAIZ-REFERANS DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) }, include: { tenant: true } });
    if (!user) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

const YAZILABILEN = REFERANS_SENARYOLARI.map((s) => ({ s, kayit: urunKaydi(s) })).filter((x) => !x.kayit.kayitReddi);

describeWithDisposableDb('faiz referansı — HTTP + PostgreSQL', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let app: INestApplication;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-ci-faizref-${suffix}`;
  let officeId: string;
  let userId: string;
  let clientId: string;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule],
    }).overrideGuard(JwtAuthGuard).useValue(new DbUserIdentityGuard(() => prisma)).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI FAIZREF', slug: tenantId } });
    officeId = (await prisma.office.create({ data: { tenantId, name: 'CI FAIZREF Büro' } })).id;
    userId = (await prisma.user.create({ data: { tenantId, role: 'ADMIN', email: `faizref-${suffix}@example.test`, name: 'Sentetik', surname: 'Admin' } })).id;
    // Soru 17-B: bakiyeyi okuyan kişinin müvekkil izni açıkça verilir.
    clientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik müvekkil' } as never })).id;
    await grantClientFinance(prisma, tenantId, userId, clientId);
    await sentetikOranYaz(prisma, {
      data: KATALOG.map((r, i) => ({
        tenantId: officeId, interestType: r.interestType, validFrom: day(r.validFrom), validTo: day(r.validTo), annualRate: r.annualRate, source: r.source, sourceRef: r.sourceRef,
        sourceUrl: r.sourceUrl, verifiedAt: day('2026-12-27'), verificationMethod: r.verificationMethod, status: 'DOGRULANDI', approvedById: 'sentetik', versionHash: `${suffix}-${i}`,
      })),
    });
  });

  afterAll(async () => {
    await app?.close();
    await prisma.rateSchedule.deleteMany({ where: { tenantId: officeId } }).catch(() => undefined);
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  /** Kayıtları tablolara yazar; dosya kimliğini ve kayıt kimliklerinin önekini döndürür. */
  async function yaz(kayit: UrunKaydi): Promise<{ caseId: string; onek: string }> {
    const run = randomUUID().slice(0, 8);
    const { metadata, ...dosya } = kayit.caseRow;
    const row = await prisma.case.create({ data: { tenantId, clientId, fileNumber: `FR-${run}`, type: 'GENERAL_EXECUTION', ...dosya, ...(metadata ? { metadata } : {}) } as unknown as Prisma.CaseUncheckedCreateInput });
    for (const { id, ...instrument } of kayit.instruments) {
      await prisma.caseInstrument.create({ data: { ...instrument, id: `${run}-${id}`, tenantId, caseId: row.id, serialNo: `FR-${run}-${id}` } as unknown as Prisma.CaseInstrumentUncheckedCreateInput });
    }
    for (const item of kayit.items) {
      const { id, tenantId: _t, caseId: _c, demandedAmount: _d, isVirtual: _v, metadata: _m, noInterestConfirmedById, paymentConversions, ...data } = item;
      await prisma.claimItem.create({
        data: {
          ...data, id: `${run}-${id}`, tenantId, caseId: row.id, originalAmount: data.amount, demandedAmount: data.amount, liableDebtorIds: [],
          ...(data.instrumentId ? { instrumentId: `${run}-${data.instrumentId}` } : {}),
          ...(noInterestConfirmedById ? { noInterestConfirmedById: userId } : {}),
          ...(paymentConversions ? { paymentConversions: paymentConversions.map((c: Record<string, unknown>) => ({ ...c, paymentId: `${run}-${c.paymentId}` })) } : {}),
        } as unknown as Prisma.ClaimItemUncheckedCreateInput,
      });
    }
    for (const p of kayit.payments) {
      await prisma.ledgerEntry.create({ data: { id: `${run}-${p.id}`, tenantId, caseId: row.id, entryType: 'PAYMENT', status: 'CONFIRMED', amount: p.amount, currency: p.currency, entryDate: p.entryDate } });
    }
    for (const j of kayit.judgments) {
      await prisma.caseJudgment.create({ data: { tenantId, caseId: row.id, courtName: 'Sentetik mahkeme', decisionDate: j.finalizationDate, isFinalized: true, finalizationDate: j.finalizationDate } });
    }
    return { caseId: row.id, onek: `${run}-` };
  }

  it('kayıt denetiminin reddettiği on dört senaryo dışında hepsi tabloya yazılır', () => {
    expect(YAZILABILEN).toHaveLength(177);
  });

  it.each(YAZILABILEN.map((x) => [x.s.id, x] as const))('%s', async (id, { s, kayit }) => {
    const { caseId, onek } = await yaz(kayit);
    const get = (path: string, query: Record<string, string>) => request(app.getHttpServer()).get(path).query(query).set('x-test-user-id', userId);
    const res = await get(`/interest-engine/case/${caseId}/balance`, { asOfDate: s.girdi.hesap_gunu });
    expect(res.status).toBe(200);
    const http = motorSonucu(JSON.parse(res.text.split(onek).join('')));
    // Uçtan gelen sonuç, saf testte referansla karşılaştırılan sonuçla aynıdır
    expect(http).toEqual(await motoruCalistir(s));
    const fark = UYUSMAYAN[id] ?? BAGLANAMAYAN[id];
    if (fark) expect(motorMetni(http)).toBe(fark.motor);
    else expect(siniflandir(s, http)).not.toBe('UYUSMAYAN');

    // Hesap Özeti ekranının okuduğu uç aynı kalan borcu gösterir; motor durduysa tutar göstermez
    const ozet = await get(`/cases/${caseId}/calculation-summary`, { date: s.girdi.hesap_gunu });
    expect(ozet.status).toBe(200);
    const satirlar: Array<{ paraBirimi: string; kalanBorc: number | null }> = ozet.body.motorHesabi.paraBirimleri;
    if (http.durdu) expect(satirlar.every((p) => p.kalanBorc === null)).toBe(true);
    else expect(Object.fromEntries(satirlar.map((p) => [p.paraBirimi, Math.round((p.kalanBorc ?? NaN) * 100)]))).toEqual(Object.fromEntries(Object.entries(http.dokum).map(([pb, d]) => [pb, Number(d.genel)])));
  });
});
